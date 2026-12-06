/**
 * People packs, security pass on stage 2 (face fingerprints):
 *   - the core promise: an imported vector never names or joins a face by
 *     itself, only raises a question (merges, models, Take out and a pack
 *     applied while the sorting job runs);
 *   - the hub check (lib/peoplepack/hub-check.js): hub and twin people set
 *     aside, look-alikes kept, the budget, later checks, a switch under way;
 *   - the re-score after an import survives a restart (face_meta pack_rescore);
 *   - the sender side: no vector from one face or one file, file-balanced
 *     means, only chosen people, imported refs never exported again.
 *
 * Same set-up as peoplepack-fingerprints.test.js: the real faces service on
 * the stub engine, synthetic 512-number faces written into the tables.
 */

require('./helpers/no-real-lm');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-ppsec-'));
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
const exporter = require('../lib/peoplepack/export');
const importer = require('../lib/peoplepack/import');
// Questions only ("Name sure matches" off): the mode these tests were written for.
// test/peoplepack-namesure.test.js covers the setting on (its default).
const applyQ = (p, c = {}, o) => importer.apply(p, { nameSureMatches: false, ...c }, o);
const hub = require('../lib/peoplepack/hub-check');
const fpCheck = require('../lib/peoplepack/fp-check');
const { peopleThresholds } = require('../lib/faces/thresholds');
const { createFakes } = require('./helpers/faces-fakes');

const IR50 = 'adaface-ir50-webface4m';
const IR101 = 'adaface-ir101-webface12m';
const T = '2026-01-02T03:04:05.000Z';
const fk = createFakes({ modelId: 'stub-ir50' });
const makeService = () => faces.createService({
  modelStore: fk.modelStore, engineFactory: fk.engineFactory, analyze: fk.analyze, frames: fk.frames,
  isVaultLocked: () => false, isMigrateRunning: () => false, peopleDebounceMs: 20,
});
let svc = faces.setInstance(makeService());
packRefs._setStubModelsForTest({ 'stub-ir50': IR50, 'stub-ir101': IR101 });
const TH = peopleThresholds('stub-ir50');

const sql = () => db.get();
const one = (s, ...a) => sql().prepare(s).get(...a);
const all = (s, ...a) => sql().prepare(s).all(...a);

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
function like(base, c, seed) {
  const n = randomUnit(seed);
  const d = dot(n, base);
  const o = unit(n.map((x, i) => x - d * base[i]));
  return unit(base.map((x, i) => c * x + Math.sqrt(1 - c * c) * o[i]));
}
const meanUnit = (vs) => unit(vs.reduce((acc, v) => acc.map((x, i) => x + v[i]), new Float32Array(512)));
const ID = Array.from({ length: 40 }, (_, i) => randomUnit(5000 + i));
let seed = 1;

