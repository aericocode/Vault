'use strict';
/**
 * The startup trace (lib/startup-trace.js) never writes a name, a path, a
 * title, search text, a query string or a key: requests and SQL carrying
 * recognisable strings go through it, and none of them reach the file.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-trace-'));
const FILE = path.join(tmp, 'trace.txt');
process.env.VAULT_STARTUP_TRACE = FILE;

const trace = require('../lib/startup-trace');
const express = require('express');
const Database = require('better-sqlite3-multiple-ciphers');

test.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });

const SECRETS = ['Secret', 'Folder', 'Title', 'hidden', 'words', 'Hunter2Key', 'Jane', 'Doe', 'Studio', 'clip'];

function get(port, p) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: p }, (res) => { res.resume(); res.on('end', resolve); }).on('error', reject);
  });
}

test('startup trace: requests, SQL and the summary carry no names, paths, titles, queries or keys', async () => {
  assert.strictEqual(trace.on, true);
  trace._setSlowSqlMs(-1);           // every statement gets its own line here
  const app = express();
  app.use(trace.middleware);
  app.get('/api/files/:name', (req, res) => res.json({ ok: true }));
  const r = express.Router();
  r.get('/:title', (req, res) => res.send('x'));
  app.use('/api/people', r);
  app.get('/thumb/:id', (req, res) => res.end(Buffer.alloc(10)));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r2 => server.once('listening', r2));
  const port = server.address().port;
  await get(port, '/api/files/Secret%20Folder%2FMy%20Title.mp4?q=hidden+words');
  await get(port, '/api/people/Jane%20Doe?search=Studio');
  await get(port, '/media/Secret%20Folder/My%20Title.mp4?q=hidden');
  await get(port, '/media/Jane/clip.mp4');
  await get(port, '/api/library/rows?text=hidden');
  await get(port, '/thumb/123');
  await get(port, '/player-lib/cards.js?v=hidden');
  server.close();

  trace.sqlite(Database);
  const db = new Database(path.join(tmp, 'Secret Folder.db'));
  db.pragma("key='Hunter2Key'");
  db.exec("CREATE TABLE m (id INTEGER PRIMARY KEY, title TEXT, path TEXT)");
  db.prepare("INSERT INTO m (title, path) VALUES ('My Secret Title', 'D:\\Secret Folder\\clip.mp4')").run();
  db.prepare('SELECT * FROM m WHERE title = ?').get('My Secret Title');
  db.prepare("SELECT * FROM m WHERE path LIKE '%Folder%' OR title = 'Jane Doe'").all();
  for (const row of db.prepare("SELECT id FROM m WHERE title <> 'hidden words'").iterate()) void row;
  db.close();

  trace.finish('test');
  const out = fs.readFileSync(FILE, 'utf8');
  for (const s of SECRETS) assert.ok(!out.includes(s), `"${s}" must not be in the trace:\n${out}`);
  assert.ok(!out.includes('?q=') && !out.includes('search='), 'no query strings');
  // What it does write.
  assert.ok(out.includes('REQ GET /api/files/:name 200'), out);
  assert.ok(out.includes('REQ GET /api/people/:title 200'), out);
  assert.ok(out.includes('REQ GET /thumb/:id 200'), out);
  assert.ok(out.includes('REQ GET /player-lib/cards.js'), out);
  assert.ok(/REQ GET \/media\/:x\/:x 404/.test(out), out);
  assert.ok(out.includes('SQL other'), out);
  assert.ok(out.includes('"INSERT INTO m (title, path) VALUES (?, ?)"'), out);
  assert.ok(out.includes('PRAGMA (key)'), out);
  assert.ok(out.includes('SUMMARY top requests'), out);
});

test('startup trace: the SQL text keeps the statement and drops every quoted literal', () => {
  assert.strictEqual(trace.sanitizeSql("SELECT a FROM t WHERE b = 'it''s mine' AND c = \"x\" AND d = ?"),
    'SELECT a FROM t WHERE b = ? AND c = ? AND d = ?');
  assert.strictEqual(trace.sanitizeSql("PRAGMA key = 'abc'"), 'PRAGMA (key)');
  assert.strictEqual(trace.sanitizeSql("PRAGMA rekey=\"x'00'\""), 'PRAGMA (key)');
  assert.ok(trace.sanitizeSql('SELECT ' + 'x, '.repeat(200)).length <= 301);
});
