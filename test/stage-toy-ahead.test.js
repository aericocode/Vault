/**
 * The toy on Stage looks ahead (lib/toys/stage-driver.js setUpcoming, with
 * lib/stage/engine.js handing over what is lined up): once the file on Stage
 * no longer needs the analyser, the next few videos and songs are handed to
 * lib/beats ahead() in play order, so the next file's beats are found while
 * this one plays and the toy follows it from its start.
 *
 *  1. The driver and the engine on virtual time, lib/beats faked: the list
 *     handed over, nothing while the toy is off or has no address, only after
 *     the file on Stage is settled, the cap, a new list, repeat one, withdrawn
 *     on lock, close and switching off.
 *  2. The engine, the driver and the real lib/beats (decode stubbed, a
 *     throwaway library): file 2 starts with its beats already found and the
 *     toy goes straight to following, never "finding".
 */
'use strict';

require('./helpers/no-real-lm');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-stage-toy-ahead-'));
process.env.VAULT_DB = path.join(tmp, 'library.db');
process.env.VAULT_SETTINGS_FILE = path.join(tmp, 'settings.json');
process.env.VAULT_THUMBS = path.join(tmp, 'thumbs');
process.env.VAULT_TEMP = path.join(tmp, 'temp');
process.env.VAULT_TEMP_AUDIO = path.join(tmp, 'temp_audio');
process.env.VAULT_SECURE_ASSETS = path.join(tmp, 'secure_assets.db');
process.env.VAULT_OFFLINE = '1';
process.env.VAULT_DISABLE_NATIVE_PICKER = '1';
delete process.env.VAULT_DB_PASSWORD;
delete process.env.VAULT_SUBS;

const { createStageToy, AHEAD_FILES, AHEAD_SCAN } = require('../lib/toys/stage-driver');
const { createClock } = require('../lib/stage/clock');
const { createEngine } = require('../lib/stage/engine');

/* ── Virtual time and fakes (as in stage-toy.test.js) ────────────────── */

const flush = () => new Promise(r => setImmediate(r));

function vtime(start = 1000) {
  let now = start;
  let seq = 0;
  const q = new Map();
  const timers = {
    setTimeout: (fn, ms) => { const id = ++seq; q.set(id, { at: now + Math.max(0, Number(ms) || 0), fn, seq: id }); return { id, unref() {} }; },
    clearTimeout: (h) => { if (h && h.id) q.delete(h.id); },
  };
  async function advance(ms) {
    const end = now + ms;
    for (;;) {
      await flush();
      let pick = null;
      for (const [id, t] of q) if (t.at <= end && (!pick || t.at < pick.t.at || (t.at === pick.t.at && t.seq < pick.t.seq))) pick = { id, t };
      if (!pick) break;
      q.delete(pick.id);
      now = pick.t.at;
      pick.t.fn();
    }
    now = end;
    await flush();
  }
  return { now: () => now, timers, advance };
}

function fakeClock(vt) {
  const listeners = new Set();
  const c = { valid: false, t0: 0, at0: 0 };
  const say = (x) => { for (const fn of [...listeners]) fn(x); };
  return {
    timeNow: () => vt.now(),
    now: () => (c.valid ? { t: c.t0 + (vt.now() - c.at0) / 1000, valid: true, playing: true, speed: 1 } : { t: c.t0, valid: false, playing: false, speed: 1 }),
    onChange: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    play(t0) { c.valid = true; c.t0 = t0; c.at0 = vt.now(); say({ valid: true }); },
  };
}

function fakeRemote() {
  const r = { log: [] };
  r.find = () => Promise.resolve([{ id: 'toy1', name: 'Lush 3' }]);
  r.setLevel = (t, o) => { r.log.push({ kind: o.level === 0 ? 'stop1' : 'level', level: o.level }); return Promise.resolve(true); };
  r.stop = () => { r.log.push({ kind: 'stop' }); return Promise.resolve(); };
  return r;
}

const STEADY = Array.from({ length: 400 }, (_, i) => 0.25 + i * 0.47);

