'use strict';
/**
 * The startup trace (lib/startup-trace.js) never writes a name, a path, a
 * title, search text, a query string or a key: requests and SQL carrying
 * recognisable strings go through it, and none of them reach the file. It
 * also never breaks what it watches: a full file, a failing write or the
 * size cap leave every wrapped call working exactly as before.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFileSync } = require('node:child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-trace-'));
const FILE = path.join(tmp, 'trace.txt');
process.env.VAULT_STARTUP_TRACE = FILE;

const trace = require('../lib/startup-trace');
const express = require('express');
const Database = require('better-sqlite3-multiple-ciphers');

test.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });

const SECRETS = ['Secret', 'Folder', 'Title', 'hidden', 'words', 'Hunter2Key', 'Jane', 'Doe', 'Studio', 'clip'];
const LIB = path.join(__dirname, '..', 'lib', 'startup-trace.js');

function get(port, p) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: p }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject);
  });
}

async function listen(app) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  return server;
}

const readTrace = (f) => fs.readFileSync(f, 'utf8');

test('startup trace: requests, SQL and the summary carry no names, paths, titles, queries or keys', async () => {
  assert.strictEqual(trace.on, true);
  trace._setSlowSqlMs(-1);           // every statement gets its own line here
  const assets = path.join(tmp, 'player-lib');
  fs.mkdirSync(assets);
  fs.writeFileSync(path.join(assets, 'cards.js'), '// x');
  fs.writeFileSync(path.join(assets, 'Secret Title.js'), '// x');
  const app = express();
  app.use(trace.middleware);
  app.use('/player-lib', express.static(assets));
  app.get('/api/files/:name', (req, res) => res.json({ ok: true }));
  const r = express.Router();
  r.get('/:title', (req, res) => res.send('x'));
  app.use('/api/watch', r);
  app.get('/thumb/:id', (req, res) => res.end(Buffer.alloc(10)));
  const server = await listen(app);
  const port = server.address().port;
  await get(port, '/api/files/Secret%20Folder%2FMy%20Title.mp4?q=hidden+words');
  await get(port, '/api/watch/Jane%20Doe?search=Studio');
  await get(port, '/media/Secret%20Folder/My%20Title.mp4?q=hidden');
  await get(port, '/media/Jane/clip.mp4');
  await get(port, '/api/library/rows?text=hidden');
  await get(port, '/thumb/123');
  await get(port, '/player-lib/cards.js?v=hidden');
  assert.strictEqual((await get(port, '/player-lib/Secret%20Title.js')).status, 200);   // served, but not an asset-looking name
  // Unknown and static addresses with marker text, and a segment that looks
  // like a route parameter: none of it may be echoed.
  await get(port, '/api/:zzmarkerword');
  await get(port, '/zzmarkerroot.png');
  await get(port, '/images/zzmarkerimage.mp4');
  await get(port, '/css/zzmarkercss.css');
  await get(port, '/player-lib/zzmarkerlib.js');
  await get(port, '/player-lib/..%2Fzzmarkerup.js');
  await get(port, '/:zzmarkercolon/x');
  server.close();

  trace.sqlite(Database);
  const db = new Database(path.join(tmp, 'Secret Folder.db'));
  db.pragma("key='Hunter2Key'");
  db.exec("CREATE TABLE m (id INTEGER PRIMARY KEY, title TEXT, path TEXT)");
  db.prepare("INSERT INTO m (title, path) VALUES ('My Secret Title', 'D:\\Secret Folder\\clip.mp4')").run();
  db.prepare('SELECT * FROM m WHERE title = ?').get('My Secret Title');
  db.prepare("SELECT * FROM m WHERE path LIKE '%Folder%' OR title = 'Jane Doe'").all();
  for (const row of db.prepare("SELECT id FROM m WHERE title <> 'hidden words'").iterate()) void row;
  db.exec("SELECT 1; PRAGMA rekey = Hunter2Key");
  db.close();

  trace.finish('test');
  const out = readTrace(FILE);
  for (const s of SECRETS) assert.ok(!out.includes(s), `"${s}" must not be in the trace:\n${out}`);
  assert.ok(!/zzmarker/i.test(out), `no marker text from unknown or static addresses:\n${out}`);
  assert.ok(!out.includes('?q=') && !out.includes('search='), 'no query strings');
  // What it does write.
  assert.ok(out.includes('REQ GET /api/files/:name 200'), out);
  assert.ok(out.includes('REQ GET /api/watch/:title 200'), out);
  assert.ok(out.includes('REQ GET /thumb/:id 200'), out);
  assert.ok(out.includes('REQ GET /player-lib/cards.js 200'), out);
  assert.ok(out.includes('REQ GET /player-lib/:file 200'), out);
  assert.ok(out.includes('REQ GET /player-lib/:file 404'), out);
  assert.ok(out.includes('REQ GET /images/:file 404'), out);
  assert.ok(out.includes('REQ GET /api/:x 404'), out);
  assert.ok(out.includes('REQ GET /:x/:x 404'), out);
  assert.ok(/REQ GET \/media\/:x\/:x 404/.test(out), out);
  assert.ok(out.includes('SQL other'), out);
  assert.ok(out.includes('"INSERT INTO m (title, path) VALUES (?, ?)"'), out);
  assert.ok(out.includes('PRAGMA (key)'), out);
  assert.ok(out.includes('SUMMARY top requests'), out);
  assert.strictEqual(trace._active(), false);
});

test('startup trace: the SQL text keeps the statement and drops every value, key and path', () => {
  const s = trace.sanitizeSql;
  assert.strictEqual(s("SELECT a FROM t WHERE b = 'it''s mine' AND c = \"x\" AND d = ?"),
    'SELECT a FROM t WHERE b = ? AND c = ? AND d = ?');
  assert.strictEqual(s("PRAGMA key = 'abc'"), 'PRAGMA (key)');
  assert.strictEqual(s("PRAGMA rekey=\"x'00'\""), 'PRAGMA (key)');
  assert.ok(s('SELECT ' + 'x, '.repeat(200)).length <= 301);
  // The cases the review found (lib/startup-trace.js sanitizeSql).
  const cases = {
    "SELECT a -- it's here\nFROM t WHERE x = 'ZZSECRET'": 'SELECT a FROM t WHERE x = ?',
    "SELECT 'a\\' , 'ZZSECRET'": 'SELECT ? , ?',
    "SELECT x'5A5A534543524554'": 'SELECT x?',
    'SELECT * FROM t WHERE a = ZZSECRET': 'SELECT * FROM t WHERE a = ?',
    'SELECT [ZZ SECRET] FROM t': 'SELECT ? FROM t',
    'SELECT 1 /* ZZSECRET */': 'SELECT 1',
    "SELECT 'unterminated ZZSECRET": 'SELECT ?',
    "PRAGMA hexkey='abcdef'": 'PRAGMA (key)',
    'PRAGMA hexkey=abcdef': 'PRAGMA (key)',
    'PRAGMA key=ZZSECRETPW': 'PRAGMA (key)',
    " /* c */ PRAGMA key = 'ZZ'": 'PRAGMA (key)',
    'PRAGMA cipher_compatibility = 4': 'PRAGMA (key)',
    "ATTACH DATABASE 'D:/ZZDIR/x.db' AS a KEY 'pw'": 'SQL (redacted)',
    "ATTACH 'D:/ZZDIR/x.db' AS a": 'SQL (redacted)',
    'SELECT 1; PRAGMA key=ZZUNQ': 'PRAGMA (key)',
    "VACUUM INTO 'C:/ZZPATH/x.db'": 'SQL (redacted)',
    'SELECT value FROM counters WHERE key = ?': 'SQL (redacted)',
    'SELECT sqlite3mc_cipher(1)': 'SQL (redacted)',
    'SELECT name_key FROM p WHERE id = ?': 'SELECT name_key FROM p WHERE id = ?',
    'SELECT "a""ZZ"': 'SELECT ?',
    "SELECT 'a' || \"ZZ": 'SELECT ? || ?',
    'SELECT 12345678901234 AS n': 'SELECT ? AS n',
    "SELECT * FROM t WHERE title LIKE 'ab''cd ZZ' ESCAPE '\\'": 'SELECT * FROM t WHERE title LIKE ? ESCAPE ?',
    "SELECT * FROM t WHERE t MATCH '\"ZZ\" *'": 'SELECT * FROM t WHERE t MATCH ?',
    'SELECT * FROM t WHERE a IN (1, ZZSECRET, ?)': 'SELECT * FROM t WHERE a IN (1, ?, ?)',
    'SELECT * FROM t WHERE a LIKE ZZSECRET OR b GLOB ZZ2': 'SELECT * FROM t WHERE a LIKE ? OR b GLOB ?',
  };
  for (const [src, want] of Object.entries(cases)) assert.strictEqual(s(src), want, src);
  // Shapes the code uses stay readable.
  const keep = [
    'SELECT * FROM media WHERE id = ? AND f.id = @id AND g = :g AND h = $h AND i = ?1',
    'UPDATE media SET n = ?, t = excluded.t WHERE id IN (?, ?, 3) AND d >= 7',
    'SELECT id FROM media WHERE a IN (SELECT b FROM c WHERE x = ?) AND y = lower(?) AND z IS NULL',
    'CREATE TABLE m (id INTEGER PRIMARY KEY, other INTEGER REFERENCES x(id))',
  ];
  for (const src of keep) assert.strictEqual(s(src), src);
});

