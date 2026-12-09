/* New-release radar on the Tonight page: "Coming up".
 *
 * Reads radar.json (scripts/build_radar.py, rebuilt nightly): new seasons of
 * your shows, new work from people you follow, the next film in franchises
 * you've partly seen. Groups by when, soonest first. A radar.json that
 * fails to load hides the section; it never blocks the rest of the page.
 *
 * Pure: radarGroups, radarHtml. Glue: mountRadar.
 */
(function (global) {
  "use strict";

  const DAY = 86400000;
  const GROUPS = [
    ["out", "Just out"], ["week", "This week"], ["month", "Next 30 days"], ["later", "Later"],
  ];

  // `today` is a local "YYYY-MM-DD"; dates compare as whole days.
  function daysBetween(fromIso, toIso) {
    return Math.round((Date.parse(toIso + "T00:00:00Z") - Date.parse(fromIso + "T00:00:00Z")) / DAY);
  }

  function radarGroups(items, today) {
    const out = new Map(GROUPS.map(([k]) => [k, []]));
    for (const i of items || []) {
      const d = daysBetween(today, i.date);
      if (!Number.isFinite(d)) continue;
      const g = d < 0 ? "out" : d <= 7 ? "week" : d <= 30 ? "month" : "later";
      out.get(g).push({ ...i, inDays: d });
    }
    return GROUPS.map(([k, label]) => ({ key: k, label, items: out.get(k) }))
      .filter(g => g.items.length);
  }

  function whenText(i) {
    if (i.inDays === 0) return "Today";
    if (i.inDays === 1) return "Tomorrow";
    const d = new Date(i.date + "T12:00:00Z");
    const opts = { month: "short", day: "numeric", timeZone: "UTC" };
    if (Math.abs(i.inDays) > 300) opts.year = "numeric";
    return d.toLocaleDateString("en-US", opts);
  }

  const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g,
    c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  // The name opens the family card when card-glue.js is on the page.
  const nameHtml = i => (global.CardGlue ? global.CardGlue.forTitle(i, esc(i.name)) : esc(i.name));

  // calendarUrl: the webcal:// address of calendar.ics (scripts/build_calendar.py),
  // which carries these dates plus your rotation's episodes.
  function radarHtml(groups, calendarUrl) {
    if (!groups.length) return "";
    return `<h2>Coming up <span class="t-dim">new seasons, people you follow, franchises</span></h2>` +
      (calendarUrl ? `<p class="t-dim radar-sub"><a href="${esc(calendarUrl)}">Subscribe in your calendar</a>` +
        ` · these dates and your rotation's episodes, kept up to date</p>` : "") +
      groups.map(g => `<h3 class="radar-when">${esc(g.label)}</h3><ul class="radar-list">` +
        g.items.map(i => `<li class="radar-item">` +
          `<span class="radar-date">${esc(whenText(i))}</span>` +
          `<span class="radar-body"><strong>${nameHtml(i)}</strong>` +
          `<span class="kind">${i.kind === "tv" ? "TV" : "Movie"}</span>` +
          `<span class="radar-why">${esc((i.why || []).join(" · "))}</span></span></li>`).join("") +
        `</ul>`).join("");
  }

  function localToday(now) {
    const d = now || new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  async function mountRadar(el) {
    if (!el) return;
    try {
      const r = await fetch("radar.json");
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const data = await r.json();
      const cal = new URL("calendar.ics", location.href);
      el.innerHTML = radarHtml(radarGroups(data.items, localToday()),
        `webcal://${cal.host}${cal.pathname}`);
      el.hidden = !el.innerHTML;
    } catch (e) {
      console.warn("radar.json didn't load:", e);
      el.hidden = true;
    }
  }

  const API = { radarGroups, radarHtml, localToday, mountRadar };
  global.Radar = API;
  if (typeof module !== "undefined" && module.exports) module.exports = API;
  if (typeof document !== "undefined" && document.getElementById("t-radar")) {
    mountRadar(document.getElementById("t-radar"));
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
