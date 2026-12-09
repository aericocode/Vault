/**
 * Import from Stash over HTTP (server/stash-routes.js): find (a fake home),
 * open the one found, poll the job, apply with options, refusals (bad body,
 * nothing picked, a second job while one runs), the picker with
 * VAULT_DISABLE_NATIVE_PICKER, cancel, close, and the lock (423, and the
 * open library is dropped).
 */

'use strict';

require('./helpers/no-real-lm');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-stash-routes-'));
process.env.VAULT_DB = path.join(tmp, 'library.db');
process.env.VAULT_SETTINGS_FILE = path.join(tmp, 'settings.json');
process.env.VAULT_OFFLINE = '1';
process.env.VAULT_STAGE_NO_MPV = '1';
process.env.VAULT_DISABLE_NATIVE_PICKER = '1';
process.env.VAULT_STASH_HOME = path.join(tmp, 'home');
delete process.env.VAULT_DB_PASSWORD;

const db = require('../lib/database');
const vault = require('../lib/vault');
const job = require('../lib/stash/job');
const { makeStash } = require('./helpers/stash-fixture');
const { app } = require('../server/index');

let server, base, mediaId;

test.before(async () => {
  db.init();
  const lib = path.join(tmp, 'media');
  mediaId = Number(db.get().prepare("INSERT INTO media (filepath, filename, media_type, filesize_bytes) VALUES (?, 'a.mp4', 'video', 1234)")
    .run(path.join(lib, 'a.mp4')).lastInsertRowid);
  const stashDir = path.join(tmp, 'home', '.stash');
  fs.mkdirSync(stashDir, { recursive: true });
  const s = makeStash(path.join(stashDir, 'stash-go.sqlite'));
  const t = s.tag('PMV');
  s.scene({ title: 'Hello', rating: 100, tags: [t], plays: ['2026-07-12T18:24:02Z'] }, [s.file(s.folder(lib), 'a.mp4', 1234)]);
  s.close();
  fs.writeFileSync(path.join(stashDir, 'config.yml'), 'blobs_storage: FILESYSTEM\nstash:\n  - path: D:\\Media\n');
  job._setForTest({ tempRoot: tmp });
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  vault._locked = false;
  await job.close();
  await new Promise((resolve) => server.close(resolve));
  db.close();
  require('./helpers/stash-fixture').cleanTemp(tmp)
});

