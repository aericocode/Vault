/**
 * People packs, stage 2: face fingerprints (lib/faces/pack-refs.js,
 * lib/peoplepack/import.js and export.js, the "Same person?" side of
 * lib/faces/people-sort.js and candidates.js).
 *
 * The library runs the real faces service with the stub engine (no models,
 * no network) on the stub IR-50 space, mapped onto the pack's model codes
 * through the test hook. Faces are synthetic 512-number vectors written
 * straight into face_groups / face_vectors; the real sorting job sorts them.
 */

require('./helpers/no-real-lm');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-ppfinger-'));
process.env.VAULT_DB = path.join(tmp, 'library.db');
process.env.VAULT_SETTINGS_FILE = path.join(tmp, 'settings.json');
process.env.VAULT_THUMBS = path.join(tmp, 'thumbs');
process.env.VAULT_TEMP = path.join(tmp, 'temp');
process.env.VAULT_OFFLINE = '1';
delete process.env.VAULT_DB_PASSWORD;

const db = require('../lib/database');
const faces = require('../lib/faces/service');
const store = require('../lib/faces/store');
const candidates = require('../lib/faces/candidates');
const packRefs = require('../lib/faces/pack-refs');
const peoplepack = require('../lib/peoplepack');
const exporter = require('../lib/peoplepack/export');
const importer = require('../lib/peoplepack/import');
// Questions only ("Name sure matches" off): the mode these tests were written for.
// test/peoplepack-namesure.test.js covers the setting on (its default).
const applyQ = (p, c = {}, o) => importer.apply(p, { nameSureMatches: false, ...c }, o);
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

const sql = () => db.get();
const q = (s, ...a) => sql().prepare(s).all(...a);
const one = (s, ...a) => sql().prepare(s).get(...a);

/* ── Synthetic faces ─────────────────────────────────────────────────── */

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
const ID = Array.from({ length: 12 }, (_, i) => randomUnit(1000 + i));
let seed = 1;

let mediaN = 0;
function addMedia() {
  mediaN++;
  return Number(sql().prepare('INSERT INTO media (filepath, filename, media_type, faces_model) VALUES (?, ?, ?, ?)')
    .run(path.join(tmp, `m${mediaN}.jpg`), `m${mediaN}.jpg`, 'image', 'stub-ir50').lastInsertRowid);
}
/** One face group (one vector) in a file; cluster = person id or null (the job sorts it). */
function addFace(vec, { media = addMedia(), model = 'stub-ir50', cluster = null } = {}) {
  const g = Number(sql().prepare(`INSERT INTO face_groups (media_id, best_bbox, det_score, model, cluster_id, created_at)
    VALUES (?, '[0.1,0.1,0.2,0.2]', 0.9, ?, ?, ?)`).run(media, model, cluster, T).lastInsertRowid);
  sql().prepare('INSERT INTO face_vectors (group_id, media_id, embedding) VALUES (?, ?, ?)').run(g, media, store.encodeEmbedding(vec));
  return g;
}
function person(name) {
  return Number(sql().prepare(`INSERT INTO face_people (name, name_key, created_at, updated_at) VALUES (?, ?, ?, ?)`)
    .run(name, name == null ? null : name.trim().toLowerCase(), T, T).lastInsertRowid);
}
const rec = (name) => ({ name, aliases: [], urls: [], description: null, born: null, yearStart: null, yearEnd: null });
/** A decoded-shape pack: [[name, [{ model, kind, vector }]]]. */
function pack(people, label = 'Friend') {
  return {
    label, studios: [], memberships: [],
    people: people.map(([n]) => rec(n)),
    vectors: people.flatMap(([, vs], i) => vs.map(v => ({ person: i, model: v.model || IR50, kind: v.kind || 'mean', vector: v.vector }))),
  };
}
const idOf = (name) => one('SELECT id FROM face_people WHERE name = ?', name).id;
const clusterOf = (g) => one('SELECT cluster_id FROM face_groups WHERE id = ?', g).cluster_id;
const pairOf = (a, b) => one('SELECT * FROM face_person_suggestions WHERE a = ? AND b = ?', Math.min(a, b), Math.max(a, b));
const refsOf = (pid) => one('SELECT COUNT(*) AS n FROM face_pack_refs WHERE person_id = ?', pid).n;
async function sort() { store.bumpPeople(); await svc.sortPeopleNow(); }
/** Add a pack, then the user's own "Check fingerprints" step (adding never checks by itself). */
function applyChecked(p, choices = {}, opts = {}) {
  const r = applyQ(p, choices, opts);
  if (r.packId != null) fpCheck.checkNow({ packId: r.packId });
  return r;
}

