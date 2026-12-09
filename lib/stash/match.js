/**
 * Which Vault file is which Stash file. Three steps, strongest first; a
 * Vault file is taken by one Stash file at most (the first step that finds
 * it wins):
 *
 *   1. path     the same path, in any case, with either slash.
 *   2. mapping  a learned folder mapping. Stash files not found by path that
 *               have a Vault file of the same name and size vote for the
 *               pair of folders the two paths differ in (the part before
 *               their common ending): /data/media/a/x.mp4 and
 *               D:\Media\a\x.mp4 vote for /data/media -> D:\Media. A pair
 *               with 2 votes or more that holds at least half of the votes
 *               for its Stash folder is used: every unmatched Stash file
 *               under that folder is looked for at the same place under the
 *               Vault folder (same size required). Folders the user placed by
 *               hand (handMappings: Stash's /data/media is my D:\Media) come
 *               first and replace a learned mapping of the same Stash folder.
 *   3. hash     size + oshash: only Vault files whose size equals an
 *               unmatched Stash file's (that has an oshash) are hashed, never
 *               a missing or trashed one. Hashing reads 128 KiB per file, in
 *               slices, and stops on cancel.
 *
 * Vault is read in one pass over media in id order, in pages; only the rows
 * whose file name or size a Stash file has are kept, so memory follows the
 * Stash library's size, not Vault's.
 */

'use strict';

const { foldCase } = require('../watchers/rules');
const { oshashFile } = require('./oshash');

const PAGE = 2000;
const MIN_VOTES = 2;
const VOTE_SAMPLE = 50000;

const fold = (s) => foldCase(String(s));
/** Path segments, either slash, empty ones dropped (a leading root stays as ''). */
function segs(p) {
  const parts = String(p).split(/[\\/]+/);
  return parts.filter((s, i) => s !== '' || i === 0);
}
const pathKey = (p) => fold(segs(p).join('/'));
const baseOf = (p) => { const s = segs(p); return s[s.length - 1] || ''; };

function mediaColumns(db) {
  return new Set(db.prepare('PRAGMA table_info(media)').all().map((c) => c.name));
}

/**
 * @param {object} o
 * @param {object} o.stash  readStash() result
 * @param {object} o.db     the Vault connection
 * @param {Function} o.tick slicer tick (lib/stash/slice.js)
 * @param {Function} [o.hashFile] (path) -> Promise<hash|null>
 * @param {Function} [o.progress] ({ phase, done, total })
 * @param {Array<{ from: string, to: string }>} [o.handMappings] folders placed by hand
 * @returns {Promise<{ byFile: Map<stashFileId, { mediaId, how }>, rows: Map<mediaId, row>,
 *   mappings: Array<{ from, to, votes, hand? }>, hashed: number }>}
 */
