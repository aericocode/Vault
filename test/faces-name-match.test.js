/**
 * Names in file and folder names (lib/faces/name-match.js) and "Names waiting
 * for a face": the matching rule, the too-common rule, "Could be" thresholds,
 * that nothing is named or merged without "This is them", cache staleness
 * (rename, new other name, pack import, new file), slices that yield, the
 * vault lock, removing an empty name, and the /api/faces/names/* routes
 * (shapes, lock gate, CSRF) over HTTP against the real Express app.
 */

require('./helpers/no-real-lm');   // never the user's own LM Studio
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-namematch-'));
process.env.VAULT_DB = path.join(tmp, 'library.db');
process.env.VAULT_SETTINGS_FILE = path.join(tmp, 'settings.json');
process.env.VAULT_THUMBS = path.join(tmp, 'thumbs');
process.env.VAULT_TEMP = path.join(tmp, 'temp');
process.env.VAULT_SECURE_ASSETS = path.join(tmp, 'secure_assets.db');
process.env.VAULT_OFFLINE = '1';
delete process.env.VAULT_DB_PASSWORD;

const db = require('../lib/database');
const faces = require('../lib/faces/service');
const store = require('../lib/faces/store');
const nm = require('../lib/faces/name-match');
const vault = require('../lib/vault');
const importer = require('../lib/peoplepack/import');
const schema = require('../lib/peoplepack/schema');
const { app } = require('../server/index');
const { createFakes } = require('./helpers/faces-fakes');

const fk = createFakes();
const svc = faces.setInstance(faces.createService({
  modelStore: fk.modelStore, engineFactory: fk.engineFactory, analyze: fk.analyze, frames: fk.frames, tmpDir: tmp,
}));

const sql = () => db.get();
const T = '2026-01-02T03:04:05.000Z';
const MODEL = 'm1';
let srv, base;

