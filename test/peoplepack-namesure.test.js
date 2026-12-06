/**
 * People packs: "Name sure matches" (lib/faces/pack-auto.js, owner's
 * decision 2026-12-05: on by default per pack). With it on, a fingerprint
 * that passed Check fingerprints names faces by itself under the join rule
 * Vault uses for its own faces; everything it names is recorded and can be
 * undone. The questions-only mode (the setting off) keeps its own tests in
 * peoplepack-fingerprints / -security / -fpcheck.test.js.
 *
 * Same set-up as those: the real faces service on the stub engine (stub
 * IR-50 mapped onto the pack's model code), synthetic 512-number faces
 * written into the tables, the real sorting job.
 */

require('./helpers/no-real-lm');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-ppnamesure-'));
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
const candidates = require('../lib/faces/candidates');
const packRefs = require('../lib/faces/pack-refs');
const packAuto = require('../lib/faces/pack-auto');
const peoplepack = require('../lib/peoplepack');
const exporter = require('../lib/peoplepack/export');
const importer = require('../lib/peoplepack/import');
const fpCheck = require('../lib/peoplepack/fp-check');
const { peopleThresholds } = require('../lib/faces/thresholds');
const { createFakes } = require('./helpers/faces-fakes');

const IR50 = 'adaface-ir50-webface4m';
const IR101 = 'adaface-ir101-webface12m';
const PW = 'correct horse battery';
const T = '2026-01-02T03:04:05.000Z';
const fk = createFakes({ modelId: 'stub-ir50' });
const svc = faces.setInstance(faces.createService({
  modelStore: fk.modelStore, engineFactory: fk.engineFactory, analyze: fk.analyze, frames: fk.frames,
  isVaultLocked: () => false, isMigrateRunning: () => false, peopleDebounceMs: 20,
}));
packRefs._setStubModelsForTest({ 'stub-ir50': IR50, 'stub-ir101': IR101 });
const TH = peopleThresholds('stub-ir50');

const sql = () => db.get();
const q = (s, ...a) => sql().prepare(s).all(...a);
const one = (s, ...a) => sql().prepare(s).get(...a);

function rng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function unit(v) { let s = 0; for (const x of v) s += x * x; s = Math.sqrt(s); return Float32Array.from(v, x => x / s); }
function randomUnit(seed) {
  const r = rng(seed);
  const v = new Float32Array(512);
  for (let i = 0; i < 512; i++) v[i] = Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());
  return unit(v);
}
const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
/** A face of identity `base` at about cosine c to it. */
function like(base, c, seed) {
  const n = randomUnit(seed);
  const d = dot(n, base);
  const o = unit(n.map((x, i) => x - d * base[i]));
  return unit(base.map((x, i) => c * x + Math.sqrt(1 - c * c) * o[i]));
}
const ID = Array.from({ length: 40 }, (_, i) => randomUnit(52000 + i));
let seed = 1;

let mediaN = 0;
function addMedia() {
  mediaN++;
  return Number(sql().prepare('INSERT INTO media (filepath, filename, media_type, faces_model) VALUES (?, ?, ?, ?)')
    .run(path.join(tmp, `m${mediaN}.jpg`), `m${mediaN}.jpg`, 'image', 'stub-ir50').lastInsertRowid);
}
function addFace(vec, { media = addMedia(), model = 'stub-ir50', cluster = null } = {}) {
  const g = Number(sql().prepare(`INSERT INTO face_groups (media_id, best_bbox, det_score, model, cluster_id, created_at)
    VALUES (?, '[0.1,0.1,0.2,0.2]', 0.9, ?, ?, ?)`).run(media, model, cluster, T).lastInsertRowid);
  sql().prepare('INSERT INTO face_vectors (group_id, media_id, embedding) VALUES (?, ?, ?)').run(g, media, store.encodeEmbedding(vec));
  return g;
}
function person(name = null) {
  return Number(sql().prepare('INSERT INTO face_people (name, name_key, created_at, updated_at) VALUES (?, ?, ?, ?)')
    .run(name, name == null ? null : name.trim().toLowerCase(), T, T).lastInsertRowid);
}
const rec = (name) => ({ name, aliases: [], urls: [], description: null, born: null, yearStart: null, yearEnd: null });
function pack(list, label = 'Friend') {
  return {
    label, studios: [], memberships: [],
    people: list.map(([n]) => rec(n)),
    vectors: list.flatMap(([, vs], i) => vs.map(v => ({ person: i, model: v.model || IR50, kind: v.kind || 'mean', vector: v.vector }))),
  };
}
const idOf = (name) => one('SELECT id FROM face_people WHERE name = ?', name).id;
const clusterOf = (g) => one('SELECT cluster_id FROM face_groups WHERE id = ?', g).cluster_id;
const pairOf = (a, b) => one('SELECT * FROM face_person_suggestions WHERE a = ? AND b = ?', Math.min(a, b), Math.max(a, b));
const autoRows = (packId) => q('SELECT * FROM face_pack_auto WHERE pack_id = ? ORDER BY group_id', packId);
async function sort() { store.bumpPeople(); await svc.sortPeopleNow(); }
/** Add a pack (the default choices: Name sure matches ON), then the user's own Check fingerprints. */
function applyChecked(p, choices = {}, opts = {}) {
  const r = importer.apply(p, choices, opts);
  const check = r.packId != null ? fpCheck.checkNow({ packId: r.packId }) : null;
  return { ...r, check };
}
/** Who is in which person, and their marks: the grouping a test compares. */
function grouping() {
  return q('SELECT id, cluster_id, person_locked, confirmed, recheck_ask, recheck_from FROM face_groups ORDER BY id');
}
function peopleRows(ids) {
  return ids.map(id => one('SELECT id, name, created_at, updated_at, favorite, hidden FROM face_people WHERE id = ?', id) || null);
}

function wipe() {
  for (const t of ['face_groups', 'face_vectors', 'face_people', 'face_person_suggestions', 'face_pair_decisions', 'face_person_rejects',
    'face_pack_refs', 'people_packs', 'people_pack_changes', 'media', 'studios', 'studio_people', 'face_pack_auto', 'face_pack_auto_blocks']) {
    sql().prepare(`DELETE FROM ${t}`).run();
  }
  sql().prepare("DELETE FROM face_meta WHERE key IN ('pack_rescore', 'model_switch')").run();
  store.bumpPeople();
  candidates.reset();
}

test.before(() => {
  db.init();
  svc.updateSettings({ enabled: true });
});
test.after(() => { svc._sorter.cancel(); });

/* ── The owner's scenario ─────────────────────────────────────────────── */

