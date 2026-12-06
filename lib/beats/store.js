/**
 * Beats on the server: the stored energy curve of each file (stage (a) of
 * player-lib/beat-detect.js). The curve is kept, not the beats, so beats for
 * any sensitivity are picked from it in milliseconds.
 *
 * Where, like the beat-audio cache and the subtitles:
 *   - vault mode: the encrypted derived-artifact store (lib/secure-assets.js),
 *     kind 'beats', lang ''. Nothing in plain text on disk. A sealed store
 *     (vault locked) reads nothing and takes no write.
 *   - plain mode: {thumbnailDir}/{id}_beats.bin, written to a temp name and
 *     renamed into place (an app-owned file pattern, lib/owned-dir.js).
 *     When a password is set later, the file is moved into the encrypted
 *     store (the disk migrator below) and the plain copy deleted.
 *
 * Removed with the file: cleanupForMedia (called from database.deleteRecords
 * inside its delete transaction); secureAssets.deleteAll takes the encrypted
 * copy there too.
 *
 * Format (all little-endian), version 2. Version 1 curves were decoded from
 * the original file (no AAC step, offset 0); they read as absent and are made
 * again through the beat-audio AAC step (lib/beats/decode.js):
 *   0  'VBEC'                    magic
 *   4  u16 format version        FORMAT_VERSION
 *   6  u16 detector version      BeatDetect.DETECTOR_VERSION when made
 *   8  u32 sample rate           22050
 *   12 u16 frame size            1024
 *   14 u16 hop                   512
 *   16 i32 offset samples        taken off every beat time (1024: the AAC priming)
 *   20 u32 frames                values in the curve
 *   24 f64 duration (seconds)    of the decoded audio
 *   32 u32 flags                 bit 0: the file has no audio stream,
 *                                bit 1: silent (nothing to follow)
 *   36 u32 payload bytes
 *   40 payload                   raw deflate of the curve as float32
 * A curve of another format or detector version reads as absent, so it is
 * made again with the detector of the day. float32 is exactly what the
 * detector computes, so beats picked from a stored curve equal beats picked
 * from a fresh one. About 10 KB a minute before deflate.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const config = require('../../config');
const secureAssets = require('../secure-assets');
const ownedDir = require('../owned-dir');
const BeatDetect = require('../../player-lib/beat-detect.js');

const KIND = 'beats';
const MAGIC = 'VBEC';
const FORMAT_VERSION = 2;
const HEADER = 40;
const FLAG_NO_AUDIO = 1;
const FLAG_SILENT = 2;
const MAX_FRAMES = 50 * 3600 * 48;        // 48 hours of curve: anything bigger is not ours
const RX_PLAIN = /^(\d+)_beats\.bin$/;

const validId = (id) => Number.isInteger(id) && id > 0;

function plainPath(id) {
  return path.join(config.paths.thumbnailDir, `${id}_beats.bin`);
}

/* ── Format ─────────────────────────────────────────────────────────────── */

/**
 * @param {{energy:Float32Array, sampleRate:number, offsetSamples:number, durationSec:number, noAudio?:boolean, silent?:boolean}} c
 * @returns {Buffer}
 */
function encode(c) {
  const energy = c.energy || new Float32Array(0);
  const raw = Buffer.from(energy.buffer, energy.byteOffset, energy.byteLength);
  const payload = zlib.deflateRawSync(raw);
  const h = Buffer.alloc(HEADER);
  h.write(MAGIC, 0, 'latin1');
  h.writeUInt16LE(FORMAT_VERSION, 4);
  h.writeUInt16LE(BeatDetect.DETECTOR_VERSION, 6);
  h.writeUInt32LE(c.sampleRate || BeatDetect.SAMPLE_RATE, 8);
  h.writeUInt16LE(BeatDetect.FRAME_SIZE, 12);
  h.writeUInt16LE(BeatDetect.HOP, 14);
  h.writeInt32LE(c.offsetSamples | 0, 16);
  h.writeUInt32LE(energy.length, 20);
  h.writeDoubleLE(Number.isFinite(c.durationSec) ? c.durationSec : 0, 24);
  h.writeUInt32LE((c.noAudio ? FLAG_NO_AUDIO : 0) | (c.silent ? FLAG_SILENT : 0), 32);
  h.writeUInt32LE(payload.length, 36);
  return Buffer.concat([h, payload]);
}

/** Header only (no inflate). @returns {object|null} null: not a curve this build can use. */
function readHeader(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < HEADER || buf.toString('latin1', 0, 4) !== MAGIC) return null;
  const h = {
    version: buf.readUInt16LE(4),
    detector: buf.readUInt16LE(6),
    sampleRate: buf.readUInt32LE(8),
    frameSize: buf.readUInt16LE(12),
    hop: buf.readUInt16LE(14),
    offsetSamples: buf.readInt32LE(16),
    frames: buf.readUInt32LE(20),
    durationSec: buf.readDoubleLE(24),
    noAudio: !!(buf.readUInt32LE(32) & FLAG_NO_AUDIO),
    silent: !!(buf.readUInt32LE(32) & FLAG_SILENT),
    payloadBytes: buf.readUInt32LE(36),
  };
  if (h.version !== FORMAT_VERSION || h.detector !== BeatDetect.DETECTOR_VERSION) return null;
  if (h.sampleRate !== BeatDetect.SAMPLE_RATE || h.frameSize !== BeatDetect.FRAME_SIZE || h.hop !== BeatDetect.HOP) return null;
  if (h.frames > MAX_FRAMES || HEADER + h.payloadBytes !== buf.length || !Number.isFinite(h.durationSec)) return null;
  return h;
}