/** lib/beats, faked: map id -> { status, list }; ahead() lists recorded. */
function fakeBeats(map) {
  const calls = [];
  return {
    map, calls,
    info: (id) => { calls.push(['info', id]); const b = map[id]; return b ? { status: b.status, progress: 0 } : { status: 'none', progress: 0 }; },
    ensure: (id) => { calls.push(['ensure', id]); if (!map[id]) map[id] = { status: 'queued' }; return { status: map[id].status, progress: 0 }; },
    beats: (id) => { const b = map[id]; return b && b.status === 'ready' ? b.list.slice() : (b && b.status === 'nobeats' ? [] : null); },
    ahead: (ids) => { calls.push(['ahead', ids.slice()]); },
    aheads() { return calls.filter(c => c[0] === 'ahead').map(c => c[1]); },
    lastAhead() { const a = this.aheads(); return a.length ? a[a.length - 1] : null; },
  };
}

const TOY_ON = Object.freeze({ toyOn: true, toyAddress: '127.0.0.1', toyPort: 20010, toyDevice: '', toyMotors: ['Vibrate'], toyMin: 2, toyMax: 20, toyLeadMs: 120, toyFeel: 'energy', beatSensitivity: 2 });
const item = (id, media_type = 'video') => ({ key: `k${id}`, id, media_type, filename: `${id}.mp4`, duration: 600, startAt: 0, via: 'list', index: 0 });
const items = (...ids) => ids.map(id => (typeof id === 'object' ? id : item(id)));

function rig({ settings = TOY_ON, beatsMap = null, locked = () => false } = {}) {
  const vt = vtime();
  const clock = fakeClock(vt);
  const beats = fakeBeats(beatsMap || { 1: { status: 'ready', list: STEADY } });
  let st = { ...settings };
  const reports = [];
  const drv = createStageToy({ clock, beats, settings: () => st, report: r => reports.push(r), remote: fakeRemote(), timers: vt.timers, isLocked: locked });
  return { vt, clock, beats, drv, reports, set(p) { st = { ...st, ...p }; drv.settingsChanged(st); } };
}

function fakeMpv() {
  let entry = 0;
  const m = {
    log: [], alive: () => true,
    async set(name, value) { m.log.push(['set', name, value]); return null; },
    async get() { return null; },
    async command(cmd) { m.log.push(cmd); if (Array.isArray(cmd) && cmd[0] === 'get_property' && cmd[1] === 'playlist') return []; return null; },
    async loadfile(file, mode, opts) { entry += 1; m.log.push(['loadfile', file, mode, opts]); return { playlist_entry_id: entry }; },
  };
  return m;
}

/** The engine with the real clock and the driver, on virtual time; beats given or faked. */
function engineRig({ settings = TOY_ON, beats = null } = {}) {
  const vt = vtime();
  const clock = createClock({ now: () => vt.now(), timers: vt.timers });
  const b = beats || fakeBeats({ 1: { status: 'ready', list: STEADY } });
  let st = { showName: false, ...settings };
  const toyReports = [];
  const remote = fakeRemote();
  const toy = createStageToy({ clock, beats: b, settings: () => st, report: r => toyReports.push(r), remote, timers: vt.timers });
  const mpv = fakeMpv();
  const engine = createEngine({
    mpv, report: () => {}, now: () => 1e6,
    timers: { setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {} },
    settings: () => st, readFile: async () => Buffer.alloc(0), clock, toy,
    lib: { pathFor: (id) => ({ ok: true, path: `D:\\m\\${id}.mp4` }), recordView: () => {}, savePosition: () => {}, mergeHeatmap: () => {}, touch: () => {}, isLocked: () => false },
  });
  engine.started({ volume: 1 });
  toy.start({});
  const ev = (e) => engine.onEvent(e, vt.now());
  const prop = (name, data) => engine.onEvent({ event: 'property-change', name, data }, vt.now());
  /** mpv has started entry `e` and plays it to a trusted clock at t0. */
  async function playing(e, t0 = 0) {
    ev({ event: 'start-file', playlist_entry_id: e });
    ev({ event: 'file-loaded' });
    prop('duration', 600);
    prop('pause', false);
    prop('seeking', true);
    await vt.advance(20);
    ev({ event: 'playback-restart' });
    prop('seeking', false);
    prop('core-idle', false);
    await vt.advance(2);
    prop('time-pos', t0 + 0.03);
    prop('audio-pts', t0);
    await vt.advance(0);
  }
  return {
    vt, clock, beats: b, toy, mpv, engine, toyReports, ev, prop, playing, remote,
    set(p) { st = { ...st, ...p }; engine.settingsChanged(st); },
    async load(id, upcoming = [], repeat = 'off') {
      engine.command({ type: 'load', item: item(id), upcoming, repeat });
      await vt.advance(0); await vt.advance(0);
    },
  };
}

