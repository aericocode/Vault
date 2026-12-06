/**
 * "Check fingerprints": the user's own step that makes imported face
 * fingerprints usable (owner, 2026-12-05: "import the structure and
 * relations right away and have the fingerprinting be separate").
 *
 * Adding a pack only stores its fingerprints as 'pending' (never compared,
 * lib/peoplepack/import.js). Nothing checks them by itself: not the import,
 * not Take out, not the sorting job, not "Might also be", not a restart.
 * This step runs the hub check (hub-check.js untilDoneSteps) in its slices of
 * about 30 ms, then tells the sorting job which people now take part, so it
 * makes the "Same person?" questions (face_meta pack_rescore is written in
 * the same transactions as the verdicts, so a restart in between loses
 * nothing).
 *
 *   start()   begins, or carries on after a pause by the user. Refused with
 *             a plain message (409) when it cannot do anything: nothing
 *             waits, face search is off, no face model is ready, a face
 *             model switch is under way, or every waiting fingerprint is
 *             for the other face model.
 *   pause()   holds it between two slices; start() carries on.
 *   cancel()  stops it. Verdicts written so far stay; the rest wait.
 *             Face search switched off part way stops it the same way, and
 *             status() then gives the FACES_OFF sentence start() refuses with.
 *   status()  waiting counts, running, paused (and why), done / total
 *             ((pack, person) pairs), set aside so far, and the last run.
 *
 * Resumable: its state is the data (refs still 'pending'), so a stop, a
 * lock or a restart leaves "waiting, not running", and starting again takes
 * what is left. It never starts again by itself.
 *
 * Polite: between slices it steps aside while something plays
 * (lib/playback-hold.js, the signal AI scan's Auto mode waits on; the Stage
 * reports there), and carries on a few seconds after playback stops. Locking
 * the vault stops it (faces service onVaultLocked calls onLocked).
 *
 * "Name sure matches" (lib/faces/pack-auto.js): once the hub check has run
 * to the end, the same run (same slices, pause, playback hold, lock and
 * cancel) merges untouched unnamed people into pack people of packs with
 * the setting on (pack-auto mergeSteps; status phase 'naming'). This is the
 * only place that happens: never at import, never by itself. last.named
 * says how many faces in how many people; last.named.capped / .sameFile /
 * .different how many unnamed people were left as questions by the cap, the
 * within-file rule, or because the ones matching one pack person did not
 * look like one person.
 */

const { performance } = require('perf_hooks');
const database = require('../database');
const packRefs = require('../faces/pack-refs');
const packAuto = require('../faces/pack-auto');
const hub = require('./hub-check');
const hold = require('../playback-hold');

const MODEL_LABEL = Object.freeze({ 'adaface-ir50-webface4m': 'Standard', 'adaface-ir101-webface12m': 'Best' });

const MESSAGES = Object.freeze({
  NOTHING_WAITING: 'There are no face fingerprints waiting to be checked.',
  FACES_OFF: 'Face search is off, so Vault cannot compare the fingerprints. Turn on face search in Faces, then check them.',
  NO_MODEL: 'Face search has no face model ready yet. Check the fingerprints once the face model is downloaded.',
  OLD_MODEL: 'Your face model cannot compare fingerprints. They need the Standard or Best face model.',
  SWITCHING: 'Vault is moving your faces to another face model. Check the fingerprints when that is done.',
  USER_PAUSED: 'Paused. Nothing is checked until you carry on.',
  NAMING: 'Naming the sure matches among your unnamed people.',
});

