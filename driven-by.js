/* "Driven by" on For you: tabs that narrow the picks to the ones a given
 * signal pushed up, and the line on each card naming the loved or liked title
 * it connects to.
 *
 * A pick belongs to a tab when it has that kind of tie to something you
 * LOVED or LIKED (a seen title rated ok, started or worse does not count):
 *
 *   creator / writer / director / producer / actor — someone credited in that
 *     role on the pick who is also credited (any role) on a loved/liked title.
 *     Strength: those people's share of the score, the scorer's own sum
 *     (role weight x status multiplier / all credits' weight / loved
 *     multiplier x people weight), taking the best loved/liked title each.
 *   tone / story / genre — the pick shares a tone tag / narrative / genre
 *     with a loved/liked title AND that dimension lifts it above neutral.
 *     Strength: weight x (the scorer's value - 0.5), the lift over a title
 *     the profile has no opinion on.
 *   theme — at least MIN_THEMES of its themes on one loved/liked title
 *     (themes aren't scored; strength is the count, not score points).
 *   franchise — same TMDb collection as a loved/liked title (not scored).
 *
 * Within a tab the picks keep their overall order by default, or can be
 * ranked by the strength of that one tie (rankBy "tie"), or by a blend of
 * the two (rankBy "boost"): score + (boost - 1) x tie, i.e. that tie's points
 * counted `boost` times instead of once. Boost only makes sense where the tie
 * is in score points (BOOSTABLE: people, tone, story, genre). Two narrowers sit on top:
 * a loved/liked title ("Connected to") and, on a people tab, one person.
 * Presentation only: scoring is unchanged.
 *
 * Pure. Global for classic <script> pages; CommonJS export for node --test.
 */
