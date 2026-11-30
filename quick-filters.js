/* The For you page's quick filters beside the mood chips (app.js).
 *
 *   · time: films up to N minutes, or shows whose episodes run up to N. A
 *     title with no known length is left out while a limit is on: a 3-hour
 *     film must not slip in because its runtime wasn't fetched yet.
 *   · only these moods: the mood chips as a strict filter (any one of the
 *     chosen moods), instead of the gentle ranking nudge they give by default.
 *   · on my services: streams on one of the services you pay for
 *     (MY_SERVICES; names as scripts/enrich_extras.py normalizes them).
 *   · new on my services: arrived on one of them in the last 30 days
 *     (data.json `arrivals`, from brain.db provider_history).
 *
 * Pure; app.js applies them before scoring.
 */
(function (global) {
  "use strict";

  const MY_SERVICES = ["Apple TV"];

  function fitsTime(t, limit) {
    if (!limit) return true;
    return Number.isFinite(t.runtime_min) && t.runtime_min > 0 && t.runtime_min <= limit;
  }

  function fitsMood(t, moods) {
    if (!moods || !moods.length) return true;
    return (t.tone_tags || []).some(m => moods.includes(m));
  }

  function onMyServices(t, services) {
    const mine = services || MY_SERVICES;
    return (t.providers || []).some(p => mine.includes(p));
  }

  // [{service, date}] for your services this title arrived on, newest first.
  function newOnMyServices(t, services) {
    const mine = services || MY_SERVICES;
    return Object.entries(t.arrivals || {})
      .filter(([s]) => mine.includes(s))
      .map(([service, date]) => ({ service, date }))
      .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  }

  const API = { fitsTime, fitsMood, onMyServices, newOnMyServices, MY_SERVICES };
  global.QuickFilters = API;
  if (typeof module !== "undefined" && module.exports) module.exports = API;
})(typeof globalThis !== "undefined" ? globalThis : this);
