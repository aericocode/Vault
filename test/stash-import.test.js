/**
 * Import from Stash, matching and writing (lib/stash/match.js, decide.js,
 * plan.js, apply.js, job.js) on a real Vault library and small Stash
 * databases built from Stash's schema:
 *   - the ladder: same path (any case, either slash), a learned folder
 *     mapping (forward-slash root), a renamed file by size + oshash, small
 *     files, missing files never hashed
 *   - every write rule: never overwrite, notes shared across a dupe group,
 *     rating rounding, UTC -> the formats Vault's own columns use, studios
 *     reused or created, groups with the same name, saved filters fit / no fit,
 *     quick notes, the people seam
 *   - a second run changes nothing; a Stash that grew adds only the difference;
 *     a note Vault wrote is updated, a note the user edited is left alone
 *   - cancel mid-Add leaves a consistent library and a second Add finishes it
 */

'use strict';

require('./helpers/no-real-lm');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-stash-import-'));
process.env.VAULT_DB = path.join(tmp, 'library.db');
process.env.VAULT_SETTINGS_FILE = path.join(tmp, 'settings.json');
process.env.VAULT_OFFLINE = '1';
delete process.env.VAULT_DB_PASSWORD;

const db = require('../lib/database');
const job = require('../lib/stash/job');
const { makeStash } = require('./helpers/stash-fixture');
const { oshashFile } = require('../lib/stash/oshash');
const { convertFilter } = require('../lib/stash/filters');
const { utcText, localText, stars } = require('../lib/stash/decide');

let hashCalls = [];
const covers = [];
test.before(() => {
  db.init();
  job._setForTest({
    hashFile: (p) => { hashCalls.push(p); return oshashFile(p); },
    coverWriter: async (id, buf, type) => { covers.push({ id, type, bytes: buf.length }); },
    tempRoot: tmp,
  });
});
test.after(async () => {
  await job.close();
  db.close();
  require('./helpers/stash-fixture').cleanTemp(tmp)
});

let sn = 0;
const stashFile = () => path.join(tmp, `stash${++sn}.sqlite`);

function addMedia(filepath, { size = 1000, content = null, ...fields } = {}) {
  if (content) { fs.mkdirSync(path.dirname(filepath), { recursive: true }); fs.writeFileSync(filepath, content); size = content.length; }
  const cols = { filepath, filename: path.basename(filepath), media_type: 'video', filesize_bytes: size, ...fields };
  const keys = Object.keys(cols);
  return Number(db.get().prepare(`INSERT INTO media (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`).run(...keys.map((k) => cols[k])).lastInsertRowid);
}
const row = (id) => db.get().prepare('SELECT * FROM media WHERE id = ?').get(id);
const notesOf = (id) => JSON.parse(row(id).user_notes || '[]');