/* ── 1. Driver and engine, lib/beats faked ───────────────────────────── */

test('engine: the upcoming list is handed to the driver on load, on a new list, as files move on; the driver keeps the first few videos and songs', async () => {
  const e = engineRig({ beats: fakeBeats({ 1: { status: 'ready', list: STEADY }, 2: { status: 'ready', list: STEADY } }) });
  await e.load(1, items(2, 3, 4, 5, 6));
  assert.deepStrictEqual(e.toy._state().upcoming, [2, 3, 4, 5], `the first ${AHEAD_FILES} files, and one more in case one is the file on Stage`);
  assert.deepStrictEqual(e.beats.lastAhead(), [2, 3, 4], 'file 1 is ready: the next files are looked ahead at');
  // Control sends a new list (an Up next edit): re-targeted.
  e.engine.command({ type: 'upcoming', upcoming: items(item(7, 'image'), 8, item(9, 'audio')), repeat: 'off' });
  await e.vt.advance(0);
  assert.deepStrictEqual(e.toy._state().upcoming, [8, 9], 'pictures have no beats');
  assert.deepStrictEqual(e.beats.lastAhead(), [8, 9]);
  // mpv moves on to the file lined up: the list moves with it.
  e.engine.command({ type: 'upcoming', upcoming: items(2, 3, 4, 5), repeat: 'off' });
  await e.vt.advance(0); await e.vt.advance(0);
  const nxt = e.engine._state().next;
  assert.strictEqual(nxt.id, 2);
  await e.playing(nxt.entry);
  assert.strictEqual(e.toy._state().file.id, 2);
  assert.deepStrictEqual(e.toy._state().upcoming, [3, 4, 5]);
  assert.deepStrictEqual(e.beats.lastAhead(), [3, 4, 5]);
  e.engine.closingNow();
  assert.deepStrictEqual(e.beats.lastAhead(), [], 'withdrawn as Stage closes');
});

test('engine: lock withdraws the look-ahead; unlock gives it again once the file is settled', async () => {
  const e = engineRig({ beats: fakeBeats({ 1: { status: 'ready', list: STEADY } }) });
  await e.load(1, items(2, 3));
  assert.deepStrictEqual(e.beats.lastAhead(), [2, 3]);
  e.engine.lock();
  await e.vt.advance(0);
  assert.deepStrictEqual(e.beats.lastAhead(), [], 'withdrawn at the lock');
  assert.deepStrictEqual(e.toy._state().upcoming, [], 'the engine dropped its list');
  const n = e.beats.aheads().length;
  e.engine.unlock({ current: item(1), upcoming: items(2, 3), repeat: 'off' });
  await e.vt.advance(0); await e.vt.advance(0);
  assert.deepStrictEqual(e.beats.lastAhead(), [2, 3]);
  assert.ok(e.beats.aheads().length > n);
  e.engine.stopped();
  assert.deepStrictEqual(e.beats.lastAhead(), [], 'withdrawn when mpv goes');
});

