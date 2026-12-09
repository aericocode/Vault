/**
 * Import from Stash and "people without face search" over HTTP, the guards
 * (security review, 2026-12-08): while the library is locked every Stash
 * route and every people route the relaxed gate (faces-routes.js
 * requirePeople) opens answers 423 and runs nothing; another site's page
 * cannot start an import (Origin, Fetch Metadata) and another host name
 * cannot reach it (DNS rebinding); with face search off the relaxed gate
 * opens exactly the six routes the notes name and nothing else.
 */

'use strict';

require('./helpers/no-real-lm');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-stash-sec-routes-'));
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
const faces = require('../lib/faces/service');
const links = require('../lib/faces/file-links');
const { makeStash } = require('./helpers/stash-fixture');
const { app } = require('../server/index');
const { createFakes } = require('./helpers/faces-fakes');

const fk = createFakes({ modelId: 'stub-v1' });
const svc = faces.setInstance(faces.createService({
  modelStore: fk.modelStore, engineFactory: fk.engineFactory, analyze: fk.analyze, frames: fk.frames,
  isVaultLocked: () => vault.isLocked(), isMigrateRunning: () => false, peopleDebounceMs: 20,
}));

let server, base, port, pid, mid;

test.before(async () => {
  db.init();
  const stashDir = path.join(tmp, 'home', '.stash');
  fs.mkdirSync(stashDir, { recursive: true });
  const s = makeStash(path.join(stashDir, 'stash-go.sqlite'));
  s.scene({ title: 'Hello' }, [s.file(s.folder('D:\\M'), 'a.mp4', 1234)]);
  s.close();
  fs.writeFileSync(path.join(stashDir, 'config.yml'), 'blobs_storage: FILESYSTEM\n');
  job._setForTest({ tempRoot: tmp });
  mid = Number(db.get().prepare("INSERT INTO media (filepath, filename, media_type, user_trashed) VALUES (?, 'v.mp4', 'video', 0)")
    .run(path.join(tmp, 'v.mp4')).lastInsertRowid);
  pid = links.ensurePerson({ name: 'Linked Only' }).id;
  links.linkFiles(pid, [mid], 'stash');
  svc.updateSettings({ enabled: false });
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  port = server.address().port;
  base = `http://127.0.0.1:${port}`;
});
test.after(async () => {
  vault._locked = false;
  await job.close();
  await new Promise((resolve) => server.close(resolve));
  db.close();
  require('./helpers/stash-fixture').cleanTemp(tmp)
});

const req = (method, p, body, headers = {}) => fetch(base + p, {
  method, headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
  body: body !== undefined ? JSON.stringify(body) : undefined,
});

const RELAXED = () => [
  ['GET', '/api/faces/people'], ['GET', `/api/faces/people/${pid}`], ['GET', `/api/faces/people/${pid}/files`],
  ['POST', `/api/faces/people/${pid}`, { favorite: true }], ['GET', `/api/media/${mid}/faces`], ['GET', '/api/faces/crop/1'],
  // "Not in this file" and its Undo (fix round), with bodies that change nothing (400 / 404 once through the gate).
  ['POST', `/api/faces/people/${pid}/unlink`, { mediaIds: [] }], ['POST', `/api/faces/people/${pid}/unlink/undo`, { undo: 'none' }],
];
const STASH = [
  ['GET', '/api/stash/find'], ['POST', '/api/stash/pick', {}], ['POST', '/api/stash/open', { from: 'found' }],
  ['GET', '/api/stash/job'], ['POST', '/api/stash/apply', {}], ['POST', '/api/stash/cancel', {}], ['POST', '/api/stash/close', {}],
  // Added later: add-missing (faces option), look, mapping, the imports list and Take out.
  ['POST', '/api/stash/add-missing', { faces: true }], ['POST', '/api/stash/look', {}], ['POST', '/api/stash/mapping', { from: '/x', to: null }],
  ['GET', '/api/stash/imports'], ['POST', '/api/stash/takeout/preview', { source: '0123456789abcdef' }], ['POST', '/api/stash/takeout', { source: '0123456789abcdef' }],
];

test('face search off: the relaxed gate opens the people routes the notes name (six, plus unlink and its Undo), and nothing that needs a face model', async () => {
  for (const [m, p, b] of RELAXED()) {
    const r = await req(m, p, b);
    assert.notStrictEqual(r.status, 409, `${m} ${p} is open`);
    assert.notStrictEqual(r.status, 423, `${m} ${p}`);
  }
  for (const [m, p, b] of [['GET', `/api/faces/people/${pid}/faces`], ['POST', '/api/faces/people', { name: 'X' }],
    ['POST', '/api/faces/people/merge', { ids: [pid, pid + 1], into: pid }], ['POST', `/api/faces/people/${pid}/not-in`, {}],
    ['POST', `/api/media/${mid}/find-faces`, {}], ['GET', '/api/faces/review']]) {
    const r = await req(m, p, b);
    assert.strictEqual(r.status, 409, `${m} ${p} stays closed`);
  }
});