async function look(file, extra = {}) {
  await job.open({ file, ...extra });
  await job._waitForTest();
  const s = job.status();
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

/* ── matching ──────────────────────────────────────────────────────────── */

test('matching: same path, folder mapping, renamed by hash, small files, missing files', async () => {
  const lib = path.join(tmp, 'Lib');
  const rand = (n) => crypto.randomBytes(n);
  const same = addMedia(path.join(lib, 'Same Path.mp4'), { content: rand(1101) });
  const m1 = addMedia(path.join(lib, 'sub', 'm1.mp4'), { content: rand(1201) });
  const m2 = addMedia(path.join(lib, 'sub', 'm2.mp4'), { content: rand(1202) });
  const m3 = addMedia(path.join(lib, 'deeper', 'x', 'm3.mp4'), { content: rand(1203) });
  const renamed = addMedia(path.join(lib, 'new name.mp4'), { content: rand(70000) });
  const decoy = addMedia(path.join(lib, 'decoy.mp4'), { content: rand(70000) });
  const small = addMedia(path.join(lib, 'tiny.bin'), { content: rand(20) });
  const eight = addMedia(path.join(lib, 'eight.bin'), { content: rand(8) });
  const missingContent = rand(3333);
  const gone = addMedia(path.join(lib, 'gone.mp4'), { size: 3333, missing_since: Date.now() });

  const s = makeStash(stashFile());
  // Same path in another case, with forward slashes.
  const fSame = s.file(s.folder(lib.replace(/\\/g, '/').toUpperCase()), 'same path.MP4', 1101);
  // A Docker Stash: /data/media/... over the same files.
  const dm = s.folder('/data/media/sub');
  const f1 = s.file(dm, 'm1.mp4', 1201);
  const f2 = s.file(dm, 'm2.mp4', 1202);
  const f3 = s.file(s.folder('/data/media/deeper/x'), 'm3.mp4', 1203);
  const fRen = s.file(s.folder('/data/media'), 'old name.mp4', 70000, await oshashFile(path.join(lib, 'new name.mp4')));
  const fSmall = s.file(s.folder('/elsewhere'), 'small one.bin', 20, await oshashFile(path.join(lib, 'tiny.bin')));
  const fEight = s.file(s.folder('/elsewhere'), 'eight b.bin', 8, '0000000000000001');
  const fGone = s.file(s.folder('/elsewhere'), 'gone old.mp4', 3333, '00000000deadbeef');
  const fNot = s.file(s.folder('/data/media/not here'), 'never.mp4', 4444, '00000000beefdead');
  for (const f of [fSame, f1, f2, f3, fRen, fSmall, fEight, fGone, fNot]) s.scene({ title: `scene ${f}` }, [f]);
  s.close();

  hashCalls = [];
  const lk = await look(path.join(tmp, `stash${sn}.sqlite`));
  assert.deepStrictEqual(
    { total: lk.scenes.total, matched: lk.scenes.matched, byPath: lk.scenes.byPath, byMapping: lk.scenes.byMapping, byHash: lk.scenes.byHash },
    { total: 9, matched: 6, byPath: 1, byMapping: 3, byHash: 2 },
  );
  assert.strictEqual(lk.mappings.length, 1);
  assert.strictEqual(lk.mappings[0].from, '/data/media');
  assert.strictEqual(lk.mappings[0].to.toLowerCase(), lib.toLowerCase());
  const plan = job.currentPlan();
  const itemOf = (id) => plan.mediaItem.get(id);
  assert.strictEqual(itemOf(same), 'scene:1');
  assert.strictEqual(itemOf(m1), 'scene:2');
  assert.strictEqual(itemOf(m3), 'scene:4');
  assert.strictEqual(itemOf(renamed), 'scene:5');
  assert.strictEqual(itemOf(small), 'scene:6');
  assert.strictEqual(itemOf(decoy), undefined, 'same size, other bytes: not matched');
  assert.strictEqual(itemOf(eight), undefined, '8 bytes: Stash has no hash for it');
  assert.strictEqual(itemOf(gone), undefined);
  assert.ok(!hashCalls.some((p) => p.endsWith('gone.mp4')), 'a missing file is never hashed');
  assert.ok(!hashCalls.some((p) => p.endsWith('eight.bin')));
  assert.strictEqual(lk.notInVault.count, 3);
  // Folders shown as Vault would see them (through the mapping).
  const folders = lk.notInVault.folders.map((f) => f.folder.toLowerCase());
  assert.ok(folders.includes(path.join(lib, 'not here').toLowerCase()), JSON.stringify(folders));
  assert.ok(folders.includes('/elsewhere'));
  void m2; void missingContent;
  await job.close();
});

/* ── write rules ───────────────────────────────────────────────────────── */

const W = path.join(tmp, 'W');
const ids = {};
let wFile;
let wScenes = {};
let peopleCalls = [];

test('every write rule on the first run', async () => {
  const d = db.get();
  const vStudio = Number(d.prepare("INSERT INTO studios (name, name_key, notes, created_at, updated_at) VALUES ('Kept Studio', 'kept studio', 'mine', 'x', 'x')").run().lastInsertRowid);
  ids.vStudio = vStudio;
  ids.one = addMedia(path.join(W, 'one.mp4'), { size: 5001 });
  ids.two = addMedia(path.join(W, 'two.mp4'), { size: 5002, user_rating: 2, user_notes: JSON.stringify([{ text: 'my own note', timestamp: 'Jan 1, 2026' }]),
    last_position: 10, studio_id: vStudio, view_count: 5, last_viewed_at: '2030-01-01 00:00:00', done_count: 1, last_done_at: '2030-01-01 00:00:00' });
  ids.d1 = addMedia(path.join(W, 'dupe a.mp4'), { size: 5003 });
  ids.d2 = addMedia(path.join(W, 'dupe b.mp4'), { size: 5004 });
  d.prepare('UPDATE media SET dupe_group = ? WHERE id IN (?, ?)').run(ids.d1, ids.d1, ids.d2);
  ids.named = addMedia(path.join(W, 'Named Like Title.mp4'), { size: 5005 });
  ids.bare = addMedia(path.join(W, 'bare.mp4'), { size: 5006 });
  ids.g1 = addMedia(path.join(W, 'g1.mp4'), { size: 5007 });
  ids.g2 = addMedia(path.join(W, 'g2.mp4'), { size: 5008 });
  ids.g3 = addMedia(path.join(W, 'g3.mp4'), { size: 5009 });
  ids.img = addMedia(path.join(W, 'pic.jpg'), { size: 5010, media_type: 'image' });
  d.prepare("INSERT INTO saved_notes (text, color, sort_order) VALUES ('Outdoor', '#fff', 0)").run();

  wFile = stashFile();
  const s = makeStash(wFile);
  const fo = s.folder(W);
  const f = (name, size) => s.file(fo, name, size);
  const tPMV = s.tag('PMV');
  const tOut = s.tag('Outdoor');
  const tBeach = s.tag('beach', 'Aaa beach');   // sort name puts it first
  const tHi = s.tag('Highlight');
  const net = s.studio({ name: 'The Network', details: 'Big one', image_blob: null });
  const st = s.studio({ name: 'Studio Z', parent_id: net, details: 'About Z', favorite: 1, aliases: ['SZ', 'Zed'], urls: ['https://example.com/z', 'not a link'], image_blob: 'a'.repeat(32) });
  const kept = s.studio({ name: 'kept studio', details: 'from Stash' });
  const alice = s.performer({ name: 'Alice', disambiguation: 'one', gender: 'FEMALE', aliases: ['Ally'], urls: ['https://example.com/alice'], custom: { nick: 'Al' }, image_blob: 'b'.repeat(32) });
  wScenes.one = s.scene({
    title: 'Scene One', details: 'Line one.\nLine two.', date: '2023-11-05', date_precision: 0, code: 'C-1', director: 'Dee',
    rating: 70, resume_time: 42.5, studio_id: st, tags: [tPMV, tOut, tBeach], performers: [alice],
    urls: ['https://example.com/1', 'https://example.org/1'], custom: { mood: 'upbeat' },
    markers: [{ title: 'Intro', seconds: 4, tagId: tPMV }, { title: 'Best part', seconds: 240, end: 275, tagId: tPMV }, { title: '', seconds: 3725, tagId: tHi }],
    plays: ['2026-07-12T18:24:02Z', '2026-07-10T08:00:00Z', '2026-07-11T08:00:00Z'], os: ['2026-07-12T20:00:00Z', '2026-07-01T20:00:00Z'],
  }, [f('one.mp4', 5001)]);
  wScenes.two = s.scene({ title: 'Second one', rating: 100, resume_time: 99, studio_id: st, tags: [tPMV], plays: ['2026-07-12T18:24:02Z'], os: ['2026-07-12T20:00:00Z'] }, [f('two.mp4', 5002)]);
  wScenes.dupe = s.scene({ title: 'Dupes', details: 'shared', rating: 10, tags: [tPMV] }, [f('dupe a.mp4', 5003), f('dupe b.mp4', 5004)]);
  wScenes.named = s.scene({ title: 'named like title', rating: 5, date: '2020-04-01', date_precision: 2, studio_id: kept }, [f('Named Like Title.mp4', 5005)]);
  wScenes.bare = s.scene({}, [f('bare.mp4', 5006)]);
  wScenes.g1 = s.scene({ title: 'G1' }, [f('g1.mp4', 5007)]);
  wScenes.g2 = s.scene({ title: 'G2' }, [f('g2.mp4', 5008)]);
  wScenes.g3 = s.scene({ title: 'G3' }, [f('g3.mp4', 5009)]);
  s.image({ title: 'A picture', rating: 60, o_counter: 2, studio_id: st, tags: [tOut], performers: [alice] }, [f('pic.jpg', 5010)]);
  s.group('Series', [[wScenes.g2, 2], [wScenes.g1, 1]]);
  s.group('Series', [[wScenes.g3, null]]);
  s.group('Empty group', []);
  // Studio Z's picture: 64 bytes that start like a 16 x 16 JPEG (a frame header is
  // needed: lib/stash/picture.js checks the size a picture says before ffmpeg sees it).
  s.blob('a'.repeat(32), Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x10, 0x00, 0x10, 0x03,
    0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01]), Buffer.alloc(43, 1)]));
  s.filter('Text', 'SCENES', { q: 'beach sunset', sort: 'title', direction: 'ASC' }, {});
  s.filter('Tags', 'SCENES', {}, { tags: { modifier: 'INCLUDES', value: { items: [{ id: String(tPMV), label: 'PMV' }], excluded: [] } } });
  s.filter('Studio only', 'SCENES', { sort: 'random_123' }, { studios: { modifier: 'INCLUDES', value: { items: [{ id: String(st), label: 'Studio Z' }], excluded: [], depth: 0 } } });
  s.filter('People list', 'PERFORMERS', {}, {});
  s.close();

  peopleCalls = [];
  job.setPeopleHandler(async (ctx) => {
    peopleCalls.push({ performers: ctx.performers.map((p) => ({ id: p.id, name: p.name, aliasList: p.aliasList, urlList: p.urlList, customFields: p.customFields, imageBlob: p.imageBlob, gender: p.gender })), links: ctx.links });
    await ctx.tick();
    return { people: ctx.performers.length };
  });

  const lk = await look(wFile);
  assert.strictEqual(lk.scenes.matched, 8);
  assert.strictEqual(lk.images.matched, 1);
  assert.strictEqual(lk.would.rating, 5, 'every file without a rating: one, d1, d2, named, img');
  assert.strictEqual(lk.studios.new, 1, 'Studio Z; its parent The Network has no file of its own here, so it is only named in the notes');
  assert.strictEqual(lk.studios.existing, 1);
  assert.deepStrictEqual(lk.savedFilters.fit.map((x) => x.name), ['Text', 'Studio only']);
  assert.deepStrictEqual(lk.savedFilters.noFit, [
    { name: 'Tags', reason: 'Vault cannot save a search by tags.' },
    { name: 'People list', reason: 'It lists performers. Vault saved searches find files.' },
  ]);
  assert.strictEqual(lk.people.performers, 1);
  assert.strictEqual(lk.people.links, 2);
  assert.strictEqual(lk.groups.count, 2);

  const r = await add();

  // one.mp4: everything.
  const one = row(ids.one);
  const n1 = notesOf(ids.one);
  assert.strictEqual(n1.length, 2);
  assert.strictEqual(n1[0].text, [
    'Scene One', 'Line one.\nLine two.', 'Date: 2023-11-05', 'Code: C-1', 'Director: Dee',
    'Links: https://example.com/1 https://example.org/1', 'mood: upbeat',
    '0:04 Intro', '4:00-4:35 Best part', '1:02:05 Highlight',
  ].join('\n'));
  assert.strictEqual(n1[1].text, 'beach, Outdoor, PMV', 'tags note in Stash sort order, joined with ", "');
  assert.match(n1[0].timestamp, /^[A-Z][a-z]{2} \d{1,2}, \d{4}, \d{2}:\d{2}:\d{2} [AP]M$/);
  assert.strictEqual(one.user_rating, 4, '70 -> round(3.5) = 4');
  assert.strictEqual(one.view_count, 3);
  assert.strictEqual(one.last_viewed_at, '2026-07-12 18:24:02', 'UTC, as datetime(now) writes it');
  assert.strictEqual(one.last_position, 42.5);
  assert.strictEqual(one.done_count, 2);
  assert.strictEqual(one.last_done_at, localText('2026-07-12T20:00:00Z'), 'local time, as datetime(now, localtime) writes it');
  assert.strictEqual(one.last_done_position == null || one.last_done_position === 0, true, 'no position');
  assert.ok(!one.done_heatmap || one.done_heatmap === '' || !/[1-9]/.test(one.done_heatmap), 'heat strip stays empty');
  const z = db.get().prepare('SELECT * FROM studios WHERE id = ?').get(one.studio_id);
  assert.strictEqual(z.name, 'Studio Z');
  assert.strictEqual(z.aliases, 'SZ\nZed');
  assert.strictEqual(z.urls, 'https://example.com/z', 'a value that is not a link is left out');
  assert.strictEqual(z.notes, 'About Z\nPart of: The Network');
  assert.strictEqual(z.favorite, 1);
  assert.deepStrictEqual(covers, [{ id: z.id, type: 'image/jpeg', bytes: 64 }], 'the new studio picture, through the cover upload');
  assert.strictEqual(r.studios.pictures, 1);

  // two.mp4: nothing the user set is replaced.
  const two = row(ids.two);
  assert.strictEqual(two.user_rating, 2);
  assert.strictEqual(two.last_position, 10);
  assert.strictEqual(two.studio_id, ids.vStudio);
  assert.strictEqual(two.view_count, 6, 'plays add up');
  assert.strictEqual(two.last_viewed_at, '2030-01-01 00:00:00', 'the later of the two');
  assert.strictEqual(two.done_count, 2);
  assert.strictEqual(two.last_done_at, '2030-01-01 00:00:00');
  assert.deepStrictEqual(notesOf(ids.two).map((x) => x.text), ['my own note', 'Second one', 'PMV']);
  assert.strictEqual(db.get().prepare('SELECT notes FROM studios WHERE id = ?').get(ids.vStudio).notes, 'mine', 'an existing studio is untouched');

  // A dupe group shares its notes: one copy of each note, the same on both.
  assert.deepStrictEqual(notesOf(ids.d1).map((x) => x.text), ['Dupes\nshared', 'PMV']);
  assert.strictEqual(row(ids.d1).user_notes, row(ids.d2).user_notes);
  assert.strictEqual(row(ids.d1).user_rating, 1, '10 -> round(0.5) = 1');
  assert.strictEqual(row(ids.d2).user_rating, 1);

  // Title same as the file name: left out. Year precision.
  assert.deepStrictEqual(notesOf(ids.named).map((x) => x.text), ['Date: 2020']);
  assert.strictEqual(row(ids.named).user_rating, 1, '5 -> clamp(round(0.25)) = 1');
  assert.strictEqual(row(ids.named).studio_id, ids.vStudio, 'the Vault studio with that name is used');
  // Nothing to say: no note.
  assert.strictEqual(row(ids.bare).user_notes, '');

  // The image: rating, notes, studio, O count (no date).
  const img = row(ids.img);
  assert.strictEqual(img.user_rating, 3);
  assert.strictEqual(img.done_count, 2);
  assert.strictEqual(img.last_done_at, null);
  assert.deepStrictEqual(notesOf(ids.img).map((x) => x.text), ['A picture', 'Outdoor']);

  // Groups: two collections for two groups of the same name, in scene_index order.
  const folder = db.get().prepare("SELECT * FROM collections WHERE name = 'Stash groups'").get();
  assert.strictEqual(folder.kind, 'folder');
  const colls = db.get().prepare('SELECT * FROM collections WHERE parent_id = ? ORDER BY id').all(folder.id);
  assert.deepStrictEqual(colls.map((c) => c.name), ['Series', 'Series (2)']);
  const items = (cid) => db.get().prepare('SELECT media_id FROM collection_items WHERE collection_id = ? ORDER BY position').pluck().all(cid);
  assert.deepStrictEqual(items(colls[0].id), [ids.g1, ids.g2]);
  assert.deepStrictEqual(items(colls[1].id), [ids.g3]);

  // Saved searches: exactly what the page saves.
  const ss = db.get().prepare('SELECT * FROM saved_searches ORDER BY id').all();
  const text = ss.find((x) => x.name === 'Text');
  assert.strictEqual(text.search_text, 'beach sunset');
  assert.strictEqual(JSON.parse(text.filters).sortValue, 'name_asc');
  const so = JSON.parse(ss.find((x) => x.name === 'Studio only').filters);
  assert.strictEqual(so.searchText, 'Studio Z');
  assert.strictEqual(so.sortValue, 'added_desc', 'a sort Vault does not have: the default');

  // Quick notes: top tags, the existing one not twice.
  const quick = db.get().prepare('SELECT text FROM saved_notes').pluck().all();
  assert.strictEqual(quick.filter((t) => t === 'Outdoor').length, 1);
  assert.ok(quick.includes('PMV') && quick.includes('beach'));

  // People: the seam got the full records and the links per file.
  assert.strictEqual(peopleCalls.length, 1);
  assert.deepStrictEqual(peopleCalls[0].performers, [{ id: 1, name: 'Alice', aliasList: ['Ally'], urlList: ['https://example.com/alice'], customFields: [{ field: 'nick', value: 'Al' }], imageBlob: 'b'.repeat(32), gender: 'FEMALE' }]);
  assert.deepStrictEqual(peopleCalls[0].links.sort((a, b) => a.mediaId - b.mediaId), [{ mediaId: ids.one, performerIds: [1] }, { mediaId: ids.img, performerIds: [1] }]);
  assert.deepStrictEqual(r.people, { people: 1 });
  assert.strictEqual(db.get().prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE 'face_%' AND sql LIKE '%stash%'").get().n, 0);
});

