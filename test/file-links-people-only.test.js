/**
 * People only (Import from Stash, 2026-12-08): with face search off, or on
 * with its models missing, a library that has a named person in files without
 * a face (lib/faces/file-links.js) still answers the people routes the page
 * needs: the list, a person, their files, saving details, a file's People row,
 * a studio's members. Nothing there asks the face engine or starts a job.
 * With no such person, off answers FACES_OFF exactly as before. Turning face
 * search on afterwards leaves people and links as they were. Over HTTP
 * against the real Express app; the engine is the stub (no models, no network).
 */

require('./helpers/no-real-lm');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-people-only-'));
process.env.VAULT_DB = path.join(tmp, 'library.db');
process.env.VAULT_SETTINGS_FILE = path.join(tmp, 'settings.json');
process.env.VAULT_THUMBS = path.join(tmp, 'thumbs');
process.env.VAULT_TEMP = path.join(tmp, 'temp');
process.env.VAULT_OFFLINE = '1';
delete process.env.VAULT_DB_PASSWORD;

const db = require('../lib/database');
const faces = require('../lib/faces/service');
const links = require('../lib/faces/file-links');
const { app } = require('../server/index');
const { createFakes } = require('./helpers/faces-fakes');

const MODEL = 'stub-v1';
const T = '2026-01-02T03:04:05.000Z';
const fk = createFakes({ modelId: MODEL });
let engineMade = 0;
const svc = faces.setInstance(faces.createService({
  modelStore: fk.modelStore, engineFactory: (...a) => { engineMade++; return fk.engineFactory(...a); },
  analyze: fk.analyze, frames: fk.frames, isVaultLocked: () => false, isMigrateRunning: () => false, peopleDebounceMs: 20,
}));

let server, base;
const sql = () => db.get();
const json = (body) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
const post = async (p, body) => { const r = await fetch(base + p, json(body)); return { status: r.status, body: await r.json() }; };
const get = async (p) => { const r = await fetch(base + p); return { status: r.status, body: await r.json() }; };

let n = 0;
function media(name, type = 'video') {
  n++;
  return Number(sql().prepare('INSERT INTO media (filepath, filename, media_type, user_trashed) VALUES (?, ?, ?, 0)')
    .run(path.join(tmp, `${n}-${name}`), name, type).lastInsertRowid);
}
function clear() {
  for (const t of ['media_people', 'face_groups', 'face_people', 'studio_people', 'studios', 'media']) sql().prepare(`DELETE FROM ${t}`).run();
  require('../lib/faces/store').bumpPeople();
  require('../lib/faces/people').resetCaches();
}
const setOn = (on) => svc.updateSettings({ enabled: on });

test.before(async () => {
  db.init();
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  db.close();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
});
test.beforeEach(() => { clear(); fk.setReady(true); setOn(false); });

const PEOPLE_ROUTES = (pid, mid) => [
  ['GET', '/api/faces/people'], ['GET', `/api/faces/people/${pid}`], ['GET', `/api/faces/people/${pid}/files`],
  ['POST', `/api/faces/people/${pid}`, { favorite: true }], ['GET', `/api/media/${mid}/faces`],
];
const call = ([m, p, b]) => (m === 'GET' ? get(p) : post(p, b));

test('off, no named person in files without a face: unchanged (FACES_OFF everywhere, status says no people)', async () => {
  const pid = Number(sql().prepare("INSERT INTO face_people (name, name_key, created_at, updated_at) VALUES ('Pack Only', 'pack only', ?, ?)").run(T, T).lastInsertRowid);
  const mid = media('a.mp4');
  // An unnamed person with a link does not open anything either.
  const anon = Number(sql().prepare('INSERT INTO face_people (created_at, updated_at) VALUES (?, ?)').run(T, T).lastInsertRowid);
  links.linkFiles(anon, [mid], 'user');
  for (const r of PEOPLE_ROUTES(pid, mid)) {
    const res = await call(r);
    assert.strictEqual(res.status, 409, r[1]);
    assert.strictEqual(res.body.code, 'FACES_OFF', r[1]);
  }
  const s = await get('/api/faces/status');
  assert.strictEqual(s.body.linkedPeople, false);
  assert.strictEqual(s.body.enabled, false);
  // Names waiting worked off before and still does.
  assert.strictEqual((await get('/api/faces/names/waiting?limit=0')).status, 200);
});

