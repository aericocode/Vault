/**
 * The playback clock (lib/stage/clock.js), on its own: the event sequences
 * measured on real mpv 0.41 (Vault-scratch/beatbar-spike/REPORT.md, "Clock")
 * are replayed with a hand-moved time, against a true position the test
 * keeps. While the clock says valid, now() must be within a few ms of the
 * truth and never run backwards; it must be invalid exactly in the windows
 * the measurements say the position cannot be trusted.
 */

const test = require('node:test');
const assert = require('node:assert');
const { createClock, SPEED_SETTLE_MS, NO_AUDIO_MS, AUDIO_LOST_MS } = require('../lib/stage/clock');

/** A small seeded random source, so a failure can be run again. */
function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
}

/** A clock on a time the test moves, its transitions logged, and a true position. */
function rig({ seed = 1 } = {}) {
  let t = 5000;
  let id = 0;
  const q = new Map();
  const timers = {
    setTimeout: (fn, ms) => { const k = ++id; q.set(k, { fn, at: t + ms }); return k; },
    clearTimeout: (k) => { q.delete(k); },
  };
  const clock = createClock({ now: () => t, timers });
  const log = [];
  clock.onChange((ev) => log.push([ev.valid ? 'valid' : 'invalid', ev.reason, ev.at]));
  const truth = { p: 0, at: t, speed: 1, moving: false };
  const rand = rng(seed);
  const r = {
    clock, log, rand, errs: [], checks: 0,
    get t() { return t; },
    /** Move time on, firing the clock's timer when it is due. */
    go(ms) {
      const end = t + ms;
      for (;;) {
        let next = null;
        for (const [k, v] of q) if (v.at <= end && (!next || v.at < next[1].at)) next = [k, v];
        if (!next) break;
        q.delete(next[0]);
        t = next[1].at;
        next[1].fn();
      }
      t = end;
    },
    p: (name, v) => clock.property(name, v, t),
    e: (name) => clock.event(name, t),
    truth: () => (truth.moving ? truth.p + (t - truth.at) / 1000 * truth.speed : truth.p),
    /** The true position starts or stops moving (at a speed), or jumps. */
    move(on, speed = truth.speed) { truth.p = r.truth(); truth.at = t; truth.moving = on; truth.speed = speed; },
    jump(p) { truth.p = p; truth.at = t; },
    valid: () => clock.now().valid,
    /** now() against the truth: recorded while valid, never backwards while valid and playing. */
    check() {
      // A new valid stretch (after a seek, a new file) may start behind the last one.
      if (log.length !== r.seen) { r.seen = log.length; r.last = null; }
      const n = clock.now();
      if (!n.valid) { r.last = null; return n; }
      r.checks++;
      r.errs.push(Math.abs(n.t - r.truth()) * 1000);
      if (n.playing && r.last !== null && r.last !== undefined) assert.ok(n.t >= r.last, `backwards: ${n.t} after ${r.last}`);
      r.last = n.playing ? n.t : null;
      return n;
    },
    /**
     * Play for ms: position events every gap ms (random within), audio-pts at
     * the true position (within 0.3 ms), time-pos a video frame ahead (lead),
     * or the audio's when audio-only; now() checked twice between events.
     */
    play(ms, { gap = [16, 50], audio = true, video = true, lead = [0.02, 0.05], fps = 30 } = {}) {
      const end = t + ms;
      while (t < end) {
        const g = gap[0] + rand() * (gap[1] - gap[0]);
        const a = rand() * g;
        r.go(a); r.check();
        r.go(g - a); r.check();
        const tr = r.truth();
        if (video) r.p('time-pos', Math.floor((tr + lead[0] + rand() * (lead[1] - lead[0])) * fps) / fps);
        else r.p('time-pos', tr - rand() * 0.002);
        if (audio) r.p('audio-pts', tr - rand() * 0.0003);
        else r.p('audio-pts', null);
        r.check();
      }
    },
    stats() {
      const e = r.errs.slice().sort((x, y) => x - y);
      return { n: e.length, mean: e.reduce((s, x) => s + x, 0) / (e.length || 1), max: e.length ? e[e.length - 1] : 0 };
    },
  };
  return r;
}

/** mpv as Stage opens it: the values it reports when the properties are first observed. */
function opened(r) {
  r.p('pause', false); r.p('speed', 1); r.p('seeking', null); r.p('core-idle', true); r.p('paused-for-cache', null);
  r.p('audio-pts', null); r.p('time-pos', null); r.p('eof-reached', null);
}

/** A file starting, as measured: start-file, file-loaded 7 ms later, playback-restart, first positions 2 ms after. */
function startFile(r, { at = 0, duration = 60, audio = true, video = true } = {}) {
  r.e('start-file');
  r.go(7);
  r.e('file-loaded');
  r.p('duration', duration);
  r.p('seeking', true);
  r.go(20);
  r.e('playback-restart');
  r.p('seeking', false);
  r.p('core-idle', false);
  r.jump(at);
  r.move(true, 1);
  r.go(2);
  r.p('time-pos', video ? at + 1 / 30 : at);
  r.p('audio-pts', audio ? r.truth() : null);
}

