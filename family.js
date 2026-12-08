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
 *   - renders the family bar and a badge row with textContent only.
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

  // Kept equal to docs/sites.json by tests/js/family.test.js.
  const ORDER = ["hub", "brain", "planner", "prices", "bigscreen"];
  const SITES = {
    hub: { name: "Screen family", short: "Home", home: "/screen-family/", title_url: null, status: "live" },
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

  // Puts the family bar at the very top of <body>, once.
  function mountFamilyBar(doc, selfKey) {
    if (!doc || !doc.body || doc.querySelector(".family-bar")) return null;
    const bar = renderFamilyBar(doc, selfKey);
    doc.body.insertBefore(bar, doc.body.firstChild);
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
    LINKS_VERSION, LINKS_URL, ORDER, SITES,
    titleKey, parseKey, titleFromHash, titleUrl, isLinks,
    badgesFor, familyNav, loadLinks,
    renderFamilyBar, mountFamilyBar, renderBadgeRow,
  };

  global.Family = API;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = API;
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
