/**
 * People packs: adding a pack starts no background work, and "Check
 * fingerprints" is the user's own step (lib/peoplepack/fp-check.js).
 *
 *   - apply, Take out and Remove all imported fingerprints run no slice of
 *     the hub check, never tell the sorting job, and never start the names
 *     pass (counters and spies, not time);
 *   - with fingerprints waiting, the sorting job's results, the "Same
 *     person?" questions and "Might also be" are exactly those of the same
 *     library without the pack;
 *   - the check makes them take part or sets them aside, then questions
 *     come; pause and carry on; cancel and start again; a "restart" leaves
 *     them waiting with nothing running; a lock stops it; refusals;
 *   - it and the names pass step aside while the Stage (or anything) plays
 *     (lib/playback-activity.js, the signal AI scan's Auto mode waits on);
 *   - the names pass starts only on its listed triggers.
 *
 * Same set-up as peoplepack-security.test.js: the real faces service on the
 * stub engine, synthetic 512-number faces written into the tables.
 */

require('./helpers/no-real-lm');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-ppfpc-'));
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
const importer = require('../lib/peoplepack/import');
// Questions only ("Name sure matches" off): the mode these tests were written for.
// test/peoplepack-namesure.test.js covers the setting on (its default).
const applyQ = (p, c = {}, o) => importer.apply(p, { nameSureMatches: false, ...c }, o);
const hub = require('../lib/peoplepack/hub-check');
const fpCheck = require('../lib/peoplepack/fp-check');
const nameMatch = require('../lib/faces/name-match');
const playback = require('../lib/playback-activity');
const hold = require('../lib/playback-hold');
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
const ID = Array.from({ length: 40 }, (_, i) => randomUnit(7000 + i));
let seed = 1;

let mediaN = 0;
function addMedia(name = null) {
  mediaN++;
  const fn = name || `m${mediaN}.jpg`;
  return Number(sql().prepare('INSERT INTO media (filepath, filename, media_type, faces_model) VALUES (?, ?, ?, ?)')
    .run(path.join(tmp, `d${mediaN}`, fn), fn, 'image', 'stub-ir50').lastInsertRowid);
}
function addFace(vec, { media = addMedia(), cluster = null } = {}) {
  const g = Number(sql().prepare(`INSERT INTO face_groups (media_id, best_bbox, det_score, model, cluster_id, created_at)
    VALUES (?, '[0.1,0.1,0.2,0.2]', 0.9, 'stub-ir50', ?, ?)`).run(media, cluster, T).lastInsertRowid);
  sql().prepare('INSERT INTO face_vectors (group_id, media_id, embedding) VALUES (?, ?, ?)').run(g, media, store.encodeEmbedding(vec));
  return g;
}
function person(name) {
  return Number(sql().prepare('INSERT INTO face_people (name, name_key, created_at, updated_at) VALUES (?, ?, ?, ?)')
    .run(name, name == null ? null : name.trim().toLowerCase(), T, T).lastInsertRowid);
}
const rec = (name) => ({ name, aliases: [], urls: [], description: null, born: null, yearStart: null, yearEnd: null });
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
const pending = () => one("SELECT COUNT(*) AS n FROM face_pack_refs WHERE set_aside = 'pending'").n;
async function sort() { store.bumpPeople(); await svc.sortPeopleNow(); }
const turns = async (n = 20) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)); };
const until = async (fn, n = 2000) => { for (let i = 0; i < n && !fn(); i++) await new Promise(r => setTimeout(r, 2)); return fn(); };

function wipe() {
  for (const t of ['face_groups', 'face_vectors', 'face_people', 'face_person_suggestions', 'face_pair_decisions', 'face_person_rejects',
    'face_pack_refs', 'people_packs', 'people_pack_changes', 'media', 'studios', 'studio_people']) sql().prepare(`DELETE FROM ${t}`).run();
  sql().prepare("DELETE FROM face_meta WHERE key IN ('pack_rescore', 'model_switch')").run();
  store.bumpPeople();
  candidates.reset();
  nameMatch.reset();
  playback._reset();
}