const within = (r, ms) => {
  const st = r.stats();
  assert.ok(st.n > 20, `checked ${st.n} times`);
  assert.ok(st.max <= ms, `max error ${st.max.toFixed(2)} ms (mean ${st.mean.toFixed(2)})`);
  return st;
};

test('clock: nothing playing is never valid; a file is valid at its first position after playback-restart', () => {
  const r = rig();
  assert.deepStrictEqual(r.clock.now(), { t: null, valid: false, playing: false, speed: 1, source: null, reason: 'no file', age: null });
  opened(r);
  r.e('start-file');
  assert.strictEqual(r.valid(), false);
  r.go(7); r.e('file-loaded'); r.p('duration', 60); r.p('seeking', true);
  r.go(20);
  r.p('time-pos', 0);                    // before the restart: not trusted
  assert.strictEqual(r.valid(), false);
  r.e('playback-restart'); r.p('seeking', false); r.p('core-idle', false);
  assert.strictEqual(r.valid(), false, 'restart alone is not enough: a fresh position first');
  r.jump(0); r.move(true);
  r.go(2);
  r.p('time-pos', 0.0333);
  assert.strictEqual(r.valid(), false, 'a file with sound waits for its audio-pts (time-pos leads the sound)');
  r.p('audio-pts', r.truth());
  assert.strictEqual(r.valid(), true);
  assert.strictEqual(r.clock.now().source, 'audio');
  // Invalid from the start (no transition to report), then one: valid.
  assert.deepStrictEqual(r.log.map(l => l.slice(0, 2)), [['valid', 'position']]);
});

test('clock: steady video (events 16 to 50 ms apart, time-pos 20 to 50 ms ahead of the sound): within a few ms of the sound, never backwards', () => {
  const r = rig({ seed: 7 });
  opened(r);
  startFile(r, { at: 10, duration: 120 });
  r.play(20000);
  const st = within(r, 3);
  assert.ok(st.mean < 1, `mean ${st.mean}`);
  assert.strictEqual(r.clock.now().source, 'audio');
});

test('clock: steady audio-only (events 50 to 100 ms apart): within a few ms', () => {
  const r = rig({ seed: 11 });
  opened(r);
  startFile(r, { at: 0, duration: 300, video: false });
  r.play(20000, { gap: [50, 100], video: false });
  within(r, 3);
});

test('clock: pause is invalid at once and shows the frame on screen; unpause is valid at the first new position (not the stale ones before it)', () => {
  const r = rig({ seed: 3 });
  opened(r);
  startFile(r, { at: 27 });
  r.play(400);
  assert.strictEqual(r.valid(), true);
  // As measured: positions, then pause=true and core-idle=true together, then one more (stale) audio-pts.
  r.move(false);
  r.go(0.3);
  r.p('time-pos', 27.4);
  r.go(0.1);
  r.p('pause', true); r.p('core-idle', true);
  assert.strictEqual(r.valid(), false);
  r.p('audio-pts', r.truth() - 0.013);
  let n = r.clock.now();
  assert.deepStrictEqual([n.valid, n.playing, n.t, n.reason], [false, false, 27.4, 'pause']);
  r.go(3000);
  assert.strictEqual(r.clock.now().t, 27.4, 'paused: the frame, not running on');
  // Unpause: the old values come again just before pause=false; the first real position 46 ms later.
  r.p('time-pos', 27.4333); r.p('audio-pts', r.truth());
  r.p('pause', false); r.p('core-idle', false);
  r.move(true);
  assert.strictEqual(r.valid(), false, 'not before a fresh position');
  r.go(46);
  assert.strictEqual(r.valid(), false);
  r.p('time-pos', 27.4667); r.p('audio-pts', r.truth());
  assert.strictEqual(r.valid(), true);
  r.errs = [];
  r.play(3000);
  within(r, 3);
  assert.deepStrictEqual(r.log.slice(-3).map(l => l.slice(0, 2)), [['valid', 'position'], ['invalid', 'pause'], ['valid', 'position']]);
});

test('clock: a seek whose first time-pos is the REQUESTED target is invalid until mpv plays from where it really landed', () => {
  const r = rig({ seed: 5 });
  opened(r);
  startFile(r, { at: 28 });
  r.play(400);
  assert.strictEqual(r.valid(), true);
  r.log.length = 0;
  // seek relative +10 (measured): reported 38.43, resumed at 40.03.
  r.go(2.8);
  r.e('seek');
  const seekAt = r.t;
  r.p('time-pos', 38.4333);
  r.p('audio-pts', null);
  r.p('seeking', true); r.p('core-idle', true);
  r.move(false);
  for (let i = 0; i < 6; i++) { r.go(5); assert.strictEqual(r.valid(), false, 'during the seek'); }
  assert.strictEqual(r.clock.now().t, 38.4333, 'shown: the target asked for (invalid)');
  r.go(2);
  r.e('playback-restart'); r.p('seeking', false); r.p('core-idle', false);
  r.jump(40.0019); r.move(true);
  assert.strictEqual(r.valid(), false, 'restart: not until a fresh position');
  r.go(1.9);
  r.p('time-pos', 40.0333); r.p('audio-pts', r.truth());
  assert.strictEqual(r.valid(), true);
  const n = r.check();
  assert.ok(Math.abs(n.t - 40.0038) < 0.002, `landed at ${n.t}, not the target asked for`);
  assert.ok(r.t - seekAt > 30 && r.t - seekAt < 40);
  assert.deepStrictEqual(r.log.map(l => l.slice(0, 2)), [['invalid', 'seek'], ['valid', 'position']]);
  r.errs = [];
  r.play(2000);
  within(r, 3);
});