test('driver: nothing is looked ahead at while the toy is off or has no address', async () => {
  for (const off of [{ toyOn: false }, { toyAddress: '' }]) {
    const r = rig({ settings: { ...TOY_ON, ...off } });
    r.drv.start({});
    r.drv.setUpcoming(items(2, 3));
    r.drv.setFile(item(1));
    await r.vt.advance(5000);
    assert.deepStrictEqual(r.beats.aheads().filter(a => a.length), [], `${JSON.stringify(off)}: no look-ahead`);
    assert.deepStrictEqual(r.beats.calls.filter(c => c[0] === 'ensure'), [], 'nor the file on Stage');
    // Switched on: it starts; switched off again: withdrawn.
    r.set(TOY_ON);
    await r.vt.advance(0);
    assert.deepStrictEqual(r.beats.lastAhead(), [2, 3]);
    r.set(off);
    await r.vt.advance(0);
    assert.deepStrictEqual(r.beats.lastAhead(), [], 'withdrawn when switched off');
    r.drv.closing();
  }
});

test('driver: the look-ahead starts only once the file on Stage is settled (ready, no beats, error), at once when there is no file or a picture', async () => {
  const r = rig({ beatsMap: { 1: { status: 'queued' }, 3: { status: 'error' }, 4: { status: 'nobeats' } } });
  r.drv.start({});
  await r.vt.advance(0);
  r.drv.setUpcoming(items(2, 5, 6));
  // No file yet: nothing waits for the analyser.
  assert.deepStrictEqual(r.beats.lastAhead(), [2, 5, 6]);
  r.drv.setFile(item(1));
  await r.vt.advance(0);
  assert.deepStrictEqual(r.beats.lastAhead(), [], 'the file on Stage goes first: queued look-ahead withdrawn');
  r.beats.map[1] = { status: 'running' };
  await r.vt.advance(3000);
  assert.deepStrictEqual(r.beats.lastAhead(), [], 'still finding: nothing ahead');
  r.beats.map[1] = { status: 'ready', list: STEADY };
  r.drv.beatsChanged(1);
  await r.vt.advance(0);
  assert.deepStrictEqual(r.beats.lastAhead(), [2, 5, 6], 'found: the next files at once, no waiting for a time');
  for (const [id, why] of [[3, 'error'], [4, 'nobeats']]) {
    r.drv.setFile(item(id));
    await r.vt.advance(0);
    assert.deepStrictEqual(r.beats.lastAhead(), [2, 5, 6], `${why}: settled`);
  }
  r.drv.setFile(item(9, 'image'));
  await r.vt.advance(0);
  assert.deepStrictEqual(r.beats.lastAhead(), [2, 5, 6], 'a picture needs no beats');
  r.drv.setFile(null);
  await r.vt.advance(0);
  assert.deepStrictEqual(r.beats.lastAhead(), [2, 5, 6], 'no file: nothing waits');
  r.drv.closing();
});

test('driver: a long list is cut to the first few; a new list re-targets; the same list is not said twice; repeat one', async () => {
  const r = rig();
  r.drv.start({});
  await r.vt.advance(0);
  r.drv.setFile(item(1));
  await r.vt.advance(0);
  const big = Array.from({ length: 10000 }, (_, i) => item(i + 2));
  r.drv.setUpcoming(big);
  assert.strictEqual(AHEAD_FILES, 3);
  assert.deepStrictEqual(r.beats.lastAhead(), [2, 3, 4]);
  const n = r.beats.aheads().length;
  r.drv.setUpcoming(big.slice());
  r.drv.setHold(false);
  await r.vt.advance(1000);
  assert.strictEqual(r.beats.aheads().length, n, 'unchanged: not said again');
  r.drv.setUpcoming(items(40, 41));
  assert.deepStrictEqual(r.beats.lastAhead(), [40, 41], 're-targeted');
  // Repeat one / the file on Stage listed next too: never asked for twice.
  r.drv.setUpcoming(items(1, 1, 40));
  assert.deepStrictEqual(r.beats.lastAhead(), [40]);
  r.drv.setUpcoming(items(40, 40, 41));
  assert.deepStrictEqual(r.beats.lastAhead(), [40, 41]);
  r.drv.setUpcoming(items(1, 50, 51, 52, 53));
  assert.deepStrictEqual(r.beats.lastAhead(), [50, 51, 52], 'the file on Stage first in the list: still three others');
  // The cap counts videos and songs: three pictures, then a video, still gets the video.
  r.drv.setUpcoming(items(item(60, 'image'), item(61, 'gif'), item(62, 'image'), 63));
  assert.deepStrictEqual(r.beats.lastAhead(), [63], 'pictures passed over');
  r.drv.setUpcoming(items(item(64, 'image'), 65, item(66, 'image'), item(67, 'audio'), item(68, 'image'), 69, 70));
  assert.deepStrictEqual(r.beats.lastAhead(), [65, 67, 69], 'three videos or songs');
  // The walk is bounded: a video past the first AHEAD_SCAN entries is not reached.
  const pics = Array.from({ length: AHEAD_SCAN }, (_, i) => item(100 + i, 'image'));
  r.drv.setUpcoming([...pics, item(200), ...big]);
  assert.deepStrictEqual(r.beats.lastAhead(), [], `nothing past the first ${AHEAD_SCAN} entries`);
  r.drv.setUpcoming([...pics.slice(1), item(200), ...big]);
  assert.deepStrictEqual(r.beats.lastAhead(), [200], `the ${AHEAD_SCAN}th entry is still looked at`);
  r.drv.setUpcoming([]);
  assert.deepStrictEqual(r.beats.lastAhead(), []);
  r.drv.closing();
});

