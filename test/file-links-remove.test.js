/**
 * Taking imported people back out (Import from Stash fix round, 2026-12-08):
 * removing a person with no face (link-only, or a name with nothing) from the
 * person page or Names waiting, with face search on and in people only;
 * "Not in this file" for a file a person is in only through a link, with
 * Undo; the user's removal sticks across an import re-run (media_people_removed)
 * and is cleared by the user linking by hand; merges move the marks; a
 * deleted file or person takes them; "Not this person" on a file with a face
 * and a link takes the link too (and its Undo brings it back). Over HTTP
 * against the real app; the face engine is the stub.
 */

require('./helpers/no-real-lm');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-links-remove-'));
process.env.VAULT_DB = path.join(tmp, 'library.db');
process.env.VAULT_SETTINGS_FILE = path.join(tmp, 'settings.json');
process.env.VAULT_THUMBS = path.join(tmp, 'thumbs');
process.env.VAULT_TEMP = path.join(tmp, 'temp');
process.env.VAULT_OFFLINE = '1';
delete process.env.VAULT_DB_PASSWORD;

const db = require('../lib/database');
const vault = require('../lib/vault');
const faces = require('../lib/faces/service');
const store = require('../lib/faces/store');
const people = require('../lib/faces/people');
const links = require('../lib/faces/file-links');
const { app } = require('../server/index');
const { createFakes, group, person: vec } = require('./helpers/faces-fakes');

const MODEL = 'stub-v1';
const T = '2026-01-02T03:04:05.000Z';
const fk = createFakes({ modelId: MODEL });
const svc = faces.setInstance(faces.createService({
  modelStore: fk.modelStore, engineFactory: fk.engineFactory, analyze: fk.analyze, frames: fk.frames,
  isVaultLocked: () => vault.isLocked(), isMigrateRunning: () => false, peopleDebounceMs: 20,
}));

let server, base;
const sql = () => db.get();
const one = (s, ...a) => sql().prepare(s).get(...a);
const all = (s, ...a) => sql().prepare(s).all(...a);
const count = (s, ...a) => one(s, ...a).n;
// Connection: close, so a request never reuses a kept-alive socket the test server has
// already timed out (that showed up once as ECONNRESET in a full run on a busy machine).
const json = (body) => ({ method: 'POST', headers: { 'Content-Type': 'application/json', Connection: 'close' }, body: JSON.stringify(body || {}) });
const post = async (p, body) => { const r = await fetch(base + p, json(body)); return { status: r.status, body: await r.json() }; };
const get = async (p) => { const r = await fetch(base + p, { headers: { Connection: 'close' } }); return { status: r.status, body: await r.json() }; };

let n = 0;
function media(name, type = 'video') {
  n++;
  return Number(sql().prepare('INSERT INTO media (filepath, filename, media_type, user_trashed) VALUES (?, ?, ?, 0)')
    .run(path.join(tmp, `${n}-${name}`), name, type).lastInsertRowid);
}
function clear() {
  for (const t of ['media_people', 'media_people_removed', 'face_groups', 'face_vectors', 'face_people', 'studio_people', 'studios',
    'media', 'face_pack_pictures', 'face_pack_refs', 'people_packs', 'people_pack_changes', 'face_person_rejects']) sql().prepare(`DELETE FROM ${t}`).run();
  store.bumpPeople();
  people.resetCaches();
}
const setOn = (on) => svc.updateSettings({ enabled: on });

test.before(async () => {
  db.init();
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  vault._locked = false;
  await new Promise((resolve) => server.close(resolve));
  db.close();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
});
test.beforeEach(() => { clear(); fk.setReady(true); setOn(true); vault._locked = false; });

