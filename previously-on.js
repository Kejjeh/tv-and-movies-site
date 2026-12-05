/* "Previously on…" — a folded recap on a Tonight lineup card when a show
 * comes back after a gap.
 *
 * When the last episode of a rotation show was watched GAP_DAYS (14) or more
 * nights ago, the card offers the TMDb summaries of the last two episodes
 * watched, folded away (<details>) so nothing shows unless asked. Never the
 * episode about to be watched, nor anything after it.
 *
 * recapFor is pure and local-time: nights run 5am to 5am, as in
 * tonight-core.js, so a 00:30 watch belongs to the evening before. The gap is
 * from the latest watch of the show (a rewatch counts as being back in it);
 * the episodes are the two furthest along that come before "next" (the
 * earlier one only if it is from the same season or the one before).
 * No dated watch, no recap: without a date there is no gap to measure.
 *
 * loadOverviews fetches the summaries from TMDb, one small episode request
 * each, with the public key tonight-sources.js uses, cached for the session.
 * The page fetches them only when the recap is opened.
 */
(function (global) {
  "use strict";

  const GAP_DAYS = 14;
  const MAX_EPISODES = 2;
  const NIGHT_START_HOUR = 5;     // TonightCore.CONSTS.NIGHT_START_HOUR
  const TMDB_API = "https://api.themoviedb.org/3";
  const CACHE_PREFIX = "prevon|";

  const cmpEp = (a, b) => (a.season - b.season) || (a.episode - b.episode);

  function validDate(x) {
    if (x == null || x === "") return null;
    const d = x instanceof Date ? x : new Date(x);
    return isNaN(d.getTime()) ? null : d;
  }
  function nightOf(date) {
    const back = date.getHours() < NIGHT_START_HOUR ? 1 : 0;
    return new Date(date.getFullYear(), date.getMonth(), date.getDate() - back);
  }
  const nightsBetween = (later, earlier) => Math.round((nightOf(later) - nightOf(earlier)) / 86400e3);

  /* recapFor({tmdbId, watches, next, now, from?, gapDays?})
   *   watches  [{tmdbId, season, episode, watchedAt}]  (all shows; others ignored)
   *   next     {season, episode}  the episode the card offers tonight
   *   from     {season, episode}  the rotation's "Next up" starting point
   *            (last watched before tracking), if any
   * -> {tmdbId, daysSince, episodes: [{season, episode}] newest first} | null */
  function recapFor({ tmdbId, watches, next, now, from, gapDays }) {
    const today = validDate(now);
    if (!today || !next) return null;
    const mine = (watches || []).filter(w => w.tmdbId === tmdbId && w.season > 0);
    let latest = null;
    for (const w of mine) {
      const d = validDate(w.watchedAt);
      if (d && (!latest || d > latest)) latest = d;
    }
    if (!latest) return null;
    const daysSince = nightsBetween(today, latest);
    if (daysSince < (gapDays == null ? GAP_DAYS : gapDays)) return null;

    // Before "next" only, one row per episode, furthest along first.
    const seen = new Map();
    for (const w of mine) {
      if (cmpEp(w, next) >= 0) continue;
      seen.set(`${w.season}|${w.episode}`, { season: w.season, episode: w.episode });
    }
    const eps = [...seen.values()].sort(cmpEp).reverse();
    if (!eps.length) return null;
    // A "Next up" starting point past every watch means the owner saw
    // episodes Trakt never logged: the recap would be of the wrong ones.
    if (from && from.season && cmpEp(from, eps[0]) > 0) return null;
    // The earlier one only from the same season or the one before: a hole in
    // the history (S5E17 then S8E21) would recap a stranger's episode.
    const keep = eps.slice(0, MAX_EPISODES).filter(e => eps[0].season - e.season <= 1);
    return { tmdbId, daysSince, episodes: keep };
  }

  /* ---- TMDb summaries ---- */
  const cacheKey = (id, s, e) => `${CACHE_PREFIX}${id}|${s}|${e}`;

  function episodeUrl(id, season, episode, apiKey) {
    return `${TMDB_API}/tv/${encodeURIComponent(id)}/season/${encodeURIComponent(season)}` +
           `/episode/${encodeURIComponent(episode)}?api_key=${encodeURIComponent(apiKey)}`;
  }

  // get(key) -> value | undefined; set(key, value).
  function memoryCache() {
    const m = new Map();
    return { get: k => m.get(k), set: (k, v) => { m.set(k, v); } };
  }
  // Survives a reload within the tab; falls back to memory when storage is off.
  function sessionCache() {
    const mem = memoryCache();
    const ss = (() => { try { return global.sessionStorage || null; } catch (_) { return null; } })();
    return {
      get(k) {
        const v = mem.get(k);
        if (v !== undefined || !ss) return v;
        try { const raw = ss.getItem(k); return raw == null ? undefined : JSON.parse(raw); } catch (_) { return undefined; }
      },
      set(k, v) { mem.set(k, v); if (ss) { try { ss.setItem(k, JSON.stringify(v)); } catch (_) {} } },
    };
  }

  async function loadOverviews(tmdbId, episodes, { apiKey, fetch, cache }) {
    const f = fetch || global.fetch;
    const c = cache || memoryCache();
    return Promise.all((episodes || []).map(async ({ season, episode }) => {
      const k = cacheKey(tmdbId, season, episode);
      const hit = c.get(k);
      if (hit !== undefined) return hit;
      const r = await f(episodeUrl(tmdbId, season, episode, apiKey));
      if (!r.ok) throw new Error(`TMDb episode S${season}E${episode}: HTTP ${r.status}`);
      const j = await r.json();
      const row = { season, episode, name: j.name || null, overview: (j.overview || "").trim() || null };
      c.set(k, row);
      return row;
    }));
  }

  /* ---- markup (the page escapes with ui.js escapeHtml) ---- */
  function detailsHtml(recap) {
    if (!recap) return "";
    const eps = recap.episodes.map(e => `${e.season}|${e.episode}`).join(",");
    return `<details class="t-prev" data-prev="${recap.tmdbId}|${eps}">` +
      `<summary>Previously on… <span class="t-dim">last watched ${recap.daysSince} days ago</span></summary>` +
      `<div class="t-prev-body"></div></details>`;
  }

  // "1406|2|1,1|10" -> {tmdbId: 1406, episodes: [{season: 2, episode: 1}, {season: 1, episode: 10}]}
  function parsePrev(attr) {
    const [id, ...rest] = String(attr || "").split("|");
    const episodes = rest.join("|").split(",").filter(Boolean).map(p => {
      const [s, e] = p.split("|").map(Number);
      return { season: s, episode: e };
    });
    return { tmdbId: Number(id), episodes };
  }

  function overviewsHtml(rows, esc) {
    return rows.map(r => `<p class="t-prev-ep"><strong>S${r.season}E${r.episode}${r.name ? ` · “${esc(r.name)}”` : ""}</strong><br>` +
      (r.overview ? esc(r.overview) : `<span class="t-dim">No summary on TMDb.</span>`) + `</p>`).join("");
  }

  const API = { recapFor, loadOverviews, episodeUrl, memoryCache, sessionCache, cacheKey,
                detailsHtml, parsePrev, overviewsHtml, GAP_DAYS };
  global.PreviouslyOn = API;
  if (typeof module !== "undefined" && module.exports) module.exports = API;
})(typeof globalThis !== "undefined" ? globalThis : this);
