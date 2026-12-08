/* family.js: the shared spine of the screen family.
 *
 * Canonical copy: Kejjeh/screen-family docs/family.js. Every member site keeps
 * a byte-identical copy, and each member's CI fails when its copy drifts.
 * Edit it here, then copy it everywhere in the same change.
 *
 * What it does:
 *   - names the sites in the family (SITES, ORDER) for the family bar;
 *   - reads and writes the shared title key, "kind:tmdbId" (movie:550, tv:1396);
 *   - turns the links.json index into "Elsewhere" badges for one title;
 *   - renders the family bar and a badge row with textContent only;
 *   - puts a Find box in the family bar ("/" opens it) that searches the
 *     family's names.json and opens a title's page on the hub;
 *   - keeps two family-wide settings in localStorage, shared by every site
 *     on this origin: the streaming services you pay for, and the titles
 *     you opened recently (local only, never uploaded).
 *
 * Rules (from the plan): badges are labels side by side, never a combined
 * score. loadLinks never throws: a site that can't load the index works as
 * before, just without badges.
 *
 * Exposed as the global `Family` for classic <script> pages and as a
 * CommonJS export for `node --test`.
 */
(function (global) {
  "use strict";

  const LINKS_VERSION = 1;
  const LINKS_URL = "/screen-family/links.json";
  const NAMES_URL = "/screen-family/names.json";
  const SERVICES_KEY = "family.myServices";
  const RECENT_KEY = "family.recent";
  const RECENT_MAX = 20;
  const FIND_MAX = 8;

  // Kept equal to docs/sites.json by tests/js/family.test.js.
  const ORDER = ["hub", "brain", "planner", "prices", "bigscreen"];
  const SITES = {
    hub: { name: "Screen family", short: "Home", home: "/screen-family/", title_url: "/screen-family/#title={title}", status: "live" },
    brain: { name: "TV & Movies Brain", short: "Brain", home: "/tv-and-movies-site/", title_url: "/tv-and-movies-site/search.html#title={title}", status: "live" },
    planner: { name: "Stream planner", short: "Planner", home: "/stream-planner/", title_url: "/stream-planner/#title={title}", status: "live" },
    prices: { name: "Film price watch", short: "Prices", home: "/film-price-watch/", title_url: "/film-price-watch/#title={title}", status: "planned" },
    bigscreen: { name: "Big screen", short: "Big screen", home: "/big-screen/", title_url: "/big-screen/#title={title}", status: "planned" },
  };

  const KEY_RE = /^(movie|tv):([1-9][0-9]{0,9})$/;

  // "movie", 550 -> "movie:550"; anything else -> null.
  function titleKey(kind, id) {
    const key = `${kind}:${id}`;
    return KEY_RE.test(key) ? key : null;
  }

  // "movie:550" -> {kind: "movie", id: 550}; anything else -> null.
  function parseKey(key) {
    const m = KEY_RE.exec(String(key || ""));
    return m ? { kind: m[1], id: Number(m[2]) } : null;
  }

  // Reads "#title=movie:550" (other hash params may sit beside it, joined by
  // "&"). Refuses anything that isn't a well-formed key.
  function titleFromHash(hash) {
    const body = String(hash || "").replace(/^#/, "");
    for (const part of body.split("&")) {
      const eq = part.indexOf("=");
      if (eq < 0 || part.slice(0, eq) !== "title") continue;
      let value;
      try { value = decodeURIComponent(part.slice(eq + 1)); } catch (_) { return null; }
      return KEY_RE.test(value) ? value : null;
    }
    return null;
  }

  // The link that opens `key` on `siteKey`, or null when that site has no
  // per-title page or the key is malformed.
  function titleUrl(siteKey, key) {
    const site = SITES[siteKey];
    if (!site || !site.title_url || !KEY_RE.test(key)) return null;
    return site.title_url.replace("{title}", encodeURIComponent(key));
  }

  function isLinks(x) {
    return !!x && typeof x === "object" && x.version === LINKS_VERSION &&
      !!x.titles && typeof x.titles === "object" && !Array.isArray(x.titles);
  }

  // One badge per other live site that knows the title, in family order.
  // `selfKeys` is the calling site's key (or keys): it never badges itself.
  function badgesFor(links, key, selfKeys) {
    if (!isLinks(links) || !KEY_RE.test(key)) return [];
    const self = new Set([].concat(selfKeys || []));
    const entry = links.titles[key];
    if (!entry || typeof entry !== "object") return [];
    const out = [];
    for (const siteKey of ORDER) {
      if (self.has(siteKey)) continue;
      const site = SITES[siteKey];
      const label = entry[siteKey];
      if (!site || site.status !== "live" || typeof label !== "string" || !label) continue;
      const href = titleUrl(siteKey, key);
      if (!href) continue;
      out.push({ site: siteKey, name: site.short, label, href });
    }
    return out;
  }

  // The family bar's links: every live site, the caller's marked current.
  function familyNav(selfKey) {
    return ORDER
      .filter(k => SITES[k].status === "live")
      .map(k => ({ site: k, name: SITES[k].short, href: SITES[k].home, current: k === selfKey }));
  }

  // Fetches links.json. Never throws: on any failure it resolves to null and
  // the caller shows no badges. `fetchFn` is injectable for tests.
  async function loadLinks(fetchFn, url) {
    const f = fetchFn || (typeof fetch === "function" ? fetch : null);
    if (!f) return null;
    try {
      const r = await f(url || LINKS_URL);
      if (!r || !r.ok) return null;
      const data = await r.json();
      return isLinks(data) ? data : null;
    } catch (_) {
      return null;
    }
  }


  // ---- names.json: the family's title names, for search ----
  // {"version": 1, "titles": [["movie:550", "Fight Club", 1999], ...]}

  function isNames(x) {
    return !!x && typeof x === "object" && x.version === LINKS_VERSION && Array.isArray(x.titles);
  }

  // Fetches names.json. Never throws: null on any failure.
  async function loadNames(fetchFn, url) {
    const f = fetchFn || (typeof fetch === "function" ? fetch : null);
    if (!f) return null;
    try {
      const r = await f(url || NAMES_URL);
      if (!r || !r.ok) return null;
      const data = await r.json();
      return isNames(data) ? data : null;
    } catch (_) {
      return null;
    }
  }

  // Lower case, accents and punctuation dropped: "Amélie!" -> "amelie".
  function normalise(s) {
    return String(s || "").toLowerCase().normalize("NFKD")
      .replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9 ]/g, "").replace(/\s+/g, " ").trim();
  }

  // Titles whose name contains the query: names starting with it first, then
  // shorter names, then newer. [{key, name, year}], at most `limit`.
  function searchNames(names, query, limit) {
    const q = normalise(query);
    if (!isNames(names) || q.length < 2) return [];
    const hits = [];
    for (const row of names.titles) {
      if (!Array.isArray(row) || !KEY_RE.test(row[0]) || typeof row[1] !== "string") continue;
      const n = normalise(row[1]);
      const at = n.indexOf(q);
      if (at < 0) continue;
      hits.push({ key: row[0], name: row[1], year: typeof row[2] === "number" ? row[2] : null, starts: at === 0, len: n.length });
    }
    hits.sort((a, b) => (a.starts === b.starts ? 0 : a.starts ? -1 : 1) || a.len - b.len || (b.year || 0) - (a.year || 0));
    return hits.slice(0, limit || FIND_MAX).map(({ key, name, year }) => ({ key, name, year }));
  }

  // ---- Family-wide settings (localStorage, same origin for every site) ----

  function storageOf(storage) {
    if (storage) return storage;
    try { return global.localStorage || null; } catch (_) { return null; }
  }

  function readJson(storage, key) {
    const st = storageOf(storage);
    if (!st) return null;
    try { const raw = st.getItem(key); return raw === null ? null : JSON.parse(raw); } catch (_) { return null; }
  }

  function writeJson(storage, key, value) {
    const st = storageOf(storage);
    if (!st) return false;
    try {
      if (value === null) st.removeItem(key); else st.setItem(key, JSON.stringify(value));
      return true;
    } catch (_) {
      return false;
    }
  }

  function cleanNames(list) {
    if (!Array.isArray(list)) return null;
    const out = [];
    for (const n of list) {
      if (typeof n !== "string" || !n.trim() || n.length > 60) return null;
      if (!out.includes(n.trim())) out.push(n.trim());
    }
    return out;
  }

  // The services you pay for, as set on any family site:
  // {names: ["Apple TV", "Peacock"], match: ["Apple TV", "Peacock", "Peacock Premium+"]}.
  // `names` are for labels; `match` holds every provider name that counts
  // (aliases included). null when never set or unreadable: callers then use
  // their own default. An empty list is a real answer ("none").
  function getMyServices(storage) {
    const v = readJson(storage, SERVICES_KEY);
    if (!v || typeof v !== "object") return null;
    const names = cleanNames(v.names), match = cleanNames(v.match);
    if (!names || !match) return null;
    for (const n of names) if (!match.includes(n)) match.push(n);
    return { names, match };
  }

  // Saves the services; `match` defaults to the names. null clears the
  // setting. Returns true when saved.
  function setMyServices(names, match, storage) {
    if (names === null) return writeJson(storage, SERVICES_KEY, null);
    const n = cleanNames(names), m = cleanNames(match || names);
    if (!n || !m) return false;
    for (const x of n) if (!m.includes(x)) m.push(x);
    return writeJson(storage, SERVICES_KEY, { names: n, match: m });
  }

  // True when any of a title's providers is one of yours.
  function onMyServices(providers, mine) {
    if (!mine || !Array.isArray(mine.match) || !Array.isArray(providers)) return false;
    return providers.some(p => mine.match.includes(p));
  }

  // Titles opened by #title= on any family site, newest first: [{key, at}].
  function recentTitles(storage) {
    const v = readJson(storage, RECENT_KEY);
    if (!Array.isArray(v)) return [];
    return v.filter(x => x && KEY_RE.test(x.key) && typeof x.at === "string").slice(0, RECENT_MAX);
  }

  function rememberTitle(key, storage, now) {
    if (!KEY_RE.test(key)) return false;
    const at = (now || new Date()).toISOString();
    const list = [{ key, at }].concat(recentTitles(storage).filter(x => x.key !== key)).slice(0, RECENT_MAX);
    return writeJson(storage, RECENT_KEY, list);
  }

  function clearRecent(storage) {
    return writeJson(storage, RECENT_KEY, null);
  }

  // ---- DOM helpers (textContent only; no HTML from data is ever parsed) ----

  // <nav class="family-bar"> with one link per live site.
  function renderFamilyBar(doc, selfKey) {
    const nav = doc.createElement("nav");
    nav.className = "family-bar";
    nav.setAttribute("aria-label", "Screen family sites");
    for (const item of familyNav(selfKey)) {
      const a = doc.createElement("a");
      a.href = item.href;
      a.textContent = item.name;
      if (item.current) { a.className = "current"; a.setAttribute("aria-current", "site"); }
      nav.appendChild(a);
    }
    return nav;
  }

  // The Find box in the family bar: a button that opens a search over
  // names.json (loaded on first use); each result opens the title's page on
  // the hub. "/" opens it from anywhere but a text field; Escape closes it.
  function attachFind(doc, bar, fetchFn) {
    const wrap = doc.createElement("div");
    wrap.className = "family-find";
    const btn = doc.createElement("button");
    btn.type = "button";
    btn.className = "family-find-btn";
    btn.textContent = "Find a title";
    btn.setAttribute("aria-expanded", "false");
    btn.setAttribute("title", "Search the family (press /)");
    wrap.appendChild(btn);
    bar.appendChild(wrap);
    if (typeof btn.addEventListener !== "function") return wrap;

    let panel = null, input = null, list = null, names = null, loading = null;
    function close() {
      if (!panel) return;
      panel.hidden = true;
      btn.setAttribute("aria-expanded", "false");
    }
    function show(hits, note) {
      list.replaceChildren();
      for (const hit of hits) {
        const li = doc.createElement("li");
        const a = doc.createElement("a");
        a.href = titleUrl("hub", hit.key);
        a.textContent = hit.name;
        const meta = doc.createElement("span");
        meta.className = "family-find-meta";
        meta.textContent = ` ${hit.year || ""} ${hit.key.startsWith("tv:") ? "show" : "film"}`;
        a.appendChild(meta);
        li.appendChild(a);
        list.appendChild(li);
      }
      if (note) {
        const li = doc.createElement("li");
        li.className = "family-find-note";
        li.textContent = note;
        list.appendChild(li);
      }
    }
    async function update() {
      if (!names) {
        if (!loading) loading = loadNames(fetchFn);
        show([], "Loading titles\u2026");
        names = await loading;
        if (!names) { loading = null; show([], "Couldn't load the family's titles."); return; }
      }
      const q = input.value;
      const hits = searchNames(names, q);
      show(hits, normalise(q).length < 2 ? "Type two letters or more." : hits.length ? null : "No title in the family matches.");
    }
    function open() {
      if (!panel) {
        panel = doc.createElement("div");
        panel.className = "family-find-panel";
        input = doc.createElement("input");
        input.type = "search";
        input.placeholder = "Find a title in the family";
        input.setAttribute("aria-label", "Find a title in the family");
        input.setAttribute("autocomplete", "off");
        list = doc.createElement("ul");
        list.className = "family-find-results";
        panel.appendChild(input);
        panel.appendChild(list);
        wrap.appendChild(panel);
        input.addEventListener("input", update);
        input.addEventListener("keydown", (e) => {
          if (e.key === "Escape") { close(); btn.focus(); }
          if (e.key === "Enter") {
            const first = list.querySelector("a");
            if (first) { e.preventDefault(); first.click(); }
          }
        });
      }
      panel.hidden = false;
      btn.setAttribute("aria-expanded", "true");
      input.focus();
      update();
    }
    btn.addEventListener("click", () => (panel && !panel.hidden ? close() : open()));
    if (typeof doc.addEventListener === "function") {
      doc.addEventListener("keydown", (e) => {
        const t = e.target || {};
        const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName || "") || t.isContentEditable;
        if (e.key === "/" && !typing && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); open(); }
      });
      doc.addEventListener("click", (e) => { if (panel && !panel.hidden && !wrap.contains(e.target)) close(); });
    }
    return wrap;
  }

  // Remembers the title named by the page's #title=, now and on each change.
  function watchTitleHash(win, storage) {
    if (!win || !win.location || typeof win.addEventListener !== "function") return;
    const note = () => { const k = titleFromHash(win.location.hash); if (k) rememberTitle(k, storage); };
    note();
    win.addEventListener("hashchange", note);
  }

  // Puts the family bar at the very top of <body>, once, with the Find box,
  // and starts remembering titles opened by #title= on this page.
  function mountFamilyBar(doc, selfKey, opts) {
    if (!doc || !doc.body || doc.querySelector(".family-bar")) return null;
    const bar = renderFamilyBar(doc, selfKey);
    attachFind(doc, bar, opts && opts.fetch);
    doc.body.insertBefore(bar, doc.body.firstChild);
    watchTitleHash(doc.defaultView, opts && opts.storage);
    return bar;
  }

  // "Elsewhere: Planner On Netflix · Prices $4.99 to rent", or null when
  // there's nothing to show.
  function renderBadgeRow(doc, badges) {
    if (!badges || badges.length === 0) return null;
    const row = doc.createElement("div");
    row.className = "family-badges";
    const lead = doc.createElement("span");
    lead.className = "family-lead";
    lead.textContent = "Elsewhere:";
    row.appendChild(lead);
    for (const b of badges) {
      const a = doc.createElement("a");
      a.className = "family-badge";
      a.href = b.href;
      const name = doc.createElement("b");
      name.textContent = b.name;
      a.appendChild(name);
      a.appendChild(doc.createTextNode(" " + b.label));
      row.appendChild(a);
    }
    return row;
  }

  const API = {
    LINKS_VERSION, LINKS_URL, NAMES_URL, SERVICES_KEY, RECENT_KEY, ORDER, SITES,
    titleKey, parseKey, titleFromHash, titleUrl, isLinks,
    badgesFor, familyNav, loadLinks,
    isNames, loadNames, normalise, searchNames,
    getMyServices, setMyServices, onMyServices,
    recentTitles, rememberTitle, clearRecent,
    renderFamilyBar, mountFamilyBar, renderBadgeRow,
  };

  global.Family = API;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = API;
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
