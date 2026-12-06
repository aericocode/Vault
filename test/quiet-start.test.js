'use strict';
/**
 * Quiet start: what used to run (and read the whole media table) right after
 * every start or unlock now waits, runs once, or is skipped when nothing could
 * have changed. Each rule here, and that the answers stay the same.
 */
require('./helpers/no-real-lm');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-quiet-'));
process.env.VAULT_DB = path.join(tmp, 'library.db');
process.env.VAULT_SETTINGS_FILE = path.join(tmp, 'settings.json');
process.env.VAULT_THUMBS = path.join(tmp, 'thumbs');
process.env.VAULT_OFFLINE = '1';
delete process.env.VAULT_DB_PASSWORD;

const db = require('../lib/database');
const idx = require('../lib/library-index');
const { createSettle } = require('../lib/settle');
const typeRepair = require('../lib/media-type-repair');
const sweep = require('../lib/missing-sweep');
const facets = require('../lib/library-facets');
const selfHeal = require('../lib/self-heal');
const mediaInfo = require('../lib/media-info');
const perr = require('../lib/processing-errors');

test.before(() => { db.init(); idx.createMissingIndexes(db.get(), { log: () => {} }); });
test.after(() => {
  db.close();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
});

const raw = () => db.get();
const flush = () => new Promise(r => setImmediate(r));
function insert(fields) {
  const cols = Object.keys(fields);
  const info = raw().prepare(`INSERT INTO media (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
    .run(...cols.map(c => fields[c]));
  return Number(info.lastInsertRowid);
}

/* ── lib/settle.js ─────────────────────────────────────────────────────── */

function fakeClock() {
  let t = 1000;
  const timers = [];
  return {
    now: () => t,
    setTimer: (fn, ms) => { const h = { at: t + ms, fn, unref() {} }; timers.push(h); return h; },
    clearTimer: (h) => { const i = timers.indexOf(h); if (i >= 0) timers.splice(i, 1); },
    advance(ms) {
      t += ms;
      for (;;) {
        const due = timers.filter(h => h.at <= t).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        timers.splice(timers.indexOf(due), 1);
        due.fn();
      }
    },
  };
}

test('settle: nothing runs before the first page plus the grace period', async () => {
  const c = fakeClock();
  const s = createSettle({ minMs: 30000, graceMs: 15000, maxMs: 90000, now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer });
  const ran = [];
  s.begin();
  s.after('a', () => { ran.push('a'); });
  c.advance(20000); await flush();
  assert.deepStrictEqual(ran, [], 'not before MIN');
  s.notePage();                    // first page at 20 s: opens at 35 s
  c.advance(10000); await flush();
  assert.deepStrictEqual(ran, [], 'not before page + grace');
  c.advance(5000); await flush();
  assert.deepStrictEqual(ran, ['a']);
  assert.ok(s.isOpen());
});

test('settle: with no page at all the gate opens at MAX', async () => {
  const c = fakeClock();
  const s = createSettle({ minMs: 30000, graceMs: 15000, maxMs: 90000, now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer });
  const ran = [];
  s.after('a', () => { ran.push('a'); });
  c.advance(89000); await flush();
  assert.deepStrictEqual(ran, []);
  c.advance(1000); await flush();
  assert.deepStrictEqual(ran, ['a']);
});

test('settle: one job at a time, in order, and a waiting name is asked once', async () => {
  const c = fakeClock();
  const s = createSettle({ minMs: 0, graceMs: 0, maxMs: 0, now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer });
  const log = [];
  let release;
  s.after('one', () => new Promise(r => { log.push('one start'); release = () => { log.push('one end'); r(); }; }));
  s.after('two', () => { log.push('two'); });
  s.after('two', () => { log.push('two again'); });
  await flush(); await flush();
  assert.deepStrictEqual(log, ['one start']);
  release();
  await flush(); await flush(); await flush();
  assert.deepStrictEqual(log, ['one start', 'one end', 'two']);
});

test('settle: a lock drops waiting jobs, stops the running one, and nothing is taken while locked', async () => {
  const c = fakeClock();
  let locked = false;
  const s = createSettle({ minMs: 0, graceMs: 0, maxMs: 0, now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer, isLocked: () => locked });
  let aliveSeen = null;
  let release;
  const ran = [];
  s.after('long', ({ alive }) => new Promise(r => { release = () => { aliveSeen = alive(); r(); }; }));
  s.after('later', () => { ran.push('later'); });
  await flush();
  locked = true; s.end();
  release(); await flush(); await flush();
  assert.strictEqual(aliveSeen, false, 'the running job sees the lock');
  assert.deepStrictEqual(ran, [], 'the waiting job is dropped');
  assert.strictEqual(s.after('x', () => ran.push('x')), false, 'no job while locked');
  locked = false; s.begin();
  s.after('later', () => { ran.push('later'); });
  await flush(); await flush();
  assert.deepStrictEqual(ran, ['later'], 'asked again on the next unlock, it runs');
});

/* ── lib/media-type-repair.js ──────────────────────────────────────────── */

test('file type repair: one pass, same rows as the two passes, then never again on this library', async () => {
  const ext = { image: ['.jpg', '.png'], gif: ['.gif'] };
  const a = insert({ filepath: '/r/a.JPG', filename: 'a.JPG', media_type: 'video' });
  const b = insert({ filepath: '/r/b.gif', filename: 'b.gif', media_type: 'video' });
  const c = insert({ filepath: '/r/c.mp4', filename: 'c.mp4', media_type: 'video' });
  const d = insert({ filepath: '/r/d.png', filename: 'd.png', media_type: 'audio' });
  raw().prepare('DELETE FROM library_meta WHERE key = ?').run(typeRepair.META_KEY);
  assert.ok(typeRepair.due(raw()));
  const out = await typeRepair.runOnce(raw, ext, { log: () => {} });
  assert.deepStrictEqual(out, { ran: true, changed: 2 });
  const type = (id) => raw().prepare('SELECT media_type FROM media WHERE id = ?').pluck().get(id);
  assert.deepStrictEqual([type(a), type(b), type(c), type(d)], ['image', 'gif', 'video', 'audio']);
  assert.ok(!typeRepair.due(raw()));
  // A later start: nothing is read or changed.
  const e = insert({ filepath: '/r/e.png', filename: 'e.png', media_type: 'video' });
  assert.deepStrictEqual(await typeRepair.runOnce(raw, ext), { ran: false, changed: 0 });
  assert.strictEqual(type(e), 'video');
  // A newer repair version runs once more.
  raw().prepare('UPDATE library_meta SET value = 0 WHERE key = ?').run(typeRepair.META_KEY);
  assert.deepStrictEqual(await typeRepair.runOnce(raw, ext, { log: () => {} }), { ran: true, changed: 1 });
  raw().prepare('DELETE FROM media WHERE id IN (?, ?, ?, ?, ?)').run(a, b, c, d, e);
});

test('file type repair: in slices of ids, a stop between slices leaves it due', async () => {
  const ext = { image: ['.jpg'], gif: ['.gif'] };
  const ids = [];
  for (let i = 0; i < 7; i++) ids.push(insert({ filepath: `/s/p${i}.jpg`, filename: `p${i}.jpg`, media_type: 'video' }));
  raw().prepare('DELETE FROM library_meta WHERE key = ?').run(typeRepair.META_KEY);
  const type = (id) => raw().prepare('SELECT media_type FROM media WHERE id = ?').pluck().get(id);
  // Stopped after the first slice: the flag is not written, the rest waits.
  let calls = 0;
  const lo = raw().prepare('SELECT min(id) FROM media').pluck().get();
  const out = await typeRepair.runOnce(raw, ext, { slice: ids[2] - lo + 1, alive: () => ++calls < 1, log: () => {} });
  assert.strictEqual(out.stopped, true);
  assert.ok(typeRepair.due(raw()));
  assert.deepStrictEqual(ids.map(type), ['image', 'image', 'image', 'video', 'video', 'video', 'video']);
  // The next run goes through in several slices and finishes the rest.
  assert.deepStrictEqual(await typeRepair.runOnce(raw, ext, { slice: 2, log: () => {} }), { ran: true, changed: 4 });
  assert.ok(ids.every(id => type(id) === 'image'));
  assert.ok(!typeRepair.due(raw()));
  raw().prepare(`DELETE FROM media WHERE id IN (${ids.join(',')})`).run();
});

/* ── missing files: sweep rows, known count, facet count ───────────────── */

let _fx = 0;
function missingFixture() {
  const ids = [];
  const types = ['video', 'audio', 'image', 'gif', 'mix', 'document', '', 'zzz', 'aaa', 'h', 'Video'];   // media_type is NOT NULL
  const trashedVals = [null, 0, 1, 2];
  for (const t of types) {
    for (const tr of trashedVals) {
      for (const miss of [null, '2026-01-01']) {
        const n = ++_fx;
        ids.push(insert({ filepath: `/m/f${n}.bin`, filename: `f${n}.bin`, media_type: t, user_trashed: tr, missing_since: miss,
          description: 'x'.repeat(3000) }));
      }
    }
  }
  // An id outside the searchable range (facets count only valid ids). A
  // negative one: a huge one would push every later rowid past the range.
  raw().prepare("INSERT INTO media (id, filepath, filename, media_type, missing_since) VALUES (?, '/m/neg' || ? || '.mp4', 'neg.mp4', 'video', '2026-01-01')").run(-_fx, _fx);
  ids.push(-_fx);
  return ids;
}

test('missing sweep pages: same rows and missing state as the one query that read the columns', () => {
  const ids = missingFixture();
  const r = raw();
  const old = (after) => r.prepare(`SELECT id, filepath, missing_since FROM media
      WHERE id > ? AND COALESCE(user_trashed, 0) = 0 ORDER BY id LIMIT 100000`).all(after)
    .map(x => ({ id: x.id, filepath: x.filepath, missing: x.missing_since != null }));
  const page = sweep.readPage(r, 0);
  const kept = sweep.keepUntrashed(r, page, 0, page[page.length - 1].id)
    .map(x => ({ id: x.id, filepath: x.filepath, missing: x.missing_since != null }));
  assert.deepStrictEqual(kept, old(0));
  // The id reads take rowids from the partial indexes and never read a row:
  // no Column op at all (the table cursor is only a DeferredSeek, never used).
  for (const q of [
    'SELECT id FROM media INDEXED BY idx_media_flag_missing2 WHERE missing_since IS NOT NULL AND id > 0 AND id <= 10',
    'SELECT id FROM media INDEXED BY idx_media_flag_trashed WHERE COALESCE(user_trashed, 0) <> 0 AND id > 0 AND id <= 10',
  ]) {
    const ops = r.prepare('EXPLAIN ' + q).all().map(x => x.opcode);
    assert.ok(!ops.includes('Column'), q);
  }
  // The known count is the old sweep's rule over the marks.
  const oldKnown = r.prepare('SELECT count(*) FROM media WHERE missing_since IS NOT NULL AND COALESCE(user_trashed, 0) = 0').pluck().get();
  assert.strictEqual(sweep.knownCount(r), oldKnown);
  r.prepare(`DELETE FROM media WHERE id IN (${ids.join(',')})`).run();
});

test('facet missing count: same as the per-row count, from the indexes only', () => {
  const ids = missingFixture();
  const r = raw();
  const old = r.prepare(`SELECT count(*) FROM media INDEXED BY idx_media_flag_missing2
      WHERE missing_since IS NOT NULL AND +media_type IN ('video', 'audio', 'image', 'gif', 'mix') AND +id BETWEEN 1 AND ${idx.ID_MAX}`).pluck().get();
  assert.ok(old > 0);
  assert.strictEqual(facets._missingCount(r), old);
  r.prepare(`DELETE FROM media WHERE id IN (${ids.join(',')})`).run();
  assert.strictEqual(facets._missingCount(r), 0);
});

/* ── self-heal at start ─────────────────────────────────────────────────── */

test('self-heal at start: one full run, then nothing unless a tool-missing row may wait for a tool that is now there', async (t) => {
  const r = raw();
  r.prepare('DELETE FROM library_meta WHERE key = ?').run(selfHeal.STATE_KEY);
  assert.deepStrictEqual(selfHeal.startupPlan(r), { ffprobe: true, whisper: true, full: true });
  let avail = false;
  t.mock.method(mediaInfo, 'isAvailable', () => avail);
  const id = insert({ filepath: path.join(tmp, 'gone.mp4'), filename: 'gone.mp4', media_type: 'video', processing_error: perr.FFPROBE_MISSING });
  // First run (no record): reads, ffprobe missing, so the row waits.
  const first = await selfHeal.run({ startup: true });
  assert.strictEqual(first.skipped, undefined);
  let st = JSON.parse(idx.getMeta(r, selfHeal.STATE_KEY));
  assert.strictEqual(st.ffprobe, 'waiting');
  // Tool still missing: skipped, nothing read.
  assert.deepStrictEqual(selfHeal.startupPlan(r), { ffprobe: false, whisper: false, full: false });
  assert.strictEqual((await selfHeal.run({ startup: true })).skipped, true);
  // The tool appears: the next start looks (the file is gone, so nothing heals) and stops waiting.
  avail = true;
  assert.strictEqual(selfHeal.startupPlan(r).ffprobe, true);
  const third = await selfHeal.run({ startup: true });
  assert.strictEqual(third.ffprobe, 0);
  st = JSON.parse(idx.getMeta(r, selfHeal.STATE_KEY));
  assert.strictEqual(st.ffprobe, 'none');
  assert.strictEqual((await selfHeal.run({ startup: true })).skipped, true);
  // A new tool-missing error marks it again.
  selfHeal.notePending('ffprobe');
  assert.strictEqual(JSON.parse(idx.getMeta(r, selfHeal.STATE_KEY)).ffprobe, 'waiting');
  r.prepare('DELETE FROM media WHERE id = ?').run(id);
});

test('self-heal walks in slices and stops when the library locks', async () => {
  const r = raw();
  r.prepare('DELETE FROM library_meta WHERE key = ?').run(selfHeal.STATE_KEY);
  const id = insert({ filepath: '/h/one.mp4', filename: 'one.mp4', media_type: 'video' });
  let calls = 0;
  const out = await selfHeal.run({ startup: true, alive: () => (calls++ < 1) });
  assert.deepStrictEqual(out, { ffprobe: 0, whisper: 0, stopped: true });
  assert.strictEqual(idx.getMeta(r, selfHeal.STATE_KEY), null, 'stopped: nothing recorded, the next start runs it');
  r.prepare('DELETE FROM media WHERE id = ?').run(id);
});

/* ── search drift check ─────────────────────────────────────────────────── */

test('search repair: skipped when nothing could have drifted, due after a schema change, a new end, or a week', async () => {
  const r = raw();
  assert.strictEqual(idx.buildReason(r), null);
  await idx.startBuild(() => r, { log: () => {} });          // a clean pass records its stamp
  assert.strictEqual(idx.repairDue(r), false);
  // A write through the triggers (the normal case): still clean, search right.
  const id = insert({ filepath: '/s/quietsearch.mp4', filename: 'quietsearch.mp4', media_type: 'video', description: 'pelican words' });
  assert.strictEqual(idx.repairDue(r), true, 'a new highest id: checked again');
  await idx.startBuild(() => r, { log: () => {} });
  assert.strictEqual(idx.repairDue(r), false);
  r.prepare("UPDATE media SET description = 'albatross words' WHERE id = ?").run(id);
  assert.strictEqual(idx.repairDue(r), false, 'an update through the triggers needs no check');
  const textHit = (q) => r.prepare('SELECT rowid FROM media_search_text WHERE media_search_text MATCH ?').pluck().all(q);
  assert.ok(textHit('"albatross"').includes(id));
  // Drift: the triggers dropped (an older Vault, a tool) and a write past them.
  r.exec('DROP TRIGGER media_search_au');
  r.prepare("UPDATE media SET filename = 'nottracked.mp4' WHERE id = ?").run(id);
  r.prepare('DELETE FROM media_search_names WHERE rowid = ?').run(id);
  assert.strictEqual(idx.repairDue(r), true, 'a schema change makes it due');
  const stats = await idx.startBuild(() => r, { log: () => {} });
  assert.ok(stats.repair.missing >= 1, 'the repair finds the row');
  assert.ok(r.prepare('SELECT rowid FROM media_search_names WHERE media_search_names MATCH ?').pluck().all('"nottracked"').includes(id));
  // Put the triggers back for the rest of the file.
  r.prepare("DELETE FROM library_meta WHERE key = 'trigger_schema'").run();
  idx.ensureSchema(r);
  // A week later: due whatever else.
  idx.recordClean(r, { now: Date.now() - 8 * 24 * 3600 * 1000 });
  assert.strictEqual(idx.repairDue(r), true);
  r.prepare('DELETE FROM media WHERE id = ?').run(id);
});

/* ── lib/start-jobs.js: asked for again after a lock ───────────────────── */

function fakeVault() {
  const listeners = [];
  const v = {
    locked: false,
    onChange: (cb) => listeners.push(cb),
    emit: (e) => { for (const cb of listeners) cb(e); },
  };
  return v;
}

test('file type repair: locked before the gate, unlocked again in the same run: it still runs and sets its flag', async () => {
  const { wireTypeRepair } = require('../lib/start-jobs');
  const c = fakeClock();
  const v = fakeVault();
  const s = createSettle({ minMs: 30000, graceMs: 15000, maxMs: 90000, now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer, isLocked: () => v.locked });
  v.onChange((e) => { if (e === 'locking' || e === 'locked') s.end(); else if (e === 'unlocked') s.begin(); });
  const id = insert({ filepath: '/w/x.png', filename: 'x.png', media_type: 'video' });
  raw().prepare('DELETE FROM library_meta WHERE key = ?').run(typeRepair.META_KEY);
  wireTypeRepair({ settle: s, onChange: v.onChange, isLocked: () => v.locked, getDb: raw, extensions: { image: ['.png'], gif: ['.gif'] }, warn: () => {} });
  assert.deepStrictEqual(s.status().waiting, ['type-repair'], 'asked for at the plain start');
  c.advance(10000); await flush();
  v.locked = true; v.emit('locking');           // locked before the gate opened: dropped
  assert.deepStrictEqual(s.status(), { session: null });
  v.locked = false; v.emit('unlocked');
  assert.deepStrictEqual(s.status().waiting, ['type-repair'], 'asked for again at the unlock');
  c.advance(90000); await flush(); await flush(); await flush();
  assert.strictEqual(raw().prepare('SELECT media_type FROM media WHERE id = ?').pluck().get(id), 'image');
  assert.ok(!typeRepair.due(raw()), 'flag set');
  // Done: the next unlock asks for nothing.
  v.locked = true; v.emit('locking'); v.locked = false; v.emit('unlocked');
  assert.deepStrictEqual(s.status().waiting, []);
  raw().prepare('DELETE FROM media WHERE id = ?').run(id);
});

test('self-heal: a lock mid-pass and an unlock before the pass notices: it runs again in the new session, once', async () => {
  const { wireSelfHeal } = require('../lib/start-jobs');
  const v = fakeVault();
  const s = createSettle({ minMs: 0, graceMs: 0, maxMs: 0, isLocked: () => v.locked });
  v.onChange((e) => { if (e === 'locking' || e === 'locked') s.end(); else if (e === 'unlocked') s.begin(); });
  const passes = [];
  const run = ({ alive }) => new Promise((resolve) => { passes.push({ alive, resolve }); });
  const w = wireSelfHeal({ settle: s, onChange: v.onChange, isLocked: () => v.locked, run, warn: () => {} });
  await flush(); await flush();
  assert.strictEqual(passes.length, 1, 'first pass started');
  v.locked = true; v.emit('locking');
  v.locked = false; v.emit('unlocked');         // before the pass noticed the lock
  await flush(); await flush();
  assert.strictEqual(passes.length, 1, 'the new one waits for the old pass');
  assert.strictEqual(passes[0].alive(), false);
  passes[0].resolve({ stopped: true });
  for (let i = 0; i < 6; i++) await flush();
  assert.strictEqual(passes.length, 2, 'ran again after the unlock');
  assert.strictEqual(passes[1].alive(), true);
  passes[1].resolve({ ffprobe: 0, whisper: 0 });
  for (let i = 0; i < 6; i++) await flush();
  assert.deepStrictEqual(w.status(), { done: true, running: false });
  v.locked = true; v.emit('locking'); v.locked = false; v.emit('unlocked');
  for (let i = 0; i < 6; i++) await flush();
  assert.strictEqual(passes.length, 2, 'once per run of Vault');
});

test('self-heal: a plain start that locks before the pass ran asks again at the unlock', async () => {
  const { wireSelfHeal } = require('../lib/start-jobs');
  const c = fakeClock();
  const v = fakeVault();
  const s = createSettle({ minMs: 30000, graceMs: 0, maxMs: 30000, now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer, isLocked: () => v.locked });
  v.onChange((e) => { if (e === 'locking' || e === 'locked') s.end(); else if (e === 'unlocked') s.begin(); });
  let runs = 0;
  wireSelfHeal({ settle: s, onChange: v.onChange, isLocked: () => v.locked, run: async () => { runs++; return {}; }, warn: () => {} });
  v.locked = true; v.emit('locking');
  v.locked = false; v.emit('unlocked');
  c.advance(30000); for (let i = 0; i < 6; i++) await flush();
  assert.strictEqual(runs, 1);
});

test('watchers: every unlock catches up, the first after a locked start too; a plain start follows the setting', () => {
  const { openPlan } = require('../lib/watchers');
  assert.deepStrictEqual(openPlan('unlock', false), { catchUp: true });
  assert.deepStrictEqual(openPlan('unlock', true), { catchUp: true });
  assert.deepStrictEqual(openPlan('start', false), { catchUp: false });
  assert.deepStrictEqual(openPlan('start', true), { catchUp: true });
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'watchers', 'index.js'), 'utf8');
  assert.ok(src.includes("else if (e === 'unlocked') open('unlock');"));
  assert.ok(src.includes("const t = setTimeout(() => open('start'), 3000);"));
  assert.ok(src.includes("settle.after('watch-catchup', () => capped(manager().catchUpAll(), CATCHUP_JOB_CAP_MS));"), 'the job waits for the walks, at most the cap');
});
