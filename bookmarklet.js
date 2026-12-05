/* The "Save to TV & Movies" bookmarklet: on an IMDb title page, or a Letterboxd
 * film page (which links to IMDb), it opens this site's index.html?add=tt… in
 * a new tab, where quick-add.js queues the title. Only the public tt id goes
 * in the URL.
 *
 * The page-link fallback runs ONLY on a Letterboxd film page: elsewhere (an
 * IMDb person page, a list, Wikipedia) the first IMDb title link is some
 * other title, and queueing it would be silently wrong.
 *
 * extractImdbId is serialised INTO the bookmarklet, so it must stay
 * self-contained: no outside references and no line comments in its body.
 *
 * Global for classic <script> pages; CommonJS export for `node --test`.
 */
(function (global) {
  "use strict";

  function extractImdbId(href, doc) {
    var re = /^https?:\/\/(?:[a-z]+\.)?imdb\.com\/(?:[a-z]{2}\/)?title\/(tt\d{7,9})(?:[\/?#]|$)/;
    var m = re.exec(String(href || ""));
    if (m) return m[1];
    if (!/^https?:\/\/(?:www\.)?letterboxd\.com\/film\/[^\/?#]+/.test(String(href || ""))) return null;
    var a = doc && doc.querySelector('a[href*="imdb.com/title/tt"]');
    m = a ? re.exec(String(a.href || "")) : null;
    return m ? m[1] : null;
  }

  // The javascript: URL for a draggable link. siteIndexUrl is the absolute
  // URL of this site's index.html (the Search page passes its own).
  function bookmarkletHref(siteIndexUrl) {
    if (!/^https?:\/\/[^\s'"\\<>]+$/.test(siteIndexUrl)) throw new Error("bad site URL");
    var fn = extractImdbId.toString().replace(/\s*\n\s*/g, " ");
    var code = "(function(){var id=(" + fn + ")(location.href,document);" +
      "if(id){window.open('" + siteIndexUrl + "?add='+id,'_blank');}" +
      "else{alert('No title found. Open an IMDb title page or a Letterboxd film page.');}})();";
    return "javascript:" + encodeURIComponent(code);
  }

  // Fill the Search page's help link, if the page has one.
  function mountBookmarklet(doc, loc) {
    var a = doc && doc.getElementById("save-anywhere-link");
    if (!a) return;
    a.href = bookmarkletHref(new URL("index.html", loc.href).href);
  }

  var API = { extractImdbId: extractImdbId, bookmarkletHref: bookmarkletHref, mountBookmarklet: mountBookmarklet };
  global.Bookmarklet = API;
  if (typeof module !== "undefined" && module.exports) module.exports = API;
  if (typeof document !== "undefined" && typeof location !== "undefined") {
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", function () { mountBookmarklet(document, location); });
    else mountBookmarklet(document, location);
  }
})(typeof window !== "undefined" ? window : globalThis);
