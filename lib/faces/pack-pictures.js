/**
 * Face pictures from people packs, at rest (PEOPLE_PACK_SECURITY, as built
 * 2026-12-05). A pack carries a person's picture as 96 x 96 raw RGB; the
 * importer turns those pixels into a JPEG with Vault's own encoder
 * (lib/faces/jpeg.js) and nothing else ever reads the pack's bytes as an
 * image. Shown as the person's picture only while the person has no face of
 * their own (people.js pictureOrCover).
 *
 *   table face_pack_pictures (id, person_id UNIQUE, pack_id, created_at)
 *   bytes:  encrypted library  secure-assets (media 0, kind 'face-pic-<id>')
 *           plain library      <thumbnailDir>/face-pictures/<id>.jpg
 *
 * Keyed by the row id, never a person or face group id: a face crop is
 * (media, 'face-<groupId>') / faces/<groupId>.jpg, so the two can never meet,
 * and a merge moves a picture by changing person_id without touching bytes.
 * Media 0 is never a real file (studio covers use it the same way).
 *
 * Writes: an encrypted library's putTx() writes the row and the bytes in the
 * importer's transaction. A plain library's file is written by ffmpeg, never
 * by Vault (prepare() before the transaction; putTx() never runs ffmpeg),
 * whole, before the row that points at it exists. A rollback
 * leaves bytes with no row, which settle() or sweep() deletes. Every
 * path that deletes rows (Take out, deleting or merging a person, pruning,
 * Delete all face data) calls sweep() (or sweepSoon() from inside a
 * transaction): bytes whose row is gone are deleted, in both stores.
 */

const fs = require('fs');
const path = require('path');
const config = require('../../config');
const database = require('../database');
const secureAssets = require('../secure-assets');
const ownedDir = require('../owned-dir');
const pictureFile = require('../picture-file');

const MEDIA = 0;
const KIND_PREFIX = 'face-pic-';
const kindOf = (id) => `${KIND_PREFIX}${id}`;
const QUALITY = 90;

function dir() { return path.join(config.paths.thumbnailDir, 'face-pictures'); }
function filePath(id) { return path.join(dir(), `${id}.jpg`); }

/** The picture row of a person, or null. */
function rowOf(db, personId) {
  return db.prepare('SELECT id, person_id, pack_id FROM face_pack_pictures WHERE person_id = ?').get(personId) || null;
}

/**
 * The URL the page draws for this person's pack picture, or null. Built
 * from database ids only (never from pack text).
 */
function urlFor(personId) {
  try {
    const r = rowOf(database.get(), personId);
    return r ? `/api/faces/names/${personId}/picture?v=${r.id}` : null;
  } catch { return null; }
}

/* ── Plain library: ffmpeg writes the file, then the row points at it ──────
   Vault's own process never writes or renames a picture file in a plain
   library (lib/picture-file.js; Import from Stash brings hundreds of these),
   except on a computer with no ffmpeg, where writeJpeg writes the file whole
   under a .part- name and renames it (picture-file.js writeWithoutFfmpeg).
   The file is named by its row id, so the id is reserved first, ffmpeg writes
   <id>.jpg whole, and only then does the caller's transaction insert the row
   with that id. So a row never points at a missing or half-written file:
     - ffmpeg fails or times out: no row, the broken file is removed;
     - the transaction rolls back (or the person got a face meanwhile, or the
       library locked or turned encrypted): no row, settle() removes the file;
     - Vault killed between the two: a file with no row, removed by sweep()
       (run before the first reservation of every process, and by every path
       that deletes rows);
   and a reserved id is never swept, migrated or reused while it waits. */

const _reserved = new Set();
let _hi = 0;          // highest id handed out by this process

function _diskMax() {
  let max = 0;
  try { for (const n of fs.readdirSync(dir())) { const m = /^(\d+)\.jpg/.exec(n); if (m) max = Math.max(max, Number(m[1])); } } catch { /* no dir */ }
  return max;
}