function snapshot() {
  const d = db.get();
  return JSON.stringify({
    media: d.prepare('SELECT id, user_notes, user_rating, view_count, last_viewed_at, last_position, done_count, last_done_at, studio_id FROM media ORDER BY id').all(),
    studios: d.prepare('SELECT * FROM studios ORDER BY id').all(),
    colls: d.prepare('SELECT id, name, parent_id FROM collections ORDER BY id').all(),
    items: d.prepare('SELECT collection_id, media_id, position FROM collection_items ORDER BY collection_id, position').all(),
    searches: d.prepare('SELECT id, name, filters FROM saved_searches ORDER BY id').all(),
    quick: d.prepare('SELECT text FROM saved_notes ORDER BY id').all(),
  });
}

test('a second run changes nothing', async () => {
  const before = snapshot();
  await look(wFile);
  const lk = job.status().look;
  assert.deepStrictEqual([lk.would.detailsNote, lk.would.tagsNote, lk.would.rating, lk.would.views, lk.would.resume, lk.would.finishers, lk.would.studio], [0, 0, 0, 0, 0, 0, 0]);
  assert.strictEqual(lk.studios.new, 0);
  assert.strictEqual(lk.quickNotes.new, 0);
  // Groups and saved filters say they are there already (the page then counts nothing for them).
  assert.ok(lk.groups.count > 0, 'the fixture has a group');
  assert.deepStrictEqual([lk.groups.new, lk.groups.grow, lk.groups.already, lk.groups.deleted], [0, 0, lk.groups.count, 0]);
  assert.ok(lk.savedFilters.fit.length > 0, 'the fixture has a filter that fits');
  assert.ok(lk.savedFilters.fit.every((f) => f.have === true), JSON.stringify(lk.savedFilters.fit));
  const SI = require('../player-lib/stash-import.js');
  const rows = SI.siRows(lk).filter((x) => x.id !== 'people');   // people are written by another module here (a stub)
  assert.deepStrictEqual(rows.filter((x) => x.count > 0).map((x) => x.id), [], 'an Add would change nothing');
  assert.strictEqual(rows.find((x) => x.id === 'groups').already, true);
  assert.strictEqual(rows.find((x) => x.id === 'filters').already, true);
  // Counted in files as well as in Stash scenes and images.
  assert.strictEqual(typeof lk.notInVault.files.count, 'number');
  assert.ok(lk.stash.pictureCount && typeof lk.stash.pictureCount.people === 'number');
  const r = await add();
  assert.strictEqual(snapshot(), before);
  assert.strictEqual(r.files, 0);
  assert.strictEqual(r.collections.created, 0);
  assert.strictEqual(r.savedSearches.added, 0);
});