/**
 * Counters on every way into the background work: each entry of the hub
 * check, the sorting job being told (packRefsChanged, schedule) and the
 * names pass (start).
 */
function spies() {
  const n = { hub: 0, told: 0, scheduled: 0, names: 0 };
  const undo = [];
  const wrap = (obj, key, count) => {
    const orig = obj[key];
    obj[key] = function (...a) { n[count]++; return orig.apply(this, a); };
    undo.push(() => { obj[key] = orig; });
  };
  for (const k of ['checkPending', 'checkPackSync', 'checkPack', 'untilDoneSteps']) wrap(hub, k, 'hub');
  wrap(svc, 'packRefsChanged', 'told');
  wrap(svc._sorter, 'schedule', 'scheduled');
  wrap(nameMatch, 'start', 'names');
  return { n, restore: () => undo.forEach(f => f()) };
}

test.before(() => {
  db.init();
  svc.updateSettings({ enabled: true });
  hold._setForTest({ pollMs: 2, settleMs: 0 });
  fpCheck._setLockedForTest(() => false);
  nameMatch._setForTest({ locked: () => false });
});
test.after(() => {
  svc._sorter.cancel();
  hold._resetForTest();
  try { db.close(); } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
});

/* ── Adding, taking out, removing: no background work ─────────────────── */

test('apply, Take out and Remove all start nothing: no hub slice, the sorting job is not told, no names pass', async () => {
  wipe();
  const named = person('Lia');
  addFace(like(ID[0], 0.95, seed++), { cluster: named });
  addFace(like(ID[1], 0.95, seed++));
  await sort();
  await svc._sorter.settled?.();
  const s = spies();
  try {
    const r = applyQ(pack([['Lia', [{ vector: ID[0] }]], ['Max', [{ vector: ID[1] }]]]), {});
    assert.strictEqual(r.counts.fingerprints, 2);
    assert.strictEqual(r.counts.fingerprintsWaiting, 2);
    assert.ok(!('setAside' in r.counts) && !('fingerprintsChecking' in r.counts), 'apply speaks of a check that never ran');
    await turns();
    assert.deepStrictEqual(s.n, { hub: 0, told: 0, scheduled: 0, names: 0 });
    assert.strictEqual(pending(), 2);
    assert.strictEqual(fpCheck.status().running, false);
    assert.strictEqual(nameMatch.status().running, false);
    // Reading the status (the Settings card, the Faces pill) starts nothing either.
    assert.strictEqual(fpCheck.status().waiting, 2);
    importer.fingerprintsSummary();
    importer.listPacks();
    const second = applyQ(pack([['Noa', [{ vector: ID[2] }]]], 'Second'), {});
    importer.removePack(r.packId);
    importer.removeAllFingerprints();
    await turns();
    assert.deepStrictEqual(s.n, { hub: 0, told: 0, scheduled: 0, names: 0 });
    assert.ok(second.packId);
  } finally { s.restore(); }
});

test('Take out of checked fingerprints: they stop at once, their questions go, nothing scans, and the next run of the job scores again', async () => {
  wipe();
  const lia = person('Lia');
  addFace(like(ID[3], 0.95, seed++), { cluster: lia });
  const g = addFace(like(ID[4], 0.99, seed++));   // like the pack's fingerprint for Lia, not like Lia's own face
  await sort();
  const u = clusterOf(g);
  assert.ok(!pairOf(u, lia), 'set-up: Lia\'s own face asks nothing');
  const r = applyQ(pack([['Lia', [{ vector: ID[4] }]]]), { people: { 0: { action: 'link', id: lia } } });
  fpCheck.checkNow({ packId: r.packId });
  await svc.sortPeopleNow();
  assert.ok(pairOf(u, lia), 'set-up: the fingerprint makes the question');
  assert.ok(candidates.ranked(lia).some(c => c.personId === u), 'set-up: Might also be offers it');
  const s = spies();
  try {
    importer.removePack(r.packId);
    assert.deepStrictEqual(s.n, { hub: 0, told: 0, scheduled: 0, names: 0 });
    assert.ok(!pairOf(u, lia), 'a question only the fingerprint made outlived Take out');
    assert.ok(!candidates.ranked(lia).some(c => c.personId === u), 'Might also be still used the fingerprint');
    assert.deepStrictEqual(packRefs.rescoreMark(sql()).ids, [lia]);
  } finally { s.restore(); }
  await svc.sortPeopleNow();   // whenever it runs next
  assert.ok(!pairOf(u, lia));
  assert.strictEqual(packRefs.rescoreMark(sql()), null);
});