function person(name, f = {}) {
  return Number(sql().prepare(`INSERT INTO face_people (name, name_key, aliases, hidden, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(name, name == null ? null : name.trim().toLowerCase(), f.aliases ?? null, f.hidden ? 1 : 0, T, T).lastInsertRowid);
}
function media(fp, f = {}) {
  return Number(sql().prepare(`INSERT INTO media (filepath, filename, media_type, user_trashed, missing_since, faces_model)
    VALUES (?, ?, ?, ?, ?, ?)`).run(fp, path.basename(fp), f.type || 'video', f.trashed ? 1 : 0, f.missing ?? null, MODEL).lastInsertRowid);
}
function face(mediaId, personId, f = {}) {
  return Number(sql().prepare(`INSERT INTO face_groups (media_id, appearances, best_bbox, det_score, model, hidden, cluster_id, created_at)
    VALUES (?, 1, '[0,0,10,10]', 0.99, ?, ?, ?, ?)`).run(mediaId, MODEL, f.hidden ? 1 : 0, personId, T).lastInsertRowid);
}
function clear() {
  for (const t of ['face_people', 'face_groups', 'media', 'studios', 'studio_people', 'people_packs', 'people_pack_changes',
    'face_pack_refs', 'face_pair_decisions', 'face_person_suggestions']) sql().prepare(`DELETE FROM ${t}`).run();
  store.bumpPeople();
  require('../lib/faces/people').resetCaches();
  nm.reset();
}
async function fresh() { nm.start({ force: true }); await nm.settled(); }

async function call(method, p, bodyIn, headers = {}) {
  const init = { method, headers: { ...headers } };
  if (bodyIn !== undefined) { init.body = JSON.stringify(bodyIn); init.headers['Content-Type'] = 'application/json'; }
  const r = await fetch(base + p, init);
  const text = await r.text();
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: r.status, body: parsed };
}
const get = (p) => call('GET', p);
const post = (p, b) => call('POST', p, b === undefined ? {} : b);

test.before(async () => {
  db.init();
  srv = app.listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  base = `http://127.0.0.1:${srv.address().port}`;
});
test.after(() => { srv.close(); db.close(); try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });
test.beforeEach(clear);

/* ── The rule ──────────────────────────────────────────────────────────── */

test('rule: separators, joined form, whole tokens only, diacritics, non-Latin, short names, other names, folders', () => {
  const P = [
    { id: 1, name: 'Aria Vale' },
    { id: 2, name: 'Zoë Ström' },
    { id: 3, name: 'Анна Петрова' },
    { id: 4, name: '山田 花子' },
    { id: 5, name: 'Mia' },                            // one token, 3 characters: never on its own
    { id: 6, name: 'Lexi', aliases: 'Bluebell\nAl B' },  // one token of 4; other names
    { id: 7, name: 'Li Na' },                          // joined "lina" is too short to count
  ];
  const hits = (s) => nm.namesIn(s, P).sort((a, b) => a - b);
  for (const s of ['D:/x/Aria.Vale.mp4', 'D:/x/aria_vale 2.mp4', 'D:/x/Aria-Vale.mp4', 'D:/x/[ARIA VALE] scene.mp4', 'D:/x/AriaVale.mp4', 'D:/x/ariavale_01.mp4']) {
    assert.deepStrictEqual(hits(s), [1], s);
  }
  assert.deepStrictEqual(hits('D:/Aria Vale/clip.mp4'), [1], 'a folder name counts');
  assert.deepStrictEqual(hits('D:/x/Aria Valerie.mp4'), [], 'never inside a longer word');
  assert.deepStrictEqual(hits('D:/x/Vale Aria.mp4'), [], 'tokens in order');
  assert.deepStrictEqual(hits('D:/x/Aria x Vale.mp4'), [], 'tokens next to each other');
  assert.deepStrictEqual(hits('D:/x/ariavalex.mp4'), [], 'joined form as a whole token only');
  assert.deepStrictEqual(hits('D:/x/zoe strom.mp4'), [2], 'diacritics go');
  assert.deepStrictEqual(hits('D:/x/Zoë_Ström.mp4'), [2]);
  assert.deepStrictEqual(hits('D:/x/анна.петрова.mp4'), [3], 'Cyrillic, case-folded');
  assert.deepStrictEqual(hits('D:/x/山田_花子.mp4'), [4], 'CJK as whole tokens');
  assert.deepStrictEqual(hits('D:/x/山田花子X.mp4'), [], 'not inside a longer CJK run');
  assert.deepStrictEqual(hits('D:/x/Mia.mp4'), [], 'one token under 4 characters never matches');
  assert.deepStrictEqual(hits('D:/x/lexi.mp4'), [6]);
  assert.deepStrictEqual(hits('D:/x/Lexington.mp4'), []);
  assert.deepStrictEqual(hits('D:/x/bluebell.jpg'), [6], 'an other name');
  assert.deepStrictEqual(hits('D:/x/al b.jpg'), [6], 'a two-word other name');
  assert.deepStrictEqual(hits('D:/x/Li Na.mp4'), [7]);
  assert.deepStrictEqual(hits('D:/x/Lina.mp4'), [], 'a joined form under 6 characters is not used');
  assert.deepStrictEqual(hits('D:/x/clip.lexi'), [6], 'only a media extension is taken off');
  assert.deepStrictEqual(hits('D:/x/clip.lexi.mp4'), [6]);
});

test('rule: a name stays within one folder name or the file name; only a media extension is taken off', () => {
  const P = [{ id: 1, name: 'Aria Vale' }, { id: 2, name: 'Kira', aliases: 'Moon Star' }];
  const hits = (s) => nm.namesIn(s, P).sort((a, b) => a - b);
  assert.deepStrictEqual(hits('/Aria/Vale/x.mp4'), [], 'not across folders');
  assert.deepStrictEqual(hits('D:\\Aria\\Vale\\x.mp4'), [], 'not across Windows folders');
  assert.deepStrictEqual(hits('/lib/Aria/Vale.mp4'), [], 'not from a folder into the file name');
  assert.deepStrictEqual(hits('/lib/Moon/Star x.mp4'), []);
  assert.deepStrictEqual(hits('/Aria Vale/x.mp4'), [1]);
  assert.deepStrictEqual(hits('/lib/x/Aria.Vale'), [1], 'no extension: the last word stays');
  assert.deepStrictEqual(hits('/lib/x/Aria.Vale.MKV'), [1]);
  assert.deepStrictEqual(hits('/lib/x/clip.kira'), [2], 'not a media extension: part of the name');
  assert.deepStrictEqual(hits('/lib/x/kira.mp3'), [2]);
  assert.deepStrictEqual(nm.pathTokens('/lib/x/Aria.Vale.jpeg').filter(t => t !== '\u0000'), ['lib', 'x', 'aria', 'vale']);
});

test('rule: letters that do not decompose are folded on both sides', () => {
  const pairs = [['Ørjan Lund', 'orjan lund'], ['Łucja Nowak', 'lucja nowak'], ['Đorđe Novak', 'dorde novak'], ['Gauß Weber', 'gauss weber'],
    ['Işık Kaya', 'isik kaya'], ['Æsa Holm', 'aesa holm'], ['Œlla Roux', 'oella roux'], ['Þóra Sig', 'thora sig'], ['Ðana Sig', 'dana sig']];
  for (const [name, plain] of pairs) {
    const P = [{ id: 1, name }];
    assert.deepStrictEqual(nm.namesIn(`/x/${plain}.mp4`, P), [1], name);
    assert.deepStrictEqual(nm.namesIn(`/x/${name.toUpperCase()}.mp4`, [{ id: 1, name: plain }]), [1], name + ' upper case');
  }
  assert.deepStrictEqual(nm.tokens('ØŁĐÐÆŒÞ øłđðßıæœþ'), ['oldd' + 'aeoeth', 'olddssiaeoeth']);
});

test('scan: trashed, missing and unlisted files are left out; counts, ids newest first', async () => {
  const a = person('Aria Vale');
  const m1 = media('/lib/Aria Vale/one.mp4');
  const m2 = media('/lib/x/aria.vale.two.jpg', { type: 'image' });
  media('/lib/x/aria vale trashed.mp4', { trashed: true });
  media('/lib/x/aria vale missing.mp4', { missing: 123 });
  media('/lib/x/aria vale.txt', { type: 'document' });
  media('/lib/x/someone else.mp4');
  await fresh();
  const r = nm.resultOf(a);
  assert.deepStrictEqual([r.count, r.ids, r.capped], [2, [m2, m1], false]);
  assert.strictEqual(nm.status().files, 3);
});

test('too common: a one-token name in over 5% and over 200 files is reported and skipped; names of two tokens are not', async () => {
  const one = person('Studio', { aliases: 'Aria Vale' });
  const two = person('Best Scene');
  sql().transaction(() => {
    for (let i = 0; i < 260; i++) media(`/lib/studio/best scene ${i}.mp4`);
    for (let i = 0; i < 3; i++) media(`/lib/x/aria vale ${i}.mp4`);
    for (let i = 0; i < 1000; i++) media(`/lib/other/file ${i}.mp4`);
  })();
  await fresh();
  const r1 = nm.resultOf(one);
  assert.deepStrictEqual(r1.tooCommon, ['studio']);
  assert.strictEqual(r1.count, 3, 'only the other name counts');
  assert.strictEqual(nm.resultOf(two).count, 260, 'two tokens are never too common');
});

test('too common: a name of two tokens in over half the files and over 200 is reported and skipped', async () => {
  const root = person('My Videos');
  const folder = person('Kira Moon');
  sql().transaction(() => {
    for (let i = 0; i < 300; i++) media(`/My Videos/${i < 120 ? 'Kira Moon/' : ''}clip ${i}.mp4`);
    for (let i = 0; i < 100; i++) media(`/elsewhere/file ${i}.mp4`);
  })();
  await fresh();
  assert.deepStrictEqual([nm.resultOf(root).count, nm.resultOf(root).tooCommon], [0, ['my videos']]);
  assert.deepStrictEqual(nm.resultOf(root).ids, []);
  assert.deepStrictEqual([nm.resultOf(folder).count, nm.resultOf(folder).tooCommon], [120, []], 'one folder per person is fine');
  // Over half but not over 200: still used.
  clear();
  const small = person('My Videos');
  sql().transaction(() => { for (let i = 0; i < 150; i++) media(`/My Videos/clip ${i}.mp4`); })();
  await fresh();
  assert.deepStrictEqual([nm.resultOf(small).count, nm.resultOf(small).tooCommon], [150, []]);
});

test('a small library: 200 files is the floor of too common', async () => {
  const p = person('Kira');
  sql().transaction(() => { for (let i = 0; i < 150; i++) media(`/lib/kira ${i}.mp4`); })();
  await fresh();
  assert.deepStrictEqual([nm.resultOf(p).count, nm.resultOf(p).tooCommon], [150, []]);
});

test('slices yield to the event loop (counted, no clock assertion) and a lock cancels the pass', async () => {
  person('Aria Vale');
  sql().transaction(() => { for (let i = 0; i < 3000; i++) { media(`/lib/x/f${i} aria vale.mp4`); media(`/lib/y/g${i}.mp4`); } media("/lib/y/last.mp4"); })();
  let yields = 0;
  let clock = 0;
  // Every clock read moves 1 ms: a 25 ms slice is about 12 rows here.
  nm._setForTest({ yieldFn: (fn) => { yields++; setImmediate(fn); }, now: () => (clock += 1) });
  try {
    await fresh();
    assert.ok(yields > 50, `yielded ${yields} times`);
    assert.strictEqual(nm.resultOf(sql().prepare('SELECT id FROM face_people').get().id).count, 3000);
    // Lock mid-pass: no result is kept.
    nm.reset();
    nm.start({ force: true });
    let lockedNow = false;
    nm._setForTest({ locked: () => lockedNow });
    await new Promise(r => setImmediate(r));
    assert.strictEqual(nm.status().running, true, 'still running when the vault locks');
    lockedNow = true;
    svc.onVaultLocked();
    await nm.settled();
    assert.strictEqual(nm.status().ready, false);
    assert.strictEqual(nm.status().running, false);
  } finally {
    nm._setForTest({ yieldFn: (fn) => setImmediate(fn), now: () => Date.now(), locked: () => vault.isLocked() });
  }
});

test('playing at the start: the pass reads nothing until playback stops, and status says paused', async () => {
  const playback = require('../lib/playback-activity');
  const hold = require('../lib/playback-hold');
  person('Aria Vale');
  media('/lib/x/aria vale.mp4');
  hold._setForTest({ pollMs: 2, settleMs: 0 });
  playback.report('stage', 'playing', { stale: false });
  const conn = sql();
  let reads = 0;
  // The pass's own reads: the named people, and the files (status() only reads a version number).
  conn.prepare = function (text) {
    if (/FROM face_people WHERE name IS NOT NULL|FROM media/.test(text)) reads++;
    return Object.getPrototypeOf(conn).prepare.call(conn, text);
  };
  try {
    nm.status();   // the names signature is read once here, before playback starts the count
    reads = 0;
    nm.start({ force: true });
    for (let i = 0; i < 20; i++) await new Promise(r => setTimeout(r, 2));
    assert.strictEqual(reads, 0, 'no read while the Stage plays');
    const st = nm.status();
    assert.strictEqual(st.running, true);
    assert.strictEqual(st.paused, 'stage');
    assert.match(st.message, /^Paused while the Stage is playing/);
    playback.report('stage', 'idle');
    await nm.settled();
    assert.ok(reads > 0, 'reads once playback stopped');
    delete conn.prepare;
    assert.strictEqual(nm.resultOf(sql().prepare('SELECT id FROM face_people').get().id).count, 1);
  } finally {
    delete conn.prepare;
    playback._reset();
    hold._resetForTest();
  }
});

/* ── Staleness ─────────────────────────────────────────────────────────── */

test('stale after a rename, a new other name, a pack import and a new file; a new pass picks each up', async () => {
  const a = person('Aria Vale');
  media('/lib/x/aria vale.mp4');
  media('/lib/x/kira moon.mp4');
  await fresh();
  assert.strictEqual(nm.staleReason(), null);

  svc.updatePerson(a, { name: 'Kira Moon' });
  assert.strictEqual(nm.staleReason(), 'names', 'rename');
  await fresh();
  assert.strictEqual(nm.resultOf(a).count, 1);

  svc.updatePerson(a, { aliases: ['Aria Vale'] });
  assert.strictEqual(nm.staleReason(), 'names', 'new other name');
  await fresh();
  assert.strictEqual(nm.resultOf(a).count, 2);

  const pack = schema.decode(schema.encode({ label: null, studios: [], memberships: [], people: [{ name: 'Nova Lee' }] }));
  importer.apply(pack, {}, {});
  assert.strictEqual(nm.staleReason(), 'names', 'pack import');
  media('/lib/x/nova_lee.mp4');
  await fresh();
  const nova = sql().prepare("SELECT id FROM face_people WHERE name = 'Nova Lee'").get().id;
  assert.strictEqual(nm.resultOf(nova).count, 1);

  media('/lib/x/nova lee 2.mp4');
  assert.strictEqual(nm.staleReason(), 'library', 'new file');
  await fresh();
  assert.strictEqual(nm.resultOf(nova).count, 2);
});

/* ── Candidates and actions ────────────────────────────────────────────── */

async function facesOn(on) { await svc.updateSettings({ enabled: on }); }

test('Could be: at least 2 files and 40%; one file only with exactly one unnamed person; at most 3, ranked', async () => {
  await facesOn(true);
  try {
    const w = person('Aria Vale');
    const files = [];
    for (let i = 0; i < 5; i++) files.push(media(`/lib/x/aria vale ${i}.mp4`));
    const u1 = person(null), u2 = person(null), u3 = person(null), named = person('Someone');
    const hiddenP = person(null, { hidden: true });
    for (const f of files.slice(0, 4)) face(f, u1);       // 4 of 5 = 80%
    face(files[0], u2); face(files[1], u2);               // 2 of 5 = 40%: in
    face(files[2], u3);                                    // 1 file: out
    for (const f of files) { face(f, named); face(f, hiddenP); }
    await fresh();
    const r = svc.personNameMatches(w);
    assert.deepStrictEqual(r.candidates.map(c => [c.personId, c.inFiles, c.share]), [[u1, 4, 0.8], [u2, 2, 0.4]]);
    // A 'different' answer keeps a person out.
    sql().prepare("INSERT INTO face_pair_decisions (a, b, decision, created_at) VALUES (?, ?, 'different', ?)").run(Math.min(w, u2), Math.max(w, u2), T);
    assert.deepStrictEqual(svc.personNameMatches(w).candidates.map(c => c.personId), [u1]);

    // One named file: offered only when it holds exactly one unnamed person.
    const w2 = person('Kira Moon');
    const one = media('/lib/x/kira moon.mp4');
    const u4 = person(null);
    face(one, u4);
    await fresh();
    assert.deepStrictEqual(svc.personNameMatches(w2).candidates.map(c => c.personId), [u4]);
    face(one, person(null));
    store.bumpPeople(); require('../lib/faces/people').resetCaches();
    assert.deepStrictEqual(svc.personNameMatches(w2).candidates, []);

    // Nothing was named or merged by any of this.
    assert.strictEqual(sql().prepare('SELECT COUNT(*) AS n FROM face_people WHERE name IS NULL').get().n, 6);
    assert.ok(sql().prepare('SELECT 1 FROM face_people WHERE id = ?').get(w));
  } finally { await facesOn(false); }
});

test('This is them: only on the request; the waiting name takes over the unnamed person; candidates need face search', async () => {
  const w = person('Aria Vale', { aliases: 'AV' });
  const f1 = media('/lib/x/aria vale 1.mp4'), f2 = media('/lib/x/aria vale 2.mp4');
  const u = person(null);
  face(f1, u); face(f2, u);
  await fresh();
  // Off: names listed, candidates not, assign refused.
  let r = await get('/api/faces/names/waiting');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.candidatesNeedFaces, true);
  assert.strictEqual(r.body.people[0].candidates, null);
  assert.strictEqual((await post(`/api/faces/names/${w}/assign`, { personId: u })).body.code, 'FACES_OFF');
  await facesOn(true);
  try {
    r = await get('/api/faces/names/waiting');
    assert.deepStrictEqual(r.body.people[0].candidates.map(c => c.personId), [u]);
    assert.strictEqual(sql().prepare('SELECT name FROM face_people WHERE id = ?').get(u).name, null, 'listing names nothing');
    const bad = await post(`/api/faces/names/${w}/assign`, { personId: 'x' });
    assert.strictEqual(bad.status, 400);
    const ok = await post(`/api/faces/names/${w}/assign`, { personId: u });
    assert.strictEqual(ok.status, 200);
    assert.deepStrictEqual([ok.body.person.id, ok.body.person.name], [u, 'Aria Vale']);
    assert.strictEqual(sql().prepare('SELECT 1 FROM face_people WHERE id = ?').get(w), undefined, 'the empty name person went into the face person');
    assert.strictEqual(sql().prepare('SELECT aliases FROM face_people WHERE id = ?').get(u).aliases, 'AV');
    // Already named now: assigning again is refused.
    const w3 = person('Other Name');
    assert.strictEqual((await post(`/api/faces/names/${w3}/assign`, { personId: u })).body.code, 'NAMED');
  } finally { await facesOn(false); }
});

