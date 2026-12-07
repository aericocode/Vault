'use strict';
/**
 * The first unlock on a cold slow drive: nothing heavy between Unlock and the
 * first page of pictures, and no long hold of the server after it.
 *
 * - Face model files: their hash is checked off the main thread, never inside
 *   a status read, and nothing is ready (or loaded) before it passed; a
 *   corrupt file is still refused.
 * - The people sorting job and the model switch after a start or an unlock
 *   wait for the quiet start (lib/settle.js); a lock drops them and the next
 *   unlock asks again.
 * - Collection totals, the faces counts and the gamify top file read the
 *   per-file index (library-index.js ITEM_INDEX) instead of media rows, with
 *   the same answers as before, with or without the index.
 * - The library-wide counts (facets) let other requests through between
 *   statements and still answer for one library version.
 */
require('./helpers/no-real-lm');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-cold-unlock-'));
process.env.VAULT_DB = path.join(tmp, 'library.db');
process.env.VAULT_SETTINGS_FILE = path.join(tmp, 'settings.json');
process.env.VAULT_THUMBS = path.join(tmp, 'thumbs');
process.env.VAULT_OFFLINE = '1';
process.env.FACE_MODEL_DIR = path.join(tmp, 'models');
delete process.env.VAULT_DB_PASSWORD;

const db = require('../lib/database');
const idx = require('../lib/library-index');
const { createSettle } = require('../lib/settle');
const download = require('../lib/faces/download');
const faces = require('../lib/faces/service');
const store = require('../lib/faces/store');
const people = require('../lib/faces/people');
const facets = require('../lib/library-facets');
const gamify = require('../lib/gamify');
const { createEngine } = require('../lib/faces/engine');

test.before(() => { db.init(); idx.createMissingIndexes(db.get(), { log: () => {} }); });
test.after(() => {
  db.close();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
});

const raw = () => db.get();
const flush = () => new Promise(r => setImmediate(r));
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
let seq = 0;
function insert(fields) {
  const f = { filepath: `/cold/${++seq}-${fields.media_type || 'x'}`, filename: `${seq}`, ...fields };
  const cols = Object.keys(f);
  return Number(raw().prepare(`INSERT INTO media (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
    .run(...cols.map(c => f[c])).lastInsertRowid);
}

/** Run fn with the per-file index dropped (the answers before it is built), then build it again. */
function withoutItemIndex(fn) {
  raw().exec(`DROP INDEX ${idx.ITEM_INDEX}`);
  try { return fn(); } finally { idx.createMissingIndexes(raw(), { log: () => {} }); }
}
async function withoutItemIndexAsync(fn) {
  raw().exec(`DROP INDEX ${idx.ITEM_INDEX}`);
  try { return await fn(); } finally { idx.createMissingIndexes(raw(), { log: () => {} }); }
}

/* ── A. face model files ─────────────────────────────────────────────── */

function modelEntries(dir, bytes) {
  fs.mkdirSync(dir, { recursive: true });
  return Object.entries(bytes).map(([key, b]) => ({
    key, url: `https://example.invalid/${key}`, sha256: sha(b), size: b.length, dest: path.join(dir, `${key.replace(':', '-')}.onnx`),
  }));
}

test('model files: a status read never hashes; the check runs in pieces with the server free between them', async () => {
  const big = crypto.randomBytes(6 * 1024 * 1024);   // six 1 MB pieces
  const [e] = modelEntries(path.join(tmp, 'm-pieces'), { 'face:detect': big });
  fs.writeFileSync(e.dest, big);
  const opened = [];
  const realOpen = fs.promises.open;
  fs.promises.open = async (...a) => { opened.push(a[0]); return realOpen(...a); };
  try {
    assert.strictEqual(download.fileState(e), 'unchecked');
    assert.strictEqual(download.createFileModelStore(() => [e]).status().ready, false, 'not ready before its hash passed');
    assert.deepStrictEqual(opened, [], 'fileState and status() read nothing');
    let turns = 0;
    let on = true;
    const spin = () => { if (!on) return; turns++; setImmediate(spin); };
    setImmediate(spin);
    // Two at once read the file once.
    const [a, b] = await Promise.all([download.verifyEntry(e), download.verifyEntry(e)]);
    on = false;
    assert.deepStrictEqual([a, b], ['ok', 'ok']);
    assert.strictEqual(opened.length, 1, 'one read for two callers');
    assert.ok(turns >= 3, `other work ran while it hashed (${turns} turns)`);
    assert.strictEqual(download.fileState(e), 'ok');
    assert.strictEqual(opened.length, 1, 'remembered in this process');
  } finally { fs.promises.open = realOpen; }
});

