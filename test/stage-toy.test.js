/**
 * The toy on Stage (lib/toys/stage-driver.js): Vault follows the beats from
 * mpv's clock and drives the Lovense Remote app itself.
 *
 *  1. The driver on virtual time (a fake clock, timers and app): the levels
 *     and their timing against the clock (lead, speed 2), the send rules
 *     (only on change, 90 ms apart, a keepalive each second, one in flight),
 *     every stop path, the dead-man, unreachable and the backoff, beats being
 *     found, nobeats, error, a file change mid-follow, the reports.
 *  2. In the engine (the fake mpv rig of stage-clock.test.js, the real clock):
 *     Hold, pause, seek, lock, close, mpv gone, privacy, settings, a picture,
 *     the Stage bar's command; with the toy not set up nothing new reaches mpv
 *     and no timer runs.
 *  3. The router with a fake mpv and a fake Lovense Remote on 127.0.0.1, real
 *     time and real HTTP: Stop twice on every stop path and nothing after it,
 *     the routes (lock gate, rate limits, the safe shape), the hub's command
 *     and report checks, server shutdown.
 */
'use strict';

require('./helpers/no-real-lm');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-stage-toy-'));
process.env.VAULT_DB = path.join(tmp, 'library.db');
process.env.VAULT_SETTINGS_FILE = path.join(tmp, 'settings.json');
process.env.VAULT_OFFLINE = '1';
process.env.VAULT_DISABLE_NATIVE_PICKER = '1';
delete process.env.VAULT_DB_PASSWORD;

const ToyFeel = require('../player-lib/toy-feel.js');
const { createStageToy, settingsOf, RETRY_MS } = require('../lib/toys/stage-driver');
const { createClock, monotonicNow } = require('../lib/stage/clock');
const { createEngine } = require('../lib/stage/engine');
const { validateCommand, validateReport, createHub } = require('../lib/stage/hub');
const stageSettings = require('../lib/stage/settings');
const { startFakeLovense } = require('./helpers/fake-lovense');

/* ── Virtual time ────────────────────────────────────────────────────── */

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
  return { now: () => now, timers, advance, pending: () => q.size };
}

/** A clock that runs on virtual time: play(t0, speed) and stop(reason). */
function fakeClock(vt) {
  const listeners = new Set();
  const c = { valid: false, t0: 0, at0: 0, speed: 1, reason: 'no file' };
  const pos = () => c.t0 + (vt.now() - c.at0) / 1000 * c.speed;
  const say = (x) => { for (const fn of [...listeners]) fn(x); };
  return {
    timeNow: () => vt.now(),
    now: () => (c.valid ? { t: pos(), valid: true, playing: true, speed: c.speed, source: 'audio', reason: null }
      : { t: c.t0, valid: false, playing: false, speed: c.speed, source: null, reason: c.reason }),
    onChange: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    play(t0, speed = 1) { c.valid = true; c.t0 = t0; c.at0 = vt.now(); c.speed = speed; say({ valid: true, reason: 'position', at: vt.now() }); },
    stop(reason = 'pause') { if (c.valid) c.t0 = pos(); c.valid = false; c.reason = reason; say({ valid: false, reason, at: vt.now() }); },
    get at0() { return c.at0; }, get t0() { return c.t0; }, get speed() { return c.speed; },
    listeners,
  };
}

const LEVEL_MS = 1500;     // the app's command limit: a stalled command fails after this
const FIND_MS = 2500;

/** The app, faked: records every call with its virtual time. mode: ok | stall | notlovense | refuse. */
function fakeRemote(vt, { latency = 0 } = {}) {
  const r = {
    log: [], mode: 'ok', latency,
    levels() { return this.log.filter(e => e.kind === 'level'); },
    stops() { return this.log.filter(e => e.kind === 'stop'); },
    finds() { return this.log.filter(e => e.kind === 'find'); },
    after(at) { return this.log.filter(e => e.at > at); },
  };
  const fail = (code) => Object.assign(new Error('x'), { code });
  const later = (ms, fn) => new Promise((res, rej) => { if (ms <= 0) fn(res, rej); else vt.timers.setTimeout(() => fn(res, rej), ms); });
  r.find = (target) => {
    r.log.push({ at: vt.now(), kind: 'find', target });
    if (r.mode === 'stall') return later(FIND_MS, (res, rej) => rej(fail('UNREACHABLE')));
    if (r.mode === 'notlovense') return later(r.latency, (res, rej) => rej(fail('NOT_LOVENSE')));
    if (r.mode === 'notoys') return later(r.latency, (res, rej) => rej(fail('NO_TOYS')));
    return later(r.latency, (res) => res([{ id: 'toy1', name: 'Lush 3', model: 'lush' }, { id: 'toy2', name: 'Edge 2', model: 'edge' }]));
  };
  r.setLevel = (target, o) => {
    const e = { at: vt.now(), kind: o.level === 0 ? 'stop1' : 'level', level: o.level, toy: o.toy, motors: o.motors, target, done: null };
    r.log.push(e);
    if (r.mode === 'stall') return later(LEVEL_MS, (res, rej) => { e.done = vt.now(); rej(fail('DEVICE_TIMEOUT')); });
    if (r.mode === 'refuse') return later(r.latency, (res) => { e.done = vt.now(); res(false); });
    return later(r.latency, (res) => { e.done = vt.now(); res(true); });
  };
  r.stop = (target, toy) => { r.log.push({ at: vt.now(), kind: 'stop', toy, target }); return Promise.resolve(); };
  return r;
}

/** lib/beats, faked: map id -> { status, progress, list }. */
function fakeBeats(map) {
  const calls = [];
  return {
    map, calls,
    info: (id) => { calls.push(['info', id]); const b = map[id]; return b ? { status: b.status, progress: b.progress || 0 } : { status: 'none', progress: 0 }; },
    ensure: (id, o) => {
      calls.push(['ensure', id, o || null]);
      if (!map[id]) map[id] = { status: 'queued', progress: 0 };
      const b = map[id];
      if (o && o.retry === true && b.status === 'error') { b.status = 'queued'; b.progress = 0; }
      return { status: b.status, progress: b.progress || 0 };
    },
    beats: (id, sens) => { calls.push(['beats', id, sens]); const b = map[id]; return b && b.status === 'ready' ? b.list.slice() : (b && b.status === 'nobeats' ? [] : null); },
  };
}

const STEADY = Array.from({ length: 400 }, (_, i) => 0.25 + i * 0.47);
const TOY_ON = Object.freeze({ toyOn: true, toyAddress: '127.0.0.1', toyPort: 20010, toyDevice: '', toyMotors: ['Vibrate'], toyMin: 2, toyMax: 20, toyLeadMs: 120, toyFeel: 'energy', beatSensitivity: 2 });

function rig({ settings = TOY_ON, beatsMap = null, latency = 0, locked = () => false } = {}) {
  const vt = vtime();
  const clock = fakeClock(vt);
  const remote = fakeRemote(vt, { latency });
  const beats = fakeBeats(beatsMap || { 1: { status: 'ready', list: STEADY }, 2: { status: 'ready', list: STEADY.map(x => x + 0.1) } });
  let st = { ...settings };
  const reports = [];
  const drv = createStageToy({ clock, beats, settings: () => st, report: r => reports.push(r), remote, timers: vt.timers, isLocked: locked });
  return {
    vt, clock, remote, beats, drv, reports,
    set(p) { st = { ...st, ...p }; drv.settingsChanged(st); },
    st: () => st,
    last: () => reports[reports.length - 1],
  };
}

/** Start, connect, a video with ready beats on, playing from t0 at speed. */
async function following(r, { t0 = 0, speed = 1, id = 1 } = {}) {
  r.drv.start({});
  await r.vt.advance(r.remote.latency + 1);   // the app answers
  r.drv.setFile({ id, media_type: 'video' });
  await r.vt.advance(0);
  r.clock.play(t0, speed);
  await r.vt.advance(0);
  assert.strictEqual(r.drv.following(), true, 'following');
}

/** The envelope the driver builds for a beat list (the shared module). */
const envOf = (list, feel = 'energy') => ToyFeel.buildEnvelope(list, { duration: ToyFeel.envelopeDuration(null, list), mode: feel });

/** The commands the browser's rule sends for ticks every 70 ms from `from` to `to` (virtual ms). */
function expectedSends({ env, from, to, t0, at0, speed, cfg, latency = 0 }) {
  const out = [];
  let dev = -1, last = -Infinity, busyUntil = -Infinity;
  for (let at = from; at <= to; at += 70) {
    const t = t0 + (at - at0) / 1000 * speed;
    const level = ToyFeel.strengthAt(env, t, cfg, speed);
    const changed = level !== dev;
    const keep = !changed && level > 0 && at - last > 1000;
    if ((changed || keep) && at - last >= 90 && !(at < busyUntil)) { last = at; dev = level; out.push({ at, level }); busyUntil = latency > 0 ? at + latency : -Infinity; }
  }
  return out;
}

/* ── 1. The driver ───────────────────────────────────────────────────── */

