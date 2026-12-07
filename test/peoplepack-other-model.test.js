/**
 * People packs: fingerprints in the face model the sender's library is NOT
 * on (lib/peoplepack/other-model.js, export.js fingerprintVectors, the
 * prepare routes). Standard / Best / Both at export (owner, 2026-11-29).
 *
 * Runs the real faces service on the stub engine (lib/faces/stub.js) with a
 * keyed model store, as test/faces-models.test.js does: the library is on
 * the stub IR-50 space and the other keeper is the stub IR-101 space; the
 * stub keeper ids are mapped onto the pack's model codes through the
 * pack-refs test hook. No real model, no ffmpeg, no network.
 */

require('./helpers/no-real-lm');   // never the user's own LM Studio
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-pp-other-'));
process.env.VAULT_DB = path.join(tmp, 'library.db');
process.env.VAULT_SETTINGS_FILE = path.join(tmp, 'settings.json');
process.env.VAULT_THUMBS = path.join(tmp, 'thumbs');
process.env.VAULT_TEMP = path.join(tmp, 'temp');
process.env.VAULT_SECURE_ASSETS = path.join(tmp, 'secure_assets.db');
process.env.VAULT_OFFLINE = '1';
process.env.VAULT_DISABLE_NATIVE_PICKER = '1';
delete process.env.VAULT_DB_PASSWORD;
fs.writeFileSync(process.env.VAULT_SETTINGS_FILE, JSON.stringify({ facesEnabled: true }));

const db = require('../lib/database');
const appSettings = require('../lib/app-settings');
const faces = require('../lib/faces/service');
const store = require('../lib/faces/store');
const packRefs = require('../lib/faces/pack-refs');
const { createEngine } = require('../lib/faces/engine');
const { analyzeFile } = require('../lib/faces/analyze');
const { stubKeeperEmbedding } = require('../lib/faces/stub');
const peoplepack = require('../lib/peoplepack');
const exporter = require('../lib/peoplepack/export');
const importer = require('../lib/peoplepack/import');
// Questions only ("Name sure matches" off): the mode these tests were written for.
// test/peoplepack-namesure.test.js covers the setting on (its default).
const applyQ = (p, c = {}, o) => importer.apply(p, { nameSureMatches: false, ...c }, o);
const otherModel = require('../lib/peoplepack/other-model');
const secureAssets = require('../lib/secure-assets');
const vault = require('../lib/vault');

const IR50 = 'adaface-ir50-webface4m';
const IR101 = 'adaface-ir101-webface12m';
const PW = 'pack password 123';
const T = '2026-01-02T03:04:05.000Z';
const ALL_KEYS = ['face:detect', 'face:embed', 'face:keeper-ir50', 'face:keeper-ir101'];
packRefs._setStubModelsForTest({ 'stub-ir50': IR50, 'stub-ir101': IR101 });

const sql = () => db.get();
const q = (s, ...a) => sql().prepare(s).all(...a);
const one = (s, ...a) => sql().prepare(s).get(...a);
const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
const hex = (rows) => rows.map(r => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, Buffer.isBuffer(v) ? v.toString('hex') : v])));

/* ── A library on stub IR-50, the stub IR-101 keeper on disk or not ─────── */

const present = new Set(ALL_KEYS);
const missingFiles = new Set();
let locked = false, migrating = false;
let onKeeper = null;   // (engine, args) => void, called before every keeper embed
const made = [];
const svc = faces.setInstance(faces.createService({
  modelStore: {
    entries: () => ALL_KEYS.map(key => ({ key, url: `https://example.test/${key}`, sha256: 'a'.repeat(64), size: 1, dest: path.join(tmp, 'm', key) })),
    status() {
      const paths = {}, reasons = {};
      for (const k of ALL_KEYS) { paths[k] = `/m/${k}`; if (!present.has(k)) reasons[k] = 'absent'; }
      return { ready: !Object.keys(reasons).length, missing: Object.keys(reasons), reasons, paths };
    },
  },
  engineFactory: (o) => {
    const e = createEngine({ backend: 'stub', keeper: o.keeper });
    const orig = e.embedKeeper;
    e.embedKeeper = async (...a) => { if (onKeeper) await onKeeper(e, a); return orig(...a); };
    made.push(e);
    return e;
  },
  fileExists: (p) => !missingFiles.has(p),
  isVaultLocked: () => locked, isMigrateRunning: () => migrating,
  peopleDebounceMs: 60000, switchWorkers: 1, workers: 1, switchRetryMs: 20,
}));
const work = () => made.reduce((s, e) => s + e.calls.keeper + e.calls.detect, 0);