/**
 * The verifier's Eve: an own-face question of Eve's, re-scored higher once
 * her pack fingerprint took part, plus a question only the fingerprint made,
 * an answered pair and someone else's question.
 */
async function eveScene() {
  wipe();
  const eve = person('Eve');
  const own = [like(ID[30], 0.95, seed++), like(ID[30], 0.95, seed++)];
  for (const v of own) addFace(v, { cluster: eve });
  const u = person(null);
  const uVec = like(ID[30], 0.45, seed++);   // near Eve's own faces: above the suggest bar, below joining
  const uG = addFace(uVec, { cluster: u });
  const w = person(null);
  addFace(like(ID[31], 0.95, seed++), { cluster: w });   // like the fingerprint only
  const x = person(null);
  addFace(like(ID[34], 0.95, seed++), { cluster: x });
  const y = person(null), z = person(null);
  addFace(like(ID[32], 0.95, seed++), { cluster: y });
  addFace(like(ID[32], 0.9, seed++), { cluster: z });
  await sort();   // the library settled before the pack (nothing in flight later)
  const r = applyQ(pack([['Eve', [{ vector: ID[31] }]]]), { people: { 0: { action: 'link', id: eve } } });
  fpCheck.checkNow({ packId: r.packId });
  await svc._sorter.settled();
  await svc.sortPeopleNow();
  assert.strictEqual(one("SELECT COUNT(*) AS n FROM face_groups WHERE cluster_id = ?", eve).n, 2, "set-up: a face joined Eve");
  assert.strictEqual(clusterOf(uG), u, 'set-up: a face moved');
  assert.strictEqual(one('SELECT set_aside FROM face_pack_refs WHERE person_id = ?', eve).set_aside, null, 'set-up: the fingerprint takes part');
  const pair = (a, b, s) => sql().prepare('INSERT OR REPLACE INTO face_person_suggestions (a, b, score) VALUES (?, ?, ?)').run(Math.min(a, b), Math.max(a, b), s);
  sql().prepare("DELETE FROM face_person_suggestions").run();
  pair(eve, u, 0.799);   // re-scored with the fingerprint
  pair(eve, w, 0.7);     // only the fingerprint makes this one
  pair(y, z, 0.8);       // nobody's pack
  sql().prepare("INSERT INTO face_pair_decisions (a, b, decision, created_at) VALUES (?, ?, 'different', ?)").run(Math.min(eve, x), Math.max(eve, x), T);
  const ownScore = Math.round(dot(meanUnit(own), uVec) * 10000) / 10000;
  assert.ok(ownScore >= TH_SUGGEST && ownScore < 0.5, `set-up: own-face score ${ownScore}`);
  return { eve, u, w, x, y, z, packId: r.packId, ownScore };
}
const TH_SUGGEST = require('../lib/faces/thresholds').peopleThresholds('stub-ir50').suggest;

