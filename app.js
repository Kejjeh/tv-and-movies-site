/* Ported from brain/scoring.py — keep in lockstep with the Python.
   The weights and role weights come from data.json so the source of
   truth stays in one place. */

const TONES = ["cerebral", "dystopian", "paranoid", "antihero", "animation-dark", "surreal"];

// Fallback only — the real values are shipped in data.json (single source of
// truth in brain/scoring.py) and read in load().
const STATUS_MULTIPLIER_FALLBACK = {
  loved:    4.0,
  liked:    1.5,
  ok:       1.0,
  started:  0.7,
  disliked: -0.3,
  hated:    -0.6,
};

// Fallback only — real values ship in data.json (brain/scoring.py).
const STATUS_AFFINITY_FALLBACK = {
  loved: 1.0, liked: 0.75, ok: 0.5, started: 0.4, disliked: 0.2, hated: 0.0,
};

let DATA = null;
// Family card (card-glue.js): a title's name that opens its card.
const famT = (t, html) => (window.CardGlue ? CardGlue.forTitle(t, html) : html);
// Person ratings ("person:ID" -> word) for the family card, filled from Supabase.
const PERSON_MAP = new Map();
// "tmdb_id|kind" keys marked not-seen in the confirm queue; More like this
// leaves them out. Empty until loaded (StatusStore.loadSkips never throws).
let SKIPS = new Set();
let POSTERS = null;   // web/posters.js page glue, set once data.json loads
let WEIGHTS = null;
let ROLE_WEIGHTS = null;
let STATUS_MULTIPLIER = null;
let STATUS_AFFINITY = null;

// Status editing (Supabase). RAW_TITLES is the shipped data.json titles;
// DATA.titles = applyStatuses(RAW_TITLES, STATUS_MAP) so edits re-merge cleanly.
let RAW_TITLES = [];
// Which data.json RAW_TITLES came from — Clear checks it is still deployed.
let DATA_STAMP = null;
let STATUS_MAP = new Map();
let loggedIn = false;
// The durable outbox every rating goes through (web/write-queue.js).
let WRITES = null;
// Buttons offered per card. "ok" reads as "seen" (watched, no strong reaction).
const STATUS_CHOICES = [
  ["loved", "loved"], ["liked", "liked"], ["ok", "seen"],
  ["started", "started"], ["disliked", "disliked"], ["hated", "hated"],
];

// Bundle the scoring parameters for scorer.js (see web/scorer.js).
function scoringParams() {
  return {
    weights: WEIGHTS,
    role_weights: ROLE_WEIGHTS,
    status_multipliers: STATUS_MULTIPLIER,
    narratives: DATA.narratives,
  };
}

const state = {
  mood: new Set(),
  themes: new Set(),
  themesExpanded: false,
  narratives: new Set(),
  minRating: 7.5,
  topN: 10,
  kind: "all",
  time: 0,            // 0 = any length; else minutes (film, or one episode)
  moodOnly: false,    // mood chips as a strict filter instead of a ranking nudge
  myServices: false,  // only titles streaming on QuickFilters.MY_SERVICES
  service: QuickFilters.serviceFromQuery(location.search),  // ?service=Netflix (from the stream planner)
  mode: "recs",       // "recs" | "anti" | "together" — anti flips sort to ascending (blind spots);
                      // together ranks by the lower of your and their score (together.js)
  partner: null,      // together: {label, fmt, rows} — this browser only (Together.load)
  partnerMatch: null, // together: matchPartner result + their profile, derived from partner
  lane: null,         // null | cluster_id
  laneMembers: null,  // Set of {tmdb_id, kind} keys belonging to selected lane (seen titles)
  lanePeople: null,   // Set of person ids covered by the selected lane
  // "Driven by" tabs (web/driven-by.js): which tie to a loved/liked title the
  // picks must have. ?by=writer opens a tab.
  drive: DrivenBy.facetFromQuery(location.search),
  driveRank: "score", // "score" | "tie" | "boost": within a tab, overall order, that tie's
                      // strength, or score + (boost - 1) x tie
  driveBoost: DrivenBy.DEFAULT_BOOST,
  driveFav: null,     // "tmdb_id|kind" of a loved/liked title the picks must tie to
  drivePerson: null,  // a person id, on a people tab
};

const THEMES_INITIAL = 30;

async function load() {
  const r = await fetch("data.json");
  DATA_STAMP = window.StatusStore ? StatusStore.dataStamp(r) : null;
  DATA = await r.json();
  WEIGHTS = DATA.weights;
  ROLE_WEIGHTS = DATA.role_weights;
  STATUS_MULTIPLIER = DATA.status_multipliers || STATUS_MULTIPLIER_FALLBACK;
  STATUS_AFFINITY = DATA.status_affinity || STATUS_AFFINITY_FALLBACK;
  RAW_TITLES = DATA.titles;
  POSTERS = window.Posters ? Posters.forPage(DATA.titles) : null;
  await initStatuses();   // merge stored statuses over the shipped titles
  if (window.CardGlue) CardGlue.setTitles(() => DATA.titles);
  buildLaneChips();
  buildMoodChips();
  buildThemeChips();
  buildNarrativeChips();
  buildKindChips();
  buildTimeChips();
  state.partner = Together.load();
  const tog = document.getElementById("together-chip");
  tog.onclick = () => {
    state.mode = state.mode === "together" ? "recs" : "together";
    buildModeChips();
    setSubtitle();
    render();
  };
  const svc = document.getElementById("on-my-services");
  svc.textContent = `On ${QuickFilters.servicesLabel()}`;
  svc.onclick = () => { state.myServices = !state.myServices; svc.classList.toggle("active", state.myServices); render(); };
  const one = document.getElementById("service-filter");
  if (state.service) {
    one.hidden = false;
    one.textContent = `Only ${state.service[0]} \u2715`;
    one.title = "Opened from the stream planner. Click to show every service again.";
    one.onclick = () => {
      state.service = null;
      one.hidden = true;
      setQueryParam("service", null);
      render();
    };
  }
  buildModeChips();
  bindControls();
  setSubtitle();
  setUpdated();
  bindDriveControls();
  document.getElementById("results").addEventListener("click", onStatusClick);
  document.getElementById("continue").addEventListener("click", onStatusClick);
  // More like this (web/more-like.js): a panel of titles like that one card.
  document.getElementById("results").addEventListener("click", e => MoreLike.handleClick(e, {
    getTitles: () => DATA.titles,
    getParams: () => ({ ...scoringParams(), status_affinity: STATUS_AFFINITY }),
    getSkipped: () => SKIPS,
  }));
  if (window.StatusStore && window.SUPABASE_URL) {
    StatusStore.loadSkips().then(s => { SKIPS = s; }).catch(() => {});
  }
  render();
  // Screen family: re-render once the links index arrives, for the badges.
  if (window.FamilyGlue) FamilyGlue.onLinks(() => render());
}

/* ====== Status editing (Supabase) ====== */

// The outbox reports unsent work by key; the indicator says it in titles the
// user recognises. Unknown keys simply go unnamed — see UI.nameThem.
function titleFor(key) {
  const t = RAW_TITLES.find(x => `${x.tmdb_id}|${x.kind}` === key);
  return t ? t.name : null;
}