test("owner's scenario: export from A, import into an empty B with the default, check, then the same faces arrive: they join, no question", async () => {
  wipe();
  // Library A: Ana and Bea named, 4 files each.
  const ana = person('Ana'), bea = person('Bea');
  const anaFaces = [], beaFaces = [];
  for (let f = 0; f < 4; f++) { anaFaces.push(like(ID[0], 0.85, seed++)); beaFaces.push(like(ID[1], 0.85, seed++)); }
  anaFaces.forEach(v => addFace(v, { cluster: ana }));
  beaFaces.forEach(v => addFace(v, { cluster: bea }));
  const built = exporter.buildPack({ personIds: [ana, bea], fingerprints: 'mine' });
  const opened = await peoplepack.openPack(await peoplepack.sealPack(built.pack, PW), PW);

  // Library B: empty. Import with the default choices (Name sure matches on), then check.
  wipe();
  const pv = importer.preview(opened);
  const res = applyChecked(opened, {}, { preview: pv });
  assert.strictEqual(res.nameSure, true, 'on by default');
  assert.strictEqual(one('SELECT name_sure FROM people_packs WHERE id = ?', res.packId).name_sure, 1);
  assert.strictEqual(res.check.named.faces, 0, 'nothing to name yet');
  // The same files are scanned into B.
  const ga = anaFaces.map(v => addFace(v));
  const gb = beaFaces.map(v => addFace(v));
  await sort();
  const anaB = idOf('Ana'), beaB = idOf('Bea');
  assert.deepStrictEqual(ga.map(clusterOf), ga.map(() => anaB), 'Ana\'s faces joined the pack person');
  assert.deepStrictEqual(gb.map(clusterOf), gb.map(() => beaB));
  assert.strictEqual(q('SELECT * FROM face_person_suggestions').length, 0, 'no question left to answer');
  // Recorded against the pack, as arriving faces.
  const rows = autoRows(res.packId);
  assert.ok(rows.length >= 2 && rows.every(r => r.how === 'joined'));
  // Never locked or confirmed by it: the user's own marks stay free.
  assert.ok([...ga, ...gb].every(g => one('SELECT person_locked, confirmed FROM face_groups WHERE id = ?', g).person_locked === 0));
  const list = importer.listPacks().packs[0];
  assert.strictEqual(list.nameSure, true);
  assert.deepStrictEqual(list.named, { faces: rows.length, people: new Set(rows.map(r => r.person_id)).size });
  assert.ok(people.get(anaB).packNamed >= 1, 'the person page can say how many');
});

test("owner's scenario, the other order: faces already in B as unnamed people, then import and check: they are merged", async () => {
  wipe();
  const ga = [], gb = [];
  for (let f = 0; f < 3; f++) ga.push(addFace(like(ID[2], 0.85, seed++)));
  for (let f = 0; f < 3; f++) gb.push(addFace(like(ID[3], 0.85, seed++)));
  await sort();
  const ua = clusterOf(ga[0]), ub = clusterOf(gb[0]);
  assert.ok(ua && ub && ua !== ub && ga.every(g => clusterOf(g) === ua), 'set-up: one unnamed person each');
  const before = grouping();
  const res = applyChecked(pack([['Cai', [{ vector: ID[2] }]], ['Dov', [{ vector: ID[3] }]]]));
  const cai = idOf('Cai'), dov = idOf('Dov');
  assert.ok(ga.every(g => clusterOf(g) === cai) && gb.every(g => clusterOf(g) === dov), 'merged into the pack people');
  assert.ok(!one('SELECT 1 FROM face_people WHERE id IN (?, ?)', ua, ub), 'the unnamed people are gone (merged)');
  assert.deepStrictEqual([res.check.named.faces, res.check.named.people], [6, 2]);
  assert.ok(autoRows(res.packId).every(r => r.how === 'merged' && [ua, ub].includes(r.from_person)));
  // The check's status says it; the merge locks nothing.
  assert.ok(ga.every(g => one('SELECT person_locked FROM face_groups WHERE id = ?', g).person_locked === 0));
  // Undo puts back the exact grouping, the same unnamed people, and switches the setting off.
  const u = packAuto.undoNames(res.packId);
  assert.deepStrictEqual(u.counts, { restored: 6, kept: 0 });
  assert.deepStrictEqual(grouping(), before, 'exactly the grouping before');
  assert.deepStrictEqual(peopleRows([ua, ub]).map(r => r && [r.id, r.name, r.created_at]), [[ua, null, T], [ub, null, T]].map(x => [x[0], x[1], one('SELECT created_at FROM face_people WHERE id = ?', x[0]).created_at]));
  assert.strictEqual(one('SELECT name_sure FROM people_packs WHERE id = ?', res.packId).name_sure, 0);
  assert.strictEqual(autoRows(res.packId).length, 0);
  assert.strictEqual(q('SELECT * FROM face_pack_auto_blocks').length, 6, 'a block per face put back');
});

test('the same with the setting off: questions, no joins and no merges', async () => {
  wipe();
  const g = [];
  for (let f = 0; f < 3; f++) g.push(addFace(like(ID[4], 0.85, seed++)));
  await sort();
  const u = clusterOf(g[0]);
  const res = applyChecked(pack([['Eli', [{ vector: ID[4] }]]]), { nameSureMatches: false });
  assert.strictEqual(res.nameSure, false);
  assert.strictEqual(res.check.named.faces, 0);
  await svc.sortPeopleNow();
  assert.ok(g.every(x => clusterOf(x) === u), 'nothing merged');
  assert.ok(pairOf(u, idOf('Eli')), 'a question instead');
  const late = addFace(like(ID[4], 0.95, seed++));
  await sort();
  assert.notStrictEqual(clusterOf(late), idOf('Eli'), 'an arriving face never joins');
  assert.strictEqual(q('SELECT * FROM face_pack_auto').length, 0);
});

/* ── The bar, the margin, who is never merged ─────────────────────────── */

test('weaker than the join bar: a question, never a join or a merge', async () => {
  wipe();
  applyChecked(pack([['Fay', [{ vector: ID[5] }]]]));
  const fay = idOf('Fay');
  // Between the suggest bar and the join bar.
  const c = (TH.suggest + TH.join) / 2;
  const g = addFace(like(ID[5], c, seed++));
  await sort();
  assert.notStrictEqual(clusterOf(g), fay);
  assert.ok(pairOf(clusterOf(g), fay), 'asked instead');
  // The same face as an unnamed person before a check: not merged either.
  const res = applyChecked(pack([['Fay', [{ vector: like(ID[5], 0.999, seed++) }]]], 'Again'), { people: { 0: { action: 'link', id: fay } } });
  assert.strictEqual(res.check.named.faces, 0);
  assert.notStrictEqual(clusterOf(g), fay);
});

test('the margin: a face as close to two pack people stays a question; so does an unnamed person close to another person', async () => {
  wipe();
  const base = ID[6];
  const p1 = like(base, 0.85, seed++), p2 = like(base, 0.85, seed++);
  assert.ok(dot(p1, p2) < 0.9, 'set-up: not twins');
  applyChecked(pack([['Gil', [{ vector: p1 }]], ['Gus', [{ vector: p2 }]]]));
  const g = addFace(like(base, 0.97, seed++));
  await sort();
  assert.ok(![idOf('Gil'), idOf('Gus')].includes(clusterOf(g)), 'joined although two pack people were as close');
  // 2b: an unnamed person whose best other person (a named one of the receiver) is as close.
  wipe();
  const own = person('Hal');
  for (let f = 0; f < 3; f++) addFace(like(ID[7], 0.9, seed++), { cluster: own });
  const gu = addFace(like(ID[7], 0.9, seed++), { cluster: person() });
  // Added as someone new (the default would link Hux to Hal by face).
  const res = applyChecked(pack([['Hux', [{ vector: like(ID[7], 0.97, seed++) }]]]), { people: { 0: { action: 'new' } } });
  assert.strictEqual(res.check.named.faces, 0);
  assert.notStrictEqual(clusterOf(gu), idOf('Hux'));
});