test('model files: a corrupt file of the right size is still refused, and a replaced file is checked again', async () => {
  const good = crypto.randomBytes(4096);
  const [e] = modelEntries(path.join(tmp, 'm-corrupt'), { 'face:embed': good });
  const bad = Buffer.from(good); bad[7] ^= 1;
  fs.writeFileSync(e.dest, bad);
  const ms = download.createFileModelStore(() => [e]);
  assert.strictEqual(ms.status().reasons['face:embed'], 'unchecked');
  await ms.verify();
  assert.deepStrictEqual([ms.status().ready, ms.status().reasons], [false, { 'face:embed': 'corrupt' }]);
  // A new file renamed over the old one (as a download does): written while the
  // old one still exists, so it has a new inode. Deleting first and writing at
  // the same path can get the freed inode back on Linux, and with a coarse
  // clock the same mtime, which is the same key.
  fs.writeFileSync(`${e.dest}.new`, good);
  fs.renameSync(`${e.dest}.new`, e.dest);   // not trusted until checked
  assert.strictEqual(ms.status().reasons['face:embed'], 'unchecked');
  await ms.verify();
  assert.strictEqual(ms.status().ready, true);
});

function serviceOver(entries, log, extra = {}) {
  const fileStore = download.createFileModelStore(() => entries);
  const modelStore = {
    entries: fileStore.entries,
    status: () => fileStore.status(),
    verify: async () => { log.push('verify'); await fileStore.verify(); log.push('verified'); },
  };
  return faces.createService({
    modelStore,
    engineFactory: () => { log.push('engine'); return createEngine({ backend: 'stub' }); },
    isVaultLocked: () => false,
    fileExists: () => true,
    ...extra,
  });
}

test('model files: no engine is made for a search before the hash passed; a corrupt file never reaches one', async () => {
  const det = crypto.randomBytes(2048), emb = crypto.randomBytes(3072);
  const okEntries = modelEntries(path.join(tmp, 'm-svc-ok'), { 'face:detect': det, 'face:embed': emb });
  fs.writeFileSync(okEntries[0].dest, det);
  fs.writeFileSync(okEntries[1].dest, emb);
  const log = [];
  const svc = serviceOver(okEntries, log);
  const m = svc.models();
  assert.deepStrictEqual([m.ready, m.checking], [false, true], 'present but not checked: not ready yet');
  await svc.searchImage({ buffer: Buffer.from('not a picture'), contentType: 'image/png' }).catch(() => {});
  assert.ok(log.indexOf('verified') >= 0 && log.indexOf('verified') < log.indexOf('engine'), log.join(' '));
  assert.strictEqual(svc.models().ready, true);

  const badEntries = modelEntries(path.join(tmp, 'm-svc-bad'), { 'face:detect': det, 'face:embed': emb });
  fs.writeFileSync(badEntries[0].dest, det);
  const flipped = Buffer.from(emb); flipped[0] ^= 0x80;
  fs.writeFileSync(badEntries[1].dest, flipped);
  const log2 = [];
  const svc2 = serviceOver(badEntries, log2);
  await assert.rejects(svc2.searchImage({ buffer: Buffer.from('x'), contentType: 'image/png' }), { code: 'FACE_MODELS_MISSING' });
  assert.ok(!log2.includes('engine'), 'never an engine over a corrupt file');
  assert.deepStrictEqual(svc2.models().reasons, { 'face:embed': 'corrupt' });
});

test('model files: a request starts the check at once and waits only for it; callers at the same time share one read', async () => {
  const det = crypto.randomBytes(3 * 1024 * 1024), emb = crypto.randomBytes(2048);
  const entries = modelEntries(path.join(tmp, 'm-now'), { 'face:detect': det, 'face:embed': emb });
  fs.writeFileSync(entries[0].dest, det);
  fs.writeFileSync(entries[1].dest, emb);
  const svc = serviceOver(entries, []);
  // A fresh process: the files are good, only not checked yet.
  assert.strictEqual(svc.models().checking, true);
  assert.ok(svc.modelId(), 'the id it will have, while the check is pending (stored face data reads on)');
  const opened = [];
  const realOpen = fs.promises.open;
  fs.promises.open = async (...x) => { opened.push(String(x[0])); return realOpen(...x); };
  try {
    const t0 = Date.now();
    // The model switch's gate job (whenReady), the status route and an engine, all at once.
    const [st] = await Promise.all([svc.statusChecked(), svc.verifyModels(), svc.verifyModels()]);
    assert.ok(Date.now() - t0 < 3000, 'no wait for a page');
    assert.strictEqual(st.modelsReady, true, 'the status never says "not ready" for good files');
    assert.deepStrictEqual(st.missing, []);
    assert.strictEqual(opened.filter(p => p === entries[0].dest).length, 1, 'one read of each file for every caller');
    assert.strictEqual(opened.filter(p => p === entries[1].dest).length, 1);
    opened.length = 0;
    await svc.statusChecked();
    assert.deepStrictEqual(opened, [], 'checked once per process');
  } finally { fs.promises.open = realOpen; }
  const routes = fs.readFileSync(path.join(__dirname, '..', 'server', 'faces-routes.js'), 'utf8');
  assert.ok(routes.includes("router.get('/faces/status', h(() => svc().statusChecked()));"), 'the status route waits for the check');
});

