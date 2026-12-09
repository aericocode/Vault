/**
 * Import from Stash, the reading side (lib/stash/source.js, zip.js, read.js,
 * oshash.js): finding Stash in a (fake) home folder, opening a database
 * read-only, schema too old / newer / dirty, pictures in the database and on
 * disk, backup zips (good ones, and hostile ones: .. and absolute names, two
 * databases, a lying entry count, a damaged CRC), and Stash's oshash
 * including its small-file rule.
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const Database = require('better-sqlite3');

const { makeStash, makeZip } = require('./helpers/stash-fixture');
const source = require('../lib/stash/source');
const zip = require('../lib/stash/zip');
const { readStash } = require('../lib/stash/read');
const { oshashFile, oshashOf } = require('../lib/stash/oshash');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-stash-source-'));
test.after(() => { require('./helpers/stash-fixture').cleanTemp(tmp); });

let n = 0;
const dir = () => { const d = path.join(tmp, `d${++n}`); fs.mkdirSync(d, { recursive: true }); return d; };

function smallLibrary(file, opts) {
  const s = makeStash(file, opts);
  const fo = s.folder('D:\\Media');
  const f1 = s.file(fo, 'a.mp4', 1000, '00000000000003e8');
  const t = s.tag('PMV');
  s.scene({ title: 'A', rating: 80, tags: [t], plays: ['2026-07-12T18:24:02Z'] }, [f1]);
  return s;
}

const md5 = (buf) => crypto.createHash('md5').update(buf).digest('hex');

/* ── finding Stash ─────────────────────────────────────────────────────── */

test('findStash: config.yml in <home>/.stash, the database it names, blobs path', () => {
  const home = dir();
  assert.deepStrictEqual(source.findStash({ home }), [], 'no .stash folder: nothing found');
  const stashDir = path.join(home, '.stash');
  fs.mkdirSync(stashDir);
  smallLibrary(path.join(stashDir, 'stash-go.sqlite')).close();
  fs.writeFileSync(path.join(stashDir, 'config.yml'), [
    'blobs_path: ' + path.join(home, 'pics'),
    "blobs_storage: FILESYSTEM",
    'stash:',
    '    - excludeimage: false',
    '      path: D:\\Media',
    '    - path: "E:\\\\More"',
  ].join('\n'));
  const found = source.findStash({ home });
  assert.strictEqual(found.length, 1);
  assert.strictEqual(found[0].databasePath, path.join(stashDir, 'stash-go.sqlite'), 'default database next to the config');
  assert.strictEqual(found[0].blobsPath, path.join(home, 'pics'));
  assert.strictEqual(found[0].blobsStorage, 'FILESYSTEM');
  assert.deepStrictEqual(found[0].libraryPaths, ['D:\\Media', 'E:\\More']);

  // A database key, relative to the config's folder.
  fs.mkdirSync(path.join(stashDir, 'db'));
  fs.renameSync(path.join(stashDir, 'stash-go.sqlite'), path.join(stashDir, 'db', 'other.sqlite'));
  fs.appendFileSync(path.join(stashDir, 'config.yml'), "\ndatabase: 'db/other.sqlite'\n");
  assert.strictEqual(source.findStash({ home })[0].databasePath, path.join(stashDir, 'db', 'other.sqlite'));
});

test('parseConfig reads only the keys it needs', () => {
  const c = source.parseConfig('database: "C:\\\\S\\\\x.sqlite"  \nport: 9999\nblobs_storage: database # comment\nstash:\n  - path: /data\n');
  assert.strictEqual(c.database, 'C:\\S\\x.sqlite');
  assert.strictEqual(c.blobsStorage, 'DATABASE');
  assert.deepStrictEqual(c.libraryPaths, ['/data']);
});

/* ── opening a database ────────────────────────────────────────────────── */