test('touched unnamed people are never merged: favourite, a detail, a placed face, an answer, a reject, hidden', async () => {
  wipe();
  const mk = () => { const u = person(); const g = addFace(like(ID[8], 0.7, seed++), { cluster: u }); return { u, g }; };
  const fav = mk(); sql().prepare('UPDATE face_people SET favorite = 1 WHERE id = ?').run(fav.u);
  const det = mk(); sql().prepare("UPDATE face_people SET notes = 'x' WHERE id = ?").run(det.u);
  const placed = mk(); sql().prepare('UPDATE face_groups SET person_locked = 1, confirmed = 1 WHERE id = ?').run(placed.g);
  const answered = mk(); const other = person();
  addFace(randomUnit(99001), { cluster: other });
  sql().prepare("INSERT INTO face_pair_decisions (a, b, decision, created_at) VALUES (?, ?, 'different', ?)").run(Math.min(answered.u, other), Math.max(answered.u, other), T);
  const rejected = mk(); sql().prepare('INSERT INTO face_person_rejects (person_id, group_id) VALUES (?, ?)').run(rejected.u, 999999);
  const hid = mk(); sql().prepare('UPDATE face_people SET hidden = 1 WHERE id = ?').run(hid.u);
  const free = mk();
  const res = applyChecked(pack([['Ida', [{ vector: ID[8] }]]]));
  const ida = idOf('Ida');
  assert.strictEqual(clusterOf(free.g), ida, 'set-up: an untouched one is merged');
  for (const [what, x] of Object.entries({ fav, det, placed, answered, rejected, hid })) {
    assert.strictEqual(clusterOf(x.g), x.u, `${what}: merged`);
  }
  assert.strictEqual(res.check.named.faces, 1);
});

test('"Not this person" and a "different" answer with the pack person are respected', async () => {
  wipe();
  // An arriving face rejected from the pack person never joins them.
  const res = applyChecked(pack([['Jo', [{ vector: ID[9] }]]]));
  const jo = idOf('Jo');
  const g1 = addFace(like(ID[9], 0.9, seed++));
  sql().prepare('INSERT INTO face_person_rejects (person_id, group_id) VALUES (?, ?)').run(jo, g1);
  await sort();
  assert.notStrictEqual(clusterOf(g1), jo);
  // An unnamed person with a reject from Jo on one of its faces: not merged at the next check.
  const u = person();
  const g2 = addFace(like(ID[9], 0.9, seed++), { cluster: u });
  sql().prepare('INSERT INTO face_person_rejects (person_id, group_id) VALUES (?, ?)').run(jo, g2);
  const u2 = person();
  const g3 = addFace(like(ID[9], 0.88, seed++), { cluster: u2 });
  sql().prepare("INSERT INTO face_pair_decisions (a, b, decision, created_at) VALUES (?, ?, 'different', ?)").run(Math.min(u2, jo), Math.max(u2, jo), T);
  const again = applyChecked(pack([['Jo', [{ vector: like(ID[9], 0.999, seed++) }]]], 'Again'), { people: { 0: { action: 'link', id: jo } } });
  assert.ok(again.packId && res.packId);
  assert.strictEqual(clusterOf(g2), u);
  assert.strictEqual(clusterOf(g3), u2);
});

test('other-model, pending and set-aside refs never name a face', async () => {
  wipe();
  // Other model: an IR-101 fingerprint in an IR-50 library.
  applyChecked(pack([['Kim', [{ model: IR101, vector: ID[10] }]]]));
  // Pending: added, never checked.
  importer.apply(pack([['Lou', [{ vector: ID[11] }]]], 'Waiting'));
  // Set aside: two names with near-identical means in one pack (twins).
  const tw = like(ID[12], 0.99, seed++);
  const twins = applyChecked(pack([['Mae', [{ vector: ID[12] }]], ['May', [{ vector: tw }]]], 'Twins'));
  assert.strictEqual(twins.check.setAside.people, 2, 'set-up: both set aside');
  const g = [addFace(like(ID[10], 0.95, seed++)), addFace(like(ID[11], 0.95, seed++)), addFace(like(ID[12], 0.95, seed++))];
  await sort();
  for (const [x, n] of [[g[0], 'Kim'], [g[1], 'Lou'], [g[2], 'Mae'], [g[2], 'May']]) assert.notStrictEqual(clusterOf(x), idOf(n), n);
  assert.strictEqual(q('SELECT * FROM face_pack_auto').length, 0);
  // Pending also means the join centroids are exactly those without the pack.
  assert.strictEqual(packRefs.loadMeans(sql(), { auto: true }).size, 0);
});

/* ── The limits against a bad pack ────────────────────────────────────── */

test(`the cap: one pack person takes in at most ${packAuto.CAP_PER_PERSON} unnamed people per check, the rest stay questions`, async () => {
  wipe();
  const n = packAuto.CAP_PER_PERSON + 4;
  const gs = [];
  // Unnamed people of one identity, kept apart (cos about 0.56 between two: they look like one person).
  for (let i = 0; i < n; i++) gs.push(addFace(like(ID[13], 0.75, seed++), { cluster: person() }));
  const res = applyChecked(pack([['Ned', [{ vector: ID[13] }]]]));
  const ned = idOf('Ned');
  assert.strictEqual(gs.filter(g => clusterOf(g) === ned).length, packAuto.CAP_PER_PERSON);
  assert.strictEqual(res.check.named.capped, 4);
  // The status line the page shows.
  const st = fpCheck.status();
  assert.ok(st.last === null || st.last.named === undefined || typeof st.last.named === 'object');
});

test('the within-file rule: two face groups of one file never both go to one pack person', async () => {
  wipe();
  const m = addMedia();
  const g1 = addFace(like(ID[14], 0.68, seed++), { media: m, cluster: person() });
  const g2 = addFace(like(ID[14], 0.6, seed++), { media: m, cluster: person() });
  const res = applyChecked(pack([['Ola', [{ vector: ID[14] }]]]));
  const ola = idOf('Ola');
  assert.strictEqual(clusterOf(g1), ola, 'the better one is merged');
  assert.notStrictEqual(clusterOf(g2), ola, 'the other face of that file stays a question');
  assert.strictEqual(res.check.named.sameFile, 1);
  // Arriving: a second face of a file that already gave the person a face is
  // not put in by the pack. It goes where it would go with no pack: with a1,
  // whose plain home now gets its row; later faces of that identity follow
  // it there (no pack decides for a face its own faces already place).
  const oto0 = applyChecked(pack([['Oto', [{ vector: ID[32] }]]], 'Oto'));
  const oto = idOf('Oto');
  const m2 = addMedia();
  const a1 = addFace(like(ID[32], 0.8, seed++), { media: m2 });
  await sort();
  assert.strictEqual(clusterOf(a1), oto);
  const home = one('SELECT from_person FROM face_pack_auto WHERE group_id = ?', a1).from_person;
  assert.ok(home && !one('SELECT 1 FROM face_people WHERE id = ?', home), 'a1 would have started a person of its own');
  const a2 = addFace(like(ID[32], 0.8, seed++), { media: m2 });
  await sort();
  assert.strictEqual(clusterOf(a2), home, 'a2 is in the person a1 would be in');
  const a3 = addFace(like(ID[32], 0.8, seed++));
  await sort();
  assert.strictEqual(clusterOf(a3), home);
  // Undo: a1 joins them, exactly the grouping with no pack.
  packAuto.undoNames(oto0.packId);
  assert.deepStrictEqual([a1, a2, a3].map(clusterOf), [home, home, home]);
});

/* ── Undo and Take out ────────────────────────────────────────────────── */

