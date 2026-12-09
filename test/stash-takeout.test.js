/**
 * Take out a Stash import (lib/stash/takeout.js, job.takeOutPreview /
 * takeOut, the routes): an untouched library goes back to its exact
 * snapshot (but the files "Add them to Vault" added); everything the user
 * changed since stays; counts subtract only what was added, never below
 * zero; two libraries, one taken out; take out then import again; cancel
 * midway then again converges; locked refuses; nothing to take out.
 */

'use strict';

require('./helpers/no-real-lm');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-stash-takeout-'));
process.env.VAULT_DB = path.join(tmp, 'library.db');
process.env.VAULT_SETTINGS_FILE = path.join(tmp, 'settings.json');
process.env.VAULT_THUMBS = path.join(tmp, 'thumbs');
process.env.VAULT_OFFLINE = '1';
process.env.VAULT_STAGE_NO_MPV = '1';
process.env.VAULT_DISABLE_NATIVE_PICKER = '1';
process.env.VAULT_STASH_HOME = path.join(tmp, 'home');
delete process.env.VAULT_DB_PASSWORD;

const db = require('../lib/database');
const vault = require('../lib/vault');
const job = require('../lib/stash/job');
const people = require('../lib/stash/people');
const takeout = require('../lib/stash/takeout');
const fileLinks = require('../lib/faces/file-links');
const { makeStash, cleanTemp } = require('./helpers/stash-fixture');
const { encodeJpeg } = require('../lib/faces/jpeg');
const { app } = require('../server/index');

const jpeg = () => {
  const w = 24; const h = 24; const data = new Uint8Array(w * h * 3);
  for (let i = 0; i < data.length; i++) data[i] = (i * 13) % 256;
  return encodeJpeg({ width: w, height: h, data }, 90);
};
const PIC = 'e'.repeat(32);
let server, base;
let haveFfmpeg = true;

