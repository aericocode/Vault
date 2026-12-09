/**
 * Import from Stash, files not in Vault yet (lib/stash/plan.js, job.js,
 * server/stash-routes.js): the Look says how many are on this computer and
 * which Stash folders are not; a folder placed by hand (POST mapping) is
 * checked like any path from the page and shows how well it fits; "Add them
 * to Vault" (POST add-missing) records them in place with no AI scan, in
 * batches, and looks again so they are matched; cancel keeps what was added;
 * a duplicate group's shared note is counted once.
 */

'use strict';

require('./helpers/no-real-lm');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-stash-missing-'));
process.env.VAULT_DB = path.join(tmp, 'library.db');
process.env.VAULT_SETTINGS_FILE = path.join(tmp, 'settings.json');
process.env.VAULT_THUMBS = path.join(tmp, 'thumbs');
process.env.VAULT_OFFLINE = '1';
process.env.VAULT_STAGE_NO_MPV = '1';
process.env.VAULT_DISABLE_NATIVE_PICKER = '1';
process.env.VAULT_STASH_HOME = path.join(tmp, 'home');
delete process.env.VAULT_DB_PASSWORD;

const db = require('../lib/database');
const vault = require('../lib/vault');
const job = require('../lib/stash/job');
const importQueue = require('../lib/import-queue');
const { makeStash } = require('./helpers/stash-fixture');
const { app } = require('../server/index');

// Where Stash (in "Docker") keeps the files, and where they really are.
const NOWHERE = '/vault-test-nowhere/media';
const media = path.join(tmp, 'media');
const HOSTILE_DIR = '<img src=x onerror=alert(1)>';
let server, base;

function put(rel, bytes = 64) {
  const p = path.join(media, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, Buffer.alloc(bytes, 7));
  return p;
}

test.before(async () => {
  db.init();
  put('wall/a.mp4', 100);
  put('wall/b.mp4', 101);
  put('wall/c.jpg', 102);
  put('notes/readme.xyz', 103);
  // wall/gone.mp4 is in Stash but not on disk.
  const stashDir = path.join(tmp, 'home', '.stash');
  fs.mkdirSync(stashDir, { recursive: true });
  const s = makeStash(path.join(stashDir, 'stash-go.sqlite'));
  const root = s.folder(NOWHERE);
  const wall = s.folder(`${NOWHERE}/wall`);
  const notes = s.folder(`${NOWHERE}/notes`);
  s.db.prepare('UPDATE folders SET parent_folder_id = ? WHERE id IN (?, ?)').run(root, wall, notes);
  s.scene({ title: 'A', rating: 100 }, [s.file(wall, 'a.mp4', 100)]);
  s.scene({ title: 'B' }, [s.file(wall, 'b.mp4', 101)]);
  s.scene({ title: 'Gone' }, [s.file(wall, 'gone.mp4', 5)]);
  s.scene({ title: 'Text' }, [s.file(notes, 'readme.xyz', 103)]);
  s.image({ title: 'C' }, [s.file(wall, 'c.jpg', 102)]);
  // Another root, never placed.
  const other = s.folder('/vault-test-nowhere/other');
  s.scene({ title: HOSTILE_DIR }, [s.file(other, 'x.mp4', 9)]);
  s.close();
  fs.writeFileSync(path.join(stashDir, 'config.yml'), 'blobs_storage: FILESYSTEM\n');
  job._setForTest({ tempRoot: tmp });
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  vault._locked = false;
  await job.close();
  await new Promise((resolve) => server.close(resolve));
  db.close();
  require('./helpers/stash-fixture').cleanTemp(tmp)
});

