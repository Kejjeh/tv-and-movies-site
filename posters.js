/* Posters for the confirm cards: seeing the poster is how you remember
 * whether you've watched something.
 *
 * - IMDb id known (titles in data.json): metahub, the image service Stremio's
 *   own Cinemeta catalogs use. No API call.
 * - Otherwise: one TMDb details call (the site's read-only key, as
 *   tmdb-search.js uses) for poster_path, at most `concurrency` in flight,
 *   each title asked once per page and remembered in localStorage.
 * - A 404 or a title with no poster is remembered as "none". A network error
 *   or 5xx is not: it's transient, so the next page load asks again.
 *
 * Pure and dependency-injected (fetch, storage) so it's tested under
 * `node --test`; confirm.js is the glue. Exposed as a global for classic
 * <script> pages and as a CommonJS export.
 */
(function (global) {
  "use strict";

  const STORE_PREFIX = "poster:v1:";
  const NONE = "-";   // stored marker for "TMDb has no poster for this title"
  const KINDS = new Set(["tv", "movie"]);

  function metahubPoster(imdbId) {
    return /^tt\d+$/.test(imdbId || "")
      ? `https://images.metahub.space/poster/small/${imdbId}/img` : null;
  }

  function tmdbPoster(posterPath) {
    return posterPath ? `https://image.tmdb.org/t/p/w185${posterPath}` : null;
  }

  /* ---- Letter art: the drawn stand-in for a poster ----
     A big initial on one of six flat colours, chosen by the title's name so a
     title always gets the same one. It sits under the real image (so it is
     also the loading state and the no-poster fallback), and the "Letters"
     poster style shows it instead of the image. CSS draws it from
     data-initial / data-hue (styles.css). */
  const ART_HUES = 6;
  function posterArt(name) {
    const s = String(name == null ? "" : name).trim().replace(/^(the|a|an)\s+/i, "");
    const m = s.match(/[\p{L}\p{N}]/u);
    if (!m) return null;
    let h = 0;
    for (const ch of s) h = (h * 31 + ch.codePointAt(0)) >>> 0;
    return { initial: m[0].toUpperCase(), hue: h % ART_HUES };
  }

  // A bigger rendition of a poster URL this module produced (the home hero).
  function largePoster(url) {
    return String(url || "")
      .replace("images.metahub.space/poster/small/", "images.metahub.space/poster/medium/")
      .replace("image.tmdb.org/t/p/w185/", "image.tmdb.org/t/p/w500/");
  }

  /* ---- Poster style: "real" images or "letter" art, remembered per browser. */
  const STYLE_KEY = "posterStyle:v1";
  const STYLES = ["real", "letter"];
  function readStyle(storage) {
    try {
      const v = storage ? storage.getItem(STYLE_KEY) : null;
      return STYLES.includes(v) ? v : "real";
    } catch (_) { return "real"; }
  }
  function writeStyle(storage, style) {
    const v = STYLES.includes(style) ? style : "real";
    try { if (storage) storage.setItem(STYLE_KEY, v); } catch (_) { /* private mode */ }
    return v;
  }

  function createPosterResolver(opts) {
    const fetchFn = opts.fetch;
    const apiKey = opts.apiKey || "";
    const storage = opts.storage || null;
    const imdbFor = opts.imdbFor || (() => null);
    const limit = Math.max(1, opts.concurrency || 4);
    const pending = new Map();   // key -> Promise<url|null>
    let active = 0;
    const waiting = [];

    function readStore(k) {
      try { return storage ? storage.getItem(STORE_PREFIX + k) : null; } catch (_) { return null; }
    }
    function writeStore(k, v) {
      try { if (storage) storage.setItem(STORE_PREFIX + k, v); } catch (_) { /* private mode */ }
    }

    async function slot(task) {
      if (active >= limit) await new Promise(r => waiting.push(r));
      active++;
      try { return await task(); } finally {
        active--;
        const next = waiting.shift();
        if (next) next();
      }
    }

    async function fromTmdb(tmdbId, kind, k) {
      const url = `https://api.themoviedb.org/3/${kind}/${tmdbId}?api_key=${encodeURIComponent(apiKey)}`;
      let resp;
      try {
        resp = await slot(() => fetchFn(url));
      } catch (_) {
        return null;                          // offline / blocked: ask again later
      }
      if (resp.status === 404) { writeStore(k, NONE); return null; }
      if (!resp.ok) return null;              // 429 / 5xx: transient, not remembered
      let body;
      try { body = await resp.json(); } catch (_) { return null; }
      const poster = tmdbPoster(body && body.poster_path);
      writeStore(k, poster || NONE);
      return poster;
    }

    function resolve(tmdbId, kind) {
      if (!KINDS.has(kind) || !tmdbId) return Promise.resolve(null);
      const k = `${kind}:${tmdbId}`;
      if (pending.has(k)) return pending.get(k);
      let p;
      const viaImdb = metahubPoster(imdbFor(tmdbId, kind));
      const stored = readStore(k);
      if (viaImdb) p = Promise.resolve(viaImdb);
      else if (stored === NONE) p = Promise.resolve(null);
      else if (stored) p = Promise.resolve(stored);
      else if (!apiKey) p = Promise.resolve(null);
      else p = fromTmdb(tmdbId, kind, k);
      pending.set(k, p);
      return p;
    }

    return { resolve };
  }

  /* ---- Slots: one poster box, the same on every page that lists titles ----
     A page writes slotHtml() into its card, then calls mountPosters(root)
     after rendering. Each slot is filled once (a re-render's second call
     skips it); a slot with a known URL (data-src, e.g. a TMDb search hit's
     poster_path) needs no lookup; no poster, a failed lookup or a broken
     image hides the slot, and the card reads as before. */

  const escAttr = s => String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;")
    .replace(/</g, "&lt;").replace(/>/g, "&gt;");

  function slotHtml(tmdbId, kind, opts) {
    const o = opts || {};
    const id = Number(tmdbId) || 0;
    const k = KINDS.has(kind) ? kind : "";
    const cls = "poster-slot" + (o.extraClass ? " " + escAttr(o.extraClass) : "");
    const src = o.src ? ` data-src="${escAttr(o.src)}"` : "";
    const a = o.name ? posterArt(o.name) : null;
    const art = a ? ` data-initial="${escAttr(a.initial)}" data-hue="${a.hue}"` : "";
    const size = o.large ? ' data-size="large"' : "";
    return `<div class="${cls}" data-tmdb="${id}" data-kind="${k}"${src}${art}${size}>` +
      `<img alt="" decoding="async" referrerpolicy="no-referrer"></div>`;
  }

  // opts.observer: an IntersectionObserver-like {observe, unobserve}. Pages
  // pass one so a long list loads posters as they near the screen; its
  // callback calls the returned load(slot).
  function mountPosters(root, resolver, opts) {
    const observer = (opts && opts.observer) || null;
    // Letters mode: a slot that can show letter art downloads nothing until
    // the page switches back and calls load(slot) again.
    const deferred = (opts && opts.deferred) || (() => false);
    function load(slot) {
      if (slot.dataset.initial && deferred()) { slot.dataset.deferred = "1"; return; }
      delete slot.dataset.deferred;
      const img = slot.querySelector("img");
      // No image to show: a slot with letter art keeps it, any other hides.
      const hide = () => { if (slot.dataset.initial) slot.dataset.art = "1"; else slot.hidden = true; };
      const known = slot.dataset.src;
      const p = known ? Promise.resolve(known)
        : resolver.resolve(Number(slot.dataset.tmdb), slot.dataset.kind);
      p.then(url => {
        if (!url || !img) return hide();
        img.onerror = hide;
        img.src = slot.dataset.size === "large" ? largePoster(url) : url;
      }, hide);
    }
    if (root) {
      for (const slot of root.querySelectorAll(".poster-slot:not([data-mounted])")) {
        slot.dataset.mounted = "1";
        if (!resolver && !slot.dataset.src) {
          if (slot.dataset.initial) slot.dataset.art = "1"; else slot.hidden = true;
          continue;
        }
        if (observer) observer.observe(slot); else load(slot);
      }
    }
    return { load };
  }

  function imdbIndex(titles) {
    const m = new Map();
    for (const t of titles || []) if (t && t.imdb_id) m.set(`${t.tmdb_id}|${t.kind}`, t.imdb_id);
    return m;
  }

  /* Browser glue shared by the pages: a resolver over data.json's IMDb ids
     plus an observer that loads a slot when it is within 600px of the screen.
     page.mount(root) after each render. */
  function forPage(titles) {
    const imdb = imdbIndex(titles);
    let storage = null;
    try { storage = global.localStorage; } catch (_) { /* blocked */ }
    const resolver = createPosterResolver({
      fetch: url => global.fetch(url),
      apiKey: global.TMDB_API_KEY || "",
      storage,
      imdbFor: (id, kind) => imdb.get(`${id}|${kind}`) || null,
    });
    let loader = null, observer = null;
    const lettersOn = () => !!(global.document && global.document.documentElement.dataset.posters === "letter");
    // Back to Posters: load the slots Letters mode held back.
    if (global.document) {
      global.document.addEventListener("posters:style", () => {
        if (lettersOn() || !loader) return;
        for (const slot of global.document.querySelectorAll(".poster-slot[data-deferred]")) loader.load(slot);
      });
    }
    if ("IntersectionObserver" in global) {
      observer = new global.IntersectionObserver(entries => {
        for (const e of entries) {
          if (!e.isIntersecting) continue;
          observer.unobserve(e.target);
          loader.load(e.target);
        }
      }, { rootMargin: "600px 0px" });
    }
    return {
      resolver,
      mount(root) {
        loader = mountPosters(root, resolver, { observer, deferred: lettersOn });
        return loader;
      },
    };
  }

  /* The header's Posters / Letters switch. Only pages that load this file get
     one. The choice is an attribute on <html>; CSS does the rest, so flipping
     it needs no re-render. */
  function initStyleToggle(doc, storage) {
    const root = doc.documentElement;
    root.dataset.posters = readStyle(storage);
    const row = doc.querySelector(".header-row");
    if (!row || row.querySelector(".poster-toggle")) return;
    const box = doc.createElement("div");
    box.className = "poster-toggle";
    box.setAttribute("role", "group");
    box.setAttribute("aria-label", "Poster style");
    box.innerHTML = '<button type="button" data-style="real">Posters</button>' +
      '<button type="button" data-style="letter">Letters</button>';
    const paint = () => {
      for (const b of box.querySelectorAll("button")) {
        b.setAttribute("aria-pressed", String(b.dataset.style === root.dataset.posters));
      }
    };
    box.addEventListener("click", e => {
      const b = e.target.closest && e.target.closest("button[data-style]");
      if (!b) return;
      root.dataset.posters = writeStyle(storage, b.dataset.style);
      paint();
      doc.dispatchEvent(new (global.CustomEvent || Event)("posters:style"));
    });
    paint();
    row.insertBefore(box, row.querySelector("#auth"));
  }
  if (global.document && global.document.querySelector) {
    let storage = null;
    try { storage = global.localStorage; } catch (_) { /* blocked */ }
    initStyleToggle(global.document, storage);
  }

  const api = { createPosterResolver, metahubPoster, tmdbPoster, slotHtml, mountPosters, imdbIndex, forPage,
                posterArt, largePoster, readStyle, writeStyle };
  global.Posters = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
