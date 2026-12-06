/* =========================================================================
   BEAT WORKER — streaming beat detection off the main thread (WebCodecs).

   Fed by /api/media/:id/beat-audio?fmt=adts — raw ADTS AAC that the server
   streams WHILE ffmpeg extracts it, so analysis starts within ~a second even
   on multi-hour videos. Pipeline, all incremental with constant memory:

     fetch stream → ADTS framer → AudioDecoder → band-pass (2×HP + 2×LP
     biquads, state carried across chunks) → per-hop RMS energy envelope →
     threshold detection. The band-pass, the envelope and the threshold
     pass are player-lib/beat-detect.js (BeatDetect), shared with the
     page's fallback path and the server (lib/beats/).

   Only the energy envelope is kept (~1.2 MB for 2 hours; PCM is discarded as
   it's analyzed), which also makes sensitivity retunes instant: re-run the
   threshold pass, no re-download, no re-decode.

   Detection is APPEND-ONLY while streaming: a beat is only emitted once its
   full averaging window exists, so every progressive result is a stable
   prefix of the final one (no flicker, and the main thread can keep its
   playhead bookkeeping).

   Protocol:
     in : { cmd:'start', url, effSens, rawSens,
            opts:{ minGapMs, avgWindowSec, bandLow, bandHigh, q } }
          { cmd:'retune', effSens, rawSens }
          { cmd:'stop' }
     out: { type:'beats', beats, bpm, progressSec, done, rawSens }
          { type:'error', message }
   ========================================================================= */
'use strict';

importScripts('beat-detect.js');   // BeatDetect: the shared detector (player-lib/beat-detect.js)

const { HOP, AAC_PRIMING_SAMPLES } = BeatDetect;

// ffmpeg's AAC encoder (the server's "-c:a aac") writes 1024 priming samples
// of encoder delay before the audio. An .m4a carries an edit list that makes
// decoders skip them; raw ADTS has nowhere to say so, and WebCodecs hands
// them to us. Measured on a synthetic click track (120 BPM, 22.05 kHz):
// beats from this worker landed 51 ms late (median) against the true
// onsets, while the .m4a path (legacy) landed 13 ms late. The picker takes
// the priming off (BeatDetect.AAC_PRIMING_SAMPLES) to put them back on the audio.
const ADTS_SR = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050,
  16000, 12000, 11025, 8000, 7350];

let opts = null;
let effSens = 1.5, rawSens = 2.0;
let sampleRate = 22050;

let abortCtrl = null;
let decoder = null;
let decoderConfig = null;
let recreatesLeft = 3;
let streamEnded = false;
let finished = false;

// Compressed-side state
let pendingChunks = [];             // EncodedAudioChunks awaiting decode
let readGate = null;                // resolves when pendingChunks drains
let adtsBuf = new Uint8Array(0);    // partial ADTS bytes between reads
let frameIndex = 0;                 // decoded AAC frames so far (timestamps)

// PCM-side state: the energy curve (band-pass + RMS per hop, BeatDetect)
let curve = null;
let pcmPos = 0;                     // decoded samples handed to processPcm (incl. gap fill)

// Detection state (append-only incremental scan, BeatDetect.createPicker)
let picker = null;
let lastPost = 0;

function makePicker() {
  return BeatDetect.createPicker({
    sampleRate, sensitivity: effSens,
    minGapMs: opts.minGapMs, avgWindowSec: opts.avgWindowSec,
    interpolate: true, offsetSamples: AAC_PRIMING_SAMPLES,
  });
}

function processPcm(chunk) { curve.push(chunk); }

// Seconds for a detected peak at envelope frame i (between frames, AAC
// priming taken off): BeatDetect.beatTimeAt.
function beatTimeAt(i, env, sr) { return BeatDetect.beatTimeAt(i, env, sr, AAC_PRIMING_SAMPLES, true); }

// Samples of silence to insert before a decoded chunk so the envelope stays
// on the audio's own clock. Normally 0; after a decoder error the queued
// chunks are lost, and without this every later beat would land early by
// the missing stretch. Capped so a broken timestamp cannot balloon memory.
function gapSamples(timestampUs, sr, pos) {
  if (!Number.isFinite(timestampUs)) return 0;
  const expected = Math.round((timestampUs / 1e6) * sr);
  const gap = expected - pos;
  return gap > 1 ? Math.min(gap, sr * 120) : 0;
}

const nFrames = () => (curve ? curve.frames : 0);

// Scan [scanPos, hi): identical decisions to the reference loop because every
// scanned index has its full averaging window present.
function scanTo(hi) {
  if (curve) picker.scanTo(curve.energy, curve.frames, hi);
}

function stableHi() { return picker.stableHi(nFrames()); }

const estimateBpm = BeatDetect.estimateBpm;

function post(done) {
  postMessage({
    type: 'beats',
    beats: picker.beats,
    bpm: estimateBpm(picker.beats),
    progressSec: (nFrames() * HOP) / sampleRate,
    done: !!done,
    rawSens,
  });
  lastPost = Date.now();
}

function progressTick() {
  scanTo(stableHi());
  if (Date.now() - lastPost >= 400) post(false);
}

/* ── ADTS framing ────────────────────────────────────────────────────────── */

