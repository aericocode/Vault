/**
 * Beats on the server (lib/beats/service.js + store.js): the queue and its
 * states, the stored curve in plain and vault mode, removal with the file,
 * the changed signal, and the locked-vault rules (nothing read or written
 * while locked; a lock in the middle of a job leaves nothing behind).
 * Throwaway library and folders only; the decode is a stub here (the real
 * ffmpeg path: test/beats-ffmpeg.test.js).
 */

require('./helpers/no-real-lm');   // never the user's own LM Studio
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-beats-svc-'));
process.env.VAULT_DB = path.join(tmp, 'library.db');
process.env.VAULT_SETTINGS_FILE = path.join(tmp, 'settings.json');
process.env.VAULT_THUMBS = path.join(tmp, 'thumbs');
process.env.VAULT_TEMP = path.join(tmp, 'temp');
process.env.VAULT_TEMP_AUDIO = path.join(tmp, 'temp_audio');
process.env.VAULT_SECURE_ASSETS = path.join(tmp, 'secure_assets.db');
process.env.VAULT_OFFLINE = '1';
delete process.env.VAULT_DB_PASSWORD;
delete process.env.VAULT_SUBS;

const config = require('../config');
const db = require('../lib/database');
const secureAssets = require('../lib/secure-assets');
const vault = require('../lib/vault');
const BD = require('../player-lib/beat-detect.js');
const store = require('../lib/beats/store');
const beats = require('../lib/beats/service');
const S = require('./helpers/beat-signals');

const PASS = 'beats-vault-test-pass';

/* ── A decode stub the test drives: each call waits until finished. ─────── */
const calls = [];
function fakeAnalyse(filePath, { signal, onProgress, adts }) {
  return new Promise((resolve, reject) => {
    const c = {
      filePath, signal, onProgress, adts,
      finish: (r) => resolve(r),
      fail: (e) => reject(e),
    };
    calls.push(c);
    signal.addEventListener('abort', () => { c.aborted = true; reject(Object.assign(new Error('cancelled'), { code: 'ABORTED' })); });
  });
}
const curveOf = (samples) => { const c = BD.createEnergy(); c.push(samples); return c.values().slice(); };
const CLICK = curveOf(S.clickTrack(120, 30));
const result = (energy = CLICK, extra = {}) => ({ noAudio: false, energy, durationSec: 30, sampleRate: 22050, offsetSamples: 0, ...extra });

async function until(fn, ms = 3000) {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise(r => setImmediate(r));
  }
}
const settle = () => new Promise(r => setTimeout(r, 20));

function addMedia(name, type = 'video', exists = true) {
  const fp = path.join(tmp, name);
  if (exists) fs.writeFileSync(fp, 'x');
  return Number(db.get().prepare('INSERT INTO media (filepath, filename, media_type, duration_seconds) VALUES (?, ?, ?, 30)')
    .run(fp, name, type).lastInsertRowid);
}

const heard = [];
beats.onChanged((id) => heard.push(id));

// What vault.lock does to the stores (the test library itself is not encrypted).
const realDbGet = db.get;
function lockLike() {
  vault._locked = true;
  vault._notify('locking');
  db.close();
  db.get = () => { const e = new Error('database is locked'); e.code = 'DB_ENCRYPTED'; throw e; };
  secureAssets.close();
  vault._notify('locked');
}
function unlockLike() {
  db.get = realDbGet;
  db.init();
  secureAssets.unlock(PASS);
  vault._locked = false;
  vault._notify('unlocked');
}

function walk(dir) {
  const out = [];
  let names = [];
  try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const d of names) {
    const p = path.join(dir, d.name);
    if (d.isDirectory()) out.push(...walk(p)); else out.push(p);
  }
  return out;
}

test.before(() => {
  db.init();
  beats.configure({
    isLocked: () => vault.isLocked(),
    rowFor: (id) => db.getById(id),
    analyse: fakeAnalyse,
  });
});

test.after(() => {
  vault._locked = false;
  db.get = realDbGet;
  try { secureAssets.close(); } catch {}
  secureAssets.init(null);
  try { db.close(); } catch {}
  fs.rmSync(tmp, { recursive: true, force: true });
});

/* ── Plain mode ─────────────────────────────────────────────────────────── */

