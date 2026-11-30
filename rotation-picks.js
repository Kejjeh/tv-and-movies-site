/* Fill your rotation, on Tonight (tonight.js renderRotation).
 *
 * Which shows to offer when the rotation is short of its planned three. Two
 * lists take turns, started first:
 *   1. shows you marked Started, the most recently watched first (watched_at,
 *      Trakt's last watch); a show you're partway through is an easy win;
 *   2. your top-scored unseen shows (the caller passes them in score order),
 *      the ones on your services (QuickFilters.MY_SERVICES) first.
 * Each pick carries a short reason. Pure: no page or network access.
 */
(function (global) {
  "use strict";

  const PLANNED = 3;   // "a few in rotation": the plan in docs/TONIGHT.md
  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

  function monthOf(day) {
    const [y, m] = day.split("-").map(Number);
    return `${MONTHS[m - 1]} ${y}`;
  }

  function rotationPicks({ started, scored, inRotation, services }) {
    const mine = new Set(services || []);
    const onMine = t => (t.providers || []).find(p => mine.has(p));
    const startedPicks = started
      .filter(t => !inRotation.has(t.tmdb_id))
      .sort((a, b) => (b.watched_at || "").localeCompare(a.watched_at || "") ||
                      a.name.localeCompare(b.name))
      .map(t => ({ t, why: "you started it" + (t.watched_at ? ` · last watched ${monthOf(t.watched_at)}` : "") }));
    const fresh = scored.map(x => x.t).filter(t => !inRotation.has(t.tmdb_id));
    const ordered = [...fresh.filter(onMine), ...fresh.filter(t => !onMine(t))];
    const topPicks = ordered.map(t => {
      const svc = onMine(t);
      return { t, why: ["top of your recommendations", svc ? `on ${svc}` : "",
                        t.runtime_min ? `${t.runtime_min}-min episodes` : ""].filter(Boolean).join(" · ") };
    });
    // Take turns, started first, so a long Started list doesn't crowd out
    // anything new; whichever list is longer fills the tail.
    const out = [];
    for (let i = 0; i < Math.max(startedPicks.length, topPicks.length); i++) {
      if (startedPicks[i]) out.push(startedPicks[i]);
      if (topPicks[i]) out.push(topPicks[i]);
    }
    return out;
  }

  // How many more active shows the rotation needs to reach the plan.
  function toFill(rotation) {
    return Math.max(PLANNED - rotation.filter(r => !r.paused).length, 0);
  }

  const API = { rotationPicks, toFill, PLANNED };
  global.RotationPicks = API;
  if (typeof module !== "undefined" && module.exports) module.exports = API;
})(typeof globalThis !== "undefined" ? globalThis : this);