test('undo keeps the faces the user acted on, puts the rest back, and the pack does not name them again', async () => {
  wipe();
  const ua = person(), ub = person();
  const a = [addFace(like(ID[15], 0.85, seed++), { cluster: ua }), addFace(like(ID[15], 0.85, seed++), { cluster: ua })];
  const b = [addFace(like(ID[15], 0.84, seed++), { cluster: ub })];
  const before = grouping();
  const res = applyChecked(pack([['Pia', [{ vector: ID[15] }]]]));
  const pia = idOf('Pia');
  assert.ok([...a, ...b].every(g => clusterOf(g) === pia), 'set-up: merged');
  // An arriving face that, with no pack, would join one of the merged unnamed
  // people goes where their faces are now (Pia), recorded with that person as
  // its plain home: Undo puts it back with them.
  const late = addFace(like(ID[15], 0.9, seed++));
  await sort();
  assert.strictEqual(clusterOf(late), pia);
  const lateHome = one('SELECT from_person FROM face_pack_auto WHERE group_id = ?', late).from_person;
  assert.ok([ua, ub].includes(lateHome));
  // The user confirms one face ("Is this Pia?" Yes).
  people.reviewFaces(pia, [a[1]], []);
  const u = packAuto.undoNames(res.packId);
  assert.deepStrictEqual(u.counts, { restored: 3, kept: 1 });
  assert.strictEqual(clusterOf(a[1]), pia, 'the confirmed face stays');
  assert.strictEqual(clusterOf(late), lateHome, 'the late face goes back with the faces it would be with');
  assert.strictEqual(clusterOf(a[0]), ua, 'back in its own unnamed person');
  assert.strictEqual(clusterOf(b[0]), ub);
  assert.deepStrictEqual(grouping().filter(r => r.id !== a[1] && r.id !== late), before.filter(r => r.id !== a[1]));
  // A later check with a new fingerprint for Pia does not merge them back either.
  const again = applyChecked(pack([['Pia', [{ vector: like(ID[15], 0.999, seed++) }]]], 'Again'), { people: { 0: { action: 'link', id: pia } } });
  assert.strictEqual(again.check.named.faces, 0);
  assert.strictEqual(clusterOf(a[0]), ua);
  assert.strictEqual(clusterOf(b[0]), ub);
});

test('an arriving face a pack named goes back on undo to the person it would have started, with no sorting run, and is not named again', async () => {
  wipe();
  const res = applyChecked(pack([['Ren', [{ vector: ID[33] }]]]));
  const ren = idOf('Ren');
  const g = addFace(like(ID[33], 0.9, seed++));
  await sort();
  assert.strictEqual(clusterOf(g), ren);
  const rec = one('SELECT how, from_person FROM face_pack_auto WHERE group_id = ?', g);
  assert.strictEqual(rec.how, 'joined');
  let told = 0;
  const orig = svc.schedulePeople;
  svc.schedulePeople = () => { told++; return orig(); };
  try { assert.deepStrictEqual(packAuto.undoNames(res.packId).counts, { restored: 1, kept: 0 }); } finally { svc.schedulePeople = orig; }
  assert.strictEqual(told, 0, 'Undo starts no sorting run');
  assert.ok(!svc._sorter.isRunning());
  assert.strictEqual(clusterOf(g), rec.from_person, 'in its own unnamed person at once');
  assert.strictEqual(one('SELECT name FROM face_people WHERE id = ?', rec.from_person).name, null);
  // With the setting back on nothing moves it, and a new face of that person
  // joins it there (its own faces decide first); the block stays.
  packAuto.setNameSure(res.packId, true);
  await sort();
  assert.strictEqual(clusterOf(g), rec.from_person);
  const g2 = addFace(like(ID[33], 0.9, seed++));
  await sort();
  assert.strictEqual(clusterOf(g2), rec.from_person);
  assert.ok(one('SELECT 1 FROM face_pack_auto_blocks WHERE group_id = ? AND person_id = ?', g, ren));
});

test('a rename since counts as acted on; a face moved away counts as kept', async () => {
  wipe();
  const ua = person();
  const g = [addFace(like(ID[16], 0.85, seed++), { cluster: ua }), addFace(like(ID[16], 0.85, seed++), { cluster: ua })];
  const res = applyChecked(pack([['Quin', [{ vector: ID[16] }]]]));
  const quin = idOf('Quin');
  assert.ok(g.every(x => clusterOf(x) === quin));
  people.update(quin, { name: 'Quinn Ray' });
  const u = packAuto.undoNames(res.packId);
  assert.deepStrictEqual(u.counts, { restored: 0, kept: 2 });
  assert.ok(g.every(x => clusterOf(x) === quin));
});

test('Take out puts back what the pack named (exact grouping), keeps acted-on faces, and removes a person left empty', async () => {
  wipe();
  const ua = person();
  const g = [addFace(like(ID[17], 0.85, seed++), { cluster: ua }), addFace(like(ID[17], 0.85, seed++), { cluster: ua })];
  const before = grouping();
  const res = applyChecked(pack([['Rae', [{ vector: ID[17] }]], ['Sid', [{ vector: ID[18] }]]]));
  const rae = idOf('Rae'), sid = idOf('Sid');
  assert.ok(g.every(x => clusterOf(x) === rae));
  const late = addFace(like(ID[18], 0.9, seed++));
  await sort();
  assert.strictEqual(clusterOf(late), sid);
  people.reviewFaces(sid, [late], []);   // Sid's face: confirmed by the user
  const out = importer.removePack(res.packId);
  assert.deepStrictEqual(out.counts.named, { restored: 2, kept: 1 });
  assert.deepStrictEqual(grouping().filter(r => r.id !== late), before);
  assert.ok(!one('SELECT 1 FROM face_people WHERE id = ?', rae), 'Rae had nothing left: removed as before');
  assert.ok(one('SELECT 1 FROM face_people WHERE id = ?', sid), 'Sid keeps the face the user confirmed');
  assert.strictEqual(q('SELECT * FROM face_pack_auto').length, 0);
});

test('Take out of a pack that named nothing tells the sorting job nothing (no background work)', async () => {
  wipe();
  const res = applyChecked(pack([['Tia', [{ vector: ID[19] }]]]));
  let told = 0;
  const orig = svc.schedulePeople;
  svc.schedulePeople = () => { told++; return orig(); };
  try { importer.removePack(res.packId); } finally { svc.schedulePeople = orig; }
  assert.strictEqual(told, 0);
});

/* ── Several packs, and no regression without them ────────────────────── */

test('two packs on one person: only the refs of the pack with it on reach the join centroid; recorded against that pack', async () => {
  wipe();
  const on = applyChecked(pack([['Uma', [{ vector: ID[20] }]]], 'On'));
  const uma = idOf('Uma');
  const off = applyChecked(pack([['Uma', [{ vector: ID[21] }]]], 'Off'), { nameSureMatches: false, people: { 0: { action: 'link', id: uma } } });
  assert.ok(on.packId && off.packId);
  const gOff = addFace(like(ID[21], 0.95, seed++));
  await sort();
  assert.notStrictEqual(clusterOf(gOff), uma, 'the off pack\'s fingerprint named a face');
  // Both on: a face both packs' refs name (Uma has no face of her own yet) is recorded against both.
  packAuto.setNameSure(off.packId, true);
  const both = addFace(like(ID[20], 0.95, seed++));
  await sort();
  assert.strictEqual(clusterOf(both), uma);
  assert.deepStrictEqual(q('SELECT pack_id FROM face_pack_auto WHERE group_id = ? ORDER BY pack_id', both).map(r => r.pack_id),
    [on.packId, off.packId].sort((x, y) => x - y));
  // Undoing either one puts it back.
  packAuto.undoNames(off.packId);
  assert.notStrictEqual(clusterOf(both), uma);
  assert.strictEqual(q('SELECT * FROM face_pack_auto WHERE group_id = ?', both).length, 0);
  // With only the on pack: a face like the OFF pack's fingerprint still never joins.
  const gOff2 = addFace(like(ID[21], 0.97, seed++));
  await sort();
  assert.notStrictEqual(clusterOf(gOff2), uma);
});

test('no regression: with no pack, or a pack with it off, or a pack whose people match nobody, sorting is the same', async () => {
  const faceSet = () => {
    const out = [];
    for (let k = 0; k < 6; k++) for (let f = 0; f < 3; f++) out.push(like(ID[22 + k], 0.8, 70000 + k * 10 + f));
    out.push(like(ID[28], 0.4, 70100), randomUnit(70101));
    return out;
  };
  async function run(addPack) {
    wipe();
    if (addPack) addPack();
    const gs = faceSet().map(v => addFace(v));
    await sort();
    // Who is with whom, by face order (ids differ between runs).
    const cl = gs.map(clusterOf);
    return cl.map(c => cl.indexOf(c));
  }
  const none = await run(null);
  const off = await run(() => applyChecked(pack([['Vic', [{ vector: ID[22] }]]]), { nameSureMatches: false }));
  const far = await run(() => applyChecked(pack([['Wes', [{ vector: randomUnit(88888) }]]])));
  assert.deepStrictEqual(off, none);
  assert.deepStrictEqual(far, none);
});

