/**
 * A small, careful reader for Stash backup zips ("Download backup" in Stash:
 * the database at the zip root, pictures under blobs/ab/cd/<md5>).
 *
 * Only what an import needs, and nothing a hostile zip can steer:
 *   - the central directory is read from the end of the file (zip64 too:
 *     a big library has more than 65,535 pictures), with every offset and
 *     size checked against the file's real size before it is used;
 *   - the entry count is checked before the directory is read (maxEntries);
 *   - entry names are never used as paths. The database entry is written to
 *     a path the caller names; a picture is found by its md5 alone, and only
 *     when the entry's name is exactly blobs/<ab>/<cd>/<md5> with ab and cd
 *     the md5's own first characters. Anything else (.., absolute paths,
 *     backslashes, other folders) is ignored;
 *   - two database entries at the root: refused (which one would it be?);
 *   - stored or deflated entries only, not encrypted; the written bytes may
 *     not pass the size the directory declares (nor the caller's cap), and
 *     the CRC must agree.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const SIG_EOCD = 0x06054b50;
const SIG_EOCD64 = 0x06064b50;
const SIG_LOC64 = 0x07064b50;
const SIG_CEN = 0x02014b50;
const SIG_LOC = 0x04034b50;

const DEFAULTS = {
  maxEntries: 1000000,
  maxCentralBytes: 256 * 1024 * 1024,
  maxDbBytes: 64 * 1024 * 1024 * 1024,
  maxBlobBytes: 50 * 1024 * 1024,
  minFreeBytes: 1024 * 1024 * 1024,   // left free on the temp folder's disk after the database is written
  freeBytes: null,                    // tests: (dir) -> bytes
};

/** Root entries that can be the database: stash-go.sqlite, stash-go.sqlite.20261208_105800, x.db ... */
const DB_NAME = /^[A-Za-z0-9 ._()-]+\.(?:sqlite3?|db)(?:\.\d{8}_\d{6})?$/i;
const BLOB_NAME = /^blobs\/([0-9a-f]{2})\/([0-9a-f]{2})\/([0-9a-f]{32})$/;

function zipErr(code, message) {
  return Object.assign(new Error(message), { code });
}
const DAMAGED = () => zipErr('STASH_ZIP_DAMAGED', 'This backup file is damaged or is not a Stash backup.');

function readAt(fd, pos, len) {
  const buf = Buffer.alloc(len);
  let got = 0;
  while (got < len) {
    const n = fs.readSync(fd, buf, got, len - got, pos + got);
    if (n === 0) break;
    got += n;
  }
  if (got !== len) throw DAMAGED();
  return buf;
}

const u64 = (buf, off) => {
  const v = buf.readBigUInt64LE(off);
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw DAMAGED();
  return Number(v);
};

/** -> { total, cdOffset, cdSize } from the end of the file. */
function readEnd(fd, size) {
  if (size < 22) throw DAMAGED();
  const tailLen = Math.min(size, 22 + 65535);
  const tail = readAt(fd, size - tailLen, tailLen);
  let at = -1;
  for (let i = tailLen - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === SIG_EOCD) { at = i; break; }
  }
  if (at < 0) throw DAMAGED();
  let total = tail.readUInt16LE(at + 10);
  let cdSize = tail.readUInt32LE(at + 12);
  let cdOffset = tail.readUInt32LE(at + 16);
  const eocdPos = size - tailLen + at;
  if (total === 0xFFFF || cdSize === 0xFFFFFFFF || cdOffset === 0xFFFFFFFF) {
    if (eocdPos < 20) throw DAMAGED();
    const loc = readAt(fd, eocdPos - 20, 20);
    if (loc.readUInt32LE(0) !== SIG_LOC64) throw DAMAGED();
    const pos64 = u64(loc, 8);
    if (pos64 + 56 > size) throw DAMAGED();
    const e64 = readAt(fd, pos64, 56);
    if (e64.readUInt32LE(0) !== SIG_EOCD64) throw DAMAGED();
    total = u64(e64, 32);
    cdSize = u64(e64, 40);
    cdOffset = u64(e64, 48);
  }
  if (cdOffset + cdSize > size) throw DAMAGED();
  return { total, cdOffset, cdSize };
}

