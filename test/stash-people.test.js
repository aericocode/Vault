/**
 * Import from Stash, the people part (lib/stash/people.js) on a real Vault
 * library and small Stash databases built from Stash's schema:
 *   - only performers with a matched file; name + " (disambiguation)"
 *   - an existing person (by name) is reused untouched but linked; two
 *     performers with the same name share one person
 *   - details of a new person: other names, links, born at its precision,
 *     description, favorite, years active, measurements, notes lines
 *   - over-long values survive (cut to fit)
 *   - images are linked like videos
 *   - the picture of a person the import made (stored like a pack picture, pack 0)
 *   - a second run changes nothing; a person renamed since keeps getting
 *     their files; a person deleted since is not made again
 *   - cancel mid-way, then Add again finishes the job
 *   - options.people false writes nothing; the Look's new / existing counts
 */

'use strict';

require('./helpers/no-real-lm');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-stash-people-'));
process.env.VAULT_DB = path.join(tmp, 'library.db');
process.env.VAULT_SETTINGS_FILE = path.join(tmp, 'settings.json');
process.env.VAULT_THUMBS = path.join(tmp, 'thumbs');
process.env.VAULT_OFFLINE = '1';
delete process.env.VAULT_DB_PASSWORD;

const db = require('../lib/database');
const job = require('../lib/stash/job');
const people = require('../lib/stash/people');
const { makeStash } = require('./helpers/stash-fixture');
const { encodeJpeg } = require('../lib/faces/jpeg');

const ONLY_PEOPLE = {
  detailsNote: false, tagsNote: false, quickNotes: false, rating: false, views: false, resume: false,
  finishers: false, studios: false, groups: false, savedSearches: false,
};

let haveFfmpeg = false;
const PIC_MD5 = 'c'.repeat(32);
const picJpeg = () => {
  const w = 40; const h = 40; const data = new Uint8Array(w * h * 3);
  for (let i = 0; i < data.length; i++) data[i] = (i * 7) % 256;
  return encodeJpeg({ width: w, height: h, data }, 90);
};

test.before(async () => {
  db.init();
  job._setForTest({ tempRoot: tmp, coverWriter: async () => {} });
  job.setPeopleHandler(people.importPeople);
  try {
    await require('../lib/faces/frames').decodeImageBuffer(picJpeg(), { maxSide: 64, format: 'jpeg' });
    haveFfmpeg = true;
  } catch { haveFfmpeg = false; }
});
test.after(async () => {
  await job.close();
  db.close();
  require('./helpers/stash-fixture').cleanTemp(tmp)
});

let sn = 0;
/** A Stash library with its own identity (sourceKey reads the first folder's created_at). */
function newStash() {
  const file = path.join(tmp, `stash${++sn}.sqlite`);
  const s = makeStash(file);
  s.file_ = file;
  s.root = (p) => {
    const id = s.folder(p);
    s.db.prepare('UPDATE folders SET created_at = ? WHERE id = ?').run(`2026-0${(sn % 9) + 1}-0${(sn % 9) + 1}T00:00:00Z#${sn}`, id);
    return id;
  };
  return s;
}

function addMedia(filepath, { size = 1000, ...fields } = {}) {
  const cols = { filepath, filename: path.basename(filepath), media_type: 'video', filesize_bytes: size, ...fields };
  const keys = Object.keys(cols);
  return Number(db.get().prepare(`INSERT INTO media (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`).run(...keys.map((k) => cols[k])).lastInsertRowid);
}

async function look(file) {
  await job.open({ file });
  await job._waitForTest();
  const s = job.status();
  assert.strictEqual(s.state, 'ready', JSON.stringify(s.error));
  return s.look;
}
async function add(options = ONLY_PEOPLE) {
  job.apply(options);
  await job._waitForTest();
  const s = job.status();
  assert.strictEqual(s.state, 'done', JSON.stringify(s.error));
  return s.result;
}

