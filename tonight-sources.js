/* Tonight's outside inputs: Trakt watch history and TMDb episode lists.
 *
 * Trakt: the owner's Stremio logs every episode to Trakt. The site reads that
 * history straight from the browser — the profile is public and reading a
 * public profile needs only an app's client id (no sign-in), which matters
 * because a free Trakt account allows one connected app and Stremio is it.
 * Checked 2026-11-28 against Trakt's OpenAPI spec (developer.trakt.tv/
 * openapi.json) and a live preflight: GET /users/{id}/history is "OAuth
 * Optional", not Limited Access; the preflight allows any origin and the
 * three headers below, and exposes X-Pagination-Page-Count. Trakt's CORS doc
 * says to list the site's origins on the app, so register them.
 * Rate limit for key-only reads: 500 GETs / 5 min per client id + IP.
 *
 * TMDb: episode lists (name, runtime, air date) per season, with the same
 * public read key the Search page uses.
 *
 * Normalizers are pure and unit-tested against saved responses; the fetches
 * take an injectable `fetch`.
 */
(function (global) {
  "use strict";

  const TRAKT_API = "https://api.trakt.tv";
  const TMDB_API = "https://api.themoviedb.org/3";
  // The whole history, not a recent window: a show paused for months (or an
  // airing show between seasons) still needs its last episode to know where
  // you are. Measured 2026-12-09: Trakt caps `limit` at 250 (asking for more
  // returns 250), the owner's history was 5,224 plays = 21 pages, and the
  // browser can read X-Pagination-Page-Count. So: page 1, then every other
  // page TRAKT_PARALLEL at a time. MAX_TRAKT_PAGES is only a runaway guard
  // (100,000 plays, well inside the 500 GETs / 5 min limit); past it
  // `truncated` says so rather than going quiet.
  const MAX_TRAKT_PAGES = 400;
  const TRAKT_PAGE = 250;
  const TRAKT_PARALLEL = 4;

  /* ---- Trakt ---- */
  function traktHistoryUrl(user, page) {
    const u = new URL(`${TRAKT_API}/users/${encodeURIComponent(user)}/history`);
    u.searchParams.set("page", String(page));
    u.searchParams.set("limit", String(TRAKT_PAGE));
    return u.toString();
  }

  // Episodes keyed by the SHOW's TMDb id (what the rotation stores). An item
  // Trakt can't map to TMDb is listed in `unmapped`, never guessed at.
  // `showTitles` maps each show's TMDb id to Trakt's title, so a watched
  // show that isn't in the rotation (or the brain) still shows its name.
  function normalizeTraktHistory(items) {
    const episodes = [], movies = [], unmapped = [], showTitles = {};
    for (const it of items || []) {
      if (it.type === "episode" && it.episode && it.show) {
        const id = it.show.ids && it.show.ids.tmdb;
        if (id && it.show.title && !showTitles[id]) showTitles[id] = it.show.title;
        if (id) episodes.push({ tmdbId: id, season: it.episode.season, episode: it.episode.number,
                                watchedAt: it.watched_at, source: "trakt" });
        else unmapped.push({ title: it.show.title, season: it.episode.season, episode: it.episode.number });
      } else if (it.type === "movie" && it.movie && it.movie.ids && it.movie.ids.tmdb) {
        movies.push({ tmdbId: it.movie.ids.tmdb, watchedAt: it.watched_at });
      }
    }
    return { episodes, movies, unmapped, showTitles };
  }

  async function fetchTraktHistory({ clientId, user, fetch }) {
    const f = fetch || global.fetch;
    async function getPage(page) {
      const r = await f(traktHistoryUrl(user, page), {
        headers: { "Content-Type": "application/json", "trakt-api-version": "2", "trakt-api-key": clientId },
      });
      if (!r.ok) {
        // 401/403/404 on a public read means the profile is private or the
        // username is wrong. Say so — an empty history would look like
        // "nothing watched" and the lineup would quietly go stale.
        const why = r.status === 401 || r.status === 403 ? "the Trakt profile looks private"
          : r.status === 404 ? "no Trakt user by that name" : `Trakt answered ${r.status}`;
        throw new Error(`Couldn't read Trakt history: ${why} (HTTP ${r.status}).`);
      }
      const rows = await r.json();
      if (!Array.isArray(rows)) throw new Error(`Couldn't read Trakt history: page ${page} wasn't a list.`);
      return { rows, count: Number(r.headers.get("X-Pagination-Page-Count")) || 0 };
    }

    const first = await getPage(1);
    const pages = [first.rows];
    let more;
    if (first.count) {
      // The page count is known: fetch the rest a few at a time, kept in
      // page order (newest first — allWatches relies on it).
      const last = Math.min(first.count, MAX_TRAKT_PAGES);
      for (let p = 2; p <= last; p += TRAKT_PARALLEL) {
        const batch = [];
        for (let q = p; q < p + TRAKT_PARALLEL && q <= last; q++) batch.push(getPage(q));
        for (const res of await Promise.all(batch)) pages.push(res.rows);
      }
      more = first.count > MAX_TRAKT_PAGES;
    } else {
      // No page count: a full page means there may be another.
      let rows = first.rows, page = 1;
      more = rows.length >= TRAKT_PAGE;
      while (more && page < MAX_TRAKT_PAGES) {
        rows = (await getPage(++page)).rows;
        pages.push(rows);
        more = rows.length >= TRAKT_PAGE;
      }
    }
    return { ...normalizeTraktHistory(pages.flat()), truncated: more };
  }

  /* ---- TMDb ---- */
  const AIRING = new Set(["Returning Series", "In Production", "Planned"]);

  function normalizeTmdbShow(j) {
    return {
      tmdbId: j.id, name: j.name,
      genres: (j.genres || []).map(g => g.name),
      airing: AIRING.has(j.status),
      seasons: (j.seasons || []).map(s => s.season_number).filter(n => n > 0).sort((a, b) => a - b),
      defaultRuntime: (j.episode_run_time || [])[0] || null,
    };
  }

  // imdb stays null here: per-episode IMDb ratings are phase 2 (OMDb, baked
  // nightly). TonightCore skips the quality rules when they're absent.
  function normalizeTmdbSeason(j, defaultRuntime) {
    return (j.episodes || []).map(e => ({
      season: e.season_number, episode: e.episode_number, name: e.name,
      runtime: e.runtime || defaultRuntime || null, airDate: e.air_date || null, imdb: null,
    }));
  }

  // The season you're in plus the next one: enough for "next episode" and the
  // season break, without fetching all 20 seasons of a long show.
  function seasonsToLoad(seasons, lastWatched) {
    if (!seasons.length) return [];
    if (!lastWatched) return [seasons[0]];
    const i = seasons.indexOf(lastWatched.season);
    if (i < 0) return [seasons[0]];
    return seasons.slice(i, i + 2);
  }

  async function tmdbGet(path, apiKey, fetch) {
    const f = fetch || global.fetch;
    const r = await f(`${TMDB_API}${path}?api_key=${encodeURIComponent(apiKey)}`);
    if (!r.ok) throw new Error(`TMDb ${path}: HTTP ${r.status}`);
    return r.json();
  }

  async function loadShowEpisodes(tmdbId, lastWatched, { apiKey, fetch }) {
    const show = normalizeTmdbShow(await tmdbGet(`/tv/${tmdbId}`, apiKey, fetch));
    const episodes = [];
    for (const n of seasonsToLoad(show.seasons, lastWatched)) {
      episodes.push(...normalizeTmdbSeason(await tmdbGet(`/tv/${tmdbId}/season/${n}`, apiKey, fetch), show.defaultRuntime));
    }
    return { show, episodes };
  }

  // One TonightCore show: TMDb for episodes and airing; the brain's own
  // catalogue (data.json) for tags and IMDb when it knows the title.
  function showFor(tmdbShow, episodes, brainTitle) {
    return {
      tmdbId: tmdbShow.tmdbId, name: tmdbShow.name, airing: tmdbShow.airing, episodes,
      genres: brainTitle && brainTitle.genres && brainTitle.genres.length ? brainTitle.genres : tmdbShow.genres,
      tone_tags: (brainTitle && brainTitle.tone_tags) || [],
      imdb: (brainTitle && brainTitle.imdb_rating) || null,
    };
  }

  const API = { MAX_TRAKT_PAGES, TRAKT_PAGE, traktHistoryUrl, normalizeTraktHistory, fetchTraktHistory,
                normalizeTmdbShow, normalizeTmdbSeason, seasonsToLoad, loadShowEpisodes, showFor };
  global.TonightSources = API;
  if (typeof module !== "undefined" && module.exports) module.exports = API;
})(typeof globalThis !== "undefined" ? globalThis : this);