const get = (p) => fetch(base + p);
const post = (p, body) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
const json = async (r, status = 200) => { const b = await r.json(); assert.strictEqual(r.status, status, JSON.stringify(b)); return b; };
async function until(states) {
  for (let i = 0; i < 400; i++) {
    const { job: j } = await json(await get('/api/stash/job'));
    if (j && states.includes(j.state)) return j;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('job did not settle');
}

test('find, open, look, apply, close', async () => {
  assert.deepStrictEqual(await json(await get('/api/stash/job')), { job: null });
  const { found } = await json(await get('/api/stash/find'));
  assert.strictEqual(found.length, 1);
  assert.strictEqual(found[0].index, 0);
  assert.strictEqual(found[0].name, 'stash-go.sqlite');
  assert.deepStrictEqual(found[0].libraryPaths, ['D:\\Media']);

  const opened = await json(await post('/api/stash/open', { from: 'found', index: 0 }));
  assert.ok(['opening', 'looking', 'ready'].includes(opened.job.state));
  const ready = await until(['ready', 'failed']);
  assert.strictEqual(ready.state, 'ready', JSON.stringify(ready.error));
  assert.strictEqual(ready.file.name, 'stash-go.sqlite');
  assert.strictEqual(ready.file.kind, 'database');
  assert.strictEqual(ready.look.scenes.matched, 1);
  assert.strictEqual(ready.look.would.rating, 1);
  assert.strictEqual(ready.result, null);

  assert.strictEqual((await json(await post('/api/stash/apply', { options: { rating: 'no' } }), 400)).code, 'BAD_REQUEST');
  assert.strictEqual((await json(await post('/api/stash/apply', { options: [] }), 400)).code, 'BAD_REQUEST');
  await json(await post('/api/stash/apply', { options: { views: false } }));
  const done = await until(['done', 'failed']);
  assert.strictEqual(done.state, 'done', JSON.stringify(done.error));
  assert.strictEqual(done.result.ratings, 1);
  assert.strictEqual(done.result.views.files, 0, 'views switched off');
  const row = db.get().prepare('SELECT user_rating, view_count, user_notes FROM media WHERE id = ?').get(mediaId);
  assert.strictEqual(row.user_rating, 5);
  assert.strictEqual(row.view_count, 0);
  assert.deepStrictEqual(JSON.parse(row.user_notes).map((n) => n.text), ['Hello', 'PMV']);

  assert.deepStrictEqual(await json(await post('/api/stash/close')), { ok: true });
  assert.deepStrictEqual(await json(await get('/api/stash/job')), { job: null });
  assert.strictEqual((await json(await post('/api/stash/apply', {}), 409)).code, 'STASH_NO_JOB');
});

test('a window stops and closes only its own job: cancel and close with an id that is not the job do nothing', async () => {
  await json(await get('/api/stash/find'));
  const opened = await json(await post('/api/stash/open', { from: 'found', index: 0 }));
  const ready = await until(['ready', 'failed']);
  assert.strictEqual(ready.id, opened.job.id);
  assert.strictEqual(ready.action, 'look', 'the job says what it last started');
  // Another window's id (or an old one): nothing happens.
  assert.deepStrictEqual(await json(await post('/api/stash/close', { id: 'not-this-one' })), { ok: true, skipped: true });
  assert.strictEqual((await json(await post('/api/stash/cancel', { id: 'not-this-one' }))).skipped, true);
  assert.strictEqual((await json(await get('/api/stash/job'))).job.state, 'ready', 'still open');
  assert.strictEqual((await json(await post('/api/stash/close', { id: 7 }), 400)).code, 'BAD_REQUEST');
  // The Add, then a window that opens later sees what it was (action apply).
  await json(await post('/api/stash/apply', {}));
  const done = await until(['done', 'failed']);
  assert.strictEqual(done.action, 'apply');
  // Its own id: closed.
  assert.deepStrictEqual(await json(await post('/api/stash/close', { id: ready.id })), { ok: true });
  assert.deepStrictEqual(await json(await get('/api/stash/job')), { job: null });
  // Without an id, as before: closes whatever is open.
  await json(await post('/api/stash/open', { from: 'found', index: 0 }));
  await until(['ready']);
  assert.deepStrictEqual(await json(await post('/api/stash/close', {})), { ok: true });
  assert.deepStrictEqual(await json(await get('/api/stash/job')), { job: null });
});

test('a typed path in quotes (Windows "Copy as path") is used; the checks stay as strict', async () => {
  const { unquotePath } = require('../server/stash-routes');
  assert.strictEqual(unquotePath('"D:\\Media"'), 'D:\\Media');
  assert.strictEqual(unquotePath('  "D:\\Media"  '), 'D:\\Media');
  assert.strictEqual(unquotePath("'D:\\Media'"), 'D:\\Media');
  assert.strictEqual(unquotePath('" D:\\Media "'), 'D:\\Media');
  assert.strictEqual(unquotePath('""D:\\Media""'), '"D:\\Media"', 'one pair only');
  assert.strictEqual(unquotePath('"D:\\Media'), '"D:\\Media', 'a lone quote stays (and is refused by the checks)');
  assert.strictEqual(unquotePath('D:\\Media'), 'D:\\Media');
  assert.strictEqual(unquotePath(5), 5);
  await json(await get('/api/stash/find'));
  await json(await post('/api/stash/open', { from: 'found', index: 0 }));
  await until(['ready']);
  const media = path.join(tmp, 'media');
  fs.mkdirSync(media, { recursive: true });
  // The Stash file is under `media` (matched by path), so its folder can be placed by hand on itself.
  const placed = await json(await post('/api/stash/mapping', { from: media, to: `"${media}"` }));
  assert.ok(['looking', 'ready'].includes(placed.job.state));
  const after = await until(['ready', 'failed']);
  assert.strictEqual(after.state, 'ready');
  assert.deepStrictEqual(after.look.handMappings.map((m) => m.to), [media], 'stored without the quotes');
  // Still refused: a relative path in quotes, a lone quote, a device path in quotes.
  for (const to of ['"relative\\x"', `"${media}`, '"\\\\.\\C:\\x"']) {
    assert.strictEqual((await json(await post('/api/stash/mapping', { from: media, to }), 400)).code, 'BAD_PATH', to);
  }
  await json(await post('/api/stash/close', {}));
});

test('the picked file off Windows: one pair of quotes goes, spaces at either end stay (a POSIX name can end in one)', async () => {
  const { unquotePath, buildRouter } = require('../server/stash-routes');
  assert.strictEqual(unquotePath('/x/a.sqlite ', { trim: false }), '/x/a.sqlite ');
  assert.strictEqual(unquotePath(' /x/a.sqlite', { trim: false }), ' /x/a.sqlite');
  assert.strictEqual(unquotePath('"/x/a.sqlite "', { trim: false }), '/x/a.sqlite ');
  assert.strictEqual(unquotePath("'/x/a.sqlite'", { trim: false }), '/x/a.sqlite');
  assert.strictEqual(unquotePath('""/x""', { trim: false }), '"/x"', 'one pair only');
  assert.strictEqual(unquotePath(' "/x" ', { trim: false }), ' "/x" ', 'quotes inside spaces are not wrapping quotes');
  assert.strictEqual(unquotePath(5, { trim: false }), 5);
  // The route, with platform linux: the path the file lookup gets is exactly the one sent, less the quotes.
  const express = require('express');
  const a = express();
  a.use(express.json());
  a.use('/api', buildRouter({ platform: 'linux', tempRoot: tmp, home: path.join(tmp, 'home') }));
  const srv = await new Promise((resolve) => { const s = a.listen(0, '127.0.0.1', () => resolve(s)); });
  const looked = [];
  const realStat = fs.statSync;
  fs.statSync = function (p, ...rest) {
    if (typeof p === 'string' && p.startsWith('/stash-pick-test/')) { looked.push(p); return { size: 5, mtime: new Date(0) }; }
    return realStat.call(this, p, ...rest);
  };
  try {
    const pick = async (p) => {
      const r = await fetch(`http://127.0.0.1:${srv.address().port}/api/stash/pick`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: p }) });
      return { status: r.status, body: await r.json() };
    };
    const cases = [
      ['/stash-pick-test/stash-go.sqlite ', 200, '/stash-pick-test/stash-go.sqlite '],
      ['"/stash-pick-test/stash-go.sqlite "', 200, '/stash-pick-test/stash-go.sqlite '],
      ["'/stash-pick-test/stash-go.sqlite'", 200, '/stash-pick-test/stash-go.sqlite'],
      [' /stash-pick-test/stash-go.sqlite', 400, null],    // not absolute with the space kept: refused, not repaired
      ['"/stash-pick-test/../etc/x"', 400, null],
      ['""/stash-pick-test/x""', 400, null],
    ];
    for (const [sent, status, want] of cases) {
      looked.length = 0;
      const r = await pick(sent);
      assert.strictEqual(r.status, status, `${JSON.stringify(sent)}: ${JSON.stringify(r.body)}`);
      if (want) {
        assert.strictEqual(r.body.picked.path, want, JSON.stringify(sent));
        assert.deepStrictEqual(looked, [want], 'looked up exactly that path');
      } else {
        assert.strictEqual(r.body.code, 'BAD_PATH');
        assert.deepStrictEqual(looked, [], 'nothing looked up');
      }
    }
  } finally {
    fs.statSync = realStat;
    await new Promise((resolve) => srv.close(resolve));
  }
});

