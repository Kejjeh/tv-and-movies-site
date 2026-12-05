/* Save from anywhere — `index.html?add=tt1234567` adds that IMDb title to the
 * universe queue (the Supabase `queue` table ingest_queue.py reads), the same
 * write Search's "+ Add to brain" makes. The bookmarklet (bookmarklet.js) opens
 * that URL from an IMDb or Letterboxd page.
 *
 * Pure: every effect is an injected dep, so the whole flow is tested in node.
 * The page glue (app.js) supplies the titles, sign-in state, TMDb lookup and
 * the outbox's submit — never StatusStore directly.
 *
 * Global for classic <script> pages; CommonJS export for `node --test`.
 */
(function (global) {
  "use strict";

  const TT_RE = /^tt\d{7,9}$/;

  // The one tt id in `?add=`, or null. Strict: anything but exactly one
  // well-formed id is refused, so nothing else from the URL reaches a lookup.
  function parseAddParam(search) {
    if (typeof search !== "string" || !search) return null;
    let values;
    try { values = new URLSearchParams(search).getAll("add"); } catch (_) { return null; }
    if (values.length !== 1) return null;
    return TT_RE.test(values[0]) ? values[0] : null;
  }

  function keyOf(tmdbId, kind) { return `${tmdbId}|${kind}`; }

  // deps: { titles, isLoggedIn(), findByImdbId(tt) -> {tmdb_id, kind, name}|null,
  //         submit(ops) -> {ok, error} }   (submit is the outbox's)
  // Resolves to { outcome, name?, error? } where outcome is one of
  // known | added | signin | notfound | error | failed | invalid.
  async function quickAdd(ttId, deps) {
    if (typeof ttId !== "string" || !TT_RE.test(ttId)) return { outcome: "invalid" };
    const titles = deps.titles || [];

    // Already in the brain: nothing to write, no network, no sign-in needed.
    const hit = titles.find(t => t.imdb_id === ttId);
    if (hit) return { outcome: "known", name: hit.name, title: hit };

    if (!deps.isLoggedIn()) return { outcome: "signin" };

    let found;
    try { found = await deps.findByImdbId(ttId); }
    catch (error) { return { outcome: "error", error }; }
    if (!found) return { outcome: "notfound" };

    // data.json can lack a title's imdb_id; match on the TMDb key too.
    const key = keyOf(found.tmdb_id, found.kind);
    const same = titles.find(t => keyOf(t.tmdb_id, t.kind) === key);
    if (same) return { outcome: "known", name: same.name, title: same };

    const result = await deps.submit([{
      op: "queueAdd", key,
      args: { tmdbId: found.tmdb_id, kind: found.kind, name: found.name },
    }]);
    if (result && result.ok) return { outcome: "added", name: found.name };
    return { outcome: "failed", name: found.name,
             error: (result && result.error) || new Error("not saved") };
  }

  function errText(e) { return (e && e.message) || String(e || "unknown error"); }

  function bannerText(r, ttId) {
    const name = r.name || ttId;
    switch (r.outcome) {
      case "added": return `Added ${name} to your queue.`;
      case "known": return `${name} is already in your brain.`;
      case "signin": return `Sign in to save ${ttId} — it will save when you come back from the login link.`;
      case "notfound": return `Couldn't find ${ttId} on TMDb.`;
      case "error": return `Couldn't look up ${ttId}: ${errText(r.error)}. Reload to try again.`;
      case "failed": return `Couldn't save ${name}: ${errText(r.error)}. Reload to try again.`;
      default: return `${ttId} isn't an IMDb title id.`;
    }
  }

  // Drop `?add=` once retrying can't help, so a reload doesn't re-add. Kept
  // while signed out (the magic link returns to this URL and saves it then)
  // and after a failure (a reload retries).
  function shouldStrip(r) {
    return ["added", "known", "notfound", "invalid"].includes(r.outcome);
  }

  function stripAddParam(pathname, search, hash) {
    const p = new URLSearchParams(search || "");
    p.delete("add");
    const q = p.toString();
    return pathname + (q ? `?${q}` : "") + (hash || "");
  }

  const API = { parseAddParam, quickAdd, bannerText, shouldStrip, stripAddParam };
  global.QuickAdd = API;
  if (typeof module !== "undefined" && module.exports) module.exports = API;
})(typeof window !== "undefined" ? window : globalThis);
