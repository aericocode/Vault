/**
 * Tag clean-up, fix round 1 (lib/tag-tidy.js): one test per fault two
 * independent checks found, and a short random run of the rule everything
 * rests on: with no job waiting, media.tags is what the file's own words and
 * the rules of the moment give.
 */

require('./helpers/no-real-lm');   // never the user's own LM Studio
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-tag-fixes-'));
process.env.VAULT_DB = path.join(tmp, 'library.db');
process.env.VAULT_SETTINGS_FILE = path.join(tmp, 'settings.json');
process.env.VAULT_OFFLINE = '1';
delete process.env.VAULT_DB_PASSWORD;

const config = require('../config');
config.embeddings.enabled = false;
const db = require('../lib/database');
const tidy = require('../lib/tag-tidy');

let auto = false;
let d;
test.before(() => {
  db.init();
  d = db.get();
  d.pragma('synchronous = OFF');
  tidy._setAuto(() => auto);
  tidy.configure({ getDb: () => db.get() });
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
const rescan = (id, tags) => {
  const m = d.prepare('SELECT filepath, filename FROM media WHERE id = ?').get(id);
  db.saveMedia({ filepath: m.filepath, filename: m.filename, mediaType: 'video', tags });
};
const tagsOf = (id) => JSON.parse(d.prepare('SELECT tags FROM media WHERE id = ?').pluck().get(id));
const src = (id) => {
  const r = d.prepare('SELECT ai, own, blocked FROM media_tag_src WHERE media_id = ?').get(id);
  return r ? { ai: JSON.parse(r.ai), own: JSON.parse(r.own), blocked: JSON.parse(r.blocked) } : null;
};
const settle = async () => {
  for (let i = 0; i < 50; i++) {
    await tidy._idle();
    if (!d.prepare('SELECT 1 FROM tag_jobs LIMIT 1').get()) return;
    tidy.kick();
  }
  throw new Error('jobs never finished');
};
const survey = async () => {
  tidy._state.cache = null;
  const r = await tidy.tidy(d, { waitMs: 20000 });
  await settle();
  return r;
};
/** Every rule as stored: what an undo must put back exactly. */
const rulesDump = () => JSON.stringify({
  merges: d.prepare('SELECT from_tag, to_tag, kind, group_id, created_at FROM tag_merges ORDER BY from_tag').all(),
  groups: d.prepare('SELECT id, kind, to_tag, created_at FROM tag_merge_groups ORDER BY id').all(),
  apart: d.prepare('SELECT id, tags, source, created_at FROM tag_apart ORDER BY id').all(),
  pairs: d.prepare('SELECT a, b, apart_id FROM tag_apart_pairs ORDER BY a, b, apart_id').all(),
});
function wipe() {
  d.exec(`DELETE FROM media; DELETE FROM media_clean; DELETE FROM media_tag_src; DELETE FROM tag_merges;
    DELETE FROM tag_merge_groups; DELETE FROM tag_apart; DELETE FROM tag_apart_pairs; DELETE FROM tag_spell;
    DELETE FROM tag_jobs; DELETE FROM tag_undo; DELETE FROM tag_meta WHERE key != 'rev';
    UPDATE tag_meta SET value = value + 1 WHERE key = 'rev';`);
  tidy._state.cache = null;
  tidy._state.dirty = false;
}

/* ── 1. Removed tags are the file's own words; jobs reach hidden names ── */

test('a tag removed while merged stays removed after split again, and only that word', async () => {
  const id = file(['outdoors', 'sun']);
  file(['outdoor']);
  const m = tidy.merge(d, { tags: ['outdoors'], keep: 'outdoor' });
  assert.deepStrictEqual(tagsOf(id), ['outdoor', 'sun']);
  assert.deepStrictEqual(tidy.fileOp(d, id, 'remove', 'outdoor'), { own: [], ai: ['sun'], removed: ['outdoor'] });
  assert.deepStrictEqual(src(id).blocked, ['outdoors']);           // the AI's word, not the merged name
  tidy.split(d, m.mergeId);
  await settle();
  assert.deepStrictEqual(tagsOf(id), ['sun']);
  assert.deepStrictEqual(tidy.fileTags(d, id), { own: [], ai: ['sun'], removed: ['outdoors'] });
  rescan(id, ['outdoors', 'sun']);
  assert.deepStrictEqual(tagsOf(id), ['sun']);

  // Two words under one name: both are kept off, and restore after the split lets back the one asked for.
  const two = file(['kitten', 'Kittens', 'sofa']);
  const m2 = tidy.merge(d, { tags: ['kittens'], keep: 'kitten' });
  tidy.fileOp(d, two, 'remove', 'kitten');
  assert.deepStrictEqual(src(two).blocked, ['kitten', 'Kittens']);
  tidy.split(d, m2.mergeId);
  await settle();
  assert.deepStrictEqual(tagsOf(two), ['sofa']);
  tidy.fileOp(d, two, 'restore', 'kittens');
  assert.deepStrictEqual(tagsOf(two), ['Kittens', 'sofa']);
  assert.deepStrictEqual(src(two).blocked, ['kitten']);

  // The old editor (a whole list) removes the same way.
  const old = file(['puppies', 'rug']);
  const m3 = tidy.merge(d, { tags: ['puppies'], keep: 'puppy' });
  db.setAiFields(old, { tags: ['rug'] });
  assert.deepStrictEqual(src(old).blocked, ['puppies']);
  tidy.split(d, m3.mergeId);
  await settle();
  assert.deepStrictEqual(tagsOf(old), ['rug']);
});

for (const inline of [60, 0]) {
  test(`a job reaches files where a removed word hides the name (${inline ? 'at once' : 'in the background'})`, async () => {
    tidy._setTimes({ inline });
    try {
      const id = file(['glass', 'gamma']);
      file(['gamma']);
      tidy.fileOp(d, id, 'remove', 'glass');
      const m = tidy.merge(d, { tags: ['gamma'], keep: 'glass' });
      await settle();
      assert.deepStrictEqual(tagsOf(id), []);                       // gamma is glass now, and glass is kept off
      tidy.split(d, m.mergeId);
      await settle();
      assert.deepStrictEqual(tagsOf(id), ['gamma']);                // media.tags showed nothing: found by its removed word
      assert.deepStrictEqual(tidy.fileTags(d, id), { own: [], ai: ['gamma'], removed: ['glass'] });
      // And through an undo.
      const again = tidy.merge(d, { tags: ['gamma'], keep: 'glass' });
      await settle();
      assert.deepStrictEqual(tagsOf(id), []);
      tidy.undo(d, again.undo);
      await settle();
      assert.deepStrictEqual(tagsOf(id), ['gamma']);
      for (const g of d.prepare('SELECT id FROM tag_merge_groups').pluck().all()) tidy.split(d, g);
      d.exec('DELETE FROM tag_apart; DELETE FROM tag_apart_pairs');
      await settle();
    } finally { tidy._setTimes({ inline: 60 }); }
  });
}

/* ── 2. Rules changed while the library was being counted ──────────── */

test('a merge or a keep-apart made during a count wins over the spelling merges of that count', async () => {
  wipe();
  for (let i = 0; i < 5; i++) file(['meadow', `a${i}`]);
  for (let i = 0; i < 2; i++) file(['meadows', `b${i}`]);
  for (let i = 0; i < 5; i++) file(['garden', `c${i}`]);
  for (let i = 0; i < 2; i++) file(['gardens', `e${i}`]);
  for (let i = 0; i < 3; i++) file(['lake', `f${i}`]);
  file(['lakes']);
  auto = true;
  const g = tidy._surveyGen(d, {});
  let did = false;
  for (;;) {
    if (g.next().done) break;
    if (!did && tidy._state.phase === 'spelling-write') {
      did = true;
      // The count wants meadows -> meadow and gardens -> garden; the user says otherwise meanwhile.
      tidy.merge(d, { tags: ['meadow'], keep: 'meadows' });
      tidy.keepApart(d, { tags: ['garden', 'gardens'] });
    }
  }
  assert.ok(did);
  await settle();
  auto = false;
  const rows = d.prepare('SELECT from_tag f, to_tag t, kind k FROM tag_merges ORDER BY from_tag').all();
  assert.deepStrictEqual(rows, [{ f: 'lakes', t: 'lake', k: 'spelling' }, { f: 'meadow', t: 'meadows', k: 'user' }]);
  const shown = d.prepare('SELECT tags FROM media').pluck().all().map(t => JSON.parse(t)[0]);
  assert.strictEqual(shown.filter(t => t === 'meadows').length, 7);
  assert.strictEqual(shown.filter(t => t === 'gardens').length, 2);
  assert.strictEqual(shown.filter(t => t === 'lake').length, 4);
  // Nothing loops, whatever the order was.
  const c = tidy._rules(d);
  assert.strictEqual(tidy._finalOf(c, 'meadow'), 'meadows');
  assert.strictEqual(tidy._finalOf(c, 'meadows'), 'meadows');
});

/* ── 3. A spelling folded when a scan is saved reaches the other files ── */

test('two names kept apart are not brought together in a third spelling', async () => {
  auto = false;
  await settle();
  for (let i = 0; i < 3; i++) file(['quiet corner']);
  const a = file(['quiet_corner']);
  const b = file(['quiet-corner']);
  tidy.keepApart(d, { tags: ['quiet_corner', 'quiet-corner'] });
  auto = true;
  d.prepare("DELETE FROM tag_meta WHERE key = 'spell_done'").run();
  tidy.kick();
  await settle();
  const shown = [tagsOf(a)[0], tagsOf(b)[0]];
  assert.ok(shown.includes('quiet corner'), 'one of them is merged');
  assert.notStrictEqual(shown[0], shown[1], 'the other stays apart');
  auto = false;
});

test('a scan that folds a spelling queues a job for the files that already have it', async () => {
  wipe();
  auto = true;
  file(['hill', 'x']); file(['hill', 'y']);
  await survey();
  auto = false;
  const had = file(['Hills', 'z']);            // written while the setting was off
  const mine = file(['w']);
  tidy.fileOp(d, mine, 'add', 'hills');
  auto = true;
  const fresh = file(['hills', 'v']);
  assert.deepStrictEqual(tagsOf(fresh), ['hill', 'v']);
  assert.deepStrictEqual(tagsOf(had), ['Hills', 'z']);
  assert.strictEqual(d.prepare('SELECT count(*) FROM tag_jobs').pluck().get(), 1);
  assert.strictEqual(tidy.jobStatus(d).kind, 'spelling');
  // More folds before the job starts go into the same job.
  file(['bridge']); file(['Bridges']);
  assert.strictEqual(d.prepare('SELECT count(*) FROM tag_jobs').pluck().get(), 1);
  await settle();
  auto = false;
  assert.deepStrictEqual(tagsOf(had), ['hill', 'z']);
  assert.deepStrictEqual(src(had).ai, ['Hills', 'z']);
  assert.deepStrictEqual(tagsOf(mine), ['hill', 'w']);
  assert.deepStrictEqual(src(mine).own, ['hills']);
  assert.strictEqual(tidy.listMerges(d, { q: 'hills' }).merges[0].files, 3);
});

/* ── 6. Undo puts the rules back exactly ───────────────────────────── */

test('undo: a merge, a split and a keep-apart are put back exactly, ids and all', async () => {
  wipe();
  const a = file(['sunset', 's1']);
  const b = file(['dusk', 's2']);
  const c = file(['nightfall']);
  const other = file(['harbour']);
  const ap = tidy.keepApart(d, { tags: ['sunset', 'dusk'] });
  const before = rulesDump();

  // A merge by hand lifts the keep-apart; its undo brings both back as they were.
  const m = tidy.merge(d, { tags: ['sunset', 'dusk'], keep: 'evening' });
  assert.ok(/^[0-9a-f]{32}$/.test(m.undo));
  assert.deepStrictEqual(tagsOf(b), ['evening', 's2']);
  assert.strictEqual(tidy.listApart(d).total, 0);
  const u = tidy.undo(d, m.undo);
  assert.strictEqual(u.files, 2);
  assert.strictEqual(rulesDump(), before);
  assert.strictEqual(tidy.listApart(d).apart[0].id, ap.id);
  assert.deepStrictEqual([tagsOf(a), tagsOf(b)], [['sunset', 's1'], ['dusk', 's2']]);
  // Once only.
  assert.throws(() => tidy.undo(d, m.undo), (e) => e.status === 409 && e.code === 'UNDO_STALE' && !/\u2014/.test(e.message));
  assert.throws(() => tidy.undo(d, 'nope'), (e) => e.status === 400 && e.code === 'BAD_TOKEN');

  // A split: the merge comes back under its own id, kind and date; the "split" keep-apart goes.
  tidy.undo(d, ap.undo);
  assert.strictEqual(tidy.listApart(d).total, 0);
  const m1 = tidy.merge(d, { tags: ['dusk', 'nightfall'], keep: 'dusk' });
  const m2 = tidy.merge(d, { tags: ['harbour'], keep: 'port' });
  const merged = rulesDump();
  const s = tidy.split(d, m1.mergeId);
  assert.deepStrictEqual(tagsOf(c), ['nightfall']);
  assert.strictEqual(tidy.listApart(d).apart[0].source, 'split');
  tidy.undo(d, s.undo);
  assert.strictEqual(rulesDump(), merged);
  assert.deepStrictEqual(tagsOf(c), ['dusk']);
  assert.deepStrictEqual(tagsOf(other), ['port']);            // the other merge was never touched
  assert.strictEqual(tidy.listMerges(d, {}).merges.find(x => x.to === 'dusk').id, m1.mergeId);

  // Lifting a keep-apart, and saying one: both undone.
  const k = tidy.keepApart(d, { tags: ['s1', 's2'] });
  const kept = rulesDump();
  const gone = tidy.removeApart(d, k.id);
  assert.deepStrictEqual(Object.keys(gone).sort(), ['ok', 'undo']);
  assert.deepStrictEqual(tidy.undo(d, gone.undo), { files: 0 });
  assert.strictEqual(rulesDump(), kept);
  tidy.undo(d, k.undo);
  assert.strictEqual(rulesDump(), merged);

  // Stale: the rules it touched were changed again since.
  tidy.split(d, m2.mergeId);
  assert.throws(() => tidy.undo(d, m2.undo), (e) => e.code === 'UNDO_STALE');
  // Stale: putting a merge back would close a loop with one made since.
  const s1 = tidy.split(d, m1.mergeId);
  for (const row of tidy.listApart(d).apart) tidy.removeApart(d, row.id);
  tidy.merge(d, { tags: ['dusk'], keep: 'nightfall' });
  const now = rulesDump();
  assert.throws(() => tidy.undo(d, s1.undo), (e) => e.code === 'UNDO_STALE');
  assert.strictEqual(rulesDump(), now);                       // a refused undo changes nothing
  await settle();
});

test('a name that was merged away earlier: the new group follows it, the other tag\'s files and merges stay', async () => {
  wipe();
  const beach = file(['beach', 'p1']);
  const beaches = file(['beaches', 'p2']);
  const sunset = file(['sunset', 'p3']);
  const dusk = file(['dusk', 'p4']);
  tidy.merge(d, { tags: ['sunset'], keep: 'beaches' });
  tidy.merge(d, { tags: ['beaches'], keep: 'beach' });         // sunset -> beaches -> beach
  const before = rulesDump();
  const m = tidy.merge(d, { tags: ['dusk'], keep: 'Sunset' });
  assert.strictEqual(m.keep, 'beach');                         // the name files really get
  assert.strictEqual(m.files, 1);
  assert.deepStrictEqual(tagsOf(dusk), ['beach', 'p4']);
  assert.deepStrictEqual([tagsOf(beach), tagsOf(beaches), tagsOf(sunset)], [['beach', 'p1'], ['beach', 'p2'], ['beach', 'p3']]);
  const row = tidy.listMerges(d, {}).merges.find(x => x.id === m.mergeId);
  assert.deepStrictEqual([row.from, row.to], [['dusk'], 'sunset']);
  assert.strictEqual(tidy.listMerges(d, {}).total, 3);         // the earlier merges are still there
  tidy.undo(d, m.undo);
  assert.strictEqual(rulesDump(), before);
  assert.deepStrictEqual(tagsOf(dusk), ['dusk', 'p4']);
  assert.deepStrictEqual(tagsOf(sunset), ['beach', 'p3']);
});

test('the last 200 changes can be undone, and they are kept in the library', () => {
  wipe();
  let first;
  for (let i = 0; i < 205; i++) {
    const r = tidy.keepApart(d, { tags: [`left ${i}`, `right ${i}`] });
    if (i === 0) first = r.undo;
  }
  assert.strictEqual(d.prepare('SELECT count(*) FROM tag_undo').pluck().get(), 200);
  assert.throws(() => tidy.undo(d, first), (e) => e.code === 'UNDO_STALE');
});

/* ── 7. Speed, and how many tags a file may be given by hand ───────── */

test('a file with a very long list does not hold a count up, and a hand-made list is capped without cutting anything', async () => {
  wipe();
  // Existing data, however it got there: read as it is.
  const many = [];
  for (let i = 0; i < 30000; i++) many.push(`tag number ${i}`);
  const big = file(['seed']);
  d.prepare('UPDATE media SET tags = ? WHERE id = ?').run(JSON.stringify(many), big);
  const t0 = Date.now();
  let worst = 0;
  const g = tidy._surveyGen(d, { auto: false });
  for (;;) { const a = Date.now(); const r = g.next(); worst = Math.max(worst, Date.now() - a); if (r.done) break; }
  assert.ok(worst < 1000, `one stretch of the count took ${worst} ms`);
  assert.ok(Date.now() - t0 < 3000);
  assert.strictEqual(tagsOf(big).length, 30000);

  // By hand: 100 tags of the user's own on one file, then a plain refusal.
  const id = file(['one', 'two']);
  const list = ['one', 'two'];
  for (let i = 0; i < tidy.OWN_MAX; i++) list.push(`mine ${i}`);
  assert.strictEqual(db.setAiFields(id, { tags: list }), true);
  assert.strictEqual(src(id).own.length, 100);
  const refuse = (e) => e.status === 400 && e.code === 'TOO_MANY_TAGS' && /100 tags of your own/.test(e.message) && !/\u2014/.test(e.message);
  assert.throws(() => tidy.fileOp(d, id, 'add', 'one more'), refuse);
  assert.throws(() => tidy.fileOp(d, id, 'own', 'one'), refuse);
  assert.throws(() => db.setAiFields(id, { tags: [...list, 'one more'] }), refuse);
  assert.throws(() => db.setAiFields(big, { tags: many.slice(0, 5).concat(Array.from({ length: 30000 }, (_, i) => `new ${i}`)) }), refuse);
  assert.strictEqual(tagsOf(id).length, 102);                  // nothing was cut
  assert.strictEqual(tagsOf(big).length, 30000);
  // Removing still works at the limit, and so does adding after it.
  tidy.fileOp(d, id, 'remove', 'mine 0');
  tidy.fileOp(d, id, 'add', 'one more');
  assert.strictEqual(src(id).own.length, 100);
  // A file that already has more of the user's own keeps them all.
  d.prepare('UPDATE media_tag_src SET own = ? WHERE media_id = ?').run(JSON.stringify(many.slice(0, 150)), id);
  tidy.fileOp(d, id, 'remove', 'tag number 3');
  assert.strictEqual(src(id).own.length, 149);
  d.prepare('DELETE FROM media WHERE id = ?').run(big);
});

test('the lookups the background makes all the time use an index', () => {
  const plan = (sql, ...args) => d.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map(r => r.detail).join(' | ');
  assert.match(plan("SELECT id FROM tag_merge_groups WHERE kind = 'spelling' AND to_tag = ? ORDER BY id LIMIT 1", 'x'), /idx_tag_merge_groups_to/);
  assert.match(plan("SELECT media_id FROM media_tag_src WHERE blocked != '[]' AND media_id > ? AND media_id <= ? ORDER BY media_id LIMIT 40", 0, 10),
    /idx_media_tag_src_blocked/);
});

/* ── The rule everything rests on, at random ───────────────────────── */

test('random runs with removals, merges, splits and undos: media.tags is always what the words and the rules give', async () => {
  const VOC = ['outdoor', 'outdoors', 'Outdoor', 'out_door', 'out-door', 'beach', 'beaches', 'Beach', 'glass', 'glasses',
    'cats', 'cat', 'living room', 'living_room', 'livingroom', 'Living Rooms', 'sunset', 'sunsets', 'sun set', 'jeans',
    'jean', 'alpha', 'beta', 'gamma', 'delta', 'tree', 'Trees', 'palm tree', 'palm-trees'];
  const CUSTOM = ['nature', 'thing one', 'KeepMe', 'outdoor', 'beach', 'alpha'];
  const norm = (x) => String(x).trim().replace(/\s+/g, ' ').toLowerCase();

  for (const seed of [11, 12, 13]) {
    wipe();
    let s = seed >>> 0;
    const rnd = () => { s = (s + 0x6D2B79F5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    const pick = (a) => a[Math.floor(rnd() * a.length)];
    const randTags = () => { const o = []; for (let i = Math.floor(rnd() * 5); i > 0; i--) o.push(pick(VOC)); return o; };
    const ids = [];
    const scanned = new Map();           // what the AI last said, per file
    const tokens = [];
    const hist = [];
    for (let i = 0; i < 25; i++) { const t = randTags(); const id = file(t); ids.push(id); scanned.set(id, t); }

    const check = async (where) => {
      await settle();
      const to = new Map(d.prepare('SELECT from_tag f, to_tag t FROM tag_merges').all().map(r => [r.f, r.t]));
      const fin = (name) => {
        const seen = new Set([name]);
        let c = name;
        while (to.has(c)) { c = to.get(c); assert.ok(!seen.has(c), `a loop in the merges at ${name}`); seen.add(c); }
        return c;
      };
      for (const id of ids) {
        const cur = tagsOf(id).map(norm);
        const r = src(id);
        const say = () => `seed ${seed} ${where} file ${id}: ${JSON.stringify({ cur, r, last: hist.slice(-6) })}`;
        assert.deepStrictEqual(r ? r.ai : tagsOf(id), scanned.get(id), `the AI's words changed. ${say()}`);
        if (!r) { for (const t of cur) assert.strictEqual(fin(t), t, `a merged name on a file with no row. ${say()}`); continue; }
        const seen = new Set();
        const want = [];
        for (const o of r.own) { const k = fin(norm(o)); if (!seen.has(k)) { seen.add(k); want.push(k); } }
        const off = new Set(r.blocked.map(w => fin(norm(w))));
        for (const w of r.ai) { const k = fin(norm(w)); if (seen.has(k) || off.has(k)) continue; seen.add(k); want.push(k); }
        assert.deepStrictEqual(cur, want, `media.tags is not what the words and the rules give. ${say()}`);
        const clean = JSON.parse(d.prepare('SELECT tags FROM media_clean WHERE media_id = ?').pluck().get(id));
        assert.deepStrictEqual(clean, cur, `the clean copy is out of step. ${say()}`);
      }
    };

    for (let i = 0; i < 450; i++) {
      const r = rnd();
      const id = pick(ids);
      try {
        if (r < 0.05) { const t = randTags(); const nid = file(t); ids.push(nid); scanned.set(nid, t); hist.push(['new', nid, t]); }
        else if (r < 0.15) { const t = randTags(); rescan(id, t); scanned.set(id, t); hist.push(['rescan', id, t]); }
        else if (r < 0.25) { const t = rnd() < 0.3 ? pick(CUSTOM) : pick(VOC); tidy.fileOp(d, id, 'add', t); hist.push(['add', id, t]); }
        else if (r < 0.40) { const cur = tagsOf(id); const t = cur.length && rnd() < 0.8 ? pick(cur) : pick(VOC); tidy.fileOp(d, id, 'remove', t); hist.push(['remove', id, t]); }
        else if (r < 0.44) { const cur = tagsOf(id); if (cur.length) { const t = pick(cur); try { tidy.fileOp(d, id, 'own', t); hist.push(['own', id, t]); } catch (e) { if (e.code !== 'NOT_AN_AI_TAG') throw e; } } }
        else if (r < 0.50) { const t = pick(VOC); tidy.fileOp(d, id, 'restore', t); hist.push(['restore', id, t]); }
        else if (r < 0.58) { const list = tagsOf(id).filter(() => rnd() < 0.7); if (rnd() < 0.6) list.push(pick(VOC)); db.setAiFields(id, { tags: list }); hist.push(['list', id, list]); }
        else if (r < 0.70) {
          const tags = []; for (let j = 1 + Math.floor(rnd() * 3); j > 0; j--) tags.push(pick(VOC));
          const keep = rnd() < 0.3 ? pick(CUSTOM) : pick(tags);
          try { tokens.push(tidy.merge(d, { tags, keep }).undo); hist.push(['merge', tags, keep]); } catch (e) { if (e.code !== 'NOTHING_TO_MERGE') throw e; }
        }
        else if (r < 0.78) { const gs = d.prepare('SELECT id FROM tag_merge_groups ORDER BY id').pluck().all(); if (gs.length) { const g = pick(gs); tokens.push(tidy.split(d, g).undo); hist.push(['split', g]); } }
        else if (r < 0.85) { if (tokens.length) { const t = tokens.splice(Math.floor(rnd() * tokens.length), 1)[0]; try { tidy.undo(d, t); hist.push(['undo']); } catch (e) { if (e.code !== 'UNDO_STALE') throw e; } } }
        else if (r < 0.88) { try { tokens.push(tidy.keepApart(d, { tags: [pick(VOC), pick(VOC)] }).undo); } catch (e) { if (e.code !== 'BAD_TAGS') throw e; } }
        else if (r < 0.90) { const as = d.prepare('SELECT id FROM tag_apart ORDER BY id').pluck().all(); if (as.length) tokens.push(tidy.removeApart(d, pick(as)).undo); }
        else if (r < 0.92) { auto = !auto; }
        else if (r < 0.95) { tidy._setTimes({ inline: rnd() < 0.5 ? 0 : 60 }); }
        else if (r < 0.98) { tidy._state.cache = null; await tidy.tidy(d, { waitMs: rnd() < 0.5 ? 0 : 2000 }); hist.push(['tidy', auto]); }
        else { await check(`after step ${i}`); }
      } catch (err) {
        if (err.code === 'ERR_ASSERTION') throw err;
        throw new Error(`seed ${seed} step ${i}: ${err.stack}\n${JSON.stringify(hist.slice(-6))}`);
      }
    }
    await check('at the end');
    // Everything split again: no merged name is left anywhere.
    auto = false;
    tidy._setTimes({ inline: 60 });
    for (let k = 0; k < 60; k++) {
      const gs = d.prepare('SELECT id FROM tag_merge_groups').pluck().all();
      if (!gs.length) break;
      for (const g of gs) tidy.split(d, g);
    }
    assert.strictEqual(d.prepare('SELECT count(*) FROM tag_merges').pluck().get(), 0);
    await check('after splitting everything');
  }
});
