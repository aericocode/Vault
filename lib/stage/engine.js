/**
 * The Stage engine (PLAYLISTS_SPEC 5, "Stage decisions", "Stage host,
 * final"): plays what Control sends in mpv, on the server.
 *
 * It does what the old Stage page did, with mpv underneath:
 *
 * - Files go to mpv as local paths (Vault reads the path from the library
 *   for the id Control sent, only while unlocked); nothing goes over the
 *   network. mpv's playlist is kept at the file playing plus the next one
 *   (appended as soon as it is known, prefetched by mpv), so files follow on
 *   with no black gap. At the end of a file with nothing lined up yet the
 *   last picture stays (keep-open) while Control catches up; then black.
 * - It moves on by itself (mpv does, to the appended file) and tells
 *   Control (started, auto), which then sends what comes after. Control
 *   hands over a long list (the rest of the list and Up next, up to the
 *   hub's MAX_UPCOMING files), so Stage keeps playing for hours on its own
 *   while the Vault tab sits in the background, throttled or frozen; the
 *   tab's answers only keep that list fresh.
 * - The name over the first seconds of a file, lower left (osd-overlay),
 *   unless privacy mode hides file names, with the time left beside it and
 *   a pink progress line along the top (player-lib/track-progress.js); the
 *   three come back when the mouse moves over the window (mpv mouse-pos).
 *   Which of them show, and when, is Settings › Stage, "On the Stage
 *   picture" (TrackProgress.stagePicture); Nothing draws nothing at all.
 *   Pictures for N seconds and GIFs
 *   for at least one full loop, timed here (a paused picture waits). A file
 *   that cannot play is skipped and reported. The end of the list (Repeat
 *   off) is black. Hold is black, silent and paused, and comes back where it
 *   was.
 * - Even out loudness (Settings › Stage, on by default): each video or
 *   audio file Flow has measured plays at about -16 LUFS, a per-file gain
 *   handed to mpv with the file (lib/flow/loudness.js, clamped to +-12 dB):
 *   mpv's volume-gain where it has it (0.38 and later), an lavfi volume
 *   filter before that. Files not measured play as they are. Basic Stage
 *   (picture-in-picture) cannot do this.
 * - A lock stops playback at once and leaves only black: the file is
 *   unloaded (mpv idles on its black background), nothing is read or
 *   written while locked, and after the unlock the file comes back paused
 *   under Hold.
 * - Resume spot, view counts and the watch heatmap are recorded from mpv's
 *   time-pos with the player's own rules (player-lib/stage-rules.js), and a
 *   playing Stage counts as someone being there for the auto-lock.
 * - The countdown to the end (Settings › Stage, off by default): the time
 *   left is the rest of the file on Stage plus every file it was handed to
 *   play after it (player-lib/playlist-time.js), known only when Control
 *   said that list is all there is (complete) and Repeat is off. It goes to
 *   Control with each status (the Stage bar's "12:00 left"), and
 *   player-lib/stage-countdown.js decides what is drawn in a corner of the
 *   picture: warnings ("10 minutes left") and a running clock near the end.
 *   Only times, never a name. Drawn with osd-overlay like the name; if mpv
 *   refuses it, nothing is drawn and playback goes on. Speed: Stage always
 *   plays at 1x (nothing in Vault changes mpv's speed), so media time left
 *   is clock time left.
 * - Subtitles on Stage (Settings › Stage, off by default): Vault's own
 *   subtitles for the file, or one built into it (an MKV's), drawn by mpv
 *   (player-lib/stage-subs.js picks which, lib/stage/mpv-subs.js says how).
 *   mpv never loads a subtitle file it finds by itself (--sub-auto=no):
 *   Vault's go to it in memory (sub-add memory://), never through a file,
 *   so an encrypted library's stay sealed. The Stage bar's menu picks a
 *   track, None, or a sound track for the file on Stage (it lasts until the
 *   file changes). With subtitles off in Settings nothing shows, whatever was
 *   picked. Subtitles at the bottom move up while the name shows, never
 *   show under Hold's black sheet or after a lock, and a command mpv refuses
 *   never stops playback. Subtitles Vault makes, edits or removes for the
 *   file on Stage are picked up once saved (subsChanged), without playing the
 *   file again. With the setting off, mpv is only asked which
 *   tracks a file has (and told sid=no once Vault has set sid on it).
 *
 * Nothing here talks to the network or the page: the hub (lib/stage/hub.js)
 * hands it commands and takes its reports; the library access, the watch
 * records and the clock come in as functions, so the tests drive it with a
 * fake mpv.
 */

const fs = require('fs');
const StageRules = require('../../player-lib/stage-rules.js');
const PlaylistTime = require('../../player-lib/playlist-time.js');
const StageCountdown = require('../../player-lib/stage-countdown.js');
const TrackProgress = require('../../player-lib/track-progress.js');
const StageSubs = require('../../player-lib/stage-subs.js');
const { parseVTT } = require('../subtitles/generator');
const Overlay = require('./mpv-overlay');
const Subs = require('./mpv-subs');
const { titleArg } = require('./mpv-args');
const { createClock } = require('./clock');

const STATUS_MS = 250;              // reports to Control, about 4 a second
const WAIT_UPCOMING_MS = 3000;      // end of a file with nothing next: wait this long for Control
const SAVE_EVERY_S = 5;
const TOUCH_EVERY_MS = 10000;       // a playing Stage keeps the auto-lock clock from running
const LOAD_TIMEOUT_MS = 20000;      // a file mpv never starts is skipped
const GIF_MAX_BYTES = 64 * 1024 * 1024;

const isPicture = (item) => !!item && (item.media_type === 'image' || item.media_type === 'gif');
const isTimed = (item) => !!item && (item.media_type === 'video' || item.media_type === 'audio');

/**
 * @param {object} o
 * @param {object} o.mpv        the mpv host (mpv-host.js): command, set, loadfile, alive
 * @param {(rep: object) => void} o.report   to the hub
 * @param {() => object} o.settings          Stage settings (lib/stage/settings.js)
 * @param {object} o.lib
 * @param {(id: number) => ({ok: true, path: string} | {ok: false, reason: string})} o.lib.pathFor
 * @param {(id: number, watchS: number) => void} o.lib.recordView
 * @param {(id: number, pos: number) => void} o.lib.savePosition
 * @param {(id: number, buckets: object) => void} o.lib.mergeHeatmap
 * @param {() => void} o.lib.touch        the auto-lock clock: someone is here
 * @param {() => boolean} o.lib.isLocked
 * @param {(id: number) => (number|null)} [o.lib.loudnessGain]  dB for Even out loudness, or null
 * @param {object} [o.lib.subtitles]  Vault's own subtitles for a file (lib/subtitles):
 *   info(id) → { sourceLang, tracks: [{ lang, kind }] }, text(id, lang) → VTT text or null.
 *   When they change, the server calls subsChanged(id, langs) (repo.onTracksChanged).
 * @param {boolean} [o.forceMute]
 * @param {boolean} [o.volumeGain=true]  this mpv has volume-gain (0.38+); else a volume filter
 * @param {object} [o.clock]   where playback is to the millisecond (clock.js), fed here; exposed as engine.clock
 * @param {object} [o.toy]     the toy on Stage (lib/toys/stage-driver.js), made on this clock by
 *   the router: told which file is on Stage, Hold, a lock, privacy, settings, the Stage bar's
 *   toy command, a file's beats changing, closing and mpv's exit. None given: nothing of it.
 */
