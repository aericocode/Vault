/**
 * Vault mode (an encrypted library) in player-lib/thumbs.js, run in a VM:
 * a thumbnail already on its way is not asked for again when the grid draws
 * new <img> tags for the same tile, hover frames are fetched once per tile
 * and kept for the last few tiles, and a tile whose picture is still coming
 * counts as loading (so the next pages' prefetch waits for it).
 */

require('./helpers/no-real-lm');   // never the user's own LM Studio
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function load({ answer } = {}) {
  const calls = [];
  const revoked = [];
  const timers = [];
  let urlSeq = 0;
  const pending = [];   // fetches held until release()
  const ctx = {
    console, clearTimeout, Promise, Map, Set, JSON, Math, Date, Error, Number, String, Array, Object, Boolean, RegExp,
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    fetch: (url) => {
      calls.push(String(url));
      return new Promise((resolve) => pending.push(() => resolve((answer || (() => ({ ok: true })))(String(url)))));
    },
    document: { addEventListener: () => {}, querySelectorAll: () => [], getElementById: () => null },
    URL: { createObjectURL: () => `blob:${++urlSeq}`, revokeObjectURL: (u) => revoked.push(u) },
    HTMLImageElement: class {},
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'player-lib', 'thumbs.js'), 'utf8'), ctx);
  const release = async () => {
    while (pending.length) pending.shift()();
    for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r));
  };
  return { t: ctx, calls, revoked, timers, release };
}

const res = ({ ok = true, status = 200, pendingThumb = false } = {}) => ({
  ok, status,
  headers: { get: (h) => (h === 'X-Thumb' && pendingThumb ? 'pending' : null) },
  blob: async () => ({ size: 100 }),
});

function img(id, attrs = {}) {
  const a = { 'data-thumb-src': `/thumb/${id}`, ...attrs };
  return {
    isConnected: true, style: {}, parentElement: null, complete: true,
    dataset: { thumbId: String(id), thumbSrc: a['data-thumb-src'] },
    getAttribute(n) { return n === 'src' ? (this.src || null) : (a[n] ?? null); },
  };
}

test('one request per thumbnail while it is on its way, however many tiles ask', async () => {
  const { t, calls, release } = load({ answer: () => res() });
  const imgs = [img(7), img(7), img(7), img(7), img(8)];
  const done = imgs.map(i => t.loadBlobThumb(i, Number(i.dataset.thumbId), `/thumb/${i.dataset.thumbId}`, 0));
  await release();
  await Promise.all(done);
  assert.deepStrictEqual(calls, ['/thumb/7', '/thumb/8']);
  for (const i of imgs) assert.match(i.src, /^blob:/, 'every tile shows the picture');
  assert.strictEqual(imgs[0].src, imgs[3].src, 'the same object URL');
  // Later draws of the same tile take it from memory.
  const again = img(7);
  await t.loadBlobThumb(again, 7, '/thumb/7', 0);
  assert.strictEqual(calls.length, 2);
  assert.strictEqual(again.src, imgs[0].src);
});

test('a still-generating thumbnail: one request, every tile waits and retries; a missing one is asked once', async () => {
  const { t, calls, timers, release } = load({ answer: (u) => (u === '/thumb/1' ? res({ ok: false, status: 404, pendingThumb: true }) : res({ ok: false, status: 404 })) });
  const a = img(1), b = img(1), c = img(2), d = img(2);
  const done = [a, b, c, d].map(i => t.loadBlobThumb(i, Number(i.dataset.thumbId), `/thumb/${i.dataset.thumbId}`, 0));
  await release();
  await Promise.all(done);
  assert.deepStrictEqual(calls, ['/thumb/1', '/thumb/2']);
  for (const i of [a, b, c, d]) assert.strictEqual(i.style.display, 'none');
  assert.strictEqual(timers.filter(x => x.ms === 1000).length, 2, 'both waiting tiles keep their own retry');
  await t.loadBlobThumb(img(2), 2, '/thumb/2', 0);
  assert.strictEqual(calls.length, 2, 'a thumbnail known missing is not asked for again');
});

