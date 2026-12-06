/**
 * Beats on the server: finds a file's beats with no browser, so the Stage
 * (an mpv window the server drives) can show and follow them. Same detector
 * as the player's beat bar (player-lib/beat-detect.js); the energy curve is
 * kept per file (lib/beats/store.js) and beats for any sensitivity are picked
 * from it on request.
 *
 *   info(id)              { status, progress } (+ error / reason), never reads while locked
 *                         status: 'none' | 'queued' | 'running' | 'ready' | 'nobeats' | 'error'
 *                         'nobeats': analysed, nothing to follow (no audio stream, or silence)
 *   ensure(id, {retry})   analyse when there is no curve yet; returns info(id).
 *                         Idempotent: a queued or running file is not queued again.
 *                         A file that failed stays 'error' until ensure(id, { retry: true }).
 *                         Pictures (and ids not in the library) are refused: status 'none'
 *                         with reason 'not-media' / 'not-in-library', nothing queued.
 *   beats(id, sens)       seconds (sorted) for sensitivity 1..10 (default 2.0, clamped to the
 *                         range), [] for 'nobeats', null when not ready or locked
 *   onChanged(fn)         fn(id) when a file's curve is stored, replaced or removed
 *   ahead(ids)            the look-ahead: files to analyse in the background, in this
 *                         order, replacing any earlier list (Stage's next files, so a
 *                         file's beats are ready when it comes on). [] cancels.
 *
 * Two lanes, in memory only: a restart forgets the queue (nothing half-made
 * is ever stored, so there is nothing to clean up). Progress is read by
 * polling info().
 *   - foreground: what ensure() asks for (the file playing now), one at a time,
 *     always before any look-ahead file that has not started;
 *   - background: one look-ahead file at a time, started only while the
 *     foreground has nothing queued or running. When a foreground job comes
 *     while one runs, the two run side by side (each decode is its own ffmpeg
 *     pair at low priority with nothing shared), so the file playing now never
 *     waits for it and its work is not thrown away. ensure() on a file running
 *     in the background takes it over as it is, progress and all.
 *   A look-ahead file is refused silently for everything ensure() refuses, and
 *   a failure there is not an error: the file is simply left for ensure() to
 *   try when it comes on (it is not looked ahead at again until then).
 *
 * Locked vault (vault mode): nothing is read or written. ensure() queues
 * nothing, beats() is null. When the vault starts locking the running
 * analysis is stopped (its ffmpeg killed) and the queue dropped: the decode
 * runs on a pipe, so no plain text was ever on disk, and a curve finished in
 * the same instant is refused by the sealed store (and checked against the
 * lock before it is offered). The files are 'none' again and are analysed on
 * the next ensure() after unlocking.
 */

'use strict';

const fs = require('fs');
const BeatDetect = require('../../player-lib/beat-detect.js');
const store = require('./store');

const MEDIA = new Set(['video', 'audio']);
const SILENT_RMS = 1e-5;          // band energy never above this (about -100 dBFS): silence

let deps = {
  isLocked: () => require('../vault').isLocked(),
  rowFor: (id) => require('../database').getById(id),
  analyse: (filePath, o) => require('./decode').analyseFile(filePath, o),
  cachedAdts: (id) => store.cachedBeatAudio(id),
};

const AHEAD_MAX = 8;              // the longest look-ahead list kept (callers ask for fewer)

const _queue = [];                // ids waiting
const _jobs = new Map();          // id -> { status: 'queued'|'running'|'error', progress, error, ctrl, bg }
let _active = null;               // id running in the foreground lane
let _bgActive = null;             // id running in the background lane
let _ahead = [];                  // look-ahead ids not started yet, in order
const _aheadFailed = new Set();   // failed in the background: not looked ahead at again until ensure()
const _known = new Map();         // id -> 'ready' | 'nobeats' | 'none' (what the store holds)
let _curve = null;                // { id, curve } the last curve read for beats()

const validId = (id) => Number.isInteger(id) && id > 0;
const err = (code, message) => Object.assign(new Error(message), { code });

/** Server wiring and tests: { isLocked, rowFor, analyse, cachedAdts }. */
function configure(o = {}) {
  for (const k of ['isLocked', 'rowFor', 'analyse', 'cachedAdts']) if (typeof o[k] === 'function') deps[k] = o[k];
}

function _locked() {
  try { return !!deps.isLocked(); } catch { return true; }
}

