/**
 * Tag clean-up (lib/tag-tidy.js): merges, chains, split again, the user's own
 * and removed tags through a rescan, automatic spelling merges and the words
 * they must leave alone, kept apart, jobs that resume, odd stored values.
 */

require('./helpers/no-real-lm');   // never the user's own LM Studio
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-tag-tidy-'));
process.env.VAULT_DB = path.join(tmp, 'library.db');
process.env.VAULT_SETTINGS_FILE = path.join(tmp, 'settings.json');
process.env.VAULT_OFFLINE = '1';
delete process.env.VAULT_DB_PASSWORD;

const config = require('../config');
config.embeddings.enabled = false;
const db = require('../lib/database');
const tidy = require('../lib/tag-tidy');

let auto = false;
let live = true;
test.before(() => {
  db.init();
  db.get().pragma('synchronous = OFF');
  tidy._setAuto(() => auto);
  tidy.configure({ getDb: () => (live ? db.get() : null) });
});
test.after(async () => {
  await tidy._idle();
  db.close();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
});

let n = 0;
function file(tags, extra = {}) {
  const fp = path.join(tmp, `f${++n}.mp4`);
  db.saveMedia({ filepath: fp, filename: path.basename(fp), mediaType: 'video', tags, ...extra });
  return db.getMediaId(fp);
}
const rescan = (id, tags, extra = {}) => {
  const m = db.get().prepare('SELECT filepath, filename FROM media WHERE id = ?').get(id);
  db.saveMedia({ filepath: m.filepath, filename: m.filename, mediaType: 'video', tags, ...extra });
};
const tagsOf = (id) => JSON.parse(db.get().prepare('SELECT tags FROM media WHERE id = ?').pluck().get(id));
const cleanOf = (id) => JSON.parse(db.get().prepare('SELECT tags FROM media_clean WHERE media_id = ?').pluck().get(id));
const src = (id) => {
  const r = db.get().prepare('SELECT ai, own, blocked, legacy FROM media_tag_src WHERE media_id = ?').get(id);
  return r ? { ai: JSON.parse(r.ai), own: JSON.parse(r.own), blocked: JSON.parse(r.blocked), legacy: r.legacy } : null;
};
const survey = async () => {
  tidy._state.cache = null;
  return tidy.tidy(db.get(), { waitMs: 20000 });
};
/** Forget every rule and file, for tests that count the whole library. */
function wipe() {
  db.get().exec(`DELETE FROM media; DELETE FROM media_clean; DELETE FROM media_tag_src; DELETE FROM tag_merges;
    DELETE FROM tag_merge_groups; DELETE FROM tag_apart; DELETE FROM tag_apart_pairs; DELETE FROM tag_spell;
    DELETE FROM tag_jobs; DELETE FROM tag_meta WHERE key <> 'rev'; UPDATE tag_meta SET value = value + 1 WHERE key = 'rev';`);
  tidy._state.cache = null;
  tidy._state.vocab = null;
}

test('names: trimmed, single spaces, 100 characters; not a name stays out', () => {
  assert.strictEqual(tidy.norm('  Out   Door '), 'out door');
  assert.strictEqual(tidy.show(' Red\tDress\n'), 'Red Dress');
  assert.strictEqual(tidy.norm(12), '12');
  for (const v of [null, undefined, {}, [], true, '', '   ', NaN]) assert.strictEqual(tidy.norm(v), null);
  assert.strictEqual([...tidy.show('x'.repeat(300))].length, 100);
  assert.strictEqual([...tidy.show('\u{1F600}'.repeat(150))].length, 100);
});

test('a file nothing applies to is saved as before: the list as it came, no row beside it', () => {
  const id = file(['Beach', 'beach', ' Sea ']);
  assert.strictEqual(db.get().prepare('SELECT tags FROM media WHERE id = ?').pluck().get(id), '["Beach","beach"," Sea "]');
  assert.strictEqual(src(id), null);
  assert.deepStrictEqual(tidy.fileTags(db.get(), id), { own: [], ai: ['Beach', 'Sea'], removed: [] });
});

test('merge acts on every file with the tag, and keeps the AI\'s words beside the result', () => {
  const a = file(['outdoor', 'beach']);
  const b = file(['Outside', 'night']);
  const c = file(['beach']);
  const r = tidy.merge(db.get(), { tags: ['outdoor', 'Outside'], keep: 'outdoor' });
  assert.ok(r.mergeId > 0);
  assert.strictEqual(r.files, 1);
  assert.strictEqual(r.job, undefined);
  assert.deepStrictEqual(tagsOf(a), ['outdoor', 'beach']);
  assert.deepStrictEqual(tagsOf(b), ['outdoor', 'night']);
  assert.deepStrictEqual(cleanOf(b), ['outdoor', 'night']);
  assert.deepStrictEqual(src(b), { ai: ['Outside', 'night'], own: [], blocked: [], legacy: null });
  assert.strictEqual(src(c), null);
  const list = tidy.listMerges(db.get(), { q: 'outsi' });
  assert.strictEqual(list.total, 1);
  assert.deepStrictEqual([list.merges[0].kind, list.merges[0].from, list.merges[0].to, list.merges[0].files], ['user', ['outside'], 'outdoor', 1]);
  assert.strictEqual(tidy.listMerges(db.get(), { q: 'zzz' }).total, 0);
  // A scan that says the old word again lands on the kept name.
  const d = file(['OUTSIDE']);
  assert.deepStrictEqual(tagsOf(d), ['outdoor']);
  assert.deepStrictEqual(src(d).ai, ['OUTSIDE']);
});

