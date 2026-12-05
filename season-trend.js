/* "Does it get better?" — how TMDb's episode ratings move season by season.
 *
 * Input: per-season lists of episodes with TMDb `vote_average` (0-10) and
 * `vote_count` (GET /tv/{id}/season/{n}). Output: each season's average,
 * weighted by vote count and ignoring thinly-voted episodes, plus one plain
 * verdict and the season it refers to. A season without enough rated
 * episodes is "not enough ratings" — never guessed, and never counted as a
 * drop (an airing season has few votes yet).
 *
 * The thresholds in CONSTS are presentation, not taste: they change only
 * what the sentence says, never a score or ranking.
 *
 * The verdict, on the seasons that have enough ratings, in order:
 *   drop  — from some season on, EVERY later season is at least CHANGE below
 *           the best season before it, and the seasons before it never fell by
 *           CHANGE from one to the next (so a zig-zag isn't called a drop).
 *           "Ratings drop after season N, a natural place to stop".
 *   rise  — from some season on, the later seasons (up to any drop) average
 *           at least CHANGE above season 1 and none is less than CHANGE/2
 *           above it (one small dip doesn't hide a rise).
 *           "Gets better from season N".
 *   both  — "Gets better from season A, then drops after season B, …";
 *           when A is B, that season is "the high point" (peaks).
 *   steady — every season within CHANGE of the median season.
 *   mixed — anything else: up and down, no lasting change.
 *   single — a show with one season: nothing to compare.
 *   unknown — fewer than two seasons with enough ratings.
 *
 * Pure functions plus one fetch helper (`loadSeasonRatings`) that takes an
 * injectable fetch and sleep, paced like the repo's other TMDb loops.
 */