let mediaN = 0;
function addMedia({ trashed = 0 } = {}) {
  mediaN++;
  return Number(sql().prepare('INSERT INTO media (filepath, filename, media_type, faces_model, user_trashed) VALUES (?, ?, ?, ?, ?)')
    .run(path.join(tmp, `m${mediaN}.jpg`), `m${mediaN}.jpg`, 'image', 'stub-ir50', trashed).lastInsertRowid);
}
function addFace(vec, { media = addMedia(), model = 'stub-ir50', cluster = null, hidden = 0 } = {}) {
  const g = Number(sql().prepare(`INSERT INTO face_groups (media_id, best_bbox, det_score, model, cluster_id, hidden, created_at)
    VALUES (?, '[0.1,0.1,0.2,0.2]', 0.9, ?, ?, ?, ?)`).run(media, model, cluster, hidden, T).lastInsertRowid);
  sql().prepare('INSERT INTO face_vectors (group_id, media_id, embedding) VALUES (?, ?, ?)').run(g, media, store.encodeEmbedding(vec));
  return g;
}
function person(name, { hidden = 0 } = {}) {
  return Number(sql().prepare('INSERT INTO face_people (name, name_key, hidden, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run(name, name == null ? null : name.trim().toLowerCase(), hidden, T, T).lastInsertRowid);
}
const rec = (name, aliases = []) => ({ name, aliases, urls: [], description: null, born: null, yearStart: null, yearEnd: null });
function pack(people, label = 'Friend') {
  return {
    label, studios: [], memberships: [],
    people: people.map(([n, , aliases]) => rec(n, aliases || [])),
    vectors: people.flatMap(([, vs], i) => vs.map(v => ({ person: i, model: v.model || IR50, kind: v.kind || 'mean', vector: v.vector }))),
  };
}
const idOf = (name) => one('SELECT id FROM face_people WHERE name = ?', name).id;
const clusterOf = (g) => one('SELECT cluster_id FROM face_groups WHERE id = ?', g).cluster_id;
const pairOf = (a, b) => one('SELECT * FROM face_person_suggestions WHERE a = ? AND b = ?', Math.min(a, b), Math.max(a, b));
const asideOf = (pid) => all('SELECT DISTINCT set_aside AS s FROM face_pack_refs WHERE person_id = ? ORDER BY s', pid).map(r => r.s);
async function sort() { store.bumpPeople(); await svc.sortPeopleNow(); }
/**
 * Add a pack, then the user's own "Check fingerprints" step straight
 * through (adding a pack never checks by itself). check: the hub check's
 * outcome for that pack (setAside, pending, activated).
 */
function applyChecked(p, choices = {}, opts = {}) {
  const r = applyQ(p, choices, opts);
  return { ...r, check: r.packId != null ? fpCheck.checkNow({ packId: r.packId }) : null };
}

function wipe() {
  for (const t of ['face_groups', 'face_vectors', 'face_people', 'face_person_suggestions', 'face_pair_decisions', 'face_person_rejects',
    'face_pack_refs', 'people_packs', 'people_pack_changes', 'media', 'studios', 'studio_people']) sql().prepare(`DELETE FROM ${t}`).run();
  sql().prepare("DELETE FROM face_meta WHERE key IN ('pack_rescore', 'model_switch')").run();
  store.bumpPeople();
  candidates.reset();
}

test.before(() => {
  db.init();
  svc.updateSettings({ enabled: true });
});
test.after(() => {
  svc._sorter.cancel();
  try { db.close(); } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
});

/* ── The core promise ────────────────────────────────────────────────── */

test('merging a pack-only person into someone moves the refs but never their join centroid', async () => {
  wipe();
  applyChecked(pack([['Zed', [{ vector: ID[0] }]]]), {});
  const zed = idOf('Zed');
  const kai = person('Kai');
  addFace(like(ID[1], 0.9, seed++), { cluster: kai });
  svc.mergePeople({ ids: [kai, zed], into: kai });
  assert.strictEqual(one('SELECT COUNT(*) AS n FROM face_pack_refs WHERE person_id = ?', kai).n, 1);
  const g = addFace(like(ID[0], 0.99, seed++));
  await sort();
  assert.notStrictEqual(clusterOf(g), kai, 'a face like the moved refs joined Kai');
  assert.ok(pairOf(clusterOf(g), kai), 'the moved refs ask about it');
  // Into an unnamed person: the refs go quiet (only named people are compared).
  wipe();
  applyChecked(pack([['Zia', [{ vector: ID[2] }]]]), {});
  const zia = idOf('Zia');
  const u = person(null);
  addFace(like(ID[3], 0.9, seed++), { cluster: u });
  svc.mergePeople({ ids: [u, zia], into: u });
  const g2 = addFace(like(ID[2], 0.99, seed++));
  await sort();
  assert.notStrictEqual(clusterOf(g2), u);
});

test('a pack applied while the sorting job runs, and Take out while it runs: no join, the question follows', async () => {
  wipe();
  for (let i = 0; i < 40; i++) addFace(like(ID[10 + (i % 20)], 0.9, seed++));
  const g = addFace(like(ID[4], 0.99, seed++));
  store.bumpPeople();
  const running = svc.sortPeopleNow();
  const res = applyChecked(pack([['Ivo', [{ vector: ID[4] }]]]), {});
  assert.strictEqual(res.counts.fingerprints, 1);
  await running;
  await svc.sortPeopleNow();
  const ivo = idOf('Ivo');
  assert.notStrictEqual(clusterOf(g), ivo);
  assert.ok(pairOf(clusterOf(g), ivo));
  // Take out while a run is under way.
  for (let i = 0; i < 20; i++) addFace(like(ID[10 + i], 0.9, seed++));
  store.bumpPeople();
  const again = svc.sortPeopleNow();
  importer.removePack(res.packId);
  await again;
  await svc.sortPeopleNow();
  assert.ok(!one('SELECT 1 FROM face_person_suggestions WHERE a = ? OR b = ?', ivo, ivo), 'a question outlived its pack');
});

test('refs in both models: only the model the faces are in is compared, and only after its check', async () => {
  wipe();
  const res = applyChecked(pack([['Bo', [{ vector: ID[5] }, { model: IR101, vector: ID[6] }]]]), {});
  assert.strictEqual(res.check.pending, 1, 'the IR-101 ref should wait for its model');
  const bo = idOf('Bo');
  assert.deepStrictEqual(asideOf(bo), [null, 'pending']);
  const g6 = addFace(like(ID[6], 0.99, seed++));   // like the IR-101 ref, but an IR-50 face
  const g5 = addFace(like(ID[5], 0.99, seed++));
  await sort();
  assert.ok(pairOf(clusterOf(g5), bo));
  assert.ok(!pairOf(clusterOf(g6), bo), 'an IR-101 ref was compared with an IR-50 face');
  assert.notStrictEqual(clusterOf(g5), bo);
});

test('"Delete all face data" takes every ref, set aside or not, and a leftover re-score mark is harmless', async () => {
  wipe();
  applyChecked(pack([['Cy', [{ vector: ID[7] }, { model: IR101, vector: ID[8] }]]]), {});
  assert.ok(one('SELECT value FROM face_meta WHERE key = ?', packRefs.RESCORE_KEY));
  await svc.deleteAll();
  assert.strictEqual(one('SELECT COUNT(*) AS n FROM face_pack_refs').n, 0);
  await svc.sortPeopleNow();
  assert.strictEqual(one('SELECT value FROM face_meta WHERE key = ?', packRefs.RESCORE_KEY), undefined);
});

/* ── The hub check ───────────────────────────────────────────────────── */

test('hub: a vector close to more than 3 named people is set aside and never asks; 3 look-alikes are fine', async () => {
  wipe();
  const named = [0, 1, 2, 3, 4].map(i => { const p = person(`N${i}`); addFace(like(ID[i], 0.95, seed++), { cluster: p }); return p; });
  const hubVec = meanUnit([0, 1, 2, 3, 4].map(i => ID[i]));   // about 0.43 to each of the five
  for (const p of named) assert.ok(dot(hubVec, ID[named.indexOf(p)]) >= TH.suggest);
  const honest = like(ID[0], 0.97, seed++);
  const res = applyChecked(pack([['Hub', [{ vector: hubVec }, { kind: 'sub-mean', vector: like(hubVec, 0.95, seed++) },
    { model: IR101, vector: randomUnit(seed++) }]], ['Hon', [{ vector: honest }]]]), {});
  assert.deepStrictEqual(res.check.setAside, { people: 1, fingerprints: 3 });   // every ref of that person from the pack
  assert.strictEqual(res.check.pending, 0);
  assert.deepStrictEqual(asideOf(idOf('Hub')), ['hub']);
  assert.deepStrictEqual(asideOf(named[0]), [null]);   // Hon fits N0 and links to them by default
  // Never compared: a face right on the hub vector raises no question for Hub.
  const g = addFace(like(hubVec, 0.99, seed++));
  await sort();
  assert.ok(!pairOf(clusterOf(g), idOf('Hub')));
  assert.ok(!candidates.ranked(idOf('Hub')).length, '"Might also be" used a set-aside ref');
  const sum = importer.fingerprintsSummary();
  assert.deepStrictEqual(sum.setAside, { fingerprints: 3, people: 1 });
  assert.deepStrictEqual(sum.setAsidePersonIds, [idOf('Hub')]);
  assert.deepStrictEqual(sum.packs[0].setAside, { fingerprints: 3, people: 1 });
  assert.strictEqual(importer.listPacks().packs[0].fingerprintsSetAside, 3);
  // Take out removes the set-aside refs with the rest.
  importer.removePack(res.packId);
  assert.strictEqual(one('SELECT COUNT(*) AS n FROM face_pack_refs').n, 0);

  // Exactly 3 named look-alikes: kept. A 4th: set aside.
  wipe();
  const base = ID[9];
  const look = [0, 1, 2, 3].map(i => { const p = person(`L${i}`); addFace(like(base, 0.6, seed++), { cluster: p }); return p; });
  sql().prepare('UPDATE face_people SET hidden = 1 WHERE id = ?').run(look[3]);   // hidden: never counts
  let r = applyChecked(pack([['Three', [{ vector: base }]]]), {});
  assert.deepStrictEqual(r.check.setAside, { people: 0, fingerprints: 0 });
  sql().prepare('UPDATE face_people SET hidden = 0 WHERE id = ?').run(look[3]);
  r = applyChecked(pack([['Four', [{ vector: like(base, 0.999, seed++) }]]]), {});
  assert.deepStrictEqual(r.check.setAside, { people: 1, fingerprints: 1 });
  // The person the refs land on never counts against them (linking to one of the four keeps it at 3).
  r = applyChecked(pack([['L0', [{ vector: like(base, 0.998, seed++) }]]]), {});
  assert.deepStrictEqual(r.check.setAside, { people: 0, fingerprints: 0 });
  assert.deepStrictEqual(asideOf(look[0]), [null]);
});

test('hub: more than max(50, 1% of face groups) people of any kind; one big honest person counts once', async () => {
  wipe();
  const center = ID[20];
  const make = (n) => sql().transaction(() => { for (let i = 0; i < n; i++) addFace(like(center, 0.55, seed++), { cluster: person(null) }); })();
  make(50);
  let r = applyChecked(pack([['Fifty', [{ vector: center }]]]), {});
  assert.deepStrictEqual(r.check.setAside, { people: 0, fingerprints: 0 }, '50 people (the floor) set it aside');
  make(1);
  r = applyChecked(pack([['FiftyOne', [{ vector: like(center, 0.999, seed++) }]]]), {});
  assert.deepStrictEqual(r.check.setAside, { people: 1, fingerprints: 1 });
  // An honest performer with 300 faces in one person (far over 1% of the faces): kept.
  wipe();
  const big = person(null);
  sql().transaction(() => {
    for (let i = 0; i < 300; i++) addFace(like(ID[21], 0.8, seed++), { cluster: big });
    for (let i = 0; i < 200; i++) addFace(like(ID[22 + (i % 10)], 0.8, seed++), { cluster: person(null) });
  })();
  r = applyChecked(pack([['Star', [{ vector: ID[21] }]]]), {});
  assert.deepStrictEqual(r.check.setAside, { people: 0, fingerprints: 0 });
});

test('twins: two names with near-identical means are both set aside; two rows for one person are not', async () => {
  wipe();
  const t1 = like(ID[30], 0.98, seed++), t2 = like(ID[30], 0.98, seed++);
  assert.ok(dot(t1, t2) >= hub.TWIN_COS);
  const far1 = like(ID[31], 0.93, seed++), far2 = like(ID[31], 0.93, seed++);
  assert.ok(dot(far1, far2) < hub.TWIN_COS);
  const r = applyChecked(pack([['Tom', [{ vector: t1 }]], ['Tim', [{ vector: t2 }]], ['Ana', [{ vector: far1 }]],
    ['Ane', [{ vector: far2 }]], ['Solo', [{ vector: ID[32] }]]]), {});
  assert.deepStrictEqual(r.check.setAside, { people: 2, fingerprints: 2 });
  assert.deepStrictEqual([asideOf(idOf('Tom')), asideOf(idOf('Tim')), asideOf(idOf('Ana')), asideOf(idOf('Solo'))],
    [['twin'], ['twin'], [null], [null]]);
  // "Anna" and "Ann" in one pack, both linked to the receiver's Anna (who has Ann as another name): one person, not twins.
  wipe();
  sql().prepare("INSERT INTO face_people (name, name_key, aliases, created_at, updated_at) VALUES ('Anna', 'anna', 'Ann', ?, ?)").run(T, T);
  const anna = idOf('Anna');
  const p = pack([['Anna', [{ vector: t1 }]], ['Ann', [{ vector: t2 }]]]);
  const r2 = applyChecked(p, { people: { 0: { action: 'link', id: anna }, 1: { action: 'link', id: anna } } });
  assert.deepStrictEqual(r2.check.setAside, { people: 0, fingerprints: 0 });
  assert.deepStrictEqual(asideOf(anna), [null]);
});

test('twinsOf past the exact limit: the projection finds a planted pair and nothing else', () => {
  const list = [];
  for (let i = 0; i < hub.TWIN_EXACT_MAX + 100; i++) list.push({ pid: i + 1, vec: randomUnit(90000 + i) });
  list[1500].vec = like(list[17].vec, 0.97, seed++);
  assert.deepStrictEqual([...hub.twinsOf(list)].sort((a, b) => a - b), [18, 1501]);
});

test('budget: refs past it stay pending, never compared; no rebuild checks them, the user\'s step does', async () => {
  wipe();
  for (let i = 0; i < 5; i++) addFace(like(ID[i], 0.9, seed++), { cluster: person(`R${i}`) });
  const ins = sql().prepare("INSERT INTO face_pack_refs (pack_id, person_id, model, kind, vector, set_aside) VALUES (77, ?, ?, 'mean', ?, 'pending')");
  const ids = [0, 1, 2].map(i => { const p = person(`P${i}`); ins.run(p, IR50, packRefs.encodeVector(ID[10 + i])); return p; });
  const out = hub.checkPending(sql(), { packId: 77, budget: 1 });   // one person per pass
  assert.strictEqual(out.activated.length, 1);
  assert.strictEqual(out.pending, 2);
  // loadMeans never reads a pending ref and starts no check; nor does a rebuild of the sorting job.
  const before = packRefs.loadMeans(sql());
  assert.deepStrictEqual([...before.get('stub-ir50').keys()], out.activated);
  await hub.idle();
  await sort();
  assert.strictEqual(one("SELECT COUNT(*) AS n FROM face_pack_refs WHERE set_aside = 'pending'").n, 2, 'something checked the refs by itself');
  // "Check fingerprints" takes the rest, pass after pass.
  fpCheck.checkNow({ packId: 77, budget: 1 });
  assert.strictEqual(one("SELECT COUNT(*) AS n FROM face_pack_refs WHERE set_aside = 'pending'").n, 0);
  const seen = packRefs.loadMeans(sql());
  assert.deepStrictEqual([...seen.get('stub-ir50').keys()].sort(), [...ids].sort());
  assert.ok(packRefs.rescoreMark(sql()).ids.length >= 2, 'people whose refs started working are not marked for scoring');   // the first one was scored by the sort above
  // The async form runs passes until done, whatever the budget per pass.
  wipe();
  for (let i = 0; i < 3; i++) addFace(like(ID[i], 0.9, seed++), { cluster: person(`S${i}`) });
  const ids2 = [0, 1, 2, 3].map(i => { const p = person(`Q${i}`); ins.run(p, IR50, packRefs.encodeVector(ID[20 + i])); return p; });
  const all2 = await hub.checkPack(sql(), { packId: 77, budget: 1 });
  assert.deepStrictEqual([...all2.activated].sort(), [...ids2].sort());
  assert.strictEqual(all2.pending, 0);
});

test('nothing is checked while a model switch is under way, or with no face model; the user checks them later', async () => {
  wipe();
  addFace(like(ID[0], 0.9, seed++), { cluster: person('W0') });
  sql().prepare("INSERT INTO face_meta (key, value) VALUES ('model_switch', '{}')").run();
  let r = applyChecked(pack([['Wai', [{ vector: ID[1] }]]]), {});
  assert.strictEqual(r.counts.fingerprintsWaiting, 1);
  assert.strictEqual(r.check.pending, 1);
  assert.deepStrictEqual(asideOf(idOf('Wai')), ['pending']);
  assert.strictEqual(packRefs.loadMeans(sql()).size, 0, 'a pending ref was read');
  assert.strictEqual(importer.fingerprintsSummary().waiting, 1);
  assert.strictEqual(fpCheck.refusal().code, 'SWITCHING');
  sql().prepare("DELETE FROM face_meta WHERE key = 'model_switch'").run();
  // No model at all (face search never set up): pending too.
  packRefs._setFaceStateForTest(() => ({ on: false, model: null }));
  try {
    r = applyChecked(pack([['Nom', [{ vector: ID[2] }]]], 'Second'), {});
    assert.strictEqual(r.check.pending, 1);
    assert.strictEqual(r.check.setAside.people, 0);
  } finally { packRefs._setFaceStateForTest(null); }
  const g = addFace(like(ID[1], 0.99, seed++));
  await sort();
  // The sorting job's rebuild checks nothing by itself: still waiting, no question.
  assert.deepStrictEqual([asideOf(idOf('Wai')), asideOf(idOf('Nom'))], [['pending'], ['pending']]);
  assert.ok(!pairOf(clusterOf(g), idOf('Wai')), 'a waiting fingerprint made a question');
  fpCheck.checkNow();
  assert.deepStrictEqual([asideOf(idOf('Wai')), asideOf(idOf('Nom'))], [[null], [null]]);
  await svc.sortPeopleNow();
  assert.ok(pairOf(clusterOf(g), idOf('Wai')));
});

test('twins: 10,000 means all near one vector are checked within the test budget and set aside as a whole', async () => {
  // Pairwise cosine about 0.85: under the twin bar, but the projection flags
  // nearly every pair, so without a budget this was about 50 million exact tests.
  const center = ID[33];
  const vecs = Array.from({ length: 10000 }, (_, i) => like(center, 0.92, 700000 + i));
  const stats = {};
  let t0 = Date.now();
  const out = hub.twinsOf(vecs.map((vec, i) => ({ pid: i + 1, vec })), stats);
  const twinMs = Date.now() - t0;
  assert.strictEqual(out.size, 10000, 'a person the budget could not clear was used');
  assert.ok(stats.twinTests <= hub.TWIN_TEST_MAX, `${stats.twinTests} exact tests`);
  assert.ok(stats.twinUncleared > 0, 'set-up: the budget was never reached');
  assert.ok(twinMs < 15000, `the twin test took ${twinMs} ms`);
  // The same through an import and "Check fingerprints" in slices: every one of them set aside, nothing compared.
  wipe();
  addFace(like(center, 0.9, seed++), { cluster: person(null) });
  const p = pack(vecs.map((vector, i) => [`H${i}`, [{ vector }]]), 'Crowd');
  t0 = Date.now();
  const r = applyQ(p, {});
  assert.strictEqual(r.counts.fingerprintsWaiting, 10000);
  fpCheck.start();
  await fpCheck.settled();
  const applyMs = Date.now() - t0;
  const st = fpCheck.status();
  assert.strictEqual(st.last.finished, true);
  assert.deepStrictEqual(st.last.setAside, { people: 10000, fingerprints: 10000 });
  assert.strictEqual(st.waiting, 0);
  assert.strictEqual(one('SELECT COUNT(*) AS n FROM face_pack_refs WHERE set_aside IS NULL OR set_aside = ?', 'pending').n, 0);
  assert.ok(applyMs < 60000, `the import and check took ${applyMs} ms`);
});

test('take out keeps a pack person the receiver answered No about; the same pack again links to them and the No holds', async () => {
  wipe();
  const p = pack([['Dan', [{ vector: ID[12] }]]], 'Dan pack');
  const uB = person(null);
  addFace(like(ID[12], 0.95, seed++), { cluster: uB });
  addFace(like(ID[12], 0.95, seed++), { cluster: uB });
  const first = applyChecked(p, {});
  assert.strictEqual(first.counts.people.added, 1);
  const dan = idOf('Dan');
  await sort();
  assert.ok(pairOf(uB, dan), 'set-up: the Dan / uB question');
  svc.answerReview({ a: uB, b: dan, answer: 'different' });
  const out = importer.removePack(first.packId);
  assert.deepStrictEqual(out.counts.people, { removed: 0, kept: 1 });
  assert.strictEqual(idOf('Dan'), dan);
  assert.strictEqual(one('SELECT COUNT(*) AS n FROM face_pack_refs').n, 0);
  assert.ok(one('SELECT 1 FROM face_pair_decisions WHERE a = ? AND b = ?', Math.min(uB, dan), Math.max(uB, dan)), 'the No went');
  // How the kept person shows: as a person a names-only pack brought in.
  const people = require('../lib/faces/people');
  assert.ok(!people.list({}).people.some(x => x.id === dan), 'a person with no faces is in the grid');
  assert.ok(people.list({ withEmpty: true }).people.some(x => x.id === dan && x.files === 0));
  assert.ok(!people.review(50).pairs.some(x => [x.a.id, x.b.id].includes(dan)));
  // The same pack again: linked by name, same id, and the question never comes back.
  const pv = importer.preview(p);
  assert.strictEqual(pv.people[0].status, 'have');
  assert.deepStrictEqual(pv.people[0].choice, { action: 'link', id: dan });
  const again = applyChecked(p, {});
  assert.deepStrictEqual([again.counts.people.added, again.counts.people.linked], [0, 1]);
  assert.strictEqual(one('SELECT COUNT(*) AS n FROM face_pack_refs WHERE person_id = ? AND set_aside IS NULL', dan).n, 1);
  await sort();
  svc.packRefsChanged([dan]);
  await svc.sortPeopleNow();
  assert.ok(!people.review(50).pairs.some(x => [x.a.id, x.b.id].sort().join() === [uB, dan].sort().join()), 'the No was asked again');
  // No answer: Take out removes the person it made and leaves the library as it was.
  wipe();
  const u2 = person(null);
  addFace(like(ID[13], 0.95, seed++), { cluster: u2 });
  const kept = all('SELECT id, name FROM face_people ORDER BY id');
  const eve = applyChecked(pack([['Eve', [{ vector: ID[13] }]]], 'Eve pack'), {});
  await sort();
  assert.ok(pairOf(u2, idOf('Eve')), 'set-up: the Eve / u2 question');
  const out2 = importer.removePack(eve.packId);
  assert.deepStrictEqual(out2.counts.people, { removed: 1, kept: 0 });
  assert.deepStrictEqual(all('SELECT id, name FROM face_people ORDER BY id'), kept);
  assert.ok(!one('SELECT 1 FROM face_person_suggestions') && !one('SELECT 1 FROM face_pair_decisions'));
});

test('"Same person?" says from a pack only for refs that take part, never pending or set-aside ones', () => {
  wipe();
  const u = person(null);
  addFace(like(ID[14], 0.95, seed++), { cluster: u });
  const p = person('Pia');   // named, no faces of her own
  const ins = sql().prepare("INSERT INTO face_pack_refs (pack_id, person_id, model, kind, vector, set_aside) VALUES (5, ?, ?, 'mean', ?, ?)");
  ins.run(p, IR50, packRefs.encodeVector(ID[14]), 'hub');
  sql().prepare('INSERT INTO face_person_suggestions (a, b, score) VALUES (?, ?, 0.9)').run(Math.min(u, p), Math.max(u, p));
  const people = require('../lib/faces/people');
  people.resetCaches();
  const shows = () => people.review(50).pairs.some(x => [x.a.id, x.b.id].sort().join() === [u, p].sort().join());
  assert.ok(!shows(), 'a set-aside ref made a pair show');
  sql().prepare("UPDATE face_pack_refs SET set_aside = 'pending'").run();
  assert.ok(!shows(), 'a pending ref made a pair show');
  sql().prepare('UPDATE face_pack_refs SET set_aside = NULL').run();
  assert.ok(shows(), 'a ref that takes part should show its pair');
});

/* ── Off the event loop ──────────────────────────────────────────────── */

test('preview and the fingerprint check run in slices with the event loop turning between them', async (t) => {
  wipe();
  // A moderate library: 1,500 faces in 500 people (60 named), and a 150-person pack.
  sql().transaction(() => {
    for (let k = 0; k < 500; k++) {
      const pid = person(k < 60 ? `Lib${k}` : null);
      for (let f = 0; f < 3; f++) addFace(randomUnit(300000 + k * 3 + f), { cluster: pid });
    }
  })();
  const p = pack(Array.from({ length: 150 }, (_, i) => [`Pk${i}`, [{ vector: randomUnit(400000 + i) }]]), 'Big');
  hub._setSliceMsForTest(2);
  let ticks = 0, ticking = true;
  const tick = () => { if (!ticking) return; ticks++; setImmediate(tick); };
  try {
    setImmediate(tick);
    const pvStats = {};
    const pv = await importer.previewAsync(p, { stats: pvStats });
    const pvTicks = ticks;
    assert.strictEqual(pv.faces.compared, true);
    assert.strictEqual(pv.faces.partial, false);
    assert.deepStrictEqual(pv.counts.people, importer.preview(p).counts.people, 'sliced and straight preview differ');
    assert.ok(pvStats.slices >= 5, `preview ran in ${pvStats.slices} slices`);
    assert.ok(pvTicks >= pvStats.slices - 2, `the event loop turned ${pvTicks} times in ${pvStats.slices} slices`);

    // Apply: one short step that checks nothing. The check is the user's step, in slices.
    const r = applyQ(p, {}, { preview: pv });
    assert.strictEqual(r.counts.fingerprintsWaiting, 150);
    assert.strictEqual(one("SELECT COUNT(*) AS n FROM face_pack_refs WHERE set_aside = 'pending'").n, 150);
    assert.strictEqual(packRefs.holders().size, 0, 'an unchecked ref takes part');
    assert.strictEqual(fpCheck.status().running, false);
    ticks = 0;
    const st0 = fpCheck.start();
    assert.strictEqual(st0.running, true);
    assert.strictEqual(st0.total, 150);
    await fpCheck.settled();
    const stats = { slices: fpCheck.status().last.slices, longestMs: fpCheck.status().last.longestMs };
    assert.ok(stats.slices >= 5, `the check ran in ${stats.slices} slices`);
    assert.ok(ticks >= stats.slices - 2, `the event loop turned ${ticks} times in ${stats.slices} slices`);
    assert.strictEqual(one("SELECT COUNT(*) AS n FROM face_pack_refs WHERE set_aside = 'pending'").n, 0);
    assert.strictEqual(fpCheck.status().waiting, 0);
    t.diagnostic(`preview ${pvStats.slices} slices, longest ${pvStats.longestMs.toFixed(1)} ms; check ${stats.slices} slices, longest ${stats.longestMs.toFixed(1)} ms`);
  } finally {
    ticking = false;
    hub._setSliceMsForTest(null);
  }
});

test('the hub scan stops only at a face group boundary: sliced and straight passes see the same people', () => {
  wipe();
  sql().transaction(() => {
    for (let k = 0; k < 40; k++) {
      const pid = person(k % 3 ? null : `G${k}`);
      for (let f = 0; f < 4; f++) {
        const g = addFace(randomUnit(500000 + k * 4 + f), { cluster: pid });
        // A second vector in the same group: a slice never splits a group.
        sql().prepare('INSERT INTO face_vectors (group_id, media_id, embedding) SELECT id, media_id, ? FROM face_groups WHERE id = ?')
          .run(store.encodeEmbedding(randomUnit(600000 + k * 4 + f)), g);
      }
    }
  })();
  const seen = (sliced) => {
    const got = [];
    const clock = hub.makeClock({ sliced });
    const gen = hub.scanSteps(sql(), 'stub-ir50', (pid, name, vec) => got.push([pid, Array.from(vec.slice(0, 3)).join()]), clock);
    let r, slices = 0;
    do { clock.start(); r = gen.next(); slices++; } while (!r.done);
    return { got, slices, out: r.value };
  };
  hub._setSliceMsForTest(0);   // every group boundary ends a slice
  try {
    const a = seen(true), b = seen(false);
    assert.ok(a.slices > 100, `${a.slices} slices`);
    assert.strictEqual(b.slices, 1);
    assert.deepStrictEqual(a.got, b.got);
    assert.deepStrictEqual(a.out, b.out);
    assert.deepStrictEqual([a.out.people, a.out.groups], [40, 160]);
  } finally { hub._setSliceMsForTest(null); }
});

/* ── The re-score survives a restart ─────────────────────────────────── */

test('a restart before the sorting job runs still scores a pack-only person (face_meta mark), then the mark goes', async () => {
  wipe();
  const g = addFace(like(ID[3], 0.99, seed++));
  await sort();
  const u = clusterOf(g);
  applyChecked(pack([['Rex', [{ vector: ID[3] }]]]), {});
  svc._sorter.suspend();   // the process "stops" before the job ran
  const rex = idOf('Rex');
  assert.ok(!pairOf(u, rex));
  assert.ok(packRefs.rescoreMark(sql()).ids.includes(rex));
  // "Restart": a new service, nothing in memory.
  const old = svc;
  svc = faces.setInstance(makeService());
  try {
    await svc.sortPeopleNow();
    assert.ok(pairOf(u, rex), 'the pack-only person was never scored after the restart');
    assert.strictEqual(packRefs.rescoreMark(sql()), null, 'the mark stayed after scoring');
    // Take out is durable the same way.
    const pk = one('SELECT id FROM people_packs').id;
    const before = svc;
    importer.removePack(pk);
    before._sorter.suspend();
    svc = faces.setInstance(makeService());
    before._sorter.cancel();
    await svc.sortPeopleNow();
    assert.ok(!pairOf(u, rex));
    assert.strictEqual(packRefs.rescoreMark(sql()), null);
  } finally { old._sorter.cancel(); }
});

/* ── Sender side ─────────────────────────────────────────────────────── */

function items(groups) { return groups.map(([mediaId, vec]) => ({ mediaId, vec })); }

test('sender: one file with many faces cannot make the mean; 3 files with 1 face each give a mean that is no single face', () => {
  const look = like(ID[0], 0.8, seed++);
  const fileA = Array.from({ length: 60 }, () => [1, like(look, 0.97, seed++)]);
  const b = like(ID[0], 0.8, seed++), c = like(ID[0], 0.8, seed++);
  const fp = exporter.fingerprintOf(items([...fileA, [2, b], [3, c]]));
  const centroidA = meanUnit(fileA.map(([, v]) => v));
  const plain = meanUnit([...fileA.map(([, v]) => v), b, c]);
  assert.ok(dot(plain, centroidA) > 0.99, 'test set-up: a plain mean would be file A');
  assert.ok(dot(fp.mean, centroidA) < 0.9, `the mean is still file A (${dot(fp.mean, centroidA)})`);
  for (const s of fp.subs) assert.ok(dot(s, centroidA) < 0.99, 'a sub-mean is file A');
  // Exactly 3 files, 1 face each: a mean, no sub-means, no face reproduced.
  const three = [[11, like(ID[1], 0.8, seed++)], [12, like(ID[1], 0.8, seed++)], [13, like(ID[1], 0.8, seed++)]];
  const fp3 = exporter.fingerprintOf(items(three));
  assert.strictEqual(fp3.subs.length, 0);
  for (const [, v] of three) assert.ok(dot(fp3.mean, v) < 0.95);
  // Many faces, two files: nothing.
  assert.strictEqual(exporter.fingerprintOf(items([...fileA, [2, b], [2, c]])), null);
});

test('sender: hidden groups, unchosen people (even with the same name), hidden and unnamed people never reach a vector', async () => {
  wipe();
  const ann = person('Ann'), ann2 = person('ann'), other = person('Other'), hid = person('Hid', { hidden: 1 }), un = person(null);
  for (let f = 0; f < 2; f++) addFace(like(ID[2], 0.85, seed++), { cluster: ann });
  addFace(like(ID[2], 0.85, seed++), { cluster: ann, hidden: 1 });   // a third file, but hidden
  for (let f = 0; f < 4; f++) addFace(like(ID[2], 0.85, seed++), { cluster: ann2 });
  for (let f = 0; f < 4; f++) addFace(like(ID[3], 0.85, seed++), { cluster: other });
  for (let f = 0; f < 4; f++) addFace(like(ID[4], 0.85, seed++), { cluster: hid });
  for (let f = 0; f < 4; f++) addFace(like(ID[5], 0.85, seed++), { cluster: un });
  // Ann alone: 2 visible files (the hidden third does not count) -> no vector; "ann" (not chosen) is never pooled.
  let built = exporter.buildPack({ personIds: [ann, hid, un], fingerprints: 'mine' });
  assert.deepStrictEqual(built.pack.people.map(p => p.name), ['Ann']);
  assert.strictEqual(built.pack.vectors, undefined);
  // With "ann" chosen too they pool (6 files); the mean is nowhere near Other, Hid or the unnamed person.
  built = exporter.buildPack({ personIds: [ann, ann2], fingerprints: 'mine' });
  const mean = built.pack.vectors.find(v => v.kind === 'mean').vector;
  assert.ok(dot(mean, ID[2]) > 0.9);
  for (const i of [3, 4, 5]) assert.ok(Math.abs(dot(mean, ID[i])) < 0.3);
  // The hidden group's own vector did not go into it: unhiding changes the mean.
  sql().prepare('UPDATE face_groups SET hidden = 0 WHERE cluster_id = ? AND hidden = 1').run(ann);
  const after = exporter.buildPack({ personIds: [ann, ann2], fingerprints: 'mine' }).pack.vectors.find(v => v.kind === 'mean').vector;
  assert.ok(dot(after, mean) < 0.99999);
});

test('sender: people order is by name and sub-mean order varies; the same set of vectors every time', () => {
  wipe();
  const z = person('Zoe'), a = person('Abe');
  const looks = [like(ID[6], 0.6, seed++), like(ID[6], 0.6, seed++), like(ID[6], 0.6, seed++)];
  for (let f = 0; f < 18; f++) addFace(like(looks[f % 3], 0.9, seed++), { cluster: z });
  for (let f = 0; f < 3; f++) addFace(like(ID[7], 0.9, seed++), { cluster: a });
  const orders = new Set();
  let first = null;
  for (let i = 0; i < 30; i++) {
    const { pack: p } = exporter.buildPack({ personIds: [z, a], fingerprints: 'mine' });
    assert.deepStrictEqual(p.people.map(r => r.name), ['Abe', 'Zoe']);
    const subs = p.vectors.filter(v => v.person === 1 && v.kind === 'sub-mean').map(v => Array.from(v.vector.slice(0, 4)).join());
    assert.ok(subs.length >= 2, 'set-up: Zoe needs sub-means');
    const sorted = [...subs].sort().join('|');
    if (first == null) first = sorted;
    assert.strictEqual(sorted, first);
    orders.add(subs.join('|'));
  }
  assert.ok(orders.size > 1, 'sub-means always came in one order');
});

test('sender: a receiver never passes on imported refs; own faces only, and only under the 3-files rule', async () => {
  wipe();
  applyChecked(pack([['Only', [{ vector: ID[8] }]], ['Mix', [{ vector: ID[9] }]], ['Few', [{ vector: ID[10] }]]]), {});
  const only = idOf('Only'), mix = idOf('Mix'), few = idOf('Few');
  for (let f = 0; f < 4; f++) addFace(like(ID[11], 0.85, seed++), { cluster: mix });   // own faces of someone else entirely
  for (let f = 0; f < 2; f++) addFace(like(ID[10], 0.85, seed++), { cluster: few });
  const withRefs = exporter.buildPack({ personIds: [only, mix, few], fingerprints: 'mine' });
  const index = (n) => withRefs.pack.people.findIndex(p => p.name === n);
  assert.ok(!withRefs.pack.vectors.some(v => v.person === index('Only')), 'a refs-only person was exported');
  assert.ok(!withRefs.pack.vectors.some(v => v.person === index('Few')), 'refs plus 2 own files was exported');
  const mixMean = withRefs.pack.vectors.find(v => v.person === index('Mix') && v.kind === 'mean').vector;
  assert.ok(dot(mixMean, ID[9]) < 0.3, 'the imported ref leaked into the exported mean');
  // Byte for byte what the own faces give without any refs.
  sql().prepare('DELETE FROM face_pack_refs').run();
  const without = exporter.buildPack({ personIds: [mix], fingerprints: 'mine' }).pack.vectors.find(v => v.kind === 'mean').vector;
  assert.deepStrictEqual(Array.from(mixMean), Array.from(without));
});