test('clock: an A-B loop wrap (seek, seeking, playback-restart 70 ms later) is invalid across the wrap and valid from the loop start', () => {
  const r = rig({ seed: 9 });
  opened(r);
  startFile(r, { at: 20 });
  r.play(1500);
  assert.ok(r.truth() > 21.4);
  r.log.length = 0;
  r.e('seek'); r.p('seeking', true); r.p('core-idle', true);
  r.move(false);
  r.go(35); assert.strictEqual(r.valid(), false);
  r.go(35);
  r.e('playback-restart'); r.p('seeking', false); r.p('core-idle', false);
  r.jump(20); r.move(true);
  r.go(2.5);
  r.p('time-pos', 20.0333); r.p('audio-pts', r.truth());
  assert.strictEqual(r.valid(), true);
  const n = r.check();
  assert.ok(n.t < 20.01, 'back at the loop start: a new valid stretch may start behind the last one');
  r.errs = [];
  r.play(1000);
  within(r, 3);
  assert.deepStrictEqual(r.log.map(l => l.slice(0, 2)), [['invalid', 'seek'], ['valid', 'position']]);
});

/**
 * Replay audio-pts measured on real mpv 0.41 after a speed change (ms after
 * the change, value). Returns when the clock became valid (ms after the change).
 */
function replaySpeed(r, speed, seq, { checkLine } = {}) {
  const t0 = r.t;
  r.p('speed', speed);
  let validAt = null;
  for (const [dt, v] of seq) {
    r.go(dt - (r.t - t0));
    assert.strictEqual(r.valid(), validAt !== null, `at ${dt} ms`);
    r.p('audio-pts', v);
    if (validAt === null && r.valid()) {
      validAt = dt;
      if (checkLine) assert.ok(Math.abs(r.clock.now().t - checkLine(dt)) < 0.002, `at ${dt}: ${r.clock.now().t} vs ${checkLine(dt)}`);
    }
  }
  return validAt;
}

test('clock: speed changes as measured on real mpv: invalid until two pairs of positions in a row agree with the new speed, a catch-up burst starts the count again', () => {
  const r = rig({ seed: 13 });
  opened(r);
  startFile(r, { at: 29 });
  r.play(300);
  r.log.length = 0;
  // 1x -> 2x: no position for 170 ms, then positions at 2x (out-run4).
  const at2 = replaySpeed(r, 2, [[169.8, 29.476725], [203.7, 29.544479], [215.3, 29.56779], [230.7, 29.598383], [247.9, 29.633012]],
    { checkLine: (dt) => 29.56779 + (dt - 215.3) / 1000 * 2 });
  assert.strictEqual(at2, 215.3, 'two agreeing pairs: before the 250 ms limit');
  assert.deepStrictEqual(r.log.map(l => l.slice(0, 2)), [['invalid', 'speed'], ['valid', 'position']]);
  // 2x -> 1x: two agreeing positions at 17 and 33 ms, then mpv catches up 24 ms in a burst at 34 ms;
  // trusting the first pair would have been 24 ms off (seen once at 18.8 ms on real mpv). Valid only once steady.
  r.go(300);
  r.p('audio-pts', 34.164993);
  r.go(0.5);
  const at1 = replaySpeed(r, 1, [[16.8, 34.569829], [32.8, 34.58579], [33.0, 34.585938], [33.3, 34.586224], [33.4, 34.586464],
    [34.1, 34.610478], [34.2, 34.610533], [35.1, 34.611499], [75.5, 34.651783], [107.1, 34.683465], [133.1, 34.709469]],
  { checkLine: (dt) => 34.651783 + (dt - 75.5) / 1000 });
  assert.strictEqual(at1, 107.1);
  // 2x -> 0.5x (the spike): audio-pts jumps 0.45 s ahead of the frames at once; the sound is the truth.
  r.p('speed', 2);
  r.go(SPEED_SETTLE_MS + 1);
  r.p('audio-pts', 33.3728);
  assert.strictEqual(r.valid(), true);
  r.go(0.7);
  const line = (dt) => 33.3889 + (dt - 33.9) / 1000 * 0.5;
  const at05 = replaySpeed(r, 0.5, [[14.7, 33.3793], [33.9, 33.3889], [35.6, 33.3897], [68.9, line(68.9)], [102.2, line(102.2)]], { checkLine: line });
  assert.strictEqual(at05, 68.9);
  // From here on, at 0.5x, within a few ms.
  r.jump(line(102.2)); r.move(true, 0.5);
  r.errs = [];
  r.play(2000);
  within(r, 3);
});

