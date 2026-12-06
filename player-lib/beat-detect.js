/* =========================================================================
   BEAT DETECT - the beat bar's detector, one copy for every place that finds
   beats: the streaming beat worker (player-lib/beat-worker.js, loaded with
   importScripts), the page's fallback path (player-lib/beatbar.js, loaded
   with a <script> tag before it) and the server (lib/beats/, loaded with
   require). Pure maths: no DOM, no network, no timers.

   Two stages, so the middle result can be kept and beats picked again for
   any sensitivity without decoding the audio again:

     (a) samples -> energy curve
         band-pass (2x high-pass + 2x low-pass biquads, Web Audio semantics,
         filter state carried across chunks), then the RMS of every
         FRAME_SIZE window, one value per HOP samples (22050 / 512, about 43
         a second). createEnergy() takes the samples in chunks of any size
         and gives exactly what one call with all of them would give.

     (b) energy curve + sensitivity -> beat times (seconds, sorted)
         a frame is a beat when it is a rising local peak above
         `average of the frames within avgWindowSec x sensitivity`, at least
         minGapMs after the last beat. createPicker() scans append-only (a
         frame is decided once its whole averaging window exists), so the
         worker can post a stable prefix while the curve is still growing.

   Sensitivity: the user's setting is 1.0 to 10.0 (SENS_MIN..SENS_MAX,
   SENS_DEFAULT 2.0); effectiveSensitivity() turns it into the threshold
   multiplier the picker compares with.

   Beat times: the worker's curve comes from raw ADTS AAC, which carries
   AAC_PRIMING_SAMPLES of encoder delay before the audio; its picker takes
   them off (offsetSamples) and places each peak between frames with a
   parabola (interpolate). The page's fallback decodes an .m4a whose edit
   list already skips the priming and keeps whole frames (offsetSamples 0,
   interpolate false), as it always did.
   ========================================================================= */
'use strict';