test('chains resolve to the end, a custom name can be kept, and nothing loops', () => {
  const x = file(['patio']);
  const y = file(['outdoor', 'patio']);
  const m2 = tidy.merge(db.get(), { tags: ['outdoor', 'patio'], keep: 'Exterior' });   // a name none of them has
  assert.deepStrictEqual(tagsOf(x), ['exterior']);
  assert.deepStrictEqual(tagsOf(y), ['exterior']);
  const c = tidy._rules(db.get());
  assert.strictEqual(tidy._finalOf(c, 'outside'), 'exterior');     // outside -> outdoor -> exterior
  // Keeping a name that was merged away: the new group follows it to where it points today.
  // The files of the tag it had become are not renamed, and the earlier merge stays.
  const z = file(['veranda']);
  const before = db.get().prepare('SELECT from_tag, to_tag, group_id FROM tag_merges ORDER BY from_tag').all();
  const m3 = tidy.merge(db.get(), { tags: ['veranda'], keep: 'outside' });
  assert.strictEqual(m3.keep, 'exterior');
  assert.strictEqual(m3.files, 1);
  const c2 = tidy._rules(db.get());
  for (const t of ['outside', 'outdoor', 'patio', 'veranda']) assert.strictEqual(tidy._finalOf(c2, t), 'exterior');
  assert.deepStrictEqual(tagsOf(x), ['exterior']);
  assert.deepStrictEqual(tagsOf(z), ['exterior']);
  assert.deepStrictEqual(db.get().prepare("SELECT from_tag, to_tag, group_id FROM tag_merges WHERE from_tag != 'veranda' ORDER BY from_tag").all(), before);
  assert.throws(() => tidy.merge(db.get(), { tags: ['outside', 'exterior'], keep: 'outside' }), /already merged into "exterior"/);
  // A loop written by hand does not hang anything.
  db.get().prepare("INSERT INTO tag_merges (from_tag, to_tag, kind, group_id) VALUES ('loop-a', 'loop-b', 'user', 999), ('loop-b', 'loop-a', 'user', 999)").run();
  db.get().prepare("UPDATE tag_meta SET value = value + 1 WHERE key = 'rev'").run();
  assert.ok(['loop-a', 'loop-b'].includes(tidy._finalOf(tidy._rules(db.get()), 'loop-a')));
  db.get().prepare('DELETE FROM tag_merges WHERE group_id = 999').run();
  db.get().prepare("UPDATE tag_meta SET value = value + 1 WHERE key = 'rev'").run();
  // Split again, newest first: every file has its own words back.
  tidy.split(db.get(), m3.mergeId);
  assert.deepStrictEqual(tagsOf(x), ['exterior']);
  assert.deepStrictEqual(tagsOf(z), ['veranda']);
  tidy.split(db.get(), m2.mergeId);
  assert.deepStrictEqual(tagsOf(x), ['patio']);
  assert.deepStrictEqual(tagsOf(y), ['outdoor', 'patio']);
});

test('split again restores the original words, and is remembered as kept apart', () => {
  const b = file(['Out Side', 'x1']);
  const k = file(['outdoor']);
  const merges = tidy.listMerges(db.get()).merges.filter(m => m.to === 'outdoor');
  for (const m of merges) tidy.split(db.get(), m.id);
  const r = tidy.merge(db.get(), { tags: ['out side', 'outdoor'], keep: 'outdoor' });
  assert.deepStrictEqual(tagsOf(b), ['outdoor', 'x1']);
  const s = tidy.split(db.get(), r.mergeId);
  assert.strictEqual(s.files, 1);
  assert.deepStrictEqual(tagsOf(b), ['Out Side', 'x1']);
  assert.deepStrictEqual(tagsOf(k), ['outdoor']);
  const apart = tidy.listApart(db.get()).apart.find(a => a.tags.includes('out side'));
  assert.deepStrictEqual([apart.tags, apart.source], [['out side', 'outdoor'], 'split']);
  assert.throws(() => tidy.split(db.get(), r.mergeId), (e) => e.status === 404);
});

