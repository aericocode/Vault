/**
 * Where Stage's playback is right now, to a few milliseconds, and whether
 * that can be trusted. Pure: fed mpv's property changes and events with the
 * moment each arrived, it runs no timer of its own except the one that ends a
 * speed change's settling (250 ms).
 *
 * The recipe was measured on real mpv 0.41 (.notes/STAGE_BEATS_TOY_PLAN.md,
 * "Spike"): while playing, the position is the last audio-pts plus the time
 * since it arrived times the speed (off by 0.4 ms on average, about 6 ms at
 * worst). time-pos runs 20 to 50 ms ahead of the sound on video, so it is
 * used only when the file has no sound, and for the frame on screen while
 * paused.
 *
 * Not trustworthy (valid false): on a seek, seeking, audio-pts going null
 * while playing, a file starting or ending, paused, a speed change, waiting
 * for the cache, mpv idle while not paused, the end of the file, Hold, Vault
 * locked, Stage closing, mpv gone. Trustworthy again once a fresh position has
 * arrived after mpv's playback-restart (and after an unpause, the cache, idle
 * or Hold: the first position after it); after a speed change also once two
 * pairs of positions in a row agree with the new speed (a burst of mpv catching
 * up starts the count again), or 250 ms have passed.
 *
 * mpv that cannot report audio-pts (refused, or a file with no sound): after
 * a short wait with time-pos coming in and no audio-pts, the clock runs from
 * time-pos instead, so it never stays invalid for want of the sound's clock.
 */

const { performance } = require('perf_hooks');

/** Milliseconds from a monotonic clock (never Date.now: the wall clock can step). */
const monotonicNow = () => performance.now();

const SPEED_SETTLE_MS = 250;     // a speed change is trusted after this at the latest
const AGREE_PAIRS = 2;           // pairs of positions in a row that must agree with a new speed
const AGREE_AUDIO_S = 0.004;     // audio-pts arrives within about 1.7 ms of its value (measured)
const AGREE_VIDEO_S = 0.040;     // time-pos steps a frame at a time and arrives with up to 16 ms jitter
const AGREE_MIN_MS = 10;         // a pair closer than this proves nothing about the speed
const NO_AUDIO_MS = 150;         // no audio-pts this long after a start: the file has no sound
const AUDIO_LOST_MS = 500;       // audio-pts gone this long with time-pos coming: run from time-pos
const JUMP_BACK_S = 0.1;         // a position this far behind the estimate is a jump, not jitter

/**
 * @param {object} [o]
 * @param {() => number} [o.now]   milliseconds, monotonic (tests pass their own)
 * @param {object} [o.timers]      { setTimeout, clearTimeout } for the speed settle
 */