test('person page: Also named in N files where Vault found no face of them', async () => {
  await facesOn(true);
  try {
    const p = person('Aria Vale');
    const f1 = media('/lib/x/aria vale 1.mp4'), f2 = media('/lib/x/aria vale 2.mp4'), f3 = media('/lib/x/aria vale 3.mp4');
    face(f1, p);
    await fresh();
    const r = await get(`/api/faces/names/${p}`);
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.hasFaces, true);
    assert.deepStrictEqual([r.body.named.count, r.body.noFace.count, r.body.noFace.ids.sort()], [3, 2, [f2, f3].sort()]);
    assert.strictEqual(r.body.candidates, null);
  } finally { await facesOn(false); }
});

test('This is them: refused for a name whose only faces are hidden or in trashed files; the list says so', async () => {
  await facesOn(true);
  try {
    const hiddenOnly = person('Nova Lee');
    const trashedOnly = person('Kira Moon');
    const plain = person('Aria Vale');
    const u = person(null);
    const f1 = media('/lib/x/nova lee 1.mp4'), f2 = media('/lib/x/kira moon 1.mp4');
    const gone = media('/lib/x/old.mp4', { trashed: true });
    face(f1, u); face(f2, u);
    const g1 = face(f1, hiddenOnly, { hidden: true });
    const g2 = face(gone, trashedOnly);
    await fresh();
    for (const id of [hiddenOnly, trashedOnly]) {
      const r = await post(`/api/faces/names/${id}/assign`, { personId: u });
      assert.deepStrictEqual([r.status, r.body.code], [409, 'HAS_FACES'], String(id));
      assert.match(r.body.error || r.body.message || '', /hidden or trashed files/);
      assert.strictEqual(r.body.error ? r.body.error.includes('—') : false, false);
    }
    assert.strictEqual(sql().prepare('SELECT name FROM face_people WHERE id = ?').get(u).name, null, 'nothing was named');
    assert.deepStrictEqual([g1, g2].map(g => sql().prepare('SELECT cluster_id FROM face_groups WHERE id = ?').get(g).cluster_id), [hiddenOnly, trashedOnly], 'no face moved');
    const r = await get('/api/faces/names/waiting');
    const by = new Map(r.body.people.map(p => [p.id, p]));
    assert.deepStrictEqual([by.get(hiddenOnly).hiddenFaces, by.get(trashedOnly).hiddenFaces, by.get(plain).hiddenFaces], [true, true, false]);
    assert.strictEqual(by.get(hiddenOnly).candidates, null, 'no Could be for a name that cannot be given');
  } finally { await facesOn(false); }
});