/**
 * Open a zip and list the entries an import may use.
 * @returns {{ fd, size, database: entry|null, blobs: Map<md5, entry>, entries: number, close() }}
 * entry: { name, method, flags, crc, csize, usize, localOffset }
 */
function openZip(file, limits = {}) {
  const lim = { ...DEFAULTS, ...limits };
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const { total, cdOffset, cdSize } = readEnd(fd, size);
    if (total > lim.maxEntries) {
      throw zipErr('STASH_ZIP_TOO_MANY', 'This backup holds more files than Vault will read.');
    }
    if (cdSize > lim.maxCentralBytes) throw zipErr('STASH_ZIP_TOO_MANY', 'This backup holds more files than Vault will read.');
    const cd = readAt(fd, cdOffset, cdSize);
    const dbs = [];
    const blobs = new Map();
    let p = 0;
    for (let i = 0; i < total; i++) {
      if (p + 46 > cd.length || cd.readUInt32LE(p) !== SIG_CEN) throw DAMAGED();
      const flags = cd.readUInt16LE(p + 8);
      const method = cd.readUInt16LE(p + 10);
      const crc = cd.readUInt32LE(p + 16);
      let csize = cd.readUInt32LE(p + 20);
      let usize = cd.readUInt32LE(p + 24);
      const nameLen = cd.readUInt16LE(p + 28);
      const extraLen = cd.readUInt16LE(p + 30);
      const commentLen = cd.readUInt16LE(p + 32);
      let localOffset = cd.readUInt32LE(p + 42);
      const end = p + 46 + nameLen + extraLen + commentLen;
      if (end > cd.length) throw DAMAGED();
      const name = cd.toString((flags & 0x800) ? 'utf8' : 'latin1', p + 46, p + 46 + nameLen);
      // zip64 sizes and offset, in this order, only for the fields that overflowed.
      let x = p + 46 + nameLen;
      const xEnd = x + extraLen;
      while (x + 4 <= xEnd) {
        const id = cd.readUInt16LE(x);
        const len = cd.readUInt16LE(x + 2);
        if (x + 4 + len > xEnd) break;
        if (id === 0x0001) {
          let q = x + 4;
          const take = () => { if (q + 8 > x + 4 + len) throw DAMAGED(); const v = u64(cd, q); q += 8; return v; };
          if (usize === 0xFFFFFFFF) usize = take();
          if (csize === 0xFFFFFFFF) csize = take();
          if (localOffset === 0xFFFFFFFF) localOffset = take();
        }
        x += 4 + len;
      }
      p = end;
      const entry = { name, method, flags, crc, csize, usize, localOffset };
      if (DB_NAME.test(name) && !name.includes('..')) { dbs.push(entry); continue; }
      const m = BLOB_NAME.exec(name);
      if (m && m[3].startsWith(m[1] + m[2]) && !blobs.has(m[3])) blobs.set(m[3], entry);
    }
    if (dbs.length > 1) {
      throw zipErr('STASH_ZIP_TWO_DATABASES', 'This backup holds more than one database. Choose the Stash database itself instead.');
    }
    return {
      fd, size, entries: total, database: dbs[0] || null, blobs,
      close() { try { fs.closeSync(fd); } catch { /* closed */ } },
    };
  } catch (err) {
    try { fs.closeSync(fd); } catch { /* closed */ }
    throw err;
  }
}

/** Where an entry's bytes start, checked against the file. */
function dataStart(zip, entry) {
  if (entry.flags & 0x1) throw zipErr('STASH_ZIP_DAMAGED', 'This backup is password protected. Make one without a password in Stash.');
  if (entry.method !== 0 && entry.method !== 8) throw DAMAGED();
  if (entry.localOffset + 30 > zip.size) throw DAMAGED();
  const loc = readAt(zip.fd, entry.localOffset, 30);
  if (loc.readUInt32LE(0) !== SIG_LOC) throw DAMAGED();
  const start = entry.localOffset + 30 + loc.readUInt16LE(26) + loc.readUInt16LE(28);
  if (start + entry.csize > zip.size) throw DAMAGED();
  return start;
}

