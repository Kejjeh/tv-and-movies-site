/* family-rater.js: the brain's side of the family card's rating buttons.
 *
 * The card (web/family-card.js, a byte-identical copy from Kejjeh/screen-family)
 * never writes anything itself: it asks a "rater". This builds one from the
 * brain's own write path, so a rating made in a card goes through the same
 * durable outbox, optimistic edit and rollback as the page's own buttons.
 *
 *   FamilyRater.create(deps)     on a brain page, from its StatusEdit deps
 *   FamilyRater.standalone()     on another family site (hub, planner): inits
 *                                StatusStore, its own outbox, loads the
 *                                ratings; resolves to a rater
 *
 * The rater the card calls:
 *   canWrite()                          signed in
 *   titleStatus("movie:550")            a word, null (cleared), or undefined
 *                                       (no live rating: the card falls back
 *                                       to data.json's)
 *   setTitleStatus(key, word|null, name)  -> Promise<{ok, ...}>
 *   personRating(id)                    a word or null
 *   setPersonRating(id, name, word|null)  -> Promise<{ok, ...}>
 *
 * Off-site load order, from /tv-and-movies-site/: vendor/supabase-js-*.min.js,
 * supabase-config.js, status-store.js, write-queue.js, status-edit.js, then
 * this file.
 *
 * Global `FamilyRater` for classic <script> pages; CommonJS for `node --test`.
 */
(function (global) {
  "use strict";

  const TITLE_RE = /^(movie|tv):([1-9][0-9]{0,9})$/;

  function dep(name, path) {
    if (global[name]) return global[name];
    return typeof require === "function" ? require(path) : null;
  }
  const store = () => dep("StatusStore", "./status-store.js");
  const edits = () => dep("StatusEdit", "./status-edit.js");

  // A status map value -> the word the card shows. The map holds a word, a
  // {status, source} row, or StatusStore.CLEARED.
  function wordOf(v) {
    if (v === undefined) return undefined;
    if (v === null || v === store().CLEARED) return null;
    if (typeof v === "object") return v.status || null;
    return v;
  }

  /* deps (only submit and isLoggedIn are required):
   *   submit(ops)            the page's outbox: ops => writes.submit(ops)
   *   isLoggedIn()           -> boolean
   *   statusMap, personMap   the page's live maps (default: new Maps)
   *   statusKey(id, kind)    default StatusStore.statusKey
   *   repaint(), notify(msg, kind)   default: no-ops
   *   isKnown(key)           optional: is "movie:550" in data.json? A title
   *                          that isn't is queued for the nightly ingest
   *                          before its rating, like a Search confirm.
   */
  function create(deps) {
    if (!deps || typeof deps.submit !== "function" || typeof deps.isLoggedIn !== "function") {
      throw new Error("FamilyRater.create needs submit and isLoggedIn");
    }
    const d = Object.assign({
      statusMap: new Map(),
      personMap: new Map(),
      statusKey: store().statusKey,
      repaint() {},
      notify() {},
    }, deps);
    const SE = edits();

    return {
      deps: d,
      canWrite: () => !!d.isLoggedIn(),

      titleStatus(key) {
        const m = TITLE_RE.exec(key || "");
        if (!m) return undefined;
        return wordOf(d.statusMap.get(d.statusKey(Number(m[2]), m[1])));
      },

      async setTitleStatus(key, word, name) {
        const m = TITLE_RE.exec(key || "");
        if (!m) return { ok: false, reason: "bad key" };
        const id = Number(m[2]), kind = m[1];
        if (word == null) return SE.clearStatus(d, id, kind);
        if (typeof d.isKnown === "function" && !d.isKnown(key) && d.isLoggedIn()) {
          const q = await d.submit([{ op: "queueAdd", key: `${id}|${kind}`, args: { tmdbId: id, kind, name: name || null } }]);
          if (!q || !q.ok) return { ok: false, reason: "queue", error: q && q.error };
        }
        return SE.markStatus(d, id, kind, word);
      },

      personRating(id) {
        const v = d.personMap.get(`person:${id}`);
        return v == null ? null : v;
      },

      setPersonRating(id, name, word) {
        const pid = Number(id);
        if (word == null) return SE.clearPersonRating(d, pid);
        return SE.markPersonRating(d, pid, name || null, word);
      },
    };
  }

  /* For a family site that isn't the brain: the same Supabase project (the
   * sign-in is shared, since every site is on kejjeh.github.io), its own
   * outbox, and the ratings loaded once. Rejects when the brain's scripts
   * aren't on the page, so a site can't think it's rating when it isn't. */
  async function standalone() {
    const SS = global.StatusStore, WQ = global.WriteQueue, SE = global.StatusEdit;
    if (!SS || !WQ || !SE || !global.SUPABASE_URL) {
      throw new Error("FamilyRater.standalone needs the brain's supabase-config, status-store, write-queue and status-edit scripts");
    }
    const sb = SS.init(global.SUPABASE_URL, global.SUPABASE_ANON_KEY);
    const statusMap = new Map(), personMap = new Map();
    let loggedIn = false;
    const writes = WQ.createWriteQueue({
      transport: SS.writeTransport(),
      onReplay: (ops, err) => {
        SE.applyReplay(statusMap, ops, err);
        SE.applyPersonReplay(personMap, ops, err);
      },
    });
    async function auth() {
      let user = null;
      try { user = await SS.currentUser(); } catch (_) {}
      loggedIn = !!user;
      if (loggedIn) writes.start(user.id); else writes.stop();
    }
    sb.auth.onAuthStateChange(() => { auth(); });
    const [statuses, people] = await Promise.all([
      SS.loadStatuses().catch(() => new Map()),
      SS.loadPersonRatings(),
      auth(),
    ]);
    for (const [k, v] of statuses) statusMap.set(k, v);
    for (const [k, v] of people) personMap.set(k, v);
    return create({
      submit: ops => writes.submit(ops),
      isLoggedIn: () => loggedIn,
      statusMap, personMap,
      notify: msg => { if (global.console) console.warn(msg); },
    });
  }

  const API = { create, standalone, wordOf };
  global.FamilyRater = API;
  if (typeof module !== "undefined" && module.exports) module.exports = API;
})(typeof globalThis !== "undefined" ? globalThis : this);
