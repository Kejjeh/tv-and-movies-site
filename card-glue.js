/* card-glue.js: the brain's side of the family card (title and person cards).
 *
 * family-card.js (a byte-identical copy from Kejjeh/screen-family) draws the
 * card; this file only wires the brain's pages to it:
 *   - attribute helpers the page scripts use when they render a title or a
 *     person name: data-fam-title="movie:550" / data-fam-person="17419";
 *   - the titles, score and rater the card reads, which each page hands over
 *     once its data has loaded (setTitles / setScoreOf / setRater);
 *   - mounts the card on DOMContentLoaded.
 * Without family-card.js the attributes are inert and the pages work as before.
 * Presentation only: nothing here touches scores or statuses.
 */
(function (global) {
  "use strict";

  const KINDS = { movie: 1, tv: 1 };
  let mounted = false;

  function esc(s) {
    return String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  // "movie:550", or null when the kind or id is unusable.
  function titleKey(kind, tmdbId) {
    const id = Number(tmdbId);
    return KINDS[kind] && Number.isInteger(id) && id > 0 ? `${kind}:${id}` : null;
  }

  function personKey(id) {
    const n = Number(id);
    return Number.isInteger(n) && n > 0 ? String(n) : null;
  }

  // Attribute text for innerHTML templates: ' data-fam-title="movie:550"', or
  // "" when the title has no usable key (the name then renders as plain text).
  function titleAttr(kind, tmdbId) {
    const k = titleKey(kind, tmdbId);
    return k ? ` data-fam-title="${esc(k)}"` : "";
  }

  function personAttr(id) {
    const k = personKey(id);
    return k ? ` data-fam-person="${esc(k)}"` : "";
  }

  function focusable(el) {
    el.classList && el.classList.add("fam-link");
    const tag = (el.tagName || "").toLowerCase();
    if (tag !== "a" && tag !== "button" && !el.hasAttribute("tabindex")) {
      el.setAttribute("tabindex", "0");
      el.setAttribute("role", "button");
    }
  }

  // The same for elements built with the DOM API. Returns the element.
  function tagTitle(el, kind, tmdbId) {
    const k = titleKey(kind, tmdbId);
    if (el && k) { el.setAttribute("data-fam-title", k); focusable(el); }
    return el;
  }

  function tagPerson(el, id) {
    const k = personKey(id);
    if (el && k) { el.setAttribute("data-fam-person", k); focusable(el); }
    return el;
  }

  // A name wrapped so it opens the card: '<span class="fam-link" ...>html</span>'.
  // `html` must already be escaped. Without a usable key, `html` comes back as is.
  // Only for names that are plain text: never nest it in a link or a button.
  function wrap(attr, html) {
    return attr ? `<span class="fam-link" tabindex="0" role="button"${attr}>${html}</span>` : html;
  }
  function titleLink(kind, tmdbId, html) { return wrap(titleAttr(kind, tmdbId), html); }
  function personLink(id, html) { return wrap(personAttr(id), html); }

  // The same for a brain title object ({kind, tmdb_id}).
  function forTitle(t, html) { return t ? titleLink(t.kind, t.tmdb_id, html) : html; }

  // What the card reads, set by the page once its data has loaded:
  //   setTitles(list | () => list): data.json titles, or a getter for the
  //     page's live overlay (called on every open);
  //   setScoreOf(fn): title -> brain score (0..1) or null;
  //   setRater(rater): the page's FamilyRater.create(deps), or see
  //     useStandalone / pageRater below.
  let titlesSrc = [];
  let scoreFn = null;
  let resolveRater = null;
  const raterReady = new Promise(r => { resolveRater = r; });

  function setTitles(src) { titlesSrc = src || []; }
  function setScoreOf(fn) { scoreFn = typeof fn === "function" ? fn : null; }
  function setRater(r) { if (resolveRater) { resolveRater(r || null); resolveRater = null; } }

  // Pages with no outbox of their own (Insights, Graph, Discovery) call this:
  // the rater then brings its own (FamilyRater.standalone). A rater that
  // can't start leaves the card read-only, never broken.
  function useStandalone() {
    const R = global.FamilyRater;
    if (!R || typeof R.standalone !== "function") { setRater(null); return; }
    Promise.resolve().then(() => R.standalone()).then(setRater, e => {
      if (global.console) console.warn("family card: can't rate here:", e && e.message);
      setRater(null);
    });
  }

  // Pages that own an outbox but keep no status map (Tonight, Confirm):
  // the rater gets maps of its own, filled from the server, and the page's
  // onReplay hands its replays to replay(). For you and Search pass their own
  // maps to FamilyRater.create instead.
  const own = { statusMap: null, personMap: null };
  function pageRater(deps) {
    const R = global.FamilyRater, SS = global.StatusStore;
    if (!R || typeof R.create !== "function") { setRater(null); return; }
    own.statusMap = new Map();
    own.personMap = new Map();
    const rater = R.create(Object.assign({}, deps, { statusMap: own.statusMap, personMap: own.personMap }));
    setRater(rater);
    if (!SS) return;
    // Loads run after the rater is handed over: the card opens at once and
    // shows ratings when they arrive (it reads the maps on every open).
    Promise.resolve(SS.loadStatuses ? SS.loadStatuses() : null)
      .then(m => { for (const [k, v] of m || []) own.statusMap.set(k, v); })
      .catch(e => { if (global.console) console.warn("family card: statuses didn't load:", e && e.message); });
    Promise.resolve(SS.loadPersonRatings ? SS.loadPersonRatings() : null)
      .then(m => { for (const [k, v] of m || []) own.personMap.set(k, v); })
      .catch(e => { if (global.console) console.warn("family card: person ratings didn't load:", e && e.message); });
  }

  // A replayed write (outbox onReplay) lands in the rater's own maps too.
  function replay(ops, err) {
    const SE = global.StatusEdit;
    if (!SE) return;
    if (own.statusMap && SE.applyReplay) SE.applyReplay(own.statusMap, ops, err);
    if (own.personMap && SE.applyPersonReplay) SE.applyPersonReplay(own.personMap, ops, err);
  }

  function mount(doc) {
    const FC = global.FamilyCard;
    if (mounted || !FC || typeof FC.mount !== "function") return false;
    FC.mount(doc || global.document, {
      tmdbKey: global.TMDB_API_KEY || null,
      rater: raterReady,
      titles: () => (typeof titlesSrc === "function" ? titlesSrc() : titlesSrc) || [],
      scoreOf: t => (scoreFn ? scoreFn(t) : null),
    });
    mounted = true;
    return true;
  }

  const API = { titleKey, personKey, titleAttr, personAttr, titleLink, personLink, forTitle, tagTitle, tagPerson, setTitles, setScoreOf, setRater, useStandalone, pageRater, replay, mount };
  global.CardGlue = API;

  if (global.document && global.document.addEventListener) {
    global.document.addEventListener("DOMContentLoaded", () => mount(global.document));
  }
  if (typeof module !== "undefined" && module.exports) module.exports = API;
})(typeof globalThis !== "undefined" ? globalThis : this);