test('a Stash that grew adds only the difference; Vault\'s own note is updated, the user\'s edit is kept', async () => {
  // The user edits the tags note Vault wrote on one.mp4.
  const n = notesOf(ids.one);
  n[1].text = 'beach, Outdoor, PMV (edited by me)';
  db.get().prepare('UPDATE media SET user_notes = ? WHERE id = ?').run(JSON.stringify(n), ids.one);
  // A rating the user cleared stays cleared (logged as done once).
  db.get().prepare('UPDATE media SET user_rating = 0 WHERE id = ?').run(ids.d1);

  const Database = require('better-sqlite3');
  const s = new Database(wFile);
  s.prepare('INSERT INTO scenes_view_dates (scene_id, view_date) VALUES (?, ?), (?, ?)').run(wScenes.one, '2026-08-01T10:00:00Z', wScenes.one, '2026-08-02T10:00:00Z');
  s.prepare('INSERT INTO scenes_o_dates (scene_id, o_date) VALUES (?, ?)').run(wScenes.one, '2026-08-02T11:00:00Z');
  s.prepare("UPDATE scenes SET details = 'Line one, changed.' WHERE id = ?").run(wScenes.one);
  s.prepare("INSERT INTO tags (name, created_at, updated_at) VALUES ('New tag', 'x', 'x')").run();
  s.prepare("INSERT INTO scenes_tags (scene_id, tag_id) VALUES (?, (SELECT id FROM tags WHERE name = 'New tag'))").run(wScenes.one);
  s.close();

  await look(wFile);
  const r = await add();
  const one = row(ids.one);
  assert.strictEqual(one.view_count, 5, '3 before + 2 new plays, not 5 more');
  assert.strictEqual(one.last_viewed_at, utcText('2026-08-02T10:00:00Z'));
  assert.strictEqual(one.done_count, 3);
  assert.strictEqual(one.last_done_at, localText('2026-08-02T11:00:00Z'));
  const texts = notesOf(ids.one).map((x) => x.text);
  assert.strictEqual(texts.length, 2, 'no note added twice');
  assert.match(texts[0], /^Scene One\nLine one, changed\.\nDate:/, 'the note Vault wrote, updated in place');
  assert.strictEqual(texts[1], 'beach, Outdoor, PMV (edited by me)', 'the user\'s edit is left alone');
  assert.strictEqual(r.detailsNotes.updated, 1);
  assert.strictEqual(r.tagsNotes.added + r.tagsNotes.updated, 0);
  assert.strictEqual(row(ids.d1).user_rating, 0, 'a rating the user cleared is not set again');
});

