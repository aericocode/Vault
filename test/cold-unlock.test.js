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
  fs.rmSync(e.dest);
  fs.writeFileSync(e.dest, good);       // a new file (new inode): not trusted until checked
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

test('model files: the check waits for the first page (setPageWait) only when there is something to check', async () => {
  const det = crypto.randomBytes(1024);
  const entries = modelEntries(path.join(tmp, 'm-page'), { 'face:detect': det });
  fs.writeFileSync(entries[0].dest, det);
  const log = [];
  const svc = serviceOver(entries, log);
  let open;
  const page = new Promise(r => { open = r; });
  faces.setPageWait(() => { log.push('page?'); return page; });
  try {
    const done = svc.verifyModels();
    await flush(); await flush();
    assert.deepStrictEqual(log, ['page?'], 'nothing read before the first page');
    open();
    await done;
    assert.deepStrictEqual(log, ['page?', 'verify', 'verified']);
    log.length = 0;
    await svc.verifyModels();
    assert.deepStrictEqual(log, [], 'nothing left to check: no wait, no read');
  } finally { faces.setPageWait(null); }
});

test('settle.whenPage: the first page, the gate or the end of the session lets it go; at most capMs; no session: at once', async () => {
  const timers = [];
  let t = 0;
  const s = createSettle({ minMs: 1000, graceMs: 500, maxMs: 5000, now: () => t,
    setTimer: (fn, ms) => { const h = { at: t + ms, fn }; timers.push(h); return h; },
    clearTimer: (h) => { const i = timers.indexOf(h); if (i >= 0) timers.splice(i, 1); } });
  const advance = (ms) => { t += ms; for (const h of timers.filter(x => x.at <= t)) { timers.splice(timers.indexOf(h), 1); h.fn(); } };
  let a = false;
  await s.whenPage(100).then(() => { a = true; });
  assert.ok(a, 'no session: at once');
  s.begin();
  let b = false, c = false;
  s.whenPage(10000).then(() => { b = true; });
  s.whenPage(200).then(() => { c = true; });
  await flush();
  assert.deepStrictEqual([b, c], [false, false]);
  advance(200); await flush();
  assert.deepStrictEqual([b, c], [false, true], 'the cap');
  s.notePage(); await flush();
  assert.strictEqual(b, true, 'the first page');
  let d = false;
  await s.whenPage(10000).then(() => { d = true; });
  assert.ok(d, 'after the page: at once');
  s.end();
  s.begin();
  let e = false;
  s.whenPage(10000).then(() => { e = true; });
  s.end(); await flush();
  assert.ok(e, 'a lock lets it go');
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
  assert.match(coll, /Library\.afterPicturesIn\(\) : Promise\.resolve\(\);\r?\n\s*after\.then\(\(\) => loadCollections\(\)\);/);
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