function wipe() {
  for (const t of ['face_groups', 'face_vectors', 'face_people', 'face_person_suggestions', 'face_pair_decisions', 'face_person_rejects',
    'face_pack_refs', 'people_packs', 'people_pack_changes', 'media', 'studios', 'studio_people']) sql().prepare(`DELETE FROM ${t}`).run();
  store.bumpPeople();
  candidates.reset();
}

test.before(() => {
  db.init();
  svc.updateSettings({ enabled: true });
});
test.after(() => { svc._sorter.cancel(); });

/* ── Receiver ────────────────────────────────────────────────────────── */

test('a person known only from a pack never takes a face by itself, even at 0.99; the face becomes a question', async () => {
  wipe();
  const res = applyChecked(pack([['Zed', [{ vector: ID[0] }]]]), {});
  assert.strictEqual(res.counts.fingerprints, 1);
  assert.strictEqual(res.counts.fingerprintPeople, 1);
  const zed = idOf('Zed');
  const g = addFace(like(ID[0], 0.99, seed++));
  await sort();
  const u = clusterOf(g);
  assert.ok(u && u !== zed, 'the face joined the pack-only person');
  assert.ok(pairOf(u, zed), 'no "Same person?" question');
  // Review shows it although Zed has no face of their own.
  const review = require('../lib/faces/people').review(20);
  assert.ok(review.pairs.some(p => [p.a.id, p.b.id].sort().join() === [u, zed].sort().join()));
  // "Might also be" for Zed offers that face too.
  assert.ok(candidates.ranked(zed).some(c => c.personId === u));
  // A second face of the same identity also stays out of Zed.
  const g2 = addFace(like(ID[0], 0.99, seed++));
  await sort();
  assert.notStrictEqual(clusterOf(g2), zed);
});

test('Yes merges into the pack person, who keeps the refs; No is remembered', async () => {
  wipe();
  applyChecked(pack([['Yan', [{ vector: ID[1] }]], ['Nia', [{ vector: ID[2] }]]]), {});
  const yan = idOf('Yan'), nia = idOf('Nia');
  const gy = addFace(like(ID[1], 0.95, seed++));
  const gn = addFace(like(ID[2], 0.95, seed++));
  await sort();
  const uy = clusterOf(gy), un = clusterOf(gn);
  assert.ok(pairOf(uy, yan) && pairOf(un, nia));
  const yes = svc.answerReview({ a: uy, b: yan, answer: 'same' });
  assert.strictEqual(yes.person.id, yan);
  assert.strictEqual(clusterOf(gy), yan);
  assert.strictEqual(refsOf(yan), 1);
  svc.answerReview({ a: un, b: nia, answer: 'different' });
  await sort();
  svc.packRefsChanged([nia]);
  await svc.sortPeopleNow();
  assert.ok(!pairOf(un, nia), 'a No came back');
  assert.ok(one('SELECT 1 FROM face_pair_decisions WHERE a = ? AND b = ?', Math.min(un, nia), Math.max(un, nia)));
});

test('a named person with faces and refs: the join centroid ignores refs, the question side blends them', async () => {
  wipe();
  const kai = person('Kai');
  addFace(like(ID[3], 0.9, seed++), { cluster: kai });
  // Same name but the faces disagree: the default is skip, so link on purpose.
  assert.strictEqual(importer.preview(pack([['Kai', [{ vector: ID[4] }]]])).people[0].reason, 'faces-disagree');
  applyChecked(pack([['Kai', [{ vector: ID[4] }]]]), { people: { 0: { action: 'link', id: kai } } });
  assert.strictEqual(refsOf(kai), 1);
  // A face like the REFS (not Kai's own face) never joins Kai...
  const g = addFace(like(ID[4], 0.99, seed++));
  await sort();
  assert.notStrictEqual(clusterOf(g), kai);
  // ...but is asked about: one own face plus the pack mean (weight 3) sit near the refs.
  assert.ok(pairOf(clusterOf(g), kai));
});