function _reserve(db) {
  if (!_hi) { try { sweep(); } catch { /* best effort: leftovers of a killed run */ } }
  const row = db.prepare('SELECT MAX(id) AS m FROM face_pack_pictures').get();
  let seq = 0;
  try { seq = Number((db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'face_pack_pictures'").get() || {}).seq) || 0; } catch {}
  const id = Math.max(Number(row && row.m) || 0, seq, _hi, _diskMax()) + 1;
  _hi = id;
  _reserved.add(id);
  return id;
}

function _ownedDir() {
  if (!ownedDir.ensureManaged(config.paths.thumbnailDir, 'thumbs')) return false;   // never write into a dir Vault does not own
  fs.mkdirSync(dir(), { recursive: true });
  return true;
}

const notSaved = () => Object.assign(new Error('The face picture could not be saved.'), { status: 500, code: 'PICTURE_NOT_SAVED' });
const isEncoderJpeg = (j) => Buffer.isBuffer(j) && j.length >= 4 && j[0] === 0xff && j[1] === 0xd8;
function _locked() { try { return require('../vault').isLocked(); } catch { return false; } }

/**
 * Before the caller's transaction: have ffmpeg write the picture for a row
 * not yet made. An encrypted library writes nothing here (putTx stores the
 * bytes in the encrypted store, in the transaction, as before).
 * Always call ticket.settle(db) after the transaction, committed or not.
 * @param {Buffer} jpeg JPEG bytes from Vault's own encoder
 * @param {{timeoutMs?: number}} [opts] ffmpeg is stopped after that long (the picture fails)
 * @returns {Promise<{id: number|null, settle: (db) => void}>}
 */
async function prepare(jpeg, { timeoutMs = 60000 } = {}) {
  if (!isEncoderJpeg(jpeg)) throw new Error('pack picture: not a JPEG from the encoder');
  if (secureAssets.enabled()) return { id: null, settle() {} };
  const db = database.get();
  const id = _reserve(db);   // first: its sweep may remove an empty folder
  if (!_ownedDir()) { _reserved.delete(id); throw notSaved(); }
  // Fail safe: the file stays only when the library is still plain and
  // unlocked AND its row is there. Encrypted or locked now (a plain ticket can
  // never commit then, and a row with this id would be an encrypted insert's),
  // or no usable database (null, closed, locked): the row did not land, the
  // file goes. The reservation always ends here.
  const settle = (d) => {
    _reserved.delete(id);
    let live = false;
    let plainNow = false;
    try { plainNow = !secureAssets.enabled() && !_locked(); } catch { plainNow = false; }
    if (plainNow) {
      try {
        const conn = d === undefined ? database.get() : d;
        live = !!(conn && conn.prepare('SELECT 1 FROM face_pack_pictures WHERE id = ?').get(id));
      } catch { live = false; }
    }
    if (!live) { try { fs.unlinkSync(filePath(id)); } catch { /* not written, or gone */ } }
  };
  try {
    await pictureFile.writeJpeg(jpeg, filePath(id), { timeout: timeoutMs });
  } catch {
    settle(db);
    throw notSaved();
  }
  // Locked or turned encrypted while ffmpeg wrote: no plain picture stays.
  if (secureAssets.enabled() || _locked()) {
    settle(db);
    throw Object.assign(new Error('Vault is locked. Unlock it first.'), { code: 'VAULT_LOCKED', status: 423 });
  }
  return { id, settle };
}

/**
 * Inside the caller's transaction: store a picture (JPEG bytes Vault itself
 * encoded) for a person who has none.
 *  - encrypted library: the row, then the bytes into the encrypted store (a
 *    failed write throws, so the transaction rolls back);
 *  - plain library with a ticket from prepare(): the row, with the id ffmpeg
 *    already wrote the whole file for;
 *  - plain library without one: throws PICTURE_NOT_SAVED and writes nothing
 *    (callers that must not fail check needsTicket() first).
 * @returns {number} the row id
 */
function putTx(db, personId, packId, jpeg, stamp, ticket = null) {
  if (!isEncoderJpeg(jpeg)) throw new Error('pack picture: not a JPEG from the encoder');
  const insertAt = (id) => db.prepare('INSERT INTO face_pack_pictures (id, person_id, pack_id, created_at) VALUES (?, ?, ?, ?)')
    .run(id, personId, packId, stamp);
  if (secureAssets.enabled()) {
    if (ticket && ticket.id != null) throw notSaved();   // written as a plain file, then the library turned encrypted
    const id = Number(db.prepare('INSERT INTO face_pack_pictures (person_id, pack_id, created_at) VALUES (?, ?, ?)')
      .run(personId, packId, stamp).lastInsertRowid);
    if (!secureAssets.put(MEDIA, kindOf(id), jpeg)) throw notSaved();
    return id;
  }
  if (ticket && ticket.id != null) {
    if (!pictureFile.isCompleteJpeg(filePath(ticket.id))) throw notSaved();
    insertAt(ticket.id);
    return ticket.id;
  }
  // A plain library and no file written by prepare(): ffmpeg is never run
  // here, inside the caller's synchronous transaction (it would hold the
  // server for as long as ffmpeg takes). The caller leaves this picture out
  // (needsTicket) or counts it as failed.
  throw notSaved();
}

/** Would putTx need a ticket from prepare() for this picture now? (a plain library) */
function needsTicket(ticket) {
  return !secureAssets.enabled() && !(ticket && ticket.id != null);
}

/** The JPEG for a person's picture, or null. */
function bytesFor(personId) {
  const r = rowOf(database.get(), personId);
  if (!r) return null;
  if (secureAssets.enabled()) return secureAssets.get(MEDIA, kindOf(r.id));
  let buf;
  try { buf = fs.readFileSync(filePath(r.id)); } catch { return null; }
  return pictureFile.isJpegBuffer(buf) ? buf : null;
}

/** Ids of every stored picture, by store. */
function storedIds() {
  const secure = [];
  try {
    for (const k of secureAssets.kindsWithPrefix(MEDIA, KIND_PREFIX)) {
      const m = /^face-pic-(\d+)$/.exec(k);
      if (m) secure.push(Number(m[1]));
    }
  } catch { /* store closed */ }
  const plain = [];
  let names = [];
  try { names = fs.readdirSync(dir()); } catch { /* no dir */ }
  for (const n of names) {
    const m = /^(\d+)\.jpg$/.exec(n);
    if (m) plain.push(Number(m[1]));
  }
  return { secure, plain, partials: names.filter(n => /^\d+\.jpg\.part-/.test(n)) };
}

/**
 * Delete stored bytes that no row points at any more (both stores). Cheap:
 * one indexed listing of media 0 and one directory read.
 * @returns {number} removed
 */
function sweep() {
  let live;
  try { live = new Set(database.get().prepare('SELECT id FROM face_pack_pictures').all().map(r => r.id)); } catch { return 0; }   // locked
  const { secure, plain, partials } = storedIds();
  let n = 0;
  for (const id of secure) {
    if (live.has(id)) continue;
    try { n += secureAssets.del(MEDIA, kindOf(id)); } catch { /* store gone */ }
  }
  if (ownedDir.isOwned(config.paths.thumbnailDir)) {
    for (const id of plain) {
      if (live.has(id) || _reserved.has(id)) continue;   // reserved: ffmpeg is writing it for a row about to land   // a live plain copy in an encrypted library is the migrator's to move
      try { fs.unlinkSync(filePath(id)); n++; } catch { /* absent */ }
    }
    for (const p of partials) { try { fs.unlinkSync(path.join(dir(), p)); } catch {} }
    if (!_reserved.size) { try { fs.rmdirSync(dir()); } catch { /* not empty, or absent */ } }   // a reservation is about to write there
  }
  return n;
}

let sweepTimer = null;
let sweepWaiters = [];
/** sweep() on the next turn: for callers inside a transaction (after it commits or rolls back). */
function sweepSoon() {
  if (sweepTimer) return;
  sweepTimer = setImmediate(() => {
    sweepTimer = null;
    try { sweep(); } catch { /* never breaks a write */ }
    const w = sweepWaiters; sweepWaiters = [];
    for (const fn of w) fn();
  });
}
/** Tests: resolves once a scheduled sweep ran. */
function idle() {
  if (!sweepTimer) return Promise.resolve();
  return new Promise((r) => sweepWaiters.push(r));
}

/** Inside a transaction: drop the rows of these people (bytes: sweepSoon). @returns {number} rows */
function deleteForPeopleTx(db, personIds) {
  let n = 0;
  const del = db.prepare('DELETE FROM face_pack_pictures WHERE person_id = ?');
  for (const id of personIds) n += del.run(id).changes;
  if (n) sweepSoon();
  return n;
}

/**
 * Inside a merge's transaction, after the faces moved: the merged person's
 * picture goes to the survivor only when the survivor has no cover (no
 * visible face of their own and no picture); otherwise it is deleted.
 * `hasFace(id)` answers for the survivor as the merge leaves it.
 */
function mergeTx(db, into, fromId, hasFace) {
  const pic = rowOf(db, fromId);
  if (!pic) return;
  if (!rowOf(db, into) && !hasFace(into)) {
    db.prepare('UPDATE face_pack_pictures SET person_id = ? WHERE id = ?').run(into, pic.id);
  } else {
    db.prepare('DELETE FROM face_pack_pictures WHERE id = ?').run(pic.id);
    sweepSoon();
  }
}

/**
 * "Delete all face data", after its transaction deleted every row: every
 * stored picture, both stores (whatever the rows said).
 */
function deleteAllBytes() {
  try { secureAssets.deleteKindPrefix(KIND_PREFIX); } catch { /* store disabled or closed */ }
  if (ownedDir.isOwned(config.paths.thumbnailDir)) {
    let names = [];
    try { names = fs.readdirSync(dir()); } catch { /* no dir */ }
    for (const n of names) {
      const m = /^(\d+)\.jpg(\.part-\d+)?$/.exec(n);
      if (m && !_reserved.has(Number(m[1]))) { try { fs.unlinkSync(path.join(dir(), n)); } catch {} }
    }
    if (!_reserved.size) { try { fs.rmdirSync(dir()); } catch { /* absent or not empty */ } }
  }
}

/**
 * Vault turned on with plain pictures on disk: move them into the encrypted
 * store, delete the plaintext only after the encrypted copy reads back
 * identical (secure-assets putVerified). Pictures whose row is gone go.
 */
function migratePlain() {
  if (!secureAssets.enabled() || !secureAssets.writable()) return 0;
  let names;
  try { names = fs.readdirSync(dir()); } catch { return 0; }
  if (!ownedDir.isOwned(config.paths.thumbnailDir)) return 0;
  let live;
  try { live = new Set(database.get().prepare('SELECT id FROM face_pack_pictures').all().map(r => r.id)); } catch { return 0; }
  let moved = 0;
  for (const name of names) {
    const full = path.join(dir(), name);
    const m = name.match(/^(\d+)\.jpg$/);
    if (m) {
      const id = Number(m[1]);
      if (_reserved.has(id)) continue;   // being written for a row about to land: prepare() sees the mode change and removes it
      if (!live.has(id)) { try { fs.unlinkSync(full); } catch {} continue; }
      let buf;
      try { buf = fs.readFileSync(full); } catch { continue; }
      if (!secureAssets.putVerified(MEDIA, kindOf(id), buf)) continue;
      moved++;
      try { fs.unlinkSync(full); } catch { /* retried next time */ }
    } else if (/^\d+\.jpg\.part-/.test(name)) {
      try { fs.unlinkSync(full); } catch {}
    }
  }
  if (!_reserved.size) { try { fs.rmdirSync(dir()); } catch { /* not empty */ } }
  if (moved) console.log(`[Faces] moved ${moved} people pack picture(s) into secure_assets.db, plaintext deleted`);
  return moved;
}
secureAssets.addDiskMigrator(migratePlain);

/** Tests: how many ids are reserved right now (0 once every ticket settled). */
function _reservedCount() { return _reserved.size; }

module.exports = {
  urlFor, prepare, putTx, needsTicket, _reservedCount, bytesFor, sweep, sweepSoon, idle, deleteForPeopleTx, mergeTx, deleteAllBytes, migratePlain,
  dir, filePath, kindOf, MEDIA, KIND_PREFIX, QUALITY,
};