test('a rescan keeps the user\'s own tags and the ones they removed', () => {
  const id = file(['beach', 'sunset', 'crowd']);
  const d = db.get();
  assert.deepStrictEqual(tidy.fileOp(d, id, 'add', 'Holiday 2019'), { own: ['Holiday 2019'], ai: ['beach', 'sunset', 'crowd'], removed: [] });
  tidy.fileOp(d, id, 'remove', 'crowd');
  tidy.fileOp(d, id, 'own', 'sunset');
  assert.deepStrictEqual(tidy.fileTags(d, id), { own: ['Holiday 2019', 'sunset'], ai: ['beach'], removed: ['crowd'] });
  assert.deepStrictEqual(tagsOf(id), ['Holiday 2019', 'sunset', 'beach']);
  rescan(id, ['Crowd', 'pier']);
  assert.deepStrictEqual(tagsOf(id), ['Holiday 2019', 'sunset', 'pier']);
  assert.deepStrictEqual(cleanOf(id), ['holiday 2019', 'sunset', 'pier']);
  assert.deepStrictEqual(src(id), { ai: ['Crowd', 'pier'], own: ['Holiday 2019', 'sunset'], blocked: ['crowd'], legacy: null });
  assert.deepStrictEqual(tidy.fileOp(d, id, 'restore', 'crowd'), { own: ['Holiday 2019', 'sunset'], ai: ['Crowd', 'pier'], removed: [] });
  tidy.fileOp(d, id, 'remove', 'holiday 2019');
  assert.deepStrictEqual(tidy.fileTags(d, id).own, ['sunset']);
  assert.throws(() => tidy.fileOp(d, id, 'own', 'nothing like it'), (e) => e.code === 'NOT_AN_AI_TAG');
  assert.throws(() => tidy.fileOp(d, id, 'shout', 'x'), (e) => e.code === 'BAD_OP');
  assert.throws(() => tidy.fileOp(d, id, 'add', 'x'.repeat(101)), (e) => e.code === 'TAG_TOO_LONG');
  assert.throws(() => tidy.fileOp(d, id, 'add', '   '), (e) => e.code === 'BAD_TAG');
  assert.throws(() => tidy.fileOp(d, 987654, 'add', 'x'), (e) => e.status === 404);
});

test('a file with only the user\'s tags is not "analysed", and a failed scan keeps them', () => {
  const fp = path.join(tmp, 'own-only.mp4');
  db.get().prepare("INSERT INTO media (filepath, filename, media_type, processing_error) VALUES (?, 'own-only.mp4', 'video', 'unscanned')").run(fp);
  const id = db.getMediaId(fp);
  tidy.fileOp(db.get(), id, 'add', 'mine');
  assert.deepStrictEqual(tagsOf(id), ['mine']);
  assert.strictEqual(db.hasAnalysis(fp), false);
  assert.strictEqual(db.keepAnalysis(fp, 'boom'), false);
  db.saveMedia({ filepath: fp, filename: 'own-only.mp4', mediaType: 'video', error: 'Vision API error' });
  assert.deepStrictEqual(tagsOf(id), ['mine']);
  assert.deepStrictEqual(src(id), { ai: [], own: ['mine'], blocked: [], legacy: null });
  // The AI's tags do count, with or without a row beside them.
  const plain = file(['sea']);
  const m = db.get().prepare('SELECT filepath FROM media WHERE id = ?').pluck().get(plain);
  assert.strictEqual(db.hasAnalysis(m), true);
  tidy.fileOp(db.get(), plain, 'add', 'mine too');
  assert.strictEqual(db.hasAnalysis(m), true);
  assert.strictEqual(db.keepAnalysis(m, 'boom'), true);
  assert.deepStrictEqual(tagsOf(plain), ['mine too', 'sea']);
});

test('the old editor (a whole list): what is new is the user\'s, what is gone stays gone', () => {
  const id = file(['beach', 'sunset', 'crowd']);
  assert.strictEqual(db.setAiFields(id, { tags: ['beach', 'Sunset', 'family trip'], description: 'By the sea' }), true);
  assert.deepStrictEqual(tidy.fileTags(db.get(), id), { own: ['family trip'], ai: ['beach', 'sunset'], removed: ['crowd'] });
  assert.deepStrictEqual(tagsOf(id), ['family trip', 'beach', 'sunset']);
  assert.deepStrictEqual(src(id).ai, ['beach', 'sunset', 'crowd']);
  assert.strictEqual(db.getById(id).description, 'By the sea');
  assert.deepStrictEqual(JSON.parse(db.getById(id).tags_clean), ['family trip', 'beach', 'sunset']);
  // Taking the user's tag out again, and putting the removed one back by typing it.
  db.setAiFields(id, { tags: ['beach', 'sunset', 'crowd'] });
  assert.deepStrictEqual(tidy.fileTags(db.get(), id), { own: ['crowd'], ai: ['beach', 'sunset'], removed: [] });
  db.setAiFields(id, { tags: 'not a list' });
  assert.deepStrictEqual(tagsOf(id), []);
  assert.deepStrictEqual(src(id).ai, ['beach', 'sunset', 'crowd']);
  assert.strictEqual(db.setAiFields(987654, { tags: ['x'] }), false);
});