test('auto-index while a check is pending: queued when it passes, skipped with nothing written when it fails', async () => {
  const appSettings = require('../lib/app-settings');
  appSettings.set({ facesEnabled: true, facesAutoIndex: true });
  try {
    const det = crypto.randomBytes(1024), emb = crypto.randomBytes(1024);
    const run = async (good) => {
      const entries = modelEntries(path.join(tmp, `m-auto-${good}`), { 'face:detect': det, 'face:embed': emb });
      fs.writeFileSync(entries[0].dest, det);
      const second = Buffer.from(emb); if (!good) second[3] ^= 1;
      fs.writeFileSync(entries[1].dest, second);
      const svc = serviceOver(entries, []);
      const queued = [];
      svc._queue.enqueue = (items) => { queued.push(...items.map(i => i.id)); return { added: items.length }; };
      const id = insert({ media_type: 'video', duration_seconds: 10 });
      const skipped0 = svc._autoSkipped();
      assert.strictEqual(svc.models().checking, true);
      svc.autoEnqueue(id);
      assert.deepStrictEqual(queued, [], 'nothing queued before the check answered');
      await svc.verifyModels();
      for (let i = 0; i < 5; i++) await flush();
      const row = raw().prepare('SELECT faces_error, faces_indexed_at FROM media WHERE id = ?').get(id);
      return { queued, skipped: svc._autoSkipped() - skipped0, row, id };
    };
    const ok = await run(true);
    assert.deepStrictEqual([ok.queued, ok.skipped], [[ok.id], 0]);
    const bad = await run(false);
    assert.deepStrictEqual([bad.queued, bad.skipped], [[], 1], 'skipped, as if it had come with the models missing');
    assert.deepStrictEqual(bad.row, { faces_error: null, faces_indexed_at: null }, 'no error written on the file');
  } finally { appSettings.set({ facesEnabled: false, facesAutoIndex: false }); }
});

/* ── B. sorter and model switch after a start or an unlock ───────────── */

test('start jobs: the sorter and the model switch wait for the quiet start; a lock drops them, the next unlock asks again', async () => {
  const det = crypto.randomBytes(512);
  const entries = modelEntries(path.join(tmp, 'm-jobs'), { 'face:detect': det });
  fs.writeFileSync(entries[0].dest, det);
  const svc = serviceOver(entries, []);
  const kicks = [];
  svc._sorter.schedule = () => kicks.push('sorter.schedule');
  svc._sorter.kick = async () => { kicks.push('sorter'); };
  svc._modelSwitch.schedule = () => kicks.push('switch.schedule');
  svc._modelSwitch.kickNow = async () => { kicks.push('switch'); };
  const timers = [];
  let t = 0;
  let locked = false;
  const s = createSettle({ minMs: 1000, graceMs: 0, maxMs: 1000, now: () => t, isLocked: () => locked,
    setTimer: (fn, ms) => { const h = { at: t + ms, fn }; timers.push(h); return h; },
    clearTimer: (h) => { const i = timers.indexOf(h); if (i >= 0) timers.splice(i, 1); } });
  const advance = (ms) => { t += ms; for (const h of timers.filter(x => x.at <= t)) { timers.splice(timers.indexOf(h), 1); h.fn(); } };
  faces.setStartGate((name, job) => s.after(name, job));
  try {
    s.begin();
    svc.onVaultUnlocked();
    await flush();
    assert.deepStrictEqual(kicks, [], 'nothing before the gate');
    locked = true; s.end(); svc.onVaultLocked();
    advance(5000); await flush();
    assert.deepStrictEqual(kicks, [], 'a lock before the gate drops them');
    locked = false; s.begin(); svc.onVaultUnlocked();
    svc.onVaultUnlocked();   // asked twice: still once each
    advance(1000);
    for (let i = 0; i < 6; i++) await flush();
    assert.deepStrictEqual(kicks, ['sorter', 'switch'], 'after the gate, one at a time, once each');
  } finally { faces.setStartGate(null); }
  // Without a gate (tests, tools): at once, as before.
  kicks.length = 0;
  svc.startJobs();
  assert.deepStrictEqual(kicks, ['sorter.schedule', 'switch.schedule']);
});

/* ── D. collection totals ────────────────────────────────────────────── */

