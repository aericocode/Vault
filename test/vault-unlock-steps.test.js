/**
 * The unlock in steps (lib/vault.js unlockInSteps, POST /api/vault/unlock,
 * GET /api/vault/unlock-progress) and the lock screen's progress helper
 * (player-lib/unlock-progress.js).
 *
 * The unlock used to run in one synchronous block. It now lets the event loop
 * run between its steps so the lock screen can show which one is running.
 * These tests pin what must not change because of that:
 *  - the steps run in the order the progress reports them, and the progress
 *    says nothing but the step, how long it has run, and done / failed;
 *  - a wrong password gets exactly the old answer, at once, and moves nothing;
 *  - between steps every route answers as locked and nothing is open;
 *  - a second unlock, a lock, Exit Vault or a step that throws mid-unlock
 *    leave no open connection and no half-unlocked state.
 *
 * Real encryption on a throwaway library in a temp folder.
 */

require('./helpers/no-real-lm');   // never the user's own LM Studio
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const vm = require('node:vm');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-unlock-steps-'));
process.env.VAULT_DB = path.join(tmp, 'library.db');
process.env.VAULT_SECURE_ASSETS = path.join(tmp, 'secure_assets.db');
process.env.VAULT_THUMBS = path.join(tmp, 'thumbs');
process.env.VAULT_SETTINGS_FILE = path.join(tmp, 'settings.json');
process.env.VAULT_OFFLINE = '1';
delete process.env.VAULT_DB_PASSWORD;
delete process.env.VAULT_TEST_UNLOCK_STEP_DELAY_MS;

const db = require('../lib/database');
const secureAssets = require('../lib/secure-assets');
const vault = require('../lib/vault');
const { app } = require('../server/index');

const PASS = 'unlock-steps-pass-7f3a';
let server;
let port;
let cipher = true;

test.before(async () => {
  db.init();
  cipher = typeof db.get().pragma === 'function' && db.get().pragma('cipher', { simple: true }) != null;
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  port = server.address().port;
  if (cipher) {
    db.get().prepare("INSERT INTO media (filepath, filename, media_type) VALUES ('C:/x/secret-name.mp4', 'secret-name.mp4', 'video')").run();
    await vault.setPassword(PASS);
    await vault.lock({ force: true });
  }
});
test.after(async () => {
  try { if (vault.isLocked() && cipher) await vault.unlockInSteps(PASS); } catch {}
  vault._locked = false;
  await new Promise((resolve) => server.close(resolve));
  try { secureAssets.close(); } catch {}
  db.close();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
});

function request(method, p, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const headers = data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {};
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, json, text, headers: res.headers });
      });
    });
    req.on('error', reject);
    req.end(data || undefined);
  });
}

/** Watch one unlock: the progress at each change, and what the process
 *  looked like at that moment (synchronously, inside the change). */
function watch() {
  const seen = [];
  const off = vault.onUnlockProgress(() => {
    seen.push({
      p: vault.unlockProgress(),
      locked: vault.isLocked(),
      dbOpen: db.isOpen(),
      sealed: secureAssets.sealed(),
    });
  });
  return { seen, off };
}

/** Count 'unlocked' notifications (listeners stay registered; a flag turns them off). */
let unlockedEvents = 0;
vault.onChange((e) => { if (e === 'unlocked') unlockedEvents++; });

async function relock() {
  if (!vault.isLocked()) await vault.lock({ force: true });
  assert.strictEqual(vault.isLocked(), true);
  assert.strictEqual(db.isOpen(), false);
}