test('re-indexing a file carries the record and the block to the new face group', async () => {
  wipe();
  const res = applyChecked(pack([['Xia', [{ vector: ID[30] }]]]));
  const xia = idOf('Xia');
  const v = like(ID[30], 0.9, seed++);
  const g = addFace(v);
  await sort();
  assert.strictEqual(clusterOf(g), xia);
  const media = one('SELECT media_id FROM face_groups WHERE id = ?', g).media_id;
  const [ng] = store.saveFileResult(media, 'stub-ir50', { groups: [{ appearances: 1, best: { bbox: [0.1, 0.1, 0.2, 0.2], detScore: 0.9 },
    exemplars: [{ embedding: v, bbox: [0.1, 0.1, 0.2, 0.2], detScore: 0.9 }] }] });
  assert.notStrictEqual(ng, g);
  assert.strictEqual(clusterOf(ng), xia);
  assert.deepStrictEqual(autoRows(res.packId).map(r => r.group_id), [ng]);
  packAuto.undoNames(res.packId);
  assert.ok(one('SELECT 1 FROM face_pack_auto_blocks WHERE group_id = ? AND person_id = ?', ng, xia));
});

/* ── The verifier's repros (2026-12-05 rework: own faces decide first) ─── */

const liveOf = () => packAuto.liveHomes(sql());
const namedFacesOf = (packId) => (packAuto.namedCounts().get(packId) || { faces: 0 }).faces;

for (const perRun of [false, true]) {
  test(`V1: every face a pack names is recorded, not only the first (${perRun ? 'one arrival per run' : '6 arrivals in one run'}); Undo puts all of them back together`, async () => {
    wipe();
    const res = applyChecked(pack([['Ana', [{ vector: ID[34] }]]]));
    const ana = idOf('Ana');
    const gs = [];
    for (let i = 0; i < 6; i++) {
      gs.push(addFace(like(ID[34], 0.85, seed++)));
      if (perRun) await sort();
    }
    if (!perRun) await sort();
    assert.deepStrictEqual(gs.map(clusterOf), gs.map(() => ana), 'all six joined Ana');
    const live = liveOf();
    assert.ok(gs.every(g => live.has(g)), 'each one recorded');
    assert.strictEqual(namedFacesOf(res.packId), 6, '"Named by this pack: 6 faces"');
    assert.strictEqual(people.get(ana).packNamed, 6);
    const homes = new Set(gs.map(g => live.get(g).from));
    assert.strictEqual(homes.size, 1, 'one person they would all be in');
    assert.deepStrictEqual(packAuto.undoNames(res.packId).counts, { restored: 6, kept: 0 });
    const [home] = homes;
    assert.deepStrictEqual(gs.map(clusterOf), gs.map(() => home), 'all back together');
    assert.strictEqual(one('SELECT COUNT(*) AS n FROM face_groups WHERE cluster_id = ?', ana).n, 0, 'Ana keeps no face');
    await sort();
    assert.deepStrictEqual(gs.map(clusterOf), gs.map(() => home), 'the next sort moves nothing back into Ana');
  });
}

test('V1: a merged unnamed person plus later arrivals: all are recorded and Undo puts all of them back in that person', async () => {
  wipe();
  const u = person();
  const merged = [];
  for (let i = 0; i < 4; i++) merged.push(addFace(like(ID[35], 0.85, seed++), { cluster: u }));
  const before = grouping();
  const res = applyChecked(pack([['Bea', [{ vector: ID[35] }]]]));
  const bea = idOf('Bea');
  assert.strictEqual(res.check.named.faces, 4);
  const late = [];
  for (let i = 0; i < 3; i++) late.push(addFace(like(ID[35], 0.85, seed++)));
  await sort();
  assert.ok([...merged, ...late].every(g => clusterOf(g) === bea));
  const live = liveOf();
  assert.ok(late.every(g => live.get(g) && live.get(g).from === u), 'the arrivals would be in u: recorded so');
  assert.strictEqual(namedFacesOf(res.packId), 7);
  assert.deepStrictEqual(packAuto.undoNames(res.packId).counts, { restored: 7, kept: 0 });
  assert.ok([...merged, ...late].every(g => clusterOf(g) === u), 'all seven back in u');
  assert.deepStrictEqual(grouping().filter(r => !late.includes(r.id)), before);
  // Nothing of it reaches the receiver's own export: Bea has no face left.
  assert.strictEqual(one('SELECT COUNT(*) AS n FROM face_groups WHERE cluster_id = ?', bea).n, 0);
});

/* ── A user's merge is not a decision about each pack-named face ──────── */

/** A pack names 5 arriving faces into Ana; X is a separate one-face unnamed person. */
async function anaWithFive(base) {
  wipe();
  const res = applyChecked(pack([['Ana', [{ vector: base }]]]));
  const ana = idOf('Ana');
  const gs = [];
  for (let i = 0; i < 5; i++) gs.push(addFace(like(base, 0.85, seed++)));
  await sort();
  assert.deepStrictEqual(gs.map(clusterOf), gs.map(() => ana), 'set-up: all five joined Ana');
  assert.strictEqual(namedFacesOf(res.packId), 5);
  const homes = gs.map(g => liveOf().get(g).from);
  const x = person();
  const gx = addFace(randomUnit(67000 + seed++), { cluster: x });
  return { res, ana, gs, homes, x, gx };
}

for (const how of ['Same person? Yes', 'Might also be Yes', 'Merge']) {
  for (const end of ['Undo', 'Take out']) {
    test(`M1: ${how} merging an unnamed person into a pack person keeps the pack-named faces undoable (${end})`, async () => {
      const { res, ana, gs, homes, x, gx } = await anaWithFive(ID[30]);
      if (how === 'Same person? Yes') people.answer(x, ana, 'same');
      else if (how === 'Might also be Yes') people.answerCandidates(ana, [x], []);
      else people.merge([ana, x], ana);
      assert.ok(!one('SELECT 1 FROM face_people WHERE id = ?', x), 'set-up: x merged away');
      assert.strictEqual(clusterOf(gx), ana);
      assert.deepStrictEqual(Object.values(one('SELECT person_locked, confirmed FROM face_groups WHERE id = ?', gx)), [1, 1], 'the face the user brought in is theirs');
      assert.ok(gs.every(g => one('SELECT person_locked FROM face_groups WHERE id = ?', g).person_locked === 0), 'the pack-named faces are not locked');
      assert.strictEqual(namedFacesOf(res.packId), 5, 'still 5 live records');
      assert.strictEqual(people.get(ana).packNamed, 5);
      await sort();
      assert.deepStrictEqual([...gs, gx].map(clusterOf), [...gs, gx].map(() => ana), 'the next sort moves nothing');
      assert.strictEqual(namedFacesOf(res.packId), 5);
      if (end === 'Undo') {
        assert.deepStrictEqual(packAuto.undoNames(res.packId).counts, { restored: 5, kept: 0 });
      } else {
        assert.deepStrictEqual(importer.removePack(res.packId).counts.named, { restored: 5, kept: 0 });
        assert.ok(one('SELECT 1 FROM face_people WHERE id = ?', ana), 'Ana holds a face the user put there: kept');
      }
      assert.deepStrictEqual(gs.map(clusterOf), homes, 'all five back in their plain home');
      assert.strictEqual(clusterOf(gx), ana, 'the merged-in face stays');
      assert.strictEqual(q('SELECT * FROM face_pack_auto').length, 0);
    });
  }
}

