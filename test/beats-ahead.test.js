/**
 * Beats on the server, the look-ahead lane (lib/beats/service.js ahead()):
 * the next files on Stage analysed in the background. A file asked for now
 * (ensure) goes before every look-ahead file not started and never waits for
 * one running; a running look-ahead file asked for now keeps its progress; a
 * new list forgets what it leaves out; a lock stops it all; a look-ahead
 * failure is no error and does not stop a later ensure(); never two jobs for
 * one file. Throwaway library; the decode is a stub (as beats-service.test.js).
 */

require('./helpers/no-real-lm');   // never the user's own LM Studio
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-beats-ahead-'));
process.env.VAULT_DB = path.join(tmp, 'library.db');
process.env.VAULT_SETTINGS_FILE = path.join(tmp, 'settings.json');
process.env.VAULT_THUMBS = path.join(tmp, 'thumbs');
process.env.VAULT_TEMP = path.join(tmp, 'temp');
process.env.VAULT_TEMP_AUDIO = path.join(tmp, 'temp_audio');
process.env.VAULT_SECURE_ASSETS = path.join(tmp, 'secure_assets.db');
process.env.VAULT_OFFLINE = '1';
delete process.env.VAULT_DB_PASSWORD;
delete process.env.VAULT_SUBS;

const db = require('../lib/database');
const secureAssets = require('../lib/secure-assets');
const vault = require('../lib/vault');
const BD = require('../player-lib/beat-detect.js');
const beats = require('../lib/beats/service');
const S = require('./helpers/beat-signals');

/* ── A decode stub the test drives: each call waits until finished. ─────── */
const calls = [];
function fakeAnalyse(filePath, { signal, onProgress }) {
  return new Promise((resolve, reject) => {
    const c = { filePath, signal, onProgress, finish: (r) => resolve(r), fail: (e) => reject(e) };
    calls.push(c);
    signal.addEventListener('abort', () => { c.aborted = true; reject(Object.assign(new Error('cancelled'), { code: 'ABORTED' })); });
  });
}
const curveOf = (samples) => { const c = BD.createEnergy(); c.push(samples); return c.values().slice(); };
const CLICK = curveOf(S.clickTrack(120, 30));
const result = () => ({ noAudio: false, energy: CLICK, durationSec: 30, sampleRate: 22050, offsetSamples: 0 });
const callFor = (id) => calls.find(c => c.filePath === path.join(tmp, `${id}`));
const callsFor = (id) => calls.filter(c => c.filePath === path.join(tmp, `${id}`));

async function until(fn, ms = 3000) {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise(r => setImmediate(r));
  }
}
const settle = () => new Promise(r => setTimeout(r, 20));

let n = 0;
/** A library row whose file name is its id (so a decode call tells which file it is for). */
function addMedia(type = 'video', exists = true) {
  const tmpName = `pending-${++n}`;
  const id = Number(db.get().prepare('INSERT INTO media (filepath, filename, media_type, duration_seconds) VALUES (?, ?, ?, 30)')
    .run(path.join(tmp, tmpName), tmpName, type).lastInsertRowid);
  const fp = path.join(tmp, `${id}`);
  db.get().prepare('UPDATE media SET filepath = ?, filename = ? WHERE id = ?').run(fp, `${id}`, id);
  if (exists) fs.writeFileSync(fp, 'x');
  return id;
}

const realDbGet = db.get;
function lockLike() {
  vault._locked = true;
  vault._notify('locking');
  db.close();
  db.get = () => { const e = new Error('database is locked'); e.code = 'DB_ENCRYPTED'; throw e; };
  vault._notify('locked');
}
function unlockLike() {
  db.get = realDbGet;
  db.init();
  vault._locked = false;
  vault._notify('unlocked');
}

/** Each test starts with nothing running, nothing wanted. */
async function idle() {
  beats.ahead([]);
  for (const c of calls) if (!c.done) { c.done = true; c.fail(Object.assign(new Error('cancelled'), { code: 'ABORTED' })); }
  await until(() => { const s = beats._state(); return s.active == null && s.bgActive == null; });
  calls.length = 0;
}

test.before(() => {
  db.init();
  beats.configure({ isLocked: () => vault.isLocked(), rowFor: (id) => db.getById(id), analyse: fakeAnalyse });
});

