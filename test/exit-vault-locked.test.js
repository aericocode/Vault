/**
 * Exit Vault on the lock screen: POST /api/exit while the library is locked.
 *
 * The lock gate (server/index.js) answers 423 to every data path while
 * locked. It lets exactly one request through: POST with the request target
 * exactly "/api/exit", handed straight to the exit handler, which keeps every
 * guard it has when unlocked (Origin naming this server, Sec-Fetch-Site
 * same-origin when sent, JSON {"exit": true}) behind the Host, Fetch Metadata
 * and Origin gates. These tests check:
 *  - that request stops Vault (stubbed: reached once, after the answer);
 *  - every near miss (path spelling, query, method, Origin, site, Host, body)
 *    is refused and nothing stops;
 *  - other routes still answer 423, and GET /api/exit (what a stop would cut
 *    short) too, so a locked Vault's confirm learns nothing;
 *  - the locked press never counts as activity and never unlocks.
 * The last tests run the real shutdown of an ENCRYPTED, LOCKED library in a
 * child process: it ends with 0, mpv Stage is gone, no hot journal is left,
 * and the library opens with its password, data intact.
 */

require('./helpers/no-real-lm');   // never the user's own LM Studio
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-exit-locked-'));
process.env.VAULT_DB = path.join(tmp, 'library.db');
process.env.VAULT_SETTINGS_FILE = path.join(tmp, 'settings.json');
process.env.VAULT_OFFLINE = '1';
delete process.env.VAULT_DB_PASSWORD;

const db = require('../lib/database');
const vault = require('../lib/vault');
const config = require('../config');
const server = require('../server/index');

let srv;
let port;
let calls = 0;

test.before(async () => {
  db.init();
  await new Promise((resolve) => { srv = server.app.listen(0, '127.0.0.1', resolve); });
  port = srv.address().port;
});
test.after(async () => {
  server._setExitForTest(null);
  vault._locked = false;
  await new Promise((resolve) => srv.close(resolve));
  db.close();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
});

const OWN = `http://127.0.0.1:${config.server.port}`;
const OWN_LOCALHOST = `http://localhost:${config.server.port}`;
const JSON_YES = JSON.stringify({ exit: true });
const LOCKED_BODY = { error: 'Vault is locked. Unlock it first.', code: 'VAULT_LOCKED' };