const personByName = (name) => db.get().prepare('SELECT * FROM face_people WHERE name = ?').get(name);
const linksOf = (pid) => db.get().prepare('SELECT media_id, source FROM media_people WHERE person_id = ? ORDER BY media_id').all(pid);
const snapshot = () => ({
  people: db.get().prepare('SELECT id, name, aliases, urls, description, notes, born, year_start, year_end, measurements, favorite, hidden FROM face_people ORDER BY id').all(),
  links: db.get().prepare('SELECT media_id, person_id, source FROM media_people ORDER BY media_id, person_id').all(),
  pictures: db.get().prepare('SELECT id, person_id, pack_id FROM face_pack_pictures ORDER BY id').all(),
});

/* ── first run: every mapping rule ──────────────────────────────────────── */

const M = {};
let mainStash = null;
let mainLook = null;
let mainResult = null;

test('first run: who comes in, how they are named, what they get, and their files', async () => {
  const W = path.join(tmp, 'W');
  const d = db.get();
  // An existing Vault person, in another letter case than Stash's.
  const existingId = Number(d.prepare(`INSERT INTO face_people (name, name_key, notes, description, born, favorite, hidden, created_at, updated_at)
    VALUES ('Existing Star', 'existing star', 'my notes', 'my words', '1970', 0, 0, 'x', 'x')`).run().lastInsertRowid);
  M.existingBefore = d.prepare('SELECT * FROM face_people WHERE id = ?').get(existingId);
  M.existingId = existingId;
  for (const n of ['v1', 'v2', 'v3', 'v4', 'v5', 'v6']) M[n] = addMedia(path.join(W, `${n}.mp4`), { size: 100 + Number(n.slice(1)) });
  M.img = addMedia(path.join(W, 'photo.jpg'), { size: 777, media_type: 'image' });

  const s = newStash();
  mainStash = s;
  const fo = s.root(W);
  const f = (name, size) => s.file(fo, name, size);
  const longName = 'N'.repeat(150);
  const P = {};
  P.alice = s.performer({
    name: 'Alice', gender: 'TRANSGENDER_FEMALE', birthdate: '1990-05-17', birthdate_precision: 1,
    ethnicity: 'Caucasian', country: 'DE', eye_color: 'Blue', hair_color: 'Brown', height: 170, weight: 60,
    measurements: '34B-26-36', fake_tits: 'Natural', tattoos: 'Left arm', piercings: 'Ears', favorite: 1,
    details: 'Performer bio.', death_date: '2020-03-04', death_date_precision: 2, rating: 90, circumcised: 'CUT',
    career_start: '2010-01-01', career_start_precision: 2, career_end: '2018-06-01', career_end_precision: 2,
    image_blob: PIC_MD5, aliases: ['Ally', 'A. Example'], urls: ['https://example.com/alice', '@alice_handle'],
    custom: { nickname: 'Al', score: '7' },
  });
  P.existing = s.performer({ name: 'existing star', details: 'Stash text that must not land', image_blob: PIC_MD5 });
  P.twin1 = s.performer({ name: 'Twin' });
  P.twin2 = s.performer({ name: 'twin' });
  P.bob = s.performer({ name: 'Bob Sample', disambiguation: 'the second', birthdate: '1985-01-01', birthdate_precision: 2 });
  P.nofile = s.performer({ name: 'No Files Here' });
  P.long = s.performer({ name: longName, disambiguation: 'long one', details: 'D'.repeat(6000), measurements: 'M'.repeat(300),
    custom: { essay: 'E'.repeat(6000) }, birthdate: '1999-12-31', birthdate_precision: 0 });
  P.imageOnly = s.performer({ name: 'Image Only' });
  s.blob(PIC_MD5, picJpeg());
  s.scene({ title: 's1', performers: [P.alice, P.existing, P.twin1] }, [f('v1.mp4', 101)]);
  s.scene({ title: 's2', performers: [P.alice, P.twin2, P.bob] }, [f('v2.mp4', 102), f('v3.mp4', 103)]);
  s.scene({ title: 's3', performers: [P.long] }, [f('v4.mp4', 104)]);
  s.scene({ title: 's4', performers: [P.nofile] }, [f('not in vault.mp4', 999)]);
  s.scene({ title: 's5', performers: [P.existing] }, [f('v5.mp4', 105)]);
  s.image({ title: 'i1', performers: [P.imageOnly, P.alice] }, [f('photo.jpg', 777)]);
  s.close();
  M.P = P;
  M.longName = longName;

  mainLook = await look(s.file_);
  assert.deepStrictEqual(mainLook.people, {
    performers: 8, withFiles: 7,
    links: 3 /* v1 */ + 3 * 2 /* v2, v3 */ + 1 /* v4 */ + 1 /* v5 */ + 2 /* photo */,
    // new: Alice, Twin, Bob Sample (the second), the long one, Image Only; existing: existing star, twin (shares Twin)
    new: 5, existing: 2, removed: 0,
    upToDate: 0,   // of the existing two, none has all its files linked yet
  });

  mainResult = await add();
  const r = mainResult.people;
  assert.deepStrictEqual({ created: r.created, reused: r.reused, leftOut: r.leftOut, links: r.links },
    { created: 5, reused: 2, leftOut: 1, links: { added: 13, already: 0 } });
});