test('none, then queued, running with progress, ready; ensure is idempotent', async () => {
  const a = addMedia('a.mp4');
  const b = addMedia('b.mp3', 'audio');
  calls.length = 0; heard.length = 0;
  assert.deepStrictEqual(beats.info(a), { status: 'none', progress: 0 });
  assert.strictEqual(beats.beats(a), null, 'not ready: null');

  assert.strictEqual(beats.ensure(a).status, 'running');
  assert.strictEqual(beats.ensure(b).status, 'queued', 'one at a time');
  assert.strictEqual(beats.ensure(a).status, 'running');
  assert.strictEqual(beats.ensure(b).status, 'queued');
  await settle();
  assert.strictEqual(calls.length, 1, 'ensure again queues nothing more');

  calls[0].onProgress(41.6);
  assert.deepStrictEqual(beats.info(a), { status: 'running', progress: 42 });

  calls[0].finish(result());
  await until(() => beats.info(a).status === 'ready');
  assert.deepStrictEqual(beats.info(a), { status: 'ready', progress: 100 });
  assert.deepStrictEqual(heard, [a], 'changed once, for a');
  assert.ok(fs.existsSync(store.plainPath(a)), 'plain mode: {id}_beats.bin in the thumbnail folder');
  assert.ok(fs.existsSync(path.join(config.paths.thumbnailDir, '.vault-owned')), 'the folder is marked as Vault\'s');

  await until(() => calls.length === 2);
  assert.strictEqual(beats.info(b).status, 'running', 'the next file starts');
  calls[1].finish(result(curveOf(S.clickTrack(90, 30))));
  await until(() => beats.info(b).status === 'ready');
  assert.deepStrictEqual(heard, [a, b]);

  assert.strictEqual(beats.ensure(a).status, 'ready');
  await settle();
  assert.strictEqual(calls.length, 2, 'a stored curve is never made again');
});

test('beats(): picked from the stored curve, sensitivity checked against the beat bar\'s range', () => {
  const a = db.get().prepare("SELECT id FROM media WHERE filename = 'a.mp4'").get().id;
  const want = (s) => BD.pickBeats(CLICK, CLICK.length, {
    sampleRate: 22050, sensitivity: BD.effectiveSensitivity(s), ...BD.defaultOpts(), interpolate: true, offsetSamples: 0,
  });
  const got = beats.beats(a, 2);
  assert.ok(got.length > 50);
  assert.deepStrictEqual(got, want(2));
  assert.deepStrictEqual(beats.beats(a), want(2), 'default 2.0');
  assert.deepStrictEqual(beats.beats(a, 'loud'), want(2), 'not a number: 2.0');
  assert.deepStrictEqual(beats.beats(a, 99), want(10), 'clamped to 10');
  assert.deepStrictEqual(beats.beats(a, -3), want(1), 'clamped to 1');
  assert.deepStrictEqual(beats.beats(a, 5.5), want(5.5));
  assert.strictEqual(beats.beats(0), null);
  assert.strictEqual(beats.beats(-1), null);
  assert.strictEqual(beats.beats(1.5), null);
});

test('nobeats: a silent file and a file with no audio stream', async () => {
  const quiet = addMedia('quiet.mp4');
  const mute = addMedia('mute.mp4');
  calls.length = 0;
  beats.ensure(quiet);
  beats.ensure(mute);
  await until(() => calls.length === 1);
  calls[0].finish(result(new Float32Array(1200)));
  await until(() => calls.length === 2);
  calls[1].finish(result(new Float32Array(0), { noAudio: true, durationSec: 0 }));
  await until(() => beats.info(mute).status !== 'running');
  assert.deepStrictEqual(beats.info(quiet), { status: 'nobeats', progress: 100 });
  assert.deepStrictEqual(beats.info(mute), { status: 'nobeats', progress: 100 });
  assert.deepStrictEqual(beats.beats(quiet), []);
  assert.deepStrictEqual(beats.beats(mute), []);
  beats.ensure(quiet);
  await settle();
  assert.strictEqual(calls.length, 2, 'analysed once: nothing more to do');
});

test('error for a missing file; it stays until asked to retry; pictures and unknown ids are refused', async () => {
  const gone = addMedia('gone.mp4', 'video', false);
  calls.length = 0;
  beats.ensure(gone);
  await until(() => beats.info(gone).status === 'error');
  assert.deepStrictEqual(beats.info(gone), { status: 'error', progress: 0, error: 'The file is missing.' });
  assert.strictEqual(calls.length, 0, 'never decoded');
  assert.strictEqual(beats.ensure(gone).status, 'error', 'stays failed');
  fs.writeFileSync(path.join(tmp, 'gone.mp4'), 'x');
  assert.notStrictEqual(beats.ensure(gone, { retry: true }).status, 'error', 'retry queues it again');
  await until(() => calls.length === 1);
  calls[0].fail(Object.assign(new Error('Invalid data found when processing input'), { code: 'DECODE' }));
  await until(() => beats.info(gone).status === 'error');
  assert.strictEqual(beats.info(gone).error, 'Invalid data found when processing input');

  const pic = addMedia('p.jpg', 'image');
  assert.deepStrictEqual(beats.ensure(pic), { status: 'none', progress: 0, reason: 'not-media' });
  assert.deepStrictEqual(beats.ensure(999999), { status: 'none', progress: 0, reason: 'not-in-library' });
  assert.deepStrictEqual(beats.ensure('7'), { status: 'none', progress: 0 });
  await settle();
  assert.strictEqual(calls.length, 1, 'nothing queued for them');
});

