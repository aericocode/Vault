/**
 * Where a Stash library comes from, and reading it without changing it.
 *
 *   findStash({ home })  Stash on this computer: <home>/.stash/config.yml
 *                        (Stash's own default place) and the database its
 *                        `database` key names (default stash-go.sqlite next
 *                        to the config).
 *   openSource(file)     a Stash database (.sqlite) or a Stash backup zip.
 *                        A database is opened READ ONLY with plain
 *                        better-sqlite3 (no cipher key; Stash's database is
 *                        plain SQLite in WAL mode, readable while Stash
 *                        runs). A backup has its database entry written to
 *                        a fresh temp folder (lib/stash/zip.js decides what
 *                        may come out of it) and that copy is opened; the
 *                        folder goes on close().
 *
 * Never writing beside the user's Stash database. SQLite makes "-wal" and
 * "-shm" side files to read a WAL database, and needs the folder to be
 * writable for that. So:
 *   - no "-wal" beside it (Stash is not running; it removes it on a clean
 *     exit) and the file is in WAL mode: it is copied into a fresh temp
 *     folder and the copy is read. The copy is checked: if a "-wal" appears
 *     or the file's size or time changes while it is copied (Stash started),
 *     the copy is dropped and the database is read where it is instead.
 *     (SQLite's immutable=1 would do this without a copy, but this build
 *     of better-sqlite3 does not take URI file names.)
 *   - no "-wal" and a rollback journal database: read where it is; a
 *     read-only open of such a file makes no side files.
 *   - a "-wal" is there (Stash running, or it stopped without cleaning up):
 *     read where it is, read-only. SQLite then uses the side files Stash
 *     made (and needs the folder writable if the "-shm" is missing).
 *     If that open fails the message says what to do instead.
 *
 * Versions (schema_migrations.version): 67 and up are read (67 is Stash
 * 0.27.0, September 2024), columns are probed (PRAGMA table_info) so newer
 * Stash versions that only add columns read too; below 67 the user is asked
 * to update Stash and open the library in it once so Stash updates it. A "dirty" migration (Stash stopped mid-update) is refused the same
 * way.
 *
 * Pictures (`*_blob` columns hold an md5): in the database's blobs table
 * (Stash storage DATABASE), or on disk at <blobs_path>/<ab>/<cd>/<md5>
 * (FILESYSTEM), or inside the backup zip. blobs.read(md5) tries them all.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const zip = require('./zip');

// 67 = Stash 0.27.0. test/stash-versions.test.js imports every released shape
// from here up; the message below names the release, keep the two in step.
const MIN_SCHEMA = 67;
const KNOWN_SCHEMA = 88;
const MAX_CONFIG_BYTES = 1024 * 1024;
const MAX_BLOB_BYTES = 50 * 1024 * 1024;
const REQUIRED_TABLES = ['scenes', 'files', 'folders', 'scenes_files', 'schema_migrations'];

function stashErr(code, message, extra = {}) {
  return Object.assign(new Error(message), { code }, extra);
}

const MESSAGES = {
  STASH_NOT_FOUND: 'That file could not be found.',
  STASH_NOT_A_FILE: 'Choose a Stash database file (stash-go.sqlite) or a Stash backup zip.',
  STASH_NOT_STASH: 'This file is not a Stash library. Choose stash-go.sqlite or a Stash backup zip.',
  STASH_TOO_OLD: 'This Stash library was made by a Stash older than 0.27. Update Stash, open the library in it once so Stash can bring it up to date, then try again.',
  STASH_TOO_NEW: 'This Stash library comes from a newer Stash than this Vault can read. Check for a newer Vault, then try again.',
  STASH_DIRTY: 'Stash did not finish updating this library. Open Stash once so it can finish, then try again.',
  STASH_CANNOT_OPEN: 'Vault cannot read this Stash database where it is. In Stash, open Settings, then Tasks, and choose Download backup. Then choose that backup file here. Or copy the database to another folder and choose the copy.',
  // A "-wal" beside it that Vault cannot use here (no "-shm" and the folder cannot be written to):
  // true whether Stash is running or stopped and left it behind.
  STASH_CANNOT_OPEN_RUNNING: 'Vault cannot read this Stash database where it is, because the working file Stash keeps beside it (the one ending in -wal) is there. If Stash is running, close it. If it is not, open Stash once and close it normally, so it tidies up its files. Then try again. Or, in Stash, open Settings, then Tasks, and choose Download backup, then choose that backup file here.',
  // A "-journal" beside it: Stash stopped in the middle of saving. A copy of the database
  // file alone would be missing what it was saving, so a copy is never suggested.
  STASH_CANNOT_OPEN_JOURNAL: 'Vault cannot read this Stash database where it is, because Stash stopped in the middle of saving it (the file ending in -journal is beside it). Open Stash once so it can finish, close it normally, then try again. Or, in Stash, open Settings, then Tasks, and choose Download backup, then choose that backup file here.',
  STASH_NO_ROOM: 'There is not enough free disk space for Vault to read this Stash database. Vault needs room for a copy of it.',
};

/** Leave at least this much free on the temp folder's disk after a copy. */
const MIN_FREE_BYTES = 1024 * 1024 * 1024;

