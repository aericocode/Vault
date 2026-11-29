/**
 * People packs: the locked container (.notes/PEOPLE_PACK_SECURITY.md section 2).
 * Pure functions over Buffers, no file or network I/O.
 *
 *   seal(plaintext, password)  -> Promise<Buffer>   the whole pack file
 *   open(file, password)       -> Promise<Buffer>   the plaintext again
 *
 * Layout, all integers big-endian:
 *
 *   off  len  field
 *   0    6    magic "VLTPPK"
 *   6    1    container version = 1
 *   7    1    kdf id = 1 (scrypt; 2 is kept for argon2id)
 *   8    1    log2 N (writer 17; reader 17 or 18 only)
 *   9    1    r = 8
 *   10   1    p = 1
 *   11   1    reserved = 0
 *   12   32   salt, crypto.randomBytes, fresh for every pack
 *   44   ...  chunks
 *
 * Key: scrypt(NFC password, salt, N, r, p) -> 32 bytes, then HKDF-SHA256 with
 * an empty salt and the info text below. Both buffers are zeroed after use.
 * Body: the plaintext in 64 KiB pieces, each sealed with ChaCha20-Poly1305
 * (16-byte tag). Nonce = 11-byte chunk counter + 1 flag byte (1 on the last
 * chunk, 0 before it). The 44 header bytes are the AAD of every chunk. So a
 * cut file, extra bytes, swapped or repeated chunks, chunks from another pack
 * and any flipped bit all fail the tag check.
 *
 * Errors carry a code and a plain message for the person (MESSAGES). The
 * first chunk failing says "wrong password or damaged" and never which: the
 * tag check is the only password test there is, and no hint or check value
 * is stored. Past the first chunk the key is known to be right, so a later
 * failure can say "damaged" without telling a guesser anything.
 * Header problems are refused before the key step runs, so a hostile header
 * costs at most one 256 MiB scrypt.
 */

const crypto = require('crypto');

const MAGIC = Buffer.from('VLTPPK', 'latin1');
const VERSION = 1;
const KDF_SCRYPT = 1;
const HEADER_LEN = 44;
const SALT_LEN = 32;
const KEY_LEN = 32;
const TAG_LEN = 16;
const CHUNK = 64 * 1024;                     // plaintext bytes per chunk
const CHUNK_CT = CHUNK + TAG_LEN;            // 65,552 on disk
const MIN_FILE = HEADER_LEN + 1 + TAG_LEN;   // one chunk of one byte
const MAX_FILE = 256 * 1024 * 1024;          // checked before the key step
const WRITE_LOG_N = 17;
const READ_LOG_N = new Set([17, 18]);
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_MAXMEM = 288 * 1024 * 1024;     // logN 18 needs 256 MiB
const HKDF_INFO = Buffer.from('vault people pack v1 payload', 'utf8');
const PASSWORD_MIN = 12;                     // code points, on seal only
const PASSWORD_MAX = 256;

const MESSAGES = Object.freeze({
  PACK_NOT_A_PACK: 'This file is not a people pack.',
  PACK_TOO_BIG: 'This file is too big to be a people pack. The limit is 256 MB.',
  PACK_UNSUPPORTED: 'This people pack was made in a way this Vault cannot open. If it came from a newer Vault, update Vault and try again.',
  PACK_BAD_PASSWORD_OR_DAMAGED: 'The password is wrong, or the file is damaged.',
  PACK_DAMAGED: 'The file is damaged or incomplete.',
  PACK_NO_PASSWORD: 'Type the password for this people pack.',
  PACK_PASSWORD_TOO_SHORT: `The password needs at least ${PASSWORD_MIN} characters.`,
  PACK_PASSWORD_TOO_LONG: `The password can be ${PASSWORD_MAX} characters at most.`,
  PACK_PASSWORD_BAD_CHARS: 'The password cannot contain line breaks, tabs or other control characters.',
});

/**
 * An error for the person: `code` for the caller, `message` safe to show.
 * `reason` (optional) is a short developer note for logs and tests; it never
 * holds the password, key material or pack content.
 */
class PackError extends Error {
  constructor(code, message, reason) {
    super(message || MESSAGES[code] || code);
    this.name = 'PackError';
    this.code = code;
    if (reason) this.reason = reason;
  }
}
const fail = (code, reason) => new PackError(code, MESSAGES[code], reason);