test('a duplicate copies the AI\'s words, not the other file\'s own or removed tags', async () => {
  const { processFile } = require('../commands/scan');
  const keep = config.dupes.minSizeBytes;
  config.dupes.minSizeBytes = 1;
  try {
    fs.mkdirSync(path.join(tmp, 'a'));
    fs.mkdirSync(path.join(tmp, 'b'));
    const one = path.join(tmp, 'a', 'clip one.mp4');
    const two = path.join(tmp, 'b', 'clip one.mp4');
    fs.writeFileSync(one, 'x'.repeat(4000));
    fs.writeFileSync(two, 'x'.repeat(4000));
    db.saveMedia({ filepath: one, filename: 'clip one.mp4', mediaType: 'video', filesize: 4000, tags: ['garden', 'dog'], description: 'A dog' });
    const first = db.getMediaId(one);
    tidy.fileOp(db.get(), first, 'add', 'private note');
    tidy.fileOp(db.get(), first, 'remove', 'dog');
    assert.deepStrictEqual(tagsOf(first), ['private note', 'garden']);
    const r = await processFile({ path: two, name: 'clip one.mp4', mediaType: 'video' }, {});
    assert.strictEqual(r.dupeOf, 'clip one.mp4');
    assert.deepStrictEqual(tagsOf(db.getMediaId(two)), ['garden', 'dog', 'dupe']);
  } finally {
    config.dupes.minSizeBytes = keep;
  }
});

test('odd stored values: not a list, not text, very long. Nothing is lost', () => {
  const d = db.get();
  const ins = d.prepare("INSERT INTO media (filepath, filename, media_type, tags) VALUES (?, ?, 'video', ?)");
  const long = 'L'.repeat(300);
  const ids = {};
  for (const [name, tags] of [['bad', 'beach, sea {'], ['obj', '{"a":1}'], ['mix', JSON.stringify([1, null, { a: 1 }, 'X', ['y'], true, long])], ['nul', null]]) {
    ids[name] = Number(ins.run(path.join(tmp, `odd-${name}.mp4`), `odd-${name}.mp4`, tags).lastInsertRowid);
  }
  // Walked by a job: left exactly as they are.
  tidy.merge(d, { tags: ['x', 'zz-none'], keep: 'x-kept' });
  assert.strictEqual(d.prepare('SELECT tags FROM media WHERE id = ?').pluck().get(ids.bad), 'beach, sea {');
  assert.deepStrictEqual(tagsOf(ids.mix), ['1', 'x-kept', long.slice(0, 100)]);
  assert.deepStrictEqual(src(ids.mix).ai, [1, null, { a: 1 }, 'X', ['y'], true, long]);
  // The user adds a tag: the text that was there is kept word for word.
  tidy.fileOp(d, ids.bad, 'add', 'mine');
  assert.deepStrictEqual(tagsOf(ids.bad), ['mine']);
  assert.deepStrictEqual(src(ids.bad), { ai: [], own: ['mine'], blocked: [], legacy: 'beach, sea {' });
  tidy.fileOp(d, ids.obj, 'add', 'mine');
  assert.strictEqual(src(ids.obj).legacy, '{"a":1}');
  tidy.fileOp(d, ids.nul, 'add', 'mine');
  assert.deepStrictEqual(src(ids.nul), { ai: [], own: ['mine'], blocked: [], legacy: null });
  assert.deepStrictEqual(tidy.fileTags(d, ids.mix), { own: [], ai: ['1', 'x-kept', long.slice(0, 100)], removed: [] });
  // Removing the long one works by the name it shows under.
  tidy.fileOp(d, ids.mix, 'remove', long.slice(0, 100));
  assert.deepStrictEqual(tagsOf(ids.mix), ['1', 'x-kept']);
});

test('deleting a record takes its row along; a database without the tables saves as before', () => {
  const id = file(['sea']);
  tidy.fileOp(db.get(), id, 'add', 'mine');
  assert.ok(src(id));
  db.deleteRecords([id]);
  assert.strictEqual(src(id), null);
  const d = db.get();
  d.exec('ALTER TABLE media_tag_src RENAME TO media_tag_src_gone');
  try {
    const fp = path.join(tmp, 'old-db.mp4');
    db.saveMedia({ filepath: fp, filename: 'old-db.mp4', mediaType: 'video', tags: ['Sea', 'sky'] });
    assert.deepStrictEqual(tagsOf(db.getMediaId(fp)), ['Sea', 'sky']);
  } finally {
    d.exec('ALTER TABLE media_tag_src_gone RENAME TO media_tag_src');
  }
  tidy.ensureSchema(d);      // running it again changes nothing
  assert.ok(d.prepare("SELECT 1 FROM sqlite_master WHERE name = 'media_tag_src_aid'").get());
});

