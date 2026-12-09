/**
 * The one import job: Open (find or pick a Stash library), Look (read,
 * match, plan: a summary for the screen), Add (apply with the user's
 * choices). One job at a time, polled by the page; nothing starts by itself.
 *
 * status():
 *   { id, state, phase, progress: { done, total }, file: { name, kind },
 *     look, result, error: { code, message } | null, startedAt, finishedAt }
 *   state  opening | looking | ready | adding | applying | done | canceled | failed
 *   phase  reading | matching | hashing | planning | adding | studios | files |
 *          quickNotes | groups | savedSearches | people | pictures
 *   added  { files, already, missing, unsupported, total, canceled } after
 *          "Add them to Vault" (addMissing), else null
 *   action what the job last started: look | add | apply | preview | takeout
 *          (a window that opens later shows a stopped look as its Look and a
 *          stopped Add as its result)
 * addMissing() adds the plan's not-in-Vault files that are on this computer
 * the way Add files does with "Add only" (no AI scan), then looks again on the
 * same open library; setMapping() places a Stash folder by hand and looks
 * again; look() looks again.
 * A job canceled while it looked has no plan (open again); canceled while it
 * added, it keeps its plan and Add can run again to finish.
 *
 * Take out (lib/stash/takeout.js) runs as the same one job (kind 'takeout'),
 * with no Stash file open: takeOutPreview(source) (state previewing, then
 * previewed) and takeOut(source) (state takingOut, then done, canceled or
 * failed). status().takeout = { source, name, preview, result }.
 * Phases: files | links | people | studios | collections | log.
 */

'use strict';

const crypto = require('crypto');
const { openSource, MESSAGES } = require('./source');
const { readStash } = require('./read');
const { matchLibrary, segs, fold } = require('./match');
const { buildPlan } = require('./plan');
const { applyPlan, emptyResult } = require('./apply');
const { makeTicker } = require('./slice');
const { lookablePath } = require('./paths');

function jobErr(code, message, status) {
  return Object.assign(new Error(message), { code, status });
}

// The page shows the running job instead (player-lib/stash-import.js siResume); these words are for anything else.
const BUSY = 'An import from Stash is already running, maybe in another window. Open Import from Stash in Settings to see it or stop it.';

let current = null;
// An open is on its way (closing the last library first): a second open
// waits its turn (STASH_BUSY) instead of making a job nobody can close.
let opening = false;
const MAX_HAND_MAPPINGS = 100;
let peopleHandler = null;
let hooks = {
  database: () => require('../database'),
  locked: () => { try { return require('../vault').isLocked(); } catch { return false; } },
  sliceMs: undefined,
  yieldFn: undefined,
  hashFile: undefined,
  coverWriter: undefined,
  tempRoot: undefined,
  importAdd: () => require('../import-add'),
  disk: undefined,
  addBatch: undefined,
};
const ADD_BATCH = 200;

function publicView(j) {
  if (!j) return null;
  return {
    id: j.id, kind: j.kind || 'import', state: j.state, phase: j.phase,
    action: j.action || null,
    takeout: j.takeout || null,
    progress: { ...j.progress },
    file: { name: j.file.name, kind: j.file.kind || null },
    look: j.plan ? j.plan.look : null,
    added: j.added || null,
    result: j.result,
    error: j.error,
    startedAt: j.startedAt, finishedAt: j.finishedAt,
  };
}

function status() { return publicView(current); }

const running = (j) => !!j && ['opening', 'looking', 'adding', 'applying', 'previewing', 'takingOut'].includes(j.state);

function ticker(j) {
  return makeTicker({
    sliceMs: hooks.sliceMs, yieldFn: hooks.yieldFn,
    cancelled: () => j.cancel || (hooks.locked() ? 'locked' : false),
  });
}

function fail(j, err) {
  if (err && err.code === 'STASH_CANCELED') {
    j.state = 'canceled';
    j.error = err.reason === 'locked'
      ? { code: 'VAULT_LOCKED', message: j.kind === 'takeout' ? 'Vault was locked, so taking out stopped.' : 'Vault was locked, so the import stopped.' }
      : null;
  } else {
    j.state = 'failed';
    const known = err && typeof err.code === 'string' && err.code.startsWith('STASH_');
    if (!known) console.error(`[stash import] ${err && err.stack ? err.stack : err}`);
    j.error = {
      code: known ? err.code : 'STASH_FAILED',
      message: known ? err.message : 'Something went wrong while importing from Stash. See the server log.',
    };
  }
  j.finishedAt = new Date().toISOString();
}