test('Brought in before: an import whose last Add did not reach the end is marked unfinished', () => {
  const { markUnfinished } = require('../server/stash-routes');
  const d = db.get();
  require('../lib/stash/log').ensure(d);
  const src = 'f'.repeat(16);
  const run = (state) => d.prepare('INSERT INTO stash_import_runs (source, name, started_at, state) VALUES (?, ?, ?, ?)').run(src, 'x', new Date().toISOString(), state);
  const list = [{ source: src, name: 'x', files: 1 }];
  run('done');
  assert.ok(!markUnfinished(list, d)[0].unfinished);
  run('running');   // Vault ended while it ran: the row never got its end
  assert.strictEqual(markUnfinished(list, d)[0].unfinished, true);
  run('canceled');
  assert.strictEqual(markUnfinished(list, d)[0].unfinished, true);
  run('takeout-stopped');   // take-out rows do not count here (they have their own marker)
  assert.strictEqual(markUnfinished(list, d)[0].unfinished, true);
  run('done');
  assert.ok(!markUnfinished(list, d)[0].unfinished, 'a later Add that finished');
  // A take-out running now: its own run row is the latest; the list says it is being taken out, not stopped.
  const realStatus = job.status;
  try {
    job.status = () => ({ id: 'x', kind: 'takeout', state: 'takingOut', takeout: { source: src } });
    const now = markUnfinished([{ ...list[0], takeoutStopped: true }], d)[0];
    assert.strictEqual(now.takeoutStopped, false);
    assert.strictEqual(now.takingOut, true);
    const other = markUnfinished([{ source: 'e'.repeat(16), takeoutStopped: true }], d)[0];
    assert.strictEqual(other.takeoutStopped, true, 'another import keeps its marker');
    job.status = () => ({ id: 'x', kind: 'takeout', state: 'canceled', takeout: { source: src } });
    assert.strictEqual(markUnfinished([{ ...list[0], takeoutStopped: true }], d)[0].takeoutStopped, true, 'stopped: stopped');
  } finally { job.status = realStatus; }
  d.prepare('DELETE FROM stash_import_runs WHERE source = ?').run(src);
});