/* ── config.yml ───────────────────────────────────────────────────────── */

function unquote(v) {
  const s = v.trim();
  if (s.length >= 2 && s[0] === '"' && s[s.length - 1] === '"') {
    try { return JSON.parse(s); } catch { return s.slice(1, -1); }
  }
  if (s.length >= 2 && s[0] === "'" && s[s.length - 1] === "'") return s.slice(1, -1).replace(/''/g, "'");
  return s.replace(/\s+#.*$/, '');
}

/**
 * The few keys an import reads from Stash's config.yml: database,
 * blobs_path, blobs_storage and the library folders (stash: - path: ...).
 * Not a YAML parser: top-level `key: value` lines and the stash list.
 */
function parseConfig(text) {
  const out = { database: null, blobsPath: null, blobsStorage: null, libraryPaths: [] };
  let inStash = false;
  for (const raw of String(text).split(/\r?\n/)) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    const top = /^([A-Za-z_][A-Za-z0-9_]*):(.*)$/.exec(raw);
    if (top) {
      inStash = top[1] === 'stash';
      const v = unquote(top[2]);
      if (top[1] === 'database' && v) out.database = v;
      else if (top[1] === 'blobs_path' && v) out.blobsPath = v;
      else if (top[1] === 'blobs_storage' && v) out.blobsStorage = v.toUpperCase();
      continue;
    }
    if (inStash) {
      const m = /^\s*(?:-\s+)?path:(.*)$/.exec(raw);
      if (m) { const v = unquote(m[1]); if (v) out.libraryPaths.push(v); }
    }
  }
  return out;
}

function readConfig(configPath) {
  try {
    const st = fs.statSync(configPath);
    if (!st.isFile() || st.size > MAX_CONFIG_BYTES) return null;
    return parseConfig(fs.readFileSync(configPath, 'utf8'));
  } catch {
    return null;
  }
}

const { uncHost } = require('./paths');

/**
 * A blobs folder named by a config.yml that came WITH a picked database
 * (not the user's own <home>/.stash config): such a file may come from
 * someone else, and on Windows a \\server\share path makes Windows connect
 * to that server and offer the user's sign-in to it (NTLM) as soon as Vault
 * looks there. Used only when it is a local path, or on the same server as
 * the database the user chose. Device paths (\\.\, \\?\) are never used.
 */
function safeBesideBlobsPath(p, databasePath) {
  const host = uncHost(p);
  if (host == null) return p;
  if (host === '.' || host === '?') return null;
  return uncHost(databasePath) === host ? p : null;
}

/** A config path value, made absolute against the config's folder. */
function resolveFrom(dir, p) {
  if (!p) return null;
  return path.isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p) ? p : path.resolve(dir, p);
}

/**
 * Stash on this computer.
 * @param {{ home?: string }} opts the home folder (tests pass a fake one)
 * @returns {Array<{ configPath, databasePath, blobsPath, blobsStorage, libraryPaths, size, modified }>}
 *   the databases that exist (one, usually; empty when none)
 */
