/**
 * A person in a file without a face (Import from Stash, 2026-12-08).
 *
 * Vault links a person to a file through a face it found
 * (face_groups.cluster_id = face_people.id). media_people is the other way:
 * the user or an import says "this person is in this file", no face needed.
 * Wherever Vault answers "files of this person" or "people in this file"
 * (people.js stats, list, files; service.js fileFaces; studios.js; the
 * library's name search) a link counts like a face, and a file with both
 * counts once.
 *
 * Nothing here starts background work (no sorting, no name matching, no face
 * scan). Writes move store.bumpLinks(), which the people stats, lists and the
 * library's name search follow.
 *
 * The table's upkeep lives where the rows go: a deleted file
 * (store.cleanupForMedia), a deleted person (a trigger on face_people, so
 * every path that deletes people takes their links), a merge
 * (people.js mergeInto moves them to the survivor).
 */

const database = require('../database');
const details = require('../detail-fields');
const store = require('./store');

const MAX_NAME = 120;          // people.js cleanName
const SOURCE_MAX = 40;
const CHUNK = 500;

function httpError(status, code, message, extra = {}) {
  return Object.assign(new Error(message), { status, code }, extra);
}
const nowIso = () => new Date().toISOString();
// Faces' own stored name key (people.js nameKey); matching uses labelKey, as people packs do.
const faceNameKey = (name) => String(name).trim().toLowerCase();

/** Is there any link at all? One index probe: the guard that keeps link reads out of libraries with none. */
function hasAny(db = database.get()) {
  return !!db.prepare('SELECT 1 FROM media_people LIMIT 1').get();
}

/**
 * Is any named person in a file without a face? Then their people pages work
 * with face search off or its models missing (faces-routes.js requirePeople,
 * the page's people-only mode): an import or the user put them there, and
 * none of it needs a face model. One short read.
 */
function namedLinked(db = database.get()) {
  return !!db.prepare(`SELECT 1 FROM media_people mp JOIN face_people p ON p.id = mp.person_id
    WHERE p.name IS NOT NULL LIMIT 1`).get();
}

/*
 * The link rows that add a file to a person's counts: the file is not in the
 * trash, and the person has no visible face in it (that file is counted by
 * the face already). Same rules as people.js VISIBLE. Read through the
 * file's faces (a few), never the person's (thousands for a big person).
 */
const NO_FACE = `NOT EXISTS (SELECT 1 FROM face_groups g INDEXED BY idx_face_groups_media WHERE g.media_id = mp.media_id AND g.cluster_id = mp.person_id
  AND g.hidden = 0 AND g.model = m.faces_model)`;

/* ── Finding or making a person ───────────────────────────────────────── */

let nameIndex = null;   // { db, uv, map: labelKey -> person id (lowest) }

/** labelKey -> person id over every named person, kept in step with our own inserts. */
function nameMap(db) {
  const uv = store.peopleUserVersion();
  if (nameIndex && nameIndex.db === db && nameIndex.uv === uv) return nameIndex.map;
  const map = new Map();
  for (const r of db.prepare('SELECT id, name FROM face_people WHERE name IS NOT NULL ORDER BY id').iterate()) {
    const k = details.labelKey(r.name);
    if (k && !map.has(k)) map.set(k, r.id);
  }
  nameIndex = { db, uv, map };
  return map;
}

const cut = (s, max) => (s.length > max ? s.slice(0, max).trim() : s);

/** Free text cut to fit (never refused for its length): string or null. */
function fitText(v, max = details.MAX_TEXT) {
  if (v == null) return null;
  const s = cut(String(v).trim(), max);
  return s || null;
}

/** Other names as a list or text: each cleaned and cut, the name itself and repeats left out, as many as fit. */
function fitAliases(v, name) {
  if (v == null) return null;
  const parts = Array.isArray(v) ? v : String(v).split(/[,\r\n]/);
  const seen = new Set([details.labelKey(name)]);
  const out = [];
  let len = 0;
  for (const p of parts) {
    if (p == null) continue;
    const s = cut(details.cleanLabel(p), details.MAX_NAME);
    const k = details.labelKey(s);
    if (!s || seen.has(k)) continue;
    const next = len + (out.length ? 1 : 0) + s.length;
    if (next > details.MAX_TEXT) break;
    seen.add(k);
    out.push(s);
    len = next;
  }
  return out.length ? details.cleanAliases(out) : null;
}

/** Links: whole http(s) addresses only (others are dropped), repeats left out, as many as fit. */
function fitUrls(v) {
  if (v == null) return null;
  const parts = Array.isArray(v) ? v : String(v).split(/\r?\n/);
  const out = [];
  let len = 0;
  for (const p of parts) {
    if (p == null) continue;
    const s = String(p).trim();
    if (!s || out.includes(s) || !details.validUrl(s)) continue;
    const next = len + (out.length ? 1 : 0) + s.length;
    if (next > details.MAX_TEXT) break;
    out.push(s);
    len = next;
  }
  return out.length ? details.cleanUrls(out) : null;
}