test('clock: a speed change whose positions never agree is trusted at 250 ms (with a fresh position), never stays invalid', () => {
  const r = rig({ seed: 17 });
  opened(r);
  startFile(r, { at: 5 });
  r.play(300);
  r.p('speed', 1.5); r.move(true, 1.5);
  r.go(100); r.p('audio-pts', r.truth() + 0.2);
  r.go(40); r.p('audio-pts', r.truth() - 0.1);           // disagree
  assert.strictEqual(r.valid(), false);
  r.go(SPEED_SETTLE_MS - 140);
  assert.strictEqual(r.valid(), true, 'the 250 ms limit');
  assert.strictEqual(r.log.at(-1)[1], 'speed settled');
  // A change with no position at all by then waits for one.
  r.p('speed', 1); r.move(true, 1);
  r.go(SPEED_SETTLE_MS + 10);
  assert.strictEqual(r.valid(), false, 'no position since the change');
  r.p('audio-pts', r.truth());
  assert.strictEqual(r.valid(), true);
});

test('clock: next file (end-file and start-file in the same ms) is invalid until the new file plays', () => {
  const r = rig({ seed: 19 });
  opened(r);
  startFile(r, { at: 57, duration: 60 });
  r.play(500);
  r.log.length = 0;
  r.move(false);
  r.p('core-idle', true);
  r.p('eof-reached', null);
  r.e('end-file'); r.e('start-file');
  r.p('seeking', null); r.p('paused-for-cache', null);
  assert.strictEqual(r.clock.now().t, null, 'no position from the old file');
  r.go(6.7);
  r.e('file-loaded'); r.p('duration', 45); r.p('seeking', true);
  r.e('playback-restart'); r.p('seeking', false); r.p('core-idle', false);
  r.jump(0); r.move(true);
  r.go(2); r.p('time-pos', 0.0333); r.p('audio-pts', r.truth());
  assert.strictEqual(r.valid(), true);
  r.errs = [];
  r.play(1000);
  within(r, 3);
  assert.deepStrictEqual(r.log.map(l => l.slice(0, 2)), [['invalid', 'idle'], ['valid', 'position']]);
});

test('clock: the last file with keep-open: invalid at eof (no end-file comes), never past the duration', () => {
  const r = rig({ seed: 23 });
  opened(r);
  startFile(r, { at: 59.5, duration: 60.0107 });
  r.play(400);
  assert.strictEqual(r.valid(), true);
  // Positions stop near the end; the estimate runs on but stops at the duration.
  r.go(2000);
  assert.strictEqual(r.clock.now().t, 60.0107, 'clamped to the duration');
  r.p('core-idle', true); r.p('eof-reached', true); r.p('audio-pts', null);
  r.move(false);
  assert.deepStrictEqual([r.valid(), r.clock.now().reason], [false, 'eof']);
  r.go(400);
  r.p('pause', true); r.p('time-pos', 60.0107);
  assert.strictEqual(r.valid(), false);
  r.go(5000);
  assert.strictEqual(r.valid(), false);
  assert.strictEqual(r.clock.now().t, 60.0107);
});

test('clock: a file with no sound runs from time-pos once no audio-pts came for a moment', () => {
  const r = rig({ seed: 29 });
  opened(r);
  startFile(r, { at: 0, audio: false, video: false });
  assert.strictEqual(r.valid(), false);
  // Exact time-pos here (no lead): the test is that it is used at all.
  r.play(NO_AUDIO_MS + 100, { audio: false, video: false });
  assert.strictEqual(r.valid(), true);
  assert.strictEqual(r.clock.now().source, 'video');
  r.errs = [];
  r.play(5000, { audio: false, video: false });
  within(r, 3);
  // A seek in it: the same rules, and time-pos at once after it (no second wait).
  r.e('seek'); r.p('time-pos', 3); r.p('seeking', true); r.p('core-idle', true);
  r.move(false);
  r.go(30);
  r.e('playback-restart'); r.p('seeking', false); r.p('core-idle', false);
  r.jump(3); r.move(true);
  r.go(2);
  r.p('time-pos', r.truth());
  assert.strictEqual(r.valid(), true);
});

test('clock: audio-pts going null while playing is invalid; sound back is valid; sound gone for good falls back to time-pos', () => {
  const r = rig({ seed: 31 });
  opened(r);
  startFile(r, { at: 10 });
  r.play(300);
  r.p('audio-pts', null);
  assert.deepStrictEqual([r.valid(), r.clock.now().reason], [false, 'audio']);
  r.go(30); r.p('audio-pts', r.truth());
  assert.strictEqual(r.valid(), true);
  // The sound track switched off: only time-pos from here.
  r.p('audio-pts', null);
  assert.strictEqual(r.valid(), false);
  r.play(AUDIO_LOST_MS - 60, { audio: false, video: false });
  assert.strictEqual(r.valid(), false, 'not yet');
  r.play(200, { audio: false, video: false });
  assert.strictEqual(r.valid(), true);
  assert.strictEqual(r.clock.now().source, 'video');
});

