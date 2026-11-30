/* The confirm queue's two decisions — "I've seen this (status)" and "haven't
 * seen this" — with their optimistic card-drop made accountable.
 *
 * What these replace (confirm.js, before):
 *   · confirmSeen awaited queueAdd then setStatus directly, so a single
 *     dropped request lost the rating; the rollback path re-rendered but the
 *     user had to notice an alert.
 *   · skip() dropped the card and then swallowed the error entirely
 *     (`catch (e) { /* best-effort *\/ }`). A failed skip looked identical to a
 *     successful one and the title came back the next day with no explanation.
 *
 * Both now go through the durable outbox: the card stays dropped while the
 * write is retried, and comes BACK only if the write permanently fails.
 * queue-before-status (ADR 0005) is expressed as one ordered group, so the
 * outbox enforces it — including a failed queueAdd withholding the status.
 *
 * Dependency-injected; confirm.js supplies the DOM callbacks.
 */
(function (global) {
  "use strict";

  const key = (id, kind) => `${id}|${kind}`;

  /* deps:
   *   isLoggedIn()    -> boolean
   *   submit(ops)     -> Promise<{ok, error, permanent}>
   *   markHandled(k)  -> void   (hide the card; record it for this session)
   *   unmarkHandled(k)-> void   (undo the above)
   *   restore()       -> void   (re-render the deck so the card comes back)
   *   notify(msg, kind) -> void
   */
  async function confirmSeen(deps, title) {
    if (!deps.isLoggedIn()) {
      deps.notify("Log in (top right) to confirm.", "auth");
      return { ok: false, reason: "auth" };
    }
    const k = key(title.tmdbId, title.kind);
    deps.markHandled(k);
    // Queue first (so ingest adds the row) THEN status (so sync marks it seen).
    const result = await deps.submit([
      { op: "queueAdd", key: k, args: { tmdbId: title.tmdbId, kind: title.kind, name: title.name } },
      // source 'manual': without one the bake stores source NULL and a later
      // Clear is never honoured (Kejjeh/tv-and-movies-brain#17, option A).
      { op: "setStatus", key: k, args: { tmdbId: title.tmdbId, kind: title.kind, status: title.status, source: "manual" } },
    ]);
    if (result.ok) return { ok: true };
    return rollback(deps, k, `Couldn't save “${title.name}”`, result);
  }

  async function skipTitle(deps, title) {
    if (!deps.isLoggedIn()) {
      deps.notify("Log in (top right) to skip.", "auth");
      return { ok: false, reason: "auth" };
    }
    const k = key(title.tmdbId, title.kind);
    deps.markHandled(k);
    const result = await deps.submit([
      { op: "markSkipped", key: k, args: { tmdbId: title.tmdbId, kind: title.kind } },
    ]);
    if (result.ok) return { ok: true };
    // A silently-lost skip is the worst of the three: the card is gone, so the
    // user believes the queue has learned something it hasn't.
    return rollback(deps, k, "Couldn't record “haven't seen”", result);
  }

  /* ---- Tone tab: "is this <mood>?" — yes / no ----
   * One card per mood guess, so the key is per mood: two moods of one title
   * are two cards, two rows in tone_votes and two outbox slots. The nightly
   * bake merges a vote into title_tones (yes adds that mood, no removes only
   * that mood; sync_statuses.apply_tone_votes). */
  const toneKey = (id, kind, tone) => `${id}|${kind}|${tone}`;

  async function voteTone(deps, v) {
    if (!deps.isLoggedIn()) {
      deps.notify("Log in (top right) to answer.", "auth");
      return { ok: false, reason: "auth" };
    }
    const k = toneKey(v.tmdbId, v.kind, v.tone);
    deps.markHandled(k);
    const result = await deps.submit([
      { op: "setToneVote", key: k, args: { tmdbId: v.tmdbId, kind: v.kind, tone: v.tone, verdict: v.verdict } },
    ]);
    if (result.ok) return { ok: true };
    return rollback(deps, k, `Couldn't save your answer for “${v.name}”`, result);
  }

  /* The Tone deck: the shipped guesses (tone-guesses.json, in its order) less
   * any already answered — a vote on record, or the mood already on the title
   * in data.json — and any for a title data.json can't name. Pure. */
  function toneDeck(guesses, titlesByKey, votes) {
    const out = [];
    for (const g of guesses) {
      const t = titlesByKey.get(key(g.tmdb_id, g.kind));
      if (!t) continue;
      const tk = toneKey(g.tmdb_id, g.kind, g.tone);
      if (votes.has(tk) || (t.tone_tags || []).includes(g.tone)) continue;
      out.push({ tmdb_id: g.tmdb_id, kind: g.kind, name: t.name, year: t.year, tone: g.tone, toneKey: tk });
    }
    return out;
  }

  /* The Answered view: every shipped guess you have voted on, with your
   * answer, newest vote first, so a misclick can be changed. A "yes" stays
   * listed after the bake puts the mood on the title. `votes` is a Map
   * toneKey -> {verdict, at}; `at` is an ISO time, so it sorts as text. Pure. */
  function toneAnswered(guesses, titlesByKey, votes) {
    const out = [];
    for (const g of guesses) {
      const tk = toneKey(g.tmdb_id, g.kind, g.tone);
      const v = votes.get(tk);
      const t = titlesByKey.get(key(g.tmdb_id, g.kind));
      if (!v || !t) continue;
      out.push({ card: { tmdb_id: g.tmdb_id, kind: g.kind, name: t.name, year: t.year,
                         tone: g.tone, toneKey: tk, verdict: v.verdict }, at: v.at || "" });
    }
    out.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
    return out.map(o => o.card);
  }

  /* How the guesses are doing: per mood and per number of agreeing outside
   * sources (`support`, 0-2), how many you answered and how often Yes. `low`
   * is the 95% Wilson lower bound on the yes rate, so 3 for 3 doesn't read as
   * a sure thing. `ready` marks a group with enough answers (READY_MIN) whose
   * lower bound clears READY_LOW: a candidate for tagging the rest
   * automatically. That switch is the owner's decision; nothing here acts on
   * it. Pure. */
  const READY_MIN = 10;
  const READY_LOW = 0.9;

  function wilsonLow(yes, n) {
    if (!n) return 0;
    const z = 1.96, p = yes / n, z2 = z * z;
    return (p + z2 / (2 * n) - z * Math.sqrt(p * (1 - p) / n + z2 / (4 * n * n))) / (1 + z2 / n);
  }

  function toneScorecard(guesses, votes) {
    const rows = new Map();
    for (const gu of guesses) {
      const k = `${gu.tone}|${gu.support}`;
      const r = rows.get(k) || { tone: gu.tone, support: gu.support, total: 0, voted: 0, yes: 0 };
      r.total++;
      const v = votes.get(toneKey(gu.tmdb_id, gu.kind, gu.tone));
      if (v) { r.voted++; if (v.verdict === "yes") r.yes++; }
      rows.set(k, r);
    }
    return [...rows.values()]
      .map(r => {
        const low = wilsonLow(r.yes, r.voted);
        return { ...r, left: r.total - r.voted, rate: r.voted ? r.yes / r.voted : null, low,
                 ready: r.voted >= READY_MIN && low >= READY_LOW };
      })
      .sort((a, b) => a.tone.localeCompare(b.tone) || b.support - a.support);
  }

  function rollback(deps, k, what, result) {
    deps.unmarkHandled(k);
    deps.restore();
    if (result.readOnly) {
      // Never taken: this tab does not hold the account's outbox. The card
      // comes back because the decision has to be made where it can be saved.
      deps.notify(`${what} — ${errText(result.error)}.`, "error");
      return { ok: false, reason: "write", readOnly: true, error: result.error };
    }
    if (result.deferred) {
      // The session ended before the write went out; the outbox still holds it
      // under the account that made it. The card returns to the deck because
      // this tab is no longer that account — but the decision is not lost, and
      // telling the user it failed would send them to re-do work already
      // queued.
      deps.notify(`${what} yet — it's kept, and goes out the next time you log in to this account.`, "error");
      return { ok: false, reason: "write", deferred: true, error: result.error };
    }
    /* Ran out of retries rather than being refused: the write is still in
     * the outbox, on disk, and goes out when the connection is back. The card
     * returns so the deck is honest about what this browser has actually
     * confirmed — but the decision is not lost, and must not be reported as
     * though it were. `lost` is not this case: nothing is holding that one,
     * so it falls through to the tail and asks for the decision again. */
    if (!result.permanent && !result.lost) {
      deps.notify(
        `${what} yet — there's no connection. It's kept, and goes out by itself when you're back online.`,
        "error",
      );
      return { ok: false, reason: "write", stalled: true, error: result.error };
    }
    deps.notify(`${what} — it's back in the deck. ${errText(result.error)}`, "error");
    return { ok: false, reason: "write", error: result.error };
  }

  function errText(err) {
    if (!err) return "";
    return String(err.message || err);
  }

  /* "Rate seen": seen titles with no real reaction yet ("Seen" shrugs and
     "Started"). The ones you watched most recently come first (watched_at:
     Trakt's last watch, a UTC day), so tonight's watch is on top while you
     still remember it; then the rest, newest TMDb id first as a proxy. */
  const RATE_CAP = 80;
  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

  function watchedWhen(day, today) {
    const days = Math.round((Date.parse(today) - Date.parse(day)) / 86400000);
    if (days <= 0) return "today";
    if (days === 1) return "yesterday";
    if (days < 7) return `${days} days ago`;
    const [y, m, d] = day.split("-").map(Number);
    return `on ${MONTHS[m - 1]} ${d}` + (y === Number(today.slice(0, 4)) ? "" : `, ${y}`);
  }

  function rateDeck(titles, today) {
    return titles
      .filter(t => t.seen && (t.status === "ok" || t.status === "started"))
      .sort((a, b) => (b.watched_at || "").localeCompare(a.watched_at || "") ||
                      (b.tmdb_id || 0) - (a.tmdb_id || 0))
      .slice(0, RATE_CAP)
      .map(t => ({
        tmdb_id: t.tmdb_id, kind: t.kind, name: t.name, year: t.year,
        sub: t.watched_at
          ? `you watched this ${watchedWhen(t.watched_at, today)} — how was it?`
          : `you marked this “${t.status === "started" ? "Started" : "Seen"}” — how was it?`,
      }));
  }

  const API = { confirmSeen, skipTitle, voteTone, toneDeck, toneAnswered, toneKey, toneScorecard, wilsonLow,
                rateDeck, watchedWhen };
  global.ConfirmActions = API;
  if (typeof module !== "undefined" && module.exports) module.exports = API;
})(typeof globalThis !== "undefined" ? globalThis : this);
