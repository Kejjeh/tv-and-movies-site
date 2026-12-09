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

  // ---- Tonight rows (supabase/tonight.sql) — pure; unit-tested ---------
  // TonightCore speaks camelCase {tmdbId, season, episode, ...}; the tables
  // speak snake_case. These are the only translation between the two.
  const VERDICTS = ["hit", "fine", "meh"];
  const epKey = (id, s, e) => `${id}|${s}|${e}`;   // === TonightCore.epKey

  function rotationRow(e) {
    return {
      tmdb_id: e.tmdbId, name: e.name != null ? e.name : null, pace: e.pace || 2,
      position: e.position || 0, paused: !!e.paused,
      from_season: e.fromSeason != null ? e.fromSeason : null,
      from_episode: e.fromEpisode != null ? e.fromEpisode : null,
      updated_at: new Date().toISOString(),
    };
  }

  function rotationFromRows(rows) {
    return rows.map(r => ({
      tmdbId: r.tmdb_id, name: r.name, pace: r.pace, position: r.position, paused: !!r.paused,
      fromSeason: r.from_season != null ? r.from_season : null,
      fromEpisode: r.from_episode != null ? r.from_episode : null,
      addedAt: r.added_at,
    })).sort((a, b) => (a.position - b.position) || (a.tmdbId - b.tmdbId));
  }

  function feedbackRow(a) {
    if (!VERDICTS.includes(a.verdict)) throw new Error(`unknown verdict: ${a.verdict}`);
    return { tmdb_id: a.tmdbId, season: a.season, episode: a.episode, verdict: a.verdict,
             want_next: !!a.wantNext, rated_at: new Date().toISOString() };
  }

  function feedbackFromRows(rows) {
    const m = new Map();
    for (const r of rows) m.set(epKey(r.tmdb_id, r.season, r.episode), { verdict: r.verdict, wantNext: !!r.want_next });
    return m;
  }

  // checkin null = the owner tapped "skip, just pick". Local hour and weekday
  // are stored as the phone saw them: they are what phase 2 learns from.
  function checkinRow({ id, at, checkin, shortOnly, lineup }) {
    return {
      id, at: at.toISOString(),
      energy: checkin ? checkin.energy : null, want: checkin ? checkin.want : null,
      skipped: !checkin, short_only: !!shortOnly,
      local_hour: at.getHours(), local_dow: at.getDay(), lineup: lineup || null,
    };
  }

  function watchesFromRows(rows) {
    return rows.map(r => ({ tmdbId: r.tmdb_id, season: r.season, episode: r.episode,
                            watchedAt: r.watched_at, source: "manual" }));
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

  // ---- Tone votes (Confirm page, Tone tab; supabase/tone_votes.sql) ---
  // Same mood list as sync_statuses.TONES; the table's check constraints
  // refuse anything else. Refused here too, with Postgres's own "invalid
  // value" code (22023) so the outbox dead-letters it at once instead of
  // retrying a write that can never succeed.
  const TONES = ["cerebral", "dystopian", "paranoid", "antihero", "animation-dark", "surreal"];
  const TONE_VERDICTS = ["yes", "no"];

  function toneVoteRow(a) {
    const bad = m => Object.assign(new Error(m), { code: "22023" });
    if (!TONES.includes(a.tone)) throw bad(`unknown tone: ${a.tone}`);
    if (!TONE_VERDICTS.includes(a.verdict)) throw bad(`unknown verdict: ${a.verdict}`);
    return { tmdb_id: a.tmdbId, kind: a.kind, tone: a.tone, verdict: a.verdict,
             voted_at: new Date().toISOString() };
  }

  // Map `${tmdb_id}|${kind}|${tone}` (ConfirmActions.toneKey) -> {verdict, at},
  // so the Answered view can show each answer, newest first.
  function toneVotesFromRows(rows) {
    return new Map(rows.map(r => [`${r.tmdb_id}|${r.kind}|${r.tone}`,
                                  { verdict: r.verdict, at: r.voted_at }]));
  }

  // Resilient to the table not existing yet, like loadSkips: no votes yet.
  async function loadToneVotes() {
    try { return toneVotesFromRows(await loadAllRows("tone_votes", "tmdb_id,kind,tone,verdict,voted_at")); }
    catch (_) { return new Map(); }
  }

  // ---- Person ratings (the family card; supabase/person_ratings.sql) ----
  // One row per TMDb person, the same five words as a title's status. Keys
  // on the page are "person:<id>", the family card's key. Refused here, like
  // a bad tone vote, with 22023 so the outbox dead-letters it at once.
  const PERSON_RATINGS = ["loved", "liked", "ok", "disliked", "hated"];

  function personKey(personId) { return `person:${personId}`; }

  function personIdOf(a) {
    const id = Number(a.personId);
    if (!Number.isInteger(id) || id <= 0) {
      throw Object.assign(new Error(`bad person id: ${a.personId}`), { code: "22023" });
    }
    return id;
  }

  function personRatingRow(a) {
    const id = personIdOf(a);
    if (!PERSON_RATINGS.includes(a.rating)) {
      throw Object.assign(new Error(`unknown rating: ${a.rating}`), { code: "22023" });
    }
    return { person_id: id, name: a.name == null ? null : String(a.name), rating: a.rating,
             rated_at: new Date().toISOString() };
  }

  // Map "person:<id>" -> rating word. Rows with a word the page doesn't know
  // are left out rather than shown as something else.
  function personRatingsFromRows(rows) {
    const m = new Map();
    for (const r of rows) if (PERSON_RATINGS.includes(r.rating)) m.set(personKey(r.person_id), r.rating);
    return m;
  }

  // Resilient to the table not existing yet (before person_ratings.sql is
  // run): no ratings, not a broken page.
  async function loadPersonRatings() {
    try { return personRatingsFromRows(await loadAllRows("person_ratings", "person_id,rating")); }
    catch (_) { return new Map(); }
  }

  async function clearPersonRating(a) {
    const { error } = await client.from("person_ratings").delete().match({ person_id: personIdOf(a) });
    if (error) throw error;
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

  // ---- Tonight I/O ------------------------------------------------------
  // Owner-only tables read back [] when logged out (RLS), never an error.
  async function loadRotation() { return rotationFromRows(await loadAllRows("tonight_rotation", "*")); }
  async function loadFeedback() { return feedbackFromRows(await loadAllRows("episode_feedback", "*")); }
  async function loadManualWatches() { return watchesFromRows(await loadAllRows("manual_watches", "*")); }

  async function upsert(table, row) {
    const { error } = await client.from(table).upsert(row);
    if (error) throw error;
  }
  const setRotation = a => upsert("tonight_rotation", rotationRow(a));
  async function removeRotation(a) {
    const { error } = await client.from("tonight_rotation").delete().match({ tmdb_id: a.tmdbId });
    if (error) throw error;
  }
  const rateEpisode = a => upsert("episode_feedback", feedbackRow(a));
  // The outbox persists args as JSON, so `at` arrives as a string.
  const logCheckin = a => upsert("tonight_checkins", checkinRow({ ...a, at: new Date(a.at) }));
  const markWatched = a => upsert("manual_watches",
    { tmdb_id: a.tmdbId, season: a.season, episode: a.episode, watched_at: a.watchedAt || new Date().toISOString() });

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
      // Not exported on its own: the outbox is the one way to send a vote.
      setToneVote: a => upsert("tone_votes", toneVoteRow(a)),
      // The family card's "Rate them": one person_ratings row per person.
      setPersonRating: a => upsert("person_ratings", personRatingRow(a)),
      clearPersonRating,
      // Tonight (tonight.js). In the shared transport so any page's outbox can
      // replay one left over from a Tonight session.
      rateEpisode, setRotation, removeRotation, logCheckin, markWatched,
    };
  }

  const API = {
    statusKey, CLEARED, canClear, applyStatuses, statusMapFromRows, writeTransport,
    init, loadStatuses, setStatus, clearStatus, queueAdd, triggerReconcile,
    markSkipped, loadSkips, dataStamp, isDataCurrent,
    loadToneVotes, toneVoteRow, toneVotesFromRows,
    PERSON_RATINGS, personKey, personRatingRow, personRatingsFromRows, loadPersonRatings,
    signIn, signOut, currentUser,
    // Tonight: reads and the pure row mappers. Its writes are deliberately NOT
    // exported — they exist only inside writeTransport(), so the outbox is the
    // one way a page can send them.
    loadRotation, loadFeedback, loadManualWatches,
    rotationRow, rotationFromRows, feedbackRow, feedbackFromRows, checkinRow, watchesFromRows,
  };
  global.StatusStore = API;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = API;
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
