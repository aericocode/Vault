/**
 * The toy on Stage: while mpv Stage plays a video or a song, Vault itself
 * (not the browser tab) keeps the toy in step with the music's beats, from
 * mpv's own clock (lib/stage/clock.js). Same feel as the player's toy panel
 * (player-lib/toy-feel.js), same send rules (player-lib/lovense/lovense-sync.js):
 *
 *   - every 70 ms: where playback is (clock.now()), the strength at
 *     t + lead x speed, sent only when it changed, at least 90 ms after the
 *     last send, and again every second while holding one above 0 (each
 *     command holds for 2 s only: the toy's own dead-man);
 *   - one level command on its way at a time: while one is pending the tick
 *     sends nothing, and what it sends next is worked out afresh (nothing
 *     queues up behind a stall);
 *   - pacing on the clock's monotonic time, never the wall clock.
 *
 * It follows only while ALL of these hold: the driver is alive (Stage open,
 * not closing), not locked, the toy switched on for Stage with an address set,
 * the Lovense Remote app answered with the toy, not paused by the user (the
 * Stage bar's "Pause the toy"), not on Hold, not in a Test, a video or song on
 * Stage with its beats ready, and the clock trustworthy and playing. The
 * moment any of them stops holding the toy is stopped (Stop, twice, 80 ms
 * apart) and stays stopped until they all hold again. A command that fails
 * or times out marks the app unreachable: nothing more is sent, and the app
 * is asked again after 3, 6, 12, then every 30 s, or at once on "try again".
 *
 * Beats: found by Vault (lib/beats, given as `beats`: info, ensure, beats)
 * only when needed, as a file comes on Stage with the toy on. While they are
 * being found info() is read once a second; beatsChanged(id) picks up a curve
 * stored, replaced or removed.
 *
 * Look-ahead: the engine hands over what plays next (setUpcoming). Once the
 * file on Stage no longer needs the analyser (its beats are found, or there
 * are none, or it failed, or it is not a video or song), the next
 * AHEAD_FILES videos and songs (looked for among the next AHEAD_SCAN files,
 * pictures passed over) are handed to beats.ahead() in play order, so
 * a long next file gets all the rest of this one to be analysed and the toy
 * follows from its first beat. Only while the toy is on with an address set,
 * like everything here; switched off, locked or closed, the list is withdrawn.
 *
 * No timer runs at all while there is nothing to do: the 70 ms tick only
 * while following, the beats poll only while beats are being found, the retry
 * only while unreachable. All of them are unref'd.
 *
 * Reports (on change only) go to the hub as { type:'toy', state, name, beats?, why? }
 * (lib/stage/hub.js validateReport). The address never goes in a report, and
 * nothing about the toy is ever written to the log.
 *
 * Room for other toys (plan section 7): the driver talks to `remote` with
 * strength calls only (find / setLevel / stop); a driver for a device that
 * follows a script would take the clock (now(), onChange) the same way.
 */

'use strict';

const ToyFeel = require('../../player-lib/toy-feel.js');
const { createLovenseRemote, cleanMotors, cleanId, DEFAULT_MOTORS } = require('./lovense-remote');
const { parseDeviceAddress, portOk, DEFAULT_PORT } = require('../device-address');

const TICK_MS = 70;
const MIN_SEND_MS = 90;
const KEEPALIVE_MS = 1000;
// mpv frozen (alive, pipe open, saying nothing while it claims to play): a
// position this old is not followed. Files with sound send positions 13 to 30
// times a second (measured on real mpv 0.41, .notes/STAGE_BEATS_TOY_PLAN.md
// "Spike"), so 2 s of silence is a hang; and 2 s
// is the dead-man too. Checked on the tick; the toy rests (Stop twice) and
// follows again on the next fresh position.
const STALE_MS = 2000;
const RETRY_MS = Object.freeze([3000, 6000, 12000, 30000]);
const RETRY_GAP_MS = 1000;        // "try again" no sooner than this after the last try
const BEATS_POLL_MS = 1000;
const NONE_POLLS = 3;             // beats 'none' after ensure: asked again this often, then given up
// How many of the next files are analysed ahead: enough to cover a few short
// files in a row, and a long queue (thousands) is never walked.
const AHEAD_FILES = 3;
// How far down the list those are looked for (pictures are passed over), so
// the walk stays short whatever the queue holds.
const AHEAD_SCAN = 12;
const PRIVACY_NAME = 'Toy';
const STATES = Object.freeze(['nosetup', 'off', 'connecting', 'unreachable', 'ready', 'finding', 'nobeats', 'paused', 'following']);
const WHY = Object.freeze(['noanswer', 'notlovense', 'notoy']);

