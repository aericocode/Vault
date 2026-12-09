/**
 * Import from Stash: the plain copies in the temp folder (security review,
 * last round, 2026-12-08). A backup's database and a copy of an idle Stash
 * database are written to `vault-stash-*` folders; each carries an owner
 * marker (pid, start time, computer) from the moment it is made:
 *   - closed, or the process exits (process.exit): gone
 *   - the process is killed: the next sweep (Vault start, every open)
 *     removes it at once, whatever its age, because its owner is not running
 *   - a folder whose owner is running (another Vault importing now) is never
 *     removed, however old; an unmarked one keeps the one-day rule
 * Child processes stand in for other Vaults; nothing waits on a network.
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const source = require('../lib/stash/source');
const { makeStash, makeZip } = require('./helpers/stash-fixture');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-stash-temp-'));
test.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });

let n = 0;
const dir = () => { const d = path.join(tmp, `d${++n}`); fs.mkdirSync(d, { recursive: true }); return d; };
const left = (root) => fs.readdirSync(root).filter((x) => x.startsWith('vault-stash-')).sort();
const twoDaysAgo = () => new Date(Date.now() - 2 * 24 * 3600 * 1000);

function idleWal(file) {
  const s = makeStash(file);
  s.db.pragma('journal_mode = WAL');
  s.scene({ title: 'w' }, [s.file(s.folder('D:\\W'), 'w.mp4', 10)]);
  s.close();
  return file;
}

/** A folder as an import leaves it, with this owner marker (or none). */
function leftover(root, name, owner, { old = false } = {}) {
  const p = path.join(root, `vault-stash-${name}`);
  fs.mkdirSync(p);
  fs.writeFileSync(path.join(p, 'stash.sqlite'), 'a plain copy');
  if (owner !== undefined) fs.writeFileSync(path.join(p, source.OWNER_FILE), typeof owner === 'string' ? owner : JSON.stringify(owner));
  if (old) fs.utimesSync(p, twoDaysAgo(), twoDaysAgo());
  return p;
}

/** A child node process running `code` with these args; resolves its first line of output. */
function child(code, args = []) {
  const c = spawn(process.execPath, ['-e', code, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  c.stderr.on('data', (d) => { err += d; });
  const firstLine = new Promise((resolve, reject) => {
    c.stdout.on('data', (d) => { out += d; const i = out.indexOf('\n'); if (i >= 0) resolve(out.slice(0, i).trim()); });
    c.on('exit', (code2) => reject(new Error(`child ended (${code2}) before it spoke: ${err}`)));
  });
  const ended = new Promise((resolve) => c.on('exit', resolve));
  return { c, firstLine, ended, err: () => err };
}

const SRC = JSON.stringify(path.join(__dirname, '..', 'lib', 'stash', 'source.js'));

test('a folder carries its owner marker from the start; Close removes it', async () => {
  const root = dir();
  const file = idleWal(path.join(dir(), 'stash-go.sqlite'));
  const src = await source.openSource(file, { tempRoot: root });
  const [name] = left(root);
  const owner = JSON.parse(fs.readFileSync(path.join(root, name, source.OWNER_FILE), 'utf8'));
  assert.deepStrictEqual(owner, { pid: process.pid, start: source.PROCESS_START, host: os.hostname() });
  src.close();
  assert.deepStrictEqual(left(root), []);
  // A backup's folder the same.
  const zipFile = path.join(dir(), 'b.zip');
  makeZip(zipFile, [{ name: 'stash-go.sqlite', data: fs.readFileSync(file) }]);
  const z = await source.openSource(zipFile, { tempRoot: root });
  const [zn] = left(root);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(root, zn, source.OWNER_FILE), 'utf8')).pid, process.pid);
  z.close();
  assert.deepStrictEqual(left(root), []);
});

