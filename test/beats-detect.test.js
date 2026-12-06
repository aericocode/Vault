/**
 * The shared beat detector (player-lib/beat-detect.js) in its two stages:
 * (a) samples to energy curve, (b) curve to beats. A click track gives its
 * beats; chunked input gives exactly the one-shot curve; a curve stored by
 * lib/beats/store.js reads back bit for bit and gives the same beats.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// lib/beats/store.js loads the app config: point it at a throwaway folder
// (nothing here reads or writes a library).
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-beats-detect-'));
process.env.VAULT_DB = path.join(tmp, 'library.db');
process.env.VAULT_SETTINGS_FILE = path.join(tmp, 'settings.json');
process.env.VAULT_THUMBS = path.join(tmp, 'thumbs');
process.env.VAULT_TEMP = path.join(tmp, 'temp');
process.env.VAULT_SECURE_ASSETS = path.join(tmp, 'secure_assets.db');
process.env.VAULT_OFFLINE = '1';
delete process.env.VAULT_DB_PASSWORD;
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const BD = require('../player-lib/beat-detect.js');
const store = require('../lib/beats/store');
const S = require('./helpers/beat-signals');

const HOP_SEC = BD.HOP / S.SR;

function curveOf(samples, chunkSize = samples.length) {
  const c = BD.createEnergy({ sampleRate: S.SR });
  for (let i = 0; i < samples.length; i += chunkSize) c.push(samples.slice(i, i + chunkSize));
  return c.values().slice();
}

const pick = (energy, sens = 2, offsetSamples = 0) => BD.pickBeats(energy, energy.length, {
  sampleRate: S.SR, sensitivity: BD.effectiveSensitivity(sens), ...BD.defaultOpts(),
  interpolate: true, offsetSamples,
});

test('a 120 bpm click track: one beat per kick, 0.5 s apart within a hop', () => {
  const samples = S.clickTrack(120, 60, { first: 0.5 });
  const beats = pick(curveOf(samples));
  assert.ok(beats.length >= 116 && beats.length <= 119, `beats: ${beats.length}`);
  for (let i = 1; i < beats.length; i++) {
    const d = beats[i] - beats[i - 1];
    assert.ok(Math.abs(d - 0.5) <= HOP_SEC, `gap ${i}: ${d}`);
  }
  // each beat sits just after its kick (the energy window), never before it
  for (const b of beats) {
    const k = Math.round((b - 0.5) / 0.5) * 0.5 + 0.5;
    assert.ok(b - k >= -HOP_SEC && b - k < 0.06, `beat ${b} kick ${k}`);
  }
});

test('other tempos: 90 and 170 bpm keep their spacing', () => {
  for (const bpm of [90, 170]) {
    const beats = pick(curveOf(S.clickTrack(bpm, 40)));
    const want = 60 / bpm;
    const gaps = beats.slice(1).map((b, i) => b - beats[i]);
    const ok = gaps.filter(g => Math.abs(g - want) <= HOP_SEC).length;
    assert.ok(ok / gaps.length > 0.97, `${bpm} bpm: ${ok}/${gaps.length}`);
  }
});

test('silence has no beats at any sensitivity; the curve is all zero', () => {
  const e = curveOf(S.silence(10));
  assert.ok(e.length > 400 && e.every(v => v === 0));
  for (const s of [1, 2, 5, 10]) assert.deepStrictEqual(pick(e, s), []);
});

test('chunked input gives exactly the one-shot curve, whatever the chunk size', () => {
  const samples = S.sweptTrack(90, 160, 30, { noise: 0.05 });
  const whole = curveOf(samples);
  assert.strictEqual(whole.length, Math.floor((samples.length - BD.FRAME_SIZE) / BD.HOP) + 1);
  for (const size of [1, 7, 511, 512, 1000, 1024, 4096, 16384, 100003]) {
    assert.deepStrictEqual(curveOf(samples, size), whole, `chunks of ${size}`);
  }
});

test('the append-only picker: scanning as the curve grows equals one pass at the end', () => {
  const e = curveOf(S.sweptTrack(90, 160, 60, { noise: 0.05 }));
  const p = BD.createPicker({ sampleRate: S.SR, sensitivity: BD.effectiveSensitivity(3), ...BD.defaultOpts() });
  for (let n = 50; n < e.length; n += 137) p.scanTo(e, n, p.stableHi(n));
  p.scanTo(e, e.length, e.length - 1);
  assert.deepStrictEqual(p.beats, pick(e, 3, BD.AAC_PRIMING_SAMPLES));
});

test('the stored curve reads back bit for bit and gives the same beats', () => {
  const energy = curveOf(S.sweptTrack(100, 140, 120, { noise: 0.03 }));
  const buf = store.encode({ energy, sampleRate: S.SR, offsetSamples: 0, durationSec: 120 });
  const back = store.decode(buf);
  assert.ok(back);
  assert.strictEqual(back.frames, energy.length);
  assert.strictEqual(back.durationSec, 120);
  assert.strictEqual(back.offsetSamples, 0);
  assert.strictEqual(back.noAudio, false);
  assert.strictEqual(back.silent, false);
  assert.deepStrictEqual(Buffer.from(back.energy.buffer), Buffer.from(energy.buffer));
  for (const s of [1, 2, 5, 10]) assert.deepStrictEqual(pick(back.energy, s), pick(energy, s));
  // about 43 float32 values a second, deflated a little
  assert.ok(buf.length < energy.length * 4 + store.HEADER, `${buf.length} bytes`);
});

test('a curve of another format or detector version, or a damaged one, reads as absent', () => {
  const energy = curveOf(S.clickTrack(120, 5));
  const good = store.encode({ energy, sampleRate: S.SR, offsetSamples: 0, durationSec: 5 });
  const bad = (fn) => { const b = Buffer.from(good); fn(b); return store.decode(b); };
  assert.strictEqual(bad((b) => b.writeUInt16LE(store.FORMAT_VERSION + 1, 4)), null, 'format version');
  assert.strictEqual(bad((b) => b.writeUInt16LE(1, 4)), null, 'version 1: decoded without the AAC step, made again');
  assert.strictEqual(store.FORMAT_VERSION, 2);
  assert.strictEqual(bad((b) => b.writeUInt16LE(BD.DETECTOR_VERSION + 1, 6)), null, 'detector version');
  assert.strictEqual(bad((b) => b.writeUInt32LE(44100, 8)), null, 'sample rate');
  assert.strictEqual(bad((b) => b.writeUInt32LE(energy.length + 1, 20)), null, 'frame count');
  assert.strictEqual(bad((b) => b.write('XXXX', 0, 'latin1')), null, 'magic');
  assert.strictEqual(store.decode(good.subarray(0, good.length - 3)), null, 'cut short');
  assert.strictEqual(store.decode(Buffer.alloc(0)), null);
  const noAudio = store.decode(store.encode({ energy: new Float32Array(0), sampleRate: S.SR, offsetSamples: 0, durationSec: 0, noAudio: true }));
  assert.strictEqual(noAudio.noAudio, true);
  assert.strictEqual(noAudio.frames, 0);
});