test('driver: follows a known beat list, level for level and tick for tick (lead applied, speed 2 applied)', async () => {
  const r = rig();
  await following(r, { t0: 3 });
  const start = r.vt.now();
  await r.vt.advance(6000);
  const cfg = { min: 2, max: 20, leadMs: 120 };
  const env = envOf(STEADY);
  const want = expectedSends({ env, from: start, to: start + 6000, t0: 3, at0: start, speed: 1, cfg });
  const got = r.remote.levels().map(e => ({ at: e.at, level: e.level }));
  // A level 0 is the panel's single Stop (setLevel 0); keep them in the comparison.
  const got0 = r.remote.log.filter(e => e.kind === 'level' || e.kind === 'stop1').map(e => ({ at: e.at, level: e.level }));
  assert.ok(got.length > 20, `${got.length} levels`);
  assert.deepStrictEqual(got0, want);
  for (const e of r.remote.levels()) { assert.strictEqual(e.toy, 'toy1', 'the first toy found'); assert.deepStrictEqual(e.motors, ['Vibrate']); }
  // The lead matters: without it the levels would be other ones.
  const noLead = expectedSends({ env, from: start, to: start + 6000, t0: 3, at0: start, speed: 1, cfg: { ...cfg, leadMs: 0 } });
  assert.notDeepStrictEqual(noLead, want);

  // Speed 2: the clock stops while it settles (the toy stops), then runs twice as fast.
  r.clock.stop('speed');
  await r.vt.advance(300);           // mpv settles at the new speed
  const tAt = r.clock.t0;
  const before = r.remote.log.length;
  r.clock.play(tAt, 2);
  const s2 = r.vt.now();
  await r.vt.advance(4000);
  const want2 = expectedSends({ env, from: s2, to: s2 + 4000, t0: tAt, at0: s2, speed: 2, cfg });
  const got2 = r.remote.log.slice(before).filter(e => e.kind === 'level' || e.kind === 'stop1').map(e => ({ at: e.at, level: e.level }));
  assert.deepStrictEqual(got2, want2);
  // At speed 2 the lead covers twice the media time: read as speed 1, the levels would be others.
  assert.notDeepStrictEqual(want2, expectedSends({ env, from: s2, to: s2 + 4000, t0: tAt, at0: s2, speed: 2, cfg: { ...cfg, leadMs: 60 } }));
  r.drv.closing();
});

test('driver: send rules: only on change, at least 90 ms apart, a keepalive each second while holding, one in flight', async () => {
  // A held level (min = max): sent once, then again only as a keepalive, each > 1 s.
  const flat = rig({ settings: { ...TOY_ON, toyMin: 10, toyMax: 10, toyFeel: 'energy' }, beatsMap: { 1: { status: 'ready', list: Array.from({ length: 200 }, (_, i) => 0.2 + i * 0.3) } } });
  await following(flat, { t0: 1 });
  await flat.vt.advance(5200);
  const lv = flat.remote.levels();
  assert.ok(lv.every(e => e.level === 10));
  assert.ok(lv.length >= 5 && lv.length <= 7, `${lv.length} sends in 5.2 s`);
  for (let i = 1; i < lv.length; i++) {
    const gap = lv[i].at - lv[i - 1].at;
    assert.ok(gap > 1000 && gap <= 1070, `keepalive after ${gap} ms`);
  }
  flat.drv.closing();

  // Changing every tick: never two sends closer than 90 ms (ticks are 70 ms apart).
  const busy = rig({ settings: { ...TOY_ON, toyFeel: 'pulse' }, beatsMap: { 1: { status: 'ready', list: Array.from({ length: 300 }, (_, i) => 0.1 + i * 0.13) } } });
  await following(busy);
  await busy.vt.advance(4000);
  const b = busy.remote.levels().concat(busy.remote.log.filter(e => e.kind === 'stop1')).sort((x, y) => x.at - y.at);
  assert.ok(b.length > 10);
  for (let i = 1; i < b.length; i++) assert.ok(b[i].at - b[i - 1].at >= 90, `${b[i].at - b[i - 1].at} ms`);
  busy.drv.closing();

  // A slow app (300 ms an answer): never a second command while one is on its way, and what goes next is fresh.
  const slow = rig({ latency: 300 });
  await following(slow, { t0: 2 });
  const s0 = slow.vt.now();
  await slow.vt.advance(5000);
  const sl = slow.remote.log.filter(e => e.kind === 'level' || e.kind === 'stop1');
  assert.ok(sl.length > 5);
  for (let i = 1; i < sl.length; i++) assert.ok(sl[i - 1].done !== null && sl[i - 1].done <= sl[i].at, 'one in flight');
  const want = expectedSends({ env: envOf(STEADY), from: s0, to: s0 + 5000, t0: 2, at0: s0, speed: 1, cfg: { min: 2, max: 20, leadMs: 120 }, latency: 300 + 1 });
  assert.deepStrictEqual(sl.map(e => ({ at: e.at, level: e.level })), want, 'the level sent is the one for its own moment, never a queued one');
  slow.drv.closing();
});

/** Following, then `cause`; asserts Stop at once and nothing after it for `quietMs`. */
async function stopsOn(name, cause, { settings, back = null } = {}) {
  const r = rig({ settings: settings || TOY_ON });
  await following(r, { t0: 2 });
  await r.vt.advance(700);
  assert.ok(r.remote.levels().length > 0, `${name}: was sending`);
  const at = r.vt.now();
  await cause(r);
  await r.vt.advance(0);
  const stops = r.remote.stops().filter(e => e.at >= at);
  assert.strictEqual(stops.length, 1, `${name}: one Stop pair at once`);
  assert.strictEqual(stops[0].at, at, `${name}: at once`);
  assert.strictEqual(stops[0].toy, 'toy1');
  assert.strictEqual(r.drv.following(), false, `${name}: not following`);
  await r.vt.advance(3000);
  assert.deepStrictEqual(r.remote.after(at).filter(e => e.kind === 'level'), [], `${name}: nothing sent after the Stop`);
  if (back) {
    await back(r);
    await r.vt.advance(500);
    assert.ok(r.remote.after(at + 3000).some(e => e.kind === 'level'), `${name}: follows again once conditions hold`);
  }
  r.drv.closing();
  return r;
}

test('driver: every stop path sends Stop at once and nothing after it until conditions return', async () => {
  for (const reason of ['pause', 'seek', 'cache', 'speed', 'eof', 'idle', 'hold', 'locked', 'closing', 'mpv gone']) {
    await stopsOn(`clock ${reason}`, async (r) => { r.clock.stop(reason); }, { back: async (r) => { r.clock.play(r.clock.t0); } });
  }
  await stopsOn('Hold', async (r) => { r.drv.setHold(true); }, { back: async (r) => { r.drv.setHold(false); } });
  await stopsOn('the user pauses the toy', async (r) => { r.drv.command({ pause: true }); }, { back: async (r) => { r.drv.command({ pause: false }); } });
  const p = await stopsOn('the toy switched off', async (r) => { r.set({ toyOn: false }); }, { back: async (r) => { r.set({ toyOn: true }); await r.vt.advance(0); } });
  assert.strictEqual(p.last().state, 'following');
  await stopsOn('the strength changed in Settings', async (r) => { r.set({ toyMax: 15 }); r.clock.stop('pause'); }, { back: async (r) => { r.clock.play(r.clock.t0); } });
  // The address changes to one where nothing answers: Stopped at the old one, nothing at the new one until it answers.
  const moved = await stopsOn('the address changed', async (r) => { r.remote.mode = 'stall'; r.set({ toyAddress: '192.168.1.20' }); },
    { back: async (r) => { r.remote.mode = 'ok'; r.drv.command({ retry: true }); } });
  assert.strictEqual(moved.remote.stops()[0].target.address, '127.0.0.1', 'the Stop went to the old address');
  assert.ok(moved.remote.levels().filter(e => e.target.address === '192.168.1.20').length > 0, 'then followed at the new one');
  await stopsOn('lock', async (r) => { r.drv.lock(true); }, { back: async (r) => { r.drv.lock(false); r.drv.setFile({ id: 1, media_type: 'video' }); } });
  await stopsOn('the file goes', async (r) => { r.drv.setFile(null); },
    { back: async (r) => { r.drv.setFile({ id: 1, media_type: 'video' }); r.clock.stop('start-file'); r.clock.play(0); } });
  // A new file comes while the clock still runs on the one before (mpv has not said start-file yet): nothing until the clock changes.
  await stopsOn('a new file, the clock not yet moved on', async (r) => { r.drv.setFile({ id: 2, media_type: 'video' }); },
    { back: async (r) => { r.clock.stop('start-file'); await r.vt.advance(40); r.clock.play(0); } });
  await stopsOn('a picture on Stage', async (r) => { r.drv.setFile({ id: 9, media_type: 'image' }); });
  await stopsOn('Stage closing', async (r) => { r.drv.closing(); });
  await stopsOn('mpv gone', async (r) => { r.drv.gone(); });
  await stopsOn('a test buzz', async (r) => { r.drv.setTesting(true); }, { back: async (r) => { r.drv.setTesting(false); } });
  await stopsOn('the beats removed', async (r) => { r.beats.map[1] = undefined; r.drv.beatsChanged(1); });
  // Settings that change nothing for the toy: no Stop.
  const same = rig();
  await following(same);
  const at = same.vt.now();
  same.set({ windowName: 'Friday' });
  await same.vt.advance(300);
  assert.strictEqual(same.remote.stops().filter(e => e.at >= at).length, 0);
  assert.strictEqual(same.drv.following(), true);
  same.drv.closing();
});

/**
 * The real lovense-remote.js (Stop pair, 80 ms gap) over a faked wire on
 * virtual time: every command with when it went out and when it was answered.
 */
function wireRig({ latency = 4, settings = TOY_ON } = {}) {
  const vt = vtime();
  const clock = fakeClock(vt);
  const wire = [];
  const post = (address, port, body) => {
    const e = { at: vt.now(), done: null, address, port, body, stop: body.command === 'Function' && body.action === 'Stop' };
    wire.push(e);
    return new Promise((res) => {
      vt.timers.setTimeout(() => {
        e.done = vt.now();
        res(body.command === 'GetToys' ? { code: 200, data: { toys: { toy1: { name: 'lush', nickName: 'Lush 3' } } } } : { code: 200 });
      }, latency);
    });
  };
  const { createLovenseRemote } = require('../lib/toys/lovense-remote');
  const remote = createLovenseRemote({ post, timers: vt.timers });
  const beats = fakeBeats({ 1: { status: 'ready', list: STEADY } });
  let st = { ...settings };
  const drv = createStageToy({ clock, beats, settings: () => st, remote, timers: vt.timers });
  const cmds = () => wire.filter(e => e.body.command === 'Function');
  return {
    vt, clock, drv, wire, cmds,
    set(p) { st = { ...st, ...p }; drv.settingsChanged(st); },
    levels: () => cmds().filter(e => !e.stop),
    stopsAt: (from) => cmds().filter(e => e.stop && e.at >= from),
    async follow() {
      drv.start({});
      await vt.advance(latency + 1);
      drv.setFile({ id: 1, media_type: 'video' });
      await vt.advance(0);
      clock.play(2);
      await vt.advance(600);
      assert.strictEqual(drv.following(), true);
    },
  };
}