(function (global) {
  "use strict";

  const CONSTS = {
    MIN_VOTES: 5,        // an episode needs this many TMDb votes to count
    MIN_EPISODES: 3,     // a season needs this many counted episodes (or all of a shorter season)
    CHANGE: 0.3,         // TMDb points (0-10 scale) that count as "better" or "worse"
    PAUSE_MS: 250,       // between TMDb requests, as in the Python fetch loops
  };
  const TMDB_API = "https://api.themoviedb.org/3";

  function seasonAverage(episodes) {
    const eps = episodes || [];
    let w = 0, sum = 0, rated = 0;
    for (const e of eps) {
      const v = Number(e.vote_average), n = Number(e.vote_count);
      if (!(n >= CONSTS.MIN_VOTES) || !(v > 0)) continue;
      rated++; w += n; sum += v * n;
    }
    const need = Math.min(CONSTS.MIN_EPISODES, eps.length);
    const enough = rated > 0 && rated >= need;
    return { avg: enough ? sum / w : null, rated, total: eps.length, enough };
  }

  const dropText = s => `Ratings drop after season ${s}, a natural place to stop`;

  // First index i >= 1 where the values from i on average >= base + CHANGE
  // and none is below base + CHANGE/2.
  function riseAt(vals) {
    const base = vals[0].avg;
    for (let i = 1; i < vals.length; i++) {
      const rest = vals.slice(i);
      const mean = rest.reduce((a, v) => a + v.avg, 0) / rest.length;
      if (mean >= base + CONSTS.CHANGE && rest.every(v => v.avg >= base + CONSTS.CHANGE / 2)) return i;
    }
    return -1;
  }

  function median(xs) {
    const s = xs.slice().sort((a, b) => a - b), m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }

  // First index i >= 1 where every value from i on is <= (best before i) -
  // CHANGE, and no season before i fell by CHANGE from the one before it.
  function dropAt(vals) {
    let best = vals[0].avg;
    for (let i = 1; i < vals.length; i++) {
      if (vals.slice(i).every(v => v.avg <= best - CONSTS.CHANGE)) return i;
      if (vals[i].avg <= vals[i - 1].avg - CONSTS.CHANGE) return -1;   // an earlier dip: it's a zig-zag
      best = Math.max(best, vals[i].avg);
    }
    return -1;
  }

  function verdictOf(vals) {
    if (vals.length < 2) return { kind: "unknown", season: null, text: "Not enough ratings to say yet" };
    const d = dropAt(vals);
    const before = d >= 0 ? vals.slice(0, d) : vals;
    const r = before.length >= 2 ? riseAt(before) : -1;
    if (d >= 0 && r >= 0) {
      const from = vals[r].season, last = vals[d - 1].season;
      if (from === last) {
        return { kind: "peaks", season: last,
                 text: `Season ${last} is the high point; ratings drop after it, a natural place to stop` };
      }
      return { kind: "rises-then-drops", from, season: last,
               text: `Gets better from season ${from}, then drops after season ${last}, a natural place to stop` };
    }
    if (d >= 0) return { kind: "drops", season: vals[d - 1].season, text: dropText(vals[d - 1].season) };
    if (r >= 0) return { kind: "rises", season: vals[r].season, text: `Gets better from season ${vals[r].season}` };
    const avgs = vals.map(v => v.avg), mid = median(avgs);
    if (avgs.every(a => Math.abs(a - mid) < CONSTS.CHANGE)) {
      return { kind: "steady", season: null, text: "Steady: every season rates about the same" };
    }
    return { kind: "mixed", season: null, text: "Up and down from season to season, no lasting change" };
  }

  // seasons: [{ season, episodes: [{ vote_average, vote_count }] }]
  function seasonTrend(seasons) {
    const rows = (seasons || []).slice().sort((a, b) => a.season - b.season)
      .map(s => ({ season: s.season, ...seasonAverage(s.episodes) }));
    const rated = rows.filter(s => s.enough);
    const verdict = rows.length === 1 && rated.length === 1
      ? { kind: "single", season: null, text: "Only one season so far, nothing to compare" }
      : verdictOf(rated);
    return { seasons: rows, verdict };
  }

  function normalizeSeason(j) {
    return {
      season: j.season_number,
      episodes: (j.episodes || []).map(e => ({
        episode: e.episode_number, vote_average: e.vote_average, vote_count: e.vote_count })),
    };
  }

  async function tmdbGet(p, apiKey, f) {
    const r = await f(`${TMDB_API}${p}?api_key=${encodeURIComponent(apiKey)}`);
    if (!r.ok) throw new Error(`TMDb ${p}: HTTP ${r.status}`);
    return r.json();
  }

  // Every regular season (specials, season 0, left out), one request at a time.
  async function loadSeasonRatings(tmdbId, { apiKey, fetch, sleep }) {
    const f = fetch || global.fetch;
    const wait = sleep || (ms => new Promise(res => setTimeout(res, ms)));
    const show = await tmdbGet(`/tv/${tmdbId}`, apiKey, f);
    const nums = (show.seasons || []).map(s => s.season_number).filter(n => n > 0).sort((a, b) => a - b);
    const out = [];
    for (const n of nums) {
      await wait(CONSTS.PAUSE_MS);
      out.push(normalizeSeason(await tmdbGet(`/tv/${tmdbId}/season/${n}`, apiKey, f)));
    }
    return out;
  }

  /* ---- the row under each show: verdict, sparkline, season labels + values ---- */
  const esc = s => String(s).replace(/[&<>"']/g, c =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const COL = 40, H = 48, PAD = 8;   // px per season column; chart height

  // One single-series line on a fixed-ish 5-9 scale (widened only when a
  // season falls outside it), so a 0.2 wobble doesn't look like a cliff.
  // A season without enough ratings gets no point and breaks the line; its
  // value cell says so in words. The figure's aria-label is the full data.
  function trendHtml(name, trend) {
    const rows = trend.seasons, W = COL * rows.length;
    const avgs = rows.filter(s => s.enough).map(s => s.avg);
    const lo = Math.min(5, ...avgs.map(a => a - 0.2)), hi = Math.max(9, ...avgs.map(a => a + 0.2));
    const y = v => PAD + ((hi - v) / (hi - lo)) * (H - 2 * PAD);
    const x = i => COL * i + COL / 2;
    let d = "", pen = false;
    const dots = [];
    rows.forEach((s, i) => {
      if (!s.enough) { pen = false; return; }
      d += `${pen ? "L" : "M"}${x(i).toFixed(1)} ${y(s.avg).toFixed(1)} `;
      pen = true;
      dots.push(`<circle cx="${x(i).toFixed(1)}" cy="${y(s.avg).toFixed(1)}" r="4"><title>Season ${s.season}: ${s.avg.toFixed(1)} (${s.rated} of ${s.total} episodes rated)</title></circle>`);
    });
    const said = rows.map(s => `season ${s.season} ${s.enough ? s.avg.toFixed(1) : "not enough ratings"}`).join(", ");
    const cells = rows.map(s => `<li><span class="st-s">S${s.season}</span>${s.enough
      ? `<span class="st-v">${s.avg.toFixed(1)}</span>`
      : `<span class="st-v st-none" title="Not enough ratings (${s.rated} of ${s.total} episodes rated)">—</span>`}</li>`).join("");
    const sparse = rows.some(s => !s.enough);
    return `<div class="st-show">
      <div class="st-head"><strong>${esc(name)}</strong> <span class="st-verdict">${esc(trend.verdict.text)}</span></div>
      <figure class="st-chart" role="img" aria-label="${esc(name)}: ${esc(said)}">
        <svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" aria-hidden="true">
          <path d="${d.trim()}" fill="none" stroke-width="2" />${dots.join("")}
        </svg>
        <ol class="st-seasons" style="grid-template-columns: repeat(${rows.length}, ${COL}px)">${cells}</ol>
      </figure>${sparse ? `<p class="t-dim st-note">— not enough ratings yet</p>` : ""}
    </div>`;
  }

  const API = { CONSTS, seasonAverage, seasonTrend, normalizeSeason, loadSeasonRatings, trendHtml };
  global.SeasonTrend = API;
  if (typeof module !== "undefined" && module.exports) module.exports = API;
})(typeof globalThis !== "undefined" ? globalThis : this);