test('openSource: a database opens read-only and reads; the file is not changed', async () => {
  const d = dir();
  const file = path.join(d, 'stash-go.sqlite');
  smallLibrary(file).close();
  const before = fs.readFileSync(file);
  const src = await source.openSource(file);
  assert.strictEqual(src.kind, 'database');
  assert.strictEqual(src.version, 85);
  assert.strictEqual(src.newer, false);
  assert.throws(() => src.db.prepare("INSERT INTO tags (name, created_at, updated_at) VALUES ('x', '', '')").run(), /readonly/i);
  const stash = await readStash(src.db);
  assert.strictEqual(stash.counts.scenes, 1);
  const it = stash.items.get('scene:1');
  assert.strictEqual(it.plays, 1);
  assert.strictEqual(it.lastPlay, '2026-07-12T18:24:02Z');
  assert.strictEqual(stash.files.get(it.fileIds[0]).path, 'D:\\Media\\a.mp4');
  src.close();
  assert.ok(before.equals(fs.readFileSync(file)), 'the Stash database is byte for byte the same');
});

test('openSource: schema too old, dirty, newer, not Stash, not a database', async () => {
  const d = dir();
  smallLibrary(path.join(d, 'old.sqlite'), { version: 66 }).close();
  await assert.rejects(source.openSource(path.join(d, 'old.sqlite')), (e) => e.code === 'STASH_TOO_OLD' && /older than 0.27. Update Stash/.test(e.message));
  smallLibrary(path.join(d, 'dirty.sqlite'), { version: 85, dirty: true }).close();
  await assert.rejects(source.openSource(path.join(d, 'dirty.sqlite')), { code: 'STASH_DIRTY' });
  smallLibrary(path.join(d, 'v70.sqlite'), { version: 70 }).close();
  (await source.openSource(path.join(d, 'v70.sqlite'))).close();
  // A newer Stash that added columns: carried on, columns probed.
  const s = smallLibrary(path.join(d, 'new.sqlite'), { version: 95 });
  s.db.exec('ALTER TABLE scenes ADD COLUMN production_date date; ALTER TABLE files ADD COLUMN missing_since datetime');
  s.close();
  const src = await source.openSource(path.join(d, 'new.sqlite'));
  assert.strictEqual(src.newer, true);
  assert.strictEqual((await readStash(src.db)).counts.scenes, 1);
  src.close();

  const other = new Database(path.join(d, 'other.sqlite'));
  other.exec('CREATE TABLE x (a)');
  other.close();
  await assert.rejects(source.openSource(path.join(d, 'other.sqlite')), { code: 'STASH_NOT_STASH' });
  fs.writeFileSync(path.join(d, 'notes.txt'), 'hello there, not a database');
  await assert.rejects(source.openSource(path.join(d, 'notes.txt')), { code: 'STASH_NOT_A_FILE' });
  await assert.rejects(source.openSource(path.join(d, 'nope.sqlite')), { code: 'STASH_NOT_FOUND' });
});

test('an older schema without the optional tables still reads (columns and tables probed)', async () => {
  const d = dir();
  const s = smallLibrary(path.join(d, 'lean.sqlite'), { version: 72 });
  s.db.exec('DROP TABLE scene_custom_fields; DROP TABLE performer_custom_fields; DROP TABLE scenes_o_dates; DROP TABLE image_urls');
  s.db.exec('ALTER TABLE scenes ADD COLUMN o_counter integer not null default 0; UPDATE scenes SET o_counter = 3');
  s.close();
  const src = await source.openSource(path.join(d, 'lean.sqlite'));
  const stash = await readStash(src.db);
  assert.strictEqual(stash.items.get('scene:1').oCount, 3, 'the old O counter column');
  src.close();
});

/* ── pictures ──────────────────────────────────────────────────────────── */