test('collection totals: the same with and without the per-file index, after add, remove, trash, a new length and nesting', () => {
  const v1 = insert({ media_type: 'video', duration_seconds: 100.4 });
  const v2 = insert({ media_type: 'video', duration_seconds: null });
  const a1 = insert({ media_type: 'audio', duration_seconds: 50 });
  const i1 = insert({ media_type: 'image' });
  const d1 = insert({ media_type: 'document', duration_seconds: 9 });
  const folder = db.createCollection('Cold box', { kind: 'folder' }).id;
  const inner = db.createCollection('Cold inner', { parentId: folder }).id;
  const sub = db.createCollection('Cold sub', { kind: 'folder', parentId: folder }).id;
  const deep = db.createCollection('Cold deep', { parentId: sub }).id;
  db.addToCollection(inner, [v1, v2, i1, d1]);
  db.addToCollection(deep, [v1, a1]);
  const snap = () => {
    const list = Object.fromEntries(db.getCollections().filter(c => [folder, inner, sub, deep].includes(c.id))
      .map(c => [c.id, { item_count: c.item_count, listed_count: c.listed_count, timed_count: c.timed_count, total_seconds: c.total_seconds, unknown_seconds_count: c.unknown_seconds_count, skipped_count: c.skipped_count }]));
    return { list, lengths: [folder, inner, sub, deep].map(id => db.collectionLength(id)), skips: db.collectionLengthWithSkips(inner, [v1]) };
  };
  const same = (label) => {
    assert.ok(idx.itemIndexReady(raw()), 'the index is there');
    const fast = snap();
    // Dropped under a connection that saw it: the reads fall back on their own ("no such index").
    const slow = withoutItemIndex(() => { const r = snap(); assert.ok(!idx.itemIndexReady(raw()), 'answered without it'); return r; });
    assert.deepStrictEqual(fast, slow, label);
    return fast;
  };
  let s = same('start');
  assert.strictEqual(s.lengths[0].total_seconds, 150);
  db.addToCollection(deep, [v2]);
  same('add');
  db.removeFromCollection(inner, [v1]);
  same('remove');
  raw().prepare('UPDATE media SET user_trashed = 1 WHERE id = ?').run(a1);
  s = same('trash');
  assert.strictEqual(s.lengths[0].total_seconds, 100);
  raw().prepare('UPDATE media SET duration_seconds = 30 WHERE id = ?').run(v2);   // probed again
  s = same('new length');
  assert.strictEqual(s.lengths[0].total_seconds, 130);
  db.updateCollection(deep, { parent_id: null });   // moved out of the folder
  s = same('nesting');
  assert.strictEqual(s.lengths[0].total_seconds, 30);
});

test('collection totals and the faces counts read the per-file index, never a media row per item', () => {
  const plan = (sql, ...args) => raw().prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map(r => r.detail).join(' | ');
  const coll = db.createCollection('Plan').id;
  const folder = db.createCollection('Plan box', { kind: 'folder' }).id;
  for (const id of [coll, folder]) {
    const fake = db.get().prepare.bind(db.get());
    let seen = null;
    db.get().prepare = (sql) => { if (/collection_items ci|FROM ids/.test(sql) && /SUM|COUNT/i.test(sql)) seen = sql; return fake(sql); };
    try { db.collectionLength(id); } finally { delete db.get().prepare; }
    assert.ok(seen, 'the length statement');
    const p = plan(seen, id);
    assert.match(p, new RegExp(`SEARCH m USING COVERING INDEX ${idx.ITEM_INDEX} \\(id=\\?`), p);
    assert.doesNotMatch(p, /SCAN m\b|SEARCH m USING INTEGER PRIMARY KEY/, p);
    assert.doesNotMatch(p, /SCAN ci\b/, `only the folder's own members: ${p}`);
  }
  // Faces counts and the people total: each file looked up in the index by id, never walked or read.
  const seen = [];
  const fake = db.get().prepare.bind(db.get());
  db.get().prepare = (sql) => { if (sql.includes(`INDEXED BY ${idx.ITEM_INDEX}`)) seen.push(sql); return fake(sql); };
  try { store.counts('stub-v1'); people.resetCaches(); people.total(); } finally { delete db.get().prepare; }
  assert.strictEqual(seen.length, 3, 'indexed, face counts, people total');
  for (const sql of seen) {
    const p = plan(sql, ...(sql.includes('?') ? ['stub-v1', 'stub-v1'] : []));
    assert.match(p, new RegExp(`SEARCH m USING COVERING INDEX ${idx.ITEM_INDEX} \\(id=\\?`), p);
    assert.doesNotMatch(p, /SCAN m\b|SEARCH m USING INTEGER PRIMARY KEY/, p);
  }
  // The sorter's own reads keep their plans (no index of this change takes them over): a page
  // of groups by id range, never a sort of every group.
  const build = plan('SELECT id FROM face_groups WHERE cluster_id IS NOT NULL AND hidden = 0 AND id > ? ORDER BY id LIMIT 64', 0);
  assert.match(build, /SEARCH face_groups USING INTEGER PRIMARY KEY \(rowid>\?\)/, build);
  assert.doesNotMatch(build, /TEMP B-TREE/, build);
});

/* ── E. faces counts ─────────────────────────────────────────────────── */