/**
 * Stream one entry's bytes to `onChunk`, at most min(entry.usize, cap)
 * bytes, then check size and CRC.
 */
function streamEntry(zip, entry, cap, onChunk) {
  if (entry.usize > cap) return Promise.reject(zipErr('STASH_ZIP_TOO_BIG', 'A file inside this backup is too big.'));
  const start = dataStart(zip, entry);
  return new Promise((resolve, reject) => {
    const src = fs.createReadStream(null, { fd: zip.fd, autoClose: false, start, end: entry.csize ? start + entry.csize - 1 : start, highWaterMark: 1 << 20 });
    const stream = entry.method === 8 ? src.pipe(zlib.createInflateRaw()) : src;
    let got = 0;
    let crc = 0;
    let done = false;
    const fail = (err) => {
      if (done) return;
      done = true;
      src.destroy();
      if (stream !== src) stream.destroy();
      reject(err && err.code && String(err.code).startsWith('STASH_') ? err : DAMAGED());
    };
    if (entry.csize === 0) {
      // Nothing to read (an empty entry); the stream above would read one byte.
      src.destroy();
      if (entry.usize !== 0) return reject(DAMAGED());
      return resolve(0);
    }
    stream.on('data', (chunk) => {
      if (done) return;
      got += chunk.length;
      if (got > entry.usize || got > cap) return fail(zipErr('STASH_ZIP_TOO_BIG', 'A file inside this backup is bigger than it says.'));
      crc = zlib.crc32(chunk, crc);
      try { onChunk(chunk); } catch (err) { fail(err); }
    });
    stream.on('error', fail);
    src.on('error', fail);
    stream.on('end', () => {
      if (done) return;
      done = true;
      if (got !== entry.usize || (crc >>> 0) !== (entry.crc >>> 0)) return reject(DAMAGED());
      resolve(got);
    });
  });
}

/** Free bytes on the disk holding `dir`, or null when the system cannot say. */
function freeBytes(dir) {
  try {
    const s = fs.statfsSync(dir);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return null;
  }
}

/**
 * The database entry, written to `dest` (a path the caller made).
 * Its declared size must leave room on that disk (minFreeBytes to spare):
 * a small zip can declare and inflate to tens of gigabytes (a deflate bomb),
 * and filling the temp folder's disk would stop Vault's own library writes
 * and everything else on it. The size it declares is also all it may write
 * (streamEntry), so the check holds.
 */
async function extractDatabase(zip, dest, limits = {}) {
  const lim = { ...DEFAULTS, ...limits };
  if (!zip.database) throw zipErr('STASH_ZIP_NO_DATABASE', 'This zip file has no Stash database in it.');
  if (zip.database.usize > lim.maxDbBytes) throw zipErr('STASH_ZIP_TOO_BIG', 'A file inside this backup is too big.');
  const free = (lim.freeBytes || freeBytes)(path.dirname(dest));
  if (free != null && zip.database.usize + lim.minFreeBytes > free) {
    throw zipErr('STASH_ZIP_NO_ROOM', 'There is not enough free disk space to open this backup. Vault needs room for the Stash database inside it.');
  }
  const fd = fs.openSync(dest, 'wx');
  try {
    await streamEntry(zip, zip.database, lim.maxDbBytes, (chunk) => {
      let off = 0;
      while (off < chunk.length) off += fs.writeSync(fd, chunk, off, chunk.length - off);
    });
  } finally {
    fs.closeSync(fd);
  }
}

/** One picture's bytes, or null when the backup has none by that md5. */
async function readBlob(zip, md5, limits = {}) {
  const lim = { ...DEFAULTS, ...limits };
  const entry = zip.blobs.get(md5);
  if (!entry) return null;
  const parts = [];
  await streamEntry(zip, entry, lim.maxBlobBytes, (chunk) => parts.push(chunk));
  return Buffer.concat(parts);
}

module.exports = { openZip, extractDatabase, readBlob, DEFAULTS, DB_NAME, BLOB_NAME };
