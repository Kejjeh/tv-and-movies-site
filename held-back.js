/* "Held back by" on For you cards.
 *
 * The card's reasons say what pushed a pick up. This says what kept it lower:
 * the dimensions where it scores well below the other picks on screen. Each is
 * costed in score points, weight x (the picks' median on that dimension - this
 * pick's value), so the number reads like the "(+0.300)" on the reasons.
 *
 * Measured against the other picks rather than against a perfect 1.0: no pick
 * scores 1.0 everywhere, so against 1.0 every card would list the same heavy
 * dimensions. The top picks sit close together (on 2026-12-03 the top 10
 * spanned 0.757 to 0.706), so a 0.01 gap is a fifth of that spread.
 * Mood counts only once a mood chip is on (with none, every title gets a flat
 * 0.5). Presentation only: scoring is unchanged.
 *
 * Pure. Global for classic <script> pages; CommonJS export for node --test.
 */
(function (global) {
  "use strict";

  const LABELS = {
    tone_match: "Less of your usual tone than your other picks",
    people_overlap: "Fewer cast and crew you know than your other picks",
    narrative_match: "Fewer of your story types than your other picks",
    genre_fit: "Fewer of your genres than your other picks",
    mood_match: "Fits the mood you picked less than your other picks",
  };
  const MIN_COST = 0.01;   // smaller gaps are noise, not a reason
  const MAX_SHOWN = 2;
  const MIN_PEERS = 3;

  // Upper middle for an even count, as eval_ranking's median does.
  function median(values) {
    const s = values.slice().sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)];
  }

  function heldBack(breakdown, peers, weights, { moodSelected = false } = {}) {
    if (!breakdown || !peers || peers.length < MIN_PEERS) return [];
    const out = [];
    for (const dim of Object.keys(LABELS)) {
      if (dim === "mood_match" && !moodSelected) continue;
      const w = weights[dim] || 0;
      const vals = peers.map(p => p[dim]).filter(v => typeof v === "number");
      if (!w || vals.length < MIN_PEERS || typeof breakdown[dim] !== "number") continue;
      const cost = w * (median(vals) - breakdown[dim]);
      if (cost >= MIN_COST) out.push({ dim, cost, text: `(-${cost.toFixed(3)}) ${LABELS[dim]}` });
    }
    return out.sort((a, b) => b.cost - a.cost).slice(0, MAX_SHOWN);
  }

  const API = { heldBack, LABELS };
  global.HeldBack = API;
  if (typeof module !== "undefined" && module.exports) module.exports = API;
})(typeof globalThis !== "undefined" ? globalThis : this);