/** @returns {object|null} the header plus energy (Float32Array), or null when unusable. */
function decode(buf) {
  const h = readHeader(buf);
  if (!h) return null;
  let raw;
  try {
    raw = zlib.inflateRawSync(buf.subarray(HEADER), { maxOutputLength: h.frames * 4 + 1 });
  } catch { return null; }
  if (raw.length !== h.frames * 4) return null;
  const energy = new Float32Array(h.frames);
  Buffer.from(energy.buffer).set(raw);
  return { ...h, energy };
}

/* ── Changed (in process only) ──────────────────────────────────────────── */

/*
 * Whoever wants to know when a file's beat data becomes ready, changes or is
 * removed (the Stage engine, next step) listens here: fn(media_id). Said once
 * the curve is whole and stored, or once it is gone. A listener that throws
 * never stops the write that called it.
 */
const _listeners = new Set();

function onChanged(fn) {
  if (typeof fn !== 'function') return () => {};
  _listeners.add(fn);
  return () => { _listeners.delete(fn); };
}

function changed(media_id) {
  if (!validId(media_id) || !_listeners.size) return;
  for (const fn of [..._listeners]) {
    try { fn(media_id); } catch (err) { console.warn('[Beats] changed listener:', err && err.message); }
  }
}

/* ── Bytes in and out ───────────────────────────────────────────────────── */

/**
 * The stored bytes, or null (none, the vault locked, unreadable). The caller
 * checks the lock first; a sealed store answers null anyway.
 */
function getRaw(media_id) {
  if (!validId(media_id)) return null;
  if (secureAssets.enabled()) {
    try { return secureAssets.get(media_id, KIND, ''); } catch { return null; }
  }
  try { return fs.readFileSync(plainPath(media_id)); } catch { return null; }
}

/** The stored curve (decoded), or null. */
function get(media_id) {
  const buf = getRaw(media_id);
  return buf ? decode(buf) : null;
}

/**
 * Store a curve. In vault mode only into the encrypted store: refused (false)
 * while it is sealed, and then nothing at all is written. Says changed() once
 * stored. @returns {boolean} stored
 */
function put(media_id, curve) {
  if (!validId(media_id)) return false;
  const buf = encode(curve);
  if (secureAssets.enabled()) {
    if (!secureAssets.putVerified(media_id, KIND, buf, '')) return false;
  } else {
    const dir = config.paths.thumbnailDir;
    fs.mkdirSync(dir, { recursive: true });
    ownedDir.ensureManaged(dir, 'thumbs');
    const out = plainPath(media_id);
    const tmp = `${out}.part-${process.pid}-${Date.now()}`;
    try {
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, out);
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch {}
      throw err;
    }
  }
  changed(media_id);
  return true;
}

/**
 * The beat-audio route's cached ADTS copy of a file (server/index.js
 * beatAudioAdts), for the decode to start from: a Buffer from the encrypted
 * store in vault mode, { path } of the plain cache file otherwise, or null.
 * Only complete copies exist under these names (the route writes them after a
 * clean extraction). The caller checks the lock first; a sealed store answers
 * null anyway.
 */
function cachedBeatAudio(media_id) {
  if (!validId(media_id)) return null;
  if (secureAssets.enabled()) {
    try { return secureAssets.get(media_id, 'beataudio_adts', '') || null; } catch { return null; }
  }
  const p = path.join(config.paths.thumbnailDir, `${media_id}_beataudio.aac`);
  try { return fs.statSync(p).isFile() ? { path: p } : null; } catch { return null; }
}

/** Remove a file's curve (both places). Says changed() when one was there. @returns {boolean} */
function remove(media_id) {
  if (!validId(media_id)) return false;
  let gone = false;
  try { if (secureAssets.enabled() && secureAssets.del(media_id, KIND, '') > 0) gone = true; } catch {}
  try { fs.unlinkSync(plainPath(media_id)); gone = true; } catch {}
  if (gone) changed(media_id);
  return gone;
}

/**
 * The file left the library (database.deleteRecords, inside its delete
 * transaction). The encrypted copy also goes with secureAssets.deleteAll
 * there; a listener only takes note (nothing is read back until later).
 */
function cleanupForMedia(_db, media_id) {
  for (const fn of [..._removedHooks]) { try { fn(media_id); } catch { /* best-effort */ } }
  try { remove(media_id); } catch { /* best-effort */ }
}

// The service hears every removed file here, curve or not, so a job still
// queued or running for it stops (lib/beats/service.js).
const _removedHooks = new Set();
function onMediaRemoved(fn) {
  if (typeof fn === 'function') _removedHooks.add(fn);
  return () => { _removedHooks.delete(fn); };
}

/* ── Plain to encrypted, when a password is set ─────────────────────────── */

// Runs at the end of secureAssets.migrateFromDisk (only while the store is
// open, after the thumbnail folder's owned-dir check): every plain curve is
// stored encrypted, read back, and only then deleted.
function migratePlainCurves() {
  if (!secureAssets.enabled() || !secureAssets.writable()) return;
  const dir = config.paths.thumbnailDir;
  if (!ownedDir.guardSweep(dir, 'beat curve migration')) return;
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const name of names) {
    const m = RX_PLAIN.exec(name);
    if (!m) continue;
    const fp = path.join(dir, name);
    let buf;
    try { buf = fs.readFileSync(fp); } catch { continue; }
    if (!secureAssets.putVerified(Number(m[1]), KIND, buf, '')) continue;
    try { fs.unlinkSync(fp); } catch {}
  }
}
secureAssets.addDiskMigrator(migratePlainCurves);

module.exports = {
  KIND, FORMAT_VERSION, HEADER, RX_PLAIN,
  encode, decode, readHeader,
  getRaw, get, put, remove, cachedBeatAudio, cleanupForMedia, onMediaRemoved, plainPath,
  onChanged, changed,
  migratePlainCurves,
};
