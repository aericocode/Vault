/**
 * Take out, fifth fix round (lib/stash/takeout.js, lib/stash/apply.js dateLog):
 *  - dates after importing the same library again once the user watched in
 *    Vault (one library, with dates the file had before, two libraries
 *    interleaved, both take-out orders, no user activity, old log rows);
 *  - a person the import made and the user worked on (studio membership,
 *    "Same person?" / "Not this person" answers, pack fingerprints) is kept,
 *    and so is the studio they are a member of;
 *  - the preview and the run agree field by field;
 *  - a stopped take-out that already removed a dupe group's shared note does
 *    not count it as kept when it finishes.
 */

'use strict';

require('./helpers/no-real-lm');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-stash-takeout5-'));
process.env.VAULT_DB = path.join(tmp, 'library.db');
process.env.VAULT_SETTINGS_FILE = path.join(tmp, 'settings.json');
process.env.VAULT_THUMBS = path.join(tmp, 'thumbs');
process.env.VAULT_TRASH = path.join(tmp, 'trash');
process.env.VAULT_OFFLINE = '1';
process.env.VAULT_STAGE_NO_MPV = '1';
process.env.VAULT_DISABLE_NATIVE_PICKER = '1';
process.env.VAULT_STASH_HOME = path.join(tmp, 'home');
delete process.env.VAULT_DB_PASSWORD;

const db = require('../lib/database');
const job = require('../lib/stash/job');
const people = require('../lib/stash/people');
const takeout = require('../lib/stash/takeout');
const studios = require('../lib/studios');
const { makeStash, cleanTemp } = require('./helpers/stash-fixture');
const { encodeJpeg } = require('../lib/faces/jpeg');

const jpeg = () => {
  const w = 24; const h = 24; const data = new Uint8Array(w * h * 3);
  for (let i = 0; i < data.length; i++) data[i] = (i * 13) % 256;
  return encodeJpeg({ width: w, height: h, data }, 90);
};

test.before(() => {
  db.init();
  require('../lib/gamify-tally').install(db.get(), { force: true });
  require('../lib/stash/log').ensure(db.get());
  job._setForTest({ tempRoot: tmp, coverWriter: async () => {} });
  job.setPeopleHandler(people.importPeople);
  people._setForTest({ decode: async () => jpeg() });
});
test.after(async () => {
  await job.close();
  db.close();
  cleanTemp(tmp);
});