test.before(async () => {
  db.init();
  require('../lib/gamify-tally').install(db.get(), { force: true });
  require('../lib/stash/log').ensure(db.get());
  job._setForTest({ tempRoot: tmp });
  job.setPeopleHandler(people.importPeople);
  people._setForTest({ decode: async () => jpeg() });
  try { await require('../lib/faces/frames').decodeImageBuffer(jpeg(), { maxSide: 64, format: 'jpeg' }); } catch { haveFfmpeg = false; }
  if (!haveFfmpeg) job._setForTest({ coverWriter: async () => {} });
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  vault._locked = false;
  await job.close();
  await new Promise((resolve) => server.close(resolve));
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
const sourceOf = (name) => takeout.listImports().find((i) => i.name === name).source;

/** Everything an import writes (media: the user columns of these rows). */
function snapshot(mediaIds) {
  const rows = (sql, ...a) => d().prepare(sql).all(...a);
  const coverDir = path.join(process.env.VAULT_THUMBS, 'studios');
  return {
    media: rows(`SELECT id, user_notes, user_rating, view_count, last_viewed_at, last_position, done_count, last_done_at, studio_id
      FROM media WHERE id IN (${mediaIds.join(',')}) ORDER BY id`),
    studios: rows('SELECT * FROM studios ORDER BY id'),
    covers: fs.existsSync(coverDir) ? fs.readdirSync(coverDir).sort() : [],
    people: rows('SELECT id, name, aliases, urls, description, notes, born, favorite, hidden, measurements FROM face_people ORDER BY id'),
    links: rows('SELECT media_id, person_id, source FROM media_people ORDER BY media_id, person_id'),
    pictures: rows('SELECT person_id, pack_id FROM face_pack_pictures ORDER BY person_id'),
    collections: rows('SELECT id, name, kind, parent_id FROM collections ORDER BY id'),
    items: rows('SELECT collection_id, media_id, position FROM collection_items ORDER BY collection_id, position'),
    searches: rows('SELECT id, name, search_text, filters FROM saved_searches ORDER BY id'),
    quick: rows('SELECT id, text, color FROM saved_notes ORDER BY id'),
    log: ['stash_import_items', 'stash_import_media', 'stash_import_links', 'stash_import_coll_items', 'stash_import_runs']
      .map((t) => rows(`SELECT COUNT(*) AS n FROM ${t}`)[0].n),
    tally: rows('SELECT kind, k, n FROM gamify_tally WHERE n != 0 ORDER BY kind, k'),
  };
}

/** A Stash library over files in its own folder, with its own identity. */
function library(tag, fn) {
  const file = path.join(tmp, `stash-${tag}-${++sn}.sqlite`);
  const s = makeStash(file);
  const dir = path.join(tmp, tag);
  s.fo = s.folder(dir);
  s.db.prepare('UPDATE folders SET created_at = ? WHERE id = ?').run(`2026-07-07T00:00:00Z#${tag}#${sn}`, s.fo);
  s.dir = dir;
  s.at = (name, size) => s.file(s.fo, name, size);
  fn(s);
  s.close();
  return file;
}

/* ── An untouched library goes back exactly ────────────────────────────── */

test('import then take out, untouched: every table back to its snapshot (files added by "Add them to Vault" stay)', async () => {
  const dir = path.join(tmp, 'U');
  const ids = {};
  ids.a = addMedia(path.join(dir, 'a.mp4'), { filesize_bytes: 11, user_notes: JSON.stringify([{ text: 'mine', timestamp: 'x' }]), view_count: 2, last_viewed_at: '2025-01-01 00:00:00' });
  ids.b = addMedia(path.join(dir, 'b.mp4'), { filesize_bytes: 12 });
  ids.c = addMedia(path.join(dir, 'c.mp4'), { filesize_bytes: 13 });
  ids.e = addMedia(path.join(dir, 'e.mp4'), { filesize_bytes: 14 });
  d().prepare('UPDATE media SET dupe_group = ? WHERE id IN (?, ?)').run(ids.c, ids.c, ids.e);
  const ownStudio = Number(d().prepare("INSERT INTO studios (name, name_key, created_at, updated_at) VALUES ('Already Here', 'already here', 'x', 'x')").run().lastInsertRowid);
  fileLinks.ensurePerson({ name: 'Known Person' });
  d().prepare("INSERT INTO saved_notes (text, color, sort_order) VALUES ('PMV', '#fff', 0)").run();
  // A file only Stash has, on this computer: "Add them to Vault" adds it.
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'new.mp4'), Buffer.alloc(15));

  const file = library('U', (s) => {
    s.db.prepare('UPDATE folders SET path = ? WHERE id = ?').run(dir, s.fo);
    const pmv = s.tag('PMV');
    const beach = s.tag('Beach');
    const made = s.studio({ name: 'Made By Import', image_blob: PIC, aliases: ['MBI'], urls: ['https://example.com/m'] });
    const here = s.studio({ name: 'already here' });
    s.blob(PIC, jpeg());
    const alice = s.performer({ name: 'Alice Takeout', image_blob: PIC });
    const known = s.performer({ name: 'Known Person' });
    const sa = s.scene({ title: 'Scene A', details: 'about a', rating: 80, resume_time: 12, studio_id: made, tags: [pmv, beach], performers: [alice, known],
      plays: ['2026-07-12T18:24:02Z', '2026-07-13T18:24:02Z'], os: ['2026-07-12T20:00:00Z'] }, [s.at('a.mp4', 11)]);
    const sb = s.scene({ title: 'Scene B', rating: 40, studio_id: here, tags: [pmv], performers: [alice], plays: ['2026-07-12T18:24:02Z'] }, [s.at('b.mp4', 12)]);
    s.scene({ title: 'Shared', details: 'dupes', tags: [beach] }, [s.at('c.mp4', 13), s.at('e.mp4', 14)]);
    s.scene({ title: 'New one', rating: 100, tags: [pmv], performers: [known] }, [s.at('new.mp4', 15)]);
    s.group('Series', [[sa, 1], [sb, 2]]);
    s.filter('Beach walks', 'SCENES', { q: 'beach' }, {});
  });

  // Add them to Vault first (the new file), then the import.
  await job.open({ file });
  await settle(['ready']);
  job.addMissing();
  await settle(['ready']);
  const newId = d().prepare('SELECT id FROM media WHERE filepath = ?').get(path.join(dir, 'new.mp4')).id;
  const before = snapshot([ids.a, ids.b, ids.c, ids.e]);
  const newBefore = d().prepare('SELECT user_notes, user_rating, view_count, done_count, studio_id FROM media WHERE id = ?').get(newId);
  job.apply({});
  const r = (await settle(['done'])).result;
  assert.ok(r.files >= 4 && r.studios.created === 1 && r.people.created === 1 && r.collections.created === 1 && r.savedSearches.added === 1, JSON.stringify(r));
  assert.notDeepStrictEqual(snapshot([ids.a, ids.b, ids.c, ids.e]), before);

  const list = takeout.listImports();
  const imp = list.find((i) => i.name === path.basename(file));
  assert.ok(imp && imp.files >= 5 && imp.people === 2 && imp.firstAt && imp.lastAt, JSON.stringify(list));

  const imported = snapshot([ids.a, ids.b, ids.c, ids.e, newId]);
  const pv = await preview(imp.source);
  assert.deepStrictEqual(snapshot([ids.a, ids.b, ids.c, ids.e, newId]), imported, 'the preview wrote nothing');
  assert.strictEqual(pv.studios.removed, 1);
  assert.strictEqual(pv.people.removed, 1, 'Alice; Known Person was there before: kept, links removed');
  assert.strictEqual(pv.collections.removed, 1);
  assert.strictEqual(pv.folder.removed, 1);
  assert.strictEqual(pv.savedSearches.removed, 1);
  assert.strictEqual(pv.quickNotes.removed, 1, 'Beach (PMV was there before)');
  assert.ok(pv.notes.removed > 0 && pv.notes.kept === 0);

  const out = await takeOutAll(imp.source);
  assert.deepStrictEqual(out, pv, 'the run did what the preview said');
  const after = snapshot([ids.a, ids.b, ids.c, ids.e]);
  assert.deepStrictEqual(after, before);
  assert.deepStrictEqual(d().prepare('SELECT user_notes, user_rating, view_count, done_count, studio_id FROM media WHERE id = ?').get(newId), newBefore, 'the added file stays, as it was added');
  assert.ok(d().prepare('SELECT 1 FROM studios WHERE id = ?').get(ownStudio));
  assert.deepStrictEqual(takeout.listImports().filter((i) => i.source === imp.source), []);
  // The stats tallies agree with a recount.
  const tally = d().prepare('SELECT kind, k, n FROM gamify_tally WHERE n != 0 ORDER BY kind, k').all();
  require('../lib/gamify-tally').install(d(), { force: true });
  assert.deepStrictEqual(d().prepare('SELECT kind, k, n FROM gamify_tally WHERE n != 0 ORDER BY kind, k').all(), tally);
  await job.close();
});

/* ── What the user changed stays ───────────────────────────────────────── */