const isTimed = (item) => !!item && (item.media_type === 'video' || item.media_type === 'audio');

/** The toy's settings from Stage's (lib/stage/settings.js), checked again here. */
function settingsOf(s) {
  const st = s && typeof s === 'object' ? s : {};
  const a = parseDeviceAddress(st.toyAddress);
  const int = (v, lo, hi, d) => (Number.isInteger(v) && v >= lo && v <= hi ? v : d);
  let min = int(st.toyMin, 0, 20, ToyFeel.DEFAULTS.min);
  const max = int(st.toyMax, 0, 20, ToyFeel.DEFAULTS.max);
  if (min > max) min = max;
  const sens = Number(st.beatSensitivity);
  return {
    on: st.toyOn === true,
    address: a.ok ? a.address : '',
    port: portOk(st.toyPort) ? st.toyPort : DEFAULT_PORT,
    device: cleanId(st.toyDevice) || '',
    motors: cleanMotors(st.toyMotors),
    min, max,
    leadMs: int(st.toyLeadMs, 0, 1000, ToyFeel.DEFAULTS.leadMs),
    feel: ToyFeel.MODES.includes(st.toyFeel) ? st.toyFeel : ToyFeel.DEFAULTS.mode,
    sensitivity: Number.isFinite(sens) && sens >= 1 && sens <= 10 ? sens : 2,
  };
}

/**
 * @param {object} o
 * @param {object} o.clock      lib/stage/clock.js: now(), onChange(fn), timeNow()
 * @param {object} [o.beats]    { info(id), ensure(id, {retry}), beats(id, sensitivity), ahead(ids)? }
 * @param {() => object} o.settings   Stage settings (normalized)
 * @param {(rep: object) => void} o.report   to the hub
 * @param {object} [o.remote]   lovense-remote.js createLovenseRemote()
 * @param {object} [o.timers]   { setTimeout, clearTimeout }
 * @param {() => boolean} [o.isLocked]
 */