const d = () => db.get();
let sn = 0;
function addMedia(filepath, fields = {}) {
  const cols = { filepath, filename: path.basename(filepath), media_type: 'video', filesize_bytes: 1000, ...fields };
  const keys = Object.keys(cols);
  return Number(d().prepare(`INSERT INTO media (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`).run(...keys.map((k) => cols[k])).lastInsertRowid);
}
async function settle(states) {
  await job._waitForTest();
  const s = job.status();
  assert.ok(states.includes(s.state), `${s.state} ${JSON.stringify(s.error)}`);
  return s;
}
async function importAll(file, options = {}) {
  await job.open({ file });
  await settle(['ready']);
  job.apply(options);
  return (await settle(['done'])).result;
}
async function takeOutAll(source) {
  await job.takeOut(source);
  return (await settle(['done'])).takeout.result;
}
async function preview(source) {
  await job.takeOutPreview(source);
  return (await settle(['previewed'])).takeout.preview;
}
/** Preview, then the real run; they must agree field by field. */
async function takeOutChecked(source) {
  const pv = await preview(source);
  const out = await takeOutAll(source);
  assert.deepStrictEqual(out, pv, 'the preview said what the run did');
  return out;
}
const sourceOf = (file) => takeout.listImports().find((i) => i.name === path.basename(file)).source;
const counts = (id) => d().prepare('SELECT view_count, last_viewed_at, done_count, last_done_at FROM media WHERE id = ?').get(id);
function library(tag, dir, fn) {
  const file = path.join(tmp, `stash-${tag}-${++sn}.sqlite`);
  const s = makeStash(file);
  s.fo = s.folder(dir);
  // A source key of its own (sha1 of the first folder's and file's created_at).
  s.db.prepare('UPDATE folders SET created_at = ? WHERE id = ?').run(`2026-07-07T00:00:00Z#${tag}#${sn}`, s.fo);
  s.at = (name, size) => s.file(s.fo, name, size);
  fn(s);
  s.close();
  return file;
}
/** Stash was used since: one more play and one more O on the scene. */
function stashPlayed(file, sceneId, when) {
  const s = new Database(file);
  s.prepare('INSERT INTO scenes_view_dates (scene_id, view_date) VALUES (?, ?)').run(sceneId, when);
  s.prepare('INSERT INTO scenes_o_dates (scene_id, o_date) VALUES (?, ?)').run(sceneId, when);
  s.close();
}
/** The user watched and finished the file in Vault (Vault writes the moment). */
function userWatched(id, when) {
  d().prepare(`UPDATE media SET view_count = view_count + 1, last_viewed_at = ?, done_count = done_count + 1, last_done_at = ?
    WHERE id = ?`).run(when, when, id);
}
/** Never a count with no date, never a date with no count. */
function invariants(id) {
  const r = counts(id);
  assert.strictEqual(r.view_count > 0, r.last_viewed_at != null, `views ${JSON.stringify(r)}`);
  assert.strictEqual(r.done_count > 0, r.last_done_at != null, `finishers ${JSON.stringify(r)}`);
  return r;
}

/* ── Defect 1: dates after a re-import ─────────────────────────────────── */

test('dates: the same library imported again after the user watched; take out leaves the user\'s date', async () => {
  const dir = path.join(tmp, 'D1');
  const id = addMedia(path.join(dir, 'd1.mp4'), { filesize_bytes: 501 });
  let scene;
  const file = library('D1', dir, (s) => { scene = s.scene({ title: 'd1', plays: ['2026-01-10T08:00:00Z'], os: ['2026-01-10T08:00:00Z'] }, [s.at('d1.mp4', 501)]); });
  await importAll(file);
  assert.strictEqual(counts(id).view_count, 1);
  userWatched(id, '2026-06-01 20:20:20');
  stashPlayed(file, scene, '2026-07-01T08:00:00Z');
  await importAll(file);
  const mid = counts(id);
  assert.strictEqual(mid.view_count, 3);
  assert.strictEqual(mid.done_count, 3);
  await takeOutChecked(sourceOf(file));
  assert.deepStrictEqual(invariants(id), { view_count: 1, last_viewed_at: '2026-06-01 20:20:20', done_count: 1, last_done_at: '2026-06-01 20:20:20' });
});

test('dates: a file with its own plays before the first import keeps the user\'s later date, not the old one', async () => {
  const dir = path.join(tmp, 'D2');
  const id = addMedia(path.join(dir, 'd2.mp4'), { filesize_bytes: 502, view_count: 2, last_viewed_at: '2025-05-05 05:05:05', done_count: 1, last_done_at: '2025-05-05 05:05:05' });
  let scene;
  const file = library('D2', dir, (s) => { scene = s.scene({ title: 'd2', plays: ['2026-01-10T08:00:00Z'], os: ['2026-01-10T08:00:00Z'] }, [s.at('d2.mp4', 502)]); });
  await importAll(file);
  userWatched(id, '2026-06-01 20:20:20');
  stashPlayed(file, scene, '2026-07-01T08:00:00Z');
  await importAll(file);
  await takeOutChecked(sourceOf(file));
  assert.deepStrictEqual(invariants(id), { view_count: 3, last_viewed_at: '2026-06-01 20:20:20', done_count: 2, last_done_at: '2026-06-01 20:20:20' });
});