test('a deleted record takes its log rows with it', () => {
  const d = db.get();
  const id = ids.bare;
  d.prepare("INSERT INTO stash_import_media (media_id, kind, value, stamp, updated_at) VALUES (?, 'views', '1', NULL, 'x')").run(id);
  db.deleteRecords([id]);
  assert.strictEqual(d.prepare('SELECT COUNT(*) AS n FROM stash_import_media WHERE media_id = ?').get(id).n, 0);
});

/* ── cancel ────────────────────────────────────────────────────────────── */

test('cancel in the middle of Add leaves a consistent library; Add again finishes the job', async () => {
  const C = path.join(tmp, 'C');
  const s = makeStash(stashFile());
  const fo = s.folder(C);
  const cids = [];
  // One transaction each side: 450 single commits would be most of the test's time.
  db.get().transaction(() => s.db.transaction(() => {
    for (let i = 0; i < 450; i++) {
      cids.push(addMedia(path.join(C, `c${i}.mp4`), { size: 9000 + i }));
      s.scene({ title: `C ${i}`, rating: 60, plays: ['2026-07-12T18:24:02Z', '2026-07-13T18:24:02Z'] }, [s.file(fo, `c${i}.mp4`, 9000 + i)]);
    }
  })())();
  s.close();
  await look(path.join(tmp, `stash${sn}.sqlite`));

  // Cancel as soon as the first block of files is written.
  let calls = 0;
  job._setForTest({ sliceMs: 0, yieldFn: async () => { if (++calls === 2) job.cancel(); await new Promise((r) => setImmediate(r)); } });
  job.apply({ studios: false, groups: false, savedSearches: false, quickNotes: false });
  await job._waitForTest();
  job._setForTest({ sliceMs: undefined, yieldFn: undefined });
  const st = job.status();
  assert.strictEqual(st.state, 'canceled');
  assert.ok(st.result.files > 0 && st.result.files < 450, `stopped part way (${st.result.files})`);
  for (const id of cids) {
    const r = row(id);
    const done = r.user_rating > 0;
    assert.strictEqual(r.view_count, done ? 2 : 0, `file ${id}: all of it or none of it`);
    assert.strictEqual(notesOf(id).length, done ? 1 : 0);
  }

  await add({ studios: false, groups: false, savedSearches: false, quickNotes: false });
  for (const id of cids) {
    const r = row(id);
    assert.strictEqual(r.user_rating, 3);
    assert.strictEqual(r.view_count, 2, 'never counted twice');
    assert.strictEqual(notesOf(id).length, 1);
  }
  await job.close();
});

/* ── pure rules ────────────────────────────────────────────────────────── */

test('rating rounding and time formats', () => {
  assert.deepStrictEqual([0, 1, 9, 10, 29, 30, 50, 69, 70, 89, 90, 100, null].map(stars), [null, 1, 1, 1, 1, 2, 3, 3, 4, 4, 5, 5, null]);
  assert.strictEqual(utcText('2026-07-12T18:24:02Z'), '2026-07-12 18:24:02');
  assert.strictEqual(utcText('2026-07-12T20:24:02+02:00'), '2026-07-12 18:24:02');
  const d = new Date(Date.UTC(2026, 6, 12, 18, 24, 2));
  const p = (x) => String(x).padStart(2, '0');
  assert.strictEqual(localText('2026-07-12T18:24:02Z'), `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`);
});