test('blobs: storage DATABASE (in the blobs table) and FILESYSTEM (blobs/ab/cd/md5 beside or from config)', async () => {
  const d = dir();
  const pic = Buffer.from('\xff\xd8\xff picture bytes', 'latin1');
  const h = md5(pic);
  const s = smallLibrary(path.join(d, 'inside.sqlite'));
  s.blob(h, pic);
  s.close();
  let src = await source.openSource(path.join(d, 'inside.sqlite'));
  assert.strictEqual(src.blobs.storage, 'database');
  assert.ok((await src.blobs.read(h)).equals(pic));
  assert.strictEqual(await src.blobs.read('../../etc/passwd'), null, 'only an md5 is looked up');
  src.close();

  const d2 = dir();
  smallLibrary(path.join(d2, 'stash-go.sqlite')).close();
  fs.mkdirSync(path.join(d2, 'blobs', h.slice(0, 2), h.slice(2, 4)), { recursive: true });
  fs.writeFileSync(path.join(d2, 'blobs', h.slice(0, 2), h.slice(2, 4), h), pic);
  src = await source.openSource(path.join(d2, 'stash-go.sqlite'));
  assert.strictEqual(src.blobs.storage, 'filesystem');
  assert.ok((await src.blobs.read(h)).equals(pic));
  assert.strictEqual(await src.blobs.read('0'.repeat(32)), null);
  src.close();

  // blobs_path from a config.yml beside the database.
  const d3 = dir();
  const elsewhere = path.join(d3, 'somewhere', 'pics');
  smallLibrary(path.join(d3, 'stash-go.sqlite')).close();
  fs.mkdirSync(path.join(elsewhere, h.slice(0, 2), h.slice(2, 4)), { recursive: true });
  fs.writeFileSync(path.join(elsewhere, h.slice(0, 2), h.slice(2, 4), h), pic);
  fs.writeFileSync(path.join(d3, 'config.yml'), `blobs_path: ${elsewhere}\nblobs_storage: FILESYSTEM\n`);
  src = await source.openSource(path.join(d3, 'stash-go.sqlite'));
  assert.ok((await src.blobs.read(h)).equals(pic));
  src.close();
});

/* ── backup zips ───────────────────────────────────────────────────────── */

function libraryBytes() {
  const d = dir();
  const file = path.join(d, 'stash-go.sqlite');
  smallLibrary(file).close();
  return fs.readFileSync(file);
}

test('a Stash backup zip: the database comes out to a temp folder, pictures by md5, the folder goes on close', async () => {
  const d = dir();
  const pic = Buffer.from('\x89PNG\r\n\x1a\n.... a picture', 'latin1');
  const h = md5(pic);
  const file = path.join(d, 'backup.zip');
  makeZip(file, [
    { name: 'stash-go.sqlite.20261208_105800', data: libraryBytes() },
    { name: `blobs/${h.slice(0, 2)}/${h.slice(2, 4)}/${h}`, data: pic, method: 0 },
    { name: 'README.txt', data: 'ignored' },
  ]);
  const tempRoot = dir();
  const src = await source.openSource(file, { tempRoot });
  assert.strictEqual(src.kind, 'backup');
  assert.strictEqual(src.version, 85);
  assert.strictEqual(src.blobs.storage, 'backup');
  assert.ok((await src.blobs.read(h)).equals(pic));
  const made = fs.readdirSync(tempRoot);
  assert.strictEqual(made.length, 1);
  assert.deepStrictEqual(fs.readdirSync(path.join(tempRoot, made[0])).filter((x) => !/-(wal|shm)$/.test(x)).sort(), ['stash.sqlite', source.OWNER_FILE].sort(), 'only the database (and its owner marker, lib/stash/source.js makeTempDir) was written');
  assert.strictEqual((await readStash(src.db)).counts.scenes, 1);
  src.close();
  assert.deepStrictEqual(fs.readdirSync(tempRoot), [], 'temp folder removed');
});

