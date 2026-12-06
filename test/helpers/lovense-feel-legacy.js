/**
 * FROZEN copy of the toy panel's maths as player-lib/lovense/lovense-sync.js
 * had it before the shared module (player-lib/toy-feel.js) took it over
 * (HEAD 91589e77). Do not edit: test/toy-feel.test.js compares the shared
 * module with this, value for value.
 */
'use strict';

const ENV_STEP = 0.05;

/** LovenseSync._buildEnvelope, with this.cfg / this._video / this._beats as arguments. */
function buildEnvelope(beats, videoDuration, cfg) {
  const dur = videoDuration && isFinite(videoDuration) ? videoDuration
    : (beats.length ? beats[beats.length - 1] + 5 : 0);
  const n = Math.max(1, Math.ceil(dur / ENV_STEP) + 1);
  const env = new Float32Array(n);
  const mode = cfg.mode;
  const decayFor = (gap) => mode === 'pulse'
    ? 0.22
    : Math.max(0.15, Math.min(gap || 0.45, 0.45));

  for (let b = 0; b < beats.length; b++) {
    const t = beats[b];
    const gap = (beats[b + 1] ?? t + 1) - t;
    const decay = decayFor(gap);
    const i0 = Math.max(0, Math.round(t / ENV_STEP));
    const i1 = Math.min(n - 1, Math.ceil((t + decay * 1.6) / ENV_STEP));
    for (let i = i0; i <= i1; i++) {
      const age = i * ENV_STEP - t;
      const k = Math.exp(-3.2 * Math.max(0, age) / decay);
      if (k > env[i]) env[i] = k;
    }
    if (mode === 'energy') {
      const f = cfg.floor;
      const e1 = Math.min(n - 1, Math.ceil(Math.min(t + 4, beats[b + 1] ?? t + 4) / ENV_STEP));
      for (let i = i0; i <= e1; i++) if (env[i] < f) env[i] = f;
    }
  }
  return env;
}

/** LovenseSync._sample. */
function sample(env, t) {
  if (!env || t < 0) return 0;
  const i = t / ENV_STEP;
  const lo = Math.floor(i);
  if (lo >= env.length) return 0;
  const a = env[lo], b = env[Math.min(env.length - 1, lo + 1)];
  return a + (b - a) * (i - lo);
}

/** The target LovenseSync._tick computed for a video at currentTime / playbackRate. */
function target(env, currentTime, playbackRate, cfg) {
  const t = currentTime + (cfg.leadMs / 1000) * (playbackRate || 1);
  const e = sample(env, t);
  return e <= 0.02 ? 0
    : Math.max(0, Math.min(20, Math.round(cfg.min + e * (cfg.max - cfg.min))));
}

module.exports = { ENV_STEP, buildEnvelope, sample, target };
