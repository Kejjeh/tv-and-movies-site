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
    return `<div class="${cls}" data-tmdb="${id}" data-kind="${k}"${src}>` +
      `<img alt="" decoding="async" referrerpolicy="no-referrer"></div>`;
  }

  // opts.observer: an IntersectionObserver-like {observe, unobserve}. Pages
  // pass one so a long list loads posters as they near the screen; its
  // callback calls the returned load(slot).
  function mountPosters(root, resolver, opts) {
    const observer = (opts && opts.observer) || null;
    function load(slot) {
      const img = slot.querySelector("img");
      const hide = () => { slot.hidden = true; };
      const known = slot.dataset.src;
      const p = known ? Promise.resolve(known)
        : resolver.resolve(Number(slot.dataset.tmdb), slot.dataset.kind);
      p.then(url => {
        if (!url || !img) return hide();
        img.onerror = hide;
        img.src = url;
      }, hide);
    }
    if (root) {
      for (const slot of root.querySelectorAll(".poster-slot:not([data-mounted])")) {
        slot.dataset.mounted = "1";
        if (!resolver && !slot.dataset.src) { slot.hidden = true; continue; }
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
      mount(root) { loader = mountPosters(root, resolver, { observer }); return loader; },
    };
  }

  const api = { createPosterResolver, metahubPoster, tmdbPoster, slotHtml, mountPosters, imdbIndex, forPage };
  global.Posters = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
