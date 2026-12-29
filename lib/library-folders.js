/**
 * Folders of the library: the Folder filter's condition (which files are in a
 * folder or below it) and the list its picker shows, with how many files each
 * folder holds, subfolders included.
 *
 * Paths follow lib/watchers/store.js: on Windows they compare without case,
 * and some older rows were recorded with forward slashes, so both spellings
 * of a folder are looked for.
 */

const path = require('path');
const database = require('./database');
const libraryIndex = require('./library-index');

const WIN = process.platform === 'win32';
const NC = WIN ? ' COLLATE NOCASE' : '';
const GRID_IN = "('video', 'audio', 'image', 'gif', 'mix')";

/** Longest folder path a query may carry (Windows long paths end at 32,767). */
const FOLDER_MAX = 32767;
/** Rows read in one go; other requests get a turn between two reads. */
const CHUNK = 20000;
/** After a change to the library, the last list is still served this long. */
const STALE_OK_MS = 15 * 1000;

/** A folder as typed or pasted: no quotes around it, no slash at its end ('' for none). */
function cleanFolder(text) {
  let s = String(text).trim();
  const quoted = /^"([^"]*)"$/.exec(s);
  if (quoted) s = quoted[1].trim();
  if (WIN) s = s.replace(/\//g, '\\');
  const cut = s.replace(WIN ? /\\+$/ : /\/+$/, '');
  // The top of a Linux disk is all slash: keep one.
  return cut || (s ? path.sep : '');
}

/** The filepath ranges [from, to) of everything below `folder` (cleanFolder's result). */
function folderRanges(folder) {
  const base = folder === path.sep ? '' : folder;
  const range = (b, sep) => [b + sep, b + String.fromCharCode(sep.charCodeAt(0) + 1)];
  const out = [range(base, path.sep)];
  if (WIN) out.push(range(base.replace(/\\/g, '/'), '/'));
  return out;
}

/** SQL for the ids of every file in `folder` or below it, with its parameters. */
function folderIdsSql(folder) {
  const ranges = folderRanges(folder);
  return {
    sql: ranges.map(() => `SELECT id FROM media WHERE filepath >= ?${NC} AND filepath < ?${NC}`).join(' UNION ALL '),
    params: ranges.flat(),
  };
}

// ── The list ──────────────────────────────────────────────────────────────

let cache = null;       // { db, version, at, all: Map(key → folder), roots }
let computing = null;   // { db, promise }

/** One spelling per folder: 'K:\\' keeps its slash, every other folder has none at the end. */
function tidy(dir) {
  const s = cleanFolder(dir);
  return WIN && /^[a-z]:$/i.test(s) ? s + '\\' : s;
}
// A to Z only, as the filter's NOCASE compares: each folder's count is then
// what picking it shows. Searching the list ignores case in every alphabet.
const keyOf = (dir) => (WIN ? dir.replace(/[A-Z]+/g, s => s.toLowerCase()) : dir);
const loose = (text) => (WIN ? text.toLowerCase() : text);

/** Read every path once, in short steps, and add the counts up the tree. */
async function build(db) {
  const version = libraryIndex.version(db);
  // Trashed files sit in the trash folder, and documents never show in the grid.
  const skip = new Set(db.prepare(`SELECT id FROM media
    WHERE media_type IS NULL OR media_type NOT IN ${GRID_IN} OR COALESCE(user_trashed, 0) <> 0`).pluck().all());
  const page = db.prepare(`SELECT filepath, id FROM media WHERE filepath > ? ORDER BY filepath LIMIT ${CHUNK}`).raw();
  const own = new Map();   // folder as stored → files directly in it
  let after = '';
  for (;;) {
    const rows = page.all(after);
    for (const [file, id] of rows) {
      if (skip.has(id)) continue;
      const cut = Math.max(file.lastIndexOf('/'), WIN ? file.lastIndexOf('\\') : -1);
      if (cut < 0) continue;
      const dir = file.slice(0, cut + 1);
      own.set(dir, (own.get(dir) || 0) + 1);
    }
    if (rows.length < CHUNK) break;
    after = rows[rows.length - 1][0];
    await new Promise(setImmediate);
  }

  const all = new Map();
  const roots = [];
  const folderFor = (dir) => {
    const key = keyOf(dir);
    let f = all.get(key);
    if (f) return f;
    const up = tidy(path.dirname(dir));
    f = { path: dir, name: up === dir ? dir : path.basename(dir), own: 0, count: 0, children: [], parent: null };
    all.set(key, f);
    if (up === dir || up === '.') roots.push(f);
    else { f.parent = folderFor(up); f.parent.children.push(f); }
    return f;
  };
  for (const [stored, n] of own) {
    const f = folderFor(tidy(stored));
    f.own += n;
    for (let up = f; up; up = up.parent) up.count += n;
  }
  return { db, version, at: Date.now(), all, roots };
}

async function current() {
  const db = database.get();
  if (cache && cache.db === db) {
    if (cache.version === libraryIndex.version(db) || Date.now() - cache.at < STALE_OK_MS) return cache;
  }
  if (!computing || computing.db !== db) {
    const job = { db };
    job.promise = build(db).then((built) => {
      // Locked or reset meanwhile: answer this request, keep nothing.
      if (computing === job) cache = built;
      return built;
    }).finally(() => { if (computing === job) computing = null; });
    computing = job;
  }
  return computing.promise;
}

const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
const row = (f) => ({ path: f.path, name: f.name, count: f.count, subfolders: f.children.length });

/** Folders that only lead to one other folder are passed over: K:\ > K:\Media > its folders. */
function passThrough(f) {
  while (!f.own && f.children.length === 1) f = f.children[0];
  return f;
}

/**
 * GET /api/library/folders.
 *   q      folders whose path contains it, those whose name does first
 *   under  the folders directly in this one
 *   none   the tops of the library
 * `up` is where Back goes from `under` ('' for the tops).
 * `total` is how many there are; `folders` holds at most `limit`.
 */
async function folders({ q = '', under = '', limit = 200 } = {}) {
  const { all, roots } = await current();
  let list;
  let up = '';
  const needle = loose(cleanFolder(q));
  if (needle) {
    const inName = [];
    const inPath = [];
    for (const f of all.values()) {
      const key = loose(f.path);
      if (!key.includes(needle)) continue;
      (key === needle || loose(f.name).includes(needle) ? inName : inPath).push(f);
    }
    const order = (a, b) => a.path.length - b.path.length || (a.path < b.path ? -1 : 1);
    list = inName.sort(order).concat(inPath.sort(order));
  } else if (under) {
    const f = all.get(keyOf(tidy(under)));
    list = f ? f.children.slice().sort(byName) : [];
    if (f && f.parent && !roots.some(r => passThrough(r) === f)) up = f.parent.path;
  } else {
    list = roots.map(passThrough).sort(byName);
    // One top folder alone says nothing: show what is in it too.
    if (list.length === 1) list = list.concat(list[0].children.slice().sort(byName));
  }
  return { total: list.length, up, folders: list.slice(0, limit).map(row) };
}

/** The library was locked or swapped: no paths stay in memory. */
function reset() { cache = null; computing = null; }

module.exports = { cleanFolder, folderIdsSql, folders, reset, FOLDER_MAX };