test('spelling keys: what folds and what must not', () => {
  assert.strictEqual(tidy.baseKey('out_door'), tidy.baseKey('out door'));
  assert.strictEqual(tidy.baseKey('out-door'), 'out door');
  // Words written together are another name: only suggested, never merged by themselves.
  for (const [a, b] of [['co-op', 'coop'], ['sun set', 'sunset'], ['out door', 'outdoor'], ['re-sign', 'resign']]) {
    assert.notStrictEqual(tidy.autoKey(a), tidy.autoKey(b), a);
  }
  assert.strictEqual(tidy.baseKey('bj'), null);                 // under 4 letters: left alone
  assert.notStrictEqual(tidy.baseKey('top 1 0'), tidy.baseKey('top 10'));
  // Plurals fold by themselves only for everyday nouns on the list.
  assert.strictEqual(tidy.autoKey('Beaches'.toLowerCase()), 'beach');
  assert.strictEqual(tidy.autoKey('palm_trees'), 'palm tree');
  assert.strictEqual(tidy.autoKey('parties'), 'party');
  for (const w of ['andreas', 'silas', 'lucas', 'vegas', 'bangs', 'shades', 'flats', 'spirits', 'nylons', 'scrubs', 'drawers',
    'quarters', 'chaps', 'glasses', 'pumps', 'jeans', 'news', 'outdoors']) {
    assert.strictEqual(tidy.autoKey(w), w, w);
  }
  for (const w of ['glasses', 'news', 'jeans', 'series', 'dress', 'bus', 'cats', 'penis', 'boss', 'virus', 'shorts', 'pants']) {
    assert.strictEqual(tidy.singular(w), null, w);
  }
  assert.strictEqual(tidy.singular('beaches'), 'beach');
  assert.strictEqual(tidy.singular('parties'), 'party');
  assert.strictEqual(tidy.singular('tattoos'), 'tattoo');
  assert.strictEqual(tidy.singularKey('red dresses'), null);
  assert.strictEqual(tidy.singularKey('日本語s'), null);
  assert.strictEqual(tidy.nameLike('Carlos', ['beach', 'Carlos', 'sea']), true);
  assert.strictEqual(tidy.nameLike('Beaches', ['Beaches', 'Sea', 'Sky']), false);   // the model writes everything with a capital
  assert.strictEqual(tidy.within1('brunette', 'brunete'), true);
  assert.strictEqual(tidy.within1('brunette', 'brunetes'), false);
});

