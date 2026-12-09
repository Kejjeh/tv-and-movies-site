/* "More like this": the candidates most like ONE title.
 *
 * For you ranks every candidate against the whole seen-set. This answers "I
 * just finished X, what next?": it builds a taste profile from the seed title
 * alone, counted as loved whatever its real status (or none, if unseen), and
 * scores the candidates with the shipped scorer and weights. Nothing about
 * scoring changes: buildProfile (taste-profile.js) and scoreCandidate
 * (scorer.js) are reused as they are.
 *
 * Left out: the seed itself, titles you've seen, titles you skipped. Mood is
 * off (every pick gets the scorer's neutral 0.5 there).
 *
 * Pure. Global for classic <script> pages (load after rating-map.js,
 * taste-profile.js and scorer.js); CommonJS export for node --test.
 */
(function (global) {
  "use strict";

  const TP = (typeof require !== "undefined") ? require("./taste-profile.js") : global;
  const SC = (typeof require !== "undefined") ? require("./scorer.js") : global;
  if (typeof TP.buildProfile !== "function" || typeof SC.scoreCandidate !== "function") {
    throw new Error("more-like.js requires taste-profile.js and scorer.js to be loaded first");
  }

  const DEFAULT_N = 12;
  const keyOf = t => `${t.tmdb_id}|${t.kind}`;

  // The scorer names the seen title behind a person reason, with its status.
  // Here that is always the seed, marked "(loved)" only because the profile
  // counts it so: drop the tail rather than repeat the panel's own title.
  function tidyReason(reason, seedName) {
    const tail = ` with ${seedName} (loved)`;
    return reason.endsWith(tail) ? reason.slice(0, -tail.length) : reason;
  }

  function moreLike(seed, titles, params, { n = DEFAULT_N, skipped = null } = {}) {
    if (!seed || !titles || !params) return [];
    const seedKey = keyOf(seed);
    const asLoved = { ...seed, seen: true, status: "loved", source: null };
    const profile = TP.buildProfile([asLoved], params.status_affinity);
    const cands = titles.filter(t =>
      !t.seen && keyOf(t) !== seedKey && !(skipped && skipped.has(keyOf(t))));
    const recs = cands.map(c => {
      const r = SC.scoreCandidate(c, profile, [], params);
      const reasons = r.reasons.map(x => tidyReason(x, seed.name));
      return { title: c, score: r.score, breakdown: r.breakdown, reasons, topReason: reasons[0] || null };
    });
    recs.sort((a, b) =>
      (b.score - a.score) ||
      String(a.title.name || "").localeCompare(String(b.title.name || "")) ||
      (a.title.tmdb_id - b.title.tmdb_id) ||
      String(a.title.kind).localeCompare(String(b.title.kind)));
    return recs.slice(0, n);
  }

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  // "(+0.300) Tone match: paranoid" -> text with its share set apart, as the
  // For you cards show reasons.
  function reasonHtml(r) {
    if (!r) return "";
    const m = /^\(([+-]\d[\d.]*)\)\s*(.*)$/.exec(r);
    return m
      ? `<span class="ml-reason">${esc(m[2])} <span class="r-val">${esc(m[1])}</span></span>`
      : `<span class="ml-reason">${esc(r)}</span>`;
  }

  // The inline panel both pages open under a card.
  function panelHtml(seed, picks) {
    const head = `<p class="ml-head">More like ${esc(seed && seed.name)}</p>`;
    if (!picks || picks.length === 0) {
      return head + `<p class="ml-empty">Nothing in the catalogue you haven't seen is like this yet.</p>`;
    }
    return head + `<ol class="ml-list">` + picks.map(p => {
      const t = p.title;
      const year = t.year ? ` (${esc(t.year)})` : "";
      const kind = t.kind === "movie" ? "Film" : "TV";
      const name = global.CardGlue ? global.CardGlue.forTitle(t, esc(t.name)) : esc(t.name);
      return `<li><span class="ml-name">${name}${year}</span>` +
        `<span class="kind">${kind}</span>` +
        `<span class="ml-score" title="score ${p.score.toFixed(3)}">${Math.round(p.score * 100)}</span>` +
        reasonHtml(p.topReason) + `</li>`;
    }).join("") + `</ol>`;
  }

  // Page glue shared by For you and Search: a toggle button on a card opens
  // (or closes) the panel right after the card's actions.
  function buttonHtml(t) {
    return `<button type="button" class="more-like-btn" data-tmdb="${esc(t.tmdb_id)}" ` +
      `data-kind="${esc(t.kind)}" aria-expanded="false">More like this</button>`;
  }

  // `getTitles()` -> current titles (statuses merged); `getParams()` -> scoring
  // params; `getSkipped()` -> Set of skipped keys or null. Returns true when
  // the click was a More like this button.
  function handleClick(e, { getTitles, getParams, getSkipped }) {
    const btn = e.target.closest && e.target.closest(".more-like-btn");
    if (!btn) return false;
    const card = btn.closest("article") || btn.parentElement;
    const open = card.querySelector(".more-like-panel");
    if (open) {
      open.remove();
      btn.setAttribute("aria-expanded", "false");
      return true;
    }
    const titles = getTitles();
    const id = Number(btn.dataset.tmdb), kind = btn.dataset.kind;
    const seed = titles.find(t => t.tmdb_id === id && t.kind === kind);
    const panel = global.document.createElement("div");
    panel.className = "more-like-panel";
    panel.innerHTML = panelHtml(seed, seed ? moreLike(seed, titles, getParams(), { skipped: getSkipped() }) : []);
    btn.insertAdjacentElement("afterend", panel);
    btn.setAttribute("aria-expanded", "true");
    return true;
  }

  const API = { moreLike, panelHtml, buttonHtml, handleClick, DEFAULT_N };
  global.MoreLike = API;
  if (typeof module !== "undefined" && module.exports) module.exports = API;
})(typeof globalThis !== "undefined" ? globalThis : this);
