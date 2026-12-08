/* family-glue.js: the brain site's side of the screen family.
 *
 * family.js (a byte-identical copy from Kejjeh/screen-family) is the shared
 * part; this file is only the brain's glue:
 *   - mounts the family bar on every page;
 *   - loads links.json once and hands out "Elsewhere" badge rows for cards
 *     (null until it loads, or when it can't: the cards work as before);
 *   - lets a page re-render when the index arrives (onLinks).
 * Presentation only: nothing here touches scores or statuses.
 */
(function (global) {
  "use strict";

  const SELF = "brain";
  let links = null;
  let loading = null;
  const waiting = [];

  function keyOf(t) {
    return global.Family && t ? global.Family.titleKey(t.kind, t.tmdb_id) : null;
  }

  // Elsewhere badges for one brain title, or [] when there are none.
  function badgesFor(t, idx) {
    const F = global.Family;
    const key = keyOf(t);
    return F && key ? F.badgesFor(idx === undefined ? links : idx, key, SELF) : [];
  }

  // A badge row element for a card, or null.
  function badgeRow(doc, t) {
    const F = global.Family;
    if (!F || !links) return null;
    return F.renderBadgeRow(doc, badgesFor(t));
  }

  // Calls cb once links.json has loaded (at once if it already has). Never
  // called when the index can't load.
  function onLinks(cb) {
    if (links) cb(links); else waiting.push(cb);
  }

  function load(fetchFn) {
    if (!global.Family) return Promise.resolve(null);
    if (!loading) {
      loading = global.Family.loadLinks(fetchFn).then(idx => {
        links = idx;
        if (idx) for (const cb of waiting.splice(0)) { try { cb(idx); } catch (_) { /* a page's re-render must not stop the others */ } }
        return idx;
      });
    }
    return loading;
  }

  const API = { SELF, keyOf, badgesFor, badgeRow, onLinks, load };
  global.FamilyGlue = API;

  if (global.document && global.Family) {
    global.document.addEventListener("DOMContentLoaded", () => {
      global.Family.mountFamilyBar(global.document, SELF);
      load();
    });
  }
  if (typeof module !== "undefined" && module.exports) module.exports = API;
})(typeof globalThis !== "undefined" ? globalThis : this);