test('M2: the pack person merged into one of the receiver\'s named people: the records follow, Undo still puts the faces back', async () => {
  const { res, ana, gs, homes, x } = await anaWithFive(ID[31]);
  sql().prepare('DELETE FROM face_people WHERE id = ?').run(x);
  sql().prepare('DELETE FROM face_groups WHERE cluster_id = ?').run(x);
  const hal = person('Hal');
  const own = [0, 1].map(i => { const g = addFace(like(ID[29], 0.9, seed++), { cluster: hal }); sql().prepare('UPDATE face_groups SET person_locked = 1 WHERE id = ?').run(g); return g; });
  people.merge([hal, ana], hal);
  assert.ok(!one('SELECT 1 FROM face_people WHERE id = ?', ana), 'set-up: Ana merged away');
  assert.deepStrictEqual(gs.map(clusterOf), gs.map(() => hal));
  assert.ok(gs.every(g => one('SELECT person_locked, confirmed FROM face_groups WHERE id = ?', g).person_locked === 0), 'not locked by the merge');
  assert.ok(autoRows(res.packId).every(r => r.person_id === hal && r.name_key === 'hal'), 'the records name Hal now');
  assert.strictEqual(namedFacesOf(res.packId), 5);
  assert.strictEqual(people.get(hal).packNamed, 5);
  // The sorting job's plain homes are unchanged by the merge.
  assert.deepStrictEqual(gs.map(g => liveOf().get(g).from), homes);
  await sort();
  assert.deepStrictEqual(gs.map(clusterOf), gs.map(() => hal), 'the next sort moves nothing');
  assert.strictEqual(namedFacesOf(res.packId), 5);
  assert.deepStrictEqual(packAuto.undoNames(res.packId).counts, { restored: 5, kept: 0 });
  assert.deepStrictEqual(gs.map(clusterOf), homes);
  assert.deepStrictEqual(own.map(clusterOf), [hal, hal], 'Hal keeps his own faces');
  assert.ok(own.every(g => one('SELECT confirmed FROM face_groups WHERE id = ?', g).confirmed === 1), 'locked by the merge as before');
  assert.ok(gs.every(g => one('SELECT 1 FROM face_pack_auto_blocks WHERE group_id = ? AND person_id = ?', g, hal)), 'blocked against the survivor');
});

test('M3: a face confirmed one by one is the user\'s; a merge after it still leaves the other pack-named faces undoable', async () => {
  const { res, ana, gs, homes, x, gx } = await anaWithFive(ID[28]);
  people.reviewFaces(ana, [gs[0]], []);
  assert.strictEqual(namedFacesOf(res.packId), 4);
  people.answer(x, ana, 'same');
  assert.strictEqual(namedFacesOf(res.packId), 4);
  assert.deepStrictEqual(packAuto.undoNames(res.packId).counts, { restored: 4, kept: 1 });
  assert.strictEqual(clusterOf(gs[0]), ana, 'the confirmed face stays');
  assert.deepStrictEqual(gs.slice(1).map(clusterOf), homes.slice(1));
  assert.strictEqual(clusterOf(gx), ana);
});

test('M4: a merge of the person a pack-named face would be in without the pack brings that face in, as with no pack', async () => {
  wipe();
  const res = applyChecked(pack([['Oto', [{ vector: ID[32] }]]]));
  const oto = idOf('Oto');
  const m = addMedia();
  const a1 = addFace(like(ID[32], 0.8, seed++), { media: m });
  await sort();
  assert.strictEqual(clusterOf(a1), oto);
  const home = liveOf().get(a1).from;
  const a2 = addFace(like(ID[32], 0.8, seed++), { media: m });
  await sort();
  assert.strictEqual(clusterOf(a2), home, 'set-up: a2 gave the plain home its row');
  // Without the pack a1 is in `home`: merging `home` into Oto brings a1 in and locks it.
  people.answer(home, oto, 'same');
  assert.deepStrictEqual([a1, a2].map(clusterOf), [oto, oto]);
  assert.ok([a1, a2].every(g => one('SELECT person_locked FROM face_groups WHERE id = ?', g).person_locked === 1));
  assert.strictEqual(namedFacesOf(res.packId), 0);
  assert.deepStrictEqual(packAuto.undoNames(res.packId).counts, { restored: 0, kept: 1 });
});

test('M5: the plain home merged into another person: the pack-named face goes back to that person on Undo', async () => {
  wipe();
  const res = applyChecked(pack([['Oto', [{ vector: ID[33] }]]]));
  const oto = idOf('Oto');
  const m = addMedia();
  const a1 = addFace(like(ID[33], 0.8, seed++), { media: m });
  await sort();
  const home = liveOf().get(a1).from;
  const a2 = addFace(like(ID[33], 0.8, seed++), { media: m });
  await sort();
  assert.strictEqual(clusterOf(a2), home);
  const y = person();
  const gy = addFace(randomUnit(68000), { cluster: y });
  people.merge([y, home], y);
  assert.strictEqual(clusterOf(a1), oto, 'a1 is not part of that merge');
  assert.strictEqual(liveOf().get(a1).from, y, 'its plain home is now the survivor');
  assert.deepStrictEqual(packAuto.undoNames(res.packId).counts, { restored: 1, kept: 0 });
  assert.deepStrictEqual([a1, a2, gy].map(clusterOf), [y, y, y]);
});

test('M6: a merge of people no pack named anything in locks every face, as before', () => {
  wipe();
  const a = person(), b = person('Bo');
  const gs = [addFace(randomUnit(69000), { cluster: a }), addFace(randomUnit(69001), { cluster: a }), addFace(randomUnit(69002), { cluster: b })];
  people.answer(a, b, 'same');
  assert.deepStrictEqual(gs.map(clusterOf), [b, b, b]);
  assert.ok(gs.every(g => { const r = one('SELECT person_locked, confirmed FROM face_groups WHERE id = ?', g); return r.person_locked === 1 && r.confirmed === 1; }));
});

/** Unit vectors at about cosine c to each other: like(common, sqrt(c)). */
function strangers(k, c, s) {
  const common = randomUnit(s);
  return Array.from({ length: k }, (_, i) => like(common, Math.sqrt(c), s + 1 + i));
}

for (const k of [2, 3, 20]) {
  test(`V9: a fingerprint that is the average of ${k} unnamed strangers (cos about 0.16 to each other) names nobody at Check`, async () => {
    wipe();
    const ids = strangers(k, 0.16, 61000 + k * 100);
    const hub = unit(ids.reduce((a, v) => a.map((x, i) => x + v[i]), new Float32Array(512)));
    const us = ids.map(v => { const u = person(); addFace(like(v, 0.95, seed++), { cluster: u }); addFace(like(v, 0.95, seed++), { cluster: u }); return u; });
    const before = grouping();
    assert.ok(ids.every(v => dot(v, hub) > TH.join), 'set-up: each stranger clears the join bar against the fingerprint');
    const res = applyChecked(pack([['Hub', [{ vector: hub }]]]));
    assert.strictEqual(res.check.setAside.people, 0, 'set-up: the hub check does not catch it');
    assert.strictEqual(res.check.named.faces, 0, 'named somebody');
    assert.ok(res.check.named.different >= 2, 'counted as looking like different people');
    assert.deepStrictEqual(grouping(), before);
    assert.ok(us.every(u => one('SELECT 1 FROM face_people WHERE id = ?', u)));
  });
}