test('steps run in order; the progress holds only the step, its time, and done', async (t) => {
  if (!cipher) { t.skip('this build has no SQLite cipher'); return; }
  await relock();
  const w = watch();
  const before = unlockedEvents;
  const status = await vault.unlockInSteps(PASS);
  w.off();
  assert.strictEqual(status.locked, false);
  assert.strictEqual(unlockedEvents, before + 1);
  assert.deepStrictEqual(w.seen.map(s => s.p.state + ':' + (s.p.step ?? '')), ['running:1', 'running:2', 'running:3', 'done:']);
  // While steps 1 to 3 run, the vault is locked and nothing is handed over.
  for (const s of w.seen.slice(0, 3)) {
    assert.strictEqual(s.locked, true);
    assert.strictEqual(s.dbOpen, false, 'database.get() still cannot reach the library');
    assert.strictEqual(s.sealed, true, 'the picture store stays sealed');
  }
  for (const s of w.seen) {
    const keys = Object.keys(s.p).sort();
    if (s.p.state === 'running') assert.deepStrictEqual(keys, ['state', 'step', 'stepMs', 'steps']);
    else assert.deepStrictEqual(keys, ['state']);
    const text = JSON.stringify(s.p);
    assert.ok(!text.includes(PASS) && !text.includes('secret') && !text.includes(tmp), 'nothing about the password or the library');
  }
  assert.deepStrictEqual(vault.UNLOCK_STEPS, ['password', 'library', 'pictures', 'files']);
  // The route says the same, no-store.
  const r = await request('GET', '/api/vault/unlock-progress');
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.json, { state: 'done' });
  assert.match(String(r.headers['cache-control']), /no-store/);
});

test('a wrong password: the same 401 and body as before, at once, and no progress', async (t) => {
  if (!cipher) { t.skip('this build has no SQLite cipher'); return; }
  await relock();
  assert.deepStrictEqual(vault.unlockProgress(), { state: 'idle' });
  const w = watch();
  const t0 = Date.now();
  const r = await request('POST', '/api/vault/unlock', { pass: 'not-the-password' });
  const took = Date.now() - t0;
  w.off();
  assert.strictEqual(r.status, 401);
  assert.deepStrictEqual(r.json, { error: 'wrong password', code: 'VAULT_WRONG_PASS' });
  assert.deepStrictEqual(w.seen, [], 'the progress never moved');
  assert.deepStrictEqual(vault.unlockProgress(), { state: 'idle' });
  assert.strictEqual(vault.isLocked(), true);
  assert.strictEqual(db.isOpen(), false);
  assert.ok(took < 5000, `answered in ${took} ms`);
  // An empty password too.
  const e = await request('POST', '/api/vault/unlock', {});
  assert.strictEqual(e.status, 401);
  assert.deepStrictEqual(e.json, { error: 'wrong password', code: 'VAULT_WRONG_PASS' });
  // Even with the test-only step delay set, a wrong password is not held up.
  process.env.VAULT_TEST_UNLOCK_STEP_DELAY_MS = '3000';
  try {
    const t1 = Date.now();
    await assert.rejects(vault.unlockInSteps('still-wrong'), { code: 'VAULT_WRONG_PASS' });
    assert.ok(Date.now() - t1 < 2500);
  } finally {
    delete process.env.VAULT_TEST_UNLOCK_STEP_DELAY_MS;
  }
});

test('between steps every data route answers 423 and the status says locked', async (t) => {
  if (!cipher) { t.skip('this build has no SQLite cipher'); return; }
  await relock();
  const oldWait = vault.PROGRESS_WAIT_MS;
  vault.PROGRESS_WAIT_MS = 400;           // a long boundary, so requests are served inside it
  const answers = [];
  const off = vault.onUnlockProgress(() => {
    const p = vault.unlockProgress();
    if (p.state !== 'running') return;
    vault.noteProgressRequest(false);     // someone is watching: the boundary waits
    const step = p.step;
    for (const route of ['/api/library/version', '/api/vault/status', '/thumb/1', '/api/media/1']) {
      answers.push(request('GET', route).then(r => ({ step, route, status: r.status, json: r.json, during: !!vault._unlockRun })));
    }
  });
  const before = unlockedEvents;
  try {
    await vault.unlockInSteps(PASS);
  } finally {
    off();
    vault.PROGRESS_WAIT_MS = oldWait;
  }
  const got = await Promise.all(answers);
  assert.strictEqual(got.length, 12);
  for (const a of got) {
    assert.ok(a.during, `${a.route} at step ${a.step} was answered while the unlock ran`);
    if (a.route === '/api/vault/status') {
      assert.strictEqual(a.status, 200);
      assert.strictEqual(a.json.locked, true, 'status says locked between steps');
    } else {
      assert.strictEqual(a.status, 423, `${a.route} at step ${a.step}`);
      assert.strictEqual(a.json.code, 'VAULT_LOCKED');
    }
  }
  assert.strictEqual(unlockedEvents, before + 1, "'unlocked' told once, at the end");
  assert.strictEqual(vault.isLocked(), false);
});