test('first run: details of a new person', () => {
  const a = personByName('Alice');
  assert.ok(a, 'Alice made');
  assert.strictEqual(a.aliases, 'A. Example\nAlly', 'in the order the engine reads them');
  assert.strictEqual(a.urls, 'https://example.com/alice');
  assert.strictEqual(a.born, '1990-05', 'month precision');
  assert.strictEqual(a.description, 'Performer bio.');
  assert.strictEqual(a.favorite, 1);
  assert.strictEqual(a.year_start, 2010);
  assert.strictEqual(a.year_end, 2018);
  assert.strictEqual(a.measurements, '34B-26-36');
  assert.strictEqual(a.hidden, 0);
  assert.deepStrictEqual(a.notes.split('\n'), [
    'Gender: Transgender woman',
    'Height: 170 cm',
    'Weight: 60 kg',
    'Country: Germany',
    'Ethnicity: Caucasian',
    'Hair: Brown',
    'Eyes: Blue',
    'Tattoos: Left arm',
    'Piercings: Ears',
    'Died: 2020',
    'Breast implants: Natural',
    'Circumcised: Yes',
    'Other links: @alice_handle',
    'nickname: Al',
    'score: 7',
  ]);
  assert.ok(!/90|rating|ignore|2026-01-02/i.test(a.notes), 'rating, auto tag and timestamps left out');

  const bob = personByName('Bob Sample (the second)');
  assert.ok(bob, 'disambiguation in the name');
  assert.strictEqual(bob.born, '1985', 'year precision');
  assert.strictEqual(bob.notes, null, 'no notes when there is nothing to say');
  assert.strictEqual(personByName('Bob Sample'), undefined);
});

test('first run: an existing person is reused untouched and still linked', () => {
  const now = db.get().prepare('SELECT * FROM face_people WHERE id = ?').get(M.existingId);
  const { updated_at: _a, ...before } = M.existingBefore;
  const { updated_at: _b, ...after } = now;
  assert.deepStrictEqual(after, before, 'nothing of theirs changed (updated_at moves when files are linked, as for any link)');
  assert.deepStrictEqual(linksOf(M.existingId).map((l) => l.media_id), [M.v1, M.v5]);
  assert.ok(linksOf(M.existingId).every((l) => l.source === 'stash'));
  assert.strictEqual(db.get().prepare('SELECT COUNT(*) AS n FROM face_people WHERE name_key = ?').get('existing star').n, 1);
  assert.strictEqual(db.get().prepare('SELECT COUNT(*) AS n FROM face_pack_pictures WHERE person_id = ?').get(M.existingId).n, 0, 'no picture for a person the import did not make');
});

test('first run: two performers with the same name share one person', () => {
  const rows = db.get().prepare("SELECT * FROM face_people WHERE name_key = 'twin'").all();
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].name, 'Twin', 'the first one names them');
  assert.deepStrictEqual(linksOf(rows[0].id).map((l) => l.media_id), [M.v1, M.v2, M.v3]);
});

