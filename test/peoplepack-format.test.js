/**
 * People packs: the locked container (lib/peoplepack/format.js) and the
 * worker that opens and makes packs (lib/peoplepack/worker.js),
 * .notes/PEOPLE_PACK_SECURITY.md section 6 "Container".
 *
 *  - Round trip at 1 byte, 64 KiB exactly, 64 KiB + 1 and a few MiB; logN 18.
 *  - Wrong password: one message, never which part failed.
 *  - Cut at every kind of boundary, extra bytes, flipped bits in header,
 *    salt, first, middle and last chunk and tags, swapped, repeated and
 *    spliced chunks: all refused, "wrong password or damaged" only when the
 *    first chunk fails, "damaged" after it.
 *  - Hostile header values and oversize files refused BEFORE the key step
 *    (scrypt counted).
 *  - Password: NFC and NFD forms and surrounding spaces open the same pack;
 *    short, long, control characters and empty refused when sealing.
 *  - Worker: open and seal through a worker, one at a time (PACK_BUSY), a
 *    wall clock (PACK_TIMEOUT), codes and messages carried across.
 *
 * scrypt at 2^17 costs about 0.25 s, so fixtures are sealed once and shared.
 */

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');

const format = require('../lib/peoplepack/format');
const pp = require('../lib/peoplepack');

const PW = 'tidy-otter-91-lantern';
const { HEADER_LEN, CHUNK, CHUNK_CT, TAG_LEN, MAX_FILE } = format;

// Count key steps: a refusal that must come before the KDF asserts zero.
let scryptCalls = 0;
const realScrypt = crypto.scrypt;
crypto.scrypt = function counted(...args) { scryptCalls++; return realScrypt.apply(this, args); };
test.after(() => { crypto.scrypt = realScrypt; });

function payload(n, seed = 1) {
  const b = Buffer.alloc(n);
  let x = seed;
  for (let i = 0; i < n; i++) { x = (x * 1103515245 + 12345) >>> 0; b[i] = x >>> 24; }
  return b;
}

const SIZES = { one: 1, chunk: CHUNK, chunkPlus: CHUNK + 1, big: 3 * 1024 * 1024 + 5 };
const plain = {};
const sealed = {};
let other;   // a second big pack with the same password, for splicing

test.before(async () => {
  for (const [k, n] of Object.entries(SIZES)) {
    plain[k] = payload(n, n);
    sealed[k] = await format.seal(plain[k], PW);
  }
  other = await format.seal(payload(SIZES.big, 99), PW);
});

/** Open and expect a refusal with this code; also checks the message is the plain one. */
async function refused(file, code, password = PW) {
  await assert.rejects(format.open(file, password), (e) => {
    assert.strictEqual(e.code, code, `expected ${code}, got ${e.code} (${e.reason || e.message})`);
    assert.strictEqual(e.message, format.MESSAGES[code]);
    return true;
  });
}

/** Same, and the key step never ran. */
async function refusedBeforeKdf(file, code, password = PW) {
  const before = scryptCalls;
  await refused(file, code, password);
  assert.strictEqual(scryptCalls, before, 'scrypt ran for a refusal that needs no key');
}

const chunkAt = (file, i) => file.subarray(HEADER_LEN + i * CHUNK_CT, HEADER_LEN + (i + 1) * CHUNK_CT);
const flip = (file, at, bit = 0) => { const c = Buffer.from(file); c[at] ^= 1 << bit; return c; };
const chunksOf = (n) => Math.ceil(n / CHUNK);

/* ── Round trip ──────────────────────────────────────────────────────────── */

test('round trip: 1 byte, 64 KiB exactly, 64 KiB + 1 and 3 MiB come back identical', async () => {
  for (const k of Object.keys(SIZES)) {
    const out = await format.open(sealed[k], PW);
    assert.ok(out.equals(plain[k]), k);
    assert.strictEqual(sealed[k].length, HEADER_LEN + SIZES[k] + chunksOf(SIZES[k]) * TAG_LEN, `${k} size`);
  }
});

test('header layout: magic, version 1, scrypt, logN 17, r 8, p 1, reserved 0, fresh salt', async () => {
  const h = sealed.big;
  assert.strictEqual(h.subarray(0, 6).toString('latin1'), 'VLTPPK');
  assert.deepStrictEqual([...h.subarray(6, 12)], [1, 1, 17, 8, 1, 0]);
  // Same plaintext and password, new pack: new salt, so nothing in common.
  const again = await format.seal(plain.one, PW);
  assert.ok(!again.subarray(12, 44).equals(sealed.one.subarray(12, 44)), 'salt reused');
  assert.ok(!again.subarray(44).equals(sealed.one.subarray(44)), 'ciphertext repeated');
});