test('locked: every Stash route and every relaxed people route answers 423 and changes nothing', async () => {
  const before = db.get().prepare('SELECT favorite, updated_at FROM face_people WHERE id = ?').get(pid);
  vault._locked = true;
  try {
    for (const [m, p, b] of [...STASH, ...RELAXED()]) {
      const r = await req(m, p, b);
      assert.strictEqual(r.status, 423, `${m} ${p}`);
      const body = await r.json();
      assert.strictEqual(body.code, 'VAULT_LOCKED');
      assert.ok(!JSON.stringify(body).includes('Linked Only'), 'no person data while locked');
    }
  } finally {
    vault._locked = false;
  }
  assert.strictEqual(job.status(), null, 'no import started while locked');
  assert.deepStrictEqual(db.get().prepare('SELECT favorite, updated_at FROM face_people WHERE id = ?').get(pid), before);
});

test('another site cannot start an import (Origin, Fetch Metadata); another host name cannot reach the routes', async () => {
  for (const [m, p, b] of STASH.filter(([m]) => m === 'POST')) {
    const r = await req(m, p, b, { Origin: 'https://evil.example' });
    assert.strictEqual(r.status, 403, `${p} cross-origin`);
    const r2 = await req(m, p, b, { 'Sec-Fetch-Site': 'cross-site' });
    assert.ok(r2.status === 403, `${p} cross-site fetch: ${r2.status}`);
  }
  assert.strictEqual(job.status(), null, 'nothing started');
  // DNS rebinding: the request reaches 127.0.0.1 but names another host.
  const status = await new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path: '/api/stash/find', method: 'GET', headers: { Host: `evil.example:${port}` } }, (res) => { res.resume(); resolve(res.statusCode); });
    r.on('error', reject);
    r.end();
  });
  assert.ok(status >= 400 && status < 500, `wrong Host answered ${status}`);
});

test('open: the page names no path on Windows; a body path is not taken there', async () => {
  // On this platform (the tests run on Windows) /api/stash/pick ignores a path in the body: only the picker's output counts.
  if (process.platform !== 'win32') return;
  const r = await req('POST', '/api/stash/pick', { path: 'C:\\Windows\\win.ini' });
  const body = await r.json();
  assert.ok(!body.picked, JSON.stringify(body));
  const o = await req('POST', '/api/stash/open', { from: 'picked' });
  assert.strictEqual(o.status, 409, 'nothing was picked');
});

/* ── people taken back out (fix round, Vault core) ─────────────────────── */

const faceIn = (mediaId, personId, { hidden = 0 } = {}) => Number(db.get().prepare(`INSERT INTO face_groups (media_id, appearances, best_bbox, det_score, model, hidden, cluster_id, created_at)
  VALUES (?, 1, '[0,0,0,0]', 0.9, 'stub-v1', ?, ?, 'now')`).run(mediaId, hidden, personId).lastInsertRowid);
const newMedia = (name, trashed = 0) => Number(db.get().prepare("INSERT INTO media (filepath, filename, media_type, user_trashed) VALUES (?, ?, 'video', ?)")
  .run(path.join(tmp, name), name, trashed).lastInsertRowid);

test('unlink: ids checked (1 to the limit, whole numbers, no repeats); Undo tokens are one use, this person only, and gone after a lock', async () => {
  const { id: p2 } = links.ensurePerson({ name: 'Undo Test' });
  const m1 = newMedia('u1.mp4'); const m2 = newMedia('u2.mp4');
  links.linkFiles(p2, [m1, m2], 'stash');
  const post = (p, b) => req('POST', p, b);
  for (const bad of [[], [0], [-1], [1.5], ['1'], [m1, m1], null, 'x', Array.from({ length: 501 }, (_, i) => i + 1)]) {   // the limit is service.js NOT_IN_MAX (500)
    const r = await post(`/api/faces/people/${p2}/unlink`, { mediaIds: bad });
    assert.strictEqual(r.status, 400, JSON.stringify(bad).slice(0, 40));
  }
  assert.strictEqual((await post('/api/faces/people/999999/unlink', { mediaIds: [m1] })).status, 404);
  let r = await (await post(`/api/faces/people/${p2}/unlink`, { mediaIds: [m1] })).json();
  assert.match(r.undo, /^[0-9a-f]{18}$/, 'a random token (72 bits)');
  // Another person's Undo, a made-up token, the right one twice.
  assert.strictEqual((await post(`/api/faces/people/${pid}/unlink/undo`, { undo: r.undo })).status, 404, 'scoped to the person');
  assert.strictEqual((await post(`/api/faces/people/${p2}/unlink/undo`, { undo: 'f'.repeat(18) })).status, 404);
  assert.strictEqual((await post(`/api/faces/people/${p2}/unlink/undo`, { undo: { toString: 1 } })).status, 404);
  assert.ok([404, 409].includes((await post(`/api/faces/people/${p2}/restore`, { undo: r.undo })).status), 'not a Not this person token (409 here: that route needs face search)');
  assert.strictEqual((await post(`/api/faces/people/${p2}/unlink/undo`, { undo: r.undo })).status, 200);
  assert.strictEqual((await post(`/api/faces/people/${p2}/unlink/undo`, { undo: r.undo })).status, 404, 'one use');
  // A lock drops every token.
  r = await (await post(`/api/faces/people/${p2}/unlink`, { mediaIds: [m2] })).json();
  vault._locked = true;
  vault._notify('locked');
  vault._locked = false;
  assert.strictEqual((await post(`/api/faces/people/${p2}/unlink/undo`, { undo: r.undo })).status, 404, 'not usable after a lock');
  // A pair the user took off is not linked again by an import, only by the user.
  assert.deepStrictEqual(links.linkFiles(p2, [m2], 'stash'), { added: 0, skipped: 1, blocked: 1 });
  assert.strictEqual(links.linkFiles(p2, [m2], 'user').added, 1);
});

