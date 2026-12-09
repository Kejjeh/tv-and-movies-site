/* "How surprised was the brain?", on the Insights page.
 *
 * web/surprise.json (scripts/build_surprise.py, nightly): each rated title is
 * hidden from the taste profile and scored against the rest, then placed as a
 * percentile among the unwatched candidates. Two lists: loved/liked titles the
 * brain ranked low ("under"), and disliked/hated titles it ranked high
 * ("over"), each with the dimension that drove the miss.
 *
 * Pure: surpriseView. DOM: mountSurprise (mounts on #section-surprise).
 */
(function (global) {
  "use strict";

  const DIM_LABELS = {
    tone_match: "Tone",
    people_overlap: "People",
    narrative_match: "Story shape",
    genre_fit: "Genre",
    mood_match: "Mood",
  };
  const STATUS = { loved: "Loved", liked: "Liked", disliked: "Disliked", hated: "Hated" };

  function ordinal(n) {
    const s = n % 100 >= 11 && n % 100 <= 13 ? "th" : ({ 1: "st", 2: "nd", 3: "rd" }[n % 10] || "th");
    return `${n}${s}`;
  }

  const signed = d => `${d < 0 ? "-" : "+"}${Math.abs(d).toFixed(3)}`;

  function row(it) {
    const lead = it.drivers && it.drivers.length ? it.drivers[0] : null;
    return {
      name: it.name, year: it.year ?? null,
      key: { tmdb_id: it.tmdb_id, kind: it.kind },   // for the family card
      kind: it.kind === "movie" ? "Film" : "TV",
      status: STATUS[it.status] || it.status,
      pct: `${ordinal(Math.round(it.percentile))} percentile`,
      lead: lead ? `${DIM_LABELS[lead.dim] || lead.dim} (${signed(lead.delta)})` : "—",
    };
  }

  function side(items, eligible, none, fine) {
    const rows = items.map(row);
    let empty = null;
    if (!rows.length) empty = eligible ? fine(eligible) : none;
    return { rows, empty };
  }

  /* payload -> view model. null payload = file not there yet. */
  function surpriseView(p) {
    if (p == null) {
      return { state: "missing", message: "Not built yet. The first list is made in the nightly update." };
    }
    if (!Array.isArray(p.under) || !Array.isArray(p.over) || !p.eligible) {
      return { state: "error", message: "surprise.json is missing its lists." };
    }
    return {
      state: "ok",
      generatedAt: p.generated_at, weights: p.weights, rated: p.rated, pool: p.pool,
      under: side(p.under, p.eligible.under,
        "You haven't rated anything loved or liked yet.",
        n => `All ${n} loved or liked titles ranked in the top half. No surprises.`),
      over: side(p.over, p.eligible.over,
        "You haven't rated anything disliked or hated yet, so there's nothing to show here.",
        n => `None of your ${n} disliked or hated titles ranked in the top half. No surprises.`),
    };
  }

  /* ---- DOM ---- */
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

  function listHtml(title, blurb, s) {
    const body = s.empty
      ? `<p class="col-blurb">${esc(s.empty)}</p>`
      : `<ol class="contrarian-list">${s.rows.map(r => `<li><span class="c-title">${global.CardGlue && r.key ? global.CardGlue.forTitle(r.key, esc(r.name)) : esc(r.name)}</span>
          <span class="c-meta">${r.year ? `${esc(r.year)} · ` : ""}${esc(r.kind)} · ${esc(r.status)}</span><br>
          <span class="c-meta">${esc(r.pct)} · led by ${esc(r.lead)}</span></li>`).join("")}</ol>`;
    return `<div class="contrarian-col"><h3>${esc(title)}</h3><p class="col-blurb">${esc(blurb)}</p>${body}</div>`;
  }

  async function mountSurprise(el) {
    const body = el.querySelector(".surprise-body");
    let payload = null;
    try {
      const r = await fetch("surprise.json", { cache: "no-cache" });
      if (r.ok) payload = await r.json();
      else if (r.status !== 404) throw new Error(`HTTP ${r.status}`);
    } catch (e) {
      body.innerHTML = `<p class="section-blurb">Couldn't load the surprises: ${esc(e.message || e)}</p>`;
      return;
    }
    const v = surpriseView(payload);
    if (v.state !== "ok") { body.innerHTML = `<p class="section-blurb">${esc(v.message)}</p>`; return; }
    body.innerHTML = `<div class="contrarian-cols">
        ${listHtml("You liked it more than expected", "Loved or liked, ranked low.", v.under)}
        ${listHtml("The brain expected you to like it", "Disliked or hated, ranked high.", v.over)}
      </div>
      <p class="col-blurb">${esc(v.rated)} rated titles, each placed among ${esc(v.pool)} unwatched candidates
        with the ${v.weights === "learned" ? "learned" : "hand"} weights.
        The figure after the dimension is its gap from the median candidate, in score points.</p>`;
  }

  const API = { surpriseView, DIM_LABELS, mountSurprise };
  global.Surprise = API;
  if (typeof module !== "undefined" && module.exports) module.exports = API;
  if (typeof document !== "undefined") {
    const start = () => { const el = document.getElementById("section-surprise"); if (el) mountSurprise(el); };
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start); else start();
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
