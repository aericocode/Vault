/**
 * Beats on the server with the real ffmpeg (lib/beats/decode.js): a click
 * track encoded and decoded through pipes gives its beats (a hit at 0 s
 * included), a video with no audio stream is "no audio" (not an error), a
 * broken file is an error, and the server picks exactly the beats the
 * browser picks from the beat-audio route's AAC copy, whether it encodes the
 * copy itself or is handed the cached one. Skipped when ffmpeg cannot be found.
 * Throwaway folders only; nothing is played.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, spawn } = require('node:child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-beats-ff-'));
process.env.VAULT_DB = path.join(tmp, 'library.db');
process.env.VAULT_SETTINGS_FILE = path.join(tmp, 'settings.json');
process.env.VAULT_THUMBS = path.join(tmp, 'thumbs');
process.env.VAULT_TEMP = path.join(tmp, 'temp');
process.env.VAULT_SECURE_ASSETS = path.join(tmp, 'secure_assets.db');
process.env.VAULT_OFFLINE = '1';
delete process.env.VAULT_DB_PASSWORD;

const BD = require('../player-lib/beat-detect.js');
const decode = require('../lib/beats/decode');
const S = require('./helpers/beat-signals');

const FFMPEG = require('../lib/ffmpeg-locate').resolve('ffmpeg');
const FFPROBE = require('../lib/ffmpeg-locate').resolve('ffprobe');
const have = (cmd) => { try { return spawnSync(cmd, ['-version'], { windowsHide: true }).status === 0; } catch { return false; } };
const skip = !(have(FFMPEG) && have(FFPROBE)) && 'ffmpeg/ffprobe not found';

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function writeWav(file, samples, sr = S.SR) {
  const n = samples.length;
  const b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVE', 8); b.write('fmt ', 12);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(sr, 24);
  b.writeUInt32LE(sr * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32767))), 44 + i * 2);
  fs.writeFileSync(file, b);
}

const ff = (args) => {
  const r = spawnSync(FFMPEG, ['-v', 'error', '-y', ...args], { windowsHide: true });
  assert.strictEqual(r.status, 0, String(r.stderr));
};

const pick = (energy, offsetSamples, s = 2) => BD.pickBeats(energy, energy.length, {
  sensitivity: BD.effectiveSensitivity(s), ...BD.defaultOpts(), interpolate: true, offsetSamples,
});

// What the player's beat worker decodes: the beat-audio route's ADTS copy
// (server/index.js spawnAdtsExtract arguments), decoded with its priming.
function routeAdts(file, out) {
  ff(['-i', file, '-vn', '-ac', '1', '-ar', '22050', '-c:a', 'aac', '-b:a', '48k', '-f', 'adts', out]);
  return out;
}
function browserCurve(adtsFile) {
  return new Promise((resolve, reject) => {
    const b = spawn(FFMPEG, ['-v', 'error', '-f', 'aac', '-i', adtsFile, '-f', 'f32le', 'pipe:1'], { windowsHide: true });
    const parts = [];
    b.stdout.on('data', (d) => parts.push(d));
    b.on('error', reject);
    b.on('close', () => {
      const buf = Buffer.concat(parts);
      const c = BD.createEnergy();
      c.push(new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length - (buf.length % 4))));
      resolve(c.values().slice());
    });
  });
}

test('a click track through ffmpeg: beats 0.5 s apart (one at 0 s too), progress reported, no file written', { skip }, async () => {
  const wav = path.join(tmp, 'click.wav');
  writeWav(wav, S.clickTrack(120, 20, { first: 0 }));
  // a stereo 44.1 kHz AAC video, so the downmix and resampling are exercised
  const mp4 = path.join(tmp, 'click.mp4');
  ff(['-f', 'lavfi', '-i', 'color=c=black:s=64x64:r=5', '-i', wav, '-ac', '2', '-ar', '44100',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-b:a', '128k', '-shortest', mp4]);
  const before = fs.readdirSync(tmp).sort();
  const progress = [];
  const r = await decode.analyseFile(mp4, { onProgress: (p) => progress.push(p) });
  assert.deepStrictEqual(fs.readdirSync(tmp).sort(), before, 'encoded and decoded on pipes');
  assert.strictEqual(r.noAudio, false);
  assert.strictEqual(r.source, 'encode');
  assert.strictEqual(r.offsetSamples, BD.AAC_PRIMING_SAMPLES, 'the AAC priming is in the curve, as in the browser');
  assert.ok(Math.abs(r.durationSec - 20) < 0.2, `duration ${r.durationSec}`);
  assert.ok(Math.abs(r.energy.length - 20 * S.SR / BD.HOP) < 20, `frames ${r.energy.length}`);
  const beats = pick(r.energy, r.offsetSamples);
  assert.ok(beats.length >= 39 && beats.length <= 41, `beats ${beats.length}`);
  assert.ok(beats[0] < 0.03, `the hit at 0 s is found (first beat ${beats[0]})`);
  for (let i = 1; i < beats.length; i++) assert.ok(Math.abs(beats[i] - beats[i - 1] - 0.5) <= BD.HOP / S.SR, `gap ${i}`);
  for (const p of progress) assert.ok(p >= 0 && p <= 99);
});

test('the server hears what the browser hears: the same beats as the beat-audio AAC copy, at every sensitivity', { skip }, async () => {
  const wav = path.join(tmp, 'swept.wav');
  writeWav(wav, S.sweptTrack(90, 160, 40, { noise: 0.08 }));
  const adts = routeAdts(wav, path.join(tmp, 'swept.aac'));
  const browser = await browserCurve(adts);
  const encoded = await decode.analyseFile(wav);
  const fromPath = await decode.analyseFile(wav, { adts: { path: adts } });
  const fromBuf = await decode.analyseFile(wav, { adts: fs.readFileSync(adts) });
  assert.deepStrictEqual([encoded.source, fromPath.source, fromBuf.source], ['encode', 'cache', 'cache']);
  for (const s of [1, 2, 5, 7, 10]) {
    const want = pick(browser, BD.AAC_PRIMING_SAMPLES, s);
    assert.ok(want.length > 40, `sensitivity ${s}: ${want.length}`);
    assert.deepStrictEqual(pick(encoded.energy, encoded.offsetSamples, s), want, `encoded, sensitivity ${s}`);
    assert.deepStrictEqual(pick(fromPath.energy, fromPath.offsetSamples, s), want, `cached file, sensitivity ${s}`);
    assert.deepStrictEqual(pick(fromBuf.energy, fromBuf.offsetSamples, s), want, `cached bytes, sensitivity ${s}`);
  }
});

test('no audio stream: a clean "no audio" answer; a broken file: an error', { skip }, async () => {
  const mute = path.join(tmp, 'mute.mp4');
  ff(['-f', 'lavfi', '-i', 'color=c=black:s=64x64:r=5', '-t', '2', '-c:v', 'libx264', '-preset', 'ultrafast', mute]);
  const r = await decode.analyseFile(mute);
  assert.strictEqual(r.noAudio, true);
  assert.strictEqual(r.energy.length, 0);

  const junk = path.join(tmp, 'junk.mp4');
  fs.writeFileSync(junk, Buffer.alloc(4096, 7));
  await assert.rejects(decode.analyseFile(junk), (e) => e.code === 'DECODE');

  const ctrl = new AbortController();
  ctrl.abort();
  await assert.rejects(decode.analyseFile(mute, { signal: ctrl.signal }), (e) => e.code === 'ABORTED');
});

test('silence decodes to an all-zero curve (the service calls it "nobeats")', { skip }, async () => {
  const wav = path.join(tmp, 'quiet.wav');
  writeWav(wav, S.silence(5));
  const r = await decode.analyseFile(wav);
  assert.strictEqual(r.noAudio, false);
  assert.ok(r.energy.length > 200);
  assert.ok(r.energy.every(v => v === 0));
});

test('a file longer than the store can keep is refused (TOO_LONG): by its length up front, and by the samples when its length is not known', { skip }, async () => {
  const wav = path.join(tmp, 'long.wav');
  writeWav(wav, S.clickTrack(120, 6));
  await assert.rejects(decode.analyseFile(wav, { maxSeconds: 2 }), (e) => e.code === 'TOO_LONG');
  // A file whose length the probe cannot tell (or lies about): ffmpeg is
  // stopped once the samples pass the limit, and nothing more is kept.
  const dsp = require('../lib/audio/dsp');
  const was = dsp.probeAudio;
  dsp.probeAudio = async () => ({ channels: 1, layout: 'mono', sampleRate: S.SR, duration: null });
  try {
    await assert.rejects(decode.analyseFile(wav, { maxSeconds: 2 }), (e) => e.code === 'TOO_LONG');
    const ok = await decode.analyseFile(wav, { maxSeconds: 10 });
    assert.ok(Math.abs(ok.durationSec - 6) < 0.2, `duration ${ok.durationSec}`);
  } finally { dsp.probeAudio = was; }
  assert.strictEqual(decode.MAX_SECONDS, 48 * 3600, 'the store\'s 48 hours (lib/beats/store.js MAX_FRAMES)');
});
