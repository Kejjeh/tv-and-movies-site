/* The For you page's quick filters beside the mood chips (app.js).
 *
 *   · time: films up to N minutes, or shows whose episodes run up to N. A
 *     title with no known length is left out while a limit is on: a 3-hour
 *     film must not slip in because its runtime wasn't fetched yet.
 *   · only these moods: the mood chips as a strict filter (any one of the
 *     chosen moods), instead of the gentle ranking nudge they give by default.
 *   · on my services: streams on one of the services you pay for
 *     (MY_SERVICES; names as scripts/enrich_extras.py normalizes them). The
 *     screen family's shared setting (Family.getMyServices(), picked on the
 *     family hub) wins when it is set; DEFAULT_SERVICES otherwise.
 *   · one service: For you opened as index.html?service=Netflix (the stream
 *     planner links here; one service= per name the providers use).
 *   · the services nudge: how many of your top picks stream on none of your
 *     services, and which service carries the most of them.
 *   · new on my services: arrived on one of them in the last 30 days
 *     (data.json `arrivals`, from brain.db provider_history).
 *
 * Pure; app.js applies them before scoring.
 */
(function (global) {
  "use strict";

  const DEFAULT_SERVICES = ["Apple TV"];
  const NUDGE_TOP = 20;

  // {match, names} from the family setting, or the defaults when it isn't set.
  function resolveServices(setting) {
    if (setting && Array.isArray(setting.match) && Array.isArray(setting.names)) {
      return { match: setting.match.slice(), names: setting.names.slice(), fromFamily: true };
    }
    return { match: DEFAULT_SERVICES.slice(), names: DEFAULT_SERVICES.slice(), fromFamily: false };
  }

  const F = global.Family;
  const RESOLVED = resolveServices(F && typeof F.getMyServices === "function" ? F.getMyServices() : null);
  const MY_SERVICES = RESOLVED.match;
  const MY_SERVICE_NAMES = RESOLVED.names;

  // "Apple TV / Netflix", or "your services" when you've said you have none.
  function servicesLabel(names) {
    const n = names || MY_SERVICE_NAMES;
    return n.length ? n.join(" / ") : "your services";
  }

  // ?service=Peacock&service=Peacock%20Premium%2B -> ["Peacock", "Peacock Premium+"];
  // null when absent. Names are plain provider names, at most 60 characters.
  function serviceFromQuery(search) {
    let params;
    try { params = new URLSearchParams(search || ""); } catch (_) { return null; }
    const out = [];
    for (const v of params.getAll("service")) {
      const n = v.trim();
      if (n && n.length <= 60 && !out.includes(n)) out.push(n);
    }
    return out.length ? out : null;
  }

  // ranked: titles best first. Of the top N, how many stream on none of
  // `services`, and the provider carrying most of those ({name, count}, ties
  // to the first seen in rank order).
  function servicesNudge(ranked, services, topN) {
    const mine = services || MY_SERVICES;
    const top = ranked.slice(0, topN || NUDGE_TOP);
    const missing = top.filter(t => !(t.providers || []).some(p => mine.includes(p)));
    const counts = new Map();
    for (const t of missing) for (const p of new Set(t.providers || [])) counts.set(p, (counts.get(p) || 0) + 1);
    let best = null;
    for (const [name, count] of counts) if (!best || count > best.count) best = { name, count };
    return { total: top.length, missing: missing.length, best };
  }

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

  const API = {
    fitsTime, fitsMood, onMyServices, newOnMyServices, resolveServices, servicesLabel,
    serviceFromQuery, servicesNudge, MY_SERVICES, MY_SERVICE_NAMES, DEFAULT_SERVICES,
  };
  global.QuickFilters = API;
  if (typeof module !== "undefined" && module.exports) module.exports = API;
})(typeof globalThis !== "undefined" ? globalThis : this);