test.after(() => {
  vault._locked = false;
  db.get = realDbGet;
  try { secureAssets.close(); } catch {}
  try { db.close(); } catch {}
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('the look-ahead runs in play order, one at a time, and is stored like any other', async () => {
  await idle();
  const a = addMedia(), b = addMedia('audio'), c = addMedia();
  beats.ahead([a, b, c]);
  await until(() => calls.length === 1);
  assert.ok(callFor(a), 'the first one first');
  assert.strictEqual(beats.info(a).status, 'running');
  assert.strictEqual(beats.info(b).status, 'none', 'a file waiting in the look-ahead is not queued for anyone');
  await settle();
  assert.strictEqual(calls.length, 1, 'one look-ahead file at a time');
  callFor(a).finish(result());
  await until(() => calls.length === 2);
  assert.strictEqual(beats.info(a).status, 'ready');
  assert.ok(callFor(b), 'then the next');
  callFor(b).finish(result());
  await until(() => calls.length === 3);
  callFor(c).finish(result());
  await until(() => beats.info(c).status === 'ready');
  assert.deepStrictEqual(beats._state().ahead, []);
});

test('priority: ensure() goes before every look-ahead file not started, and never waits for one running (they run side by side)', async () => {
  await idle();
  const a = addMedia(), b = addMedia(), now1 = addMedia(), now2 = addMedia();
  beats.ahead([a, b]);
  await until(() => calls.length === 1);
  callFor(a).onProgress(30);
  // The file on Stage now: starts at once beside the look-ahead one.
  assert.strictEqual(beats.ensure(now1).status, 'running', 'not queued behind the look-ahead');
  assert.strictEqual(calls.length, 2);
  assert.ok(!callFor(a).aborted, 'the look-ahead work is kept');
  assert.deepStrictEqual(beats.info(a), { status: 'running', progress: 30 });
  // The look-ahead one ends: the next look-ahead file waits while the foreground runs.
  callFor(a).finish(result());
  await until(() => beats.info(a).status === 'ready');
  await settle();
  assert.ok(!callFor(b), 'nothing new in the background while a file asked for now is analysed');
  // Another foreground file queued behind the first: still before b.
  assert.strictEqual(beats.ensure(now2).status, 'queued');
  callFor(now1).finish(result());
  await until(() => !!callFor(now2));
  await settle();
  assert.ok(!callFor(b), 'the foreground queue first');
  callFor(now2).finish(result());
  await until(() => !!callFor(b));
  callFor(b).finish(result());
  await until(() => beats.info(b).status === 'ready');
});

test('promotion: the look-ahead file comes on Stage while it runs: the same job, its progress kept, no second decode', async () => {
  await idle();
  const a = addMedia();
  beats.ahead([a]);
  await until(() => calls.length === 1);
  callFor(a).onProgress(61.4);
  assert.deepStrictEqual(beats.ensure(a), { status: 'running', progress: 61 });
  assert.deepStrictEqual(beats.info(a), { status: 'running', progress: 61 });
  beats.ahead([]);                                       // a new list without it: it is the foreground's now
  await settle();
  assert.strictEqual(calls.length, 1, 'no second job');
  assert.ok(!callFor(a).aborted);
  // Taken over, a failure is the file's own error again (the Stage bar shows it).
  callFor(a).fail(Object.assign(new Error('Invalid data found when processing input'), { code: 'DECODE' }));
  await until(() => beats.info(a).status === 'error');
  assert.strictEqual(beats.info(a).error, 'Invalid data found when processing input');

  // A promoted job that finishes is ready as usual.
  const b = addMedia();
  beats.ahead([b]);
  await until(() => !!callFor(b));
  callFor(b).onProgress(10);
  beats.ensure(b);
  callFor(b).finish(result());
  await until(() => beats.info(b).status === 'ready');
});

test('a new list forgets the files it leaves out that have not started; a running one no longer listed finishes', async () => {
  await idle();
  const a = addMedia(), b = addMedia(), c = addMedia(), d = addMedia();
  beats.ahead([a, b, c]);
  await until(() => calls.length === 1);
  beats.ahead([d]);
  assert.deepStrictEqual(beats._state().ahead, [d]);
  assert.ok(!callFor(a).aborted, 'the running one is not thrown away');
  callFor(a).finish(result());
  await until(() => calls.length === 2);
  assert.strictEqual(beats.info(a).status, 'ready', 'its curve is kept');
  assert.ok(callFor(d), 'the new list next');
  callFor(d).finish(result());
  await until(() => beats.info(d).status === 'ready');
  await settle();
  assert.strictEqual(calls.length, 2, 'b and c were forgotten');
  assert.strictEqual(beats.info(b).status, 'none');
  assert.strictEqual(beats.info(c).status, 'none');
});

test('no duplicates: a file listed twice, a file already asked for, a stored file, the same file as current and next', async () => {
  await idle();
  const a = addMedia(), b = addMedia();
  beats.ensure(a);
  await until(() => calls.length === 1);
  beats.ahead([a, a, b, b]);
  await settle();
  assert.strictEqual(callsFor(a).length, 1, 'asked for now: not looked ahead at too');
  assert.strictEqual(callsFor(b).length, 0, 'and nothing beside a running foreground job');
  callFor(a).finish(result());
  await until(() => !!callFor(b));
  callFor(b).finish(result());
  await until(() => beats.info(b).status === 'ready');
  // Repeat one: the stored file on the list again is nothing to do.
  beats.ahead([a, b]);
  await settle();
  assert.strictEqual(calls.length, 2);
  // ensure() while the same file runs in the background: still one decode.
  const c = addMedia();
  beats.ahead([c]);
  await until(() => !!callFor(c));
  beats.ensure(c);
  beats.ahead([c]);
  beats.ensure(c);
  await settle();
  assert.strictEqual(callsFor(c).length, 1);
  callFor(c).finish(result());
  await until(() => beats.info(c).status === 'ready');
});

test('refused silently, like ensure(): pictures, ids not in the library, bad ids, and nothing at all while locked', async () => {
  await idle();
  const pic = addMedia('image');
  const v = addMedia();
  beats.ahead([pic, 999999, 0, -1, 1.5, '7']);
  await settle();
  assert.strictEqual(calls.length, 0);
  assert.deepStrictEqual(beats.info(pic), { status: 'none', progress: 0 });
  lockLike();
  try {
    beats.ahead([v]);
    await settle();
    assert.strictEqual(calls.length, 0, 'nothing analysed while locked');
    assert.deepStrictEqual(beats._state().ahead, []);
  } finally { unlockLike(); }
  await settle();
  assert.strictEqual(calls.length, 0, 'a list given while locked is not kept for later');
});

test('a lock stops the look-ahead job (its ffmpeg killed) and drops the list; nothing is stored', async () => {
  await idle();
  const a = addMedia(), b = addMedia();
  beats.ahead([a, b]);
  await until(() => calls.length === 1);
  callFor(a).onProgress(50);
  lockLike();
  assert.ok(callFor(a).aborted, 'ffmpeg stopped at the lock');
  callFor(a).finish(result());          // a result landing just after the lock is ignored
  await settle();
  assert.strictEqual(calls.length, 1, 'the next file did not start');
  assert.deepStrictEqual(beats._state().ahead, []);
  unlockLike();
  await settle();
  assert.strictEqual(calls.length, 1, 'nor after unlocking: the list is given again by whoever wants it');
  assert.deepStrictEqual(beats.info(a), { status: 'none', progress: 0 });
  assert.strictEqual(beats.ensure(a).status, 'running', 'made again on request');
  await until(() => calls.length === 2);
  calls[1].finish(result());
  await until(() => beats.info(a).status === 'ready');
});

test('a look-ahead failure is no error: not shown, not tried again in the background, and ensure() tries it afresh without retry', async () => {
  await idle();
  const f = addMedia(), g = addMedia();
  beats.ahead([f, g]);
  await until(() => calls.length === 1);
  callFor(f).fail(Object.assign(new Error('The file is too long to find its beats.'), { code: 'TOO_LONG' }));
  await until(() => !!callFor(g));
  assert.deepStrictEqual(beats.info(f), { status: 'none', progress: 0 }, 'no error for a file nobody is playing');
  callFor(g).finish(result());
  await until(() => beats.info(g).status === 'ready');
  beats.ahead([f]);
  await settle();
  assert.strictEqual(callsFor(f).length, 1, 'not looked ahead at again');
  // It comes on Stage: a plain ensure() runs it (no retry flag needed).
  assert.strictEqual(beats.ensure(f).status, 'running');
  await until(() => callsFor(f).length === 2);
  callsFor(f)[1].fail(Object.assign(new Error('The file is too long to find its beats.'), { code: 'TOO_LONG' }));
  await until(() => beats.info(f).status === 'error');
  assert.strictEqual(beats.info(f).error, 'The file is too long to find its beats.', 'asked for now, the failure is shown');

  // A missing file fails before any decode: the same rule.
  const gone = addMedia('video', false);
  beats.ahead([gone]);
  await settle();
  assert.deepStrictEqual(beats.info(gone), { status: 'none', progress: 0 });
  assert.notStrictEqual(beats.ensure(gone).status, 'none');
  await until(() => beats.info(gone).status === 'error');
  assert.strictEqual(beats.info(gone).error, 'The file is missing.');
});

test('a file removed from the library while analysed ahead: it stops, nothing stored', async () => {
  await idle();
  const a = addMedia();
  beats.ahead([a]);
  await until(() => calls.length === 1);
  db.deleteRecords([a]);
  assert.ok(callFor(a).aborted);
  await settle();
  assert.deepStrictEqual(beats.info(a), { status: 'none', progress: 0 });
  assert.strictEqual(beats._state().bgActive, null);
});