test('off, a link-only person: list, person page, files, edit details, the file\'s People row and studio members work', async () => {
  const { id: pid } = links.ensurePerson({ name: 'Jane Stash', aliases: ['JS'], description: 'From Stash' });
  const v = media('v.mp4'), p = media('p.jpg', 'image');
  links.linkFiles(pid, [v, p], 'stash');
  const s = await get('/api/faces/status');
  assert.strictEqual(s.body.linkedPeople, true);
  assert.strictEqual(s.body.enabled, false);
  // From here on only the people routes (the status read above names the engine's model id, as it always has).
  const before = { made: engineMade, loads: fk.calls.loads, analyze: fk.calls.analyzeFile.length };

  const list = await get('/api/faces/people');
  assert.strictEqual(list.status, 200);
  assert.deepStrictEqual(list.body.people.map(x => [x.name, x.files, x.videos, x.photos, x.coverUrl]), [['Jane Stash', 2, 1, 1, null]]);
  const one = await get(`/api/faces/people/${pid}`);
  assert.strictEqual(one.status, 200);
  assert.strictEqual(one.body.description, 'From Stash');
  const files = await get(`/api/faces/people/${pid}/files`);
  assert.deepStrictEqual(files.body.ids.sort((a, b) => a - b), [v, p].sort((a, b) => a - b));
  const upd = await post(`/api/faces/people/${pid}`, { measurements: '86-61-89', favorite: true, born: '1990' });
  assert.strictEqual(upd.status, 200, JSON.stringify(upd.body));
  assert.deepStrictEqual([upd.body.measurements, upd.body.favorite, upd.body.born], ['86-61-89', true, '1990']);
  const hide = await post(`/api/faces/people/${pid}`, { hidden: true });
  assert.strictEqual(hide.body.hidden, true);
  await post(`/api/faces/people/${pid}`, { hidden: false });

  const ff = await get(`/api/media/${v}/faces`);
  assert.strictEqual(ff.status, 200);
  assert.deepStrictEqual(ff.body, { eligible: true, indexed: false, error: null, groups: [], linked: [{ personId: pid, personName: 'Jane Stash', coverUrl: null }] });

  // The studio row: add them to a studio, and the studio lists them.
  const sid = Number(sql().prepare("INSERT INTO studios (name, name_key, created_at, updated_at) VALUES ('Acme', 'acme', ?, ?)").run(T, T).lastInsertRowid);
  sql().prepare('UPDATE media SET studio_id = ? WHERE id = ?').run(sid, v);
  const mem = await post(`/api/studios/${sid}/people`, { personId: pid, yearStart: 2015 });
  assert.strictEqual(mem.status, 200, JSON.stringify(mem.body));
  assert.deepStrictEqual(mem.body.people.map(x => [x.name, x.explicit, x.files]), [['Jane Stash', true, 1]]);
  assert.deepStrictEqual((await get(`/api/faces/people/${pid}`)).body.studios.map(x => x.name), ['Acme']);

  assert.deepStrictEqual({ made: engineMade, loads: fk.calls.loads, analyze: fk.calls.analyzeFile.length }, before, 'the people routes never ask the engine');
  // What needs face models stays refused.
  for (const [m, pth, b] of [['GET', `/api/faces/people/${pid}/faces`], ['GET', `/api/faces/people/${pid}/candidates`],
    ['GET', '/api/faces/review'], ['POST', '/api/faces/people/merge', { ids: [pid, pid + 1], into: pid }],
    ['POST', '/api/faces/index', { all: true }], ['POST', `/api/media/${v}/find-faces`, {}]]) {
    const r = await call([m, pth, b]);
    assert.strictEqual(r.status, 409, pth);
  }
  await svc.settled();
  assert.deepStrictEqual([fk.calls.loads, fk.calls.analyzeFile.length], [0, 0], 'no engine loaded, no file read');
  assert.strictEqual(svc._sorter.isRunning(), false);
  assert.strictEqual(svc.queueStatus().running, false);
});

test('on with the face models missing: the same people routes answer, the file panel shows the linked person', async () => {
  fk.setReady(false);
  setOn(true);
  const { id: pid } = links.ensurePerson({ name: 'Mo Missing' });
  const v = media('m.mp4');
  links.linkFiles(pid, [v], 'stash');
  const s = await get('/api/faces/status');
  assert.deepStrictEqual([s.body.enabled, s.body.modelsReady, s.body.linkedPeople], [true, false, true]);
  for (const r of PEOPLE_ROUTES(pid, v)) assert.strictEqual((await call(r)).status, 200, r[1]);
  assert.deepStrictEqual((await get(`/api/media/${v}/faces`)).body.linked.map(l => l.personName), ['Mo Missing']);
  assert.strictEqual(svc.queueStatus().running, false);
});

