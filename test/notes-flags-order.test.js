/**
 * notes.js postFlags: saves for one file go out in the order they were made
 * and an answer never puts back a field the page has changed again since, so
 * what was clicked last is what ends up saved and shown (the heart and the
 * rating, from the Stage bar, the grid tile, the preview pane, the dock and
 * the table, which all save through toggleStar / setRating / postFlags).
 * A failed save shows the server's value again; a file the server no longer
 * has leaves the cache.
 *
 * The fake server applies a save when it arrives and answers with the whole
 * row after a delay of the test's choosing, so answers can come back late
 * and out of order, as over a slow or busy connection.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * notes.js in a VM with one cached row (id 7).
 *   delay(n, body)  ms before the n-th save's answer (0-based)
 *   fail(n, body)   an HTTP status for the n-th save instead of saving it
 */
function page({ row = {}, delay = () => 0, fail = () => 0 } = {}) {
  const server = { id: 7, filepath: 'C:/v/seven.mp4', filename: 'seven.mp4', user_starred: 0, user_rating: 0, user_notes: '', ...row };
  let serverHas = true;
  const item = { ...server };
  const byPath = new Map([[item.filepath, item]]);
  const saves = [];
  const toasts = [];
  const forgot = [];
  const patched = [];
  let n = 0;
  let inflight = 0;
  const ctx = {
    console: { ...console, error() {} }, setTimeout, clearTimeout, Promise, JSON, Math, Map, Set, Object, Array, Number, String, Error, RegExp, parseInt,
    document: { addEventListener() {}, querySelectorAll: () => [] },
    CSS: { escape: (s) => s },
    escapeHtml: (s) => String(s),
    showToast: (t) => toasts.push(t),
    renderResults() {},
    Library: {
      rowByPath: (p) => byPath.get(p) || null,
      ownWrite: (p) => p,
      patchRow: (r) => patched.push({ ...r }),
      forget: (ids) => { forgot.push(...ids); byPath.clear(); },
    },
    fetch: async (url, opts = {}) => {
      inflight++;
      try { return await answer(url, opts); } finally { inflight--; }
    },
  };
  const answer = async (url, opts) => {
    {
      if (url === '/api/media/rows') return { ok: true, status: 200, json: async () => ({ rows: serverHas ? [{ ...server }] : [] }) };
      const body = JSON.parse(opts.body);
      const k = n++;
      const status = fail(k, body);
      if (!status && serverHas) Object.assign(server, body);
      saves.push({ k, body, status: status || (serverHas ? 200 : 400) });
      const answerRow = { ...server };
      await sleep(delay(k, body));
      if (status) return { ok: false, status, json: async () => ({}) };
      if (!serverHas) return { ok: false, status: 400, json: async () => ({ error: 'no valid fields or row not found' }) };
      return { ok: true, status: 200, json: async () => answerRow };
    }
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'player-lib/notes.js'), 'utf8'), ctx);
  return {
    ctx, item, server, saves, toasts, forgot, patched,
    heart: () => ctx.toggleStar(item.filepath),
    // A star as every rating control sends it: the current rating clears (0)
    star: (v) => ctx.setRating(item.filepath, item.user_rating === v ? 0 : v),
    remove() { serverHas = false; },
    idle: async () => { for (let quiet = 0, i = 0; quiet < 4 && i < 400; i++) { await sleep(10); quiet = inflight ? 0 : quiet + 1; } },
  };
}

test('three heart clicks with no gap, the middle answer last: saved and shown is what was clicked last', async () => {
  for (const start of [0, 1]) {
    const p = page({ row: { user_starred: start }, delay: (k) => [0, 120, 0][k] ?? 0 });
    p.heart(); p.heart(); p.heart();
    assert.strictEqual(p.item.user_starred, 1 - start, 'the page shows the last click at once');
    await p.idle();
    assert.strictEqual(p.server.user_starred, 1 - start, `start ${start}: saved`);
    assert.strictEqual(p.item.user_starred, 1 - start, `start ${start}: shown`);
    assert.deepStrictEqual(p.saves.map((s) => s.body.user_starred), [1 - start, start, 1 - start], 'sent in click order');
  }
});