test('automatic spelling merges: capitals, separators and everyday plurals fold; different words and names stay', async () => {
  wipe();
  const add = (tag, times) => { const ids = []; for (let i = 0; i < times; i++) ids.push(file([tag, `u${n}`])); return ids; };
  add('out door', 3);
  const [caps] = add('OUT DOOR', 1);
  const [under] = add('out_door', 1);
  const dash = file(['Out-Door', 'Sunny', 'Beach day']);
  add('outdoor', 2); const [outdoors] = add('outdoors', 1);
  add('beach', 3); const [beaches] = add('beaches', 1);
  add('party', 1); add('parties', 2);
  add('tattoo', 2); add('tattoos', 2);
  add('palm tree', 2); const [palms] = add('Palm_Trees', 1);
  // Different words, names, and plurals that mean something else: never merged by themselves.
  const keepers = ['glass', 'glasses', 'new', 'news', 'jean', 'jeans', 'series', 'serie', 'dress', 'dres', 'bus', 'buses',
    'carlo', 'spool', 'sky', 's-k-y', '日本', '日本s', 'sea_side', 'sea-sides', 'andrea', 'andreas', 'bang', 'bangs',
    'co-op', 'coop', 'sila', 'silas', 'shade', 'shades', 'sun set', 'sunset'];
  const kept = {};
  for (const t of keepers) [kept[t]] = add(t, 2);
  const [carlos] = add('Carlos', 2);
  // The user said these two are different before the first tidy.
  add('beach house', 2); const [houses] = add('beach houses', 1);
  tidy.keepApart(db.get(), { tags: ['beach house', 'beach houses'] });
  // A tag of the user's is theirs: counted, merged like any other, never lost.
  tidy.fileOp(db.get(), under, 'add', 'Out-Door');

  auto = true;
  const first = await survey();
  await tidy._idle();
  assert.strictEqual(first.autoSpelling, true);
  assert.deepStrictEqual(tagsOf(dash).slice(0, 1), ['out door']);
  assert.deepStrictEqual(tagsOf(under).slice(0, 1), ['out door']);
  assert.deepStrictEqual(tagsOf(caps).slice(0, 1), ['OUT DOOR']);      // the kept name, as it was written
  assert.deepStrictEqual(src(dash).ai[0], 'Out-Door');
  assert.deepStrictEqual(src(under).own, ['Out-Door']);
  assert.deepStrictEqual(tagsOf(beaches)[0], 'beach');
  assert.deepStrictEqual(tagsOf(palms)[0], 'palm tree');
  assert.deepStrictEqual(tagsOf(outdoors)[0], 'outdoors');             // "outdoor" is not on the list of everyday nouns
  const c = tidy._rules(db.get());
  assert.strictEqual(tidy._finalOf(c, 'party'), 'parties');        // the most used form is kept
  assert.ok(['tattoo', 'tattoos'].includes(tidy._finalOf(c, 'tattoos')));
  for (const t of keepers) {
    assert.strictEqual(tidy._finalOf(c, t), t, `${t} must stay`);
    assert.strictEqual(tagsOf(kept[t])[0], t);
  }
  assert.strictEqual(tagsOf(carlos)[0], 'Carlos');
  assert.strictEqual(tidy._finalOf(c, 'carlos'), 'carlos');
  assert.strictEqual(tagsOf(houses)[0], 'beach houses');
  const merges = tidy.listMerges(db.get(), { q: 'out door' }).merges;
  assert.deepStrictEqual([merges.length, merges[0].kind, merges[0].to, merges[0].from], [1, 'spelling', 'out door', ['out-door', 'out_door']]);
  assert.strictEqual(merges[0].files, 2);
  // Other plural pairs are offered under "spelling", also with the setting on; joined words under "same".
  const listed = await survey();
  const pairOf = (kind, x, y) => listed.groups.find(g => g.kind === kind && g.tags.some(t => t.tag === x) && g.tags.some(t => t.tag === y));
  for (const [x, y] of [['outdoor', 'outdoors'], ['andrea', 'andreas'], ['bang', 'bangs'], ['sila', 'silas'], ['shade', 'shades']]) {
    assert.ok(pairOf('spelling', x, y), `${x}/${y} is offered for review`);
  }
  assert.ok(pairOf('same', 'co-op', 'coop') && pairOf('same', 'sun set', 'sunset'));
  assert.ok(!pairOf('spelling', 'glass', 'glasses') && !pairOf('spelling', 'jean', 'jeans') && !pairOf('spelling', 'new', 'news'));

  // After the first tidy a scan folds a new variant by itself, and only then.
  const fresh = file(['OUT-DOOR', 'Beaches', 'Glasses', 'beach houses', 'brand new thing', 'Brand-New-Things', 'Andreas', 'Silas']);
  assert.deepStrictEqual(tagsOf(fresh), ['out door', 'beach', 'Glasses', 'beach houses', 'brand new thing', 'Brand-New-Things', 'Andreas', 'Silas']);
  assert.deepStrictEqual(src(fresh).ai.slice(0, 2), ['OUT-DOOR', 'Beaches']);
  assert.deepStrictEqual(tagsOf(file(['Brand_New_Thing', 'palm-trees'])), ['brand new thing', 'palm tree']);
  const name = file(['beach', 'sea', 'sky', 'Parker', 'Parkers']);
  assert.deepStrictEqual(tagsOf(name), ['beach', 'sea', 'sky', 'Parker', 'Parkers']);
  await tidy._idle(); tidy.kick(); await tidy._idle();

  // Split again: not merged by itself a second time, by the tidy or by a scan.
  const g = tidy.listMerges(db.get(), { q: 'beaches' }).merges[0];
  tidy.split(db.get(), g.id);
  assert.strictEqual(tagsOf(beaches)[0], 'beaches');
  assert.deepStrictEqual(tagsOf(fresh).slice(0, 2), ['out door', 'Beaches']);
  tidy._state.dirty = true;
  await survey();
  await tidy._idle();
  assert.strictEqual(tagsOf(beaches)[0], 'beaches');
  assert.deepStrictEqual(tagsOf(file(['Beaches'])), ['Beaches']);

  // Turned off: nothing new is merged, what is merged stays merged.
  auto = false;
  const late = file(['Out__Door', 'out-door']);
  assert.deepStrictEqual(tagsOf(late), ['Out__Door', 'out door']);
  const off = await survey();
  assert.strictEqual(off.autoSpelling, false);
  const sp = off.groups.find(x => x.kind === 'spelling' && x.keep === 'out door');
  assert.deepStrictEqual(sp.tags.map(t => t.tag), ['out door', 'out__door']);
  assert.ok(!off.groups.some(x => x.tags.some(t => t.tag === 'beaches') && x.tags.some(t => t.tag === 'beach')), 'a split pair is not suggested again');

  // Turned on again: the group that was waiting stays listed until it is merged, and the merges start at once.
  live = false;                       // the background cannot run yet
  auto = true;
  tidy.setAutoSpelling(true, db.get());
  const waiting = await tidy.tidy(db.get(), { waitMs: 0 });
  assert.strictEqual(waiting.state, 'working');
  assert.ok(waiting.groups.some(x => x.id === sp.id), 'still listed while it waits');
  assert.deepStrictEqual(tagsOf(late), ['Out__Door', 'out door']);
  live = true;
  tidy.kick();                        // what the settings route does; no new count was asked for
  await tidy._idle();
  assert.deepStrictEqual(tagsOf(late), ['out door']);
  const done = await tidy.tidy(db.get(), { waitMs: 20000 });
  assert.ok(!done.groups.some(x => x.id === sp.id));
  auto = false;
});