test('saved filters: what fits and what does not', () => {
  const studios = new Map([[2, { id: 2, name: 'Studio One', parentId: null }], [3, { id: 3, name: 'Child', parentId: 2 }]]);
  const f = (name, object, find = {}, mode = 'SCENES') => convertFilter({ name, mode, findFilter: JSON.stringify(find), objectFilter: JSON.stringify(object) }, studios);
  const fit = (x) => { assert.strictEqual(x.fit, true, x.reason); return x.filters; };
  const why = (x) => { assert.strictEqual(x.fit, false); return x.reason; };

  assert.strictEqual(fit(f('words', {}, { q: 'beach' })).searchText, 'beach');
  assert.strictEqual(fit(f('r>79', { rating100: { modifier: 'GREATER_THAN', value: { value: 79 } } })).filterMinRating, 'eq4,eq5');
  assert.strictEqual(fit(f('r=60', { rating100: { modifier: 'EQUALS', value: { value: 60 } } })).filterMinRating, 'eq3');
  assert.strictEqual(fit(f('r 20-60', { rating100: { modifier: 'BETWEEN', value: { value: 20, value2: 60 } } })).filterMinRating, 'eq1,eq2,eq3');
  assert.match(why(f('r null', { rating100: { modifier: 'IS_NULL', value: {} } })), /rating rule/);
  const len = fit(f('len', { duration: { modifier: 'BETWEEN', value: { value: 600, value2: 1800 } } }));
  assert.deepStrictEqual([len.durMin, len.durMax], [10, 30]);
  assert.deepStrictEqual([fit(f('long', { duration: { modifier: 'GREATER_THAN', value: { value: 1200 } } })).durMin], [20]);
  assert.strictEqual(fit(f('short', { duration: { modifier: 'LESS_THAN', value: { value: 300 } } })).durMax, 5);
  const one = fit(f('studio', { studios: { modifier: 'INCLUDES', value: { items: [{ id: '2', label: 'x' }], excluded: [], depth: 0 } } }));
  assert.strictEqual(one.searchText, 'Studio One');
  assert.match(why(f('two studios', { studios: { modifier: 'INCLUDES', value: { items: [{ id: '2' }, { id: '3' }], excluded: [] } } })), /more than one studio/);
  assert.match(why(f('excluded', { studios: { modifier: 'INCLUDES', value: { items: [{ id: '2' }], excluded: [{ id: '3' }] } } })), /studios left out/);
  assert.match(why(f('sub-studios', { studios: { modifier: 'INCLUDES', value: { items: [{ id: '2' }], excluded: [], depth: -1 } } })), /studios inside other studios/);
  assert.strictEqual(fit(f('depth, no children', { studios: { modifier: 'INCLUDES', value: { items: [{ id: '3' }], excluded: [], depth: -1 } } })).searchText, 'Child');
  assert.match(why(f('words+studio', { studios: { modifier: 'INCLUDES', value: { items: [{ id: '2' }], excluded: [] } } }, { q: 'x' })), /search words and a studio together/);
  assert.strictEqual(why(f('tags+people', { tags: { modifier: 'INCLUDES', value: { items: [{ id: '1' }] } }, performers: { modifier: 'INCLUDES', value: { items: [{ id: '1' }] } } })), 'Vault cannot save a search by tags and people.');
  for (const key of ['play_count', 'resolution', 'path', 'organized', 'o_counter']) assert.strictEqual(f(key, { [key]: { modifier: 'EQUALS', value: 1 } }).fit, false, key);
  assert.match(why(f('combined', { AND: {} })), /combined rules/);
  assert.match(why(f('perf', {}, {}, 'PERFORMERS')), /It lists performers/);
  assert.match(why(f('images', {}, {}, 'IMAGES')), /It lists images/);
  assert.strictEqual(fit(f('sort', {}, { sort: 'rating', direction: 'ASC' })).sortValue, 'rating_asc');
  assert.strictEqual(fit(f('sort2', {}, { sort: 'date', direction: 'DESC' })).sortValue, 'added_desc', 'no such sort in Vault: the default, not a miss');
  assert.strictEqual(fit(f('random', {}, { sort: 'random_99' })).sortValue, 'added_desc');
  assert.strictEqual(why(convertFilter({ name: 'bad', mode: 'SCENES', findFilter: '{', objectFilter: '{}' })), 'Vault could not read this filter.');
});

/* ── fix round: studios, tag order, the trash ──────────────────────────── */

test('a studio the user deleted stays deleted on the next run (Look and Add agree)', async () => {
  const studiosLib = require('../lib/studios');
  const D = path.join(tmp, 'DS');
  const a = addMedia(path.join(D, 'ds1.mp4'), { size: 7101 });
  const file = stashFile();
  const s = makeStash(file);
  const st = s.studio({ name: 'Gone Studio', image_blob: 'c'.repeat(32) });
  s.blob('c'.repeat(32), Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x10, 0x00, 0x10, 0x03]), Buffer.alloc(60, 1)]));
  const fo = s.folder(D);
  s.scene({ title: 'DS', studio_id: st }, [s.file(fo, 'ds1.mp4', 7101)]);
  s.scene({ title: 'DS 2', studio_id: st }, [s.file(fo, 'ds2.mp4', 7102)]);
  s.close();
  await look(file);
  const r1 = await add();
  assert.strictEqual(r1.studios.created, 1);
  const sid = row(a).studio_id;
  assert.ok(sid);
  // A file of that studio comes into Vault only now (never imported before).
  const b = addMedia(path.join(D, 'ds2.mp4'), { size: 7102 });
  const coversBefore = covers.length;

  // Deleted between a Look and the Add: the Add leaves it deleted.
  const lk1 = await look(file);
  assert.strictEqual(lk1.studios.existing, 1);
  studiosLib.remove(sid);   // DELETE /api/studios/:id
  assert.strictEqual(row(a).studio_id, null);
  const r2 = await add();
  assert.strictEqual(r2.studios.created, 0);
  assert.strictEqual(r2.studios.leftDeleted, 1);
  assert.strictEqual(r2.studios.files, 0);
  assert.strictEqual(row(a).studio_id, null, 'its file gets no studio from the import');
  assert.strictEqual(row(b).studio_id, null, 'nor the new one');

  // The next Look says so and offers nothing; the next Add creates nothing.
  const lk = await look(file);
  assert.strictEqual(lk.studios.new, 0, 'not offered again');
  assert.strictEqual(lk.studios.deleted, 1);
  assert.strictEqual(lk.would.studio, 0);
  const r3 = await add();
  assert.strictEqual(r3.studios.created, 0);
  assert.strictEqual(row(b).studio_id, null);
  assert.strictEqual(db.get().prepare("SELECT COUNT(*) AS n FROM studios WHERE name = 'Gone Studio'").get().n, 0);
  assert.strictEqual(covers.length, coversBefore, 'no picture written');
});

test('a studio no file would get is not created (its file has the user\'s own studio); Look counts agree', async () => {
  const d = db.get();
  const mine = Number(d.prepare("INSERT INTO studios (name, name_key, created_at, updated_at) VALUES ('My Own', 'my own', 'x', 'x')").run().lastInsertRowid);
  const D = path.join(tmp, 'NS');
  const a = addMedia(path.join(D, 'ns1.mp4'), { size: 7201, studio_id: mine });
  const file = stashFile();
  const s = makeStash(file);
  const st = s.studio({ name: 'Never Needed' });
  s.scene({ title: 'NS', studio_id: st }, [s.file(s.folder(D), 'ns1.mp4', 7201)]);
  s.close();
  const lk = await look(file);
  assert.deepStrictEqual([lk.studios.new, lk.studios.existing, lk.studios.used, lk.would.studio], [0, 0, 0, 0]);
  const r = await add();
  assert.strictEqual(r.studios.created, 0);
  assert.strictEqual(d.prepare("SELECT COUNT(*) AS n FROM studios WHERE name = 'Never Needed'").get().n, 0);
  assert.strictEqual(row(a).studio_id, mine);
});