test('remove a name: refused for a person with faces (hidden ones too); an empty name goes', async () => {
  const w = person('Aria Vale');
  const withFace = person('Kira Moon');
  const hiddenOnly = person('Nova Lee');
  const m = media('/lib/x/a.mp4');
  face(m, withFace);
  face(m, hiddenOnly, { hidden: true });
  for (const id of [withFace, hiddenOnly]) {
    const r = await post(`/api/faces/names/${id}/remove`);
    assert.deepStrictEqual([r.status, r.body.code], [409, 'HAS_FACES']);
    assert.ok(sql().prepare('SELECT 1 FROM face_people WHERE id = ?').get(id));
  }
  const ok = await post(`/api/faces/names/${w}/remove`);
  assert.deepStrictEqual([ok.status, ok.body], [200, { removed: w, files: 0 }]);
  assert.strictEqual(sql().prepare('SELECT 1 FROM face_people WHERE id = ?').get(w), undefined);
  assert.strictEqual((await post(`/api/faces/names/${w}/remove`)).status, 404);
});

/* ── Routes ────────────────────────────────────────────────────────────── */

test('routes: waiting list shape, paging, search, pack hint; status and run', async () => {
  const pack = schema.decode(schema.encode({ label: null, studios: [], memberships: [], people: [{ name: 'Nova Lee', aliases: ['Nova'] }] }));
  importer.apply(pack, {}, {});
  for (let i = 0; i < 40; i++) person(`Name ${String(i).padStart(2, '0')} Zed`);
  person('Hidden One', { hidden: true });
  const hasFace = person('Has Face');
  face(media('/lib/x/has face.mp4'), hasFace);
  media('/lib/x/nova lee.mp4');
  media('/lib/x/nova.mp4');
  const run = await post('/api/faces/names/run');
  assert.strictEqual(run.status, 200);
  assert.strictEqual(typeof run.body.running, 'boolean');
  await nm.settled();
  const st = await get('/api/faces/names/status');
  assert.deepStrictEqual(Object.keys(st.body).sort(), ['done', 'files', 'finishedAt', 'message', 'paused', 'ready', 'running', 'stale', 'total']);
  assert.strictEqual(st.body.ready, true);

  let r = await get('/api/faces/names/waiting?limit=10');
  assert.deepStrictEqual([r.body.all, r.body.total, r.body.people.length], [41, 41, 10]);
  const top = r.body.people[0];
  assert.deepStrictEqual(Object.keys(top).sort(), ['aliases', 'candidates', 'coverUrl', 'files', 'fromPack', 'hiddenFaces', 'id', 'name', 'named']);
  assert.deepStrictEqual([top.name, top.aliases, top.fromPack, top.named.count], ['Nova Lee', ['Nova'], true, 2], 'most named first');
  assert.strictEqual(r.body.people[1].fromPack, false);
  r = await get('/api/faces/names/waiting?limit=10&offset=40');
  assert.strictEqual(r.body.people.length, 1);
  r = await get('/api/faces/names/waiting?q=NOVA');
  assert.deepStrictEqual([r.body.all, r.body.total, r.body.people[0].name], [41, 1, 'Nova Lee']);
  r = await get('/api/faces/names/waiting?limit=0');
  assert.deepStrictEqual([r.body.all, r.body.people.length], [41, 0]);
  assert.strictEqual((await get('/api/faces/names/waiting?limit=abc')).status, 400);
  assert.strictEqual((await get('/api/faces/names/abc')).status, 400);
  assert.strictEqual((await get('/api/faces/names/999999')).status, 404);
});

test('gates: every names route refuses while locked; cross-site writes refused', async () => {
  const w = person('Aria Vale');
  vault._locked = true;
  try {
    for (const [m, p] of [['GET', '/api/faces/names/waiting'], ['GET', '/api/faces/names/status'], ['POST', '/api/faces/names/run'],
      ['GET', `/api/faces/names/${w}`], ['POST', `/api/faces/names/${w}/remove`], ['POST', `/api/faces/names/${w}/assign`]]) {
      const r = await call(m, p, m === 'POST' ? {} : undefined);
      assert.deepStrictEqual([r.status, r.body.code], [423, 'VAULT_LOCKED'], `${m} ${p}`);
    }
  } finally { vault._locked = false; }
  for (const p of [`/api/faces/names/${w}/remove`, '/api/faces/names/run', `/api/faces/names/${w}/assign`]) {
    const x = await call('POST', p, {}, { Origin: 'http://evil.example' });
    assert.strictEqual(x.status, 403, p);
  }
  assert.ok(sql().prepare('SELECT 1 FROM face_people WHERE id = ?').get(w));
});