test('clock: an mpv that refused audio-pts runs from time-pos at once; one that refused all five still works from time-pos and events', () => {
  const r = rig({ seed: 37 });
  r.clock.unavailable(['audio-pts']);
  r.p('pause', false); r.p('time-pos', null);
  r.e('start-file'); r.go(7); r.e('file-loaded'); r.p('duration', 60);
  r.go(20); r.e('playback-restart');
  r.jump(0); r.move(true);
  r.go(2); r.p('time-pos', r.truth());
  assert.strictEqual(r.valid(), true, 'no wait for a sound clock that will never come');
  r.play(3000, { audio: false, video: false });
  within(r, 3);
  // All five refused: no seeking, core-idle, paused-for-cache or speed at all. Seek and pause still work.
  const q = rig({ seed: 41 });
  q.clock.unavailable(['audio-pts', 'speed', 'seeking', 'core-idle', 'paused-for-cache']);
  q.p('pause', false);
  q.e('start-file'); q.go(7); q.e('file-loaded'); q.go(20); q.e('playback-restart');
  q.jump(0); q.move(true);
  q.go(30); q.p('time-pos', q.truth());
  assert.strictEqual(q.valid(), true);
  q.e('seek'); assert.strictEqual(q.valid(), false);
  q.go(30); q.e('playback-restart'); q.jump(10);
  q.go(2); q.p('time-pos', q.truth());
  assert.strictEqual(q.valid(), true);
  q.p('pause', true); assert.strictEqual(q.valid(), false);
  q.p('pause', false); q.go(40); q.p('time-pos', 10.08);
  assert.strictEqual(q.valid(), true);
  assert.strictEqual(q.clock.now().speed, 1);
  // Not told audio-pts was refused (it simply never comes): valid from time-pos after the short wait.
  const w = rig({ seed: 43 });
  w.e('start-file'); w.go(7); w.e('file-loaded'); w.go(20); w.e('playback-restart');
  w.jump(0); w.move(true);
  w.play(NO_AUDIO_MS + 60, { audio: false, video: false, gap: [30, 40] });
  assert.strictEqual(w.valid(), true);
});

test('clock: waiting for the cache and mpv idle while not paused are invalid; the stall is not counted as playing time', () => {
  const r = rig({ seed: 47 });
  opened(r);
  startFile(r, { at: 100, duration: 600 });
  r.play(300);
  r.p('paused-for-cache', true); r.p('core-idle', true); r.move(false);
  assert.deepStrictEqual([r.valid(), r.clock.now().reason], [false, 'cache']);
  r.go(2000);
  r.p('paused-for-cache', false); r.p('core-idle', false); r.move(true);
  assert.strictEqual(r.valid(), false, 'a fresh position first');
  r.go(30); r.p('audio-pts', r.truth());
  assert.strictEqual(r.valid(), true);
  r.errs = [];
  r.play(500);
  within(r, 3);
  // core-idle alone, while not paused (mpv starved): invalid.
  r.p('core-idle', true); r.move(false);
  assert.deepStrictEqual([r.valid(), r.clock.now().reason], [false, 'idle']);
  r.go(500);
  r.p('core-idle', false); r.move(true);
  r.go(20); r.p('audio-pts', r.truth());
  assert.strictEqual(r.valid(), true);
  r.errs = [];
  r.play(300);
  within(r, 3);
});

test('clock: a small backwards correction is held (never backwards); a big one without a seek is a jump (invalid until the next position)', () => {
  const r = rig({ seed: 53 });
  opened(r);
  startFile(r, { at: 10 });
  r.play(300);
  r.go(10);
  const a = r.clock.now().t;
  r.p('audio-pts', r.truth() - 0.008);   // 8 ms behind the estimate
  const b = r.clock.now().t;
  assert.ok(b >= a, `${b} >= ${a}`);
  assert.strictEqual(r.valid(), true);
  r.go(5);
  assert.ok(r.clock.now().t >= b);
  r.go(20);
  r.jump(r.truth() - 1);
  r.p('audio-pts', r.truth());
  assert.deepStrictEqual([r.valid(), r.clock.now().reason], [false, 'waiting']);
  assert.strictEqual(r.log.at(-1)[1], 'jump');
  r.go(30); r.p('audio-pts', r.truth());
  assert.strictEqual(r.valid(), true);
  assert.ok(Math.abs(r.clock.now().t - r.truth()) < 0.002);
});