test('refusals: bad from, nothing picked, a stale found index, the picker when native pickers are off', async () => {
  assert.strictEqual((await json(await post('/api/stash/open', { from: 'disk', path: 'C:\\x.sqlite' }), 400)).code, 'BAD_REQUEST');
  assert.strictEqual((await json(await post('/api/stash/open', { from: 'picked' }), 409)).code, 'STASH_NOTHING_PICKED');
  assert.strictEqual((await json(await post('/api/stash/open', { from: 'found', index: 7 }), 409)).code, 'STASH_NOT_FOUND_AGAIN');
  const r = await post('/api/stash/pick', {});
  if (process.platform === 'win32') {
    assert.strictEqual(r.status, 409, 'no Windows file picker on a test server');
    // A path from the page is never taken on Windows.
    assert.strictEqual((await post('/api/stash/pick', { path: path.join(tmp, 'home', '.stash', 'stash-go.sqlite') })).status, 409);
  } else {
    const b = await json(r);
    assert.strictEqual(b.fallback, true);
    const picked = await json(await post('/api/stash/pick', { path: path.join(tmp, 'home', '.stash', 'stash-go.sqlite') }));
    assert.strictEqual(picked.picked.name, 'stash-go.sqlite');
    assert.strictEqual((await json(await post('/api/stash/pick', { path: 'relative/x.sqlite' }), 400)).code, 'BAD_PATH');
  }
});

test('one job at a time; cancel; a lock drops the open library and the routes answer 423', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  job._setForTest({ sliceMs: 0, yieldFn: () => gate });
  await json(await get('/api/stash/find'));
  await json(await post('/api/stash/open', { from: 'found' }));
  assert.strictEqual((await json(await post('/api/stash/open', { from: 'found' }), 409)).code, 'STASH_BUSY');
  const c = await json(await post('/api/stash/cancel'));
  assert.ok(['opening', 'looking'].includes(c.job.state));
  release();
  const settled = await until(['canceled', 'ready', 'failed']);
  assert.strictEqual(settled.state, 'canceled');
  assert.strictEqual(settled.look, null);
  assert.strictEqual((await json(await post('/api/stash/apply', {}), 409)).code, 'STASH_NO_PLAN');
  job._setForTest({ sliceMs: undefined, yieldFn: undefined });

  await json(await post('/api/stash/open', { from: 'found' }));
  await until(['ready']);
  vault._locked = true;
  vault._notify('locked');
  try {
    assert.strictEqual((await get('/api/stash/job')).status, 423);
    assert.strictEqual((await post('/api/stash/open', { from: 'found' })).status, 423);
  } finally {
    vault._locked = false;
  }
  await job._waitForTest();
  assert.strictEqual(job.status(), null, 'the lock closed the open library');
});
