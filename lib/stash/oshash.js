/**
 * The "oshash" fingerprint exactly as Stash computes it (pkg/hash/oshash):
 * the file size plus the sum, mod 2^64, of the little-endian 64-bit words of
 * the first and the last chunk, as 16 hex characters.
 *
 * The chunk is 64 KiB. A file under 64 KiB uses a chunk of its size rounded
 * DOWN to a multiple of 8, and the tail chunk is the LAST that many bytes
 * (so for a 20-byte file: bytes 0..15 and bytes 4..19). Stash refuses files
 * of 8 bytes or less; so does this (null).
 */

'use strict';

const fs = require('fs');

const CHUNK = 64 * 1024;
const MASK = (1n << 64n) - 1n;

function sumWords(buf, sum) {
  for (let i = 0; i + 8 <= buf.length; i += 8) sum = (sum + buf.readBigUInt64LE(i)) & MASK;
  return sum;
}

/** The hash of bytes already in memory (tests, and the file reader below). */
function oshashOf(size, head, tail) {
  let sum = BigInt(size) & MASK;
  sum = sumWords(head, sum);
  sum = sumWords(tail, sum);
  return sum.toString(16).padStart(16, '0');
}

/** Chunk length for a file of `size` bytes, or 0 when Stash would refuse it. */
function chunkFor(size) {
  if (!Number.isFinite(size) || size <= 8) return 0;
  return size < CHUNK ? Math.floor(size / 8) * 8 : CHUNK;
}

async function readFully(fh, buf, pos) {
  let got = 0;
  while (got < buf.length) {
    const { bytesRead } = await fh.read(buf, got, buf.length - got, pos + got);
    if (!bytesRead) break;
    got += bytesRead;
  }
  return got === buf.length;
}

/**
 * @param {string} file
 * @returns {Promise<string|null>} 16 hex chars, or null (too small, unreadable,
 *   or the size changed while it was read)
 */
async function oshashFile(file) {
  let fh;
  try {
    fh = await fs.promises.open(file, 'r');
    const { size } = await fh.stat();
    const n = chunkFor(size);
    if (!n) return null;
    const head = Buffer.alloc(n);
    const tail = Buffer.alloc(n);
    if (!(await readFully(fh, head, 0))) return null;
    if (!(await readFully(fh, tail, size - n))) return null;
    return oshashOf(size, head, tail);
  } catch {
    return null;
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

/** Stash stores the fingerprint as text (older rows may be a blob): 16 lower-case hex chars or null. */
function normalizeHash(v) {
  if (v == null) return null;
  const s = (Buffer.isBuffer(v) ? v.toString('utf8') : String(v)).trim().toLowerCase();
  return /^[0-9a-f]{16}$/.test(s) ? s : null;
}

module.exports = { oshashFile, oshashOf, chunkFor, normalizeHash, CHUNK };