test('tags note in natural order (Tag2 before Tag10); an older note in plain text order is replaced, not doubled', async () => {
  const { sha1 } = require('../lib/stash/log');
  const D = path.join(tmp, 'NT');
  const a = addMedia(path.join(D, 'nt1.mp4'), { size: 7301 });
  const b = addMedia(path.join(D, 'nt2.mp4'), { size: 7302 });
  const file = stashFile();
  const s = makeStash(file);
  const t10 = s.tag('Tag10');
  const t2 = s.tag('tag2');
  const t1 = s.tag('Tag1');
  const fo = s.folder(D);
  s.scene({ tags: [t10, t2, t1] }, [s.file(fo, 'nt1.mp4', 7301)]);
  s.scene({ tags: [t10, t2, t1] }, [s.file(fo, 'nt2.mp4', 7302)]);
  s.close();
  // nt2 was imported by an earlier build that sorted as plain text: its note and log say so.
  const old = 'Tag1, Tag10, tag2';
  const stamp = row(b).created_at;
  db.get().prepare('UPDATE media SET user_notes = ? WHERE id = ?').run(JSON.stringify([{ text: 'mine', timestamp: 'x' }, { text: old, timestamp: 'y' }]), b);
  require('../lib/stash/log').ensure(db.get());
  // Per-file log rows belong to one Stash library: this one's.
  const srcKey = (() => { const D = require('better-sqlite3'); const sdb = new D(file, { readonly: true }); try { return require('../lib/stash/log').sourceKey(sdb); } finally { sdb.close(); } })();
  db.get().prepare("INSERT INTO stash_import_media (source, media_id, kind, value, stamp, updated_at) VALUES (?, ?, 'tags', ?, ?, 'x')").run(srcKey, b, sha1(old), stamp);

  await look(file);
  const r = await add();
  assert.deepStrictEqual(notesOf(a).map((n) => n.text), ['Tag1, tag2, Tag10']);
  assert.deepStrictEqual(notesOf(b).map((n) => n.text), ['mine', 'Tag1, tag2, Tag10'], 'Vault\'s own note replaced in place');
  assert.strictEqual(notesOf(b)[1].timestamp, 'y', 'in place: same note');
  assert.strictEqual(r.tagsNotes.updated, 1);
  // Same order every run: nothing changes the second time.
  await look(file);
  const r2 = await add();
  assert.strictEqual(r2.tagsNotes.added + r2.tagsNotes.updated, 0);
});

test('a Stash path whose Vault row is in the trash: its own bucket, never offered for adding', async () => {
  const D = path.join(tmp, 'TR');
  const p = path.join(D, 'trashed.mp4');
  addMedia(p, { content: crypto.randomBytes(7401), user_trashed: 1 });
  const file = stashFile();
  const s = makeStash(file);
  s.scene({ title: 'In the trash' }, [s.file(s.folder(D), 'trashed.mp4', 7401)]);
  s.close();
  const lk = await look(file);
  assert.strictEqual(lk.scenes.matched, 0, 'a trashed row is never matched');
  assert.strictEqual(lk.notInVault.inTrash, 1);
  assert.strictEqual(lk.notInVault.addable, 0);
  assert.throws(() => job.addMissing(), { code: 'STASH_NOTHING_TO_ADD' });
  await job.close();
});

/* ── things the user deletes while an Add runs ─────────────────────────── */

test('a studio deleted during the Add (after it was made, before its files): skipped, no picture, the Add finishes', async () => {
  const D = path.join(tmp, 'MS');
  const a = addMedia(path.join(D, 'ms1.mp4'), { size: 7501 });
  const file = stashFile();
  const s = makeStash(file);
  const st = s.studio({ name: 'Deleted Midway', image_blob: 'd'.repeat(32) });
  s.blob('d'.repeat(32), Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x10, 0x00, 0x10, 0x03]), Buffer.alloc(60, 1)]));
  const msFolder = s.folder(D);
  // Its own library identity (sourceKey): the fixture's folders all share one created_at.
  s.db.prepare("UPDATE folders SET created_at = '2026-03-03T00:00:00Z#ms' WHERE id = ?").run(msFolder);
  s.scene({ title: 'MS', studio_id: st }, [s.file(msFolder, 'ms1.mp4', 7501)]);
  s.close();
  await look(file);
  const coversBefore = covers.length;
  let deleted = false;
  job._setForTest({
    sliceMs: 0,
    yieldFn: async () => {
      const row2 = db.get().prepare("SELECT id FROM studios WHERE name = 'Deleted Midway'").get();
      if (!deleted && row2) { require('../lib/studios').remove(row2.id); deleted = true; }
      await new Promise((r) => setImmediate(r));
    },
  });
  try {
    const r = await add();
    assert.ok(deleted, JSON.stringify(r.studios) + JSON.stringify(job.status().look.studios));
    assert.strictEqual(r.studios.created, 1);
    assert.strictEqual(r.studios.leftDeleted, 1);
    assert.strictEqual(r.studios.files, 0);
    assert.strictEqual(r.studios.pictures + r.studios.picturesFailed, 0, 'no picture for a studio that is gone');
    assert.strictEqual(covers.length, coversBefore);
    assert.strictEqual(row(a).studio_id, null);
  } finally {
    job._setForTest({ sliceMs: undefined, yieldFn: undefined });
  }
});

test('the Stash groups folder deleted between two groups: the rest are skipped, the Add finishes', async () => {
  const D = path.join(tmp, 'MG');
  addMedia(path.join(D, 'mg1.mp4'), { size: 7601 });
  addMedia(path.join(D, 'mg2.mp4'), { size: 7602 });
  const file = stashFile();
  const s = makeStash(file);
  const fo = s.folder(D);
  s.db.prepare("UPDATE folders SET created_at = '2026-03-04T00:00:00Z#mg' WHERE id = ?").run(fo);
  const s1 = s.scene({ title: 'MG1' }, [s.file(fo, 'mg1.mp4', 7601)]);
  const s2 = s.scene({ title: 'MG2' }, [s.file(fo, 'mg2.mp4', 7602)]);
  s.group('First group', [[s1, 1]]);
  s.group('Second group', [[s2, 1]]);
  s.close();
  // A fresh folder for this library: take any earlier one out of the way.
  for (const c of db.get().prepare("SELECT id FROM collections WHERE kind = 'folder' AND name LIKE 'Stash groups%'").all()) db.deleteCollection(c.id);
  await look(file);
  let deleted = false;
  job._setForTest({
    sliceMs: 0,
    yieldFn: async () => {
      const st = job.status();
      const folderRow = db.get().prepare("SELECT id FROM collections WHERE kind = 'folder' AND name = 'Stash groups'").get();
      if (!deleted && st.phase === 'groups' && folderRow && db.get().prepare('SELECT 1 FROM collections WHERE parent_id = ?').get(folderRow.id)) {
        db.deleteCollection(folderRow.id);
        deleted = true;
      }
      await new Promise((r) => setImmediate(r));
    },
  });
  try {
    const r = await add({ studios: false, people: false });
    assert.ok(deleted);
    assert.strictEqual(r.collections.created, 1);
    assert.strictEqual(r.collections.leftDeleted, 1);
    assert.strictEqual(db.get().prepare("SELECT COUNT(*) AS n FROM collections WHERE name = 'Second group'").get().n, 0);
  } finally {
    job._setForTest({ sliceMs: undefined, yieldFn: undefined });
  }
});

