/* Watch together, on the For you page ("together" mode, app.js).
 *
 * Someone else's IMDb or Letterboxd export is read IN THIS BROWSER ONLY: it is
 * never uploaded, sent to Supabase or committed. Their rows are matched to the
 * brain's own titles (IMDb by id; Letterboxd films by name and year, a year
 * off allowed), and the matches become their seen set, rated with the same
 * rating map as your own imports. That gives them a taste profile the
 * ordinary scorer can use. A pick for both of you is a title neither has
 * seen, ranked by the LOWER of your two scores: something you'd both like,
 * not something one of you would love and the other sit through.
 *
 * Only their titles that are also in your brain (seen or candidate) count,
 * so the page says how many matched.
 *
 * Pure: matchPartner, blendScores, normName. Storage: load/save/forget.
 */
(function (global) {
  "use strict";

  const STORE_KEY = "together.v1";

  function normName(s) {
    return String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "")
      .toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  }

  // rows: Import.imdbRows / Import.letterboxdRows output; titles: data.json.
  function matchPartner(rows, fmt, titles) {
    const statusOf = fmt === "imdb" ? global.statusFromTen : global.statusFromFive;
    const byImdb = new Map(), byName = new Map();
    for (const t of titles) {
      if (t.imdb_id) byImdb.set(t.imdb_id, t);
      if (t.kind === "movie") byName.set(`${normName(t.name)}|${t.year}`, t);
    }
    const find = r => {
      if (fmt === "imdb") return byImdb.get(r.imdbId);
      const n = normName(r.name);
      return byName.get(`${n}|${r.year}`) || byName.get(`${n}|${r.year - 1}`) ||
        byName.get(`${n}|${r.year + 1}`);
    };
    const seen = [], seenKeys = new Set();
    for (const r of rows) {
      const t = find(r);
      if (!t || seenKeys.has(`${t.tmdb_id}|${t.kind}`)) continue;
      seenKeys.add(`${t.tmdb_id}|${t.kind}`);
      // A copy: your own title's status must not change.
      seen.push({ ...t, seen: true, status: statusOf(r.rating),
                  source: global.importSource(fmt, r.rating) });
    }
    return { seen, seenKeys, matched: seen.length, total: rows.length };
  }

  function blendScores(mine, theirs) {
    return { score: Math.min(mine, theirs), mine, theirs };
  }

  // Their parsed rows (not the raw file) in this browser's storage, so the
  // page remembers them. Storage can be missing or blocked: then it only
  // lasts this visit.
  function load() {
    try { return JSON.parse(global.localStorage.getItem(STORE_KEY) || "null"); }
    catch (_) { return null; }
  }
  function save(v) {
    try { global.localStorage.setItem(STORE_KEY, JSON.stringify(v)); return true; }
    catch (_) { return false; }
  }
  function forget() {
    try { global.localStorage.removeItem(STORE_KEY); } catch (_) { /* nothing stored */ }
  }

  const API = { matchPartner, blendScores, normName, load, save, forget };
  global.Together = API;
  if (typeof module !== "undefined" && module.exports) module.exports = API;
})(typeof globalThis !== "undefined" ? globalThis : this);