let mediaN = 0;
function addMedia(name, type = 'image', dur = null) {
  return Number(sql().prepare('INSERT INTO media (filepath, filename, media_type, duration_seconds) VALUES (?, ?, ?, ?)')
    .run(path.join(tmp, 'lib', `${++mediaN}`, name), name, type, dur).lastInsertRowid);
}
function person(name) {
  return Number(sql().prepare('INSERT INTO face_people (name, name_key, created_at, updated_at) VALUES (?, ?, ?, ?)')
    .run(name, name.toLowerCase(), T, T).lastInsertRowid);
}
/** Put the face of stub person `pid` in these files into named person `id`. */
function assign(id, files, stubPerson) {
  for (const mid of files) {
    // The stub draws face i of a file in strip i; the files here hold one or two people.
    const gs = q('SELECT id FROM face_groups WHERE media_id = ? ORDER BY best_bbox', mid);
    const row = q('SELECT filename FROM media WHERE id = ?', mid)[0].filename;
    const tokens = row.split(/[^A-Za-z0-9@-]+/).filter(t => /^p\d+/.test(t));
    const at = tokens.findIndex(t => Number(t.match(/^p(\d+)/)[1]) === stubPerson);
    sql().prepare('UPDATE face_groups SET cluster_id = ? WHERE id = ?').run(id, gs[at].id);
  }
}
async function index() { svc.enqueue({ all: true }); await svc.settled(); }
const groupOf = (mid, pid) => one('SELECT id FROM face_groups WHERE media_id = ? AND cluster_id = ?', mid, pid).id;
const cacheRows = () => q('SELECT group_id, model, status FROM face_export_cache ORDER BY group_id');

function resetLibrary() {
  otherModel._resetForTest();
  store.deleteAllData();
  for (const t of ['media', 'face_meta', 'studio_people', 'studios', 'people_packs', 'people_pack_changes']) sql().prepare(`DELETE FROM ${t}`).run();
  if (appSettings.all().facesModel !== 'ir50') svc.updateSettings({ model: 'ir50' });   // new engines too
  if (!appSettings.all().facesEnabled) svc.updateSettings({ enabled: true });
  present.clear(); for (const k of ALL_KEYS) present.add(k);
  missingFiles.clear();
  locked = false; migrating = false; onKeeper = null;
}

/** Sender: Ana (stub person 1) in 4 photos + 1 video, Bo (2) in 3 photos, Cy (3) in 2 photos. */
async function sender() {
  const f = {
    a1: addMedia('a1_p1.jpg'), a2: addMedia('a2_p1v1.jpg'), a3: addMedia('a3_p1v2_p2.jpg'), a4: addMedia('a4_p1v3.jpg'),
    av: addMedia('av_p1@10-30_d40.mp4', 'video', 40),
    b1: addMedia('b1_p2v1.jpg'), b2: addMedia('b2_p2v2.jpg'),
    c1: addMedia('c1_p3.jpg'), c2: addMedia('c2_p3v1.jpg'),
  };
  await index();
  const ana = person('Ana'), bo = person('Bo'), cy = person('Cy');
  assign(ana, [f.a1, f.a2, f.a3, f.a4, f.av], 1);
  assign(bo, [f.a3, f.b1, f.b2], 2);
  assign(cy, [f.c1, f.c2], 3);
  store.bumpPeople();
  return { f, ana, bo, cy };
}

async function prepareDone(idLists, targets = [otherModel.keeperOf(IR101)]) {
  const r = otherModel.prepare({ idLists, libModel: 'stub-ir50', targets, start: true });
  await otherModel.settled();
  return r;
}

const holdLoop = setInterval(() => {}, 60 * 60 * 1000);
test.before(() => { db.init(); });
test.after(() => {
  clearInterval(holdLoop);
  try { secureAssets.close(); } catch {}
  db.close();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
});

/* ── Vectors ─────────────────────────────────────────────────────────── */