test('removed with the file: the curve goes, changed is said once; a job running for it stops', async () => {
  const a = db.get().prepare("SELECT id FROM media WHERE filename = 'a.mp4'").get().id;
  heard.length = 0;
  db.deleteRecords([a]);
  assert.ok(!fs.existsSync(store.plainPath(a)));
  assert.deepStrictEqual(heard, [a]);
  assert.deepStrictEqual(beats.info(a), { status: 'none', progress: 0 });
  assert.strictEqual(beats.beats(a), null);

  const c = addMedia('c.mp4');
  calls.length = 0; heard.length = 0;
  beats.ensure(c);
  await until(() => calls.length === 1);
  db.deleteRecords([c]);
  assert.ok(calls[0].aborted, 'its ffmpeg is stopped');
  await settle();
  assert.deepStrictEqual(beats.info(c), { status: 'none', progress: 0 });
  assert.ok(!fs.existsSync(store.plainPath(c)), 'nothing stored for a file that left');
  assert.deepStrictEqual(heard, [], 'there was no curve: nothing to say');
});

test("plain mode: the beat-audio route's cached copy is handed to the decode when there is one", async () => {
  const k = addMedia('k.mp4');
  const m = addMedia('m.mp4');
  const cache = path.join(config.paths.thumbnailDir, `${k}_beataudio.aac`);
  fs.writeFileSync(cache, 'adts bytes');
  calls.length = 0;
  beats.ensure(k);
  await until(() => calls.length === 1);
  assert.deepStrictEqual(calls[0].adts, { path: cache });
  calls[0].finish(result());
  await until(() => beats.info(k).status === 'ready');
  beats.ensure(m);
  await until(() => calls.length === 2);
  assert.strictEqual(calls[1].adts, null, 'no cached copy: the decode makes its own');
  calls[1].finish(result());
  await until(() => beats.info(m).status === 'ready');
});

test('a curve stored by the first version (decoded without the AAC step) reads as absent and is made again', async () => {
  const k = db.get().prepare("SELECT id FROM media WHERE filename = 'k.mp4'").get().id;
  const buf = store.getRaw(k);
  const v1 = Buffer.from(buf);
  v1.writeUInt16LE(1, 4);
  fs.writeFileSync(store.plainPath(k), v1);
  store.changed(k);
  calls.length = 0;
  assert.deepStrictEqual(beats.info(k), { status: 'none', progress: 0 });
  assert.strictEqual(beats.beats(k), null);
  assert.strictEqual(beats.ensure(k).status, 'running');
  await until(() => calls.length === 1);
  calls[0].finish(result());
  await until(() => beats.info(k).status === 'ready');
  assert.strictEqual(store.readHeader(store.getRaw(k)).version, store.FORMAT_VERSION);
});

/* ── Vault mode ─────────────────────────────────────────────────────────── */

test('vault mode: a plain curve moves into the encrypted store when the password is set', () => {
  const b = db.get().prepare("SELECT id FROM media WHERE filename = 'b.mp3'").get().id;
  assert.ok(fs.existsSync(store.plainPath(b)));
  const before = store.getRaw(b);
  secureAssets.init(PASS);
  const out = secureAssets.migrateFromDisk();
  assert.strictEqual(out.deferred, false);
  assert.ok(!fs.existsSync(store.plainPath(b)), 'plain copy deleted');
  assert.deepStrictEqual(secureAssets.get(b, 'beats', ''), before, 'stored as it was');
  vault._notify('encrypted');
  assert.strictEqual(beats.info(b).status, 'ready');
});

test('vault mode: stored encrypted only, removed with the file', async () => {
  const v = addMedia('v.mp4');
  calls.length = 0; heard.length = 0;
  beats.ensure(v);
  await until(() => calls.length === 1);
  calls[0].finish(result());
  await until(() => beats.info(v).status === 'ready');
  assert.ok(secureAssets.has(v, 'beats', ''), 'in secure_assets.db');
  assert.ok(!fs.existsSync(store.plainPath(v)), 'no plain file');
  assert.deepStrictEqual(heard, [v]);
  assert.ok(beats.beats(v).length > 50);

  heard.length = 0;
  db.deleteRecords([v]);
  assert.ok(!secureAssets.has(v, 'beats', ''));
  assert.deepStrictEqual(heard, [v]);
});