/** From `from`: no Stop lands after the first level that followed; that level is not cut. */
function noStopAfterResume(w, from, name) {
  const after = w.cmds().filter(e => e.at >= from);
  const firstLevel = after.findIndex(e => !e.stop && e.body.action !== 'Stop');
  assert.ok(firstLevel > 0, `${name}: a Stop, then following again (${after.map(e => e.body.action).join(' ')})`);
  const lv = after[firstLevel];
  assert.ok(after.slice(0, firstLevel).every(e => e.done !== null && e.done <= lv.at), `${name}: the level went only after every Stop before it was answered`);
  assert.deepStrictEqual(after.slice(firstLevel).filter(e => e.stop), [], `${name}: no Stop after the first new level`);
  // As soon as the send rules allow: 90 ms after the level before, on a tick, after the Stops' answers.
  assert.ok(lv.at - from <= 90 + 70 + 50, `${name}: following again soon (${lv.at - from} ms)`);
}

test('driver: following again inside the Stop pair\'s 80 ms calls the second Stop off (no dropout); a stop that does not resume always sends both', async () => {
  // A held strength (min = max): levels go on change or as the 1 s keepalive, so the
  // send rules leave the way free when the flip comes.
  const FLAT = { ...TOY_ON, toyMin: 10, toyMax: 10 };
  // A seek-style flip: invalid, valid again 30 ms later.
  const a = wireRig({ settings: FLAT });
  await a.follow();
  let from = a.vt.now();
  a.clock.stop('seek');
  await a.vt.advance(30);
  a.clock.play(10);
  await a.vt.advance(600);
  noStopAfterResume(a, from, 'seek');
  assert.strictEqual(a.stopsAt(from).length, 1, 'seek: the second Stop called off');
  // A Strength change while following: stopped and followed again in the same moment.
  from = a.vt.now();
  a.set({ toyMin: 6, toyMax: 14 });
  await a.vt.advance(600);
  noStopAfterResume(a, from, 'strength');
  assert.strictEqual(a.stopsAt(from).length, 1, 'strength: the second Stop called off');
  // A slow first Stop (the level waits for its answer, never overtakes it).
  const slow = wireRig({ latency: 50, settings: FLAT });
  await slow.follow();
  from = slow.vt.now();
  slow.clock.stop('seek');
  await slow.vt.advance(10);
  slow.clock.play(10);
  await slow.vt.advance(800);
  noStopAfterResume(slow, from, 'slow app');
  // Stops that do not resume: always both, 80 ms apart.
  for (const [name, cause] of [
    ['pause', (w) => w.clock.stop('pause')], ['Hold', (w) => w.drv.setHold(true)], ['Pause the toy', (w) => w.drv.command({ pause: true })],
    ['lock', (w) => w.drv.lock(true)], ['closing', (w) => w.drv.closing()], ['mpv gone', (w) => w.drv.gone()],
    ['another address', (w) => w.set({ toyAddress: '10.0.0.5' })], ['frozen mpv', (w) => { const n0 = w.clock.now; w.clock.now = () => ({ ...n0(), age: 2500 }); }],
  ]) {
    const w = wireRig();
    await w.follow();
    const at = w.vt.now();
    cause(w);
    await w.vt.advance(1000);
    const st = w.stopsAt(at).filter(e => e.address === '127.0.0.1');
    assert.strictEqual(st.length, 2, `${name}: both Stops (${st.length})`);
    assert.strictEqual(st[1].at - st[0].at, 80, `${name}: 80 ms apart`);
    assert.deepStrictEqual(w.levels().filter(e => e.at > at && e.address === '127.0.0.1' && e.body.action !== 'Stop'), [], `${name}: nothing after`);
    w.drv.closing();
  }
});

test('driver: flapping valid/invalid every 20 ms for a second ends in a defined state, with the right last command and no burst', async () => {
  for (const endValid of [true, false]) {
    const w = wireRig();
    await w.follow();
    const from = w.vt.now();
    for (let i = 0; i < 50; i++) {
      if (i % 2 === 0) w.clock.stop('seek'); else w.clock.play(w.clock.t0);
      await w.vt.advance(20);
    }
    if (endValid) w.clock.play(w.clock.t0); else w.clock.stop('pause');
    await w.vt.advance(1000);
    const during = w.cmds().filter(e => e.at >= from && e.at < from + 1000);
    // The rule's own ceiling: a level at most every 90 ms, and a Stop pair per level.
    assert.ok(during.length <= 3 * Math.ceil(1000 / 90), `${during.length} commands in the flapping second`);
    const last = w.cmds()[w.cmds().length - 1];
    if (endValid) {
      assert.strictEqual(w.drv.following(), true);
      assert.notStrictEqual(last.body.action, 'Stop', 'following: the last command is a level');
    } else {
      assert.strictEqual(w.drv.following(), false);
      assert.strictEqual(last.body.action, 'Stop', 'stopped: the last command is a Stop');
      const lastLevel = w.levels().filter(e => e.body.action !== 'Stop').pop();
      assert.ok(w.cmds().filter(e => e.stop && e.at > lastLevel.at).length >= 2, 'both Stops after the last level');
    }
    // Never a level beside a Stop still on the wire.
    for (const lv of w.levels().filter(e => e.body.action !== 'Stop')) {
      assert.ok(!w.cmds().some(s => s.stop && s.at <= lv.at && (s.done === null || s.done > lv.at)), 'a level never goes while a Stop is on its way');
    }
    w.drv.closing();
  }
});

test('driver: a level still on its way when a lock, a close or a new address stops the toy gets one more Stop, to where it went; never two levels on their way', async () => {
  for (const [name, cause] of [
    ['lock', (r) => r.drv.lock(true)],
    ['Stage closing', (r) => r.drv.closing()],
    ['mpv gone', (r) => r.drv.gone()],
    ['the address changed', (r) => r.set({ toyAddress: '10.0.0.5' })],
    ['the toy chosen changed', (r) => r.set({ toyDevice: 'toy2' })],
  ]) {
    const r = rig({ latency: 300 });
    await following(r, { t0: 2 });
    await r.vt.advance(400);
    // A level on its way right now (each takes 300 ms to be answered).
    const onWay = r.remote.levels().filter(e => e.done === null && e.level > 0);
    assert.strictEqual(onWay.length, 1, `${name}: a level on its way`);
    const lv = onWay[0];
    cause(r);
    await r.vt.advance(0);
    assert.ok(r.remote.stops().some(e => e.at === r.vt.now() && e.target.address === '127.0.0.1' && e.toy === 'toy1'), `${name}: Stop pair at once`);
    await r.vt.advance(1000);
    assert.ok(lv.done !== null, `${name}: the level was answered`);
    const extra = r.remote.log.filter(e => e.kind === 'stop1' && e.at >= lv.done);
    assert.strictEqual(extra.length, 1, `${name}: one more Stop after the level landed`);
    assert.strictEqual(extra[0].target.address, '127.0.0.1', `${name}: to the old address`);
    assert.strictEqual(extra[0].toy, 'toy1', `${name}: to the old toy`);
    // Never a second level command beside the one on its way (the new address waits for it).
    const sends = r.remote.log.filter(e => e.kind === 'level').sort((a, b) => a.at - b.at);
    for (let i = 1; i < sends.length; i++) assert.ok(sends[i - 1].done !== null && sends[i - 1].done <= sends[i].at, `${name}: one level on its way at a time`);
    r.drv.closing();
  }
});

test('driver: the file changes mid-follow: stopped, then the new file followed once its beats are ready', async () => {
  const r = rig({ beatsMap: { 1: { status: 'ready', list: STEADY }, 2: { status: 'queued', progress: 0 } } });
  await following(r);
  await r.vt.advance(500);
  const at = r.vt.now();
  r.drv.setFile({ id: 2, media_type: 'audio' });
  r.clock.stop('start-file');          // mpv moves on to it
  r.clock.play(0);
  await r.vt.advance(0);
  assert.strictEqual(r.remote.stops().filter(e => e.at === at).length, 1, 'stopped as the file changed');
  assert.deepStrictEqual(r.beats.calls.filter(c => c[0] === 'ensure' && c[1] === 2), [['ensure', 2, null]], 'its beats asked for');
  assert.strictEqual(r.last().state, 'finding');
  assert.deepStrictEqual(r.last().beats, { status: 'queued', progress: 0 });
  // Running, with progress, read once a second.
  r.beats.map[2] = { status: 'running', progress: 40 };
  await r.vt.advance(1000);
  assert.deepStrictEqual(r.last().beats, { status: 'running', progress: 40 });
  await r.vt.advance(2000);
  assert.deepStrictEqual(r.remote.after(at).filter(e => e.kind === 'level'), [], 'nothing while finding');
  // Ready: lib/beats says so (beatsChanged), following at once.
  r.beats.map[2] = { status: 'ready', list: STEADY };
  r.drv.beatsChanged(2);
  await r.vt.advance(0);
  assert.strictEqual(r.drv.following(), true);
  assert.strictEqual(r.last().state, 'following');
  assert.ok(!('beats' in r.last()));
  await r.vt.advance(300);
  assert.ok(r.remote.after(at).some(e => e.kind === 'level'));
  // Another file's change is nothing to this one.
  const n = r.beats.calls.length;
  r.drv.beatsChanged(7);
  assert.strictEqual(r.beats.calls.length, n);
  r.drv.closing();
});