test('first run: images are linked, the performer with no matched file is left out', () => {
  const io = personByName('Image Only');
  assert.deepStrictEqual(linksOf(io.id).map((l) => l.media_id), [M.img]);
  assert.deepStrictEqual(linksOf(personByName('Alice').id).map((l) => l.media_id), [M.v1, M.v2, M.v3, M.img]);
  assert.strictEqual(personByName('No Files Here'), undefined);
});

test('first run: over-long values survive, cut to fit', () => {
  const p = db.get().prepare("SELECT * FROM face_people WHERE name LIKE 'NNNN%'").get();
  assert.ok(p, 'made');
  assert.strictEqual(p.name.length, 120);
  assert.ok(p.name.endsWith(' (long one)'), 'a short disambiguation is kept whole');
  assert.strictEqual(p.description.length, 5000);
  assert.strictEqual(p.notes.length, 5000);
  assert.ok(p.notes.startsWith('essay: EEE'));
  assert.strictEqual(p.measurements, 'M'.repeat(200));
  assert.strictEqual(p.born, '1999-12-31', 'day precision');
  assert.deepStrictEqual(linksOf(p.id).map((l) => l.media_id), [M.v4]);
});

test('first run: the picture of a person the import made', async (t) => {
  t.diagnostic(`ffmpeg here: ${haveFfmpeg}`);
  const a = personByName('Alice');
  const pics = db.get().prepare('SELECT * FROM face_pack_pictures WHERE person_id = ?').all(a.id);
  if (!haveFfmpeg) {
    assert.strictEqual(pics.length, 0);
    assert.deepStrictEqual(mainResult.people.pictures, { added: 0, failed: 1 });
    return;
  }
  assert.deepStrictEqual(mainResult.people.pictures, { added: 1, failed: 0 });
  assert.strictEqual(pics.length, 1);
  assert.strictEqual(pics[0].pack_id, 0, 'pack 0: no pack Take out ever removes it');
  const bytes = require('../lib/faces/pack-pictures').bytesFor(a.id);
  assert.ok(bytes && bytes[0] === 0xff && bytes[1] === 0xd8, 'a JPEG Vault encoded');
  const facesPeople = require('../lib/faces/people');
  assert.match(facesPeople.pictureUrlOf(a, facesPeople.personStats(a.id)), /\/api\/faces\/names\/\d+\/picture/);
});

/* ── second run ─────────────────────────────────────────────────────────── */

test('a second run changes nothing', async () => {
  const before = snapshot();
  const lk = await look(mainStash.file_);
  assert.strictEqual(lk.people.new, 0);
  assert.strictEqual(lk.people.existing, 7, 'every performer with files lands on the person of the first run');
  assert.strictEqual(lk.people.upToDate, 7, 'and each has all their files: an Add changes nothing for them');
  const peopleRow = require('../player-lib/stash-import.js').siRows(lk).find((x) => x.id === 'people');
  assert.strictEqual(peopleRow.count, 0);
  assert.strictEqual(peopleRow.already, true);
  assert.match(peopleRow.line, /^7 people, all already in Vault with all their files\./);
  const r = (await add()).people;
  assert.deepStrictEqual(r, { created: 0, reused: 0, leftOut: 1, leftOutWhy: { noFile: 1, removed: 0, noName: 0 }, links: { added: 0, already: 13 }, pictures: { added: 0, failed: 0 } });
  assert.deepStrictEqual(snapshot(), before);
  await job.close();
});

/* ── renamed, deleted ───────────────────────────────────────────────────── */