function createEngine({ mpv, report = () => {}, settings = () => ({}), lib = {}, forceMute = false, volumeGain = true, now = () => Date.now(), timers = { setTimeout, clearTimeout, setInterval, clearInterval }, readFile = fs.promises.readFile, clock = createClock(), toy = null } = {}) {
  const T = timers;
  /** One call to the toy driver; it never gets in Stage's way. */
  const toyCall = (name, ...a) => {
    if (!toy || typeof toy[name] !== 'function') return;
    try { toy[name](...a); } catch (err) { console.warn('[Stage] toy:', err && err.message); }
  };
  // The toy's look-ahead (beats found for the next files while this one
  // plays) reads what is lined up: told on every change of the list, and
  // with every file change, after the file (so the file on Stage is asked
  // for first). The driver looks at the first few only.
  const toyUpcoming = () => toyCall('setUpcoming', upcoming.slice());
  const toyFile = (item) => { toyCall('setFile', item); toyUpcoming(); };
  let cur = null;          // { item, entry, loaded, startedSent, auto, watch, pic, loadTimer }
  let next = null;         // { item, entry }: appended to mpv's playlist
  let upcoming = [];       // what Control lined up after the current file (Control's items)
  let repeat = 'off';
  let paused = false;      // what Control wants
  let hold = false;
  let holdWasPlaying = false;
  let finished = false;
  let waiting = false;     // at the end of a file, waiting for Control to line something up
  let locked = false;
  let closing = false;
  let volume = 1;
  let muted = false;
  let hideNames = false;
  let gen = 0;
  let waitTimer = null;
  let statusTimer = null;
  let lastStatus = '';
  let lastTouch = 0;
  let nameGen = 0;
  let complete = false;    // Control said upcoming is all there is to play (the countdown's end)
  const countdown = StageCountdown.create();
  let cdCfg = null;        // the countdown's settings and the picture time, read at start and on a change
  let cdDrawn = '';        // what the countdown overlay shows now
  const mp = { t: 0, d: 0, pause: false, eof: false, idle: true, ow: 0, oh: 0 };

  const cfg = () => ({ showName: true, nameSeconds: 3, imageSeconds: 8, ...(settings() || {}) });
  const lockedNow = () => locked || (typeof lib.isLocked === 'function' && lib.isLocked());
  const quietly = (p) => { if (p && typeof p.catch === 'function') p.catch(() => {}); return p; };

  /* ── Library access (only unlocked) ─────────────────────────────── */

  // Files this mpv could not play (an error before it showed anything): not
  // tried again for as long as it runs, so a list that comes round (Repeat
  // all) does not stop on them each time. Control is told (skipped, failed)
  // and leaves them out too; the library's playback_failed mark is the
  // browser's and is never written for this.
  const failedIds = new Set();

  function pathFor(item) {
    if (lockedNow()) return { ok: false, reason: 'Vault is locked' };
    if (failedIds.has(item.id)) return { ok: false, reason: 'it can’t be played', failed: true };
    try {
      const r = lib.pathFor(item.id);
      return r && r.ok ? r : { ok: false, reason: (r && r.reason) || 'it can’t be played' };
    } catch { return { ok: false, reason: 'it can’t be played' }; }
  }
  function libCall(name, ...args) {
    if (lockedNow() || typeof lib[name] !== 'function') return;
    try { lib[name](...args); } catch (err) { console.warn(`[Stage] ${name}:`, err && err.message); }
  }

  /* ── Watching: resume spot, views, heatmap (viewtracker.js rules) ── */

  const newWatch = () => ({ acc: 0, lastT: null, counted: false, lastSaved: 0, heat: {}, dwell: null });

  function trackWatch(c) {
    if (!c || !isTimed(c.item) || !c.loaded) return;
    const w = c.watch;
    const t = mp.t, d = mp.d;
    if (w.lastT === null) { w.lastT = t; w.lastSaved = t; return; }
    const delta = t - w.lastT;
    w.lastT = t;
    if (delta > 0 && delta < 2 && !mp.pause && !hold) {
      w.acc += delta;
      if (d > 0) {
        const b = Math.max(0, Math.min(99, Math.floor((t / d) * 100)));
        w.heat[b] = (w.heat[b] || 0) + delta;
      }
    }
    if (!w.counted && StageRules.viewCounts(w.acc, d)) {
      w.counted = true;
      libCall('recordView', c.item.id, Math.round(w.acc));
    }
    if (d > 0 && Math.abs(t - w.lastSaved) >= SAVE_EVERY_S) {
      w.lastSaved = t;
      const pos = StageRules.positionToSave(t, d);
      if (pos !== null) libCall('savePosition', c.item.id, pos);
    }
  }

  /** The spot and the heatmap of a file that is going (or pausing). */
  function saveWatch(c, { ended = false } = {}) {
    if (!c || !isTimed(c.item) || !c.loaded || c.done) return;
    if (ended) c.done = true;      // played to the end: saved once
    const w = c.watch;
    const total = Object.values(w.heat).reduce((s, x) => s + x, 0);
    if (total >= 1) {
      const buckets = {};
      for (const [k, x] of Object.entries(w.heat)) buckets[k] = Math.round(x * 10) / 10;
      libCall('mergeHeatmap', c.item.id, buckets);
    }
    w.heat = {};
    const t = ended ? mp.d : mp.t;
    const pos = StageRules.positionToSave(t, mp.d);
    if (pos !== null) libCall('savePosition', c.item.id, pos);
  }

  /* ── On screen: the name and the black sheet ─────────────────────── */

  function overlay(id, data, z) { if (mpv.alive()) quietly(mpv.command(Overlay.overlayCommand(id, data, z))); }

  /*
   * The name with the time beside it, lower left, and the pink progress
   * line along the top (player-lib/track-progress.js). Settings › Stage, "On
   * the Stage picture" (TrackProgress.stagePicture) says which of them show
   * and when: for pictureSeconds as a file starts and whenever the mouse
   * moves over the Stage window (mpv's mouse-pos), each only when its Appear
   * pill is on; a Stay pill keeps the time or the line on at rest (at full,
   * while the name fades on its own; with the time kept on it is drawn first,
   * the name after it, so the time never moves). Nothing: nothing drawn, not even on a mouse move. They fade in and
   * out in steps; while they show (or stay) the status tick draws them again
   * so the time and the line keep up. Pictures have no progress: only their
   * name shows, as before.
   */
  let tpCfg = null;        // TrackProgress.stagePicture, read at start and on a change
  const tpNow = () => tpCfg || (tpCfg = TrackProgress.stagePicture(cfg()));
  // The line's color: the theme's Second color the page sent (Stage setting lineColor).
  let lineColor = null;
  const lineColorNow = () => lineColor || (lineColor = cfg().lineColor || '');
  let tpFade = 0;          // the name and time left: 0 hidden .. 1 shown
  let tpDir = 0;           // 1 fading in, -1 fading out, 0 still
  let tpUntil = 0;         // shown until this time (now() clock)
  let tpTimer = null;
  let tpWithName = true;   // this showing includes the name
  let drawnLabel = '';     // what the name overlay shows now
  let drawnLine = '';      // what the line overlay shows now
  let mouseLast = null;    // mpv's last mouse-pos (the first one is where it was, not a move)

  /** How far along the file on screen is ({ frac, left, t, d }), or null (a picture, not loaded, length unknown). */
  function progressNow() {
    const c = cur;
    if (!c || !c.loaded || !isTimed(c.item)) return null;
    const fresh = !!c.tSeen;
    const d = fresh && mp.d > 0 ? mp.d : Number(c.item.duration) || 0;
    const t = fresh ? mp.t : Number(c.startPos) || 0;
    const p = TrackProgress.fileProgress(t, d);
    return p && { ...p, t, d };
  }

  /** Draw the name and the line as they should be now (only what changed goes to mpv). */
  function drawTrack() {
    if (!mpv.alive()) return;
    const c = cur;
    const ok = !!c && c.loaded && !hold && !finished && !waiting && !closing && !lockedNow();
    const p = ok ? progressNow() : null;
    const cw = Overlay.canvasWidth(mp.ow, mp.oh);
    // What may show at all; the fades say how much of it shows now.
    const s = TrackProgress.stageShows(tpNow(), { brief: true });
    const rest = TrackProgress.stageShows(tpNow(), { brief: false });
    const timeFade = rest.time ? 1 : tpFade;
    let label = '';
    if (ok) {
      const name = s.name && tpWithName && tpFade > 0 && !hideNames ? StageRules.nameText(c.item.filename) : '';
      const time = s.time && p && timeFade > 0 ? TrackProgress.timeText(p.t, p.d, tpNow().format) : '';
      // Stay on after: Time puts the time first, so it never moves as the name fades and goes.
      if (name || time) label = Overlay.nameEvent(name, tpFade, { left: time, canvasW: cw, leftFade: timeFade, timeFirst: rest.time });
    }
    let line = '';
    const lineFade = rest.line ? 1 : tpFade;
    if (p && s.line && lineFade > 0) line = Overlay.lineEvent(p.frac, { canvasW: cw, osdH: mp.oh, fade: lineFade, color: lineColorNow() });
    if (label !== drawnLabel) { drawnLabel = label; overlay(Overlay.NAME_ID, label, 0); syncSubLift(); }
    if (line !== drawnLine) { drawnLine = line; overlay(Overlay.PROGRESS_ID, line, Overlay.PROGRESS_Z); }
  }

  /** Fade the name and time left in (dir 1) or out (-1) from where they are, in steps. */
  function fadeTrack(dir) {
    const my = ++nameGen;
    tpDir = dir;
    const steps = Overlay.FADE_STEPS;
    const stepMs = Overlay.FADE_MS / steps;
    const from = tpFade;
    for (let i = 1; i <= steps; i++) {
      T.setTimeout(() => {
        if (my !== nameGen) return;
        tpFade = dir > 0 ? from + (1 - from) * (i / steps) : from * (1 - i / steps);
        if (i === steps) {
          tpFade = dir > 0 ? 1 : 0;
          tpDir = 0;
          if (dir > 0) armHide();
        }
        drawTrack();
      }, (i - 1) * stepMs);
    }
  }

  /** Fade out once tpUntil has passed (a mouse move meanwhile pushes it on). */
  function armHide() {
    T.clearTimeout(tpTimer);
    const my = nameGen;
    const check = () => {
      if (my !== nameGen) return;
      const wait = tpUntil - now();
      if (wait > 0) { tpTimer = T.setTimeout(check, wait); return; }
      fadeTrack(-1);
    };
    tpTimer = T.setTimeout(check, Math.max(0, tpUntil - now()));
  }

  /**
   * Show what is on (the name, the time, the line) for pictureSeconds.
   * start: a file starting (only with "As a file starts" on); otherwise the
   * mouse moved (only with "When the mouse moves" on). Nothing on: nothing.
   */
  function revealTrack({ start = false } = {}) {
    const s = tpNow();
    if (start ? !s.start : !s.mouse) return;
    const shows = TrackProgress.stageShows(s, { brief: true });
    if (!shows.name && !shows.time && !shows.line) return;
    const c = cur;
    if (!c || !c.loaded || hold || finished || waiting || closing || lockedNow()) return;
    tpWithName = shows.name;
    const showing = tpDir > 0 || (tpFade >= 1 && tpDir === 0);
    tpUntil = now() + (showing ? 0 : Overlay.FADE_MS) + s.seconds * 1000;
    if (showing) return;        // the hide timer looks at tpUntil again when it comes
    fadeTrack(1);
  }

  function clearName() {
    nameGen++;
    T.clearTimeout(tpTimer);
    tpFade = 0;
    tpDir = 0;
    tpUntil = 0;
    drawTrack();
  }

  function showName(item) {
    clearName();
    if (!item) return;
    revealTrack({ start: true });
  }

  let blackOn = false;
  function setBlack(on) {
    if (on) clearName();
    if (on === blackOn) return;
    blackOn = on;
    overlay(Overlay.BLACK_ID, on ? Overlay.blackEvent() : '', 10);
  }

  /* ── The countdown to the end (stage-countdown.js) ───────────────── */

  function countdownCfg(s) {
    const st = s || {};
    return { ...StageCountdown.settingsOf(st), imageSeconds: Number(st.imageSeconds) > 0 ? Number(st.imageSeconds) : 8 };
  }
  // Read once here and on a change (settings() reads the settings file).
  const cdNow = () => cdCfg || (cdCfg = countdownCfg(cfg()));

  /**
   * Clock seconds to the end of what Stage was handed, { left, about }, or
   * null when there is no end to count to: nothing on, finished, Repeat on,
   * or Control has not said the list is complete (a list still coming, or
   * one longer than it hands over).
   */
  function timeLeftNow() {
    const c = cur;
    if (!c || finished || repeat !== 'off' || !complete || lockedNow()) return null;
    let total = null, pos = 0;
    if (c.pic) {
      const pt = picTimes(c);
      total = pt.d; pos = pt.t;
    } else {
      // mpv's own time and length once this file has reported them; until
      // then the library's length and where mpv was told to start it (mpv
      // may still hold the file before's numbers). A file mpv moved on to by
      // itself starts at 0 whatever its saved spot: it was appended without one.
      const fresh = c.loaded && c.tSeen;
      const d = fresh && mp.d > 0 ? mp.d : Number(c.item.duration) || 0;
      total = d > 0 ? d : null;
      pos = fresh ? mp.t : Number(c.startPos) || 0;
    }
    const items = [{ type: 'video', duration: total }]
      .concat(upcoming.map(u => ({ type: u.media_type, duration: u.duration })));
    const r = PlaylistTime.timeLeft(items, { index: 0, position: pos, imageSeconds: cdNow().imageSeconds, speed: 1 });
    return { left: r.seconds, about: r.about };
  }

  /** Draw what the countdown says now (only when it changed). Hold and a lock show nothing. */
  function drawCountdown(tl) {
    const s = cdNow();
    const out = countdown.update({ left: tl ? tl.left : null, about: !!(tl && tl.about), at: now(), settings: s });
    // The last file has ended (waiting a moment for Control, then finished): nothing left to count.
    // "Nothing" on the Stage picture: no countdown or warnings either.
    const data = hold || lockedNow() || waiting || tpNow().nothing ? ''
      : Overlay.countdownEvent({ clock: out.clock, warning: out.warning, corner: s.countdownCorner, size: s.countdownSize });
    if (data === cdDrawn) return;
    cdDrawn = data;
    overlay(Overlay.COUNTDOWN_ID, data, Overlay.COUNTDOWN_Z);
  }

  function clearCountdown() {
    countdown.reset();
    if (cdDrawn) { cdDrawn = ''; overlay(Overlay.COUNTDOWN_ID, ''); }
  }

  /* ── Subtitles on Stage (stage-subs.js, mpv-subs.js) ─────────────── */

  let subsCfg = null;      // StageSubs.settingsOf, read at start and on a change
  const subsNow = () => subsCfg || (subsCfg = StageSubs.settingsOf(cfg()));
  // mpv keeps a track picked over IPC (sid, aid) for the files after it.
  // Invariant: a file never starts with a track selection inherited from the
  // file before it. Two guards keep it, and neither depends on timing:
  //  1. Once Vault has picked a track on this mpv, every file handed to mpv
  //     after is given sid=no / aid=auto of its own (fileOptions). The file
  //     already lined up is lined up again (touchTracks), and so is one whose
  //     append was still on its way when the first pick came (appendNext).
  //  2. As a file loads, sid / aid are set back for it (resetTracks), unless
  //     it was given them of its own and Vault has written neither since its
  //     options were made (a write still on its way may land on the new file).
  //     That step waits in the subtitles queue behind any write still going.
  let sidTouched = false;
  let aidTouched = false;
  let sidGen = 0;          // sid writes (a track picked or added) on this mpv so far
  let aidGen = 0;
  let subVisible = true;   // sub-visibility as mpv has it
  let subPosNow = Subs.REST_POS;
  let fileStyleKey = '';   // the look given to tracks built into a file ('' none yet)
  let fileBox = true;      // this mpv takes the background box (false once it refused it)
  let assBox = null;       // this mpv's libass draws the Dark box of Vault's tracks (null: not read yet)
  let subsChain = Promise.resolve();

  /** One subtitles step at a time, in order; a refusal or a throw ends only that step. */
  function subsStep(fn) {
    subsChain = subsChain.then(fn).catch(() => {});
    return subsChain;
  }
  const live = (c) => cur === c && !!c && !lockedNow() && !closing && mpv.alive();

  /** What a file is handed about its tracks now, made with its options (fileOptions): the write it is safe from, or -1. */
  const givenNow = () => ({ sid: sidTouched ? sidGen : -1, aid: aidTouched ? aidGen : -1 });

  /** A property of mpv's, read; a refusal or no answer is null. A string is cut as it arrives (a title may be megabytes). */
  const readProp = (name) => mpv.command(['get_property', name])
    .then(v => (typeof v === 'string' ? Subs.cutText(v, Subs.TRACK_TEXT_MAX) : v), () => null);

  /**
   * The file's tracks as mpv lists them, read a field at a time
   * (Subs.TRACK_FIELDS): never the whole track-list (a file's titles can make
   * that answer larger than the pipe takes) and never external-filename (the
   * whole text of a track Vault added). At most Subs.TRACKS_MAX tracks. The
   * reads go out together and are awaited as a group: the count, then every
   * track's type, then the fields of the subtitle and sound tracks. null when
   * the file changed (or Vault locked) meanwhile: the answers are dropped.
   */
  async function readTracks(c) {
    const count = await readProp('track-list/count');
    if (!live(c)) return null;
    const n = Number.isInteger(count) && count > 0 ? Math.min(count, Subs.TRACKS_MAX) : 0;
    if (!n) return [];
    const types = await Promise.all(Array.from({ length: n }, (_, i) => readProp(`track-list/${i}/type`)));
    if (!live(c)) return null;
    const rows = [];
    for (let i = 0; i < n; i++) {
      const fields = Object.prototype.hasOwnProperty.call(Subs.TRACK_FIELDS, types[i]) ? Subs.TRACK_FIELDS[types[i]] : null;
      if (fields) rows.push({ i, type: types[i], fields });
    }
    const vals = await Promise.all(rows.map(r => Promise.all(r.fields.map(f => readProp(`track-list/${r.i}/${f}`)))));
    if (!live(c)) return null;
    return rows.map((r, k) => {
      const t = { type: r.type };
      r.fields.forEach((f, j) => { t[f] = vals[k][j]; });
      return t;
    });
  }

  /**
   * Vault's own subtitles for a file, as lib.subtitles.info lists them (only
   * tracks a ref can name). Read only unlocked. null when they could not be
   * read (locked, no subtitles here, or the read failed).
   */
  function vaultInfo(id) {
    if (lockedNow()) return null;
    try {
      const sub = lib.subtitles;
      const v = sub && typeof sub.info === 'function' ? sub.info(id) : null;
      if (!v || !Array.isArray(v.tracks)) return null;
      return {
        tracks: v.tracks.filter(t => t && StageSubs.parseRef(StageSubs.vaultRef(t.lang))).map(t => ({ lang: t.lang, kind: t.kind })),
        sourceLang: typeof v.sourceLang === 'string' ? v.sourceLang : null,
      };
    } catch { return null; }
  }

  /** What the file has: mpv's list of its tracks and Vault's own subtitles (once it has loaded). */
  async function subsLoad(c) {
    if (!isTimed(c.item)) { c.subs = null; reportTracks(c); return; }
    const list = await readTracks(c);
    if (!list || !live(c)) return;
    const vault = vaultInfo(c.item.id) || { tracks: [], sourceLang: null };
    const file = Subs.tracksOf(list);
    // stray: a track of Vault's an add mpv answered with an error (or not in time) may have left behind.
    c.subs = { file: { subs: file.subs, audio: file.audio }, vault, pick: null, showing: null, vaultTrack: null, stray: false };
    await applySubs(c);
  }

  /**
   * A file has loaded: sid and aid set back for it (guard 2 above) when Vault
   * has written them on this mpv and the file was not given them of its own,
   * or a write came after its options were made. c.sidOff: mpv is known to
   * show no subtitles on this file.
   */
  function resetTracks(c) {
    const g = c.given || { sid: -1, aid: -1 };
    const sidOk = !sidTouched || (g.sid >= 0 && g.sid === sidGen);
    const aidOk = !aidTouched || (g.aid >= 0 && g.aid === aidGen);
    c.sidOff = sidTouched && sidOk;
    if (sidOk && aidOk) return;
    subsStep(async () => {
      if (!live(c)) return;
      if (!sidOk) {
        try { await mpv.set('sid', 'no'); if (cur === c) c.sidOff = true; } catch {}
      }
      if (!aidOk && live(c)) await mpv.set('aid', 'auto').catch(() => {});
    });
  }

  /** Whether mpv should draw subtitles now: never under Hold or after a lock. */
  function syncSubVisible() {
    if (!sidTouched || !mpv.alive()) return;
    const want = !hold && !lockedNow();
    if (want === subVisible) return;
    subVisible = want;
    quietly(mpv.set('sub-visibility', want));
  }

  /** Subtitles at the bottom move above the name while it shows (Place: Bottom). before: a track is about to show. */
  function syncSubLift(before = false) {
    const c = cur;
    if (!c || !c.subs || (!c.subs.showing && !before) || !mpv.alive()) return;
    const pos = Subs.liftPos(!!drawnLabel, subsNow().place);
    if (pos === subPosNow) return;
    subPosNow = pos;
    quietly(mpv.set('sub-pos', pos));
  }

  /** Vault is about to write sid or aid (a pick): the first time, the file already lined up gets sid=no / aid=auto of its own too. */
  function touchTracks(kind) {
    const first = kind === 'aid' ? !aidTouched : !sidTouched;
    if (kind === 'aid') {
      aidTouched = true;
      aidGen++;
    } else {
      sidTouched = true;
      sidGen++;
      // Before a track shows: hidden under Hold, and above the name if it is up.
      syncSubVisible();
      syncSubLift(true);
    }
    // (An append still on its way is checked when mpv answers it: appendNext.)
    if (first && next) {
      const e = next.entry;
      next = null;
      removeEntry(e).then(() => appendNext());
    }
  }

  /**
   * The look for tracks built into the file, given to mpv once (again when it
   * changes). Stops between its sets once the file c is no longer on Stage,
   * Vault locks or Stage closes; the look is then given whole next time.
   */
  async function applyFileStyle(c) {
    const st = subsNow();
    const key = `${st.size}|${st.place}|${st.look}|${fileBox}`;
    if (key === fileStyleKey) return;
    fileStyleKey = key;
    for (const [name, value] of Subs.fileStyle(st, { box: fileBox })) {
      if (!live(c)) { fileStyleKey = ''; return; }
      try { await mpv.set(name, value); } catch {
        // An mpv without the background box (older than Vault's newest): the outline look instead.
        if (name === 'sub-border-style' && fileBox) {
          fileBox = false;
          fileStyleKey = '';
          return applyFileStyle(c);
        }
      }
    }
    return undefined;
  }

  const readSid = () => mpv.command(['get_property', 'sid']).catch(() => undefined);
  const sidNone = (id) => id === false || id === 'no';

  /**
   * mpv answered a change of sid with an error, or not in time: it may have
   * made the change all the same, so what it shows is read back rather than
   * taken to be nothing. Not known: c.sidOff stays false, so Off still sends
   * sid=no.
   */
  async function sidBack(c) {
    const id = await readSid();
    if (!live(c)) return;
    c.subs.showing = null;
    if (sidNone(id)) { c.sidOff = true; return; }
    if (!Number.isInteger(id) || id <= 0) return;
    const vt = c.subs.vaultTrack;
    if (vt && vt.id === id) c.subs.showing = StageSubs.vaultRef(vt.lang);
    else if (c.subs.file.subs.some(t => t.id === id)) c.subs.showing = StageSubs.fileRef(id);
  }

  /**
   * Tracks of Vault's that an earlier add may have left in mpv (it answered
   * with an error or not in time, and the track went in all the same): taken
   * out before another is added, so the file never holds two. A track Vault
   * added is an external subtitle track (mpv loads none by itself,
   * --sub-auto=no), and they come last in the list.
   */
  async function removeStray(c) {
    const count = await readProp('track-list/count');
    if (!live(c) || !Number.isInteger(count) || count <= 0) return;
    const idx = [];
    for (let i = Math.max(0, count - 16); i < count; i++) idx.push(i);
    const rows = await Promise.all(idx.map(i => Promise.all(['type', 'external', 'id'].map(f => readProp(`track-list/${i}/${f}`)))));
    if (!live(c)) return;
    for (const [type, external, id] of rows) {
      if (type === 'sub' && external === true && Number.isInteger(id) && id > 0) await mpv.command(['sub-remove', id]).catch(() => {});
      if (!live(c)) return;
    }
    c.subs.stray = false;
  }

  /**
   * Put one track on screen (or none). want: the ref the rules picked, p
   * that parsed. true when it was a track of Vault's too long for Stage:
   * it is marked so (never sent to mpv) and the choice is made again.
   */
  async function showTrack(c, want, p) {
    let st = subsNow();
    if (p && p.source === 'vault' && assBox === null) {
      // Once per mpv: a libass too old to draw the one box (or a version not
      // read) gets Vault's tracks in the Outline look, as built-in tracks get
      // it when mpv refuses the background box.
      const v = await readProp('libass-version');
      if (!live(c)) return false;
      assBox = Subs.libassBox(v);
    }
    if (p && p.source === 'vault' && !assBox) st = { ...st, look: 'outline' };
    const styleKey = `${st.size}|${st.place}|${st.look}|${st.speakers}`;
    if (!p) {
      // Nothing to show. Once Vault has written sid on this mpv, sid=no goes
      // unless mpv is known to show nothing on this file: a pick or an add
      // mpv answered with an error may have gone through all the same.
      if (sidTouched && !c.sidOff) {
        try { await mpv.set('sid', 'no'); if (live(c)) c.sidOff = true; } catch {}
      }
      if (live(c)) c.subs.showing = null;
      return false;
    }
    if (p.source === 'file') {
      await applyFileStyle(c);
      if (!live(c) || c.subs.showing === want) return false;
      touchTracks('sid');
      c.sidOff = false;
      try { await mpv.set('sid', p.id); if (live(c)) c.subs.showing = want; } catch { await sidBack(c); }
      return false;
    }
    const vt = c.subs.vaultTrack;
    // A stale one (its text replaced or removed in Vault since: subsChanged) is never picked again.
    if (vt && !vt.stale && vt.lang === p.lang && vt.styleKey === styleKey) {
      if (c.subs.showing === want) return false;
      touchTracks('sid');
      c.sidOff = false;
      try { await mpv.set('sid', vt.id); if (live(c)) c.subs.showing = want; } catch { await sidBack(c); }
      return false;
    }
    let text = null;
    try { text = lib.subtitles && typeof lib.subtitles.text === 'function' && !lockedNow() ? lib.subtitles.text(c.item.id, p.lang) : null; } catch {}
    if (!live(c)) return false;
    let ass = null;
    if (typeof text === 'string') {
      ass = text.length > Subs.MAX_VTT_CHARS ? null : Subs.assTrack(parseVTT(text), st);
      text = null;
      if (ass === null) {
        // Too long for Stage (Subs.MAX_CUES, MAX_ASS_BYTES): never sent to
        // mpv. The menu lists it as a row that cannot be picked.
        const t = c.subs.vault.tracks.find(x => x.lang === p.lang);
        if (!t) return false;
        t.tooLong = true;
        if (c.subs.pick === want) c.subs.pick = null;
        return true;
      }
    }
    if (vt) {
      c.subs.vaultTrack = null;
      // Not taken out (or no answer): it is looked for again before the add below.
      await mpv.command(['sub-remove', vt.id]).catch(() => { c.subs.stray = true; });
      if (!live(c)) return false;
      if (c.subs.showing === StageSubs.vaultRef(vt.lang)) { c.subs.showing = null; c.sidOff = false; }
    }
    if (!ass) { c.subs.showing = null; return false; }
    if (c.subs.stray) { await removeStray(c); if (!live(c)) return false; }
    touchTracks('sid');
    c.sidOff = false;
    let failed = false;
    try {
      // In memory, never through a file: the text is handed straight to mpv.
      await mpv.command(['sub-add', `memory://${ass}`, 'select', 'Vault', p.lang]);
    } catch { failed = true; }
    ass = null;
    if (!live(c)) return false;
    // What shows now, read back whether or not mpv said the add went through.
    const id = await readSid();
    if (!live(c)) return false;
    c.subs.showing = null;
    if (Number.isInteger(id) && id > 0 && !c.subs.file.subs.some(t => t.id === id)) {
      // An external track: the one just added (mpv runs one client's commands in order).
      c.subs.vaultTrack = { lang: p.lang, styleKey, id };
      c.subs.showing = want;
    } else {
      if (Number.isInteger(id) && id > 0) c.subs.showing = StageSubs.fileRef(id);
      else if (sidNone(id)) c.sidOff = true;
      // Not shown as asked: a track may still have gone in (or went in with
      // an id not read back); it is taken out before the next add.
      if (failed || !sidNone(id)) c.subs.stray = true;
    }
    return false;
  }

  /** Vault's tracks the rules may pick: none too long for Stage. */
  const vaultUsable = (v) => ({ ...v, tracks: v.tracks.filter(t => !t.tooLong) });

  /** Put the track the rules pick on screen (or none), then tell Control. */
  function applySubs(c) {
    return subsStep(() => applyNow(c));
  }

  /** applySubs's step (run inside the subtitles queue). */
  async function applyNow(c) {
    if (!live(c) || !c.subs) return;
    // A copy of a track whose text Vault has replaced or removed goes first (subtitles on only).
    if (c.subs.vaultTrack && c.subs.vaultTrack.stale) {
      await dropStale(c);
      if (!live(c)) return;
    }
    // A track of Vault's too long for Stage: the rules pick again without it.
    for (let round = 0; round <= c.subs.vault.tracks.length; round++) {
      const want = StageSubs.choose({ settings: cfg(), vault: vaultUsable(c.subs.vault), file: c.subs.file, pick: c.subs.pick });
      const p = want ? StageSubs.parseRef(want) : null;
      const again = await showTrack(c, want, p);
      if (!live(c)) return;
      if (!again) break;
    }
    if (c.subs.showing) { syncSubVisible(); syncSubLift(); }
    reportTracks(c);
  }

  /**
   * mpv's copy of a track of Vault's whose text was replaced or removed since
   * it was added: taken out, so mpv never holds two and never keeps the old
   * text. Only while subtitles are on in Settings: Off sends nothing more (the
   * stale copy is hidden then, never picked again, and taken out the next time
   * subtitles show; mpv drops it anyway when the file changes).
   */
  async function dropStale(c) {
    const vt = c.subs.vaultTrack;
    if (!vt || !vt.stale || !subsNow().on) return;
    c.subs.vaultTrack = null;
    // Not taken out (or no answer): it is looked for again before the next add.
    await mpv.command(['sub-remove', vt.id]).catch(() => { if (cur === c && c.subs) c.subs.stray = true; });
    if (!live(c)) return;
    if (c.subs.showing === StageSubs.vaultRef(vt.lang)) { c.subs.showing = null; c.sidOff = false; }
  }

  /**
   * Vault's subtitles for a file changed (lib/subtitles/repo.js
   * onTracksChanged: a run finished, a track was edited, fixed or removed).
   * langs: the tracks whose text or kind changed, or null for any. Only the
   * file on Stage is looked at, and only once its tracks are known (before
   * that, subsLoad reads them as they are now): an id that is not on Stage
   * costs one comparison and reads nothing. A burst for the file comes to one
   * read, in the subtitles queue: changes that land while one is waiting join
   * it. Locked, closing or no mpv: nothing is read or sent.
   */
  function subsChanged(mediaId, langs = null) {
    if (!Number.isInteger(mediaId) || lockedNow() || closing || !mpv.alive()) return;
    const c = cur;
    if (!c || c.item.id !== mediaId || !c.subs) return;
    if (!Array.isArray(langs) || c.subsDirty === 'all') c.subsDirty = 'all';
    else {
      const d = c.subsDirty || new Set();
      for (const l of langs) if (typeof l === 'string' && StageSubs.parseRef(StageSubs.vaultRef(l))) d.add(l);
      c.subsDirty = d.size > 64 ? 'all' : d;
    }
    if (c.subsQueued) return;
    c.subsQueued = true;
    subsStep(() => refreshVault(c));
  }

  /** subsChanged's step: Vault's tracks read again, the choice made again and applied, the bar told. */
  async function refreshVault(c) {
    c.subsQueued = false;
    const dirty = c.subsDirty;
    c.subsDirty = null;
    if (!live(c) || !c.subs || !dirty) return;
    const changed = (lang) => dirty === 'all' || dirty.has(lang);
    const was = c.subs.vault.tracks;
    const fresh = vaultInfo(c.item.id);
    // Not read (the library would not answer): what Stage has stays as it is, never taken to be "none".
    if (!fresh) return;
    // Too long for Stage: kept for a track that did not change; a new or
    // replaced one is measured again when the rules pick it (as at file start).
    for (const t of fresh.tracks) {
      const old = was.find(x => x.lang === t.lang);
      if (old && old.tooLong === true && old.kind === t.kind && !changed(t.lang)) t.tooLong = true;
    }
    c.subs.vault = fresh;
    const vt = c.subs.vaultTrack;
    if (vt && (changed(vt.lang) || !fresh.tracks.some(t => t.lang === vt.lang))) vt.stale = true;
    await applyNow(c);
  }

  /**
   * The file's tracks, for the Stage bar's menu (only ever about the file on
   * Stage; no track titles while names are hidden). subsOn: subtitles on in
   * Settings. pick: the menu pick that holds for this file ('none' or a ref
   * among the rows), null when the rules choose or while subtitles are off.
   */
  function reportTracks(c) {
    if (cur !== c || !c || lockedNow() || closing) return;
    const s = cfg();
    const on = StageSubs.settingsOf(s).on;
    const rows = c.subs ? Subs.menuRows({ vault: c.subs.vault, file: c.subs.file, settings: s, showing: c.subs.showing, hideTitles: hideNames }) : { subs: [], audio: [] };
    const pick = on && c.subs ? StageSubs.pickHolds({ settings: s, vault: vaultUsable(c.subs.vault), file: c.subs.file, pick: c.subs.pick }) : null;
    report({ type: 'tracks', key: c.item.key, subs: rows.subs, audio: rows.audio, showing: !!(c.subs && c.subs.showing), subsOn: on, pick });
  }

  /**
   * A row picked in the Stage bar's menu: that track for this file (one it
   * has, from a source taken from, not too long), or None (StageSubs.NONE):
   * nothing for this file. Either lasts until the file changes. While
   * subtitles are off in Settings a pick is dropped: nothing shows then, and
   * the pick kept from before stays for when they are turned on again.
   */
  function pickSub(ref) {
    const c = cur;
    if (!c || !c.subs || !c.loaded) return;
    if (!StageSubs.settingsOf(cfg()).on) return;
    if (ref !== StageSubs.NONE) {
      const rows = Subs.menuRows({ vault: c.subs.vault, file: c.subs.file, settings: cfg() }).subs;
      if (!rows.some(r => r.ref === ref && !r.disabled)) return;
    }
    c.subs.pick = ref;
    applySubs(c);
  }

  /** A sound track picked in the menu: that one for this file (one mpv listed for it). */
  function pickAudio(id) {
    const c = cur;
    if (!c || !c.subs || !c.loaded || !c.subs.file.audio.some(a => a.id === id)) return;
    subsStep(async () => {
      if (!live(c)) return;
      touchTracks('aid');
      await mpv.set('aid', id);
      c.subs.file.audio = c.subs.file.audio.map(a => ({ ...a, selected: a.id === id }));
    }).then(() => { if (live(c)) applySubs(c); });
  }

  function applySound() {
    if (!mpv.alive()) return;
    quietly(mpv.set('volume', Math.round(Math.max(0, Math.min(1, volume)) * 100)));
    quietly(mpv.set('mute', !!(muted || hold || locked || forceMute)));
  }

  /* ── Pictures: their own timer ───────────────────────────────────── */

  function picStart(c) {
    if (!c || !c.pic) return;
    T.clearTimeout(c.pic.timer);
    if (repeat === 'one' || hold || paused || lockedNow()) return;
    c.pic.start = now();
    c.pic.timer = T.setTimeout(() => { if (cur === c) pictureDone(c); }, c.pic.left);
  }
  function picPause(c) {
    if (!c || !c.pic || !c.pic.start) return;
    T.clearTimeout(c.pic.timer);
    c.pic.left = Math.max(0, c.pic.left - (now() - c.pic.start));
    c.pic.start = 0;
  }
  function picTimes(c) {
    const d = c.pic.ms / 1000;
    const left = c.pic.start ? Math.max(0, c.pic.left - (now() - c.pic.start)) : c.pic.left;
    return { t: (c.pic.ms - left) / 1000, d, running: !!c.pic.start };
  }

  /** A picture's time is up: on to the file mpv has next, or wait for one. */
  function pictureDone(c) {
    if (cur !== c || lockedNow()) return;
    if (repeat === 'one') { c.pic.left = c.pic.ms; picStart(c); return; }
    if (next) { quietly(mpv.command(['playlist-next', 'force'])); return; }
    endOfFile();
  }

  async function gifLoop(path, item) {
    try {
      const st = await fs.promises.stat(path);
      if (st.size > GIF_MAX_BYTES) return Number(item.duration) || 0;
      const buf = await readFile(path);
      return StageRules.gifLoopSeconds(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)) || Number(item.duration) || 0;
    } catch { return Number(item.duration) || 0; }
  }

  /* ── Loading ─────────────────────────────────────────────────────── */

  let loudOn = null;       // Even out loudness as the files in mpv were given it (null: none yet)

  /** Even out loudness: the gain for this file in dB (0 when off or not measured). */
  function gainOf(item) {
    if (!isTimed(item) || cfg().evenLoudness === false || typeof lib.loudnessGain !== 'function' || lockedNow()) return 0;
    try {
      const g = lib.loudnessGain(item.id);
      return Number.isFinite(g) ? g : 0;
    } catch { return 0; }
  }
  function gainOptions(g) {
    if (!g) return {};
    return volumeGain ? { 'volume-gain': g.toFixed(1) } : { af: `lavfi=[volume=${g.toFixed(1)}dB]` };
  }

  function fileOptions(item, { startAt = 0 } = {}) {
    loudOn = cfg().evenLoudness !== false;           // what the files in mpv were given
    const o = gainOptions(gainOf(item));
    if (isTimed(item) && startAt > 0.5) o.start = startAt.toFixed(2);
    if (repeat === 'one' && !isPicture(item)) o['loop-file'] = 'inf';
    if (item.media_type === 'gif') o['loop-file'] = 'inf';
    // A track Vault picked for a file before stays with that file (guard 1,
    // Subtitles on Stage). givenNow() says what these options hold.
    if (sidTouched) o.sid = 'no';
    if (aidTouched) o.aid = 'auto';
    return o;
  }

  function armLoadTimeout(c) {
    T.clearTimeout(c.loadTimer);
    c.loadTimer = T.setTimeout(() => {
      if (cur !== c || c.loaded || lockedNow()) return;
      report({ type: 'skipped', key: c.item.key, reason: 'it took too long to start' });
      cur = null;
      toyFile(null);
      quietly(mpv.command(['stop']));
      advance();
    }, LOAD_TIMEOUT_MS);
  }

  /**
   * Put `item` on screen now (mpv replaces what it plays). auto: Stage moved
   * on by itself (Control is told so). false when its path cannot be read.
   */
  async function play(item, { auto = false, startPaused = false } = {}) {
    const p = pathFor(item);
    if (!p.ok) return false;
    const my = ++gen;
    finished = false;
    waiting = false;
    T.clearTimeout(waitTimer);
    if (cur) { saveWatch(cur); dropCurrent(); }
    next = null;
    const opts = fileOptions(item, { startAt: item.startAt || 0 });
    const c = { item, entry: null, loaded: false, startedSent: false, auto, watch: newWatch(), pic: null, loadTimer: null, path: p.path, startPos: Number(opts.start) || 0, given: givenNow() };
    cur = c;
    toyFile(item);
    if (isPicture(item)) {
      const loop = item.media_type === 'gif' ? await gifLoop(p.path, item) : 0;
      if (my !== gen) return true;
      const ms = StageRules.pictureMs(item, cfg().imageSeconds, loop);
      c.pic = { ms, left: ms, start: 0, timer: null };
    }
    paused = !!startPaused;
    try {
      await mpv.set('pause', paused || hold);
      const r = await mpv.loadfile(p.path, 'replace', opts);
      if (my !== gen) return true;
      if (c.entry === null) c.entry = r && Number.isInteger(r.playlist_entry_id) ? r.playlist_entry_id : null;
    } catch {
      if (my !== gen) return true;
      cur = null;
      toyFile(null);
      return false;
    }
    armLoadTimeout(c);
    appendNext();
    return true;
  }

  function dropCurrent() {
    if (!cur) return;
    T.clearTimeout(cur.loadTimer);
    if (cur.pic) T.clearTimeout(cur.pic.timer);
    if (cur.watch.dwell) T.clearTimeout(cur.watch.dwell);
    cur = null;
    toyFile(null);
  }

  /**
   * Line up the first upcoming file that can be read as mpv's next entry.
   * Control may send a new list while mpv is still answering the append (an
   * Up next edit just as a file ends): the answer is then checked against
   * the list as it is now, and an entry for a file that is no longer first is
   * taken out again and the new first file lined up instead, so mpv never
   * moves on to a file the list has dropped. (Before, the edit was lost: the
   * append in flight won, and the stale file played.)
   */
  let appending = false;
  let appendAgain = false;
  async function appendNext() {
    if (appending) { appendAgain = true; return; }
    if (!cur || lockedNow() || repeat === 'one' || next) return;
    appending = true;
    const my = gen;
    try {
      do {
        appendAgain = false;
        while (upcoming.length && !next && repeat !== 'one') {
          const item = upcoming[0];
          const p = pathFor(item);
          if (!p.ok) {
            upcoming.shift();
            toyUpcoming();
            report({ type: 'skipped', key: item.key, reason: p.reason || 'it can’t be played', ...(p.failed ? { failed: true } : {}) });
            continue;
          }
          const opts = fileOptions(item);
          const given = givenNow();
          const r = await mpv.loadfile(p.path, 'append', opts);
          const entry = r && Number.isInteger(r.playlist_entry_id) ? r.playlist_entry_id : null;
          if (my !== gen || !cur) { if (entry !== null) removeEntry(entry); return; }
          // The list as it is now: still this file first (maybe under Control's newer key)?
          // And a first track pick while mpv was answering: the entry lacks its
          // own sid=no / aid=auto (Subtitles on Stage, guard 1), so it goes in again.
          const head = upcoming[0];
          const stale = (sidTouched && given.sid < 0) || (aidTouched && given.aid < 0);
          if (!head || head.id !== item.id || repeat === 'one' || next || stale) {
            if (entry !== null) await removeEntry(entry);
            if (my !== gen || !cur) return;
            continue;
          }
          next = { item: head, entry, given };
        }
      } while (appendAgain && !next && my === gen && cur);
    } catch { /* mpv gone: its exit is handled elsewhere */ } finally { appending = false; appendAgain = false; }
  }

  async function removeEntry(entry) {
    try {
      const list = await mpv.command(['get_property', 'playlist']);
      const i = Array.isArray(list) ? list.findIndex(e => e && e.id === entry) : -1;
      if (i >= 0 && !(list[i].current || list[i].playing)) await mpv.command(['playlist-remove', i]);
    } catch {}
  }

  /** Control lined up something new: the appended entry follows it. */
  async function reconcileNext() {
    if (repeat === 'one') {
      if (next) { const e = next.entry; next = null; await removeEntry(e); }
      return;
    }
    if (next) {
      const head = upcoming[0];
      if (head && head.id === next.item.id) { next.item = head; return; }   // the same file, Control's newest key
      const e = next.entry;
      next = null;
      await removeEntry(e);
    }
    appendNext();
  }

  /* ── Moving on ───────────────────────────────────────────────────── */

  /** The file on screen is done and mpv has nothing next: Control may be a moment behind. */
  function endOfFile() {
    if (lockedNow() || closing) return;
    if (upcoming.length) { advance(); return; }
    if (waiting || finished) return;
    waiting = true;
    sendStatus(true);
    const my = gen;
    T.clearTimeout(waitTimer);
    waitTimer = T.setTimeout(() => {
      if (my !== gen || !waiting || upcoming.length) return;
      finish();
    }, WAIT_UPCOMING_MS);
  }

  function finish() {
    waiting = false;
    finished = true;
    if (cur) { saveWatch(cur, { ended: true }); dropCurrent(); }
    next = null;
    clearName();
    quietly(mpv.command(['stop']));
    report({ type: 'finished' });
    sendStatus(true);
  }

  /** Play the first upcoming file that can play; the end when there is none. */
  async function advance() {
    if (lockedNow() || closing) return;
    T.clearTimeout(waitTimer);
    waiting = false;
    while (upcoming.length) {
      const item = upcoming.shift();
      if (await play(item, { auto: true })) return;
      report({ type: 'skipped', key: item.key, reason: 'it can’t be played', ...(failedIds.has(item.id) ? { failed: true } : {}) });
    }
    toyUpcoming();
    endOfFile();
  }

  /* ── mpv's events ────────────────────────────────────────────────── */

  /** at: when the message arrived (ms on clock.timeNow), stamped by mpv-host.js; now when not given. */
  function onEvent(msg, at) {
    if (!msg || typeof msg.event !== 'string') return;
    // The clock first, with the arrival time (seek and playback-restart matter only to it).
    clock.feed(msg, Number.isFinite(at) ? at : clock.timeNow());
    switch (msg.event) {
      case 'property-change': onProperty(msg.name, msg.data); break;
      case 'start-file': onStartFile(msg.playlist_entry_id); break;
      case 'file-loaded': onFileLoaded(); break;
      case 'end-file': onEndFile(msg); break;
      default: break;
    }
  }

  function onProperty(name, v) {
    switch (name) {
      case 'time-pos':
        mp.t = Number.isFinite(v) ? v : 0;
        if (cur && cur.loaded && Number.isFinite(v)) cur.tSeen = true;    // its own time now (the countdown)
        trackWatch(cur);
        break;
      case 'duration': mp.d = Number.isFinite(v) ? v : 0; break;
      // The window's size in pixels: the canvas width and the line's 3 px (mpv-overlay.js).
      case 'osd-width': mp.ow = Number.isFinite(v) ? v : 0; break;
      case 'osd-height': mp.oh = Number.isFinite(v) ? v : 0; break;
      // The mouse moved over the Stage window: the name, time left and line
      // come back. The first value is only where the mouse was.
      case 'mouse-pos': {
        if (!v || typeof v !== 'object') break;
        const prev = mouseLast;
        mouseLast = { x: v.x, y: v.y };
        if (prev && v.hover === true && (prev.x !== v.x || prev.y !== v.y)) revealTrack();
        break;
      }
      case 'pause': mp.pause = v === true; break;
      case 'idle-active': mp.idle = v === true; break;
      case 'eof-reached':
        mp.eof = v === true;
        // keep-open: the last frame stays up, paused, and nothing is next.
        // (With a file lined up mpv moves on by itself and this never comes.)
        if (mp.eof && cur && cur.loaded && isTimed(cur.item) && repeat !== 'one' && !next && !lockedNow()) {
          saveWatch(cur, { ended: true });
          endOfFile();
        }
        break;
      default: break;
    }
  }

  function onStartFile(entry) {
    if (lockedNow()) return;
    if (cur && entry === cur.entry) return;               // the file Vault just loaded
    // Its start can come before mpv's answer to the loadfile that asked for it.
    if (cur && cur.entry === null && !cur.loaded && !(next && entry === next.entry)) { cur.entry = entry; return; }
    if (next && entry === next.entry) {
      // mpv moved on by itself to the file lined up.
      if (cur) { saveWatch(cur, { ended: true }); dropCurrent(); }
      const item = next.item;
      const given = next.given;
      next = null;
      const i = upcoming.findIndex(u => u.key === item.key);
      upcoming = i >= 0 ? upcoming.slice(i + 1) : upcoming.filter(u => u.key !== item.key);
      finished = false;
      waiting = false;
      T.clearTimeout(waitTimer);
      gen++;
      const c = { item, entry, loaded: false, startedSent: false, auto: true, watch: newWatch(), pic: null, loadTimer: null, startPos: 0, given };
      cur = c;
      toyFile(item);
      if (isPicture(item)) {
        const ms = StageRules.pictureMs(item, cfg().imageSeconds, 0);
        c.pic = { ms, left: ms, start: 0, timer: null };
        // A GIF's real loop length, read once it is on (it rarely changes the time).
        if (item.media_type === 'gif') {
          const p = pathFor(item);
          if (p.ok) gifLoop(p.path, item).then((loop) => {
            if (cur !== c || !c.pic || !loop) return;
            const ms2 = StageRules.pictureMs(item, cfg().imageSeconds, loop);
            const used = c.pic.ms - (c.pic.start ? Math.max(0, c.pic.left - (now() - c.pic.start)) : c.pic.left);
            c.pic.ms = ms2;
            c.pic.left = Math.max(0, ms2 - used);
            if (c.pic.start) { picPause(c); picStart(c); }
          });
        }
      }
      armLoadTimeout(c);
      // Said at once, not when the file has loaded: from this moment Stage is
      // playing this file, and Control's next upcoming list must be for it
      // (the hub then drops an answer still meant for the file before).
      c.startedSent = true;
      report({ type: 'started', key: item.key, auto: true });
      appendNext();
    }
  }

  function onFileLoaded() {
    const c = cur;
    if (!c || c.loaded || lockedNow()) return;
    c.loaded = true;
    T.clearTimeout(c.loadTimer);
    mp.eof = false;
    if (!hold) { setBlack(false); showName(c.item); }
    if (c.pic) picStart(c);
    if (isPicture(c.item)) {
      // A picture counts as seen after a short look, as in the player.
      c.watch.dwell = T.setTimeout(() => { if (cur === c && !hold) libCall('recordView', c.item.id, 0); }, StageRules.DWELL_MS);
    }
    if (!c.startedSent) {
      c.startedSent = true;
      report({ type: 'started', key: c.item.key, auto: c.auto });
    }
    sendStatus(true);
    if (isTimed(c.item)) resetTracks(c);
    subsLoad(c).catch(() => {});
  }

  function onEndFile(msg) {
    const entry = msg.playlist_entry_id;
    if (lockedNow()) return;
    if (!cur || entry !== cur.entry) return;
    const reason = msg.reason;
    if (reason === 'error' || (reason === 'eof' && !cur.loaded)) {
      // Never shown at all: this mpv cannot play it. (One that stopped part way is tried again another time.)
      const failed = !cur.loaded;
      if (failed && Number.isInteger(cur.item.id) && failedIds.size < 10000) failedIds.add(cur.item.id);
      report({ type: 'skipped', key: cur.item.key, reason: cur.loaded ? 'it stopped playing' : 'it can’t be played', ...(failed ? { failed: true } : {}) });
      const hadNext = !!next;
      dropCurrent();
      if (!hadNext) advance();        // with a next entry mpv starts it by itself
      return;
    }
    if (reason === 'eof') {
      saveWatch(cur, { ended: true });
      if (!next) endOfFile();
    }
  }

  /* ── Status reports ──────────────────────────────────────────────── */

  function stateNow() {
    if (finished || !cur) return 'black';
    if (waiting) return 'waiting';
    if (!cur.loaded) return 'loading';
    if (cur.pic) return 'picture';
    return mp.pause ? 'paused' : 'playing';
  }

  function sendStatus(force = false) {
    if (lockedNow() || closing) return;
    let t = 0, d = 0, p = true;
    const c = cur;
    if (c && c.pic) { const pt = picTimes(c); t = pt.t; d = pt.d; p = !pt.running; }
    else if (c) { t = mp.t; d = mp.d || Number(c.item.duration) || 0; p = mp.pause; }
    const state = stateNow();
    const tl = timeLeftNow();
    drawCountdown(tl);
    drawTrack();          // the time left and the line keep up (only a change is sent)
    const body = {
      type: 'status', key: c ? c.item.key : null, state,
      t: Math.round(t * 10) / 10, d: Math.round(d * 10) / 10, paused: p || hold, hold,
      left: tl ? tl.left : null, about: !!(tl && tl.about),
    };
    const sig = JSON.stringify(body);
    if (!force && sig === lastStatus) return;
    lastStatus = sig;
    report(body);
    // Auto-lock: a playing Stage (not paused, not on Hold, not black) is someone being there.
    if (!body.paused && (state === 'playing' || state === 'picture') && now() - lastTouch > TOUCH_EVERY_MS) {
      lastTouch = now();
      libCall('touch');
    }
  }

  function startStatus() {
    if (statusTimer) return;
    statusTimer = T.setInterval(() => sendStatus(false), STATUS_MS);
    if (statusTimer && statusTimer.unref) statusTimer.unref();
  }
  function stopStatus() { if (statusTimer) { T.clearInterval(statusTimer); statusTimer = null; } }

  /* ── Commands from Control (through the hub) ─────────────────────── */

  async function load(c) {
    upcoming = (c.upcoming || []).slice();
    repeat = c.repeat || 'off';
    complete = c.complete === true;
    // A file picked by hand starts a new countdown run (stage-countdown.js).
    countdown.reset();
    const startPaused = c.paused === true;
    if (hold) holdWasPlaying = !startPaused;
    // Sent on purpose (picked, or the queue landed on it): mpv gets another go at it.
    failedIds.delete(c.item.id);
    if (await play(c.item, { auto: false, startPaused })) return;
    report({ type: 'skipped', key: c.item.key, reason: 'it can’t be played' });
    cur = null;
    toyFile(null);
    advance();
  }

  function setUpcoming(c) {
    upcoming = (c.upcoming || []).slice();
    toyUpcoming();
    complete = c.complete === true;
    const was = repeat;
    repeat = c.repeat || repeat;
    if (was !== repeat && cur && isTimed(cur.item)) quietly(mpv.set('loop-file', repeat === 'one' ? 'inf' : 'no'));
    if ((waiting || finished) && upcoming.length && !lockedNow()) {
      if (finished && !hold) setBlack(false);
      advance();
      return;
    }
    if (was === 'one' && repeat !== 'one' && cur && cur.pic && !cur.pic.start) picStart(cur);
    reconcileNext();
  }

  function doPlay() {
    if (!cur) return;
    paused = false;
    if (hold) { holdWasPlaying = true; return; }
    if (cur.pic) picStart(cur);
    else {
      if (mp.eof) quietly(mpv.command(['seek', 0, 'absolute+exact']));
      quietly(mpv.set('pause', false));
    }
    sendStatus(true);
  }

  function doPause() {
    if (!cur) return;
    paused = true;
    if (hold) { holdWasPlaying = false; return; }
    if (cur.pic) picPause(cur);
    else { quietly(mpv.set('pause', true)); saveWatch(cur); }
    sendStatus(true);
  }

  function seek(t) {
    if (!cur || !isTimed(cur.item)) return;
    const d = mp.d;
    const at = Math.max(0, d > 0 ? Math.min(d - 0.05, t) : t);
    quietly(mpv.command(['seek', at, 'absolute+exact']));
    waiting = false;
    sendStatus(true);
  }

  function setHold(on) {
    if (on === hold) return;
    hold = on;
    clock.suspend('hold', on);
    toyCall('setHold', on);
    if (on) {
      holdWasPlaying = !!cur && (cur.pic ? !!cur.pic.start : !mp.pause);
      if (cur && cur.pic) picPause(cur);
      if (mpv.alive()) quietly(mpv.set('pause', true));
      if (cur) saveWatch(cur);
      setBlack(true);
      syncSubVisible();
    } else {
      setBlack(false);
      syncSubVisible();
      if (cur && !finished) {
        if (holdWasPlaying) {
          paused = false;
          if (cur.pic) picStart(cur); else quietly(mpv.set('pause', false));
        }
      }
    }
    applySound();
    sendStatus(true);
  }

  function setVolume(c) {
    volume = c.volume;
    muted = c.muted === true;
    applySound();
  }

  function setPrivacy(on) {
    hideNames = !!on;
    toyCall('setPrivacy', hideNames);     // the toy's name too ("Toy")
    // The tracks of the file on Stage again: track titles go with the names (mpv-subs.js menuRows).
    if (cur && cur.subs) reportTracks(cur);
    if (!hideNames) return;
    clearName();
    const blank = (it) => { if (it) it.filename = ''; };
    if (cur) blank(cur.item);
    if (next) blank(next.item);
    upcoming.forEach(blank);
  }

  function settingsChanged(s) {
    if (!mpv.alive() || !s) return;
    if (s.windowName) quietly(mpv.set('title', titleArg(s.windowName)));
    if (Number.isFinite(s.cursorSeconds)) quietly(mpv.set('cursor-autohide', Math.max(1, Math.min(60, Math.round(s.cursorSeconds))) * 1000));
    tpCfg = TrackProgress.stagePicture(s);
    lineColor = s.lineColor || '';
    // What shows on the picture changed: drawn again at once. Nothing: all
    // gone. With the name and its start moment off, a moment showing ends, as
    // 3.12.0 did with "Show the name" off (what stays on is drawn again).
    if (tpCfg.nothing || (!tpCfg.name && !tpCfg.start)) clearName();
    else drawTrack();
    loudnessChanged(s.evenLoudness !== false);
    // The countdown's settings: drawn again at once (turned off: gone).
    cdCfg = countdownCfg(s);
    if (!lockedNow() && !closing) drawCountdown(timeLeftNow());
    // Subtitles on Stage: the track picked again, in the new look.
    subsCfg = StageSubs.settingsOf(s);
    if (cur && cur.subs && !lockedNow() && !closing) applySubs(cur);
    // The toy on Stage: anything it uses changed: stopped, then on again with the new ones.
    toyCall('settingsChanged', s);
  }

  /**
   * Even out loudness switched while Stage is open. The file playing gets its
   * new gain as a file-local option (so it never carries into the files
   * after it), and the file already lined up in mpv's playlist is put there
   * again with the right per-file option.
   */
  async function loudnessChanged(on) {
    if (loudOn === null) { loudOn = on; return; }     // nothing handed to mpv yet
    if (on === loudOn) return;
    loudOn = on;
    if (cur && isTimed(cur.item)) {
      const g = gainOf(cur.item);
      if (volumeGain) quietly(mpv.set('file-local-options/volume-gain', g));
      else quietly(mpv.set('file-local-options/af', g ? `lavfi=[volume=${g.toFixed(1)}dB]` : ''));
    }
    if (next && isTimed(next.item)) {
      const e = next.entry;
      next = null;
      await removeEntry(e);
      appendNext();
    }
  }

  /** One command from the hub (already checked there). */
  function command(c) {
    if (!c || lockedNow()) return;
    switch (c.type) {
      case 'load': load(c); break;
      case 'upcoming': setUpcoming(c); break;
      case 'play': doPlay(); break;
      case 'pause': doPause(); break;
      case 'seek': seek(c.t); break;
      case 'hold': setHold(!!c.on); break;
      case 'volume': setVolume(c); break;
      case 'privacy': setPrivacy(c.hideNames === true); break;
      // A pick for the file the menu was drawn for: one that arrives after
      // another file has started is dropped, never applied to the new one.
      case 'subs': if (cur && c.key === cur.item.key) pickSub(c.ref); break;
      case 'audio': if (cur && c.key === cur.item.key) pickAudio(c.id); break;
      // The Stage bar's toy menu: Pause the toy, or try the app again.
      case 'toy': toyCall('command', c); break;
      default: break;
    }
  }

  /* ── Lifecycle ───────────────────────────────────────────────────── */

  /** mpv is up: sound and session from the hub. */
  function started(session = {}) {
    closing = false;
    locked = false;
    volume = Number.isFinite(session.volume) ? session.volume : 1;
    muted = session.muted === true;
    hold = session.hold === true;
    hideNames = session.hideNames === true;
    finished = false;
    blackOn = false;
    complete = session.complete === true;
    clock.suspend('closing', false);
    clock.suspend('lock', false);
    clock.suspend('hold', hold);
    // What this mpv refused to report (mpv-host.js): audio-pts missing runs the clock from time-pos.
    if (Array.isArray(mpv.unobserved)) clock.unavailable(mpv.unobserved);
    cdCfg = null;
    cdDrawn = '';
    countdown.reset();
    tpCfg = null;
    lineColor = null;
    tpFade = 0;
    tpDir = 0;
    drawnLabel = '';
    drawnLine = '';
    mouseLast = null;
    resetSubs();
    if (hold) setBlack(true);
    applySound();
    startStatus();
  }

  /** A new mpv (or none): it has picked no track and drawn no subtitles yet. */
  function resetSubs() {
    subsCfg = null;
    sidTouched = false;
    aidTouched = false;
    subVisible = true;
    subPosNow = Subs.REST_POS;
    fileStyleKey = '';
    fileBox = true;
    assBox = null;
    subsChain = Promise.resolve();
  }

  /** Vault locked: black at once, the file unloaded, nothing read or written. */
  function lock() {
    locked = true;
    toyCall('lock', true);               // the toy stops first, before anything else moves
    clock.suspend('lock', true);
    clock.suspend('hold', true);
    gen++;
    T.clearTimeout(waitTimer);
    waiting = false;
    if (cur) dropCurrent();
    next = null;
    upcoming = [];
    toyUpcoming();
    hold = true;
    nameGen++;
    if (mpv.alive()) {
      blackOn = false;
      setBlack(true);
      quietly(mpv.command(['stop']));
      quietly(mpv.set('mute', true));
      overlay(Overlay.NAME_ID, '');
      overlay(Overlay.PROGRESS_ID, '');
      drawnLabel = '';
      drawnLine = '';
      clearCountdown();
      syncSubVisible();
    }
  }

  /**
   * Unlocked: the file that was on comes back paused under Hold (Hold off
   * plays it again if it was playing: the hub keeps that as session.resume).
   */
  function unlock(session = {}) {
    locked = false;
    hold = true;
    clock.suspend('lock', false);
    toyCall('setHold', true);
    toyCall('lock', false);
    holdWasPlaying = session.resume === true;
    applySound();
    countdown.reset();
    if (session.current) {
      const at = session.status && session.status.key === session.current.key ? session.status.t : session.current.startAt;
      upcoming = (session.upcoming || []).slice();
      repeat = session.repeat || 'off';
      complete = session.complete === true;
      play({ ...session.current, startAt: at || 0 }, { auto: false, startPaused: true }).then((ok) => {
        if (!ok) { cur = null; toyFile(null); finished = true; sendStatus(true); }
      });
    } else {
      finished = true;
      sendStatus(true);
    }
  }

  /** Before mpv is asked to quit: the spot is saved, nothing more is reported. */
  function closingNow() {
    toyCall('closing');                  // the toy stops at once (Stop, twice)
    if (cur) saveWatch(cur);
    closing = true;
    clock.suspend('closing', true);
    stopStatus();
    nameGen++;
  }

  /** mpv went away (closed or crashed): forget everything. */
  function stopped() {
    toyCall('gone');                     // mpv closed or crashed: the toy stops, its driver ends
    clock.lost();
    stopStatus();
    T.clearTimeout(waitTimer);
    if (cur) dropCurrent();
    next = null;
    upcoming = [];
    toyUpcoming();
    waiting = false;
    finished = false;
    nameGen++;
    complete = false;
    cdDrawn = '';
    countdown.reset();
    tpFade = 0;
    tpDir = 0;
    drawnLabel = '';
    drawnLine = '';
    mouseLast = null;
    resetSubs();
  }

  /** Where Stage is, for the hand-back to the mini player. */
  function position() {
    if (!cur) return { key: null, t: 0, paused: true };
    if (cur.pic) return { key: cur.item.key, t: 0, paused: !cur.pic.start };
    return { key: cur.item.key, t: mp.t, paused: mp.pause || hold };
  }

  /** lib/beats stored, replaced or removed a file's beats: the toy follows the new ones (only the file on Stage). */
  function beatsChanged(mediaId) {
    if (!Number.isInteger(mediaId) || lockedNow() || closing) return;
    toyCall('beatsChanged', mediaId);
  }

  return {
    onEvent, command, started, lock, unlock, closingNow, stopped, position, settingsChanged, sendStatus, subsChanged, beatsChanged,
    /** The playback clock (clock.js): now(), onChange(fn). Read only; the engine feeds it. */
    clock,
    _state: () => ({
      cur: cur && { key: cur.item.key, id: cur.item.id, entry: cur.entry, loaded: cur.loaded, pic: cur.pic && { ...cur.pic, timer: undefined } },
      next: next && { key: next.item.key, id: next.item.id, entry: next.entry },
      upcoming: upcoming.map(u => u.key), repeat, paused, hold, holdWasPlaying, finished, waiting, locked, volume, muted, hideNames, blackOn, mp: { ...mp },
      complete, countdown: cdDrawn, timeLeft: timeLeftNow(), failed: [...failedIds],
      track: { fade: tpFade, label: drawnLabel, line: drawnLine },
      subs: {
        showing: cur && cur.subs ? cur.subs.showing : null, pick: cur && cur.subs ? cur.subs.pick : null,
        vaultTrack: cur && cur.subs && cur.subs.vaultTrack ? { ...cur.subs.vaultTrack } : null,
        sidOff: cur ? cur.sidOff === true : null, stray: cur && cur.subs ? cur.subs.stray : null,
        tooLong: cur && cur.subs ? cur.subs.vault.tracks.filter(t => t.tooLong).map(t => t.lang) : [],
        sidTouched, aidTouched, visible: subVisible, pos: subPosNow, fileBox, assBox,
      },
      clock: clock.state(),
    }),
    _subsIdle: () => subsChain,
  };
}

module.exports = { createEngine, STATUS_MS, WAIT_UPCOMING_MS, LOAD_TIMEOUT_MS, SAVE_EVERY_S };