test('clock: Hold, lock, closing and mpv gone are invalid; reset() starts over', () => {
  const r = rig({ seed: 59 });
  opened(r);
  startFile(r, { at: 1 });
  r.play(300);
  r.clock.suspend('hold', true);
  assert.deepStrictEqual([r.valid(), r.clock.now().reason], [false, 'hold']);
  r.play(100);                                         // positions still coming: Hold wins
  assert.strictEqual(r.valid(), false);
  r.clock.suspend('hold', false);
  assert.strictEqual(r.valid(), false, 'a fresh position after Hold');
  r.play(60);
  assert.strictEqual(r.valid(), true);
  r.clock.suspend('lock', true);
  assert.strictEqual(r.clock.now().reason, 'locked');
  r.clock.suspend('lock', false);
  r.play(60);
  assert.strictEqual(r.valid(), true);
  r.clock.suspend('closing', true);
  assert.deepStrictEqual([r.valid(), r.clock.now().reason], [false, 'closing']);
  r.clock.lost();
  assert.deepStrictEqual(r.clock.now(), { t: null, valid: false, playing: false, speed: 1, source: null, reason: 'mpv gone', age: null });
  // Anything after mpv is gone changes nothing until reset().
  r.e('start-file'); r.e('playback-restart'); r.p('audio-pts', 5);
  assert.deepStrictEqual([r.valid(), r.clock.now().reason], [false, 'mpv gone']);
  assert.strictEqual(r.log.at(-1)[1], 'closing', 'already invalid: gone is no new transition');
  r.clock.reset();
  assert.deepStrictEqual(r.clock.state().suspended, []);
  assert.strictEqual(r.clock.state().gone, false);
  opened(r);
  startFile(r, { at: 0 });
  assert.strictEqual(r.valid(), true, 'a new mpv plays as from the start');
});

test('clock: the speed timer is the only timer, and a file change stops it', () => {
  const r = rig();
  opened(r);
  startFile(r, { at: 0 });
  r.p('speed', 2);
  r.e('end-file');
  r.go(SPEED_SETTLE_MS + 5);
  assert.strictEqual(r.log.filter(l => l[1] === 'speed settled').length, 0);
  assert.strictEqual(r.clock.state().settling, false);
});

/* ── In the engine, with a fake mpv ─────────────────────────────────── */

const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createEngine } = require('../lib/stage/engine');
const { createMpvHost, OBSERVED_CLOCK } = require('../lib/stage/mpv-host');

function fakeMpv(extra = {}) {
  let entry = 0;
  const m = {
    log: [], playlist: [], props: {}, aliveFlag: true,
    alive: () => m.aliveFlag,
    async set(name, value) { m.log.push(['set', name, value]); m.props[name] = value; return null; },
    async get(name) { return m.props[name]; },
    async command(cmd) {
      m.log.push(Array.isArray(cmd) ? cmd : ['named', cmd.name, cmd.id]);
      if (Array.isArray(cmd) && cmd[0] === 'get_property' && cmd[1] === 'playlist') return m.playlist.map(e => ({ id: e.id, filename: e.file }));
      if (Array.isArray(cmd) && cmd[0] === 'stop') m.playlist = [];
      return null;
    },
    async loadfile(file, mode, opts) {
      entry += 1;
      if (mode === 'replace') m.playlist = [];
      m.playlist.push({ id: entry, file, opts });
      m.log.push(['loadfile', file, mode, opts]);
      return { playlist_entry_id: entry };
    },
    ...extra,
  };
  return m;
}

/** An engine whose clock runs on a time the test moves (ct); the engine's own timers never fire. */
function engineRig({ mpvExtra = {}, session = { volume: 1 } } = {}) {
  let ct = 1000;
  const mpv = fakeMpv(mpvExtra);
  const reports = [];
  const clock = createClock({ now: () => ct, timers: { setTimeout: () => 0, clearTimeout: () => {} } });
  const engine = createEngine({
    mpv, report: (r) => reports.push(r), now: () => 1e6,
    timers: { setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {} },
    settings: () => ({ showName: false }), readFile: async () => Buffer.alloc(0), clock,
    lib: { pathFor: (id) => ({ ok: true, path: `D:\\m\\${id}.mp4` }), recordView: () => {}, savePosition: () => {}, mergeHeatmap: () => {}, touch: () => {}, isLocked: () => false },
  });
  engine.started(session);
  const settle = () => new Promise(r => setImmediate(r));
  return {
    mpv, reports, engine, settle,
    go: (ms) => { ct += ms; },
    get ct() { return ct; },
    // Arrival stamped by the caller (as mpv-host.js does) or left to the engine.
    ev: (e, at) => engine.onEvent(e, at),
    prop: (name, data, at) => engine.onEvent({ event: 'property-change', name, data }, at),
  };
}

const item = (key, id) => ({ key, id, media_type: 'video', filename: `${key}.mp4`, duration: 60, startAt: 0, via: 'list', index: id });

/** Load a file and play it to a valid clock at position `at0`. */
async function playing(e, at0 = 0) {
  e.engine.command({ type: 'load', item: item('a', 1), upcoming: [], repeat: 'off' });
  await e.settle(); await e.settle();
  e.ev({ event: 'start-file', playlist_entry_id: 1 });
  e.ev({ event: 'file-loaded' });
  e.prop('duration', 60);
  e.prop('pause', false);
  e.prop('seeking', true);
  e.go(20);
  e.ev({ event: 'playback-restart' });
  e.prop('seeking', false);
  e.prop('core-idle', false);
  e.go(2);
  e.prop('time-pos', at0 + 0.03);
  e.prop('audio-pts', at0);
}