async function initStatuses() {
  if (!window.StatusStore || !window.SUPABASE_URL) return;
  try {
    const sb = StatusStore.init(window.SUPABASE_URL, window.SUPABASE_ANON_KEY);
    WRITES = WriteQueue.createWriteQueue({
      transport: StatusStore.writeTransport(),
      onChange: st => renderOutbox(document.getElementById("outbox"), st, WRITES, titleFor),
      // A write that went out with nobody waiting on it — a retried dead
      // letter, or one the outbox sent by itself when the connection came
      // back. Its rating was taken off screen when it failed, so put it back,
      // but only once the WHOLE write landed (applyReplay checks `err`).
      onReplay: (ops, err) => {
        StatusEdit.applyPersonReplay(PERSON_MAP, ops, err);
        if (StatusEdit.applyReplay(STATUS_MAP, ops, err)) {
          DATA.titles = StatusStore.applyStatuses(RAW_TITLES, STATUS_MAP);
          render();
        }
      },
    });
    // Re-merge + refresh the auth bar whenever login state changes
    // (e.g. when the magic-link redirect lands).
    sb.auth.onAuthStateChange(() => { refreshAuthUI(); reloadStatuses(); });
    // RAW_TITLES lets the merge mark ratings removed since the last bake as
    // cleared, so data.json's stale value doesn't come back on reload.
    StatusEdit.mergeServerStatuses(STATUS_MAP, await StatusStore.loadStatuses(), [], RAW_TITLES);
    DATA.titles = StatusStore.applyStatuses(RAW_TITLES, STATUS_MAP);
  } catch (e) {
    console.warn("status load failed:", e);
  }
  // The family card rates through this page's outbox and status map, so a
  // rating from a card shows on the page at once (family-rater.js). Set up
  // even when the statuses didn't load: the card then says it can't save.
  if (window.CardGlue && window.FamilyRater) {
    const known = new Set(RAW_TITLES.map(t => `${t.kind}:${t.tmdb_id}`));
    CardGlue.setRater(FamilyRater.create(Object.assign(statusEditDeps(), {
      personMap: PERSON_MAP,
      isKnown: key => known.has(key),   // a title outside data.json is queued first
    })));
    // Not awaited: the page renders without waiting on person ratings.
    StatusStore.loadPersonRatings().then(m => { for (const [k, v] of m) PERSON_MAP.set(k, v); });
  }
  await refreshAuthUI();
}

async function reloadStatuses() {
  try {
    const server = await StatusStore.loadStatuses();
    // Merge in place — see StatusEdit.mergeServerStatuses. Rebinding STATUS_MAP
    // here orphaned any edit still in flight.
    StatusEdit.mergeServerStatuses(STATUS_MAP, server,
      WRITES ? WRITES.state().pendingKeys : [], RAW_TITLES);
    DATA.titles = StatusStore.applyStatuses(RAW_TITLES, STATUS_MAP);
    render();
  } catch (_) {}
}

async function refreshAuthUI() {
  const el = document.getElementById("auth");
  if (!el || !window.StatusStore) return;
  let user = null;
  try { user = await StatusStore.currentUser(); } catch (_) {}
  loggedIn = !!user;
  // Only drain the outbox once we know WHO is signed in: a restored write
  // replayed at a logged-out client is refused and dead-lettered for nothing,
  // and one replayed under a different account would write their ratings into
  // this one. The outbox is bucketed per account id for exactly that reason.
  // ...and hand it back on sign-out: a signed-out tab that keeps draining
  // retries a dead session's writes for nothing, and leaves that account's
  // stored outbox writable by whatever lands after the session ended.
  if (WRITES) { if (loggedIn) WRITES.start(user.id); else WRITES.stop(); }
  if (loggedIn) {
    el.innerHTML = `<span class="auth-who">${escapeHtml(user.email)}</span>` +
      `<button class="auth-btn" id="logout">log out</button>`;
    document.getElementById("logout").onclick = async () => {
      await StatusStore.signOut();
      loggedIn = false;
      refreshAuthUI();
    };
  } else {
    el.innerHTML = `<button class="auth-btn" id="login">log in to edit</button>`;
    document.getElementById("login").onclick = async () => {
      const email = prompt("Email for a one-time login link:");
      if (!email) return;
      try {
        await StatusStore.signIn(email.trim());
        alert("Check your email for the login link, then come back.");
      } catch (e) {
        alert("Could not send login link: " + (e.message || e));
      }
    };
  }
}

// Glue only: the optimistic edit + rollback lives in web/status-edit.js and
// the retrying write in web/write-queue.js, so the same accountable path runs
// here and on the search page.
function statusEditDeps() {
  return {
    isLoggedIn: () => loggedIn,
    statusMap: STATUS_MAP,
    statusKey: StatusStore.statusKey,
    submit: ops => (WRITES
      ? WRITES.submit(ops)
      : Promise.resolve({ ok: false, permanent: true, error: new Error("not connected") })),
    repaint: () => {
      DATA.titles = StatusStore.applyStatuses(RAW_TITLES, STATUS_MAP);
      render();  // optimistic — the marked title leaves the candidate list
    },
    notify: msg => alert(msg),
  };
}

function markStatus(tmdbId, kind, status) {
  return StatusEdit.markStatus(statusEditDeps(), tmdbId, kind, status);
}

// Un-rate a title — same accountable path, deleting the row instead.
function clearRating(tmdbId, kind) {
  return StatusEdit.clearStatus({
    ...statusEditDeps(),
    pageIsCurrent: () => StatusStore.isDataCurrent(DATA_STAMP),
  }, tmdbId, kind);
}

// Offer "Clear rating" only where deleting the row will really un-rate the
// title (StatusStore.canClear: not a hand-curated seen.yaml title).
function clearable(t) {
  const key = StatusStore.statusKey(t.tmdb_id, t.kind);
  const raw = RAW_TITLES.find(x => x.tmdb_id === t.tmdb_id && x.kind === t.kind);
  return StatusStore.canClear(raw, STATUS_MAP, key);
}

function onStatusClick(e) {
  const clearBtn = e.target.closest(".clear-rating-btn");
  if (clearBtn) {
    const wrap = clearBtn.closest(".status-actions");
    clearRating(Number(wrap.dataset.tmdb), wrap.dataset.kind);
    return;
  }
  const btn = e.target.closest(".status-btn");
  if (!btn) return;
  const wrap = btn.closest(".status-actions");
  markStatus(Number(wrap.dataset.tmdb), wrap.dataset.kind, btn.dataset.status);
}

function buildNarrativeChips() {
  const c = document.getElementById("narrative-chips");
  c.innerHTML = "";
  const all = DATA.narratives || [];
  // Sort by count desc but show all (it's a fixed-vocabulary list of ~40)
  const sorted = [...all].sort((a, b) => b.count - a.count);
  for (const n of sorted) {
    const b = document.createElement("button");
    b.className = "chip narrative-chip";
    if (state.narratives.has(n.id)) b.classList.add("active");
    b.innerHTML = `${escapeHtml(n.label)} <span class="narrative-size">${n.count}</span>`;
    b.title = n.description || "";
    b.onclick = () => {
      if (state.narratives.has(n.id)) {
        state.narratives.delete(n.id);
        b.classList.remove("active");
      } else {
        state.narratives.add(n.id);
        b.classList.add("active");
      }
      render();
    };
    c.appendChild(b);
  }
}