test('refs of the other model are ignored until the faces are in that model', async () => {
  wipe();
  applyChecked(pack([['Ria', [{ model: IR101, vector: ID[5] }]]]), {});
  const ria = idOf('Ria');
  const g = addFace(like(ID[5], 0.99, seed++));
  await sort();
  const u = clusterOf(g);
  assert.ok(!pairOf(u, ria), 'an IR-101 fingerprint was compared with an IR-50 face');
  // The model switch's last step (re-sort) leaves named people and their refs alone.
  svc._modelSwitch.resort('stub-ir101');
  assert.strictEqual(refsOf(ria), 1);
  // Not checked yet (the library is not on that model): kept, never compared.
  assert.strictEqual(one("SELECT COUNT(*) AS n FROM face_pack_refs WHERE person_id = ? AND set_aside = 'pending'", ria).n, 1);
  // The face is now in IR-101 (as the switch leaves it) and the library uses
  // IR-101: a rebuild still checks nothing; the user's check does, and the refs take part.
  sql().prepare("UPDATE face_groups SET model = 'stub-ir101' WHERE id = ?").run(g);
  sql().prepare("UPDATE media SET faces_model = 'stub-ir101' WHERE id = (SELECT media_id FROM face_groups WHERE id = ?)").run(g);
  packRefs._setFaceStateForTest(() => ({ on: true, model: 'stub-ir101' }));
  try {
    await sort();
    assert.strictEqual(one('SELECT set_aside FROM face_pack_refs WHERE person_id = ?', ria).set_aside, 'pending');
    fpCheck.checkNow();
    const u2 = clusterOf(g);
    assert.strictEqual(one('SELECT set_aside FROM face_pack_refs WHERE person_id = ?', ria).set_aside, null);
    await svc.sortPeopleNow();
    assert.ok(u2 && pairOf(u2, ria), 'the IR-101 fingerprint was not used after the switch');
  } finally { packRefs._setFaceStateForTest(null); }
});

test('Take out removes the refs and their open questions and keeps answered ones; remove all; delete all face data', async () => {
  wipe();
  const tia = person('Tia'), uma = person('Uma');
  const first = applyChecked(pack([['Tia', [{ vector: ID[6] }]], ['Uma', [{ vector: ID[7] }]]], 'First'), {});
  const gt = addFace(like(ID[6], 0.95, seed++));
  const gu = addFace(like(ID[7], 0.95, seed++));
  await sort();
  const ut = clusterOf(gt), uu = clusterOf(gu);
  assert.ok(pairOf(ut, tia) && pairOf(uu, uma));
  svc.answerReview({ a: uu, b: uma, answer: 'different' });
  assert.deepStrictEqual(importer.fingerprintsSummary().packs.map(p => [p.label, p.fingerprints, p.people]), [['First', 2, 2]]);
  assert.strictEqual(importer.listPacks().packs[0].fingerprints, 2);

  const out = importer.removePack(first.packId);
  assert.strictEqual(out.counts.fingerprints, 2);
  assert.strictEqual(refsOf(tia) + refsOf(uma), 0);
  assert.ok(!pairOf(ut, tia), 'an open question stayed');
  assert.ok(one('SELECT 1 FROM face_pair_decisions WHERE a = ? AND b = ?', Math.min(uu, uma), Math.max(uu, uma)), 'an answer went');
  await svc.sortPeopleNow();
  assert.ok(!pairOf(ut, tia), 'the question came back without refs');
  assert.deepStrictEqual([idOf('Tia'), idOf('Uma')], [tia, uma]);   // the receiver's own people stay

  applyChecked(pack([['Tia', [{ vector: ID[6] }]]], 'Second'), {});
  applyChecked(pack([['Uma', [{ vector: ID[7] }]]], 'Third'), {});
  await svc.sortPeopleNow();
  assert.ok(pairOf(ut, tia));
  const all = importer.removeAllFingerprints();
  assert.deepStrictEqual(all.counts, { fingerprints: 2, people: 2 });
  assert.strictEqual(one('SELECT COUNT(*) AS n FROM face_pack_refs').n, 0);
  assert.ok(!pairOf(ut, tia));
  assert.strictEqual(importer.listPacks().packs.length, 2);   // names stay; only fingerprints went

  applyChecked(pack([['Tia', [{ vector: ID[8] }]]], 'Fourth'), {});
  assert.ok(one('SELECT COUNT(*) AS n FROM face_pack_refs').n > 0);
  await svc.deleteAll();
  assert.strictEqual(one('SELECT COUNT(*) AS n FROM face_pack_refs').n, 0);
});

