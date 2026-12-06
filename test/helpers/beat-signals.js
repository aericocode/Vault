/**
 * Synthetic mono test signals for the beat detector tests (22,050 Hz float
 * samples). Deterministic: the noise comes from a seeded generator, so every
 * run feeds the detector the very same samples.
 */
'use strict';

const SR = 22050;

function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => {                       // xorshift32, in [-1, 1)
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    return (s / 0x80000000) - 1;
  };
}

// A kick: a 60 Hz sine with a fast attack and a 120 ms decay.
function addKick(out, at, gain = 0.8) {
  const len = Math.round(0.25 * SR);
  for (let j = 0; j < len && at + j < out.length; j++) {
    const t = j / SR;
    const env = Math.min(1, t / 0.002) * Math.exp(-t / 0.12);
    out[at + j] += gain * env * Math.sin(2 * Math.PI * 60 * t);
  }
}

function addNoise(out, level, seed) {
  const r = rng(seed);
  for (let i = 0; i < out.length; i++) out[i] += level * r();
}

/** Kicks every 60/bpm seconds from `first` on, over a little noise. */
function clickTrack(bpm, seconds, { first = 0.5, noise = 0.01, seed = 7 } = {}) {
  const out = new Float32Array(Math.round(seconds * SR));
  if (noise) addNoise(out, noise, seed);
  for (let t = first; t < seconds; t += 60 / bpm) addKick(out, Math.round(t * SR));
  return out;
}

/** Kicks whose tempo glides from bpmA to bpmB over the signal. */
function sweptTrack(bpmA, bpmB, seconds, { noise = 0.01, seed = 11 } = {}) {
  const out = new Float32Array(Math.round(seconds * SR));
  if (noise) addNoise(out, noise, seed);
  let t = 0.3;
  while (t < seconds) {
    addKick(out, Math.round(t * SR));
    const bpm = bpmA + (bpmB - bpmA) * (t / seconds);
    t += 60 / bpm;
  }
  return out;
}

function noise(seconds, level = 0.3, seed = 3) {
  const out = new Float32Array(Math.round(seconds * SR));
  addNoise(out, level, seed);
  return out;
}

function silence(seconds) {
  return new Float32Array(Math.round(seconds * SR));
}

/** Split into chunks of `size` samples (copies: the detector filters in place). */
function chunks(samples, size) {
  const out = [];
  for (let i = 0; i < samples.length; i += size) out.push(samples.slice(i, i + size));
  return out;
}

module.exports = { SR, rng, clickTrack, sweptTrack, noise, silence, chunks };