for (const how of ['Take out', 'Remove all imported fingerprints']) {
  test(`${how}: the person's own-face questions stay with the own-face score, the fingerprint's go, answers stay; no scan`, async () => {
    const s0 = await eveScene();
    const s = spies();
    try {
      if (how === 'Take out') importer.removePack(s0.packId); else importer.removeAllFingerprints();
      await turns();
      assert.deepStrictEqual(s.n, { hub: 0, told: 0, scheduled: 0, names: 0 }, 'something started');
    } finally { s.restore(); }
    const kept = pairOf(s0.eve, s0.u);
    assert.ok(kept, 'Eve\'s own-face question went');
    assert.ok(Math.abs(kept.score - s0.ownScore) <= 0.001, `score ${kept.score}, own faces say ${s0.ownScore}`);
    assert.ok(!pairOf(s0.eve, s0.w), 'a question only the fingerprint made outlived it');
    assert.strictEqual(pairOf(s0.y, s0.z).score, 0.8, 'someone else\'s question was touched');
    assert.ok(one('SELECT 1 FROM face_pair_decisions WHERE a = ? AND b = ?', Math.min(s0.eve, s0.x), Math.max(s0.eve, s0.x)), 'an answer went');
    assert.deepStrictEqual(packRefs.rescoreMark(sql()).ids, [s0.eve], 'the sorting job still settles the margin on its next run');
    // Whenever the sorting job next runs, it ends where a full re-score would: the fingerprint's question stays gone.
    await svc.sortPeopleNow();
    assert.ok(!pairOf(s0.eve, s0.w));
    assert.strictEqual(packRefs.rescoreMark(sql()), null);
  });
}

test('Take out past the bounds: the rows left are kept as they are and stay marked', async () => {
  const s0 = await eveScene();
  importer._setRejudgeCapsForTest({ vectors: 1 });   // Eve's faces are over the budget
  try { importer.removePack(s0.packId); } finally { importer._setRejudgeCapsForTest(); }
  assert.strictEqual(pairOf(s0.eve, s0.u).score, 0.799, 'kept as it was');
  assert.ok(pairOf(s0.eve, s0.w), 'kept: the sorting job decides');
  assert.deepStrictEqual(packRefs.rescoreMark(sql()).ids, [s0.eve]);
  const s1 = await eveScene();
  importer._setRejudgeCapsForTest({ pairs: 1 });
  try { importer.removePack(s1.packId); } finally { importer._setRejudgeCapsForTest(); }
  // One of Eve's two rows judged (the fingerprint-only one would go), the other kept exactly as it was.
  const rows = all('SELECT * FROM face_person_suggestions WHERE a = ? OR b = ?', s1.eve, s1.eve);
  assert.ok(rows.some(r => r.score === 0.799 || r.score === 0.7), JSON.stringify(rows));
  assert.ok(rows.length >= 1 && rows.length <= 2);
  assert.deepStrictEqual(packRefs.rescoreMark(sql()).ids, [s1.eve]);
});

test('Take out: a person left with no faces and no fingerprints loses every open question, as before', () => {
  wipe();
  const ann = person('Ann');   // no faces of her own
  const u = person(null);
  addFace(like(ID[33], 0.95, seed++), { cluster: u });
  const r = applyQ(pack([['Ann', [{ vector: ID[33] }]]]), { people: { 0: { action: 'link', id: ann } } });
  fpCheck.checkNow({ packId: r.packId });
  sql().prepare('INSERT INTO face_person_suggestions (a, b, score) VALUES (?, ?, 0.9)').run(Math.min(ann, u), Math.max(ann, u));
  importer.removePack(r.packId);
  assert.ok(!pairOf(ann, u));
});

/* ── Waiting fingerprints change nothing ─────────────────────────────── */