test('renamed since: same person, new files linked; deleted since: not made again, no links', async () => {
  const R = path.join(tmp, 'R');
  const r1 = addMedia(path.join(R, 'r1.mp4'), { size: 201 });
  const s = newStash();
  const fo = s.root(R);
  const rena = s.performer({ name: 'Rena', details: 'from Stash' });
  const gone = s.performer({ name: 'Gone Person' });
  s.scene({ title: 'a', performers: [rena, gone] }, [s.file(fo, 'r1.mp4', 201)]);
  s.scene({ title: 'b', performers: [rena, gone] }, [s.file(fo, 'r2.mp4', 202)]);
  s.close();

  await look(s.file_);
  const first = (await add()).people;
  assert.strictEqual(first.created, 2);
  const renaId = personByName('Rena').id;
  const goneId = personByName('Gone Person').id;
  assert.deepStrictEqual(linksOf(renaId).map((l) => l.media_id), [r1]);

  // The user renames one and deletes the other; the second file shows up in Vault.
  db.get().prepare("UPDATE face_people SET name = 'Renamed By User', name_key = 'renamed by user' WHERE id = ?").run(renaId);
  db.get().prepare('DELETE FROM face_people WHERE id = ?').run(goneId);
  const r2 = addMedia(path.join(R, 'r2.mp4'), { size: 202 });

  const lk = await look(s.file_);
  assert.deepStrictEqual({ new: lk.people.new, existing: lk.people.existing, removed: lk.people.removed }, { new: 0, existing: 1, removed: 1 }, 'the one the user deleted is counted as removed');
  const second = (await add()).people;
  assert.deepStrictEqual(second, { created: 0, reused: 0, leftOut: 1, leftOutWhy: { noFile: 0, removed: 1, noName: 0 }, links: { added: 1, already: 1 }, pictures: { added: 0, failed: 0 } });
  assert.strictEqual(personByName('Rena'), undefined, 'not made again under the Stash name');
  assert.strictEqual(personByName('Renamed By User').id, renaId);
  assert.deepStrictEqual(linksOf(renaId).map((l) => l.media_id), [r1, r2]);
  assert.strictEqual(personByName('Gone Person'), undefined, 'deleted by the user: stays deleted');
  assert.strictEqual(db.get().prepare('SELECT COUNT(*) AS n FROM media_people WHERE person_id = ?').get(goneId).n, 0);
  await job.close();
});

/* ── cancel ─────────────────────────────────────────────────────────────── */

test('cancel in the middle of the people, then Add again finishes the job', async () => {
  const C = path.join(tmp, 'C');
  const s = newStash();
  const fo = s.root(C);
  const mids = [];
  const pids = [];
  db.get().transaction(() => s.db.transaction(() => {
    for (let p = 0; p < 6; p++) pids.push(s.performer({ name: `Cancel Person ${p}` }));
    for (let i = 0; i < 30; i++) {
      mids.push(addMedia(path.join(C, `c${i}.mp4`), { size: 3000 + i }));
      s.scene({ title: `c${i}`, performers: [pids[i % 6], pids[(i + 1) % 6]] }, [s.file(fo, `c${i}.mp4`, 3000 + i)]);
    }
  })())();
  s.close();
  await look(s.file_);

  let ticks = 0;
  job.setPeopleHandler((ctx) => people.importPeople({ ...ctx, tick: async (f) => { if (++ticks === 3) job.cancel(); return ctx.tick(f); } }));
  job.apply(ONLY_PEOPLE);
  await job._waitForTest();
  job.setPeopleHandler(people.importPeople);
  assert.strictEqual(job.status().state, 'canceled');
  const made = db.get().prepare("SELECT id, name FROM face_people WHERE name LIKE 'Cancel Person %'").all();
  assert.ok(made.length > 0 && made.length < 6, `stopped part way (${made.length} people)`);
  // Consistent: every person made is in the log, every link is to a person made.
  const log = require('../lib/stash/log');
  const key = job.currentPlan().sourceKey;
  for (const m of made) {
    const pid = pids[Number(m.name.split(' ').pop())];
    assert.strictEqual(log.item(db.get(), key, 'person', pid), m.id);
  }
  const linked = db.get().prepare(`SELECT DISTINCT person_id FROM media_people WHERE media_id IN (${mids.join(',')})`).all().map((r) => r.person_id);
  assert.ok(linked.every((id) => made.some((m) => m.id === id)));

  const r = (await add()).people;
  assert.strictEqual(r.created, 6 - made.length);
  const all = db.get().prepare("SELECT id FROM face_people WHERE name LIKE 'Cancel Person %'").all();
  assert.strictEqual(all.length, 6, 'each once');
  assert.strictEqual(db.get().prepare(`SELECT COUNT(*) AS n FROM media_people WHERE media_id IN (${mids.join(',')})`).get().n, 60, 'every link, none twice');
  await job.close();
});

