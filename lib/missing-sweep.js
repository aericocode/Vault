/**
 * The missing-files sweep: which library files are not on disk right now.
 * Feeds the "N files are missing" banner (GET /api/library/missing-count) and
 * keeps media.missing_since (the Missing filter and tile tag) in agreement
 * with it.
 *
 * Built so it never holds the server:
 *   - rows are read a page at a time by id (PAGE rows, one short read each);
 *   - every existence check runs in a worker thread (lib/exists-check.js),
 *     with a timeout, so an unreachable network share cannot freeze anything;
 *   - rows are grouped by volume (C:, \\server\share). The first look at a
 *     volume decides: a volume that is not there, or does not answer in
 *     time, is skipped for this sweep, and nothing on it is marked;
 *   - the automatic sweeps (after start, every half hour) do not touch
 *     network or removable drives at all (week 3 brings their Offline state);
 *   - rows below a watched folder that is offline, or whose folder is not
 *     there, are left as they are (a missing folder marks nothing);
 *   - writes go a slice at a time, each naming the path it was decided for.
 *
 * The count it returns is the rows it judged missing plus the rows it left
 * alone that were already marked, so the banner and the filter agree.
 */

const fs = require('fs');
const path = require('path');
const { ExistsChecker } = require('./exists-check');
const { CASE_INSENSITIVE_PATHS } = require('./platform');

const PAGE = 2000;
const WRITE_SLICE = 500;
const PROBE_MS = 3000;          // first look at a volume
const BATCH_MS = 15000;         // a batch of checks on a volume that answered
const DRIVE_TYPES_TTL_MS = 10 * 60 * 1000;
const WIN = process.platform === 'win32';
const LINUX = process.platform === 'linux';
const yieldNow = () => new Promise(resolve => setImmediate(resolve));