test('a held progress request is answered the moment the next step begins', async (t) => {
  if (!cipher) { t.skip('this build has no SQLite cipher'); return; }
  await relock();
  const now = await request('GET', '/api/vault/unlock-progress');
  assert.deepStrictEqual(now.json, { state: 'idle' });
  // Held: nothing has changed since "idle".
  const held = request('GET', '/api/vault/unlock-progress?after=' + encodeURIComponent('idle:'));
  await new Promise(r => setTimeout(r, 50));
  const run = vault.unlockInSteps(PASS);
  const first = await held;
  assert.strictEqual(first.json.state, 'running');
  assert.strictEqual(first.json.step, 1);
  assert.strictEqual(first.json.steps, 4);
  assert.ok(first.json.stepMs >= 0);
  await run;
  // A request naming an old state is answered at once.
  const late = await request('GET', '/api/vault/unlock-progress?after=' + encodeURIComponent('running:1'));
  assert.deepStrictEqual(late.json, { state: 'done' });
});

test('a second unlock during an unlock: a wrong password is refused, the right one shares the answer', async (t) => {
  if (!cipher) { t.skip('this build has no SQLite cipher'); return; }
  await relock();
  const orig = db.openChecked;
  let opens = 0;
  db.openChecked = (...a) => { opens++; return orig(...a); };
  const before = unlockedEvents;
  try {
    const first = vault.unlockInSteps(PASS);
    await assert.rejects(vault.unlockInSteps('wrong-in-the-middle'), { code: 'VAULT_WRONG_PASS' });
    const second = vault.unlockInSteps(PASS);
    const [a, b] = await Promise.all([first, second]);
    assert.strictEqual(a.locked, false);
    assert.strictEqual(b.locked, false);
  } finally {
    db.openChecked = orig;
  }
  assert.strictEqual(opens, 1, 'the library was opened once');
  assert.strictEqual(unlockedEvents, before + 1);
  // Over HTTP, two at once (two tabs): both 200, one open.
  await relock();
  const [x, y] = await Promise.all([
    request('POST', '/api/vault/unlock', { pass: PASS }),
    request('POST', '/api/vault/unlock', { pass: PASS }),
  ]);
  assert.strictEqual(x.status, 200);
  assert.strictEqual(y.status, 200);
  assert.strictEqual(vault.isLocked(), false);
  // The synchronous unlock refuses to run beside one in steps.
  await relock();
  const p = vault.unlockInSteps(PASS);
  assert.throws(() => vault.unlock(PASS), { code: 'VAULT_UNLOCKING' });
  await p;
});

test('a lock during the unlock cancels it: everything it opened is closed, nothing heard unlocked', async (t) => {
  if (!cipher) { t.skip('this build has no SQLite cipher'); return; }
  await relock();
  const orig = db.openChecked;
  let opened = null;
  db.openChecked = (...a) => { opened = orig(...a); return opened; };
  const origSa = secureAssets.openUnadopted;
  let saOpened = null;
  secureAssets.openUnadopted = (...a) => { saOpened = origSa(...a); return saOpened; };
  const before = unlockedEvents;
  let lockDone = null;
  const off = vault.onUnlockProgress(() => {
    const p = vault.unlockProgress();
    if (p.state === 'running' && p.step === 3 && !lockDone) lockDone = vault.lock();
  });
  try {
    const r = request('POST', '/api/vault/unlock', { pass: PASS });
    const res = await r;
    assert.strictEqual(res.status, 409);
    assert.strictEqual(res.json.code, 'VAULT_UNLOCK_CANCELLED');
    assert.doesNotMatch(res.json.error, /—/);
    const st = await lockDone;
    assert.strictEqual(st.locked, true);
  } finally {
    off();
    db.openChecked = orig;
    secureAssets.openUnadopted = origSa;
  }
  assert.strictEqual(vault.isLocked(), true);
  assert.strictEqual(db.isOpen(), false);
  assert.strictEqual(opened.open, false, 'the library connection the unlock opened is closed');
  assert.strictEqual(saOpened.db, null, 'the picture store connection too');
  assert.strictEqual(secureAssets.sealed(), true);
  assert.strictEqual(unlockedEvents, before, 'no listener ever heard unlocked');
  assert.deepStrictEqual(vault.unlockProgress(), { state: 'failed', step: 3 });
  // And the next unlock works.
  await vault.unlockInSteps(PASS);
  assert.strictEqual(vault.isLocked(), false);
});