test('driver: beats found by polling, none to follow, an error and its retry', async () => {
  const r = rig({ beatsMap: { 1: { status: 'queued' }, 3: { status: 'nobeats', progress: 100 }, 4: { status: 'error' } } });
  r.drv.start({});
  await r.vt.advance(0);
  r.drv.setFile({ id: 1, media_type: 'video' });
  r.clock.play(0);
  await r.vt.advance(0);
  assert.strictEqual(r.last().state, 'finding');
  r.beats.map[1] = { status: 'ready', list: STEADY };
  await r.vt.advance(1000);           // the next poll sees it
  assert.strictEqual(r.drv.following(), true);
  // nobeats: rests, and says so.
  r.drv.setFile({ id: 3, media_type: 'video' });
  await r.vt.advance(2000);
  assert.deepStrictEqual(r.last(), { type: 'toy', state: 'nobeats', name: 'Lush 3', beats: { status: 'nobeats', progress: 100 } });
  assert.strictEqual(r.vt.pending(), 0, 'no timer while resting');
  // error: rests, reported; "try again" asks lib/beats to retry.
  r.drv.setFile({ id: 4, media_type: 'video' });
  await r.vt.advance(0);
  assert.deepStrictEqual(r.last().beats, { status: 'error', progress: 0 });
  assert.strictEqual(r.last().state, 'nobeats');
  r.drv.command({ retry: true });
  await r.vt.advance(0);
  assert.ok(r.beats.calls.some(c => c[0] === 'ensure' && c[1] === 4 && c[2] && c[2].retry === true));
  assert.strictEqual(r.last().state, 'finding');
  r.drv.closing();
});

test('driver: dead-man: killed mid-follow, nothing more is ever sent', async () => {
  const r = rig();
  await following(r);
  await r.vt.advance(1000);
  const n = r.remote.log.length;
  r.drv._kill();
  await r.vt.advance(10000);
  r.clock.stop('pause');
  r.clock.play(5);
  await r.vt.advance(1000);
  assert.strictEqual(r.remote.log.length, n);
  assert.strictEqual(r.vt.pending(), 0);
});

test('driver: unreachable: stops sending, asks again after 3, 6, 12 then 30 s, no burst after the stall; try again at once', async () => {
  const r = rig();
  await following(r);
  await r.vt.advance(500);
  r.remote.mode = 'stall';
  const t0 = r.vt.now();
  await r.vt.advance(100000);
  const after = r.remote.after(t0);
  const levels = after.filter(e => e.kind === 'level' || e.kind === 'stop1');
  assert.ok(levels.length <= 1, `at most the one command that stalled: ${levels.length}`);
  assert.strictEqual(after.filter(e => e.kind === 'stop').length, 1, 'stopped when it failed');
  const finds = after.filter(e => e.kind === 'find').map(e => e.at - t0);
  // The stalled command fails within 1.5 s; then a try after 3 s, (2.5 s for it to fail) 6 s, 12 s, 30 s, 30 s.
  assert.strictEqual(finds.length, 5, `tries in 100 s: ${finds}`);
  assert.ok(finds[0] >= 3000 && finds[0] <= 1500 + 70 + 3000, `first try at ${finds[0]}`);
  for (let i = 1; i < finds.length; i++) assert.ok(finds[i] - finds[i - 1] >= RETRY_MS[Math.min(i, RETRY_MS.length - 1)], `gap ${finds[i] - finds[i - 1]}`);
  assert.strictEqual(r.last().state, 'unreachable');
  assert.strictEqual(r.last().why, 'noanswer');
  // Back: the next try finds it, following resumes at the normal pace (no queued burst).
  r.remote.mode = 'ok';
  const back = r.vt.now();
  r.drv.command({ retry: true });
  await r.vt.advance(0);
  assert.strictEqual(r.drv.following(), true, 'try again: at once');
  await r.vt.advance(1000);
  const resumed = r.remote.after(back).filter(e => e.kind === 'level' || e.kind === 'stop1');
  assert.ok(resumed.length >= 1 && resumed.length <= Math.ceil(1000 / 140) + 1, `${resumed.length} in the first second`);
  for (let i = 1; i < resumed.length; i++) assert.ok(resumed[i].at - resumed[i - 1].at >= 90);
  // "try again" twice in a row: one try.
  r.remote.mode = 'notlovense';
  r.drv.setFile(null);
  r.set({ toyPort: 20011 });
  await r.vt.advance(10);
  assert.strictEqual(r.last().why, 'notlovense');
  const f0 = r.remote.finds().length;
  r.drv.command({ retry: true });
  r.drv.command({ retry: true });
  r.drv.command({ retry: true });
  await r.vt.advance(0);
  assert.ok(r.remote.finds().length - f0 <= 1);
  r.drv.closing();
});

test('driver: the app answers without the toy chosen, or says no to a command: unreachable (notoy)', async () => {
  const r = rig({ settings: { ...TOY_ON, toyDevice: 'zzz' } });
  r.drv.start({});
  await r.vt.advance(0);
  assert.deepStrictEqual(r.last(), { type: 'toy', state: 'unreachable', name: '', why: 'notoy' });
  r.set({ toyDevice: 'toy2' });
  await r.vt.advance(0);
  r.drv.setFile({ id: 1, media_type: 'video' });
  r.clock.play(0);
  await r.vt.advance(300);
  assert.ok(r.remote.levels().every(e => e.toy === 'toy2'));
  assert.strictEqual(r.last().name, 'Edge 2');
  r.remote.mode = 'refuse';
  await r.vt.advance(1500);
  assert.strictEqual(r.last().state, 'unreachable');
  assert.strictEqual(r.last().why, 'notoy');
  r.drv.closing();
});

test('driver: reports: on change only, every state, the name in privacy mode, never the address', async () => {
  const off = rig({ settings: { ...TOY_ON, toyAddress: '' } });
  off.drv.start({});
  await off.vt.advance(0);
  assert.deepStrictEqual(off.reports, [{ type: 'toy', state: 'nosetup', name: '' }]);
  off.set({ toyAddress: '10.0.0.5', toyOn: false });
  assert.deepStrictEqual(off.last(), { type: 'toy', state: 'off', name: '' });
  assert.strictEqual(off.remote.log.length, 0, 'off: nothing sent');
  assert.strictEqual(off.vt.pending(), 0, 'off: no timer');
  assert.ok(!off.beats.calls.length, 'off: no beats asked for');
  off.drv.setFile({ id: 1, media_type: 'video' });
  off.clock.play(0);
  await off.vt.advance(2000);
  assert.strictEqual(off.remote.log.length + off.beats.calls.length + off.vt.pending(), 0, 'off, with a file playing: nothing at all');

  const r = rig({ latency: 50 });
  r.drv.start({ hideNames: false });
  assert.strictEqual(r.last().state, 'connecting');
  await r.vt.advance(60);
  assert.deepStrictEqual(r.last(), { type: 'toy', state: 'ready', name: 'Lush 3' });
  r.drv.setFile({ id: 1, media_type: 'video' });
  await r.vt.advance(0);
  assert.strictEqual(r.last().state, 'ready', 'beats ready, not playing yet');
  r.clock.play(0);
  await r.vt.advance(0);
  assert.strictEqual(r.last().state, 'following');
  const n = r.reports.length;
  await r.vt.advance(5000);
  assert.strictEqual(r.reports.length, n, 'nothing new to say: nothing said (not every tick)');
  r.drv.command({ pause: true });
  assert.strictEqual(r.last().state, 'paused');
  r.drv.command({ pause: false });
  r.drv.setPrivacy(true);
  assert.strictEqual(r.last().name, 'Toy');
  r.drv.setPrivacy(false);
  assert.strictEqual(r.last().name, 'Lush 3');
  r.drv.setHold(true);
  assert.strictEqual(r.last().state, 'ready');
  for (const rep of r.reports.concat(off.reports)) {
    assert.ok(!JSON.stringify(rep).includes('127.0.0.1') && !JSON.stringify(rep).includes('10.0.0.5'), 'never the address');
    assert.ok(validateReport(rep).ok, `a valid report: ${JSON.stringify(rep)}`);
    assert.deepStrictEqual(validateReport(rep).rep, rep, 'passes the hub unchanged');
  }
  r.drv.closing();
  const k = r.reports.length;
  r.drv.setPrivacy(true);
  r.drv.command({ pause: true });
  assert.strictEqual(r.reports.length, k, 'closed: nothing more');
});

test('driver: locked (lib says so): nothing read, nothing sent, nothing reported', async () => {
  let locked = false;
  const r = rig({ locked: () => locked });
  await following(r);
  locked = true;
  r.clock.stop('locked');
  await r.vt.advance(0);
  const n = r.remote.log.length;
  const b = r.beats.calls.length;
  const rp = r.reports.length;
  r.drv.setFile({ id: 2, media_type: 'video' });
  r.drv.command({ retry: true });
  r.drv.beatsChanged(2);
  r.clock.play(0);
  await r.vt.advance(5000);
  assert.strictEqual(r.remote.log.filter(e => e.kind !== 'stop').length, n - r.remote.stops().length);
  assert.strictEqual(r.beats.calls.length, b);
  assert.strictEqual(r.reports.length, rp);
  r.drv.closing();
});

test('driver settings: what the driver reads is checked again (bad values fall back)', () => {
  const s = settingsOf({ toyOn: 'yes', toyAddress: '8.8.8.8', toyPort: 0, toyDevice: 'a b', toyMotors: ['Nope'], toyMin: 15, toyMax: 5, toyLeadMs: 5000, toyFeel: 'wild', beatSensitivity: 99 });
  assert.deepStrictEqual(s, { on: false, address: '', port: 20010, device: '', motors: ['Vibrate'], min: 5, max: 5, leadMs: 120, feel: 'energy', sensitivity: 2 });
});

/* ── Settings ─────────────────────────────────────────────────────────── */