/* ── pictures that do not work ──────────────────────────────────────────── */

test('a picture that is not one: counted once; one missing from this copy: tried again next time', async () => {
  const B = path.join(tmp, 'B');
  addMedia(path.join(B, 'b1.mp4'), { size: 501 });
  const s = newStash();
  const fo = s.root(B);
  const bad = s.performer({ name: 'Bad Picture', image_blob: 'd'.repeat(32) });
  const missing = s.performer({ name: 'Missing Picture', image_blob: 'e'.repeat(32) });
  s.blob('d'.repeat(32), Buffer.from('this is not a picture at all'));
  s.scene({ title: 'b', performers: [bad, missing] }, [s.file(fo, 'b1.mp4', 501)]);
  s.close();
  await look(s.file_);
  assert.deepStrictEqual((await add()).people.pictures, { added: 0, failed: 2 });
  await look(s.file_);
  assert.deepStrictEqual((await add()).people.pictures, { added: 0, failed: 1 }, 'only the missing one is tried again');
  assert.strictEqual(db.get().prepare("SELECT COUNT(*) AS n FROM face_pack_pictures p JOIN face_people f ON f.id = p.person_id WHERE f.name LIKE '% Picture'").get().n, 0);
  await job.close();
});

/* ── switched off ───────────────────────────────────────────────────────── */

test('options.people false writes no person, link or log row', async () => {
  const O = path.join(tmp, 'O');
  addMedia(path.join(O, 'o1.mp4'), { size: 401 });
  const s = newStash();
  const fo = s.root(O);
  s.scene({ title: 'o', performers: [s.performer({ name: 'Off Person' })] }, [s.file(fo, 'o1.mp4', 401)]);
  s.close();
  const before = snapshot();
  const lk = await look(s.file_);
  assert.deepStrictEqual({ new: lk.people.new, existing: lk.people.existing }, { new: 1, existing: 0 });
  const r = await add({ ...ONLY_PEOPLE, people: false });
  assert.strictEqual(r.people, null);
  assert.deepStrictEqual(snapshot(), before);
  assert.strictEqual(db.get().prepare("SELECT COUNT(*) AS n FROM stash_import_items WHERE kind LIKE 'person%' AND source = ?").get(job.currentPlan().sourceKey).n, 0);
  await job.close();
});

/* ── pure rules ─────────────────────────────────────────────────────────── */