function httpError(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

let job = null;    // the run in progress (paused included), or null
let last = null;   // { finished, stopped, setAside, activated, at } of the last run since Vault started
let gen = 0;
let budget = null;  // tests: comparisons per pass (hub-check HUB_MAX_DOTS otherwise)
let lockedFn = () => { try { return require('../vault').isLocked(); } catch { return false; } };
const turn = () => new Promise(resolve => setImmediate(resolve));

/** Pending refs: all of them, and those in the pack model the library uses now. */
function waitingCounts(db, packModel) {
  const all = db.prepare("SELECT COUNT(*) AS n FROM face_pack_refs WHERE set_aside = 'pending'").get().n;
  const here = packModel
    ? db.prepare("SELECT COUNT(*) AS n FROM face_pack_refs WHERE set_aside = 'pending' AND model = ?").get(packModel).n
    : 0;
  return { all, here };
}

/** (pack, person) pairs waiting in this model: the progress total. */
function pairsWaiting(db, packModel) {
  return db.prepare(`SELECT COUNT(*) AS n FROM (SELECT DISTINCT pack_id, person_id FROM face_pack_refs
    WHERE set_aside = 'pending' AND model = ?)`).get(packModel).n;
}

/** Why a check cannot do anything now: { code, message }, or null. */
function refusal(db = database.get()) {
  const state = packRefs.faceState();
  const packModel = state.model ? packRefs.packModelOf(state.model) : null;
  const w = waitingCounts(db, packModel);
  if (!w.all) return { code: 'NOTHING_WAITING', message: MESSAGES.NOTHING_WAITING };
  if (!state.on) return { code: 'FACES_OFF', message: MESSAGES.FACES_OFF };
  if (!state.model) return { code: 'NO_MODEL', message: MESSAGES.NO_MODEL };
  if (!packModel) return { code: 'OLD_MODEL', message: MESSAGES.OLD_MODEL };
  if (hub.switchRunning(db)) return { code: 'SWITCHING', message: MESSAGES.SWITCHING };
  if (!w.here) {
    const other = db.prepare("SELECT model FROM face_pack_refs WHERE set_aside = 'pending' LIMIT 1").get();
    const theirs = MODEL_LABEL[other && other.model] || 'other';
    const mine = MODEL_LABEL[packModel] || 'current';
    return {
      code: 'OTHER_MODEL',
      message: `The waiting fingerprints are for the ${theirs} face model, and your library uses ${mine}. They can be checked after a switch to that model.`,
    };
  }
  return null;
}

/** Unanswered questions that involve someone whose fingerprints take part (cheap; the page's hint). */
function packQuestions(db) {
  return db.prepare(`SELECT COUNT(*) AS n FROM face_person_suggestions s
    WHERE NOT EXISTS (SELECT 1 FROM face_pair_decisions d WHERE d.a = s.a AND d.b = s.b)
      AND (s.a IN (SELECT person_id FROM face_pack_refs WHERE set_aside IS NULL)
        OR s.b IN (SELECT person_id FROM face_pack_refs WHERE set_aside IS NULL))`).get().n;
}

/**
 * GET /api/peoplepacks/fingerprints/check
 * @returns {{ waiting: number, waitingHere: number, running: boolean,
 *   paused: null|'you'|'stage'|'playing', message: string|null,
 *   done: number, total: number, setAside: { people, fingerprints },
 *   last: { finished, stopped, setAside, activated, named: { faces, people, capped, sameFile, different, left },
 *     slices, longestMs, at }|null,
 *   questions: number, canStart: boolean, refusal: { code, message }|null }}
 *   waiting: every pending ref; waitingHere: those in the library's model;
 *   done / total: (pack, person) pairs decided / to decide in this run;
 *   setAside: this run so far (or the last run's when none runs);
 *   questions: open "Same person?" questions that involve people whose
 *   fingerprints take part
 */
function status() {
  const db = database.get();
  const state = packRefs.faceState();
  const packModel = state.model ? packRefs.packModelOf(state.model) : null;
  const w = waitingCounts(db, packModel);
  const r = job ? null : refusal(db);
  const paused = job ? (job.userPaused ? 'you' : job.paused || null) : null;
  // Stopped part way because face search went off: the same sentence start() refuses with.
  const offLine = !job && last && last.stopped === 'faces-off' && r && r.code === 'FACES_OFF' ? r.message : null;
  const s = job ? job.stats : null;
  const naming = !!(job && s.phase === 'naming');
  return {
    waiting: w.all,
    waitingHere: w.here,
    running: !!job,
    paused,
    message: paused === 'you' ? MESSAGES.USER_PAUSED : (hold.messageFor(paused) || offLine || (naming ? MESSAGES.NAMING : null)),
    done: job ? Math.min(s.verdicts || 0, job.total) : 0,
    total: job ? job.total : 0,
    setAside: job ? { people: s.asidePeople || 0, fingerprints: s.asideFingerprints || 0 }
      : (last ? { ...last.setAside } : { people: 0, fingerprints: 0 }),
    last: last ? { ...last, setAside: { ...last.setAside } } : null,
    questions: packQuestions(db),
    canStart: !!job ? job.userPaused : !r,
    refusal: r,
  };
}

/** Tell the sorting job about people marked for scoring (a stop part way). */
function tellMarked(db) {
  try {
    const mark = packRefs.rescoreMark(db);
    if (mark && mark.ids.length) packRefs.changed(mark.ids);
  } catch { /* closed */ }
}

/** The whole run: the hub check to the end, then the sure matches named (see the header). */
function* runSteps(db, opts, clock, stats) {
  const out = yield* hub.untilDoneSteps(db, opts, clock, stats);
  stats.phase = 'naming';
  out.named = yield* packAuto.mergeSteps(db, clock, stats);
  return out;
}

/** People the sorting job should look at after a run: refs that changed, people who took faces. */
function tellAll(out) {
  hub.notify(out);
  const n = out.named;
  if (n && (n.persons.length || n.auto.length)) packRefs.changed([...n.persons, ...n.auto]);
}

/** The check's own words about what it named (the page builds its line from these). */
function namedOf(n, stats) {
  if (n) return { faces: n.faces, people: n.people, capped: n.capped, sameFile: n.sameFile, different: n.different, left: n.left };
  return { faces: (stats && stats.namedFaces) || 0, people: (stats && stats.namedPeople) || 0, capped: 0, sameFile: 0, different: 0, left: 0 };
}

async function drive(state) {
  const db = database.get();
  const clock = hub.makeClock({ sliced: true });
  const steps = runSteps(db, budget != null ? { budget } : {}, clock, state.stats);
  // Face search switched off part way: stop between slices, the rest waits (status says why, as start() would).
  const stopped = () => !!state.stop || state.gen !== gen || (lockedFn() && (state.stop = 'locked'))
    || (!packRefs.faceState().on && (state.stop = 'faces-off'));
  let out = null;
  try {
    for (;;) {
      if (!(await hold.wait(state, stopped, { extra: () => state.userPaused }))) break;
      clock.start();
      const t = performance.now();
      const r = steps.next();
      const d = performance.now() - t;
      state.slices++;
      if (d > state.longestMs) state.longestMs = d;
      if (r.done) { out = r.value; break; }
      await turn();
    }
  } catch (err) {
    console.warn(`[people pack] fingerprint check failed, the rest waits: ${err && err.message}`);
    state.stop = state.stop || 'failed';
  } finally {
    try { steps.return(); } catch { /* done */ }
  }
  const s = state.stats;
  last = {
    finished: !!out,
    stopped: out ? null : (state.stop || 'canceled'),
    setAside: out ? { people: out.setAside.people, fingerprints: out.setAside.fingerprints }
      : { people: s.asidePeople || 0, fingerprints: s.asideFingerprints || 0 },
    activated: out ? out.activated.length : null,
    named: namedOf(out && out.named, s),
    slices: state.slices, longestMs: Math.round(state.longestMs * 10) / 10,
    at: new Date().toISOString(),
  };
  if (out) tellAll(out);                          // the sorting job makes the questions
  else if (state.stop !== 'locked') tellMarked(db);
  if (job === state) job = null;
}

/**
 * POST /api/peoplepacks/fingerprints/check: start, or carry on after a
 * pause. Throws 409 { code, message } when it cannot do anything.
 */
function start() {
  if (job) {
    if (job.userPaused) {
      job.userPaused = false;
      if (job.wake) job.wake();
    }
    return status();
  }
  const db = database.get();
  const r = refusal(db);
  if (r) throw httpError(409, r.code, r.message);
  const packModel = packRefs.packModelOf(packRefs.faceState().model);
  const state = {
    gen: ++gen, stop: null, userPaused: false, paused: null, wake: null,
    total: pairsWaiting(db, packModel), stats: {}, startedAt: Date.now(), slices: 0, longestMs: 0,
  };
  job = state;
  state.promise = drive(state);
  return status();
}

/** POST /api/peoplepacks/fingerprints/check/pause */
function pause() {
  if (job) job.userPaused = true;
  return status();
}

/** POST /api/peoplepacks/fingerprints/check/cancel */
function cancel() {
  if (job) {
    job.stop = 'canceled';
    if (job.wake) job.wake();
  }
  return status();
}

/** The vault locked: stop at once (nothing more is written). */
function onLocked() {
  if (!job) return;
  job.stop = 'locked';
  gen++;
  if (job.wake) job.wake();
}

/** Resolves when no run is going (tests). */
async function settled() {
  while (job) await job.promise;
}

/**
 * The same check straight through, for tests and scripts: every pass for
 * one pack (or all), then the sorting job is told.
 */
function checkNow(opts = {}) {
  const db = database.get();
  const out = hub.runSync(runSteps(db, opts, hub.makeClock(), {}));
  tellAll(out);
  return out;
}

module.exports = {
  start, pause, cancel, status, onLocked, settled, checkNow, refusal, MESSAGES,
  _setLockedForTest(fn) { lockedFn = fn || (() => { try { return require('../vault').isLocked(); } catch { return false; } }); },
  _running: () => job,
  _setBudgetForTest(n) { budget = n == null ? null : n; },
};