test('Stage settings: the toy keys, their defaults, strict checks, old files load clean', () => {
  const d = stageSettings.normalize({});
  assert.deepStrictEqual(
    { toyOn: d.toyOn, toyAddress: d.toyAddress, toyPort: d.toyPort, toyDevice: d.toyDevice, toyMotors: d.toyMotors, toyMin: d.toyMin, toyMax: d.toyMax, toyLeadMs: d.toyLeadMs, toyFeel: d.toyFeel, beatSensitivity: d.beatSensitivity },
    { toyOn: false, toyAddress: '', toyPort: 20010, toyDevice: '', toyMotors: ['Vibrate'], toyMin: 2, toyMax: 20, toyLeadMs: 120, toyFeel: 'energy', beatSensitivity: 2 },
  );
  d.toyMotors.push('Pump');
  assert.deepStrictEqual(stageSettings.normalize({}).toyMotors, ['Vibrate'], 'the default is never shared');
  // An old file (3.12.1 keys only) loads clean, with the defaults.
  const old = stageSettings.normalize({ windowName: 'Show', subsOn: true, imageSeconds: 5 });
  assert.strictEqual(old.toyOn, false);
  assert.strictEqual(old.toyAddress, '');
  const v = (body, base = {}) => stageSettings.validatePatch(body, base);
  const bad = [
    { toyOn: 'true' }, { toyOn: 1 }, { toyOn: null },
    { toyPort: 0 }, { toyPort: 65536 }, { toyPort: '20010' }, { toyPort: 20010.5 }, { toyPort: -1 },
    { toyDevice: 5 }, { toyDevice: 'a b' }, { toyDevice: '<x>' }, { toyDevice: 'x'.repeat(41) }, { toyDevice: '__proto__' }, { toyDevice: null },
    { toyMotors: [] }, { toyMotors: 'Vibrate' }, { toyMotors: ['Vibrate', 'Vibrate'] }, { toyMotors: ['Vibrate:20'] }, { toyMotors: ['Vibrate', 'Rotate', 'Pump', 'Oscillate', 'Fingering'] }, { toyMotors: [1] },
    { toyMin: -1 }, { toyMin: 21 }, { toyMin: 2.5 }, { toyMin: '2' }, { toyMax: 21 }, { toyMax: null },
    { toyLeadMs: -1 }, { toyLeadMs: 1001 }, { toyLeadMs: 12.5 }, { toyLeadMs: '120' },
    { toyFeel: 'Energy' }, { toyFeel: '' }, { toyFeel: 1 },
    { beatSensitivity: 0.9 }, { beatSensitivity: 10.1 }, { beatSensitivity: '2' }, { beatSensitivity: NaN }, { beatSensitivity: Infinity }, { beatSensitivity: null },
    { toyMin: 15, toyMax: 10 },
    { toyLevel: 5 }, { toyAddressRaw: '10.0.0.1' },
  ];
  for (const body of bad) assert.strictEqual(v(body).ok, false, JSON.stringify(body));
  // The weakest never above the strongest, also against what is stored.
  assert.match(v({ toyMin: 12 }, { toyMax: 10 }).error, /weakest strength cannot be above the strongest/);
  assert.match(v({ toyMax: 1 }, {}).error, /weakest strength cannot be above the strongest/);
  assert.strictEqual(v({ toyMax: 1, toyMin: 0 }).ok, true);
  const good = v({ toyOn: true, toyAddress: '[FD00::0:5]', toyPort: 30010, toyDevice: 'a1b2c3d4e5f6', toyMotors: ['Vibrate1', 'Vibrate2'], toyMin: 0, toyMax: 0, toyLeadMs: 0, toyFeel: 'pulse', beatSensitivity: 3.25 });
  assert.strictEqual(good.ok, true);
  assert.strictEqual(good.settings.toyAddress, 'fd00::5');
  assert.strictEqual(good.settings.beatSensitivity, 3.3);
  assert.deepStrictEqual(good.settings.toyMotors, ['Vibrate1', 'Vibrate2']);
  // A stored file with min above max: the weakest comes down.
  assert.strictEqual(stageSettings.normalize({ toyMin: 18, toyMax: 6 }).toyMin, 6);
});

/* ── Hub: the toy command and report ─────────────────────────────────── */