test('other-model vectors equal a fresh index in that model; the library is byte-identical after prepare and export', async () => {
  resetLibrary();
  const { f, ana, bo } = await sender();
  const snapshot = () => JSON.stringify({
    groups: q('SELECT * FROM face_groups ORDER BY id'),
    vectors: hex(q('SELECT * FROM face_vectors ORDER BY id')),
    prev: q('SELECT COUNT(*) AS n FROM face_vectors_prev'),
    people: q('SELECT * FROM face_people ORDER BY id'),
    media: q('SELECT id, faces_model, faces_indexed_at, faces_interval_s, faces_error FROM media ORDER BY id'),
    meta: q('SELECT * FROM face_meta ORDER BY key'),
    model: appSettings.all().facesModel,
  });
  const before = snapshot();
  const plan = otherModel.prepare({ idLists: [[ana], [bo]], libModel: 'stub-ir50', targets: [otherModel.keeperOf(IR101)] });
  assert.strictEqual(plan.ready, false);
  assert.deepStrictEqual(plan.models.map(m => [m.id, m.label, m.downloaded, m.files, m.cached, m.people]), [[IR101, 'Best', true, 7, 0, 2]]);
  assert.strictEqual(otherModel.status(), null, 'planning started nothing');

  const r = await prepareDone([[ana], [bo]]);
  assert.strictEqual(r.job.files.total, 7);
  const st = otherModel.status();
  assert.deepStrictEqual([st.state, st.files, st.people, st.skipped], ['done', { done: 7, total: 7 }, { done: 2, total: 2 }, { missing: 0, unreadable: 0, nomatch: 0 }]);

  // The switch's own equality check: each re-read vector is the face's vector in IR-101.
  const vecOf = (gid) => {
    const b = one("SELECT vector FROM face_export_cache WHERE group_id = ? AND model = 'stub-ir101' AND status = 'ok'", gid).vector;
    return Float32Array.from({ length: 512 }, (_, i) => b.readFloatLE(i * 4));
  };
  for (const [mid, variant] of [[f.a1, 0], [f.a2, 1], [f.a3, 2], [f.a4, 3]]) {
    assert.ok(Math.abs(dot(vecOf(groupOf(mid, ana)), stubKeeperEmbedding('stub-ir101', 1, variant)) - 1) < 1e-5, `photo ${mid}`);
  }
  // The video, against a fresh IR-101 index of the same file.
  const vrow = one('SELECT * FROM media WHERE id = ?', f.av);
  const fresh = await analyzeFile(createEngine({ backend: 'stub', keeper: 'ir101' }), { filepath: vrow.filepath, kind: 'video', durationS: 40 }, { intervalS: 3.5, maxFrames: 2000 });
  const freshVec = fresh.groups[0].exemplars.map(e => e.embedding);
  const mean = new Float64Array(512); for (const v of freshVec) for (let i = 0; i < 512; i++) mean[i] += v[i];
  const n = Math.sqrt(mean.reduce((s, x) => s + x * x, 0));
  assert.ok(Math.abs(dot(vecOf(groupOf(f.av, ana)), Array.from(mean, x => x / n)) - 1) < 1e-5, 'video');

  const built = exporter.buildPack({ personIds: [ana, bo], fingerprints: [IR50, IR101] });
  assert.deepStrictEqual(built.counts.models.map(m => [m.id, m.label, m.mine, m.people, m.none, m.unreadable]),
    [[IR50, 'Standard', true, 2, 0, 0], [IR101, 'Best', false, 2, 0, 0]]);
  const anaBest = built.pack.vectors.find(v => v.person === 0 && v.model === IR101 && v.kind === 'mean').vector;
  assert.ok(dot(anaBest, stubKeeperEmbedding('stub-ir101', 1)) > 0.85);
  assert.ok(Math.abs(dot(anaBest, stubKeeperEmbedding('stub-ir50', 1))) < 0.3, 'an IR-101 vector is in the IR-101 space');
  // No vector comes from one file.
  for (const mid of [f.a1, f.a2, f.a3, f.a4, f.av]) assert.ok(dot(anaBest, vecOf(groupOf(mid, ana))) < 0.99, `the Best mean is one file (${mid})`);
  await peoplepack.sealPack(built.pack, PW);   // the pack format takes it
  assert.strictEqual(snapshot(), before, 'prepare or export changed the library');
  assert.strictEqual(svc.status().modelSwitch, null, 'a model switch started');
  // Old spellings: 'both' and 'mine'.
  assert.deepStrictEqual(exporter.buildPack({ personIds: [ana], fingerprints: 'both' }).counts.models.map(m => m.id), [IR50, IR101]);
  assert.deepStrictEqual(exporter.buildPack({ personIds: [ana], fingerprints: 'mine' }).counts.models.map(m => m.id), [IR50]);
  assert.throws(() => exporter.buildPack({ personIds: [ana], fingerprints: ['sface-2021dec'] }), { code: 'BAD_REQUEST' });
});

test('the cache: a second export decodes nothing; export without it answers NEED_PREPARE and reads nothing', async () => {
  resetLibrary();
  const { ana, bo } = await sender();
  const w0 = work();
  assert.throws(() => exporter.buildPack({ personIds: [ana], fingerprints: 'both' }), (e) => e.code === 'NEED_PREPARE' && e.status === 409 && e.toRead === 5);
  assert.strictEqual(work(), w0, 'export read files');
  await prepareDone([[ana], [bo]]);
  const w1 = work();
  assert.ok(w1 > w0);
  const again = otherModel.prepare({ idLists: [[ana], [bo]], libModel: 'stub-ir50', targets: [otherModel.keeperOf(IR101)], start: true });
  assert.strictEqual(again.ready, true);
  assert.deepStrictEqual(again.models.map(m => [m.files, m.cached]), [[0, 8]]);
  exporter.buildPack({ personIds: [ana, bo], fingerprints: 'both' });
  exporter.buildPack({ personIds: [ana, bo], fingerprints: 'both' });
  assert.strictEqual(work(), w1, 'a second export decoded');
  const c = (await exporter.candidates());
  assert.deepStrictEqual(c.fingerprints.models.map(m => [m.id, m.label, m.mine, m.downloaded, m.sizeHint]),
    [[IR50, 'Standard', true, true, '~174 MB'], [IR101, 'Best', false, true, '~261 MB']]);
  assert.strictEqual(c.fingerprints.fileCap, 12);
  assert.deepStrictEqual(c.people.map(p => [p.name, p.otherFiles]), [['Ana', 0], ['Bo', 0], ['Cy', undefined]]);
});

