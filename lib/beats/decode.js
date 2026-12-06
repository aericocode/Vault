/**
 * Beats on the server, stage (a): a library file's audio into the beat bar's
 * energy curve (player-lib/beat-detect.js), with no browser and no file on
 * disk.
 *
 * The server hears exactly what the browser hears. The player's beat worker
 * decodes the beat-audio route's ADTS copy (server/index.js, /api/media/:id/
 * beat-audio?fmt=adts: `-vn -ac 1 -ar 22050 -c:a aac -b:a 48k -f adts`), so
 * the server decodes that same AAC stream:
 *   - the route's cached copy when there is one (the caller hands it over:
 *     a Buffer from the encrypted store, or the plain cache file's path),
 *   - else ffmpeg encodes it with the route's very arguments and a second
 *     ffmpeg decodes it, joined by a pipe (no temp file).
 * The decoded stream starts with the encoder's 1024 priming samples, as the
 * browser's does; the curve keeps them and says so (offsetSamples 1024), and
 * the picker takes them off exactly as the worker does.
 *
 * Why not decode the original directly: at sensitivity 2 the two agree, but
 * at 5 to 10 the lossy 48k copy and the original give different marginal
 * peaks (as low as 21 of 77 beats within 25 ms on noisy clips), and a hit at
 * 0 s was never found (no priming before it). Through the AAC step every beat
 * equals the browser's, number for number, on every file measured.
 *
 * The samples go through the curve chunk by chunk as they arrive, one read
 * per turn of the event loop, so a three-hour file never sits in memory and
 * the server's main thread is never held for long: only the curve is kept.
 */

'use strict';

const { spawn } = require('child_process');
const os = require('os');
const BeatDetect = require('../../player-lib/beat-detect.js');
const dsp = require('../audio/dsp');

const SR = BeatDetect.SAMPLE_RATE;
const PRIMING = BeatDetect.AAC_PRIMING_SAMPLES;
const IDLE_MS = 120000;           // ffmpeg silent this long (no samples, no exit): stopped
// The longest audio analysed: what lib/beats/store.js can keep (its MAX_FRAMES,
// 48 hours). Past it the decode stops (TOO_LONG), so a huge or hostile file
// can neither grow the curve without end nor be analysed again and again for
// a curve the store would read back as absent.
const MAX_SECONDS = 48 * 3600;

const err = (code, message) => Object.assign(new Error(message), { code });

function ffmpegCmd() {
  if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH;
  try { return require('../ffmpeg-locate').resolve('ffmpeg'); } catch { return 'ffmpeg'; }
}

/** The beat-audio route's ADTS extraction (server/index.js spawnAdtsExtract), to stdout. */
function encodeArgs(filePath) {
  return ['-v', 'error', '-i', filePath, '-vn',
    '-ac', '1', '-ar', String(SR), '-c:a', 'aac', '-b:a', '48k',
    '-f', 'adts', 'pipe:1'];
}

/** Decode ADTS AAC (a path, or stdin) to float samples on stdout, untouched (the stream is
 *  already mono 22,050 Hz; no resampler, as WebCodecs uses none). */
function decodeArgs(input = 'pipe:0') {
  return ['-nostdin', '-hide_banner', '-nostats', '-v', 'error',
    '-f', 'aac', '-i', input, '-f', 'f32le', 'pipe:1'];
}

const tick = () => new Promise((r) => setImmediate(r));

/**
 * Start one ffmpeg, then give the event loop a turn (and another after its
 * priority is lowered). Its end and a failure to start are kept as promises
 * (closed, failed), so nothing is missed while the other one starts.
 */