const orNull = (fn) => { try { return fn(); } catch { return null; } };

/**
 * The person called `details.name` (same name by labelKey, as people packs
 * match: spaces, letter case and look-alike letters do not count), or a new
 * named person with no faces made from these details. An existing person is
 * returned exactly as they are: nothing of theirs is ever changed here.
 *
 * Imported text is cleaned the way the person editor cleans it, and cut to
 * fit rather than refused: a name over 120 characters, other names, links,
 * description, notes and measurements over their limits are shortened; a
 * link that is not a whole web address, a birth date or year Vault cannot
 * read, and an end year without a start (or before it) are left out.
 *
 * @param {object} d
 * @param {string} d.name required
 * @param {string[]|string} [d.aliases] other names (a list, or text split on commas and lines)
 * @param {string[]|string} [d.urls] links (a list, or one per line)
 * @param {string} [d.description]
 * @param {string} [d.notes]
 * @param {string} [d.born] 'YYYY' | 'YYYY-MM' | 'YYYY-MM-DD'
 * @param {number} [d.yearStart]
 * @param {number} [d.yearEnd]
 * @param {boolean} [d.favorite]
 * @param {string} [d.measurements]
 * @returns {{ id: number, created: boolean }}
 */
function ensurePerson(d = {}) {
  if (!d || typeof d !== 'object') throw httpError(400, 'BAD_REQUEST', 'details must be an object');
  const name = cut(details.cleanLabel(d.name == null ? '' : String(d.name)), MAX_NAME);
  if (!name) throw httpError(400, 'BAD_NAME', 'A person needs a name.');
  const db = database.get();
  const key = details.labelKey(name);
  const exact = db.prepare('SELECT id FROM face_people WHERE name_key = ? ORDER BY id LIMIT 1').get(faceNameKey(name));
  if (exact) return { id: exact.id, created: false };
  const map = nameMap(db);
  if (map.has(key) && db.prepare('SELECT 1 FROM face_people WHERE id = ?').get(map.get(key))) {
    return { id: map.get(key), created: false };
  }

  const aliases = fitAliases(d.aliases, name);
  const urls = fitUrls(d.urls);
  const description = fitText(d.description);
  const notes = fitText(d.notes);
  const measurements = d.measurements == null ? null
    : orNull(() => details.cleanMeasurements(cut(String(d.measurements).replace(/\s+/g, ' ').trim(), details.MAX_MEASUREMENTS)));
  const born = d.born == null ? null : orNull(() => details.cleanBorn(String(d.born)));
  let ys = d.yearStart == null ? null : orNull(() => details.cleanYear(Number(d.yearStart), 'yearStart'));
  let ye = d.yearEnd == null ? null : orNull(() => details.cleanYear(Number(d.yearEnd), 'yearEnd'));
  if (ye != null && (ys == null || ye < ys)) ye = null;
  const favorite = d.favorite === true || d.favorite === 1 ? 1 : 0;

  const stamp = nowIso();
  const id = Number(db.prepare(`INSERT INTO face_people (name, name_key, aliases, urls, description, notes, born, year_start, year_end,
    measurements, favorite, hidden, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`)
    .run(name, faceNameKey(name), aliases, urls, description, notes, born, ys, ye, measurements, favorite, stamp, stamp).lastInsertRowid);
  // A named person with no face changes no face's person: the sorting job's
  // centroids stay valid (only the lists and caches move).
  store.bumpPeople({ membership: false });
  map.set(key, id);
  nameIndex = { db, uv: store.peopleUserVersion(), map };
  return { id, created: true };
}

/* ── Links ────────────────────────────────────────────────────────────── */

function cleanIds(mediaIds) {
  if (!Array.isArray(mediaIds)) throw httpError(400, 'BAD_IDS', 'mediaIds must be a list of media ids');
  return [...new Set(mediaIds.filter(id => Number.isInteger(id) && id > 0))];
}

function requirePerson(db, personId) {
  if (!Number.isInteger(personId) || !db.prepare('SELECT 1 FROM face_people WHERE id = ?').get(personId)) {
    throw httpError(404, 'NOT_FOUND', 'person not found');
  }
}

/**
 * Say this person is in these files. Idempotent: a file already linked keeps
 * its first source and date; ids with no file are skipped. One transaction,
 * in chunks, so tens of thousands of ids are fine.
 *
 * The user's word wins: a pair the user took off (removeFromFiles, "Not this
 * person": media_people_removed) is never linked again by any other source
 * (an import re-run); it counts in `blocked`. source 'user' (the user adding
 * the person to the file by hand) clears that mark and links.
 * @param {number} personId
 * @param {number[]} mediaIds
 * @param {string} [source] who said so: 'user', 'stash', ... (40 characters at most)
 * @returns {{ added: number, skipped: number, blocked: number }} skipped includes blocked
 */
