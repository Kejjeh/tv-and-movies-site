/* Tonight's "Does it get better?" panel — glue only. The numbers and the
 * verdict come from season-trend.js; this file fetches (one TMDb request at a
 * time, paced), caches each show's seasons for the browser session, and
 * draws one row per show: the rotation's shows first, then started ones.
 *
 * It fetches nothing until the panel is opened — 16 started shows are ~70
 * TMDb requests — and the open/closed choice is kept for the session.
 */
(function (global) {
  "use strict";
  const T = global.SeasonTrend;
  const CACHE = "seasonTrend.v1.";        // sessionStorage key prefix, per show
  const OPEN = "seasonTrend.open";

  const ss = {
    get(k) { try { return JSON.parse(global.sessionStorage.getItem(k)); } catch (_) { return null; } },
    set(k, v) { try { global.sessionStorage.setItem(k, JSON.stringify(v)); } catch (_) {} },
  };
  const esc = s => String(s).replace(/[&<>"']/g, c =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  let el = null, shows = [], running = false;
  const seasons = new Map(), errors = new Map();

  // Rotation shows (in rotation order), then started shows not already there.
  function showList(rotation, started) {
    const out = [], seen = new Set();
    for (const r of rotation || []) if (!seen.has(r.tmdbId)) { seen.add(r.tmdbId); out.push({ tmdbId: r.tmdbId, name: r.name }); }
    for (const t of started || []) if (!seen.has(t.tmdb_id)) { seen.add(t.tmdb_id); out.push({ tmdbId: t.tmdb_id, name: t.name }); }
    return out;
  }

  function isOpen() { return !!(el && el.querySelector("details") && el.querySelector("details").open); }

  async function fill() {
    if (running) return;
    running = true;
    try {
      for (;;) {
        const next = shows.find(s => !seasons.has(s.tmdbId) && !errors.has(s.tmdbId));
        if (!next || !isOpen()) break;
        try {
          const got = await T.loadSeasonRatings(next.tmdbId, { apiKey: global.TMDB_API_KEY });
          seasons.set(next.tmdbId, got);
          ss.set(CACHE + next.tmdbId, got);
        } catch (e) {
          errors.set(next.tmdbId, e.message || String(e));
        }
        draw();
        await new Promise(res => setTimeout(res, T.CONSTS.PAUSE_MS));
      }
    } finally { running = false; }
  }

  function rowHtml(s) {
    const name = s.name || `Show ${s.tmdbId}`;
    if (seasons.has(s.tmdbId)) return T.trendHtml(name, T.seasonTrend(seasons.get(s.tmdbId)));
    if (errors.has(s.tmdbId)) return `<div class="st-show"><strong>${esc(name)}</strong> <span class="t-dim">Couldn't load ratings: ${esc(errors.get(s.tmdbId))}</span></div>`;
    return `<div class="st-show"><strong>${esc(name)}</strong> <span class="t-dim">Loading ratings…</span></div>`;
  }

  function draw() {
    const list = el && el.querySelector(".st-list");
    if (list) list.innerHTML = shows.map(rowHtml).join("");
  }

  // Called from tonight.js on every render: cheap when nothing changed.
  function update(section, { rotation, started }) {
    if (!section || !T) return;
    shows = showList(rotation, started);
    for (const s of shows) {
      if (!seasons.has(s.tmdbId)) { const c = ss.get(CACHE + s.tmdbId); if (c) seasons.set(s.tmdbId, c); }
    }
    section.hidden = shows.length === 0;
    if (el !== section || !section.querySelector("details")) {
      el = section;
      section.innerHTML = `<details class="st-box"${ss.get(OPEN) ? " open" : ""}>
        <summary><h2>Does it get better?</h2></summary>
        <p class="t-dim">TMDb episode ratings (0–10), averaged per season and weighted by votes, for your rotation and started shows.</p>
        <div class="st-list"></div></details>`;
      section.querySelector("details").addEventListener("toggle", ev => {
        ss.set(OPEN, ev.target.open);
        if (ev.target.open) { draw(); fill(); }
      });
    }
    if (isOpen()) { draw(); fill(); }
  }

  const API = { update, showList };
  global.SeasonTrendPanel = API;
  if (typeof module !== "undefined" && module.exports) module.exports = API;
})(typeof globalThis !== "undefined" ? globalThis : this);