test('suggestions: probably the same, often used together (with example files), kept apart', async () => {
  wipe();
  auto = false;
  const many = (tags, times) => { for (let i = 0; i < times; i++) file(tags); };
  many(['beach', 'sand', 'towel'], 6);
  many(['beach scene'], 2);
  many(['dancing', 'woman'], 5);
  many(['dance'], 3);
  many(['brunette'], 12);
  many(['brunete'], 1);
  many(['3 girls'], 8);
  many(['2 girls'], 1);
  many(['kitchen'], 4);
  const r = await survey();
  assert.strictEqual(r.state, 'ready');
  const has = (kind, ...tags) => r.groups.some(g => g.kind === kind && tags.every(t => g.tags.some(x => x.tag === t)));
  assert.ok(has('same', 'beach', 'beach scene'));
  assert.ok(has('same', 'dancing', 'dance'));
  assert.ok(has('same', 'brunette', 'brunete'));
  assert.ok(!has('same', '3 girls', '2 girls'), 'numbers are not typos');
  const same = r.groups.find(g => g.kind === 'same' && g.keep === 'brunette');
  assert.deepStrictEqual(same.tags, [{ tag: 'brunette', files: 12 }, { tag: 'brunete', files: 1 }]);
  const tog = r.groups.find(g => g.kind === 'together' && g.tags.some(t => t.tag === 'sand') && g.tags.some(t => t.tag === 'towel'));
  assert.ok(tog);
  assert.strictEqual(tog.both, 6);
  assert.strictEqual(tog.examples.length, 4);
  assert.ok(tog.examples.every(e => e.id > 0 && /\.mp4$/.test(e.filename)));
  assert.ok(!('examples' in same));
  assert.strictEqual(r.counts.review, r.groups.length);
  assert.strictEqual(r.moreGroups, false);
  assert.strictEqual(r.counts.tags, 12);

  // Kept apart: gone from the list at once, and from the next count.
  const kept = tidy.keepApart(db.get(), { tags: ['dancing', 'dance'] });
  const again = await tidy.tidy(db.get(), { waitMs: 20000 });
  assert.ok(!again.groups.some(g => g.tags.some(t => t.tag === 'dance')));
  assert.strictEqual(again.counts.apart, 1);
  assert.strictEqual(tidy.keepApart(db.get(), { tags: ['Dance', 'dancing'] }).id, kept.id);
  tidy.removeApart(db.get(), kept.id);
  assert.throws(() => tidy.removeApart(db.get(), kept.id), (e) => e.status === 404);
  const back = await tidy.tidy(db.get(), { waitMs: 20000 });
  assert.ok(back.groups.some(g => g.tags.some(t => t.tag === 'dance')));
  // Merging by hand ends a "keep apart" that named two of the tags.
  tidy.keepApart(db.get(), { tags: ['sand', 'towel'] });
  tidy.merge(db.get(), { tags: ['sand', 'towel'], keep: 'sand' });
  assert.strictEqual(tidy.listApart(db.get()).total, 0);

  // All tags, and a name that was merged away.
  await tidy.tidy(db.get(), { waitMs: 20000 });
  const all = tidy.listTags(db.get(), {});
  assert.strictEqual(all.tags[0].tag, 'brunette');
  assert.deepStrictEqual(Object.keys(all.tags[0]).sort(), ['files', 'own', 'tag']);
  const q = tidy.listTags(db.get(), { q: 'Towel' });
  assert.deepStrictEqual([q.total, q.mergedInto], [0, 'sand']);
  assert.deepStrictEqual(tidy.listTags(db.get(), { q: 'girl', limit: 1 }).tags, [{ tag: '3 girls', files: 8, own: 0 }]);
});