test('logN 18 packs open too (the reader accepts 17 and 18)', async () => {
  const f = await format.seal(plain.chunkPlus, PW, { logN: 18 });
  assert.strictEqual(f[8], 18);
  assert.ok((await format.open(f, PW)).equals(plain.chunkPlus));
  await assert.rejects(format.seal(plain.one, PW, { logN: 16 }), TypeError);
});

test('an empty plaintext is never sealed', async () => {
  await assert.rejects(format.seal(Buffer.alloc(0), PW), { code: 'PACK_INVALID' });
});

/* ── Passwords ───────────────────────────────────────────────────────────── */

test('wrong password: the one generic message', async () => {
  await refused(sealed.chunkPlus, 'PACK_BAD_PASSWORD_OR_DAMAGED', 'tidy-otter-91-lanterN');
  // A short password is fine to TRY on open (only sealing has the minimum).
  await refused(sealed.one, 'PACK_BAD_PASSWORD_OR_DAMAGED', 'short');
});

test('password: NFC and NFD typing, and spaces around it, open the same pack', async () => {
  const e = 'e' + String.fromCodePoint(0x301);          // e + combining acute (NFD)
  const nfc = 'Cr' + String.fromCodePoint(0xe8) + 'me br' + String.fromCodePoint(0xfb) + 'l' + String.fromCodePoint(0xe9) + 'e caf' + String.fromCodePoint(0xe9);
  const nfd = nfc.normalize('NFD');
  assert.notStrictEqual(nfc, nfd);
  assert.ok(nfd.includes(e));
  const f = await format.seal(plain.one, nfc);
  assert.ok((await format.open(f, `  ${nfd}\r\n`)).equals(plain.one));
});

test('sealing refuses short, long, control-character and empty passwords before the key step', async () => {
  const before = scryptCalls;
  const cases = [
    ['elevenchars', 'PACK_PASSWORD_TOO_SHORT'],
    ['   eleven chars   '.trim().slice(0, 11), 'PACK_PASSWORD_TOO_SHORT'],
    ['x'.repeat(257), 'PACK_PASSWORD_TOO_LONG'],
    ['twelve chars' + String.fromCharCode(9) + 'and a tab', 'PACK_PASSWORD_BAD_CHARS'],
    ['line one is long' + String.fromCharCode(10) + 'line two', 'PACK_PASSWORD_BAD_CHARS'],
    ['nul inside it ' + String.fromCharCode(0) + ' here', 'PACK_PASSWORD_BAD_CHARS'],
    ['     ', 'PACK_NO_PASSWORD'],
    ['', 'PACK_NO_PASSWORD'],
    [null, 'PACK_NO_PASSWORD'],
    [12345678901234, 'PACK_NO_PASSWORD'],
  ];
  for (const [pw, code] of cases) {
    await assert.rejects(format.seal(plain.one, pw), (e) => e.code === code && e.message === format.MESSAGES[code], String(pw));
  }
  // 12 characters counts code points: twelve emoji are twelve characters.
  assert.strictEqual(scryptCalls, before);
  const twelve = String.fromCodePoint(0x1f600).repeat(12);
  assert.ok((await format.seal(plain.one, twelve)).length > 0);
  await refusedBeforeKdf(sealed.one, 'PACK_NO_PASSWORD', '   ');
  await refusedBeforeKdf(sealed.one, 'PACK_PASSWORD_BAD_CHARS', 'has a' + String.fromCharCode(27) + 'escape in it');
});

/* ── Not a pack, too big, hostile headers ──────────────────────────────────── */

test('not a pack: other bytes, a short file, a JSON file, a 7z file, a string', async () => {
  await refusedBeforeKdf(Buffer.alloc(0), 'PACK_NOT_A_PACK');
  await refusedBeforeKdf(Buffer.from('VLT'), 'PACK_NOT_A_PACK');
  await refusedBeforeKdf(Buffer.from('{"format":"vault-people-pack"}'), 'PACK_NOT_A_PACK');
  await refusedBeforeKdf(Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0, 4, 1, 2, 3]), 'PACK_NOT_A_PACK');
  await refusedBeforeKdf(payload(5000), 'PACK_NOT_A_PACK');
  await refusedBeforeKdf('VLTPPK', 'PACK_NOT_A_PACK');
});