test('engine: exposes the clock (engine.clock), feeds it mpv’s events with their arrival time, and shows it in _state()', async () => {
  const e = engineRig();
  assert.strictEqual(typeof e.engine.clock.now, 'function');
  assert.strictEqual(typeof e.engine.clock.onChange, 'function');
  const seen = [];
  e.engine.clock.onChange((x) => seen.push([x.valid, x.reason]));
  await playing(e, 12);
  assert.strictEqual(e.engine.clock.now().valid, true);
  // The arrival time given wins over the time the engine handles it.
  e.go(100);
  e.prop('audio-pts', 12.1, e.ct - 40);          // arrived 40 ms ago
  const n = e.engine.clock.now();
  assert.ok(Math.abs(n.t - 12.14) < 1e-9, `${n.t}`);
  // Not given: stamped as the engine gets it.
  e.prop('audio-pts', 12.2);
  assert.ok(Math.abs(e.engine.clock.now().t - 12.2) < 1e-9);
  const st = e.engine._state().clock;
  assert.strictEqual(st.valid, true);
  assert.strictEqual(st.source, 'audio');
  assert.strictEqual(st.hasAudio, true);
  // Seek and playback-restart reach the clock, and nothing else.
  const before = JSON.stringify([e.mpv.log, e.reports, e.engine._state().mp]);
  e.ev({ event: 'seek' });
  assert.deepStrictEqual([e.engine.clock.now().valid, e.engine._state().clock.reason], [false, 'seek']);
  e.go(30);
  e.ev({ event: 'playback-restart' });
  assert.strictEqual(JSON.stringify([e.mpv.log, e.reports, e.engine._state().mp]), before, 'the engine itself did nothing with them');
  e.go(2);
  e.prop('audio-pts', 30);
  assert.strictEqual(e.engine.clock.now().valid, true);
  assert.deepStrictEqual(seen, [[true, 'position'], [false, 'seek'], [true, 'position']]);
});

test('engine: the clock’s properties change nothing the engine did (mp, status, commands)', async () => {
  const a = engineRig();
  const b = engineRig();
  for (const e of [a, b]) await playing(e, 5);
  for (let i = 0; i < 5; i++) await a.settle();   // the async track reads of both done first
  // b also gets the clock-only properties and events; a does not.
  for (const e of [a, b]) {
    e.prop('time-pos', 5.5);
    if (e === b) { e.prop('speed', 2); e.prop('paused-for-cache', true); e.prop('paused-for-cache', false); e.prop('core-idle', true); e.ev({ event: 'seek' }); e.prop('seeking', true); e.ev({ event: 'playback-restart' }); e.prop('audio-pts', 7); }
    e.engine.sendStatus(true);
  }
  assert.deepStrictEqual(b.mpv.log, a.mpv.log);
  assert.deepStrictEqual(b.reports, a.reports);
  assert.deepStrictEqual(b.engine._state().mp, a.engine._state().mp);
  assert.deepStrictEqual(b.engine.position(), a.engine.position());
});

test('engine: Hold, lock, closing and mpv exit make the clock invalid; Hold off is valid again at the next position', async () => {
  const e = engineRig();
  await playing(e, 3);
  e.engine.command({ type: 'hold', on: true });
  assert.deepStrictEqual([e.engine.clock.now().valid, e.engine.clock.now().reason], [false, 'hold']);
  e.prop('pause', true);
  e.engine.command({ type: 'hold', on: false });
  e.prop('pause', false);
  assert.strictEqual(e.engine.clock.now().valid, false);
  e.go(40); e.prop('audio-pts', 3.5);
  assert.strictEqual(e.engine.clock.now().valid, true);
  e.engine.lock();
  assert.strictEqual(e.engine.clock.now().reason, 'locked');
  e.engine.unlock({});
  assert.strictEqual(e.engine.clock.now().reason, 'hold', 'unlocked under Hold');
  e.engine.closingNow();
  assert.strictEqual(e.engine._state().clock.suspended.includes('closing'), true);
  e.engine.stopped();
  assert.deepStrictEqual([e.engine.clock.now().valid, e.engine.clock.now().reason], [false, 'mpv gone']);
  // A session that opens under Hold starts with the clock held.
  const h = engineRig({ session: { volume: 1, hold: true } });
  assert.deepStrictEqual(h.engine._state().clock.suspended, ['hold']);
});

test('engine: properties the host says mpv refused reach the clock (audio-pts refused: time-pos at once)', async () => {
  const e = engineRig({ mpvExtra: { unobserved: ['audio-pts'] } });
  assert.deepStrictEqual(e.engine._state().clock.missing, ['audio-pts']);
  e.engine.command({ type: 'load', item: item('a', 1), upcoming: [], repeat: 'off' });
  await e.settle(); await e.settle();
  e.ev({ event: 'start-file', playlist_entry_id: 1 });
  e.ev({ event: 'file-loaded' });
  e.go(20);
  e.ev({ event: 'playback-restart' });
  e.go(2);
  e.prop('time-pos', 0.03);
  assert.deepStrictEqual([e.engine.clock.now().valid, e.engine.clock.now().source], [true, 'video']);
});