test('hub: the toy command is exactly one of pause or retry; the report keeps its fixed shape', () => {
  assert.deepStrictEqual(validateCommand({ type: 'toy', pause: true }), { ok: true, cmd: { type: 'toy', pause: true } });
  assert.deepStrictEqual(validateCommand({ type: 'toy', pause: false }), { ok: true, cmd: { type: 'toy', pause: false } });
  assert.deepStrictEqual(validateCommand({ type: 'toy', retry: true }), { ok: true, cmd: { type: 'toy', retry: true } });
  for (const body of [{ type: 'toy' }, { type: 'toy', pause: 'true' }, { type: 'toy', retry: false }, { type: 'toy', pause: true, retry: true },
    { type: 'toy', pause: true, address: '10.0.0.1' }, { type: 'toy', level: 20 }, { type: 'toy', retry: 1 }, { type: 'toy', on: true }]) {
    assert.strictEqual(validateCommand(body).ok, false, JSON.stringify(body));
  }
  // Reports: forged fields never pass, the name is made plain and short, beats only where they belong.
  const forged = validateReport({ type: 'toy', state: 'following', name: '<b>Lush</b> "3"\u0000 ' + 'x'.repeat(100), address: '10.0.0.5', port: 20010, level: 12, toyId: 'a', beats: { status: 'ready', progress: 100 }, why: 'noanswer', extra: { a: 1 } });
  assert.strictEqual(forged.ok, true);
  assert.deepStrictEqual(Object.keys(forged.rep).sort(), ['name', 'state', 'type']);
  assert.ok(!/[<>"]/.test(forged.rep.name) && forged.rep.name.length <= 40, forged.rep.name);
  assert.deepStrictEqual(validateReport({ type: 'toy', state: 'finding', name: '', beats: { status: 'running', progress: 140.6, eta: 3 } }).rep, { type: 'toy', state: 'finding', name: '', beats: { status: 'running', progress: 100 } });
  assert.deepStrictEqual(validateReport({ type: 'toy', state: 'finding', name: '', beats: { status: 'sideways' } }).rep, { type: 'toy', state: 'finding', name: '' });
  assert.deepStrictEqual(validateReport({ type: 'toy', state: 'unreachable', name: 7, why: 'noanswer' }).rep, { type: 'toy', state: 'unreachable', name: '', why: 'noanswer' });
  assert.deepStrictEqual(validateReport({ type: 'toy', state: 'unreachable', name: '', why: 'because 10.0.0.5 said so' }).rep, { type: 'toy', state: 'unreachable', name: '' });
  for (const st of [undefined, 'Following', 'connected', 5]) assert.strictEqual(validateReport({ type: 'toy', state: st, name: '' }).ok, false);
});

test('hub: the toy report is kept for a tab that connects, renamed in privacy mode, cleared when Stage closes', () => {
  const stage = { alive: () => true, command: () => {}, close: () => {}, position: () => null };
  const hub = createHub({ stage, settings: { get: () => ({}), sizes: ['free'] }, heartbeatMs: 0 });
  assert.strictEqual(hub.report({ type: 'toy', state: 'ready', name: 'Lush 3' }).body.stale, true, 'not open yet: not kept');
  assert.strictEqual(hub.state().toy, null);
  hub.opened('mpv');
  hub.report({ type: 'toy', state: 'following', name: 'Lush 3', address: '10.0.0.5' });
  assert.deepStrictEqual(hub.state().toy, { type: 'toy', state: 'following', name: 'Lush 3' });
  hub.command({ type: 'privacy', hideNames: true });
  assert.strictEqual(hub.state().toy.name, 'Toy');
  const cmds = [];
  stage.command = (c) => cmds.push(c);
  assert.strictEqual(hub.command({ type: 'toy', pause: true }).status, 200);
  assert.deepStrictEqual(cmds, [{ type: 'toy', pause: true }]);
  assert.strictEqual(hub.command({ type: 'toy', pause: true, address: '1.2.3.4' }).status, 400);
  hub.stageExited({ byUser: true });
  assert.strictEqual(hub.state().toy, null, 'Stage closed: gone');
  assert.strictEqual(hub.command({ type: 'toy', retry: true }).status, 409, 'Stage closed: refused');
  hub.lock();
  assert.strictEqual(hub.report({ type: 'toy', state: 'ready', name: '' }).status, 423);
  hub.close();
});

/* ── 2. In the engine ────────────────────────────────────────────────── */

function fakeMpv() {
  let entry = 0;
  const m = {
    log: [], aliveFlag: true,
    alive: () => m.aliveFlag,
    async set(name, value) { m.log.push(['set', name, value]); return null; },
    async get() { return null; },
    async command(cmd) { m.log.push(Array.isArray(cmd) ? cmd : ['named']); if (Array.isArray(cmd) && cmd[0] === 'get_property' && cmd[1] === 'playlist') return []; return null; },
    async loadfile(file, mode, opts) { entry += 1; m.log.push(['loadfile', file, mode, opts]); return { playlist_entry_id: entry }; },
  };
  return m;
}

/** The engine with the real clock and the driver, both on virtual time. */
function engineRig({ settings = TOY_ON, withToy = true, beatsMap = null } = {}) {
  const vt = vtime();
  const clock = createClock({ now: () => vt.now(), timers: vt.timers });
  const remote = fakeRemote(vt);
  const beats = fakeBeats(beatsMap || { 1: { status: 'ready', list: STEADY }, 2: { status: 'ready', list: STEADY } });
  let st = { showName: false, ...settings };
  const toyReports = [];
  const toy = withToy ? createStageToy({ clock, beats, settings: () => st, report: r => toyReports.push(r), remote, timers: vt.timers }) : null;
  const mpv = fakeMpv();
  const reports = [];
  const engine = createEngine({
    mpv, report: (r) => reports.push(r), now: () => 1e6,
    timers: { setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {} },
    settings: () => st, readFile: async () => Buffer.alloc(0), clock, toy,
    lib: { pathFor: (id) => ({ ok: true, path: `D:\\m\\${id}.mp4` }), recordView: () => {}, savePosition: () => {}, mergeHeatmap: () => {}, touch: () => {}, isLocked: () => false, beats },
  });
  engine.started({ volume: 1 });
  if (toy) toy.start({});
  const ev = (e) => engine.onEvent(e, vt.now());
  const prop = (name, data) => engine.onEvent({ event: 'property-change', name, data }, vt.now());
  return {
    vt, clock, remote, beats, toy, mpv, reports, toyReports, engine, ev, prop,
    set(p) { st = { ...st, ...p }; engine.settingsChanged(st); },
    /** Load item `id` and play it to a trusted clock at t0. */
    async play(id = 1, { t0 = 0, type = 'video', entry = null } = {}) {
      engine.command({ type: 'load', item: { key: `k${id}`, id, media_type: type, filename: `${id}.mp4`, duration: 600, startAt: 0, via: 'list', index: 0 }, upcoming: [], repeat: 'off' });
      await vt.advance(0); await vt.advance(0);
      const e = entry || engine._state().cur.entry;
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
    },
  };
}

async function engineStops(name, cause, back = null) {
  const e = engineRig();
  await e.play(1, { t0: 4 });
  assert.strictEqual(e.toy.following(), true, `${name}: following`);
  await e.vt.advance(600);
  assert.ok(e.remote.levels().length > 0);
  const at = e.vt.now();
  await cause(e);
  await e.vt.advance(0);
  assert.ok(e.remote.stops().some(s => s.at === at), `${name}: Stop at once`);
  assert.strictEqual(e.toy.following(), false, `${name}: not following`);
  await e.vt.advance(2000);
  assert.deepStrictEqual(e.remote.after(at).filter(x => x.kind === 'level'), [], `${name}: nothing after`);
  if (back) {
    await back(e);
    await e.vt.advance(400);
    assert.ok(e.remote.after(at + 2000).some(x => x.kind === 'level'), `${name}: following again`);
  }
  return e;
}

/** mpv playing on: a fresh audio-pts every 50 ms (where the clock says it is) for ms. */
async function positionsFor(e, ms) {
  for (let done = 0; done < ms; done += 50) {
    await e.vt.advance(50);
    e.prop('audio-pts', e.clock.now().t);
  }
  await e.vt.advance(0);
}

test('engine: mpv frozen mid-follow (no events, pipe open): the toy rests within 2 s and a tick, nothing after; positions back: following again; a long pause or Hold is not "frozen"', async () => {
  const { STALE_MS, TICK_MS } = require('../lib/toys/stage-driver');
  const e = engineRig();
  await e.play(1, { t0: 4 });
  await positionsFor(e, 3000);
  assert.ok(e.remote.levels().filter(x => x.at > e.vt.now() - 2000).length > 2, 'following while positions come (no false rest)');
  assert.strictEqual(e.remote.stops().length, 0);
  // Frozen: not one event more.
  const lastPos = e.vt.now();
  await e.vt.advance(6000);
  const stops = e.remote.stops();
  assert.strictEqual(stops.length, 1, 'one Stop pair');
  assert.ok(stops[0].at > lastPos + STALE_MS && stops[0].at <= lastPos + STALE_MS + TICK_MS, `rested ${stops[0].at - lastPos} ms after the last position`);
  assert.deepStrictEqual(e.remote.after(stops[0].at).filter(x => x.kind === 'level' || x.kind === 'stop1'), [], 'nothing after the Stop');
  assert.strictEqual(e.clock.now().valid, true, 'the clock itself still says valid');
  // mpv answers again: following again at once.
  const back = e.vt.now();
  await positionsFor(e, 400);
  assert.ok(e.remote.after(back).some(x => x.kind === 'level' && x.level > 0), 'following again');
  assert.ok(e.remote.after(back).filter(x => x.kind === 'level')[0].at - back <= 50 + TICK_MS, 'at the first fresh position');
  // A long pause, then play: no false rest (the first position after it is fresh).
  e.prop('pause', true);
  await e.vt.advance(5000);
  const stopsPaused = e.remote.stops().length;
  e.prop('pause', false);
  await e.vt.advance(40);
  e.prop('audio-pts', e.clock.now().t);
  const play = e.vt.now();
  await positionsFor(e, 600);
  assert.ok(e.remote.after(play).some(x => x.kind === 'level' && x.level > 0), 'follows after a long pause');
  assert.strictEqual(e.remote.stops().length, stopsPaused, 'no rest Stop after the pause');
  // Hold for a while, then back: the same.
  e.engine.command({ type: 'hold', on: true });
  await e.vt.advance(4000);
  const stopsHeld = e.remote.stops().length;
  e.engine.command({ type: 'hold', on: false });
  await e.vt.advance(5);
  e.prop('pause', false);
  e.prop('audio-pts', e.clock.now().t);
  const unheld = e.vt.now();
  await positionsFor(e, 600);
  assert.ok(e.remote.after(unheld).some(x => x.kind === 'level' && x.level > 0), 'follows after Hold');
  assert.strictEqual(e.remote.stops().length, stopsHeld, 'no rest Stop after Hold');
  e.toy.closing();
});

test('driver: a level on its way when mpv freezes gets one more Stop after it lands', async () => {
  const r = rig({ latency: 300 });
  let age = 0;
  const now0 = r.clock.now;
  r.clock.now = () => ({ ...now0(), age });
  await following(r, { t0: 2 });
  await r.vt.advance(400);
  const lv = r.remote.levels().find(x => x.done === null && x.level > 0);
  assert.ok(lv, 'a level on its way');
  age = 2500;                       // mpv frozen
  await r.vt.advance(70);
  assert.strictEqual(r.remote.stops().length, 1, 'rested');
  await r.vt.advance(1000);
  assert.ok(r.remote.log.some(x => x.kind === 'stop1' && x.at >= lv.done), 'one more Stop after the level landed');
  assert.deepStrictEqual(r.remote.levels().filter(x => x.at > lv.at), [], 'no level while frozen');
  r.drv.closing();
});

test('engine: every way Stage stops the toy (Hold, pause, seek, cache, end, lock, close, mpv gone, picture, file change, Pause the toy, settings)', async () => {
  const resume = async (e, t) => { e.prop('pause', false); await e.vt.advance(5); e.prop('audio-pts', t); await e.vt.advance(0); };
  await engineStops('Hold', async (e) => { e.engine.command({ type: 'hold', on: true }); }, async (e) => { e.engine.command({ type: 'hold', on: false }); await e.vt.advance(5); e.prop('pause', false); e.prop('audio-pts', 4.7); });
  await engineStops('pause', async (e) => { e.engine.command({ type: 'pause' }); e.prop('pause', true); }, async (e) => { e.engine.command({ type: 'play' }); await resume(e, 4.7); });
  await engineStops('seek', async (e) => { e.engine.command({ type: 'seek', t: 30 }); e.ev({ event: 'seek' }); }, async (e) => { await e.vt.advance(30); e.ev({ event: 'playback-restart' }); await e.vt.advance(2); e.prop('audio-pts', 30); });
  await engineStops('cache', async (e) => { e.prop('paused-for-cache', true); }, async (e) => { e.prop('paused-for-cache', false); await e.vt.advance(5); e.prop('audio-pts', 4.7); });
  await engineStops('end of file', async (e) => { e.prop('eof-reached', true); });
  await engineStops('speed change', async (e) => { e.prop('speed', 2); }, async (e) => { await e.vt.advance(300); e.prop('audio-pts', 5); });
  await engineStops('lock', async (e) => { e.engine.lock(); });
  await engineStops('Stage closing', async (e) => { e.engine.closingNow(); });
  await engineStops('mpv gone', async (e) => { e.engine.stopped(); });
  await engineStops('Pause the toy (the Stage bar)', async (e) => { e.engine.command({ type: 'toy', pause: true }); }, async (e) => { e.prop('audio-pts', e.clock.now().t); e.engine.command({ type: 'toy', pause: false }); });
  await engineStops('a picture next', async (e) => { e.engine.command({ type: 'load', item: { key: 'p9', id: 9, media_type: 'image', filename: '9.jpg', duration: 0, startAt: 0, via: 'list', index: 0 }, upcoming: [], repeat: 'off' }); });
  await engineStops('another file', async (e) => { e.engine.command({ type: 'load', item: { key: 'k2', id: 2, media_type: 'video', filename: '2.mp4', duration: 60, startAt: 0, via: 'list', index: 0 }, upcoming: [], repeat: 'off' }); });
  await engineStops('settings: Follow the beats off', async (e) => { e.set({ toyOn: false }); }, async (e) => { e.prop('audio-pts', e.clock.now().t); e.set({ toyOn: true }); });
  // Privacy: the name only, the toy keeps going.
  const p = engineRig();
  await p.play(1);
  p.engine.command({ type: 'privacy', hideNames: true });
  assert.strictEqual(p.toyReports[p.toyReports.length - 1].name, 'Toy');
  assert.strictEqual(p.toy.following(), true);
  // The file's beats changed (lib/beats onChanged): the engine hands it on.
  p.beats.map[1] = undefined;
  p.engine.beatsChanged(1);
  await p.vt.advance(0);
  assert.strictEqual(p.toy.following(), false);
  p.engine.closingNow();
});

test('engine: with the toy not set up (the defaults), mpv gets exactly what it got before and no timer runs', async () => {
  const a = engineRig({ settings: {}, withToy: false });
  const b = engineRig({ settings: {}, withToy: true });
  for (const e of [a, b]) {
    await e.play(1, { t0: 2 });
    await e.vt.advance(3000);
    e.engine.command({ type: 'hold', on: true });
    e.engine.command({ type: 'hold', on: false });
    e.engine.command({ type: 'privacy', hideNames: true });
    e.engine.command({ type: 'toy', pause: true });
    e.set({ windowName: 'Friday' });
    e.engine.beatsChanged(1);
    await e.play(2, { t0: 0 });
    await e.vt.advance(3000);
    e.engine.lock();
    e.engine.unlock({});
    e.engine.closingNow();
    e.engine.stopped();
  }
  assert.deepStrictEqual(b.mpv.log, a.mpv.log, 'the mpv command stream');
  assert.deepStrictEqual(b.reports, a.reports, 'what the engine reports');
  assert.strictEqual(b.vt.pending(), a.vt.pending(), 'no timer of the toy');
  assert.strictEqual(b.remote.log.length, 0, 'nothing sent');
  assert.deepStrictEqual(b.beats.calls, [], 'no beats asked for');
  assert.ok(b.toyReports.length >= 1 && b.toyReports.every(r => r.state === 'nosetup' && r.name === ''), JSON.stringify(b.toyReports));
});

/* ── 3. The router, with real HTTP to a fake app ─────────────────────── */

const express = require('express');
const appSettings = require('../lib/app-settings');
const { buildRouter } = require('../server/stage-routes');

function fakeHostFactory(log) {
  return (opts) => {
    let alive = false;
    let entry = 0;
    const host = {
      opts,
      async start() { alive = true; return { ok: true }; },
      alive: () => alive,
      command: async (cmd) => { log.push({ cmd }); return null; },
      set: async (name, value) => { log.push({ set: [name, value] }); return null; },
      get: async () => null,
      loadfile: async (file, mode, o) => { log.push({ loadfile: [file, mode, o] }); entry += 1; return { playlist_entry_id: entry }; },
      quit: () => { alive = false; log.push('quit'); setImmediate(() => opts.onExit({ code: 0, asked: true })); },
      kill: () => { alive = false; },
      crash: () => { alive = false; opts.onExit({ code: 1, asked: false }); },
      get pid() { return 1; },
    };
    log.host = host;
    return host;
  };
}

const wait = (ms) => new Promise(r => setTimeout(r, ms));
const post = (at, p, body, headers = {}) => fetch(at + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

/** A Stage router with a fake mpv, lib.beats faked, the toy pointed at the fake app. */
async function routerRig(t, { toy = {}, beatsMap = null, limits = {}, locked = () => false } = {}) {
  const fake = await startFakeLovense();
  t.after(() => fake.close());
  appSettings.set({ stage: { ...stageSettings.normalize({}), ...TOY_ON, toyPort: fake.port, ...toy } });
  const log = [];
  const beats = fakeBeats(beatsMap || { 7: { status: 'ready', list: Array.from({ length: 2000 }, (_, i) => 0.1 + i * 0.37) }, 8: { status: 'ready', list: STEADY } });
  const router = buildRouter({
    hostFactory: fakeHostFactory(log),
    find: async () => ({ found: true, path: 'C:\\mpv\\mpv.exe', version: 'v0.41.0', source: 'default' }),
    lib: { pathFor: (id) => ({ ok: true, path: `D:\\Media\\${id}.mp4` }), isLocked: locked, beats },
    env: { VAULT_STAGE_MUTE: '1', VAULT_STAGE_TEST_QUIET: '1' },
    toyLimits: { findGapMs: 100, newAddressGapMs: 300, windowMs: 60000, maxAddresses: 3, unreachableMs: 200, testGapMs: 200, testMs: 150, ...limits },
  });
  const app = express();
  app.use(express.json());
  app.use(router);
  const srv = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => new Promise((r) => { const tt = router._toy(); if (tt) tt.closing(); srv.close(() => r()); }));
  const at = `http://127.0.0.1:${srv.address().port}`;
  const ev = (msg) => log.host.opts.onEvent(msg, monotonicNow());
  const prop = (name, data) => ev({ event: 'property-change', name, data });
  return {
    fake, log, beats, router, at, ev, prop,
    hub: router._hub,
    async open() { const r = await post(at, '/api/stage/open', {}); assert.strictEqual(r.status, 200); },
    async play(id = 7, type = 'video', t0 = 1) {
      assert.strictEqual((await post(at, '/api/stage/cmd', { type: 'load', item: { key: `k${id}x${Math.random().toString(36).slice(2, 7)}`, id, media_type: type, filename: `${id}.mp4`, duration: 900 }, upcoming: [] })).status, 200);
      await wait(15);
      const e = router._engine()._state().cur.entry;
      ev({ event: 'start-file', playlist_entry_id: e });
      ev({ event: 'file-loaded' });
      prop('duration', 900);
      prop('pause', false);
      prop('seeking', true);
      ev({ event: 'playback-restart' });
      prop('seeking', false);
      prop('core-idle', false);
      await wait(5);
      prop('time-pos', t0 + 0.03);
      prop('audio-pts', t0);
    },
    /** Play on (after a pause, Hold, a cache wait): a fresh position. */
    resume(t0 = 5) { prop('pause', false); prop('audio-pts', t0); },
  };
}

/** Sending now; then `cause`: two Stops within a moment, and no level command after them for quietMs. */
async function routerStops(r, name, cause, quietMs = 400) {
  await wait(450);
  assert.ok(r.fake.levels().length > 0, `${name}: was following`);
  r.fake.clear();
  const t0 = monotonicNow();
  await cause();
  // Done: the request answered, or mpv's message handed in. A level sent
  // before then may still be landing for a few ms; none after that.
  const t1 = monotonicNow();
  await wait(quietMs);
  const stops = r.fake.stops();
  assert.ok(stops.length >= 2, `${name}: Stop twice (${stops.length})`);
  assert.ok(stops[0].at - t1 < 150, `${name}: at once (${Math.round(stops[0].at - t1)} ms after, ${Math.round(t1 - t0)} ms to cause)`);
  const lastStop = stops[stops.length - 1].at;
  assert.deepStrictEqual(r.fake.levels().filter(e => e.at > lastStop), [], `${name}: nothing after the Stop`);
  assert.deepStrictEqual(r.fake.levels().filter(e => e.at > t1 + 30), [], `${name}: no level after the cause`);
}

test('router + fake app: follows on Stage over real HTTP; Stop twice and silence on Hold, pause, Pause the toy, settings, file change, picture, privacy keeps going', { timeout: 60000 }, async (t) => {
  const r = await routerRig(t);
  await r.open();
  await r.play(7);
  await wait(600);
  const lv = r.fake.levels();
  assert.ok(lv.length >= 3, `${lv.length} levels in 600 ms`);
  for (const e of r.fake.functions()) {
    assert.strictEqual(e.path, '/command');
    if (e.body.action !== 'Stop') assert.strictEqual(e.body.timeSec, 2, 'the dead-man on every level');
    assert.strictEqual(e.body.toy, 'a1b2c3d4e5f6');
    assert.strictEqual(e.body.apiVer, 1);
    assert.match(e.body.action, /^(Vibrate:(1?\d|20)|Stop)$/);
  }
  for (let i = 1; i < lv.length; i++) assert.ok(lv[i].at - lv[i - 1].at >= 85, `${lv[i].at - lv[i - 1].at} ms`);
  const toyState = () => r.hub.state().toy;
  assert.deepStrictEqual(toyState(), { type: 'toy', state: 'following', name: 'Lush 3' });

  await routerStops(r, 'Hold', () => post(r.at, '/api/stage/cmd', { type: 'hold', on: true }));
  assert.strictEqual(toyState().state, 'ready');
  await post(r.at, '/api/stage/cmd', { type: 'hold', on: false });
  r.resume(6);
  await routerStops(r, 'pause', async () => { await post(r.at, '/api/stage/cmd', { type: 'pause' }); r.prop('pause', true); });
  await post(r.at, '/api/stage/cmd', { type: 'play' });
  r.resume(7);
  await routerStops(r, 'Pause the toy', () => post(r.at, '/api/stage/cmd', { type: 'toy', pause: true }));
  assert.strictEqual(toyState().state, 'paused');
  await post(r.at, '/api/stage/cmd', { type: 'toy', pause: false });
  await routerStops(r, 'settings (the strongest changed)', async () => {
    assert.strictEqual((await post(r.at, '/api/stage/settings', { toyMax: 12 })).status, 200);
    r.prop('pause', true);             // and then held still, so silence can be checked
  });
  r.resume(9);
  await routerStops(r, 'another file', async () => { await r.play(8); r.prop('pause', true); });
  r.resume(3);
  await routerStops(r, 'a picture', async () => {
    await post(r.at, '/api/stage/cmd', { type: 'load', item: { key: 'pic1', id: 99, media_type: 'image', filename: 'p.jpg' }, upcoming: [] });
  });
  // Privacy: the name only.
  await post(r.at, '/api/stage/cmd', { type: 'privacy', hideNames: true });
  assert.strictEqual(toyState().name, 'Toy');
  assert.ok(!JSON.stringify(r.hub.state()).includes(String(r.fake.port)), 'no port or address in the session');
  assert.ok(!JSON.stringify(r.hub.state()).includes('127.0.0.1'));
});

test('router + fake app: a quick seek and a Strength change while following: no Stop lands after the first new level', { timeout: 60000 }, async (t) => {
  const r = await routerRig(t);
  await r.open();
  await r.play(7);
  const check = async (name, flip) => {
    await wait(400);
    r.fake.clear();
    await flip();
    await wait(500);
    // From the Stop the flip caused (a level may still go out just before it).
    const all = r.fake.functions();
    const fns = all.slice(Math.max(0, all.findIndex(e => e.body.action === 'Stop')));
    const first = fns.findIndex(e => e.body.action !== 'Stop');
    assert.ok(first > 0 && fns[0].body.action === 'Stop', `${name}: ${fns.map(e => e.body.action).join(' ')}`);
    assert.deepStrictEqual(fns.slice(first).filter(e => e.body.action === 'Stop'), [], `${name}: no Stop after the first new level`);
  };
  await check('seek', async () => {
    r.ev({ event: 'seek' }); r.prop('seeking', true);
    await wait(25);
    r.ev({ event: 'playback-restart' }); r.prop('seeking', false);
    r.prop('audio-pts', 30);
  });
  await check('strength', async () => { assert.strictEqual((await post(r.at, '/api/stage/settings', { toyMin: 6, toyMax: 14 })).status, 200); r.prop('audio-pts', 31); });
});

test('router + fake app: lock, close, mpv crash and server shutdown each stop the toy (Stop twice)', { timeout: 60000 }, async (t) => {
  let locked = false;
  const r = await routerRig(t, { locked: () => locked });
  await r.open();
  await r.play(7);
  await routerStops(r, 'lock', async () => { locked = true; r.hub.lock(); });
  locked = false;
  r.hub.unlock();
  await wait(30);
  // Unlocked: back under Hold, nothing sent until Hold goes and it plays.
  assert.deepStrictEqual(r.fake.levels().filter(e => e.at > monotonicNow() - 25), []);
  await post(r.at, '/api/stage/cmd', { type: 'hold', on: false });
  await r.play(7);
  await routerStops(r, 'Close', () => post(r.at, '/api/stage/cmd', { type: 'close' }));
  assert.strictEqual(r.hub.state().toy, null, 'closed: the toy report is gone');

  await r.open();
  await r.play(7);
  await routerStops(r, 'mpv crashed', async () => { r.log.host.crash(); });

  await r.open();
  await r.play(7);
  await routerStops(r, 'server shutdown', async () => { const out = await r.router.shutdown({ waitMs: 200, stepMs: 20 }); assert.strictEqual(out.closed, true); });
});

test('router: dead-man and unreachable over real HTTP: a stalled app gets one command, then nothing but slow retries', { timeout: 60000 }, async (t) => {
  const r = await routerRig(t);
  await r.open();
  await r.play(7);
  await wait(400);
  r.fake.mode = 'stall';
  r.fake.clear();
  await wait(4500);
  const sent = r.fake.log.slice();
  const levels = sent.filter(e => e.body && e.body.command === 'Function' && e.body.action !== 'Stop');
  assert.ok(levels.length <= 1, `${levels.length} level commands to a stalled app`);
  assert.ok(sent.length <= 6, `${sent.length} requests in 4.5 s (one stalled command, two Stops, a retry or two)`);
  assert.strictEqual(r.hub.state().toy.state, 'unreachable');
  for (const e of r.fake.functions()) if (e.body.action !== 'Stop') assert.strictEqual(e.body.timeSec, 2);
  // Back: "try again" finds it, following resumes.
  r.fake.mode = 'ok';
  await post(r.at, '/api/stage/cmd', { type: 'toy', retry: true });
  await wait(600);
  assert.strictEqual(r.hub.state().toy.state, 'following');
});

test('routes: find is gone (404, nothing sent anywhere); the address limits still hold for the test buzz: a new address too soon is slowed', { timeout: 60000 }, async (t) => {
  const r = await routerRig(t, { limits: { newAddressGapMs: 800 } });
  const n = r.fake.log.length;
  // The address is typed only in the toy panel at the top right now: no route asks one from a page.
  for (const body of [{ address: '127.0.0.1', port: r.fake.port }, { address: '8.8.8.8' }, {}]) {
    const x = await post(r.at, '/api/stage/toy/find', body);
    assert.strictEqual(x.status, 404, JSON.stringify(body));
  }
  assert.strictEqual(r.fake.log.length, n, 'nothing sent');
  const code = fs.readFileSync(path.join(__dirname, '..', 'server', 'stage-routes.js'), 'utf8').replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, '');
  assert.ok(!/toy\/find/.test(code), 'no find route in the code');
  // The test buzz at the saved address: answered.
  assert.strictEqual((await post(r.at, '/api/stage/toy/test', {})).status, 200);
  // A new address saved, then tested at once: slowed (newAddressGapMs), nothing sent there.
  const other = await startFakeLovense();
  t.after(() => other.close());
  assert.strictEqual((await post(r.at, '/api/stage/settings', { toyPort: other.port })).status, 200);
  await wait(260);
  const soon = await post(r.at, '/api/stage/toy/test', {});
  assert.strictEqual(soon.status, 429);
  assert.strictEqual((await soon.json()).code, 'SLOW_DOWN');
  assert.strictEqual(other.getToys().length, 0, 'nothing sent to the new address');
  // After the gap: answered there.
  await wait(700);
  assert.strictEqual((await post(r.at, '/api/stage/toy/test', {})).status, 200);
  assert.strictEqual(other.getToys().length, 1);
});

test('routes: the address limits hold for every GetToys: saving new addresses with Stage open (as the toy link does), and the test buzz, cannot scan past them', { timeout: 60000 }, async (t) => {
  const r = await routerRig(t);
  const more = [];
  for (let i = 0; i < 4; i++) { const f = await startFakeLovense(); t.after(() => f.close()); more.push(f); }
  await r.open();
  await wait(400);
  assert.strictEqual(r.fake.getToys().length, 1, 'the saved address asked once');
  // Three new addresses saved at once (as a page script could): only the first is asked now.
  for (const f of more.slice(0, 3)) assert.strictEqual((await post(r.at, '/api/stage/settings', { toyPort: f.port })).status, 200);
  await wait(150);
  assert.deepStrictEqual(more.map(f => f.getToys().length), [1, 0, 0, 0], 'a new address too soon is not asked');
  assert.strictEqual(r.hub.state().toy.state, 'unreachable');
  // The driver asks again after its wait, once the gap has passed: the address now saved.
  await wait(3300);
  assert.deepStrictEqual(more.map(f => f.getToys().length), [1, 0, 1, 0]);
  // Three addresses in the window (rig cap): a fourth is refused, by the driver and the test buzz alike.
  assert.strictEqual((await post(r.at, '/api/stage/settings', { toyPort: more[3].port })).status, 200);
  await wait(400);
  const tb = await post(r.at, '/api/stage/toy/test', {});
  assert.strictEqual(tb.status, 429);
  assert.strictEqual((await tb.json()).code, 'SLOW_DOWN');
  await wait(150);
  assert.strictEqual(more[3].getToys().length, 0, 'nothing sent to the fourth');
});

test('routes: test buzz: a short, modest buzz then Stop twice; refused while following, without setup, while locked; one at a time', { timeout: 60000 }, async (t) => {
  let locked = false;
  const r = await routerRig(t, { toy: { toyMin: 2, toyMax: 20 }, locked: () => locked });
  const res = await post(r.at, '/api/stage/toy/test', {});
  assert.strictEqual(res.status, 200);
  const j = await res.json();
  assert.strictEqual(j.ok, true);
  assert.ok(Number.isInteger(j.rttMs));
  const fns = r.fake.functions();
  assert.strictEqual(fns.length, 3, 'one level, two Stops');
  assert.deepStrictEqual(fns[0].body, { command: 'Function', action: 'Vibrate:8', timeSec: 2, toy: 'a1b2c3d4e5f6', apiVer: 1 });
  assert.ok(fns[1].body.action === 'Stop' && fns[2].body.action === 'Stop');
  const len = fns[1].at - fns[0].at;
  assert.ok(len >= 120 && len < 1000, `well under a second (${Math.round(len)} ms)`);
  // Again at once: slowed.
  assert.strictEqual((await post(r.at, '/api/stage/toy/test', {})).status, 429);
  // Options are refused.
  await wait(250);
  assert.strictEqual((await post(r.at, '/api/stage/toy/test', { level: 20 })).status, 400);
  // Kept within the toy's strengths.
  appSettings.set({ stage: { ...appSettings.all().stage, toyMin: 0, toyMax: 5 } });
  r.fake.clear();
  await wait(250);
  await post(r.at, '/api/stage/toy/test', {});
  assert.strictEqual(r.fake.levels()[0].body.action, 'Vibrate:5');
  appSettings.set({ stage: { ...appSettings.all().stage, toyMin: 0, toyMax: 0 } });
  await wait(250);
  assert.strictEqual((await (await post(r.at, '/api/stage/toy/test', {})).json()).code, 'NO_STRENGTH');
  appSettings.set({ stage: { ...appSettings.all().stage, toyMax: 20, toyAddress: '' } });
  assert.strictEqual((await (await post(r.at, '/api/stage/toy/test', {})).json()).code, 'NOSETUP');
  appSettings.set({ stage: { ...appSettings.all().stage, toyAddress: '127.0.0.1' } });
  // Refused while a file is being followed.
  await r.open();
  await r.play(7);
  await wait(300);
  const busy = await post(r.at, '/api/stage/toy/test', {});
  assert.strictEqual(busy.status, 409);
  assert.strictEqual((await busy.json()).code, 'FOLLOWING');
  // Locked (the route's own check; the server's lock gate answers before it in the app).
  locked = true;
  assert.strictEqual((await post(r.at, '/api/stage/toy/test', {})).status, 423);
  locked = false;
});

test('the real app: the toy test route is behind the lock gate (423) and the cross-origin guard (403)', { timeout: 60000 }, async (t) => {
  const db = require('../lib/database');
  const vault = require('../lib/vault');
  const { app } = require('../server/index');
  db.init();
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => new Promise((r) => { vault._locked = false; server.close(() => { db.close(); r(); }); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  vault._locked = true;
  try {
    for (const p of ['/api/stage/toy/test', '/API/stage/toy/test/', '/%61pi/stage/toy/test', '/api/stage/settings']) {
      const r = await post(base, p, { toyAddress: '127.0.0.1' });
      assert.strictEqual(r.status, 423, p);
    }
  } finally { vault._locked = false; }
  assert.strictEqual((await post(base, '/api/stage/toy/test', {}, { Origin: 'http://evil.example' })).status, 403);
  // The toy link's save is the Stage settings save: the same cross-origin guard.
  assert.strictEqual((await post(base, '/api/stage/settings', { toyAddress: '127.0.0.1' }, { Origin: 'http://evil.example' })).status, 403);
  // Wired: lib/beats tells the Stage when a file's beats change.
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
  assert.match(src, /beatsService\.onChanged\(\(id\) => stageRouter\.beatsChanged\(id\)\);/);
  assert.ok(!/TODO\(stage beats/.test(src));
});

test.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });
