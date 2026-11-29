/**
 * People packs: the "hub" check on imported fingerprints
 * (PEOPLE_PACK_SECURITY section 3, guard rail (b)).
 *
 * A fingerprint only ever raises "Same person?" questions (pack-refs.js), so
 * a bad one cannot name or join a face. This check keeps a bad pack from
 * spamming questions: a vector built to sit close to many faces (a "hub" or
 * "master face", for one the mean of a whole face dataset), or one face put
 * in a pack under several names.
 *
 * Every ref a pack stores starts as set_aside = 'pending' (excluded from
 * every comparison: loadMeans reads only set_aside IS NULL). A check compares
 * each imported person's pack mean in the library's model with the
 * receiver's people (own faces only, visible people, the centroid the
 * sorting job uses) and with the other people of the same pack:
 *
 *   'hub'   the mean clears the model's suggest bar for more than
 *           HUB_NAMED_MAX (3) distinct NAMED people, or for more than
 *           max(HUB_PEOPLE_FLOOR (50), 1% of the visible face groups in that
 *           model) people of any kind. The person the refs belong to never
 *           counts. People, not face groups, are counted: an honest
 *           performer who holds more than 1% of the receiver's faces (a
 *           library of ten performers) would otherwise be set aside.
 *   'twin'  two people of one pack, under different names (different
 *           receiver people), whose means have cosine >= TWIN_COS (0.9):
 *           both are set aside. Also every person the twin test could not
 *           clear within its budget (below).
 *   NULL    passed: the refs take part in "Same person?" from now on.
 *
 * Set aside means every ref of that person FROM THAT PACK, both models, all
 * kinds: kept in the table so the page can say so, never compared again,
 * removed with the pack (Take out) or with "Remove all imported
 * fingerprints". Nothing re-checks a ref that passed. A pass activates only
 * the ref rows the check read (by id), so a ref that moved to another person
 * meanwhile (a merge) is judged by its own verdict, never by its new owner's.
 *
 * When it runs: after apply's transaction has stored the refs as pending
 * (lib/peoplepack/import.js: the server waits a while for it, then reports
 * "still being checked"), and from the sorting job's rebuild for refs that
 * become comparable later (the library had no face model at import, or the
 * refs are for the other model and a switch to it has finished). Never while
 * a model switch is under way (face_meta model_switch): the new model holds
 * only part of the library then. One check at a time (a queue).
 *
 * Off the event loop: the server runs the check as a generator driven in
 * slices of about SLICE_MS (30 ms) of work with a setImmediate between
 * slices. No statement is ever open across a slice: the face scan is a
 * keyset walk (cluster_id, group id) that stops at a group boundary and
 * picks up after it. A slice can overrun by one face group or one person's
 * comparisons. The library can change between slices; the check sees it as
 * it is while it reads (as before). The sync forms (checkPending,
 * checkPackSync, twinsOf) run the same generators without yielding, for
 * tests and scripts.
 *
 * Bounded:
 *   - Hub: per pass, one streamed scan over the receiver's face vectors in
 *     one model and at most HUB_MAX_DOTS mean x person comparisons; people
 *     past that wait for the next pass (the async forms run passes until
 *     done; the sync checkPending runs one).
 *   - Twins, per pack and model: up to TWIN_EXACT_MAX (2,000) means every
 *     pair is tested exactly (at most 1,999,000 tests). Above that a fixed
 *     32-number random projection picks the pairs worth an exact look, and
 *     at most TWIN_TEST_MAX (2,000,000, the exact path's own maximum, about
 *     1 s of sliced work) exact tests are made. A pack that needs more is
 *     hostile or broken: unrelated faces pass the projection roughly 1 time
 *     in 3,000 to 26,000, so even 10,000 honest people (50 million pairs)
 *     flag far fewer. From then on a flagged pair is not tested, and everyone in
 *     a flagged pair, before or after, is set aside as 'twin'. The pass
 *     stops as soon as every person of the pack is set aside. So a pack
 *     whose means are massively near-identical ends set aside as a whole.
 *     The projection pass itself is at most n*(n-1)/2 32-number dot
 *     products (n <= 10,000 people per pack, schema cap).
 *   - Memory: the means of the pack plus one person's sums.
 *
 * Limit: the check sees the library as it is at that moment. A library
 * that grows a lot later is not checked again.
 */