function linkFiles(personId, mediaIds, source = 'user') {
  const db = database.get();
  const ids = cleanIds(mediaIds);
  const src = String(source == null ? 'user' : source).trim().slice(0, SOURCE_MAX) || 'user';
  requirePerson(db, personId);
  if (!ids.length) return { added: 0, skipped: 0, blocked: 0 };
  const stamp = nowIso();
  const byUser = src === 'user';
  const ins = db.prepare(`INSERT OR IGNORE INTO media_people (media_id, person_id, source, created_at)
    SELECT j.value, ?, ?, ? FROM json_each(?) j WHERE EXISTS (SELECT 1 FROM media WHERE id = j.value)
    ${byUser ? '' : 'AND NOT EXISTS (SELECT 1 FROM media_people_removed r WHERE r.media_id = j.value AND r.person_id = ?)'}`);
  const unmark = db.prepare('DELETE FROM media_people_removed WHERE person_id = ? AND media_id IN (SELECT value FROM json_each(?))');
  const marked = db.prepare(`SELECT COUNT(*) AS n FROM media_people_removed WHERE person_id = ?
    AND media_id IN (SELECT value FROM json_each(?)) AND NOT EXISTS
    (SELECT 1 FROM media_people mp WHERE mp.media_id = media_people_removed.media_id AND mp.person_id = media_people_removed.person_id)`);
  const out = db.transaction(() => {
    let n = 0, blocked = 0, unmarked = 0;
    for (let i = 0; i < ids.length; i += CHUNK) {
      const chunk = JSON.stringify(ids.slice(i, i + CHUNK));
      if (byUser) { unmarked += unmark.run(personId, chunk).changes; n += ins.run(personId, src, stamp, chunk).changes; }
      else { blocked += marked.get(personId, chunk).n; n += ins.run(personId, src, stamp, chunk, personId).changes; }
    }
    // The person changed (a people pack's Take out then keeps them, as for any
    // person used since); their details stay as they are.
    if (n) db.prepare('UPDATE face_people SET updated_at = ? WHERE id = ?').run(stamp, personId);
    return { n, blocked, unmarked };
  })();
  if (out.n || out.unmarked) store.bumpLinks();
  return { added: out.n, skipped: ids.length - out.n, blocked: out.blocked };
}

/**
 * The user's "this person is not in these files": their links to these files
 * go, and each file (that exists) is marked so no import links the pair again
 * (linkFiles). Faces are not touched (people.js / service.js "Not this person"
 * does those). The removed link rows come back for an Undo (restoreLinks).
 * @returns {{ removed: number, links: { mediaId: number, source: string, createdAt: string }[] }}
 */
function removeFromFiles(personId, mediaIds) {
  const db = database.get();
  const ids = cleanIds(mediaIds);
  requirePerson(db, personId);
  if (!ids.length) return { removed: 0, links: [] };
  const read = db.prepare('SELECT media_id, source, created_at FROM media_people WHERE person_id = ? AND media_id IN (SELECT value FROM json_each(?))');
  const del = db.prepare('DELETE FROM media_people WHERE person_id = ? AND media_id IN (SELECT value FROM json_each(?))');
  const mark = db.prepare(`INSERT OR IGNORE INTO media_people_removed (media_id, person_id, removed_at)
    SELECT j.value, ?, ? FROM json_each(?) j WHERE EXISTS (SELECT 1 FROM media WHERE id = j.value)`);
  const stamp = nowIso();
  const out = db.transaction(() => {
    const links = [];
    let marked = 0;
    for (let i = 0; i < ids.length; i += CHUNK) {
      const chunk = JSON.stringify(ids.slice(i, i + CHUNK));
      for (const r of read.all(personId, chunk)) links.push({ mediaId: r.media_id, source: r.source, createdAt: r.created_at });
      del.run(personId, chunk);
      marked += mark.run(personId, stamp, chunk).changes;
    }
    if (links.length) db.prepare('UPDATE face_people SET updated_at = ? WHERE id = ?').run(stamp, personId);
    return { links, marked };
  })();
  if (out.links.length || out.marked) store.bumpLinks();
  return { removed: out.links.length, links: out.links };
}

/**
 * The Undo of removeFromFiles: the marks on these files go and the links come
 * back as they were (source and date), for files still in the library.
 * @param {number} personId
 * @param {{ mediaId: number, source: string, createdAt: string }[]} links
 * @param {number[]} [mediaIds] files whose mark goes too (default: the links' files)
 * @returns {{ restored: number }}
 */