test('what the user changed since stays; the rest goes; counts never go below zero', async () => {
  const dir = path.join(tmp, 'K');
  const a = addMedia(path.join(dir, 'k1.mp4'), { filesize_bytes: 21 });
  const b = addMedia(path.join(dir, 'k2.mp4'), { filesize_bytes: 22 });
  const c = addMedia(path.join(dir, 'k3.mp4'), { filesize_bytes: 23 });
  const e = addMedia(path.join(dir, 'k4.mp4'), { filesize_bytes: 24 });
  const other = addMedia(path.join(dir, 'other.mp4'), { filesize_bytes: 25 });
  const file = library('K', (s) => {
    s.db.prepare('UPDATE folders SET path = ? WHERE id = ?').run(dir, s.fo);
    const st1 = s.studio({ name: 'Edited Studio' });
    const st2 = s.studio({ name: 'Reassigned Away' });
    const faced = s.performer({ name: 'Got A Face' });
    const plain = s.performer({ name: 'Plain Person' });
    const s1 = s.scene({ title: 'K one', details: 'note to edit', rating: 60, studio_id: st1, performers: [faced], plays: ['2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z', '2026-01-03T00:00:00Z'] }, [s.at('k1.mp4', 21)]);
    const s2 = s.scene({ title: 'K two', rating: 80, studio_id: st2, performers: [plain], plays: ['2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z'], os: ['2026-01-01T00:00:00Z'] }, [s.at('k2.mp4', 22)]);
    s.scene({ title: 'K three', rating: 20, resume_time: 30 }, [s.at('k3.mp4', 23)]);
    s.scene({ title: 'K four' }, [s.at('k4.mp4', 24)]);
    s.group('Touched group', [[s1, 1], [s2, 2]]);
    s.filter('Renamed later', 'SCENES', { q: 'k' }, {});
  });
  await importAll(file);
  const src = sourceOf(path.basename(file));
  const pid = (n) => d().prepare('SELECT id FROM face_people WHERE name = ?').get(n).id;

  // The user's changes.
  const notes = JSON.parse(d().prepare('SELECT user_notes FROM media WHERE id = ?').get(a).user_notes);
  notes[0].text += ' (edited)';
  d().prepare('UPDATE media SET user_notes = ? WHERE id = ?').run(JSON.stringify(notes), a);
  d().prepare('UPDATE media SET user_rating = 5 WHERE id = ?').run(b);              // rating changed
  const mine = Number(d().prepare("INSERT INTO studios (name, name_key, created_at, updated_at) VALUES ('Mine', 'mine', 'x', 'x')").run().lastInsertRowid);
  d().prepare('UPDATE media SET studio_id = ? WHERE id = ?').run(mine, b);           // studio re-assigned
  require('../lib/studios').update(d().prepare("SELECT id FROM studios WHERE name = 'Edited Studio'").get().id, { notes: 'my words' });
  d().prepare("INSERT INTO face_groups (media_id, best_bbox, model, cluster_id, created_at) VALUES (?, '[0,0,1,1]', 'm', ?, 'x')").run(a, pid('Got A Face'));
  const coll = d().prepare("SELECT id FROM collections WHERE name = 'Touched group'").get().id;
  db.addToCollection(coll, [other]);                                                // a file the user added
  d().prepare("UPDATE saved_searches SET name = 'My name for it' WHERE name = 'Renamed later'").run();
  d().prepare('UPDATE media SET view_count = 0, last_viewed_at = NULL WHERE id = ?').run(b);   // views reset by the user
  d().prepare('UPDATE media SET view_count = view_count + 4 WHERE id = ?').run(a);              // watched 4 more times

  const pv = await preview(src);
  const out = await takeOutAll(src);
  assert.deepStrictEqual(out, pv);
  const row = (id) => d().prepare('SELECT * FROM media WHERE id = ?').get(id);
  assert.deepStrictEqual(JSON.parse(row(a).user_notes).map((n) => n.text), ['K one\nnote to edit (edited)'], 'the edited note stays');
  assert.strictEqual(out.notes.kept, 1);
  assert.strictEqual(row(b).user_rating, 5, 'a changed rating stays');
  assert.strictEqual(row(c).user_rating, 0, 'an untouched rating goes');
  assert.strictEqual(row(c).last_position, 0);
  assert.strictEqual(row(b).studio_id, mine, 'a re-assigned studio stays');
  assert.ok(d().prepare("SELECT 1 FROM studios WHERE name = 'Edited Studio'").get(), 'an edited studio stays');
  assert.strictEqual(row(a).studio_id, null, 'its assignment by the import goes');
  assert.ok(!d().prepare("SELECT 1 FROM studios WHERE name = 'Reassigned Away'").get(), 'a made studio no file uses goes');
  assert.ok(d().prepare("SELECT 1 FROM face_people WHERE name = 'Got A Face'").get(), 'a person who got a face stays');
  assert.ok(!d().prepare("SELECT 1 FROM face_people WHERE name = 'Plain Person'").get(), 'a person with no face goes');
  assert.strictEqual(d().prepare("SELECT COUNT(*) AS n FROM media_people WHERE source = 'stash'").get().n, 0, 'every link the import added goes');
  assert.ok(d().prepare('SELECT 1 FROM collections WHERE id = ?').get(coll), 'a collection with a file the user added stays');
  assert.ok(d().prepare("SELECT 1 FROM saved_searches WHERE name = 'My name for it'").get(), 'a renamed saved search stays');
  assert.strictEqual(row(a).view_count, 4, 'only the 3 added views go, the 4 watched since stay');
  assert.strictEqual(row(b).view_count, 0, 'never below zero');
  assert.strictEqual(row(b).done_count, 0);
  assert.strictEqual(row(e).user_notes, '');
  assert.deepStrictEqual([out.ratings.kept, out.studioOnFiles.kept, out.people.kept, out.studios.kept, out.collections.kept, out.savedSearches.kept], [1, 1, 1, 1, 1, 1]);
  void other;
});

/* ── Two libraries; again; cancel; locked; nothing ─────────────────────── */

test('two Stash libraries: taking one out leaves the other as it was', async () => {
  const dirA = path.join(tmp, 'TA');
  const dirB = path.join(tmp, 'TB');
  const a = addMedia(path.join(dirA, 'ta.mp4'), { filesize_bytes: 31 });
  const b = addMedia(path.join(dirB, 'tb.mp4'), { filesize_bytes: 32 });
  const fa = library('TA', (s) => { s.db.prepare('UPDATE folders SET path = ? WHERE id = ?').run(dirA, s.fo); s.scene({ title: 'TA', rating: 60, details: 'x' }, [s.at('ta.mp4', 31)]); });
  const fb = library('TB', (s) => { s.db.prepare('UPDATE folders SET path = ? WHERE id = ?').run(dirB, s.fo); s.scene({ title: 'TB', rating: 100, details: 'y' }, [s.at('tb.mp4', 32)]); });
  await importAll(fa);
  await importAll(fb);
  const bRow = d().prepare('SELECT user_notes, user_rating FROM media WHERE id = ?').get(b);
  const bLog = d().prepare('SELECT COUNT(*) AS n FROM stash_import_media WHERE media_id = ?').get(b).n;
  await takeOutAll(sourceOf(path.basename(fa)));
  assert.strictEqual(d().prepare('SELECT user_rating FROM media WHERE id = ?').get(a).user_rating, 0);
  assert.deepStrictEqual(d().prepare('SELECT user_notes, user_rating FROM media WHERE id = ?').get(b), bRow);
  assert.strictEqual(d().prepare('SELECT COUNT(*) AS n FROM stash_import_media WHERE media_id = ?').get(b).n, bLog);
  assert.ok(takeout.listImports().some((i) => i.name === path.basename(fb)));
});

