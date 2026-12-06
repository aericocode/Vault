/**
 * player-lib/library.js (the viewer's row cache) in a VM, against a fake
 * POST /api/media/rows. Regression for verifier round 2, D1: a fetchRows()
 * answer must never depend on what eviction (cap 10,000 rows) pushed out
 * meanwhile, and a row that could not be loaded must be an error a bulk
 * action sees (strict), never a silent null.
 */

require('./helpers/no-real-lm');   // never the user's own LM Studio
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const MAX_ID = 80000;        // the fake library: ids 1..80000
const OFFLINE_FROM = 90000;  // asking for these fails like a dropped connection

function loadLibrary({ versionStatus = 200, setTimeoutFn = setTimeout } = {}) {
  const calls = { rows: 0 };
  const listeners = {};
  const fakeFetch = async (url, opts = {}) => {
    if (String(url) === '/api/library/version') {
      return { ok: versionStatus === 200, status: versionStatus, json: async () => ({ version: 1, index: { state: 'ready' } }) };
    }
    if (String(url) === '/api/media/rows') {
      calls.rows++;
      const { ids } = JSON.parse(opts.body);
      if (ids.some(id => id >= OFFLINE_FROM)) throw new TypeError('Failed to fetch');
      const rows = ids.filter(id => id <= MAX_ID)
        .map(id => ({ id, filepath: `/lib/${id}.mp4`, filename: `${id}.mp4`, media_type: 'video' }));
      // A little latency so concurrent calls really overlap.
      await new Promise(r => setTimeout(r, 1));
      return { ok: true, status: 200, json: async () => ({ rows }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  const ctx = {
    console, setTimeout: setTimeoutFn, clearTimeout, Promise, Map, Set, Uint32Array, Uint8Array, DataView, JSON, Math, Date, Error, TypeError, Number, String, Array, Object,
    setInterval: () => 0,
    fetch: fakeFetch,
    CustomEvent: class { constructor(name, o) { this.type = name; this.detail = o && o.detail; } },
    document: { hidden: false, getElementById: () => null, addEventListener: () => {} },
  };
  ctx.window = {
    dispatchEvent: () => true,
    addEventListener: (name, fn) => { (listeners[name] = listeners[name] || []).push(fn); },
  };
  vm.createContext(ctx);
  const src = fs.readFileSync(path.join(__dirname, '..', 'player-lib', 'library.js'), 'utf8');
  vm.runInContext(`${src}\n;globalThis.__Library = Library;`, ctx);
  const fire = (name) => { for (const fn of listeners[name] || []) fn({ type: name }); };
  return { Library: ctx.__Library, calls, fire };
}

/** A setTimeout that only runs the given delay's callbacks when asked. */
function heldTimers(holdMs) {
  const held = [];
  const fn = (cb, ms, ...a) => (ms === holdMs ? (held.push(cb), 0) : setTimeout(cb, ms, ...a));
  return { fn, runHeld: () => { for (const cb of held.splice(0)) cb(); } };
}
const settle = () => new Promise(r => setTimeout(r, 20));
async function opened(p) {
  let done = false;
  p.then(() => { done = true; });
  await settle();
  return done;
}

const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const nulls = (rows) => rows.filter(r => !r).length;

test('a fetch never loses its own rows to eviction (the verifier repro)', async () => {
  const { Library } = loadLibrary();
  await Library.fetchRows(range(60001, 61000));
  await Library.fetchRows(range(62001, 70500));
  const sel = range(60001, 62000);
  const rows = await Library.fetchRows(sel, { strict: true });
  assert.strictEqual(nulls(rows), 0);
  assert.deepStrictEqual(rows.map(r => r.id), sel);
  assert.strictEqual(rows.failed, 0);
  assert.strictEqual(rows.gone, 0);
});

test('one 12,000-id call, past the 10,000-row cap, comes back whole', async () => {
  const { Library } = loadLibrary();
  await Library.fetchRows(range(1, 9000));
  const big = range(30001, 42000);
  const rows = await Library.fetchRows(big);
  assert.strictEqual(nulls(rows), 0);
  assert.strictEqual(rows.length, 12000);
  // The cap applies again once nothing is held.
  await Library.fetchRows([1]);
  assert.ok(Library._stats().rows <= 12001);
});

test('overlapping calls each get every row they asked for', async () => {
  const { Library } = loadLibrary();
  const [a, b, c] = await Promise.all([
    Library.fetchRows(range(1, 11000)),
    Library.fetchRows(range(5001, 16000)),
    Library.fetchRows(range(15001, 26000)),
  ]);
  assert.deepStrictEqual([nulls(a), nulls(b), nulls(c)], [0, 0, 0]);
});

test('missing records are counted as gone; a failed request is an error in strict mode', async () => {
  const { Library } = loadLibrary();
  const rows = await Library.fetchRows([1, 2, MAX_ID + 5]);
  assert.strictEqual(nulls(rows), 1);
  assert.strictEqual(rows.gone, 1);
  assert.strictEqual(rows.failed, 0);

  const loose = await Library.fetchRows([3, OFFLINE_FROM + 1]);
  // One request carried both ids, so both could not be loaded.
  assert.strictEqual(loose.failed, 2, 'not strict: reported, not thrown');
  assert.strictEqual(nulls(loose), 2);
  await assert.rejects(Library.fetchRows([4, OFFLINE_FROM + 2], { strict: true }),
    (err) => err instanceof Library.RowsUnavailable && err.count === 2 && /could not be loaded/.test(err.message));
});

/* Start-up reads the grid does not need wait for the first screen of
   pictures (Library.afterFirstPictures), with a 1.5 s fallback and the first
   click or key; never while the library is locked. */

test('afterFirstPictures: opens when the pictures are in, once the start-up check is done', async () => {
  const t = heldTimers(1500);
  const { Library } = loadLibrary({ setTimeoutFn: t.fn });
  const p = Library.afterFirstPictures();
  assert.strictEqual(await opened(p), false, 'nothing before the pictures');
  Library.firstPicturesShown();
  assert.strictEqual(await opened(p), false, 'still waits for the start-up check (boot)');
  assert.strictEqual(await Library.boot(), 'ready');
  assert.strictEqual(await opened(p), true);
  assert.strictEqual(Library.firstPicturesDone, true);
});

test('afterFirstPictures: the 1.5 s fallback and the first key or click open it too', async () => {
  const t = heldTimers(1500);
  const a = loadLibrary({ setTimeoutFn: t.fn });
  await a.Library.boot();
  assert.strictEqual(await opened(a.Library.afterFirstPictures()), false);
  t.runHeld();   // 1.5 s later
  assert.strictEqual(await opened(a.Library.afterFirstPictures()), true);

  for (const ev of ['pointerdown', 'keydown']) {
    const b = loadLibrary({ setTimeoutFn: heldTimers(1500).fn });
    await b.Library.boot();
    assert.strictEqual(await opened(b.Library.afterFirstPictures()), false);
    b.fire(ev);
    assert.strictEqual(await opened(b.Library.afterFirstPictures()), true, ev);
  }
});

test('afterFirstPictures: a locked library never opens it (the unlock reloads the page)', async () => {
  const t = heldTimers(1500);
  const { Library, fire } = loadLibrary({ versionStatus: 423, setTimeoutFn: t.fn });
  assert.strictEqual(await Library.boot(), 'locked');
  Library.firstPicturesShown();
  t.runHeld();
  fire('pointerdown');
  assert.strictEqual(await opened(Library.afterFirstPictures()), false);
});