test('startup trace: a folder, a relative path or a place it cannot write leaves it fully off', () => {
  const probe = `const t = require(${JSON.stringify(LIB)}); process.stdout.write(String(t.on) + ' ' + String(t.middleware));`;
  const run = (val) => execFileSync(process.execPath, ['-e', probe], { env: { ...process.env, VAULT_STARTUP_TRACE: val }, encoding: 'utf8' });
  assert.strictEqual(run(tmp), 'false null');
  assert.strictEqual(run('relative-trace.txt'), 'false null');
  assert.strictEqual(run(path.join(tmp, 'no-such-folder', 'trace.txt')), 'false null');
  assert.strictEqual(run(''), 'false null');
  assert.ok(!fs.existsSync(path.join(process.cwd(), 'relative-trace.txt')));
});

test('startup trace: reaching the size cap writes one cap line and one summary, and every call keeps working', async () => {
  const f = path.join(tmp, 'cap.txt');
  const t = trace._create(f, { maxBytes: 6000 });
  t._setSlowSqlMs(-1);
  t.sqlite(Database);
  const db = new Database(':memory:');
  db.exec('CREATE TABLE x (a INTEGER)');
  const ins = db.prepare('INSERT INTO x VALUES (?)');
  for (let i = 0; i < 500; i++) assert.strictEqual(ins.run(i).changes, 1);
  for (let i = 0; i < 200; i++) t.mark('X', 'y'.repeat(50));
  assert.strictEqual(t._active(), false);
  // Wrapped calls after the cap.
  assert.strictEqual(db.prepare('SELECT count(*) AS n FROM x').get().n, 500);
  assert.strictEqual(db.prepare('SELECT a FROM x WHERE a < 3').all().length, 3);
  let seen = 0;
  for (const row of db.prepare('SELECT a FROM x').iterate()) { seen += row.a >= 0 ? 1 : 0; }
  assert.strictEqual(seen, 500);
  db.exec('DELETE FROM x WHERE a > 10');
  db.close();
  t.finish('again');
  const out = readTrace(f);
  assert.strictEqual((out.match(/size cap reached/g) || []).length, 1, out);
  assert.strictEqual((out.match(/SUMMARY size cap/g) || []).length, 1, out);
  assert.strictEqual((out.match(/SUMMARY (again|size cap)$/gm) || []).length, 1, out);
  assert.ok(fs.statSync(f).size < 6000 + 64 * 1024);
});