test('take out, then import again: like a first import', async () => {
  const dir = path.join(tmp, 'AG');
  const m = addMedia(path.join(dir, 'ag.mp4'), { filesize_bytes: 41 });
  const f = library('AG', (s) => {
    s.db.prepare('UPDATE folders SET path = ? WHERE id = ?').run(dir, s.fo);
    s.scene({ title: 'Again', details: 'd', rating: 60, studio_id: s.studio({ name: 'Again Studio' }), plays: ['2026-01-01T00:00:00Z'] }, [s.at('ag.mp4', 41)]);
  });
  const first = await importAll(f);
  await takeOutAll(sourceOf(path.basename(f)));
  const second = await importAll(f);
  assert.deepStrictEqual(second, first);
  assert.strictEqual(d().prepare('SELECT view_count FROM media WHERE id = ?').get(m).view_count, 1);
});

test('cancel in the middle of a take out, then again: it converges to the untouched snapshot', async () => {
  const dir = path.join(tmp, 'CX');
  const ids = [];
  d().transaction(() => { for (let i = 0; i < 260; i++) ids.push(addMedia(path.join(dir, `cx${i}.mp4`), { filesize_bytes: 5000 + i })); })();
  const before = snapshot(ids);
  const f = library('CX', (s) => {
    s.db.prepare('UPDATE folders SET path = ? WHERE id = ?').run(dir, s.fo);
    s.db.transaction(() => { for (let i = 0; i < 260; i++) s.scene({ title: `CX ${i}`, details: 'd', rating: 60, plays: ['2026-01-01T00:00:00Z'] }, [s.at(`cx${i}.mp4`, 5000 + i)]); })();
  });
  await importAll(f);
  const src = sourceOf(path.basename(f));
  let calls = 0;
  job._setForTest({ sliceMs: 0, yieldFn: async () => { if (++calls === 2) job.cancel(); await new Promise((r) => setImmediate(r)); } });
  try {
    await job.takeOut(src);
    const st = await settle(['canceled']);
    assert.ok(st.takeout.result.files > 0 && st.takeout.result.files < 260, `part way: ${st.takeout.result.files}`);
  } finally {
    job._setForTest({ sliceMs: undefined, yieldFn: undefined });
  }
  await takeOutAll(src);
  assert.deepStrictEqual(snapshot(ids), before);
});

test('locked: refused; nothing imported: nothing to take out (also over HTTP)', async () => {
  await assert.rejects(job.takeOut('0123456789abcdef'), { code: 'STASH_NO_IMPORT' });
  await assert.rejects(job.takeOutPreview('not a source'), { code: 'STASH_NO_IMPORT' });
  const post = (p, body) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
  let r = await post('/api/stash/takeout', { source: '0123456789abcdef' });
  assert.strictEqual(r.status, 404);
  assert.strictEqual((await r.json()).code, 'STASH_NO_IMPORT');
  assert.strictEqual((await post('/api/stash/takeout/preview', { source: '../x' })).status, 400);
  const list = await (await fetch(base + '/api/stash/imports')).json();
  assert.ok(Array.isArray(list.imports));
  // Something to take out, then lock.
  const dir = path.join(tmp, 'LK');
  addMedia(path.join(dir, 'lk.mp4'), { filesize_bytes: 51 });
  const f = library('LK', (s) => { s.db.prepare('UPDATE folders SET path = ? WHERE id = ?').run(dir, s.fo); s.scene({ title: 'LK', rating: 60 }, [s.at('lk.mp4', 51)]); });
  await importAll(f);
  const src = sourceOf(path.basename(f));
  // Over HTTP: preview then take out.
  r = await post('/api/stash/takeout/preview', { source: src });
  assert.strictEqual(r.status, 200);
  await settle(['previewed']);
  assert.strictEqual(job.status().takeout.preview.ratings.removed, 1);
  vault._locked = true;
  try {
    await assert.rejects(job.takeOut(src), { code: 'VAULT_LOCKED' });
    assert.strictEqual((await post('/api/stash/takeout', { source: src })).status, 423);
    assert.strictEqual((await fetch(base + '/api/stash/imports')).status, 423);
  } finally {
    vault._locked = false;
  }
  r = await post('/api/stash/takeout', { source: src });
  assert.strictEqual(r.status, 200);
  assert.strictEqual((await settle(['done'])).takeout.result.ratings.removed, 1);
});

test('people the import made and the user changed since are kept (renamed, notes, favorite, hidden, measurements); untouched goes', async () => {
  const dir = path.join(tmp, 'PE');
  const names = ['Renamed P', 'Notes P', 'Favorite P', 'Hidden P', 'Measured P', 'Untouched P'];
  const ids = names.map((n, i) => addMedia(path.join(dir, `pe${i}.mp4`), { filesize_bytes: 600 + i }));
  const f = library('PE', (s) => {
    s.db.prepare('UPDATE folders SET path = ? WHERE id = ?').run(dir, s.fo);
    names.forEach((n, i) => {
      const p = s.performer({ name: n, measurements: '34-26-36' });
      s.scene({ title: `pe ${i}`, performers: [p] }, [s.at(`pe${i}.mp4`, 600 + i)]);
    });
  });
  await importAll(f);
  const src = sourceOf(path.basename(f));
  const pid = (n) => d().prepare('SELECT id FROM face_people WHERE name = ?').get(n).id;
  const renamed = pid('Renamed P');
  d().prepare("UPDATE face_people SET name = 'My Own Name', name_key = 'my own name' WHERE id = ?").run(renamed);
  d().prepare("UPDATE face_people SET notes = 'my note' WHERE id = ?").run(pid('Notes P'));
  d().prepare('UPDATE face_people SET favorite = 1 - favorite WHERE id = ?').run(pid('Favorite P'));
  d().prepare('UPDATE face_people SET hidden = 1 WHERE id = ?').run(pid('Hidden P'));
  d().prepare("UPDATE face_people SET measurements = '36-24-36' WHERE id = ?").run(pid('Measured P'));

  const pv = await preview(src);
  assert.deepStrictEqual(pv.people, { removed: 1, kept: 5 });
  const out = await takeOutAll(src);
  assert.deepStrictEqual(out.people, { removed: 1, kept: 5 });
  const left = d().prepare('SELECT name FROM face_people WHERE name IN (?, ?, ?, ?, ?, ?, ?)').all('My Own Name', ...names).map((r) => r.name).sort();
  assert.deepStrictEqual(left, ['Favorite P', 'Hidden P', 'Measured P', 'My Own Name', 'Notes P']);
  assert.strictEqual(d().prepare(`SELECT COUNT(*) AS n FROM media_people WHERE media_id IN (${ids.join(',')})`).get().n, 0, 'their import links go all the same');
});