function createStageToy({ clock, beats = null, settings = () => ({}), report = () => {}, remote = createLovenseRemote(), timers = { setTimeout, clearTimeout }, isLocked = () => false } = {}) {
  const T = timers;
  let cfg = settingsOf(settings());
  let dead = false;            // closing or mpv gone: nothing more but the Stops
  let locked = false;
  let hold = false;
  let hideNames = false;
  let userPaused = false;
  let testing = false;

  // The file on Stage and its beats.
  let file = null;             // { id, media_type }
  let fileGen = 0;
  let beatsInfo = null;        // { status, progress }
  let env = null;              // ToyFeel envelope for file
  let nonePolls = 0;
  let pollTimer = null;
  // A new file came on Stage: the clock may still be running on the file
  // before it (mpv has not said start-file yet), so nothing is followed until
  // the clock has changed to trustworthy after the file came. Otherwise the
  // new file's beats would play at the old file's position for a moment.
  let awaitClock = false;
  // What plays next: the videos and songs among the first AHEAD_FILES files
  // the engine has lined up (ids), and the look-ahead list last given to beats.
  let upcoming = [];
  let aheadSent = '';

  // The app and the toy.
  let conn = 'idle';           // 'idle' | 'connecting' | 'ok' | 'unreachable'
  let why = null;
  let toy = null;              // { id, name } as found
  let connGen = 0;
  let lastTryAt = -Infinity;
  let retryIdx = 0;
  let retryTimer = null;

  // Sending.
  let tickTimer = null;
  let sentLevel = -1;          // last level sent (-1: not known, the next tick sends)
  let lastSendAt = -Infinity;
  let inflight = false;
  let armed = false;           // a level above 0 went out since the last Stop
  let frozen = false;          // following, but mpv's last position is too old (STALE_MS): resting
  let stopGen = 0;
  const pending = new Set();   // Stops on their way

  let lastReport = '';
  const timeNow = () => clock.timeNow();
  const lockedNow = () => {
    if (locked) return true;
    try { return !!isLocked(); } catch { return true; }
  };
  const target = () => ({ address: cfg.address, port: cfg.port });
  const setUp = () => cfg.address !== '';
  const active = () => !dead && !lockedNow() && cfg.on && setUp();

  function later(fn, ms) {
    const t = T.setTimeout(fn, ms);
    if (t && typeof t.unref === 'function') t.unref();
    return t;
  }
  function clear(t) { if (t !== null && t !== undefined) T.clearTimeout(t); return null; }

  /* ── Report ──────────────────────────────────────────────────────── */

  function stateNow() {
    if (!setUp()) return 'nosetup';
    if (!cfg.on) return 'off';
    if (userPaused) return 'paused';
    if (conn === 'unreachable') return 'unreachable';
    if (conn !== 'ok' || !toy) return 'connecting';
    if (!file || !isTimed(file) || hold) return 'ready';
    if (tickTimer !== null) return 'following';
    const st = beatsInfo && beatsInfo.status;
    if (st === 'queued' || st === 'running' || (st === 'none' && nonePolls < NONE_POLLS) || (!beatsInfo && beats)) return 'finding';
    if (st === 'nobeats' || st === 'error' || st === 'none' || !beats) return 'nobeats';
    return 'ready';
  }

  function view() {
    const state = stateNow();
    const rep = { type: 'toy', state, name: toy ? (hideNames ? PRIVACY_NAME : toy.name) : '' };
    if (state === 'finding' || state === 'nobeats') {
      const b = beatsInfo || { status: beats ? 'queued' : 'none', progress: 0 };
      rep.beats = { status: b.status, progress: Math.max(0, Math.min(100, Math.round(Number(b.progress) || 0))) };
    }
    if (state === 'unreachable' && why) rep.why = why;
    return rep;
  }

  function tell(force = false) {
    if (dead || lockedNow()) return;
    const rep = view();
    const sig = JSON.stringify(rep);
    if (!force && sig === lastReport) return;
    lastReport = sig;
    try { report(rep); } catch {}
  }

  /* ── Stopping ────────────────────────────────────────────────────── */

  function stopLoop() { tickTimer = clear(tickTimer); frozen = false; }

  /*
   * What of our Stops is still on the wire, per app and toy (key), so a level
   * never overtakes a Stop and a Stop never lands after a newer level:
   *   out      Stops sent and not yet answered: no level to that toy meanwhile;
   *   waiting  the second Stop of a pair has not gone yet: a level that goes
   *            now calls it off (cancelled), as it supersedes it.
   * Only a level sent by the tick (following again) calls a second Stop off,
   * so every stop that does not resume (a lock, a close, mpv gone, pause,
   * Hold, Pause the toy, another address or toy) always sends both.
   */
  const stops = new Set();
  const keyOf = (t, id) => `${t.address}|${t.port}|${id}`;

  /** Nothing of ours is on its way to this toy: a level may go. */
  function stopsClear(key) {
    for (const s of stops) if (s.key === key && s.out > 0) return false;
    return true;
  }

  /** A level is going to this toy now: any second Stop still to come is called off. */
  function supersede(key) {
    for (const s of stops) if (s.key === key && s.waiting) s.cancelled = true;
  }

  function track(p, s) {
    stops.add(s);
    const q = p.catch(() => {}).then(() => { s.out = 0; s.waiting = false; stops.delete(s); });
    pending.add(q);
    q.then(() => pending.delete(q));
  }

  /** Stop the toy now (twice, 80 ms apart) if anything may have set it going since the last Stop. */
  function stopNow() {
    sentLevel = -1;
    if (!toy || (!armed && !inflight)) return;
    armed = false;
    stopGen++;
    const t = target();
    const s = { key: keyOf(t, toy.id), out: 1, waiting: true, cancelled: false };
    let p;
    try {
      p = remote.stop(t, toy.id, {
        second: () => { s.waiting = false; if (s.cancelled) return false; s.out++; return true; },
        answered: () => { s.out = Math.max(0, s.out - 1); if (s.out === 0) nudge(); },
      });
    } catch { p = Promise.resolve(); }
    track(Promise.resolve(p), s);
  }

  /** A Stop was answered while following: look again now, not at the next tick (a level waiting for it goes at once). */
  function nudge() {
    if (tickTimer === null || dead) return;
    tickTimer = clear(tickTimer);
    tick();
  }

  /** One Stop (a level may have landed after a Stop pair), tracked like the pair. */
  function stopOnce(t, id) {
    const s = { key: keyOf(t, id), out: 1, waiting: false, cancelled: false };
    let p;
    try { p = remote.setLevel(t, { toy: id, level: 0 }); } catch { p = Promise.resolve(); }
    track(Promise.resolve(p), s);
  }

  /* ── The app ─────────────────────────────────────────────────────── */

  function connect() {
    if (!active() || conn === 'connecting') return;
    retryTimer = clear(retryTimer);
    conn = 'connecting';
    lastTryAt = timeNow();
    const g = ++connGen;
    tell();
    remote.find(target()).then((toys) => {
      if (g !== connGen || !active()) return;
      const pick = cfg.device ? toys.find(t => t.id === cfg.device) : toys[0];
      if (!pick) { unreachable('notoy'); return; }
      conn = 'ok';
      why = null;
      retryIdx = 0;
      toy = { id: pick.id, name: pick.name };
      evaluate();
    }, (e) => {
      if (g !== connGen || !active()) return;
      unreachable(e && e.code === 'NOT_LOVENSE' ? 'notlovense' : e && e.code === 'NO_TOYS' ? 'notoy' : 'noanswer');
    });
  }

  /** No answer (or not the app, or not the toy): stop sending, try again later. */
  function unreachable(reason) {
    stopLoop();
    stopNow();
    conn = 'unreachable';
    why = WHY.includes(reason) ? reason : 'noanswer';
    retryTimer = clear(retryTimer);
    if (active()) {
      const wait = RETRY_MS[Math.min(retryIdx, RETRY_MS.length - 1)];
      retryIdx++;
      retryTimer = later(() => { retryTimer = null; if (conn === 'unreachable') { conn = 'idle'; connect(); } }, wait);
    }
    tell();
  }

  /** Forget the app's answer (the address, port or toy changed, or a lock): asked again when needed. */
  function resetConn() {
    connGen++;
    retryTimer = clear(retryTimer);
    conn = 'idle';
    why = null;
    toy = null;
    retryIdx = 0;
    // inflight stays as it is: a level command still on its way clears it
    // when it ends (send's done), so a new one never goes out beside it.
  }

  /* ── Beats ───────────────────────────────────────────────────────── */

  function stopPoll() { pollTimer = clear(pollTimer); }

  function poll() {
    if (pollTimer !== null) return;
    const g = fileGen;
    pollTimer = later(() => {
      pollTimer = null;
      if (g !== fileGen || !file || !active()) return;
      let info = null;
      if (beatsInfo && beatsInfo.status === 'none') {
        nonePolls++;
        info = call(() => beats.ensure(file.id));
      } else info = call(() => beats.info(file.id));
      takeInfo(info);
    }, BEATS_POLL_MS);
  }

  const call = (fn) => { try { return fn(); } catch { return null; } };

  /** What lib/beats says about the file on Stage. */
  function takeInfo(info) {
    if (!file || !beats) return;
    const st = info && typeof info.status === 'string' ? info.status : 'none';
    const progress = info && Number.isFinite(info.progress) ? info.progress : 0;
    if (st === 'ready') {
      const list = lockedNow() ? null : call(() => beats.beats(file.id, cfg.sensitivity));
      if (Array.isArray(list)) {
        stopPoll();
        if (list.length) {
          env = ToyFeel.buildEnvelope(list, { duration: ToyFeel.envelopeDuration(null, list), mode: cfg.feel });
          beatsInfo = { status: 'ready', progress: 100 };
        } else {
          env = null;
          beatsInfo = { status: 'nobeats', progress: 100 };
        }
      } else {
        // Said ready, but the beats could not be read (a lock, or the store
        // changing under it): asked again a few times, then given up on.
        env = null;
        nonePolls++;
        if (nonePolls >= NONE_POLLS) { stopPoll(); beatsInfo = { status: 'error', progress: 0 }; }
        else { beatsInfo = { status: 'running', progress: 99 }; poll(); }
      }
    } else {
      env = null;
      beatsInfo = { status: ['queued', 'running', 'nobeats', 'error', 'none'].includes(st) ? st : 'none', progress };
      if (st === 'queued' || st === 'running' || (st === 'none' && nonePolls < NONE_POLLS)) poll();
      else stopPoll();
    }
    evaluate();
  }

  /** The file on Stage needs its beats (the toy is on): ask for them once. */
  function wantBeats() {
    if (!active() || !file || !isTimed(file) || !beats || beatsInfo) return;
    nonePolls = 0;
    takeInfo(call(() => beats.ensure(file.id)));
  }

  /** The file on Stage is done with the analyser (or there is none): the look-ahead may run. */
  function fileSettled() {
    if (!file || !isTimed(file)) return true;
    const st = beatsInfo && beatsInfo.status;
    return st === 'ready' || st === 'nobeats' || st === 'error' || (st === 'none' && nonePolls >= NONE_POLLS);
  }

  /**
   * Hand beats the next files to analyse in the background, or withdraw them
   * (toy off, no address, locked, closed, or the file on Stage still being
   * analysed: it goes first). Said only when the list changes.
   */
  function lookAhead() {
    const want = [];
    if (active() && beats && typeof beats.ahead === 'function' && fileSettled()) {
      for (const id of upcoming) {
        if (want.length >= AHEAD_FILES) break;
        if ((file && id === file.id) || want.includes(id)) continue;    // repeat one, or listed twice
        want.push(id);
      }
    }
    const sig = want.join(',');
    if (sig === aheadSent) return;
    aheadSent = sig;
    call(() => beats.ahead(want));
  }

  /* ── Following ───────────────────────────────────────────────────── */

  function clockOk() {
    const n = clock.now();
    return !!n && n.valid === true && n.playing === true && Number.isFinite(n.t);
  }

  const canFollow = () => active() && conn === 'ok' && !!toy && !userPaused && !hold && !testing
    && !!file && isTimed(file) && !!env && !awaitClock && clockOk();

  /** Look at everything again: follow, or stop; ask for what is missing; tell the bar. */
  function evaluate() {
    if (dead) return;
    if (canFollow()) {
      if (tickTimer === null) {
        sentLevel = -1;            // a fresh start: the first tick sends
        tick();
      }
    } else {
      stopLoop();
      stopNow();
    }
    if (active()) {
      if (conn === 'idle') connect();
      wantBeats();
    }
    lookAhead();
    tell();
  }

  function tick() {
    tickTimer = null;
    if (!canFollow()) { evaluate(); return; }
    const n = clock.now();
    if (Number.isFinite(n.age) && n.age > STALE_MS) {
      // mpv has said nothing for too long: the toy rests (Stop twice, once),
      // and the tick keeps looking, so the next fresh position resumes it.
      if (!frozen) { frozen = true; stopNow(); }
      tickTimer = later(tick, TICK_MS);
      return;
    }
    frozen = false;
    const level = ToyFeel.strengthAt(env, n.t, { min: cfg.min, max: cfg.max, leadMs: cfg.leadMs }, n.speed);
    const now = timeNow();
    const changed = level !== sentLevel;
    const keepalive = !changed && level > 0 && now - lastSendAt > KEEPALIVE_MS;
    // Never beside a Stop of ours still on its way to this toy (it would race
    // it on the wire); a second Stop not gone yet is called off by this level.
    const key = keyOf(target(), toy.id);
    if ((changed || keepalive) && now - lastSendAt >= MIN_SEND_MS && !inflight && stopsClear(key)) {
      supersede(key);
      send(level, now);
    }
    tickTimer = later(tick, TICK_MS);
  }

  function send(level, now) {
    lastSendAt = now;
    sentLevel = level;
    if (level > 0) armed = true;
    inflight = true;
    const g = connGen;
    const sg = stopGen;
    const t = target();
    const id = toy.id;
    remote.setLevel(t, { toy: id, motors: cfg.motors, level }).then((ok) => done(ok ? null : 'notoy'), () => done('noanswer'));
    function done(fail) {
      // Only ever one level command on its way (tick sends none while one is),
      // so this one ending always frees the way, even when the app was
      // forgotten meanwhile.
      inflight = false;
      const stale = g !== connGen || dead;   // the app was forgotten meanwhile (settings, lock, close)
      if (fail && !stale) { unreachable(fail); return; }
      // A Stop went out while this was on its way and nothing follows now (or
      // never will: a lock, a close, another address): this may have landed
      // after it (even one that timed out may still land), so one more Stop,
      // to where this one went.
      if (sg !== stopGen && (stale || tickTimer === null || frozen) && level > 0) stopOnce(t, id);
    }
  }

  const offClock = clock.onChange((c) => {
    if (c && c.valid === true) awaitClock = false;
    evaluate();
  });

  /* ── From the engine ─────────────────────────────────────────────── */

  /** mpv Stage is up: { hold, hideNames } from the session. */
  function start({ hold: h = false, hideNames: hn = false } = {}) {
    hold = h === true;
    hideNames = hn === true;
    lastReport = '';
    evaluate();
  }

  /** The file on Stage (null: none). A different file stops the toy first. */
  function setFile(item) {
    const next = item && Number.isInteger(item.id) ? { id: item.id, media_type: item.media_type } : null;
    if (file && next && file.id === next.id && file.media_type === next.media_type) return;
    fileGen++;
    stopLoop();
    stopNow();
    stopPoll();
    file = next;
    awaitClock = next !== null;
    env = null;
    beatsInfo = null;
    nonePolls = 0;
    evaluate();
  }

  /**
   * What the engine has lined up after the file on Stage (its items, in play
   * order): the first videos and songs among the first AHEAD_SCAN entries,
   * one more than AHEAD_FILES kept in case one of them is the file on Stage.
   */
  function setUpcoming(items) {
    const ids = [];
    const list = Array.isArray(items) ? items : [];
    for (let i = 0; i < list.length && i < AHEAD_SCAN && ids.length <= AHEAD_FILES; i++) {
      const it = list[i];
      if (isTimed(it) && Number.isInteger(it.id) && it.id > 0 && !ids.includes(it.id)) ids.push(it.id);
    }
    upcoming = ids;
    if (!dead) lookAhead();
  }

  function setHold(on) { hold = !!on; evaluate(); }

  function setPrivacy(on) { hideNames = !!on; tell(); }

  function lock(on) {
    if (on) {
      stopLoop();
      stopNow();
      locked = true;
      stopPoll();
      env = null;
      beatsInfo = null;
      resetConn();
      lastReport = '';
      lookAhead();                     // withdrawn (lib/beats drops it at the lock too)
      return;
    }
    locked = false;
    evaluate();
  }

  /** Settings › Stage changed. Anything the toy uses: stopped first, then on again with the new ones. */
  function settingsChanged(s) {
    const next = settingsOf(s);
    const same = JSON.stringify(next) === JSON.stringify(cfg);
    if (same) return;
    stopLoop();
    stopNow();                         // with the old address and toy
    const where = next.address !== cfg.address || next.port !== cfg.port || next.device !== cfg.device;
    const beatsWay = next.sensitivity !== cfg.sensitivity || next.feel !== cfg.feel;
    cfg = next;
    if (where || !cfg.on) resetConn();
    if (beatsWay || !cfg.on) { stopPoll(); env = null; beatsInfo = null; nonePolls = 0; }
    evaluate();
  }

  /** The Stage bar: { pause: bool } or { retry: true }. */
  function command(c) {
    if (!c || dead) return;
    if (typeof c.pause === 'boolean') { userPaused = c.pause; evaluate(); return; }
    if (c.retry === true) {
      if (!active()) return;
      if (file && beats && beatsInfo && beatsInfo.status === 'error') {
        beatsInfo = null;
        nonePolls = 0;
        takeInfo(call(() => beats.ensure(file.id, { retry: true })));
      }
      if ((conn === 'unreachable' || conn === 'idle') && timeNow() - lastTryAt >= RETRY_GAP_MS) {
        retryIdx = 0;
        conn = 'idle';
        connect();
      }
      evaluate();
    }
  }

  /** lib/beats stored, replaced or removed a file's curve. */
  function beatsChanged(id) {
    if (!file || file.id !== id || !active() || !beats || !isTimed(file)) return;
    takeInfo(call(() => beats.info(id)));
  }

  /** A Test buzz from Settings runs: the driver holds still meanwhile. */
  function setTesting(on) { testing = !!on; evaluate(); }

  /** Stage is closing, or mpv went away: the toy stops, and that is the end of this driver. */
  function end() {
    if (dead) return;
    stopLoop();
    stopNow();
    dead = true;
    stopPoll();
    retryTimer = clear(retryTimer);
    connGen++;
    lookAhead();                       // withdrawn: nothing more is analysed for Stage
    try { offClock(); } catch {}
  }

  /** The Stops still on their way, waited for at most ms (server shutdown). */
  function settled(ms = 500) {
    if (!pending.size) return Promise.resolve();
    return new Promise((resolve) => {
      const t = T.setTimeout(resolve, ms);
      Promise.all([...pending]).then(() => { T.clearTimeout(t); resolve(); });
    });
  }

  return {
    start, setFile, setUpcoming, setHold, setPrivacy, lock, settingsChanged, command, beatsChanged, setTesting,
    closing: end, gone: end, settled,
    following: () => tickTimer !== null,
    toyNow: () => (toy && conn === 'ok' ? { ...toy } : null),
    report: () => view(),
    /** Tests: the process dies here and now (no Stop, nothing more sent). */
    _kill: () => { dead = true; stopLoop(); stopPoll(); retryTimer = clear(retryTimer); connGen++; try { offClock(); } catch {} },
    _state: () => ({ cfg: { ...cfg, address: cfg.address ? '(set)' : '' }, conn, why, toy, file, beatsInfo, env: !!env, ticking: tickTimer !== null, sentLevel, inflight, armed, frozen, userPaused, hold, locked, dead, testing, retryIdx, upcoming: upcoming.slice(), ahead: aheadSent ? aheadSent.split(',').map(Number) : [], timers: { tick: tickTimer !== null, poll: pollTimer !== null, retry: retryTimer !== null } }),
  };
}

module.exports = { createStageToy, settingsOf, STATES, WHY, PRIVACY_NAME, AHEAD_FILES, AHEAD_SCAN, TICK_MS, MIN_SEND_MS, KEEPALIVE_MS, STALE_MS, RETRY_MS, RETRY_GAP_MS, BEATS_POLL_MS, DEFAULT_MOTORS };