test('a big merge is a job: it survives a stop halfway, a rescan in the middle, and a lock', async () => {
  wipe();
  auto = false;
  const ids = [];
  for (let i = 0; i < 600; i++) ids.push(file(i % 3 === 0 ? ['kitten', 'x'] : ['cat', 'y']));
  tidy._setTimes({ inline: 0 });
  live = false;                              // the vault is locked: nothing runs in the background
  const r = tidy.merge(db.get(), { tags: ['kitten', 'cat'], keep: 'cat' });
  tidy._setTimes({ inline: 60 });
  assert.ok(r.job && r.job.running && r.job.kind === 'merge' && r.job.total >= 600);
  await tidy._idle();
  const left = () => db.get().prepare("SELECT count(*) FROM media WHERE tags LIKE '%kitten%'").pluck().get();
  const before = left();
  assert.ok(before > 100, 'most of the work is still to do');
  assert.strictEqual(tidy.jobStatus(db.get()).running, true);
  // A scan in the middle sees the rule already.
  rescan(ids[597], ['Kitten', 'z']);
  assert.deepStrictEqual(tagsOf(ids[597]), ['cat', 'z']);
  // A few steps, then a "crash": the cursor was saved with each step.
  const gen = tidy._applyGen(db.get(), db.get().prepare('SELECT id FROM tag_jobs').pluck().get());
  gen.next(); gen.next();
  const mid = left();
  assert.ok(mid < before && mid > 0);
  const cursor = db.get().prepare('SELECT cursor FROM tag_jobs').pluck().get();
  assert.ok(cursor > 0);
  // Unlocked again: the job goes on from where it was and ends.
  live = true;
  await tidy.start();
  await tidy._idle();
  assert.strictEqual(left(), 0);
  assert.strictEqual(db.get().prepare('SELECT count(*) FROM tag_jobs').pluck().get(), 0);
  assert.deepStrictEqual(tidy.jobStatus(db.get()), { running: false, kind: null, done: 0, total: 0 });
  assert.deepStrictEqual(tagsOf(ids[0]), ['cat', 'x']);
  assert.deepStrictEqual(src(ids[0]).ai, ['kitten', 'x']);
  // 199 by the job; the 200th was the file the scan rewrote.
  assert.strictEqual(tidy.listMerges(db.get()).merges[0].files, 199);
  // Running it all again changes nothing.
  const v = db.get().prepare("SELECT value FROM library_meta WHERE key = 'version'").pluck().get();
  db.get().prepare("INSERT INTO tag_jobs (kind, payload) VALUES ('merge', ?)").run(JSON.stringify({ tags: ['kitten'], count: true }));
  await tidy.start();
  await tidy._idle();
  assert.strictEqual(db.get().prepare("SELECT value FROM library_meta WHERE key = 'version'").pluck().get(), v);
  assert.strictEqual(tidy.listMerges(db.get()).merges[0].files, 199);
});

test('with the search index built, a merge finds its files through it', async () => {
  wipe();
  const d = db.get();
  const a = file(['Sunny  Day', 'x']);          // two spaces: still found
  const b = file(['sunny-day']);
  const c = file(['sunny', 'day']);
  for (let i = 0; i < 50; i++) file(['filler']);
  const names = d.prepare("SELECT count(*) FROM media_search_names WHERE media_search_names MATCH '{tags} : \"sunny\"'").pluck().get();
  if (!names) { test.skip?.('search tables are filled by the server only'); return; }
  d.prepare("UPDATE library_meta SET value = 1 WHERE key = 'search_built'").run();
  try {
    const r = tidy.merge(d, { tags: ['sunny day', 'sunny-day'], keep: 'sunshine' });
    assert.strictEqual(r.files, 2);
    assert.deepStrictEqual([tagsOf(a), tagsOf(b), tagsOf(c)], [['sunshine', 'x'], ['sunshine'], ['sunny', 'day']]);
  } finally {
    d.prepare("UPDATE library_meta SET value = 0 WHERE key = 'search_built'").run();
  }
});

test('the scan vocabulary: the AI\'s most used tags after merging, never the user\'s own, a starter when empty', async () => {
  wipe();
  auto = false;
  assert.deepStrictEqual(tidy.vocabNow(db.get()).tagVocab, tidy.STARTER);
  wipe();
  for (let i = 0; i < 5; i++) file(['garden', 'dog']);
  for (let i = 0; i < 3; i++) file(['puppy']);
  const one = file(['garden']);
  tidy.fileOp(db.get(), one, 'add', 'my secret project');
  tidy.merge(db.get(), { tags: ['puppy', 'dog'], keep: 'dog' });
  db.saveMedia({ filepath: path.join(tmp, 'themed.mp4'), filename: 'themed.mp4', mediaType: 'video', tags: ['x'.repeat(60)], themes: ['Summer', 'travel'] });
  db.get().prepare("DELETE FROM tag_meta WHERE key = 'vocab'").run();
  const v = tidy.vocabNow(db.get());
  assert.deepStrictEqual(v.tagVocab.slice(0, 2), ['dog', 'garden']);
  assert.ok(!v.tagVocab.includes('my secret project') && !v.tagVocab.includes('puppy') && !v.tagVocab.includes('x'.repeat(60)));
  assert.ok(v.tagVocab.includes(tidy.STARTER[0]) && v.tagVocab.length <= 60);
  assert.deepStrictEqual(v.themeVocab, ['summer', 'travel']);
  // The server reads what the last count kept, without counting.
  tidy._state.vocab = null;
  assert.deepStrictEqual(tidy.scanVocab(db.get()), v);
  assert.strictEqual(tidy.scanVocab(db.get()), tidy.scanVocab(db.get()), 'not read again for every file');
});