test('startup trace: a write that throws turns the trace off and never reaches Vault', async () => {
  const f = path.join(tmp, 'throw.txt');
  const t = trace._create(f);
  t._setSlowSqlMs(-1);
  t.sqlite(Database);
  const secure = { get: (k) => 'v' + k };
  t.wrapSecure(secure);
  let writes = 0;
  // Fails on the third write from here: in the middle of the statements below.
  t._setWriter(() => { if (++writes >= 3) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); });
  const db = new Database(':memory:');
  db.exec('CREATE TABLE x (a INTEGER UNIQUE)');
  const ins = db.prepare('INSERT INTO x VALUES (?)');
  for (let i = 0; i < 5; i++) assert.strictEqual(ins.run(i).changes, 1);
  // The real errors still come through unchanged.
  assert.throws(() => ins.run(1), (e) => e.code === 'SQLITE_CONSTRAINT_UNIQUE');
  assert.throws(() => db.prepare('SELECT * FROM nope'), /no such table/);
  assert.throws(() => db.exec('NOT SQL'), /syntax error/);
  // iterate: same rows, same iterator protocol, statement not left busy after a break.
  const sel = db.prepare('SELECT a FROM x ORDER BY a');
  const rows = [];
  for (const r of sel.iterate()) rows.push(r.a);
  assert.deepStrictEqual(rows, [0, 1, 2, 3, 4]);
  for (const r of sel.iterate()) { if (r.a === 1) break; }
  assert.strictEqual(sel.all().length, 5);
  const it = sel.iterate();
  assert.strictEqual(it[Symbol.iterator](), it);
  assert.deepStrictEqual(it.next().value, { a: 0 });
  assert.deepStrictEqual(it.return(), { done: true, value: undefined });
  assert.strictEqual(sel.get().a, 0);
  assert.strictEqual(db.pragma('user_version', { simple: true }), 0);
  assert.strictEqual(secure.get(7), 'v7');
  assert.strictEqual(t._active(), false);
  db.close();

  // Requests through the middleware with a writer that always throws.
  const f2 = path.join(tmp, 'throw2.txt');
  const t2 = trace._create(f2);
  t2._setWriter(() => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); });
  const app = express();
  app.use(t2.middleware);
  app.get('/api/x/:id', (req, res) => res.json({ id: req.params.id, route: req.route.path }));
  const server = await listen(app);
  const port = server.address().port;
  for (let i = 0; i < 3; i++) {
    const r = await get(port, '/api/x/' + i);
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(JSON.parse(r.body), { id: String(i), route: '/api/x/:id' });
  }
  server.close();
  assert.strictEqual(t2._active(), false);
  t2.mark('X', 'y'); t2.settle('start', { name: 'n' }); t2.unlockStep({ state: 'running', step: 1 }); t2.finish('x');
});