const { performance } = require('perf_hooks');
const packRefs = require('../faces/pack-refs');
const { peopleThresholds } = require('../faces/thresholds');

const HUB_NAMED_MAX = 3;
const HUB_PEOPLE_FLOOR = 50;
const HUB_GROUP_SHARE = 0.01;
const TWIN_COS = 0.9;
const TWIN_EXACT_MAX = 2000;
const TWIN_TEST_MAX = 2e6;      // exact tests past the projection, per pack and model
const TWIN_PROJ_DIM = 32;
const TWIN_PREFILTER = 0.7;
// Mean x person comparisons per pass (one scan of the library). Sliced, so
// this bounds a pass's length, not a stall: 1,000 means x 50,000 people fit.
const HUB_MAX_DOTS = 50e6;
const SLICE_MS = 30;            // one synchronous stretch of the async forms
const READ_PAGE = 2000;         // pending ref rows read per statement
const WRITE_CHUNK = 250;        // verdicts written per transaction
const MAX_PASSES = 10000;

let sliceMs = SLICE_MS;

function dot(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

/* ── Slices ────────────────────────────────────────────────────────────── */

/**
 * Time keeping for one run. due(): this slice is used up (never in a sync
 * run). over(): the overall budget (budgetMs, if any) is used up.
 */
function makeClock({ sliced = false, budgetMs = Infinity } = {}) {
  const t0 = performance.now();
  let s0 = t0;
  return {
    sliced,
    start() { s0 = performance.now(); },
    due() { return sliced && performance.now() - s0 >= sliceMs; },
    over() { return performance.now() - t0 >= budgetMs; },
  };
}

/** Run a generator to the end without yielding. */
function runSync(gen) {
  for (;;) {
    const r = gen.next();
    if (r.done) return r.value;
  }
}

const turn = () => new Promise(resolve => setImmediate(resolve));

/**
 * Run a generator a slice at a time, giving the event loop a turn between
 * slices. stats (optional): { slices, longestMs } are added to.
 */
async function runSliced(gen, clock, stats = null) {
  for (;;) {
    clock.start();
    const t = performance.now();
    const r = gen.next();
    if (stats) {
      const d = performance.now() - t;
      stats.slices = (stats.slices || 0) + 1;
      if (!(stats.longestMs >= d)) stats.longestMs = d;
    }
    if (r.done) return r.value;
    await turn();
  }
}

/* ── The receiver's people ─────────────────────────────────────────────── */

/**
 * One streamed pass over the visible people of one library model, as a
 * generator that yields between slices (clock.due()). onPerson(pid, name,
 * vec) gets each person's centroid (normalised sum of their normalised
 * group means, as the sorting job builds it). vec is the caller's to keep.
 * named: true = named people only, false = unnamed only, null = everyone.
 * stop(): checked between groups; true ends the pass early (budget).
 * @returns {{ people: number, groups: number, stopped: boolean }}
 */
function* scanSteps(db, libModel, onPerson, clock, { named = null, stop = null } = {}) {
  const decode = require('../faces/store').decodeEmbedding;
  const which = named === true ? 'AND p.name IS NOT NULL' : named === false ? 'AND p.name IS NULL' : '';
  // Keyset walk in index order (idx_face_groups_cluster, then
  // idx_face_vectors_group): no sort, and each slice starts after the last
  // whole group it read.
  const stmt = db.prepare(`SELECT g.id, g.cluster_id AS pid, p.name, v.embedding FROM face_groups g
    JOIN face_people p ON p.id = g.cluster_id AND p.hidden = 0 ${which}
    JOIN face_vectors v ON v.group_id = g.id
    WHERE g.cluster_id >= ? AND (g.cluster_id > ? OR g.id > ?) AND g.model = ? AND g.hidden = 0
    ORDER BY g.cluster_id, g.id, v.id`);
  let cur = null, gid = null, gsum = null, psum = null;
  let people = 0, groups = 0, stopped = false;
  let afterPid = -1, afterGid = -1;
  const flushGroup = () => {
    if (!gsum) return;
    const n = Math.sqrt(dot(gsum, gsum)) || 1;
    if (gsum.length === psum.length) for (let k = 0; k < gsum.length; k++) psum[k] += gsum[k] / n;
    gsum = null;
  };
  const flushPerson = () => {
    flushGroup();
    if (!cur || !psum) return;
    const n = Math.sqrt(dot(psum, psum));
    if (!(n > 0) || psum.length !== packRefs.DIM) return;
    for (let k = 0; k < psum.length; k++) psum[k] /= n;
    people++;
    onPerson(cur.pid, cur.name, psum);
  };
  for (;;) {
    let paused = false, progressed = false;
    for (const r of stmt.iterate(afterPid, afterPid, afterGid, libModel)) {
      if (r.id !== gid) {
        // A group boundary: the only place a slice ends (the statement closes).
        if (gid != null && progressed && (clock.due() || (stop && stop()))) {
          afterPid = cur.pid; afterGid = gid; paused = true;
          break;
        }
        flushGroup();
        if (!cur || cur.pid !== r.pid) { flushPerson(); cur = { pid: r.pid, name: r.name }; psum = null; }
        gid = r.id;
        groups++;
        progressed = true;
      }
      const e = decode(r.embedding);
      if (!psum) psum = new Float32Array(e.length);
      if (!gsum) gsum = new Float32Array(e.length);
      if (e.length === gsum.length) for (let k = 0; k < e.length; k++) gsum[k] += e[k];
    }
    if (!paused) break;
    if (stop && stop()) {
      // Ended early: the person being read is incomplete, so not reported.
      stopped = true;
      return { people, groups, stopped };
    }
    yield;
  }
  flushPerson();
  return { people, groups, stopped };
}

/** The sync form of scanSteps (no slices). */
function scanPeople(db, libModel, onPerson, opts) {
  return runSync(scanSteps(db, libModel, onPerson, makeClock(), opts));
}

/** Visible people in one model (sizes the batch before the pass). */
function sizeOf(db, libModel) {
  return db.prepare(`SELECT COUNT(DISTINCT g.cluster_id) AS people FROM face_groups g
    JOIN face_people p ON p.id = g.cluster_id AND p.hidden = 0
    WHERE g.model = ? AND g.hidden = 0 AND g.cluster_id IS NOT NULL`).get(libModel).people;
}

/* ── Twins ─────────────────────────────────────────────────────────────── */

/** A fixed random projection (same numbers every run), TWIN_PROJ_DIM x DIM. */
let projection = null;
function project(vec) {
  if (!projection) {
    let a = 0x9E3779B9;
    const rnd = () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    projection = new Float32Array(TWIN_PROJ_DIM * packRefs.DIM);
    for (let i = 0; i < projection.length; i++) projection[i] = Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());
  }
  const out = new Float32Array(TWIN_PROJ_DIM);
  for (let j = 0; j < TWIN_PROJ_DIM; j++) {
    let s = 0;
    const o = j * packRefs.DIM;
    for (let i = 0; i < packRefs.DIM; i++) s += projection[o + i] * vec[i];
    out[j] = s;
  }
  const n = Math.sqrt(dot(out, out)) || 1;
  for (let j = 0; j < TWIN_PROJ_DIM; j++) out[j] /= n;
  return out;
}