test('files that are gone are skipped and counted; fewer than 3 readable files gives no vector in that model', async () => {
  resetLibrary();
  const { f, ana, bo } = await sender();
  const path = (mid) => one('SELECT filepath FROM media WHERE id = ?', mid).filepath;
  missingFiles.add(path(f.b1));             // Bo: 3 files, one gone -> 2 readable
  missingFiles.add(path(f.a1));             // Ana: 5 files, one gone -> 4 readable
  await prepareDone([[ana], [bo]]);
  assert.deepStrictEqual(otherModel.status().skipped, { missing: 2, unreadable: 0, nomatch: 0 });
  assert.deepStrictEqual(q("SELECT status FROM face_export_cache WHERE status <> 'ok'").map(r => r.status), ['missing', 'missing']);
  const built = exporter.buildPack({ personIds: [ana, bo], fingerprints: 'both' });
  assert.deepStrictEqual(built.counts.models.map(m => [m.id, m.people, m.none, m.unreadable]), [[IR50, 2, 0, 0], [IR101, 1, 1, 1]]);
  assert.ok(!built.pack.vectors.some(v => v.person === 1 && v.model === IR101), 'Bo got a Best vector from 2 files');
  assert.ok(built.pack.vectors.some(v => v.person === 1 && v.model === IR50), 'Bo kept his own-model vector');
  // The skipped files count as read: the cache is complete, export decodes nothing more.
  const w = work();
  exporter.buildPack({ personIds: [ana, bo], fingerprints: 'both' });
  assert.strictEqual(work(), w);
});

test('only chosen people, never hidden groups, never imported fingerprints', async () => {
  resetLibrary();
  const { f, ana, bo } = await sender();
  sql().prepare('UPDATE face_groups SET hidden = 1 WHERE id = ?').run(groupOf(f.a4, ana));
  await prepareDone([[ana]]);
  const anaGroups = q('SELECT id FROM face_groups WHERE cluster_id = ? AND hidden = 0 ORDER BY id', ana).map(r => r.id);
  assert.deepStrictEqual(cacheRows().map(r => r.group_id), anaGroups, 'rows for groups not chosen or hidden');
  assert.ok(!cacheRows().some(r => r.group_id === groupOf(f.a3, bo)), 'Bo (not chosen) was read');
  const before = exporter.buildPack({ personIds: [ana], fingerprints: [IR101] }).pack.vectors.find(v => v.kind === 'mean').vector;
  const odd = new Float32Array(512); odd[7] = 1;
  sql().prepare('INSERT INTO face_pack_refs (pack_id, person_id, model, kind, vector) VALUES (1, ?, ?, ?, ?)').run(ana, IR101, 'mean', packRefs.encodeVector(odd));
  sql().prepare('INSERT INTO face_pack_refs (pack_id, person_id, model, kind, vector) VALUES (1, ?, ?, ?, ?)').run(bo, IR101, 'mean', packRefs.encodeVector(odd));
  const built = exporter.buildPack({ personIds: [ana], fingerprints: [IR101] });
  const after = built.pack.vectors.find(v => v.person === 0 && v.kind === 'mean').vector;
  assert.ok(Math.abs(dot(before, after) - 1) < 1e-6, 'an imported fingerprint changed the export');
  sql().prepare('DELETE FROM face_pack_refs').run();
  // Bo was not prepared: asking for him needs a prepare (his files are not read).
  assert.throws(() => exporter.buildPack({ personIds: [bo], fingerprints: [IR101] }), { code: 'NEED_PREPARE' });
  // A person with one file is never planned.
  assert.deepStrictEqual(otherModel.plan(sql(), 'stub-ir50', [[person('Solo')]]), [[]]);
});

test('cache rows go with their group, with Delete all face data and with a model switch', async () => {
  resetLibrary();
  const { f, ana } = await sender();
  await prepareDone([[ana]]);
  const g1 = groupOf(f.a1, ana);
  assert.ok(cacheRows().some(r => r.group_id === g1));
  await svc.findFacesNow(f.a1, { force: true });   // re-check: new groups, the old one's row goes
  assert.ok(!cacheRows().some(r => r.group_id === g1));
  assert.strictEqual(cacheRows().length, 4);
  // A model switch: the stored vectors become the new model's; every row goes.
  svc.updateSettings({ model: 'ir101' });
  await svc.modelSwitchSettled();
  assert.strictEqual(svc.status().lastModelSwitch.to, 'stub-ir101');
  assert.strictEqual(cacheRows().length, 0);
  // Delete all face data.
  sql().prepare("INSERT INTO face_export_cache (group_id, model, vector, created_at, sig, status) VALUES (1, 'x', x'', 'x', 'x', 'missing')").run();
  await svc.deleteAll();
  assert.strictEqual(cacheRows().length, 0);
});