/**
 * A Stash newer than Vault knows is tried anyway (newer versions mostly only
 * add columns). When reading or looking at such a library then fails for a
 * reason that is not one of the plain STASH_ errors, the likely cause is a
 * change Vault does not know yet, so say that and not "something went wrong".
 * Every read of the Stash file happens here, before anything is written.
 */
function tooNew(j, err) {
  const known = err && typeof err.code === 'string' && err.code.startsWith('STASH_');
  if (known || !(j.source && j.source.newer)) return err;
  console.error(`[stash import] newer Stash (schema ${j.source.version}): ${err && err.stack ? err.stack : err}`);
  return Object.assign(new Error(MESSAGES.STASH_TOO_NEW), { code: 'STASH_TOO_NEW' });
}

/**
 * Open a Stash library and look at it (runs in the background; poll status()).
 * @param {{ file: string, blobsPath?: string|null, trustedPaths?: string[] }} where
 *   trustedPaths: the library paths of the user's own Stash config (the Stash
 *   found through the home folder, never a picked file): their servers may be
 *   looked on (plan.js)
 */
async function open({ file, blobsPath = null, trustedPaths = [] }) {
  if (running(current) || opening) throw jobErr('STASH_BUSY', BUSY, 409);
  opening = true;
  try {
    if (current) await close();
  } finally {
    opening = false;
  }
  // No await from here to `current = j`: nothing can come in between.
  const j = {
    id: crypto.randomBytes(8).toString('hex'),
    state: 'opening', phase: 'reading', progress: { done: 0, total: 0 },
    file: { name: require('path').basename(file), kind: null },
    plan: null, result: null, error: null, cancel: false,
    startedAt: new Date().toISOString(), finishedAt: null,
    source: null, stash: null, task: null, handMappings: [], added: null,
    trustedPaths: Array.isArray(trustedPaths) ? trustedPaths.filter((p) => typeof p === 'string') : [],
    action: 'look',
  };
  current = j;
  j.task = (async () => {
    const tick = ticker(j);
    try {
      j.source = await openSource(file, { blobsPath, tempRoot: hooks.tempRoot });
      j.file.kind = j.source.kind;
      await tick(true);
      j.state = 'looking';
      j.stash = await readStash(j.source.db, { tick, progress: () => {} });
      await runLook(j, tick);
    } catch (err) {
      j.plan = null;
      fail(j, tooNew(j, err));
    }
  })();
  return status();
}

/** Match and plan again on the open library (its Stash data is already read). */
async function runLook(j, tick) {
  j.state = 'looking';
  j.phase = 'matching';
  j.progress = { done: 0, total: 0 };
  const db = hooks.database().get();
  const match = await matchLibrary({
    stash: j.stash, db, tick, handMappings: j.handMappings, ...(hooks.hashFile ? { hashFile: hooks.hashFile } : {}),
    progress: ({ phase, done, total }) => { j.phase = phase; j.progress = { done, total }; },
  });
  j.phase = 'planning';
  j.progress = { done: 0, total: 0 };
  j.plan = await buildPlan({
    stash: j.stash, match, db: hooks.database().get(), source: j.source, tick, trustedPaths: j.trustedPaths,
    ...(hooks.disk ? { disk: hooks.disk } : {}),
  });
  j.state = 'ready';
  j.finishedAt = new Date().toISOString();
}

function needOpen(j) {
  if (!j) throw jobErr('STASH_NO_JOB', 'Open a Stash library first.', 409);
  if (running(j)) throw jobErr('STASH_BUSY', BUSY, 409);
  if (!j.stash || !j.source) throw jobErr('STASH_NO_PLAN', 'Open the Stash library again first.', 409);
}

/** Start a look again in the background; a failure keeps the last plan (the page shows it). */
function relook(j, before = null) {
  j.action = before ? 'add' : 'look';
  j.cancel = false;
  j.error = null;
  j.finishedAt = null;
  j.task = (async () => {
    const tick = ticker(j);
    const old = j.plan;
    try {
      if (before) await before(tick);
      await runLook(j, tick);
    } catch (err) {
      fail(j, err);
      if (!j.plan) j.plan = old;
    }
  })();
  return status();
}

/** Look again (after files were added some other way). */
function look() {
  const j = current;
  needOpen(j);
  j.state = 'looking';
  return relook(j);
}

/**
 * Place a Stash folder by hand: `from` (Stash's spelling, a folder some
 * Stash file is under) is `to` on this computer, or forget it (to null).
 * The route checks `to` is a real folder. Then look again.
 */
function setMapping(from, to) {
  const j = checkMapping(from);
  const key = segs(from).map(fold).join('/');
  j.handMappings = (j.handMappings || []).filter((m) => segs(m.from).map(fold).join('/') !== key);
  if (to && j.handMappings.length >= MAX_HAND_MAPPINGS) throw jobErr('STASH_TOO_MANY_FOLDERS', 'That is as many folders as Vault places by hand. Forget one first.', 400);
  if (to) j.handMappings.push({ from, to });
  j.state = 'looking';
  return relook(j);
}

/**
 * The checks setMapping makes before it changes anything: a library is open
 * and idle, and some Stash file is under `from`. The route runs them before
 * it looks at the folder the user gave. -> the job.
 */
function checkMapping(from) {
  const j = current;
  needOpen(j);
  const fromSegs = segs(from).map(fold);
  let under = false;
  for (const f of j.stash.files.values()) {
    const ps = segs(f.path).map(fold);
    if (ps.length > fromSegs.length && fromSegs.every((s, k) => ps[k] === s)) { under = true; break; }
  }
  if (!under) throw jobErr('STASH_BAD_FOLDER', 'No file in this Stash library is in that folder.', 400);
  return j;
}

/**
 * "Add them to Vault": the files of the items not in Vault yet that are on
 * this computer (plan.addPaths), added in batches like Add files with "Add
 * only" (no AI scan). Media info and thumbnails follow as for any Add. Face
 * search of new imports follows only when the user asked for it
 * (faces: true, the page's "Also look for faces in these files"); by default
 * nothing else starts. Then look again, so they are matched.
 * @param {{ faces?: boolean }} opts
 */
function addMissing({ faces = false } = {}) {
  const j = current;
  needOpen(j);
  if (!j.plan) throw jobErr('STASH_NO_PLAN', 'Open the Stash library again first.', 409);
  // Checked again here with the servers the Look allowed (plan.js): only plain
  // paths reach the import, its stat and its media info and thumbnails.
  const hosts = new Set(j.plan.hosts || []);
  const paths = (j.plan.addPaths || []).filter((p) => lookablePath(p, { hosts }));
  if (!paths.length) throw jobErr('STASH_NOTHING_TO_ADD', 'There are no files to add from this computer.', 409);
  j.state = 'adding';
  j.phase = 'adding';
  j.progress = { done: 0, total: paths.length };
  const added = { files: 0, already: 0, missing: 0, unsupported: 0, total: paths.length, canceled: false };
  j.added = added;
  const newRows = [];
  return relook(j, async (tick) => {
    const ia = hooks.importAdd();
    try {
      const batch = hooks.addBatch || ADD_BATCH;
      for (let i = 0; i < paths.length; i += batch) {
        await tick(true);
        const r = ia.addPaths(paths.slice(i, i + batch), { analyse: false, followUp: faces === true });
        added.files += r.added.length;
        added.already += r.skipped.existing;
        added.missing += r.skipped.missing;
        added.unsupported += r.skipped.unsupported;
        for (const a of r.added) newRows.push(a);
        j.progress = { done: Math.min(i + batch, paths.length), total: paths.length };
      }
    } catch (err) {
      if (err && err.code === 'STASH_CANCELED') added.canceled = true;
      throw err;
    } finally {
      // Media info and thumbnails for what was added, in the background, as the add-paths route does.
      if (newRows.length) {
        setImmediate(() => {
          Promise.resolve(ia.probeAndThumb(newRows, { isLocked: hooks.locked, requireProbe: true })).catch(() => {});
        });
      }
    }
  });
}

