/**
 * Tag clean-up on a library of 100,000 files (lib/tag-tidy.js): the first
 * tidy with its spelling merges, a merge by hand and its split, the lists.
 * No step may hold the event loop for long: the server answers nothing while
 * a statement runs.
 */

require('./helpers/no-real-lm');   // never the user's own LM Studio
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-tag-speed-'));
process.env.VAULT_DB = path.join(tmp, 'library.db');
process.env.VAULT_SETTINGS_FILE = path.join(tmp, 'settings.json');
process.env.VAULT_OFFLINE = '1';
delete process.env.VAULT_DB_PASSWORD;

const db = require('../lib/database');
const tidy = require('../lib/tag-tidy');

const ROWS = 100000;
// The work is cut into 12 ms stretches. Run with the whole suite the machine
// is busy and any one of them can be held up by the others, so the check is
// on how many ran long (over 100 ms), not on the single worst one.
const LONG_SHARE = 0.03;
const REQUEST_MS = 400;

/** The longest time the event loop went without a turn. */
function lagProbe() {
  let last = performance.now();
  let worst = 0;
  const t = setInterval(() => {
    const n = performance.now();
    worst = Math.max(worst, n - last - 5);
    last = n;
  }, 5);
  t.unref();
  return { stop() { clearInterval(t); return worst; }, reset() { worst = 0; last = performance.now(); }, get worst() { return worst; } };
}

test.before(() => {
  db.init();
  const d = db.get();
  d.pragma('synchronous = OFF');
  tidy._setAuto(() => true);
  // A deterministic library: a few common tags in several spellings, a long
  // tail of rare ones, 12 tags a file.
  const common = ['outdoor', 'beach', 'long hair', 'close-up', 'bedroom', 'kitchen', 'night', 'tattoo', 'smiling', 'standing'];
  const spell = { outdoor: ['Outdoors'], beach: ['beaches'], 'long hair': ['long_hair', 'Long-Hair'], tattoo: ['tattoos'],
    'close-up': ['close up', 'Close_Up', 'closeup'], bedroom: ['bedrooms'], kitchen: ['kitchens'] };
  let seed = 12345;
  const rnd = (k) => {             // mulberry32
    seed = (seed + 0x6D2B79F5) | 0;
    let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return (((x ^ (x >>> 14)) >>> 0) % k);
  };
  const ins = d.prepare(`INSERT INTO media (filepath, filename, media_type, filesize_bytes, tags, themes, description)
    VALUES (?, ?, 'video', 1000, ?, '["summer"]', 'x')`);
  // Filled without the search triggers (as test/faces-name-match-scale.test.js
  // does): 100,000 inserts through them take half a minute and leave the
  // index in a state no real library is in. They are back before anything is
  // measured, so every rewrite below pays for its search entries.
  const idx = require('../lib/library-index');
  for (const name of d.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'media' AND name LIKE 'media_%'").pluck().all()) {
    if (name !== 'media_tag_src_aid') d.exec(`DROP TRIGGER "${name}"`);
  }
  d.transaction(() => {
    for (let i = 0; i < ROWS; i++) {
      const tags = [];
      for (let k = 0; k < 4; k++) {
        const c = common[rnd(common.length)];
        const v = spell[c];
        tags.push(v && rnd(25) === 0 ? v[rnd(v.length)] : c);
      }
      if (i % 10 === 0) tags.push(i % 20 ? 'sofa' : 'couch');
      for (let k = 0; k < 7; k++) tags.push(`tail ${rnd(30000)}`);
      ins.run(`/lib/${i}.mp4`, `${i}.mp4`, JSON.stringify(tags));
    }
  })();
  idx.setMeta(d, 'trigger_schema', 0);
  idx.ensureSchema(d);
  // The search index has none of these files: say so, and every job walks the
  // library itself (the slow way, which is the one to measure).
  idx.setMeta(d, 'search_built', 0);
  assert.ok(d.prepare("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'media_search_au'").get());
});
test.after(async () => {
  await tidy._idle();
  db.close();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
});