test('faces counts and people total: the same with and without the per-file index', () => {
  const M = 'stub-v1';
  const now = new Date().toISOString();
  const pa = Number(raw().prepare("INSERT INTO face_people (name, created_at, updated_at) VALUES ('Cold A', ?, ?)").run(now, now).lastInsertRowid);
  const pb = Number(raw().prepare('INSERT INTO face_people (created_at, updated_at) VALUES (?, ?)').run(now, now).lastInsertRowid);
  const files = [];
  for (let i = 0; i < 6; i++) files.push(insert({ media_type: i % 2 ? 'image' : 'video', faces_model: i === 5 ? 'other-model' : M, faces_indexed_at: now }));
  raw().prepare('UPDATE media SET user_trashed = 1 WHERE id = ?').run(files[1]);
  raw().prepare('UPDATE media SET user_trashed = NULL WHERE id = ?').run(files[2]);
  const g = raw().prepare(`INSERT INTO face_groups (media_id, appearances, first_time_s, best_time_s, best_bbox, det_score, model, hidden, cluster_id, created_at)
    VALUES (?, 1, 0, 0, '[0,0,1,1]', 0.9, ?, ?, ?, ?)`);
  g.run(files[0], M, 0, pa, now); g.run(files[0], M, 0, pb, now); g.run(files[1], M, 0, pb, now);
  g.run(files[2], M, 1, pa, now); g.run(files[3], M, 0, null, now); g.run(files[5], 'other-model', 0, pb, now);
  store.bump?.();
  const snap = () => {
    people.resetCaches();
    return { all: store.counts(null), model: store.counts(M), other: store.counts('other-model'), total: people.total() };
  };
  const fast = snap();
  const slow = withoutItemIndex(snap);
  assert.deepStrictEqual(fast, slow);
  assert.ok(fast.model.people >= 3 && fast.model.withFaces >= 2, JSON.stringify(fast));
});

/* ── F. gamify top file ──────────────────────────────────────────────── */

test('gamify top file: the same pick with and without the per-file index', () => {
  const ids = [insert({ media_type: 'video', user_rating: 5, view_count: 2 }), insert({ media_type: 'video', user_rating: 5, view_count: 7 }),
    insert({ media_type: 'image', user_rating: 5, view_count: 7, user_trashed: 1 }), insert({ media_type: 'video', user_rating: 5, view_count: 7 })];
  const pick = () => (gamify.getPublicStats().topItem || {}).id;
  const fast = pick();
  assert.strictEqual(fast, ids[3], 'most views, then the highest id; trash left out');
  assert.strictEqual(withoutItemIndex(pick), fast);
  const plan = raw().prepare("SELECT 1 FROM sqlite_master WHERE name = 'idx_gamify_events_type_created'").get();
  assert.ok(plan, 'gamify_events has its (type, time) index');
});

/* ── G. facets ───────────────────────────────────────────────────────── */

test('facets: other requests get through between statements; the counts are the same as one uninterrupted count', async () => {
  for (let i = 0; i < 30; i++) insert({ media_type: ['video', 'image', 'audio'][i % 3], user_rating: i % 6 || null, filesize_bytes: 1000 + (i % 4) });
  facets.reset();
  let turns = 0, on = true;
  const spin = () => { if (!on) return; turns++; setImmediate(spin); };
  setImmediate(spin);
  const paused = await facets.facets();
  on = false;
  assert.ok(turns >= 5, `the server was free between statements (${turns} turns)`);
  facets.reset();
  const slow = await withoutItemIndexAsync(() => facets.facets());   // the rating count without the per-file index
  assert.deepStrictEqual(slow, paused);
  facets.reset();
  const rows = raw().prepare(`SELECT COALESCE(user_rating, 0) AS r, count(*) AS n FROM media
    WHERE media_type IN ('video','audio','image','gif','mix') GROUP BY r`).all();
  const want = { unrated: 0, 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  for (const { r, n } of rows) { if (r === 0) want.unrated += n; for (let i = 1; i <= 5; i++) if (r >= i) want[i] += n; }
  assert.deepStrictEqual(paused.rating, want);
});

test('facets: a write during the count counts again, so the answer is one library version', async () => {
  facets.reset();
  const first = await facets.facets();
  facets.reset();
  let wrote = false;
  const p = facets.facets();
  setImmediate(() => { insert({ media_type: 'video', user_rating: 3 }); wrote = true; });
  const got = await p;
  assert.ok(wrote);
  assert.strictEqual(got.version, idx.version(raw()), 'labelled with the version it counted');
  assert.strictEqual(got.types.video, first.types.video + 1, 'and it includes the write');
  assert.strictEqual(got.rating[3], first.rating[3] + 1);
});

test('facets: a lock during the count answers the lock (423), and nothing is kept', async () => {
  facets.reset();
  const p = facets.facets();
  facets.reset();   // what the lock does (server/library-routes.js)
  await assert.rejects(p, (err) => err.status === 423 && err.code === 'VAULT_LOCKED');
  const again = await facets.facets();
  assert.ok(again.total > 0);
});

test('facets: requests that arrive while it counts share the one count', async () => {
  facets.reset();
  let n = 0;
  const realPrepare = raw().prepare.bind(raw());
  raw().prepare = (sql) => { if (/GROUP BY media_type/.test(sql) && /idx_media_type_size/.test(sql) && !/HAVING/.test(sql)) n++; return realPrepare(sql); };
  try {
    const [a, b, c] = await Promise.all([facets.facets(), facets.facetsBody(), facets.themes({})]);
    assert.ok(a && b && c);
    assert.strictEqual(n, 1, 'one count for three requests');
  } finally { delete raw().prepare; }
});

/* ── F. client boot calls ────────────────────────────────────────────── */

test('client: collections and saved games are read after the first screen of pictures (source check)', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'player-lib', f), 'utf8');
  const coll = read('collections.js');
  assert.ok(!/DOMContentLoaded', \(\) => \{ loadCollections\(\);/.test(coll), 'not at DOMContentLoaded any more');
  assert.match(coll, /Library\.afterPicturesIn\(\) : Promise\.resolve\(\);\r?\n\s*after\.then\(\(\) => collectionsReady\(\)\);/);
  const games = read('games/games.js');
  assert.match(games, /Library\.afterFirstPictures\(\) : Promise\.resolve\(\);\r?\n\s*after\.then\(\(\) => \{ if \(!gamesState\.savesLoaded\) gamesLoadSaves\(\); \}\);/);
  // Opening the Games tab before then still reads them at once.
  assert.match(games, /if \(!gamesState\.savesLoaded\) await gamesLoadSaves\(\);/);
});