test('engine: with no clock given it makes its own on a monotonic time', () => {
  const engine = createEngine({ mpv: fakeMpv(), lib: { isLocked: () => false } });
  const c = engine.clock;
  assert.strictEqual(typeof c.timeNow(), 'number');
  const a = c.timeNow();
  assert.ok(c.timeNow() >= a);
  engine.onEvent({ event: 'start-file', playlist_entry_id: 1 });
  assert.strictEqual(engine._state().clock.active, true);
});

/* ── The host: arrival times ──────────────────────────────────────────── */

const pipeFor = () => (process.platform === 'win32'
  ? `\\\\.\\pipe\\vault-clock-test-${process.pid}-${Math.random().toString(16).slice(2)}`
  : path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vck-')), 's.sock'));

test('host: every message comes with its arrival time; lines from one chunk share it, a later chunk is later', { timeout: 20000 }, async (t) => {
  const keep = setInterval(() => {}, 3600000);
  t.after(() => clearInterval(keep));
  const p = pipeFor();
  const socks = new Set();
  const cmds = [];
  const server = net.createServer((sock) => {
    socks.add(sock);
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) !== -1) {
        const msg = JSON.parse(buf.slice(0, i));
        buf = buf.slice(i + 1);
        cmds.push(msg.command);
        const c = msg.command;
        const ans = c[0] === 'get_property' && c[1] === 'pid' ? { error: 'success', data: 7101 }
          : c[0] === 'get_property' ? { error: 'property unavailable' }
            : c[0] === 'observe_property' && c[2] === 'core-idle' ? { error: 'property not found' } : { error: 'success', data: null };
        sock.write(`${JSON.stringify({ request_id: msg.request_id, ...ans })}\n`);
      }
    });
  });
  await new Promise((r) => server.listen(p, r));
  t.after(() => new Promise((r) => { for (const s of socks) s.destroy(); server.close(() => r()); }));
  const child = new EventEmitter();
  child.exitCode = null; child.signalCode = null; child.pid = 7101;
  child.kill = () => { if (child.exitCode !== null) return; child.exitCode = 0; child.emit('exit', 0); };
  const got = [];
  const host = createMpvHost({ platform: 'win32', spawnFn: () => child, makeIpc: () => ({ path: p, cleanup: () => {} }), watch: () => null, onEvent: (msg, at) => got.push([msg, at]) });
  t.after(() => host.kill());
  assert.deepStrictEqual(await host.start('mpv', () => []), { ok: true });
  assert.ok(OBSERVED_CLOCK.every(n => cmds.some(c => c[0] === 'observe_property' && c[2] === n)));
  assert.deepStrictEqual(host.unobserved, ['core-idle'], 'a refused one is listed, Stage opened all the same');
  const sock = [...socks][0];
  const line = (o) => `${JSON.stringify(o)}\n`;
  sock.write(line({ event: 'seek' }) + line({ event: 'property-change', id: 1, name: 'time-pos', data: 3 }) + line({ event: 'playback-restart' }));
  await new Promise(r => setTimeout(r, 60));
  sock.write(line({ event: 'property-change', id: 10, name: 'audio-pts', data: 3.01 }));
  await new Promise(r => setTimeout(r, 60));
  assert.deepStrictEqual(got.map(([m]) => m.event), ['seek', 'property-change', 'playback-restart', 'property-change']);
  for (const [, at] of got) assert.ok(Number.isFinite(at));
  assert.strictEqual(got[0][1], got[1][1]);
  assert.strictEqual(got[1][1], got[2][1]);
  assert.ok(got[3][1] - got[2][1] >= 30, `${got[3][1] - got[2][1]} ms later`);
  // The same clock the playback clock reads by default.
  const { monotonicNow } = require('../lib/stage/clock');
  assert.ok(Math.abs(monotonicNow() - got[3][1]) < 5000);
});

test('clock: age is how old the position the estimate runs from is; it grows while mpv says nothing, a new position resets it, valid is unchanged by it', () => {
  const r = rig();
  opened(r);
  assert.strictEqual(r.clock.now().age, null, 'no file: no age');
  startFile(r, { at: 3 });
  assert.strictEqual(r.valid(), true);
  assert.ok(r.clock.now().age >= 0 && r.clock.now().age < 1);
  r.play(1000);
  assert.ok(r.clock.now().age <= 50, `fresh while positions come (${r.clock.now().age})`);
  // mpv frozen, pipe open: no events at all.
  const before = r.log.length;
  r.go(2500);
  const n = r.clock.now();
  assert.ok(n.age >= 2500 && n.age < 2560, `age ${n.age}`);
  assert.strictEqual(n.valid, true, 'valid keeps its meaning (no transition from age)');
  assert.strictEqual(r.log.length, before, 'no onChange from age alone');
  // Positions again: age back near 0.
  r.play(200);
  assert.ok(r.clock.now().age <= 50);
  // A pause moves the estimate's segment, not the age: it keeps counting from the last position.
  r.p('pause', true);
  r.go(300);
  assert.ok(r.clock.now().age >= 300);
  assert.strictEqual(r.clock.now().playing, false);
  r.clock.lost();
  assert.strictEqual(r.clock.now().age, null);
});
