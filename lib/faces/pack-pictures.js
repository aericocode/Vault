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
 * Writes: putTx() inside the importer's transaction writes the row and the
 * bytes; a rollback leaves bytes with no row, which sweep() deletes. Every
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

/** Write bytes for row `id`. @returns {boolean} written */
function putBytes(id, jpeg) {
  if (secureAssets.enabled()) return secureAssets.put(MEDIA, kindOf(id), jpeg);
  // Same rule as face crops: never write into a thumbnails dir Vault does not own.
  if (!ownedDir.ensureManaged(config.paths.thumbnailDir, 'thumbs')) return false;
  fs.mkdirSync(dir(), { recursive: true });
  const dest = filePath(id);
  const tmp = `${dest}.part-${process.pid}`;
  fs.writeFileSync(tmp, jpeg);
  fs.renameSync(tmp, dest);
  return true;
}

/**
 * Inside the caller's transaction: store a picture (JPEG bytes Vault itself
 * encoded) for a person who has none. The row and then the bytes; a failed
 * write throws, so the transaction rolls back (sweep() then removes any bytes
 * written for rows that never committed).
 * @returns {number} the row id
 */
function putTx(db, personId, packId, jpeg, stamp) {
  if (!Buffer.isBuffer(jpeg) || jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) throw new Error('pack picture: not a JPEG from the encoder');
  const id = Number(db.prepare('INSERT INTO face_pack_pictures (person_id, pack_id, created_at) VALUES (?, ?, ?)')
    .run(personId, packId, stamp).lastInsertRowid);
  if (!putBytes(id, jpeg)) {
    throw Object.assign(new Error('The face picture could not be saved.'), { status: 500, code: 'PICTURE_NOT_SAVED' });
  }
  return id;
}

/** The JPEG for a person's picture, or null. */
function bytesFor(personId) {
  const r = rowOf(database.get(), personId);
  if (!r) return null;
  if (secureAssets.enabled()) return secureAssets.get(MEDIA, kindOf(r.id));
  try { return fs.readFileSync(filePath(r.id)); } catch { return null; }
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
      if (live.has(id)) continue;   // a live plain copy in an encrypted library is the migrator's to move
      try { fs.unlinkSync(filePath(id)); n++; } catch { /* absent */ }
    }
    for (const p of partials) { try { fs.unlinkSync(path.join(dir(), p)); } catch {} }
    try { fs.rmdirSync(dir()); } catch { /* not empty, or absent */ }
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
    for (const n of names) if (/^\d+\.jpg(\.part-\d+)?$/.test(n)) { try { fs.unlinkSync(path.join(dir(), n)); } catch {} }
    try { fs.rmdirSync(dir()); } catch { /* absent or not empty */ }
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
  try { fs.rmdirSync(dir()); } catch { /* not empty */ }
  if (moved) console.log(`[Faces] moved ${moved} people pack picture(s) into secure_assets.db, plaintext deleted`);
  return moved;
}
secureAssets.addDiskMigrator(migratePlain);

module.exports = {
  urlFor, putTx, bytesFor, sweep, sweepSoon, idle, deleteForPeopleTx, mergeTx, deleteAllBytes, migratePlain,
  dir, filePath, kindOf, MEDIA, KIND_PREFIX, QUALITY,
};