/** A link-only person the way the importer makes one, with a studio, a Stash picture row, and a pack's bookkeeping. */
function imported(name, files) {
  const pid = links.ensurePerson({ name, aliases: ['Alias'], description: 'From Stash' }).id;
  links.linkFiles(pid, files, 'stash');
  const sid = Number(sql().prepare("INSERT INTO studios (name, name_key, created_at, updated_at) VALUES ('Acme', 'acme', ?, ?)").run(T, T).lastInsertRowid);
  sql().prepare('INSERT INTO studio_people (studio_id, person_id, created_at) VALUES (?, ?, ?)').run(sid, pid, T);
  sql().prepare('INSERT INTO face_pack_pictures (person_id, pack_id, created_at) VALUES (?, 0, ?)').run(pid, T);
  return { pid, sid };
}

/* ── Remove a person with no face ─────────────────────────────────────── */

for (const mode of ['face search on', 'people only (face search off)']) {
  test(`remove a link-only person (${mode}): links, marks, picture and studio place go; the files stay`, async () => {
    const a = media('a.mp4'), b = media('b.jpg', 'image');
    const { pid, sid } = imported('Jane Stash', [a, b]);
    links.removeFromFiles(pid, [b]);   // one file taken off already: its mark goes with the person too
    if (mode.startsWith('people')) setOn(false);
    const p = await get(`/api/faces/people/${pid}`);
    assert.strictEqual(p.status, 200);
    assert.strictEqual(p.body.hasFaces, false);
    assert.strictEqual(p.body.files, 1);
    const lv = store.linkVersion(), uv = store.peopleUserVersion();
    const r = await post(`/api/faces/names/${pid}/remove`);
    assert.deepStrictEqual([r.status, r.body], [200, { removed: pid, files: 1 }]);
    assert.strictEqual(people.personRow(pid), null);
    assert.strictEqual(count('SELECT COUNT(*) AS n FROM media_people WHERE person_id = ?', pid), 0);
    assert.strictEqual(count('SELECT COUNT(*) AS n FROM media_people_removed WHERE person_id = ?', pid), 0);
    assert.strictEqual(count('SELECT COUNT(*) AS n FROM face_pack_pictures WHERE person_id = ?', pid), 0);
    assert.strictEqual(count('SELECT COUNT(*) AS n FROM studio_people WHERE person_id = ?', pid), 0);
    assert.ok(one('SELECT 1 AS x FROM studios WHERE id = ?', sid), 'the studio stays');
    assert.strictEqual(count('SELECT COUNT(*) AS n FROM media WHERE id IN (?, ?)', a, b), 2, 'the files stay');
    assert.ok(store.linkVersion() > lv && store.peopleUserVersion() > uv, 'lists, page, file panel and search follow');
    assert.deepStrictEqual((await get(`/api/media/${a}/faces`)).body.linked || [], []);
    if (mode.startsWith('people')) {
      // That was the only person in files: people only is over, the routes close again.
      assert.strictEqual((await get('/api/faces/status')).body.linkedPeople, false);
      assert.strictEqual((await get('/api/faces/people')).status, 409);
    } else {
      assert.deepStrictEqual((await get('/api/faces/people')).body.people, []);
    }
  });
}

test('Names waiting: a person in files is listed with their file count and can be removed there', async () => {
  const a = media('a.mp4'), b = media('b.mp4');
  const { pid } = imported('Wait Ing', [a, b]);
  setOn(false);
  const w = await get('/api/faces/names/waiting?limit=10');
  const row = w.body.people.find(x => x.id === pid);
  assert.strictEqual(row.files, 2);
  assert.strictEqual(row.hiddenFaces, false);
  assert.strictEqual((await post(`/api/faces/names/${pid}/remove`)).status, 200);
  assert.ok(!(await get('/api/faces/names/waiting?limit=10')).body.people.some(x => x.id === pid));
});