function buildThemeChips() {
  const c = document.getElementById("theme-chips");
  c.innerHTML = "";
  const all = DATA.themes || [];
  const visible = state.themesExpanded ? all : all.slice(0, THEMES_INITIAL);
  for (const th of visible) {
    const b = document.createElement("button");
    b.className = "chip theme-chip";
    if (state.themes.has(th.name)) b.classList.add("active");
    b.innerHTML = `${escapeHtml(th.name)} <span class="theme-size">${th.count}</span>`;
    b.onclick = () => {
      if (state.themes.has(th.name)) {
        state.themes.delete(th.name);
        b.classList.remove("active");
      } else {
        state.themes.add(th.name);
        b.classList.add("active");
      }
      render();
    };
    c.appendChild(b);
  }
  const toggle = document.getElementById("theme-toggle");
  if (toggle && all.length > THEMES_INITIAL) {
    toggle.textContent = state.themesExpanded
      ? "show top"
      : `show all (${all.length})`;
    toggle.style.cursor = "pointer";
    toggle.onclick = () => {
      state.themesExpanded = !state.themesExpanded;
      buildThemeChips();
    };
  }
}

function buildLaneChips() {
  const c = document.getElementById("lane-chips");
  c.innerHTML = "";
  // "all" first
  const all = document.createElement("button");
  all.className = "chip active";
  all.textContent = "all";
  all.onclick = () => selectLane(null, all);
  c.appendChild(all);

  // Sort clusters by size desc (data.json already orders them this way, but be defensive)
  const sorted = [...(DATA.clusters || [])].sort((a, b) => b.size - a.size);
  // Show only the top 12 lanes — beyond that it gets noisy
  for (const cl of sorted.slice(0, 12)) {
    const b = document.createElement("button");
    b.className = "chip lane-chip";
    const label = (cl.label || `cluster ${cl.cluster_id}`).split(/\s+/).slice(-2).join(" ");
    b.innerHTML = `${label} <span class="lane-size">${cl.size}</span>`;
    b.title = `${cl.label} · ${cl.size} titles · ${cl.dominant_tone}`;
    b.dataset.cid = String(cl.cluster_id);
    b.onclick = () => selectLane(cl.cluster_id, b);
    c.appendChild(b);
  }
}

function selectLane(cid, chip) {
  // Toggle
  if (state.lane === cid) {
    state.lane = null;
    state.laneMembers = null;
    state.lanePeople = null;
    document.querySelectorAll("#lane-chips .chip").forEach(x => x.classList.remove("active"));
    document.querySelector('#lane-chips .chip').classList.add("active"); // "all"
  } else {
    state.lane = cid;
    document.querySelectorAll("#lane-chips .chip").forEach(x => x.classList.remove("active"));
    chip.classList.add("active");
    if (cid === null) {
      state.laneMembers = null;
      state.lanePeople = null;
    } else {
      // Precompute member keys + people from this lane's seen titles
      state.laneMembers = new Set();
      state.lanePeople = new Set();
      for (const t of DATA.titles) {
        if (!t.seen) continue;
        if (t.cluster_id !== cid) continue;
        state.laneMembers.add(`${t.tmdb_id}|${t.kind}`);
        for (const p of t.people) state.lanePeople.add(p.id);
      }
    }
  }
  render();
}

function setSubtitle() {
  const seen = DATA.titles.filter(t => t.seen).length;
  const loved = DATA.titles.filter(t => t.loved).length;
  const cands = DATA.titles.filter(t => !t.seen).length;
  const base = `${seen} seen · ${loved} loved · ${cands} candidates`;
  const suffix = state.mode === "anti"
    ? " · showing candidates least like your seen-set"
    : state.mode === "together" ? " · picks you'd both like" : "";
  document.getElementById("subtitle").textContent = base + suffix;
}

function setUpdated() {
  if (!DATA.generated_at) return;
  const d = new Date(DATA.generated_at);
  document.getElementById("updated").textContent =
    `data refreshed ${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function buildMoodChips() {
  const c = document.getElementById("mood-chips");
  for (const tone of TONES) {
    const b = document.createElement("button");
    b.className = "chip";
    b.textContent = tone;
    b.onclick = () => {
      if (state.mood.has(tone)) { state.mood.delete(tone); b.classList.remove("active"); }
      else { state.mood.add(tone); b.classList.add("active"); }
      render();
    };
    c.appendChild(b);
  }
  // "Only these": the chosen moods as a filter. Off by default, so the
  // mood chips keep their usual role of nudging the ranking.
  const only = document.createElement("button");
  only.className = "chip mood-only";
  only.id = "mood-only";
  only.textContent = "only these";
  only.title = "Show only titles with one of the chosen moods";
  only.hidden = true;
  only.onclick = () => {
    state.moodOnly = !state.moodOnly;
    only.classList.toggle("active", state.moodOnly);
    render();
  };
  c.appendChild(only);
}

/* ---- Watch together (together.js) ----
   Their export is parsed and kept in this browser only; nothing is sent. */
function partnerMatch() {
  if (!state.partner) return null;
  if (!state.partnerMatch) {
    const m = Together.matchPartner(state.partner.rows, state.partner.fmt, DATA.titles);
    m.profile = buildProfile(m.seen, STATUS_AFFINITY);
    state.partnerMatch = m;
  }
  return state.partnerMatch;
}

function renderTogetherPanel() {
  const el = document.getElementById("together");
  document.getElementById("together-chip").classList.toggle("active", state.mode === "together");
  el.hidden = state.mode !== "together";
  if (el.hidden) return;
  const m = partnerMatch();
  const input = `<label class="together-file">${m ? "Use another file" : "Choose their export (.csv)"}` +
    `<input type="file" id="together-input" accept=".csv,text/csv" hidden></label>`;
  el.innerHTML = m
    ? `<p><strong>Picking for you and ${escapeHtml(state.partner.label)}.</strong> ` +
      `${m.matched} of their ${m.total} titles are in your brain, so their taste comes from those. ` +
      `Ranked by the lower of your two scores; anything either of you has seen is left out.</p>` +
      `<p class="together-actions">${input} <button class="chip" id="together-forget">Forget them</button></p>`
    : `<p><strong>Pick something you'd both like.</strong> Add the other person's IMDb ratings export ` +
      `or Letterboxd ratings.csv / watched.csv. It's read here and kept only in this browser; ` +
      `it's never uploaded.</p><p class="together-actions">${input}</p>` +
      `<p class="together-msg" id="together-msg"></p>`;
  document.getElementById("together-input").onchange = e => loadPartnerFile(e.target.files[0]);
  const f = document.getElementById("together-forget");
  if (f) f.onclick = () => { Together.forget(); state.partner = null; state.partnerMatch = null; render(); };
}

async function loadPartnerFile(file) {
  if (!file) return;
  const say = msg => { const m = document.getElementById("together-msg"); if (m) m.textContent = msg; else alert(msg); };
  let records;
  try { records = Import.parseCsv(await file.text()); }
  catch (e) { say(`Couldn't read that file: ${e.message || e}`); return; }
  const fmt = Import.detectFormat(records);
  if (!fmt) { say("That doesn't look like an IMDb or Letterboxd export."); return; }
  // Keep only what matching needs.
  const rows = fmt === "imdb"
    ? Import.imdbRows(records).map(r => ({ imdbId: r.imdbId, rating: r.rating }))
    : Import.letterboxdRows(records).map(r => ({ name: r.name, year: r.year, rating: r.rating }));
  if (!rows.length) { say("No titles found in that file."); return; }
  const label = file.name.replace(/\.csv$/i, "");
  state.partner = { label, fmt, rows };
  state.partnerMatch = null;
  Together.save(state.partner);
  render();
}