test('with fingerprints waiting, sorting, questions and Might also be are exactly those of the library without the pack', async () => {
  // The same library twice from the same seeds, once with a pack added halfway (waiting), compared by name and order.
  const people = require('../lib/faces/people');
  async function scenario(withPack) {
    wipe();
    let k = 0;
    const s = () => 990000 + k++;
    const ana = person('Ana');
    addFace(like(ID[5], 0.95, s()), { cluster: ana });
    for (let i = 0; i < 12; i++) addFace(like(ID[6 + (i % 4)], 0.95, s()));
    addFace(like(ID[5], 0.9, s()));
    for (let i = 0; i < 3; i++) addFace(like(ID[5], 0.405, s()));   // near Ana, not near enough to join: a question
    await sort();
    if (withPack) {
      // Fingerprints right on the library's faces: one linked to Ana, three new people.
      const r = applyQ(pack([['Ana', [{ vector: ID[6] }]], ['Ben', [{ vector: ID[7] }]], ['Cas', [{ vector: ID[8] }]],
        ['Dot', [{ vector: ID[9] }]]]), { people: { 0: { action: 'link', id: ana } } });
      assert.strictEqual(r.counts.fingerprintsWaiting, 4);
    }
    for (let i = 0; i < 4; i++) addFace(like(ID[6 + i], 0.97, s()));   // new faces arrive meanwhile
    await sort();
    candidates.reset();
    const label = new Map();
    const lab = (id) => {
      if (id == null) return null;
      const row = one('SELECT name FROM face_people WHERE id = ?', id);
      if (row && row.name) return row.name;
      if (!label.has(id)) label.set(id, `u${label.size}`);
      return label.get(id);
    };
    const groups = all('SELECT cluster_id FROM face_groups ORDER BY id').map(r => lab(r.cluster_id));
    return {
      groups,
      pairs: all('SELECT a, b, score FROM face_person_suggestions').map(p => [lab(p.a), lab(p.b), p.score].sort().join()).sort(),
      review: people.review(50).pairs.map(p => [lab(p.a.id), lab(p.b.id)].sort().join()).sort(),
      might: all('SELECT id, name FROM face_people WHERE name IS NOT NULL ORDER BY name').map(p => [p.name, candidates.ranked(p.id).map(c => lab(c.personId))]),
    };
  }
  const without = await scenario(false);
  const withPack = await scenario(true);
  assert.ok(without.pairs.length > 0 || without.might.some(([, l]) => l.length), 'set-up: the library asks nothing at all');
  assert.deepStrictEqual(withPack.groups, without.groups, 'a face was sorted differently');
  assert.deepStrictEqual(withPack.pairs, without.pairs, 'the questions differ');
  assert.deepStrictEqual(withPack.review, without.review);
  // The pack's people are there by name, with nothing offered.
  assert.deepStrictEqual(withPack.might.filter(([n]) => ['Ben', 'Cas', 'Dot'].includes(n)), [['Ben', []], ['Cas', []], ['Dot', []]]);
  assert.deepStrictEqual(withPack.might.filter(([n]) => !['Ben', 'Cas', 'Dot'].includes(n)), without.might);
  // And once checked, the fingerprints do make questions.
  fpCheck.checkNow();
  await svc._sorter.settled();
  await svc.sortPeopleNow();
  assert.ok(one("SELECT 1 FROM face_person_suggestions s JOIN face_people p ON p.id IN (s.a, s.b) WHERE p.name IN ('Ben', 'Cas', 'Dot')"),
    'set-up: checked fingerprints raise no question');
});

/* ── The explicit step ───────────────────────────────────────────────── */

