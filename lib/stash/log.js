/**
 * The import log: what an import from Stash has already added, so a second
 * run adds only what is new. In the main library database (encrypted with
 * it, closed by a lock), made here on first use like lib/stream-tags.js
 * makes its tables.
 *
 *   stash_import_media(source, media_id, kind, value, stamp, updated_at)  PK (source, media_id, kind)
 *     kind    details | tags   value = sha1 of the note text Vault wrote
 *             views | done     value = the Stash count already added (a later
 *                              run adds only the difference): also what Take
 *                              out subtracts
 *             views_date | done_date  value = JSON { before, wrote }: the date
 *                              column before the import first wrote it, and
 *                              the last date the import wrote
 *             rating | resume | studio   value = what was set (done once)
 *     source  the Stash library the row belongs to: each library's part of a
 *             file is its own ('' = a row from before rows had a library)
 *     stamp   media.created_at when written: a row whose file record was
 *             deleted and whose id came back for another file is not used.
 *   stash_import_items(source, kind, stash_key, vault_id, updated_at, value)  PK (source, kind, stash_key)
 *     kind    studio | group | folder | filter | quicknote | person | person-created | person-picture
 *             and, for Take out, what this import made itself, value = a
 *             snapshot of what it wrote (a change since means the user's):
 *             studio-created (studios.updated_at), folder-created, group
 *             (value { name }), filter-created ({ name, search_text, filters }),
 *             quicknote-created ({ text, color })
 *     source  which Stash library (sourceKey(): Stash has no id of its own)
 *   stash_import_runs(id, source, name, started_at, finished_at, state, result)
 *   stash_import_links(source, person_id, media_id)       person-file links this import added
 *   stash_import_coll_items(source, collection_id, media_id)  files this import put in its collections
 *
 * A deleted record takes its rows with it: trigger stash_import_media_ad on
 * media (database.deleteRecords has a cleanupForMedia hook list, but that
 * file is not this module's to change; the trigger does the same and also
 * covers deletes from anywhere else). Rows left by an older copy of the
 * table without the trigger are pruned at the start of each import.
 */

'use strict';

const crypto = require('crypto');

const _ready = new WeakSet();