// "New on Apple TV": candidates that arrived on one of your services in the
// last 30 days (data.json `arrivals`), best-scoring first. Independent of the
// filters below it, so a new arrival is never hidden by an unrelated chip.
function renderArrivals(profile, params) {
  const el = document.getElementById("arrivals");
  const fresh = DATA.titles.filter(t => !t.seen && QuickFilters.newOnMyServices(t).length);
  el.hidden = fresh.length === 0;
  if (!fresh.length) { el.innerHTML = ""; return; }
  const ranked = fresh.map(t => ({ t, s: scoreCandidate(t, profile, [], params).score }))
    .sort((a, b) => b.s - a.s).slice(0, 8);
  const fmt = d => new Date(d + "T12:00:00Z").toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  el.innerHTML = `<h2 class="arrivals-h">New on ${escapeHtml(QuickFilters.servicesLabel())}</h2>` +
    `<ul class="arrivals-list">${ranked.map(({ t }) => {
      const a = QuickFilters.newOnMyServices(t)[0];
      return `<li><strong>${famT(t, escapeHtml(t.name))}</strong>${t.year ? ` (${t.year})` : ""}` +
        ` <span class="kind">${t.kind === "tv" ? "TV" : "Movie"}</span>` +
        ` <span class="arrivals-when">since ${fmt(a.date)}</span></li>`;
    }).join("")}</ul>`;
}

// "Up to 90 min": films that long, or shows whose episodes are
// (QuickFilters.fitsTime; a title with no known length is left out).
function buildTimeChips() {
  document.querySelectorAll("#time-chips .chip").forEach(b => {
    b.onclick = () => {
      state.time = Number(b.dataset.time);
      document.querySelectorAll("#time-chips .chip").forEach(x => x.classList.remove("active"));
      b.classList.add("active");
      render();
    };
  });
}

function buildKindChips() {
  document.querySelectorAll("#kind-chips .chip").forEach(b => {
    b.onclick = () => {
      state.kind = b.dataset.kind;
      document.querySelectorAll("#kind-chips .chip").forEach(x => x.classList.remove("active"));
      b.classList.add("active");
      render();
    };
  });
}

function buildModeChips() {
  const c = document.getElementById("mode-chips");
  if (!c) return;
  c.innerHTML = "";
  const modes = [
    { id: "recs", label: "recs" },
    { id: "anti", label: "blind spots" },
    { id: "together", label: "together" },
  ];
  for (const m of modes) {
    const b = document.createElement("button");
    b.className = "chip";
    if (state.mode === m.id) b.classList.add("active");
    b.textContent = m.label;
    b.onclick = () => {
      if (state.mode === m.id) return;
      state.mode = m.id;
      document.querySelectorAll("#mode-chips .chip").forEach(x => x.classList.remove("active"));
      b.classList.add("active");
      setSubtitle();
      render();
    };
    c.appendChild(b);
  }
}

/* Anti-reasons: explain why a candidate scored LOW. Mirrors WEIGHTS so the
   parenthetical penalty equals the missing contribution (weight * (1 - dim)). */
function buildAntiReasons(rec) {
  const b = rec.breakdown;
  const reasons = [];
  const moodSelected = state.mood.size > 0;

  if (b.people_overlap === 0) {
    reasons.push(`(-${WEIGHTS.people_overlap.toFixed(3)}) No shared cast or crew with your seen set`);
  } else if (b.people_overlap < 0.0375) {   // 0.15 before the cast score was ÷4 (loved multiplier)
    const miss = WEIGHTS.people_overlap * (1 - b.people_overlap);
    reasons.push(`(-${miss.toFixed(3)}) Barely any cast/crew overlap with your seen set`);
  }

  if (b.tone_match === 0) {
    reasons.push(`(-${WEIGHTS.tone_match.toFixed(3)}) None of its tones match yours`);
  } else if (b.tone_match < 0.25) {
    const miss = WEIGHTS.tone_match * (1 - b.tone_match);
    reasons.push(`(-${miss.toFixed(3)}) Most of its tones are absent from your seen set`);
  }

  if (b.genre_fit === 0) {
    reasons.push(`(-${WEIGHTS.genre_fit.toFixed(3)}) No shared genres`);
  } else if (b.genre_fit < 0.34) {
    const miss = WEIGHTS.genre_fit * (1 - b.genre_fit);
    reasons.push(`(-${miss.toFixed(3)}) Genres rarely overlap with what you watch`);
  }

  if (moodSelected && b.mood_match < 0.5) {
    const miss = WEIGHTS.mood_match * (1 - b.mood_match);
    reasons.push(`(-${miss.toFixed(3)}) Doesn't match the selected mood`);
  }

  if (b.narrative_match === 0) {
    reasons.push(`(-${WEIGHTS.narrative_match.toFixed(3)}) No shared narrative archetypes`);
  } else if (b.narrative_match < 0.25) {
    const miss = WEIGHTS.narrative_match * (1 - b.narrative_match);
    reasons.push(`(-${miss.toFixed(3)}) Narrative archetypes barely overlap with your set`);
  }

  // Editorial closer based on which dimension is most missing
  const dims = [
    ["people overlap", b.people_overlap, WEIGHTS.people_overlap],
    ["tone", b.tone_match, WEIGHTS.tone_match],
    ["narrative", b.narrative_match, WEIGHTS.narrative_match],
    ["genre", b.genre_fit, WEIGHTS.genre_fit],
  ];
  dims.sort((a, x) => (x[2] * (1 - x[1])) - (a[2] * (1 - a[1])));
  const worst = dims[0][0];
  const imdb = rec.title.imdb_rating;
  if (imdb !== null && imdb !== undefined && imdb < state.minRating + 0.5) {
    reasons.push(`Below your average rating bar — and weak ${worst} signal makes it a blind spot`);
  } else {
    reasons.push(`A blind spot: weakest signal is ${worst}, outside your usual lane`);
  }

  return reasons.slice(0, 4);
}

function bindControls() {
  const r = document.getElementById("rating");
  r.oninput = () => {
    state.minRating = parseFloat(r.value);
    document.getElementById("rating-val").textContent = state.minRating.toFixed(1);
    render();
  };
  const t = document.getElementById("topn");
  t.oninput = () => {
    state.topN = parseInt(t.value, 10);
    document.getElementById("topn-val").textContent = state.topN;
    render();
  };
}

/* scoreCandidate is provided by scorer.js (loaded first) — the single JS
   scorer, pinned to brain/scoring.py by tests/fixtures/scoring_parity.json.
   We call it with scoringParams() so the constants come from data.json. */

// "Continue watching" — seen titles left at status 'started'. Resuming
// something you're mid-way through is very often the real "what tonight"
// answer, so surface it above the recommendations. The status buttons let you
// bump it (loved/ok/abandoned) — doing so re-renders and drops it from here.
// A small poster for a card (seeing it is how you remember a title);
// empty when posters.js isn't loaded.
function posterSlot(t, large) {
  return window.Posters
    ? Posters.slotHtml(t.tmdb_id, t.kind, { extraClass: "card-poster", name: t.name, large: !!large }) : "";
}
function mountPosters(root) {
  if (POSTERS) POSTERS.mount(root);
  else if (window.Posters) Posters.mountPosters(root, null);
}