test('a hostile zip: .. and absolute names are never written, wrong blob folders are ignored', async () => {
  const d = dir();
  const tempRoot = path.join(d, 'tmp', 'inner');
  fs.mkdirSync(tempRoot, { recursive: true });
  const h = 'ab'.padEnd(32, 'c');
  const file = path.join(d, 'evil.zip');
  makeZip(file, [
    { name: '../evil.sqlite', data: 'x' },
    { name: '../../evil2.sqlite', data: 'x' },
    { name: '/abs/evil.sqlite', data: 'x' },
    { name: 'C:\\evil.sqlite', data: 'x' },
    { name: 'sub/stash-go.sqlite', data: 'x' },
    { name: `blobs/../../${h}`, data: 'x' },
    { name: `blobs/zz/yy/${h}`, data: 'x' },   // folders that are not the md5's own
    { name: 'stash-go.sqlite', data: libraryBytes() },
  ]);
  const z = zip.openZip(file);
  assert.strictEqual(z.database.name, 'stash-go.sqlite');
  assert.strictEqual(z.blobs.size, 0);
  z.close();
  const src = await source.openSource(file, { tempRoot });
  assert.strictEqual(await src.blobs.read(h), null);
  src.close();
  for (const p of [path.join(d, 'evil.sqlite'), path.join(d, 'tmp', 'evil.sqlite'), path.join(d, 'evil2.sqlite'), path.join(d, 'tmp', 'evil2.sqlite')]) {
    assert.ok(!fs.existsSync(p), `${p} must not exist`);
  }
  assert.deepStrictEqual(fs.readdirSync(tempRoot), []);
});

test('a zip with two databases, none, too many entries, or damaged bytes is refused', async () => {
  const d = dir();
  const lib = libraryBytes();
  const tempRoot = dir();
  makeZip(path.join(d, 'two.zip'), [{ name: 'stash-go.sqlite', data: lib }, { name: 'other.sqlite', data: lib }]);
  await assert.rejects(source.openSource(path.join(d, 'two.zip'), { tempRoot }), { code: 'STASH_ZIP_TWO_DATABASES' });
  makeZip(path.join(d, 'none.zip'), [{ name: 'hello.txt', data: 'hi' }]);
  await assert.rejects(source.openSource(path.join(d, 'none.zip'), { tempRoot }), { code: 'STASH_ZIP_NO_DATABASE' });
  makeZip(path.join(d, 'many.zip'), [{ name: 'stash-go.sqlite', data: lib }, { name: 'a', data: '1' }, { name: 'b', data: '2' }]);
  await assert.rejects(source.openSource(path.join(d, 'many.zip'), { tempRoot, zipLimits: { maxEntries: 2 } }), { code: 'STASH_ZIP_TOO_MANY' });
  // An end record that claims 5,000,000 entries (zip64): refused before the directory is read.
  makeZip(path.join(d, 'lie.zip'), [{ name: 'stash-go.sqlite', data: lib }], { claimEntries: 5000000 });
  await assert.rejects(source.openSource(path.join(d, 'lie.zip'), { tempRoot }), { code: 'STASH_ZIP_TOO_MANY' });
  makeZip(path.join(d, 'crc.zip'), [{ name: 'stash-go.sqlite', data: lib, crc: 1234 }]);
  await assert.rejects(source.openSource(path.join(d, 'crc.zip'), { tempRoot }), { code: 'STASH_ZIP_DAMAGED' });
  makeZip(path.join(d, 'notstash.zip'), [{ name: 'stash-go.sqlite', data: 'not a database at all, just text' }]);
  await assert.rejects(source.openSource(path.join(d, 'notstash.zip'), { tempRoot }), { code: 'STASH_NOT_STASH' });
  const half = fs.readFileSync(path.join(d, 'two.zip')).subarray(0, 4000);
  fs.writeFileSync(path.join(d, 'cut.zip'), half);
  await assert.rejects(source.openSource(path.join(d, 'cut.zip'), { tempRoot }), { code: 'STASH_ZIP_DAMAGED' });
  assert.deepStrictEqual(fs.readdirSync(tempRoot), [], 'every refused zip left nothing behind');
});

/* ── oshash ────────────────────────────────────────────────────────────── */

/** An independent reference: Stash's Go code, step by step. */
function reference(buf) {
  const size = buf.length;
  if (size <= 8) return null;
  const chunk = size < 65536 ? Math.floor(size / 8) * 8 : 65536;
  const head = buf.subarray(0, chunk);
  const tail = buf.subarray(size - chunk);
  let sum = BigInt(size);
  for (const b of [head, tail]) for (let i = 0; i < chunk; i += 8) sum += b.readBigUInt64LE(i);
  return (sum & ((1n << 64n) - 1n)).toString(16).padStart(16, '0');
}