/** Forward slashes as backslashes on Windows (rows recorded either way). */
const norm = (p) => (WIN ? String(p).replace(/\//g, '\\') : String(p));

/* ── Linux mounts ─────────────────────────────────────────────────────────
   Linux has no drive letters: a USB drive is a folder that is there while it
   is mounted, under /media/<user>/<label> (Ubuntu, Debian), /run/media/<user>/
   <label> (Fedora, Arch) or /mnt/<name>. Unplugged, its files simply do not
   exist, and without this every row on it would be marked missing.

   So the volume of a path is the mount it is on: the longest mount point in
   /proc/mounts that holds it, at any depth (/mnt/disks/usb1, /media/Disk).
   A path under one of those places whose mount is not under one of them
   (only / or /run holds it) is on a disk that is not mounted now. That is
   offline, like a Windows drive that is not there: skipped, nothing on it
   marked. A folder made there by hand looks the same and is never marked
   either; leaving a real folder alone is the safe mistake. */

const NETWORK_FS = new Set(['nfs', 'nfs4', 'cifs', 'smb3', 'smbfs', 'sshfs', 'fuse.sshfs', 'davfs', 'fuse.rclone', 'afs', 'ceph', 'glusterfs']);

/** The place removable and extra disks are mounted that holds this path (/media, /run/media/<user>, /mnt), or null. */
function removableRoot(p) {
  const m = /^(\/run\/media\/[^/]+|\/media|\/mnt)(\/|$)/.exec(String(p));
  return m ? m[1] : null;
}

/**
 * The name an unmounted disk goes by for a path under a removable root: the
 * folder its disk would be mounted on (/media/<user>/<label> or /media/<label>,
 * /run/media/<user>/<label>, /mnt/<name>), never the file itself. Null for a
 * file right in the root (/media/a.mp4), which is on the root disk.
 */
function unmountedSlot(p) {
  const s = String(p);
  const root = removableRoot(s);
  if (!root || s.length <= root.length + 1) return null;
  const parts = s.slice(root.length + 1).split('/');
  const keep = parts.slice(0, Math.min(root === '/media' ? 2 : 1, parts.length - 1));
  return keep.length ? `${root}/${keep.join('/')}` : null;
}

/** /proc/mounts as [{ dir, type }]; [] when it cannot be read. Octal escapes (\040 for a space) decoded. */
function readMounts(text) {
  try {
    if (text == null) text = fs.readFileSync('/proc/mounts', 'utf8');
  } catch { return []; }
  const unescape = (s) => s.replace(/\\([0-7]{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)));
  return String(text).split('\n').filter(Boolean).map((line) => {
    const f = line.split(' ');
    return { dir: unescape(f[1] || ''), type: f[2] || '' };
  }).filter(m => m.dir.startsWith('/'));
}

/**
 * The volume of a path on Linux: the longest mount point that holds it. For a
 * path under /media, /run/media/<user> or /mnt whose mount is not under there
 * too, the folder its disk would be mounted on (linuxOffline() says that is
 * offline). '/' when nothing else fits, /proc/mounts unread included.
 * autofs entries are left out: one alone means the disk is not mounted yet.
 */
function linuxVolumeOf(p, mounts) {
  const s = String(p);
  let best = null;
  for (const m of mounts) {
    if (m.type === 'autofs') continue;
    const holds = m.dir === '/' || s === m.dir || s.startsWith(m.dir + '/');
    if (holds && (!best || m.dir.length > best.length)) best = m.dir;
  }
  if (removableRoot(s) && !(best && removableRoot(best + '/'))) return unmountedSlot(s) || best || '/';
  return best || '/';
}

/** 'C:' or '\\server\share' (Windows), the mount point that holds the path (Linux), or '/'. */
function volumeOf(p, mounts = null) {
  const s = norm(p);
  if (LINUX) return linuxVolumeOf(s, mounts || readMounts());
  if (!WIN) return '/';
  const unc = /^\\\\[^\\]+\\[^\\]+/.exec(s);
  if (unc) return unc[0].toLowerCase();
  const d = /^[A-Za-z]:/.exec(s);
  return d ? d[0].toUpperCase() : null;
}
const isUnc = (vol) => !!vol && vol.startsWith('\\\\');
const volumeRoot = (vol) => (isUnc(vol) ? vol + '\\' : vol === '/' || !WIN ? vol : vol + '\\');

/**
 * Linux: a volume that is not a mount point is the folder of a disk that is
 * not mounted (linuxVolumeOf() gives one only for that), so it is offline.
 * Whether the folder is there, empty or not, does not matter: an unplugged
 * disk often leaves its empty folder behind.
 */
function linuxOffline(vol, mounts) {
  return LINUX && vol !== '/' && !mounts.some(m => m.dir === vol && m.type !== 'autofs');
}

/* Windows drive types (Win32_LogicalDisk): 2 removable, 3 local, 4 network, 5 CD.
   Linux: the same numbers for the mount points volumeOf() gives, from
   /proc/mounts: /media and /run/media are removable, network file systems 4. */
let _driveTypes = { at: 0, map: new Map() };
async function driveTypes() {
  if (LINUX) {
    const map = new Map();
    for (const m of readMounts()) {
      if (m.type === 'autofs') continue;
      map.set(m.dir, NETWORK_FS.has(m.type) ? 4 : /^\/(run\/)?media\//.test(m.dir) ? 2 : 3);
    }
    return map;
  }
  if (!WIN) return new Map();
  if (Date.now() - _driveTypes.at < DRIVE_TYPES_TTL_MS) return _driveTypes.map;
  const map = new Map();
  try {
    const { execFile } = require('child_process');
    const out = await new Promise((resolve) => {
      execFile('powershell', ['-NoProfile', '-Command',
        'Get-CimInstance Win32_LogicalDisk | Select-Object DeviceID,DriveType | ConvertTo-Json -Compress'],
      { windowsHide: true, timeout: 10000 }, (err, stdout) => resolve(err ? '' : String(stdout)));
    });
    let list = out ? JSON.parse(out) : [];
    if (!Array.isArray(list)) list = [list];
    for (const d of list) if (d && d.DeviceID) map.set(String(d.DeviceID).toUpperCase(), Number(d.DriveType));
  } catch { /* unknown: every drive counts as local */ }
  _driveTypes = { at: Date.now(), map };
  return map;
}

/** Network or removable: not swept automatically (week 3). */
function isRemoteOrRemovable(vol, types) {
  if (isUnc(vol)) return true;
  const t = types.get(vol);
  return t === 2 || t === 4 || t === 5;
}

/* ── Reading the rows ──────────────────────────────────────────────────────
   filepath is the media table's second column, but user_trashed and
   missing_since sit far down the row, past the long text columns
   (description, transcription), which usually spill into overflow pages.
   Reading them walks every row's overflow chain: about four times the pages
   of filepath alone, a minute of disk on a cold slow drive at 80k files.
   So a page is read by id with filepath only, and the trashed and missing
   ids of the same id range come from their partial indexes (rowids only,
   nothing read from the rows): idx_media_flag_trashed holds exactly the rows
   with COALESCE(user_trashed, 0) <> 0, idx_media_flag_missing2 exactly the
   rows with missing_since set. The rows kept, their order and their missing
   state are the same as the one query that read the columns; a library
   without those indexes (built in the background on a big one) reads them
   the old way. A page holds PAGE rows before the trashed ones are dropped. */

const _hasIndex = new WeakMap();
function hasIndexes(db) {
  let v = _hasIndex.get(db);
  if (v === undefined) {
    const n = db.prepare("SELECT count(*) FROM sqlite_master WHERE type = 'index' AND name IN ('idx_media_flag_trashed', 'idx_media_flag_missing2')").pluck().get();
    v = n === 2;
    _hasIndex.set(db, v);
  }
  return v;
}

function readPage(db, after) {
  if (!hasIndexes(db)) {
    return db.prepare(`SELECT id, filepath, missing_since FROM media
        WHERE id > ? AND COALESCE(user_trashed, 0) = 0 ORDER BY id LIMIT ?`).all(after, PAGE);
  }
  return db.prepare('SELECT id, filepath FROM media WHERE id > ? ORDER BY id LIMIT ?').all(after, PAGE);
}

/** Rows (lo, hi] that are not trashed, each with missing_since (set or null). */
function keepUntrashed(db, page, lo, hi) {
  if (!hasIndexes(db)) return page;
  const trashed = new Set(db.prepare(`SELECT id FROM media INDEXED BY idx_media_flag_trashed
      WHERE COALESCE(user_trashed, 0) <> 0 AND id > ? AND id <= ?`).pluck().all(lo, hi));
  const missing = new Set(db.prepare(`SELECT id FROM media INDEXED BY idx_media_flag_missing2
      WHERE missing_since IS NOT NULL AND id > ? AND id <= ?`).pluck().all(lo, hi));
  const out = [];
  for (const r of page) {
    if (trashed.has(r.id)) continue;
    out.push({ id: r.id, filepath: r.filepath, missing_since: missing.has(r.id) ? 1 : null });
  }
  return out;
}

/**
 * The missing count as the library already knows it, with no file looked at:
 * rows not trashed that are marked missing (what the last sweep and the
 * watchers wrote). The same rule as a sweep's count when nothing changed on
 * disk since. Partial indexes only. null when they are not built yet.
 */
function knownCount(db) {
  if (!hasIndexes(db)) return null;
  return db.prepare(`SELECT count(*) FROM media INDEXED BY idx_media_flag_missing2
      WHERE missing_since IS NOT NULL AND id NOT IN (SELECT id FROM media INDEXED BY idx_media_flag_trashed
        WHERE COALESCE(user_trashed, 0) <> 0)`).pluck().get();
}

/**
 * One sweep.
 * @param {object} o
 * @param {Function} o.getDb          () -> better-sqlite3 connection (throws when locked)
 * @param {Function} o.stopped        () -> true to stop (lock, invalidation, migrate)
 * @param {object}   o.store          lib/watchers/store.js (markMissing / clearMissing)
 * @param {boolean} [o.auto]          the automatic sweep: skip network and removable drives
 * @param {string[]} [o.holdRoots]    watched folders to leave alone (offline)
 * @param {string[]} [o.watchedRoots] watched folders: any that is not there is left alone too
 * @param {ExistsChecker} [o.checker] tests may pass a fake ({ check(paths, ms) })
 * @param {Map} [o.types]             drive types (tests)
 * @param {Array} [o.mounts]          Linux mounts as readMounts() gives them (tests)
 * @returns {Promise<{count, total, skipped: string[]}|null>} null when stopped
 */
async function sweep(o) {
  const checker = o.checker || new ExistsChecker();
  const own = !o.checker;
  try {
    const types = o.types || (o.auto ? await driveTypes() : new Map());
    const mounts = o.mounts || (LINUX ? readMounts() : []);   // read once a sweep
    const vols = new Map();                       // volume -> 'ok' | 'skip'
    const hold = [...(o.holdRoots || [])];
    for (const root of o.watchedRoots || []) {
      const vol = volumeOf(root, mounts);
      if (o.auto && vol && isRemoteOrRemovable(vol, types)) { hold.push(root); continue; }
      const r = await checker.check([norm(root)], PROBE_MS);
      if (!(r && r[0])) hold.push(root);
    }
    // Case folded only where paths ignore case: on Linux /media/x/Held and
    // /media/x/held are two folders, and only the held one is left alone.
    const fold = (s) => (CASE_INSENSITIVE_PATHS ? s.toLowerCase() : s);
    const holdKeys = hold.map(r => fold(norm(r)).replace(/\\+$/, '') + (WIN ? '\\' : '/'));
    const held = (p) => holdKeys.length && holdKeys.some(k => fold(norm(p)).startsWith(k));
    let count = 0;
    let total = 0;
    let after = 0;
    const stamp = Date.now();
    for (;;) {
      if (o.stopped()) return null;
      const db = o.getDb();
      const lo = after;
      const page = readPage(db, after);
      if (!page.length) break;
      after = page[page.length - 1].id;
      const rows = keepUntrashed(db, page, lo, after);
      total += rows.length;

      // Group by volume; a volume's first look decides.
      const byVol = new Map();
      for (const r of rows) {
        if (held(r.filepath)) { if (r.missing_since != null) count++; continue; }
        const vol = volumeOf(r.filepath, mounts);
        if (!byVol.has(vol)) byVol.set(vol, []);
        byVol.get(vol).push(r);
      }
      const missing = [];
      const present = [];
      for (const [vol, list] of byVol) {
        let state = vols.get(vol);
        if (state === undefined) {
          if (!vol || (o.auto && isRemoteOrRemovable(vol, types))) state = 'skip';
          else if (linuxOffline(vol, mounts)) state = 'skip';      // an unplugged disk (Linux)
          else {
            const r = await checker.check([volumeRoot(vol)], PROBE_MS);
            state = r && r[0] ? 'ok' : 'skip';
          }
          vols.set(vol, state);
        }
        if (state === 'skip') { for (const r of list) if (r.missing_since != null) count++; continue; }
        const res = await checker.check(list.map(r => norm(r.filepath)), BATCH_MS);
        if (!res) {                                // stopped answering: leave the volume alone
          vols.set(vol, 'skip');
          for (const r of list) if (r.missing_since != null) count++;
          continue;
        }
        list.forEach((r, i) => {
          if (!res[i]) { count++; if (r.missing_since == null) missing.push({ id: r.id, path: r.filepath }); }
          else if (r.missing_since != null) present.push({ id: r.id, path: r.filepath });
        });
      }
      for (let i = 0; i < missing.length; i += WRITE_SLICE) {
        if (o.stopped()) return null;
        o.store.markMissing(missing.slice(i, i + WRITE_SLICE), stamp);
        await yieldNow();
      }
      for (let i = 0; i < present.length; i += WRITE_SLICE) {
        if (o.stopped()) return null;
        o.store.clearMissing(present.slice(i, i + WRITE_SLICE));
        await yieldNow();
      }
      await yieldNow();
    }
    return { count, total, skipped: [...vols].filter(([, s]) => s === 'skip').map(([v]) => v) };
  } finally {
    if (own) checker.close();
  }
}

module.exports = { sweep, knownCount, readPage, keepUntrashed, volumeOf, isRemoteOrRemovable, driveTypes, readMounts, linuxVolumeOf, _setDriveTypes: (map) => { _driveTypes = { at: Date.now(), map }; } };