test('a people pack person removed this way: the pack keeps its record, Take out counts them as gone (as for a waiting name)', async () => {
  const a = media('a.mp4');
  const { pid } = imported('Pack Person', [a]);
  const pack = Number(sql().prepare("INSERT INTO people_packs (label, added_at, counts) VALUES ('P', ?, '{}')").run(T).lastInsertRowid);
  sql().prepare("INSERT INTO people_pack_changes (pack_id, target, row_id, change, value) VALUES (?, 'person', ?, 'created', ?)").run(pack, pid, T);
  sql().prepare("INSERT INTO face_pack_refs (pack_id, person_id, model, kind, vector) VALUES (?, ?, 'm', 'mean', x'00')").run(pack, pid);
  assert.strictEqual((await post(`/api/faces/names/${pid}/remove`)).status, 200);
  assert.strictEqual(count('SELECT COUNT(*) AS n FROM face_pack_refs WHERE person_id = ?', pid), 0);
  // The pack's own Take out afterwards: the person is already gone, so it is "kept" (nothing to remove), as for a removed waiting name.
  const out = require('../lib/peoplepack/import').removePack(pack);
  assert.deepStrictEqual(out.people || out.counts.people, { removed: 0, kept: 1 });
  assert.strictEqual(count('SELECT COUNT(*) AS n FROM people_packs WHERE id = ?', pack), 0);
});

test('a person with faces: today\'s rule, nothing new (409 HAS_FACES, no Remove offered)', async () => {
  const a = media('a.mp4');
  const pid = links.ensurePerson({ name: 'Has Face' }).id;
  sql().prepare(`INSERT INTO face_groups (media_id, appearances, best_bbox, det_score, model, hidden, cluster_id, created_at)
    VALUES (?, 1, '[0,0,0.1,0.1]', 0.9, ?, 1, ?, ?)`).run(a, MODEL, pid, T);   // even a hidden face counts
  links.linkFiles(pid, [media('b.mp4')], 'stash');
  assert.strictEqual((await get(`/api/faces/people/${pid}`)).body.hasFaces, true);
  const r = await post(`/api/faces/names/${pid}/remove`);
  assert.deepStrictEqual([r.status, r.body.code], [409, 'HAS_FACES']);
  assert.ok(people.personRow(pid));
});

/* ── Not in this file ─────────────────────────────────────────────────── */

test('"Not in this file": the link goes, the file is marked, Undo brings it back as it was', async () => {
  const a = media('a.mp4'), b = media('b.mp4');
  const { pid } = imported('Un Link', [a, b]);
  setOn(false);
  const created = one('SELECT created_at FROM media_people WHERE person_id = ? AND media_id = ?', pid, a).created_at;
  const lv = store.linkVersion();
  const r = await post(`/api/faces/people/${pid}/unlink`, { mediaIds: [a] });
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  assert.strictEqual(r.body.removed, 1);
  assert.strictEqual(r.body.person.files, 1);
  assert.ok(typeof r.body.undo === 'string');
  assert.ok(store.linkVersion() > lv);
  assert.deepStrictEqual((await get(`/api/faces/people/${pid}/files`)).body.ids, [b]);
  assert.deepStrictEqual(links.removedFilesOf(pid), [a]);
  assert.deepStrictEqual((await get(`/api/media/${a}/faces`)).body.linked, []);
  // Undo: the link is back with its source and date, the mark is gone.
  const u = await post(`/api/faces/people/${pid}/unlink/undo`, { undo: r.body.undo });
  assert.deepStrictEqual([u.status, u.body.restored], [200, 1]);
  assert.deepStrictEqual(one('SELECT source, created_at FROM media_people WHERE person_id = ? AND media_id = ?', pid, a), { source: 'stash', created_at: created });
  assert.deepStrictEqual(links.removedFilesOf(pid), []);
  assert.strictEqual((await post(`/api/faces/people/${pid}/unlink/undo`, { undo: r.body.undo })).status, 404, 'an Undo is used once');
});