test('facets: the rating count in ranges of a few files gives the same counts, ids sparse or not', async () => {
  insert({ id: 900000, media_type: 'video', user_rating: 4 });   // a far id: ranges go by files, not by id span
  insert({ id: 900001, media_type: 'mix', user_rating: null });
  facets.reset();
  const whole = await facets.facets();
  facets._tuning.ratingChunk = 3;
  try {
    facets.reset();
    let turns = 0, on = true;
    const spin = () => { if (!on) return; turns++; setImmediate(spin); };
    setImmediate(spin);
    const ranged = await facets.facets();
    on = false;
    assert.deepStrictEqual(ranged.rating, whole.rating);
    assert.deepStrictEqual(ranged, whole);
    assert.ok(turns > 15, `a turn between ranges (${turns})`);
  } finally { facets._tuning.ratingChunk = 20000; facets.reset(); }
});

test('faces counts are kept while nothing changed, and counted again after a trash (the library version)', () => {
  let clock = 1e6;
  const svc = serviceOver([], [], { now: () => clock });
  const id = insert({ media_type: 'video' });
  const c0 = svc.status().counts;
  const calls = [];
  const real = store.counts;
  store.counts = (...a) => { calls.push(a); return real(...a); };
  try {
    clock += 10000;
    assert.deepStrictEqual(svc.status().counts, c0);
    assert.strictEqual(calls.length, 0, 'nothing changed: kept, not counted again');
    raw().prepare('UPDATE media SET user_trashed = 1 WHERE id = ?').run(id);
    clock += 5000;   // past the short TTL, well inside the long one
    const c1 = svc.status().counts;
    assert.strictEqual(calls.length, 1, 'the trash moved the library version: counted again');
    assert.strictEqual(c1.eligible, c0.eligible - 1);
  } finally { store.counts = real; }
});

test('facets: after a lock no further statement runs (the lock is checked between steps)', async () => {
  facets.reset();
  const p = facets.facets();
  let after = 0;
  const realPrepare = raw().prepare.bind(raw());
  facets.reset();   // the lock (server/library-routes.js)
  raw().prepare = (sql) => { after++; return realPrepare(sql); };
  try {
    await assert.rejects(p, (err) => err.status === 423);
    assert.strictEqual(after, 0, 'nothing read after the lock');
  } finally { delete raw().prepare; }
});

/* ── Client: an empty first answer, and a click before the list is in ── */

const vm = require('node:vm');
const clientSrc = (f) => fs.readFileSync(path.join(__dirname, '..', 'player-lib', f), 'utf8');
/** The text of `f` from `from` up to (not including) `to`. */
function slice(f, from, to) {
  const src = clientSrc(f);
  const a = src.indexOf(from);
  const b = src.indexOf(to, a + from.length);
  assert.ok(a >= 0 && b > a, `${f}: ${from}`);
  return src.slice(a, b);
}

test('a start with no password builds the one-time indexes before the server answers pages', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
  const build = src.indexOf('if (!bootedLocked) libraryRoutes.prepareIndexes();');
  const listen = src.indexOf('app.listen(port, host,');
  assert.ok(build > 0 && listen > build, 'prepareIndexes (synchronous) runs before listen');
  // A locked start builds them in the unlock's step 3 (vault-unlock-steps.test.js).
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'lib', 'vault.js'), 'utf8'), /this\._buildMissingIndexes\(run\.db\);\r?\n\s*this\._finishUnlock\(run, pass\);/);
});