test('the same pack twice stores nothing new; skipped people and keepFingerprints false get no refs', async () => {
  wipe();
  const p = pack([['Ada', [{ vector: ID[0] }]], ['Ben', [{ vector: ID[1] }]]]);
  const a = applyChecked(p, { people: { 1: { action: 'skip' } } });
  assert.strictEqual(a.counts.fingerprints, 1);
  assert.strictEqual(one('SELECT COUNT(*) AS n FROM face_pack_refs').n, 1);
  const again = applyChecked(p, { people: { 1: { action: 'skip' } } });
  assert.strictEqual(again.packId, null);
  assert.strictEqual(again.counts.fingerprints, 0);
  const none = applyChecked(pack([['Cal', [{ vector: ID[2] }]]]), { keepFingerprints: false });
  assert.strictEqual(none.counts.fingerprints, 0);
  assert.strictEqual(refsOf(idOf('Cal')), 0);
  assert.throws(() => applyChecked(p, { keepFingerprints: 'yes' }), { code: 'BAD_CHOICE' });
});

test('importing with face search off keeps the refs; they start working once it is on and checked', async () => {
  wipe();
  svc.updateSettings({ enabled: false });
  try {
    const p = pack([['Oli', [{ vector: ID[9] }]]]);
    const pv = importer.preview(p);
    assert.strictEqual(pv.faces.compared, false);
    assert.match(pv.faces.note, /Face search is off/);
    assert.strictEqual(pv.counts.fingerprints.inPack, 1);
    applyQ(p, {});
    assert.strictEqual(refsOf(idOf('Oli')), 1);
    assert.strictEqual(fpCheck.refusal().code, 'FACES_OFF');
  } finally {
    svc.updateSettings({ enabled: true });
  }
  assert.strictEqual(fpCheck.refusal(), null);
  fpCheck.checkNow();
  const g = addFace(like(ID[9], 0.95, seed++));
  await sort();
  assert.ok(pairOf(clusterOf(g), idOf('Oli')));
  // On the older model: names only, with a note.
  packRefs._setFaceStateForTest(() => ({ on: true, model: 'sface-2021dec' }));
  try {
    const pv = importer.preview(pack([['Pip', [{ vector: ID[10] }]]]));
    assert.strictEqual(pv.faces.compared, false);
    assert.match(pv.faces.note, /older face model/);
    assert.throws(() => exporter.buildPack({ personIds: [idOf('Oli')], fingerprints: 'mine' }), { code: 'NO_FINGERPRINTS' });
  } finally { packRefs._setFaceStateForTest(null); }
});

/* ── Sender ──────────────────────────────────────────────────────────── */