function raw(method, target, { body, headers = {}, host } = {}) {
  return new Promise((resolve, reject) => {
    const h = { ...headers };
    if (host) h.Host = host;
    if (body !== undefined) h['Content-Length'] = Buffer.byteLength(body);
    const req = http.request({ host: '127.0.0.1', port, method, path: target, headers: h }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const pageHeaders = (extra = {}) => ({
  'Content-Type': 'application/json', Origin: OWN, 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'empty', ...extra,
});

function stubExit() {
  calls = 0;
  server._setExitForTest(() => { calls++; });
}

const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r)); };

/** Run fn with the vault locked, then unlock the flag again. */
async function whileLocked(fn) {
  vault.bootLocked();
  try { return await fn(); } finally { vault._locked = false; }
}

/** An idle clock reading no request should ever move. */
const SENTINEL = 1234567;

test('locked: the exact POST /api/exit from Vault\'s own page stops it, and nothing else changes', async () => {
  stubExit();
  await whileLocked(async () => {
    vault._lastActivity = SENTINEL;
    const r = await raw('POST', '/api/exit', { headers: pageHeaders(), body: JSON_YES });
    assert.strictEqual(r.status, 200, r.text);
    assert.deepStrictEqual(r.json, { ok: true }, 'the answer says nothing else');
    assert.strictEqual(r.headers.connection, 'close');
    await settle();
    assert.strictEqual(calls, 1, 'the shutdown ran once');
    assert.strictEqual(vault.isLocked(), true, 'still locked: nothing was unlocked');
    assert.strictEqual(vault._lastActivity, SENTINEL, 'not counted as activity');
    // A second press while stopping: answered, nothing runs again.
    const again = await raw('POST', '/api/exit', { headers: pageHeaders({ Origin: OWN_LOCALHOST }), body: JSON_YES });
    assert.strictEqual(again.status, 200);
    assert.deepStrictEqual(again.json, { ok: true, stopping: true });
    await settle();
    assert.strictEqual(calls, 1);
  });
});

test('locked: an older browser with no Sec-Fetch-* headers but the right Origin is fine', async () => {
  stubExit();
  await whileLocked(async () => {
    const r = await raw('POST', '/api/exit', { headers: { 'Content-Type': 'application/json; charset=utf-8', Origin: OWN_LOCALHOST }, body: JSON_YES });
    assert.strictEqual(r.status, 200, r.text);
    await settle();
    assert.strictEqual(calls, 1);
  });
});

test('locked: every other spelling of the path answers 423 and stops nothing', async () => {
  stubExit();
  const targets = [
    '/api/exit/', '/api/exit//', '/API/exit', '/api/EXIT', '/Api/Exit', '/API/EXIT',
    '//api/exit', '/api//exit', '///api///exit',
    '/api/%65xit', '/%61pi/exit', '/api%2Fexit', '/api%2fexit', '/api/exit%2F', '/api/exit%00',
    '/api/exit?', '/api/exit?x=1', '/api/exit?exit=true', '/api/exit/?',
    '/api/exit;', '/api/exit;x', '/api/exit%20', '/api/exit.', '/api/exit/.', '/api/./exit',
    '/api/exit/..', '/api/x/../exit', '/api/exits', '/api/exit-now', '/api/exit/x', '/api/exit.json',
    `http://127.0.0.1:${'PORT'}/api/exit`,
  ];
  await whileLocked(async () => {
    for (const t0 of targets) {
      const t = t0.replace('PORT', String(port));
      const r = await raw('POST', t, { headers: pageHeaders(), body: JSON_YES });
      assert.notStrictEqual(r.status, 200, `${t} must not succeed`);
      assert.strictEqual(r.status, 423, `${t}: ${r.status} ${r.text}`);
      assert.deepStrictEqual(r.json, LOCKED_BODY, t);
    }
  });
  await settle();
  assert.strictEqual(calls, 0, 'no near miss reached the shutdown');
});

test('locked: every other method on /api/exit answers 423, GET included (no activity line)', async () => {
  stubExit();
  await whileLocked(async () => {
    vault._lastActivity = SENTINEL;
    for (const m of ['GET', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
      const r = await raw(m, '/api/exit', { headers: pageHeaders(), body: m === 'GET' || m === 'OPTIONS' ? undefined : JSON_YES });
      assert.strictEqual(r.status, 423, `${m}: ${r.status}`);
      assert.deepStrictEqual(r.json, LOCKED_BODY, m);
      assert.ok(!/share|scan|aiScan|uploading|packing/i.test(r.text), `${m} reveals nothing`);
    }
    const head = await raw('HEAD', '/api/exit', { headers: pageHeaders() });
    assert.strictEqual(head.status, 423);
    // A top-level navigation to it (typed, or a link from another site).
    for (const site of ['none', 'cross-site']) {
      const nav = await raw('GET', '/api/exit', { headers: { 'Sec-Fetch-Site': site, 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' } });
      assert.ok(nav.status === 423 || nav.status === 403, `navigate ${site}: ${nav.status}`);
    }
    assert.strictEqual(vault._lastActivity, SENTINEL, 'none of these counted as activity');
  });
  await settle();
  assert.strictEqual(calls, 0);
});

test('locked: the exact path without the guards is refused, as when unlocked', async () => {
  stubExit();
  const cases = [
    ['no Origin', { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' }, JSON_YES, 403, 'EXIT_ORIGIN'],
    ['no headers at all (curl)', { 'Content-Type': 'application/json' }, JSON_YES, 403, 'EXIT_ORIGIN'],
    ['Sec-Fetch-Site none (typed address)', pageHeaders({ 'Sec-Fetch-Site': 'none' }), JSON_YES, 403, 'EXIT_SITE'],
    ['another site', pageHeaders({ Origin: 'https://evil.example' }), JSON_YES, 403, 'CSRF_ORIGIN'],
    ['another site, no fetch metadata', { 'Content-Type': 'application/json', Origin: 'https://evil.example' }, JSON_YES, 403, 'CSRF_ORIGIN'],
    ['Origin null (sandboxed frame, file://)', pageHeaders({ Origin: 'null' }), JSON_YES, 403, 'CSRF_ORIGIN'],
    ['another port on this computer', pageHeaders({ Origin: `http://127.0.0.1:${config.server.port + 1}` }), JSON_YES, 403, 'CSRF_ORIGIN'],
    ['https on the same port', pageHeaders({ Origin: `https://127.0.0.1:${config.server.port}` }), JSON_YES, 403, 'CSRF_ORIGIN'],
    ['cross-site fetch metadata', pageHeaders({ 'Sec-Fetch-Site': 'cross-site' }), JSON_YES, 403, 'CROSS_SITE'],
    ['same-site (another port)', pageHeaders({ 'Sec-Fetch-Site': 'same-site' }), JSON_YES, 403, 'CROSS_SITE'],
    ['<form> text/plain', pageHeaders({ 'Content-Type': 'text/plain' }), JSON_YES, 400, 'EXIT_BODY'],
    ['<form> urlencoded', pageHeaders({ 'Content-Type': 'application/x-www-form-urlencoded' }), 'exit=true', 400, 'EXIT_BODY'],
    ['<form> multipart', pageHeaders({ 'Content-Type': 'multipart/form-data; boundary=x' }), '--x\r\nContent-Disposition: form-data; name="exit"\r\n\r\ntrue\r\n--x--\r\n', 400, 'EXIT_BODY'],
    ['empty JSON', pageHeaders(), '{}', 400, 'EXIT_BODY'],
    ['exit false', pageHeaders(), JSON.stringify({ exit: false }), 400, 'EXIT_BODY'],
    ['exit as a string', pageHeaders(), JSON.stringify({ exit: 'true' }), 400, 'EXIT_BODY'],
    ['exit as 1', pageHeaders(), JSON.stringify({ exit: 1 }), 400, 'EXIT_BODY'],
    ['no body', pageHeaders(), '', 400, 'EXIT_BODY'],
  ];
  await whileLocked(async () => {
    vault._lastActivity = SENTINEL;
    for (const [name, headers, body, status, code] of cases) {
      const r = await raw('POST', '/api/exit', { headers, body });
      assert.strictEqual(r.status, status, `${name}: ${r.status} ${r.text}`);
      assert.strictEqual(r.json && r.json.code, code, name);
    }
    // DNS rebinding: the page's own name for the server is not 127.0.0.1.
    for (const host of [`evil.example:${port}`, `127.0.0.1.evil.example:${port}`, `localhost.evil.example:${port}`]) {
      const r = await raw('POST', '/api/exit', { headers: pageHeaders({ Origin: `http://${host}` }), body: JSON_YES, host });
      assert.strictEqual(r.status, 403, host);
      assert.strictEqual(r.json.code, 'HOST_NOT_ALLOWED', host);
    }
    // Rebinding with Vault's own Origin forged is still the wrong Host.
    const forged = await raw('POST', '/api/exit', { headers: pageHeaders(), body: JSON_YES, host: `evil.example:${port}` });
    assert.strictEqual(forged.status, 403);
    assert.strictEqual(forged.json.code, 'HOST_NOT_ALLOWED');
    assert.strictEqual(vault.isLocked(), true);
    assert.strictEqual(vault._lastActivity, SENTINEL, 'refusals never count as activity');
  });
  await settle();
  assert.strictEqual(calls, 0, 'nothing refused reached the shutdown');
});

test('locked: every other route still answers 423', async () => {
  stubExit();
  const routes = [
    ['GET', '/api/settings/app'], ['POST', '/api/settings/app'], ['GET', '/api/settings/ui'],
    ['POST', '/api/library/query'], ['GET', '/api/media/1'], ['GET', '/api/stats'],
    ['GET', '/api/share/state'], ['POST', '/api/stage/open'], ['GET', '/api/stage/state'],
    ['GET', '/api/about'], ['GET', '/api/diagnostics'], ['POST', '/api/trash/empty'],
    ['GET', '/media/1'], ['GET', '/thumb/1'], ['GET', '/frame/1'], ['GET', '/stream/x/index.m3u8'], ['GET', '/scrub/1'],
    ['POST', '/api/exits'], ['POST', '/api/exit/now'],
  ];
  await whileLocked(async () => {
    for (const [m, p] of routes) {
      const r = await raw(m, p, { headers: pageHeaders(), body: m === 'POST' ? '{}' : undefined });
      assert.strictEqual(r.status, 423, `${m} ${p}: ${r.status}`);
      assert.deepStrictEqual(r.json, LOCKED_BODY, `${m} ${p}`);
    }
    // The lock screen's own routes answer as before.
    const s = await raw('GET', '/api/vault/status', { headers: { 'Sec-Fetch-Site': 'same-origin' } });
    assert.strictEqual(s.status, 200);
    assert.strictEqual(s.json.locked, true);
  });
  await settle();
  assert.strictEqual(calls, 0);
});

test('unlocked: unchanged, the exact route and Express\'s own spellings of it reach the same guarded handler', async () => {
  stubExit();
  assert.strictEqual(vault.isLocked(), false);
  const g = await raw('GET', '/api/exit', { headers: { 'Sec-Fetch-Site': 'same-origin' } });
  assert.strictEqual(g.status, 200);
  assert.deepStrictEqual(g.json, { share: null, aiScan: false });
  const bad = await raw('POST', '/api/exit', { headers: pageHeaders({ Origin: 'https://evil.example' }), body: JSON_YES });
  assert.strictEqual(bad.status, 403);
  const noOrigin = await raw('POST', '/API/exit/', { headers: { 'Content-Type': 'application/json' }, body: JSON_YES });
  assert.strictEqual(noOrigin.status, 403, 'any spelling Express routes still needs every guard');
  assert.strictEqual(noOrigin.json.code, 'EXIT_ORIGIN');
  await settle();
  assert.strictEqual(calls, 0);
  const ok = await raw('POST', '/api/exit', { headers: pageHeaders(), body: JSON_YES });
  assert.strictEqual(ok.status, 200);
  await settle();
  assert.strictEqual(calls, 1);
});

/* ── The real shutdown of an encrypted, locked library, in a child ─────────
   A whole Vault app runs in a child process with its own encrypted library
   and Stage open on test/fixtures/fake-mpv.js. The library is locked (by the
   lock route, the way the padlock and the auto-lock do), then Exit Vault is
   pressed on the lock screen. Second case: lock and exit are sent together,
   so the exit lands while the lock is still closing things, with a stray
   write queued for just after the lock (a scan item finishing late). Each
   way: the answer comes, the process ends with 0, no mpv and no hot journal
   are left, and the library opens with its password with the data intact. */

const FAKE_MPV = path.join(__dirname, 'fixtures', 'fake-mpv.js');

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

function httpJson(portN, method, p, headers, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: portN, method, path: p, headers }, (res) => {
      let text = '';
      res.on('data', c => { text += c; });
      res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch {} resolve({ status: res.statusCode, json, text }); });
    });
    req.on('error', reject);
    req.end(body);
  });
}

function cipherAvailable() {
  try {
    const Database = require('better-sqlite3-multiple-ciphers');
    const m = new Database(':memory:');
    try { return m.pragma('cipher', { simple: true }) != null; } finally { m.close(); }
  } catch { return false; }
}

async function runLockedVault(how) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-exit-locked-real-'));
  const dbFile = path.join(dir, 'library.db');
  const mpvLog = path.join(dir, 'mpv.log');
  // A throwaway password for this temp library only; it is handed to the
  // child on stdin, never on the command line or in the environment.
  const pass = crypto.randomBytes(18).toString('base64url');
  const R = (...p) => JSON.stringify(path.join(__dirname, ...p));
  const child = `
    require(${R('helpers', 'no-real-lm.js')});
    const { spawn } = require('child_process');
    const mpvFind = require(${R('..', 'lib', 'stage', 'mpv-find.js')});
    mpvFind.findMpv = async () => ({ found: true, path: process.execPath, version: 'v0.41.0', source: 'default' });
    const mpvHost = require(${R('..', 'lib', 'stage', 'mpv-host.js')});
    const realHost = mpvHost.createMpvHost;
    mpvHost.createMpvHost = (o) => realHost({ ...o, spawnFn: (exe, args, opts) => spawn(process.execPath, [${JSON.stringify(FAKE_MPV)}, ...args], opts) });
    const db = require(${R('..', 'lib', 'database.js')});
    const vault = require(${R('..', 'lib', 'vault.js')});
    const config = require(${R('..', 'config')});
    const server = require(${R('..', 'server', 'index.js')});
    let started = false;
    process.stdin.setEncoding('utf8');
    let buf = '';
    process.stdin.on('data', async (d) => {
      buf += d;
      if (started || !buf.includes('\\n')) return;
      started = true;
      const pass = buf.split('\\n')[0].trim();
      db.init();
      db.get().prepare("CREATE TABLE IF NOT EXISTS exit_probe (v TEXT)").run();
      db.get().prepare("INSERT INTO exit_probe (v) VALUES ('kept')").run();
      await vault.setPassword(pass);
      db.get().prepare("INSERT INTO exit_probe (v) VALUES ('after-encrypt')").run();
      // A late write queued at the lock, as a scan item finishing after it
      // would: it must never reach the file once the lock has begun.
      vault.onChange((e) => {
        if (e !== 'locking') return;
        setImmediate(() => {
          try { db.get().prepare("INSERT INTO exit_probe (v) VALUES ('late')").run(); process.stdout.write('LATE-WRITE landed\\n'); }
          catch (err) { process.stdout.write('LATE-WRITE refused ' + err.code + '\\n'); }
        });
      });
      server._installShutdownHooks();
      const s = server.app.listen(0, '127.0.0.1', () => {
        process.stdout.write('VAULT-READY ' + JSON.stringify({ port: s.address().port, own: config.server.port }) + '\\n');
      });
    });
  `;
  const env = {
    ...process.env,
    VAULT_DB: dbFile,
    VAULT_SETTINGS_FILE: path.join(dir, 'settings.json'),
    VAULT_THUMBS: path.join(dir, 'thumbs'),
    VAULT_TRASH: path.join(dir, 'trash'),
    VAULT_SUBS: path.join(dir, 'subs'),
    VAULT_SECURE_ASSETS: path.join(dir, 'secure_assets.db'),
    VAULT_TEMP: path.join(dir, 'temp'),
    VAULT_DEBUG_LOG: path.join(dir, 'bad_json_responses.log'),
    VAULT_OFFLINE: '1',
    VAULT_DISABLE_NATIVE_PICKER: '1',
    VAULT_STAGE_MUTE: '1',
    FAKE_MPV_LOG: mpvLog,
  };
  delete env.VAULT_DB_PASSWORD;
  delete env.NODE_TEST_CONTEXT;
  const p = spawn(process.execPath, ['-e', child], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let out = '';
  let err = '';
  p.stderr.on('data', d => { err += d; });
  const exited = new Promise((resolve) => p.on('exit', (code, signal) => resolve({ code, signal })));
  const result = {};
  try {
    const info = await new Promise((resolve, reject) => {
      p.stdout.on('data', (d) => {
        out += d;
        const m = /^VAULT-READY (.*)$/m.exec(out);
        if (m) { try { resolve(JSON.parse(m[1])); } catch (e) { reject(e); } }
      });
      p.on('exit', () => reject(new Error(`child ended early: ${err}`)));
      p.stdin.write(pass + '\n');
    });
    const own = { Origin: `http://127.0.0.1:${info.own}`, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' };
    const opened = await httpJson(info.port, 'POST', '/api/stage/open', own, '{}');
    assert.strictEqual(opened.status, 200, `Stage opened (${opened.text})`);
    const startedLine = /^start (\d+)$/m.exec(fs.readFileSync(mpvLog, 'utf8'));
    assert.ok(startedLine, 'the fake mpv started');
    result.mpvPid = Number(startedLine[1]);
    assert.ok(pidAlive(result.mpvPid), 'mpv is running before the lock');

    if (how === 'locked') {
      const locked = await httpJson(info.port, 'POST', '/api/vault/lock', own, JSON.stringify({ force: true }));
      assert.strictEqual(locked.status, 200, locked.text);
      const st = await httpJson(info.port, 'GET', '/api/vault/status', { 'Sec-Fetch-Site': 'same-origin' });
      assert.strictEqual(st.json.locked, true, 'locked before the exit');
      result.peek = await httpJson(info.port, 'GET', '/api/exit', { 'Sec-Fetch-Site': 'same-origin' });
      result.answer = await httpJson(info.port, 'POST', '/api/exit', own, JSON_YES);
    } else {
      // Together: the exit lands while the lock is under way (or just after).
      const lockP = httpJson(info.port, 'POST', '/api/vault/lock', own, JSON.stringify({ force: true })).catch(e => ({ error: e.message }));
      const exitP = httpJson(info.port, 'POST', '/api/exit', own, JSON_YES);
      [result.lockAnswer, result.answer] = await Promise.all([lockP, exitP]);
    }
    result.end = await exited;
    result.err = err;
    result.out = out;
    result.mpvLog = fs.readFileSync(mpvLog, 'utf8');
    for (let i = 0; i < 40 && pidAlive(result.mpvPid); i++) await new Promise(r => setTimeout(r, 50));
    result.mpvAlive = pidAlive(result.mpvPid);
    result.journal = fs.existsSync(dbFile + '-journal');
    const Database = require('better-sqlite3-multiple-ciphers');
    // Without the key the file does not open: it is still encrypted.
    const nokey = new Database(dbFile, { readonly: true });
    try {
      assert.throws(() => nokey.prepare('SELECT count(*) FROM sqlite_master').get(), 'still encrypted on disk');
    } finally { nokey.close(); }
    const check = new Database(dbFile, { readonly: true });
    try {
      check.pragma(`key='${pass.replace(/'/g, "''")}'`);
      result.quickCheck = check.pragma('quick_check', { simple: true });
      result.rows = check.prepare('SELECT v FROM exit_probe ORDER BY rowid').all().map(r => r.v);
    } finally { check.close(); }
    return result;
  } finally {
    try { p.kill('SIGKILL'); } catch {}
    try { if (result.mpvPid && pidAlive(result.mpvPid)) process.kill(result.mpvPid, 'SIGKILL'); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

const skipNoCipher = cipherAvailable() ? false : 'needs the cipher build of better-sqlite3';

test('the real shutdown of a locked, encrypted library: ends with 0, Stage gone, library opens with its password', { timeout: 60000, skip: skipNoCipher }, async () => {
  const r = await runLockedVault('locked');
  assert.strictEqual(r.peek.status, 423, 'what is running stays hidden while locked');
  assert.strictEqual(r.answer.status, 200, `the lock screen got its answer (${r.answer.text})`);
  assert.deepStrictEqual(r.answer.json, { ok: true });
  assert.strictEqual(r.end.code, 0, `exit code (stderr: ${r.err})`);
  assert.strictEqual(r.end.signal, null);
  assert.match(r.out, /Exit Vault was pressed on the lock screen/);
  assert.strictEqual(r.mpvAlive, false, 'no mpv left behind');
  assert.match(r.mpvLog, /^exit 0$/m, 'mpv ended by itself');
  assert.strictEqual(r.journal, false, 'no hot journal left behind');
  assert.strictEqual(r.quickCheck, 'ok');
  assert.deepStrictEqual(r.rows, ['kept', 'after-encrypt'], 'data intact, and the late write never landed');
  assert.match(r.out, /LATE-WRITE refused DB_ENCRYPTED/, 'a write after the lock is refused without opening the file');
});

test('the real shutdown when the exit lands while the lock is closing: still clean', { timeout: 60000, skip: skipNoCipher }, async () => {
  const r = await runLockedVault('racing');
  assert.strictEqual(r.answer.status, 200, `exit answered (${r.answer.text})`);
  assert.strictEqual(r.end.code, 0, `exit code (stderr: ${r.err})`);
  assert.strictEqual(r.mpvAlive, false, 'no mpv left behind');
  assert.strictEqual(r.journal, false, 'no hot journal left behind');
  assert.strictEqual(r.quickCheck, 'ok');
  assert.deepStrictEqual(r.rows.slice(0, 2), ['kept', 'after-encrypt'], 'data intact');
  assert.ok(!r.rows.includes('late') || /LATE-WRITE landed/.test(r.out), 'nothing unexplained in the file');
  assert.doesNotMatch(r.out, /LATE-WRITE landed/, 'the late write never landed');
});
