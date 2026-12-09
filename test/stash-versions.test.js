/**
 * Import from Stash against every Stash schema shape a user may have, through
 * the real path (job.open -> Look -> job.apply -> Add, people included), on a
 * real Vault library. The shapes come from test/helpers/stash-versions.js
 * (the schema 85 fixture walked back or on, migration by migration).
 *
 *   - each released shape at or above the floor (v0.27.0 = schema 67 ..
 *     develop): a full import with the expected data
 *   - each released shape below the floor (v0.24 .. v0.26): the exact
 *     plain-language refusal
 *   - the same older shapes let past the version gate (labelled 70): does the
 *     reader itself cope, i.e. could the floor go lower
 *   - a Stash newer than Vault knows (more columns and tables): imports, Look says newer
 *   - odd inputs on the current shape: files inside a zip, several files,
 *     no file, images and galleries only, performers sharing a name, names
 *     with commas, quotes, emoji and very long text
 */

'use strict';

require('./helpers/no-real-lm');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-stash-versions-'));
process.env.VAULT_DB = path.join(tmp, 'library.db');
process.env.VAULT_SETTINGS_FILE = path.join(tmp, 'settings.json');
process.env.VAULT_THUMBS = path.join(tmp, 'thumbs');
process.env.VAULT_OFFLINE = '1';
delete process.env.VAULT_DB_PASSWORD;

const db = require('../lib/database');
const job = require('../lib/stash/job');
const people = require('../lib/stash/people');
const { MESSAGES, MIN_SCHEMA } = require('../lib/stash/source');
const { makeShapedStash } = require('./helpers/stash-versions');
const { cleanTemp } = require('./helpers/stash-fixture');

test.before(() => {
  db.init();
  job._setForTest({ tempRoot: tmp, coverWriter: async () => {} });
  job.setPeopleHandler(people.importPeople);
});
test.after(async () => {
  await job.close();
  db.close();
  cleanTemp(tmp);
});

let sn = 0;
function newStash(schema, opts = {}) {
  const file = path.join(tmp, `stash${++sn}.sqlite`);
  const s = makeShapedStash(file, schema, { stamp: `2026-01-0${(sn % 9) + 1}T00:00:${String(sn % 60).padStart(2, '0')}Z#${sn}`, ...opts });
  s.file_ = file;
  return s;
}

function addMedia(filepath, { size = 1000, ...fields } = {}) {
  const cols = { filepath, filename: path.basename(filepath), media_type: 'video', filesize_bytes: size, ...fields };
  const keys = Object.keys(cols);
  return Number(db.get().prepare(`INSERT INTO media (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`).run(...keys.map((k) => cols[k])).lastInsertRowid);
}
const row = (id) => db.get().prepare('SELECT * FROM media WHERE id = ?').get(id);
const notesOf = (id) => JSON.parse(row(id).user_notes || '[]').map((n) => n.text);
const personByName = (name) => db.get().prepare('SELECT * FROM face_people WHERE name = ?').get(name);

async function open(file) {
  await job.open({ file });
  await job._waitForTest();
  return job.status();
}
async function look(file) {
  const s = await open(file);
  assert.strictEqual(s.state, 'ready', JSON.stringify(s.error));
  return s.look;
}
async function add(options = {}) {
  job.apply(options);
  await job._waitForTest();
  const s = job.status();
  assert.strictEqual(s.state, 'done', JSON.stringify(s.error));
  return s.result;
}

/* ── one library, every kind of data, in the shape of one schema ──────── */

const PLAYS = ['2026-07-10T08:00:00Z', '2026-07-11T08:00:00Z', '2026-07-12T18:24:02Z'];
const OS = ['2026-07-01T20:00:00Z', '2026-07-12T20:00:00Z'];

