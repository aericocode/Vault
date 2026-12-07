/**
 * Face model downloads (FACES_BUILD_SPEC section 7, POST /api/faces/models/download).
 *
 * Takes registry entries [{ key, url, sha256, size, dest }] and fetches the
 * ones whose dest is missing. Every byte goes through lib/net.js (purpose
 * 'model'), so VAULT_OFFLINE / SUB_ALLOW_DOWNLOADS=0 block it there as well as
 * in preflight(). Each key needs its own consent (lib/model-consent.js);
 * without it nothing is fetched and the error is CONSENT_NEEDED with .keys.
 *
 * Files are written to "<dest>.part-<pid>-<rand>", sha256-checked (required:
 * an entry without a hash is refused), then renamed into place. A failed or
 * aborted download leaves nothing behind.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('../../config');
const { netFetch, isLoopback } = require('../net');

function _err(code, message, extra = {}) {
  return Object.assign(new Error(message), { code }, extra);
}

/*
 * Is an entry's file usable? 'ok', or why not: 'absent', 'size' (truncated or
 * padded) or 'corrupt' (right size, wrong sha256: bit flips would otherwise
 * load fine and save garbage embeddings). The sha256 is checked once per
 * process per (path, size, mtime, inode) and cached, so status polling stays
 * cheap. mtime alone is not enough to tell a replaced file: two writes in one
 * clock tick (ext4's coarse timestamps, FAT's 2 s) share it. So the key has
 * the inode too (a rename-replace makes a new one), and a download records
 * its own verified file, whatever the clock says.
 *
 * The check itself never runs inside fileState(): hashing the three model
 * files (about 215 MB) held the server for 3.5 s on a slow drive, right after
 * an unlock. fileState() answers 'unchecked' for a file of the right size
 * whose hash this process has not checked yet, and verifyEntries() checks
 * it off the main thread (async reads, one 1 MB piece per turn). 'unchecked'
 * is never 'ok': nothing may load a file, or call it ready, before its hash
 * passed in this process.
 */
const _verified = new Map();   // "path|size|mtimeMs|ino" -> boolean (sha matched)
const _checking = new Map();   // same key -> Promise<void> while its hash is being checked
const _verifyKey = (file, st) => `${file}|${st.size}|${st.mtimeMs}|${st.ino}`;
const HASH_CHUNK = 1 << 20;

async function sha256FileAsync(file) {
  const hash = crypto.createHash('sha256');
  const fh = await fs.promises.open(file, 'r');
  try {
    const buf = Buffer.alloc(HASH_CHUNK);
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, null);
      if (bytesRead <= 0) break;
      hash.update(buf.subarray(0, bytesRead));
    }
  } finally { await fh.close(); }
  return hash.digest('hex');
}

const _hasHash = (e) => /^[0-9a-f]{64}$/i.test(String(e.sha256 || ''));

function fileState(e) {
  let st;
  try { st = fs.statSync(e.dest); } catch { return 'absent'; }
  if (!st.isFile()) return 'absent';
  if (e.size && st.size !== Number(e.size)) return 'size';
  if (!_hasHash(e)) return 'ok';
  const key = _verifyKey(e.dest, st);
  if (!_verified.has(key)) return 'unchecked';
  return _verified.get(key) ? 'ok' : 'corrupt';
}

/** Check the hash of one entry's file now (off the main thread); resolves with its fileState(). */
async function verifyEntry(e) {
  let st;
  try { st = await fs.promises.stat(e.dest); } catch { return fileState(e); }
  if (!st.isFile() || (e.size && st.size !== Number(e.size)) || !_hasHash(e)) return fileState(e);
  const key = _verifyKey(e.dest, st);
  if (!_verified.has(key)) {
    let p = _checking.get(key);
    if (!p) {
      p = sha256FileAsync(e.dest)
        .then((got) => got === String(e.sha256).toLowerCase(), () => false)
        .then((ok) => { _verified.set(key, ok); })
        .finally(() => { _checking.delete(key); });
      _checking.set(key, p);
    }
    await p;
  }
  return fileState(e);
}

/**
 * Check every entry's file that is not checked yet, one after another (a
 * slow drive reads one file at a time best). Resolves when none is
 * 'unchecked' any more (a file replaced meanwhile is checked too).
 */
async function verifyEntries(entries) {
  for (let round = 0; round < 3; round++) {
    const todo = (entries || []).filter(e => fileState(e) === 'unchecked');
    if (!todo.length) return;
    for (const e of todo) await verifyEntry(e);
  }
}

const missingOf = (entries) => entries.filter(e => fileState(e) !== 'ok');

/**
 * Throws the error a download would hit before any byte moves: DOWNLOADS_OFF,
 * CONSENT_NEEDED (with .keys), NET_OFF, or BAD_ENTRY. Returns the entries
 * still to fetch.
 */
