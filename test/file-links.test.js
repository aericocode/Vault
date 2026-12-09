/**
 * People in files without a face (lib/faces/file-links.js, Import from Stash
 * 2026-12-08): ensurePerson, linkFiles / unlinkFiles and the readers, and
 * every place Vault answers "files of this person" or "people in this file"
 * with a face only, a link only, and both (counted once). Upkeep: deleting a
 * file or a person, merges both ways, hiding, trash, pruning, sorting and a
 * re-check, delete-all. Faces are written straight into the tables (or by
 * store.saveFileResult with the stub vectors); no models, no network.
 */

require('./helpers/no-real-lm');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-file-links-'));
process.env.VAULT_DB = path.join(tmp, 'library.db');
process.env.VAULT_SETTINGS_FILE = path.join(tmp, 'settings.json');
process.env.VAULT_THUMBS = path.join(tmp, 'thumbs');
process.env.VAULT_TEMP = path.join(tmp, 'temp');
process.env.VAULT_OFFLINE = '1';
delete process.env.VAULT_DB_PASSWORD;

const db = require('../lib/database');
const faces = require('../lib/faces/service');
const store = require('../lib/faces/store');
const people = require('../lib/faces/people');
const links = require('../lib/faces/file-links');
const studios = require('../lib/studios');
const details = require('../lib/detail-fields');
const { createFakes, group, person: vec } = require('./helpers/faces-fakes');

const MODEL = 'stub-v1';
const T = '2026-01-02T03:04:05.000Z';
const fk = createFakes({ modelId: MODEL });
let svc;
const sql = () => db.get();
const one = (s, ...a) => sql().prepare(s).get(...a);
const all = (s, ...a) => sql().prepare(s).all(...a);