test('remove a person: never one with a face (hidden, or in a file in the trash); one only in files goes', async () => {
  const post = (p) => req('POST', p, {});
  const { id: hiddenFace } = links.ensurePerson({ name: 'Hidden Face' });
  links.linkFiles(hiddenFace, [newMedia('h1.mp4')], 'stash');
  faceIn(newMedia('h2.mp4'), hiddenFace, { hidden: 1 });
  const { id: trashFace } = links.ensurePerson({ name: 'Trash Face' });
  faceIn(newMedia('t1.mp4', 1), trashFace);
  for (const id of [hiddenFace, trashFace]) {
    const r = await post(`/api/faces/names/${id}/remove`);
    assert.strictEqual(r.status, 409, String(id));
    assert.strictEqual((await r.json()).code, 'HAS_FACES');
    assert.ok(db.get().prepare('SELECT 1 FROM face_people WHERE id = ?').get(id), 'still there');
  }
  const { id: onlyFiles } = links.ensurePerson({ name: 'Only Files' });
  const m = newMedia('o1.mp4');
  links.linkFiles(onlyFiles, [m], 'stash');
  const r = await post(`/api/faces/names/${onlyFiles}/remove`);
  assert.strictEqual(r.status, 200);
  assert.strictEqual(db.get().prepare('SELECT COUNT(*) AS n FROM media_people WHERE person_id = ?').get(onlyFiles).n, 0);
  vault._locked = true;
  try { assert.strictEqual((await post(`/api/faces/names/${hiddenFace}/remove`)).status, 423); } finally { vault._locked = false; }
  assert.strictEqual((await req('POST', `/api/faces/names/${hiddenFace}/remove`, {}, { Origin: 'https://evil.example' })).status, 403);
});

test('face search off with nobody in files without a face: unlink and its Undo answer 409 like the other people routes', async () => {
  const saved = db.get().prepare('SELECT * FROM media_people').all();
  db.get().prepare('DELETE FROM media_people').run();
  try {
    for (const [m, p, b] of RELAXED().filter(([, p]) => p.includes('/unlink'))) {
      assert.strictEqual((await req(m, p, b)).status, 409, p);
    }
  } finally {
    const ins = db.get().prepare('INSERT INTO media_people (media_id, person_id, source, created_at) VALUES (?, ?, ?, ?)');
    for (const r of saved) ins.run(r.media_id, r.person_id, r.source, r.created_at);
  }
});

test('Take out: source must be one of the 16-character keys from the list; nothing else reaches the database', async () => {
  for (const source of [undefined, null, 7, '', 'x', '0123456789ABCDEF', "0123456789abcde'", '0123456789abcdef0', "' OR 1=1 --", ['0123456789abcdef'], { a: 1 }]) {
    for (const p of ['/api/stash/takeout/preview', '/api/stash/takeout']) {
      const r = await req('POST', p, { source });
      assert.strictEqual(r.status, 400, `${p} ${JSON.stringify(source)}`);
    }
  }
  for (const p of ['/api/stash/takeout/preview', '/api/stash/takeout']) {
    const r = await req('POST', p, { source: 'fedcba9876543210' });
    assert.strictEqual(r.status, 404, 'a key with no import');
  }
  for (const faces of ['yes', 1, null, {}]) {
    assert.strictEqual((await req('POST', '/api/stash/add-missing', { faces })).status, 400, JSON.stringify(faces));
  }
});