test('V9, arriving: a hub fingerprint takes the faces of at most one of its strangers', async () => {
  wipe();
  const ids = strangers(3, 0.16, 63000);
  const hub = unit(ids.reduce((a, v) => a.map((x, i) => x + v[i]), new Float32Array(512)));
  applyChecked(pack([['Hub', [{ vector: hub }]]]));
  const hubId = idOf('Hub');
  const gs = ids.map(v => [addFace(like(v, 0.95, seed++)), addFace(like(v, 0.95, seed++))]);
  await sort();
  const taken = gs.filter(pair => pair.some(g => clusterOf(g) === hubId)).length;
  assert.ok(taken <= 1, `${taken} strangers named Hub`);
});

/** Where a face lands with and without a pack: the same, unrecorded. */
async function withAndWithout(setup, addPack, arrive) {
  const out = [];
  for (const withPack of [false, true]) {
    wipe();
    const ctx = setup();
    if (withPack) addPack(ctx);
    const gs = arrive(ctx);
    await sort();
    out.push({ at: gs.map(g => one('SELECT p.name FROM face_groups g LEFT JOIN face_people p ON p.id = g.cluster_id WHERE g.id = ?', g).name ?? `u${clusterOf(g) == null ? 'none' : 'x'}`),
      recorded: q('SELECT * FROM face_pack_auto').length });
  }
  return out;
}

test('V6: a pack fingerprint far from the receiver\'s Nia never moves a real Nia face to Mo', async () => {
  const mo = ID[36], nia = like(ID[36], 0.7, 64000);
  const [none, packed] = await withAndWithout(() => {
    const m = person('Mo'), n = person('Nia');
    for (let i = 0; i < 2; i++) {
      sql().prepare('UPDATE face_groups SET person_locked = 1 WHERE id = ?').run(addFace(like(mo, 0.9, 64010 + i), { cluster: m }));
      sql().prepare('UPDATE face_groups SET person_locked = 1 WHERE id = ?').run(addFace(like(nia, 0.9, 64020 + i), { cluster: n }));
    }
    return { n };
  }, ({ n }) => applyChecked(pack([['Nia', [{ vector: randomUnit(64030) }]]]), { people: { 0: { action: 'link', id: n } } }),
  () => [addFace(like(nia, 0.9, 64040))]);
  assert.deepStrictEqual(packed, none);
  assert.deepStrictEqual(none.at, ['Nia']);
  assert.strictEqual(packed.recorded, 0);
});

test('V4: a pack person near the receiver\'s own Hal never stops Hal\'s ordinary joins', async () => {
  const hal = ID[37];
  const [none, packed] = await withAndWithout(() => {
    const h = person('Hal');
    for (let i = 0; i < 3; i++) sql().prepare('UPDATE face_groups SET person_locked = 1 WHERE id = ?').run(addFace(like(hal, 0.85, 65000 + i), { cluster: h }));
    return {};
  }, () => applyChecked(pack([['Hux', [{ vector: like(hal, 0.9, 65010) }]]]), { people: { 0: { action: 'new' } } }),
  () => [0, 1, 2, 3].map(i => addFace(like(hal, 0.85, 65020 + i))));
  assert.deepStrictEqual(none.at, ['Hal', 'Hal', 'Hal', 'Hal']);
  assert.deepStrictEqual(packed, none);
});

test('keepNamedFaces: a re-read that cannot match the old face keeps it in the person and carries its record and block', async () => {
  wipe();
  const res = applyChecked(pack([['Xiu', [{ vector: ID[38] }]]]));
  const xiu = idOf('Xiu');
  const g = addFace(like(ID[38], 0.9, seed++));
  await sort();
  assert.strictEqual(clusterOf(g), xiu);
  const home = one('SELECT from_person FROM face_pack_auto WHERE group_id = ?', g).from_person;
  const media = one('SELECT media_id FROM face_groups WHERE id = ?', g).media_id;
  // A new vector nothing like the old one (below the same-face bar): keepNamedFaces claims it.
  const [ng] = store.saveFileResult(media, 'stub-ir50', { groups: [{ appearances: 1, best: { bbox: [0.1, 0.1, 0.2, 0.2], detScore: 0.9 },
    exemplars: [{ embedding: randomUnit(66000), bbox: [0.1, 0.1, 0.2, 0.2], detScore: 0.9 }] }] });
  assert.strictEqual(clusterOf(ng), xiu, 'kept in the named person');
  assert.deepStrictEqual(autoRows(res.packId).map(r => [r.group_id, r.from_person]), [[ng, home]], 'the record followed');
  assert.ok(liveOf().has(ng), 'and is live: Undo can put it back');
  packAuto.undoNames(res.packId);
  assert.strictEqual(clusterOf(ng), home);
  // A block follows a second re-read the same way.
  const [ng2] = store.saveFileResult(media, 'stub-ir50', { groups: [{ appearances: 1, best: { bbox: [0.1, 0.1, 0.2, 0.2], detScore: 0.9 },
    exemplars: [{ embedding: randomUnit(66001), bbox: [0.1, 0.1, 0.2, 0.2], detScore: 0.9 }] }] });
  assert.ok(ng2 != null);
  sql().prepare('UPDATE face_groups SET cluster_id = ? WHERE id = ?').run(xiu, ng2);   // as if named into Xiu by hand...
  sql().prepare('INSERT OR IGNORE INTO face_pack_auto_blocks (group_id, person_id, pack_id, at) VALUES (?, ?, ?, ?)').run(ng2, xiu, res.packId, T);
  const [ng3] = store.saveFileResult(media, 'stub-ir50', { groups: [{ appearances: 1, best: { bbox: [0.1, 0.1, 0.2, 0.2], detScore: 0.9 },
    exemplars: [{ embedding: randomUnit(66002), bbox: [0.1, 0.1, 0.2, 0.2], detScore: 0.9 }] }] });
  assert.strictEqual(clusterOf(ng3), xiu);
  assert.ok(one('SELECT 1 FROM face_pack_auto_blocks WHERE group_id = ? AND person_id = ?', ng3, xiu), 'the block followed');
});

test('import, the setting switch, Undo and Take out start no sorting run', async () => {
  wipe();
  const u = person();
  addFace(like(ID[39], 0.85, seed++), { cluster: u });
  addFace(like(ID[39], 0.85, seed++), { cluster: u });
  const sorter = svc._sorter;
  const orig = sorter.schedule;
  let told = 0;
  sorter.schedule = (...a) => { told++; return orig(...a); };
  try {
    const r1 = importer.apply(pack([['Ivo', [{ vector: ID[39] }]]]));
    assert.strictEqual(told, 0, 'import');
    fpCheck.checkNow({ packId: r1.packId });   // the user's own check may wake it (questions)
    told = 0;
    packAuto.setNameSure(r1.packId, false);
    packAuto.setNameSure(r1.packId, true);
    assert.strictEqual(told, 0, 'the setting');
    assert.ok(packAuto.undoNames(r1.packId).counts.restored >= 1);
    assert.strictEqual(told, 0, 'Undo');
    packAuto.setNameSure(r1.packId, true);
    importer.removePack(r1.packId);
    assert.strictEqual(told, 0, 'Take out');
  } finally { sorter.schedule = orig; }
});

/* ── The acceptance invariant: a pack changes nothing it did not record ─ */

/**
 * One library, sorted in batches. withPacks: null (no pack ever), or
 * 'packFirst' / 'facesFirst' (two packs added and checked before the faces,
 * or in between them). Returns per face (stream order): its physical person
 * and name, and its plain home (the record's from_person when live).
 */