/** Add, with the user's choices ({ kind: false } switches a kind off). */
function apply(options = {}) {
  const j = current;
  if (!j) throw jobErr('STASH_NO_JOB', 'Open a Stash library first.', 409);
  if (running(j)) throw jobErr('STASH_BUSY', BUSY, 409);
  if (!j.plan) throw jobErr('STASH_NO_PLAN', 'Open the Stash library again first.', 409);
  j.state = 'applying';
  j.action = 'apply';
  j.phase = 'studios';
  j.progress = { done: 0, total: 0 };
  j.cancel = false;
  j.error = null;
  j.result = emptyResult();
  j.finishedAt = null;
  j.task = (async () => {
    try {
      await applyPlan({
        plan: j.plan, stash: j.stash, source: j.source, options, tick: ticker(j),
        progress: ({ phase, done, total }) => { j.phase = phase; j.progress = { done, total }; },
        people: peopleHandler, coverWriter: hooks.coverWriter, result: j.result,
      });
      j.state = 'done';
      j.finishedAt = new Date().toISOString();
    } catch (err) {
      fail(j, err);
    }
  })();
  return status();
}

function cancel() {
  if (current && running(current)) current.cancel = 'canceled';
  return status();
}

/** Stop, wait for the run to settle, close the Stash library (and its temp folder). */
async function close() {
  const j = current;
  if (!j) return;
  if (running(j)) j.cancel = 'canceled';
  try { await j.task; } catch { /* settled */ }
  if (current === j) current = null;
  if (j.source) j.source.close();
  j.source = null;
  j.stash = null;
  j.plan = null;
}

/* ── Take out ─────────────────────────────────────────────────────────── */

async function takeOutJob(source, dryRun) {
  const takeout = require('./takeout');
  if (running(current) || opening) throw jobErr('STASH_BUSY', BUSY, 409);
  if (hooks.locked()) throw jobErr('VAULT_LOCKED', 'Vault is locked. Unlock it first.', 423);
  const db = hooks.database().get();
  const imp = takeout.SOURCE_RE.test(String(source || '')) ? takeout.listImports(db).find((i) => i.source === source) : null;
  if (!imp) throw jobErr('STASH_NO_IMPORT', 'Vault has nothing from that Stash library.', 404);
  opening = true;
  try {
    if (current) await close();
  } finally {
    opening = false;
  }
  const j = {
    id: crypto.randomBytes(8).toString('hex'), kind: 'takeout', action: dryRun ? 'preview' : 'takeout',
    state: dryRun ? 'previewing' : 'takingOut', phase: 'files', progress: { done: 0, total: 0 },
    file: { name: imp.name || '', kind: null },
    plan: null, result: null, error: null, cancel: false,
    startedAt: new Date().toISOString(), finishedAt: null,
    source: null, stash: null, task: null, handMappings: [], added: null,
    takeout: { source, name: imp.name || null, preview: null, result: dryRun ? null : takeout.emptySummary() },
  };
  current = j;
  j.task = (async () => {
    try {
      const out = await takeout.takeOut(hooks.database().get(), source, {
        dryRun, tick: ticker(j), out: dryRun ? takeout.emptySummary() : j.takeout.result,
        progress: ({ phase, done, total }) => { j.phase = phase; j.progress = { done, total }; },
      });
      if (dryRun) { j.takeout.preview = out; j.state = 'previewed'; } else j.state = 'done';
      j.finishedAt = new Date().toISOString();
    } catch (err) {
      fail(j, err);
    }
  })();
  return status();
}

/** What a take-out of this Stash import would remove and keep (writes nothing). */
function takeOutPreview(source) { return takeOutJob(source, true); }
/** Take this Stash import back out (see lib/stash/takeout.js for the rules). */
function takeOut(source) { return takeOutJob(source, false); }

/** The vault locked: drop everything (the run notices the lock at its next tick). */
function onLocked() {
  if (current && running(current)) current.cancel = 'locked';
  return close();
}

/**
 * PEOPLE SEAM. The module that writes people plugs in here:
 *   setPeopleHandler(async (ctx) => summary)
 * It is called during Add (after files, collections and saved searches)
 * when the people option is on; its return value is the result's `people`.
 * See lib/stash/apply.js for ctx.
 */
function setPeopleHandler(fn) { peopleHandler = fn || null; }

/** The plan of the open job (tests, and the people module's own checks). */
function currentPlan() { return current ? current.plan : null; }
function waitForTest() { return current && current.task ? current.task : Promise.resolve(); }

module.exports = {
  open, apply, cancel, close, onLocked, status, setPeopleHandler, currentPlan, look, setMapping, checkMapping, addMissing,
  takeOutPreview, takeOut,
  _setForTest(o = {}) { hooks = { ...hooks, ...o }; },
  _waitForTest: waitForTest,
};