async function matchLibrary({ stash, db, tick, hashFile = oshashFile, progress = () => {}, handMappings = [] }) {
  const sFiles = [...stash.files.values()];
  const names = new Set();
  const sizes = new Set();
  for (const f of sFiles) {
    f._key = pathKey(f.path);
    f._segs = segs(f.path);
    names.add(fold(f.basename));
    if (f.oshash && f.size > 8) sizes.add(f.size);
  }

  /* One pass over Vault. */
  const cols = mediaColumns(db);
  const missingCol = cols.has('missing_since') ? 'missing_since' : 'NULL AS missing_since';
  const trashed = cols.has('user_trashed') ? 'AND COALESCE(user_trashed, 0) = 0' : '';
  const page = db.prepare(`SELECT id, filepath, filesize_bytes, ${missingCol} FROM media
    WHERE id > ? ${trashed} ORDER BY id LIMIT ${PAGE}`);
  const total = db.prepare('SELECT COUNT(*) AS n FROM media').get().n;
  const byName = new Map();
  const bySize = new Map();
  let last = 0;
  let seen = 0;
  for (;;) {
    const rows = page.all(last);
    if (!rows.length) break;
    for (const r of rows) {
      last = r.id;
      if (typeof r.filepath !== 'string') continue;
      const name = fold(baseOf(r.filepath));
      const size = r.filesize_bytes == null ? null : Number(r.filesize_bytes);
      const inName = names.has(name);
      const inSize = size != null && sizes.has(size);
      if (!inName && !inSize) continue;
      const v = { id: r.id, path: r.filepath, key: pathKey(r.filepath), size, missing: r.missing_since != null };
      if (inName) { let a = byName.get(name); if (!a) byName.set(name, a = []); a.push(v); }
      if (inSize) { let a = bySize.get(size); if (!a) bySize.set(size, a = []); a.push(v); }
    }
    seen += rows.length;
    progress({ phase: 'matching', done: seen, total });
    await tick();
  }

  const byFile = new Map();
  const claimed = new Map();   // mediaId -> stash file id
  const rowsOut = new Map();
  const claim = (f, v, how) => {
    byFile.set(f.id, { mediaId: v.id, how });
    claimed.set(v.id, f.id);
    rowsOut.set(v.id, v);
  };

  /* 1. Same path. An exact spelling first, then any case. */
  for (const f of sFiles) {
    const cands = byName.get(fold(f.basename));
    if (!cands) continue;
    const v = cands.find((c) => !claimed.has(c.id) && c.path === f.path)
      || cands.find((c) => !claimed.has(c.id) && c.key === f._key);
    if (v) claim(f, v, 'path');
    await tick();
  }

  /* 2. Learned folder mappings. */
  const votes = new Map();   // fromKey -> Map(toKey -> { from, to, fromSegs, toSegs, n })
  let sampled = 0;
  for (const f of sFiles) {
    if (byFile.has(f.id) || f.size == null) continue;
    if (++sampled > VOTE_SAMPLE) break;
    const cands = (byName.get(fold(f.basename)) || []).filter((c) => !claimed.has(c.id) && c.size === f.size);
    for (const c of cands) {
      const a = f._segs;
      const b = segs(c.path);
      let i = 0;
      while (i < a.length && i < b.length && fold(a[a.length - 1 - i]) === fold(b[b.length - 1 - i])) i++;
      if (i >= a.length && i >= b.length) continue;
      const fromSegs = a.slice(0, a.length - i);
      const toSegs = b.slice(0, b.length - i);
      const fromKey = fold(fromSegs.join('/'));
      const toKey = fold(toSegs.join('/'));
      let m = votes.get(fromKey);
      if (!m) votes.set(fromKey, m = new Map());
      let e = m.get(toKey);
      if (!e) m.set(toKey, e = { from: fromSegs.join(f.path.includes('\\') ? '\\' : '/'), to: toSegs.join(c.path.includes('\\') ? '\\' : '/'), fromSegs, toSegs, n: 0 });
      e.n += 1 / cands.length;
    }
    await tick();
  }
  const mappings = [];
  const handKeys = new Set();
  for (const h of handMappings) {
    const fromSegs = segs(h.from);
    const toSegs = segs(h.to);
    if (!fromSegs.length || !toSegs.length) continue;
    handKeys.add(fold(fromSegs.join('/')));
    mappings.push({ from: h.from, to: h.to, fromSegs, toSegs, n: 0, hand: true });
  }
  for (const [fromKey, m] of votes) {
    if (handKeys.has(fromKey)) continue;
    let sum = 0;
    let best = null;
    for (const e of m.values()) { sum += e.n; if (!best || e.n > best.n) best = e; }
    if (best && best.n >= MIN_VOTES && best.n * 2 >= sum) mappings.push(best);
  }
  mappings.sort((x, y) => y.fromSegs.length - x.fromSegs.length);
  if (mappings.length) {
    for (const f of sFiles) {
      if (byFile.has(f.id)) continue;
      const a = f._segs;
      for (const m of mappings) {
        if (a.length <= m.fromSegs.length) continue;
        let under = true;
        for (let k = 0; k < m.fromSegs.length; k++) if (fold(a[k]) !== fold(m.fromSegs[k])) { under = false; break; }
        if (!under) continue;
        const want = fold([...m.toSegs, ...a.slice(m.fromSegs.length)].join('/'));
        const v = (byName.get(fold(f.basename)) || []).find((c) => !claimed.has(c.id) && c.key === want && c.size === f.size);
        if (v) claim(f, v, 'mapping');
        break;
      }
      await tick();
    }
  }

  /* 3. Size + oshash. */
  const want = sFiles.filter((f) => !byFile.has(f.id) && f.oshash && f.size > 8 && bySize.has(f.size));
  const toHash = new Set();
  for (const f of want) for (const c of bySize.get(f.size)) if (!claimed.has(c.id) && !c.missing) toHash.add(c.id);
  const hashes = new Map();
  let hashed = 0;
  progress({ phase: 'hashing', done: 0, total: toHash.size });
  for (const f of want) {
    for (const c of bySize.get(f.size)) {
      if (claimed.has(c.id) || c.missing) continue;
      if (!hashes.has(c.id)) {
        await tick();
        hashes.set(c.id, await hashFile(c.path));
        hashed++;
        progress({ phase: 'hashing', done: hashed, total: toHash.size });
      }
      if (hashes.get(c.id) === f.oshash) { claim(f, c, 'hash'); break; }
    }
    await tick();
  }

  for (const f of sFiles) { delete f._key; delete f._segs; }
  return {
    byFile, rows: rowsOut, hashed,
    mappings: mappings.map((m) => ({ from: m.from, to: m.to, votes: Math.round(m.n * 10) / 10, fromSegs: m.fromSegs, toSegs: m.toSegs, ...(m.hand ? { hand: true } : {}) })),
  };
}

/** A Stash folder as Vault would see it, through the first mapping that covers it (for the summary). */
function mappedFolder(dir, mappings) {
  const a = segs(dir);
  for (const m of mappings) {
    if (a.length < m.fromSegs.length) continue;
    let under = true;
    for (let k = 0; k < m.fromSegs.length; k++) if (fold(a[k]) !== fold(m.fromSegs[k])) { under = false; break; }
    if (!under) continue;
    const sep = m.to.includes('\\') || /^[A-Za-z]:$/.test(m.toSegs[0] || '') ? '\\' : '/';
    const out = [...m.toSegs, ...a.slice(m.fromSegs.length)].join(sep);
    // segs() folds the two leading slashes of \\server\share into one root:
    // give a share its second one back (else it reads as \server\share, a
    // folder on the current drive).
    return /^[\\/]{2}[^\\/]/.test(m.to) && !/^[\\/]{2}/.test(out) ? sep + out : out;
  }
  return dir;
}

module.exports = { matchLibrary, mappedFolder, pathKey, segs, fold };
