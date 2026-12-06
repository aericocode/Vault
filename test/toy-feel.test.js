/**
 * The toy's feel, shared by the player's toy panel and the server's Stage
 * driver (player-lib/toy-feel.js), against a frozen copy of the panel's old
 * maths (test/helpers/lovense-feel-legacy.js): the same envelope, value for
 * value, and the same strength at every moment, for several beat lists,
 * both feels and several settings. Then the panel itself
 * (player-lib/lovense/lovense-sync.js) run in a sandbox with the shared
 * module: what it sends is what the old maths would have sent.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ToyFeel = require('../player-lib/toy-feel.js');
const Legacy = require('./helpers/lovense-feel-legacy');

const ROOT = path.join(__dirname, '..');

/** A few beat lists that reach every branch: steady, uneven, dense, sparse, one, none, at 0, off the grid. */
function beatLists() {
  let seed = 7;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const steady = Array.from({ length: 240 }, (_, i) => 0.5 + i * 0.5);
  const uneven = [];
  for (let t = 0.13; t < 90; t += 0.11 + rnd() * 0.9) uneven.push(Math.round(t * 1e6) / 1e6);
  const dense = Array.from({ length: 300 }, (_, i) => 1 + i * 0.09);
  const sparse = [0.7, 6.1, 12.0, 19.33, 30];
  const offGrid = Array.from({ length: 80 }, (_, i) => 0.0123 + i * 0.4321);
  return { steady, uneven, dense, sparse, one: [3.21], none: [], atZero: [0, 0.4, 0.8, 1.2], offGrid };
}

const SETTINGS = [
  { min: 2, max: 20, leadMs: 120, floor: 0.12 },
  { min: 0, max: 20, leadMs: 0, floor: 0.12 },
  { min: 5, max: 12, leadMs: 300, floor: 0.12 },
  { min: 10, max: 10, leadMs: 1000, floor: 0.12 },
  { min: 0, max: 0, leadMs: 50, floor: 0.12 },
];
const DURATIONS = [undefined, NaN, Infinity, 0, 45, 200.5];
const SPEEDS = [1, 2, 0.5, 1.25, 0, undefined];

const same = (a, b) => a.length === b.length && a.every((x, i) => Object.is(x, b[i]));

test('the envelope is the old one, value for value (every beat list, both feels, every duration)', () => {
  let n = 0;
  for (const [name, beats] of Object.entries(beatLists())) {
    for (const mode of ['energy', 'pulse']) {
      for (const d of DURATIONS) {
        const old = Legacy.buildEnvelope(beats, d, { mode, floor: 0.12 });
        const now = ToyFeel.buildEnvelope(beats, { duration: ToyFeel.envelopeDuration(d, beats), mode, floor: 0.12 });
        assert.ok(now instanceof Float32Array);
        assert.ok(same(Array.from(old), Array.from(now)), `${name} ${mode} duration ${d}`);
        n++;
      }
    }
  }
  assert.strictEqual(n, 8 * 2 * DURATIONS.length);
});

test('the strength at every moment is the old one (lead, speed, min and max, the 0.02 floor)', () => {
  let checked = 0;
  for (const [name, beats] of Object.entries(beatLists())) {
    for (const mode of ['energy', 'pulse']) {
      const env = Legacy.buildEnvelope(beats, undefined, { mode, floor: 0.12 });
      for (const cfg of SETTINGS) {
        for (const speed of SPEEDS) {
          for (let t = -0.5; t < (beats[beats.length - 1] || 5) + 6; t += 0.0371) {
            const want = Legacy.target(env, t, speed, cfg);
            const got = ToyFeel.strengthAt(env, t, cfg, speed);
            if (want !== got) assert.fail(`${name} ${mode} ${JSON.stringify(cfg)} speed ${speed} t ${t}: ${got} != ${want}`);
            // The parts, too.
            assert.strictEqual(ToyFeel.sample(env, ToyFeel.leadTime(t, cfg.leadMs, speed)), Legacy.sample(env, t + (cfg.leadMs / 1000) * (speed || 1)));
            checked++;
          }
        }
      }
    }
  }
  assert.ok(checked > 100000, `${checked} moments`);
});