function findStash({ home = os.homedir() } = {}) {
  const out = [];
  const configPath = path.join(home, '.stash', 'config.yml');
  const cfg = readConfig(configPath);
  if (!cfg) return out;
  const dir = path.dirname(configPath);
  const databasePath = resolveFrom(dir, cfg.database) || path.join(dir, 'stash-go.sqlite');
  try {
    const st = fs.statSync(databasePath);
    if (!st.isFile()) return out;
    out.push({
      configPath, databasePath,
      blobsPath: resolveFrom(dir, cfg.blobsPath), blobsStorage: cfg.blobsStorage,
      libraryPaths: cfg.libraryPaths, size: st.size, modified: st.mtime.toISOString(),
    });
  } catch { /* no database there */ }
  return out;
}

/* ── opening ──────────────────────────────────────────────────────────── */

function kindOf(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const head = Buffer.alloc(16);
    const n = fs.readSync(fd, head, 0, 16, 0);
    if (n >= 16 && head.toString('latin1', 0, 16) === 'SQLite format 3\u0000') return 'database';
    if (n >= 4 && head[0] === 0x50 && head[1] === 0x4b && (head[2] === 3 || head[2] === 5) && (head[3] === 4 || head[3] === 6)) return 'backup';
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * A plain table of this name. Not a view, not a virtual table (FTS, R-tree,
 * geopoly ...) nor one's shadow table: Stash has none, and a hostile file
 * must not get SQLite's virtual table modules to read its bytes through our
 * queries. pragma_table_list with a name looks only at that one table (it
 * does not connect the file's other virtual tables).
 */
function hasTable(db, name) {
  return !!db.prepare("SELECT 1 FROM pragma_table_list(?) WHERE schema = 'main' AND type = 'table'").get(name);
}

/** -> { version, dirty, newer } or throws a plain-language error. */
function checkSchema(db) {
  for (const t of REQUIRED_TABLES) {
    if (!hasTable(db, t)) throw stashErr('STASH_NOT_STASH', MESSAGES.STASH_NOT_STASH);
  }
  const row = db.prepare('SELECT version, dirty FROM schema_migrations ORDER BY version DESC LIMIT 1').get();
  const version = row ? Number(row.version) : NaN;
  if (!Number.isFinite(version)) throw stashErr('STASH_NOT_STASH', MESSAGES.STASH_NOT_STASH);
  if (version < MIN_SCHEMA) throw stashErr('STASH_TOO_OLD', MESSAGES.STASH_TOO_OLD, { version });
  if (row.dirty && String(row.dirty) !== '0' && String(row.dirty).toLowerCase() !== 'false') {
    throw stashErr('STASH_DIRTY', MESSAGES.STASH_DIRTY, { version });
  }
  return { version, newer: version > KNOWN_SCHEMA };
}

/** A side file SQLite keeps beside a database ("-wal", "-shm", "-journal"). */
function sideFile(file, suffix) {
  try { return fs.statSync(file + suffix).isFile(); } catch { return false; }
}

/** 'wal' when the header says WAL mode (bytes 18 and 19 are 2), else 'rollback'. */
function journalMode(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const head = Buffer.alloc(20);
    fs.readSync(fd, head, 0, 20, 0);
    return head[18] === 2 || head[19] === 2 ? 'wal' : 'rollback';
  } catch {
    return 'rollback';
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function freeBytes(dir) {
  try {
    const st = fs.statfsSync(dir);
    return Number(st.bavail) * Number(st.bsize);
  } catch {
    return null;
  }
}

let hooks = {
  copyFile: (from, to) => fs.promises.copyFile(from, to, fs.constants.COPYFILE_EXCL),
  freeBytes,
};

/**
 * An idle WAL database, copied into a fresh temp folder.
 * @returns {Promise<{ tmp, dbPath } | null>} null when Stash touched the file
 *   while it was copied (the caller reads it where it is instead)
 */
async function idleCopy(file, st, tempRoot) {
  const free = hooks.freeBytes(tempRoot);
  if (free != null && st.size + MIN_FREE_BYTES > free) throw stashErr('STASH_NO_ROOM', MESSAGES.STASH_NO_ROOM);
  const tmp = makeTempDir(tempRoot);
  const dbPath = path.join(tmp, 'stash.sqlite');
  let ok = false;
  try {
    await hooks.copyFile(file, dbPath);
    let after = null;
    try { after = fs.statSync(file); } catch { /* gone: not trusted */ }
    ok = !!after && after.size === st.size && after.mtimeMs === st.mtimeMs
      && !sideFile(file, '-wal') && !sideFile(file, '-journal')
      && fs.statSync(dbPath).size === st.size;
    return ok ? { tmp, dbPath } : null;
  } finally {
    if (!ok) removeTemp(tmp);
  }
}

/**
 * @param {string} file
 * @param {{ inPlace?: boolean, running?: boolean }} how inPlace: the user's own
 *   file (not a copy); running: a "-wal" beside it (the message mentions Stash running)
 */
// Same native-module loading as lib/database.js: a packaged build keeps the
// SQLite addon in runtime/node_modules beside the exe, where a plain require
// cannot see it (inside the exe, require only knows Node's built-in modules).
let _Database = null;
function sqliteDriver() {
  if (_Database) return _Database;
  const { createRequire } = require('module');
  const { ROOT: appRoot, isSea } = require('../approot');
  const nativeRequire = isSea
    ? createRequire(path.join(appRoot, 'runtime', 'index.js'))
    : createRequire(__filename);
  _Database = nativeRequire('better-sqlite3');
  return _Database;
}

function openDb(file, { inPlace = false, running = false, journal = false } = {}) {
  const Database = sqliteDriver();
  let db;
  try {
    db = new Database(file, { readonly: true, fileMustExist: true });
    // The file is someone else's: SQLite's own advice for such files
    // (better-sqlite3 already sets DEFENSIVE and keeps load_extension off).
    // trusted_schema off: functions and virtual tables named in the file's
    // schema run only when SQLite marks them harmless. cell_size_check: a
    // damaged page is refused instead of read.
    db.pragma('trusted_schema = OFF');
    db.pragma('cell_size_check = ON');
    db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get();
  } catch (err) {
    try { if (db) db.close(); } catch { /* closed */ }
    if (err && /file is not a database|encrypted/i.test(err.message)) throw stashErr('STASH_NOT_STASH', MESSAGES.STASH_NOT_STASH);
    const message = inPlace && journal ? MESSAGES.STASH_CANNOT_OPEN_JOURNAL
      : inPlace && running ? MESSAGES.STASH_CANNOT_OPEN_RUNNING : MESSAGES.STASH_CANNOT_OPEN;
    throw stashErr('STASH_CANNOT_OPEN', message, { cause: err && err.message });
  }
  return db;
}

const MD5 = /^[0-9a-f]{32}$/;

/**
 * Pictures by md5, wherever this library keeps them.
 * @param {object} o { db, dirs: string[], zip: openZip() result | null }
 */
function blobReader({ db, dirs = [], zipFile = null }) {
  // The size is checked inside SQLite: a hostile row of up to a gigabyte never reaches memory here.
  const inDb = hasTable(db, 'blobs')
    ? db.prepare(`SELECT CASE WHEN length(blob) <= ${MAX_BLOB_BYTES} THEN blob END AS blob FROM blobs WHERE checksum = ?`)
    : null;
  let storage = 'none';
  try {
    if (inDb && db.prepare('SELECT 1 FROM blobs WHERE blob IS NOT NULL LIMIT 1').get()) storage = 'database';
    else if (zipFile && zipFile.blobs.size) storage = 'backup';
    else if (dirs.some((d) => { try { return fs.statSync(d).isDirectory(); } catch { return false; } })) storage = 'filesystem';
  } catch { /* none */ }
  return {
    storage,
    /** @returns {Promise<Buffer|null>} */
    async read(md5) {
      if (typeof md5 !== 'string' || !MD5.test(md5)) return null;
      if (inDb) {
        try {
          const r = inDb.get(md5);
          if (r && r.blob && typeof r.blob !== 'string' && r.blob.length && r.blob.length <= MAX_BLOB_BYTES) return Buffer.from(r.blob);
        } catch { /* fall through */ }
      }
      if (zipFile) {
        try {
          const b = await zip.readBlob(zipFile, md5, { maxBlobBytes: MAX_BLOB_BYTES });
          if (b && b.length) return b;
        } catch { /* fall through */ }
      }
      for (const dir of dirs) {
        const p = path.join(dir, md5.slice(0, 2), md5.slice(2, 4), md5);
        try {
          const st = await fs.promises.lstat(p);
          if (!st.isFile() || st.size === 0 || st.size > MAX_BLOB_BYTES) continue;
          return await fs.promises.readFile(p);
        } catch { /* next */ }
      }
      return null;
    },
  };
}

const TEMP_PREFIX = 'vault-stash-';
const STALE_TEMP_MS = 24 * 60 * 60 * 1000;
const OWNER_FILE = 'vault-owner.json';
// When this process started (ms), recorded with its pid: the pair names this
// process, not an earlier one that had the same pid.
const PROCESS_START = Math.round(Date.now() - process.uptime() * 1000);

/*
 * The temp folders an import makes (a backup's database, a copy of an idle
 * Stash database) hold a plain copy of someone's Stash data, so they must not
 * outlive the import. Each one gets an owner marker the moment it is made,
 * before any data lands in it: vault-owner.json { pid, start, host }.
 *
 *   - Closing the import, a lock, an error: the folder goes at once.
 *   - The process ends (process.exit, which Vault's own Ctrl+C / SIGTERM /
 *     SIGHUP / Exit Vault handling ends with): an exit hook closes what is
 *     open and removes the folders, best effort.
 *   - Killed outright, or the exit hook could not delete a file still open:
 *     the next Vault start, and every later open, removes a folder whose
 *     owner process is no longer running, whatever its age.
 *
 * A folder whose owner is still running is never removed, however old: that
 * may be another Vault importing right now. A reused pid only makes a dead
 * owner look alive (its folder is then kept, never the other way round). A
 * folder with no readable marker, or one made on another computer (a shared
 * temp folder), keeps the old rule: removed once it is a day old.
 */
function ownerOf(dir) {
  try {
    const o = JSON.parse(fs.readFileSync(path.join(dir, OWNER_FILE), 'utf8'));
    if (o && Number.isInteger(o.pid) && o.pid > 0 && Number.isFinite(o.start) && typeof o.host === 'string') return o;
  } catch { /* no marker, or not one */ }
  return null;
}

/** Is a process with this pid running (EPERM: it is, under another user)? */
function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { return !!err && err.code === 'EPERM'; }
}

const liveDirs = new Set();     // temp folders this process made and has not removed
const liveClosers = new Set();  // open sources (close() also removes their folder)
let exitHooked = false;

function removeTemp(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort; the sweep retries */ }
  if (!fs.existsSync(dir)) liveDirs.delete(dir);
}

function hookExit() {
  if (exitHooked) return;
  exitHooked = true;
  process.on('exit', () => {
    for (const close of [...liveClosers]) { try { close(); } catch { /* best effort */ } }
    for (const dir of [...liveDirs]) removeTemp(dir);
  });
}

/** A fresh temp folder for this import, with its owner marker written first. */
function makeTempDir(tempRoot) {
  sweepStaleTemp(tempRoot);
  const dir = fs.mkdtempSync(path.join(tempRoot, TEMP_PREFIX));
  hookExit();
  liveDirs.add(dir);
  try {
    fs.writeFileSync(path.join(dir, OWNER_FILE), JSON.stringify({ pid: process.pid, start: PROCESS_START, host: os.hostname() }));
  } catch (err) {
    removeTemp(dir);
    throw err;
  }
  return dir;
}

/**
 * Temp folders imports left behind: a marked folder whose owner process is
 * no longer running goes at once; a marked folder of a running process stays;
 * an unmarked one (or one from another computer) goes once it is a day old.
 */
function sweepStaleTemp(tempRoot, now = Date.now()) {
  let names = [];
  try { names = fs.readdirSync(tempRoot); } catch { return 0; }
  const host = os.hostname();
  let n = 0;
  for (const name of names) {
    if (!name.startsWith(TEMP_PREFIX)) continue;
    const p = path.join(tempRoot, name);
    try {
      const st = fs.lstatSync(p);
      if (!st.isDirectory()) continue;
      if (liveDirs.has(p)) continue;   // this process's own, in use
      const owner = ownerOf(p);
      if (owner && owner.host === host) {
        // Our own pid with another start time: an earlier process that had this pid, gone.
        if (owner.pid === process.pid) { if (owner.start === PROCESS_START) continue; } else if (pidAlive(owner.pid)) continue;
      } else if (now - st.mtimeMs < STALE_TEMP_MS) {
        continue;
      }
      fs.rmSync(p, { recursive: true, force: true });
      n++;
    } catch { /* in use or gone */ }
  }
  return n;
}

/**
 * Open a Stash library read-only.
 * @param {string} file a Stash database or a Stash backup zip
 * @param {{ tempRoot?: string, blobsPath?: string|null, zipLimits?: object }} opts
 *   blobsPath: from the config (findStash); otherwise a config.yml beside the
 *   database is read for it, and a `blobs` folder beside it is tried too
 * @returns {Promise<Source>} { kind, name, path, db, version, newer, blobs, libraryPaths, close() }
 */
async function openSource(file, { tempRoot = os.tmpdir(), blobsPath = null, zipLimits = {} } = {}) {
  let st;
  try { st = fs.statSync(file); } catch { throw stashErr('STASH_NOT_FOUND', MESSAGES.STASH_NOT_FOUND); }
  if (!st.isFile()) throw stashErr('STASH_NOT_A_FILE', MESSAGES.STASH_NOT_A_FILE);
  const kind = kindOf(file);
  if (!kind) throw stashErr('STASH_NOT_A_FILE', MESSAGES.STASH_NOT_A_FILE);

  let tmp = null;
  let zipFile = null;
  let db = null;
  const cleanup = () => {
    try { if (db) db.close(); } catch { /* closed */ }
    db = null;
    if (zipFile) zipFile.close();
    zipFile = null;
    if (tmp) removeTemp(tmp);
    tmp = null;
    liveClosers.delete(cleanup);
  };
  liveClosers.add(cleanup);
  try {
    let dbPath = file;
    const dirs = [];
    let libraryPaths = [];
    if (kind === 'backup') {
      zipFile = zip.openZip(file, zipLimits);
      if (!zipFile.database) throw stashErr('STASH_ZIP_NO_DATABASE', 'This zip file has no Stash database in it.');
      tmp = makeTempDir(tempRoot);
      dbPath = path.join(tmp, 'stash.sqlite');
      await zip.extractDatabase(zipFile, dbPath, zipLimits);
      if (kindOf(dbPath) !== 'database') throw stashErr('STASH_NOT_STASH', MESSAGES.STASH_NOT_STASH);
    } else {
      const dir = path.dirname(file);
      const cfg = readConfig(path.join(dir, 'config.yml'));
      if (blobsPath) dirs.push(blobsPath);
      if (cfg && cfg.blobsPath) dirs.push(safeBesideBlobsPath(resolveFrom(dir, cfg.blobsPath), file));
      dirs.push(path.join(dir, 'blobs'));
      if (cfg) libraryPaths = cfg.libraryPaths;
      // Idle (no -wal, no hot journal) and in WAL mode: read a copy, so
      // nothing is written beside the user's file and the folder may be read-only.
      if (!sideFile(file, '-wal') && !sideFile(file, '-journal') && journalMode(file) === 'wal') {
        const copy = await idleCopy(file, st, tempRoot);
        if (copy) { tmp = copy.tmp; dbPath = copy.dbPath; }
      }
    }
    const inPlace = dbPath === file;
    db = openDb(dbPath, { inPlace, running: inPlace && sideFile(file, '-wal'), journal: inPlace && sideFile(file, '-journal') });
    const { version, newer } = checkSchema(db);
    const blobs = blobReader({ db, dirs: [...new Set(dirs.filter(Boolean))], zipFile });
    const src = {
      kind, name: path.basename(file), path: file, size: st.size,
      copied: kind === 'database' && dbPath !== file,
      db, version, newer, blobs, libraryPaths,
      closed: false,
      close() { if (src.closed) return; src.closed = true; cleanup(); },
    };
    return src;
  } catch (err) {
    cleanup();
    throw err;
  }
}

module.exports = {
  MIN_SCHEMA, KNOWN_SCHEMA, MESSAGES,
  findStash, parseConfig, openSource, checkSchema, hasTable, kindOf, stashErr,
  safeBesideBlobsPath, sweepStaleTemp, MAX_BLOB_BYTES, journalMode, OWNER_FILE, PROCESS_START,
  _setForTest(o = {}) { hooks = { ...hooks, ...o }; },
  _resetForTest() { hooks = { copyFile: (from, to) => fs.promises.copyFile(from, to, fs.constants.COPYFILE_EXCL), freeBytes }; },
};