for (const order of ['AB', 'BA']) {
  test(`dates: two libraries interleaved with the user's watching and re-imports, taken out ${order}`, async () => {
    const dir = path.join(tmp, `D3${order}`);
    const id = addMedia(path.join(dir, 'd3.mp4'), { filesize_bytes: 503 });
    let sa; let sb;
    const A = library(`D3A${order}`, dir, (s) => { sa = s.scene({ title: 'a', plays: ['2026-01-10T08:00:00Z'], os: ['2026-01-10T08:00:00Z'] }, [s.at('d3.mp4', 503)]); });
    const B = library(`D3B${order}`, dir, (s) => { sb = s.scene({ title: 'b', plays: ['2026-04-01T08:00:00Z'], os: ['2026-04-01T08:00:00Z'] }, [s.at('d3.mp4', 503)]); });
    await importAll(A);
    userWatched(id, '2026-03-01 10:00:00');
    await importAll(B);
    userWatched(id, '2026-06-01 20:20:20');
    stashPlayed(A, sa, '2026-07-01T08:00:00Z');
    await importAll(A);
    stashPlayed(B, sb, '2026-08-01T08:00:00Z');
    await importAll(B);
    assert.strictEqual(counts(id).view_count, 6);
    const [first, second] = order === 'AB' ? [A, B] : [B, A];
    await takeOutChecked(sourceOf(first));
    const mid = invariants(id);
    assert.strictEqual(mid.view_count, 4);
    // The other library's date is the latest left (it is not being taken out).
    assert.ok(mid.last_viewed_at >= '2026-06-01 20:20:20', mid.last_viewed_at);
    await takeOutChecked(sourceOf(second));
    assert.deepStrictEqual(invariants(id), { view_count: 2, last_viewed_at: '2026-06-01 20:20:20', done_count: 2, last_done_at: '2026-06-01 20:20:20' });
  });
}

test('dates: two libraries, the user watched between them but only one is imported again; both out leave the user\'s date', async () => {
  const dir = path.join(tmp, 'D4');
  const id = addMedia(path.join(dir, 'd4.mp4'), { filesize_bytes: 504 });
  let sb;
  const A = library('D4A', dir, (s) => { s.scene({ title: 'a', plays: ['2026-01-10T08:00:00Z'], os: ['2026-01-10T08:00:00Z'] }, [s.at('d4.mp4', 504)]); });
  const B = library('D4B', dir, (s) => { sb = s.scene({ title: 'b', plays: ['2026-02-01T08:00:00Z'], os: ['2026-02-01T08:00:00Z'] }, [s.at('d4.mp4', 504)]); });
  await importAll(A);
  await importAll(B);
  userWatched(id, '2026-06-01 20:20:20');
  stashPlayed(B, sb, '2026-07-01T08:00:00Z');
  await importAll(B);   // B learns the user's date; A never does
  await takeOutChecked(sourceOf(B));
  invariants(id);
  await takeOutChecked(sourceOf(A));
  assert.deepStrictEqual(invariants(id), { view_count: 1, last_viewed_at: '2026-06-01 20:20:20', done_count: 1, last_done_at: '2026-06-01 20:20:20' });
});

test('dates: imported again with no user activity in between; take out leaves what was there before', async () => {
  const dir = path.join(tmp, 'D5');
  const a = addMedia(path.join(dir, 'd5a.mp4'), { filesize_bytes: 505 });
  const b = addMedia(path.join(dir, 'd5b.mp4'), { filesize_bytes: 506, view_count: 2, last_viewed_at: '2025-05-05 05:05:05', done_count: 1, last_done_at: '2025-05-05 05:05:05' });
  let s1; let s2;
  const file = library('D5', dir, (s) => {
    s1 = s.scene({ title: 'a', plays: ['2026-01-10T08:00:00Z'], os: ['2026-01-10T08:00:00Z'] }, [s.at('d5a.mp4', 505)]);
    s2 = s.scene({ title: 'b', plays: ['2026-01-10T08:00:00Z'], os: ['2026-01-10T08:00:00Z'] }, [s.at('d5b.mp4', 506)]);
  });
  await importAll(file);
  stashPlayed(file, s1, '2026-07-01T08:00:00Z');
  stashPlayed(file, s2, '2026-07-01T08:00:00Z');
  await importAll(file);
  await takeOutChecked(sourceOf(file));
  assert.deepStrictEqual(invariants(a), { view_count: 0, last_viewed_at: null, done_count: 0, last_done_at: null });
  assert.deepStrictEqual(invariants(b), { view_count: 2, last_viewed_at: '2025-05-05 05:05:05', done_count: 1, last_done_at: '2025-05-05 05:05:05' });
});