function ensure(db) {
  if (_ready.has(db)) return;
  db.exec(MEDIA_SQL);
  migrateMedia(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS stash_import_items (
      source     TEXT NOT NULL,
      kind       TEXT NOT NULL,
      stash_key  TEXT NOT NULL,
      vault_id   INTEGER,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (source, kind, stash_key)
    );
    CREATE TABLE IF NOT EXISTS stash_import_runs (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      source      TEXT NOT NULL,
      name        TEXT,
      started_at  TEXT NOT NULL,
      finished_at TEXT,
      state       TEXT NOT NULL,
      result      TEXT
    );
    CREATE TABLE IF NOT EXISTS stash_import_links (
      source    TEXT NOT NULL,
      person_id INTEGER NOT NULL,
      media_id  INTEGER NOT NULL,
      PRIMARY KEY (source, person_id, media_id)
    );
    CREATE TABLE IF NOT EXISTS stash_import_coll_items (
      source        TEXT NOT NULL,
      collection_id INTEGER NOT NULL,
      media_id      INTEGER NOT NULL,
      PRIMARY KEY (source, collection_id, media_id)
    );
    CREATE TRIGGER IF NOT EXISTS stash_import_media_ad AFTER DELETE ON media BEGIN
      DELETE FROM stash_import_media WHERE media_id = old.id;
    END;
  `);
  // Columns added after the first build (nothing released: no other migration).
  const cols = (t) => new Set(db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name));
  if (!cols('stash_import_items').has('value')) db.exec('ALTER TABLE stash_import_items ADD COLUMN value TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS idx_stash_import_media_media ON stash_import_media(media_id)');
  // "Does any (other) library stand behind this person-file link": by pair, whatever the library.
  db.exec('CREATE INDEX IF NOT EXISTS idx_stash_import_links_pair ON stash_import_links(person_id, media_id)');
  _ready.add(db);
}

/*
 * Per-file rows are one per Stash library, file and kind: each library's
 * part of a file is its own (two libraries never rewrite or take out each
 * other's notes, counts or values). source '' = a row from a build before
 * rows had a library: owned by none (no Take out touches it).
 */
const MEDIA_SQL = `CREATE TABLE IF NOT EXISTS stash_import_media (
  source     TEXT NOT NULL DEFAULT '',
  media_id   INTEGER NOT NULL,
  kind       TEXT NOT NULL,
  value      TEXT,
  stamp      TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (source, media_id, kind)
)`;

/** A table from an earlier build (keyed by file and kind): moved over, each row with the library it had (or ''). */
function migrateMedia(db) {
  const info = db.prepare('PRAGMA table_info(stash_import_media)').all();
  if (info.some((c) => c.name === 'source' && c.pk > 0)) return;
  const hasSource = info.some((c) => c.name === 'source');
  db.transaction(() => {
    // The trigger names the table: dropped first so the rename does not carry it over.
    db.exec('DROP TRIGGER IF EXISTS stash_import_media_ad');
    db.exec('ALTER TABLE stash_import_media RENAME TO stash_import_media_old');
    db.exec(MEDIA_SQL);
    db.exec(`INSERT OR IGNORE INTO stash_import_media (source, media_id, kind, value, stamp, updated_at)
      SELECT ${hasSource ? "COALESCE(source, '')" : "''"}, media_id, kind, value, stamp, updated_at FROM stash_import_media_old`);
    db.exec('DROP TABLE stash_import_media_old');
  })();
}

const now = () => new Date().toISOString();
const sha1 = (s) => crypto.createHash('sha1').update(String(s), 'utf8').digest('hex');

/** Rows whose record is gone (written before the trigger, or by a copy without it). */
function prune(db) {
  ensure(db);
  return db.prepare('DELETE FROM stash_import_media WHERE media_id NOT IN (SELECT id FROM media)').run().changes;
}

/**
 * Log rows for these files, still about the same file record.
 * @param {Map<number, string|null>} stamps mediaId -> media.created_at now
 * @returns {Map<number, Map<string, string|null>>} mediaId -> kind -> value
 */
function mediaLogs(db, stamps, source = '') {
  ensure(db);
  const out = new Map();
  const ids = [...stamps.keys()];
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const rows = db.prepare(`SELECT media_id, kind, value, stamp FROM stash_import_media
      WHERE source = ? AND media_id IN (${chunk.map(() => '?').join(',')})`).all(source || '', ...chunk);
    for (const r of rows) {
      if ((r.stamp ?? null) !== (stamps.get(r.media_id) ?? null)) continue;
      let m = out.get(r.media_id);
      if (!m) out.set(r.media_id, m = new Map());
      m.set(r.kind, r.value);
    }
  }
  return out;
}

/** Prepared once per connection (a lock and unlock is a new connection): the Add loop's hot path. */
const _stmts = new WeakMap();
function statements(db, source = null) {
  ensure(db);
  let base = _stmts.get(db);
  if (!base) {
    base = {
      upsert: db.prepare(`INSERT INTO stash_import_media (media_id, kind, value, stamp, updated_at, source) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (source, media_id, kind) DO UPDATE SET value = excluded.value, stamp = excluded.stamp, updated_at = excluded.updated_at`),
      forMedia: db.prepare('SELECT kind, value, stamp FROM stash_import_media WHERE source = ? AND media_id = ?'),
    };
    _stmts.set(db, base);
  }
  const src = source || '';
  return {
    forMedia: { all: (mediaId) => base.forMedia.all(src, mediaId) },
    set: { run: (mediaId, kind, value, stamp) => base.upsert.run(mediaId, kind, value == null ? null : String(value), stamp ?? null, now(), src) },
  };
}

/** One file's log (kind -> value), rows about this same file record only. */
function mediaLogFor(st, mediaId, stamp) {
  const out = new Map();
  for (const r of st.forMedia.all(mediaId)) if ((r.stamp ?? null) === (stamp ?? null)) out.set(r.kind, r.value);
  return out;
}

function setMedia(db, mediaId, kind, value, stamp, source = '') {
  ensure(db);
  db.prepare(`INSERT INTO stash_import_media (media_id, kind, value, stamp, updated_at, source) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (source, media_id, kind) DO UPDATE SET value = excluded.value, stamp = excluded.stamp, updated_at = excluded.updated_at`)
    .run(mediaId, kind, value == null ? null : String(value), stamp ?? null, now(), source || '');
}

/** @returns {number|null|undefined} the Vault id logged (null: logged with none), undefined: not logged */
function item(db, source, kind, key) {
  ensure(db);
  const r = db.prepare('SELECT vault_id FROM stash_import_items WHERE source = ? AND kind = ? AND stash_key = ?').get(source, kind, String(key));
  return r ? r.vault_id : undefined;
}

/** value: kept as is when undefined (a later call that only moves vault_id keeps the snapshot). */
function setItem(db, source, kind, key, vaultId, value) {
  ensure(db);
  const v = value === undefined ? undefined : (value == null ? null : (typeof value === 'string' ? value : JSON.stringify(value)));
  if (v === undefined) {
    db.prepare(`INSERT INTO stash_import_items (source, kind, stash_key, vault_id, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (source, kind, stash_key) DO UPDATE SET vault_id = excluded.vault_id, updated_at = excluded.updated_at`)
      .run(source, kind, String(key), vaultId ?? null, now());
  } else {
    db.prepare(`INSERT INTO stash_import_items (source, kind, stash_key, vault_id, updated_at, value) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (source, kind, stash_key) DO UPDATE SET vault_id = excluded.vault_id, updated_at = excluded.updated_at, value = excluded.value`)
      .run(source, kind, String(key), vaultId ?? null, now(), v);
  }
}

/** Remember one person-file link or collection item this import added. */
function addLink(db, source, personId, mediaId) {
  db.prepare('INSERT OR IGNORE INTO stash_import_links (source, person_id, media_id) VALUES (?, ?, ?)').run(source, personId, mediaId);
}
function addCollItem(db, source, collectionId, mediaId) {
  db.prepare('INSERT OR IGNORE INTO stash_import_coll_items (source, collection_id, media_id) VALUES (?, ?, ?)').run(source, collectionId, mediaId);
}

function startRun(db, source, name) {
  ensure(db);
  return Number(db.prepare("INSERT INTO stash_import_runs (source, name, started_at, state) VALUES (?, ?, ?, 'running')")
    .run(source, name || null, now()).lastInsertRowid);
}

function finishRun(db, id, state, result) {
  try {
    db.prepare('UPDATE stash_import_runs SET finished_at = ?, state = ?, result = ? WHERE id = ?')
      .run(now(), state, JSON.stringify(result || null), id);
  } catch { /* the library closed meanwhile */ }
}

/**
 * Which Stash library this is. Stash keeps no id of its own; the creation
 * times of its first folder and first file stay put for the life of a
 * library (a backup or a moved copy keeps them; another library has others).
 */
function sourceKey(stashDb) {
  const pick = (sql) => { try { const r = stashDb.prepare(sql).get(); return r ? String(r.v) : ''; } catch { return ''; } };
  // Cut inside SQLite (a real value is ~30 characters; the file may hold any size).
  const a = pick('SELECT substr(created_at, 1, 200) AS v FROM folders ORDER BY id LIMIT 1');
  const b = pick('SELECT substr(created_at, 1, 200) AS v FROM files ORDER BY id LIMIT 1');
  return sha1(`stash\u0000${a}\u0000${b}`).slice(0, 16);
}

module.exports = { ensure, prune, mediaLogs, mediaLogFor, statements, setMedia, item, setItem, addLink, addCollItem, startRun, finishRun, sourceKey, sha1 };