/**
 * Pack people whose means are near-identical under different names, or
 * that the budget left uncleared (see the header), as a generator.
 * @param {{ pid: number, vec: Float32Array }[]} list one pack, one model
 * @param {object} [stats] twinTests and twinUncleared are added to
 * @returns {Set<number>} person ids
 */
function* twinsSteps(list, clock, stats = null) {
  const out = new Set();
  const n = list.length;
  const everyone = new Set(list.map(x => x.pid)).size;
  let tests = 0, uncleared = 0;
  if (n <= TWIN_EXACT_MAX) {
    for (let i = 0; i < n; i++) {
      const a = list[i];
      for (let j = i + 1; j < n; j++) {
        const b = list[j];
        if (a.pid === b.pid) continue;
        tests++;
        if (dot(a.vec, b.vec) >= TWIN_COS) { out.add(a.pid); out.add(b.pid); }
      }
      if (clock.due()) yield;
    }
  } else {
    const p = new Array(n);
    for (let i = 0; i < n; i++) {
      p[i] = project(list[i].vec);
      if (clock.due()) yield;
    }
    const flagged = new Set();   // people in a pair the projection flagged
    let over = false;
    for (let i = 0; i < n && out.size < everyone; i++) {
      const a = list[i];
      for (let j = i + 1; j < n; j++) {
        const b = list[j];
        if (a.pid === b.pid || (out.has(a.pid) && out.has(b.pid))) continue;
        if (dot(p[i], p[j]) < TWIN_PREFILTER) continue;
        if (!over && tests >= TWIN_TEST_MAX) {
          // Budget used up: no honest pack flags this many pairs, so this
          // one is hostile or broken. Everyone in a flagged pair is set
          // aside, tested or not, and so is everyone after.
          over = true;
          for (const pid of flagged) out.add(pid);
        }
        if (over) {
          out.add(a.pid); out.add(b.pid);
          uncleared++;
          continue;
        }
        flagged.add(a.pid); flagged.add(b.pid);
        tests++;
        if (dot(a.vec, b.vec) >= TWIN_COS) { out.add(a.pid); out.add(b.pid); }
      }
      if (clock.due()) yield;
    }
  }
  if (stats) {
    stats.twinTests = (stats.twinTests || 0) + tests;
    stats.twinUncleared = (stats.twinUncleared || 0) + uncleared;
  }
  return out;
}