let n = 0;
function media(name, { type = 'video', trashed = false, studio = null } = {}) {
  n++;
  return Number(sql().prepare(`INSERT INTO media (filepath, filename, media_type, user_trashed, studio_id, faces_model, faces_indexed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(path.join(tmp, `${n}-${name}`), name, type, trashed ? 1 : 0, studio, MODEL, T).lastInsertRowid);
}
function named(name, f = {}) {
  return Number(sql().prepare(`INSERT INTO face_people (name, name_key, favorite, hidden, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(name, name == null ? null : name.trim().toLowerCase(), f.favorite ? 1 : 0, f.hidden ? 1 : 0, T, T).lastInsertRowid);
}
function face(mid, pid, { hidden = false, appearances = 1 } = {}) {
  return Number(sql().prepare(`INSERT INTO face_groups (media_id, appearances, best_bbox, det_score, model, hidden, cluster_id, created_at)
    VALUES (?, ?, '[0,0,0.1,0.1]', 0.95, ?, ?, ?, ?)`).run(mid, appearances, MODEL, hidden ? 1 : 0, pid, T).lastInsertRowid);
}
function studio(name) {
  return Number(sql().prepare('INSERT INTO studios (name, name_key, created_at, updated_at) VALUES (?, ?, ?, ?)')
    .run(name, name.toLowerCase(), T, T).lastInsertRowid);
}
function clear() {
  for (const t of ['media_people', 'face_groups', 'face_vectors', 'face_people', 'studio_people', 'studios', 'media', 'face_person_rejects']) {
    sql().prepare(`DELETE FROM ${t}`).run();
  }
  store.bumpPeople();
  people.resetCaches();
}
const listed = (q = {}) => people.list({ limit: 1000, ...q });
const entryOf = (q, id) => listed(q).people.find(p => p.id === id);

test.before(() => {
  db.init();
  svc = faces.setInstance(faces.createService({
    modelStore: fk.modelStore, engineFactory: fk.engineFactory, analyze: fk.analyze, frames: fk.frames,
    isVaultLocked: () => false, isMigrateRunning: () => false, peopleDebounceMs: 20,
  }));
  svc.updateSettings({ enabled: true });
});
test.after(() => { db.close(); try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });
test.beforeEach(clear);

/* ── ensurePerson ──────────────────────────────────────────────────────── */

test('ensurePerson: a new named person with no faces, details cleaned the editor way', () => {
  const uv = store.peopleUserVersion(), pv = store.peopleVersion();
  const r = links.ensurePerson({
    name: '  Jane   Doe ', aliases: ['JD', 'jane doe', 'J.D.', 'JD'], urls: ['https://a.example/jane', 'not a link', 'https://a.example/jane'],
    description: ' About ', notes: 'Gender: Female', born: '1990-05', yearStart: 2010, yearEnd: 2015, favorite: true,
    measurements: ' 34C-24-34 ',
  });
  assert.deepStrictEqual(r.created, true);
  const row = one('SELECT * FROM face_people WHERE id = ?', r.id);
  assert.strictEqual(row.name, 'Jane Doe');
  assert.strictEqual(row.name_key, 'jane doe');
  assert.strictEqual(row.aliases, 'JD\nJ.D.');
  assert.strictEqual(row.urls, 'https://a.example/jane');
  assert.strictEqual(row.description, 'About');
  assert.strictEqual(row.notes, 'Gender: Female');
  assert.strictEqual(row.born, '1990-05');
  assert.deepStrictEqual([row.year_start, row.year_end, row.favorite, row.hidden], [2010, 2015, 1, 0]);
  assert.strictEqual(row.measurements, '34C-24-34');
  assert.ok(store.peopleUserVersion() > uv, 'the people lists notice');
  assert.strictEqual(store.peopleVersion(), pv, 'no face changed person: the sorting job keeps its centroids');
  assert.strictEqual(one('SELECT COUNT(*) AS n FROM face_groups').n, 0, 'no face work');
});

test('ensurePerson: an existing name (any case, spacing or look-alike letters) is returned untouched', () => {
  const id = named('Jane Doe');
  sql().prepare("UPDATE face_people SET description = 'mine', aliases = 'Janie' WHERE id = ?").run(id);
  const before = one('SELECT * FROM face_people WHERE id = ?', id);
  for (const name of ['Jane Doe', 'JANE DOE', '  jane   doe ', 'Ｊａｎｅ Ｄｏｅ']) {
    assert.deepStrictEqual(links.ensurePerson({ name, description: 'theirs', aliases: ['Other'], measurements: '1-2-3' }), { id, created: false }, name);
  }
  assert.deepStrictEqual(one('SELECT * FROM face_people WHERE id = ?', id), before);
  assert.strictEqual(one('SELECT COUNT(*) AS n FROM face_people').n, 1);
  // Its own new people are found again in the same run.
  const a = links.ensurePerson({ name: 'Zoë Ray' });
  assert.deepStrictEqual(links.ensurePerson({ name: 'ZOË RAY' }), { id: a.id, created: false });
});

test('ensurePerson: over-long or unreadable imported text is cut or left out, never refused', () => {
  const long = 'x'.repeat(9000);
  const r = links.ensurePerson({
    name: 'N'.repeat(300), aliases: ['A'.repeat(500), ...Array.from({ length: 100 }, (_, i) => `alias number ${i} ${'y'.repeat(60)}`)],
    urls: [`https://a.example/${'z'.repeat(2100)}`, 'https://ok.example', ...Array.from({ length: 300 }, (_, i) => `https://b.example/${i}/${'q'.repeat(20)}`)],
    description: long, notes: long, measurements: 'm'.repeat(500), born: '1990-13-40', yearStart: 1500, yearEnd: 2000,
  });
  const row = one('SELECT * FROM face_people WHERE id = ?', r.id);
  assert.strictEqual(row.name.length, 120);
  assert.strictEqual(row.description.length, details.MAX_TEXT);
  assert.strictEqual(row.notes.length, details.MAX_TEXT);
  assert.strictEqual(row.measurements.length, details.MAX_MEASUREMENTS);
  assert.ok(row.aliases.length <= details.MAX_TEXT && details.aliasList(row.aliases)[0].length === details.MAX_NAME);
  assert.ok(row.urls.length <= details.MAX_TEXT && row.urls.startsWith('https://ok.example'));
  assert.strictEqual(row.born, null);
  assert.deepStrictEqual([row.year_start, row.year_end], [null, null], 'an end year without a usable start goes too');
  // What it stored passes the editor's own checks.
  details.readDetails({ aliases: row.aliases, urls: row.urls, description: row.description, notes: row.notes, measurements: row.measurements },
    null, { born: true, measurements: true });
  assert.throws(() => links.ensurePerson({ name: '  ​ ' }), { status: 400, code: 'BAD_NAME' });
  assert.throws(() => links.ensurePerson({}), { status: 400 });
});

/* ── linkFiles / unlinkFiles / readers ─────────────────────────────────── */

test('linkFiles: idempotent, skips ids with no file, batched for tens of thousands; unlinkFiles', () => {
  const p = links.ensurePerson({ name: 'Linda' }).id;
  const a = media('a.mp4'), b = media('b.jpg', { type: 'image' });
  sql().prepare('UPDATE face_people SET updated_at = ? WHERE id = ?').run(T, p);
  const lv = store.linkVersion(), uv = store.peopleUserVersion();
  assert.deepStrictEqual(links.linkFiles(p, [a, b, a, 999999, -1, 'x'], 'stash'), { added: 2, skipped: 1, blocked: 0 });
  assert.ok(store.linkVersion() > lv && store.peopleUserVersion() > uv);
  assert.notStrictEqual(one('SELECT updated_at FROM face_people WHERE id = ?', p).updated_at, T, 'the person shows as changed');
  const v2 = store.linkVersion();
  assert.deepStrictEqual(links.linkFiles(p, [a, b], 'user'), { added: 0, skipped: 2, blocked: 0 });
  assert.strictEqual(store.linkVersion(), v2, 'nothing new: nothing moves');
  assert.deepStrictEqual(links.filesOf(p).map(f => [f.mediaId, f.source, f.trashed]), [[a, 'stash', false], [b, 'stash', false]]);
  assert.deepStrictEqual(links.peopleOf(a).map(x => [x.personId, x.name, x.hidden, x.source]), [[p, 'Linda', false, 'stash']]);
  assert.throws(() => links.linkFiles(424242, [a]), { status: 404 });
  assert.throws(() => links.linkFiles(p, 'nope'), { status: 400 });
  assert.deepStrictEqual(links.unlinkFiles(p, [a, 777]), { removed: 1 });
  assert.deepStrictEqual(links.filesOf(p).map(f => f.mediaId), [b]);
  // 30,000 ids (most with no file) in one call.
  const ids = Array.from({ length: 30000 }, (_, i) => 1_000_000 + i).concat([a]);
  assert.deepStrictEqual(links.linkFiles(p, ids, 'stash'), { added: 1, skipped: 30000, blocked: 0 });
});

/* ── Reader sites: face only, link only, both ──────────────────────────── */

function threeWays() {
  const faceOnly = named('Face Only');
  const linkOnly = named('Link Only');
  const both = named('Both Ways');
  const v1 = media('v1.mp4'), v2 = media('v2.mp4'), p1 = media('p1.jpg', { type: 'image' }), tr = media('t.mp4', { trashed: true });
  face(v1, faceOnly);
  face(v1, both, { appearances: 3 });
  links.linkFiles(linkOnly, [v1, p1, tr], 'stash');
  links.linkFiles(both, [v1, v2], 'stash');   // v1: face and link (counted once)
  return { faceOnly, linkOnly, both, v1, v2, p1, tr };
}

test('people list, cards and total: a link-only person is a normal person; a file with both counts once; trash stays out', () => {
  const x = threeWays();
  const l = listed();
  const by = (id) => l.people.find(p => p.id === id);
  assert.deepStrictEqual([by(x.faceOnly).files, by(x.faceOnly).videos, by(x.faceOnly).photos], [1, 1, 0]);
  assert.deepStrictEqual([by(x.linkOnly).files, by(x.linkOnly).videos, by(x.linkOnly).photos], [2, 1, 1]);
  assert.deepStrictEqual([by(x.both).files, by(x.both).videos, by(x.both).photos], [2, 2, 0]);
  assert.strictEqual(by(x.linkOnly).coverUrl, null, 'no face: the blank picture');
  assert.strictEqual(by(x.linkOnly).screenS, 0);
  assert.strictEqual(l.counts.all, 3);
  assert.strictEqual(l.counts.named, 3);
  assert.strictEqual(people.total(), 3);
  // statsMap stays the faces alone ("has faces").
  assert.ok(!people.statsMap().has(x.linkOnly));
  assert.strictEqual(people.statsMap().get(x.both).files, 1);
  // A person whose only linked file is in the trash is not shown.
  const gone = named('Only Trash');
  links.linkFiles(gone, [x.tr], 'stash');
  assert.strictEqual(entryOf({}, gone), undefined);
  assert.strictEqual(people.total(), 3);
});

test('person page: GET person and its files list linked files once, linked: true, no groups for link-only', () => {
  const x = threeWays();
  const p = people.get(x.linkOnly);
  assert.deepStrictEqual([p.files, p.videos, p.photos], [2, 1, 1]);
  const f = people.files(x.linkOnly);
  assert.deepStrictEqual(f.ids, [x.v1, x.p1]);
  assert.deepStrictEqual(f.files[x.v1], { firstTimeS: null, appearances: 0, groupIds: [], linked: true });
  assert.deepStrictEqual(people.files(x.linkOnly, 'photo').ids, [x.p1]);
  assert.deepStrictEqual(people.files(x.linkOnly, 'video').ids, [x.v1]);
  const b = people.files(x.both);
  assert.deepStrictEqual(b.ids, [x.v1, x.v2], 'the faced video first, each file once');
  assert.strictEqual(b.files[x.v1].linked, true);
  assert.strictEqual(b.files[x.v1].groupIds.length, 1);
  assert.strictEqual(b.files[x.v2].groupIds.length, 0);
  const fo = people.files(x.faceOnly);
  assert.strictEqual(fo.files[x.v1].linked, undefined, 'face only: as before');
  assert.strictEqual(people.get(x.both).files, 2);
});

test('people in a file (GET /api/media/:id/faces): linked people with no face there, hidden people left out', () => {
  const x = threeWays();
  const hid = named('Hidden Linked', { hidden: true });
  links.linkFiles(hid, [x.v1], 'stash');
  const out = svc.fileFaces(x.v1);
  assert.deepStrictEqual(out.groups.map(g => g.personName).sort(), ['Both Ways', 'Face Only']);
  assert.deepStrictEqual(out.linked, [{ personId: x.linkOnly, personName: 'Link Only', coverUrl: null }], 'Both Ways has a face here: once');
  assert.deepStrictEqual(svc.fileFaces(x.v2).linked.map(l => l.personId), [x.both]);
  // A file with no link at all: an empty list.
  assert.deepStrictEqual(svc.fileFaces(media('none.mp4')).linked, []);
});

test('studios: members found in files count linked files once; a person page lists the studios of linked files', () => {
  const s = studio('Acme');
  const x = threeWays();
  sql().prepare('UPDATE media SET studio_id = ? WHERE id IN (?, ?, ?)').run(s, x.v1, x.v2, x.p1);
  const st = studios.get(s);
  const files = new Map(st.people.map(p => [p.id, p.files]));
  assert.strictEqual(files.get(x.faceOnly), 1);
  assert.strictEqual(files.get(x.linkOnly), 2);
  assert.strictEqual(files.get(x.both), 2);
  assert.deepStrictEqual(people.get(x.linkOnly).studios.map(t => [t.id, t.files]), [[s, 2]]);
  assert.deepStrictEqual(people.get(x.both).studios.map(t => [t.id, t.files]), [[s, 2]]);
  sql().prepare('UPDATE face_people SET hidden = 1 WHERE id = ?').run(x.linkOnly);
  store.bumpPeople();
  assert.ok(!studios.get(s).people.some(p => p.id === x.linkOnly), 'a hidden person is not listed on a studio');
});

test('hiding a person: their card moves to Hidden, the file panel leaves them out', () => {
  const x = threeWays();
  people.update(x.linkOnly, { hidden: true });
  assert.strictEqual(entryOf({}, x.linkOnly), undefined);
  assert.strictEqual(entryOf({ filter: 'hidden' }, x.linkOnly).files, 2);
  assert.strictEqual(people.total(), 2);
  assert.deepStrictEqual(svc.fileFaces(x.v1).linked, []);
});

/* ── Upkeep ────────────────────────────────────────────────────────────── */

test('deleting a file takes its links; deleting a person (any path) takes theirs', () => {
  const x = threeWays();
  const lv = store.linkVersion();
  db.deleteRecords([x.v1]);
  assert.strictEqual(one('SELECT COUNT(*) AS n FROM media_people WHERE media_id = ?', x.v1).n, 0);
  assert.ok(store.linkVersion() > lv);
  assert.strictEqual(entryOf({}, x.linkOnly).files, 1);
  // Any delete of the row (people packs' Take out, the sorter...) takes the links.
  sql().prepare('DELETE FROM face_people WHERE id = ?').run(x.linkOnly);
  assert.strictEqual(one('SELECT COUNT(*) AS n FROM media_people WHERE person_id = ?', x.linkOnly).n, 0);
  const emptyNamed = named('Just A Name');
  people.removeEmpty(emptyNamed);
  assert.strictEqual(people.personRow(emptyNamed), null);
});

test('merge, both directions: links move to the survivor, no duplicates, the file once', () => {
  for (const dir of ['into-linked', 'into-faced']) {
    clear();
    const x = threeWays();
    const [into, from] = dir === 'into-linked' ? [x.linkOnly, x.both] : [x.both, x.linkOnly];
    people.merge([into, from], into);
    assert.strictEqual(people.personRow(from), null);
    assert.deepStrictEqual(all('SELECT media_id FROM media_people WHERE person_id = ? ORDER BY media_id', into).map(r => r.media_id),
      [x.v1, x.v2, x.p1, x.tr].sort((a, b) => a - b), dir);
    assert.strictEqual(one('SELECT COUNT(*) AS n FROM media_people WHERE person_id = ?', from).n, 0);
    const f = people.files(into);
    assert.deepStrictEqual([...f.ids].sort((a, b) => a - b), [x.v1, x.v2, x.p1].sort((a, b) => a - b), dir);
    assert.strictEqual(entryOf({}, into).files, 3, dir);
  }
});

test('renaming a face person to a link-only name takes that person in (their files come along)', () => {
  const x = threeWays();
  const unnamed = named(null);
  const m = media('u.mp4');
  face(m, unnamed);
  const r = people.update(unnamed, { name: 'link only' });
  assert.strictEqual(r.mergedInto, null);
  assert.strictEqual(people.personRow(x.linkOnly), null);
  assert.deepStrictEqual(people.files(unnamed).ids.sort((a, b) => a - b), [m, x.v1, x.p1].sort((a, b) => a - b));
});

test('pruning, sorting and a re-check never delete or empty a person who only has links', async () => {
  const keep = links.ensurePerson({ name: 'Kept By Links' }).id;
  const unnamedLinked = named(null);
  const m1 = media('k1.mp4'), m2 = media('k2.jpg', { type: 'image' });
  links.linkFiles(keep, [m1, m2], 'stash');
  links.linkFiles(unnamedLinked, [m2], 'user');
  sql().transaction(() => store.pruneEmptyPeople(sql(), [keep, unnamedLinked]))();
  assert.ok(people.personRow(keep) && people.personRow(unnamedLinked), 'prune leaves people with links');
  // Faces arrive in a linked file and are sorted; then the file is checked again.
  store.saveFileResult(m1, MODEL, { groups: [group(vec(5)), group(vec(6))] }, { isVideo: true });
  await svc.sortPeopleNow();
  store.saveFileResult(m1, MODEL, { groups: [group(vec(7))] }, { isVideo: true });
  await svc.sortPeopleNow();
  assert.ok(people.personRow(keep));
  assert.deepStrictEqual(links.filesOf(keep).map(f => f.mediaId), [m1, m2]);
  assert.strictEqual(entryOf({}, keep).files, 2);
});

test('delete all face data keeps people who are in files without a face, with those links', () => {
  const x = threeWays();
  const s = studio('S');
  sql().prepare('INSERT INTO studio_people (studio_id, person_id, created_at) VALUES (?, ?, ?), (?, ?, ?)').run(s, x.linkOnly, T, s, x.faceOnly, T);
  store.deleteAllData();
  assert.ok(people.personRow(x.linkOnly) && people.personRow(x.both));
  assert.strictEqual(people.personRow(x.faceOnly), null);
  assert.strictEqual(one('SELECT COUNT(*) AS n FROM face_groups').n, 0);
  assert.deepStrictEqual(all('SELECT person_id FROM studio_people').map(r => r.person_id), [x.linkOnly]);
  assert.strictEqual(entryOf({}, x.linkOnly).files, 2);
  assert.strictEqual(entryOf({}, x.both).files, 2);
});

test('no links at all: total() runs the query it always ran', () => {
  named('A');
  const seen = [];
  const d = sql();
  const orig = d.prepare;
  d.prepare = function (src) { seen.push(String(src)); return orig.call(this, src); };
  try { people.resetCaches(); people.total(); } finally { d.prepare = orig; }
  assert.ok(seen.some(s => s.includes('COUNT(*) AS n FROM face_people')), seen.join('\n'));
  assert.deepStrictEqual(seen.filter(s => s.includes('media_people')), ['SELECT 1 FROM media_people LIMIT 1'], 'only the one index probe');
});

/* ── Measurements ──────────────────────────────────────────────────────── */

test('measurements: save, clear, one line, limit and type checked, survives a merge, shown on the person', () => {
  const id = named('Mia');
  assert.strictEqual(people.update(id, { measurements: '  86-61-89 \n cm ' }).person.measurements, '86-61-89 cm');
  assert.strictEqual(people.get(id).measurements, '86-61-89 cm');
  assert.throws(() => people.update(id, { measurements: 'x'.repeat(201) }), { status: 400, code: 'TOO_LONG' });
  assert.throws(() => people.update(id, { measurements: 42 }), { status: 400 });
  assert.strictEqual(people.update(id, { measurements: '' }).person.measurements, null);
  assert.strictEqual(people.update(id, { measurements: '1-2-3' }).person.measurements, '1-2-3');
  assert.strictEqual(people.update(id, { measurements: null }).person.measurements, null);
  // Studios never take it.
  assert.deepStrictEqual(details.readDetails({ measurements: '1' }, null), {});
  // A merge fills it from the other when the survivor has none.
  const other = named('Mia Two');
  sql().prepare("UPDATE face_people SET measurements = '90-60-90' WHERE id = ?").run(other);
  const m = media('mia.mp4');
  face(m, id); face(m, other);
  people.merge([id, other], id);
  assert.strictEqual(people.get(id).measurements, '90-60-90');
});

test('measurements never go into a people pack', () => {
  const exporter = require('../lib/peoplepack/export');
  const schema = require('../lib/peoplepack/schema');
  const id = links.ensurePerson({ name: 'Packed Person', description: 'd', measurements: 'SECRET-MEASURE-86' }).id;
  const { pack } = exporter.buildPack({ personIds: [id], details: true, studios: false });
  assert.strictEqual(pack.people.length, 1);
  assert.ok(!JSON.stringify(pack).includes('SECRET-MEASURE'), 'no measurements in the pack');
  assert.ok(!JSON.stringify(pack).includes('measurements'));
  const bytes = schema.encode(pack);
  assert.ok(!Buffer.from(bytes).toString('latin1').includes('SECRET-MEASURE'));
  assert.ok(!JSON.stringify(schema.decode(bytes)).includes('SECRET-MEASURE'));
});

/* ── Page bits ─────────────────────────────────────────────────────────── */

test('page: a file\'s People row draws linked people as chips with their name, escaped; the person grid labels link-only files', () => {
  const vm = require('node:vm');
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'player-lib', f), 'utf8').replace(/\r\n/g, '\n');
  const src = read('faces.js');
  const fn = /function facesLinkedHtml\(mediaId, info\) \{[\s\S]*?\n\}/.exec(src);
  assert.ok(fn, 'facesLinkedHtml in faces.js');
  const ctx = {
    escapeHtml: (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    facesNames: () => false,
  };
  ctx.facesPmName = (name) => `<span class="ft-pm-name">${ctx.escapeHtml(name)}</span>`;
  vm.createContext(ctx);
  vm.runInContext(fn[0], ctx);
  assert.strictEqual(ctx.facesLinkedHtml(5, { linked: [] }), '');
  const html = ctx.facesLinkedHtml(5, { linked: [{ personId: 9, personName: '<b>Jo</b>', coverUrl: null }] });
  assert.match(html, /data-face-person="9"/);
  assert.match(html, /&lt;b&gt;Jo&lt;\/b&gt;\. No face found in this file yet/);
  assert.ok(!html.includes('<b>Jo'));
  assert.ok(!/—/.test(html), 'no em dash');
  // The click goes to the person in Faces; the person grid shows a plain label and no "Not this person".
  assert.match(src, /closest\('\.face-chip\[data-face-person\]'\)/);
  const tab = read('faces-tab.js');
  assert.match(tab, /if \(ftLite\(\) \|\| \(info\.linked && !\(info\.groupIds \|\| \[\]\)\.length\)\) \{[\s\S]{0,800}?\$\{lite \? 'Added to this file' : 'No face found yet'\}<\/span><button class="ft-notme"[^>]*facesNotInFile\(\$\{media\.id\}\)/);
  // Face search off: nothing looked, so it does not say "not found yet".
  assert.match(tab, /Face search is off, so Vault does not look for faces\./);
  assert.match(tab, /\{ key: 'measure', label: 'Measurements', add: 'Add measurements' \}/);
  assert.match(tab, /id="pdMeasure"/);
  // Both measurement fields send one line, spaces collapsed (as the server stores it).
  assert.ok(tab.includes("val('pdMeasure').replace(/\\s+/g, ' ').trim()"));
  assert.ok(tab.includes("measurements: val('input').replace(/\\s+/g, ' ').trim()"));
});