async function startProc(args, stdin, lowPriority) {
  let p;
  try { p = spawn(ffmpegCmd(), args, { windowsHide: true, stdio: [stdin, 'pipe', 'pipe'] }); }
  catch (e) { throw spawnErr(e); }
  p.failed = new Promise((r) => p.on('error', r));
  p.closed = new Promise((r) => p.on('close', r));
  await tick();
  if (lowPriority && p.pid) {
    try { os.setPriority(p.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* not allowed: normal priority */ }
    await tick();
  }
  return p;
}

const spawnErr = (e) => err('SPAWN', `couldn't run ffmpeg (${(e && (e.code || e.message)) || 'unknown error'})`);

/**
 * Energy curve of a file, as the browser's beat worker would make it.
 * @param {string} filePath
 * @param {object} [o]
 * @param {Buffer|{path:string}|null} [o.adts]  the route's cached ADTS copy, when the caller has one
 * @param {(pct:number, posSec:number, durSec:number|null) => void} [o.onProgress]  at most 4 times a second
 * @param {AbortSignal} [o.signal]   kills ffmpeg; rejects ABORTED
 * @param {boolean} [o.lowPriority=true]  ffmpeg at low process priority
 * @param {number} [o.maxSeconds=MAX_SECONDS]  the longest audio analysed (tests make it short)
 * @returns {Promise<{noAudio:boolean, energy:Float32Array, durationSec:number, sampleRate:number, offsetSamples:number, source:string}>}
 *   noAudio: the file has no audio stream (energy empty). source: 'cache' or
 *   'encode'. Rejects with code DECODE (ffmpeg could not read it), SPAWN (no
 *   ffmpeg), TIMEOUT, TOO_LONG or ABORTED.
 */
async function analyseFile(filePath, { adts = null, onProgress = null, signal = null, lowPriority = true, maxSeconds = MAX_SECONDS } = {}) {
  if (signal && signal.aborted) throw err('ABORTED', 'cancelled');
  const none = { noAudio: true, energy: new Float32Array(0), durationSec: 0, sampleRate: SR, offsetSamples: 0, source: 'none' };
  let durSec = null;
  try {
    durSec = (await dsp.probeAudio(filePath, { signal })).duration;
  } catch (e) {
    if (e && e.code === 'NO_AUDIO') return none;
    throw e;
  }
  if (signal && signal.aborted) throw err('ABORTED', 'cancelled');
  if (Number.isFinite(durSec) && durSec > maxSeconds) throw err('TOO_LONG', 'The file is too long to find its beats.');

  const cachedBuf = Buffer.isBuffer(adts) && adts.length ? adts : null;
  const cachedPath = !cachedBuf && adts && typeof adts.path === 'string' ? adts.path : null;
  const source = cachedBuf || cachedPath ? 'cache' : 'encode';

  // Each start (and each priority change) is its own turn of the event loop:
  // on Windows one spawn holds the thread for 15 to 45 ms.
  let enc = null, dec = null;
  try {
    if (source === 'encode') enc = await startProc(encodeArgs(filePath), 'ignore', lowPriority);
    if (signal && signal.aborted) throw err('ABORTED', 'cancelled');
    dec = await startProc(decodeArgs(cachedPath || 'pipe:0'), cachedPath ? 'ignore' : 'pipe', lowPriority);
    if (signal && signal.aborted) throw err('ABORTED', 'cancelled');
  } catch (e) {
    try { if (enc) enc.kill(); } catch {}
    try { if (dec) dec.kill(); } catch {}
    throw e;
  }

  return new Promise((resolve, reject) => {
    // A closed or failing decoder must not crash the server through stdin.
    if (dec.stdin) dec.stdin.on('error', () => {});
    if (enc) enc.stdout.pipe(dec.stdin);
    else if (cachedBuf) dec.stdin.end(cachedBuf);

    const curve = BeatDetect.createEnergy({ sampleRate: SR });
    let rest = null;               // 0-3 bytes of a sample split across two reads
    let samples = 0;
    let encErr = '', decErr = '';
    let encCode = enc ? null : 0, decCode = null;
    let lastReport = 0;
    let done = false;
    const maxSamples = maxSeconds * SR + PRIMING;

    const finish = (fn) => {
      if (done) return;
      done = true;
      clearTimeout(idle);
      if (signal) signal.removeEventListener('abort', onAbort);
      fn();
    };
    const kill = () => {
      try { if (enc) enc.kill(); } catch {}
      try { dec.kill(); } catch {}
    };
    const onAbort = () => { kill(); finish(() => reject(err('ABORTED', 'cancelled'))); };
    if (signal) signal.addEventListener('abort', onAbort);
    let idle = null;
    const armIdle = () => {
      clearTimeout(idle);
      idle = setTimeout(() => { kill(); finish(() => reject(err('TIMEOUT', 'ffmpeg stopped answering'))); }, IDLE_MS);
    };
    armIdle();

    dec.stdout.on('data', (buf) => {
      if (done) return;
      armIdle();
      if (rest) { buf = Buffer.concat([rest, buf]); rest = null; }
      const whole = buf.length - (buf.length % 4);
      if (whole < buf.length) rest = Buffer.from(buf.subarray(whole));
      if (!whole) return;
      // Its own aligned memory (little-endian, as every machine Vault runs on);
      // the curve filters it in place.
      const chunk = new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + whole));
      if (samples + chunk.length > maxSamples) {
        kill();
        finish(() => reject(err('TOO_LONG', 'The file is too long to find its beats.')));
        return;
      }
      curve.push(chunk);
      samples += chunk.length;
      // One read (at most 64 KB, a few ms of maths) per turn of the event
      // loop: the server's main thread (the Stage engine's clock among it)
      // is never held for longer than that while a long file is analysed.
      dec.stdout.pause();
      setImmediate(() => { if (!done) dec.stdout.resume(); });
      const now = Date.now();
      if (onProgress && now - lastReport >= 250) {
        lastReport = now;
        const pos = Math.max(0, samples - PRIMING) / SR;
        try { onProgress(durSec ? Math.min(99, (pos / durSec) * 100) : 0, pos, durSec); } catch { /* a listener never stops the decode */ }
      }
    });
    if (enc) enc.stderr.on('data', (c) => { encErr = (encErr + c.toString()).slice(-8000); });
    dec.stderr.on('data', (c) => { decErr = (decErr + c.toString()).slice(-8000); });
    const onSpawnError = (e) => { kill(); finish(() => reject(spawnErr(e))); };
    if (enc) enc.failed.then(onSpawnError);
    dec.failed.then(onSpawnError);

    const settle = () => {
      if (encCode === null || decCode === null) return;
      finish(() => {
        if (encCode !== 0 && !samples && /does not contain any stream|matches no streams/i.test(encErr)) return resolve(none);
        if (encCode !== 0) return reject(err('DECODE', lastLine(encErr, filePath) || `ffmpeg exited with ${encCode}`));
        if (decCode !== 0) return reject(err('DECODE', lastLine(decErr, cachedPath) || `ffmpeg exited with ${decCode}`));
        resolve({
          noAudio: false,
          energy: curve.values().slice(),
          durationSec: Math.max(0, samples - PRIMING) / SR,
          sampleRate: SR,
          offsetSamples: PRIMING,
          source,
        });
      });
    };
    if (enc) enc.closed.then((code) => { encCode = code === null ? -1 : code; settle(); });
    dec.closed.then((code) => { decCode = code === null ? -1 : code; settle(); });
  });
}

function lastLine(s, filePath) {
  const lines = String(s || '').trim().split(/\r?\n/).filter(Boolean);
  let line = lines.length ? lines[lines.length - 1] : '';
  if (filePath && line.startsWith(`${filePath}: `)) line = line.slice(filePath.length + 2);
  return line.slice(0, 300);
}

module.exports = { analyseFile, encodeArgs, decodeArgs, SR, MAX_SECONDS };