test('dates: a log written before this fix (the user\'s date never logged) keeps the newer date rather than none', async () => {
  const dir = path.join(tmp, 'D6');
  const id = addMedia(path.join(dir, 'd6.mp4'), { filesize_bytes: 507 });
  let scene;
  const file = library('D6', dir, (s) => { scene = s.scene({ title: 'd6', plays: ['2026-01-10T08:00:00Z'], os: ['2026-01-10T08:00:00Z'] }, [s.at('d6.mp4', 507)]); });
  await importAll(file);
  userWatched(id, '2026-06-01 20:20:20');
  stashPlayed(file, scene, '2026-07-01T08:00:00Z');
  await importAll(file);
  // What the build before this fix logged: `before` kept from the first import.
  for (const r of d().prepare("SELECT kind, value FROM stash_import_media WHERE media_id = ? AND kind LIKE '%_date'").all(id)) {
    d().prepare('UPDATE stash_import_media SET value = ? WHERE media_id = ? AND kind = ?').run(JSON.stringify({ ...JSON.parse(r.value), before: null }), id, r.kind);
  }
  const was = counts(id);
  await takeOutChecked(sourceOf(file));
  const r = invariants(id);
  assert.strictEqual(r.view_count, 1);
  assert.strictEqual(r.last_viewed_at, was.last_viewed_at, 'the newer date stays: the user\'s cannot be known');
  assert.strictEqual(r.last_done_at, was.last_done_at);
});

/* ── Defect 2: a person the user worked on ─────────────────────────────── */

function personLibrary(tag, dir, names) {
  return library(tag, dir, (s) => {
    const st = s.studio({ name: `${tag} Studio` });
    names.forEach((n, i) => {
      const p = s.performer({ name: `${tag} ${n}` });
      s.scene({ title: `${tag}${i}`, studio_id: st, performers: [p] }, [s.at(`${tag}${i}.mp4`, 2000 + i)]);
    });
  });
}
const personId = (name) => { const r = d().prepare('SELECT id FROM face_people WHERE name = ?').get(name); return r ? r.id : null; };
const studioId = (name) => { const r = d().prepare('SELECT id FROM studios WHERE name = ?').get(name); return r ? r.id : null; };

test('people: a person the user made a member of their own studio and the imported one stays, with both memberships and the studio', async () => {
  const dir = path.join(tmp, 'P2');
  addMedia(path.join(dir, 'P20.mp4'), { filesize_bytes: 2000 });
  const file = personLibrary('P2', dir, ['Member']);
  await importAll(file);
  const pid = personId('P2 Member');
  const sid = studioId('P2 Studio');
  assert.ok(pid && sid);
  const mine = studios.create({ name: 'P2 My Studio' }).id;
  studios.setMember(mine, { personId: pid, yearStart: 2019 });
  studios.setMember(sid, { personId: pid, yearStart: 2020 });
  const out = await takeOutChecked(sourceOf(file));
  assert.deepStrictEqual(out.people, { removed: 0, kept: 1 });
  assert.deepStrictEqual(out.studios, { removed: 0, kept: 1 });
  assert.ok(personId('P2 Member'), 'person kept');
  assert.ok(studioId('P2 Studio'), 'studio with a member kept');
  assert.deepStrictEqual(d().prepare('SELECT studio_id, year_start FROM studio_people WHERE person_id = ? ORDER BY studio_id').all(pid),
    [{ studio_id: Math.min(sid, mine), year_start: sid < mine ? 2020 : 2019 }, { studio_id: Math.max(sid, mine), year_start: sid < mine ? 2019 : 2020 }]);
});