(function (global) {
  "use strict";

  const FAV = { loved: 2, liked: 1 };          // which statuses count, and rank
  const MIN_THEMES = 2;
  const NEUTRAL = 0.5;
  const ROLES = ["creator", "writer", "director", "producer", "actor"];
  const BOOSTABLE = [...ROLES, "tone", "story", "genre"];
  const BOOSTS = [2, 5, 10];
  const DEFAULT_BOOST = 5;

  const FACETS = [
    { id: "all", label: "All picks" },
    { id: "creator", label: "Creators", noun: "creator", hint: "A creator or showrunner of something you loved or liked" },
    { id: "writer", label: "Writers", noun: "writer", hint: "Written by someone behind something you loved or liked" },
    { id: "director", label: "Directors", noun: "director", hint: "Directed by someone behind something you loved or liked" },
    { id: "actor", label: "Actors", noun: "actor", hint: "Stars someone from something you loved or liked" },
    { id: "producer", label: "Producers", noun: "producer", hint: "Produced by someone behind something you loved or liked" },
    { id: "tone", label: "Tone", noun: "tone", hint: "Same tone as titles you loved or liked" },
    { id: "story", label: "Story type", noun: "story type", hint: "Same kind of story as titles you loved or liked" },
    { id: "genre", label: "Genres", noun: "genres", hint: "Genres you rate well" },
    { id: "theme", label: "Themes", noun: "themes", hint: `At least ${MIN_THEMES} themes in common with one title you loved or liked` },
    { id: "franchise", label: "Franchise", noun: "franchise", hint: "Same series of films as one you loved or liked" },
  ];
  const FACET_IDS = new Set(FACETS.map(f => f.id));

  const key = t => `${t.tmdb_id}|${t.kind}`;
  const favRank = t => FAV[t.status] || 0;
  const roleWeight = (rw, role) => (rw[role] != null ? rw[role] : 1.0);

  function push(map, k, v) {
    let a = map.get(k);
    if (!a) { a = []; map.set(k, a); }
    a.push(v);
  }

  // Everything about your loved/liked titles that a pick can tie to.
  // `seen` is the taste-bearing seen list buildProfile used.
  function buildFavIndex(seen) {
    const favs = (seen || []).filter(t => t.seen && favRank(t) > 0);
    const people = new Map();     // person id -> [{title, role}]
    const tone = new Map(), story = new Map(), genre = new Map(), theme = new Map(), coll = new Map();
    for (const t of favs) {
      for (const p of t.people || []) push(people, p.id, { title: t, role: p.role });
      for (const x of t.tone_tags || []) push(tone, x, t);
      for (const x of t.narratives || []) push(story, x, t);
      for (const x of t.genres || []) push(genre, x, t);
      for (const x of t.themes || []) push(theme, x, t);
      if (t.collection_id != null) push(coll, t.collection_id, t);
    }
    // Speed only (analyze runs on every pick at every render): byFav as a
    // number per fav title (equal titles share one), and each person's
    // credits already in byFav order with their distinct titles.
    const rank = new Map();
    const order = favs.slice().sort(byFav);
    order.forEach((t, i) => rank.set(t, i > 0 && byFav(order[i - 1], t) === 0 ? rank.get(order[i - 1]) : i));
    const peopleSorted = new Map();
    for (const [id, srcs] of people) {
      const sorted = srcs.slice().sort((a, b) => byFav(a.title, b.title));
      const titles = [];
      const done = new Set();
      for (const s of sorted) {
        const k = key(s.title);
        if (done.has(k)) continue;
        done.add(k);
        titles.push({ title: s.title, role: s.role });
      }
      peopleSorted.set(id, { top: sorted[0], titles });
    }
    return { favs, people, tone, story, genre, theme, coll, rank, peopleSorted, memo: new Map() };
  }

  // byFav through the index's precomputed ranks when it has them.
  function favCmp(idx, a, b) {
    const r = idx && idx.rank;
    if (r && r.has(a) && r.has(b)) return r.get(a) - r.get(b);
    return byFav(a, b);
  }

  // The best-rated fav titles first (loved before liked), then by name.
  function byFav(a, b) {
    return favRank(b) - favRank(a) || String(a.name).localeCompare(String(b.name));
  }

  // The fav title sharing the most of `tags` (via tagMap), with those tags.
  // Hits are keyed by title object (a fav list holds each title once).
  // Many picks share the same tags in the same order, so the answer is
  // memoised on the index per tag map (read-only: callers never change it).
  function bestTagTitle(tags, tagMap, idx) {
    if (!idx || !idx.memo) return bestTagTitleOnce(tags, tagMap, idx);
    let m = idx.memo.get(tagMap);
    if (!m) { m = new Map(); idx.memo.set(tagMap, m); }
    const sig = tags.join("\u0001");
    if (m.has(sig)) return m.get(sig);
    const best = bestTagTitleOnce(tags, tagMap, idx);
    m.set(sig, best);
    return best;
  }

  function bestTagTitleOnce(tags, tagMap, idx) {
    const hits = new Map();
    for (const tag of tags) {
      for (const t of tagMap.get(tag) || []) {
        let h = hits.get(t);
        if (!h) { h = { title: t, tags: [] }; hits.set(t, h); }
        if (!h.tags.includes(tag)) h.tags.push(tag);
      }
    }
    let best = null;
    for (const h of hits.values()) {
      if (!best || h.tags.length > best.tags.length ||
          (h.tags.length === best.tags.length && favCmp(idx, h.title, best.title) < 0)) best = h;
    }
    return best;
  }

  /* One scored pick -> its facets.
   *   rec: scoreCandidate's result ({title, score, breakdown}).
   *   params: {weights, role_weights, status_multipliers}.
   * Returns {facets: {id: {strength, ...}},
   *          links: [{title, people: [{id, name, role, theirRole}], weight, franchise?}]}
   * links are the loved/liked titles it ties to through people or franchise,
   * strongest first; with none, the closest story/tone/theme match (via set).
   */
  function analyze(rec, idx, params) {
    const cand = rec.title;
    const w = params.weights, rw = params.role_weights, sm = params.status_multipliers;
    const loved = sm.loved || 1;
    const facets = {};
    const totalW = (cand.people || []).reduce((s, p) => s + roleWeight(rw, p.role), 0);

    // People, by the role they hold on the pick.
    const perTitle = new Map();   // fav key -> {title, people: [], weight}
    for (const p of cand.people || []) {
      const srcs = idx.people.get(p.id);
      if (!srcs || !srcs.length || !FACET_IDS.has(p.role === "showrunner" ? "creator" : p.role)) continue;
      const role = p.role === "showrunner" ? "creator" : p.role;
      const pre = idx.peopleSorted && idx.peopleSorted.get(p.id);
      const top = pre ? pre.top : srcs.slice().sort((a, b) => byFav(a.title, b.title))[0];
      const mult = sm[top.title.status] != null ? sm[top.title.status] : 1.0;
      const contrib = totalW > 0 ? roleWeight(rw, p.role) * mult / totalW / loved * w.people_overlap : 0;
      let f = facets[role];
      if (!f) { f = facets[role] = { strength: 0, people: [] }; }
      f.strength += contrib;
      // Each distinct fav title this person is on, with what they did there.
      let titles = pre ? pre.titles.map(x => ({ title: x.title, role: x.role })) : null;
      if (!titles) {
        titles = [];
        const done = new Set();
        for (const s of srcs.slice().sort((a, b) => byFav(a.title, b.title))) {
          if (done.has(key(s.title))) continue;
          done.add(key(s.title));
          titles.push({ title: s.title, role: s.role });
        }
      }
      f.people.push({ id: p.id, name: p.name, role, contrib, titles });
      for (const { title, role: theirRole } of titles) {
        let e = perTitle.get(key(title));
        if (!e) { e = { title, people: [], weight: 0, tags: [] }; perTitle.set(key(title), e); }
        if (!e.people.some(x => x.name === p.name && x.role === role)) {
          e.people.push({ id: p.id, name: p.name, role, theirRole });
          e.weight += roleWeight(rw, p.role);
        }
      }
    }
    for (const r of ROLES) if (facets[r]) facets[r].people.sort((a, b) => b.contrib - a.contrib);

    // Tone / story / genre: shared with a fav and lifting the pick.
    const b = rec.breakdown || {};
    const tagFacets = [
      ["tone", cand.tone_tags, idx.tone, "tone_match"],
      ["story", cand.narratives, idx.story, "narrative_match"],
      ["genre", cand.genres, idx.genre, "genre_fit"],
    ];
    for (const [id, tags, map, dim] of tagFacets) {
      const shared = (tags || []).filter(x => map.has(x));
      const lift = (w[dim] || 0) * ((b[dim] != null ? b[dim] : NEUTRAL) - NEUTRAL);
      if (!shared.length || lift <= 0.0005) continue;
      const best = bestTagTitle(shared, map, idx);
      facets[id] = { strength: lift, tags: shared, best };
    }

    // Themes: the fav title sharing the most; counts at MIN_THEMES.
    const bestTheme = bestTagTitle((cand.themes || []).filter(x => idx.theme.has(x)), idx.theme, idx);
    if (bestTheme && bestTheme.tags.length >= MIN_THEMES) {
      facets.theme = { strength: bestTheme.tags.length, tags: bestTheme.tags, best: bestTheme };
    }

    // Franchise.
    if (cand.collection_id != null && idx.coll.has(cand.collection_id)) {
      const titles = idx.coll.get(cand.collection_id).slice().sort(byFav);
      facets.franchise = { strength: 1, name: cand.collection_name, titles };
      for (const t of titles) {
        let e = perTitle.get(key(t));
        if (!e) { e = { title: t, people: [], weight: 0, tags: [] }; perTitle.set(key(t), e); }
        e.franchise = cand.collection_name || true;
        e.weight += 10;   // the same series is the strongest tie there is
      }
    }

    // Which fav titles the pick connects to, strongest first: people (by role
    // weight) and franchise; when there are none, the best tone/story/theme match.
    let links = [...perTitle.values()].sort((a, b2) =>
      b2.weight - a.weight || byFav(a.title, b2.title));
    if (!links.length) {
      for (const id of ["story", "tone", "theme"]) {
        const f = facets[id];
        if (f && f.best) { links = [{ title: f.best.title, people: [], tags: f.best.tags, via: id }]; break; }
      }
    }
    return { facets, links };
  }

  function facetById(id) { return FACETS.find(f => f.id === id) || null; }

  // ?by=writer -> "writer"; anything unknown -> "all".
  function facetFromQuery(search) {
    let v = null;
    try { v = new URLSearchParams(search || "").get("by"); } catch (_) { v = null; }
    return v && FACET_IDS.has(v) ? v : "all";
  }

  /* Keep the picks a tab shows, in order.
   *   analyzed: [{rec, drive}] best score first.
   *   opts.rankBy: "score" (default), "tie" (that tab's strength, then score)
   *     or "boost" (score + (opts.boost - 1) x tie; tabs not in BOOSTABLE
   *     keep score order).
   *   opts.fav: "tmdb_id|kind" of a loved/liked title the pick must tie to.
   *   opts.person: a person id the pick must share in the tab's role. */
  function filterByFacet(analyzed, facetId, opts) {
    const o = opts || {};
    let out = analyzed.slice();
    if (o.fav) out = out.filter(a => a.drive.links.some(l => !l.via && key(l.title) === o.fav));
    if (!facetId || facetId === "all") return out;
    out = out.filter(a => a.drive.facets[facetId]);
    if (o.person != null && ROLES.includes(facetId)) {
      out = out.filter(a => a.drive.facets[facetId].people.some(p => p.id === o.person));
    }
    if (o.rankBy === "boost" && BOOSTABLE.includes(facetId)) {
      const k = (Number(o.boost) || DEFAULT_BOOST) - 1;
      const v = a => a.rec.score + k * a.drive.facets[facetId].strength;
      out.sort((a, b) => v(b) - v(a) || b.rec.score - a.rec.score);
    } else if (o.rankBy === "tie") {
      out.sort((a, b) => b.drive.facets[facetId].strength - a.drive.facets[facetId].strength ||
        b.rec.score - a.rec.score);
    }
    return out;
  }

  // The boosted score a card shows on the Boost order.
  function boosted(drive, score, facetId, boost) {
    const f = drive.facets[facetId];
    if (!f || !BOOSTABLE.includes(facetId)) return score;
    return score + ((Number(boost) || DEFAULT_BOOST) - 1) * f.strength;
  }

  // How many picks each tab would show (with the same narrowers).
  function counts(analyzed, opts) {
    const o = { ...(opts || {}), rankBy: "score", person: null };
    const out = {};
    for (const f of FACETS) out[f.id] = filterByFacet(analyzed, f.id, o).length;
    return out;
  }

  // The loved/liked titles the picks tie to, most picks first:
  // [{key, title, count}].
  function favCounts(analyzed) {
    const m = new Map();
    for (const a of analyzed) {
      for (const l of a.drive.links) {
        if (l.via) continue;
        const k = key(l.title);
        const e = m.get(k) || { key: k, title: l.title, count: 0 };
        e.count++;
        m.set(k, e);
      }
    }
    return [...m.values()].sort((a, b) => b.count - a.count || byFav(a.title, b.title));
  }

  // On a people tab: the people behind the most picks, [{id, name, count}].
  function topPeople(analyzed, role, max) {
    const m = new Map();
    for (const a of analyzed) {
      const f = a.drive.facets[role];
      if (!f) continue;
      for (const p of f.people) {
        const e = m.get(p.id) || { id: p.id, name: p.name, count: 0 };
        e.count++;
        m.set(p.id, e);
      }
    }
    return [...m.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
      .slice(0, max || 12);
  }

  /* Plain-text pieces for a card (app.js escapes and lays them out).
   * connection(): "Loved: Breaking Bad" + why, from the strongest link.
   * facetLine(): what puts the pick in the tab you're on. */
  const statusWord = t => (t.status === "loved" ? "loved" : "liked");

  // Optional formatter for the two text builders below, so a page can turn
  // names into links: text(s) escapes plain text, title(t, s) and person(p, s)
  // wrap an already-formatted name. The default returns plain text.
  const PLAIN = { text: s => s, title: (t, s) => s, person: (p, s) => s };
  const fmtOf = fmt => (fmt ? { ...PLAIN, ...fmt } : PLAIN);

  function connection(drive, max, fmt) {
    const F = fmtOf(fmt);
    const n = max || 2;
    return drive.links.slice(0, n).map(l => {
      const why = [];
      if (l.franchise) why.push(F.text(typeof l.franchise === "string" ? `same series (${l.franchise})` : "same series"));
      // One entry per person, their roles on the pick joined.
      const byPerson = new Map();
      for (const p of l.people) {
        const e = byPerson.get(p.id) || { id: p.id, name: p.name, roles: [] };
        if (!e.roles.includes(p.role)) e.roles.push(p.role);
        byPerson.set(p.id, e);
      }
      const ppl = [...byPerson.values()];
      for (const p of ppl.slice(0, 3)) why.push(`${F.person(p, F.text(p.name))}${F.text(` (${p.roles.join(", ")})`)}`);
      if (ppl.length > 3) why.push(F.text(`+${ppl.length - 3} more`));
      if (!why.length && l.tags && l.tags.length) why.push(F.text(l.tags.slice(0, 3).join(", ")));
      return { title: l.title, status: statusWord(l.title), why: why.join(", "), via: l.via || null };
    });
  }

  function labelTags(tags, labels) {
    return tags.map(t => (labels && labels.get(t)) || t);
  }

  function facetLine(drive, facetId, narrativeLabels, fmt) {
    const F = fmtOf(fmt);
    const T = t => F.title(t, F.text(t.name));
    const f = drive.facets[facetId];
    if (!f) return null;
    if (ROLES.includes(facetId)) {
      return f.people.slice(0, 2).map(p => {
        const ts = p.titles.slice(0, 2).map(x => `${T(x.title)}${F.text(` (${statusWord(x.title)}${x.role !== p.role ? `, ${x.role}` : ""})`)}`);
        const more = p.titles.length > 2 ? F.text(` +${p.titles.length - 2} more`) : "";
        return `${F.person(p, F.text(p.name))}${F.text(", also on ")}${ts.join(F.text(" and "))}${more}`;
      }).join(F.text("; ")) + (f.people.length > 2 ? F.text(`; +${f.people.length - 2} more`) : "");
    }
    if (facetId === "franchise") {
      return `${F.text(`${f.name || "Same series"}: you ${statusWord(f.titles[0])} `)}${f.titles.slice(0, 2).map(T).join(F.text(" and "))}`;
    }
    const tags = facetId === "story" ? labelTags(f.tags, narrativeLabels) : f.tags;
    const best = f.best ? `${F.text(" (most like ")}${T(f.best.title)}${F.text(`, ${statusWord(f.best.title)})`)}` : "";
    return F.text(`${tags.slice(0, 4).join(", ")}${tags.length > 4 ? ` +${tags.length - 4}` : ""}`) + best;
  }

  const API = {
    FACETS, ROLES, MIN_THEMES, BOOSTABLE, BOOSTS, DEFAULT_BOOST, boosted,
    buildFavIndex, analyze, facetById, facetFromQuery, filterByFacet, counts,
    favCounts, topPeople, key,
    connection, facetLine,
  };
  global.DrivenBy = API;
  if (typeof module !== "undefined" && module.exports) module.exports = API;
})(typeof globalThis !== "undefined" ? globalThis : this);