/**
 * The password as bytes: NFC, leading and trailing spaces trimmed (copy and
 * paste picks them up). Control characters and over-long input are refused
 * on both sides; the 12-character minimum applies to sealing only, so a pack
 * made under other rules still opens.
 */
function passwordBytes(password, { sealing }) {
  if (typeof password !== 'string') throw fail('PACK_NO_PASSWORD');
  const s = password.normalize('NFC').trim();
  if (!s) throw fail('PACK_NO_PASSWORD');
  if (/\p{Cc}/u.test(s)) throw fail('PACK_PASSWORD_BAD_CHARS');
  const chars = [...s].length;
  if (chars > PASSWORD_MAX) throw fail('PACK_PASSWORD_TOO_LONG');
  if (sealing && chars < PASSWORD_MIN) throw fail('PACK_PASSWORD_TOO_SHORT');
  return Buffer.from(s, 'utf8');
}

/** scrypt off the event loop (libuv pool), then HKDF. Wipes the password and master. */
async function deriveKey(pw, salt, logN) {
  let master;
  try {
    master = await new Promise((resolve, reject) => {
      // Looked up at call time, so a test can count or stub it.
      crypto.scrypt(pw, salt, KEY_LEN, { N: 2 ** logN, r: SCRYPT_R, p: SCRYPT_P, maxmem: SCRYPT_MAXMEM },
        (err, key) => (err ? reject(err) : resolve(key)));
    });
    return Buffer.from(crypto.hkdfSync('sha256', master, Buffer.alloc(0), HKDF_INFO, KEY_LEN));
  } finally {
    pw.fill(0);
    if (master) master.fill(0);
  }
}

function nonceFor(index, last) {
  const n = Buffer.alloc(12);
  n.writeUIntBE(index, 5, 6);     // bytes 0..10 = counter (high bytes stay 0)
  n[11] = last ? 1 : 0;
  return n;
}

function header(logN, salt) {
  const h = Buffer.alloc(HEADER_LEN);
  MAGIC.copy(h, 0);
  h[6] = VERSION;
  h[7] = KDF_SCRYPT;
  h[8] = logN;
  h[9] = SCRYPT_R;
  h[10] = SCRYPT_P;
  h[11] = 0;
  salt.copy(h, 12);
  return h;
}

/**
 * Lock a plaintext with a password.
 * @param {Buffer|Uint8Array} plaintext 1 byte .. what fits in 256 MiB on disk
 * @param {string} password at least 12 characters after trimming
 * @param {{ logN?: 17|18 }} [opts] tests only; the app always writes 17
 * @returns {Promise<Buffer>}
 */
async function seal(plaintext, password, opts = {}) {
  if (!(plaintext instanceof Uint8Array)) throw new TypeError('seal: plaintext must be a Buffer');
  const logN = opts.logN === undefined ? WRITE_LOG_N : opts.logN;
  if (!READ_LOG_N.has(logN)) throw new TypeError('seal: logN must be 17 or 18');
  const pw = passwordBytes(password, { sealing: true });
  if (plaintext.length === 0) { pw.fill(0); throw new PackError('PACK_INVALID', 'Vault could not make this people pack.', 'empty plaintext'); }
  const chunks = Math.ceil(plaintext.length / CHUNK);
  const total = HEADER_LEN + plaintext.length + chunks * TAG_LEN;
  if (total > MAX_FILE) { pw.fill(0); throw fail('PACK_TOO_BIG', 'plaintext too big'); }

  const salt = crypto.randomBytes(SALT_LEN);
  const head = header(logN, salt);
  const key = await deriveKey(pw, salt, logN);
  try {
    const out = Buffer.alloc(total);
    head.copy(out, 0);
    let w = HEADER_LEN;
    for (let i = 0; i < chunks; i++) {
      const piece = plaintext.subarray(i * CHUNK, Math.min(plaintext.length, (i + 1) * CHUNK));
      const c = crypto.createCipheriv('chacha20-poly1305', key, nonceFor(i, i === chunks - 1), { authTagLength: TAG_LEN });
      c.setAAD(head, { plaintextLength: piece.length });
      const ct = c.update(piece);
      c.final();
      ct.copy(out, w); w += ct.length;
      c.getAuthTag().copy(out, w); w += TAG_LEN;
    }
    return out;
  } finally {
    key.fill(0);
  }
}