test('a person logged before the details snapshot existed is kept (cannot tell)', async () => {
  const dir = path.join(tmp, 'PO');
  addMedia(path.join(dir, 'po.mp4'), { filesize_bytes: 701 });
  const f = library('PO', (s) => {
    s.db.prepare('UPDATE folders SET path = ? WHERE id = ?').run(dir, s.fo);
    s.scene({ title: 'po', performers: [s.performer({ name: 'Old Log Person' })] }, [s.at('po.mp4', 701)]);
  });
  await importAll(f);
  const src = sourceOf(path.basename(f));
  d().prepare("UPDATE stash_import_items SET value = NULL WHERE source = ? AND kind = 'person-created'").run(src);
  const out = await takeOutAll(src);
  assert.deepStrictEqual(out.people, { removed: 0, kept: 1 });
  assert.ok(d().prepare("SELECT 1 FROM face_people WHERE name = 'Old Log Person'").get());
});

/* ── Collections and the folder: any change by the user keeps them ─────── */

test('the Stash groups folder renamed, a collection with a file removed, reordered or described: each kept', async () => {
  // A fresh folder for this library: earlier tests' folders out of the way.
  for (const c of d().prepare("SELECT id FROM collections WHERE kind = 'folder'").all()) db.deleteCollection(c.id);
  const dir = path.join(tmp, 'CF');
  const ids = [];
  for (let i = 0; i < 10; i++) ids.push(addMedia(path.join(dir, `cf${i}.mp4`), { filesize_bytes: 800 + i }));
  const f = library('CF', (s) => {
    s.db.prepare('UPDATE folders SET path = ? WHERE id = ?').run(dir, s.fo);
    const sc = ids.map((_, i) => s.scene({ title: `cf ${i}` }, [s.at(`cf${i}.mp4`, 800 + i)]));
    s.group('Removed from', [[sc[0], 1], [sc[1], 2]]);
    s.group('Reordered', [[sc[2], 1], [sc[3], 2], [sc[7], 3], [sc[8], 4]]);   // four files: a move in the middle
    s.group('Described', [[sc[4], 1]]);
    s.group('Untouched', [[sc[5], 1], [sc[6], 2]]);
  });
  await importAll(f);
  const src = sourceOf(path.basename(f));
  const coll = (n) => d().prepare('SELECT id FROM collections WHERE name = ?').get(n).id;
  const folderId = d().prepare("SELECT id FROM collections WHERE kind = 'folder' AND name = 'Stash groups'").get().id;
  d().prepare('DELETE FROM collection_items WHERE collection_id = ? AND media_id = ?').run(coll('Removed from'), ids[1]);
  // The user moves the third file before the second (first and last stay where they were).
  const order = d().prepare('SELECT media_id, position FROM collection_items WHERE collection_id = ? ORDER BY position').all(coll('Reordered'));
  assert.strictEqual(order.length, 4);
  d().prepare('UPDATE collection_items SET position = ? WHERE collection_id = ? AND media_id = ?').run(order[2].position, coll('Reordered'), order[1].media_id);
  d().prepare('UPDATE collection_items SET position = ? WHERE collection_id = ? AND media_id = ?').run(order[1].position, coll('Reordered'), order[2].media_id);
  d().prepare("UPDATE collections SET description = 'mine' WHERE id = ?").run(coll('Described'));
  d().prepare("UPDATE collections SET name = 'My Stash folder' WHERE id = ?").run(folderId);

  const pv = await preview(src);
  assert.deepStrictEqual({ c: pv.collections, f: pv.folder }, { c: { removed: 1, kept: 3 }, f: { removed: 0, kept: 1 } });
  const out = await takeOutAll(src);
  assert.deepStrictEqual({ c: out.collections, f: out.folder }, { c: { removed: 1, kept: 3 }, f: { removed: 0, kept: 1 } });
  assert.ok(d().prepare('SELECT 1 FROM collections WHERE id = ?').get(folderId), 'the renamed folder stays');
  for (const n of ['Removed from', 'Reordered', 'Described']) assert.ok(d().prepare('SELECT 1 FROM collections WHERE name = ?').get(n), `${n} stays`);
  assert.ok(!d().prepare("SELECT 1 FROM collections WHERE name = 'Untouched'").get());
});

test('a renamed folder alone (its collections untouched and taken out) stays; one logged before the snapshot existed stays', async () => {
  for (const c of d().prepare("SELECT id FROM collections WHERE kind = 'folder'").all()) db.deleteCollection(c.id);
  const dir = path.join(tmp, 'CG');
  const a = addMedia(path.join(dir, 'cg.mp4'), { filesize_bytes: 901 });
  const f = library('CG', (s) => {
    s.db.prepare('UPDATE folders SET path = ? WHERE id = ?').run(dir, s.fo);
    s.group('Only one', [[s.scene({ title: 'cg' }, [s.at('cg.mp4', 901)]), 1]]);
  });
  await importAll(f);
  const src = sourceOf(path.basename(f));
  const folderId = d().prepare("SELECT id FROM collections WHERE kind = 'folder' AND name = 'Stash groups'").get().id;
  d().prepare("UPDATE collections SET name = 'Renamed folder' WHERE id = ?").run(folderId);
  const out = await takeOutAll(src);
  assert.deepStrictEqual({ c: out.collections, f: out.folder }, { c: { removed: 1, kept: 0 }, f: { removed: 0, kept: 1 } });
  assert.ok(d().prepare('SELECT 1 FROM collections WHERE id = ?').get(folderId));
  db.deleteCollection(folderId);
  // Logged before the folder snapshot existed: kept.
  const f2 = library('CH', (s) => {
    s.db.prepare('UPDATE folders SET path = ? WHERE id = ?').run(dir, s.fo);
    s.group('Again one', [[s.scene({ title: 'cg' }, [s.at('cg.mp4', 901)]), 1]]);
  });
  await importAll(f2);
  const src2 = sourceOf(path.basename(f2));
  d().prepare("UPDATE stash_import_items SET value = NULL WHERE source = ? AND kind = 'folder-created'").run(src2);
  const out2 = await takeOutAll(src2);
  assert.deepStrictEqual(out2.folder, { removed: 0, kept: 1 });
  void a;
});