test('a step that throws: back to locked, both connections closed, progress failed, the error answered', async (t) => {
  if (!cipher) { t.skip('this build has no SQLite cipher'); return; }
  await relock();
  const orig = db.openChecked;
  let opened = null;
  db.openChecked = (...a) => { opened = orig(...a); return opened; };
  const origSa = secureAssets.openUnadopted;
  secureAssets.openUnadopted = () => { const e = new Error('The picture store could not be opened.'); e.code = 'TEST_FAIL'; throw e; };
  const before = unlockedEvents;
  try {
    const r = await request('POST', '/api/vault/unlock', { pass: PASS });
    assert.strictEqual(r.status, 500);
    assert.deepStrictEqual(r.json, { error: 'The picture store could not be opened.', code: 'TEST_FAIL' });
  } finally {
    db.openChecked = orig;
    secureAssets.openUnadopted = origSa;
  }
  assert.strictEqual(vault.isLocked(), true);
  assert.strictEqual(db.isOpen(), false);
  assert.strictEqual(opened.open, false);
  assert.strictEqual(secureAssets.sealed(), true);
  assert.strictEqual(unlockedEvents, before);
  assert.deepStrictEqual(vault.unlockProgress(), { state: 'failed', step: 2 });
  assert.strictEqual((await request('GET', '/api/library/version')).status, 423);
  // A throw in the last step (the hand-over) is undone too.
  const origAdopt = secureAssets.adoptOpened;
  secureAssets.adoptOpened = () => { throw new Error('hand-over failed'); };
  try {
    await assert.rejects(vault.unlockInSteps(PASS), /hand-over failed/);
  } finally {
    secureAssets.adoptOpened = origAdopt;
  }
  assert.strictEqual(vault.isLocked(), true);
  assert.strictEqual(db.isOpen(), false, 'the library was taken back');
  assert.strictEqual(unlockedEvents, before);
  await vault.unlockInSteps(PASS);
  assert.strictEqual(vault.isLocked(), false);
});

test('Exit Vault mid-unlock: abandonUnlock closes what the unlock opened, and it never finishes', async (t) => {
  if (!cipher) { t.skip('this build has no SQLite cipher'); return; }
  await relock();
  const orig = db.openChecked;
  let opened = null;
  db.openChecked = (...a) => { opened = orig(...a); return opened; };
  let abandoned = false;
  const off = vault.onUnlockProgress(() => {
    const p = vault.unlockProgress();
    if (p.state === 'running' && p.step === 2 && !abandoned) { abandoned = true; setImmediate(() => vault.abandonUnlock()); }
  });
  const before = unlockedEvents;
  try {
    await assert.rejects(vault.unlockInSteps(PASS), { code: 'VAULT_UNLOCK_CANCELLED' });
  } finally {
    off();
    db.openChecked = orig;
  }
  assert.strictEqual(opened.open, false);
  assert.strictEqual(vault.isLocked(), true);
  assert.strictEqual(db.isOpen(), false);
  assert.strictEqual(unlockedEvents, before);
  assert.doesNotThrow(() => vault.abandonUnlock(), 'no-op with nothing running');
});

/* The one-time sort/filter indexes (library-index.js INDEXES) are built in
   step 3, on the connection step 1 opened, before the hand-over: the lock
   screen names the slow step, and the page never reloads into a server held
   by them. */
const libraryIndex = require('../lib/library-index');

async function dropIndexes(names) {
  await relock();
  await vault.unlockInSteps(PASS);
  for (const n of names) db.get().exec(`DROP INDEX IF EXISTS ${n}`);
  await vault.lock({ force: true });
}