test('fingerprintOf: 3 files for a mean, 5 faces in 2 files for a sub-mean, never one file', () => {
  const items = (id, files, perFile) => {
    const out = [];
    for (let f = 0; f < files; f++) { const m = 10000 + seed++; for (let k = 0; k < perFile; k++) out.push({ mediaId: m, vec: like(id, 0.8, seed++) }); }
    return out;
  };
  assert.strictEqual(exporter.fingerprintOf(items(ID[0], 2, 10)), null, 'two files gave a fingerprint');
  const three = exporter.fingerprintOf(items(ID[0], 3, 1));
  assert.ok(three && three.subs.length === 0);
  assert.ok(dot(three.mean, ID[0]) > 0.9);
  // Two looks of one person: one spread over 5 files, one all from a single file.
  const look1 = items(ID[0], 5, 2);
  const oneFile = [];
  const m = 99999;
  for (let k = 0; k < 10; k++) oneFile.push({ mediaId: m, vec: unit(like(ID[0], 0.8, seed++).map((x, i) => x + 0.9 * ID[11][i])) });
  const fp = exporter.fingerprintOf([...look1, ...oneFile]);
  assert.ok(fp.subs.length >= 1, 'no sub-mean');
  for (const s of fp.subs) {
    assert.ok(peoplepack.subMeanFits(fp.mean, s));
    // No sub-mean is the single-file look's own centroid.
    const own = unit(oneFile.reduce((acc, it) => acc.map((x, i) => x + it.vec[i]), new Float32Array(512)));
    assert.ok(dot(s, own) < 0.999, 'a single-file centroid was exported');
  }
});

test('export: only people with 3 files get vectors, names merged by key pool their faces, refs never go out', async () => {
  wipe();
  const sam = person('Sam');   // 2 files: name only
  const sol = person('Sol');   // 12 faces in 6 files: mean and sub-means
  const ann1 = person('Ann'), ann2 = person('ann');   // 2 files each, 4 pooled
  for (let f = 0; f < 2; f++) addFace(like(ID[0], 0.9, seed++), { cluster: sam });
  for (let f = 0; f < 6; f++) {
    const media = addMedia();
    addFace(like(ID[1], 0.85, seed++), { cluster: sol, media });
    addFace(like(ID[1], 0.85, seed++), { cluster: sol, media });
  }
  for (let f = 0; f < 2; f++) { addFace(like(ID[2], 0.9, seed++), { cluster: ann1 }); addFace(like(ID[2], 0.9, seed++), { cluster: ann2 }); }
  sql().prepare('INSERT INTO face_pack_refs (pack_id, person_id, model, kind, vector) VALUES (1, ?, ?, ?, ?)')
    .run(sam, IR50, 'mean', packRefs.encodeVector(ID[5]));   // imported: must not make Sam exportable
  const c = (await exporter.candidates());
  assert.deepStrictEqual({ ...c.fingerprints, models: c.fingerprints.models.map(m => [m.id, m.label, m.mine]) },
    { available: true, model: IR50, minFiles: 3, fileCap: 12, models: [[IR50, 'Standard', true], [IR101, 'Best', false]] });
  assert.deepStrictEqual(c.people.filter(p => p.name !== 'ann').map(p => [p.name, p.fingerprint]), [['Ann', false], ['Sam', false], ['Sol', true]]);
  // Both models: the Best vectors must be read again first (lib/peoplepack/other-model.js).
  assert.throws(() => exporter.buildPack({ personIds: [sol], fingerprints: 'both' }), { code: 'NEED_PREPARE', status: 409 });
  assert.throws(() => exporter.buildPack({ personIds: [sol], fingerprints: 'all' }), { code: 'BAD_REQUEST' });

  const { pack: p, counts } = exporter.buildPack({ personIds: [sam, sol, ann1, ann2], fingerprints: 'mine' });
  assert.deepStrictEqual(p.people.map(r => r.name), ['Ann', 'Sam', 'Sol']);
  assert.ok(!p.vectors.some(v => v.person === 1), 'Sam (2 files, imported refs) has vectors');
  assert.strictEqual(p.vectors.filter(v => v.person === 0 && v.kind === 'mean').length, 1, 'pooled Ann has no mean');
  const solVecs = p.vectors.filter(v => v.person === 2);
  assert.strictEqual(solVecs.filter(v => v.kind === 'mean').length, 1);
  assert.ok(solVecs.every(v => v.model === IR50));
  assert.ok(dot(solVecs.find(v => v.kind === 'mean').vector, ID[1]) > 0.9);
  assert.strictEqual(counts.fingerprints, p.vectors.length);
  assert.strictEqual(counts.fingerprintPeople, 2);
  assert.strictEqual(exporter.buildPack({ personIds: [sol] }).pack.vectors, undefined, 'fingerprints without asking');
  // The pack format takes it as it is.
  const sealed = await peoplepack.sealPack(p, PW);
  const opened = await peoplepack.openPack(sealed, PW);
  assert.strictEqual(opened.vectors.length, p.vectors.length);
});