const BeatDetect = (() => {
  const FRAME_SIZE = 1024;
  const HOP = 512;
  const SAMPLE_RATE = 22050;
  const AAC_PRIMING_SAMPLES = 1024;

  // The beat bar's tuning (beatbar.js PRESET). Changing any number here
  // changes every curve: bump DETECTOR_VERSION too, so stored curves
  // (lib/beats/store.js) are made again.
  const PRESET = { bandLow: 40, bandHigh: 120, minBpm: 80, maxBpm: 180, sensitivity: 1.5, avgWindow: 1.0, q: 1.5 };
  const DETECTOR_VERSION = 1;

  const SENS_MIN = 1, SENS_MAX = 10, SENS_DEFAULT = 2.0;

  /* ── Sensitivity ──────────────────────────────────────────────────────── */

  // Slider 1.0-10.0 -> threshold multiplier (higher mult = lower threshold =
  // MORE beats). Anchored: 1.0 reproduces the original "level 2" floor and
  // 2.0 the original default; the curve keeps steepening all the way to 10
  // (about every local energy peak becomes a beat).
  function effectiveSensitivity(s) {
    const mult = 0.8 + 0.15 * (s - 1) + 0.05 * (s - 1) * (s - 1);
    return PRESET.sensitivity / mult;
  }

  /** The detection options the beat bar uses (what the page hands the worker). */
  function defaultOpts() {
    return {
      minGapMs: (60 / PRESET.maxBpm) * 1000,
      avgWindowSec: PRESET.avgWindow,
      bandLow: PRESET.bandLow,
      bandHigh: PRESET.bandHigh,
      q: PRESET.q,
    };
  }

  /* ── Biquads (Web Audio semantics: HP/LP interpret Q in dB) ───────────── */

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

  // Filters `data` (a Float32Array) in place, so every output sample is
  // rounded to float32 as it is stored: the curve depends on that.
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

  function makeFilters(fs, o) {
    return [
      biquad('highpass', fs, o.bandLow, o.q),
      biquad('highpass', fs, o.bandLow, o.q),
      biquad('lowpass', fs, o.bandHigh, o.q),
      biquad('lowpass', fs, o.bandHigh, o.q),
    ];
  }

  /* ── (a) Energy curve ─────────────────────────────────────────────────── */

  /**
   * Streaming energy curve. push(chunk) band-passes the chunk IN PLACE (pass
   * a copy if the samples are needed afterwards) and appends one RMS value
   * per HOP. `filter: false` skips the band-pass (the samples are filtered
   * already). values() is the curve so far (a view: copy it to keep it while
   * more is pushed).
   * @param {{sampleRate?:number, bandLow?:number, bandHigh?:number, q?:number, filter?:boolean}} [o]
   */
  function createEnergy(o = {}) {
    const sampleRate = o.sampleRate || SAMPLE_RATE;
    const band = { ...defaultOpts(), ...o };
    const filters = o.filter === false ? [] : makeFilters(sampleRate, band);
    let carry = new Float32Array(0);    // < FRAME_SIZE tail awaiting next chunk
    let energy = new Float32Array(1 << 16);
    let n = 0;

    function pushEnergy(v) {
      if (n === energy.length) {
        const bigger = new Float32Array(energy.length * 2);
        bigger.set(energy);
        energy = bigger;
      }
      energy[n++] = v;
    }

    function push(chunk) {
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

    return {
      sampleRate,
      push,
      get frames() { return n; },
      /** The backing array (may be longer than frames). */
      get energy() { return energy; },
      values() { return energy.subarray(0, n); },
    };
  }

  /**
   * One-shot RMS curve of already-filtered samples: `numFrames` frames (by
   * default every whole frame). The page's fallback asks for one frame fewer
   * than fit, as it always did.
   */
  function frameEnergy(data, numFrames) {
    if (numFrames === undefined) numFrames = data.length >= FRAME_SIZE ? Math.floor((data.length - FRAME_SIZE) / HOP) + 1 : 0;
    const energy = new Float32Array(numFrames);
    for (let i = 0; i < numFrames; i++) {
      let sum = 0;
      const start = i * HOP;
      for (let j = 0; j < FRAME_SIZE; j++) {
        const v = data[start + j];
        sum += v * v;
      }
      energy[i] = Math.sqrt(sum / FRAME_SIZE);
    }
    return energy;
  }

  /* ── (b) Beats from the curve ─────────────────────────────────────────── */

  // Seconds for a detected peak at curve frame i. The frame grid is one HOP
  // (23 ms at 22.05 kHz), which alone jitters beats by up to +-11 ms; with
  // `interpolate` a parabola through the peak and its two neighbours places
  // it between frames. Then `offsetSamples` (the AAC priming) is taken off.
  function beatTimeAt(i, env, sr, offsetSamples = AAC_PRIMING_SAMPLES, interpolate = true) {
    if (!interpolate) return (i * HOP) / sr;
    const a = env[i - 1], b = env[i], c = env[i + 1];
    const den = a - 2 * b + c;
    const d = den < 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / den)) : 0;
    return Math.max(0, ((i + d) * HOP - offsetSamples) / sr);
  }

  /**
   * Append-only beat picker over a growing curve.
   * scanTo(energy, n, hi) decides frames [scanPos, hi) of a curve that has n
   * frames so far; every frame below stableHi(n) has its whole averaging
   * window, so the decisions never change as the curve grows. The final call
   * is scanTo(energy, n, n - 1).
   * @param {{sampleRate?:number, sensitivity:number, minGapMs:number, avgWindowSec:number,
   *          interpolate?:boolean, offsetSamples?:number}} o  sensitivity is the
   *   threshold multiplier (effectiveSensitivity of the user's setting)
   */
  function createPicker(o) {
    const sampleRate = o.sampleRate || SAMPLE_RATE;
    const interpolate = o.interpolate !== false;
    const offsetSamples = o.offsetSamples === undefined ? AAC_PRIMING_SAMPLES : o.offsetSamples;
    const wF = Math.round((sampleRate / HOP) * o.avgWindowSec);
    const gap = Math.round((o.minGapMs / 1000) * (sampleRate / HOP));
    const p = {
      sensitivity: o.sensitivity,
      beats: [],
      lastBeatFrame: -Infinity,
      scanPos: 1,
      /** Start again (a new sensitivity); the curve so far is scanned by the next scanTo. */
      reset(sensitivity) {
        if (sensitivity !== undefined) p.sensitivity = sensitivity;
        p.beats = [];
        p.lastBeatFrame = -Infinity;
        p.scanPos = 1;
      },
      stableHi(n) { return Math.max(1, n - wF - 2); },
      scanTo(energy, N, hi) {
        const effSens = p.sensitivity;
        const beats = p.beats;
        let lastBeatFrame = p.lastBeatFrame;
        for (let i = p.scanPos; i < hi; i++) {
          const w0 = Math.max(0, i - wF), w1 = Math.min(N, i + wF);
          let avg = 0;
          for (let k = w0; k < w1; k++) avg += energy[k];
          avg /= (w1 - w0);
          const e = energy[i];
          const onset = e - energy[i - 1];
          if (e > avg * effSens && e > energy[i - 1] && e >= energy[i + 1] &&
              onset > 0 && i - lastBeatFrame > gap) {
            beats.push(beatTimeAt(i, energy, sampleRate, offsetSamples, interpolate));
            lastBeatFrame = i;
          }
        }
        p.lastBeatFrame = lastBeatFrame;
        p.scanPos = Math.max(p.scanPos, hi);
        return beats;
      },
    };
    return p;
  }

  /** Every beat of a whole curve (energy: the first n values are used). */
  function pickBeats(energy, n, o) {
    if (n === undefined) n = energy.length;
    return createPicker(o).scanTo(energy, n, n - 1);
  }

  function estimateBpm(list) {
    if (list.length < 4) return 0;
    const ivs = [];
    for (let i = 1; i < list.length; i++) ivs.push(list[i] - list[i - 1]);
    ivs.sort((a, b) => a - b);
    const med = ivs[Math.floor(ivs.length / 2)];
    return med ? 60 / med : 0;
  }

  return {
    FRAME_SIZE, HOP, SAMPLE_RATE, AAC_PRIMING_SAMPLES, PRESET, DETECTOR_VERSION,
    SENS_MIN, SENS_MAX, SENS_DEFAULT,
    effectiveSensitivity, defaultOpts,
    biquad, runBiquad, makeFilters,
    createEnergy, frameEnergy,
    beatTimeAt, createPicker, pickBeats, estimateBpm,
  };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = BeatDetect;
if (typeof self !== 'undefined') self.BeatDetect = BeatDetect;