/* ── Two different Stash libraries holding the same file ──────────────── */

/** Library 1 and library 2 over one shared file (and one of their own each). */
async function shared(tag, { sameText = false, samePerson = true } = {}) {
  const dir = path.join(tmp, tag);
  const fileId = addMedia(path.join(dir, 'shared.mp4'), { filesize_bytes: 1001, view_count: 1, last_viewed_at: '2025-05-05 05:05:05' });
  const mk = (n, extra) => library(`${tag}${n}`, (s) => {
    s.db.prepare('UPDATE folders SET path = ? WHERE id = ?').run(dir, s.fo);
    const t = s.tag(n === 1 ? 'Tag one' : 'Tag two');
    const p = s.performer({ name: samePerson ? `${tag} Person` : `${tag} Person ${n}` });
    s.scene({ title: sameText ? 'Same title' : `Library ${n} title`, tags: sameText ? [] : [t], performers: [p], ...extra }, [s.at('shared.mp4', 1001)]);
  });
  const before = snapshot([fileId]);
  const l1 = mk(1, { rating: 80, resume_time: 11, plays: ['2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z'], os: ['2026-01-02T00:00:00Z'] });
  const l2 = mk(2, { rating: 20, resume_time: 22, plays: ['2026-02-01T00:00:00Z', '2026-02-02T00:00:00Z', '2026-02-03T00:00:00Z'], os: ['2026-02-01T00:00:00Z', '2026-02-03T00:00:00Z'] });
  return { fileId, before, l1, l2 };
}
const row = (id) => d().prepare('SELECT * FROM media WHERE id = ?').get(id);
const notes = (id) => JSON.parse(row(id).user_notes || '[]').map((n) => n.text);

test('two libraries, one shared file: each keeps its own notes, counts and links; library 2 out, then library 1 out: the snapshot', async () => {
  const { fileId, before, l1, l2 } = await shared('SH');
  await importAll(l1);
  const n1 = notes(fileId);
  assert.deepStrictEqual(n1, ['Library 1 title', 'Tag one']);
  const r2 = await importAll(l2);
  assert.deepStrictEqual([r2.detailsNotes, r2.tagsNotes], [{ added: 1, updated: 0 }, { added: 1, updated: 0 }], 'never rewrites library 1');
  assert.deepStrictEqual(notes(fileId), ['Library 1 title', 'Tag one', 'Library 2 title', 'Tag two']);
  assert.strictEqual(row(fileId).view_count, 1 + 2 + 3, 'two different libraries: separate histories, both added');
  assert.strictEqual(row(fileId).done_count, 1 + 2);
  assert.strictEqual(row(fileId).user_rating, 4, 'the first library set it; the second sets nothing');
  assert.strictEqual(row(fileId).last_position, 11);

  await takeOutAll(sourceOf(path.basename(l2)));
  assert.deepStrictEqual(notes(fileId), n1, 'library 1 notes intact');
  assert.strictEqual(row(fileId).view_count, 3);
  assert.strictEqual(row(fileId).done_count, 1);
  assert.strictEqual(row(fileId).user_rating, 4);
  assert.strictEqual(row(fileId).last_position, 11);
  const person = d().prepare("SELECT id FROM face_people WHERE name = 'SH Person'").get();
  assert.ok(person, 'library 1 made the person');
  assert.ok(d().prepare('SELECT 1 FROM media_people WHERE media_id = ? AND person_id = ?').get(fileId, person.id), 'library 1 link stays');
  assert.ok(takeout.listImports().some((i) => i.name === path.basename(l1)));

  await takeOutAll(sourceOf(path.basename(l1)));
  assert.deepStrictEqual(snapshot([fileId]), before);
});

test('two libraries, one shared file, the other order: library 1 out, then library 2 out: the snapshot', async () => {
  const { fileId, before, l1, l2 } = await shared('SR');
  await importAll(l1);
  await importAll(l2);
  await takeOutAll(sourceOf(path.basename(l1)));
  assert.deepStrictEqual(notes(fileId), ['Library 2 title', 'Tag two'], 'library 2 notes intact');
  assert.strictEqual(row(fileId).view_count, 1 + 3);
  assert.strictEqual(row(fileId).done_count, 2);
  assert.strictEqual(row(fileId).user_rating, 0, 'the rating was library 1s: it goes with it');
  const person = d().prepare("SELECT id FROM face_people WHERE name = 'SR Person'").get();
  assert.ok(person, 'the person library 2 still links stays');
  assert.ok(d().prepare('SELECT 1 FROM media_people WHERE media_id = ? AND person_id = ?').get(fileId, person.id), 'and so does their link');
  await takeOutAll(sourceOf(path.basename(l2)));
  assert.deepStrictEqual(snapshot([fileId]), before);
});

test('two libraries with the identical note: the second finds it; taking out the first hands it over; both out: the snapshot', async () => {
  const { fileId, before, l1, l2 } = await shared('SI', { sameText: true });
  await importAll(l1);
  const r2 = await importAll(l2);
  assert.deepStrictEqual(r2.detailsNotes, { added: 0, updated: 0 });
  assert.deepStrictEqual(notes(fileId), ['Same title']);
  await takeOutAll(sourceOf(path.basename(l1)));
  assert.deepStrictEqual(notes(fileId), ['Same title'], 'library 2 still has it');
  await takeOutAll(sourceOf(path.basename(l2)));
  assert.deepStrictEqual(snapshot([fileId]), before);
});