test('three heart clicks 120 ms apart over a 150 ms connection: the last click wins', async () => {
  const p = page({ row: { user_starred: 1 }, delay: () => 150 });
  p.heart(); await sleep(120); p.heart(); await sleep(120); p.heart();
  await p.idle();
  assert.deepStrictEqual([p.server.user_starred, p.item.user_starred], [0, 0]);
});

test('heart, star 4, heart, star 4 at 40 ms apart, the first answer landing between them: the second click on 4 clears it', async () => {
  // The heart's answer (rating still 0 then) lands after the first star click
  const p = page({ delay: (k) => (k === 0 ? 50 : 150) });
  p.heart(); await sleep(40);
  p.star(4); await sleep(40);
  p.heart(); await sleep(40);
  p.star(4);
  assert.deepStrictEqual([p.item.user_starred, p.item.user_rating], [0, 0], 'the page reads its own newest values');
  await p.idle();
  assert.deepStrictEqual([p.server.user_starred, p.server.user_rating], [0, 0], 'saved');
  assert.deepStrictEqual([p.item.user_starred, p.item.user_rating], [0, 0], 'shown');
  assert.deepStrictEqual(p.saves.map((s) => s.body), [{ user_starred: 1 }, { user_rating: 4 }, { user_starred: 0 }, { user_rating: 0 }], 'one field per save, as before');
});

test('answers in any order and latency: random runs always end with the last click saved and shown', async () => {
  let seed = 7;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  for (let run = 0; run < 25; run++) {
    const p = page({ delay: () => Math.floor(rnd() * 60) });
    const clicks = 3 + Math.floor(rnd() * 5);
    for (let i = 0; i < clicks; i++) {
      if (rnd() < 0.5) p.heart(); else p.star(1 + Math.floor(rnd() * 5));
      await sleep(Math.floor(rnd() * 25));
    }
    const want = [p.item.user_starred, p.item.user_rating];
    await p.idle();
    assert.deepStrictEqual([p.server.user_starred, p.server.user_rating], want, `run ${run}: saved`);
    assert.deepStrictEqual([p.item.user_starred, p.item.user_rating], want, `run ${run}: shown`);
  }
});

test('a failed save in the middle: the toast as before, the page shows what the server has, and later clicks still win', async () => {
  // Heart (saved), heart (fails), star 3 (saved)
  const p = page({ delay: () => 30, fail: (k) => (k === 1 ? 500 : 0) });
  p.heart(); p.heart(); p.star(3);
  await p.idle();
  assert.deepStrictEqual(p.toasts, ['⚠ Save failed: Server returned 500']);
  assert.deepStrictEqual([p.server.user_starred, p.server.user_rating], [1, 3]);
  assert.deepStrictEqual([p.item.user_starred, p.item.user_rating], [1, 3], 'the heart the server has, not the unsaved click');
  // The last save fails: the page goes back to the server's value
  const q = page({ delay: () => 20, fail: (k) => (k === 1 ? 503 : 0) });
  q.star(2); q.star(5);
  assert.strictEqual(q.item.user_rating, 5);
  await q.idle();
  assert.deepStrictEqual([q.server.user_rating, q.item.user_rating], [2, 2]);
  // A lone save that fails: the click is taken back
  const r = page({ row: { user_rating: 1 }, fail: () => 500 });
  r.star(5);
  await r.idle();
  assert.deepStrictEqual([r.server.user_rating, r.item.user_rating], [1, 1]);
  assert.strictEqual(r.toasts.length, 1);
});

test('a save refused because the file left the library: the row leaves the cache (the Stage bar and the grid let go of it)', async () => {
  const p = page();
  p.remove();
  p.heart();
  await p.idle();
  assert.deepStrictEqual(p.toasts, ['⚠ Save failed: Server returned 400']);
  assert.deepStrictEqual(p.forgot, [7]);
});

test('a save that succeeds still merges the server\'s row (fields nobody is changing)', async () => {
  const p = page({ row: { view_count: 2 } });
  p.server.view_count = 5;
  p.heart();
  await p.idle();
  assert.strictEqual(p.item.view_count, 5);
  assert.strictEqual(p.patched.length, 1);
});