/* ── "is it in Vault already" without the any-case index ───────────────── */

test('Look right after unlock (no any-case index yet): one pass over media, however many files; same answers as with the index', { skip: process.platform !== 'win32' && 'any-case paths are Windows only' }, async () => {
  const plan = require('../lib/stash/plan');
  const store = require('../lib/watchers/store');
  const d = db.get();
  const T = path.join(tmp, 'NC');
  async function libraryOf(n, tag) {
    const file = stashFile();
    const s = makeStash(file);
    const fo = s.folder(path.join(T, tag));
    s.db.prepare('UPDATE folders SET created_at = ? WHERE id = ?').run(`2026-05-05T00:00:00Z#${tag}`, fo);
    for (let i = 0; i < n; i++) {
      const name = `${tag}-${i}.mp4`;
      if (i % 3 === 0) {
        // In Vault's trash, spelled in another case: found only by the any-case step.
        addMedia(path.join(T, tag, name).toUpperCase(), { size: 3, user_trashed: 1 });
      } else {
        fs.mkdirSync(path.join(T, tag), { recursive: true });
        fs.writeFileSync(path.join(T, tag, name), 'x');
      }
      s.scene({ title: name }, [s.file(fo, name, 99)]);
    }
    s.close();
    return file;
  }
  const small = await libraryOf(6, 'small');
  const big = await libraryOf(90, 'big');
  const realRowAt = store.rowAt;
  let rowAtCalls = 0;
  store.rowAt = (p) => { rowAtCalls++; return realRowAt(p); };
  const counts = (lk) => ({ addable: lk.notInVault.addable, inTrash: lk.notInVault.inTrash, inVault: lk.notInVault.inVault });
  try {
    // With the index.
    assert.ok(d.prepare("SELECT 1 FROM sqlite_master WHERE name = 'idx_media_filepath_nocase'").get(), 'a new library has it');
    const withIdx = { small: counts(await look(small)), big: counts(await look(big)) };
    assert.deepStrictEqual(withIdx.small, { addable: 4, inTrash: 2, inVault: 0 });
    assert.deepStrictEqual(withIdx.big, { addable: 60, inTrash: 30, inVault: 0 });
    assert.ok(rowAtCalls > 0);

    // Without it (as just after unlock, before the background build).
    d.exec('DROP INDEX idx_media_filepath_nocase');
    rowAtCalls = 0;
    let before = plan._scans();
    const smallNo = counts(await look(small));
    assert.strictEqual(plan._scans() - before, 1, '6 files: one pass');
    before = plan._scans();
    const bigNo = counts(await look(big));
    assert.strictEqual(plan._scans() - before, 1, '90 files: still one pass');
    assert.strictEqual(rowAtCalls, 0, 'the unindexed any-case lookup is never used');
    assert.deepStrictEqual({ small: smallNo, big: bigNo }, withIdx, 'the same answers');
  } finally {
    store.rowAt = realRowAt;
    d.exec('CREATE INDEX IF NOT EXISTS idx_media_filepath_nocase ON media(filepath COLLATE NOCASE)');
    await job.close();
  }
});

test('what you took out after an import stays out: a file removed from an imported collection, a deleted saved search (Look and Add agree)', async () => {
  const d = db.get();
  await look(wFile);
  await add();   // whatever an earlier test left to do
  const base = await look(wFile);
  assert.strictEqual(base.groups.grow, 0);
  // A file the import put in one of its collections, taken out by the user.
  const item = d.prepare(`SELECT ci.source, ci.collection_id, ci.media_id FROM stash_import_coll_items ci
    JOIN collection_items c ON c.collection_id = ci.collection_id AND c.media_id = ci.media_id LIMIT 1`).get();
  assert.ok(item, 'the fixture has an imported collection with a file');
  d.prepare('DELETE FROM collection_items WHERE collection_id = ? AND media_id = ?').run(item.collection_id, item.media_id);
  // A saved search the import made, deleted by the user.
  const made = d.prepare("SELECT vault_id, stash_key FROM stash_import_items WHERE kind = 'filter-created' LIMIT 1").get();
  assert.ok(made, 'the fixture has an imported saved search');
  const name = d.prepare('SELECT name FROM saved_searches WHERE id = ?').get(made.vault_id).name;
  d.prepare('DELETE FROM saved_searches WHERE id = ?').run(made.vault_id);

  const lk = await look(wFile);
  assert.strictEqual(lk.groups.grow, 0, 'the removed file is not "new" for its collection');
  const gone = lk.savedFilters.fit.filter((f) => f.deleted);
  assert.deepStrictEqual(gone.map((f) => f.name), [name], 'the deleted one is told apart from the ones in Vault');
  assert.ok(!lk.savedFilters.fit.find((f) => f.name === name).have);
  const SI = require('../player-lib/stash-import.js');
  assert.strictEqual(SI.siRows(lk).find((x) => x.id === 'filters').count, 0);
  assert.strictEqual(SI.siRows(lk).find((x) => x.id === 'groups').count, 0);

  const r = await add();
  assert.strictEqual(r.collections.updated, 0);
  assert.ok(!d.prepare('SELECT 1 FROM collection_items WHERE collection_id = ? AND media_id = ?').get(item.collection_id, item.media_id), 'it stays out');
  assert.strictEqual(r.savedSearches.added, 0);
  assert.ok(!d.prepare('SELECT 1 FROM saved_searches WHERE name = ?').get(name), 'it stays deleted');
  await job.close();
});
