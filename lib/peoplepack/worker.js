/**
 * People packs off the main thread. Opening a pack runs format.open and
 * schema.decode in a worker_threads Worker, so a hostile pack can only burn
 * that worker: its JavaScript heap is capped (resourceLimits) and a wall
 * clock stops it after MAX_MS. Only the checked, rebuilt pack comes back;
 * the main thread never sees the raw JSON.
 *
 *   openPack(file, password)  -> Promise<pack>     (schema.js shape, frozen)
 *   sealPack(pack, password)  -> Promise<Buffer>   (encode + seal)
 *
 * One open at a time and one seal at a time, Vault wide: a second call while
 * one runs is refused with PACK_BUSY, so a page cannot start many 128 to 256
 * MiB key steps at once. scrypt's memory is outside the JS heap; its own
 * maxmem (format.js) bounds it.
 *
 * This one file is both sides. In a worker started here (workerData.vaultPeoplePack)
 * it answers one job and the worker is stopped after. The packaged exe has no
 * file on disk: tools/sea/build-app.js bundles this file by itself and embeds
 * it as the asset peoplepack-worker.js, started from that source with
 * eval: true (as lib/flow/pool.js does).
 */

const { isMainThread, parentPort, workerData } = require('worker_threads');
const format = require('./format');
const schema = require('./schema');

const SEA_ASSET = 'peoplepack-worker.js';
const MAX_MS = 60 * 1000;
const RESOURCE_LIMITS = Object.freeze({ maxOldGenerationSizeMb: 512, maxYoungGenerationSizeMb: 64, stackSizeMb: 4 });

// PACK_BUSY has two wordings: opening and making.
const MESSAGES = Object.freeze({
  PACK_BUSY: 'Vault is already opening a people pack. Wait for it to finish, then try again.',
  PACK_BUSY_SEAL: 'Vault is already making a people pack. Wait for it to finish, then try again.',
  PACK_TIMEOUT: 'Opening or making the people pack took too long, so Vault stopped it.',
  PACK_WORKER_FAILED: 'Vault could not finish with the people pack. Try again.',
});

/* ── Worker side ───────────────────────────────────────────────────────── */

async function runJob(msg) {
  if (msg.op === 'open') {
    const f = msg.file;   // a Uint8Array that owns its buffer (transferred)
    const plain = await format.open(Buffer.from(f.buffer, f.byteOffset, f.length), msg.password);
    try {
      return { pack: schema.decode(plain) };
    } finally {
      plain.fill(0);
    }
  }
  if (msg.op === 'seal') {
    const plain = schema.encode(msg.pack);
    try {
      const file = await format.seal(plain, msg.password);
      return { file };
    } finally {
      plain.fill(0);
    }
  }
  throw new Error('unknown people pack job');
}

if (!isMainThread && workerData && workerData.vaultPeoplePack === 1) {
  parentPort.once('message', async (msg) => {
    try {
      const result = await runJob(msg);
      // The sealed file goes back without a copy, and so do the pictures
      // (all of them views into one buffer of their own, schema readPictures).
      const transfer = result.file ? [result.file.buffer] : [];
      const pics = result.pack && result.pack.pictures;
      if (pics && pics.length) transfer.push(pics[0].rgb.buffer);
      parentPort.postMessage({ ok: true, ...result }, transfer);
    } catch (e) {
      const known = e instanceof format.PackError;
      parentPort.postMessage({
        ok: false,
        error: known
          ? { code: e.code, message: e.message, reason: e.reason || null }
          : { code: 'PACK_WORKER_FAILED', message: MESSAGES.PACK_WORKER_FAILED, reason: String((e && e.message) || e) },
      });
    }
  });
}

/* ── Main thread side ──────────────────────────────────────────────────── */

const busy = { open: false, seal: false };

function startWorker() {
  const opts = { workerData: { vaultPeoplePack: 1 }, resourceLimits: RESOURCE_LIMITS, name: 'vault-peoplepack' };
  const { isSea } = require('../approot');
  if (isSea) {
    let src = null;
    try { src = require('node:sea').getAsset(SEA_ASSET, 'utf8'); } catch { /* not embedded */ }
    if (src) return new (require('worker_threads').Worker)(src, { ...opts, eval: true });
  }
  return new (require('worker_threads').Worker)(__filename, opts);
}

const packError = (code, reason) => new format.PackError(code, MESSAGES[code] || format.MESSAGES[code], reason);
const wallClock = (opts) => (Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? Math.min(opts.timeoutMs, MAX_MS) : MAX_MS);