test('client: a first answer with nothing to draw lets what waits for the pictures go at once', () => {
  const code = slice('cards.js', 'function emptyStateHtml()', "document.addEventListener('click'")
    + slice('cards.js', 'let _firstTilesMarked = false;', '/* Tell Library once');
  const run = (lib, { html = '<div>none</div>' } = {}) => {
    let shown = 0, watched = 0;
    const grid = { classList: { add() {}, remove() {} }, dataset: {}, innerHTML: '' };
    const ctx = {
      Library: { ...lib, picturesShown: () => { shown++; }, pin() {} },
      document: { getElementById: (id) => (id === 'resultsGrid' ? grid : null) },
      performance: { mark() {} },
      watchFirstPictures: () => { watched++; },
      renderPagination() {},
      pageAnchor: 0, currentPage: 1,
    };
    vm.createContext(ctx);
    vm.runInContext(code + '; emptyStateHtml = () => ' + JSON.stringify(html) + ';', ctx);
    return { ctx, get shown() { return shown; }, get watched() { return watched; } };
  };
  // A search with no hits: the empty state is drawn, the gate opens.
  const none = run({ isEmptyResult: false, known: () => true, length: () => 0 });
  assert.strictEqual(none.ctx.renderEmptyState(), true);
  assert.strictEqual(none.shown, 1, 'zero hits: no pictures to wait for');
  // No query at all (the Collections home): a grid with no tiles.
  const home = run({ isEmptyResult: true, known: () => true, length: () => 0 }, { html: '' });
  home.ctx.markFirstTiles(0);
  assert.strictEqual(home.shown, 1);
  // A first page still waiting for its rows is not empty.
  const pending = run({ isEmptyResult: false, known: () => false, length: () => 0 });
  pending.ctx.markFirstTiles(0);
  assert.strictEqual(pending.shown, 0, 'not before the answer is in');
  // Tiles drawn: the pictures are watched, not skipped.
  const tiles = run({ isEmptyResult: false, known: () => true, length: () => 40 });
  tiles.ctx.markFirstTiles(40);
  assert.strictEqual(tiles.shown, 0);
  assert.strictEqual(tiles.watched, 1);
});

test('client: the collections list is read once at start, and a click before it is in waits for it', async () => {
  const code = slice('collections.js', '/* The first load of the list, shared', 'function collectionUndoGuard')
    .replace(/\r\n/g, '\n');
  let fetches = 0, release;
  const answer = new Promise(r => { release = r; });
  const ctx = {
    collectionsList: [],
    fetch: async () => { fetches++; await answer; return { json: async () => [{ id: 7, kind: 'folder' }] }; },
    fetchCollectionMembers: async () => {},
    renderCollectionHeader() {}, renderCollectionsTabBar() {},
    renderSelectionBar() {}, activeCollectionId: null, currentTab: 'library',
  };
  vm.createContext(ctx);
  vm.runInContext(code.replace('let collectionsList', 'var _unused') + '; this.getCollectionById = (id) => collectionsList.find(c => c.id === id);', ctx);
  // goTo, as now-playing.js has it, against these.
  const goSrc = slice('now-playing.js', 'async function goTo(cid) {', '/** Where the file plays from');
  const head = goSrc.slice(0, goSrc.indexOf('// The Collections tab is hidden'));
  vm.runInContext(head.replace('async function goTo', 'this.goToHead = async function') + 'return true; };', ctx);

  const click = ctx.goToHead(7);                 // before the boot read has come in
  const boot = ctx.collectionsReady();          // the boot read (after the first pictures)
  const again = ctx.collectionsReady();
  assert.strictEqual(boot, again, 'one shared load');
  release();
  assert.strictEqual(await click, true, 'the click waited for the list instead of being dropped');
  await boot;
  assert.strictEqual(fetches, 1, 'the list was read once');
  assert.strictEqual(await ctx.goToHead(8), false, 'a collection that is not there is still refused');
  assert.strictEqual(fetches, 1, 'and does not read the list again');
});

/* ── Only files whose hash matched reach an engine, extra keepers too ── */