// Our own listener goes first: the caches are fresh before anyone else hears.
// A job still listed for the id means the curve was removed under it (the
// file left the library): it stops and stores nothing. (A finished job is
// off the list before its own store.put says changed.)
function _drop(id) {
  _known.delete(id);
  if (_curve && _curve.id === id) _curve = null;
  const j = _jobs.get(id);
  if (j) {
    if (j.ctrl) { try { j.ctrl.abort(); } catch {} }
    _jobs.delete(id);
    const q = _queue.indexOf(id);
    if (q >= 0) _queue.splice(q, 1);
  }
}
store.onChanged(_drop);
// The file left the library, with or without a curve: its job stops too.
store.onMediaRemoved(_drop);

/* ── Lock ───────────────────────────────────────────────────────────────── */

/** The vault is locking (or locked): stop, drop, forget. Nothing is written. */
function _onLock() {
  _queue.length = 0;
  _ahead = [];
  _aheadFailed.clear();
  for (const [id, j] of _jobs) {
    if (j.ctrl) { try { j.ctrl.abort(); } catch {} }
    _jobs.delete(id);
  }
  _known.clear();
  _curve = null;
}

try {
  require('../vault').onChange((e) => {
    if (e === 'locking' || e === 'locked') _onLock();
    else { _known.clear(); _curve = null; }      // unlocked / encrypted: the store moved
  });
} catch { /* no vault module (never in the app) */ }

/* ── Status ─────────────────────────────────────────────────────────────── */

function _stored(id) {
  if (_known.has(id)) return _known.get(id);
  const buf = store.getRaw(id);
  const h = buf ? store.readHeader(buf) : null;
  const s = !h ? 'none' : (h.noAudio || h.silent) ? 'nobeats' : 'ready';
  _known.set(id, s);
  return s;
}

function info(id) {
  if (!validId(id)) return { status: 'none', progress: 0 };
  const j = _jobs.get(id);
  if (j) {
    const out = { status: j.status, progress: j.status === 'error' ? 0 : Math.round(j.progress) };
    if (j.status === 'error') out.error = j.error;
    return out;
  }
  if (_locked()) return { status: 'none', progress: 0 };
  const s = _stored(id);
  return { status: s, progress: s === 'none' ? 0 : 100 };
}

function ensure(id, { retry = false } = {}) {
  if (!validId(id) || _locked()) return info(id);
  _aheadFailed.delete(id);              // asked for now: a look-ahead failure is not held against it
  const j = _jobs.get(id);
  // Running in the background: it is the foreground's now (a failure is an
  // error from here on), and it keeps its progress.
  if (j && j.bg) j.bg = false;
  if (j && j.status !== 'error') return info(id);
  if (j && !retry) return info(id);
  if (_stored(id) !== 'none') return info(id);
  let row = null;
  try { row = deps.rowFor(id); } catch { row = null; }
  if (!row) return { status: 'none', progress: 0, reason: 'not-in-library' };
  if (!MEDIA.has(row.media_type)) return { status: 'none', progress: 0, reason: 'not-media' };
  _jobs.set(id, { status: 'queued', progress: 0, error: null, ctrl: null, bg: false });
  _queue.push(id);
  _pump();
  return info(id);
}

/**
 * The look-ahead list (see the top): replaces the one before. Files on it
 * that have not started are simply forgotten when a new list leaves them
 * out; one already running in the background finishes (its curve is kept).
 */
function ahead(ids) {
  const list = [];
  if (!_locked() && Array.isArray(ids)) {
    for (const id of ids) {
      if (list.length >= AHEAD_MAX) break;
      if (validId(id) && !list.includes(id)) list.push(id);
    }
  }
  _ahead = list;
  _pump();
}

/** May this look-ahead file start? The same refusals as ensure(), said to no one. */
function _aheadOk(id) {
  if (_jobs.has(id) || _aheadFailed.has(id)) return false;     // queued, running or failed for ensure(), or failed here
  if (_stored(id) !== 'none') return false;
  let row = null;
  try { row = deps.rowFor(id); } catch { row = null; }
  return !!row && MEDIA.has(row.media_type);
}

/** Beat times for a sensitivity (1..10, the beat bar's setting). */
function beats(id, sensitivity = BeatDetect.SENS_DEFAULT) {
  if (!validId(id) || _locked()) return null;
  let s = Number(sensitivity);
  if (sensitivity == null || !Number.isFinite(s)) s = BeatDetect.SENS_DEFAULT;
  s = Math.min(BeatDetect.SENS_MAX, Math.max(BeatDetect.SENS_MIN, s));
  let c = _curve && _curve.id === id ? _curve.curve : null;
  if (!c) {
    c = store.get(id);
    if (!c) return null;
    _curve = { id, curve: c };
  }
  if (c.noAudio || c.silent) return [];
  return BeatDetect.pickBeats(c.energy, c.frames, {
    sampleRate: c.sampleRate,
    sensitivity: BeatDetect.effectiveSensitivity(s),
    ...BeatDetect.defaultOpts(),
    interpolate: true,
    offsetSamples: c.offsetSamples,
  });
}