test('"Not in this file": ids checked, a file they are not in is 404, closed without people in files, 423 locked', async () => {
  const a = media('a.mp4'), c = media('c.mp4');
  const { pid } = imported('Che Ck', [a]);
  for (const body of [{}, { mediaIds: [] }, { mediaIds: ['1'] }, { mediaIds: [a, a] }, { mediaIds: [0] }, { mediaIds: Array.from({ length: 2001 }, (_, i) => i + 1) }]) {
    assert.strictEqual((await post(`/api/faces/people/${pid}/unlink`, body)).status, 400, JSON.stringify(body).slice(0, 60));
  }
  const notIn = await post(`/api/faces/people/${pid}/unlink`, { mediaIds: [c] });
  assert.deepStrictEqual([notIn.status, notIn.body.code], [404, 'NOT_FOUND']);
  assert.deepStrictEqual(links.removedFilesOf(pid), [], 'nothing marked for a file they were not linked to');
  assert.strictEqual((await post('/api/faces/people/999999/unlink', { mediaIds: [a] })).status, 404);
  assert.strictEqual((await post(`/api/faces/people/${pid}/unlink/undo`, { undo: 'nope' })).status, 404);
  vault._locked = true;
  try {
    for (const p of [`/api/faces/people/${pid}/unlink`, `/api/faces/people/${pid}/unlink/undo`, `/api/faces/names/${pid}/remove`]) {
      const r = await post(p, { mediaIds: [a], undo: 'x' });
      assert.strictEqual(r.status, 423, p);
      assert.ok(!JSON.stringify(r.body).includes('Che Ck'));
    }
  } finally { vault._locked = false; }
  assert.ok(people.personRow(pid) && links.filesOf(pid).length === 1, 'nothing changed while locked');
  // Face search off and nobody in files: the route is closed like its neighbours.
  sql().prepare('DELETE FROM media_people').run();
  setOn(false);
  assert.strictEqual((await post(`/api/faces/people/${pid}/unlink`, { mediaIds: [a] })).status, 409);
});

test('an unnamed person left with nothing after "Not in this file" is gone (person null)', async () => {
  const a = media('a.mp4');
  const pid = Number(sql().prepare('INSERT INTO face_people (created_at, updated_at) VALUES (?, ?)').run(T, T).lastInsertRowid);
  links.linkFiles(pid, [a], 'user');
  const r = await post(`/api/faces/people/${pid}/unlink`, { mediaIds: [a] });
  assert.deepStrictEqual([r.status, r.body.person, r.body.undo], [200, null, null]);
  assert.strictEqual(people.personRow(pid), null);
});

/* ── The removal sticks ───────────────────────────────────────────────── */

test('an import re-run does not put a removed link back; the user linking by hand does, and clears the mark', () => {
  const a = media('a.mp4'), b = media('b.mp4'), c = media('c.mp4');
  const pid = links.ensurePerson({ name: 'Stick Y' }).id;
  links.linkFiles(pid, [a, b], 'stash');
  assert.deepStrictEqual(links.removeFromFiles(pid, [a]).removed, 1);
  // The re-run (what lib/stash/people.js calls): a is blocked, c is new.
  assert.deepStrictEqual(links.linkFiles(pid, [a, b, c], 'stash'), { added: 1, skipped: 2, blocked: 1 });
  assert.deepStrictEqual(links.filesOf(pid).map(f => f.mediaId), [b, c]);
  assert.deepStrictEqual(links.linkFiles(pid, [a], 'other-import'), { added: 0, skipped: 1, blocked: 1 });
  // By hand: back, mark cleared, and a later import run leaves it alone.
  assert.deepStrictEqual(links.linkFiles(pid, [a], 'user'), { added: 1, skipped: 0, blocked: 0 });
  assert.deepStrictEqual(links.removedFilesOf(pid), []);
  assert.deepStrictEqual(links.linkFiles(pid, [a, b, c], 'stash'), { added: 0, skipped: 3, blocked: 0 });
  // unlinkFiles (internal) leaves no mark.
  links.unlinkFiles(pid, [b]);
  assert.deepStrictEqual(links.removedFilesOf(pid), []);
  assert.strictEqual(links.linkFiles(pid, [b], 'stash').added, 1);
});