test('oshash matches Stash for big files and for small ones (chunk rounded down, last bytes for the tail)', async () => {
  const d = dir();
  for (const size of [9, 20, 63, 64, 1000, 65535, 65536, 65537, 200000]) {
    const buf = crypto.randomBytes(size);
    const f = path.join(d, `f${size}.bin`);
    fs.writeFileSync(f, buf);
    assert.strictEqual(await oshashFile(f), reference(buf), `size ${size}`);
  }
  // A 20-byte file: head bytes 0..15, tail bytes 4..19.
  const buf = Buffer.from(Array.from({ length: 20 }, (_, i) => i + 1));
  assert.strictEqual(oshashOf(20, buf.subarray(0, 16), buf.subarray(4, 20)), reference(buf));
  for (const size of [0, 1, 8]) {
    const f = path.join(d, `tiny${size}.bin`);
    fs.writeFileSync(f, Buffer.alloc(size, 7));
    assert.strictEqual(await oshashFile(f), null, `size ${size}: Stash refuses it`);
  }
  assert.strictEqual(await oshashFile(path.join(d, 'missing.bin')), null);
});

/* ── nothing written beside the user's Stash database ─────────────────── */

const cp = require('node:child_process');
const listing = (d) => fs.readdirSync(d).sort();

/** A Stash database in WAL mode, closed cleanly (no -wal, no -shm left). */
function idleWal(file) {
  const s = smallLibrary(file);
  s.db.pragma('journal_mode = WAL');
  s.close();
  assert.strictEqual(source.journalMode(file), 'wal');
  assert.ok(!fs.existsSync(file + '-wal') && !fs.existsSync(file + '-shm'));
}