/** The sync form of twinsSteps. */
function twinsOf(list, stats = null) {
  return runSync(twinsSteps(list, makeClock(), stats));
}

/* ── One pass ──────────────────────────────────────────────────────────── */

/** A model switch is under way (lib/faces/model-switch.js keeps its state in face_meta). */
function switchRunning(db) {
  try { return !!db.prepare("SELECT 1 FROM face_meta WHERE key = 'model_switch'").get(); } catch { return false; }
}

const emptyResult = () => ({
  checked: false, activated: [], setAside: { people: 0, fingerprints: 0 }, setAsidePeople: [], affected: [], pending: 0, verdicts: 0,
});

function pendingCount(db, packId) {
  return packId == null
    ? db.prepare("SELECT COUNT(*) AS n FROM face_pack_refs WHERE set_aside = 'pending'").get().n
    : db.prepare("SELECT COUNT(*) AS n FROM face_pack_refs WHERE set_aside = 'pending' AND pack_id = ?").get(packId).n;
}

/**
 * One pass over pending refs (all packs, or one) for the library's model
 * now, as a generator. The outcome is written in short transactions (never
 * across a slice); people whose refs started taking part, or who lost active
 * refs, are added to face_meta pack_rescore in the same transaction.
 * @returns {{ checked, activated: number[], setAside: { people, fingerprints },
 *   setAsidePeople: number[], affected: number[], pending: number, verdicts: number }}
 *   checked false: no model to check in (refs stay pending). activated:
 *   person ids whose refs now take part; affected: people with active refs
 *   that were set aside now (their questions need scoring again); pending:
 *   refs of the pack (or all) still waiting; verdicts: (pack, person) pairs
 *   decided in this pass.
 */