/**
 * Header checks, all before the key step. Order matters for the message:
 * size, then "is it a pack at all", then "can this Vault read it".
 * @returns {{ logN:number, salt:Buffer, head:Buffer }}
 */
function readHeader(file) {
  if (file.length > MAX_FILE) throw fail('PACK_TOO_BIG');
  if (file.length < MAGIC.length || !MAGIC.equals(file.subarray(0, MAGIC.length))) throw fail('PACK_NOT_A_PACK');
  if (file.length < HEADER_LEN) throw fail('PACK_DAMAGED', 'header cut short');
  if (file[6] !== VERSION) throw fail('PACK_UNSUPPORTED', `container version ${file[6]}`);
  if (file[7] !== KDF_SCRYPT) throw fail('PACK_UNSUPPORTED', `kdf id ${file[7]}`);
  if (!READ_LOG_N.has(file[8]) || file[9] !== SCRYPT_R || file[10] !== SCRYPT_P) throw fail('PACK_UNSUPPORTED', 'kdf parameters');
  if (file[11] !== 0) throw fail('PACK_UNSUPPORTED', 'reserved byte');
  if (file.length < MIN_FILE) throw fail('PACK_DAMAGED', 'no chunk after the header');
  // Copies: the caller's buffer may change under us; these must not.
  const head = Buffer.from(file.subarray(0, HEADER_LEN));
  return { logN: file[8], salt: Buffer.from(head.subarray(12, 12 + SALT_LEN)), head };
}

/** Open one chunk into `out` at `at`. false when the tag does not match. */
function openChunk(key, head, index, last, ct, out, at) {
  const d = crypto.createDecipheriv('chacha20-poly1305', key, nonceFor(index, last), { authTagLength: TAG_LEN });
  const body = ct.subarray(0, ct.length - TAG_LEN);
  d.setAAD(head, { plaintextLength: body.length });
  d.setAuthTag(ct.subarray(ct.length - TAG_LEN));
  const pt = d.update(body);
  try {
    d.final();
  } catch {
    pt.fill(0);                    // never keep bytes that failed the tag
    return false;
  }
  pt.copy(out, at);
  pt.fill(0);
  return true;
}

/**
 * Unlock a pack file.
 * @param {Buffer|Uint8Array} file the whole file, at most 256 MiB
 * @param {string} password
 * @returns {Promise<Buffer>} the plaintext; the caller should fill(0) it once parsed
 */
async function open(file, password) {
  if (!(file instanceof Uint8Array)) throw fail('PACK_NOT_A_PACK', 'not a buffer');
  if (!Buffer.isBuffer(file)) file = Buffer.from(file.buffer, file.byteOffset, file.length);
  const { logN, salt, head } = readHeader(file);
  const pw = passwordBytes(password, { sealing: false });

  const body = file.subarray(HEADER_LEN);
  const chunks = Math.ceil(body.length / CHUNK_CT);
  const lastLen = body.length - (chunks - 1) * CHUNK_CT;
  // A last piece too short to hold a tag and a byte: cut inside the tag.
  if (lastLen < TAG_LEN + 1) { pw.fill(0); throw fail('PACK_DAMAGED', 'last chunk too short'); }
  const out = Buffer.alloc(body.length - chunks * TAG_LEN);

  const key = await deriveKey(pw, salt, logN);
  try {
    for (let i = 0; i < chunks; i++) {
      const last = i === chunks - 1;
      const ct = body.subarray(i * CHUNK_CT, last ? body.length : (i + 1) * CHUNK_CT);
      if (openChunk(key, head, i, last, ct, out, i * CHUNK)) continue;
      // The last piece failed as a last chunk. If it opens as a middle one the
      // key is right and the file was cut right after it.
      const cut = last && ct.length === CHUNK_CT && openChunk(key, head, i, false, ct, out, i * CHUNK);
      out.fill(0);
      if (cut) throw fail('PACK_DAMAGED', 'stream ends without its last chunk');
      throw i === 0 ? fail('PACK_BAD_PASSWORD_OR_DAMAGED') : fail('PACK_DAMAGED', `chunk ${i} failed`);
    }
    return out;
  } finally {
    key.fill(0);
  }
}

module.exports = {
  seal, open, PackError, MESSAGES,
  MAGIC, VERSION, HEADER_LEN, CHUNK, CHUNK_CT, TAG_LEN, MAX_FILE, WRITE_LOG_N,
  PASSWORD_MIN, PASSWORD_MAX,
};