const REASONS_SHOWN = 3;

/* Score anatomy: the score bar cut into what each dimension actually added
   (weight x that dimension's 0..1 value, the same sum scorer.js computes), so
   a card shows why it ranked without being opened. Presentation only. */
const ANATOMY = [
  ["tone_match", "tone"], ["people_overlap", "people"], ["narrative_match", "story"],
  ["genre_fit", "genre"], ["mood_match", "mood"],
];
// With no mood picked the scorer gives every title a neutral 0.5 on mood:
// the owner chose (2026-11-29) not to show that as if it matched a mood, so
// the mood slice appears only once a mood chip is on. The number still
// includes it — scoring is unchanged.
function anatomyParts(rec) {
  return ANATOMY
    .filter(([k]) => k !== "mood_match" || state.mood.size > 0)
    .map(([k, label]) => ({ label, v: Math.max(0, (WEIGHTS[k] || 0) * (rec.breakdown[k] || 0)) }))
    .filter(p => p.v >= 0.0005);
}
function anatomyHtml(parts) {
  const said = parts.map(p => `${p.label} ${p.v.toFixed(2)}`).join(", ");
  return `<div class="anatomy" role="img" aria-label="Score breakdown: ${said || "nothing scored"}">` +
    parts.map(p => `<span class="seg seg-${p.label}" style="width:${(p.v * 100).toFixed(1)}%"></span>`).join("") +
    `</div>`;
}
function legendHtml(parts) {
  return parts.map(p =>
    `<span class="leg"><span class="seg seg-${p.label}"></span>${p.label} +${p.v.toFixed(2)}</span>`).join("");
}
// "(+0.300) Tone match: paranoid" -> the text, with its share set apart.
function reasonLi(r) {
  const m = /^\(([+-]\d[\d.]*)\)\s*(.*)$/.exec(r);
  return m
    ? `<li><span title="${escapeHtml(m[2])}">${escapeHtml(m[2])}</span><span class="r-val">${m[1]}</span></li>`
    : `<li><span title="${escapeHtml(r)}">${escapeHtml(r)}</span></li>`;
}
const wideScreen = () => !(window.matchMedia && window.matchMedia("(max-width: 760px)").matches);

// "Filters · tv · 7.5+ · 2 moods" on the filter panel's summary, so a
// phone (where the panel starts closed) still shows what's applied.
function renderFiltersActive() {
  const el = document.getElementById("filters-active");
  if (!el) return;
  const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
  const parts = [];
  // Kind and mood chips sit above the panel, always visible: not repeated.
  parts.push(`IMDb ${state.minRating}+`);
  if (state.mode === "anti") parts.push("blind spots");
  if (state.mode === "together") parts.push("together");
  if (state.lane !== null) parts.push("1 lane");
  if (state.themes.size) parts.push(plural(state.themes.size, "theme"));
  if (state.narratives.size) parts.push(plural(state.narratives.size, "narrative"));
  el.textContent = "· " + parts.join(" · ");
}

function renderContinue() {
  const el = document.getElementById("continue");
  if (!el || !DATA) return;
  const started = DATA.titles
    .filter(t => t.seen && t.status === "started")
    .sort((a, b) => (a.name || "").localeCompare(b.name || ""));
  if (started.length === 0) { el.hidden = true; el.innerHTML = ""; return; }
  el.hidden = false;
  el.innerHTML =
    `<h2 class="continue-title">Continue watching <span class="continue-count">${started.length}</span></h2>` +
    `<div class="continue-row">` +
    started.map(t => {
      const year = t.year ? ` (${t.year})` : "";
      const kindBadge = t.kind === "movie" ? '<span class="kind">movie</span>' : "";
      return `<article class="continue-card">` + posterSlot(t) +
        `<div class="continue-body"><h4>${famT(t, escapeHtml(t.name))}${year}${kindBadge}</h4>` +
        `<div class="status-actions" data-tmdb="${t.tmdb_id}" data-kind="${escapeHtml(t.kind)}">` +
        `<span class="status-actions-label">Update:</span>` +
        STATUS_CHOICES.map(([s, label]) =>
          `<button class="status-btn status-${s}" data-status="${s}">${label}</button>`).join("") +
        (window.StatusStore && clearable(t)
          ? `<button class="clear-rating-btn" title="Remove this rating — the title goes back to unseen">clear rating</button>`
          : "") +
        `</div></div></article>`;
    }).join("") +
    `</div>`;
  mountPosters(el);
}

// Filter chips are toggle buttons: tell screen readers which are on
// (WCAG 4.1.2), not only the colour. Every chip click ends in render().
function syncPressed() {
  document.querySelectorAll("#controls .chip, .moodbar .chip").forEach(b =>
    b.setAttribute("aria-pressed", String(b.classList.contains("active"))));
}

// "14 of your top 20 aren't on Apple TV. HBO Max carries 6 of them." with a
// link to the stream planner. Hidden when there's nothing to say, or when a
// service filter is already on. Built with textContent.
function renderServicesNudge(ranked) {
  const el = document.getElementById("services-nudge");
  if (!el) return;
  const n = ranked ? QuickFilters.servicesNudge(ranked) : null;
  if (!n || n.missing === 0) { el.hidden = true; el.replaceChildren(); return; }
  el.hidden = false;
  const p = document.createElement("p");
  p.textContent = `${n.missing} of your top ${n.total} picks aren't on ${QuickFilters.servicesLabel()}.` +
    (n.best ? ` ${n.best.name} carries ${n.best.count} of them. ` : " ");
  const a = document.createElement("a");
  a.href = "/stream-planner/";
  a.textContent = "Compare services in the planner \u2192";
  p.appendChild(a);
  el.replaceChildren(p);
}

/* ====== Driven by (web/driven-by.js) ======
 * Tabs over the picks: the ones that share a creator, writer, director, actor
 * or producer with something you loved or liked, or its tone, story type,
 * genres, themes or franchise. Under the tabs: rank within the tab by overall
 * score or by that tie, narrow to one loved/liked title, and on a people tab
 * to one person. Each card says which loved/liked title it connects to. */

// Set or drop one query parameter, keeping the others (?service= too).
function setQueryParam(name, value) {
  const q = new URLSearchParams(location.search);
  if (value == null || value === "") q.delete(name); else q.set(name, value);
  const qs = q.toString();
  history.replaceState(null, "", location.pathname + (qs ? "?" + qs : "") + location.hash);
}

const NARR_LABELS = () => new Map((DATA.narratives || []).map(n => [n.id, n.label]));

// Names in the Connects-to and tie lines open the family card.
const DRIVE_FMT = {
  text: s => escapeHtml(s),
  title: (t, html) => famT(t, html),
  person: (p, html) => (window.CardGlue ? CardGlue.personLink(p.id, html) : html),
};

