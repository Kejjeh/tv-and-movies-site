/* "Decide for me" on For you: one title for tonight, drawn from the picks on
 * screen (so every filter already applies), weighted toward higher scores.
 *
 * Weight: a softmax of score, exp((score - top) / TEMPERATURE). The picks on
 * screen sit close together (on 2026-12-03 the top 10 spanned 0.757 to 0.706),
 * so plain score-proportional weights would be a near-uniform draw. At 0.03 a
 * 0.05 gap makes the top pick about 5x as likely as the bottom one: the best
 * pick wins most often, and the rest still come up. Equal scores, equal odds.
 *
 * pickAgain never repeats a title until every title on screen has been shown;
 * then it starts over, still skipping the one just shown.
 *
 * Pure: rng is injectable. Global for classic <script> pages; CommonJS export
 * for node --test.
 */
(function (global) {
  "use strict";

  const TEMPERATURE = 0.03;

  const keyOf = (rec) => `${rec.title.tmdb_id}|${rec.title.kind}`;

  // Softmax weights, in the order given. A rec without a finite score gets 0:
  // a NaN weight would poison the whole draw rather than fail one card.
  function weights(recs) {
    const finite = recs.map(r => Number.isFinite(r.score));
    const scores = recs.filter((r, i) => finite[i]).map(r => r.score);
    if (scores.length === 0) return recs.map(() => 0);
    const top = Math.max(...scores);
    const raw = recs.map((r, i) => (finite[i] ? Math.exp((r.score - top) / TEMPERATURE) : 0));
    const sum = raw.reduce((s, x) => s + x, 0);
    return raw.map(x => x / sum);
  }

  // One rec, or null when nothing is left to pick.
  function pick(recs, { rng = Math.random, exclude = [] } = {}) {
    if (!recs || recs.length === 0) return null;
    const skip = new Set(exclude);
    const pool = recs.filter(r => !skip.has(keyOf(r)) && Number.isFinite(r.score));
    if (pool.length === 0) return null;
    const w = weights(pool);
    let u = rng();
    for (let i = 0; i < pool.length; i++) {
      u -= w[i];
      if (u < 0) return pool[i];
    }
    return pool[pool.length - 1];   // float round-off when rng() is just under 1
  }

  // The next pick, given the keys already shown (oldest first). Returns the
  // pick and the new shown list; keys no longer on screen are dropped.
  function pickAgain(recs, shown, opts = {}) {
    if (!recs || recs.length === 0) return { pick: null, shown: [] };
    const onScreen = new Set(recs.map(keyOf));
    let kept = (shown || []).filter(k => onScreen.has(k));
    let next = pick(recs, { ...opts, exclude: kept });
    if (!next) {
      // The list ran out: start over, but not with the title just shown.
      kept = recs.length > 1 && kept.length ? [kept[kept.length - 1]] : [];
      next = pick(recs, { ...opts, exclude: kept });
    }
    return next ? { pick: next, shown: [...kept, keyOf(next)] } : { pick: null, shown: [] };
  }

  // The saved pick as it is in a freshly rendered list, or null if it is no
  // longer there. render() builds new rec objects every time, so the lookup is
  // by key: an old object would carry a stale score, reasons and rank.
  function current(saved, recs) {
    if (!saved || !recs) return null;
    const key = keyOf(saved);
    return recs.find(r => keyOf(r) === key) || null;
  }

  const API = { pick, pickAgain, current, weights, keyOf, TEMPERATURE };
  global.Decide = API;
  if (typeof module !== "undefined" && module.exports) module.exports = API;
})(typeof globalThis !== "undefined" ? globalThis : this);