test('dates at their precision, years active, plain words', () => {
  const { datePart, personDetails, vaultName } = people;
  assert.strictEqual(datePart('1990-05-17', 0), '1990-05-17');
  assert.strictEqual(datePart('1990-05-17', 1), '1990-05');
  assert.strictEqual(datePart('1990-05-17', 2), '1990');
  assert.strictEqual(datePart('1990-05-17', null), '1990-05-17');
  assert.strictEqual(datePart('', 0), null);
  assert.strictEqual(datePart('unknown', 0), null);

  // An older Stash: free-text career length, text height, twitter / instagram columns.
  const old = (career) => personDetails({ id: 1, name: 'Old', career_length: career, height: '5 ft 6', urlList: ['https://x.example/a', 'insta_handle'] });
  assert.deepStrictEqual([old('2010 - 2018').yearStart, old('2010 - 2018').yearEnd], [2010, 2018]);
  assert.deepStrictEqual([old('2010-2018').yearStart, old('2010 to 2018').yearEnd], [2010, 2018]);
  const unplain = old('2010 - present');
  assert.strictEqual(unplain.yearStart, undefined);
  assert.ok(unplain.notes.split('\n').includes('Career: 2010 - present'));
  assert.ok(unplain.notes.split('\n').includes('Height: 5 ft 6'));
  assert.ok(unplain.notes.split('\n').includes('Other links: insta_handle'));
  assert.deepStrictEqual(unplain.urls, ['https://x.example/a']);

  // An end with no start: kept in notes, not as years.
  const endOnly = personDetails({ id: 2, name: 'E', career_end: '2015-01-01', career_end_precision: 2 });
  assert.strictEqual(endOnly.yearEnd, undefined);
  assert.strictEqual(endOnly.notes, 'Career ended: 2015');

  const g = (gender) => personDetails({ id: 3, name: 'G', gender }).notes;
  assert.strictEqual(g('MALE'), 'Gender: Male');
  assert.strictEqual(g('TRANSGENDER_MALE'), 'Gender: Transgender man');
  assert.strictEqual(g('NON_BINARY'), 'Gender: Non-binary');
  assert.strictEqual(g('SOMETHING_NEW'), 'Gender: Something new');
  assert.strictEqual(personDetails({ id: 4, name: 'P', penis_length: 15.5, circumcised: 'UNCUT' }).notes, 'Penis length: 15.5 cm\nCircumcised: No');
  assert.strictEqual(personDetails({ id: 5, name: 'X', some_new_column: 'kept', rating100: 80, stash_id: 'z' }).notes, 'Some new column: kept');

  assert.strictEqual(vaultName({ name: '  Jane   Doe ', disambiguation: '' }), 'Jane Doe');
  assert.strictEqual(vaultName({ name: 'Jane', disambiguation: 'II' }), 'Jane (II)');
  assert.strictEqual(vaultName({ name: '   ' }), null);
  assert.strictEqual(personDetails({ id: 6, name: '' }), null);
});

test('a person removed while the Add links their files is left out; the Add goes on with the next person', async () => {
  const R = path.join(tmp, 'MID');
  const s = newStash();
  const fo = s.root(R);
  const first = s.performer({ name: 'Removed Midway' });
  const next = s.performer({ name: 'Next In Line' });
  s.db.transaction(() => {
    for (let i = 0; i < 1200; i++) {
      addMedia(path.join(R, `m${i}.mp4`), { size: 90000 + i });
      s.scene({ title: `m${i}` }, [s.file(fo, `m${i}.mp4`, 90000 + i)]);
      s.db.prepare('INSERT INTO performers_scenes (performer_id, scene_id) VALUES (?, last_insert_rowid())').run(first);
    }
    s.scene({ title: 'n' }, [s.file(fo, 'n.mp4', 99999)]);
    s.db.prepare('INSERT INTO performers_scenes (performer_id, scene_id) VALUES (?, last_insert_rowid())').run(next);
  })();
  addMedia(path.join(R, 'n.mp4'), { size: 99999 });
  s.close();
  await look(s.file_);

  // The user removes "Removed Midway" between two of their link batches.
  let removed = false;
  job._setForTest({
    sliceMs: 0,
    yieldFn: async () => {
      const st = job.status();
      const p = personByName('Removed Midway');
      if (!removed && st && st.phase === 'people' && p && linksOf(p.id).length > 0) {
        db.get().prepare('DELETE FROM face_people WHERE id = ?').run(p.id);
        removed = true;
      }
      await new Promise((r) => setImmediate(r));
    },
  });
  try {
    const r = (await add()).people;
    assert.ok(removed, 'removed during the people phase');
    assert.strictEqual(r.leftOutWhy.removed, 1);
    assert.strictEqual(r.leftOut, 1);
    assert.ok(personByName('Next In Line'), 'the next person is brought in');
    assert.strictEqual(linksOf(personByName('Next In Line').id).length, 1);
    assert.strictEqual(personByName('Removed Midway'), undefined, 'stays removed');
  } finally {
    job._setForTest({ sliceMs: undefined, yieldFn: undefined });
  }
  // A re-run leaves them removed and adds nothing.
  await look(s.file_);
  const again = (await add()).people;
  assert.strictEqual(again.created, 0);
  assert.strictEqual(again.leftOutWhy.removed, 1);
  assert.strictEqual(personByName('Removed Midway'), undefined);
});