test('people: an answer or pack fingerprints keep an imported person; one with nothing is removed', async () => {
  const dir = path.join(tmp, 'P3');
  for (let i = 0; i < 5; i++) addMedia(path.join(dir, `P3${i}.mp4`), { filesize_bytes: 2000 + i });
  const file = personLibrary('P3', dir, ['Pair', 'Reject', 'Pack', 'Member', 'Plain']);
  await importAll(file);
  const [pair, reject, pack, member, plain] = ['Pair', 'Reject', 'Pack', 'Member', 'Plain'].map((n) => personId(`P3 ${n}`));
  const other = Number(d().prepare("INSERT INTO face_people (name, created_at, updated_at) VALUES ('P3 Someone else', 'x', 'x')").run().lastInsertRowid);
  d().prepare("INSERT INTO face_pair_decisions (a, b, decision, created_at) VALUES (?, ?, 'different', 'x')").run(Math.min(pair, other), Math.max(pair, other));
  d().prepare("INSERT INTO face_person_rejects (person_id, group_id) VALUES (?, 999999)").run(reject);
  d().prepare("INSERT INTO face_pack_refs (pack_id, person_id, model, kind, vector) VALUES (7, ?, 'm', 'mean', x'00')").run(pack);
  const mine = studios.create({ name: 'P3 My Studio' }).id;
  studios.setMember(mine, { personId: member });
  const out = await takeOutChecked(sourceOf(file));
  assert.deepStrictEqual(out.people, { removed: 1, kept: 4 });
  for (const p of [pair, reject, pack, member]) assert.ok(d().prepare('SELECT 1 FROM face_people WHERE id = ?').get(p), `person ${p} kept`);
  assert.ok(!d().prepare('SELECT 1 FROM face_people WHERE id = ?').get(plain), 'untouched person removed');
  assert.strictEqual(d().prepare('SELECT COUNT(*) AS n FROM face_pair_decisions WHERE a = ? OR b = ?').get(pair, pair).n, 1);
  assert.strictEqual(d().prepare('SELECT COUNT(*) AS n FROM face_person_rejects WHERE person_id = ?').get(reject).n, 1);
  assert.strictEqual(d().prepare('SELECT COUNT(*) AS n FROM face_pack_refs WHERE person_id = ?').get(pack).n, 1);
  assert.strictEqual(d().prepare('SELECT COUNT(*) AS n FROM studio_people WHERE person_id = ?').get(member).n, 1);
});

/* ── Defect 3: preview and run agree ───────────────────────────────────── */