/** Deny this user writing into `d` (Windows ACL; elsewhere mode 555). Returns the undo. */
function readOnlyFolder(d) {
  if (process.platform === 'win32') {
    const r = cp.spawnSync('icacls', [d, '/deny', `${process.env.USERNAME}:(W,AD,WD)`], { encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stdout + r.stderr);
    return () => cp.spawnSync('icacls', [d, '/remove:d', process.env.USERNAME], { encoding: 'utf8' });
  }
  fs.chmodSync(d, 0o555);
  return () => fs.chmodSync(d, 0o755);
}
const canWrite = (d) => { try { fs.writeFileSync(path.join(d, 'probe'), 'x'); fs.unlinkSync(path.join(d, 'probe')); return true; } catch { return false; } };

test('an idle WAL database: read from a temp copy, the Stash folder holds exactly what it held', async () => {
  const d = dir();
  const file = path.join(d, 'stash-go.sqlite');
  idleWal(file);
  const before = listing(d);
  const tempRoot = dir();
  const src = await source.openSource(file, { tempRoot });
  assert.strictEqual(src.copied, true);
  assert.strictEqual((await readStash(src.db)).counts.scenes, 1);
  assert.deepStrictEqual(listing(d), before, 'nothing beside it while open');
  src.close();
  assert.deepStrictEqual(listing(d), before, 'nothing beside it after close');
  assert.deepStrictEqual(fs.readdirSync(tempRoot), [], 'the copy is gone');
});

test('an idle rollback-journal database is read where it is, with no side files', async () => {
  const d = dir();
  const file = path.join(d, 'stash-go.sqlite');
  smallLibrary(file).close();
  assert.strictEqual(source.journalMode(file), 'rollback');
  const before = listing(d);
  const src = await source.openSource(file, { tempRoot: dir() });
  assert.strictEqual(src.copied, false);
  assert.strictEqual((await readStash(src.db)).counts.scenes, 1);
  src.close();
  assert.deepStrictEqual(listing(d), before);
});

test('a live database (Stash running, its -wal and -shm there): read in place, the folder is unchanged', async () => {
  const d = dir();
  const file = path.join(d, 'stash-go.sqlite');
  idleWal(file);
  const stash = new Database(file);   // "Stash", still running, with a write not yet checkpointed
  stash.pragma('wal_autocheckpoint = 0');
  stash.prepare("INSERT INTO tags (name, created_at, updated_at) VALUES ('Live', 'x', 'x')").run();
  try {
    assert.ok(fs.existsSync(file + '-wal') && fs.existsSync(file + '-shm'));
    const before = listing(d);
    const src = await source.openSource(file, { tempRoot: dir() });
    assert.strictEqual(src.copied, false);
    const st = await readStash(src.db);
    assert.ok([...st.tags.values()].some((t) => t.name === 'Live'), 'what is only in the -wal is read too');
    src.close();
    assert.deepStrictEqual(listing(d), before);
  } finally {
    stash.close();
  }
});

test('an idle WAL database in a folder Vault cannot write to opens; names with # % & = spaces and accents', async () => {
  const d = path.join(dir(), 'Stash #1 100% & more é');
  fs.mkdirSync(d);
  const file = path.join(d, 'stash go #2 %41 & = é.sqlite');
  idleWal(file);
  const before = listing(d);
  const undo = readOnlyFolder(d);
  try {
    if (canWrite(d)) return;   // running as an admin or root: the folder cannot be made read-only here
    const src = await source.openSource(file, { tempRoot: dir() });
    assert.strictEqual((await readStash(src.db)).counts.scenes, 1);
    src.close();
  } finally {
    undo();
  }
  assert.deepStrictEqual(listing(d), before);
});

test('a -wal beside it in a folder Vault cannot write to: the message says what to do, and mentions Stash running', async () => {
  const d = dir();
  const file = path.join(d, 'stash-go.sqlite');
  idleWal(file);
  fs.writeFileSync(file + '-wal', '');   // Stash running (or stopped without cleaning up), no -shm yet
  const undo = readOnlyFolder(d);
  try {
    if (canWrite(d)) return;
    let err = null;
    try { (await source.openSource(file, { tempRoot: dir() })).close(); } catch (e) { err = e; }
    assert.ok(err, 'SQLite cannot make the -shm here, so the open fails');
    {
      assert.strictEqual(err.code, 'STASH_CANNOT_OPEN');
      assert.strictEqual(err.message, source.MESSAGES.STASH_CANNOT_OPEN_RUNNING);
      assert.match(err.message, /Download backup/);
      assert.match(err.message, /If Stash is running, close it\. If it is not, open Stash once and close it normally/, 'true whether Stash runs or left the -wal behind');
    }
  } finally {
    undo();
  }
  assert.ok(!/close Stash|Stash may be running/.test(source.MESSAGES.STASH_CANNOT_OPEN), 'without a -wal, Stash running is not suggested');
  assert.ok(!/[–—]/.test(Object.values(source.MESSAGES).join(' ')), 'no dashes in the messages');
});

test('Stash starting while the copy is made: the copy is dropped and the database is read where it is', async () => {
  const d = dir();
  const file = path.join(d, 'stash-go.sqlite');
  idleWal(file);
  const tempRoot = dir();
  source._setForTest({
    copyFile: async (from, to) => {
      await fs.promises.copyFile(from, to);
      const stash = new Database(file);   // Stash starts and writes
      stash.prepare("INSERT INTO tags (name, created_at, updated_at) VALUES ('Started', 'x', 'x')").run();
      stash.close();
    },
  });
  try {
    const src = await source.openSource(file, { tempRoot });
    assert.strictEqual(src.copied, false);
    assert.ok([...(await readStash(src.db)).tags.values()].some((t) => t.name === 'Started'), 'what Stash wrote is read');
    src.close();
    assert.deepStrictEqual(fs.readdirSync(tempRoot), [], 'the dropped copy is gone');
  } finally {
    source._resetForTest();
  }
});

test('no room for the copy: a plain message, nothing left behind', async () => {
  const d = dir();
  const file = path.join(d, 'stash-go.sqlite');
  idleWal(file);
  const tempRoot = dir();
  source._setForTest({ freeBytes: () => 1000 });
  try {
    await assert.rejects(source.openSource(file, { tempRoot }), { code: 'STASH_NO_ROOM', message: source.MESSAGES.STASH_NO_ROOM });
  } finally {
    source._resetForTest();
  }
  assert.deepStrictEqual(fs.readdirSync(tempRoot), []);
});
