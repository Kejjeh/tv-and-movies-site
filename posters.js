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

  const api = { createPosterResolver, metahubPoster, tmdbPoster };
  global.Posters = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