function preflight(entries, { consent = require('../model-consent') } = {}) {
  const todo = missingOf(entries);
  if (!todo.length) return todo;
  if (config.net?.offline && todo.some(e => !isLoopback(e.url))) {
    throw _err('NET_OFF', 'Network is off (VAULT_OFFLINE=1), so the models cannot be downloaded.');
  }
  if (consent.ENV_ALLOWS === false || config.subtitles?.allowModelDownload === false) {
    throw _err('DOWNLOADS_OFF', 'Model downloads are turned off on this computer (SUB_ALLOW_DOWNLOADS=0 or VAULT_OFFLINE=1).');
  }
  const keys = [...new Set(todo.map(e => e.key))].filter(k => !consent.isAllowed(k));
  if (keys.length) throw _err('CONSENT_NEEDED', 'Downloading these models needs your permission first.', { keys });
  for (const e of todo) {
    if (!e.url || !e.dest || !/^[0-9a-f]{64}$/i.test(String(e.sha256 || ''))) {
      throw _err('BAD_ENTRY', `model entry ${e.key} needs url, dest and a sha256`);
    }
  }
  return todo;
}

/**
 * Download every missing entry, one after another.
 * @param {object} opts
 * @param {(p:{received:number,total:number,key:string})=>void} [opts.onProgress]
 * @param {AbortSignal} [opts.signal]
 * @param {object} [opts.consent]   lib/model-consent.js (injectable)
 * @param {Function} [opts.fetchImpl] netFetch (injectable for tests)
 * @returns {Promise<{downloaded:string[]}>}
 */
async function downloadModels(entries, { onProgress, signal, consent, fetchImpl = netFetch } = {}) {
  await verifyEntries(entries);   // a file not checked yet is not "missing": check it first
  const todo = preflight(entries, consent ? { consent } : {});
  const total = todo.reduce((s, e) => s + (Number(e.size) || 0), 0);
  let received = 0;
  const downloaded = [];
  for (const e of todo) {
    if (signal?.aborted) throw _err('ABORTED', 'download cancelled');
    await fetchOne(e, {
      signal, fetchImpl,
      onBytes: (n) => { received += n; onProgress?.({ received, total, key: e.key }); },
    });
    downloaded.push(e.key);
  }
  return { downloaded };
}

async function fetchOne(e, { signal, fetchImpl, onBytes }) {
  const res = await fetchImpl(e.url, { purpose: 'model', signal });
  if (!res.ok || !res.body) throw _err('DOWNLOAD_FAILED', `download of ${e.key} failed (HTTP ${res.status})`);
  fs.mkdirSync(path.dirname(e.dest), { recursive: true });
  const tmp = `${e.dest}.part-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const hash = crypto.createHash('sha256');
  let n = 0;
  const fd = fs.openSync(tmp, 'w');
  try {
    for await (const chunk of res.body) {
      if (signal?.aborted) throw _err('ABORTED', 'download cancelled');
      const buf = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      hash.update(buf);
      fs.writeSync(fd, buf);
      n += buf.length;
      onBytes(buf.length);
    }
    fs.closeSync(fd);
    if (e.size && n !== Number(e.size)) {
      throw _err('SIZE_MISMATCH', `download of ${e.key} has the wrong size (${n} bytes, expected ${e.size})`);
    }
    const got = hash.digest('hex');
    if (got !== String(e.sha256).toLowerCase()) {
      throw _err('CHECKSUM_MISMATCH', `download of ${e.key} failed its checksum`);
    }
    // Replaces a corrupt or truncated copy in place. Windows can refuse the
    // overwrite (EPERM/EEXIST/EACCES); then delete the bad file and retry.
    try { fs.renameSync(tmp, e.dest); } catch (err) {
      if (!['EPERM', 'EEXIST', 'EACCES'].includes(err.code)) throw err;
      fs.rmSync(e.dest, { force: true });
      fs.renameSync(tmp, e.dest);
    }
    // Just hashed: the file in place is the good one, whatever was cached.
    try { _verified.set(_verifyKey(e.dest, fs.statSync(e.dest)), true); } catch { /* checked on next status */ }
  } catch (err) {
    try { fs.closeSync(fd); } catch { /* already closed */ }
    try { fs.unlinkSync(tmp); } catch { /* never written */ }
    throw err;
  }
}

/**
 * A model store over registry entries: ready when every dest exists with its
 * registered size and sha256 (hash cached, see fileState). Computed on every
 * call, so a finished download flips it to ready without a restart.
 * status() -> { ready, missing: [keys], reasons: { key: 'absent'|'size'|'corrupt'|'unchecked' }, paths: { key: dest }, allPaths: { key: dest } }
 * 'unchecked': the right size, its hash not checked in this process yet (not
 * ready); verify() checks those off the main thread.
 * paths holds only the files whose hash matched in this process: it is what
 * an engine is given, so a corrupt or unchecked file never reaches one (not
 * even as an extra keeper beside a good active one). allPaths holds every
 * entry's place, checked or not, for what only names files.
 */
function createFileModelStore(entriesFn) {
  return {
    entries: () => entriesFn(),
    /** Check the hashes this process has not checked yet; resolves when done. */
    verify: () => verifyEntries(entriesFn()),
    status() {
      const entries = entriesFn();
      const reasons = {};
      const paths = {};
      const allPaths = {};
      for (const e of entries) {
        allPaths[e.key] = e.dest;
        const state = fileState(e);
        if (state === 'ok') paths[e.key] = e.dest;
        else if (!reasons[e.key]) reasons[e.key] = state;
      }
      const missing = Object.keys(reasons);
      return { ready: entries.length > 0 && missing.length === 0, missing, reasons, paths, allPaths };
    },
  };
}

module.exports = { preflight, downloadModels, createFileModelStore, missingOf, fileState, verifyEntry, verifyEntries };
