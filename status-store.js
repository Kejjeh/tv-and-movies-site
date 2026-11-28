/* Status store — read/write your seen-title statuses in Supabase, and merge
 * them over the shipped data.json on load.
 *
 * The anon key is public by design; row-level security lets anyone read your
 * taste but only the logged-in owner write. The pure merge (applyStatuses) is
 * unit-tested under node; the Supabase I/O runs in the browser only.
 *
 * Exposed as a global for classic <script> pages and as a CommonJS export for
 * `node --test`.
 */
(function (global) {
  "use strict";

  function statusKey(tmdbId, kind) {
    return `${tmdbId}|${kind}`;
  }

  // Overlay value for "this title's site rating was removed". A frozen
  // singleton, compared by identity: no server row can ever equal it.
  const CLEARED = Object.freeze({ cleared: true });

  /* Can this title's rating be removed from the site — and will removing it
   * actually un-rate it?
   *
   * There has to be a live row to delete (a status-map entry that isn't
   * already CLEARED). And the nightly bake has to honour the delete:
   * unsee_removed() only resets titles that are seen in brain.db WITH a
   * source. A hand-curated seen.yaml title (seen, source NULL in data.json)
   * keeps its baked status no matter what happens in Supabase, so offering
   * "Clear" there would promise something the bake never does. A title that
   * is unseen in data.json, or absent from it, was rated since the last bake:
   * deleting its row means sync never applies it.
   *
   * On-site ratings are sent with source 'manual' (since 2026-11-28, #17
   * option A), so they stay clearable after the bake. Ratings sent before that
   * had no source; any not backfilled in Supabase still bake as seen + source
   * NULL, and this hides Clear on them. Kejjeh/tv-and-movies-brain#17. */
  function canClear(rawTitle, statusMap, key) {
    if (!statusMap.has(key) || statusMap.get(key) === CLEARED) return false;
    if (!rawTitle || !rawTitle.seen) return true;
    return rawTitle.source != null;
  }

  // Merge stored statuses over the title list. A stored status marks the title
  // seen and derives `loved`. Returns a new array; inputs are not mutated.
  //
  // Map values are {status, source} rows (loadStatuses) — source flows onto
  // the merged title so a passive import (ok + '*-watched') stays passive
  // client-side instead of calibrating the taste profile until the next bake.
  // A plain-string value (the optimistic one-tap edit path) means an explicit
  // on-site rating: hand-curated by design, so source clears to null.
  //
  // CLEARED means the site rating was removed. data.json still says seen until
  // the nightly bake, so the title is shown the way sync_statuses'
  // unsee_removed() will leave it: an unseen candidate, status 'ok', no source.
  function applyStatuses(titles, statusMap) {
    return titles.map(t => {
      const v = statusMap.get(statusKey(t.tmdb_id, t.kind));
      if (v == null) return t;
      if (v === CLEARED) return { ...t, seen: false, status: "ok", loved: false, source: null };
      const s = typeof v === "string" ? v : v.status;
      const source = typeof v === "string" ? null : (v.source != null ? v.source : null);
      return { ...t, seen: true, status: s, loved: s === "loved", source };
    });
  }

  // Rows -> Map keyed by statusKey, keeping provenance. Pure; unit-tested.
  function statusMapFromRows(rows) {
    const map = new Map();
    for (const r of rows) {
      map.set(statusKey(r.tmdb_id, r.kind),
        { status: r.status, source: r.source != null ? r.source : null });
    }
    return map;
  }

  // ---- Supabase I/O (browser only) ------------------------------------
  let client = null;

  function init(url, anonKey) {
    if (!global.supabase) throw new Error("supabase-js not loaded");
    client = global.supabase.createClient(url, anonKey);
    return client;
  }

  // Page past Supabase/PostgREST's default 1000-row cap so a large seen-set
  // isn't silently truncated on load.
  const PAGE_SIZE = 1000;

  async function loadAllRows(table, columns) {
    const out = [];
    let from = 0;
    for (;;) {
      const { data, error } = await client
        .from(table).select(columns).range(from, from + PAGE_SIZE - 1);
      if (error) throw error;
      out.push(...data);
      if (data.length < PAGE_SIZE) return out;
      from += PAGE_SIZE;
    }
  }

  async function loadStatuses() {
    // Prefer the provenance-carrying select; fall back to the pre-migration
    // shape (no source column -> PostgREST 400) so an un-migrated table
    // degrades to source-less rows instead of losing the whole overlay.
    // setStatus below makes the same allowance when writing.
    try {
      return statusMapFromRows(await loadAllRows("statuses", "tmdb_id,kind,status,source"));
    } catch (_) {
      return statusMapFromRows(await loadAllRows("statuses", "tmdb_id,kind,status"));
    }
  }

  async function setStatus(tmdbId, kind, status, source) {
    const row = { tmdb_id: tmdbId, kind, status, updated_at: new Date().toISOString() };
    // Only send `source` when given — omit it so a pre-migration table (no
    // source column) still accepts the upsert.
    if (source != null) row.source = source;
    const { error } = await client.from("statuses").upsert(row);
    if (error) throw error;
  }

  async function clearStatus(tmdbId, kind) {
    const { error } = await client.from("statuses").delete().match({ tmdb_id: tmdbId, kind });
    if (error) throw error;
  }

  // ---- Not-seen / skip (confirm-queue) --------------------------------
  // Records "I haven't seen this" so the confirm queue stops re-surfacing it.
  async function markSkipped(tmdbId, kind) {
    const { error } = await client
      .from("not_seen")
      .upsert({ tmdb_id: tmdbId, kind, marked_at: new Date().toISOString() });
    if (error) throw error;
  }

  // The set of "tmdb_id|kind" keys the user has marked not-seen. Resilient to
  // the table not existing yet (returns an empty set before the migration).
  async function loadSkips() {
    try {
      const rows = await loadAllRows("not_seen", "tmdb_id,kind");
      const set = new Set();
      for (const r of rows) set.add(statusKey(r.tmdb_id, r.kind));
      return set;
    } catch (_) {
      return new Set();
    }
  }

  // Queue a universe title for the reconcile job to ingest into brain.db.
  //
  // ignoreDuplicates (ON CONFLICT DO NOTHING) rather than a merging upsert:
  // re-queuing a title already in the queue has nothing to update — ingest
  // reads only (tmdb_id, kind) — and a merging upsert needs an UPDATE policy
  // the documented `queue` table never had (SETUP.md creates read/insert/
  // delete only). Without this, confirming a title queued earlier is refused
  // with RLS 42501 and the whole confirm, rating included, is lost.
  async function queueAdd(tmdbId, kind, name) {
    const { error } = await client
      .from("queue")
      .upsert({ tmdb_id: tmdbId, kind, name, requested_at: new Date().toISOString() },
              { ignoreDuplicates: true });
    if (error) throw error;
  }

  // Fire the GitHub reconcile workflow via the "reconcile" Edge Function. The
  // user's session is passed automatically; the GitHub token stays server-side.
  async function triggerReconcile() {
    const { data, error } = await client.functions.invoke("reconcile", { body: {} });
    if (error) throw error;
    return data;
  }

  // ---- Auth (magic link) ----------------------------------------------
  async function signIn(email) {
    const { error } = await client.auth.signInWithOtp({
      email,
      options: { emailRedirectTo: global.location ? global.location.href : undefined },
    });
    if (error) throw error;
  }

  async function signOut() {
    await client.auth.signOut();
  }

  async function currentUser() {
    const { data } = await client.auth.getUser();
    return (data && data.user) || null;
  }

  // ---- data.json freshness (browser only) ------------------------------
  // The identity of a data.json response: ETag, else Last-Modified. null when
  // the server sends neither, which makes the freshness check "can't tell".
  function dataStamp(response) {
    if (!response || !response.headers) return null;
    return response.headers.get("ETag") || response.headers.get("Last-Modified") || null;
  }

  // Is the data.json this page loaded (`stamp`) still the deployed one?
  // true / false, or null when it can't be told (offline, no header). A HEAD
  // is never handled by the service worker, and no-store skips the HTTP cache.
  async function isDataCurrent(stamp) {
    if (!stamp) return null;
    try {
      const r = await fetch("data.json", { method: "HEAD", cache: "no-store" });
      if (!r.ok) return null;
      const now = dataStamp(r);
      return now == null ? null : now === stamp;
    } catch (_) {
      return null;
    }
  }

  // The transport the durable outbox (write-queue.js) drives: one entry per
  // op name, each taking the flat args the queue persists. Keeping the
  // arg-shape mapping here means the outbox never learns Supabase's API.
  function writeTransport() {
    return {
      setStatus: a => setStatus(a.tmdbId, a.kind, a.status, a.source),
      clearStatus: a => clearStatus(a.tmdbId, a.kind),
      queueAdd: a => queueAdd(a.tmdbId, a.kind, a.name),
      markSkipped: a => markSkipped(a.tmdbId, a.kind),
    };
  }

  const API = {
    statusKey, CLEARED, canClear, applyStatuses, statusMapFromRows, writeTransport,
    init, loadStatuses, setStatus, clearStatus, queueAdd, triggerReconcile,
    markSkipped, loadSkips, dataStamp, isDataCurrent,
    signIn, signOut, currentUser,
  };
  global.StatusStore = API;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = API;
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