test('preview and run agree field by field over a varied library, two libraries', async () => {
  const dir = path.join(tmp, 'PV');
  const ids = [];
  for (let i = 0; i < 6; i++) ids.push(addMedia(path.join(dir, `pv${i}.mp4`), { filesize_bytes: 3000 + i }));
  ids.push(addMedia(path.join(dir, 'pvAx.mp4'), { filesize_bytes: 3100 }), addMedia(path.join(dir, 'pvBx.mp4'), { filesize_bytes: 3101 }));
  const mk = (L, day) => library(`PV${L}`, dir, (s) => {
    const shared = s.studio({ name: 'PV Shared Studio' });
    const own = s.studio({ name: `PV Studio ${L}` });
    const both = s.performer({ name: 'PV Both' });
    const member = s.performer({ name: `PV Member ${L}` });
    const plain = s.performer({ name: `PV Plain ${L}` });
    for (let i = 0; i < 6; i++) {
      s.scene({ title: `pv${L}${i}`, details: `d ${L} ${i}`, rating: 60, studio_id: i % 2 ? shared : own,
        performers: i % 3 === 0 ? [both, member] : [plain], plays: [day], os: [day] }, [s.at(`pv${i}.mp4`, 3000 + i)]);
    }
    // A file only this library has, in its own studio (the shared files already have A's studio).
    s.scene({ title: `pv${L}x`, studio_id: own, performers: [plain] }, [s.at(`pv${L}x.mp4`, L === 'A' ? 3100 : 3101)]);
    s.group(`PV G ${L}`, [[1, 1]]);
  });
  const A = mk('A', '2026-01-10T08:00:00Z');
  const B = mk('B', '2026-02-10T08:00:00Z');
  await importAll(A);
  userWatched(ids[0], '2026-03-01 10:00:00');
  await importAll(B);
  // The user puts people in studios (the shared one, and one of A's own).
  studios.setMember(studioId('PV Shared Studio'), { personId: personId('PV Member A') });
  studios.setMember(studioId('PV Studio A'), { personId: personId('PV Both') });
  studios.setMember(studioId('PV Studio B'), { personId: personId('PV Plain B') });
  // A file of the user's put in B's studio by hand.
  const extra = addMedia(path.join(dir, 'mine.mp4'), { filesize_bytes: 3999 });
  studios.assign({ ids: [extra], studioId: studioId('PV Studio B') });
  const oA = await takeOutChecked(sourceOf(A));
  assert.ok(oA.studios.kept >= 1);
  const oB = await takeOutChecked(sourceOf(B));
  assert.ok(oB.studios.kept >= 1);
  for (const id of ids) invariants(id);
  assert.ok(personId('PV Member A') && personId('PV Both') && personId('PV Plain B'), 'members kept');
  assert.ok(!personId('PV Plain A') && !personId('PV Member B'), 'untouched people removed');
});

/* ── Smaller: a stopped take-out and a dupe group's shared note ────────── */

test('a stopped take-out that removed a dupe group\'s shared note does not count it as kept when it finishes', async () => {
  const dir = path.join(tmp, 'DG');
  const a = addMedia(path.join(dir, 'dg0.mp4'), { filesize_bytes: 4000 });
  const b = addMedia(path.join(dir, 'dg1.mp4'), { filesize_bytes: 4001 });
  const file = library('DG', dir, (s) => {
    s.scene({ title: 'same', details: 'same text' }, [s.at('dg0.mp4', 4000)]);
    s.scene({ title: 'same', details: 'same text' }, [s.at('dg1.mp4', 4001)]);
  });
  await importAll(file, { tagsNote: false });
  // The user marks the two as dupes afterwards: one shared note list.
  const notes = d().prepare('SELECT user_notes FROM media WHERE id = ?').get(a).user_notes;
  d().prepare('UPDATE media SET dupe_group = ?, user_notes = ? WHERE id IN (?, ?)').run(a, notes, a, b);
  const src = sourceOf(file);
  const pv = await preview(src);
  assert.deepStrictEqual(pv.notes, { removed: 1, kept: 0 });
  // Stop after the first file: one file per transaction, the first tick stops it.
  const now = Date.now;
  let t = now();
  Date.now = () => (t += 1000);
  try {
    await assert.rejects(takeout.takeOut(d(), src, { tick: async () => { throw Object.assign(new Error('stop'), { code: 'STASH_CANCELED' }); } }));
  } finally { Date.now = now; }
  assert.strictEqual(d().prepare('SELECT user_notes FROM media WHERE id = ?').get(b).user_notes, '');
  const out = await takeOutChecked(src);
  assert.deepStrictEqual(out.notes, { removed: 0, kept: 0 });
  assert.strictEqual(takeout.listImports().some((i) => i.source === src), false);
});