function streamFor(s) {
  const r = rng(s);
  const idv = Array.from({ length: 9 }, (_, i) => randomUnit(s * 1000 + i));
  idv.push(like(idv[8], 0.55, s * 1000 + 50));   // a look-alike of identity 8
  const faces = [];
  for (let i = 0; i < 70; i++) {
    const k = Math.floor(r() * idv.length);
    faces.push({ vec: like(idv[k], 0.6 + r() * 0.32, s * 1000 + 100 + i), norm: r() < 0.08 ? 5 : null, shared: i > 0 && r() < 0.12 });
  }
  faces.push({ vec: randomUnit(s * 1000 + 900), norm: null, shared: false }, { vec: randomUnit(s * 1000 + 901), norm: null, shared: false });
  const hub45 = unit(idv[4].map((x, i) => x + idv[5][i]));
  return { idv, faces, hub45 };
}

async function runStream(s, mode) {
  wipe();
  const { idv, faces, hub45 } = streamFor(s);
  // The receiver's own named people (faces placed by hand).
  const own = { Hal: person('Hal'), Mo: person('Mo') };
  const gids = [];
  for (const [name, k, n] of [['Hal', 0, 3], ['Mo', 1, 2]]) {
    for (let i = 0; i < n; i++) {
      const g = addFace(like(idv[k], 0.9, s * 1000 + 950 + k * 10 + i), { cluster: own[name] });
      sql().prepare('UPDATE face_groups SET person_locked = 1 WHERE id = ?').run(g);
      gids.push(g);
    }
  }
  const packIds = [];
  const addA = () => {
    const r = applyChecked(pack([['Ana', [{ vector: idv[2] }]], ['Hal', [{ vector: like(idv[0], 0.92, s + 1) }]], ['Bo', [{ vector: idv[8] }]], ['Hub', [{ vector: hub45 }]]], 'A'),
      { people: { 0: { action: 'new' }, 1: { action: 'link', id: own.Hal }, 2: { action: 'new' }, 3: { action: 'new' } } });
    packIds.push(r.packId);
  };
  const addB = () => {
    const ana = idOf('Ana');
    const r = applyChecked(pack([['Ana', [{ vector: like(idv[2], 0.95, s + 2) }]], ['Cy', [{ vector: idv[3] }]], ['Mo', [{ vector: like(idv[1], 0.9, s + 3) }]], ['Di', [{ vector: idv[6] }]]], 'B'),
      { people: { 0: { action: 'link', id: ana }, 1: { action: 'new' }, 2: { action: 'link', id: own.Mo }, 3: { action: 'new' } } });
    packIds.push(r.packId);
  };
  if (mode === 'packFirst') { addA(); addB(); }
  let prevMedia = null;
  for (let b = 0; b < faces.length; b += 10) {
    if (mode === 'facesFirst' && b === 30) addA();
    if (mode === 'facesFirst' && b === 50) addB();
    for (const f of faces.slice(b, b + 10)) {
      const media = f.shared && prevMedia != null ? prevMedia : addMedia();
      const g = addFace(f.vec, { media });
      if (f.norm != null) sql().prepare('UPDATE face_groups SET norm = ? WHERE id = ?').run(f.norm, g);
      gids.push(g);
      prevMedia = f.shared ? null : media;
    }
    await sort();
  }
  return { gids, packIds, own };
}

function snapshot(gids) {
  const live = liveOf();
  return gids.map(g => {
    const r = one('SELECT g.cluster_id AS c, p.name AS n FROM face_groups g LEFT JOIN face_people p ON p.id = g.cluster_id WHERE g.id = ?', g);
    const h = live.get(g);
    return { c: r.c, n: r.n, live: !!h, home: h ? h.from : r.c };
  });
}
/** Canonical labels: a person is named by the first face (stream order) in it; no person: 'none'. */
function canon(keys) {
  const first = new Map();
  return keys.map((k, i) => {
    if (k == null) return 'none';
    if (!first.has(k)) first.set(k, i);
    return `p${first.get(k)}`;
  });
}

for (const s of [11, 23, 37, 41, 59]) {
  for (const mode of ['packFirst', 'facesFirst']) {
    test(`a pack changes exactly what it records, and Undo / Take out gives the grouping with no pack (seed ${s}, ${mode})`, async () => {
      const a = await runStream(s, null);
      const A = snapshot(a.gids);
      const aCanon = canon(A.map(x => x.c));
      const b = await runStream(s, mode);
      const B = snapshot(b.gids);
      // 1. The plain homes are the library with no pack, face for face.
      assert.deepStrictEqual(canon(B.map(x => x.home)), aCanon, 'plain homes differ from the library with no pack');
      // 2. Faces with no live record are where they would be with no pack (same group, same name).
      const plainIdx = B.map((x, i) => (x.live ? -1 : i)).filter(i => i >= 0);
      assert.deepStrictEqual(canon(plainIdx.map(i => B[i].c)), canon(plainIdx.map(i => A[i].c)), 'a face with no record moved');
      for (const i of plainIdx) assert.strictEqual(B[i].n ?? null, A[i].n ?? null, `face ${i}: another name without a record`);
      // 3. Every recorded face is in a named person it would not be in without the pack.
      const liveIdx = B.map((x, i) => (x.live ? i : -1)).filter(i => i >= 0);
      for (const i of liveIdx) {
        assert.ok(B[i].n != null, `face ${i}: recorded but not named`);
        assert.notStrictEqual(B[i].n, A[i].n ?? null, `face ${i}: recorded although it is where it would be anyway`);
      }
      // 4. "Named by this pack" counts exactly those.
      const counted = new Set(q(`SELECT DISTINCT a.group_id AS g FROM face_pack_auto a ${packAuto.LIVE_SQL}`).map(r => r.g));
      assert.strictEqual(counted.size, liveIdx.length);
      // 5. Undo (packFirst) or Take out (facesFirst) every pack: the grouping with no pack.
      const created = q("SELECT row_id AS id FROM people_pack_changes WHERE change = 'created' AND target = 'person'").map(r => r.id);
      for (const id of b.packIds) {
        if (mode === 'packFirst') packAuto.undoNames(id); else importer.removePack(id);
      }
      const C = snapshot(b.gids);
      assert.deepStrictEqual(canon(C.map(x => x.c)), aCanon, 'after Undo / Take out the grouping is not the one with no pack');
      C.forEach((x, i) => assert.strictEqual(x.n ?? null, A[i].n ?? null, `face ${i}: name after undo`));
      assert.strictEqual(liveOf().size, 0);
      for (const id of created) assert.strictEqual(one('SELECT COUNT(*) AS n FROM face_groups WHERE cluster_id = ?', id).n, 0, 'a person only a pack made keeps a face');
      // The next sort moves nothing.
      await sort();
      assert.deepStrictEqual(canon(snapshot(b.gids).map(x => x.c)), aCanon);
      if (process.env.R3_DEBUG) console.log(`R3 seed ${s} ${mode}: ${b.gids.length} faces, ${liveIdx.length} named by the packs, ${new Set(A.map(x => x.c)).size} people`);
      assert.ok(liveIdx.length > 0, 'set-up: the packs named something');
    });
  }
}

test('the setting is checked: a bad nameSureMatches is refused and writes nothing', () => {
  wipe();
  assert.throws(() => importer.apply(pack([['Yul', [{ vector: ID[31] }]]]), { nameSureMatches: 'yes' }), { code: 'BAD_CHOICE' });
  assert.strictEqual(q('SELECT * FROM people_packs').length, 0);
  // Not keeping the fingerprints means nothing can name: stored off.
  const r = importer.apply(pack([['Yul', [{ vector: ID[31] }]]]), { keepFingerprints: false });
  assert.strictEqual(r.nameSure, false);
  assert.throws(() => packAuto.setNameSure(r.packId, 'on'), { status: 400 });
  assert.throws(() => packAuto.setNameSure(999999, true), { status: 404 });
  assert.throws(() => packAuto.undoNames(999999), { status: 404 });
});