test('startup trace: stream segments and polls get a few lines each, then a count in the per-second line', async () => {
  const f = path.join(tmp, 'agg.txt');
  const t = trace._create(f);
  const app = express();
  app.use(t.middleware);
  app.get('/stream/:id/seg/:file', (req, res) => res.end(Buffer.alloc(100)));
  const lib = express.Router();
  lib.get('/version', (req, res) => res.json({ v: 1 }));
  app.use('/api/library', lib);
  const server = await listen(app);
  const port = server.address().port;
  for (let i = 0; i < 60; i++) {
    await get(port, `/stream/5/seg/${i}.ts`);
    await get(port, '/api/library/version');
  }
  await new Promise(r => setTimeout(r, 1200));
  server.close();
  t.finish('test');
  const out = readTrace(f);
  const segLines = (out.match(/REQ GET \/stream\/:id\/seg\/:file /g) || []).length;
  const pollLines = (out.match(/REQ GET \/api\/library\/version /g) || []).length;
  assert.ok(segLines >= 1 && segLines <= 20, `segment lines ${segLines}\n${out}`);
  assert.ok(pollLines >= 1 && pollLines <= 20, `poll lines ${pollLines}\n${out}`);
  const reps = [...out.matchAll(/ repeats (\d+) /g)].reduce((n, m) => n + Number(m[1]), 0);
  assert.strictEqual(reps + segLines + pollLines, 120, out);
  assert.ok(/SUMMARY {3}60 \d+ms max \d+ms GET \/stream\/:id\/seg\/:file/.test(out), out);
});

test('startup trace: a failing write in the middle of iterate() leaves the rows and the statement as they are', () => {
  for (const mode of ['full', 'break']) {
    const t = trace._create(path.join(tmp, `iter-${mode}.txt`));
    t._setSlowSqlMs(-1);
    t.sqlite(Database);
    const db = new Database(':memory:');
    db.exec('CREATE TABLE x (a INTEGER)');
    db.exec('INSERT INTO x VALUES (1), (2), (3)');
    t._setWriter(() => { throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); });
    const sel = db.prepare('SELECT a FROM x ORDER BY a');
    const got = [];
    for (const r of sel.iterate()) { got.push(r.a); if (mode === 'break' && r.a === 2) break; }
    assert.deepStrictEqual(got, mode === 'break' ? [1, 2] : [1, 2, 3]);
    assert.strictEqual(t._active(), false);
    assert.strictEqual(sel.all().length, 3);          // not left busy
    db.exec('DELETE FROM x');
    db.close();
  }
});
