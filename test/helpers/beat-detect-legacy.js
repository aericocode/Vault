/**
 * The beat bar's detector exactly as it was before it moved into
 * player-lib/beat-detect.js (commit 91589e77): the streaming worker's
 * band-pass, envelope and threshold pass (player-lib/beat-worker.js) and the
 * page's fallback detectBeats (player-lib/beatbar.js). Frozen here, verbatim
 * apart from the wrapping, so test/beats-detect-identical.test.js can prove
 * the shared module gives the very same beats. Never "fix" anything here.
 */
'use strict';

/* ── player-lib/beat-worker.js @ 91589e77 ─────────────────────────────── */

function legacyWorker({ sampleRate = 22050, effSens, opts }) {
  const FRAME_SIZE = 1024, HOP = 512;
  const AAC_PRIMING_SAMPLES = 1024;

  let filters = null;
  let carry = new Float32Array(0);
  let energy = new Float32Array(1 << 16);
  let nFrames = 0;
  let beats = [];
  let lastBeatFrame = -Infinity;
  let scanPos = 1;

  function biquad(kind, fs, f0, qDb) {
    const q = Math.pow(10, qDb / 20);
    const w0 = 2 * Math.PI * f0 / fs;
    const cosw = Math.cos(w0), alpha = Math.sin(w0) / (2 * q);
    let b0, b1, b2;
    if (kind === 'lowpass') {
      b0 = (1 - cosw) / 2; b1 = 1 - cosw; b2 = b0;
    } else {
      b0 = (1 + cosw) / 2; b1 = -(1 + cosw); b2 = b0;
    }
    const a0 = 1 + alpha, a1 = -2 * cosw, a2 = 1 - alpha;
    return {
      b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0,
      x1: 0, x2: 0, y1: 0, y2: 0,
    };
  }

  function runBiquad(f, data) {
    const { b0, b1, b2, a1, a2 } = f;
    let { x1, x2, y1, y2 } = f;
    for (let i = 0; i < data.length; i++) {
      const x = data[i];
      const y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      x2 = x1; x1 = x; y2 = y1; y1 = y;
      data[i] = y;
    }
    f.x1 = x1; f.x2 = x2; f.y1 = y1; f.y2 = y2;
  }

  function makeFilters(fs) {
    return [
      biquad('highpass', fs, opts.bandLow, opts.q),
      biquad('highpass', fs, opts.bandLow, opts.q),
      biquad('lowpass', fs, opts.bandHigh, opts.q),
      biquad('lowpass', fs, opts.bandHigh, opts.q),
    ];
  }

  function pushEnergy(v) {
    if (nFrames === energy.length) {
      const bigger = new Float32Array(energy.length * 2);
      bigger.set(energy);
      energy = bigger;
    }
    energy[nFrames++] = v;
  }

  function processPcm(chunk) {
    for (const f of filters) runBiquad(f, chunk);
    let buf;
    if (carry.length) {
      buf = new Float32Array(carry.length + chunk.length);
      buf.set(carry); buf.set(chunk, carry.length);
    } else {
      buf = chunk;
    }
    let start = 0;
    while (start + FRAME_SIZE <= buf.length) {
      let sum = 0;
      for (let j = start; j < start + FRAME_SIZE; j++) { const v = buf[j]; sum += v * v; }
      pushEnergy(Math.sqrt(sum / FRAME_SIZE));
      start += HOP;
    }
    carry = buf.slice(start);
  }

  function beatTimeAt(i, env, sr) {
    const a = env[i - 1], b = env[i], c = env[i + 1];
    const den = a - 2 * b + c;
    const d = den < 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / den)) : 0;
    return Math.max(0, ((i + d) * HOP - AAC_PRIMING_SAMPLES) / sr);
  }

  function windowFrames() { return Math.round((sampleRate / HOP) * opts.avgWindowSec); }
  function minGapFrames() { return Math.round((opts.minGapMs / 1000) * (sampleRate / HOP)); }

  function scanTo(hi) {
    const wF = windowFrames(), gap = minGapFrames(), N = nFrames;
    for (let i = scanPos; i < hi; i++) {
      const w0 = Math.max(0, i - wF), w1 = Math.min(N, i + wF);
      let avg = 0;
      for (let k = w0; k < w1; k++) avg += energy[k];
      avg /= (w1 - w0);
      const e = energy[i];
      const onset = e - energy[i - 1];
      if (e > avg * effSens && e > energy[i - 1] && e >= energy[i + 1] &&
          onset > 0 && i - lastBeatFrame > gap) {
        beats.push(beatTimeAt(i, energy, sampleRate));
        lastBeatFrame = i;
      }
    }
    scanPos = Math.max(scanPos, hi);
  }

  function stableHi() { return Math.max(1, nFrames - windowFrames() - 2); }

  filters = makeFilters(sampleRate);
  return {
    // onDecoded: processPcm(chunk) then progressTick's scanTo(stableHi())
    decoded(chunk) { processPcm(chunk); scanTo(stableHi()); return beats.slice(); },
    finish() { scanTo(nFrames - 1); return beats.slice(); },
    retune(s) { effSens = s; beats = []; lastBeatFrame = -Infinity; scanPos = 1; },
    energy() { return energy.slice(0, nFrames); },
  };
}

/* ── player-lib/beatbar.js @ 91589e77 (fallback path) ─────────────────── */

function legacyDetectBeats(audioBuffer, opts) {
  const { sensitivity, minGapMs, avgWindowSec } = opts;
  const sr = audioBuffer.sampleRate;
  const data = audioBuffer.getChannelData(0);
  const frameSize = 1024, hop = 512;
  const numFrames = Math.floor((data.length - frameSize) / hop);
  const energy = new Float32Array(numFrames);

  for (let i = 0; i < numFrames; i++) {
    let sum = 0;
    const start = i * hop;
    for (let j = 0; j < frameSize; j++) {
      const v = data[start + j];
      sum += v * v;
    }
    energy[i] = Math.sqrt(sum / frameSize);
  }

  const onset = new Float32Array(numFrames);
  for (let i = 1; i < numFrames; i++) {
    const d = energy[i] - energy[i - 1];
    onset[i] = d > 0 ? d : 0;
  }

  const windowFrames = Math.round((sr / hop) * avgWindowSec);
  const minGapFrames = Math.round((minGapMs / 1000) * (sr / hop));
  const beats = [];
  let lastBeat = -Infinity;

  for (let i = 1; i < numFrames - 1; i++) {
    const w0 = Math.max(0, i - windowFrames);
    const w1 = Math.min(numFrames, i + windowFrames);
    let avg = 0;
    for (let k = w0; k < w1; k++) avg += energy[k];
    avg /= (w1 - w0);

    const e = energy[i];
    if (e > avg * sensitivity && e > energy[i - 1] && e >= energy[i + 1] &&
        onset[i] > 0 && i - lastBeat > minGapFrames) {
      beats.push((i * hop) / sr);
      lastBeat = i;
    }
  }
  return beats;
}

// beatbar.js effectiveSensitivity @ 91589e77 (PRESET.sensitivity 1.5)
function legacyEffectiveSensitivity(s) {
  const mult = 0.8 + 0.15 * (s - 1) + 0.05 * (s - 1) * (s - 1);
  return 1.5 / mult;
}

module.exports = { legacyWorker, legacyDetectBeats, legacyEffectiveSensitivity };