test('turning face search on afterwards leaves people, details and links exactly as they were', async () => {
  const { id: pid } = links.ensurePerson({ name: 'Kept Person', measurements: '1-2-3', urls: ['https://k.example'] });
  const a = media('k1.mp4'), b = media('k2.jpg', 'image');
  links.linkFiles(pid, [a, b], 'stash');
  await post(`/api/faces/people/${pid}`, { notes: 'mine' });
  const snap = () => ({
    person: sql().prepare('SELECT * FROM face_people WHERE id = ?').get(pid),
    links: sql().prepare('SELECT * FROM media_people ORDER BY media_id').all(),
    people: sql().prepare('SELECT COUNT(*) AS n FROM face_people').get().n,
  });
  const before = snap();
  const r = await post('/api/faces/settings', { enabled: true });
  assert.strictEqual(r.status, 200);
  await svc.settled();
  await svc.peopleSettled();
  assert.deepStrictEqual(snap(), before);
  const list = await get('/api/faces/people');
  assert.deepStrictEqual(list.body.people.map(x => [x.id, x.files]), [[pid, 2]]);
  setOn(false);
  assert.deepStrictEqual(snap(), before);
});

/* ── The page ──────────────────────────────────────────────────────────── */

const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'player-lib', f), 'utf8').replace(/\r\n/g, '\n');

test('page: people only is on exactly when face search is not ready and a named person is in files without a face', () => {
  const src = read('faces.js');
  const pick = (name) => new RegExp(`function ${name}\\(\\) \\{[\\s\\S]*?\\n\\}`).exec(src)[0];
  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext(`let facesStatus = null;\n${pick('facesReady')}\n${pick('facesPeopleOnly')}\n${pick('facesPeopleOn')}\nthis.set = (s) => { facesStatus = s; };`, ctx);
  const at = (s) => { ctx.set(s); return [ctx.facesReady(), ctx.facesPeopleOnly(), ctx.facesPeopleOn()]; };
  assert.deepStrictEqual(at(null), [false, false, false]);
  assert.deepStrictEqual(at({ enabled: false, modelsReady: false, linkedPeople: false }), [false, false, false], 'today\'s off state');
  assert.deepStrictEqual(at({ enabled: false, modelsReady: true, linkedPeople: true }), [false, true, true]);
  assert.deepStrictEqual(at({ enabled: true, modelsReady: false, linkedPeople: true }), [false, true, true]);
  assert.deepStrictEqual(at({ enabled: true, modelsReady: true, linkedPeople: true }), [true, false, true], 'face search on: the full tab');
});

test('page: the people-only tab and People row leave out everything that needs face models, with one plain line', () => {
  const tab = read('faces-tab.js');
  const faces = read('faces.js');
  // The line offering face search.
  const line = /function ftLiteLineHtml\(\) \{[\s\S]*?\n\}/.exec(tab)[0];
  assert.match(line, /Turn on face search/);
  assert.match(line, /Finish setting up face search/);
  assert.match(line, /to find their faces in your photos and videos\./);
  assert.ok(!/—/.test(line));
  // Home: no checking strip, no "Same person?", no sharing, no selecting; person page: no Might also be / Check / photo picker.
  assert.match(tab, /function ftPaintStrip\(\) \{\n[^\n]*\n[^\n]*\n\s+if \(ftLite\(\)\) \{ el\.hidden = true; el\.innerHTML = ''; return; \}/);
  assert.match(tab, /if \(ftLite\(\)\) \{ el\.hidden = true; el\.innerHTML = ''; return; \}   \/\/ people only: no "Same person\?"/);
  assert.match(tab, /\$\{lite \? '' : `<button class="ft-btn ghost ft-btn-md" type="button" data-ft-share/);
  assert.match(tab, /if \(!ftLite\(\)\) \{\n\s+if \(!FT\.might[\s\S]*?ftLoadMight\(\);[\s\S]*?ftLoadCheck\(\);[\s\S]*?ftLoadNamedAlso\(id\);\n\s+\}/);
  assert.match(tab, /\$\{ftLite\(\) \? `<div class="ft-cover">/);
  const menu = /function ftMoreMenu\(anchor\) \{[\s\S]*?\n\}/.exec(tab)[0];
  const liteMenu = /if \(ftLite\(\)\) \{[\s\S]*?return;\n  \}/.exec(menu)[0];
  for (const gone of ['Find more', 'Change photo', 'Merge', 'Not a face']) assert.ok(!liteMenu.includes(gone), gone);
  for (const kept of ['Edit details', 'Add to a studio', 'Hide this person']) assert.ok(liteMenu.includes(kept), kept);
  assert.match(tab, /function ftFlipStart\(tile\) \{\n\s+if \(ftLite\(\)\) return;/);
  // The People row: linked people only, no "Find faces in this file".
  assert.match(faces, /if \(!info \|\| !info\.eligible \|\| facesPeopleOnly\(\)\) return facesLinkedHtml\(mediaId, info\);/);
  assert.match(faces, /function renderFacesSection\(media\) \{\n\s+if \(!facesPeopleOn\(\)/);
  // Names waiting offers Remove for people in files too (only faces in hidden or trashed files hold it back).
  assert.ok(tab.includes("${p.hiddenFaces ? '' : `<button type=\"button\" class=\"ft-link ft-wait-remove\""));
});