test('round trip: export, seal, open, preview on a second library shows faceMatch and looksLike; preview writes nothing', async () => {
  wipe();
  // The sender: Sol (6 files) and Sia (3 files).
  const sol = person('Sol'), sia = person('Sia'), dee = person('Dee');
  for (let f = 0; f < 6; f++) addFace(like(ID[1], 0.85, seed++), { cluster: sol });
  for (let f = 0; f < 3; f++) addFace(like(ID[3], 0.85, seed++), { cluster: sia });
  for (let f = 0; f < 3; f++) addFace(like(ID[4], 0.85, seed++), { cluster: dee });
  const built = exporter.buildPack({ personIds: [sol, sia, dee], fingerprints: 'mine' });
  const file = await peoplepack.sealPack(built.pack, PW);

  // The receiver: Robin is Sol under another name; an unnamed person is Sia; Dee here is someone else.
  wipe();
  const robin = person('Robin');
  for (let f = 0; f < 2; f++) addFace(like(ID[1], 0.85, seed++), { cluster: robin });
  const deeHere = person('Dee');
  addFace(like(ID[6], 0.85, seed++), { cluster: deeHere });
  const gs = addFace(like(ID[3], 0.85, seed++));
  addFace(like(ID[3], 0.85, seed++), { media: one('SELECT media_id FROM face_groups WHERE id = ?', gs).media_id });
  await sort();
  const unnamedSia = clusterOf(gs);
  assert.ok(unnamedSia);

  const opened = await peoplepack.openPack(file, PW);
  const tables = ['face_people', 'face_groups', 'face_pack_refs', 'face_person_suggestions', 'people_packs', 'people_pack_changes'];
  const snap = () => tables.map(t => q(`SELECT * FROM ${t} ORDER BY rowid`));
  const before = snap();
  const pv = importer.preview(opened);
  assert.deepStrictEqual(snap(), before, 'preview wrote something');

  assert.strictEqual(pv.faces.compared, true);
  assert.strictEqual(pv.faces.note, null);
  const row = (n) => pv.people.find(p => p.name === n);
  assert.deepStrictEqual([row('Sol').status, row('Sol').reason, row('Sol').choice], ['look', 'same-face', { action: 'link', id: robin }]);
  assert.strictEqual(row('Sol').faceMatch.id, robin);
  assert.ok(row('Sol').faceMatch.score >= peopleThresholds('stub-ir50').suggest);
  assert.deepStrictEqual(row('Sol').candidates.map(c => [c.id, c.why]), [[robin, 'face']]);
  assert.strictEqual(row('Sol').canAddNew, true);
  assert.deepStrictEqual(row('Sia').looksLike, { count: 1, ids: [unnamedSia] });
  assert.strictEqual(row('Sia').status, 'new');
  assert.deepStrictEqual([row('Dee').status, row('Dee').reason, row('Dee').choice, row('Dee').canAddNew], ['look', 'faces-disagree', { action: 'skip' }, false]);
  assert.ok(row('Dee').candidates[0].faceScore < peopleThresholds('stub-ir50').suggest);
  assert.deepStrictEqual(pv.counts.fingerprints.people, 3);
  assert.strictEqual(pv.counts.fingerprints.peopleForMyModel, 3);
  assert.strictEqual(pv.counts.faceMatches, 1);
  assert.strictEqual(pv.counts.looksLikeUnnamed, 1);
  assert.ok(row('Sol').fingerprint.forMyModel);

  // Apply with the defaults: Sol's refs go to Robin, Dee is skipped (no refs), Sia is added with refs.
  const res = applyChecked(opened, {}, { preview: pv });
  assert.strictEqual(refsOf(robin) > 0, true);
  assert.strictEqual(refsOf(deeHere), 0);
  assert.ok(refsOf(idOf('Sia')) > 0);
  assert.strictEqual(res.counts.people.skipped, 1);
  await svc.sortPeopleNow();
  assert.ok(pairOf(unnamedSia, idOf('Sia')), 'the imported Sia did not ask about the unnamed look-alike');
});