test('oversize: 256 MiB + 1 is refused before the key step, in open and in openPack', async () => {
  const huge = Buffer.allocUnsafe(MAX_FILE + 1);
  sealed.big.copy(huge, 0, 0, HEADER_LEN);
  await refusedBeforeKdf(huge, 'PACK_TOO_BIG');
  await assert.rejects(pp.openPack(huge, PW), { code: 'PACK_TOO_BIG' });
});

test('hostile header values are refused before the key step', async () => {
  const set = (at, v) => { const c = Buffer.from(sealed.one); c[at] = v; return c; };
  for (const v of [0, 2, 255]) await refusedBeforeKdf(set(6, v), 'PACK_UNSUPPORTED');           // version
  for (const v of [0, 2, 255]) await refusedBeforeKdf(set(7, v), 'PACK_UNSUPPORTED');           // kdf id
  for (const v of [0, 1, 16, 19, 31, 255]) await refusedBeforeKdf(set(8, v), 'PACK_UNSUPPORTED'); // logN
  for (const v of [0, 1, 7, 9, 255]) await refusedBeforeKdf(set(9, v), 'PACK_UNSUPPORTED');     // r
  for (const v of [0, 2, 255]) await refusedBeforeKdf(set(10, v), 'PACK_UNSUPPORTED');          // p
  for (const v of [1, 128, 255]) await refusedBeforeKdf(set(11, v), 'PACK_UNSUPPORTED');        // reserved
});

test('every bit flip in the first 12 header bytes is refused before the key step', async () => {
  for (let at = 0; at < 12; at++) {
    for (let bit = 0; bit < 8; bit++) {
      const f = flip(sealed.one, at, bit);
      // 17 -> 18 by a flip is impossible (bits 0 and 1 both change), so no
      // flip here reaches the key step.
      const before = scryptCalls;
      await assert.rejects(format.open(f, PW), (e) => ['PACK_NOT_A_PACK', 'PACK_UNSUPPORTED'].includes(e.code));
      assert.strictEqual(scryptCalls, before, `byte ${at} bit ${bit}`);
    }
  }
});

test('logN changed from 17 to 18: the key and the header both differ, refused', async () => {
  const c = Buffer.from(sealed.one);
  c[8] = 18;
  await refused(c, 'PACK_BAD_PASSWORD_OR_DAMAGED');
});

/* ── Truncation and extra bytes ─────────────────────────────────────────── */

test('cut inside the header or before any chunk: damaged, no key step', async () => {
  const f = sealed.big;
  await refusedBeforeKdf(f.subarray(0, 10), 'PACK_DAMAGED');
  await refusedBeforeKdf(f.subarray(0, HEADER_LEN - 1), 'PACK_DAMAGED');
  await refusedBeforeKdf(f.subarray(0, HEADER_LEN), 'PACK_DAMAGED');
  await refusedBeforeKdf(f.subarray(0, HEADER_LEN + TAG_LEN), 'PACK_DAMAGED');
});

test('cut inside the first chunk: wrong password or damaged (cannot tell)', async () => {
  await refused(sealed.big.subarray(0, HEADER_LEN + 1000), 'PACK_BAD_PASSWORD_OR_DAMAGED');
});

test('cut right after a middle chunk, inside one, inside the last tag, or the last chunk dropped: damaged', async () => {
  const f = sealed.big;
  const n = chunksOf(SIZES.big);
  await refused(f.subarray(0, HEADER_LEN + CHUNK_CT), 'PACK_DAMAGED');            // after chunk 0
  await refused(f.subarray(0, HEADER_LEN + 3 * CHUNK_CT), 'PACK_DAMAGED');        // after chunk 2
  await refused(f.subarray(0, HEADER_LEN + 3 * CHUNK_CT + 500), 'PACK_DAMAGED');  // inside chunk 3
  await refused(f.subarray(0, f.length - 5), 'PACK_DAMAGED');                     // inside the last tag
  await refused(f.subarray(0, HEADER_LEN + (n - 1) * CHUNK_CT), 'PACK_DAMAGED');  // last chunk dropped
});