test('driver: withdrawn on lock (and given again after), on close, and when locked under it', async () => {
  let libLocked = false;
  const r = rig({ locked: () => libLocked });
  r.drv.start({});
  await r.vt.advance(0);
  r.drv.setUpcoming(items(2, 3));
  r.drv.setFile(item(1));
  await r.vt.advance(0);
  assert.deepStrictEqual(r.beats.lastAhead(), [2, 3]);
  r.drv.lock(true);
  assert.deepStrictEqual(r.beats.lastAhead(), []);
  r.drv.lock(false);
  await r.vt.advance(0);
  assert.deepStrictEqual(r.beats.lastAhead(), [2, 3], 'given again once unlocked and settled');
  libLocked = true;
  r.drv.setUpcoming(items(2, 3, 4));
  assert.deepStrictEqual(r.beats.lastAhead(), [], 'lib/beats says locked: nothing ahead');
  libLocked = false;
  r.drv.setUpcoming(items(2, 3));
  assert.deepStrictEqual(r.beats.lastAhead(), [2, 3]);
  r.drv.closing();
  assert.deepStrictEqual(r.beats.lastAhead(), []);
  const n = r.beats.aheads().length;
  r.drv.setUpcoming(items(5));
  assert.strictEqual(r.beats.aheads().length, n, 'nothing after the end');
});

test('driver: lib/beats without ahead() (an older wiring): nothing breaks', async () => {
  const r = rig();
  delete r.beats.ahead;
  r.drv.start({});
  await r.vt.advance(0);
  r.drv.setUpcoming(items(2));
  r.drv.setFile(item(1));
  r.clock.play(0);
  await r.vt.advance(200);
  assert.strictEqual(r.drv.following(), true);
  r.drv.closing();
});

/* ── 2. With the real lib/beats ──────────────────────────────────────── */

