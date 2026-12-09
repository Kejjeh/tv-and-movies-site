/* family-card.js: the pop-up card for a title or a person, on every family site.
 *
 * Canonical copy: Kejjeh/screen-family docs/family-card.js. Members keep a
 * byte-identical copy (CI's family-copy job compares it), like family.js.
 *
 * Any element tagged data-fam-title="movie:550" or data-fam-person="17419"
 * opens a card on click or Enter. A title card shows the poster, year,
 * runtime and genres, your rating and the brain's facts (score, IMDb,
 * services), TMDb's overview, the people who made it (each opens their own
 * card) and five rating buttons. A person card shows their photo and TMDb
 * biography, how many of their titles the brain holds and you've seen or
 * loved, your best unseen picks with them, what they're known for, and the
 * same five rating buttons.
 *
 * Text comes from TMDb, fetched when a card opens and cached for the page.
 * A failed fetch says so in the card; it never shows an empty card as if
 * TMDb had nothing. Ratings are written by a `rater` the site passes in (the
 * brain's web/family-rater.js, through its outbox); this file never talks to
 * Supabase itself. Everything is put on the page with textContent.
 *
 * Global `FamilyCard` for classic <script> pages; CommonJS for `node --test`.
 */
(function (global) {
  "use strict";

  const TMDB_API = "https://api.themoviedb.org/3";
  const IMG = "https://image.tmdb.org/t/p/";
  const HUB_TITLE_URL = "/screen-family/#title=";
  const BRAIN_HOME = "/tv-and-movies-site/";
  const RATINGS = ["loved", "liked", "ok", "disliked", "hated"];
  const LABELS = { loved: "Loved", liked: "Liked", ok: "OK", disliked: "Disliked", hated: "Hated" };
  const CONSTS = {
    CAST_MAX: 6,          // cast names on a title card
    KNOWN_FOR_MAX: 8,     // TMDb credits on a person card
    PICKS_MAX: 5,         // your best unseen titles with a person
    BIO_SENTENCES: 3,     // biography shown before "More"
  };

  const TITLE_RE = /^(movie|tv):([1-9][0-9]{0,9})$/;
  const PERSON_RE = /^person:([1-9][0-9]{0,9})$/;

  // "movie:550" -> {type:"title", kind, id}; "person:287" -> {type:"person", id}.
  function parseCardKey(key) {
    const s = String(key == null ? "" : key);
    let m = TITLE_RE.exec(s);
    if (m) return { type: "title", kind: m[1], id: Number(m[2]), key: s };
    m = PERSON_RE.exec(s);
    if (m) return { type: "person", id: Number(m[1]), key: s };
    return null;
  }

  function personKey(id) {
    const s = String(id);
    return /^[1-9][0-9]{0,9}$/.test(s) ? `person:${s}` : null;
  }

  // The one TMDb request a card needs.
  function tmdbUrl(card, apiKey) {
    const k = encodeURIComponent(apiKey || "");
    if (card.type === "person") return `${TMDB_API}/person/${card.id}?append_to_response=combined_credits&api_key=${k}`;
    const extra = card.kind === "tv" ? "aggregate_credits" : "credits";
    return `${TMDB_API}/${card.kind}/${card.id}?append_to_response=${extra}&api_key=${k}`;
  }

  function img(path, size) {
    return path ? IMG + size + path : null;
  }

  function yearOf(date) {
    const m = /^(\d{4})/.exec(date || "");
    return m ? Number(m[1]) : null;
  }

  // ---- the brain's titles: index once per array, scan for a person -------

  function titleList(titles) {
    const t = typeof titles === "function" ? titles() : titles;
    if (!t) return [];
    if (Array.isArray(t)) return t;
    if (t instanceof Map) return Array.from(t.values());
    if (typeof t === "object") return Object.values(t);
    return [];
  }

  const INDEX = new WeakMap();
  function indexOf(list) {
    let ix = INDEX.get(list);
    if (!ix) {
      ix = new Map();
      for (const t of list) if (t && t.kind && t.tmdb_id) ix.set(`${t.kind}:${t.tmdb_id}`, t);
      INDEX.set(list, ix);
    }
    return ix;
  }

  function findTitle(titles, key) {
    const list = titleList(titles);
    return list.length ? indexOf(list).get(key) || null : null;
  }

  // The brain's titles with this person, and the roles they had in each.
  function titlesWithPerson(titles, personId) {
    const id = Number(personId);
    const out = [];
    for (const t of titleList(titles)) {
      if (!t || !Array.isArray(t.people)) continue;
      const roles = [];
      for (const p of t.people) if (p && Number(p.id) === id && !roles.includes(p.role)) roles.push(p.role);
      if (roles.length) out.push({ title: t, roles });
    }
    return out;
  }

  // ---- views: TMDb JSON (+ the brain) -> plain data the DOM code renders --

  const CREW_JOBS = ["Director", "Screenplay", "Writer", "Novel", "Producer"];

  function titleView(json, kind, brain) {
    const tv = kind === "tv";
    const credits = (tv ? json.aggregate_credits : json.credits) || {};
    const makers = [];
    const seen = new Set();
    const addMaker = (p, role) => {
      if (!p || !p.id) return;
      const k = `${p.id}|${role}`;
      if (seen.has(k)) return;
      seen.add(k);
      makers.push({ id: p.id, name: p.name, role });
    };
    if (tv) for (const p of json.created_by || []) addMaker(p, "Creator");
    for (const job of CREW_JOBS) {
      const role = job === "Screenplay" || job === "Novel" ? "Writer" : job;
      for (const p of credits.crew || []) {
        if (makers.filter(m => m.role === role).length >= (role === "Producer" ? 2 : 3)) break;
        const jobs = p.job ? [p.job] : (p.jobs || []).map(j => j.job);
        if (jobs.includes(job)) addMaker(p, role);
      }
    }
    const cast = (credits.cast || []).slice().sort((a, b) => (a.order ?? 999) - (b.order ?? 999))
      .slice(0, CONSTS.CAST_MAX)
      .map(p => ({ id: p.id, name: p.name, role: p.character || (p.roles && p.roles[0] && p.roles[0].character) || "" }));
    const runtime = tv
      ? (json.episode_run_time && json.episode_run_time[0]) || (json.last_episode_to_air && json.last_episode_to_air.runtime) || null
      : json.runtime || null;
    return {
      type: "title",
      kind,
      id: json.id,
      name: (tv ? json.name : json.title) || (brain && brain.name) || "",
      year: yearOf(tv ? json.first_air_date : json.release_date) || (brain && brain.year) || null,
      runtime,
      seasons: tv ? json.number_of_seasons || null : null,
      genres: (json.genres || []).map(g => g.name),
      tagline: json.tagline || "",
      overview: json.overview || "",
      poster: img(json.poster_path, "w342"),
      makers: makers.slice(0, 6),
      cast,
      imdbId: json.imdb_id || (brain && brain.imdb_id) || null,
      tmdbRating: json.vote_count ? json.vote_average : null,
    };
  }

  // The first n sentences of a biography, and whether there's more.
  function shortBio(text, n) {
    const t = String(text || "").trim();
    if (!t) return { short: "", more: false };
    // A sentence ends at . ! or ? followed by a space or the end, so "$7.5
    // billion" and "Dr." mid-word don't cut one short.
    const parts = t.match(/[\s\S]*?[.!?]+(?=\s|$)\s*|[\s\S]+$/g) || [t];
    const short = parts.slice(0, n).join("").trim();
    return { short, more: short.length < t.length };
  }

  // What TMDb says they're known for: their credits with the most votes,
  // one per title, newest first among ties.
  function knownFor(json, max) {
    const cc = json.combined_credits || {};
    const byKey = new Map();
    for (const c of [...(cc.cast || []), ...(cc.crew || [])]) {
      if (!c || !c.id || (c.media_type !== "movie" && c.media_type !== "tv")) continue;
      const key = `${c.media_type}:${c.id}`;
      const prev = byKey.get(key);
      const role = c.character || c.job || "";
      if (prev) { if (role && !prev.roles.includes(role)) prev.roles.push(role); continue; }
      byKey.set(key, {
        key,
        name: c.title || c.name || "",
        year: yearOf(c.release_date || c.first_air_date),
        votes: c.vote_count || 0,
        roles: role ? [role] : [],
      });
    }
    return Array.from(byKey.values())
      .sort((a, b) => b.votes - a.votes || (b.year || 0) - (a.year || 0))
      .slice(0, max);
  }

  function personView(json, inBrain, scoreOf) {
    const seen = inBrain.filter(x => x.title.seen);
    const loved = seen.filter(x => x.title.status === "loved" || x.title.loved);
    const unseen = inBrain.filter(x => !x.title.seen);
    const score = x => (scoreOf ? scoreOf(x.title) : null);
    const picks = unseen
      .map(x => ({ x, s: score(x) }))
      .sort((a, b) => (b.s ?? -1) - (a.s ?? -1) || (b.x.title.imdb_rating || 0) - (a.x.title.imdb_rating || 0))
      .slice(0, CONSTS.PICKS_MAX)
      .map(({ x, s }) => ({ key: `${x.title.kind}:${x.title.tmdb_id}`, name: x.title.name, year: x.title.year, score: s, roles: x.roles }));
    const bio = shortBio(json.biography, CONSTS.BIO_SENTENCES);
    return {
      type: "person",
      id: json.id,
      name: json.name || "",
      photo: img(json.profile_path, "w185"),
      dept: json.known_for_department || "",
      born: json.birthday || null,
      died: json.deathday || null,
      place: json.place_of_birth || "",
      bio: String(json.biography || "").trim(),
      bioShort: bio.short,
      bioMore: bio.more,
      imdbId: json.imdb_id || null,
      knownFor: knownFor(json, CONSTS.KNOWN_FOR_MAX),
      brain: { count: inBrain.length, seen: seen.length, loved: loved.length, picks },
    };
  }

  // The summary line under a title's name, from the brain and the rater.
  function titleFacts(brain, status, score) {
    const out = [];
    if (status) out.push({ k: "you", text: `You: ${LABELS[status] || status}` });
    else if (brain && brain.seen) out.push({ k: "you", text: "Seen" });
    else if (brain) out.push({ k: "you", text: "Not seen yet" });
    else out.push({ k: "you", text: "Not in your brain yet" });
    if (score != null && Number.isFinite(score)) out.push({ k: "score", text: `Brain ${Math.round(score * 100)}` });
    if (brain && brain.imdb_rating) out.push({ k: "imdb", text: `IMDb ${Number(brain.imdb_rating).toFixed(1)}` });
    if (brain && Array.isArray(brain.providers) && brain.providers.length) {
      out.push({ k: "on", text: `On ${brain.providers.slice(0, 3).join(", ")}${brain.providers.length > 3 ? ` +${brain.providers.length - 3}` : ""}` });
    }
    return out;
  }

  // ---- fetching: one request per card, cached for the page, fails loud ---

  function createFetcher(fetchFn) {
    const cache = new Map();
    return function get(url) {
      if (cache.has(url)) return cache.get(url);
      const p = (async () => {
        const f = fetchFn || (typeof fetch === "function" ? fetch : null);
        if (!f) throw new Error("this browser can't fetch");
        const r = await f(url);
        if (!r || !r.ok) throw new Error(`TMDb answered ${r ? r.status : "nothing"}`);
        const j = await r.json();
        if (!j || typeof j !== "object" || !j.id) throw new Error("TMDb sent an empty answer");
        return j;
      })();
      cache.set(url, p);
      p.catch(() => cache.delete(url));   // a failure may be retried by opening again
      return p;
    };
  }

  // ---- DOM ----------------------------------------------------------------

  function el(doc, tag, cls, text) {
    const e = doc.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function cardButton(doc, key, text, extraCls) {
    const b = el(doc, "button", "famcard-link" + (extraCls ? " " + extraCls : ""), text);
    b.type = "button";
    const c = parseCardKey(key);
    if (c && c.type === "person") b.dataset.famPerson = String(c.id);
    else b.dataset.famTitle = key;
    return b;
  }

  function extLink(doc, href, text) {
    const a = el(doc, "a", "famcard-ext", text);
    a.href = href;
    a.target = "_blank";
    a.rel = "noopener";
    return a;
  }

  let state = null;   // the mounted card (one per page)

  function mount(doc, opts) {
    if (!doc || !doc.body) return null;
    if (state) return state.api;
    const o = opts || {};
    const s = {
      doc,
      tmdbKey: o.tmdbKey || (global.TMDB_API_KEY || ""),
      titles: o.titles || null,
      scoreOf: typeof o.scoreOf === "function" ? o.scoreOf : null,
      rater: null,
      get: createFetcher(o.fetch),
      stack: [],
      names: new Map(),   // key -> name from the element that opened it
      dialog: null,
      body: null,
      back: null,
      opener: null,
    };
    state = s;
    Promise.resolve(o.rater).then(r => { s.rater = r || null; rerender(); }, () => { s.rater = null; });

    const dialog = el(doc, "dialog", "famcard");
    dialog.setAttribute("aria-label", "Details");
    const bar = el(doc, "div", "famcard-bar");
    const back = el(doc, "button", "famcard-back", "← Back");
    back.type = "button";
    back.hidden = true;
    const close = el(doc, "button", "famcard-close", "×");
    close.type = "button";
    close.setAttribute("aria-label", "Close");
    bar.appendChild(back);
    bar.appendChild(close);
    const body = el(doc, "div", "famcard-body");
    dialog.appendChild(bar);
    dialog.appendChild(body);
    doc.body.appendChild(dialog);
    s.dialog = dialog; s.body = body; s.back = back;

    close.addEventListener("click", () => closeCard());
    back.addEventListener("click", () => { s.stack.pop(); render(); });
    dialog.addEventListener("click", (e) => { if (e.target === dialog) closeCard(); });   // backdrop
    dialog.addEventListener("close", () => { s.stack = []; if (s.opener && s.opener.focus) s.opener.focus(); });

    // One delegated listener for every tagged element, now and later.
    doc.addEventListener("click", (e) => {
      const t = e.target && e.target.closest ? e.target.closest("[data-fam-title],[data-fam-person]") : null;
      if (!t) return;
      if (e.button || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;   // let links navigate
      const key = keyOfEl(t);
      if (!key) return;
      e.preventDefault();
      open(key, t);
    });
    doc.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      const t = e.target;
      if (!t || !t.matches || !t.matches("[data-fam-title],[data-fam-person]")) return;
      if (t.tagName === "A" || t.tagName === "BUTTON") return;   // they fire click on Enter already
      const key = keyOfEl(t);
      if (key) { e.preventDefault(); open(key, t); }
    });
    upgrade(doc.body);
    if (typeof global.MutationObserver === "function") {
      new global.MutationObserver(muts => {
        for (const m of muts) for (const n of m.addedNodes) if (n.nodeType === 1) upgrade(n);
      }).observe(doc.body, { childList: true, subtree: true });
    }

    s.api = { open, close: closeCard };
    return s.api;
  }

  function keyOfEl(t) {
    if (t.dataset.famTitle) return parseCardKey(t.dataset.famTitle) ? t.dataset.famTitle : null;
    if (t.dataset.famPerson) return personKey(t.dataset.famPerson);
    return null;
  }

  // Tagged elements that aren't links or buttons get keyboard focus.
  function upgrade(root) {
    const list = [];
    if (root.matches && root.matches("[data-fam-title],[data-fam-person]")) list.push(root);
    if (root.querySelectorAll) list.push(...root.querySelectorAll("[data-fam-title],[data-fam-person]"));
    for (const n of list) {
      if (n.tagName === "A" || n.tagName === "BUTTON" || n.hasAttribute("tabindex")) continue;
      n.setAttribute("tabindex", "0");
      n.setAttribute("role", "button");
    }
  }

  function open(key, opener) {
    const s = state;
    if (!s || !parseCardKey(key)) return false;
    if (!s.dialog.open) {
      s.stack = [];
      s.opener = opener || (s.doc.activeElement || null);
      if (typeof s.dialog.showModal === "function") s.dialog.showModal();
      else s.dialog.setAttribute("open", "");
    }
    if (opener && opener.dataset) {
      const n = opener.dataset.famName || (opener.textContent || "").trim();
      if (n) s.names.set(key, n.slice(0, 120));
    }
    if (s.stack[s.stack.length - 1] !== key) s.stack.push(key);
    render();
    return true;
  }

  function closeCard() {
    const s = state;
    if (!s || !s.dialog) return;
    if (typeof s.dialog.close === "function" && s.dialog.open) s.dialog.close();
    else { s.dialog.removeAttribute("open"); s.stack = []; }
  }

  function rerender() {
    if (state && state.dialog && state.dialog.open && state.stack.length) render();
  }

  async function render() {
    const s = state;
    const key = s.stack[s.stack.length - 1];
    s.back.hidden = s.stack.length < 2;
    const card = parseCardKey(key);
    const doc = s.doc;
    s.body.replaceChildren(el(doc, "p", "famcard-note", "Loading…"));
    s.dialog.dataset.key = key;
    let json, failed = null;
    try {
      if (!s.tmdbKey) throw new Error("no TMDb key on this page");
      json = await s.get(tmdbUrl(card, s.tmdbKey));
    } catch (e) {
      // Still show what the page knows (name, the brain's summary) and the
      // rating buttons: rating mustn't depend on TMDb being up.
      failed = `Couldn't load the description from TMDb (${e && e.message ? e.message : e}). Close and open it again to retry.`;
      json = fallbackJson(s, card);
    }
    if (s.dialog.dataset.key !== key) return;   // opened something else meanwhile
    if (card.type === "title") renderTitle(s, card, json, failed);
    else renderPerson(s, card, json, failed);
  }

  // The bare minimum to draw a card without TMDb.
  function fallbackJson(s, card) {
    if (card.type === "title") {
      const b = findTitle(s.titles, card.key);
      const name = (b && b.name) || s.names.get(card.key) || card.key;
      return { id: card.id, title: name, name };
    }
    let name = s.names.get(card.key) || "";
    if (!name) {
      const hit = titlesWithPerson(s.titles, card.id)[0];
      const p = hit && hit.title.people.find(x => Number(x.id) === card.id);
      name = (p && p.name) || card.key;
    }
    return { id: card.id, name };
  }

  function renderTitle(s, card, json, failed) {
    const doc = s.doc;
    const brain = findTitle(s.titles, card.key);
    const v = titleView(json, card.kind, brain);
    // The rater's live rating wins; undefined means it has none, so the
    // brain's baked one (data.json) shows instead.
    const live = s.rater && s.rater.titleStatus ? s.rater.titleStatus(card.key) : undefined;
    const status = live !== undefined ? live : (brain && brain.seen ? brain.status : null);
    const score = s.scoreOf && brain ? s.scoreOf(brain) : null;
    s.dialog.setAttribute("aria-label", v.name);

    const frag = doc.createDocumentFragment();
    const head = el(doc, "div", "famcard-head");
    if (v.poster) {
      const p = el(doc, "img", "famcard-poster");
      p.src = v.poster; p.alt = ""; p.loading = "lazy";
      head.appendChild(p);
    }
    const hd = el(doc, "div", "famcard-headtext");
    hd.appendChild(el(doc, "h2", "famcard-name", v.name));
    const meta = [v.year, card.kind === "tv" ? "Show" : "Film",
      v.runtime ? `${v.runtime} min` : null, v.seasons ? `${v.seasons} season${v.seasons > 1 ? "s" : ""}` : null]
      .filter(Boolean).join(" · ");
    hd.appendChild(el(doc, "p", "famcard-meta", meta));
    if (v.genres.length) hd.appendChild(el(doc, "p", "famcard-meta", v.genres.join(", ")));
    const facts = el(doc, "div", "famcard-facts");
    for (const f of titleFacts(brain, status, score)) facts.appendChild(el(doc, "span", `famcard-fact famcard-fact-${f.k}`, f.text));
    hd.appendChild(facts);
    head.appendChild(hd);
    frag.appendChild(head);

    if (v.tagline) frag.appendChild(el(doc, "p", "famcard-tagline", v.tagline));
    if (failed) frag.appendChild(el(doc, "p", "famcard-note famcard-error", failed));
    else frag.appendChild(el(doc, "p", "famcard-desc", v.overview || "TMDb has no description for this."));

    const people = el(doc, "div", "famcard-people");
    const roleGroups = new Map();
    for (const m of v.makers) {
      if (!roleGroups.has(m.role)) roleGroups.set(m.role, []);
      roleGroups.get(m.role).push(m);
    }
    for (const [role, list] of roleGroups) people.appendChild(peopleRow(s, role, list.map(m => ({ id: m.id, name: m.name }))));
    if (v.cast.length) people.appendChild(peopleRow(s, "Starring", v.cast.map(c => ({ id: c.id, name: c.name, note: c.role }))));
    frag.appendChild(people);

    frag.appendChild(rateRow(s, {
      label: "Your rating",
      current: status,
      set: w => s.rater.setTitleStatus(card.key, w, v.name),
      key: card.key,
    }));

    const links = el(doc, "div", "famcard-links");
    const hub = el(doc, "a", "famcard-ext", "Title page");
    hub.href = HUB_TITLE_URL + card.key;
    links.appendChild(hub);
    if (v.imdbId) links.appendChild(extLink(doc, `https://www.imdb.com/title/${v.imdbId}/`, "IMDb"));
    links.appendChild(extLink(doc, `https://www.themoviedb.org/${card.kind}/${card.id}`, "TMDb"));
    frag.appendChild(links);
    s.body.replaceChildren(frag);
  }

  function peopleRow(s, label, list) {
    const doc = s.doc;
    const row = el(doc, "p", "famcard-row");
    row.appendChild(el(doc, "span", "famcard-rowlabel", label + " "));
    list.forEach((p, i) => {
      if (i) row.appendChild(doc.createTextNode(", "));
      const b = cardButton(doc, personKey(p.id), p.name);
      const r = s.rater && s.rater.personRating ? s.rater.personRating(p.id) : null;
      if (r) { b.dataset.rated = r; b.title = `You: ${LABELS[r] || r}`; }
      row.appendChild(b);
      if (p.note) row.appendChild(el(doc, "span", "famcard-dim", ` (${p.note})`));
    });
    return row;
  }

  function renderPerson(s, card, json, failed) {
    const doc = s.doc;
    const inBrain = titlesWithPerson(s.titles, card.id);
    const v = personView(json, inBrain, s.scoreOf);
    const rating = s.rater && s.rater.personRating ? s.rater.personRating(card.id) : null;
    s.dialog.setAttribute("aria-label", v.name);

    const frag = doc.createDocumentFragment();
    const head = el(doc, "div", "famcard-head");
    if (v.photo) {
      const p = el(doc, "img", "famcard-poster famcard-photo");
      p.src = v.photo; p.alt = ""; p.loading = "lazy";
      head.appendChild(p);
    }
    const hd = el(doc, "div", "famcard-headtext");
    hd.appendChild(el(doc, "h2", "famcard-name", v.name));
    const life = v.born ? (v.died ? `${v.born.slice(0, 4)}–${v.died.slice(0, 4)}` : `Born ${v.born.slice(0, 4)}`) : null;
    hd.appendChild(el(doc, "p", "famcard-meta", [v.dept, life, v.place].filter(Boolean).join(" · ")));
    const facts = el(doc, "div", "famcard-facts");
    if (rating) facts.appendChild(el(doc, "span", "famcard-fact famcard-fact-you", `You: ${LABELS[rating] || rating}`));
    facts.appendChild(el(doc, "span", "famcard-fact",
      v.brain.count
        ? `${v.brain.count} in your brain · ${v.brain.seen} seen · ${v.brain.loved} loved`
        : "None of their titles are in your brain"));
    hd.appendChild(facts);
    head.appendChild(hd);
    frag.appendChild(head);

    const desc = failed
      ? el(doc, "p", "famcard-note famcard-error", failed)
      : el(doc, "p", "famcard-desc", v.bioShort || "TMDb has no biography for them.");
    frag.appendChild(desc);
    if (v.bioMore) {
      const more = el(doc, "button", "famcard-more", "More");
      more.type = "button";
      more.addEventListener("click", () => { desc.textContent = v.bio; more.remove(); });
      frag.appendChild(more);
    }

    if (v.brain.picks.length) {
      frag.appendChild(titleRow(s, "Your best unseen", v.brain.picks.map(p => ({
        key: p.key, name: p.name,
        note: [p.year, p.roles.join(" & "), p.score != null ? `Brain ${Math.round(p.score * 100)}` : null].filter(Boolean).join(", "),
      }))));
    }
    if (v.knownFor.length) {
      frag.appendChild(titleRow(s, "Known for", v.knownFor.map(k => {
        const b = findTitle(s.titles, k.key);
        return { key: k.key, name: k.name, note: [k.year, b && b.seen ? "seen" : null].filter(Boolean).join(", ") };
      })));
    }

    frag.appendChild(rateRow(s, {
      label: "Rate them",
      current: rating,
      set: w => s.rater.setPersonRating(card.id, v.name, w),
      key: card.key,
    }));

    const links = el(doc, "div", "famcard-links");
    if (v.imdbId) links.appendChild(extLink(doc, `https://www.imdb.com/name/${v.imdbId}/`, "IMDb"));
    links.appendChild(extLink(doc, `https://www.themoviedb.org/person/${card.id}`, "TMDb"));
    frag.appendChild(links);
    s.body.replaceChildren(frag);
  }

  function titleRow(s, label, list) {
    const doc = s.doc;
    const row = el(doc, "div", "famcard-titles");
    row.appendChild(el(doc, "h3", "famcard-rowlabel", label));
    const ul = el(doc, "ul", "famcard-list");
    for (const t of list) {
      const li = doc.createElement("li");
      li.appendChild(cardButton(doc, t.key, t.name));
      if (t.note) li.appendChild(el(doc, "span", "famcard-dim", ` ${t.note}`));
      ul.appendChild(li);
    }
    row.appendChild(ul);
    return row;
  }

  // Five buttons and a Clear; the rater does the writing.
  function rateRow(s, o) {
    const doc = s.doc;
    const wrap = el(doc, "div", "famcard-rate");
    wrap.appendChild(el(doc, "span", "famcard-rowlabel", o.label));
    const group = el(doc, "div", "famcard-rate-btns");
    group.setAttribute("role", "group");
    group.setAttribute("aria-label", o.label);
    const note = el(doc, "p", "famcard-note famcard-rate-note");
    note.setAttribute("role", "status");
    const can = !!(s.rater && s.rater.canWrite && s.rater.canWrite());
    const buttons = [];
    const paint = cur => {
      for (const b of buttons) if (b.dataset.word) b.setAttribute("aria-pressed", String(b.dataset.word === cur));
    };
    const choose = async word => {
      const before = o.current;
      o.current = word;
      paint(word);
      note.textContent = "Saving…";
      let res;
      try { res = await o.set(word); } catch (e) { res = { ok: false, error: e }; }
      if (res && res.ok === false) {
        o.current = before;
        paint(before);
        if (res.reason === "nothing") { note.textContent = "There's no rating made here to clear."; return; }
        const msg = res.error && res.error.message ? res.error.message : (res.reason || "it wasn't saved");
        note.textContent = `Not saved: ${msg}`;
        return;
      }
      note.textContent = word ? `Saved: ${LABELS[word]}` : "Rating cleared";
      if (typeof doc.dispatchEvent === "function" && typeof global.CustomEvent === "function") {
        doc.dispatchEvent(new global.CustomEvent("famcard:rated", { detail: { key: o.key, value: word } }));
      }
    };
    for (const w of [...RATINGS, ""]) {
      const b = el(doc, "button", "famcard-rate-btn" + (w ? ` famcard-rate-${w}` : " famcard-rate-clear"), w ? LABELS[w] : "Clear");
      b.type = "button";
      b.dataset.word = w;
      b.disabled = !can;
      b.addEventListener("click", () => choose(w || null));
      buttons.push(b);
      group.appendChild(b);
    }
    paint(o.current);
    wrap.appendChild(group);
    if (!can) {
      note.textContent = "";
      const a = el(doc, "a", null, "Sign in on the brain to rate");
      a.href = BRAIN_HOME;
      note.appendChild(a);
    }
    wrap.appendChild(note);
    return wrap;
  }

  const API = {
    RATINGS, LABELS, CONSTS,
    parseCardKey, personKey, tmdbUrl, titleView, personView, shortBio, knownFor,
    titlesWithPerson, findTitle, titleFacts, createFetcher, fallbackJson,
    mount, open, close: closeCard,
  };

  global.FamilyCard = API;
  if (typeof module !== "undefined" && module.exports) module.exports = API;
})(typeof globalThis !== "undefined" ? globalThis : this);