test('64 KiB + 1 cut after its first chunk: damaged, since that chunk opens only as a middle one', async () => {
  // A full chunk is not a last chunk unless it was sealed as one; a 64 KiB
  // payload's single chunk was, and still opens.
  assert.ok((await format.open(sealed.chunk, PW)).equals(plain.chunk));
  await refused(sealed.chunkPlus.subarray(0, HEADER_LEN + CHUNK_CT), 'PACK_DAMAGED');
});

test('extra bytes after the last chunk are refused', async () => {
  await refused(Buffer.concat([sealed.big, Buffer.from([0])]), 'PACK_DAMAGED');
  await refused(Buffer.concat([sealed.big, chunkAt(sealed.big, 1)]), 'PACK_DAMAGED');
  // After a full last chunk, a short tail is too small to be a chunk at all.
  await refusedBeforeKdf(Buffer.concat([sealed.chunk, Buffer.alloc(TAG_LEN)]), 'PACK_DAMAGED');
  await assert.rejects(format.open(Buffer.concat([sealed.chunk, Buffer.alloc(40)]), PW),
    (e) => ['PACK_DAMAGED', 'PACK_BAD_PASSWORD_OR_DAMAGED'].includes(e.code));
});

/* ── Bit flips in the key material and the body ─────────────────────────── */

test('a flipped bit in the salt changes the key: refused as wrong password or damaged', async () => {
  await refused(flip(sealed.chunkPlus, 12), 'PACK_BAD_PASSWORD_OR_DAMAGED');
  await refused(flip(sealed.chunkPlus, 43, 7), 'PACK_BAD_PASSWORD_OR_DAMAGED');
});

test('flipped bits in the first chunk, a middle chunk, a tag and the last chunk', async () => {
  const f = sealed.big;
  const n = chunksOf(SIZES.big);
  await refused(flip(f, HEADER_LEN + 5), 'PACK_BAD_PASSWORD_OR_DAMAGED');                   // chunk 0 body
  await refused(flip(f, HEADER_LEN + CHUNK_CT - 1), 'PACK_BAD_PASSWORD_OR_DAMAGED');       // chunk 0 tag
  await refused(flip(f, HEADER_LEN + 20 * CHUNK_CT + 777, 3), 'PACK_DAMAGED');             // middle body
  await refused(flip(f, HEADER_LEN + 6 * CHUNK_CT - 3, 6), 'PACK_DAMAGED');                // chunk 5 tag
  await refused(flip(f, HEADER_LEN + (n - 1) * CHUNK_CT + 1), 'PACK_DAMAGED');             // last body
  await refused(flip(f, f.length - 1, 7), 'PACK_DAMAGED');                                  // last tag
});

/* ── Reordered, repeated and spliced chunks ──────────────────────────────── */

function withChunks(file, order, from = file) {
  const n = chunksOf(SIZES.big);
  const parts = [file.subarray(0, HEADER_LEN)];
  for (const i of order) parts.push(i === n - 1 ? from.subarray(HEADER_LEN + i * CHUNK_CT) : chunkAt(from, i));
  return Buffer.concat(parts);
}

test('swapped and repeated chunks are refused', async () => {
  const n = chunksOf(SIZES.big);
  const ids = [...Array(n).keys()];
  const swap = (a, b) => { const o = ids.slice(); [o[a], o[b]] = [o[b], o[a]]; return o; };
  await refused(withChunks(sealed.big, swap(1, 2)), 'PACK_DAMAGED');
  await refused(withChunks(sealed.big, swap(0, 1)), 'PACK_BAD_PASSWORD_OR_DAMAGED');
  const dup = ids.slice(); dup[2] = 1;
  await refused(withChunks(sealed.big, dup), 'PACK_DAMAGED');
  // A middle chunk repeated at the end in place of the real last one.
  await refused(withChunks(sealed.big, ids.slice(0, n - 1).concat([n - 3])), 'PACK_DAMAGED');
});

test('a chunk spliced from another pack with the same password is refused', async () => {
  const mixed = Buffer.from(sealed.big);
  chunkAt(other, 1).copy(mixed, HEADER_LEN + CHUNK_CT);
  await refused(mixed, 'PACK_DAMAGED');
  const mixed0 = Buffer.from(sealed.big);
  chunkAt(other, 0).copy(mixed0, HEADER_LEN);
  await refused(mixed0, 'PACK_BAD_PASSWORD_OR_DAMAGED');
  // Another pack's header (its salt) on this body.
  const head = Buffer.concat([other.subarray(0, HEADER_LEN), sealed.big.subarray(HEADER_LEN)]);
  await refused(head, 'PACK_BAD_PASSWORD_OR_DAMAGED');
});