test('100k files: the first tidy, a merge and a split never hold the event loop', async (t) => {
  const d = db.get();
  const probe = lagProbe();
  const stats = tidy._state.stats;
  const report = {};
  // The loop's longest wait while background work ran (the checks of this
  // test read the whole table at once and are not part of it).
  let lag = 0;
  const idle = async () => { probe.reset(); await tidy._idle(); lag = Math.max(lag, probe.worst); };

  // The first tidy: count, merge the spellings, rewrite the files.
  let t0 = performance.now();
  const first = await tidy.tidy(d, { waitMs: 50 });
  report.firstAnswerMs = Math.round(performance.now() - t0);
  assert.strictEqual(first.state, 'working');
  assert.ok(first.progress && first.progress.total > 0);
  assert.strictEqual((await tidy.jobStatus(d)).running, true);
  await idle();
  report.firstTidyMs = Math.round(performance.now() - t0);
  const merged = d.prepare("SELECT count(*) FROM tag_merges WHERE kind = 'spelling'").pluck().get();
  assert.ok(merged >= 8, `${merged} spelling merges`);
  const has = (t) => d.prepare('SELECT count(*) FROM media WHERE instr(tags, ?) > 0').pluck().get(JSON.stringify(t));
  for (const t of ['long_hair', 'Long-Hair', 'close up', 'Close_Up', 'beaches', 'tattoos', 'bedrooms', 'kitchens']) assert.strictEqual(has(t), 0, t);
  // Not an everyday plural, and words written together: left for the user.
  assert.ok(has('Outdoors') > 0 && has('closeup') > 0);
  assert.strictEqual(d.prepare('SELECT count(*) FROM tag_jobs').pluck().get(), 0);
  const withRow = d.prepare('SELECT count(*) FROM media_tag_src').pluck().get();
  assert.ok(withRow > 3000 && withRow < ROWS / 2, `${withRow} files were rewritten, the others left alone`);
  report.spellingFiles = withRow;

  // The list after it: a second count, then ready.
  t0 = performance.now();
  let r = await tidy.tidy(d, { waitMs: 50 });
  await idle();
  r = await tidy.tidy(d, { waitMs: 50 });
  report.secondCountMs = Math.round(performance.now() - t0);
  assert.strictEqual(r.state, 'ready');
  assert.ok(r.counts.tags > 30000);
  const pair = r.groups.find(g => g.kind === 'together');
  report.groups = r.groups.length;
  assert.ok(pair === undefined || pair.examples.length <= 4);

  // The lists answer from memory.
  t0 = performance.now();
  const all = tidy.listTags(d, { q: 'tail 12', limit: 50 });
  report.listTagsMs = Math.round(performance.now() - t0);
  assert.ok(all.total > 100 && all.tags.length === 50);
  assert.ok(report.listTagsMs < REQUEST_MS * 3);

  // A merge of two tags that 5,000 files have each: answers at once, runs as a job.
  t0 = performance.now();
  const m = tidy.merge(d, { tags: ['sofa', 'couch'], keep: 'sofa' });
  report.mergeAnswerMs = Math.round(performance.now() - t0);
  assert.ok(m.job && m.job.running, 'a job, not a wait');
  // A request in the middle is answered.
  const mid = await tidy.tidy(d, { waitMs: 10 });
  assert.strictEqual(mid.state, 'working');
  await idle();
  report.mergeJobMs = Math.round(performance.now() - t0);
  // The request took a small part of the work, however busy the machine is.
  assert.ok(report.mergeAnswerMs < Math.max(REQUEST_MS, report.mergeJobMs / 4), `the merge request took ${report.mergeAnswerMs} ms`);
  assert.strictEqual(d.prepare("SELECT count(*) FROM media WHERE tags LIKE '%\"couch\"%'").pluck().get(), 0);
  assert.strictEqual(tidy.listMerges(d, { q: 'couch' }).merges[0].files, ROWS / 20);

  t0 = performance.now();
  const s = tidy.split(d, m.mergeId);
  report.splitAnswerMs = Math.round(performance.now() - t0);
  assert.ok(s.job, 'a job, not a wait');
  await idle();
  report.splitJobMs = Math.round(performance.now() - t0);
  assert.ok(report.splitAnswerMs < Math.max(REQUEST_MS, report.splitJobMs / 4), `the split request took ${report.splitAnswerMs} ms`);
  assert.strictEqual(d.prepare("SELECT count(*) FROM media WHERE tags LIKE '%\"couch\"%'").pluck().get(), ROWS / 20);

  report.maxStretchMs = Math.round(stats.maxSliceMs);
  probe.stop();
  report.maxLoopLagMs = Math.round(lag);
  report.stretches = stats.slices;
  report.longStretches = stats.longSlices;
  t.diagnostic(`tag tidy at ${ROWS} files: ${JSON.stringify(report)}`);
  console.log(`  tag tidy at ${ROWS} files: ${JSON.stringify(report)}`);
  assert.ok(stats.slices > 300, 'the work was cut into many stretches');
  assert.ok(stats.longSlices <= stats.slices * LONG_SHARE,
    `${stats.longSlices} of ${stats.slices} stretches took over 100 ms (the longest ${Math.round(stats.maxSliceMs)} ms)`);
});