test('vault locked: nothing read or written, nothing queued', async () => {
  const w = addMedia('w.mp4');
  calls.length = 0;
  beats.ensure(w);
  await until(() => calls.length === 1);
  calls[0].finish(result());
  await until(() => beats.info(w).status === 'ready');
  const x = addMedia('x.mp4');

  const realGet = secureAssets.get, realPut = secureAssets.put, realHas = secureAssets.has;
  const touched = [];
  secureAssets.get = (...a) => { touched.push('get'); return realGet(...a); };
  secureAssets.put = (...a) => { touched.push('put'); return realPut(...a); };
  secureAssets.has = (...a) => { touched.push('has'); return realHas(...a); };
  const before = walk(tmp).filter(p => !/secure_assets|library\.db/.test(p));
  try {
    lockLike();
    assert.deepStrictEqual(beats.info(w), { status: 'none', progress: 0 });
    assert.strictEqual(beats.beats(w), null);
    assert.deepStrictEqual(beats.ensure(x), { status: 'none', progress: 0 });
    await settle();
    assert.strictEqual(calls.length, 1, 'nothing decoded while locked');
    assert.deepStrictEqual(touched, [], 'the store was not asked');
    assert.deepStrictEqual(walk(tmp).filter(p => !/secure_assets|library\.db/.test(p)), before, 'no file appeared');
  } finally {
    secureAssets.get = realGet; secureAssets.put = realPut; secureAssets.has = realHas;
    unlockLike();
  }
  assert.strictEqual(beats.info(w).status, 'ready', 'back after unlocking');
});

test('vault locks in the middle of a job: it stops, nothing is left anywhere, it runs again after unlocking', async () => {
  const y = addMedia('y.mp4');
  const z = addMedia('z.mp4');
  calls.length = 0; heard.length = 0;
  beats.ensure(y);
  beats.ensure(z);
  await until(() => calls.length === 1);
  calls[0].onProgress(50);
  const before = walk(tmp).filter(p => !/secure_assets|library\.db/.test(p));
  lockLike();
  assert.ok(calls[0].aborted, 'ffmpeg stopped at the lock');
  calls[0].finish(result());          // a result landing just after the lock is ignored
  await settle();
  assert.strictEqual(calls.length, 1, 'the queued file did not start');
  assert.deepStrictEqual(walk(tmp).filter(p => !/secure_assets|library\.db/.test(p)), before, 'no file appeared');
  assert.deepStrictEqual(heard, []);
  unlockLike();
  assert.ok(!secureAssets.has(y, 'beats', ''), 'nothing stored');
  assert.ok(!secureAssets.has(z, 'beats', ''));
  assert.deepStrictEqual(beats.info(y), { status: 'none', progress: 0 });
  assert.deepStrictEqual(beats.info(z), { status: 'none', progress: 0 });

  assert.strictEqual(beats.ensure(y).status, 'running', 'made again once unlocked');
  await until(() => calls.length === 2);
  calls[1].finish(result());
  await until(() => beats.info(y).status === 'ready');
});

test('the lock lands between the decode and the save: the sealed store is never written', async () => {
  const q = addMedia('q.mp4');
  calls.length = 0; heard.length = 0;
  beats.ensure(q);
  await until(() => calls.length === 1);
  // locked without the 'locking' word reaching the service first
  vault._locked = true;
  const realPut = secureAssets.putVerified;
  let puts = 0;
  secureAssets.putVerified = (...a) => { puts++; return realPut(...a); };
  try {
    calls[0].finish(result());
    await settle();
  } finally {
    secureAssets.putVerified = realPut;
    vault._locked = false;
  }
  assert.strictEqual(puts, 0);
  assert.deepStrictEqual(heard, []);
  assert.deepStrictEqual(beats.info(q), { status: 'none', progress: 0 });
});

test('vault mode: the cached copy comes from the encrypted store, and is not read while locked', async () => {
  const n = addMedia('n.mp4');
  secureAssets.put(n, 'beataudio_adts', Buffer.from('encrypted adts'), '');
  calls.length = 0;
  beats.ensure(n);
  await until(() => calls.length === 1);
  assert.ok(Buffer.isBuffer(calls[0].adts));
  assert.strictEqual(calls[0].adts.toString(), 'encrypted adts');
  assert.ok(!fs.existsSync(path.join(config.paths.thumbnailDir, `${n}_beataudio.aac`)), 'never a plain copy');
  calls[0].finish(result());
  await until(() => beats.info(n).status === 'ready');
});