test('an older log (rows keyed by file and kind only) is moved to the per-library table without losing a row', () => {
  const Database = require('better-sqlite3');
  const file = path.join(tmp, 'oldlog.db');
  const o = new Database(file);
  o.exec(`CREATE TABLE media (id INTEGER PRIMARY KEY, created_at TEXT);
    CREATE TABLE stash_import_media (media_id INTEGER NOT NULL, kind TEXT NOT NULL, value TEXT, stamp TEXT, updated_at TEXT NOT NULL, source TEXT, PRIMARY KEY (media_id, kind));
    INSERT INTO stash_import_media VALUES (1, 'views', '3', NULL, 'x', 'aaaaaaaaaaaaaaaa'), (1, 'rating', '4', NULL, 'x', NULL), (2, 'tags', 'h', NULL, 'x', 'bbbbbbbbbbbbbbbb');`);
  require('../lib/stash/log').ensure(o);
  const rows = o.prepare('SELECT source, media_id, kind, value FROM stash_import_media ORDER BY media_id, kind').all();
  assert.deepStrictEqual(rows, [
    { source: '', media_id: 1, kind: 'rating', value: '4' },
    { source: 'aaaaaaaaaaaaaaaa', media_id: 1, kind: 'views', value: '3' },
    { source: 'bbbbbbbbbbbbbbbb', media_id: 2, kind: 'tags', value: 'h' },
  ]);
  const pk = o.prepare('PRAGMA table_info(stash_import_media)').all().filter((c) => c.pk).sort((a, b) => a.pk - b.pk).map((c) => c.name);
  assert.deepStrictEqual(pk, ['source', 'media_id', 'kind']);
  o.close();
});

test('many links: the links step pages by key and takes every one out', async () => {
  const dir = path.join(tmp, 'ML');
  const ids = [];
  d().transaction(() => { for (let i = 0; i < 1300; i++) ids.push(addMedia(path.join(dir, `ml${i}.mp4`), { filesize_bytes: 20000 + i })); })();
  const f = library('ML', (s) => {
    s.db.prepare('UPDATE folders SET path = ? WHERE id = ?').run(dir, s.fo);
    const p1 = s.performer({ name: 'Many Links One' });
    const p2 = s.performer({ name: 'Many Links Two' });
    s.db.transaction(() => { for (let i = 0; i < 1300; i++) s.scene({ title: `ml ${i}`, performers: i % 2 ? [p1, p2] : [p1] }, [s.at(`ml${i}.mp4`, 20000 + i)]); })();
  });
  await importAll(f);
  const added = d().prepare("SELECT COUNT(*) AS n FROM media_people WHERE source = 'stash'").get().n;
  assert.ok(added >= 1950);
  const pv = await preview(sourceOf(path.basename(f)));
  assert.strictEqual(pv.links.removed, 1950);
  const out = await takeOutAll(sourceOf(path.basename(f)));
  assert.strictEqual(out.links.removed, 1950);
  assert.strictEqual(d().prepare(`SELECT COUNT(*) AS n FROM media_people WHERE media_id IN (${ids.join(',')})`).get().n, 0);
});

test('a take-out stopped part way is listed as such, and a second one finishes it', async () => {
  const dir = path.join(tmp, 'PW');
  d().transaction(() => { for (let i = 0; i < 300; i++) addMedia(path.join(dir, `pw${i}.mp4`), { filesize_bytes: 30000 + i }); })();
  const f = library('PW', (s) => {
    s.db.prepare('UPDATE folders SET path = ? WHERE id = ?').run(dir, s.fo);
    s.db.transaction(() => { for (let i = 0; i < 300; i++) s.scene({ title: `pw ${i}`, rating: 60 }, [s.at(`pw${i}.mp4`, 30000 + i)]); })();
  });
  await importAll(f);
  const src = sourceOf(path.basename(f));
  assert.strictEqual(takeout.listImports().find((i) => i.source === src).takeoutStopped, false);
  let calls = 0;
  job._setForTest({ sliceMs: 0, yieldFn: async () => { if (++calls === 2) job.cancel(); await new Promise((r) => setImmediate(r)); } });
  try {
    await job.takeOut(src);
    await job._waitForTest();
  } finally {
    job._setForTest({ sliceMs: undefined, yieldFn: undefined });
  }
  const imp = takeout.listImports().find((i) => i.source === src);
  assert.ok(imp, 'still listed');
  assert.strictEqual(imp.takeoutStopped, true);
  const SI = require('../player-lib/stash-import.js');
  assert.match(SI.siImportsHtml([imp]), /Taking it out was stopped part way\./);
  assert.match(SI.siImportsHtml([imp]), />Finish taking out<\/button>/);
  await takeOutAll(src);
  assert.ok(!takeout.listImports().some((i) => i.source === src));
});

test('the same Stash library again through its backup and a moved copy (same source key): nothing added twice; one take-out takes it all', sameKeyBody);
async function sameKeyBody() {
  const { makeZip } = require('./helpers/stash-fixture');
  const dir = path.join(tmp, 'SK');
  const a = addMedia(path.join(dir, 'sk1.mp4'), { filesize_bytes: 1101 });
  const b = addMedia(path.join(dir, 'sk2.mp4'), { filesize_bytes: 1102 });
  const before = snapshot([a, b]);
  const dbFile = library('SK', (s) => {
    s.db.prepare('UPDATE folders SET path = ? WHERE id = ?').run(dir, s.fo);
    s.scene({ title: 'SK one', plays: ['2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z'], os: ['2026-01-01T00:00:00Z'] }, [s.at('sk1.mp4', 1101)]);
    s.scene({ title: 'SK two', plays: ['2026-01-03T00:00:00Z'] }, [s.at('sk2.mp4', 1102)]);
  });
  await importAll(dbFile);
  const totals = () => [a, b].map((id) => [row(id).view_count, row(id).done_count, notes(id).length]);
  const first = totals();
  assert.deepStrictEqual(first, [[2, 1, 1], [1, 0, 1]]);
  // Its backup.
  const zip = path.join(tmp, 'sk-backup.zip');
  makeZip(zip, [{ name: 'stash-go.sqlite', data: fs.readFileSync(dbFile) }]);
  await importAll(zip);
  assert.deepStrictEqual(totals(), first, 'backup: nothing twice');
  // A moved copy (Stash in Docker: other folder paths, same library).
  const moved = path.join(tmp, 'sk-moved.sqlite');
  fs.copyFileSync(dbFile, moved);
  const Database = require('better-sqlite3');
  const m = new Database(moved);
  m.prepare("UPDATE folders SET path = '/data/media'").run();
  m.close();
  await importAll(moved);
  assert.deepStrictEqual(totals(), first, 'moved copy: nothing twice');
  assert.strictEqual(takeout.listImports().filter((i) => i.files > 0 && [path.basename(dbFile), 'sk-backup.zip', 'sk-moved.sqlite'].includes(i.name)).length, 1, 'one library in the list');
  await takeOutAll(takeout.listImports().find((i) => i.name === 'sk-moved.sqlite').source);
  assert.deepStrictEqual(snapshot([a, b]), before);
}