function spyIndexes(fail) {
  const real = libraryIndex.createMissingIndexes;
  const calls = [];
  libraryIndex.createMissingIndexes = (conn, opts) => {
    const call = { progress: vault.unlockProgress(), locked: vault.isLocked(), dbOpen: db.isOpen(), connOpen: !!(conn && conn.open) };
    calls.push(call);
    if (fail) throw new Error('disk full (test)');
    call.done = real(conn, { ...opts, log: () => {} });
    return call.done;
  };
  return { calls, off: () => { libraryIndex.createMissingIndexes = real; } };
}

test('step 3 builds the missing one-time indexes before the library is handed over', async (t) => {
  if (!cipher) { t.skip('this build has no SQLite cipher'); return; }
  await dropIndexes([libraryIndex.ITEM_INDEX, 'idx_media_studio_grid']);
  const spy = spyIndexes(false);
  let atUnlocked = null;
  const onChange = (e) => {
    if (e === 'unlocked') atUnlocked = libraryIndex.hasIndex(db.get(), libraryIndex.ITEM_INDEX) && libraryIndex.hasIndex(db.get(), 'idx_media_studio_grid');
  };
  vault.onChange(onChange);
  try {
    const status = await vault.unlockInSteps(PASS);
    assert.strictEqual(status.locked, false);
  } finally { spy.off(); vault._listeners.splice(vault._listeners.indexOf(onChange), 1); }
  assert.strictEqual(spy.calls.length, 1);
  const c = spy.calls[0];
  assert.strictEqual(c.progress.state, 'running');
  assert.strictEqual(c.progress.step, 3, 'the lock screen shows "Getting things ready" while they build');
  assert.strictEqual(c.locked, true, 'still locked: nothing else can reach the library yet');
  assert.strictEqual(c.dbOpen, false, 'on the connection the unlock opened, not a handed-over one');
  assert.strictEqual(c.connOpen, true);
  assert.deepStrictEqual(c.done.map(([n]) => n).sort(), [libraryIndex.ITEM_INDEX, 'idx_media_studio_grid'].sort());
  assert.strictEqual(atUnlocked, true, 'built before the unlocked listeners (and the page) run');
  assert.deepStrictEqual(libraryIndex.missingIndexes(db.get()), []);
});

test('step 3: a library that has every index builds nothing; a build that fails never fails the unlock', async (t) => {
  if (!cipher) { t.skip('this build has no SQLite cipher'); return; }
  await relock();
  {
    const spy = spyIndexes(false);
    try {
      await vault.unlockInSteps(PASS);
    } finally { spy.off(); }
    assert.strictEqual(spy.calls.length, 1);
    assert.deepStrictEqual(spy.calls[0].done, [], 'nothing to build: one read of the schema');
  }
  await dropIndexes([libraryIndex.ITEM_INDEX]);
  const spy = spyIndexes(true);
  const logs = [];
  const realLog = console.log;
  console.log = (m) => { logs.push(String(m)); };
  let status;
  try {
    status = await vault.unlockInSteps(PASS);
  } finally { console.log = realLog; spy.off(); }
  assert.strictEqual(status.locked, false, 'unlocked all the same');
  assert.strictEqual(vault.isLocked(), false);
  assert.deepStrictEqual(vault.unlockProgress(), { state: 'done' });
  assert.ok(logs.some(l => /could not prepare the library indexes/.test(l)));
  assert.ok(!logs.some(l => l.includes(PASS) || l.includes(tmp)), 'the log line names nothing of the library');
  // The reads still answer without it (withItemIndex), and the step after the
  // unlock (server/library-routes.js startIndexing) builds it later.
  assert.strictEqual(libraryIndex.hasIndex(db.get(), libraryIndex.ITEM_INDEX), false);
  assert.strictEqual(db.collectionLength(db.createCollection('After a failed build').id).listed_count, 0);
  libraryIndex.createMissingIndexes(db.get(), { log: () => {} });
});

test('the sync unlock and a plain lock still work as before', async (t) => {
  if (!cipher) { t.skip('this build has no SQLite cipher'); return; }
  await relock();
  assert.throws(() => vault.unlock('nope'), { code: 'VAULT_WRONG_PASS' });
  assert.strictEqual(db.isOpen(), false);
  assert.strictEqual(vault.unlock(PASS).locked, false);
  assert.strictEqual(db.get().prepare('SELECT COUNT(*) AS n FROM media').get().n, 1);
  assert.strictEqual(vault.unlock(PASS).locked, false, 'unlocked already: status, as before');
  await vault.lock({ force: true });
  assert.deepStrictEqual(vault.unlockProgress(), { state: 'idle' }, 'a lock resets the progress');
  // Once lock() has answered, no lock counts as running: an unlock right away works.
  assert.strictEqual(vault.unlock(PASS).locked, false);
  await vault.lock({ force: true });
});

test('an unlock while a lock is still closing waits for it, then opens: never "already open"', async (t) => {
  if (!cipher) { t.skip('this build has no SQLite cipher'); return; }
  if (vault.isLocked()) await vault.unlockInSteps(PASS);
  const sess = require('../lib/stream/session');
  const origStop = sess.stopAll;
  let release;
  sess.stopAll = () => new Promise((r) => { release = r; });   // a stream producer slow to exit
  try {
    const lk = vault.lock({ force: true });
    await new Promise(r => setImmediate(r));
    assert.strictEqual(vault.isLocked(), true, 'the gate is closed');
    assert.strictEqual(db.isOpen(), true, 'but the old connection is not closed yet');
    // A wrong password is still refused at once, without waiting for the lock.
    const t0 = Date.now();
    await assert.rejects(vault.unlockInSteps('not-it'), { code: 'VAULT_WRONG_PASS' });
    assert.ok(Date.now() - t0 < 2000);
    const u = request('POST', '/api/vault/unlock', { pass: PASS });
    await new Promise(r => setTimeout(r, 150));
    assert.strictEqual(vault._unlockRun, null, 'no unlock run starts while the lock closes');
    release();
    assert.strictEqual((await lk).locked, true);
    const res = await u;
    assert.strictEqual(res.status, 200, JSON.stringify(res.json));
    assert.strictEqual(res.json.locked, false);
  } finally {
    sess.stopAll = origStop;
    if (release) release();
  }
  assert.strictEqual(vault.isLocked(), false);
  assert.strictEqual(db.isOpen(), true);
  assert.deepStrictEqual(vault.unlockProgress(), { state: 'done' });
  assert.strictEqual(db.get().prepare('SELECT COUNT(*) AS n FROM media').get().n, 1);
});

test('the library still open at the last step: a plain 409 to try again, never "already open"', async (t) => {
  if (!cipher) { t.skip('this build has no SQLite cipher'); return; }
  await relock();
  const orig = db.isOpen;
  db.isOpen = () => true;   // as if a lock had not closed the library yet
  try {
    const res = await request('POST', '/api/vault/unlock', { pass: PASS });
    assert.strictEqual(res.status, 409);
    assert.strictEqual(res.json.code, 'VAULT_UNLOCK_BUSY');
    assert.doesNotMatch(res.json.error, /already open|—/);
  } finally {
    db.isOpen = orig;
  }
  assert.strictEqual(vault.isLocked(), true);
  assert.strictEqual(db.isOpen(), false);
  assert.strictEqual(secureAssets.sealed(), true);
});

test('Unlock pressed after a lock cancelled an unlock: it starts afresh instead of sharing the cancelled one', async (t) => {
  if (!cipher) { t.skip('this build has no SQLite cipher'); return; }
  await relock();
  let lockDone = null;
  let second = null;
  const off = vault.onUnlockProgress(() => {
    const p = vault.unlockProgress();
    if (p.state === 'running' && p.step === 2 && !lockDone) {
      lockDone = vault.lock();
      second = vault.unlockInSteps(PASS).then(st => st, e => e);   // pressed right after the lock
    }
  });
  let first;
  try {
    first = await vault.unlockInSteps(PASS).then(st => st, e => e);
  } finally {
    off();
  }
  assert.strictEqual(first.code, 'VAULT_UNLOCK_CANCELLED', 'the cancelled unlock says so');
  assert.strictEqual((await lockDone).locked, true);
  const st = await second;
  assert.ok(!(st instanceof Error), st && st.message);
  assert.strictEqual(st.locked, false, 'the later Unlock opened the library');
  assert.strictEqual(vault.isLocked(), false);
  assert.deepStrictEqual(vault.unlockProgress(), { state: 'done' });
  // A wrong password pressed after the lock is refused as usual.
  await relock();
  let wrong = null;
  let lk2 = null;
  const off2 = vault.onUnlockProgress(() => {
    const p = vault.unlockProgress();
    if (p.state === 'running' && p.step === 2 && !lk2) {
      lk2 = vault.lock();
      wrong = vault.unlockInSteps('not-it').then(() => null, e => e.code);
    }
  });
  try {
    await assert.rejects(vault.unlockInSteps(PASS), { code: 'VAULT_UNLOCK_CANCELLED' });
  } finally {
    off2();
  }
  await lk2;
  assert.strictEqual(await wrong, 'VAULT_WRONG_PASS');
  assert.strictEqual(vault.isLocked(), true);
  assert.strictEqual(db.isOpen(), false);
});

/* ── The lock screen's side (player-lib/unlock-progress.js) ───────────── */

function loadProgressUi(stored) {
  const store = new Map(stored ? [['vaultUnlocking', stored]] : []);
  const classes = new Set();
  const ctx = {
    console, setTimeout, clearTimeout, setInterval, clearInterval, JSON, Math, Date, Number, String, Array, Object,
    sessionStorage: {
      getItem: k => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: k => store.delete(k),
    },
    document: { documentElement: { classList: { add: c => classes.add(c), remove: c => classes.delete(c) } }, body: null },
    window: {
      addEventListener: (n, fn) => { (listeners[n] = listeners[n] || []).push(fn); },
      dispatchEvent: (e) => { for (const fn of listeners[e.type] || []) fn(e); },
    },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init && init.detail; } },
  };
  const listeners = {};
  const fire = (type, detail) => { for (const fn of listeners[type] || []) fn({ type, detail }); };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'player-lib', 'unlock-progress.js'), 'utf8'), ctx);
  return { ui: ctx.window.VaultUnlock, store, classes, ctx, fire };
}

function stubOverlay() {
  const el = (cls) => ({ cls, textContent: '', style: {}, classList: { add() {}, remove() {}, toggle() {} }, offsetWidth: 0, offsetHeight: 300, setAttribute() {} });
  const parts = { '#vaultLockTitle': el('t'), '.vault-unlock-now': el('n'), '.vault-unlock-sub': el('s'), '.vault-unlock-slow': el('w'), '.vault-lock-center': el('c') };
  return {
    parts,
    classList: { add() {}, remove() {} },
    setAttribute() {}, removeAttribute() {},
    querySelector: s => parts[s] || null,
    querySelectorAll: () => [],
  };
}

test('lock screen: six steps in Vault\'s order, and the reload marker carries nothing secret', () => {
  const { ui, store, classes } = loadProgressUi(null);
  assert.deepStrictEqual(Array.from(ui.STEPS), ['Checking your password', 'Opening your library', 'Opening your pictures',
    'Getting things ready', 'Loading your files', 'Loading pictures']);
  for (const s of ui.STEPS) assert.ok(!/[—–]/.test(s));
  assert.strictEqual(classes.size, 0, 'no marker: an ordinary page');
  const ov = stubOverlay();
  ui.start(ov, { name: 'Studio PC', t0: Date.now() - 14200, step: 2 });
  assert.strictEqual(ov.parts['#vaultLockTitle'].textContent, 'Unlocking Studio PC');
  assert.strictEqual(ov.parts['.vault-unlock-now'].textContent, 'Opening your pictures…');
  assert.strictEqual(ov.parts['.vault-unlock-sub'].textContent, 'Step 3 of 6, 14 s so far');
  ui.setStep(1);   // never backwards
  assert.strictEqual(ov.parts['.vault-unlock-now'].textContent, 'Opening your pictures…');
  ui.setStep(4);
  ui.carryOver('Studio PC');
  ui.stop();
  const marker = JSON.parse(store.get('vaultUnlocking'));
  assert.deepStrictEqual(Object.keys(marker).sort(), ['h', 'name', 'step', 't0']);
  assert.strictEqual(marker.step, 4);
  assert.strictEqual(marker.name, 'Studio PC');
  assert.ok(Number.isFinite(marker.t0) && Number.isFinite(marker.h));
  const src = fs.readFileSync(path.join(__dirname, '..', 'player-lib', 'unlock-progress.js'), 'utf8');
  assert.ok(src.includes("'Still working…'") || src.includes('>Still working…<'), 'the one slow line, as approved');
  assert.ok(!/password\s*:/.test(src.replace(/Checking your password/g, '')), 'no password field anywhere in the marker code');
});

test('lock screen: a marker is used once, and a bad or old one is ignored', () => {
  const good = JSON.stringify({ step: 4, t0: Date.now() - 2000, name: 'Vault', h: 362 });
  const a = loadProgressUi(good);
  assert.ok(a.classes.has('vault-unlock-boot'), 'the page after the unlock starts covered');
  assert.strictEqual(a.store.has('vaultUnlocking'), false, 'read once, then gone');
  for (const bad of ['not json', JSON.stringify({ step: 9, t0: Date.now() }), JSON.stringify({ step: 4, t0: Date.now() - 3600 * 1000 }),
    JSON.stringify({ step: 4, t0: Date.now() + 60000 }), JSON.stringify({ step: '4', t0: 'x' })]) {
    const b = loadProgressUi(bad);
    assert.strictEqual(b.classes.has('vault-unlock-boot'), false, bad);
  }
});

/** A body to mount the unlocking screen in, for the page after the reload. */
function withBody(ctx) {
  const children = [];
  ctx.document.body = { children, offsetWidth: 0, appendChild: (n) => { children.push(n); n.isConnected = true; } };
  ctx.document.createElement = () => {
    const ov = stubOverlay();
    Object.assign(ov, { dataset: {}, isConnected: false, innerHTML: '', addEventListener() {},
      remove() { ov.isConnected = false; const i = children.indexOf(ov); if (i >= 0) children.splice(i, 1); } });
    return ov;
  };
  return children;
}

test('the page after an unlock: the unlocking screen always gives way', () => {
  const marker = () => JSON.stringify({ step: 4, t0: Date.now() - 2000, name: 'Vault', h: 362 });
  // The server stops answering while the page loads: the page comes in, so
  // its "Can't reach Vault" notice can be seen.
  {
    const a = loadProgressUi(marker());
    const kids = withBody(a.ctx);
    a.ui.mountBoot();
    a.ui.noteLoading();
    assert.strictEqual(a.ui.bootActive(), true);
    a.fire('vault:server-state', { offline: false });
    assert.strictEqual(a.ui.bootActive(), true, 'back online: nothing changes');
    a.fire('vault:server-state', { offline: true });
    assert.strictEqual(a.ui.bootActive(), false);
    assert.strictEqual(a.classes.has('vault-unlock-boot'), false);
    void kids;
  }
  // Every script ran and the library load never started: the page comes in.
  {
    const b = loadProgressUi(marker());
    withBody(b.ctx);
    b.ui.mountBoot();
    b.fire('load');
    assert.strictEqual(b.ui.bootActive(), false);
  }
  // The library load did start: a slow load keeps the screen, with no timer.
  {
    const c = loadProgressUi(marker());
    withBody(c.ctx);
    c.ui.mountBoot();
    c.ui.noteLoading();
    c.fire('load');
    assert.strictEqual(c.ui.bootActive(), true);
    c.ui.cancelBoot();
    assert.strictEqual(c.ui.bootActive(), false);
  }
  // The library's load: an error takes it away (finishBoot), and a library
  // found locked shows the plain lock screen through vault-ui.
  const dbSrc = fs.readFileSync(path.join(__dirname, '..', 'player-lib', 'database.js'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(dbSrc, /unlockUi\.noteLoading\(\)/);
  assert.match(dbSrc, /state === 'locked'[\s\S]{0,800}window\.vaultShowLockScreen\(\)/);
  assert.match(dbSrc, /catch \(err\) \{[\s\S]{0,300}VaultUnlock\.finishBoot\(\)/);
  const uiSrc = fs.readFileSync(path.join(__dirname, '..', 'player-lib', 'vault-ui.js'), 'utf8');
  assert.match(uiSrc, /window\.vaultShowLockScreen = \(\) => enterLockedUi\(\)/);
});
