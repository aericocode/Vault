'use strict';
/**
 * One-time repair: images and gifs imported through the viewer's add-paths
 * flow before the classification fix (3.5.0, July 2026) were stored as
 * media_type 'video' (that endpoint used the processor registry, where the
 * video processor deliberately claims image/gif extensions). Correct any such
 * rows in place, keyed off the filepath extension. Touches media_type ONLY:
 * duration/dimensions/thumbnails are left as they are (harmless/NULL on
 * images).
 *
 * It reads every row's filepath (on a cold slow drive about 5 to 20 s at
 * 80k files), and nothing writes such rows any more, so it runs once per
 * library: library_meta 'media_type_repair' holds the version of the repair
 * that last ran to the end. A future repair bumps REPAIR_VERSION and runs once
 * more. It runs in the quiet start (lib/settle.js, server/index.js) in slices
 * of ids with the event loop free between them, so no slice holds the server
 * for long; a lock stops it and the next start runs it again from the top.
 * One pass per slice: the first extension list a row matches wins, as when
 * the lists ran one after the other (image first, then gif).
 */

const REPAIR_VERSION = 1;
const META_KEY = 'media_type_repair';
const SLICE = 2000;   // ids per UPDATE
const tick = () => new Promise(resolve => setImmediate(resolve));

function _meta(conn) {
  try {
    const row = conn.prepare('SELECT value FROM library_meta WHERE key = ?').get(META_KEY);
    return row ? Number(row.value) || 0 : 0;
  } catch { return 0; }
}

/** Is the repair still due on this library? */
function due(conn) { return _meta(conn) < REPAIR_VERSION; }

/**
 * Run the repair if this library has not had it. getConn: () => the open
 * library connection, or null when locked; extensions: config.extensions;
 * alive: false stops it between slices (the flag is then not written).
 * @returns {Promise<{ ran: boolean, changed: number, stopped?: true }>}
 */
async function runOnce(getConn, extensions, { log = console.log, alive = () => true, slice = SLICE } = {}) {
  let conn = getConn();
  if (!conn || !due(conn)) return { ran: false, changed: 0 };
  const fixes = [
    { type: 'image', exts: extensions.image },
    { type: 'gif', exts: extensions.gif },
  ].filter(f => f.exts && f.exts.length);
  let changed = 0;
  if (fixes.length) {
    const params = [];
    const conds = fixes.map(({ exts }) => {
      for (const e of exts) params.push('%' + e.toLowerCase());
      return '(' + exts.map(() => 'lower(filepath) LIKE ?').join(' OR ') + ')';
    });
    const cases = fixes.map(({ type }, i) => `WHEN ${conds[i]} THEN '${type}'`).join(' ');
    const sql = `UPDATE media SET media_type = CASE ${cases} END
      WHERE id > ? AND id <= ? AND media_type = 'video' AND (${conds.join(' OR ')})`;
    const { lo, hi } = conn.prepare('SELECT min(id) AS lo, max(id) AS hi FROM media').get();
    if (hi != null) {
      for (let from = lo - 1; from < hi; from += slice) {
        if (from > lo - 1) {
          await tick();
          conn = alive() ? getConn() : null;
          if (!conn || !conn.open) return { ran: false, changed, stopped: true };
        }
        // The CASE conditions come first in the statement, so their parameters too.
        changed += conn.prepare(sql).run(...params, from, from + slice, ...params).changes;
      }
    }
  }
  conn.prepare('INSERT INTO library_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(META_KEY, REPAIR_VERSION);
  if (changed > 0) log(`[Import] repaired ${changed} media rows misclassified as video (image/gif)`);
  return { ran: true, changed };
}

module.exports = { runOnce, due, REPAIR_VERSION, META_KEY, SLICE };
