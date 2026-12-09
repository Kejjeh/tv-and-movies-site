/* Tonight page — glue only. The decisions live in tonight-core.js (lineup),
 * tonight-sources.js (Trakt + TMDb) and status-store.js (rows); every write
 * goes through the durable outbox (write-queue.js), never straight to
 * Supabase.
 *
 * One visit when you sit down: rate what you watched since last time, tap a
 * mood, get the lineup. Below that, the rotation itself. docs/TONIGHT.md.
 */
(function (global) {
  "use strict";
  const S = global.StatusStore, Core = global.TonightCore, Src = global.TonightSources;
  const esc = global.escapeHtml;
  const $ = id => document.getElementById(id);

  const CHECKIN_KEEP_HOURS = 3;          // a reload within the evening keeps tonight's mood
  const CHECKIN_STORE = "tonight.checkin";
  const ENERGIES = [["low", "Low"], ["medium", "Medium"], ["high", "High"]];
  const WANTS = [["comfort", "Comfort"], ["tension", "Tension"], ["think", "Think"],
                 ["laugh", "Laugh"], ["escape", "Escape"]];

  let DATA = null, BY_KEY = new Map();
  let POSTERS = null;   // web/posters.js page glue
  const posterSlot = (id, kind, name) => global.Posters
    ? global.Posters.slotHtml(id, kind, { extraClass: "card-poster", name }) : "";
  function mountPosters(root) {
    if (POSTERS) POSTERS.mount(root);
    else if (global.Posters) global.Posters.mountPosters(root, null);
  }
  let writes = null, user = null;
  const st = {
    rotation: [], feedback: new Map(), manual: [],
    trakt: { episodes: [], movies: [], unmapped: [], showTitles: {} }, traktError: null,
    shows: new Map(), showErrors: [],
    checkin: undefined,          // undefined: not asked yet tonight; null: skipped
    pick: { energy: null, want: null }, shortOnly: false,
    films: [], started: [], scoredTv: [],
  };

  /* ---------- small helpers ---------- */
  const status = (msg, kind) => {
    const el = $("t-status");
    el.hidden = !msg; el.textContent = msg || ""; el.className = `t-status ${kind || ""}`;
  };
  const epLabel = e => `S${e.season}E${e.episode}`;
  // Rotation shows have TMDb's name; any other watched show takes Trakt's
  // title, then the brain's. The bare id is a last resort.
  const showName = id => (st.shows.get(id) || {}).name || (st.rotation.find(r => r.tmdbId === id) || {}).name
    || (st.trakt.showTitles || {})[id] || (BY_KEY.get(`${id}|tv`) || {}).name || `Show ${id}`;
  // Family card (card-glue.js): a name that opens the title's card.
  const famTv = (id, html) => (global.CardGlue ? global.CardGlue.titleLink("tv", id, html) : html);
  const famFilm = (id, html) => (global.CardGlue ? global.CardGlue.titleLink("movie", id, html) : html);
  const localStore = {
    get(k) { try { return JSON.parse(global.localStorage.getItem(k)); } catch (_) { return null; } },
    set(k, v) { try { global.localStorage.setItem(k, JSON.stringify(v)); } catch (_) {} },
    del(k) { try { global.localStorage.removeItem(k); } catch (_) {} },
  };

  // Trakt and "Mark watched" can both report one episode: keep one row,
  // Trakt's when it has it (it knows the real time), and of a rewatch the
  // latest time (Trakt lists newest first).
  function allWatches() {
    const m = new Map();
    for (const w of st.manual) m.set(Core.epKey(w.tmdbId, w.season, w.episode), w);
    const fromTrakt = new Set();
    for (const w of st.trakt.episodes) {
      const k = Core.epKey(w.tmdbId, w.season, w.episode);
      if (fromTrakt.has(k) && m.get(k).watchedAt >= w.watchedAt) continue;
      fromTrakt.add(k); m.set(k, w);
    }
    return [...m.values()];
  }

  function lastWatchedOf(entry, watches) {
    let best = entry.fromSeason ? { season: entry.fromSeason, episode: entry.fromEpisode || 0 } : null;
    for (const w of watches) {
      if (w.tmdbId !== entry.tmdbId) continue;
      if (!best || w.season > best.season || (w.season === best.season && w.episode > best.episode)) best = w;
    }
    return best;
  }

  async function submit(ops) {
    if (!writes) return { ok: false, notConnected: true, error: new Error("not connected") };
    return writes.submit(ops);
  }

  // Undo the optimistic edit if the write was never taken or was refused;
  // say what happened either way (TonightCore.writeOutcome has the cases).
  function settle(r, undo) {
    const o = Core.writeOutcome(r);
    if (o.undo) undo();
    if (o.message) status(o.message, o.undo ? "error" : "note");
    return o;
  }

  /* ---------- loading ---------- */
  async function loadData() {
    const r = await fetch("data.json");
    DATA = await r.json();
    BY_KEY = new Map(DATA.titles.map(t => [`${t.tmdb_id}|${t.kind}`, t]));
    if (global.CardGlue) global.CardGlue.setTitles(() => DATA.titles);
    POSTERS = global.Posters ? global.Posters.forPage(DATA.titles) : null;
    // The brain's own ranking, as on the home page: films for the film card,
    // shows for "fill a free slot".
    const params = { weights: DATA.weights, role_weights: DATA.role_weights,
                     status_multipliers: DATA.status_multipliers, narratives: DATA.narratives };
    const profile = global.buildProfile(DATA.titles, DATA.status_affinity);
    const scored = DATA.titles.filter(t => !t.seen && (t.imdb_rating == null || t.imdb_rating >= 7.5))
      .map(t => ({ t, score: global.scoreCandidate(t, profile, [], params).score }))
      .sort((a, b) => b.score - a.score);
    const top = scored.length ? scored[0].score : 1;
    st.films = scored.filter(x => x.t.kind === "movie").slice(0, 40)
      .map(x => ({ tmdbId: x.t.tmdb_id, name: x.t.name, year: x.t.year, imdb: x.t.imdb_rating,
                   genres: x.t.genres || [], tone_tags: x.t.tone_tags || [], baseScore: x.score / top }));
    // Shows to offer for the rotation (rotation-picks.js): started ones, then
    // the top-scored unseen ones, on your services first.
    st.started = DATA.titles.filter(t => t.kind === "tv" && t.seen && t.status === "started");
    st.scoredTv = scored.filter(x => x.t.kind === "tv").slice(0, 12);
  }

  async function loadTrakt() {
    st.traktError = null;
    if (!global.TRAKT_CLIENT_ID || !global.TRAKT_USER) return;
    // The whole history, not a recent window: a show paused for months still
    // needs its last episode to know where you are.
    try {
      st.trakt = await Src.fetchTraktHistory({ clientId: global.TRAKT_CLIENT_ID, user: global.TRAKT_USER });
    } catch (e) {
      st.traktError = e.message || String(e);
    }
  }

  async function loadShows() {
    const watches = allWatches();
    st.showErrors = [];
    await Promise.all(st.rotation.map(async entry => {
      try {
        const { show, episodes } = await Src.loadShowEpisodes(entry.tmdbId, lastWatchedOf(entry, watches),
          { apiKey: global.TMDB_API_KEY });
        st.shows.set(entry.tmdbId, Src.showFor(show, episodes, BY_KEY.get(`${entry.tmdbId}|tv`)));
      } catch (e) {
        st.showErrors.push(`${entry.name || entry.tmdbId}: ${e.message || e}`);
      }
    }));
  }

  async function loadOwnerRows() {
    const [rotation, feedback, manual] = await Promise.all([S.loadRotation(), S.loadFeedback(), S.loadManualWatches()]);
    st.rotation = rotation; st.feedback = feedback; st.manual = manual;
  }

  async function reloadAll() {
    status("Loading tonight…");
    try {
      await Promise.all([loadOwnerRows(), loadTrakt()]);
      await loadShows();
      status(null);
    } catch (e) {
      // A missing table (migration not run) reads as an error, not an empty rotation.
      status(`Couldn't load your rotation: ${e.message || e}. If this is the first run, the Tonight tables may not exist yet (supabase/tonight.sql).`, "error");
    }
    render();
  }

  /* ---------- rendering ---------- */
  function lineupNow() {
    return Core.buildLineup({
      now: new Date(), checkin: st.checkin || null, rotation: st.rotation, shows: st.shows,
      watches: allWatches(), feedback: st.feedback, films: st.films, opts: { shortOnly: st.shortOnly },
    });
  }

  function render() {
    const banner = [];
    if (!global.TRAKT_CLIENT_ID || !global.TRAKT_USER) banner.push("Trakt isn't connected yet, so only “Mark watched” taps count as watched.");
    if (st.traktError) banner.push(st.traktError);
    if (st.trakt.truncated) banner.push(`Trakt history is longer than this page reads (${(Src.MAX_TRAKT_PAGES * Src.TRAKT_PAGE).toLocaleString()} plays), so a show last watched before then may restart too early. Remove and re-add it with its “Next up” episode.`);
    if (st.trakt.unmapped.length) banner.push(`${st.trakt.unmapped.length} Trakt episode(s) couldn't be matched to a TMDb show and were left out.`);
    if (st.showErrors.length) banner.push(`Couldn't load episodes for: ${st.showErrors.join("; ")}`);
    if (banner.length && $("t-status").hidden) status(banner.join(" "), st.traktError ? "error" : "note");
    // "Does it get better?" (season-trend-panel.js): started shows are public, so it shows logged out too.
    if (global.SeasonTrendPanel) global.SeasonTrendPanel.update($("t-trend"), { rotation: user ? st.rotation : [], started: st.started });
    if (!user) {
      $("t-checkin").innerHTML = `<p class="empty">Log in (top right) to use Tonight.</p>`;
      ["t-rate", "t-lineup", "t-suggest"].forEach(id => { $(id).hidden = true; });
      $("t-rotation").innerHTML = "";
      return;
    }
    const L = lineupNow();
    renderRate(L.toRate);
    renderCheckin();
    renderLineup(L);
    renderSuggestions(L.suggestions);
    renderRotation();
  }

  function renderRate(toRate) {
    const el = $("t-rate");
    el.hidden = toRate.length === 0;
    if (!toRate.length) { el.innerHTML = ""; return; }
    el.innerHTML = `<h2>Since last time</h2>` + toRate.map(w => {
      const k = Core.epKey(w.tmdbId, w.season, w.episode);
      return `<article class="t-rate-row" data-key="${esc(k)}">
        <div><strong>${famTv(w.tmdbId, esc(w.name || showName(w.tmdbId)))}</strong> ${epLabel(w)}
          <span class="t-dim">${new Date(w.watchedAt).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" })}</span></div>
        <div class="t-verdicts">
          <button class="chip" data-verdict="hit">Hit</button>
          <button class="chip" data-verdict="fine">Fine</button>
          <button class="chip" data-verdict="meh">Meh</button>
          <label class="t-want"><input type="checkbox" data-want> Want the next one</label>
        </div></article>`;
    }).join("");
  }

  function renderCheckin() {
    const el = $("t-checkin");
    if (st.checkin !== undefined) {
      const c = st.checkin;
      el.innerHTML = `<p class="t-mood">Tonight: ${c ? `${esc(c.energy)} energy · ${esc(c.want)}` : "no mood set"}
        ${st.shortOnly ? " · short only" : ""} <button class="auth-btn" id="t-change">Change</button></p>`;
      $("t-change").onclick = () => { st.checkin = undefined; localStore.del(CHECKIN_STORE); render(); };
      return;
    }
    const chips = (list, sel, attr) => list.map(([v, label]) =>
      `<button class="chip${sel === v ? " active" : ""}" data-${attr}="${v}">${label}</button>`).join("");
    el.innerHTML = `<h2>How are you tonight?</h2>
      <div class="t-chips" id="t-energy">${chips(ENERGIES, st.pick.energy, "energy")}</div>
      <div class="t-chips" id="t-want">${chips(WANTS, st.pick.want, "want")}</div>
      <div class="t-chips">
        <label class="t-want"><input type="checkbox" id="t-short"${st.shortOnly ? " checked" : ""}> Short only</label>
        <button class="auth-btn" id="t-skip">Skip, just pick</button>
      </div>`;
  }

  function renderLineup(L) {
    const el = $("t-lineup");
    if (st.checkin === undefined) { el.hidden = true; return; }
    el.hidden = false;
    const cardHtml = L.cards.map((c, i) => `
      <article class="t-card${i === 0 ? " t-top" : ""}">
        ${posterSlot(c.tmdbId, "tv", c.name)}
        <h3>${famTv(c.tmdbId, esc(c.name))}${c.double ? ' <span class="t-badge">double</span>' : ""}</h3>
        <div class="t-ep">${epLabel(c.next)}${c.next.name ? ` · “${esc(c.next.name)}”` : ""}${c.next.runtime ? ` · ${c.next.runtime} min` : ""}</div>
        <ul class="t-reasons">${c.reasons.map(r => `<li>${esc(r)}</li>`).join("")}</ul>
        ${c.warnings.map(w => `<p class="t-warn">⚠ ${esc(w)}</p>`).join("")}
        <div class="t-fam" data-fam="tv:${c.tmdbId}"></div>
        ${previouslyOnHtml(c)}
        <button class="auth-btn" data-watched="${c.tmdbId}|${c.next.season}|${c.next.episode}">Mark watched</button>
      </article>`);
    const f = L.film;
    const filmBrain = f ? BY_KEY.get(`${f.tmdbId}|movie`) : null;
    const film = f ? `<article class="t-card t-film">
        ${posterSlot(f.tmdbId, "movie", f.name)}
        <h3>${famFilm(f.tmdbId, esc(f.name))}${filmBrain && filmBrain.year ? ` (${filmBrain.year})` : ""}</h3>
        <div class="t-ep">Film night instead?${filmBrain && filmBrain.imdb_rating ? ` · IMDb ${filmBrain.imdb_rating}` : ""}</div>
        <div class="t-fam" data-fam="movie:${f.tmdbId}"></div>
      </article>` : "";
    const empty = L.cards.length ? "" : `<p class="empty">${st.rotation.length
      ? "Nothing due tonight — you're caught up or already watched tonight's episodes."
      : "Your rotation is empty. Add a show below."}</p>`;
    // A promoted film (high energy, Friday, Saturday) moves up to second — a
    // real alternative to the top show, not a replacement for the rotation.
    const order = cardHtml.slice();
    if (film) order.splice(f.promoted ? Math.min(1, order.length) : order.length, 0, film);
    el.innerHTML = `<h2>Tonight's lineup</h2>` + order.join("") + empty;
    mountPosters(el);
    mountFamily(el);
  }

  /* ---------- Screen family: "Elsewhere" badges ----------
   * Each card leaves a <div data-fam="kind:id"> slot; the badge row (built by
   * family.js with textContent) fills it once links.json has loaded. */
  function mountFamily(root) {
    const G = global.FamilyGlue, F = global.Family;
    if (!G || !F || !root) return;
    for (const slot of root.querySelectorAll("[data-fam]")) {
      const k = F.parseKey(slot.dataset.fam);
      const row = k ? G.badgeRow(document, { kind: k.kind, tmdb_id: k.id }) : null;
      slot.replaceChildren(...(row ? [row] : []));
    }
  }

  /* ---------- "Previously on…" (previously-on.js) ----------
   * After a 14-night gap, a folded recap of the last two episodes watched.
   * The TMDb summaries are fetched only when it's opened. */
  const PREV_CACHE = global.PreviouslyOn ? global.PreviouslyOn.sessionCache() : null;
  function previouslyOnHtml(card) {
    const P = global.PreviouslyOn;
    if (!P) return "";
    const entry = st.rotation.find(r => r.tmdbId === card.tmdbId) || {};
    return P.detailsHtml(P.recapFor({ tmdbId: card.tmdbId, watches: allWatches(), next: card.next, now: new Date(),
      from: entry.fromSeason ? { season: entry.fromSeason, episode: entry.fromEpisode || 0 } : null }));
  }
  async function onPrevToggle(ev) {
    const d = ev.target;
    if (!d.matches || !d.matches("details.t-prev") || !d.open || d.dataset.loaded) return;
    const P = global.PreviouslyOn, body = d.querySelector(".t-prev-body");
    const { tmdbId, episodes } = P.parsePrev(d.dataset.prev);
    d.dataset.loaded = "1";
    body.innerHTML = `<p class="t-dim">Loading…</p>`;
    try {
      body.innerHTML = P.overviewsHtml(await P.loadOverviews(tmdbId, episodes,
        { apiKey: global.TMDB_API_KEY, cache: PREV_CACHE }), esc);
    } catch (e) {
      delete d.dataset.loaded;   // closing and reopening tries again
      body.innerHTML = `<p class="t-dim">Couldn't load the summaries: ${esc(e.message || e)}</p>`;
    }
  }

  function renderSuggestions(sugs) {
    const el = $("t-suggest");
    el.hidden = sugs.length === 0;
    el.innerHTML = sugs.map(s => `<p class="t-sug">Pause <strong>${famTv(s.tmdbId, esc(showName(s.tmdbId)))}</strong>? (${esc(s.reason)})
      <button class="auth-btn" data-pause="${s.tmdbId}">Pause it</button></p>`).join("");
  }

  function renderRotation() {
    const el = $("t-rotation");
    const inRot = new Set(st.rotation.map(r => r.tmdbId));
    const rows = st.rotation.map(r => `
      <li class="t-rot${r.paused ? " t-paused" : ""}" data-id="${r.tmdbId}">
        <span>${famTv(r.tmdbId, esc(r.name || showName(r.tmdbId)))}</span>
        <select data-pace aria-label="Episodes a week">${[1, 2, 3].map(n =>
          `<option value="${n}"${r.pace === n ? " selected" : ""}>${n}/week</option>`).join("")}</select>
        <button class="auth-btn" data-toggle>${r.paused ? "Resume" : "Pause"}</button>
        <button class="auth-btn" data-remove>Remove</button>
      </li>`).join("");
    const active = st.rotation.filter(r => !r.paused).length;
    const picks = global.RotationPicks.rotationPicks({ started: st.started, scored: st.scoredTv,
      inRotation: inRot, services: global.QuickFilters.MY_SERVICES });
    const need = global.RotationPicks.toFill(st.rotation);
    const fill = picks.slice(0, need);
    const offer = picks.slice(need, need + 8);
    const fillBox = fill.length ? `
      <div class="t-fill">
        <h3>Fill your rotation</h3>
        <p class="t-dim">${active ? `${active} active; the plan is ${global.RotationPicks.PLANNED}.` : `Nothing in rotation yet; the plan is ${global.RotationPicks.PLANNED} shows.`} These fit best:</p>
        <ul>${fill.map(p => `<li><strong>${famTv(p.t.tmdb_id, esc(p.t.name))}</strong> <span class="t-dim">${esc(p.why)}</span>
          <button class="auth-btn" data-add="${p.t.tmdb_id}">Add</button><div class="t-fam" data-fam="tv:${Number(p.t.tmdb_id)}"></div></li>`).join("")}</ul>
        ${fill.length > 1 ? `<button class="auth-btn" id="t-fill-all" data-ids="${fill.map(p => p.t.tmdb_id).join(",")}">Add all ${fill.length}</button>` : ""}
      </div>` : "";
    const options = DATA.titles.filter(t => t.kind === "tv" && !inRot.has(t.tmdb_id))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(t => `<option value="${esc(t.name)}${t.year ? ` (${t.year})` : ""}" data-id="${t.tmdb_id}"></option>`).join("");
    el.innerHTML = `<h2>Rotation <span class="t-dim">${active} active${active > 3 ? " — more than the 3 you planned" : ""}</span></h2>
      <ul class="t-rot-list">${rows || '<li class="t-dim">No shows yet.</li>'}</ul>
      ${fillBox}
      <h3>${fill.length ? "Or add another" : "Add a show"}</h3>
      ${offer.length ? `<div class="t-chips">${offer.map(c =>
        `<button class="chip" data-add="${c.t.tmdb_id}" title="${esc(c.why)}">${esc(c.t.name)}</button>`).join("")}</div>` : ""}
      <div class="t-add">
        <input id="t-add-name" list="t-titles" placeholder="Any show in your brain">
        <datalist id="t-titles">${options}</datalist>
        <label>Next up: S<input id="t-add-s" type="number" min="1" class="t-num"> E<input id="t-add-e" type="number" min="1" class="t-num"></label>
        <button class="auth-btn" id="t-add-btn">Add</button>
      </div>
      <p class="t-dim">“Next up” is the episode you'll watch next. Leave it empty to start from episode 1, or to let Trakt say where you are.</p>`;
    mountFamily(el);
  }

  /* ---------- actions ---------- */
  async function rate(key, verdict, wantNext) {
    const [id, s, e] = key.split("|").map(Number);
    const before = st.feedback.get(key);
    st.feedback.set(key, { verdict, wantNext });
    render();
    const r = await submit([{ op: "rateEpisode", key, args: { tmdbId: id, season: s, episode: e, verdict, wantNext } }]);
    settle(r, () => { if (before) st.feedback.set(key, before); else st.feedback.delete(key); render(); });
  }

  async function markWatched(key) {
    const [id, s, e] = key.split("|").map(Number);
    const row = { tmdbId: id, season: s, episode: e, watchedAt: new Date().toISOString(), source: "manual" };
    st.manual.push(row);
    if (!st.shows.has(id) || !(st.shows.get(id).episodes || []).some(x => x.season === s && x.episode === e + 1)) {
      await loadShows();   // crossing into a season we haven't loaded
    }
    render();
    const r = await submit([{ op: "markWatched", key: `w|${key}`, args: row }]);
    settle(r, () => { st.manual = st.manual.filter(w => w !== row); render(); });
  }

  async function saveRotation(entry, op) {
    const r = await submit([{ op: op || "setRotation", key: `rot|${entry.tmdbId}`, args: entry }]);
    // Undo by reloading what the server holds, keeping the reason on screen.
    const o = settle(r, () => {});
    if (o.undo) { await reloadAll(); status(o.message, "error"); }
  }

  async function addShow(tmdbId, fromSeason, fromEpisode) {
    if (st.rotation.some(r => r.tmdbId === tmdbId)) return;
    const t = BY_KEY.get(`${tmdbId}|tv`);
    const entry = { tmdbId, name: t ? t.name : null, pace: 2, position: st.rotation.length, paused: false,
                    fromSeason: fromSeason || null, fromEpisode: fromSeason ? (fromEpisode || 0) : null,
                    addedAt: new Date().toISOString() };
    st.rotation.push(entry);
    await loadShows();
    render();
    await saveRotation(entry);
  }

  function setCheckin(checkin) {
    st.checkin = checkin;
    localStore.set(CHECKIN_STORE, { checkin, shortOnly: st.shortOnly, at: Date.now() });
    const L = lineupNow();
    render();
    // What was offered, kept for phase 2: learning which picks the moods lead to.
    const at = new Date();
    submit([{ op: "logCheckin", key: `c|${at.getTime()}`, args: {
      id: (global.crypto && global.crypto.randomUUID) ? global.crypto.randomUUID() : `${at.getTime()}-${Math.random()}`,
      at: at.toISOString(), checkin, shortOnly: st.shortOnly,
      lineup: { cards: L.cards.map(c => ({ tmdbId: c.tmdbId, season: c.next.season, episode: c.next.episode, score: c.score })),
                film: L.film ? L.film.tmdbId : null },
    } }]);
  }

  function onClick(ev) {
    const b = ev.target.closest("button");
    if (!b) return;
    const row = b.closest(".t-rate-row");
    if (row && b.dataset.verdict) return rate(row.dataset.key, b.dataset.verdict, row.querySelector("[data-want]").checked);
    if (b.dataset.energy) { st.pick.energy = b.dataset.energy; return maybeCheckin(); }
    if (b.dataset.want) { st.pick.want = b.dataset.want; return maybeCheckin(); }
    if (b.id === "t-skip") { st.shortOnly = $("t-short").checked; return setCheckin(null); }
    if (b.dataset.watched) return markWatched(b.dataset.watched);
    if (b.dataset.pause) {
      const e = st.rotation.find(r => r.tmdbId === Number(b.dataset.pause));
      if (e) { e.paused = true; render(); return saveRotation(e); }
    }
    const li = b.closest(".t-rot");
    if (li) {
      const e = st.rotation.find(r => r.tmdbId === Number(li.dataset.id));
      if (!e) return;
      if (b.hasAttribute("data-toggle")) { e.paused = !e.paused; render(); return saveRotation(e); }
      if (b.hasAttribute("data-remove")) {
        if (!global.confirm(`Take ${e.name || "this show"} out of the rotation? Its ratings are kept.`)) return;
        st.rotation = st.rotation.filter(r => r !== e); render(); return saveRotation({ tmdbId: e.tmdbId }, "removeRotation");
      }
    }
    if (b.dataset.add) return addShow(Number(b.dataset.add));
    if (b.id === "t-fill-all") {
      return (async () => { for (const id of b.dataset.ids.split(",")) await addShow(Number(id)); })();
    }
    if (b.id === "t-add-btn") {
      const v = $("t-add-name").value.trim();
      const opt = [...document.querySelectorAll("#t-titles option")].find(o => o.value === v);
      if (!opt) { status("Pick a show from the list — it has to be in your brain's catalogue.", "error"); return; }
      // "Next up S2 E3" means S2E2 is the last one watched: the rotation
      // stores the last watched (fromEpisode 0 = before E1). E alone means
      // season 1.
      const s = Number($("t-add-s").value) || 0, e = Number($("t-add-e").value) || 0;
      if (!s && !e) return addShow(Number(opt.dataset.id));
      return addShow(Number(opt.dataset.id), s || 1, Math.max((e || 1) - 1, 0));
    }
  }

  function maybeCheckin() {
    if (st.pick.energy && st.pick.want) {
      st.shortOnly = $("t-short") ? $("t-short").checked : st.shortOnly;
      return setCheckin({ energy: st.pick.energy, want: st.pick.want });
    }
    renderCheckin();
  }

  function onChange(ev) {
    const sel = ev.target.closest("select[data-pace]");
    if (!sel) return;
    const e = st.rotation.find(r => r.tmdbId === Number(sel.closest(".t-rot").dataset.id));
    if (e) { e.pace = Number(sel.value); render(); saveRotation(e); }
  }

  /* ---------- auth + outbox (as on the other pages) ---------- */
  function labelFor(key) {
    const parts = String(key).split("|");
    if (parts[0] === "rot") return showName(Number(parts[1]));
    if (parts[0] === "w") return `${showName(Number(parts[1]))} S${parts[2]}E${parts[3]}`;
    if (parts[0] === "c") return "tonight's check-in";
    if (parts.length === 3) return `${showName(Number(parts[0]))} S${parts[1]}E${parts[2]}`;
    const t = BY_KEY.get(key);
    return t ? t.name : null;
  }

  async function refreshAuth() {
    const el = $("auth");
    try { user = await S.currentUser(); } catch (_) { user = null; }
    if (writes) { if (user) writes.start(user.id); else writes.stop(); }
    if (user) {
      el.innerHTML = `<span class="auth-who">${esc(user.email)}</span><button class="auth-btn" id="logout">Log out</button>`;
      $("logout").onclick = async () => { await S.signOut(); await refreshAuth(); render(); };
    } else {
      el.innerHTML = `<button class="auth-btn" id="login">Log in</button>`;
      $("login").onclick = async () => {
        const email = global.prompt("Email for a one-time login link:");
        if (!email) return;
        try { await S.signIn(email.trim()); global.alert("Check your email for the login link."); }
        catch (e) { global.alert("Could not send login link: " + (e.message || e)); }
      };
    }
  }

  async function main() {
    document.addEventListener("click", onClick);
    document.addEventListener("change", onChange);
    document.addEventListener("toggle", onPrevToggle, true);   // toggle doesn't bubble
    if (global.FamilyGlue) global.FamilyGlue.onLinks(() => mountFamily(document));
    const kept = localStore.get(CHECKIN_STORE);
    if (kept && Date.now() - kept.at < CHECKIN_KEEP_HOURS * 3600e3) { st.checkin = kept.checkin; st.shortOnly = !!kept.shortOnly; }
    try { await loadData(); } catch (e) { status(`Couldn't load data.json: ${e.message || e}`, "error"); return; }
    if (!S || !global.SUPABASE_URL) { status("Supabase isn't configured.", "error"); return; }
    const sb = S.init(global.SUPABASE_URL, global.SUPABASE_ANON_KEY);
    writes = global.WriteQueue.createWriteQueue({
      transport: S.writeTransport(),
      onChange: s => global.renderOutbox($("outbox"), s, writes, labelFor),
      // A replayed rating made from the family card lands in the card's maps.
      onReplay: (ops, err) => { if (global.CardGlue) global.CardGlue.replay(ops, err); },
    });
    // Schedule, never await, inside this callback: supabase-js holds its auth
    // lock while the callback runs, so an auth call awaited here waits on
    // itself and the page hangs blank for a signed-in owner.
    // The family card rates through this page's outbox (family-rater.js).
    if (global.CardGlue && global.FamilyRater) {
      global.CardGlue.pageRater({ submit: ops => writes.submit(ops), isLoggedIn: () => !!user });
    }
    sb.auth.onAuthStateChange(() => { setTimeout(() => { refreshAuth().then(reloadAll); }, 0); });
    await refreshAuth();
    await reloadAll();
  }

  main();
})(typeof globalThis !== "undefined" ? globalThis : this);