/** Run one job in a fresh worker; it is stopped when the job ends either way. */
function run(op, msg, transfer, timeoutMs) {
  return new Promise((resolve, reject) => {
    let w;
    try { w = startWorker(); } catch (e) { reject(packError('PACK_WORKER_FAILED', `start: ${e.message}`)); return; }
    let settled = false;
    const finish = (fn, v) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      w.terminate().catch(() => {});
      fn(v);
    };
    const timer = setTimeout(() => finish(reject, packError('PACK_TIMEOUT', `${op} over ${timeoutMs} ms`)), timeoutMs);
    w.once('message', (m) => {
      if (m && m.ok) finish(resolve, m);
      else {
        const e = (m && m.error) || {};
        finish(reject, new format.PackError(e.code || 'PACK_WORKER_FAILED', e.message || MESSAGES.PACK_WORKER_FAILED, e.reason || undefined));
      }
    });
    // ERR_WORKER_OUT_OF_MEMORY lands here when a pack blows the heap cap.
    w.once('error', (err) => finish(reject, packError('PACK_WORKER_FAILED', `${(err && err.code) || 'error'}: ${err && err.message}`)));
    w.once('exit', (code) => finish(reject, packError('PACK_WORKER_FAILED', `exit ${code}`)));
    try {
      w.postMessage({ op, ...msg }, transfer);
    } catch (e) {
      // Something in the pack cannot be copied to a thread (a function, a symbol).
      finish(reject, op === 'seal'
        ? new format.PackError('PACK_INVALID', schema.EXPORT_MESSAGE, `not copyable: ${e.name}`)
        : packError('PACK_WORKER_FAILED', `post: ${e.name}`));
    }
  });
}

/** Deep-freeze what came back over postMessage (a structured clone is a fresh, unfrozen copy). */
function freezePack(p) {
  for (const key of ['people', 'studios']) {
    for (const r of p[key]) { Object.freeze(r.aliases); Object.freeze(r.urls); Object.freeze(r); }
  }
  p.memberships.forEach(Object.freeze);
  p.vectors.forEach(Object.freeze);   // the Float32Array inside stays writable (typed arrays cannot freeze)
  if (!Array.isArray(p.pictures)) p.pictures = [];
  p.pictures.forEach(Object.freeze);  // rgb: views into one buffer, writable like the vectors
  for (const key of ['people', 'studios', 'memberships', 'vectors', 'pictures']) Object.freeze(p[key]);
  return Object.freeze(p);
}

/**
 * Open a pack file the user picked.
 * @param {Buffer|Uint8Array} file the whole file (the caller caps reading at format.MAX_FILE)
 * @param {string} password
 * @param {{ timeoutMs?: number }} [opts] tests may shorten the wall clock, never lengthen it
 * @returns {Promise<Readonly<object>>} the decoded pack (schema.js)
 * @throws {PackError} format, schema and worker codes; PACK_BUSY while another open runs
 */
async function openPack(file, password, opts = {}) {
  if (busy.open) throw packError('PACK_BUSY', 'open already running');
  if (!(file instanceof Uint8Array)) throw packError('PACK_NOT_A_PACK', 'not a buffer');
  if (typeof password !== 'string') throw packError('PACK_NO_PASSWORD');
  // Cheap refusal before a worker starts or anything is copied.
  if (file.length > format.MAX_FILE) throw packError('PACK_TOO_BIG');
  busy.open = true;
  try {
    // A copy of exactly these bytes, handed over without a second copy (a
    // structured clone of a view would copy its whole backing store).
    const copy = new Uint8Array(file.length);
    copy.set(file);
    const m = await run('open', { file: copy, password }, [copy.buffer], wallClock(opts));
    return freezePack(m.pack);
  } finally {
    busy.open = false;
  }
}

/**
 * Make a pack file. The pack object has schema.js's decoded shape; vectors
 * may be Float32Array, Float64Array or arrays of 512 numbers.
 * @param {object} pack
 * @param {string} password at least 12 characters
 * @param {{ timeoutMs?: number }} [opts]
 * @returns {Promise<Buffer>} the file bytes, ready to save
 */
async function sealPack(pack, password, opts = {}) {
  if (busy.seal) throw new format.PackError('PACK_BUSY', MESSAGES.PACK_BUSY_SEAL, 'seal already running');
  if (typeof password !== 'string') throw packError('PACK_NO_PASSWORD');
  busy.seal = true;
  try {
    const m = await run('seal', { pack, password }, [], wallClock(opts));
    return Buffer.from(m.file.buffer, m.file.byteOffset, m.file.length);
  } finally {
    busy.seal = false;
  }
}

module.exports = { openPack, sealPack, MESSAGES, MAX_MS, RESOURCE_LIMITS, SEA_ASSET };
