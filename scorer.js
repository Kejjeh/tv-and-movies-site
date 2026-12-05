/* The JS scorer — mirror of brain/scoring.py score_candidate.
 *
 * Pinned to the Python implementation by tests/fixtures/scoring_parity.json
 * (see tests/js/scorer.test.js + tests/test_scoring_parity.py). The scoring
 * parameters are passed in via `params` (weights / role_weights /
 * status_multipliers) so there is a single source of truth — data.json — and
 * the fixture can freeze identical numbers for both languages.
 *
 * Exposed as a global for classic <script> pages and as a CommonJS export for
 * `node --test`.
 */
(function (global) {
  "use strict";

  function roleWeight(roleWeights, role) {
    return (roleWeights[role] != null) ? roleWeights[role] : 1.0;
  }

  const NEUTRAL_AFFINITY = 0.5;

  // Mean affinity over the candidate's tags the seen-set has an opinion on;
  // neutral when none are judged. Mirror of brain.scoring._affinity_score.
  function affinityScore(candTags, amap) {
    let sum = 0, n = 0;
    for (const tag of (candTags || [])) {
      if (amap.has(tag)) { sum += amap.get(tag); n++; }
    }
    return n === 0 ? NEUTRAL_AFFINITY : sum / n;
  }

  // `profile` is a prebuilt taste profile (see web/taste-profile.js) — the
  // seen-graph derived once, not rebuilt per candidate.
  function scoreCandidate(cand, profile, mood, params) {
    mood = mood || [];
    const weights = params.weights;
    const roleWeights = params.role_weights;
    const statusMult = params.status_multipliers;
    const narratives = params.narratives || [];

    const personToSeen = profile.seenByPerson;
    const seenTones = profile.seenTones;
    const seenGenres = profile.seenGenres;

    // people_overlap: each candidate person picks up the status multiplier of
    // the strongest-reacted seen title they appear in (largest absolute value).
    let totalW = 0, matchedW = 0;
    for (const p of cand.people) {
      const w = roleWeight(roleWeights, p.role);
      totalW += w;
      const sources = personToSeen.get(p.id);
      if (sources && sources.length > 0) {
        let best = 0;
        for (const t of sources) {
          const m = (statusMult[t.status || "ok"] != null) ? statusMult[t.status || "ok"] : 1.0;
          if (Math.abs(m) > Math.abs(best)) best = m;
        }
        matchedW += w * best;
      }
    }
    // Divided by the loved multiplier so 1.0 = every credit from a loved title
    // (mirror of brain.scoring.loved_weighted_overlap; same op order for parity).
    const peopleOverlap = totalW > 0
      ? Math.max(0, Math.min(1.0, matchedW / totalW / statusMult.loved)) : 0;

    // tone / genre / narrative: preference affinity, not set-membership fraction.
    // All three default to [] — a web-ingested title can arrive without
    // tone_tags or genres, and Python tolerates None here (scoring.py's
    // `or []`). Dereferencing them directly blanked the whole page.
    const candTones = cand.tone_tags || [];
    const candGenres = cand.genres || [];
    const candNarratives = cand.narratives || [];
    const toneMatch = affinityScore(candTones, profile.toneAffinity);
    const genreFit = affinityScore(candGenres, profile.genreAffinity);
    const narrativeMatch = affinityScore(candNarratives, profile.narrativeAffinity);
    // Still surfaced in reason strings (presentation only).
    const seenNarratives = profile.seenNarratives;
    const sharedTones = candTones.filter(t => seenTones.has(t));
    const sharedGenres = candGenres.filter(g => seenGenres.has(g));
    const sharedNarratives = candNarratives.filter(n => seenNarratives.has(n));

    // Dedupe to mirror Python's `set(mood)` (brain/scoring.py::_mood_score).
    // Dividing by the RAW length diverged from the Python scorer whenever the
    // caller passed a repeated tone: mood ["surreal","surreal","weird"] over a
    // candidate tagged only "surreal" scored 2/3 here and 1/2 there. Today's
    // chips are a Set so the UI can't produce one, but scoreCandidate is a
    // shared seam and the two engines must agree for every input, not just
    // the ones one caller happens to send (ADR 0002).
    const moodTones = [...new Set(mood)];
    let moodMatch = 0.5;
    let moodMatched = [];
    if (moodTones.length > 0) {
      moodMatched = moodTones.filter(m => candTones.includes(m));
      moodMatch = moodMatched.length / moodTones.length;
    }

    const breakdown = {
      tone_match: toneMatch,
      people_overlap: peopleOverlap,
      genre_fit: genreFit,
      mood_match: moodMatch,
      narrative_match: narrativeMatch,
    };
    const score =
      weights.tone_match * toneMatch +
      weights.people_overlap * peopleOverlap +
      weights.genre_fit * genreFit +
      weights.mood_match * moodMatch +
      weights.narrative_match * narrativeMatch;

    // reasons, sorted by contribution (presentation only — not part of parity).
    const pairs = [];
    const totalPeopleW = cand.people.reduce((s, p) => s + roleWeight(roleWeights, p.role), 0);
    for (const p of cand.people) {
      const sources = personToSeen.get(p.id);
      if (!sources || sources.length === 0) continue;
      // This person's actual share of the score — same arithmetic and order as
      // brain.scoring._build_reasons: role x strongest multiplier / total / loved.
      let best = 0;
      for (const t of sources) {
        const m = (statusMult[t.status || "ok"] != null) ? statusMult[t.status || "ok"] : 1.0;
        if (Math.abs(m) > Math.abs(best)) best = m;
      }
      const contrib = totalPeopleW > 0
        ? roleWeight(roleWeights, p.role) * best / totalPeopleW / statusMult.loved
          * weights.people_overlap : 0;
      // Annotate each shared title with the status that drives its pull. A
      // person with two credits on one seen title is indexed under it twice;
      // name each title once (brain.scoring._build_reasons does the same).
      const names = [...new Set(sources)]
        .map(t => (t.status && t.status !== "ok") ? `${t.name} (${t.status})` : t.name)
        .join(", ");
      pairs.push([contrib, `Shares ${p.name} (${p.role}) with ${names}`]);
    }
    // Tone, genre and story reasons show weight x that dimension's value, the
    // number the card's legend shows (brain.scoring._build_reasons). One that
    // rounds to 0.000 (tags only seen on hated titles) is not a reason.
    const share = dim => weights[dim] * breakdown[dim];
    if (sharedTones.length > 0 && share("tone_match") >= 0.0005) {
      pairs.push([share("tone_match"), `Tone match: ${[...sharedTones].sort().join(", ")}`]);
    }
    if (sharedGenres.length > 0 && share("genre_fit") >= 0.0005) {
      pairs.push([share("genre_fit"), `Shared genres: ${[...sharedGenres].sort().join(", ")}`]);
    }
    if (moodMatched.length > 0) {
      const c = moodMatched.length / moodTones.length * weights.mood_match;
      pairs.push([c, `Mood match: ${[...moodMatched].sort().join(", ")}`]);
    }
    if (sharedNarratives.length > 0 && share("narrative_match") >= 0.0005) {
      const c = share("narrative_match");
      const labels = sharedNarratives.slice().sort().map(id => {
        const f = narratives.find(n => n.id === id);
        return f ? f.label : id;
      });
      const shown = labels.slice(0, 3).join(", ");
      const more = labels.length > 3 ? ` (+${labels.length - 3} more)` : "";
      pairs.push([c, `Narrative match: ${shown}${more}`]);
    }
    pairs.sort((a, b) => b[0] - a[0]);
    // "+0.250" or "-0.105" (someone from a disliked or hated title counts
    // against it); a value that rounds to zero reads "+0.000". Same as
    // brain.scoring._signed.
    const signed = c => { const v = c.toFixed(3); return v === "-0.000" ? "+0.000" : (v[0] === "-" ? v : "+" + v); };
    const reasons = pairs.map(([c, t]) => `(${signed(c)}) ${t}`);

    return { title: cand, score, breakdown, reasons };
  }

  global.scoreCandidate = scoreCandidate;
  global.Scorer = { scoreCandidate };
  if (typeof module !== "undefined" && module.exports) {
    module.exports = { scoreCandidate };
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