// Split accumulated bytes into whole ADTS frames (header included — that is
// the framing WebCodecs expects for description-free AAC). Returns leftover.
function parseAdts(buf, onFrame) {
  let i = 0;
  while (i + 7 <= buf.length) {
    if (buf[i] !== 0xFF || (buf[i + 1] & 0xF6) !== 0xF0) { i++; continue; } // resync
    const frameLen = ((buf[i + 3] & 0x03) << 11) | (buf[i + 4] << 3) | (buf[i + 5] >> 5);
    if (frameLen < 7) { i++; continue; }
    if (i + frameLen > buf.length) break;                 // partial — wait for more
    const sr = ADTS_SR[(buf[i + 2] >> 2) & 0x0F];
    onFrame(buf.subarray(i, i + frameLen), sr || sampleRate);
    i += frameLen;
  }
  return buf.slice(i);
}

/* ── Decoder with backpressure + per-error recreation ────────────────────── */

function fail(message) {
  if (finished) return;
  finished = true;
  try { abortCtrl?.abort(); } catch {}
  try { decoder?.close(); } catch {}
  postMessage({ type: 'error', message: String(message) });
}

function onDecoded(data) {
  try {
    const pcm = new Float32Array(data.numberOfFrames);
    data.copyTo(pcm, { planeIndex: 0, format: 'f32-planar' });
    const gap = gapSamples(data.timestamp, sampleRate, pcmPos);
    data.close();
    if (gap) { processPcm(new Float32Array(gap)); pcmPos += gap; }
    processPcm(pcm);
    pcmPos += pcm.length;
    progressTick();
  } catch (err) {
    data.close?.();
    fail(`pcm copy failed: ${err.message}`);
  }
}

function makeDecoder() {
  const d = new AudioDecoder({
    output: onDecoded,
    error: (e) => {
      // A corrupt packet closes the decoder; recreate and keep going (the
      // lost queue costs a few seconds of envelope at worst) instead of
      // failing the whole multi-hour analysis.
      if (finished) return;
      if (recreatesLeft-- > 0) {
        try { decoder.close(); } catch {}
        decoder = makeDecoder();
        decoder.configure(decoderConfig);
        pump();
      } else {
        fail(`decode failed: ${e?.message || e}`);
      }
    },
  });
  d.ondequeue = pump;
  return d;
}

function pump() {
  if (finished || !decoder || decoder.state !== 'configured') return;
  while (pendingChunks.length && decoder.decodeQueueSize < 64) {
    try { decoder.decode(pendingChunks.shift()); }
    catch (err) { fail(`decode submit failed: ${err.message}`); return; }
  }
  if (readGate && pendingChunks.length < 1024) {
    const g = readGate; readGate = null; g();
  }
}

async function drainPending() {
  while (!finished && (pendingChunks.length || decoder.decodeQueueSize > 0)) {
    pump();
    await new Promise(r => setTimeout(r, 15));
  }
}

/* ── Main flow ───────────────────────────────────────────────────────────── */

async function start(msg) {
  opts = msg.opts;
  effSens = msg.effSens;
  rawSens = msg.rawSens;
  picker = makePicker();

  try {
    if (typeof AudioDecoder !== 'function') return fail('WebCodecs unavailable');

    abortCtrl = new AbortController();
    const resp = await fetch(msg.url, { signal: abortCtrl.signal });
    if (!resp.ok) return fail(`audio extraction failed (${resp.status})`);
    const reader = resp.body.getReader();

    let configured = false;
    const onFrame = (frameBytes, sr) => {
      if (!configured) {
        sampleRate = sr;
        curve = BeatDetect.createEnergy({ sampleRate, bandLow: opts.bandLow, bandHigh: opts.bandHigh, q: opts.q });
        picker = makePicker();
        decoderConfig = { codec: 'mp4a.40.2', sampleRate, numberOfChannels: 1 };
        decoder = makeDecoder();
        decoder.configure(decoderConfig);
        configured = true;
      }
      pendingChunks.push(new EncodedAudioChunk({
        type: 'key',
        timestamp: Math.round(frameIndex * 1024 / sampleRate * 1e6),
        data: frameBytes.slice(),          // detach from the network buffer
      }));
      frameIndex++;
    };

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (finished) return;
      const merged = new Uint8Array(adtsBuf.length + value.length);
      merged.set(adtsBuf); merged.set(value, adtsBuf.length);
      adtsBuf = parseAdts(merged, onFrame);
      pump();
      if (pendingChunks.length >= 4096) {                 // decode backpressure
        await new Promise(resolve => { readGate = resolve; });
      }
    }
    streamEnded = true;
    if (!configured) return fail('no decodable audio in stream');

    await drainPending();
    if (finished) return;
    try { await decoder.flush(); } catch { /* tail flush errors: analyze what we have */ }
    if (finished) return;

    scanTo(nFrames() - 1);                // final pass reaches the true end
    finished = true;
    post(true);
    try { decoder.close(); } catch {}
  } catch (err) {
    if (err?.name !== 'AbortError') fail(err?.message || 'stream failed');
  }
}

function retune(msg) {
  effSens = msg.effSens;
  rawSens = msg.rawSens;
  if (!picker) return;                     // not started: start() picks with these
  picker.reset(effSens);
  if (finished) {                          // envelope complete — instant answer
    scanTo(nFrames() - 1);
    post(true);
  } else {
    scanTo(stableHi());                    // mid-stream: stable prefix now,
    post(false);                           // the rest lands as decoding continues
  }
}

self.onmessage = (e) => {
  const m = e.data || {};
  if (m.cmd === 'start') start(m);
  else if (m.cmd === 'retune') retune(m);
  else if (m.cmd === 'stop') {
    finished = true;
    try { abortCtrl?.abort(); } catch {}
    try { decoder?.close(); } catch {}
    self.close();
  }
};