function* passSteps(db, { packId = null, budget = HUB_MAX_DOTS } = {}, clock, stats = null) {
  const res = emptyResult();
  const state = packRefs.faceState();
  const libModel = state.model;
  const packModel = libModel ? packRefs.packModelOf(libModel) : null;
  if (!packModel || switchRunning(db)) { res.pending = pendingCount(db, packId); return res; }

  // Who waits in this model: (pack, person) -> this pack's mean (or none) and the ref ids read.
  const waiting = new Map();
  const page = db.prepare(`SELECT id, pack_id, person_id, kind, vector FROM face_pack_refs
    WHERE set_aside = 'pending' AND model = ? AND id > ? ${packId == null ? '' : 'AND pack_id = ?'}
    ORDER BY id LIMIT ${READ_PAGE}`);
  for (let after = 0; ;) {
    const rows = packId == null ? page.all(packModel, after) : page.all(packModel, after, packId);
    for (const r of rows) {
      const k = `${r.pack_id}/${r.person_id}`;
      let w = waiting.get(k);
      if (!w) { w = { pack: r.pack_id, pid: r.person_id, mean: null, ids: [] }; waiting.set(k, w); }
      w.ids.push(r.id);
      if (r.kind === 'mean' && !w.mean) w.mean = packRefs.decodeVector(r.vector);
      after = r.id;
    }
    if (rows.length < READ_PAGE) break;
    if (clock.due()) yield;
  }
  if (!waiting.size) { res.pending = pendingCount(db, packId); return res; }
  res.checked = true;
  const th = peopleThresholds(libModel);
  const verdict = new Map();   // key -> 'hub' | 'twin' | null

  // Twins: once per pack and model, while all of that pack's means there still wait.
  const packs = [...new Set([...waiting.values()].map(w => w.pack))];
  for (const p of packs) {
    const decided = db.prepare(`SELECT 1 FROM face_pack_refs WHERE pack_id = ? AND model = ? AND kind = 'mean'
      AND (set_aside IS NULL OR set_aside != 'pending') LIMIT 1`).get(p, packModel);
    if (decided) continue;
    const list = [...waiting.values()].filter(w => w.pack === p && w.mean).map(w => ({ pid: w.pid, vec: w.mean }));
    const twins = yield* twinsSteps(list, clock, stats);
    for (const pid of twins) verdict.set(`${p}/${pid}`, 'twin');
  }

  // Hub: a batch of means against every visible person, in one pass.
  const people = Math.max(1, sizeOf(db, libModel));
  const size = Math.max(1, Math.floor(budget / people));
  const batch = [];
  for (const [k, w] of waiting) {
    if (verdict.has(k)) continue;
    if (!w.mean) { verdict.set(k, null); continue; }   // sub-means only: never compared, nothing to check
    if (batch.length >= size) continue;
    batch.push({ key: k, pid: w.pid, vec: w.mean, named: 0, all: 0 });
  }
  if (batch.length) {
    const { groups } = yield* scanSteps(db, libModel, (pid, name, vec) => {
      for (const b of batch) {
        if (pid === b.pid || dot(b.vec, vec) < th.suggest) continue;
        b.all++;
        if (name != null) b.named++;
      }
    }, clock);
    const allMax = Math.max(HUB_PEOPLE_FLOOR, Math.ceil(HUB_GROUP_SHARE * groups));
    for (const b of batch) verdict.set(b.key, b.named > HUB_NAMED_MAX || b.all > allMax ? 'hub' : null);
  }

  // A switch that started meanwhile: the faces read may be half moved. Decide nothing.
  if (switchRunning(db)) { res.checked = false; res.pending = pendingCount(db, packId); return res; }

  // Write the outcome, a chunk per transaction.
  // "+pack_id": look up by person (idx_face_pack_refs_person), never walk the
  // pack's index, which made this quadratic in the pack's size.
  const hadActive = db.prepare('SELECT 1 FROM face_pack_refs WHERE +pack_id = ? AND person_id = ? AND set_aside IS NULL LIMIT 1');
  // Set aside: every ref of that person from that pack (both models, all
  // kinds), and the rows read even if they moved to someone else since.
  const asideOwner = db.prepare(`UPDATE face_pack_refs SET set_aside = ? WHERE +pack_id = ? AND person_id = ?
    AND (set_aside IS NULL OR set_aside = 'pending')`);
  const asideRow = db.prepare("UPDATE face_pack_refs SET set_aside = ? WHERE id = ? AND set_aside = 'pending'");
  // Pass: exactly the rows read, if still pending.
  const pass = db.prepare("UPDATE face_pack_refs SET set_aside = NULL WHERE id = ? AND set_aside = 'pending'");
  const activated = new Set(), affected = new Set(), asidePeople = new Set();
  const entries = [...verdict];
  for (let at = 0; at < entries.length; at += WRITE_CHUNK) {
    db.transaction(() => {
      const touched = [];
      for (const [k, v] of entries.slice(at, at + WRITE_CHUNK)) {
        const w = waiting.get(k);
        if (v) {
          if (hadActive.get(w.pack, w.pid)) { affected.add(w.pid); touched.push(w.pid); }
          let n = asideOwner.run(v, w.pack, w.pid).changes;
          for (const id of w.ids) n += asideRow.run(v, id).changes;
          res.setAside.fingerprints += n;
          res.setAside.people++;
          asidePeople.add(w.pid);
        } else {
          let n = 0;
          for (const id of w.ids) n += pass.run(id).changes;
          if (n) { activated.add(w.pid); touched.push(w.pid); }
        }
        res.verdicts++;
      }
      packRefs.addRescore(db, touched);   // survives a restart before the sorting job scores them
    })();
    if (clock.due()) yield;
  }
  res.activated = [...activated];
  res.affected = [...affected];
  res.setAsidePeople = [...asidePeople];
  res.pending = pendingCount(db, packId);
  return res;
}

/**
 * One pass, without slices (tests and scripts; the server uses checkPack /
 * settle). People past the budget stay pending.
 * @param {object} db
 * @param {{ packId?: number|null, budget?: number }} [opts]
 */
