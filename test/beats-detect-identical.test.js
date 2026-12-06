/**
 * The beat detector moved into one shared module (player-lib/beat-detect.js)
 * used by the streaming worker, the page's fallback path and the server. The
 * player must find exactly the beats it found before: the real worker
 * (player-lib/beat-worker.js, run in a sandbox with a fake decoder output)
 * and the real fallback detectBeats (taken from player-lib/beatbar.js) are
 * compared, number for number, with the code as it was
 * (test/helpers/beat-detect-legacy.js) on click tracks at several tempos, a
 * swept tempo, noise, silence and a 10-minute signal, at sensitivities 1, 2,
 * 5 and 10.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const BeatDetect = require('../player-lib/beat-detect.js');
const { legacyWorker, legacyDetectBeats, legacyEffectiveSensitivity } = require('./helpers/beat-detect-legacy');
const S = require('./helpers/beat-signals');

const LIB = path.join(__dirname, '..', 'player-lib');
const OPTS = { minGapMs: (60 / 180) * 1000, avgWindowSec: 1.0, bandLow: 40, bandHigh: 120, q: 1.5 };
const SENS = [1, 2, 5, 10];

/* The real worker in a sandbox: importScripts loads beat-detect.js into it,
   postMessage is recorded, and decoded audio arrives through its own
   onDecoded as AudioData-like objects (1024 samples each, like AAC frames). */
function loadWorker() {
  const posts = [];
  let now = 0;
  const ctx = {
    Math, Number, Object, Array, Float32Array, Uint8Array, Promise, setTimeout,
    Date: { now: () => now },
    self: {},
    postMessage: (m) => posts.push(structuredClone(m)),
  };
  ctx.importScripts = (name) => vm.runInContext(fs.readFileSync(path.join(LIB, name), 'utf8'), ctx, { filename: name });
  vm.createContext(ctx);
  const code = fs.readFileSync(path.join(LIB, 'beat-worker.js'), 'utf8');
  vm.runInContext(`${code}
globalThis.__drive = {
  // start() up to the first ADTS frame (onFrame's configure step)
  begin(msg, sr) {
    opts = msg.opts; effSens = msg.effSens; rawSens = msg.rawSens;
    picker = makePicker();
    sampleRate = sr;
    curve = BeatDetect.createEnergy({ sampleRate, bandLow: opts.bandLow, bandHigh: opts.bandHigh, q: opts.q });
    picker = makePicker();
  },
  decoded(pcm, timestampUs) {
    onDecoded({ numberOfFrames: pcm.length, timestamp: timestampUs,
      copyTo(dst) { dst.set(pcm); }, close() {} });
  },
  // start()'s ending once the decoder is flushed
  end() { scanTo(nFrames() - 1); finished = true; post(true); },
  beats() { return picker.beats.slice(); },
};`, ctx, { filename: 'beat-worker.js' });
  return { drive: ctx.__drive, posts, onmessage: (m) => ctx.self.onmessage({ data: m }), tick: (ms) => { now += ms; } };
}

function runWorker(samples, rawSens, { retuneTo = [] } = {}) {
  const w = loadWorker();
  w.drive.begin({ opts: OPTS, effSens: BeatDetect.effectiveSensitivity(rawSens), rawSens }, S.SR);
  const prefixes = [];
  let k = 0;
  for (let i = 0; i < samples.length; i += 1024) {
    w.tick(50);
    w.drive.decoded(samples.slice(i, i + 1024), Math.round(k * 1024 / S.SR * 1e6));
    k++;
    if (k % 2000 === 0) prefixes.push(w.drive.beats());
  }
  w.drive.end();
  const final = w.posts[w.posts.length - 1];
  assert.strictEqual(final.done, true);
  const retuned = retuneTo.map((s) => {
    w.onmessage({ cmd: 'retune', effSens: BeatDetect.effectiveSensitivity(s), rawSens: s });
    const p = w.posts[w.posts.length - 1];
    assert.strictEqual(p.done, true);
    assert.strictEqual(p.rawSens, s);
    return { beats: p.beats, bpm: p.bpm };
  });
  return { beats: final.beats, bpm: final.bpm, prefixes, posts: w.posts, retuned };
}

function runLegacyWorker(samples, rawSens) {
  const L = legacyWorker({ sampleRate: S.SR, effSens: legacyEffectiveSensitivity(rawSens), opts: OPTS });
  const prefixes = [];
  let k = 0;
  for (let i = 0; i < samples.length; i += 1024) {
    const b = L.decoded(samples.slice(i, i + 1024));
    k++;
    if (k % 2000 === 0) prefixes.push(b);
  }
  return { beats: L.finish(), prefixes };
}

