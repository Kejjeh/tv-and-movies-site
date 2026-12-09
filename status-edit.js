/* Optimistic status editing, shared by index (app.js) and search (search.js).
 *
 * Both pages used to do the same three unsafe things inline: mutate the live
 * status map, re-render (so the rated title left the candidate list), then
 * `await StatusStore.setStatus(...)` and, on failure, only `alert()`. The
 * alert could be dismissed; the map kept the rating forever. The page then
 * showed a decision the server had never accepted — and, because the overlay
 * is only reloaded on an auth event, it kept showing it for the rest of the
 * session.
 *
 * markStatus() keeps the optimistic edit (it is what makes the loop feel
 * instant) but makes it accountable: the write goes through the durable
 * outbox, and if it permanently fails the map is restored to EXACTLY its prior
 * value — including "no entry at all", which is different from 'ok'.
 *
 * Dependency-injected so the shipped path is unit-tested; the pages are glue.
 */
(function (global) {
  "use strict";

  const MISSING = Symbol("no prior status");

  /* Per-key bookkeeping for edits that are still in flight.
   *
   * Rolling back to "the value this edit found" is only right for the NEWEST
   * edit of a key, and only if that value was ever real. Rate a title liked
   * then loved before either write lands and you get two rollback candidates,
   * neither of them the truth: if the liked write is refused, restoring its
   * prior wipes the loved the user can see and the server may still accept;
   * if both are refused, restoring loved's prior leaves `liked` showing — a
   * rating that never existed anywhere.
   *
   * So each key gets one entry while any edit of it is outstanding:
   *   version — bumped per edit; only the edit whose version is still current
   *             owns the visible value, and only it may roll back.
   *   base    — the last value known to be real (what was there before the
   *             first outstanding edit, advanced as writes actually land).
   * The entry is dropped once the newest edit settles, so the steady state
   * holds nothing. Keyed by the status map itself, so two pages (or two tests)
   * never share bookkeeping.
   */
  const EDITS = new WeakMap();

  function editsFor(statusMap) {
    let m = EDITS.get(statusMap);
    if (!m) { m = new Map(); EDITS.set(statusMap, m); }
    return m;
  }

  function claim(statusMap, key) {
    const edits = editsFor(statusMap);
    let entry = edits.get(key);
    if (!entry) {
      entry = { version: 0, base: statusMap.has(key) ? statusMap.get(key) : MISSING };
      edits.set(key, entry);
    }
    entry.version += 1;
    return { edits, entry, version: entry.version };
  }

  function release(edits, key, entry) {
    if (edits.get(key) === entry) edits.delete(key);
  }

  /* The status store, for its CLEARED marker. A classic <script> in the
   * browser (loaded before this file); a require under node. */
  function store() {
    if (global.StatusStore) return global.StatusStore;
    return typeof require === "function" ? require("./status-store.js") : null;
  }

  /* What each kind of edit says when it doesn't land. A rating names the
   * value; a clear has none to name. Kept as data so both edits run the
   * one rollback path below rather than two copies of it drifting apart. */
  function ratingWords(status) {
    const what = `“${status}”`;
    return {
      readOnly: e => `${what} wasn't saved — ${e}.`,
      deferred: `${what} isn't saved yet — it's kept, and goes out the next time you log in to this account.`,
      stale: e => `Couldn't save ${what} — a newer rating is showing instead. ${e}`,
      stalled: `${what} isn't saved yet — there's no connection. It's kept here and `
        + `goes out by itself when you're back online, so there's no need to rate it again.`,
      refused: e => `Couldn't save ${what} — the rating was undone. ${e}`,
    };
  }

  const CLEAR_WORDS = {
    readOnly: e => `The rating wasn't cleared — ${e}.`,
    deferred: "Clearing the rating isn't saved yet — it's kept, and goes out the next time you log in to this account.",
    stale: e => `Couldn't clear the rating — a newer rating is showing instead. ${e}`,
    stalled: "Clearing the rating isn't saved yet — there's no connection. It's kept here and "
      + "goes out by itself when you're back online, so there's no need to clear it again.",
    refused: e => `Couldn't clear the rating — it was put back. ${e}`,
  };

  /* deps:
   *   isLoggedIn()      -> boolean
   *   statusMap         -> Map(statusKey -> status|{status,source}|CLEARED)
   *   statusKey(id,kind)-> string
   *   submit(ops)       -> Promise<{ok, error, permanent}>   (the write queue)
   *   repaint()         -> void   (re-merge + re-render)
   *   notify(message, kind) -> void
   */
  // An on-site rating is sent with source 'manual' (the same tag the paste
  // importer uses). Without a source it would bake as seen + source NULL, which
  // the nightly reads as a hand-curated seen.yaml title and never un-sees — so
  // a later Clear would be ignored (Kejjeh/tv-and-movies-brain#17, option A).
  // 'manual' is taste-bearing (brain/rating_map.py), so nothing else changes.
  const SITE_SOURCE = "manual";

  function markStatus(deps, tmdbId, kind, status) {
    return edit(deps, deps.statusKey(tmdbId, kind), status,
      { op: "setStatus", args: { tmdbId, kind, status, source: SITE_SOURCE } }, ratingWords(status));
  }

  /* Remove a site rating: delete its `statuses` row, and show the title the
   * way the nightly bake will leave it (see StatusStore.CLEARED). Which titles
   * may offer this is StatusStore.canClear's call; this only refuses the one
   * case it can see — there being nothing here to delete. */
  //
  // deps.pageIsCurrent (optional) -> Promise<true|false|null>: is the
  // data.json this page loaded still the deployed one? canClear judges from
  // that data.json, so a tab left open across a bake can offer Clear on a
  // rating the bake has since made permanent (seen, source NULL) — and the
  // delete would be ignored. false refuses; null (couldn't tell — offline,
  // no header) lets the clear through rather than blocking it on a guess.
  async function clearStatus(deps, tmdbId, kind) {
    const CLEARED = store().CLEARED;
    const key = deps.statusKey(tmdbId, kind);
    if (deps.isLoggedIn() && (!deps.statusMap.has(key) || deps.statusMap.get(key) === CLEARED)) {
      return { ok: false, reason: "nothing" };
    }
    if (deps.isLoggedIn() && deps.pageIsCurrent) {
      let current = null;
      try { current = await deps.pageIsCurrent(); } catch (_) { current = null; }
      if (current === false) {
        deps.notify("This page is older than the latest update to your ratings — "
          + "reload it, then clear the rating.", "error");
        return { ok: false, reason: "stale-page" };
      }
    }
    return edit(deps, key, CLEARED, { op: "clearStatus", args: { tmdbId, kind } }, CLEAR_WORDS);
  }

  async function edit(deps, key, value, write, words) {
    if (!deps.isLoggedIn()) {
      deps.notify("Log in (top right) to save your ratings.", "auth");
      return { ok: false, reason: "auth" };
    }
    const map = deps.statusMap;
    // `has` before `get` (inside claim): a title with no stored status is not
    // the same as one stored as 'ok', and rolling the wrong one back would
    // invent a rating.
    const { edits, entry, version } = claim(map, key);

    map.set(key, value);
    deps.repaint();

    const result = await deps.submit([{ op: write.op, key, args: write.args }]);
    const mine = entry.version === version;   // still the newest edit of this key?

    if (result.ok) {
      // Superseded: the outbox dropped this write because a newer one for the
      // same key replaced it before it was sent. The newer edit owns both the
      // visible value and what the server will hold, so claim neither.
      if (result.superseded) return { ok: true, superseded: true };
      if (mine) release(edits, key, entry);
      else entry.base = value;     // landed, but a newer edit is still in flight
      return { ok: true };
    }

    if (result.readOnly) {
      // This tab never owned the outbox, so the write was not merely delayed —
      // it was never taken at all. Put the map back and say where the edit can
      // be made, rather than reporting a save that is not queued anywhere.
      if (mine) restore(deps, map, key, edits, entry);
      deps.notify(words.readOnly(errText(result.error)), "error");
      return { ok: false, reason: "write", readOnly: true, stale: !mine, error: result.error };
    }

    if (result.deferred) {
      // Not a refusal: the session ended before this write could be sent, and
      // the outbox is holding it under the account that made it. Take the
      // optimistic value off screen — whoever is signed in now did not make
      // this edit, and the overlay is about to be rebuilt for them — but say
      // what is actually true. "Undone" here would be a lie that pushes the
      // user to redo an edit that is already queued.
      if (mine) restore(deps, map, key, edits, entry);
      deps.notify(words.deferred, "error");
      return { ok: false, reason: "write", deferred: true, stale: !mine, error: result.error };
    }

    if (!mine) {
      // A newer edit is on screen and still being written. Undoing to this
      // edit's prior would throw that away, so report the loss and leave it.
      deps.notify(words.stale(errText(result.error)), "error");
      return { ok: false, reason: "write", stale: true, error: result.error };
    }

    restore(deps, map, key, edits, entry);
    /* "Undone" is only true when the server refused it.
     *
     * A write that merely ran out of retries — the connection dropped for the
     * few seconds the outbox was willing to wait — is still here: on disk, in
     * the queue, and sent by the outbox itself the moment the browser is back
     * online, at which point it reappears (see `onReplay`). Telling the user
     * it was undone is how an edit gets made a second time, or given up on,
     * when nothing was ever lost. It comes off screen either way, because
     * this page does not show a decision the server has not taken yet.
     *
     * `lost` is excluded deliberately: it is not a refusal either, but there
     * is nothing holding it — the browser would not store it — so it has to
     * be made again, and the tail below says so. */
    if (!result.permanent && !result.lost) {
      deps.notify(words.stalled, "error");
      return { ok: false, reason: "write", stalled: true, error: result.error };
    }
    deps.notify(words.refused(errText(result.error)), "error");
    return { ok: false, reason: "write", error: result.error };
  }

  // Put the key back to the last value known to be real, and repaint.
  function restore(deps, map, key, edits, entry) {
    if (entry.base === MISSING) map.delete(key);
    else map.set(key, entry.base);
    release(edits, key, entry);
    deps.repaint();
  }

  function errText(err) {
    if (!err) return "";
    return String(err.message || err);
  }

  /* Person ratings (the family card's "Rate them"). The same optimistic edit,
   * outbox and rollback as a title's status, on the page's person map
   * (Map "person:<id>" -> word; null = cleared). deps as for markStatus, plus
   * personMap. */
  function personDeps(deps) {
    return Object.assign({}, deps, { statusMap: deps.personMap });
  }

  function markPersonRating(deps, personId, name, rating) {
    const key = `person:${personId}`;
    return edit(personDeps(deps), key, rating,
      { op: "setPersonRating", args: { personId, name, rating } }, ratingWords(rating));
  }

  function clearPersonRating(deps, personId) {
    const key = `person:${personId}`;
    if (deps.isLoggedIn() && !deps.personMap.get(key)) return Promise.resolve({ ok: false, reason: "nothing" });
    return edit(personDeps(deps), key, null, { op: "clearPersonRating", args: { personId } }, CLEAR_WORDS);
  }

  // applyReplay's twin for person ratings: a whole write that landed decides
  // the person's rating on this page.
  function applyPersonReplay(personMap, ops, err) {
    if (err || !ops) return false;
    let landed = null;
    for (const op of Array.isArray(ops) ? ops : [ops]) {
      if (op && (op.op === "setPersonRating" || op.op === "clearPersonRating") && op.args) landed = op;
    }
    if (!landed) return false;
    personMap.set(landed.key, landed.op === "clearPersonRating" ? null : landed.args.rating);
    return true;
  }

  /* A WRITE the outbox sent with nobody waiting on it — a dead letter the
   * user retried, work restored from a previous page load, or one that went
   * out by itself when the connection came back. Its submit() promise
   * resolved long ago (and, for a failure, the rating was taken off screen
   * and said so), so this is the only chance the page has to agree with the
   * server again.
   *
   * `ops` is the whole write, in write order, and `err` is set if ANY part of
   * it failed. Both matter: a confirm is `queueAdd` then `setStatus`, and
   * acting on a half-landed write would put a rating back on screen that the
   * server went on to refuse. Only a write that landed whole is applied. */
  function applyReplay(statusMap, ops, err) {
    if (err || !ops) return false;
    const list = Array.isArray(ops) ? ops : [ops];
    // The last setStatus / clearStatus is the one that decides the visible
    // value; a group with neither (a bare skip or queue-add) changes no
    // rating on this page.
    let landed = null;
    for (const op of list) {
      if (op && (op.op === "setStatus" || op.op === "clearStatus") && op.args) landed = op;
    }
    if (!landed) return false;
    statusMap.set(landed.key, landed.op === "clearStatus" ? store().CLEARED : landed.args.status);
    return true;
  }

  /* Re-merge a freshly loaded server overlay into the LIVE status map.
   *
   * Both pages used to do `STATUS_MAP = await loadStatuses()` on every auth
   * event (TOKEN_REFRESHED fires on its own schedule). Two problems:
   *   · it REBINDS the map, so an edit still in flight — which captured the
   *     old object — rolls back into a map nothing renders from, leaving the
   *     phantom rating on screen: exactly the failure markStatus exists to
   *     prevent;
   *   · it replaces an optimistic edit with the server's older value whenever
   *     the refresh lands before the write does, so the rating visibly
   *     flickers back and then forward again.
   * Mutating in place, and holding keys the outbox still owes, fixes both.
   * Pure — no I/O, no DOM.
   */
  function mergeServerStatuses(statusMap, serverMap, pendingKeys, rawTitles) {
    const owed = new Set(pendingKeys || []);
    const ss = store();
    const CLEARED = ss && ss.CLEARED;
    for (const key of [...statusMap.keys()]) {
      if (serverMap.has(key) || owed.has(key)) continue;
      // A cleared title the server has no row for is the server AGREEING —
      // dropping the marker would let data.json's stale rating back on screen.
      if (statusMap.get(key) === CLEARED) continue;
      statusMap.delete(key);
    }
    for (const [key, value] of serverMap) {
      if (owed.has(key) && statusMap.has(key)) continue;   // our write wins until it lands
      statusMap.set(key, value);
    }
    /* Clears made before this page loaded (or in another tab). data.json
     * says seen until the nightly bake, and the bake's unsee_removed() resets
     * every title that is seen WITH a source but has no `statuses` row. Mark
     * those CLEARED so the page shows now what brain.db will hold then.
     * Same refusal as the nightly: an empty overlay is indistinguishable from
     * broken RLS, so it derives nothing. */
    if (rawTitles && CLEARED && serverMap.size > 0) {
      for (const t of rawTitles) {
        if (!t.seen || t.source == null) continue;
        const key = ss.statusKey(t.tmdb_id, t.kind);
        if (serverMap.has(key) || owed.has(key)) continue;
        statusMap.set(key, CLEARED);
      }
    }
    return statusMap;
  }

  const API = {
    markStatus, clearStatus, mergeServerStatuses, applyReplay,
    markPersonRating, clearPersonRating, applyPersonReplay,
  };
  global.StatusEdit = API;
  if (typeof module !== "undefined" && module.exports) module.exports = API;
})(typeof globalThis !== "undefined" ? globalThis : this);