/* ── Queue ──────────────────────────────────────────────────────────────── */

function _pump() {
  while (_active == null && _queue.length) {
    const id = _queue.shift();
    const j = _jobs.get(id);
    if (j && j.status === 'queued') _start(id, j, false);
  }
  // The look-ahead only while the foreground has nothing to do: a file asked
  // for now never queues behind it.
  if (_active != null || _queue.length || _bgActive != null) return;
  if (_ahead.length && _locked()) { _ahead = []; return; }
  while (_bgActive == null && _ahead.length) {
    const id = _ahead.shift();
    if (!_aheadOk(id)) continue;
    const j = { status: 'queued', progress: 0, error: null, ctrl: null, bg: true };
    _jobs.set(id, j);
    _start(id, j, true);
  }
}

/** Run a job in its lane (bg: the look-ahead's). The lane is freed when it ends. */
function _start(id, j, bg) {
  if (bg) _bgActive = id; else _active = id;
  _run(id, j)
    .catch((e) => {
      if (_jobs.get(id) !== j) return;                       // dropped (lock, removal)
      if (e && e.code === 'ABORTED') { _jobs.delete(id); return; }
      const msg = (e && e.message) || String(e);
      if (j.bg) {
        // Nobody is waiting for this file yet: no error is kept for it, so
        // ensure() tries it afresh when it comes on (no retry needed).
        _jobs.delete(id);
        _aheadFailed.add(id);
        console.warn(`[Beats] #${id} (look-ahead): ${msg}`);
        return;
      }
      j.status = 'error';
      j.error = msg;
      j.ctrl = null;
      console.warn(`[Beats] #${id}: ${j.error}`);
    })
    .finally(() => {
      if (bg) _bgActive = null; else _active = null;
      _pump();
    });
}

async function _run(id, j) {
  j.status = 'running';
  j.ctrl = new AbortController();
  const signal = j.ctrl.signal;
  if (_locked()) throw err('ABORTED', 'locked');
  const row = deps.rowFor(id);
  if (!row) throw err('GONE', 'The file is no longer in the library.');
  if (!MEDIA.has(row.media_type)) throw err('NOT_MEDIA', 'Only videos and songs have beats.');
  if (!row.filepath || !fs.existsSync(row.filepath)) throw err('MISSING', 'The file is missing.');

  // The beat-audio route's cached AAC copy, when there is one: the very bytes
  // the player's beat worker decodes (read only while unlocked).
  let adts = null;
  if (_locked()) throw err('ABORTED', 'locked');
  try { adts = deps.cachedAdts(id); } catch { adts = null; }

  const r = await deps.analyse(row.filepath, {
    adts,
    signal,
    onProgress: (pct) => {
      if (_locked()) { try { j.ctrl.abort(); } catch {} return; }
      j.progress = Math.max(0, Math.min(99, Number(pct) || 0));
    },
  });
  if (signal.aborted || _locked() || _jobs.get(id) !== j) throw err('ABORTED', 'cancelled');

  let peak = 0;
  for (let i = 0; i < r.energy.length; i++) if (r.energy[i] > peak) peak = r.energy[i];
  const curve = { ...r, silent: !r.noAudio && peak < SILENT_RMS };
  // Still in the library? (Removed while it ran: a curve now would outlive it.)
  let still = null;
  try { still = deps.rowFor(id); } catch { still = null; }
  if (!still) throw err('ABORTED', 'gone');
  // Gone from the job list first: whoever hears changed() reads 'ready' at once.
  _jobs.delete(id);
  let ok = false;
  try { ok = store.put(id, curve); }
  catch (e) {
    if (_locked()) throw err('ABORTED', 'locked');
    _jobs.set(id, j);
    throw e;
  }
  if (!ok) {
    if (_locked()) throw err('ABORTED', 'locked');
    _jobs.set(id, j);
    throw err('NOT_SAVED', 'The beats could not be saved.');
  }
}

/** A file's curve is gone (tests, or a caller that wants it made again). */
function forget(id) {
  if (!validId(id)) return false;
  _aheadFailed.delete(id);
  const j = _jobs.get(id);
  if (j) { if (j.ctrl) { try { j.ctrl.abort(); } catch {} } _jobs.delete(id); }
  if (_locked()) return false;
  return store.remove(id);
}

module.exports = {
  configure, info, ensure, ahead, beats, forget,
  onChanged: store.onChanged,
  AHEAD_MAX,
  _onLock,
  _state: () => ({ active: _active, bgActive: _bgActive, queue: _queue.slice(), ahead: _ahead.slice(), aheadFailed: [..._aheadFailed], jobs: [..._jobs.keys()] }),
};