function driveHtml(rec) {
  const d = rec.drive;
  if (!d) return "";
  const conn = DrivenBy.connection(d, 2, DRIVE_FMT);
  let html = "";
  if (conn.length) {
    const parts = conn.map(c => {
      const name = `<strong>${famT(c.title, escapeHtml(c.title.name))}</strong>`;
      if (c.via) {
        const what = c.via === "story" ? "story" : c.via === "tone" ? "tone" : "themes";
        return `closest in ${what} to ${name} (${c.status})${c.why ? `: ${c.why}` : ""}`;
      }
      return `${c.status} ${name}${c.why ? `: ${c.why}` : ""}`;
    });
    html += `<p class="rec-connect"><span class="rec-connect-label">Connects to</span> ${parts.join(" \u00b7 ")}</p>`;
  }
  if (state.drive !== "all") {
    const line = DrivenBy.facetLine(d, state.drive, NARR_LABELS(), DRIVE_FMT);
    const f = DrivenBy.facetById(state.drive);
    const tie = d.facets[state.drive];
    const pts = tie && DrivenBy.BOOSTABLE.includes(state.drive)
      ? ` <span class="rec-tie-pts">tie +${(tie.strength * 100).toFixed(1)}` +
        (state.driveRank === "boost"
          ? ` \u00b7 boosted ${Math.round(DrivenBy.boosted(d, rec.score, state.drive, state.driveBoost) * 100)}` : "") +
        `</span>` : "";
    if (line) html += `<p class="rec-tie"><span class="rec-connect-label">${escapeHtml(f.label)}</span> ${line}${pts}</p>`;
  }
  return html;
}

function renderDriveTabs(analyzed) {
  const nav = document.getElementById("drive-tabs");
  const sub = document.getElementById("drive-sub");
  if (!nav || !sub) return;
  nav.hidden = sub.hidden = !analyzed;
  if (!analyzed) return;
  // The narrowers can point at something the other filters just removed.
  const favs = DrivenBy.favCounts(analyzed);
  if (state.driveFav && !favs.some(f => f.key === state.driveFav)) state.driveFav = null;
  const counts = DrivenBy.counts(analyzed, { fav: state.driveFav });
  nav.innerHTML = DrivenBy.FACETS.map(f => {
    const on = state.drive === f.id;
    return `<button type="button" role="tab" class="drive-tab${on ? " active" : ""}" data-facet="${f.id}"` +
      ` aria-selected="${on}"${f.hint ? ` title="${escapeHtml(f.hint)}"` : ""}${counts[f.id] ? "" : " disabled"}>` +
      `${escapeHtml(f.label)} <span class="drive-count">${counts[f.id]}</span></button>`;
  }).join("");

  const facet = DrivenBy.facetById(state.drive);
  const bits = [];
  if (facet && facet.id !== "all") {
    bits.push(`<span class="drive-hint">${escapeHtml(facet.hint)}.</span>`);
    bits.push(`<span class="drive-rank" role="group" aria-label="Order">Order: ` +
      `<button type="button" class="chip${state.driveRank === "score" ? " active" : ""}" data-rank="score">best overall</button>` +
      `<button type="button" class="chip${state.driveRank === "tie" ? " active" : ""}" data-rank="tie">strongest ${escapeHtml(facet.noun)} tie</button>` +
      (DrivenBy.BOOSTABLE.includes(facet.id)
        ? `<button type="button" class="chip${state.driveRank === "boost" ? " active" : ""}" data-rank="boost"` +
          ` title="Score plus this tie counted ${state.driveBoost} times instead of once">boost ${escapeHtml(facet.noun)}</button>` +
          (state.driveRank === "boost" ? `<span class="drive-boost" role="group" aria-label="Boost">` +
            DrivenBy.BOOSTS.map(k => `<button type="button" class="chip${k === state.driveBoost ? " active" : ""}" data-boost="${k}">${k}\u00d7</button>`).join("") +
            `</span>` : "")
        : "") + `</span>`);
  }
  bits.push(`<label class="drive-fav">Connected to <select id="drive-fav"><option value="">any loved or liked title</option>` +
    favs.slice(0, 80).map(f => `<option value="${escapeHtml(f.key)}"${f.key === state.driveFav ? " selected" : ""}>` +
      `${escapeHtml(f.title.name)}${f.title.year ? ` (${f.title.year})` : ""} \u00b7 ${f.count}</option>`).join("") +
    `</select></label>`);
  let people = "";
  if (DrivenBy.ROLES.includes(state.drive)) {
    const scope = DrivenBy.filterByFacet(analyzed, state.drive, { fav: state.driveFav });
    const top = DrivenBy.topPeople(scope, state.drive, 14);
    if (state.drivePerson != null && !top.some(p => p.id === state.drivePerson) &&
        !scope.some(a => a.drive.facets[state.drive].people.some(p => p.id === state.drivePerson))) {
      state.drivePerson = null;
    }
    if (top.length) {
      people = `<div class="drive-people" role="group" aria-label="People">` + top.map(p =>
        `<button type="button" class="chip${p.id === state.drivePerson ? " active" : ""}" data-person="${p.id}">` +
        `${escapeHtml(p.name)} <span class="drive-count">${p.count}</span></button>`).join("") + `</div>`;
    }
  }
  sub.innerHTML = `<div class="drive-row">${bits.join("")}</div>${people}`;
}

function bindDriveControls() {
  const nav = document.getElementById("drive-tabs");
  const sub = document.getElementById("drive-sub");
  if (!nav || !sub) return;
  nav.addEventListener("click", e => {
    const b = e.target.closest("[data-facet]");
    if (!b || b.disabled || b.dataset.facet === state.drive) return;
    state.drive = b.dataset.facet;
    state.drivePerson = null;
    setQueryParam("by", state.drive === "all" ? null : state.drive);
    render();
  });
  sub.addEventListener("click", e => {
    const k = e.target.closest("[data-boost]");
    if (k) { state.driveBoost = Number(k.dataset.boost); render(); return; }
    const r = e.target.closest("[data-rank]");
    if (r) { state.driveRank = r.dataset.rank; render(); return; }
    const p = e.target.closest("[data-person]");
    if (p) {
      const id = Number(p.dataset.person);
      state.drivePerson = state.drivePerson === id ? null : id;
      render();
    }
  });
  sub.addEventListener("change", e => {
    if (e.target.id !== "drive-fav") return;
    state.driveFav = e.target.value || null;
    render();
  });
}

/* DrivenBy.analyze for every pick is most of a render's time, and most
   renders (a filter chip, a tab) change neither your ratings nor the mood,
   so a pick's result is kept until one of those (or the params) changes. */
const DRIVE_CACHE = { sig: null, idx: null, byTitle: new WeakMap() };
function driveAnalyze(recs, seen, mood, params) {
  const sig = [seen.map(t => `${t.tmdb_id}|${t.kind}|${t.status}`).join(","), [...mood].sort().join(","), JSON.stringify(params.weights), JSON.stringify(params.role_weights), JSON.stringify(params.status_multipliers)].join("#");
  if (sig !== DRIVE_CACHE.sig) {
    DRIVE_CACHE.sig = sig;
    DRIVE_CACHE.idx = DrivenBy.buildFavIndex(seen);
    DRIVE_CACHE.byTitle = new WeakMap();
  }
  return recs.map(rec => {
    let drive = DRIVE_CACHE.byTitle.get(rec.title);
    if (!drive) { drive = DrivenBy.analyze(rec, DRIVE_CACHE.idx, params); DRIVE_CACHE.byTitle.set(rec.title, drive); }
    return { rec, drive };
  });
}

