/* Tonight — the rotation scheduler and lineup ranker. Pure; no DOM, no I/O.
 *
 * The taste model (scorer.js) answers "what will I love?". This answers
 * "which episode, of which show in my rotation, tonight?" — the owner treats
 * old shows like live TV: a few shows in rotation, ~2 episodes a week each,
 * never a binge (design agreed 2026-11-28; see docs/TONIGHT.md).
 *
 * Phase 1 is hand-set rules (CONSTS below). Phase 2 fits them from the
 * owner's per-episode hit/fine/meh taps once ~60 exist — the same
 * learn-then-evaluate path as scripts/fit_weights.py, switched on only on the
 * owner's OK.
 *
 * Time: everything is LOCAL time, injected as `now`. A "night" runs 5am to
 * 5am, so an episode at 00:30 belongs to the evening before it.
 *
 * Inputs (buildLineup):
 *   now        Date
 *   checkin    {energy: low|medium|high, want: comfort|tension|think|laugh|escape} | null (skipped)
 *   rotation   [{tmdbId, pace (episodes/week), addedAt ISO, paused?, fromSeason?, fromEpisode?}]
 *              — order = owner's order; from* = last episode watched before tracking
 *   shows      Map tmdbId -> {name, genres, tone_tags, imdb, airing,
 *                             episodes: [{season, episode, name, runtime, airDate 'YYYY-MM-DD', imdb}]}
 *   watches    [{tmdbId, season, episode, watchedAt ISO}]   (Trakt, or "Mark watched")
 *   feedback   Map "tmdbId|season|episode" -> {verdict: hit|fine|meh, wantNext?}
 *   films      [{tmdbId, name, genres, tone_tags, baseScore 0..1}]
 *   opts       {shortOnly?}
 * Output: {cards, film, toRate, suggestions}
 */