test('model files: a corrupt extra keeper is never listed as usable nor handed to an engine', async () => {
  const det = crypto.randomBytes(2048), emb = crypto.randomBytes(3072), k50 = crypto.randomBytes(4096), k101 = crypto.randomBytes(5120);
  const entries = modelEntries(path.join(tmp, 'm-keepers'), {
    'face:detect': det, 'face:embed': emb, 'face:keeper-ir50': k50, 'face:keeper-ir101': k101,
  });
  for (const [e, b] of entries.map((e, i) => [e, [det, emb, k50, k101][i]])) fs.writeFileSync(e.dest, b);
  const bad = Buffer.from(k101); bad[7] ^= 0x01;
  fs.writeFileSync(entries[3].dest, bad);   // the right size, a wrong hash
  const fileStore = download.createFileModelStore(() => entries);
  // Not checked yet: nothing is usable, every place is still known.
  assert.deepStrictEqual(fileStore.status().paths, {});
  assert.deepStrictEqual(Object.keys(fileStore.status().allPaths).sort(), entries.map(e => e.key).sort());
  await fileStore.verify();
  const s = fileStore.status();
  assert.deepStrictEqual(s.reasons, { 'face:keeper-ir101': 'corrupt' });
  assert.deepStrictEqual(Object.keys(s.paths).sort(), ['face:detect', 'face:embed', 'face:keeper-ir50']);

  // The service: ready on the good keeper, and the engine never gets the bad one.
  const made = [];
  const log = [];
  const svc = serviceOver(entries, log, {
    engineFactory: (opts) => { made.push(opts); return createEngine({ backend: 'stub' }); },
  });
  const m = svc.models();
  assert.strictEqual(m.ready, true);
  assert.strictEqual(m.keeper, 'ir50');
  assert.ok(!('face:keeper-ir101' in m.paths), 'not listed as usable');
  await svc.searchImage({ buffer: Buffer.from('not a picture'), contentType: 'image/png' }).catch(() => {});
  assert.ok(made.length >= 1, 'an engine was made');
  for (const o of made) assert.ok(!('face:keeper-ir101' in (o.modelPaths || {})), 'never handed to an engine');
});

test('model files: while a check runs, an engine gets only the files already checked', async () => {
  const det = crypto.randomBytes(2048), emb = crypto.randomBytes(3072), k50 = crypto.randomBytes(4096), k101 = crypto.randomBytes(5120);
  const entries = modelEntries(path.join(tmp, 'm-keepers-pending'), {
    'face:detect': det, 'face:embed': emb, 'face:keeper-ir50': k50, 'face:keeper-ir101': k101,
  });
  entries.forEach((e, i) => fs.writeFileSync(e.dest, [det, emb, k50, k101][i]));
  // Every file the active keeper needs is checked; the other keeper is not yet.
  for (const e of entries.slice(0, 3)) assert.strictEqual(await download.verifyEntry(e), 'ok');
  const svc = serviceOver(entries, []);
  const m = svc.models();
  assert.strictEqual(m.ready, true);
  assert.strictEqual(m.keeper, 'ir50');
  assert.deepStrictEqual(Object.keys(m.paths).sort(), ['face:detect', 'face:embed', 'face:keeper-ir50']);
});

test('engine: an extra keeper is taken only when its hash matched in this process, whoever hands it in', async () => {
  const models = require('../lib/faces/models');
  const dir = path.join(tmp, 'm-engine');
  fs.mkdirSync(dir, { recursive: true });
  const file = (key) => path.join(dir, models.FACE_MODELS[key].file);
  // Stand-ins for the files the engine itself needs (it only looks that they exist).
  for (const k of ['face:detect', 'face:embed', 'face:keeper-ir50']) fs.writeFileSync(file(k), 'x');
  // The other keeper at its real size (sparse zeros): exists, right size, wrong hash.
  const k101 = file('face:keeper-ir101');
  fs.closeSync(fs.openSync(k101, 'w'));
  fs.truncateSync(k101, models.FACE_MODELS['face:keeper-ir101'].bytes);
  const paths = Object.fromEntries(['face:detect', 'face:embed', 'face:keeper-ir50', 'face:keeper-ir101'].map(k => [k, file(k)]));
  const ir101 = models.KEEPERS.ir101.modelId;
  const { _checkPaths } = require('../lib/faces/engine');

  // Not checked in this process: neither listed nor passed on to load.
  let eng = createEngine({ backend: 'onnx', modelPaths: paths, keeper: 'ir50' });
  assert.ok(!eng.keeperIds.includes(ir101));
  assert.ok(!('face:keeper-ir101' in _checkPaths(paths, 'ir50')));
  // Checked and corrupt: the same.
  const e = { key: 'face:keeper-ir101', dest: k101, size: models.FACE_MODELS['face:keeper-ir101'].bytes, sha256: models.FACE_MODELS['face:keeper-ir101'].sha256 };
  assert.strictEqual(await download.verifyEntry(e), 'corrupt');
  eng = createEngine({ backend: 'onnx', modelPaths: paths, keeper: 'ir50' });
  assert.ok(!eng.keeperIds.includes(ir101));
  assert.ok(!('face:keeper-ir101' in _checkPaths(paths, 'ir50')));
  // A file whose hash matched is taken (the check stood in for here).
  const real = download.fileState;
  download.fileState = (x) => (x.dest === k101 ? 'ok' : real(x));
  try {
    eng = createEngine({ backend: 'onnx', modelPaths: paths, keeper: 'ir50' });
    assert.ok(eng.keeperIds.includes(ir101));
    assert.strictEqual(_checkPaths(paths, 'ir50')['face:keeper-ir101'], k101);
  } finally { download.fileState = real; }
  fs.rmSync(k101, { force: true });
});