function render() {
  if (!DATA) return;
  syncPressed();
  renderFiltersActive();
  renderContinue();
  const seen = DATA.titles.filter(t => t.seen);
  let cands = DATA.titles.filter(t => !t.seen);
  if (state.kind !== "all") cands = cands.filter(t => t.kind === state.kind);
  cands = cands.filter(t => t.imdb_rating === null || t.imdb_rating >= state.minRating);
  cands = cands.filter(t => QuickFilters.fitsTime(t, state.time));
  if (state.myServices) cands = cands.filter(t => QuickFilters.onMyServices(t));
  if (state.service) cands = cands.filter(t => QuickFilters.onMyServices(t, state.service));
  const onlyChip = document.getElementById("mood-only");
  if (onlyChip) onlyChip.hidden = state.mood.size === 0;
  if (state.moodOnly && state.mood.size > 0) {
    cands = cands.filter(t => QuickFilters.fitsMood(t, [...state.mood]));
  }

  // Lane filter: candidate must share at least 1 person with the selected lane's seen titles
  if (state.lane !== null && state.lanePeople) {
    cands = cands.filter(c => c.people.some(p => state.lanePeople.has(p.id)));
  }

  // Theme filter: candidate must carry at least one selected theme
  if (state.themes.size > 0) {
    cands = cands.filter(c =>
      (c.themes || []).some(t => state.themes.has(t))
    );
  }

  // Narrative filter: candidate must carry at least one selected archetype
  if (state.narratives.size > 0) {
    cands = cands.filter(c =>
      (c.narratives || []).some(n => state.narratives.has(n))
    );
  }

  const mood = [...state.mood];
  const params = scoringParams();
  const profile = buildProfile(seen, STATUS_AFFINITY);  // derive the seen-graph once, not per candidate
  renderArrivals(profile, params);
  // The family card shows the brain score of an unseen title (no mood).
  if (window.CardGlue) CardGlue.setScoreOf(t => (t && !t.seen ? scoreCandidate(t, profile, [], params).score : null));
  const together = state.mode === "together";
  renderTogetherPanel();
  const match = together ? partnerMatch() : null;
  if (together && !match) {
    renderDecide([]);
    document.getElementById("results").innerHTML =
      '<p class="empty">Add the other person\'s ratings export above to see picks for you both.</p>';
    return;
  }
  // Together: neither of you has seen it.
  if (match) cands = cands.filter(t => !match.seenKeys.has(`${t.tmdb_id}|${t.kind}`));
  const recs = cands.map(c => scoreCandidate(c, profile, mood, params));
  if (match) {
    for (const rec of recs) {
      const theirs = scoreCandidate(rec.title, match.profile, mood, params).score;
      rec.together = Together.blendScores(rec.score, theirs);
      rec.score = rec.together.score;
    }
  }
  recs.sort((a, b) => b.score - a.score);
  if (state.mode === "anti") {
    recs.reverse();
  }
  // Driven by: each pick's ties to your loved/liked titles, then the tab.
  // Blind spots have no ties worth filtering on, so the tabs hide there.
  const driving = state.mode !== "anti";
  const analyzed = driveAnalyze(recs, seen, mood, params);
  for (const a of analyzed) a.rec.drive = a.drive;
  const shown = driving ? DrivenBy.filterByFacet(analyzed, state.drive, {
    rankBy: state.driveRank, boost: state.driveBoost, fav: state.driveFav, person: state.drivePerson,
  }).map(a => a.rec) : recs;
  renderDriveTabs(driving ? analyzed : null);
  const top = shown.slice(0, state.topN);
  renderDecide(top);
  renderServicesNudge(state.mode === "recs" && !state.myServices && !state.service ? recs.map(r => r.title) : null);

  const container = document.getElementById("results");
  container.innerHTML = "";
  if (top.length === 0) {
    container.innerHTML = state.drive !== "all" || state.driveFav
      ? '<p class="empty">None of the picks have that tie with these filters. Try another tab, or turn a filter off.</p>'
      : '<p class="empty">No candidates match these filters.</p>';
    return;
  }
  const isAnti = state.mode === "anti";
  // "Held back by" compares each pick with the other picks on screen.
  const peers = top.map(r => r.breakdown);
  top.forEach((rec, i) => {
    const card = document.createElement("article");
    // The top pick gets the hero treatment; blind spots are never a hero.
    const hero = i === 0 && !isAnti;
    const facet = state.drive !== "all" ? DrivenBy.facetById(state.drive) : null;
    card.className = "rec" + (isAnti ? " anti" : "") + (hero ? " rec-hero" : "");
    const t = rec.title;
    const statusBadge = t.status && t.status !== "ok"
      ? `<span class="status-badge status-${t.status}">${t.status}</span>`
      : "";
    const antiBadge = isAnti ? '<span class="anti-badge">blind spot</span>' : "";
    const meta = [
      t.year ? String(t.year) : "",
      t.kind === "movie" ? "Film" : "TV",
      escapeHtml((t.genres || []).slice(0, 3).join(", ")),
      t.imdb_rating ? `<span class="imdb">IMDb ${t.imdb_rating}</span>` : "",
      `score ${rec.score.toFixed(3)}`,
      rec.together ? `you ${Math.round(rec.together.mine * 100)} \u00b7 them ${Math.round(rec.together.theirs * 100)}` : "",
    ].filter(Boolean).join(" \u00b7 ");
    const reasonsList = isAnti ? buildAntiReasons(rec) : rec.reasons;
    const themes = (t.themes || []);
    const themesHtml = themes.length === 0 ? "" : `
      <div class="rec-themes">
        ${themes.map(th => {
          const active = state.themes.has(th) ? " active" : "";
          return `<span class="rec-theme${active}">${escapeHtml(th)}</span>`;
        }).join("")}
      </div>`;
    // Narratives — look up labels in DATA.narratives
    const narrIds = t.narratives || [];
    const narrLookup = new Map((DATA.narratives || []).map(n => [n.id, n]));
    const narrEntries = narrIds.map(id => narrLookup.get(id)).filter(Boolean);
    const narrHtml = narrEntries.length === 0 ? "" : `
      <div class="rec-narratives">
        ${narrEntries.map(n => {
          const active = state.narratives.has(n.id) ? " active" : "";
          return `<span class="rec-narrative${active}" title="${escapeHtml(n.description || '')}">${escapeHtml(n.label)}</span>`;
        }).join("")}
      </div>`;
    // Progressive disclosure: the card leads with the top reasons (people
    // stop reading after about three, Kouki et al. 2019); the per-dimension
    // legend, tags and the rest sit behind "Why this pick", open by default
    // only on the hero on a wide screen.
    const shownReasons = reasonsList.slice(0, REASONS_SHOWN);
    const moreReasons = reasonsList.slice(REASONS_SHOWN, 6);
    const held = isAnti ? [] : HeldBack.heldBack(rec.breakdown, peers, WEIGHTS,
      { moodSelected: state.mood.size > 0 });
    const heldHtml = held.length ? `<p class="held-label">Held back by</p>
      <ul class="reasons reasons-held">${held.map(h => reasonLi(h.text)).join("")}</ul>` : "";
    const parts = anatomyParts(rec);
    const match = `<span class="match" title="score ${rec.score.toFixed(3)}">${Math.round(rec.score * 100)} <small>score</small></span>`;
    card.innerHTML = `
      ${posterSlot(t, hero)}
      <div class="rec-body">
      <div class="rec-top">
        <span class="rank">${hero ? (facet ? `Top pick \u00b7 ${escapeHtml(facet.label)}` : "Number one for you") : `No. ${i + 1}`}</span>
        ${hero ? "" : match}
      </div>
      <h3>${famT(t, escapeHtml(t.name))}${statusBadge}${antiBadge}</h3>
      <div class="meta">${meta}</div>
      ${isAnti ? "" : driveHtml(rec)}
      <div class="rec-score">${hero ? match : ""}${anatomyHtml(parts)}</div>
      <ul class="reasons">
        ${shownReasons.map(reasonLi).join("")}
      </ul>
      <details class="rec-more"${hero && wideScreen() ? " open" : ""}>
      <summary>Why this pick${moreReasons.length ? ` \u00b7 ${moreReasons.length} more reason${moreReasons.length === 1 ? "" : "s"}` : ""}</summary>
      <div class="breakdown">${legendHtml(parts)}</div>
      ${narrHtml}
      ${themesHtml}
      ${moreReasons.length ? `<ul class="reasons reasons-more">
        ${moreReasons.map(reasonLi).join("")}
      </ul>` : ""}
      ${heldHtml}
      </details>
      <div class="status-actions" data-tmdb="${t.tmdb_id}" data-kind="${t.kind}">
        <span class="status-actions-label">I've seen this:</span>
        ${STATUS_CHOICES.map(([st, label]) =>
          `<button class="status-btn status-${st}" data-status="${st}">${label}</button>`).join("")}
      </div>
      ${MoreLike.buttonHtml(t)}
      </div>
    `;
    // Screen family: "Elsewhere" badges (family-glue.js), above the rate row.
    const famRow = window.FamilyGlue ? FamilyGlue.badgeRow(document, t) : null;
    if (famRow) card.querySelector(".rec-body").insertBefore(famRow, card.querySelector(".status-actions"));
    container.appendChild(card);
  });
  mountPosters(container);
}