test('merges move the marks; a file the survivor was taken off stays off', () => {
  const a = media('a.mp4'), b = media('b.mp4'), c = media('c.mp4');
  const x = links.ensurePerson({ name: 'Ex One' }).id;
  const y = links.ensurePerson({ name: 'Why Two' }).id;
  links.linkFiles(x, [a, b], 'stash');
  links.linkFiles(y, [c], 'stash');
  links.removeFromFiles(x, [a]);   // x taken off a
  links.removeFromFiles(y, [b]);   // y taken off b (x is still on b)
  people.merge([x, y], y);
  assert.deepStrictEqual(links.removedFilesOf(y), [a, b].sort((p, q) => p - q));
  assert.deepStrictEqual(links.filesOf(y).map(f => f.mediaId), [c], 'b stayed off: the user took the survivor off it');
  assert.strictEqual(count('SELECT COUNT(*) AS n FROM media_people_removed WHERE person_id = ?', x), 0);
  assert.deepStrictEqual(links.linkFiles(y, [a, b], 'stash'), { added: 0, skipped: 2, blocked: 2 });
});

test('a deleted file or person takes the marks with it', () => {
  const a = media('a.mp4'), b = media('b.mp4');
  const pid = links.ensurePerson({ name: 'Mark Ed' }).id;
  links.linkFiles(pid, [a, b], 'stash');
  links.removeFromFiles(pid, [a, b]);
  db.deleteRecords([a]);
  assert.deepStrictEqual(links.removedFilesOf(pid), [b]);
  sql().prepare('DELETE FROM face_people WHERE id = ?').run(pid);
  assert.strictEqual(count('SELECT COUNT(*) AS n FROM media_people_removed'), 0);
});

test('"Not this person" on a file with a face and a link: the link goes too and is marked; its Undo brings both back', async () => {
  const a = media('both.mp4'), b = media('other.mp4');
  const pid = links.ensurePerson({ name: 'Both Ways' }).id;
  store.saveFileResult(a, MODEL, { groups: [group(vec(3))] }, { isVideo: true });
  store.saveFileResult(b, MODEL, { groups: [group(vec(3))] }, { isVideo: true });
  sql().prepare('UPDATE face_groups SET cluster_id = ? WHERE media_id IN (?, ?)').run(pid, a, b);
  store.bumpPeople();
  links.linkFiles(pid, [a], 'stash');
  assert.strictEqual(people.files(pid).files[a].linked, true);
  const r = await post(`/api/faces/people/${pid}/not-in`, { mediaId: a });
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  assert.ok(!people.files(pid).ids.includes(a), 'the file leaves the page');
  assert.deepStrictEqual(links.removedFilesOf(pid), [a]);
  assert.deepStrictEqual(links.linkFiles(pid, [a], 'stash').blocked, 1, 'an import does not put it back');
  const u = await post(`/api/faces/people/${pid}/restore`, { undo: r.body.undo });
  assert.strictEqual(u.status, 200, JSON.stringify(u.body));
  assert.ok(people.files(pid).ids.includes(a));
  assert.strictEqual(people.files(pid).files[a].linked, true, 'the link is back');
  assert.deepStrictEqual(links.removedFilesOf(pid), []);
  // An unlink token is not a not-in token (and the other way round).
  const un = await post(`/api/faces/people/${pid}/unlink`, { mediaIds: [a] });
  assert.strictEqual((await post(`/api/faces/people/${pid}/restore`, { undo: un.body.undo })).status, 404);
});

/* ── The page ─────────────────────────────────────────────────────────── */

const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'player-lib', f), 'utf8').replace(/\r\n/g, '\n');