/* ── The Stash groups folder shared by several libraries ───────────────── */

for (const count of [2, 3]) {
  for (const reverse of [false, true]) {
    test(`the Stash groups folder used by ${count} libraries goes with the last one taken out (${reverse ? 'last imported first' : 'first imported first'})`, async () => {
      for (const c of d().prepare("SELECT id FROM collections WHERE kind = 'folder'").all()) db.deleteCollection(c.id);
      const tag = `FG${count}${reverse ? 'r' : 'f'}`;
      const dir = path.join(tmp, tag);
      const files = [];
      for (let n = 0; n < count; n++) {
        addMedia(path.join(dir, `fg${n}.mp4`), { filesize_bytes: 1200 + n });
        files.push(library(`${tag}${n}`, (s) => {
          s.db.prepare('UPDATE folders SET path = ? WHERE id = ?').run(dir, s.fo);
          s.group(`Group of library ${n}`, [[s.scene({ title: `fg ${n}` }, [s.at(`fg${n}.mp4`, 1200 + n)]), 1]]);
        }));
      }
      for (const f of files) await importAll(f);
      const folders = () => d().prepare("SELECT id FROM collections WHERE kind = 'folder'").all();
      assert.strictEqual(folders().length, 1, 'one folder for all of them');
      const order = reverse ? [...files].reverse() : files;
      for (let k = 0; k < order.length; k++) {
        const out = await takeOutAll(sourceOf(path.basename(order[k])));
        const last = k === order.length - 1;
        assert.strictEqual(folders().length, last ? 0 : 1, `after ${k + 1} of ${count} taken out`);
        assert.deepStrictEqual(out.folder, last ? { removed: 1, kept: 0 } : { removed: 0, kept: 0 }, 'not "kept because you changed it"');
      }
    });
  }
}

/* ── Dates on a file several libraries hold ────────────────────────────── */

const { utcText, localText } = require('../lib/stash/decide');
const DAYS = { A: '2026-01-10T08:00:00Z', B: '2026-02-10T08:00:00Z', C: '2026-03-10T08:00:00Z' };
const perms = (a) => (a.length <= 1 ? [a] : a.flatMap((x, i) => perms([...a.slice(0, i), ...a.slice(i + 1)]).map((r) => [x, ...r])));
const max = (xs) => xs.filter((x) => x != null).sort().pop() ?? null;
let dm = 0;

async function dateScenario({ dates, order, user }) {
  const tag = `DM${++dm}`;
  const dir = path.join(tmp, tag);
  const pre = user === 'before'
    ? { view_count: 5, last_viewed_at: '2025-11-11 11:11:11', done_count: 2, last_done_at: '2025-11-11 11:11:11' }
    : {};
  const id = addMedia(path.join(dir, 'dm.mp4'), { filesize_bytes: 1300, ...pre });
  const before = snapshot([id]);
  const libs = dates.map((day, n) => library(`${tag}L${n}`, (s) => {
    s.db.prepare('UPDATE folders SET path = ? WHERE id = ?').run(dir, s.fo);
    s.scene({ title: `dm ${n}`, plays: [DAYS[day]], os: [DAYS[day]] }, [s.at('dm.mp4', 1300)]);
  }));
  // Vault writes the moment of watching: later than every Stash date here.
  const watch = { views: '2026-06-01 20:20:20', done: '2026-06-01 20:20:20' };
  for (let n = 0; n < libs.length; n++) {
    await importAll(libs[n]);
    if (user === 'watch' && n === 0) {
      // The user watches it (Vault's own count and dates) after the first import.
      d().prepare('UPDATE media SET view_count = view_count + 1, last_viewed_at = ?, done_count = done_count + 1, last_done_at = ? WHERE id = ?')
        .run(watch.views, watch.done, id);
    }
  }
  const base = { views: pre.last_viewed_at ?? null, done: pre.last_done_at ?? null };
  const userViews = (pre.view_count || 0) + (user === 'watch' ? 1 : 0);
  const userDone = (pre.done_count || 0) + (user === 'watch' ? 1 : 0);
  const left = new Set(order);
  const expectNow = () => {
    const rem = [...left].map((n) => dates[n]);
    return {
      view_count: userViews + rem.length,
      last_viewed_at: max([...rem.map((x) => utcText(DAYS[x])), base.views, user === 'watch' ? watch.views : null]),
      done_count: userDone + rem.length,
      last_done_at: max([...rem.map((x) => localText(DAYS[x])), base.done, user === 'watch' ? watch.done : null]),
    };
  };
  const now = () => { const r = row(id); return { view_count: r.view_count, last_viewed_at: r.last_viewed_at, done_count: r.done_count, last_done_at: r.last_done_at }; };
  const label = `${dates.join('')} out ${order.join('')} user ${user}`;
  assert.deepStrictEqual(now(), expectNow(), `${label}: after the imports`);
  for (const n of order) {
    await takeOutAll(sourceOf(path.basename(libs[n])));
    left.delete(n);
    assert.deepStrictEqual(now(), expectNow(), `${label}: after taking out library ${n}`);
  }
  if (user !== 'watch') assert.deepStrictEqual(snapshot([id]), before, `${label}: back to the snapshot`);
}

test('dates with two libraries: equal, older and newer dates, both orders, with and without the user\'s own date, the user watching in between', async () => {
  for (const dates of [['A', 'A'], ['A', 'B'], ['B', 'A']]) {
    for (const order of perms([0, 1])) {
      for (const user of ['none', 'before', 'watch']) await dateScenario({ dates, order, user });
    }
  }
});

test('dates with three libraries: equal, rising and falling dates, every take-out order, with and without the user', async () => {
  for (const dates of [['A', 'A', 'A'], ['A', 'B', 'C'], ['C', 'B', 'A']]) {
    for (const order of perms([0, 1, 2])) {
      for (const user of ['none', 'before', 'watch']) await dateScenario({ dates, order, user });
    }
  }
});