function restoreLinks(personId, links, mediaIds = null) {
  const db = database.get();
  requirePerson(db, personId);
  const list = Array.isArray(links) ? links : [];
  const ids = cleanIds(mediaIds || list.map(l => l.mediaId));
  const unmark = db.prepare('DELETE FROM media_people_removed WHERE person_id = ? AND media_id = ?');
  const ins = db.prepare(`INSERT OR IGNORE INTO media_people (media_id, person_id, source, created_at)
    SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM media WHERE id = ?)`);
  const restored = db.transaction(() => {
    for (const id of ids) unmark.run(personId, id);
    let n = 0;
    for (const l of list) {
      if (!Number.isInteger(l.mediaId)) continue;
      n += ins.run(l.mediaId, personId, String(l.source || 'user').slice(0, SOURCE_MAX), String(l.createdAt || nowIso()), l.mediaId).changes;
    }
    if (n) db.prepare('UPDATE face_people SET updated_at = ? WHERE id = ?').run(nowIso(), personId);
    return n;
  })();
  store.bumpLinks();
  return { restored };
}

/**
 * Take these files' links to this person away (faces are not touched).
 * @returns {{ removed: number }}
 */
function unlinkFiles(personId, mediaIds) {
  const db = database.get();
  const ids = cleanIds(mediaIds);
  requirePerson(db, personId);
  if (!ids.length) return { removed: 0 };
  const del = db.prepare('DELETE FROM media_people WHERE person_id = ? AND media_id IN (SELECT value FROM json_each(?))');
  const removed = db.transaction(() => {
    let n = 0;
    for (let i = 0; i < ids.length; i += CHUNK) n += del.run(personId, JSON.stringify(ids.slice(i, i + CHUNK))).changes;
    if (n) db.prepare('UPDATE face_people SET updated_at = ? WHERE id = ?').run(nowIso(), personId);
    return n;
  })();
  if (removed) store.bumpLinks();
  return { removed };
}

/* ── Reads ────────────────────────────────────────────────────────────── */

/** Files the user took this person off (removeFromFiles), by id. */
function removedFilesOf(personId) {
  return database.get().prepare('SELECT media_id FROM media_people_removed WHERE person_id = ? ORDER BY media_id').pluck().all(personId);
}

/**
 * The files linked to this person (trashed ones too, with trashed: true), by id.
 * @returns {{ mediaId: number, source: string, createdAt: string, trashed: boolean }[]}
 */
function filesOf(personId) {
  return database.get().prepare(`SELECT mp.media_id, mp.source, mp.created_at, COALESCE(m.user_trashed, 0) AS t
    FROM media_people mp JOIN media m ON m.id = mp.media_id WHERE mp.person_id = ? ORDER BY mp.media_id`).all(personId)
    .map(r => ({ mediaId: r.media_id, source: r.source, createdAt: r.created_at, trashed: !!r.t }));
}

/**
 * The people linked to this file, by name (unnamed last).
 * @returns {{ personId: number, name: string|null, hidden: boolean, source: string, createdAt: string }[]}
 */
function peopleOf(mediaId) {
  return database.get().prepare(`SELECT p.id, p.name, p.hidden, mp.source, mp.created_at
    FROM media_people mp JOIN face_people p ON p.id = mp.person_id WHERE mp.media_id = ?
    ORDER BY p.name IS NULL, p.name_key, p.id`).all(mediaId)
    .map(r => ({ personId: r.id, name: r.name ?? null, hidden: !!r.hidden, source: r.source, createdAt: r.created_at }));
}

/**
 * Per person, the linked files that are not in the trash and hold no visible
 * face of theirs (what the links add to the face counts). Range: person ids
 * lo <= id < hi (people.js personRanges), or every person.
 * @returns {Map<number, { files: number, videos: number, addedAt: string|null }>}
 */
function extraStats(db, range = null) {
  const out = new Map();
  if (!hasAny(db)) return out;
  const sql = `SELECT mp.person_id AS pid, COUNT(*) AS files,
      COUNT(CASE WHEN m.media_type = 'video' THEN 1 END) AS videos, MAX(mp.created_at) AS addedAt
    FROM media_people mp JOIN media m ON m.id = mp.media_id
    WHERE m.user_trashed = 0${range ? ' AND mp.person_id >= @lo AND mp.person_id < @hi' : ''} AND ${NO_FACE}
    GROUP BY mp.person_id`;
  for (const r of db.prepare(sql).iterate(range ? { lo: range[0], hi: range[1] } : {})) {
    out.set(r.pid, { files: r.files, videos: r.videos, addedAt: r.addedAt });
  }
  return out;
}

module.exports = {
  SOURCE_MAX, NO_FACE,
  ensurePerson, linkFiles, unlinkFiles, removeFromFiles, restoreLinks, removedFilesOf, filesOf, peopleOf, hasAny, namedLinked, extraStats,
};