function createClock({ now: timeNow = monotonicNow, timers = { setTimeout, clearTimeout } } = {}) {
  const listeners = new Set();
  const suspended = new Set();   // 'hold' | 'lock' | 'closing'
  const missing = new Set();     // properties this mpv refused to report
  let s;                         // everything about the file and mpv
  let gone = false;
  let validNow = false;
  let lastReason = 'no file';
  let settleTimer = null;

  function fresh() {
    return {
      active: false,        // a file is on (start-file .. end-file)
      restarting: false,    // a seek or a start: until mpv's playback-restart
      needFresh: true,      // waiting for a position that arrived while running
      waitStart: 0,         // since when it has been waiting for that position
      paused: false, speed: 1, seeking: false, coreIdle: false, cache: false, eof: false,
      duration: 0,
      apts: null,           // { v, at } last audio-pts
      tpos: null,           // { v, at } last time-pos
      hasAudio: false,      // audio-pts was a number in this file
      audioLost: false,     // audio-pts went null while playing
      base: null,           // { v, at, src: 'audio' | 'video' } what the estimate runs from
      posAt: null,          // when the position the estimate runs from arrived (base.at moves on pause/speed; this does not)
      settling: null,       // { prev: { v, at } | null } after a speed change
      lastOut: null,        // the last t handed out while valid and playing (never goes back)
    };
  }
  s = fresh();

  /* ── State ───────────────────────────────────────────────────────── */

  // mpv is moving the position forward right now (as far as it has said).
  const running = () => s.active && !gone && !s.paused && !s.restarting && !s.seeking && !s.cache && !s.coreIdle && !s.eof;

  /** Why the position cannot be trusted now, or null. */
  function blocker() {
    if (gone) return 'mpv gone';
    if (suspended.has('lock')) return 'locked';
    if (suspended.has('closing')) return 'closing';
    if (suspended.has('hold')) return 'hold';
    if (!s.active) return 'no file';
    if (s.eof) return 'eof';
    if (s.restarting || s.seeking) return 'seek';
    if (s.paused) return 'pause';
    if (s.cache) return 'cache';
    if (s.coreIdle) return 'idle';
    if (s.audioLost) return 'audio';
    if (s.settling) return 'speed';
    if (s.needFresh || !s.base) return 'waiting';
    return null;
  }

  function emit(valid, reason, at) {
    for (const fn of listeners) { try { fn({ valid, reason, at }); } catch (err) { console.warn('[Stage] clock listener:', err && err.message); } }
  }

  /** After every input: say so when trust was lost or found. why: what just happened. */
  function settle(why, at) {
    const b = blocker();
    const v = b === null;
    if (v !== validNow) {
      validNow = v;
      if (v) s.lastOut = null;
      lastReason = v ? why : (why || b);
      emit(v, lastReason, at);
    } else if (!v) lastReason = b;
  }

  /** Freeze or restart the estimate's segment when running starts or stops. */
  function around(at, fn) {
    const was = running();
    if (was && s.base) { s.base = { ...s.base, v: s.base.v + (at - s.base.at) / 1000 * s.speed, at }; }
    fn();
    const is = running();
    if (!was && is) {
      if (s.base) s.base = { ...s.base, at };
      s.waitStart = at;
    }
    if (was && !is) s.needFresh = true;
  }

  function wantFresh(at) { s.needFresh = true; s.waitStart = at; }

  function stopSettling() {
    if (settleTimer !== null) { timers.clearTimeout(settleTimer); settleTimer = null; }
    s.settling = null;
  }

  /* ── Positions ───────────────────────────────────────────────────── */

  const estimate = (at) => (s.base ? s.base.v + (at - s.base.at) / 1000 * s.speed : null);

  /** A position from the source the clock runs on, arrived at `at`. */
  function takeBase(v, at, src) {
    const runningNow = running();
    if (runningNow && validNow && s.base && !s.settling) {
      const want = estimate(at);
      if (v < want - JUMP_BACK_S) {
        s.base = { v, at, src };
        s.posAt = at;
        wantFresh(at);
        settle('jump', at);
        return;
      }
    }
    if (s.settling && runningNow) {
      // Settled when two pairs in a row agree with the new speed. A position
      // close behind the last one is not a pair of its own, but one that
      // disagrees with it (mpv catching up in a burst) starts the count again.
      const st = s.settling;
      const p = st.prev;
      const agrees = p && p.src === src && Math.abs((v - p.v) - (at - p.at) / 1000 * s.speed) <= (src === 'audio' ? AGREE_AUDIO_S : AGREE_VIDEO_S);
      if (!p || p.src !== src) { st.prev = { v, at, src }; st.ok = 0; }
      else if (at - p.at < AGREE_MIN_MS) { if (!agrees) { st.prev = { v, at, src }; st.ok = 0; } }
      else { st.ok = agrees ? st.ok + 1 : 0; st.prev = { v, at, src }; }
      if (st.ok >= AGREE_PAIRS) stopSettling();
    }
    s.base = { v, at, src };
    s.posAt = at;
    if (runningNow) { s.needFresh = false; s.audioLost = false; }
    settle(s.needFresh ? null : 'position', at);
  }

  function onAudioPts(v, at) {
    if (typeof v === 'number' && Number.isFinite(v)) {
      s.apts = { v, at };
      s.hasAudio = true;
      takeBase(v, at, 'audio');
      return;
    }
    s.apts = null;
    // Null outside a seek, while playing: the sound's clock is gone for now.
    if (s.hasAudio && running() && !s.audioLost) {
      s.audioLost = true;
      wantFresh(at);
      settle('audio', at);
    }
  }

  function onTimePos(v, at) {
    if (!(typeof v === 'number' && Number.isFinite(v))) { s.tpos = null; return; }
    s.tpos = { v, at };
    // Already running from time-pos (no sound, or mpv cannot report its clock).
    if (missing.has('audio-pts') || (s.base && s.base.src === 'video' && !s.hasAudio)) { takeBase(v, at, 'video'); return; }
    // Waiting for audio-pts while time-pos comes in: after a short wait the
    // file is taken to have no sound (or to have lost it), and time-pos is used.
    if (!running() || !(s.needFresh || s.audioLost)) return;
    if (at - s.waitStart < (s.hasAudio ? AUDIO_LOST_MS : NO_AUDIO_MS)) return;
    s.hasAudio = false;
    s.audioLost = false;
    takeBase(v, at, 'video');
  }

  /* ── Inputs ──────────────────────────────────────────────────────── */

  /** A property change from mpv. at: when it arrived (ms, the same clock as now). */
  function property(name, v, at = timeNow()) {
    switch (name) {
      case 'audio-pts': onAudioPts(v, at); return;
      case 'time-pos': onTimePos(v, at); return;
      case 'duration': s.duration = Number.isFinite(v) && v > 0 ? v : 0; return;
      case 'pause': {
        const p = v === true;
        if (p === s.paused) return;
        around(at, () => { s.paused = p; });
        wantFresh(at);
        settle('pause', at);
        return;
      }
      case 'speed': {
        if (!(typeof v === 'number' && Number.isFinite(v) && v > 0) || v === s.speed) return;
        around(at, () => {});           // the old speed up to now
        s.speed = v;
        if (s.base) s.base = { ...s.base, at };
        if (settleTimer !== null) timers.clearTimeout(settleTimer);
        s.settling = { prev: null, ok: 0 };
        wantFresh(at);
        settleTimer = timers.setTimeout(() => {
          settleTimer = null;
          s.settling = null;
          settle('speed settled', timeNow());
        }, SPEED_SETTLE_MS);
        if (settleTimer && typeof settleTimer.unref === 'function') settleTimer.unref();
        settle('speed', at);
        return;
      }
      case 'seeking': {
        const on = v === true;
        if (on === s.seeking) return;
        around(at, () => { s.seeking = on; });
        if (on) wantFresh(at);
        settle(on ? 'seek' : null, at);
        return;
      }
      case 'core-idle': {
        const on = v === true;
        if (on === s.coreIdle) return;
        around(at, () => { s.coreIdle = on; });
        if (on && !s.paused) wantFresh(at);
        settle(on && !s.paused ? 'idle' : null, at);
        return;
      }
      case 'paused-for-cache': {
        const on = v === true;
        if (on === s.cache) return;
        around(at, () => { s.cache = on; });
        if (on) wantFresh(at);
        settle(on ? 'cache' : null, at);
        return;
      }
      case 'eof-reached': {
        const on = v === true;
        if (on === s.eof) return;
        around(at, () => { s.eof = on; });
        if (on) wantFresh(at);
        settle(on ? 'eof' : null, at);
        return;
      }
      default: return;
    }
  }

  /** An event from mpv (start-file, end-file, seek, playback-restart, ...). */
  function event(name, at = timeNow()) {
    switch (name) {
      case 'start-file':
      case 'end-file': {
        // mpv's own state carries over; the file's (position, sound, duration, eof) does not.
        const keep = { paused: s.paused, speed: s.speed, coreIdle: s.coreIdle, cache: s.cache, seeking: s.seeking };
        stopSettling();
        s = { ...fresh(), ...keep, active: name === 'start-file', restarting: name === 'start-file', waitStart: at };
        settle(name, at);
        return;
      }
      case 'seek':
        around(at, () => { s.restarting = true; });
        wantFresh(at);
        settle('seek', at);
        return;
      case 'playback-restart':
        around(at, () => { s.restarting = false; });
        wantFresh(at);
        settle(null, at);
        return;
      default: return;
    }
  }

  /** One message as mpv-ipc.js hands it over. */
  function feed(msg, at = timeNow()) {
    if (!msg || typeof msg.event !== 'string') return;
    if (msg.event === 'property-change') property(msg.name, msg.data, at);
    else event(msg.event, at);
  }

  /** Hold, lock or closing on or off (any one on: not trustworthy). */
  function suspend(why, on, at = timeNow()) {
    if (on === suspended.has(why)) return;
    if (on) suspended.add(why); else { suspended.delete(why); wantFresh(at); }
    settle(on ? why : null, at);
  }

  /** mpv is gone (closed or crashed): nothing until reset(). */
  function lost(at = timeNow()) {
    stopSettling();
    s = fresh();
    gone = true;
    settle('mpv gone', at);
  }

  /** A new mpv process: start over (Hold, lock and closing are cleared too). */
  function reset(at = timeNow()) {
    stopSettling();
    s = fresh();
    gone = false;
    suspended.clear();
    missing.clear();
    settle('reset', at);
  }

  /** Properties this mpv refused to report (from the host). audio-pts: run from time-pos at once. */
  function unavailable(names) {
    for (const n of names || []) missing.add(n);
  }

  /* ── Output ──────────────────────────────────────────────────────── */

  function read(at, commit) {
    if (!s.active || gone) return { t: null, valid: false, playing: false, speed: s.speed, source: null, reason: blocker(), age: null };
    const run = running();
    let t;
    if (run && s.base) t = estimate(at);
    else if (s.tpos) t = s.tpos.v;                 // not moving: the frame on screen
    else t = s.base ? s.base.v : null;
    if (t !== null && s.duration > 0 && t > s.duration) t = s.duration;
    if (t !== null && t < 0) t = 0;
    const valid = validNow;
    if (valid && run && t !== null) {
      if (s.lastOut !== null && t < s.lastOut) t = s.lastOut;
      if (commit) s.lastOut = t;
    }
    // How old the position the estimate runs from is (ms; null: none yet). The
    // clock stays valid however old it gets (mpv says nothing while nothing
    // changes); a user that must not run on a frozen mpv judges it (the toy
    // on Stage rests past 2 s, lib/toys/stage-driver.js STALE_MS).
    const age = s.posAt === null ? null : Math.max(0, at - s.posAt);
    return { t, valid, playing: run, speed: s.speed, source: s.base ? s.base.src : null, reason: valid ? null : blocker(), age };
  }

  /**
   * Where playback is now.
   * @param {number} [at]  ms on the clock's own time source (default: now)
   * @returns {{t: number|null, valid: boolean, playing: boolean, speed: number, source: 'audio'|'video'|null, reason: string|null, age: number|null}}
   *   age: ms since the position the estimate runs from arrived (null: none yet)
   */
  const now = (at = timeNow()) => read(at, true);

  /** Subscribe to trust lost / found: fn({ valid, reason, at }). Returns unsubscribe. */
  function onChange(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  /** For tests and _state(): a read that changes nothing. */
  function state(at = timeNow()) {
    const r = read(at, false);
    return {
      ...r, reason: validNow ? lastReason : r.reason,
      active: s.active, paused: s.paused, seeking: s.seeking || s.restarting, coreIdle: s.coreIdle, cache: s.cache, eof: s.eof,
      hasAudio: s.hasAudio, settling: !!s.settling, suspended: [...suspended], gone, missing: [...missing],
    };
  }

  return { now, onChange, feed, property, event, suspend, lost, reset, unavailable, state, get valid() { return validNow; }, timeNow };
}

module.exports = { createClock, monotonicNow, SPEED_SETTLE_MS, NO_AUDIO_MS, AUDIO_LOST_MS, JUMP_BACK_S };