function checkPending(db, opts = {}) {
  const out = runSync(passSteps(db, opts, makeClock()));
  notify(out);
  return out;
}

/* ── Until done ────────────────────────────────────────────────────────── */

/** Passes until nothing checkable is left (or a pass decides nothing). */
function* untilDoneSteps(db, opts, clock, stats) {
  const total = emptyResult();
  const activated = new Set(), affected = new Set(), aside = new Set();
  for (let i = 0; i < MAX_PASSES; i++) {
    const out = yield* passSteps(db, opts, clock, stats);
    total.checked = total.checked || out.checked;
    out.activated.forEach(p => activated.add(p));
    out.affected.forEach(p => affected.add(p));
    out.setAsidePeople.forEach(p => aside.add(p));
    total.setAside.people += out.setAside.people;
    total.setAside.fingerprints += out.setAside.fingerprints;
    total.verdicts += out.verdicts;
    total.pending = out.pending;
    if (!out.checked || !out.verdicts || !out.pending) break;
    if (clock.due()) yield;
  }
  total.activated = [...activated];
  total.affected = [...affected];
  total.setAsidePeople = [...aside];
  return total;
}

/** People whose refs started or stopped taking part: the sorting job scores them again. */
function notify(out) {
  const ids = [...new Set([...out.activated, ...out.affected])];
  if (ids.length) packRefs.changed(ids);
}

/** Every pass for one pack (or all), without slices. */
function checkPackSync(db, opts = {}) {
  const out = runSync(untilDoneSteps(db, opts, makeClock(), null));
  notify(out);
  return out;
}

// One check at a time, in the order asked.
let queue = Promise.resolve();
let queued = 0;
let settling = null;   // the queued "all packs" check that has not started yet

function exclusive(fn) {
  queued++;
  const run = queue.then(fn);
  queue = run.catch(() => {}).then(() => { queued--; });
  return run;
}

/**
 * Every pass for one pack (or all), in slices, after any check already
 * queued. Never throws: a failure leaves the refs pending (checked later).
 * @param {object} db
 * @param {{ packId?: number|null, budget?: number, stats?: object }} [opts]
 *   stats: { slices, longestMs, twinTests, twinUncleared } are added to
 * @returns {Promise<object>} as checkPending, plus failed: true on an error
 */
function checkPack(db, { stats = null, ...opts } = {}) {
  return exclusive(async () => {
    const clock = makeClock({ sliced: true });
    try {
      const out = await runSliced(untilDoneSteps(db, opts, clock, stats), clock, stats);
      notify(out);
      return out;
    } catch (err) {
      console.warn(`[people pack] fingerprint check failed, kept for later: ${err && err.message}`);
      const out = emptyResult();
      out.failed = true;
      try { out.pending = pendingCount(db, opts.packId == null ? null : opts.packId); } catch { /* closed */ }
      return out;
    }
  });
}

/**
 * Check whatever waits and can be checked now (all packs), in slices. Asked
 * again while one such check is still queued: the same promise. Resolves
 * quickly when nothing waits.
 */
function settle(db) {
  try {
    if (!db.prepare("SELECT 1 FROM face_pack_refs WHERE set_aside = 'pending' LIMIT 1").get()) return Promise.resolve(null);
  } catch { return Promise.resolve(null); }
  if (settling) return settling;
  let started = false;
  const p = exclusive(async () => {
    started = true;
    if (settling === p) settling = null;
    const clock = makeClock({ sliced: true });
    try {
      const out = await runSliced(untilDoneSteps(db, {}, clock, null), clock, null);
      notify(out);
      return out;
    } catch (err) {
      console.warn(`[Faces] people pack fingerprint check failed: ${err && err.message}`);
      return null;
    }
  });
  if (!started) settling = p;
  return p;
}

/** Resolves when no check is queued or running (tests). */
async function idle() {
  while (queued) await queue;
}

module.exports = {
  checkPending, checkPackSync, checkPack, settle, idle,
  scanPeople, scanSteps, twinsOf, twinsSteps, makeClock, runSync, runSliced,
  HUB_NAMED_MAX, HUB_PEOPLE_FLOOR, HUB_GROUP_SHARE, TWIN_COS, TWIN_EXACT_MAX, TWIN_TEST_MAX, HUB_MAX_DOTS, SLICE_MS,
  _setSliceMsForTest(ms) { sliceMs = ms == null ? SLICE_MS : ms; },
};