async function fullImport(schema, tag, opts = {}) {
  const dir = path.join(tmp, `v-${tag}`);
  const ids = {
    a: addMedia(path.join(dir, 'a.mp4'), { size: 5001 }),
    b: addMedia(path.join(dir, 'b.mp4'), { size: 5002 }),
    img: addMedia(path.join(dir, 'pic.jpg'), { size: 5003, media_type: 'image' }),
  };
  const s = newStash(schema, opts);
  const fo = s.folder(dir);
  const beach = s.tag('Beach', 'Aaa');
  const night = s.tag('Night');
  const studio = s.studio({ name: `Acme ${tag}`, details: 'About Acme', aliases: ['AC'], urls: [`https://acme.example/${tag}`] });
  const career = schema >= 85 ? { career_start: '2010-01-01', career_start_precision: 2, career_end: '2018-01-01', career_end_precision: 2 }
    : schema >= 78 ? { career_start: 2010, career_end: 2018 } : { career_length: '2010 - 2018' };
  const jane = s.performer({
    name: `Jane ${tag}`, disambiguation: 'one', gender: 'FEMALE', birthdate: '1990-05-06', aliases: ['JD'],
    urls: ['https://jane.example/'], twitter: 'janedoe', custom: { nick: 'JJ' }, ...career,
  });
  const sa = s.scene({
    title: 'Alpha', details: 'About alpha', rating: 80, resume_time: 42, studio_id: studio, tags: [beach, night], performers: [jane],
    urls: ['https://example.com/a'], markers: [{ title: 'Kiss', seconds: 10, end: 20, tagId: beach }], plays: PLAYS, os: OS,
  }, [s.file(fo, 'a.mp4', 5001)]);
  const sb = s.scene({ title: 'Bravo', rating: 40 }, [s.file(fo, 'b.mp4', 5002)]);
  s.image({ title: 'Picture one', rating: 60, o_counter: 1, tags: [night], performers: [jane] }, [s.file(fo, 'pic.jpg', 5003)]);
  s.group(`Series ${tag}`, [[sb, 2], [sa, 1]]);
  s.filter(`Beach ${tag}`, 'SCENES', { q: 'beach' }, {});
  // Before schema 60 Stash kept each page's default filter here, with an empty name.
  if (schema < 60) s.filter('', 'SCENES', { q: 'default' }, {});
  s.close();

  const lk = await look(s.file_);
  assert.strictEqual(lk.stash.schema, opts.label ?? schema);
  assert.deepStrictEqual([lk.scenes.total, lk.scenes.matched, lk.images.total, lk.images.matched], [2, 2, 1, 1]);
  assert.deepStrictEqual(lk.savedFilters.fit.map((f) => f.name), [`Beach ${tag}`], 'the default filter of an old Stash is not a saved one');
  assert.strictEqual(lk.groups.count, 1);
  assert.strictEqual(lk.studios.new, 1);
  const r = await add();

  const markerEnd = s.schema >= 70 ? '0:10-0:20 Kiss' : '0:10 Kiss';
  assert.deepStrictEqual(notesOf(ids.a), [['Alpha', 'About alpha', 'Links: https://example.com/a', markerEnd].join('\n'), 'Beach, Night']);
  assert.deepStrictEqual(notesOf(ids.b), ['Bravo']);
  assert.deepStrictEqual(notesOf(ids.img), ['Picture one', 'Night']);
  const a = row(ids.a);
  assert.strictEqual(a.user_rating, 4);
  assert.strictEqual(a.view_count, 3);
  assert.strictEqual(a.last_viewed_at, '2026-07-12 18:24:02');
  assert.strictEqual(a.last_position, 42);
  assert.strictEqual(a.done_count, 2);
  assert.strictEqual(row(ids.b).user_rating, 2);
  assert.strictEqual(row(ids.img).user_rating, 3);
  assert.strictEqual(row(ids.img).done_count, 1);

  const st = db.get().prepare('SELECT * FROM studios WHERE id = ?').get(a.studio_id);
  assert.strictEqual(st.name, `Acme ${tag}`);
  assert.strictEqual(st.aliases, 'AC');
  assert.strictEqual(st.urls, `https://acme.example/${tag}`, 'studios.url before 73, studio_urls after');

  const coll = db.get().prepare('SELECT id FROM collections WHERE name = ?').get(`Series ${tag}`);
  assert.ok(coll, 'the group (movie before 65) became a collection');
  assert.deepStrictEqual(db.get().prepare('SELECT media_id FROM collection_items WHERE collection_id = ? ORDER BY position').pluck().all(coll.id), [ids.a, ids.b]);
  assert.ok(db.get().prepare('SELECT 1 FROM saved_searches WHERE name = ?').get(`Beach ${tag}`));

  const p = personByName(`Jane ${tag} (one)`);
  assert.ok(p, 'the performer became a person');
  assert.strictEqual(p.born, '1990-05-06');
  assert.deepStrictEqual([p.year_start, p.year_end], [2010, 2018], 'years active from career_length, year columns or date columns');
  assert.match(p.aliases, /JD/);
  assert.match(p.urls, /https:\/\/jane\.example\//);
  if (s.schema >= 62) assert.match(p.urls, /https:\/\/www\.twitter\.com\/janedoe/);
  else assert.match(p.notes || '', /Other links: janedoe/, 'before 62 Stash kept a bare twitter handle: kept as text in the notes');
  if (s.schema >= 71) assert.match(p.notes || '', /nick: JJ/);
  const links = db.get().prepare('SELECT media_id FROM media_people WHERE person_id = ? ORDER BY media_id').pluck().all(p.id);
  assert.deepStrictEqual(links, [ids.a, ids.img]);
  return { lk, r, ids };
}

/* ── released shapes at or above the floor: full import ───────────────── */

for (const [schema, release] of [[88, 'develop'], [86, 'v0.32.0'], [85, 'v0.31.x'], [75, 'v0.30.x'], [72, 'v0.28.x-v0.29.x'], [70, 'dev builds before v0.28.0'], [68, 'v0.27.1-v0.27.2'], [67, 'the floor, v0.27.0']]) {
  test(`schema ${schema} (${release}): a full import`, async () => {
    const { lk } = await fullImport(schema, `s${schema}`);
    assert.strictEqual(lk.stash.newer, false);
  });
}

/* ── below the floor: the plain refusal ───────────────────────────────── */

for (const [schema, release] of [[66, 'dev builds before v0.27.0'], [58, 'v0.26.x'], [55, 'v0.25.x'], [54, 'v0.24.x']]) {
  test(`schema ${schema} (${release}): refused in plain words, nothing written`, async () => {
    const s = newStash(schema);
    s.scene({ title: 'x' }, [s.file(s.folder(path.join(tmp, `old-${schema}`)), 'x.mp4', 1)]);
    s.close();
    const st = await open(s.file_);
    assert.strictEqual(st.state, 'failed');
    assert.deepStrictEqual(st.error, { code: 'STASH_TOO_OLD', message: MESSAGES.STASH_TOO_OLD });
    assert.ok(schema < MIN_SCHEMA);
  });
}

test('the refusal says what to do: update Stash to one new enough (0.27 or newer)', () => {
  // Opening an old library in the same old Stash changes nothing: the advice only
  // helps when the Stash that opens it is v0.27.0 or newer (schema 67 = MIN_SCHEMA).
  assert.strictEqual(MIN_SCHEMA, 67);
  assert.match(MESSAGES.STASH_TOO_OLD, /older than 0\.27/, 'STASH_TOO_OLD names the oldest Stash Vault reads');
});

/* ── older shapes let past the gate: could the floor go lower? ────────── */

for (const [schema, release] of [[68, 'v0.27.1'], [58, 'v0.26.x'], [55, 'v0.25.x'], [54, 'v0.24.x']]) {
  test(`reader on the schema ${schema} shape (${release}), labelled 70: a full import`, async () => {
    await fullImport(schema, `shape${schema}`, { label: 70 });
  });
}

/* ── newer than Vault knows ───────────────────────────────────────────── */

test('a Stash newer than Vault knows (schema 95: more columns and tables): imports, the Look says newer', async () => {
  const { lk } = await fullImport(88, 'newer', { label: 95, newer: true });
  assert.strictEqual(lk.stash.newer, true);
});

test('a dirty migration on a current shape: refused in plain words', async () => {
  const file = path.join(tmp, `stash${++sn}.sqlite`);
  const s = makeShapedStash(file, 86, { stamp: `dirty-${sn}` });
  s.db.prepare('UPDATE schema_migrations SET dirty = 1').run();
  s.close();
  const st = await open(file);
  assert.deepStrictEqual(st.error, { code: 'STASH_DIRTY', message: MESSAGES.STASH_DIRTY });
});

/* ── odd inputs on the current shape (v0.32.0) ────────────────────────── */

test('a scene whose file is inside a zip: never matched to the zip member, counted, the Add finishes', async () => {
  const dir = path.join(tmp, 'zipcase');
  const zipMedia = addMedia(path.join(dir, 'pack.zip'), { size: 9000, media_type: 'video' });
  const plain = addMedia(path.join(dir, 'plain.mp4'), { size: 9001 });
  // Even if Vault had a row at the member's would-be path, it is not the same file.
  const lookalike = addMedia(path.join(dir, 'pack.zip', 'inside.mp4'), { size: 9002 });
  const s = newStash(86);
  const fo = s.folder(dir);
  const zipId = s.file(fo, 'pack.zip', 9000);
  const zfo = s.folder(path.join(dir, 'pack.zip'), fo);
  s.db.prepare('UPDATE folders SET zip_file_id = ? WHERE id = ?').run(zipId, zfo);
  const member = s.file(zfo, 'inside.mp4', 9002, { zipFileId: zipId });
  s.scene({ title: 'In the zip', rating: 100 }, [member]);
  s.scene({ title: 'Plain scene', rating: 100 }, [s.file(fo, 'plain.mp4', 9001)]);
  const img = s.file(zfo, 'p1.jpg', 50, { zipFileId: zipId });
  s.gallery({ title: 'Zip gallery' }, [s.image({ title: 'zipped pic' }, [img])], [zipId]);
  s.close();
  const lk = await look(s.file_);
  assert.deepStrictEqual([lk.scenes.total, lk.scenes.matched, lk.scenes.withoutFile], [2, 1, 1], 'the zip member counts as a scene without a file');
  assert.deepStrictEqual([lk.images.total, lk.images.matched, lk.images.withoutFile], [1, 0, 1]);
  await add();
  assert.deepStrictEqual(notesOf(plain), ['Plain scene']);
  assert.strictEqual(row(lookalike).user_notes, '', 'not written to a lookalike path');
  assert.strictEqual(row(zipMedia).user_notes, '', 'the zip itself gets nothing');
});

test('a scene with several files: every one in Vault gets it, also when the primary file is not in Vault', async () => {
  const dir = path.join(tmp, 'several');
  const second = addMedia(path.join(dir, 'second.mp4'), { size: 7002 });
  const third = addMedia(path.join(dir, 'third.mp4'), { size: 7003 });
  const s = newStash(86);
  const fo = s.folder(dir);
  s.scene({ title: 'Many', rating: 60 }, [s.file(fo, 'primary-gone.mp4', 7001), s.file(fo, 'second.mp4', 7002), s.file(fo, 'third.mp4', 7003)]);
  s.close();
  const lk = await look(s.file_);
  assert.deepStrictEqual([lk.scenes.total, lk.scenes.matched, lk.scenes.files], [1, 1, 2]);
  await add();
  assert.deepStrictEqual([notesOf(second), notesOf(third)], [['Many'], ['Many']]);
  assert.deepStrictEqual([row(second).user_rating, row(third).user_rating], [3, 3]);
});

test('a scene with no file at all: counted as without a file, nothing breaks', async () => {
  const dir = path.join(tmp, 'nofile');
  const one = addMedia(path.join(dir, 'one.mp4'), { size: 6001 });
  const s = newStash(86);
  const fo = s.folder(dir);
  s.scene({ title: 'Ghost', rating: 100, plays: PLAYS });
  s.scene({ title: 'Real' }, [s.file(fo, 'one.mp4', 6001)]);
  s.close();
  const lk = await look(s.file_);
  assert.deepStrictEqual([lk.scenes.total, lk.scenes.matched, lk.scenes.withoutFile], [2, 1, 1]);
  await add();
  assert.deepStrictEqual(notesOf(one), ['Real']);
});

test('a library with only images and galleries, no scenes: images import', async () => {
  const dir = path.join(tmp, 'imagesonly');
  const p1 = addMedia(path.join(dir, 'p1.jpg'), { size: 801, media_type: 'image' });
  const p2 = addMedia(path.join(dir, 'p2.png'), { size: 802, media_type: 'image' });
  const s = newStash(86);
  const fo = s.folder(dir);
  const t = s.tag('Sunset');
  const st = s.studio({ name: 'Photo Studio Only' });
  const i1 = s.image({ title: 'First', rating: 100, studio_id: st, tags: [t] }, [s.file(fo, 'p1.jpg', 801)]);
  const i2 = s.image({ rating: 20 }, [s.file(fo, 'p2.png', 802)]);
  s.gallery({ title: 'Holiday' }, [i1, i2]);
  s.close();
  const lk = await look(s.file_);
  assert.deepStrictEqual([lk.scenes.total, lk.images.total, lk.images.matched], [0, 2, 2]);
  await add();
  assert.deepStrictEqual(notesOf(p1), ['First', 'Sunset']);
  assert.strictEqual(row(p1).user_rating, 5);
  assert.strictEqual(row(p2).user_rating, 1);
  assert.strictEqual(db.get().prepare('SELECT name FROM studios WHERE id = ?').get(row(p1).studio_id).name, 'Photo Studio Only');
});

test('performers sharing a name: a disambiguation keeps them apart, without one they share a person', async () => {
  const dir = path.join(tmp, 'twins');
  const m = [1, 2, 3, 4].map((i) => addMedia(path.join(dir, `t${i}.mp4`), { size: 400 + i }));
  const s = newStash(86);
  const fo = s.folder(dir);
  const a = s.performer({ name: 'Sam Same', disambiguation: 'blonde' });
  const b = s.performer({ name: 'Sam Same', disambiguation: 'brunette' });
  const c = s.performer({ name: 'Pat Twin' });
  const d = s.performer({ name: 'Pat Twin' });
  [a, b, c, d].forEach((p, i) => s.scene({ title: `T${i}`, performers: [p] }, [s.file(fo, `t${i + 1}.mp4`, 401 + i)]));
  s.close();
  await look(s.file_);
  await add();
  const sa = personByName('Sam Same (blonde)');
  const sb = personByName('Sam Same (brunette)');
  assert.ok(sa && sb && sa.id !== sb.id);
  assert.strictEqual(db.get().prepare("SELECT COUNT(*) AS n FROM face_people WHERE name = 'Pat Twin'").get().n, 1);
  const pat = personByName('Pat Twin');
  assert.deepStrictEqual(db.get().prepare('SELECT media_id FROM media_people WHERE person_id = ? ORDER BY media_id').pluck().all(pat.id), [m[2], m[3]]);
});

test('names with commas, quotes, emoji and very long text', async () => {
  const dir = path.join(tmp, 'oddnames');
  const v = addMedia(path.join(dir, 'odd.mp4'), { size: 3001 });
  const s = newStash(86);
  const fo = s.folder(dir);
  const long = 'L'.repeat(5000);
  const tComma = s.tag('Rock, Paper');
  const tQuote = s.tag('He said "hi" & it\'s <b>');
  const tEmoji = s.tag('🔥 Hot 👩‍👩‍👧');
  const tLong = s.tag(long);
  const stName = 'Smith, Jones & "Co" 🎬';
  const st = s.studio({ name: stName, details: long });
  const pName = 'Zoë "Z" O\'Neil, Jr. 💃';
  const p1 = s.performer({ name: pName, details: long });
  const p2 = s.performer({ name: 'P'.repeat(300), disambiguation: 'long one' });
  s.scene({ title: `Title, with "quotes" 😀 ${'x'.repeat(3000)}`, studio_id: st, tags: [tComma, tQuote, tEmoji, tLong], performers: [p1, p2] }, [s.file(fo, 'odd.mp4', 3001)]);
  s.group('Group, "quoted" 🎞', [[1, 1]]);
  s.filter('Filter, "quoted" 🔎', 'SCENES', { q: 'a, "b" 🔎' }, {});
  s.close();
  const lk = await look(s.file_);
  assert.strictEqual(lk.scenes.matched, 1);
  await add();
  const n = notesOf(v);
  assert.strictEqual(n.length, 2);
  assert.ok(n[0].startsWith('Title, with "quotes" 😀 x'));
  // The tags note joins names with ", ": a tag that has a comma in its name cannot be told apart in it.
  for (const t of ['Rock, Paper', 'He said "hi" & it\'s <b>', '🔥 Hot 👩‍👩‍👧']) assert.ok(n[1].includes(t), `tags note has ${t}`);
  assert.ok(!n[1].includes(long), 'a 5000-character tag is cut (LIMITS.short is 2000)');
  const vst = db.get().prepare('SELECT * FROM studios WHERE id = ?').get(row(v).studio_id);
  assert.strictEqual(vst.name, stName);
  assert.ok(personByName(pName), 'the person keeps commas, quotes and emoji');
  const longP = db.get().prepare("SELECT name FROM face_people WHERE name LIKE 'PPPP%'").get();
  assert.ok(longP && longP.name.endsWith('(long one)') && longP.name.length <= 120, 'a long name is cut, its disambiguation kept');
  assert.ok(db.get().prepare('SELECT 1 FROM collections WHERE name = ?').get('Group, "quoted" 🎞'));
  const ss = db.get().prepare('SELECT * FROM saved_searches WHERE name = ?').get('Filter, "quoted" 🔎');
  assert.strictEqual(ss && ss.search_text, 'a, "b" 🔎');
});

/* ── a future Stash that renames a column the reader does not probe ───── */

test('a future Stash that renames an unprobed column (scenes_files.primary): the Look stops and says this Stash is too new, nothing is written', async () => {
  // Every read happens in the Look, before any write, so a schema change Vault
  // does not know can only stop the Look. A library that says it is newer than
  // Vault knows then gets the plain "newer Stash" message, not "something went wrong".
  const dir = path.join(tmp, 'renamed');
  const m = addMedia(path.join(dir, 'r.mp4'), { size: 2001 });
  const s = newStash(88, { label: 99 });
  s.scene({ title: 'Renamed', rating: 100 }, [s.file(s.folder(dir), 'r.mp4', 2001)]);
  s.db.exec('ALTER TABLE scenes_files RENAME COLUMN "primary" TO is_primary');
  s.close();
  const st = await open(s.file_);
  assert.strictEqual(st.state, 'failed');
  assert.deepStrictEqual(st.error, { code: 'STASH_TOO_NEW', message: MESSAGES.STASH_TOO_NEW });
  assert.strictEqual(row(m).user_notes, '');
  assert.strictEqual(row(m).user_rating, 0);
});