/* ====== Decide for me ======
 * One button that picks a single title for tonight from the picks on screen
 * (so every filter applies), weighted toward higher scores by decide.js.
 * "Pick again" never repeats a title until the list runs out. Hidden in
 * blind spots mode: a random blind spot is not a pick for tonight. Kept apart
 * from card rendering: render() only hands it the picks on screen. */
const DECIDE = { top: [], shown: [], pick: null };

function renderDecide(top) {
  const el = document.getElementById("decide");
  if (!el || !window.Decide) return;
  DECIDE.top = state.mode === "anti" ? [] : top;
  // render() builds new rec objects each time: swap in the fresh one by key.
  // Filters changed or the pick was marked seen: the pick is gone, start fresh.
  if (DECIDE.pick) {
    DECIDE.pick = Decide.current(DECIDE.pick, DECIDE.top);
    if (!DECIDE.pick) DECIDE.shown = [];
  }
  if (DECIDE.top.length === 0) { el.hidden = true; el.innerHTML = ""; return; }
  el.hidden = false;
  if (!DECIDE.pick) {
    el.innerHTML = `<button type="button" class="decide-btn" data-decide="pick">Decide for me</button>` +
      `<span class="decide-hint">One pick from these ${DECIDE.top.length}, better scores more likely</span>`;
  } else {
    const rec = DECIDE.pick;
    const t = rec.title;
    const meta = [
      t.year ? String(t.year) : "",
      t.kind === "movie" ? "Film" : "TV",
      escapeHtml((t.genres || []).slice(0, 3).join(", ")),
      t.imdb_rating ? `IMDb ${t.imdb_rating}` : "",
    ].filter(Boolean).join(" \u00b7 ");
    const rank = DECIDE.top.indexOf(rec) + 1;
    const seenAll = DECIDE.shown.length;
    el.innerHTML = `<article class="decide-card">` + posterSlot(t, true) +
      `<div class="decide-body">` +
      `<p class="decide-label">Tonight, watch</p>` +
      `<h3>${famT(t, escapeHtml(t.name))}</h3>` +
      `<div class="meta">${meta} \u00b7 No. ${rank} on your list \u00b7 ` +
      `<span class="match">${Math.round(rec.score * 100)} <small>score</small></span></div>` +
      `<ul class="reasons">${(rec.reasons || []).slice(0, REASONS_SHOWN).map(reasonLi).join("")}</ul>` +
      `<div class="decide-actions">` +
      `<button type="button" class="decide-btn" data-decide="again">Pick again</button>` +
      `<button type="button" class="decide-close" data-decide="close">Back to the list</button>` +
      `<span class="decide-hint">${seenAll} of ${DECIDE.top.length} shown</span>` +
      `</div></div></article>`;
    mountPosters(el);
  }
}

function onDecideClick(e) {
  const btn = e.target.closest("[data-decide]");
  if (!btn) return;
  const act = btn.dataset.decide;
  if (act === "close") {
    DECIDE.pick = null;
    DECIDE.shown = [];
  } else {
    const r = Decide.pickAgain(DECIDE.top, DECIDE.shown);
    DECIDE.pick = r.pick;
    DECIDE.shown = r.shown;
  }
  renderDecide(DECIDE.top);
  const again = document.querySelector('#decide [data-decide="again"]');
  if (act !== "close" && again) again.focus();
}
document.getElementById("decide")?.addEventListener("click", onDecideClick);

/* escapeHtml is provided by ui.js (loaded first). */

// A rejected load (bad deploy, offline, malformed data.json) used to leave the
// page on "Loading data…" forever with only an unhandled rejection in the
// console. Surface it where the user is already looking.
load().then(() => runQuickAdd().catch(e => console.warn("quick add failed:", e))).catch(err => {
  const el = document.getElementById("subtitle");
  if (el) el.textContent = "Couldn't load data.json — try reloading. (" + (err && err.message || err) + ")";
});


/* ====== Save from anywhere (quick-add.js, bookmarklet.js) ======
   index.html?add=tt1234567 queues that title, through the outbox like every
   other write. Runs once data.json and the sign-in state are loaded. */
async function runQuickAdd() {
  if (!window.QuickAdd) return;
  const tt = QuickAdd.parseAddParam(location.search);
  if (!tt && !new URLSearchParams(location.search).has("add")) return;
  const banner = document.createElement("p");
  banner.className = "quick-add-banner";
  banner.setAttribute("role", "status");
  banner.textContent = tt ? `Saving ${tt}…` : "";
  document.querySelector("header").insertAdjacentElement("afterend", banner);
  const result = await QuickAdd.quickAdd(tt, {
    titles: RAW_TITLES,
    isLoggedIn: () => loggedIn,
    findByImdbId: id => window.findByImdbId(id),
    submit: ops => (WRITES
      ? WRITES.submit(ops)
      : Promise.resolve({ ok: false, permanent: true, error: new Error("not connected") })),
  });
  banner.textContent = QuickAdd.bannerText(result, tt || "That link");
  banner.dataset.outcome = result.outcome;
  if (QuickAdd.shouldStrip(result)) {
    history.replaceState(history.state, "",
      QuickAdd.stripAddParam(location.pathname, location.search, location.hash));
  }
}