test('page: the Remove question says what goes and that the files stay; escaped; plain words', () => {
  const tab = read('faces-tab.js');
  const fn = /function ftRemoveAskHtml\(name, files\) \{[\s\S]*?\n\}/.exec(tab)[0];
  const ctx = { escapeHtml: (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'), Number, String };
  vm.createContext(ctx);
  vm.runInContext(`const ftEsc = (s) => escapeHtml(String(s ?? ''));\n${fn}`, ctx);
  assert.strictEqual(ctx.ftRemoveAskHtml('Jane', 3),
    '<p class="vault-modal-hint"><b class="ft-pm-name">Jane</b> is removed from Vault, with their other names, links, details, studios and any face fingerprints from a people pack, and taken off the 3 files they are in. The files themselves stay in your library. This cannot be undone.</p>');
  assert.match(ctx.ftRemoveAskHtml('Jane', 1), /taken off the file they are in\. The files themselves stay/);
  assert.strictEqual(ctx.ftRemoveAskHtml('Jane', 0),
    '<p class="vault-modal-hint"><b class="ft-pm-name">Jane</b> is removed from Vault, with their other names, links, details, studios and any face fingerprints from a people pack. This cannot be undone.</p>');
  assert.ok(!ctx.ftRemoveAskHtml('<img src=x>', 2).includes('<img'));
  // Offered in the More menu in both modes, only for a person with no face; Names waiting uses the same words.
  const menu = /function ftMoreMenu\(anchor\) \{[\s\S]*?\n\}/.exec(tab)[0];
  assert.match(menu, /const remove = p\.hasFaces === false \? \[\{ label: 'Remove this person', run: \(\) => ftRemovePerson\(p\) \}\] : \[\];/);
  assert.strictEqual((menu.match(/\.\.\.remove,/g) || []).length, 2, 'normal and people-only menus');
  // Names private: the question's text leaves the name out too (security review, test/stash-security-paths.test.js).
  assert.match(tab, /async function ftWaitRemove\(id\) \{[\s\S]*?html: ftRemoveAskHtml\(ftPrivate\(\) \? '' : p\.name, p\.files \|\| 0\),/);
  const remove = /async function ftRemovePerson\(p\) \{[\s\S]*?\n\}/.exec(tab)[0];
  assert.match(remove, /label: 'Remove person', value: 'go', danger: true/);
  assert.match(remove, /\/api\/faces\/names\/\$\{p\.id\}\/remove/);
  for (const s of [fn, remove, menu]) assert.ok(!/—/.test(s), 'no em dash');
});

test('page: "Not in this file" on link-only tiles and on a file\'s People row chip, with Undo; plain words', () => {
  const tab = read('faces-tab.js');
  const faces = read('faces.js');
  const tile = /function facesTileExtrasHtml\(media\) \{[\s\S]*?\n\}/.exec(tab)[0];
  assert.match(tile, /<button class="ft-notme" type="button" onclick="event\.stopPropagation\(\); facesNotInFile\(\$\{media\.id\}\)"\n\s+title="This person is not in this file" aria-label="Not in this file">/);
  assert.match(tile, /<span class="ft-notme-text"> Not in this file<\/span>/);
  const notIn = /async function facesNotInFile\(mediaId\) \{[\s\S]*?\n\}/.exec(tab)[0];
  assert.match(notIn, /\/unlink`, \{ method: 'POST', json: \{ mediaIds: \[mediaId\] \} \}/);
  assert.match(notIn, /Took this file off \$\{ftEsc\(name\)\}\./);
  assert.match(notIn, /'Took this file off this person\.'/);
  assert.match(notIn, /\/unlink\/undo`/);
  const chip = /async function facesLinkedOff\(mediaId, personId\) \{[\s\S]*?\n\}/.exec(faces)[0];
  assert.match(chip, /Took \$\{escapeHtml\(name\)\} off this file\./);
  assert.match(faces, /\{ label: 'Not in this file', run: \(\) => facesLinkedOff\(mediaId, pid\) \}/);
  // The bulk "Take N files out" sends link-only files to unlink, the rest to not-in.
  assert.match(tab, /const linked = ids\.filter\(linkOnly\);/);
  for (const s of [tile, notIn, chip]) assert.ok(!/—/.test(s), 'no em dash');
});
