/* "People you rated", on the Insights page.
 *
 * data.json's person_ratings ({"17419": "loved"}, baked nightly from Supabase
 * by sync_statuses) and person_names, grouped by rating. Each person is tagged
 * data-fam-person so the family card opens on click. A rating made on a card
 * this visit (the card's `famcard:rated` event) shows at once, before the
 * nightly bake.
 *
 * Pure: peopleRatedView. DOM: mountPeopleRated.
 */
(function (global) {
  "use strict";

  const ORDER = ["loved", "liked", "ok", "disliked", "hated"];
  const LABEL = { loved: "Loved", liked: "Liked", ok: "OK", disliked: "Disliked", hated: "Hated" };

  /* For each person id in the brain's titles: a name and their titles. */
  function indexPeople(titles) {
    const out = new Map();
    for (const t of titles || []) {
      for (const p of t.people || []) {
        const id = String(p.id);
        let e = out.get(id);
        if (!e) { e = { name: p.name, keys: new Set(), seen: new Set(), loved: new Set() }; out.set(id, e); }
        const key = `${t.kind}:${t.tmdb_id}`;
        e.keys.add(key);
        if (t.seen) e.seen.add(key);
        if (t.status === "loved") e.loved.add(key);
      }
    }
    return out;
  }

  /* data (data.json) + live (Map id -> word|null from this visit) -> view.
     A null in live means un-rated this visit. */
  function peopleRatedView(data, live) {
    if (!data || typeof data.person_ratings !== "object" || data.person_ratings === null) {
      return { state: "missing", message: "No person ratings in this build yet. They arrive with the nightly update." };
    }
    const ratings = { ...data.person_ratings };
    const names = { ...(data.person_names || {}) };
    for (const [id, v] of (live || new Map())) {
      if (v == null) delete ratings[id]; else ratings[id] = v;
    }
    const people = indexPeople(data.titles);
    const groups = ORDER.map(r => ({ rating: r, label: LABEL[r], people: [] }));
    const byRating = Object.fromEntries(groups.map(g => [g.rating, g]));
    for (const [id, rating] of Object.entries(ratings)) {
      const g = byRating[rating];
      if (!g) continue;
      const e = people.get(id);
      g.people.push({
        id,
        name: names[id] || (e && e.name) || `Person ${id}`,
        titles: e ? e.keys.size : 0,
        seen: e ? e.seen.size : 0,
        loved: e ? e.loved.size : 0,
      });
    }
    for (const g of groups) {
      g.people.sort((a, b) => b.titles - a.titles || a.name.localeCompare(b.name));
    }
    const total = groups.reduce((n, g) => n + g.people.length, 0);
    return {
      state: "ok",
      total,
      groups: groups.filter(g => g.people.length),
      empty: total ? null : "You haven't rated anyone yet. Click a person's name anywhere to open their card and rate them.",
    };
  }

  function detail(p) {
    if (!p.titles) return "not in your brain's titles";
    const parts = [`${p.titles} title${p.titles === 1 ? "" : "s"} in your brain`, `${p.seen} seen`];
    if (p.loved) parts.push(`${p.loved} loved`);
    return parts.join(" · ");
  }

  /* ---- DOM ---- */
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

  function render(body, v) {
    if (v.state !== "ok") { body.innerHTML = `<p class="section-blurb">${esc(v.message)}</p>`; return; }
    if (v.empty) { body.innerHTML = `<p class="section-blurb">${esc(v.empty)}</p>`; return; }
    body.innerHTML = `<div class="contrarian-cols">${v.groups.map(g => `
      <div class="contrarian-col"><h3>${esc(g.label)} (${g.people.length})</h3>
        <ol class="contrarian-list">${g.people.map(p => `<li>
          <span class="c-title" data-fam-person="${esc(p.id)}" data-fam-name="${esc(p.name)}">${esc(p.name)}</span><br>
          <span class="c-meta">${esc(detail(p))}</span></li>`).join("")}</ol>
      </div>`).join("")}</div>`;
  }

  function mountPeopleRated(el, data) {
    const body = el && el.querySelector(".people-rated-body");
    if (!body) return;
    const live = new Map();
    const draw = () => render(body, peopleRatedView(data, live));
    draw();
    document.addEventListener("famcard:rated", e => {
      const key = e.detail && e.detail.key;
      if (typeof key !== "string" || !key.startsWith("person:")) return;
      live.set(key.slice(7), e.detail.value || null);
      draw();
    });
  }

  const API = { peopleRatedView, mountPeopleRated, ORDER };
  global.PeopleRated = API;
  if (typeof module !== "undefined" && module.exports) module.exports = API;
})(typeof globalThis !== "undefined" ? globalThis : this);