test('the job stops at once on a vault lock and on cancel, writing nothing for the file in hand', async () => {
  resetLibrary();
  const { ana } = await sender();
  onKeeper = async (e, a) => { if (a[2] === 'stub-ir101' && !locked) { locked = true; svc.onVaultLocked(); } };
  await prepareDone([[ana]]);
  assert.deepStrictEqual([otherModel.status().state, otherModel.status().reason], ['stopped', 'locked']);
  assert.match(otherModel.status().message, /locked/);
  assert.strictEqual(cacheRows().length, 0, 'a vector was written after the lock');
  // Locked: no start.
  assert.throws(() => otherModel.prepare({ idLists: [[ana]], libModel: 'stub-ir50', targets: [otherModel.keeperOf(IR101)], start: true }), { code: 'VAULT_LOCKED' });
  locked = false; svc.onVaultUnlocked();

  let n = 0;
  onKeeper = async (e, a) => { if (a[2] === 'stub-ir101' && ++n === 1) otherModel.cancel(); };
  await prepareDone([[ana]]);
  assert.deepStrictEqual([otherModel.status().state, otherModel.status().reason], ['canceled', 'canceled']);
  assert.strictEqual(cacheRows().length, 0);
  // Face search turned off midway.
  n = 0;
  onKeeper = async (e, a) => { if (a[2] === 'stub-ir101' && ++n === 2) svc.updateSettings({ enabled: false }); };
  await prepareDone([[ana]]);
  assert.deepStrictEqual([otherModel.status().state, otherModel.status().reason], ['stopped', 'off']);
  assert.strictEqual(cacheRows().length, 1, 'only the file before the switch-off');
  svc.updateSettings({ enabled: true });
  onKeeper = null;
  // Resumes from the cache: only the 4 files left are read.
  const r = await prepareDone([[ana]]);
  assert.strictEqual(r.job.files.total, 4);
  assert.strictEqual(otherModel.status().state, 'done');
});

test('no start during a model switch, a migrate, or without the other model on disk', async () => {
  resetLibrary();
  const { ana } = await sender();
  const target = [otherModel.keeperOf(IR101)];
  const start = () => otherModel.prepare({ idLists: [[ana]], libModel: 'stub-ir50', targets: target, start: true });
  store.setMeta('model_switch', JSON.stringify({ from: 'stub-ir101', to: 'stub-ir50', total: 1, paused: true, startedAt: T, counts: {} }));
  assert.throws(start, { code: 'MODEL_SWITCH_RUNNING', status: 409 });
  store.setMeta('model_switch', null);
  migrating = true;
  assert.throws(start, { code: 'MIGRATE_RUNNING' });
  migrating = false;
  present.delete('face:keeper-ir101');
  const w = work();
  const plan = otherModel.prepare({ idLists: [[ana]], libModel: 'stub-ir50', targets: target });
  assert.strictEqual(plan.models[0].downloaded, false);
  assert.throws(start, (e) => e.code === 'MODEL_NOT_DOWNLOADED' && e.model === 'ir101');
  assert.strictEqual((await exporter.candidates()).fingerprints.models[1].downloaded, false);
  assert.strictEqual(work(), w);
  assert.strictEqual(otherModel.status(), null);
});

/* ── Routes ──────────────────────────────────────────────────────────── */