(function (global) {
  "use strict";

  const CONSTS = {
    W: { due: 0.35, mood: 0.25, energy: 0.15, time: 0.15 },
    BONUS: { wantNext: 0.2, newEpisode: 0.2, sundayPrestige: 0.05, standout: 0.15 },
    NIGHT_START_HOUR: 5,          // 00:00-04:59 belongs to the previous night
    LATE_NIGHT_MIN: 23 * 60 + 30, // from 11:30pm, lean short
    SHORT_MAX_MIN: 35,
    STANDOUT_ABOVE_MEAN: 0.5,
    WEAK_BELOW_MEAN: 0.7,
    PRESTIGE_IMDB: 8.3,
    NEW_EPISODE_DAYS: 8,
    RATE_WINDOW_DAYS: 14,
    UNTOUCHED_DAYS: 21,
    MEH_RUN: 3,
  };

  // What each "want" leans toward (+) and away from (-), over the tags the
  // brain already tracks: TMDb genres (TV and film names) and tone tags.
  const MOODS = {
    comfort: { plus: ["Comedy", "Family", "Animation", "Romance", "Kids"],
               minus: ["Horror", "Thriller", "Crime", "War", "War & Politics", "dystopian", "paranoid"] },
    tension: { plus: ["Crime", "Thriller", "Mystery", "Action", "Action & Adventure", "War", "War & Politics",
                      "Western", "paranoid", "antihero"],
               minus: ["Comedy", "Family", "Kids"] },
    think:   { plus: ["Mystery", "Science Fiction", "Sci-Fi & Fantasy", "Documentary", "History",
                      "cerebral", "surreal", "dystopian"],
               minus: ["Kids", "Family"] },
    laugh:   { plus: ["Comedy", "Animation"],
               minus: ["Horror", "War", "War & Politics", "dystopian"] },
    escape:  { plus: ["Sci-Fi & Fantasy", "Science Fiction", "Fantasy", "Adventure", "Action & Adventure",
                      "Animation", "surreal"],
               minus: ["Documentary", "News", "Reality"] },
  };

  const epKey = (id, s, e) => `${id}|${s}|${e}`;
  const cmpEp = (a, b) => (a.season - b.season) || (a.episode - b.episode);

  /* ---- local-time helpers ---- */
  // Local calendar date of the night `date` belongs to. Clock hours, not
  // elapsed time: subtracting 5h of milliseconds is 4 or 6 clock hours on a
  // DST morning.
  function nightOf(date) {
    const back = date.getHours() < CONSTS.NIGHT_START_HOUR ? 1 : 0;
    return new Date(date.getFullYear(), date.getMonth(), date.getDate() - back);
  }
  const dayDiff = (a, b) => Math.round((a - b) / 86400e3);   // both local midnights; DST-safe by rounding
  const ymd = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  function weekStart(night) {        // Monday of the week this night is in
    return new Date(night.getFullYear(), night.getMonth(), night.getDate() - ((night.getDay() + 6) % 7));
  }
  const isLateNight = now => (now.getHours() * 60 + now.getMinutes() >= CONSTS.LATE_NIGHT_MIN) || now.getHours() < CONSTS.NIGHT_START_HOUR;

  /* ---- episodes ---- */
  function nextEpisode(show, watches, now) {
    const list = (show.episodes || []).filter(e => e.season > 0).slice().sort(cmpEp);
    const mine = watches.filter(w => w.tmdbId === show.tmdbId);
    const last = mine.length ? mine.slice().sort(cmpEp)[mine.length - 1] : null;
    const next = last ? list.find(e => cmpEp(e, last) > 0) : list[0];
    if (!next) return null;
    if (!next.airDate || next.airDate > ymd(now)) return null;   // not aired yet: caught up
    return next;
  }

  function meanImdb(show) {
    const r = (show.episodes || []).map(e => e.imdb).filter(x => typeof x === "number");
    return r.length ? r.reduce((s, x) => s + x, 0) / r.length : null;
  }

  function moodFit(title, checkin) {
    if (!checkin || !MOODS[checkin.want]) return 0.5;
    const tags = [...(title.genres || []), ...(title.tone_tags || [])];
    const m = MOODS[checkin.want];
    const pos = tags.filter(t => m.plus.includes(t)).length;
    const neg = tags.filter(t => m.minus.includes(t)).length;
    return Math.max(0, Math.min(1, 0.5 + 0.25 * pos - 0.25 * neg));
  }

  function energyFit(show, ep, checkin) {
    const energy = checkin && checkin.energy;
    const short = (ep.runtime || 60) <= CONSTS.SHORT_MAX_MIN;
    if (energy === "low") {
      const dense = (show.tone_tags || []).includes("cerebral") ? 0.25 : 0;
      return (short ? 1 : 0.5) - dense;
    }
    return 0.5;
  }

  /* ---- the week's one planned double ---- */
  function doubleUsed(watches, shows, night) {
    const start = weekStart(night);
    const perNight = new Map();
    for (const w of watches) {
      const n = nightOf(new Date(w.watchedAt));
      if (n < start || n > night) continue;
      const s = shows.get(w.tmdbId);
      const ep = s && (s.episodes || []).find(e => e.season === w.season && e.episode === w.episode);
      if (ep && (ep.runtime || 60) <= CONSTS.SHORT_MAX_MIN) continue;   // half-hour pairs are free
      const k = `${w.tmdbId}|${ymd(n)}`;
      perNight.set(k, (perNight.get(k) || 0) + 1);
    }
    return [...perNight.values()].some(c => c >= 2);
  }

  function lastWatch(watches, id) {
    let best = null;
    for (const w of watches) if (w.tmdbId === id && (!best || w.watchedAt > best.watchedAt)) best = w;
    return best;
  }

  function suggestionFor(entry, watches, feedback, now) {
    const mine = watches.filter(w => w.tmdbId === entry.tmdbId).slice().sort(cmpEp);
    const tail = mine.slice(-CONSTS.MEH_RUN);
    if (tail.length === CONSTS.MEH_RUN &&
        tail.every(w => (feedback.get(epKey(w.tmdbId, w.season, w.episode)) || {}).verdict === "meh")) {
      return { tmdbId: entry.tmdbId, kind: "pause", reason: "three 'meh' in a row" };
    }
    const last = lastWatch(watches, entry.tmdbId);
    const since = last ? new Date(last.watchedAt) : (entry.addedAt ? new Date(entry.addedAt) : null);
    if (since && dayDiff(nightOf(now), nightOf(since)) >= CONSTS.UNTOUCHED_DAYS) {
      return { tmdbId: entry.tmdbId, kind: "pause", reason: "three weeks untouched" };
    }
    return null;
  }

  function buildLineup(input) {
    const { now, checkin, rotation, shows, watches, feedback, films, opts } = input;
    const o = opts || {};
    const tonight = nightOf(now);
    const late = isLateNight(now);
    // Sunday evening, through to 5am: the night, not the calendar day.
    const sundayEvening = nightOf(now).getDay() === 0 && (now.getHours() >= 17 || now.getHours() < CONSTS.NIGHT_START_HOUR);
    const spentDouble = doubleUsed(watches, shows, tonight);
    const cards = [], suggestions = [];

    rotation.forEach((entry, order) => {
      if (entry.paused) return;
      const show = shows.get(entry.tmdbId);
      if (!show) return;
      const sug = suggestionFor(entry, watches, feedback, now);
      if (sug) suggestions.push(sug);
      // fromSeason/fromEpisode: the last episode watched before the show was added —
      // where you are, for the next episode only. Never a watch: it doesn't
      // count for spacing, tonight's limit, or rating.
      const seed = entry.fromSeason ? [{ tmdbId: entry.tmdbId, season: entry.fromSeason, episode: entry.fromEpisode || 0 }] : [];
      const ep = nextEpisode(show, [...seed, ...watches], now);
      if (!ep) return;
      const runtime = ep.runtime || 60;
      const short = runtime <= CONSTS.SHORT_MAX_MIN;
      if (o.shortOnly && !short) return;

      const reasons = [], warnings = [];
      const last = lastWatch(watches, entry.tmdbId);
      const lastFb = last ? feedback.get(epKey(last.tmdbId, last.season, last.episode)) : null;
      const tonightCount = watches.filter(w => w.tmdbId === entry.tmdbId &&
        +nightOf(new Date(w.watchedAt)) === +tonight).length;

      // The live-TV rule: one episode a night. Exceptions: a second half-hour
      // episode, or the week's one planned double of a show flagged "want next".
      let double = false;
      if (tonightCount >= 1) {
        if (short && tonightCount === 1) reasons.push("Half-hour show — a second episode is fine");
        else if (tonightCount === 1 && lastFb && lastFb.wantNext && !spentDouble) {
          double = true; reasons.push("This week's double — you wanted the next one");
        } else return;
      }

      const gap = 7 / (entry.pace || 2);
      const daysSince = last ? dayDiff(tonight, nightOf(new Date(last.watchedAt))) : gap;
      const due = Math.min(daysSince / gap, 2) / 2;
      if (!last) reasons.push(seed.length ? `Picking up at S${ep.season}E${ep.episode}` : "Not started yet");
      else if (tonightCount === 0) reasons.push(daysSince === 1 ? "Last episode yesterday" : `Last episode ${daysSince} days ago`);

      const mood = moodFit(show, checkin);
      if (checkin && mood >= 0.75) reasons.push(`Fits tonight's mood (${checkin.want})`);
      const energy = energyFit(show, ep, checkin);
      const time = late ? (short ? 1 : 0) : 0.5;
      if (late && short) reasons.push(`Short episode (${runtime} min) for late night`);

      let score = CONSTS.W.due * due + CONSTS.W.mood * mood + CONSTS.W.energy * energy + CONSTS.W.time * time;

      if (lastFb && lastFb.wantNext && tonightCount === 0 && daysSince >= 1) {
        score += CONSTS.BONUS.wantNext; reasons.push("You wanted the next one");
      }
      if (show.airing && dayDiff(new Date(now.getFullYear(), now.getMonth(), now.getDate()),
                                 new Date(`${ep.airDate}T00:00:00`)) <= CONSTS.NEW_EPISODE_DAYS) {
        score += CONSTS.BONUS.newEpisode; reasons.push("New episode this week");
      }
      if (sundayEvening && (show.imdb || 0) >= CONSTS.PRESTIGE_IMDB) {
        score += CONSTS.BONUS.sundayPrestige; reasons.push("Sunday night prestige slot");
      }
      const mean = meanImdb(show);
      if (mean != null && typeof ep.imdb === "number") {
        if (ep.imdb >= mean + CONSTS.STANDOUT_ABOVE_MEAN) {
          if (checkin && checkin.energy === "low") {
            score -= CONSTS.BONUS.standout; reasons.push(`Standout episode (IMDb ${ep.imdb}) — save it for a high-energy night`);
          } else if (checkin && checkin.energy === "high") {
            score += CONSTS.BONUS.standout; reasons.push(`Standout episode (IMDb ${ep.imdb}) — tonight's the night`);
          } else reasons.push(`Standout episode (IMDb ${ep.imdb})`);
        } else if (ep.imdb <= mean - CONSTS.WEAK_BELOW_MEAN) {
          warnings.push(`Weaker episode next (IMDb ${ep.imdb}, show average ${mean.toFixed(1)})`);
        }
      }

      cards.push({ tmdbId: entry.tmdbId, name: show.name, next: ep, score: Math.round(score * 1e6) / 1e6,
                   double, reasons, warnings, order });
    });

    cards.sort((a, b) => (b.score - a.score) || (a.order - b.order));
    cards.forEach(c => { delete c.order; });

    let film = null;
    (films || []).forEach((f, i) => {
      const s = 0.6 * (f.baseScore || 0) + 0.4 * moodFit(f, checkin);
      if (!film || s > film.score) film = { tmdbId: f.tmdbId, name: f.name, score: s, i };
    });
    if (film) {
      delete film.i;
      film.score = Math.round(film.score * 1e6) / 1e6;
      const nightDay = nightOf(now).getDay();   // 00:30 Sunday is still Saturday night
      film.promoted = !!(checkin && checkin.energy === "high") || nightDay === 5 || nightDay === 6;
    }

    const cutoff = now.getTime() - CONSTS.RATE_WINDOW_DAYS * 86400e3;
    const seenKeys = new Set();
    const toRate = watches
      .filter(w => new Date(w.watchedAt).getTime() >= cutoff && !feedback.has(epKey(w.tmdbId, w.season, w.episode)))
      .slice().sort((a, b) => (a.watchedAt < b.watchedAt ? 1 : a.watchedAt > b.watchedAt ? -1 : 0))
      .filter(w => { const k = epKey(w.tmdbId, w.season, w.episode); if (seenKeys.has(k)) return false; seenKeys.add(k); return true; })
      .map(w => ({ tmdbId: w.tmdbId, season: w.season, episode: w.episode, watchedAt: w.watchedAt,
                   name: (shows.get(w.tmdbId) || {}).name || null }));

    return { cards, film, toRate, suggestions };
  }

  /* ---- what a write result means for the page ----
   * The outbox (write-queue.js) answers every submit with one of these. An
   * optimistic edit is undone when the write was never taken (another tab
   * holds the account, no storage room, not signed in) or the server refused
   * it; it stays when the write is still queued and will be sent. Mirrors the
   * cases status-edit.js handles for the other pages. */
  function writeOutcome(r) {
    const why = r && r.error ? (r.error.message || String(r.error)) : "unknown error";
    if (!r || r.ok) return { undo: false, message: null };
    if (r.notConnected) return { undo: true, message: "Not saved: log in to save changes." };
    if (r.readOnly) return { undo: true, message: "Not saved: another tab has this account open. Make the change there, or close it and reload." };
    if (r.lost) return { undo: true, message: `Not saved: the browser wouldn't store it (${why}). Please do it again.` };
    if (r.deferred) return { undo: false, message: "Saved for later: it will be sent when you sign back in." };
    if (r.permanent) return { undo: true, message: `Couldn't save: ${why}.` };
    return { undo: false, message: "Saved here; it will be sent when you're back online." };
  }

  const API = { buildLineup, nextEpisode, moodFit, nightOf, writeOutcome, CONSTS, MOODS, epKey };
  global.TonightCore = API;
  if (typeof module !== "undefined" && module.exports) module.exports = API;
})(typeof globalThis !== "undefined" ? globalThis : this);