test('the sweep: a dead owner goes at once; a running owner stays however old; unmarked and other computers keep the one-day rule', async () => {
  const root = dir();
  const alive = child('setInterval(() => {}, 1000); console.log(process.pid);');
  const livePid = Number(await alive.firstLine);
  const gone = child('console.log(process.pid);');
  const deadPid = Number(await gone.firstLine);
  await gone.ended;
  const host = os.hostname();
  try {
    leftover(root, 'dead-fresh', { pid: deadPid, start: Date.now() - 5000, host });
    leftover(root, 'alive-old', { pid: livePid, start: Date.now() - 5000, host }, { old: true });
    leftover(root, 'mypid-earlier', { pid: process.pid, start: source.PROCESS_START - 60000, host });
    leftover(root, 'mine-now', { pid: process.pid, start: source.PROCESS_START, host });
    leftover(root, 'unmarked-fresh');
    leftover(root, 'unmarked-old', undefined, { old: true });
    leftover(root, 'garbage-fresh', '{not json');
    leftover(root, 'otherhost-fresh', { pid: deadPid, start: 1, host: `${host}-elsewhere` });
    leftover(root, 'otherhost-old', { pid: deadPid, start: 1, host: `${host}-elsewhere` }, { old: true });
    source.sweepStaleTemp(root);
    assert.deepStrictEqual(left(root), ['vault-stash-alive-old', 'vault-stash-garbage-fresh', 'vault-stash-mine-now', 'vault-stash-otherhost-fresh', 'vault-stash-unmarked-fresh']);
  } finally {
    alive.c.kill();
    await alive.ended;
  }
  // Its owner gone, the old folder goes at the next sweep.
  source.sweepStaleTemp(root);
  assert.ok(!left(root).includes('vault-stash-alive-old'));
});

test('another Vault importing right now: its folder (and copy) are never removed by this one', async () => {
  const root = dir();
  const file = idleWal(path.join(dir(), 'stash-go.sqlite'));
  const other = child(`(async () => {
    const s = await require(${SRC}).openSource(process.argv[1], { tempRoot: process.argv[2] });
    console.log('open');
    setTimeout(() => { s.close(); process.exit(0); }, 60000);
  })().catch((e) => { console.error(e && e.stack); process.exit(3); });`, [file, root]);
  try {
    assert.strictEqual(await other.firstLine, 'open');
    const theirs = left(root);
    assert.strictEqual(theirs.length, 1);
    for (const p of theirs) fs.utimesSync(path.join(root, p), twoDaysAgo(), twoDaysAgo());   // even when old
    source.sweepStaleTemp(root);
    const mine = await source.openSource(file, { tempRoot: root });   // an open sweeps too
    assert.ok(theirs.every((x) => left(root).includes(x)), 'theirs kept');
    // Untouched inside too (on Windows an open file would only have stopped part of a delete).
    for (const x of theirs) {
      const inside = fs.readdirSync(path.join(root, x));
      assert.ok(inside.includes('stash.sqlite') && inside.includes(source.OWNER_FILE), inside.join(', '));
    }
    mine.close();
  } finally {
    other.c.kill();
    await other.ended;
  }
});

test('killed outright (the verifier\'s crash): the plain copy is removed by the next sweep, not a day later', async () => {
  const root = dir();
  const file = idleWal(path.join(dir(), 'stash-go.sqlite'));
  const k = child(`(async () => {
    await require(${SRC}).openSource(process.argv[1], { tempRoot: process.argv[2] });
    console.log('open');
    setInterval(() => {}, 1000);
  })().catch((e) => { console.error(e && e.stack); process.exit(3); });`, [file, root]);
  assert.strictEqual(await k.firstLine, 'open');
  k.c.kill('SIGKILL');
  await k.ended;
  assert.strictEqual(left(root).length, 1, 'a hard kill leaves it (nothing runs)');
  source.sweepStaleTemp(root);   // what Vault start and every open do
  assert.deepStrictEqual(left(root), []);
});

test('the process ends without closing (process.exit, as Vault\'s Ctrl+C, SIGTERM and Exit Vault do): the exit hook removes the copy and the backup folder', async () => {
  const root = dir();
  const file = idleWal(path.join(dir(), 'stash-go.sqlite'));
  const zipFile = path.join(dir(), 'b.zip');
  makeZip(zipFile, [{ name: 'stash-go.sqlite', data: fs.readFileSync(file) }]);
  const e = child(`(async () => {
    const src = require(${SRC});
    await src.openSource(process.argv[1], { tempRoot: process.argv[3] });
    await src.openSource(process.argv[2], { tempRoot: process.argv[3] });
    console.log(require('fs').readdirSync(process.argv[3]).filter((x) => x.startsWith('vault-stash-')).length);
    process.exit(0);
  })().catch((e) => { console.error(e && e.stack); process.exit(3); });`, [file, zipFile, root]);
  assert.strictEqual(await e.firstLine, '2', e.err());
  assert.strictEqual(await e.ended, 0);
  assert.deepStrictEqual(left(root), []);
});