test('Check fingerprints: takes part or set aside, then the sorting job makes the questions', async () => {
  wipe();
  const named = [0, 1, 2, 3, 4].map(i => { const p = person(`N${i}`); addFace(like(ID[10 + i], 0.95, seed++), { cluster: p }); return p; });
  const hubVec = meanUnit([0, 1, 2, 3, 4].map(i => ID[10 + i]));
  const g = addFace(like(ID[20], 0.99, seed++));
  await sort();
  const u = clusterOf(g);
  applyQ(pack([['Hub', [{ vector: hubVec }]], ['Zed', [{ vector: ID[20] }]]]), {});
  assert.ok(named.length === 5);
  await sort();
  assert.ok(!pairOf(u, idOf('Zed')), 'a question before the check');
  const s = spies();
  let st;
  try {
    st = fpCheck.start();
    assert.strictEqual(st.running, true);
    assert.strictEqual(st.total, 2);
    await fpCheck.settled();
    assert.ok(s.n.told >= 1, 'the sorting job was not told after the check');
  } finally { s.restore(); }
  st = fpCheck.status();
  assert.strictEqual(st.running, false);
  assert.strictEqual(st.waiting, 0);
  assert.strictEqual(st.last.finished, true);
  assert.deepStrictEqual(st.last.setAside, { people: 1, fingerprints: 1 });
  assert.strictEqual(st.last.activated, 1);
  assert.deepStrictEqual(st.setAside, { people: 1, fingerprints: 1 });
  assert.strictEqual(one('SELECT set_aside FROM face_pack_refs WHERE person_id = ?', idOf('Hub')).set_aside, 'hub');
  assert.ok(packRefs.rescoreMark(sql()).ids.includes(idOf('Zed')));
  await svc._sorter.settled();
  await svc.sortPeopleNow();
  assert.ok(pairOf(u, idOf('Zed')), 'no question after the check');
  assert.notStrictEqual(clusterOf(g), idOf('Zed'), 'a fingerprint joined a face by itself');
  assert.strictEqual(fpCheck.status().questions, 1);
  // Nothing waits now: refused, in plain words.
  assert.throws(() => fpCheck.start(), (e) => e.status === 409 && e.code === 'NOTHING_WAITING' && e.message === fpCheck.MESSAGES.NOTHING_WAITING);
});

/** A library and a pack big enough for many slices of 1 ms. */
function bigPack(n = 60) {
  sql().transaction(() => {
    for (let k = 0; k < 300; k++) { const pid = person(k < 30 ? `Lib${k}` : null); for (let f = 0; f < 2; f++) addFace(randomUnit(800000 + k * 2 + f), { cluster: pid }); }
  })();
  return applyQ(pack(Array.from({ length: n }, (_, i) => [`Pk${i}`, [{ vector: randomUnit(900000 + i) }]]), 'Big'), {});
}

test('pause and carry on, cancel and start again: what is decided stays, the rest waits', async () => {
  wipe();
  bigPack(60);
  hub._setSliceMsForTest(0);   // a slice per group: many slices
  fpCheck._setBudgetForTest(1);   // one person per pass: verdicts come one by one
  try {
    let st = fpCheck.start();
    fpCheck.pause();
    await turns(30);
    st = fpCheck.status();
    assert.deepStrictEqual([st.running, st.paused, st.done], [true, 'you', 0]);
    assert.strictEqual(st.message, fpCheck.MESSAGES.USER_PAUSED);
    assert.strictEqual(st.canStart, true);
    assert.strictEqual(pending(), 60, 'a paused check went on');
    st = fpCheck.start();   // carry on
    assert.strictEqual(st.paused, null);
    await until(() => fpCheck.status().done > 0);
    fpCheck.cancel();
    await fpCheck.settled();
    st = fpCheck.status();
    assert.strictEqual(st.running, false);
    assert.strictEqual(st.last.finished, false);
    assert.strictEqual(st.last.stopped, 'canceled');
    const left = pending();
    assert.ok(left < 60 && left > 0, `${left} left after cancel`);
    // Resumable: the state is the data.
    st = fpCheck.start();
    assert.strictEqual(st.total, left);
    await fpCheck.settled();
    assert.strictEqual(pending(), 0);
    assert.strictEqual(fpCheck.status().last.finished, true);
  } finally { hub._setSliceMsForTest(null); fpCheck._setBudgetForTest(null); }
});

test('a restart leaves the fingerprints waiting and nothing running; it never starts by itself', async () => {
  wipe();
  addFace(like(ID[21], 0.95, seed++), { cluster: person('Ray') });
  applyQ(pack([['Ray', [{ vector: ID[21] }]]]), {});
  // "Restart": the module and the service anew, nothing in memory.
  const old = svc;
  const key = require.resolve('../lib/peoplepack/fp-check');
  const saved = require.cache[key];
  delete require.cache[key];
  const fresh = require('../lib/peoplepack/fp-check');
  require.cache[key] = saved;   // the other tests (and the lock hook) keep the first one
  svc = faces.setInstance(makeService());
  try {
    await svc.sortPeopleNow();
    await turns();
    const st = fresh.status();
    assert.deepStrictEqual([st.running, st.waiting, st.last], [false, 1, null]);
    assert.strictEqual(pending(), 1);
  } finally { old._sorter.cancel(); }
});