test('a queue on Stage with the toy on: file 2\'s beats are found while file 1 plays, and the toy goes straight to following', async () => {
  const db = require('../lib/database');
  const vault = require('../lib/vault');
  const BD = require('../player-lib/beat-detect.js');
  const service = require('../lib/beats/service');
  const S = require('./helpers/beat-signals');
  db.init();
  const calls = [];
  service.configure({
    isLocked: () => vault.isLocked(),
    rowFor: (id) => db.getById(id),
    analyse: (filePath, { signal }) => new Promise((resolve, reject) => {
      const c = { filePath, finish: resolve };
      calls.push(c);
      signal.addEventListener('abort', () => reject(Object.assign(new Error('cancelled'), { code: 'ABORTED' })));
    }),
  });
  const curve = (() => { const c = BD.createEnergy(); c.push(S.clickTrack(120, 30)); return c.values().slice(); })();
  const done = () => ({ noAudio: false, energy: curve, durationSec: 30, sampleRate: 22050, offsetSamples: 0 });
  const add = (name) => {
    const fp = path.join(tmp, name);
    fs.writeFileSync(fp, 'x');
    return Number(db.get().prepare("INSERT INTO media (filepath, filename, media_type, duration_seconds) VALUES (?, ?, 'video', 30)").run(fp, name).lastInsertRowid);
  };
  const callFor = (id) => calls.find(c => c.filePath === path.join(tmp, `f${id}.mp4`));
  async function until(fn, ms = 3000) {
    const end = Date.now() + ms;
    while (!fn()) { if (Date.now() > end) throw new Error('timed out waiting'); await new Promise(r => setImmediate(r)); }
  }

  /** Play a then b (lined up next); returns the toy's reports from the moment b starts. */
  async function scenario(lookAhead) {
    const a = add('pending-a'), b = add('pending-b');
    for (const id of [a, b]) db.get().prepare('UPDATE media SET filepath = ? WHERE id = ?').run(path.join(tmp, `f${id}.mp4`), id);
    for (const id of [a, b]) fs.writeFileSync(path.join(tmp, `f${id}.mp4`), 'x');
    const beats = {
      info: (id) => service.info(id), ensure: (id, o) => service.ensure(id, o), beats: (id, s) => service.beats(id, s),
      ...(lookAhead ? { ahead: (ids) => service.ahead(ids) } : {}),
    };
    const e = engineRig({ beats });
    const off = service.onChanged((id) => e.engine.beatsChanged(id));
    try {
      const it = (id) => ({ ...item(id), key: `k${id}` });
      e.engine.command({ type: 'load', item: it(a), upcoming: [it(b)], repeat: 'off' });
      await e.vt.advance(0); await e.vt.advance(0);
      await e.playing(e.engine._state().cur.entry, 0);
      assert.strictEqual(e.toyReports[e.toyReports.length - 1].state, 'finding', 'file 1 itself is found first');
      await until(() => !!callFor(a));
      assert.strictEqual(calls.filter(c => c === callFor(b)).length, 0, 'file 2 waits while file 1 is analysed');
      callFor(a).finish(done());
      await until(() => service.info(a).status === 'ready');
      await e.vt.advance(0);
      assert.strictEqual(e.toy.following(), true, 'file 1 followed');
      if (lookAhead) {
        await until(() => !!callFor(b));
        callFor(b).finish(done());
        await until(() => service.info(b).status === 'ready');
      } else {
        await new Promise(r => setTimeout(r, 30));
        assert.ok(!callFor(b), 'without the look-ahead nothing is analysed ahead');
      }
      await e.vt.advance(5000);           // file 1 plays on
      const from = e.toyReports.length;
      const nxt = e.engine._state().next;
      assert.strictEqual(nxt.id, b, 'file 2 lined up in mpv');
      await e.playing(nxt.entry, 0);
      await e.vt.advance(200);
      return { e, a, b, reports: e.toyReports.slice(from) };
    } finally { off(); }
  }

  const withIt = await scenario(true);
  assert.deepStrictEqual(withIt.reports.map(r => r.state).filter(s => s === 'finding'), [], 'never finding: its beats were there');
  assert.strictEqual(withIt.e.toy.following(), true, 'following file 2 from its start');
  assert.ok(withIt.e.remote.log.some(x => x.kind === 'level'));
  withIt.e.engine.closingNow();
  assert.deepStrictEqual(service._state().ahead, [], 'closing withdrew the look-ahead');

  // The same queue without the look-ahead: file 2 starts with "finding" (the gap the owner saw).
  const without = await scenario(false);
  assert.ok(without.reports.some(r => r.state === 'finding'), 'finding without the look-ahead');
  assert.strictEqual(without.e.toy.following(), false);
  without.e.engine.closingNow();
  service.forget(without.b);
  db.close();
});

test.after(() => { fs.rmSync(tmp, { recursive: true, force: true }); });