test('a failed request is not reused: the next draw asks again; locking forgets requests on their way', async () => {
  let fail = true;
  const { t, calls, release } = load({ answer: () => res() });
  t.fetch = (url) => { calls.push(url); return fail ? Promise.reject(new TypeError('Failed to fetch')) : Promise.resolve(res()); };
  const a = img(3);
  await t.loadBlobThumb(a, 3, '/thumb/3', 0);
  assert.strictEqual(a.style.display, 'none');
  fail = false;
  const b = img(3);
  await t.loadBlobThumb(b, 3, '/thumb/3', 0);
  assert.strictEqual(calls.length, 2);
  assert.match(b.src, /^blob:/);
  t.revokeThumbBlobs();
  const c = img(3);
  await t.loadBlobThumb(c, 3, '/thumb/3', 0);
  assert.strictEqual(calls.length, 3, 'nothing decrypted is kept after a lock');
  await release();
});

test('hover frames in vault mode: each frame fetched once, kept for the last four tiles, dropped on lock', async () => {
  const { t, calls, revoked, release } = load({ answer: () => res() });
  const first = [t.scrubFrameSrc(10, 0), t.scrubFrameSrc(10, 0), t.scrubFrameSrc(10, 1)];
  await release();
  const [u0, u0b, u1] = await Promise.all(first);
  assert.strictEqual(u0, u0b);
  assert.notStrictEqual(u0, u1);
  assert.deepStrictEqual(calls, ['/scrub/10/0', '/scrub/10/1']);
  // Hover the same tile again later: no request.
  assert.strictEqual(await t.scrubFrameSrc(10, 0), u0);
  assert.strictEqual(calls.length, 2);
  // Four more tiles push tile 10 out, and its frames are let go.
  for (const id of [11, 12, 13, 14]) t.scrubFrameSrc(id, 0);
  await release();
  await new Promise(r => setImmediate(r));
  assert.ok(revoked.includes(u0) && revoked.includes(u1), 'the oldest tile\'s frames are revoked');
  t.scrubFrameSrc(10, 0);
  assert.strictEqual(calls.filter(c => c === '/scrub/10/0').length, 2, 'asked again once it was dropped');
  await release();
  t.revokeThumbBlobs();
  await new Promise(r => setImmediate(r));
  t.scrubFrameSrc(14, 0);
  assert.strictEqual(calls.filter(c => c === '/scrub/14/0').length, 2, 'a lock drops the frames too');
  await release();
});

test('a frame the server does not have shows the still picture and is not asked for on every step', async () => {
  const { t, calls, release } = load({ answer: () => res({ ok: false, status: 404 }) });
  const p = t.scrubFrameSrc(20, 3);
  await release();
  assert.strictEqual(await p, null);
  assert.strictEqual(await t.scrubFrameSrc(20, 3), null);
  assert.strictEqual(calls.length, 1);
});

test('a vault-mode tile whose picture is still coming counts as loading (prefetch and the first-pictures gate wait)', () => {
  const { t } = load();
  const waiting = img(5);                  // no src yet, not hidden
  assert.strictEqual(t.thumbImgSettled(waiting), false);
  waiting.src = 'blob:1'; waiting.complete = false;
  assert.strictEqual(t.thumbImgSettled(waiting), false, 'set, not decoded yet');
  waiting.complete = true;
  assert.strictEqual(t.thumbImgSettled(waiting), true);
  const none = img(6); none.style.display = 'none';
  assert.strictEqual(t.thumbImgSettled(none), true, 'hidden for having no picture');
  const gone = img(7); gone.isConnected = false;
  assert.strictEqual(t.thumbImgSettled(gone), true);
  const plain = { isConnected: true, style: {}, dataset: {}, complete: true, getAttribute: (n) => (n === 'src' ? '/thumb/8?v=1' : null) };
  assert.strictEqual(t.thumbImgSettled(plain), true, 'plain mode: as before, complete');
  // gridStillLoading reads the same rule.
  t.document.querySelectorAll = () => [img(9)];
  assert.strictEqual(t.gridStillLoading(), true);
  const cards = fs.readFileSync(path.join(__dirname, '..', 'player-lib', 'cards.js'), 'utf8');
  assert.match(cards, /const shown = \(img\) => thumbImgSettled\(img\);/, 'watchFirstPictures uses it too');
});