const get = (p) => fetch(base + p);
const post = (p, body) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
const json = async (r, status = 200) => { const b = await r.json(); assert.strictEqual(r.status, status, JSON.stringify(b)); return b; };
async function until(states) {
  for (let i = 0; i < 600; i++) {
    const { job: j } = await json(await get('/api/stash/job'));
    if (j && states.includes(j.state)) return j;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('job did not settle');
}
const mediaCount = () => db.get().prepare('SELECT COUNT(*) AS n FROM media').get().n;

test('a Stash in "Docker": nothing here, its root folders listed; a folder placed by hand is checked, fits, and the files are added with no AI scan', async () => {
  await json(await get('/api/stash/find'));
  await json(await post('/api/stash/open', { from: 'found' }));
  let j = await until(['ready', 'failed']);
  assert.strictEqual(j.state, 'ready', JSON.stringify(j.error));
  let niv = j.look.notInVault;
  assert.strictEqual(niv.count, 6);
  assert.strictEqual(niv.addable, 0);
  assert.strictEqual(niv.unreachable, 6);
  assert.deepStrictEqual(niv.unreachableFolders, [{ folder: NOWHERE, count: 5 }, { folder: '/vault-test-nowhere/other', count: 1 }]);
  assert.deepStrictEqual(j.look.handMappings, []);
  assert.strictEqual((await json(await post('/api/stash/add-missing'), 409)).code, 'STASH_NOTHING_TO_ADD');

  // Refusals: every path from the page is checked.
  const bad = async (body, status, code) => assert.strictEqual((await json(await post('/api/stash/mapping', body), status)).code, code);
  await bad({ from: NOWHERE, to: 'relative/folder' }, 400, 'BAD_PATH');
  await bad({ from: NOWHERE, to: 42 }, 400, 'BAD_PATH');
  await bad({ from: NOWHERE, to: path.join(tmp, 'not-there') }, 404, 'STASH_FOLDER_NOT_FOUND');
  await bad({ from: NOWHERE, to: path.join(media, 'wall', 'a.mp4') }, 400, 'BAD_PATH');
  await bad({ from: '/somewhere/else', to: media }, 400, 'STASH_BAD_FOLDER');
  await bad({ from: 7, to: media }, 400, 'BAD_REQUEST');
  await bad({ from: 'a\u0000b', to: media }, 400, 'BAD_REQUEST');

  // The wrong folder: it shows at once.
  await json(await post('/api/stash/mapping', { from: NOWHERE, to: path.join(media, 'notes') }));
  j = await until(['ready', 'failed']);
  assert.deepStrictEqual(j.look.handMappings, [{ from: NOWHERE, to: path.join(media, 'notes'), found: 0, total: 5 }]);

  // The right one.
  await json(await post('/api/stash/mapping', { from: NOWHERE, to: media }));
  j = await until(['ready', 'failed']);
  assert.deepStrictEqual(j.look.handMappings, [{ from: NOWHERE, to: media, found: 4, total: 5 }]);
  niv = j.look.notInVault;
  assert.strictEqual(niv.addable, 3, 'a, b, c');
  assert.strictEqual(niv.unsupported, 1, 'readme.xyz');
  assert.strictEqual(niv.notThere, 1, 'gone.mp4: under the folder placed by hand, not there (the fit line says so)');
  assert.strictEqual(niv.missing, 0);
  assert.strictEqual(niv.unreachable, 1);
  assert.deepStrictEqual(niv.unreachableFolders, [{ folder: '/vault-test-nowhere/other', count: 1 }]);
  assert.ok(!j.look.mappings.some((m) => m.from === NOWHERE), 'a hand mapping is not listed as learned');
  assert.strictEqual(mediaCount(), 0, 'looking adds nothing');

  const enqueued = [];
  const realEnqueue = importQueue.enqueue;
  importQueue.enqueue = (item) => { enqueued.push(item); };
  try {
    const started = await json(await post('/api/stash/add-missing'));
    assert.ok(['adding', 'looking', 'ready'].includes(started.job.state));
    j = await until(['ready', 'failed', 'canceled']);
  } finally { importQueue.enqueue = realEnqueue; }
  assert.strictEqual(j.state, 'ready', JSON.stringify(j.error));
  assert.deepStrictEqual(j.added, { files: 3, already: 0, missing: 0, unsupported: 0, total: 3, canceled: false });
  assert.deepStrictEqual(enqueued, [], 'no AI scan');
  assert.strictEqual(mediaCount(), 3);
  assert.strictEqual(j.look.scenes.matched, 2);
  assert.strictEqual(j.look.scenes.byMapping, 2);
  assert.strictEqual(j.look.images.matched, 1);
  assert.strictEqual(j.look.notInVault.count, 3);
  assert.strictEqual(j.look.notInVault.addable, 0);
  assert.strictEqual(j.look.would.rating, 1);
  assert.strictEqual((await json(await post('/api/stash/add-missing'), 409)).code, 'STASH_NOTHING_TO_ADD');

  // Add to my library works on the files just added.
  await json(await post('/api/stash/apply', {}));
  j = await until(['done', 'failed']);
  assert.strictEqual(j.state, 'done', JSON.stringify(j.error));
  assert.strictEqual(j.result.ratings, 1);

  // Forget the folder: the files added stay in Vault.
  await json(await post('/api/stash/mapping', { from: NOWHERE, to: null }));
  j = await until(['ready', 'failed']);
  assert.deepStrictEqual(j.look.handMappings, []);
  assert.strictEqual(mediaCount(), 3);
  await json(await post('/api/stash/close'));
});

test('cancel while adding keeps what was added and the last look; Look again counts them', async () => {
  // A second Stash library on disk, same layout, opened directly.
  const dir = path.join(tmp, 'cancel');
  const files = [];
  for (let i = 0; i < 5; i++) { const p = path.join(dir, `f${i}.mp4`); fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(p, Buffer.alloc(50 + i)); files.push(p); }
  const s = makeStash(path.join(tmp, 'cancel.sqlite'));
  const folder = s.folder(dir);
  files.forEach((p, i) => s.scene({ title: `S${i}` }, [s.file(folder, path.basename(p), 50 + i)]));
  s.close();
  await job.open({ file: path.join(tmp, 'cancel.sqlite') });
  await job._waitForTest();
  assert.strictEqual(job.status().look.notInVault.addable, 5);
  const before = mediaCount();

  // Batches of 2; the cancel comes during the first, so the second never starts.
  const realAdd = require('../lib/import-add').addPaths;
  job._setForTest({ addBatch: 2, importAdd: () => ({ ...require('../lib/import-add'), addPaths: (p, o) => { job.cancel(); return realAdd(p, o); } }) });
  job.addMissing();
  await job._waitForTest();
  job._setForTest({ addBatch: undefined, importAdd: () => require('../lib/import-add') });
  let st = job.status();
  assert.strictEqual(st.state, 'canceled');
  assert.strictEqual(st.added.canceled, true);
  assert.strictEqual(st.added.files, 2);
  assert.ok(st.look, 'the last look is kept');
  assert.strictEqual(mediaCount(), before + 2, 'what was added stays');

  job.look();
  await job._waitForTest();
  st = job.status();
  assert.strictEqual(st.state, 'ready');
  assert.strictEqual(st.look.scenes.matched, 2);
  assert.strictEqual(st.look.notInVault.addable, 3);
  await job.close();
});

test('a duplicate group shares its notes: the Look counts the shared note once', async () => {
  const dir = path.join(tmp, 'dupes');
  fs.mkdirSync(dir, { recursive: true });
  const ids = [];
  for (const name of ['one.mp4', 'two.mp4']) {
    const p = path.join(dir, name);
    fs.writeFileSync(p, Buffer.alloc(70));
    ids.push(Number(db.get().prepare("INSERT INTO media (filepath, filename, media_type, filesize_bytes, dupe_group) VALUES (?, ?, 'video', 70, 4242)")
      .run(p, name).lastInsertRowid));
  }
  const s = makeStash(path.join(tmp, 'dupes.sqlite'));
  const folder = s.folder(dir);
  const t = s.tag('Beach');
  s.scene({ title: 'Same title', details: 'Same words', tags: [t] }, [s.file(folder, 'one.mp4', 70)]);
  s.scene({ title: 'Same title', details: 'Same words', tags: [t] }, [s.file(folder, 'two.mp4', 70)]);
  s.close();
  await job.open({ file: path.join(tmp, 'dupes.sqlite') });
  await job._waitForTest();
  const look = job.status().look;
  assert.strictEqual(look.scenes.matched, 2);
  assert.strictEqual(look.would.detailsNote, 1);
  assert.strictEqual(look.would.tagsNote, 1);
  job.apply({});
  await job._waitForTest();
  const r = job.status().result;
  assert.strictEqual(r.detailsNotes.added, 1, 'written once, as counted');
  assert.strictEqual(r.tagsNotes.added, 1);
  await job.close();
});

/* ── Face search on the added files: off by default ───────────────────── */

/** A small Stash with n files on this computer, none in Vault yet. */
function facesLibrary(tag, n) {
  const dir = path.join(tmp, `faces-${tag}`);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(tmp, `faces-${tag}.sqlite`);
  const s = makeStash(file);
  const folder = s.folder(dir);
  s.db.prepare('UPDATE folders SET created_at = ? WHERE id = ?').run(`2026-06-06T00:00:00Z#${tag}`, folder);
  for (let i = 0; i < n; i++) {
    fs.writeFileSync(path.join(dir, `${tag}${i}.mp4`), Buffer.alloc(300 + i));
    s.scene({ title: `${tag} ${i}` }, [s.file(folder, `${tag}${i}.mp4`, 300 + i)]);
  }
  s.close();
  return file;
}

function spyQueue() {
  const calls = { enqueue: [], skipped: [] };
  const real = { enqueue: importQueue.enqueue, notifySkipped: importQueue.notifySkipped };
  importQueue.enqueue = (item) => { calls.enqueue.push(item); };
  importQueue.notifySkipped = (item) => { calls.skipped.push(item); };
  calls.restore = () => Object.assign(importQueue, real);
  return calls;
}

test('Add them to Vault: by default nothing follows for faces or the AI scan; faces: true lets the usual face follow-up run', async () => {
  // Default (no faces in the body).
  await job.open({ file: facesLibrary('def', 2) });
  await job._waitForTest();
  let q = spyQueue();
  try {
    await json(await post('/api/stash/add-missing'));
    await until(['ready', 'failed', 'canceled']);
  } finally { q.restore(); }
  assert.strictEqual(job.status().added.files, 2);
  assert.deepStrictEqual(q.enqueue, [], 'no AI scan');
  assert.deepStrictEqual(q.skipped, [], 'no face search of new imports');

  // faces: false said out loud: the same.
  await job.open({ file: facesLibrary('off', 1) });
  await job._waitForTest();
  q = spyQueue();
  try {
    await json(await post('/api/stash/add-missing', { faces: false }));
    await until(['ready', 'failed', 'canceled']);
  } finally { q.restore(); }
  assert.deepStrictEqual([q.enqueue.length, q.skipped.length], [0, 0]);

  // faces: true: each new file goes to the done listeners as a fresh import
  // (the face auto-index hook acts on that), still no AI scan.
  await job.open({ file: facesLibrary('on', 3) });
  await job._waitForTest();
  q = spyQueue();
  try {
    await json(await post('/api/stash/add-missing', { faces: true }));
    await until(['ready', 'failed', 'canceled']);
  } finally { q.restore(); }
  assert.deepStrictEqual(q.enqueue, []);
  assert.strictEqual(q.skipped.length, 3);
  assert.ok(q.skipped.every((it) => it.fresh === true && Number.isInteger(it.id)));

  // A body that is not true or false is refused before anything is added.
  await job.open({ file: facesLibrary('bad', 1) });
  await job._waitForTest();
  const before = mediaCount();
  assert.strictEqual((await json(await post('/api/stash/add-missing', { faces: 'yes' }), 400)).code, 'BAD_REQUEST');
  assert.strictEqual(mediaCount(), before);
  await job.close();
});

test('addPaths: callers that do not say followUp behave exactly as before', () => {
  const importAdd = require('../lib/import-add');
  const dir = path.join(tmp, 'plain-add');
  fs.mkdirSync(dir, { recursive: true });
  const a = path.join(dir, 'p1.mp4');
  const b = path.join(dir, 'p2.mp4');
  fs.writeFileSync(a, Buffer.alloc(10));
  fs.writeFileSync(b, Buffer.alloc(11));
  const q = spyQueue();
  try {
    // Add only (as the add-paths route with analyse false, and the watchers): the done listeners hear of it.
    const r1 = importAdd.addPaths([a], { analyse: false });
    assert.strictEqual(r1.added.length, 1);
    assert.strictEqual(q.skipped.length, 1);
    assert.strictEqual(q.skipped[0].fresh, true);
    // followUp false: nothing.
    const r2 = importAdd.addPaths([b], { analyse: false, followUp: false });
    assert.strictEqual(r2.added.length, 1);
    assert.strictEqual(q.skipped.length, 1);
    assert.strictEqual(q.enqueue.length, 0);
  } finally { q.restore(); }
});

test('page: the face box shows only when Face search can act on it, off by default', () => {
  const SI = require('../player-lib/stash-import.js');
  const niv = { count: 2, folders: [], moreFolders: 0, addable: 2, unsupported: 0, missing: 0, unreachable: 0, unreachableFolders: [], moreUnreachable: 0 };
  const g = globalThis;
  const saved = { facesReady: g.facesReady, facesStatus: g.facesStatus };
  try {
    delete g.facesReady; delete g.facesStatus;
    let html = SI.siMissingHtml(niv, [], null);
    assert.ok(!html.includes('data-si-addfaces'), 'no Face search here: no box');
    assert.match(html, /No AI scan runs now\. You can scan them later\./);
    g.facesReady = () => true;
    g.facesStatus = { enabled: true, modelsReady: true, autoIndex: false };
    assert.ok(!SI.siMissingHtml(niv, [], null).includes('data-si-addfaces'), 'new imports are not checked for faces: the box could do nothing');
    g.facesStatus = { enabled: true, modelsReady: true, autoIndex: true };
    html = SI.siMissingHtml(niv, [], null);
    assert.match(html, /<input type="checkbox" data-si-addfaces> Also look for faces in these files<\/label>/);
    assert.ok(!/data-si-addfaces checked/.test(html), 'off by default');
    assert.match(html, /No AI scan or face search runs now\. You can scan them later\./);
    assert.match(SI.siMissingHtml({ ...niv, count: 1, addable: 1 }, [], null), /Also look for faces in this file/);
    const src = fs.readFileSync(path.join(__dirname, '..', 'player-lib', 'stash-import.js'), 'utf8');
    assert.match(src, /siJobGo\(st, '\/api\/stash\/add-missing', \{ faces: !!\(box && box\.checked\) \}\)/);
  } finally {
    if (saved.facesReady === undefined) delete g.facesReady; else g.facesReady = saved.facesReady;
    if (saved.facesStatus === undefined) delete g.facesStatus; else g.facesStatus = saved.facesStatus;
  }
});