// The fallback's detectBeats exactly as beatbar.js has it, run with BeatDetect.
function loadFallbackDetect() {
  const src = fs.readFileSync(path.join(LIB, 'beatbar.js'), 'utf8').replace(/\r\n/g, '\n');
  const m = /\n {2}function detectBeats\(audioBuffer, opts\) \{\n[\s\S]*?\n {2}\}\n/.exec(src);
  assert.ok(m, 'detectBeats found in beatbar.js');
  return new Function('BeatDetect', `${m[0]}; return detectBeats;`)(BeatDetect);
}
const fallbackDetect = loadFallbackDetect();
const audioBuffer = (data) => ({ sampleRate: S.SR, getChannelData: () => data });

const SIGNALS = [
  ['click 90 bpm', () => S.clickTrack(90, 40)],
  ['click 120 bpm', () => S.clickTrack(120, 40)],
  ['click 174 bpm, quiet', () => S.clickTrack(174, 30, { noise: 0.05 })],
  ['swept 80 to 170 bpm', () => S.sweptTrack(80, 170, 60)],
  ['noise', () => S.noise(30)],
  ['silence', () => S.silence(20)],
  ['shorter than one frame', () => S.clickTrack(120, 0.03)],
];

test('effective sensitivity: the same numbers as the page worked out', () => {
  for (let s = 1; s <= 10; s = Math.round((s + 0.1) * 10) / 10) {
    assert.strictEqual(BeatDetect.effectiveSensitivity(s), legacyEffectiveSensitivity(s), `s=${s}`);
  }
});

for (const [name, make] of SIGNALS) {
  test(`streaming worker: identical beats, ${name}`, () => {
    const samples = make();
    for (const s of SENS) {
      const now = runWorker(samples, s);
      const was = runLegacyWorker(samples, s);
      assert.deepStrictEqual(now.beats, was.beats, `sensitivity ${s}`);
      assert.deepStrictEqual(now.prefixes, was.prefixes, `progressive beats, sensitivity ${s}`);
    }
  });

  test(`fallback detectBeats: identical beats, ${name}`, () => {
    const samples = make();
    for (const s of SENS) {
      const o = { sensitivity: legacyEffectiveSensitivity(s), minGapMs: OPTS.minGapMs, avgWindowSec: 1.0 };
      if (samples.length < 1024) {
        // as before: a buffer shorter than one frame throws (and the page reports it)
        assert.throws(() => legacyDetectBeats(audioBuffer(samples), o), RangeError);
        assert.throws(() => fallbackDetect(audioBuffer(samples), o), RangeError);
        continue;
      }
      assert.deepStrictEqual(fallbackDetect(audioBuffer(samples), o), legacyDetectBeats(audioBuffer(samples), o), `sensitivity ${s}`);
    }
  });
}

test('a 10-minute signal: identical beats at 1, 2, 5 and 10, also when retuned after the end', () => {
  const samples = S.sweptTrack(100, 140, 600, { noise: 0.03 });
  const now = runWorker(samples, 2, { retuneTo: [1, 5, 10, 2] });
  assert.deepStrictEqual(now.beats, runLegacyWorker(samples, 2).beats);
  assert.ok(now.beats.length > 900, `found ${now.beats.length}`);
  const byS = { 2: runLegacyWorker(samples, 2).beats };
  for (const [i, s] of [1, 5, 10, 2].entries()) {
    byS[s] = byS[s] || runLegacyWorker(samples, s).beats;
    assert.deepStrictEqual(now.retuned[i].beats, byS[s], `retuned to ${s}`);
  }
  for (const s of [1, 10]) {
    const o = { sensitivity: legacyEffectiveSensitivity(s), minGapMs: OPTS.minGapMs, avgWindowSec: 1.0 };
    assert.deepStrictEqual(fallbackDetect(audioBuffer(samples), o), legacyDetectBeats(audioBuffer(samples), o), `fallback ${s}`);
  }
});

test('the worker still posts progress at most every 400 ms while decoding, and once when done', () => {
  const r = runWorker(S.clickTrack(120, 20), 2);
  const progress = r.posts.filter(p => !p.done);
  // 50 ms of fake time per decoded frame: one post per 8 frames
  assert.ok(progress.length >= 40 && progress.length <= 60, `posts ${progress.length}`);
  assert.strictEqual(r.posts.filter(p => p.done).length, 1);
  for (let i = 1; i < progress.length; i++) assert.ok(progress[i].progressSec >= progress[i - 1].progressSec);
  for (const p of progress) for (let i = 0; i < p.beats.length; i++) assert.strictEqual(p.beats[i], r.beats[i], 'progress is a prefix of the end');
});