test('locking the vault stops the check at once; what is left waits', async () => {
  wipe();
  bigPack(40);
  hub._setSliceMsForTest(0);
  fpCheck._setBudgetForTest(1);
  try {
    fpCheck.start();
    await until(() => fpCheck.status().done > 0);
    svc.onVaultLocked();
    await fpCheck.settled();
    const st = fpCheck.status();
    assert.strictEqual(st.running, false);
    assert.strictEqual(st.last.stopped, 'locked');
    assert.ok(pending() > 0, 'the check finished through a lock');
    // While paused, too.
    svc.onVaultUnlocked();
    fpCheck.start();
    fpCheck.pause();
    await turns();
    svc.onVaultLocked();
    await fpCheck.settled();
    assert.strictEqual(fpCheck.status().last.stopped, 'locked');
  } finally {
    hub._setSliceMsForTest(null);
    fpCheck._setBudgetForTest(null);
    svc.onVaultUnlocked();
  }
});

test('face search switched off part way stops the check between slices, says why in the start refusal words; the rest waits', async () => {
  wipe();
  bigPack(40);
  hub._setSliceMsForTest(0);
  fpCheck._setBudgetForTest(1);
  const real = packRefs.faceState();
  let off = false;
  packRefs._setFaceStateForTest(() => ({ ...real, on: !off }));
  try {
    fpCheck.start();
    await until(() => fpCheck.status().done > 0);
    off = true;
    await fpCheck.settled();
    const st = fpCheck.status();
    assert.strictEqual(st.running, false);
    assert.strictEqual(st.last.stopped, 'faces-off');
    assert.strictEqual(st.message, fpCheck.MESSAGES.FACES_OFF);
    assert.strictEqual(st.refusal.code, 'FACES_OFF');
    const left = pending();
    assert.ok(left > 0 && left < 40, `${left} left`);
    await turns(30);
    assert.strictEqual(pending(), left, 'it went on after face search went off');
    // Back on: no sentence about face search, and starting again takes what is left.
    off = false;
    assert.strictEqual(fpCheck.status().message, null);
    assert.strictEqual(fpCheck.start().total, left);
    await fpCheck.settled();
    assert.strictEqual(pending(), 0);
  } finally {
    packRefs._setFaceStateForTest(null);
    hub._setSliceMsForTest(null);
    fpCheck._setBudgetForTest(null);
  }
});

test('refused in plain words when it cannot do anything', async () => {
  wipe();
  const refused = (code) => assert.throws(() => fpCheck.start(), (e) => e.status === 409 && e.code === code && /\.$/.test(e.message) && !/[—–]/.test(e.message));
  refused('NOTHING_WAITING');
  applyQ(pack([['Ola', [{ model: IR101, vector: ID[22] }]]]), {});
  refused('OTHER_MODEL');
  assert.match(fpCheck.refusal().message, /^The waiting fingerprints are for the Best face model, and your library uses Standard\./);
  applyQ(pack([['Pip', [{ vector: ID[23] }]]], 'Two'), {});
  packRefs._setFaceStateForTest(() => ({ on: false, model: 'stub-ir50' }));
  try { refused('FACES_OFF'); } finally { packRefs._setFaceStateForTest(null); }
  packRefs._setFaceStateForTest(() => ({ on: true, model: null }));
  try { refused('NO_MODEL'); } finally { packRefs._setFaceStateForTest(null); }
  packRefs._setFaceStateForTest(() => ({ on: true, model: 'sface-2021dec' }));
  try { refused('OLD_MODEL'); } finally { packRefs._setFaceStateForTest(null); }
  sql().prepare("INSERT INTO face_meta (key, value) VALUES ('model_switch', '{}')").run();
  try { refused('SWITCHING'); } finally { sql().prepare("DELETE FROM face_meta WHERE key = 'model_switch'").run(); }
  assert.strictEqual(fpCheck.status().canStart, true);
  assert.strictEqual(fpCheck.status().refusal, null);
  fpCheck.start();
  await fpCheck.settled();
  // The other model's fingerprint keeps waiting.
  assert.deepStrictEqual([fpCheck.status().waiting, fpCheck.status().waitingHere], [1, 0]);
  assert.strictEqual(fpCheck.refusal().code, 'OTHER_MODEL');
});