test('the shared module: defaults and edges', () => {
  assert.deepStrictEqual({ ...ToyFeel.DEFAULTS }, { min: 2, max: 20, leadMs: 120, mode: 'energy', floor: 0.12 });
  assert.deepStrictEqual([...ToyFeel.MODES], ['energy', 'pulse']);
  assert.strictEqual(ToyFeel.ENV_STEP, 0.05);
  assert.strictEqual(ToyFeel.sample(null, 1), 0);
  assert.strictEqual(ToyFeel.sample(new Float32Array([1, 1]), -0.01), 0);
  assert.strictEqual(ToyFeel.sample(new Float32Array([1, 1]), 0.2), 0, 'past the end');
  assert.strictEqual(ToyFeel.strengthFor(0.02, 2, 20), 0);
  assert.strictEqual(ToyFeel.strengthFor(1, 2, 20), 20);
  assert.strictEqual(ToyFeel.strengthFor(1, 2, 99), 20, 'never above 20');
  assert.strictEqual(ToyFeel.leadTime(10, 120, 2), 10.24);
  assert.strictEqual(ToyFeel.envelopeDuration(undefined, [1, 2]), 7);
  assert.strictEqual(ToyFeel.envelopeDuration(30, [1, 2]), 30);
  assert.strictEqual(ToyFeel.envelopeDuration(undefined, []), 0);
});

/* ── The player's panel, run with the shared module ───────────────────── */

function loadPanel() {
  const sent = [];
  let now = 1000;
  const store = new Map();
  const ctx = {
    console,
    localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)) },
    performance: { now: () => now },
    setTimeout: () => 0, clearTimeout: () => {},
    document: { addEventListener() {}, hidden: false },
    addEventListener() {},
    LovenseApi: { isConnected: true, activeDeviceId: 'toy1', setStrength: (id, s, timeSec) => { sent.push([id, s, timeSec]); return Promise.resolve(true); }, stop: () => {}, stopKeepalive: () => {} },
    BeatBar: { ensureBeats: async () => ({ beats: [], bpm: 0 }) },
  };
  ctx.window = ctx;
  ctx.self = ctx;
  vm.createContext(ctx);
  // As db-viewer.html loads them: the shared module first.
  for (const f of ['player-lib/toy-feel.js', 'player-lib/lovense/lovense-sync.js']) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, f), 'utf8'), ctx, { filename: f });
  }
  return { LS: ctx.LovenseSync, sent, go: (ms) => { now += ms; } };
}

test('lovense-sync.js with the shared module: the same envelope and the same commands as the old maths', () => {
  let commands = 0;
  for (const [name, beats] of Object.entries(beatLists())) {
    for (const mode of ['energy', 'pulse']) {
      for (const cfg of SETTINGS.slice(0, 3)) {
        for (const duration of [NaN, 120]) {
          const p = loadPanel();
          const video = { duration, currentTime: 0, playbackRate: 1, paused: false, seeking: false, addEventListener() {}, removeEventListener() {} };
          p.LS.cfg = { ...p.LS.cfg, ...cfg, mode };
          p.LS._video = video;
          p.LS._beats = beats;
          p.LS._buildEnvelope();
          const old = Legacy.buildEnvelope(beats, duration, { mode, floor: cfg.floor });
          assert.ok(same(Array.from(p.LS._env), Array.from(old)), `${name} ${mode} envelope`);
          // The reconciler, tick by tick at 70 ms, against the old rule worked out here.
          p.LS._running = true;
          p.LS._deviceStrength = -1;
          let dev = -1, last = 0, clock = 1000;
          const want = [];
          for (let i = 0; i < 400; i++) {
            video.currentTime = i * 0.07;
            video.playbackRate = i % 50 < 25 ? 1 : 2;
            p.go(70);
            clock += 70;
            const target = Legacy.target(old, video.currentTime, video.playbackRate, { ...cfg });
            const changed = target !== dev;
            const keep = !changed && target > 0 && (clock - last) > 1000;
            if ((changed || keep) && clock - last >= 90) { last = clock; dev = target; want.push(['toy1', target, 2]); }
            p.LS._tick();
          }
          assert.deepStrictEqual(p.sent, want, `${name} ${mode} ${JSON.stringify(cfg)} ${duration}: the commands`);
          commands += want.length;
        }
      }
    }
  }
  assert.ok(commands > 1000, `${commands} commands compared`);
});

test('db-viewer.html loads the shared module before the panel', () => {
  const html = fs.readFileSync(path.join(ROOT, 'db-viewer.html'), 'utf8');
  const a = html.indexOf('player-lib/toy-feel.js');
  const b = html.indexOf('player-lib/lovense/lovense-sync.js');
  assert.ok(a > 0 && b > a);
  const src = fs.readFileSync(path.join(ROOT, 'player-lib', 'lovense', 'lovense-sync.js'), 'utf8');
  assert.ok(!/Math\.exp\(-3\.2/.test(src), 'the maths lives in toy-feel.js only');
});