test('routes: prepare, status, cancel, export with the grant; the library password before any file is read; the lock gate', async () => {
  resetLibrary();
  const server = require('../server/index');
  const gate = require('../lib/share/gate');
  const srv = await new Promise((resolve) => { const s = server.app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${srv.address().port}`;
  const call = async (method, p, b) => {
    const r = await fetch(base + p, { method, headers: b ? { 'Content-Type': 'application/json' } : {}, body: b ? JSON.stringify(b) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const LIB = 'library secret 42';
  const target = path.join(tmp, 'out', 'friend.vaultpeople');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  server._setPeoplePackSaveDialogForTest((res, name, onClose) => onClose({ code: 0, out: target, errOut: '', finish: (s, b) => res.status(s).json(b) }));
  try {
    const { ana, bo } = await sender();
    const ids = [ana, bo];
    const c = await call('GET', '/api/peoplepacks/candidates');
    assert.deepStrictEqual(c.body.fingerprints.models.map(m => [m.id, m.label, m.mine, m.downloaded]), [[IR50, 'Standard', true, true], [IR101, 'Best', false, true]]);
    assert.deepStrictEqual(c.body.people.map(p => p.otherFiles), [5, 3, undefined]);

    // Export first: the cache is not complete.
    let r = await call('POST', '/api/peoplepacks/export', { personIds: ids, options: { fingerprints: [IR50, IR101] }, password: PW });
    assert.deepStrictEqual([r.status, r.body.code, r.body.toRead, r.body.model], [409, 'NEED_PREPARE', 7, IR101]);

    // A password-protected library: prepare asks before reading anything.
    gate._reset();
    gate._setForTest({ encrypted: () => true, verify: (p) => p === LIB, now: () => 1e6 });
    const w = work();
    r = await call('POST', '/api/peoplepacks/prepare', { personIds: ids, models: [IR50, IR101] });
    assert.deepStrictEqual([r.status, r.body.code], [401, 'NEED_LIBRARY_PASSWORD']);
    r = await call('POST', '/api/peoplepacks/prepare', { personIds: ids, models: [IR50, IR101], libraryPassword: 'nope' });
    assert.deepStrictEqual([r.status, r.body.code], [403, 'WRONG_LIBRARY_PASSWORD']);
    assert.strictEqual(work(), w, 'files were read before the password passed');
    assert.strictEqual(otherModel.status(), null);
    r = await call('POST', '/api/peoplepacks/prepare', { personIds: ids, models: [IR50, IR101], libraryPassword: LIB });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.started, true);
    assert.strictEqual(typeof r.body.grant, 'string');
    assert.deepStrictEqual(r.body.models.map(m => [m.id, m.label, m.downloaded, m.files, m.people]), [[IR101, 'Best', true, 7, 2]]);
    assert.deepStrictEqual(Object.keys(r.body.job).sort(), ['files', 'id', 'label', 'message', 'model', 'people', 'reason', 'skipped', 'state']);
    const grant = r.body.grant;
    await otherModel.settled();
    r = await call('GET', '/api/peoplepacks/prepare');
    assert.deepStrictEqual([r.body.job.state, r.body.job.files, r.body.job.label], ['done', { done: 7, total: 7 }, 'Best']);
    r = await call('POST', '/api/peoplepacks/prepare/cancel', {});
    assert.strictEqual(r.body.job.state, 'done', 'cancel after the end changes nothing');

    // The grant stands in for the password once, for these people and models only.
    r = await call('POST', '/api/peoplepacks/export', { personIds: [ana], options: { fingerprints: [IR50, IR101] }, password: PW, fingerprintGrant: grant });
    assert.deepStrictEqual([r.status, r.body.code], [401, 'NEED_LIBRARY_PASSWORD'], 'a grant for other people');
    r = await call('POST', '/api/peoplepacks/export', { personIds: ids, options: { fingerprints: [IR50, IR101] }, password: PW, fingerprintGrant: grant });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(r.body.counts.models.map(m => [m.id, m.label, m.people, m.none]), [[IR50, 'Standard', 2, 0], [IR101, 'Best', 2, 0]]);
    const pack = await peoplepack.openPack(fs.readFileSync(target), PW);
    assert.deepStrictEqual([...new Set(pack.vectors.map(v => v.model))].sort(), [IR50, IR101].sort());
    r = await call('POST', '/api/peoplepacks/export', { personIds: ids, options: { fingerprints: [IR50, IR101] }, password: PW, fingerprintGrant: grant });
    assert.deepStrictEqual([r.status, r.body.code], [401, 'NEED_LIBRARY_PASSWORD'], 'a used grant');
    // A ready cache: prepare starts nothing but still checks the password and gives a grant.
    r = await call('POST', '/api/peoplepacks/prepare', { personIds: ids, models: 'both', libraryPassword: LIB });
    assert.deepStrictEqual([r.status, r.body.ready, r.body.started, typeof r.body.grant], [200, true, false, 'string']);
    // A lock drops every grant.
    const g2 = r.body.grant;
    svc.onVaultLocked(); vault._locked = true;
    for (const [m, p, b] of [['POST', '/api/peoplepacks/prepare', { personIds: ids, models: 'both' }], ['GET', '/api/peoplepacks/prepare'], ['POST', '/api/peoplepacks/prepare/cancel', {}]]) {
      const x = await call(m, p, b);
      assert.deepStrictEqual([x.status, x.body.code], [423, 'VAULT_LOCKED'], `${m} ${p}`);
    }
    vault._locked = false; svc.onVaultUnlocked();
    gate._reset();

    // Not downloaded: nothing starts, the page is told which keeper to fetch.
    gate._setForTest({ encrypted: () => false });
    present.delete('face:keeper-ir101');
    sql().prepare('DELETE FROM face_export_cache').run();
    r = await call('POST', '/api/peoplepacks/prepare', { personIds: ids, models: [IR50, IR101] });
    assert.deepStrictEqual([r.status, r.body.started, r.body.needsDownload, r.body.models[0].downloaded], [200, false, 'ir101', false]);
    void g2;
    // Cross-site writes refused.
    const x = await fetch(base + '/api/peoplepacks/prepare', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'http://evil.example' }, body: '{}' });
    assert.strictEqual(x.status, 403);
  } finally {
    gate._reset();
    vault._locked = false;
    server._setPeoplePackSaveDialogForTest(null);
    await new Promise((resolve) => srv.close(resolve));
  }
});

test('the fingerprint grant: never renewed without the password, one live at a time, held by one export at a time, given back when not saved', async () => {
  resetLibrary();
  const server = require('../server/index');
  const routes = require('../server/peoplepack-routes');
  const gate = require('../lib/share/gate');
  const srv = await new Promise((resolve) => { const s = server.app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${srv.address().port}`;
  const call = async (method, p, b) => {
    const r = await fetch(base + p, { method, headers: b ? { 'Content-Type': 'application/json' } : {}, body: b ? JSON.stringify(b) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const LIB = 'library secret 42';
  const target = path.join(tmp, 'out', 'grant.vaultpeople');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  // Save As stand-in that stays open until the test answers it.
  const open = [];
  server._setPeoplePackSaveDialogForTest((res, name, onClose) => {
    open.push((out) => onClose({ code: 0, out, errOut: '', finish: (s, b) => res.status(s).json(b) }));
  });
  const waitOpen = async (n) => { for (let i = 0; i < 200 && open.length < n; i++) await new Promise(r => setTimeout(r, 5)); assert.strictEqual(open.length, n, 'the save window did not open'); };
  let now = 5e12;
  routes._setGrantClockForTest(() => now);
  try {
    const { ana, bo } = await sender();
    const ids = [ana, bo];
    const models = [IR50, IR101];
    gate._reset();
    gate._setForTest({ encrypted: () => true, verify: (p) => p === LIB, now: () => 1e6 });
    let r = await call('POST', '/api/peoplepacks/prepare', { personIds: ids, models, libraryPassword: LIB });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const g1 = r.body.grant;
    assert.strictEqual(typeof g1, 'string');
    await otherModel.settled();
    const exportBody = (grant) => ({ personIds: ids, options: { fingerprints: models }, password: PW, fingerprintGrant: grant });

    // (a) A grant is not renewable: prepare with it goes on and answers the SAME token.
    now += 10 * 60 * 1000;
    r = await call('POST', '/api/peoplepacks/prepare', { personIds: ids, models, fingerprintGrant: g1 });
    assert.deepStrictEqual([r.status, r.body.grant], [200, g1], 'a grant gave a new grant');
    // Its 15 minutes run from the password check, not from that prepare.
    now += 5 * 60 * 1000;
    r = await call('POST', '/api/peoplepacks/prepare', { personIds: ids, models, fingerprintGrant: g1 });
    assert.deepStrictEqual([r.status, r.body.code], [401, 'NEED_LIBRARY_PASSWORD'], 'prepare kept an expired grant alive');
    r = await call('POST', '/api/peoplepacks/export', exportBody(g1));
    assert.deepStrictEqual([r.status, r.body.code], [401, 'NEED_LIBRARY_PASSWORD'], 'an expired grant still exported');
    assert.strictEqual(open.length, 0);

    // A new token only after the password; it revokes the older one.
    r = await call('POST', '/api/peoplepacks/prepare', { personIds: ids, models, libraryPassword: LIB });
    const g2 = r.body.grant;
    r = await call('POST', '/api/peoplepacks/prepare', { personIds: ids, models, libraryPassword: LIB });
    const g3 = r.body.grant;
    assert.ok(g2 && g3 && g2 !== g3 && g2 !== g1);
    r = await call('POST', '/api/peoplepacks/export', exportBody(g2));
    assert.deepStrictEqual([r.status, r.body.code], [401, 'NEED_LIBRARY_PASSWORD'], 'an older grant outlived a newer one');

    // (b) One export at a time: the second, sent while the first's window is open, is refused.
    const first = call('POST', '/api/peoplepacks/export', exportBody(g3));
    await waitOpen(1);
    r = await call('POST', '/api/peoplepacks/export', exportBody(g3));
    assert.deepStrictEqual([r.status, r.body.code], [409, 'GRANT_BUSY'], 'two exports shared one grant');
    assert.strictEqual(open.length, 1, 'the second export opened a window');
    // Canceled: the grant comes back for another try, no password typed again.
    open.shift()('::CANCEL::');
    assert.deepStrictEqual((await first).body, { canceled: true });
    // A path Vault will not write to: given back too.
    let next = call('POST', '/api/peoplepacks/export', exportBody(g3));
    await waitOpen(1);
    open.shift()(path.join(tmp, 'out', 'grant.txt'));
    assert.strictEqual((await next).body.code, 'BAD_PATH');
    // Written: used up, and it was the only live token.
    next = call('POST', '/api/peoplepacks/export', exportBody(g3));
    await waitOpen(1);
    open.shift()(target);
    r = await next;
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.ok(fs.existsSync(target));
    r = await call('POST', '/api/peoplepacks/export', exportBody(g3));
    assert.deepStrictEqual([r.status, r.body.code], [401, 'NEED_LIBRARY_PASSWORD'], 'a used grant');
    r = await call('POST', '/api/peoplepacks/prepare', { personIds: ids, models, fingerprintGrant: g3 });
    assert.deepStrictEqual([r.status, r.body.code], [401, 'NEED_LIBRARY_PASSWORD'], 'prepare took a used grant');

    // Given back after a cancel still ends where the password check said: no extra time.
    r = await call('POST', '/api/peoplepacks/prepare', { personIds: ids, models, libraryPassword: LIB });
    const g4 = r.body.grant;
    now += 14 * 60 * 1000;
    next = call('POST', '/api/peoplepacks/export', exportBody(g4));
    await waitOpen(1);
    now += 2 * 60 * 1000;   // the window stayed open past the 15 minutes
    open.shift()('::CANCEL::');
    assert.deepStrictEqual((await next).body, { canceled: true });
    r = await call('POST', '/api/peoplepacks/export', exportBody(g4));
    assert.deepStrictEqual([r.status, r.body.code], [401, 'NEED_LIBRARY_PASSWORD'], 'a cancel stretched the grant');

    // A newer password check while an export holds the grant: that export writes nothing.
    r = await call('POST', '/api/peoplepacks/prepare', { personIds: ids, models, libraryPassword: LIB });
    const g5 = r.body.grant;
    fs.rmSync(target, { force: true });
    next = call('POST', '/api/peoplepacks/export', exportBody(g5));
    await waitOpen(1);
    r = await call('POST', '/api/peoplepacks/prepare', { personIds: ids, models, libraryPassword: LIB });
    const g6 = r.body.grant;
    open.shift()(target);
    r = await next;
    assert.deepStrictEqual([r.status, r.body.code], [401, 'NEED_LIBRARY_PASSWORD'], 'a revoked grant wrote a pack');
    assert.ok(!fs.existsSync(target));
    r = await call('POST', '/api/peoplepacks/export', exportBody(g5));
    assert.strictEqual(r.status, 401, 'a revoked grant came back');
    // The newer one works.
    next = call('POST', '/api/peoplepacks/export', exportBody(g6));
    await waitOpen(1);
    open.shift()(target);
    assert.strictEqual((await next).status, 200);
  } finally {
    routes._setGrantClockForTest(null);
    gate._reset();
    server._setPeoplePackSaveDialogForTest(null);
    await new Promise((resolve) => srv.close(resolve));
  }
});

/* ── Round trip ──────────────────────────────────────────────────────── */

test('round trip: both models out of an IR-50 library, into an IR-101 library: the question comes from the Best vector', async () => {
  resetLibrary();
  const { ana } = await sender();
  await prepareDone([[ana]]);
  const built = exporter.buildPack({ personIds: [ana], fingerprints: 'both' });
  const file = await peoplepack.sealPack(built.pack, PW);

  // The receiver: a library on Best with Ana's face, unnamed, in two files.
  resetLibrary();
  svc.updateSettings({ model: 'ir101' });
  const r1 = addMedia('r1_p1v4.jpg'), r2 = addMedia('r2_p1v5.jpg');
  await index();
  assert.deepStrictEqual(q('SELECT DISTINCT model FROM face_groups').map(r => r.model), ['stub-ir101']);
  await svc.sortPeopleNow();
  const unnamed = one('SELECT cluster_id FROM face_groups WHERE media_id = ?', r1).cluster_id;
  assert.ok(unnamed && unnamed === one('SELECT cluster_id FROM face_groups WHERE media_id = ?', r2).cluster_id);
  const opened = await peoplepack.openPack(file, PW);
  const pv = importer.preview(opened);
  assert.strictEqual(pv.counts.fingerprints.peopleForMyModel, 1);
  applyQ(opened, {}, { preview: pv });
  const anaHere = one("SELECT id FROM face_people WHERE name = 'Ana'").id;
  assert.ok(one('SELECT COUNT(*) AS n FROM face_pack_refs WHERE person_id = ? AND model = ?', anaHere, IR101).n > 0);
  // Adding checks nothing; the user's "Check fingerprints" step makes the Best fingerprint take part.
  require('../lib/peoplepack/fp-check').checkNow();
  store.bumpPeople();
  await svc.sortPeopleNow();
  const pair = one('SELECT * FROM face_person_suggestions WHERE a = ? AND b = ?', Math.min(unnamed, anaHere), Math.max(unnamed, anaHere));
  assert.ok(pair, 'no "Same person?" question from the Best fingerprint');
  assert.notStrictEqual(one('SELECT cluster_id FROM face_groups WHERE media_id = ?', r1).cluster_id, anaHere, 'a pack fingerprint joined a face by itself');
});