/* ── Polite while the Stage plays ────────────────────────────────────── */

test('the check steps aside while the Stage plays, says so, and carries on after', async () => {
  wipe();
  bigPack(20);
  playback.report('stage', 'playing', { stale: false });
  try {
    fpCheck.start();
    await turns(30);
    let st = fpCheck.status();
    assert.deepStrictEqual([st.running, st.paused, st.done], [true, 'stage', 0]);
    assert.strictEqual(st.message, 'Paused while the Stage is playing. It carries on by itself when the Stage stops.');
    assert.strictEqual(pending(), 20);
    // Something else playing: the other sentence.
    playback.report('stage', 'idle');
    playback.report('tab:a', 'playing');
    await until(() => fpCheck.status().paused === 'playing');
    assert.strictEqual(fpCheck.status().message, 'Paused while something is playing. It carries on by itself when playback stops.');
    playback.report('tab:a', 'idle');
    await fpCheck.settled();
    st = fpCheck.status();
    assert.strictEqual(st.last.finished, true);
    assert.strictEqual(pending(), 0);
  } finally { playback._reset(); }
});

/* ── The names pass: only when asked ─────────────────────────────────── */

test('the names pass starts only from the Names waiting list or Look again, steps aside for the Stage, and never restarts by itself', async () => {
  wipe();
  addMedia('Ivy Lane clip.mp4');
  addMedia('other.mp4');
  const s = spies();
  try {
    applyQ(pack([['Ivy Lane', []]]), {});
    await turns();
    assert.strictEqual(nameMatch.status().running, false);
    // The pill's count and a person page read; they do not start it.
    svc.waitingNames({ limit: 0 });
    svc.personNameMatches(idOf('Ivy Lane'));
    await turns();
    assert.strictEqual(s.n.names, 0);
    assert.deepStrictEqual([nameMatch.status().running, nameMatch.status().ready], [false, false]);
  } finally { s.restore(); }
  // The dialog lists the names: it starts.
  let st = svc.waitingNames({ limit: 30 }).match;
  assert.strictEqual(st.running, true);
  await nameMatch.settled();
  assert.strictEqual(svc.waitingNames({ limit: 30 }).people[0].named.count, 1);
  // Names change in the background (another pack): stale, shown as it is, not run again.
  applyQ(pack([['Oak Reed', []]], 'Two'), {});
  st = svc.waitingNames({ limit: 0 }).match;
  assert.deepStrictEqual([st.running, st.stale], [false, true]);
  await turns();
  assert.strictEqual(nameMatch.status().running, false);
  // A file added within 30 s of the last pass: the guard holds even when the list opens.
  nameMatch.start({ force: true });
  await nameMatch.settled();
  addMedia('Oak Reed again.mp4');
  st = svc.waitingNames({ limit: 30 }).match;
  assert.deepStrictEqual([st.running, st.stale], [false, true]);
  // Look again: always, and it steps aside while the Stage plays.
  playback.report('stage', 'playing', { stale: false });
  try {
    st = svc.nameMatchRun();
    assert.strictEqual(st.running, true);
    await until(() => nameMatch.status().paused === 'stage');
    assert.strictEqual(nameMatch.status().message, 'Paused while the Stage is playing. It carries on by itself when the Stage stops.');
    assert.strictEqual(nameMatch.status().running, true);
  } finally { playback._reset(); }
  await nameMatch.settled();
  st = nameMatch.status();
  assert.deepStrictEqual([st.running, st.stale, st.paused], [false, false, null]);
});