/* ── The worker ─────────────────────────────────────────────────────────── */

const unit = (seed) => {
  const v = new Float32Array(512);
  let x = seed >>> 0;
  for (let i = 0; i < 512; i++) { x = (x * 1103515245 + 12345) >>> 0; v[i] = x / 4294967296 - 0.5; }
  let s = 0;
  for (const a of v) s += a * a;
  const n = Math.sqrt(s);
  for (let i = 0; i < 512; i++) v[i] /= n;
  return v;
};
const smallPack = () => ({
  label: 'Friends list',
  people: [{ name: 'Anna Example', aliases: ['Ann'], urls: ['https://example.com/anna'], born: '1990-02', yearStart: 2010, yearEnd: 2015 }],
  studios: [{ name: 'Studio One', yearStart: 2001 }],
  memberships: [{ person: 0, studio: 0, yearStart: 2011 }],
  vectors: [{ person: 0, model: 'adaface-ir50-webface4m', kind: 'mean', vector: unit(5) }],
});

let workerFile;
test('worker: sealPack then openPack gives the checked pack back, frozen', async () => {
  workerFile = await pp.sealPack(smallPack(), PW);
  assert.ok(Buffer.isBuffer(workerFile));
  const got = await pp.openPack(workerFile, PW);
  assert.strictEqual(got.label, 'Friends list');
  assert.strictEqual(got.people[0].name, 'Anna Example');
  assert.deepStrictEqual(got.memberships, [{ person: 0, studio: 0, yearStart: 2011, yearEnd: null }]);
  assert.ok(got.vectors[0].vector instanceof Float32Array);
  assert.strictEqual(got.vectors[0].vector.length, 512);
  assert.ok(Object.isFrozen(got) && Object.isFrozen(got.people) && Object.isFrozen(got.people[0]) && Object.isFrozen(got.people[0].aliases));
  assert.ok(Object.isFrozen(got.vectors[0]));
});

test('worker: errors keep their code, message and reason across the thread', async () => {
  await assert.rejects(pp.openPack(workerFile, 'not the password at all'),
    { code: 'PACK_BAD_PASSWORD_OR_DAMAGED', message: format.MESSAGES.PACK_BAD_PASSWORD_OR_DAMAGED });
  const bad = smallPack();
  bad.people[0].urls = ['http://192.168.1.1/admin'];
  await assert.rejects(pp.sealPack(bad, PW), (e) => e.code === 'PACK_INVALID' && /urls\[0\]/.test(e.reason));
  await assert.rejects(pp.sealPack(smallPack(), 'too short'), { code: 'PACK_PASSWORD_TOO_SHORT' });
  assert.strictEqual(pp.messageFor(new Error('boom')), pp.MESSAGES.PACK_WORKER_FAILED);
  // A pack that cannot be copied to a thread fails cleanly and frees the slot.
  const odd = smallPack();
  odd.people[0].onExport = () => {};
  await assert.rejects(pp.sealPack(odd, PW), { code: 'PACK_INVALID' });
  await assert.rejects(pp.openPack(workerFile, { toString: () => PW }), { code: 'PACK_NO_PASSWORD' });
  assert.ok((await pp.sealPack(smallPack(), PW)).length > 0);
});

test('worker: one open at a time; a second call meanwhile gets PACK_BUSY', async () => {
  const first = pp.openPack(workerFile, PW);
  await assert.rejects(pp.openPack(workerFile, PW), (e) => e.code === 'PACK_BUSY' && /opening/.test(e.message));
  await first;
  // Free again once the first is done.
  await pp.openPack(workerFile, PW);
});

test('worker: one seal at a time too', async () => {
  const first = pp.sealPack(smallPack(), PW);
  await assert.rejects(pp.sealPack(smallPack(), PW), (e) => e.code === 'PACK_BUSY' && /making/.test(e.message));
  await first;
});

test('worker: the wall clock stops a job that runs too long, and the slot frees', async () => {
  await assert.rejects(pp.openPack(workerFile, PW, { timeoutMs: 20 }), { code: 'PACK_TIMEOUT' });
  const got = await pp.openPack(workerFile, PW);
  assert.strictEqual(got.people.length, 1);
});
