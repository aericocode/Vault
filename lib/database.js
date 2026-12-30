const config = require('../config');

// Use encrypted SQLite if available, otherwise fall back to regular.
// Native addons can't live inside a SEA blob, so packaged builds ship them in
// runtime/node_modules beside the exe and load via createRequire. Dev resolves
// from the repo's node_modules the same way (createRequire(__filename) is
// byte-identical to plain require here) — one code path, and esbuild never
// sees a static require it would try to bundle.
const { createRequire } = require('module');
const { ROOT: _appRoot, isSea: _isSea } = require('./approot');
const _nativeRequire = _isSea
  ? createRequire(require('path').join(_appRoot, 'runtime', 'index.js'))
  : createRequire(__filename);
let Database;
let _hasCipher = false;
try {
  Database = _nativeRequire('better-sqlite3-multiple-ciphers');
  _hasCipher = true;
  console.log('Using encrypted SQLite');
} catch {
  // Plain fallback is legitimate ONLY when no password is set. init() enforces
  // that: a password with no cipher build is a hard VAULT_NO_CIPHER failure.
  Database = _nativeRequire('better-sqlite3');
}
// Startup trace only (lib/startup-trace.js; nothing when it is off).
require('./startup-trace').sqlite(Database);

const openGuard = require('./db-open-guard');
const collectionOrder = require('./collection-order');
const playQueue = require('./play-queue');

let dbInstance = null;

/**
 * Columns added after the original v3 schema. Applied via ALTER TABLE for
 * existing databases (single source of truth — the viewer used to add the
 * user_* columns client-side, which meant two divergent schema owners).
 */
const MIGRATION_COLUMNS = [
  // v3.2
  ['audio_transcription', 'TEXT'],
  // User columns (previously added by the viewer)
  ['user_notes', "TEXT DEFAULT ''"],
  ['user_starred', 'INTEGER DEFAULT 0'],
  ['user_rating', 'INTEGER DEFAULT 0'],
  ['user_flagged_delete', 'INTEGER DEFAULT 0'],
  // Viewer server features
  ['thumbnail_path', 'TEXT'],
  // Unix seconds of the last thumbnail generation. The viewer puts it in the
  // /thumb URL as ?v=, which is what lets the plain-mode response be cached
  // for a year: regenerate the thumbnail and the URL changes with it.
  ['thumb_version', 'INTEGER DEFAULT 0'],
  ['playback_failed', 'INTEGER DEFAULT 0'],
  // Trash / file management (phase deferred, schema ready)
  ['user_trashed', 'INTEGER DEFAULT 0'],
  ['trashed_original_path', 'TEXT'],
  ['trashed_at', 'TEXT'],
  // Duplicate detection: normalized filename + shared group id
  ['name_key', 'TEXT'],
  ['dupe_group', 'INTEGER'],
  // View tracking (≥30% watched for A/V, dwell for images/docs)
  ['view_count', 'INTEGER DEFAULT 0'],
  ['last_viewed_at', 'TEXT'],
  // Resume playback
  ['last_position', 'REAL DEFAULT 0'],
  // Semantic search (embeddings of existing text metadata — no rescan)
  ['embedding', 'BLOB'],
  ['embedding_model', 'TEXT'],
  // "Done" session-end tracking (viewer Done button)
  ['done_count', 'INTEGER DEFAULT 0'],
  ['last_done_at', 'TEXT'],
  ['last_done_position', 'REAL DEFAULT 0'],
  // "Hot" intense-moment tracking (viewer 🔥 button — same shape as Done)
  ['hot_count', 'INTEGER DEFAULT 0'],
  ['last_hot_at', 'TEXT'],
  ['last_hot_position', 'REAL DEFAULT 0'],
  // Watch-activity heatmap: JSON array of 100 buckets (seconds watched per
  // 1% of duration) powering the seek-bar activity curve
  ['watch_heatmap', 'TEXT'],
  // Hot/Done event heatmaps: JSON arrays of 100 buckets (EVENT COUNT per 1% of
  // duration) — every 🔥/💦 mark bumps its bucket, so the seek-bar tint gets
  // more vibrant where moments repeat
  ['hot_heatmap', 'TEXT'],
  ['done_heatmap', 'TEXT'],
  // Perceptual hash (visual dupe detection — catches re-encodes/resizes)
  ['phash', 'TEXT'],
  // English subtitle plain text (translation for foreign clips, original track
  // for English ones) — searchable via the library's "Subtitles" toggle
  ['subtitle_en', 'TEXT'],
  // Subtitle generation found nothing to transcribe (no audio stream, or audio
  // with no speech — music/ambience/silence). Set so the scan post-pass skips
  // the file instead of loading the whisper model only to immediately fail.
  // The explicit "generate subtitles" action ignores it, so a manual retry
  // still works if the file later gains speech.
  ['subtitle_no_speech', 'INTEGER DEFAULT 0'],
  // Codec info behind the playback decision (native vs HLS remux). Filled by
  // the scan probe, by the first play, and by `node vault.js probe`.
  ['video_codec', 'TEXT'],
  ['audio_codec', 'TEXT'],
  ['pix_fmt', 'TEXT'],
  ['codec_profile', 'TEXT'],
  ['codec_level', 'INTEGER'],
  ['container', 'TEXT'],
  // 0 = never probed by this feature. Bump PROBE_VERSION when the probe logic
  // changes; the backfill then re-runs over everything.
  ['probe_version', 'INTEGER DEFAULT 0'],
  // Face search (lib/faces/). NULL faces_indexed_at = never checked; a file
  // counts as indexed only when faces_model matches the current engine model.
  ['faces_indexed_at', 'TEXT'],
  ['faces_model', 'TEXT'],
  ['faces_error', 'TEXT'],
  // Videos: the spacing in seconds actually used between checked frames
  // (stretched for long videos). Screen time = appearances x this.
  ['faces_interval_s', 'REAL'],
  // Studios (lib/studios.js): the one studio a file belongs to, NULL = none.
  ['studio_id', 'INTEGER'],
  // Thumbnail settings ("Use pictures already inside files"): the ffprobe
  // index of the file's attached picture (album / cover art). NULL = not
  // checked yet, -1 = the file carries none.
  ['art_stream', 'INTEGER'],
  // Folder watchers (lib/watchers/). missing_since: ms since epoch when the
  // file was found gone from disk, NULL while it is there. Nothing else on
  // the row changes when a file goes missing, so it comes back intact.
  ['missing_since', 'INTEGER'],
  // The file's modified time (ms) when Vault last looked at it: with
  // filesize_bytes, how a watcher tells a changed file from an unchanged one.
  ['file_mtime_ms', 'INTEGER'],
  // 1 = added by a folder watcher and not seen in the library yet (the New
  // tag and the "Added since you last looked" filter).
  ['watch_new', 'INTEGER DEFAULT 0'],
  // Quick fingerprint (lib/watchers/fingerprint.js): a hash of the first and
  // last 64 KB plus the size. A file that turns up again only takes back a
  // missing row whose fingerprint matches (size and time alone are not proof).
  ['quick_hash', 'TEXT'],
];

/** Value written to media.probe_version by the current probe logic. */
const PROBE_VERSION = 1;

/**
 * Add any missing columns to an existing database.
 */
function ensureColumns(db) {
  const existing = new Set(
    db.prepare('PRAGMA table_info(media)').all().map(c => c.name)
  );
  for (const [name, type] of MIGRATION_COLUMNS) {
    if (!existing.has(name)) {
      db.exec(`ALTER TABLE media ADD COLUMN ${name} ${type}`);
      console.log(`  DB migration: added media.${name}`);
    }
  }
}

/**
 * Initialize and return the database connection
 * @param {string} dbPath - Path to database file
 * @param {string|null} password - Optional encryption password
 * @returns {Database} SQLite database instance
 */
function init(dbPath = config.paths.database, password = config.getDbPassword()) {
  if (dbInstance) return dbInstance;
  checkKey(dbPath, password);
  dbInstance = openChecked(dbPath, password);
  return dbInstance;
}

/**
 * The first half of init(): the cipher check and the key check, through
 * read-only connections only (lib/db-open-guard.js). Nothing it opens stays
 * open. Throws VAULT_NO_CIPHER, or DB_ENCRYPTED for a missing or wrong key,
 * exactly as init() always has. The unlock (lib/vault.js) runs it as its own
 * step, so a wrong password is answered before anything else is opened.
 */
function checkKey(dbPath = config.paths.database, password = config.getDbPassword()) {
  // HARD FAIL when a password IS set but the cipher module is unavailable —
  // BEFORE opening/creating the file, so it is never touched as plaintext.
  // Plain better-sqlite3 ignores PRAGMA key and the readability check below
  // would pass, leaving the MAIN METADATA DATABASE unencrypted while the user
  // believes the vault is on. Mirrors lib/secure-assets.js init(). No password
  // + no cipher stays the legitimate plaintext path.
  if (password && !_hasCipher) {
    // Plain words: on Linux this is what a source install without build tools
    // hits, and the fix (cipherMissingHelp) is a package install.
    const e = new Error(
      'This library has a password, but this copy of Vault cannot open encrypted ' +
      'libraries, so it stopped rather than save anything unencrypted. ' +
      require('./platform').cipherMissingHelp());
    e.code = 'VAULT_NO_CIPHER';
    throw e;
  }

  // Hot-journal guard (lib/db-open-guard.js): a read-write connection rolls
  // back a journal left by a crashed write as soon as it reads, whatever key it
  // holds. Without the key that wrote the journal, that rollback destroys an
  // encrypted library. So the key is confirmed BEFORE the file is opened
  // read-write: with no key an encrypted file is never opened at all (locked
  // boot, CLI without VAULT_DB_PASSWORD), and a candidate key is checked through
  // read-only connections that cannot roll anything back. Same typed error and
  // messages as the readability check below.
  if (!openGuard.keyFits(Database, dbPath, password || null, { hasCipher: _hasCipher })) {
    const e = new Error(password
      ? 'database is encrypted and the password is wrong'
      : 'database is encrypted: password required');
    e.code = 'DB_ENCRYPTED';
    throw e;
  }
}

/**
 * The second half of init(): open the file read-write, key it, check that it
 * reads, and bring the schema up to date. Call only after checkKey() passed
 * for the same path and password (the hot-journal guard above). Returns the
 * connection WITHOUT making it the library's connection: get() answers as it
 * did until adopt(). init() adopts at once. The unlock adopts only in its last
 * step, so while it waits between steps nothing in the process can reach the
 * library through get() (lib/vault.js unlockInSteps).
 */
function openChecked(dbPath = config.paths.database, password = config.getDbPassword()) {
  const db = new Database(dbPath);
  // A schema step that throws must not leave a read-write connection behind
  // that nothing refers to (the unlock then fails and the library stays shut).
  try {
    return _prepareOpened(db, password);
  } catch (err) {
    try { if (db.open) db.close(); } catch {}
    throw err;
  }
}

function _prepareOpened(db, password) {

  // If password provided and using encrypted SQLite, set up encryption.
  // Single quotes in the passphrase are doubled — the pragma is a SQL string.
  if (password && db.pragma) {
    try {
      db.pragma(`key='${String(password).replace(/'/g, "''")}'`);
    } catch (err) {
      // Might already be keyed
    }
  }

  // Verify the file is actually readable with (or without) the key BEFORE
  // running schema DDL — an encrypted DB opened with a missing/wrong key
  // fails here with SQLITE_NOTADB. Surface a typed error so the server can
  // boot into the locked state instead of crashing.
  try {
    db.prepare('SELECT count(*) FROM sqlite_master').get();
  } catch (err) {
    try { db.close(); } catch {}
    const e = new Error(password
      ? 'database is encrypted and the password is wrong'
      : 'database is encrypted: password required');
    e.code = 'DB_ENCRYPTED';
    throw e;
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS media (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      filepath TEXT UNIQUE NOT NULL,
      filename TEXT NOT NULL,
      media_type TEXT NOT NULL,
      duration_seconds REAL,
      width INTEGER,
      height INTEGER,
      filesize_bytes INTEGER,

      -- AI extracted metadata
      language TEXT,
      themes TEXT,
      explicit INTEGER DEFAULT 0,
      locations TEXT,
      quality_flag TEXT,
      description TEXT,
      tags TEXT,
      content_type TEXT,

      -- Extended metadata (v3.1)
      media_elements TEXT,      -- JSON: positioning, action, objects, expression, camera, lighting
      transcribed_text TEXT,    -- JSON: array of {text, location}
      audio_transcription TEXT, -- Full audio transcription from Whisper (v3.2)

      -- Processing info
      frames_analyzed INTEGER,
      processed_at TEXT,
      model_used TEXT,
      processing_error TEXT,

      -- User columns (owned here; the viewer reads/writes via the server API)
      user_notes TEXT DEFAULT '',
      user_starred INTEGER DEFAULT 0,
      user_rating INTEGER DEFAULT 0,
      user_flagged_delete INTEGER DEFAULT 0,

      -- Viewer server features
      thumbnail_path TEXT,
      playback_failed INTEGER DEFAULT 0,

      -- Trash / file management (phase deferred, schema ready)
      user_trashed INTEGER DEFAULT 0,
      trashed_original_path TEXT,
      trashed_at TEXT,

      -- Duplicate detection
      name_key TEXT,            -- normalized filename (see lib/dupes.js)
      dupe_group INTEGER,       -- shared group id (min member id); NULL = no dupes

      -- View tracking
      view_count INTEGER DEFAULT 0,
      last_viewed_at TEXT,

      -- Resume playback
      last_position REAL DEFAULT 0,

      -- Semantic search (embeddings of existing text metadata)
      embedding BLOB,
      embedding_model TEXT,

      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS pending_operations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      media_id INTEGER NOT NULL,
      operation TEXT NOT NULL,
      source_path TEXT NOT NULL,
      target_path TEXT,
      command TEXT NOT NULL,
      executed INTEGER DEFAULT 0,
      executed_at TEXT,
      error TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (media_id) REFERENCES media(id)
    );

    CREATE TABLE IF NOT EXISTS saved_searches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      search_text TEXT DEFAULT '',
      filters TEXT DEFAULT '{}',
      created_at TEXT DEFAULT (datetime('now')),
      sort_order INTEGER DEFAULT 0
    );

    -- Reusable note snippets (quick notes — like saved searches, for notes)
    CREATE TABLE IF NOT EXISTS saved_notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      text TEXT NOT NULL UNIQUE,
      color TEXT,
      sort_order INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now'))
    );

    -- Collections (a collection IS a playlist when played — see COLLECTIONS_SPEC.md)
    -- kind 'folder' rows hold OTHER collections/folders (via parent_id); only
    -- kind 'collection' rows hold media items. parent_id NULL = root level.
    CREATE TABLE IF NOT EXISTS collections (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      description TEXT DEFAULT '',
      parent_id INTEGER,
      kind TEXT NOT NULL DEFAULT 'collection',
      sort_order INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS collection_items (
      collection_id INTEGER NOT NULL,
      media_id INTEGER NOT NULL,
      position INTEGER NOT NULL DEFAULT 0,
      added_at TEXT DEFAULT (datetime('now')),
      PRIMARY KEY (collection_id, media_id)
    );
    CREATE INDEX IF NOT EXISTS idx_collitems_media ON collection_items(media_id);

    -- Up next (PLAYLISTS_SPEC step 4): the files that play before the list
    -- carries on. One row per file; positions 0..n-1. Kept until cleared.
    CREATE TABLE IF NOT EXISTS play_queue (
      media_id INTEGER PRIMARY KEY,
      position INTEGER NOT NULL DEFAULT 0,
      added_at TEXT DEFAULT (datetime('now')),
      source TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_media_filepath ON media(filepath);
    CREATE INDEX IF NOT EXISTS idx_media_themes ON media(themes);
    CREATE INDEX IF NOT EXISTS idx_pending_executed ON pending_operations(executed);

    -- Gamification (opt-in via --gamify; all data local, see lib/gamify.js)
    CREATE TABLE IF NOT EXISTS gamify_stats (
      id INTEGER PRIMARY KEY CHECK (id = 1),  -- single-row table
      score REAL DEFAULT 0,
      streak_days INTEGER DEFAULT 0,
      last_active_date TEXT,                  -- YYYY-MM-DD local date
      last_settled_date TEXT,                 -- decay applied through this date
      total_watch_time_s REAL DEFAULT 0,
      total_views INTEGER DEFAULT 0,
      quests_completed INTEGER DEFAULT 0,
      level INTEGER DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS gamify_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_type TEXT NOT NULL,               -- view | quest_complete | streak_bonus | decay
      points REAL NOT NULL,
      media_id INTEGER,
      detail TEXT,
      created_at TEXT DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS gamify_quests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      quest_type TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      target INTEGER NOT NULL,
      progress INTEGER DEFAULT 0,
      reward_points INTEGER NOT NULL,
      params TEXT DEFAULT '{}',               -- JSON: theme/tag/media_type the quest matches on
      status TEXT DEFAULT 'active',           -- active | completed | expired
      created_at TEXT DEFAULT (datetime('now', 'localtime')),
      completed_at TEXT
    );

    -- One row per local day; powers the 30-day history chart
    CREATE TABLE IF NOT EXISTS gamify_daily (
      day TEXT PRIMARY KEY,                   -- YYYY-MM-DD local date
      score REAL NOT NULL,
      points_earned REAL DEFAULT 0,
      views INTEGER DEFAULT 0
    );

    -- Library-wide numbers the gamify layer computes in the background and
    -- keeps (lib/gamify-library.js): one JSON value per key
    CREATE TABLE IF NOT EXISTS gamify_cache (
      key TEXT PRIMARY KEY,
      value TEXT,
      updated_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_gamify_events_created ON gamify_events(created_at);
    -- The quests' recent views (event_type = 'view' in a time window): one range.
    CREATE INDEX IF NOT EXISTS idx_gamify_events_type_created ON gamify_events(event_type, created_at);
    CREATE INDEX IF NOT EXISTS idx_gamify_quests_status ON gamify_quests(status);

    -- Canonicalized ("clean") copies of the free-form array metadata. The raw
    -- media.themes/tags/locations columns keep the AI's exact words untouched;
    -- these hold a normalized version (lowercased, trimmed, de-duped) so filters
    -- and search stop treating "Romance"/"romance "/"ROMANCE" as three things.
    -- Derived, disposable: rebuild any time via: node vault.js clean
    CREATE TABLE IF NOT EXISTS media_clean (
      media_id   INTEGER PRIMARY KEY,
      themes     TEXT,
      tags       TEXT,
      locations  TEXT,
      updated_at TEXT DEFAULT (datetime('now'))
    );

    -- HLS remux streaming (see lib/stream/). The keyframe index lives in the
    -- MAIN database, so in vault mode it is encrypted like everything else and
    -- unreadable while the vault is locked.

    -- Where the keyframes are, so the VOD playlist can be written before a
    -- single segment exists. Derived and disposable: delete a row and it is
    -- rebuilt on the next play.
    CREATE TABLE IF NOT EXISTS stream_index (
      media_id        INTEGER PRIMARY KEY,
      keyframes       TEXT NOT NULL,      -- JSON array of keyframe times, media-relative
      segments        TEXT NOT NULL,      -- JSON array of segment start times
      container_start REAL NOT NULL,      -- first video packet timestamp of the source
      duration        REAL NOT NULL,
      built_at        INTEGER NOT NULL,
      index_version   INTEGER NOT NULL
    );

    -- Face search (lib/faces/, FACES_BUILD_SPEC section 3). One face_groups
    -- row per person seen in a file (a chip), up to 3 exemplar vectors each.
    -- No FK cascades (foreign_keys is off): deleteRecords cleans these up.
    -- AUTOINCREMENT so a group id is never handed to another face, even after
    -- "Delete all face data": crop URLs are cached as immutable by id.
    CREATE TABLE IF NOT EXISTS face_groups (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      media_id     INTEGER NOT NULL,
      appearances  INTEGER NOT NULL DEFAULT 1,
      first_time_s REAL,
      best_time_s  REAL,
      best_bbox    TEXT NOT NULL,
      det_score    REAL,
      model        TEXT NOT NULL,
      hidden       INTEGER NOT NULL DEFAULT 0,
      cluster_id   INTEGER,
      created_at   TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_face_groups_media ON face_groups(media_id);
    CREATE TABLE IF NOT EXISTS face_vectors (
      id           INTEGER PRIMARY KEY,
      group_id     INTEGER NOT NULL,
      media_id     INTEGER NOT NULL,
      frame_time_s REAL,
      bbox         TEXT,
      det_score    REAL,
      embedding    BLOB NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_face_vectors_group ON face_vectors(group_id);
    CREATE INDEX IF NOT EXISTS idx_face_vectors_media ON face_vectors(media_id);

    -- People across the library (FACES_PEOPLE_SPEC section 1). A person is a
    -- set of face_groups (face_groups.cluster_id = face_people.id). AUTOINCREMENT
    -- so a person id is never reused after a delete.
    CREATE TABLE IF NOT EXISTS face_people (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      name           TEXT,
      name_key       TEXT,
      favorite       INTEGER NOT NULL DEFAULT 0,
      hidden         INTEGER NOT NULL DEFAULT 0,
      cover_group_id INTEGER,
      created_at     TEXT NOT NULL,
      updated_at     TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_face_people_name ON face_people(name_key);
    CREATE INDEX IF NOT EXISTS idx_face_people_cover ON face_people(cover_group_id);
    -- "Not this person": never auto-attach this group to this person again.
    CREATE TABLE IF NOT EXISTS face_person_rejects (
      person_id INTEGER NOT NULL, group_id INTEGER NOT NULL, PRIMARY KEY (person_id, group_id));
    CREATE INDEX IF NOT EXISTS idx_face_person_rejects_group ON face_person_rejects(group_id);
    -- Review answers, a < b: 'different' = never suggest these two again.
    CREATE TABLE IF NOT EXISTS face_pair_decisions (
      a INTEGER NOT NULL, b INTEGER NOT NULL, decision TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (a, b));
    -- "Same person?" pairs, a < b, kept up to date by the sorting job.
    CREATE TABLE IF NOT EXISTS face_person_suggestions (
      a INTEGER NOT NULL, b INTEGER NOT NULL, score REAL NOT NULL, PRIMARY KEY (a, b));
    -- Small facts about the face data (e.g. which "Same person?" rule made the pairs).
    CREATE TABLE IF NOT EXISTS face_meta (key TEXT PRIMARY KEY, value TEXT);

    -- Studios (lib/studios.js, STUDIOS_SPEC section 1). A file belongs to at
    -- most one studio (media.studio_id); people belong explicitly through
    -- studio_people (with their years there) and implicitly through faces in
    -- the studio's files. parent_id is reserved (no sub-studios yet).
    CREATE TABLE IF NOT EXISTS studios (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      name        TEXT NOT NULL,
      name_key    TEXT NOT NULL,
      aliases     TEXT,
      urls        TEXT,
      description TEXT,
      notes       TEXT,
      year_start  INTEGER,
      year_end    INTEGER,
      favorite    INTEGER NOT NULL DEFAULT 0,
      cover_kind  TEXT,
      cover_ref   TEXT,
      parent_id   INTEGER,
      created_at  TEXT NOT NULL,
      updated_at  TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_studios_name_key ON studios(name_key);
    CREATE TABLE IF NOT EXISTS studio_people (
      studio_id  INTEGER NOT NULL,
      person_id  INTEGER NOT NULL,
      year_start INTEGER,
      year_end   INTEGER,
      created_at TEXT NOT NULL,
      PRIMARY KEY (studio_id, person_id)
    );
    CREATE INDEX IF NOT EXISTS idx_studio_people_person ON studio_people(person_id);

    -- Folder watchers (lib/watchers/, WATCHERS_SPEC week 1). One row per
    -- watched folder tree, per library. types and skip_patterns are JSON
    -- arrays; times are ms since epoch.
    CREATE TABLE IF NOT EXISTS watched_folders (
      id                 INTEGER PRIMARY KEY AUTOINCREMENT,
      path               TEXT NOT NULL UNIQUE,
      enabled            INTEGER NOT NULL DEFAULT 1,
      mode               TEXT NOT NULL DEFAULT 'live',
      interval_min       INTEGER NOT NULL DEFAULT 15,
      new_files          TEXT NOT NULL DEFAULT 'analyse',
      include_subfolders INTEGER NOT NULL DEFAULT 1,
      types              TEXT NOT NULL DEFAULT '["video","image"]',
      skip_patterns      TEXT NOT NULL DEFAULT '[]',
      min_size_bytes     INTEGER NOT NULL DEFAULT 0,
      created_at         INTEGER NOT NULL,
      last_scan_at       INTEGER,
      last_change_at     INTEGER,
      last_error         TEXT
    );

    -- stream_cache is GONE (round 3). Segments are never kept: they live in
    -- memory while a file plays and are dropped when it stops. Dropping the
    -- table costs nothing, because everything it described was derived data
    -- that regenerates, and leaving it would leave rows pointing at segments
    -- no longer anywhere on the machine.
    DROP TABLE IF EXISTS stream_cache;
  `);

  // Gamify migrations — the table may predate these columns in early DBs
  const gamifyCols = new Set(
    db.prepare('PRAGMA table_info(gamify_stats)').all().map(c => c.name)
  );
  for (const [name, type] of [['last_settled_date', 'TEXT'], ['selected_theme', 'TEXT']]) {
    if (!gamifyCols.has(name)) {
      db.exec(`ALTER TABLE gamify_stats ADD COLUMN ${name} ${type}`);
      console.log(`  DB migration: added gamify_stats.${name}`);
    }
  }

  // saved_notes migrations — colored, reorderable snippet chips
  const noteCols = new Set(
    db.prepare('PRAGMA table_info(saved_notes)').all().map(c => c.name)
  );
  for (const [name, type] of [['color', 'TEXT'], ['sort_order', 'INTEGER DEFAULT 0']]) {
    if (!noteCols.has(name)) {
      db.exec(`ALTER TABLE saved_notes ADD COLUMN ${name} ${type}`);
      console.log(`  DB migration: added saved_notes.${name}`);
    }
  }
  // Seed sort_order for pre-existing rows so their current (creation) order is kept
  if (!noteCols.has('sort_order')) {
    const rows = db.prepare('SELECT id FROM saved_notes ORDER BY created_at ASC, id ASC').all();
    const upd = db.prepare('UPDATE saved_notes SET sort_order = ? WHERE id = ?');
    rows.forEach((r, i) => upd.run(i, r.id));
  }

  // collections migrations — hierarchical folders (parent_id + kind)
  const collCols = new Set(
    db.prepare('PRAGMA table_info(collections)').all().map(c => c.name)
  );
  for (const [name, type] of [['parent_id', 'INTEGER'], ['kind', "TEXT NOT NULL DEFAULT 'collection'"]]) {
    if (!collCols.has(name)) {
      db.exec(`ALTER TABLE collections ADD COLUMN ${name} ${type}`);
      console.log(`  DB migration: added collections.${name}`);
    }
  }

  // collection_items.skipped: 1 = playback passes over this file in this
  // collection (Skip on tracks); it keeps its place in the order. An older
  // Vault never names the column, so it just plays every file.
  const collItemCols = new Set(db.prepare('PRAGMA table_info(collection_items)').all().map(c => c.name));
  if (!collItemCols.has('skipped')) {
    db.exec('ALTER TABLE collection_items ADD COLUMN skipped INTEGER NOT NULL DEFAULT 0');
    console.log('  DB migration: added collection_items.skipped');
  }

  // face_groups: person lock + screen time (FACES_PEOPLE_SPEC section 1).
  // cluster_id (in the table from the start) is the person id.
  const faceGroupCols = new Set(db.prepare('PRAGMA table_info(face_groups)').all().map(c => c.name));
  // not_face: the user said this crop is not a face (always set with
  // hidden = 1), kept for tuning detection later (FACES_FEEDBACK_SPEC E6).
  // norm: the best (largest) SFace norm among the group's exemplars, NULL for
  // faces found before norms were kept (treated as clear). sort_held: the
  // sorting job left this low-norm face unsorted (it may join a person but
  // never starts one); it is tried again when new people appear.
  // recheck_from: the person the one-time join re-check took this face out of
  // (people-sort.js), so "Might also be" offers it back; NULL otherwise. Older
  // versions never read it (a re-check there simply drops it).
  // confirmed: a user put THIS face in its person (add, Yes, merge, move,
  // restore, cover); person_locked alone may come from naming in 3.7, which
  // locked every face of the person. recheck_ask: the person the join
  // re-check asks about this locked face ("Check N faces in X"); NULL = nothing to ask.
  for (const [name, type] of [['person_locked', 'INTEGER NOT NULL DEFAULT 0'], ['screen_s', 'REAL'], ['not_face', 'INTEGER NOT NULL DEFAULT 0'],
    ['norm', 'REAL'], ['sort_held', 'INTEGER NOT NULL DEFAULT 0'], ['recheck_from', 'INTEGER'],
    ['confirmed', 'INTEGER NOT NULL DEFAULT 0'], ['recheck_ask', 'INTEGER']]) {
    if (!faceGroupCols.has(name)) db.exec(`ALTER TABLE face_groups ADD COLUMN ${name} ${type}`);
  }
  const faceVectorCols = new Set(db.prepare('PRAGMA table_info(face_vectors)').all().map(c => c.name));
  if (!faceVectorCols.has('norm')) db.exec('ALTER TABLE face_vectors ADD COLUMN norm REAL');   // SFace norm before L2
  // Face model switch (FACE_MODELS_SPEC, lib/faces/model-switch.js): a file's
  // vectors of the model it is being switched AWAY from, kept so searches with
  // a query face that only exists in that model still find it, and so going
  // back is a swap. Emptied when the switch finishes. face_vectors itself
  // always holds the vectors of face_groups.model.
  db.exec(`CREATE TABLE IF NOT EXISTS face_vectors_prev (
    id INTEGER PRIMARY KEY, group_id INTEGER NOT NULL, media_id INTEGER NOT NULL, model TEXT NOT NULL,
    frame_time_s REAL, bbox TEXT, det_score REAL, embedding BLOB NOT NULL, norm REAL)`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_face_vectors_prev_group ON face_vectors_prev(group_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_face_vectors_prev_media ON face_vectors_prev(media_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_face_vectors_prev_model ON face_vectors_prev(model)');
  // Person details (STUDIOS_SPEC section 1). born: 'YYYY' | 'YYYY-MM' | 'YYYY-MM-DD'.
  const facePeopleCols = new Set(db.prepare('PRAGMA table_info(face_people)').all().map(c => c.name));
  for (const [name, type] of [['aliases', 'TEXT'], ['urls', 'TEXT'], ['description', 'TEXT'], ['notes', 'TEXT'],
    ['year_start', 'INTEGER'], ['year_end', 'INTEGER'], ['born', 'TEXT'],
    // Import from Stash (2026-12-08): free text, people only, never in a people pack.
    ['measurements', 'TEXT']]) {
    if (!facePeopleCols.has(name)) db.exec(`ALTER TABLE face_people ADD COLUMN ${name} ${type}`);
  }
  // A person in a file without a face (lib/faces/file-links.js): said by the
  // user or an import (source, e.g. 'stash'). It counts wherever Vault answers
  // "files of this person" or "people in this file", next to face_groups.
  // A file's links go with the file (faces store cleanupForMedia), a person's
  // with the person (the trigger below, whichever path deletes them), and a
  // merge moves them to the survivor (people.js mergeInto).
  db.exec(`CREATE TABLE IF NOT EXISTS media_people (
    media_id INTEGER NOT NULL, person_id INTEGER NOT NULL, source TEXT NOT NULL, created_at TEXT NOT NULL,
    PRIMARY KEY (media_id, person_id))`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_media_people_person ON media_people(person_id)');
  db.exec(`CREATE TRIGGER IF NOT EXISTS media_people_person_ad AFTER DELETE ON face_people
    BEGIN DELETE FROM media_people WHERE person_id = old.id; END`);
  // The user took this person off this file (file-links.js removeFromFiles,
  // "Not this person"): an import never links the pair again; the user adding
  // it back by hand clears it. Goes with the file, with the person (trigger),
  // and moves on a merge, like media_people.
  db.exec(`CREATE TABLE IF NOT EXISTS media_people_removed (
    media_id INTEGER NOT NULL, person_id INTEGER NOT NULL, removed_at TEXT NOT NULL,
    PRIMARY KEY (media_id, person_id))`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_media_people_removed_person ON media_people_removed(person_id)');
  db.exec(`CREATE TRIGGER IF NOT EXISTS media_people_removed_person_ad AFTER DELETE ON face_people
    BEGIN DELETE FROM media_people_removed WHERE person_id = old.id; END`);
  // People packs (lib/peoplepack/import.js, PEOPLE_PACK_SPEC section 3.3).
  // people_packs: one row per imported pack; counts is the JSON the result
  // screen showed. people_pack_changes: everything a pack put in the library,
  // so Take out can remove exactly that. target 'person' | 'studio' |
  // 'member'; row_id the face_people / studios id (for 'member' the studio,
  // with person_id the person). change: 'created' (the pack made the row;
  // value = the updated_at it was written with, so "edited since" is a
  // compare), 'alias' | 'url' (value = the exact text appended), 'field'
  // (field = description | born | years; value = what was filled in, years
  // as JSON [start, end]), 'name' (the receiver chose the pack's name: value
  // = that name, prev = their own), 'added' (a membership).
  db.exec(`CREATE TABLE IF NOT EXISTS people_packs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT NOT NULL, added_at TEXT NOT NULL, counts TEXT NOT NULL,
    name_sure INTEGER NOT NULL DEFAULT 0)`);
  db.exec(`CREATE TABLE IF NOT EXISTS people_pack_changes (
    id INTEGER PRIMARY KEY AUTOINCREMENT, pack_id INTEGER NOT NULL, target TEXT NOT NULL, row_id INTEGER NOT NULL,
    person_id INTEGER, change TEXT NOT NULL, field TEXT, value TEXT, prev TEXT)`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_people_pack_changes_pack ON people_pack_changes(pack_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_people_pack_changes_row ON people_pack_changes(target, row_id)');
  // Face fingerprints from people packs (lib/faces/pack-refs.js): reference
  // vectors kept apart from the receiver's own faces; they only ever make
  // "Same person?" questions. model = the pack's model id; kind 'mean' |
  // 'sub-mean'; vector 512 x float32 LE, L2-normalised. A person's refs move
  // with a merge and go with the person, a pack's go with Take out.
  // set_aside (lib/peoplepack/hub-check.js): NULL = takes part; 'pending' =
  // stored, not checked yet (never compared); 'hub' | 'twin' = set aside by
  // the check (kept so the page can say so, never compared, goes with the pack).
  db.exec(`CREATE TABLE IF NOT EXISTS face_pack_refs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, pack_id INTEGER NOT NULL, person_id INTEGER NOT NULL,
    model TEXT NOT NULL, kind TEXT NOT NULL, vector BLOB NOT NULL, set_aside TEXT)`);
  if (!new Set(db.prepare('PRAGMA table_info(face_pack_refs)').all().map(c => c.name)).has('set_aside')) {
    db.exec('ALTER TABLE face_pack_refs ADD COLUMN set_aside TEXT');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_face_pack_refs_person ON face_pack_refs(person_id, model)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_face_pack_refs_pack ON face_pack_refs(pack_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_face_pack_refs_aside ON face_pack_refs(set_aside, model)');
  // Face pictures from people packs (lib/faces/pack-pictures.js): at most one
  // per person, shown only while the person has no face of their own. The
  // JPEG (made by Vault's own encoder from the pack's raw pixels) is stored
  // under the row id: secure-assets (0, 'face-pic-<id>') or
  // <thumbnailDir>/face-pictures/<id>.jpg. pack_id: the pack that brought it
  // (Take out removes it); it follows a merge only into a person with no cover.
  db.exec(`CREATE TABLE IF NOT EXISTS face_pack_pictures (
    id INTEGER PRIMARY KEY AUTOINCREMENT, person_id INTEGER NOT NULL UNIQUE, pack_id INTEGER NOT NULL, created_at TEXT NOT NULL)`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_face_pack_pictures_pack ON face_pack_pictures(pack_id)');
  // "Name sure matches" (lib/faces/pack-auto.js, 2026-12-05). people_packs.name_sure:
  // 1 = this pack's fingerprints that passed the check may name a face by
  // themselves at the join rule; 0 = questions only. Packs added before the
  // column existed get 0 (they were added under "questions only"); apply
  // always writes the user's choice (default 1).
  if (!new Set(db.prepare('PRAGMA table_info(people_packs)').all().map(c => c.name)).has('name_sure')) {
    db.exec('ALTER TABLE people_packs ADD COLUMN name_sure INTEGER NOT NULL DEFAULT 0');
  }
  // face_pack_auto: every face group a pack named by itself, so Undo and Take
  // out can put it back. One row per (group, pack): a group several packs
  // with the setting on named is recorded against each of them. how 'joined'
  // (an arriving face the sorting job put in the person) | 'merged' (an
  // unnamed person "Check fingerprints" merged into the person; from_person =
  // that person's id, recreated with the same id on undo). prev: JSON of what
  // undo restores ({ g: group marks, p: the unnamed person's timestamps }).
  // name_key: the person's name key when it was named (a rename since = the
  // user acted on it).
  db.exec(`CREATE TABLE IF NOT EXISTS face_pack_auto (
    group_id INTEGER NOT NULL, pack_id INTEGER NOT NULL, person_id INTEGER NOT NULL, how TEXT NOT NULL,
    from_person INTEGER, prev TEXT, name_key TEXT, at TEXT NOT NULL, PRIMARY KEY (group_id, pack_id))`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_face_pack_auto_pack ON face_pack_auto(pack_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_face_pack_auto_person ON face_pack_auto(person_id)');
  // face_pack_auto_blocks: a face Undo or Take out put back is never named into
  // that person by a pack again (pack_id: the pack that was undone, for the
  // record). It blocks pack naming only; questions and the user's own moves stay.
  db.exec(`CREATE TABLE IF NOT EXISTS face_pack_auto_blocks (
    group_id INTEGER NOT NULL, person_id INTEGER NOT NULL, pack_id INTEGER, at TEXT NOT NULL, PRIMARY KEY (group_id, person_id))`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_face_pack_auto_blocks_person ON face_pack_auto_blocks(person_id)');
  // People pack export, fingerprints in the face model the library is not on
  // (lib/peoplepack/other-model.js): per face group and model, the group's
  // vector re-read from its source frames (status 'ok'), or why it could not
  // be ('missing' / 'unreadable' / 'nomatch', vector empty). sig: the group as
  // it was read (file, when it was indexed, group model, exemplar places); a
  // row whose sig no longer matches is ignored. file_sig (failures only): the
  // file's path, size and mtime then, so a file that comes back is read again.
  db.exec(`CREATE TABLE IF NOT EXISTS face_export_cache (
    group_id INTEGER NOT NULL, model TEXT NOT NULL, vector BLOB NOT NULL, created_at TEXT NOT NULL,
    sig TEXT, status TEXT, file_sig TEXT,
    PRIMARY KEY (group_id, model))`);
  {
    const cols = new Set(db.prepare('PRAGMA table_info(face_export_cache)').all().map(c => c.name));
    for (const c of ['sig', 'status', 'file_sig']) if (!cols.has(c)) db.exec(`ALTER TABLE face_export_cache ADD COLUMN ${c} TEXT`);
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_face_groups_cluster ON face_groups(cluster_id)');
  // The people sorting job walks unsorted faces best detection first.
  // (v2 also skips held faces: a walk must not step over thousands of them.)
  db.exec('DROP INDEX IF EXISTS idx_face_groups_unsorted');
  db.exec('CREATE INDEX IF NOT EXISTS idx_face_groups_unsorted2 ON face_groups(det_score DESC, id) WHERE cluster_id IS NULL AND hidden = 0 AND sort_held = 0');
  db.exec('CREATE INDEX IF NOT EXISTS idx_face_groups_held ON face_groups(id) WHERE sort_held = 1 AND cluster_id IS NULL AND hidden = 0');
  db.exec('CREATE INDEX IF NOT EXISTS idx_face_groups_recheck ON face_groups(recheck_from) WHERE recheck_from IS NOT NULL');
  db.exec('CREATE INDEX IF NOT EXISTS idx_face_groups_ask ON face_groups(recheck_ask) WHERE recheck_ask IS NOT NULL');
  // Only the trashed rows: lets caches (faces "Might also be") notice a trash
  // or restore with a query that walks the trash, not the library.
  db.exec('CREATE INDEX IF NOT EXISTS idx_media_trashed ON media(id) WHERE user_trashed = 1');

  // Migrate older databases created before the columns above existed
  ensureColumns(db);

  // Indexes on migrated columns — must come AFTER ensureColumns, otherwise
  // they'd fail on a legacy DB that doesn't have the columns yet
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_media_name_key ON media(name_key);
    CREATE INDEX IF NOT EXISTS idx_media_dupe_group ON media(dupe_group);
    CREATE INDEX IF NOT EXISTS idx_media_studio ON media(studio_id) WHERE studio_id IS NOT NULL;
    -- Which face model indexed each file: model-switch progress, the library's model mix.
    CREATE INDEX IF NOT EXISTS idx_media_faces_model ON media(faces_model) WHERE faces_model IS NOT NULL;
  `);

  // Library search: ext column, FTS tables, sync triggers, version counter.
  // DDL only; the server fills the tables in the background (library-index.js).
  require('./library-index').ensureSchema(db);

  // Flow: each file's measured music (lib/flow/store.js).
  require('./flow/store').ensureSchema(db);
  // Flow: saved orders, named per collection (lib/flow/saved.js).
  require('./flow/saved').ensureSchema(db);
  // Flow: the custom order kept while a shape is in (lib/flow/custom.js).
  require('./flow/custom').ensureSchema(db);

  // Stream tags: lanes, tags and which files carry them (lib/stream-tags.js).
  require('./stream-tags').ensureSchema(db);

  // Tag clean-up: each file's own words beside its tags, merges (lib/tag-tidy.js).
  require('./tag-tidy').ensureSchema(db);

  // Stage set log: what Stage played, the last 20 sets (lib/stage/setlog.js).
  require('./stage/setlog').ensureSchema(db);

  // Share privately: share records, parts, gofile accounts (lib/share/store.js).
  require('./share/store').ensureSchema(db);

  return db;
}

/**
 * Make a connection from openChecked() the library's connection. Refused
 * (DB_ALREADY_OPEN) when one is already open, so there is never a second
 * read-write connection to the library; the caller then closes its own.
 */
function adopt(db) {
  if (dbInstance) {
    const e = new Error('The library is already open.'); e.code = 'DB_ALREADY_OPEN'; throw e;
  }
  dbInstance = db;
  return db;
}

/** True while the library has an open connection. Never opens one. */
function isOpen() { return !!dbInstance; }

/**
 * Get existing database instance or initialize new one
 */
function get() {
  return dbInstance || init();
}

/**
 * Close the database connection
 */
function close() {
  if (dbInstance) {
    dbInstance.close();
    dbInstance = null;
    _viewerSelect = null;
  }
}

/**
 * Test a candidate passphrase against the on-disk DB WITHOUT touching the live
 * connection. Only read-only connections are used (lib/db-open-guard.js): a
 * read-write probe with a wrong key would start rolling back a hot journal
 * (truncating the file) before the cipher rejected the key, so this never
 * mutates the file. Used by vault.changePassword() to re-confirm the current
 * pass.
 * @returns {boolean} true iff `candidate` decrypts the database
 */
function verifyPassword(candidate, dbPath = config.paths.database) {
  if (!_hasCipher) return false;          // can't verify without the cipher build
  try {
    return openGuard.keyFits(Database, dbPath, candidate || null);
  } catch {
    return false;
  }
}

/**
 * Check if media file is already processed (successfully)
 */
function isProcessed(filepath) {
  const db = get();
  const row = db.prepare('SELECT id, processing_error FROM media WHERE filepath = ?').get(filepath);
  return row && !row.processing_error;
}

// Vision API errors are transient (JSON parse errors, etc.) and may succeed on retry
const VISION_ERROR_TERMS = ['vision', 'api', 'json', 'parse', 'expected'];

function isVisionError(errorText) {
  const error = errorText.toLowerCase();
  return VISION_ERROR_TERMS.some(term => error.includes(term));
}

/**
 * Check if media file has a Vision API error (JSON parse errors, etc.)
 */
function hasVisionApiError(filepath) {
  const db = get();
  const row = db.prepare('SELECT processing_error FROM media WHERE filepath = ?').get(filepath);
  if (!row || !row.processing_error) return false;
  return isVisionError(row.processing_error);
}

// Marker for stub rows inserted at scan start (visible in the viewer
// immediately, AI analysis backfills). Treated like 'new' — any later scan
// picks them up without --reprocess/--retry-errors.
const UNSCANNED_MARKER = 'unscanned';

/**
 * Check processing status for a file
 * Returns: 'new' | 'success' | 'vision_error' | 'other_error'
 */
function getProcessingStatus(filepath) {
  const db = get();
  const row = db.prepare('SELECT id, processing_error FROM media WHERE filepath = ?').get(filepath);

  if (!row) return 'new';
  if (!row.processing_error) return 'success';
  if (row.processing_error === UNSCANNED_MARKER) return 'new';
  return isVisionError(row.processing_error) ? 'vision_error' : 'other_error';
}

/**
 * Insert lightweight stub rows for files about to be scanned, so they show
 * up in the viewer (playable, taggable) before the AI analysis finishes.
 * Existing rows are left alone. @returns {number} stubs inserted
 */
function insertStubs(files) {
  const db = get();
  const fs = require('fs');
  // file_mtime_ms rides along so a folder watcher can later tell this file
  // changed (lib/watchers/). watchNew marks rows a watcher added (the New tag).
  // A caller that has just stat'd the file (a watcher) passes size/mtimeMs.
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO media (filepath, filename, media_type, filesize_bytes, file_mtime_ms, watch_new, quick_hash, processing_error)
    VALUES (?, ?, ?, ?, ?, ?, ?, '${UNSCANNED_MARKER}')
  `);
  const run = db.transaction((list) => {
    let n = 0;
    for (const f of list) {
      let size = Number.isFinite(f.size) ? f.size : null;
      let mtime = Number.isFinite(f.mtimeMs) ? Math.trunc(f.mtimeMs) : null;
      if (size === null || mtime === null) {
        try { const st = fs.statSync(f.path); size = st.size; mtime = Math.trunc(st.mtimeMs); } catch {}
      }
      n += stmt.run(f.path, f.name, f.mediaType, size, mtime, f.watchNew ? 1 : 0, f.quickHash || null).changes;
    }
    return n;
  });
  return run(files);
}

/**
 * Get count of files with Vision API errors
 */
function getVisionErrorCount() {
  const db = get();
  const row = db.prepare(`
    SELECT COUNT(*) as count FROM media
    WHERE processing_error IS NOT NULL
    AND (
      LOWER(processing_error) LIKE '%vision%' OR
      LOWER(processing_error) LIKE '%api%' OR
      LOWER(processing_error) LIKE '%json%' OR
      LOWER(processing_error) LIKE '%parse%' OR
      LOWER(processing_error) LIKE '%expected%'
    )
  `).get();
  return row?.count || 0;
}

/* ── Clean (canonicalized) array metadata ──────────────────────────────────
   Cheap, deterministic normalization — NO AI. lowercase + trim + collapse
   internal whitespace + drop empties + de-dupe (case-insensitive, since we've
   lowercased). Non-destructive: writes to media_clean, never touches the raw
   media columns, so it can be re-run any time the rules improve. */

/** Normalize one raw JSON array string (or array) → cleaned JSON array string. */
function cleanArrayJson(raw) {
  let arr;
  try { arr = Array.isArray(raw) ? raw : JSON.parse(raw || '[]'); }
  catch { arr = []; }
  if (!Array.isArray(arr)) arr = [];
  const seen = new Set();
  const out = [];
  for (const v of arr) {
    if (v == null) continue;
    const s = String(v).trim().replace(/\s+/g, ' ').toLowerCase();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return JSON.stringify(out);
}

const _cleanUpsert = () => get().prepare(`
  INSERT INTO media_clean (media_id, themes, tags, locations, updated_at)
  VALUES (?, ?, ?, ?, datetime('now'))
  ON CONFLICT(media_id) DO UPDATE SET
    themes = excluded.themes, tags = excluded.tags,
    locations = excluded.locations, updated_at = excluded.updated_at
`);

/** Derive + store the clean row for one media id from raw values. */
function upsertClean(mediaId, { themes, tags, locations } = {}) {
  try {
    _cleanUpsert().run(mediaId, cleanArrayJson(themes), cleanArrayJson(tags), cleanArrayJson(locations));
  } catch { /* media_clean absent on an ancient DB — non-fatal */ }
}

/** Rebuild the entire media_clean table from current raw metadata (CLI: clean). */
function backfillClean() {
  const db = get();
  const rows = db.prepare('SELECT id, themes, tags, locations FROM media').all();
  const up = _cleanUpsert();
  const run = db.transaction((list) => {
    for (const r of list) up.run(r.id, cleanArrayJson(r.themes), cleanArrayJson(r.tags), cleanArrayJson(r.locations));
  });
  run(rows);
  return rows.length;
}

/** Distinct cleaned theme values across the library, most-frequent first —
 *  fed back to the scan prompt as soft vocabulary (see config/prompts.js). */
function distinctCleanThemes(limit = 60) {
  try {
    const rows = get().prepare('SELECT themes FROM media_clean').all();
    const freq = new Map();
    for (const r of rows) {
      let arr = [];
      try { arr = JSON.parse(r.themes || '[]'); } catch {}
      for (const t of arr) freq.set(t, (freq.get(t) || 0) + 1);
    }
    return [...freq.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit).map(e => e[0]);
  } catch { return []; }
}

// The row says something about its file: an analysis, or a transcript made by Subtitles.
// Tags count only when the AI wrote them: a file that has nothing but the
// user's own tags was not analysed (lib/tag-tidy.js keeps the two apart).
const HAS_ANALYSIS = ['description', require('./tag-tidy').AI_TAGS_SQL, 'themes', 'locations', 'transcribed_text', 'audio_transcription']
  .map(c => `COALESCE(${c}, '') NOT IN ('', '[]')`).join(' OR ');

/** Does this file's row hold an analysis or a transcript, whatever its last scan did? */
function hasAnalysis(filepath) {
  return !!get().prepare(`SELECT 1 FROM media WHERE filepath = ? AND (${HAS_ANALYSIS})`).get(filepath);
}

/**
 * A rescan of a file that already has an analysis failed: record the error and
 * leave the analysis alone. False when there is none to keep.
 */
function keepAnalysis(filepath, error) {
  return get().prepare(`UPDATE media SET processing_error = ? WHERE filepath = ? AND (${HAS_ANALYSIS})`)
    .run(error, filepath).changes > 0;
}

/** The transcript the row has now, or null. */
function savedTranscript(filepath) {
  const row = get().prepare('SELECT audio_transcription FROM media WHERE filepath = ?').get(filepath);
  return (row && row.audio_transcription) || null;
}

/**
 * Save media metadata to database.
 *
 * Uses UPSERT (not INSERT OR REPLACE) so reprocessing a file updates the
 * AI-extracted fields while PRESERVING user columns (stars, ratings, notes,
 * flags) and the thumbnail path. INSERT OR REPLACE would wipe them.
 */
function saveMedia(data) {
  const db = get();
  const { nameKey } = require('./dupes');
  // Every scan, rescan and duplicate clone writes through here: the model's
  // content_type is checked against the prompt's choices before it is kept.
  const { normalizeContentType } = require('./content-type');
  const stmt = db.prepare(`
    INSERT INTO media (
      filepath, filename, media_type, duration_seconds, width, height, filesize_bytes,
      language, themes, explicit, locations, quality_flag, description, tags, content_type,
      media_elements, transcribed_text, audio_transcription,
      frames_analyzed, processed_at, model_used, processing_error, name_key
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), ?, ?, ?)
    ON CONFLICT(filepath) DO UPDATE SET
      filename = excluded.filename,
      media_type = excluded.media_type,
      duration_seconds = excluded.duration_seconds,
      width = excluded.width,
      height = excluded.height,
      filesize_bytes = excluded.filesize_bytes,
      language = excluded.language,
      themes = excluded.themes,
      explicit = excluded.explicit,
      locations = excluded.locations,
      quality_flag = excluded.quality_flag,
      description = excluded.description,
      tags = excluded.tags,
      content_type = excluded.content_type,
      media_elements = excluded.media_elements,
      transcribed_text = excluded.transcribed_text,
      audio_transcription = excluded.audio_transcription,
      frames_analyzed = excluded.frames_analyzed,
      processed_at = excluded.processed_at,
      model_used = excluded.model_used,
      processing_error = excluded.processing_error,
      name_key = excluded.name_key
  `);

  // The scan's tags are the AI's words. What the file shows also has the
  // user's own tags, leaves out the ones they removed and follows the merges
  // (lib/tag-tidy.js); both are written in this one transaction.
  const tagTidy = require('./tag-tidy');
  let id;
  const res = db.transaction(() => {
    const plan = tagTidy.planSave(db, data.filepath, data.tags);
    const out = stmt.run(
    data.filepath,
    data.filename,
    data.mediaType,
    data.duration,
    data.width,
    data.height,
    data.filesize,
    data.language || 'unknown',
    JSON.stringify(data.themes || []),
    data.explicit ? 1 : 0,
    JSON.stringify(data.locations || []),
    data.qualityFlag,
    data.description || '',
    JSON.stringify(plan.tags),
    normalizeContentType(data.contentType),
    JSON.stringify(data.mediaElements || []),
    JSON.stringify(data.transcribedText || []),
    data.audioTranscription || null,
    data.framesAnalyzed,
    data.model || 'unknown',
    data.error || null,
    nameKey(data.filename)
    );
    // Keep the clean copy in step (UPSERT means lastInsertRowid is unset on an
    // update — look the id up by filepath either way).
    id = getMediaId(data.filepath);
    if (id) {
      plan.commit(id);
      upsertClean(id, { themes: data.themes, tags: plan.tags, locations: data.locations });
    }
    return out;
  })();
  // The scan already ran ffprobe; store the codec columns from that same call
  // so the first play does not have to probe again.
  if (id && data.streamInfo) {
    try { saveStreamInfo(id, data.streamInfo); } catch { /* codec columns are best-effort */ }
  }

  return res;
}

/**
 * Save a pending file operation
 */
function savePendingOperation(mediaId, operation, sourcePath, targetPath, command) {
  const db = get();

  // Delete existing operation for this media
  db.prepare('DELETE FROM pending_operations WHERE media_id = ?').run(mediaId);

  const stmt = db.prepare(`
    INSERT INTO pending_operations (media_id, operation, source_path, target_path, command)
    VALUES (?, ?, ?, ?, ?)
  `);
  return stmt.run(mediaId, operation, sourcePath, targetPath, command);
}

/**
 * Get media ID by filepath
 */
function getMediaId(filepath) {
  const db = get();
  const row = db.prepare('SELECT id FROM media WHERE filepath = ?').get(filepath);
  return row?.id;
}

/* Attach derived, read-only fields the UI wants but that aren't stored raw:
   language_name (full display name) + language_code (canonical ISO code, for
   the compact card badge) + *_clean (normalized arrays). Non-destructive —
   computed on read, raw columns untouched. */
const { langName, canonLang } = require('./lang');
function _withDerived(row) {
  if (!row) return row;
  row.language_name = langName(row.language);
  row.language_code = canonLang(row.language);   // 'en' | 'none' | null
  return row;
}

/**
 * Get a media row by id
 */
function getById(id) {
  const db = get();
  const row = db.prepare(`
    SELECT m.*, mc.themes AS themes_clean, mc.tags AS tags_clean, mc.locations AS locations_clean
    FROM media m LEFT JOIN media_clean mc ON mc.media_id = m.id
    WHERE m.id = ?
  `).get(id);
  return _withDerived(row);
}

/**
 * Get a media row by filepath
 */
function getByPath(filepath) {
  const db = get();
  return db.prepare('SELECT * FROM media WHERE filepath = ?').get(filepath);
}

// Columns the viewer is allowed to write via the server API
const USER_WRITABLE_COLUMNS = new Set([
  'user_notes', 'user_starred', 'user_rating', 'user_flagged_delete',
  'playback_failed', 'last_position',
]);

/**
 * Update user-editable fields on a media row (by id).
 * @param {number} id
 * @param {object} fields - subset of USER_WRITABLE_COLUMNS
 * @returns {boolean} true if a row was updated
 */
function setUserFields(id, fields) {
  const db = get();
  const cols = Object.keys(fields).filter(k => USER_WRITABLE_COLUMNS.has(k));
  if (cols.length === 0) return false;

  const sets = cols.map(c => `${c} = ?`).join(', ');
  const values = cols.map(c => fields[c]);
  const result = db.prepare(`UPDATE media SET ${sets} WHERE id = ?`).run(...values, id);
  return result.changes > 0;
}

// AI-extracted columns the viewer may correct by hand (✏️ edit in sidebar).
// Array-valued fields arrive as arrays and are stored as JSON strings —
// same shape saveMedia writes, so scans and edits stay interchangeable.
const AI_EDITABLE_COLUMNS = new Set([
  'description', 'language', 'content_type', 'quality_flag',
  'themes', 'tags', 'locations', 'explicit', 'media_elements',
]);
const AI_ARRAY_COLUMNS = new Set(['themes', 'tags', 'locations', 'media_elements']);

function setAiFields(id, fields) {
  const db = get();
  const all = Object.keys(fields).filter(k => AI_EDITABLE_COLUMNS.has(k));
  if (all.length === 0) return false;
  // Tags are not written as a list: what is new in it becomes the user's own
  // tag, what is gone is kept off this file, and the AI's words stay as they
  // were (lib/tag-tidy.js setEffective).
  const cols = all.filter(c => c !== 'tags');
  const result = db.transaction(() => {
    let changes = 0;
    if (cols.length) {
      const sets = cols.map(c => `${c} = ?`).join(', ');
      const values = cols.map(c => {
        if (AI_ARRAY_COLUMNS.has(c)) return JSON.stringify(Array.isArray(fields[c]) ? fields[c] : []);
        if (c === 'explicit') return fields[c] ? 1 : 0;
        return fields[c] == null ? null : String(fields[c]);
      });
      changes = db.prepare(`UPDATE media SET ${sets} WHERE id = ?`).run(...values, id).changes;
    }
    if (all.includes('tags') && require('./tag-tidy').setEffective(db, id, fields.tags)) changes = 1;
    return { changes };
  })();

  // A hand-edit to themes/tags/locations must refresh the clean copy too
  if (result.changes > 0 && ['themes', 'tags', 'locations'].some(k => cols.includes(k))) {
    const row = getById(id);
    upsertClean(id, { themes: row.themes, tags: row.tags, locations: row.locations });
  }
  return result.changes > 0;
}

/**
 * Permanently delete media ROWS (records only — files on disk untouched).
 * Cleans up per-row references in other tables. Caller handles thumbnail
 * files + embedding cache.
 * @returns {number} rows deleted
 */
function deleteRecords(ids) {
  const db = get();
  const del = db.prepare('DELETE FROM media WHERE id = ?');
  const delOps = db.prepare('DELETE FROM pending_operations WHERE media_id = ?');
  const delColl = db.prepare('DELETE FROM collection_items WHERE media_id = ?');
  const delQueue = db.prepare('DELETE FROM play_queue WHERE media_id = ?');
  const delClean = db.prepare('DELETE FROM media_clean WHERE media_id = ?');
  const delStreamIdx = db.prepare('DELETE FROM stream_index WHERE media_id = ?');
  const delFlow = db.prepare('DELETE FROM media_flow WHERE media_id = ?');
  const musicCleanup = require('./musicid/repo').cleanupForMedia;
  const gameCleanup = require('./games/repo').cleanupForMedia;
  const pmvCleanup = require('./pmv/repo').cleanupForMedia;
  const subsCleanup = require('./subtitles/repo').cleanupForMedia;
  const beatsCleanup = require('./beats/store').cleanupForMedia;
  const streamTagsCleanup = require('./stream-tags').cleanupForMedia;
  const tagSrcCleanup = require('./tag-tidy').cleanupForMedia;
  const facesStore = require('./faces/store');
  const faceGroupIds = [];
  const secureAssets = require('./secure-assets');
  const killStream = require('./stream/session').killNow;
  // Stop every remux producer BEFORE the transaction opens: it holds the source
  // file open, which on Windows is enough to make the delete itself fail, and it
  // would go on making segments for a record that is about to stop existing.
  // killNow() is synchronous on purpose: this transaction cannot await anything.
  for (const id of ids) {
    try { killStream(id); } catch {}
  }
  const run = db.transaction((idList) => {
    let n = 0;
    for (const id of idList) {
      delOps.run(id);
      delColl.run(id);
      delQueue.run(id);
      delClean.run(id);
      delFlow.run(id);
      streamTagsCleanup(db, id);
      tagSrcCleanup(db, id);
      musicCleanup(db, id);
      gameCleanup(db, id);
      pmvCleanup(db, id);
      subsCleanup(db, id);
      beatsCleanup(db, id);
      // Face groups/vectors (encrypted crops go with secureAssets.deleteAll
      // below; plain crop files are unlinked after the commit).
      faceGroupIds.push(...facesStore.cleanupForMedia(db, id));
      // Purge the encrypted derived-artifact store too (thumbs/scrub/beat/subs).
      // Separate DB connection — safe to call inside the main-DB transaction.
      try { secureAssets.deleteAll(id); } catch {}
      // The keyframe index follows the record out; a stale stream_index row
      // would otherwise outlive every other trace of the file. (The producer
      // and its in-memory segments went with the killNow() sweep above.)
      try { delStreamIdx.run(id); } catch {}
      n += del.run(id).changes;
    }
    // Saved orders' own skips forget the files gone (lib/flow/saved.js).
    if (n) require('./flow/saved').pruneSkips(db);
    return n;
  });
  // Plain face crops are files, so they go only once the delete is durable.
  // Nested inside an outer transaction (migrate apply -> repointPath), that is
  // not yet the case here: defer to the next turn, when the outermost
  // transaction has committed or rolled back (removePlainCropsIfGone keeps any
  // crop whose group a rollback brought back).
  const nested = db.inTransaction;
  const n = run(ids);
  if (faceGroupIds.length) {
    if (nested) setImmediate(() => facesStore.removePlainCropsIfGone(faceGroupIds));
    else facesStore.removePlainCrops(faceGroupIds);
  }
  return n;
}

// ── Streaming: codec columns and the keyframe index ─────────────────────────

/** Write the codec columns for one row (see lib/media-info.getStreamInfo). */
function saveStreamInfo(id, info) {
  const db = get();
  db.prepare(`
    UPDATE media SET
      duration_seconds = COALESCE(?, duration_seconds),
      width = COALESCE(NULLIF(?, 0), width),
      height = COALESCE(NULLIF(?, 0), height),
      video_codec = ?, audio_codec = ?, pix_fmt = ?,
      codec_profile = ?, codec_level = ?, container = ?,
      probe_version = ?,
      art_stream = COALESCE(?, art_stream)
    WHERE id = ?
  `).run(
    info.duration || null, info.width || 0, info.height || 0,
    info.video_codec, info.audio_codec, info.pix_fmt,
    info.codec_profile, info.codec_level, info.container,
    PROBE_VERSION, Number.isInteger(info.art_stream) ? info.art_stream : null, id
  );
}

/** Record whether a file carries its own picture (see media.art_stream). */
function setArtStream(id, idx) {
  get().prepare('UPDATE media SET art_stream = ? WHERE id = ?').run(idx, id);
}

/**
 * Forget stored thumbnails (the files were just deleted): no path, and no
 * version, so nothing asks for them as if they were still there (the viewer
 * only prefetches pictures that carry a version). Making one again stamps a
 * new version. ids omitted = every row.
 */
function clearThumbnailPaths(ids) {
  const d = get();
  if (!ids) {
    return d.prepare('UPDATE media SET thumbnail_path = NULL, thumb_version = 0 WHERE thumbnail_path IS NOT NULL OR thumb_version > 0').run().changes;
  }
  if (ids === 'step') {
    // One bounded step of the whole-library reset (call until it returns 0).
    return d.prepare(`UPDATE media SET thumbnail_path = NULL, thumb_version = 0 WHERE id IN (
      SELECT id FROM media WHERE thumbnail_path IS NOT NULL OR thumb_version > 0 LIMIT 5000)`).run().changes;
  }
  const st = d.prepare('UPDATE media SET thumbnail_path = NULL, thumb_version = 0 WHERE id = ?');
  let n = 0;
  d.transaction(() => { for (const id of ids) n += st.run(id).changes; })();
  return n;
}

/** Rows still needing a codec probe (the backfill job's work list). */
function rowsNeedingProbe(all = false) {
  return get().prepare(`
    SELECT id, filepath, filename, media_type, duration_seconds
    FROM media
    WHERE media_type IN ('video', 'audio', 'gif')
      AND (user_trashed IS NULL OR user_trashed = 0)
      ${all ? '' : 'AND (probe_version IS NULL OR probe_version < ' + PROBE_VERSION + ')'}
    ORDER BY id
  `).all();
}

/** Stored keyframe index, parsed, or null when absent/stale. */
function getStreamIndex(mediaId, indexVersion) {
  const row = get().prepare('SELECT * FROM stream_index WHERE media_id = ?').get(mediaId);
  if (!row) return null;
  if (indexVersion != null && row.index_version !== indexVersion) return null;
  try {
    return {
      keyframes: JSON.parse(row.keyframes),
      segments: JSON.parse(row.segments),
      containerStart: row.container_start,
      duration: row.duration,
      indexVersion: row.index_version,
    };
  } catch { return null; }
}

function saveStreamIndex(mediaId, idx) {
  get().prepare(`
    INSERT INTO stream_index (media_id, keyframes, segments, container_start, duration, built_at, index_version)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(media_id) DO UPDATE SET
      keyframes = excluded.keyframes, segments = excluded.segments,
      container_start = excluded.container_start, duration = excluded.duration,
      built_at = excluded.built_at, index_version = excluded.index_version
  `).run(mediaId, JSON.stringify(idx.keyframes), JSON.stringify(idx.segments),
    idx.containerStart, idx.duration, Date.now(), idx.indexVersion);
}

function deleteStreamIndex(mediaId) {
  return get().prepare('DELETE FROM stream_index WHERE media_id = ?').run(mediaId).changes;
}

// ── Collections ─────────────────────────────────────────────────────────────

const COLLECTION_KINDS = new Set(['collection', 'folder']);

/** typed error helper — matches the Object.assign(new Error, {code}) convention */
function _collErr(message, code) {
  return Object.assign(new Error(message), { code });
}

/** Ordered collection ids under a folder (depth-first, tree order), folders
 *  skipped — only leaf collections that actually hold media. */
function _orderedDescendantCollections(db, folderId) {
  const childrenStmt = db.prepare(
    'SELECT id, kind FROM collections WHERE parent_id = ? ORDER BY sort_order, created_at, id'
  );
  const out = [];
  const walk = (pid) => {
    for (const ch of childrenStmt.all(pid)) {
      if (ch.kind === 'folder') walk(ch.id);
      else out.push(ch.id);
    }
  };
  walk(folderId);
  return out;
}

/** DISTINCT media across a folder's whole subtree (recursive CTE). */
// The folder's own subtree first (CROSS JOIN), then only its members: the
// planner otherwise walked every collection's items for each folder.
const _folderItemCountSql = `
  WITH RECURSIVE sub(id) AS (
    SELECT id FROM collections WHERE id = ?
    UNION
    SELECT c.id FROM collections c JOIN sub ON c.parent_id = sub.id
  )
  SELECT COUNT(DISTINCT ci.media_id) AS n
  FROM sub CROSS JOIN collection_items ci ON ci.collection_id = sub.id
`;

/**
 * Every collection and folder with its counts, first ids and total length
 * (collectionLength). lengths: false leaves the length fields out (a
 * picker that only lists names).
 */
function getCollections({ lengths = true } = {}) {
  const db = get();
  const rows = db.prepare(
    'SELECT * FROM collections ORDER BY sort_order, created_at, id'
  ).all();
  const collCount = db.prepare('SELECT COUNT(*) AS n FROM collection_items WHERE collection_id = ?');
  const firstIds = db.prepare(`
    SELECT media_id FROM collection_items
    WHERE collection_id = ? ORDER BY position, added_at LIMIT 4
  `);
  const childCount = db.prepare('SELECT COUNT(*) AS n FROM collections WHERE parent_id = ?');
  const folderCount = db.prepare(_folderItemCountSql);
  const collLength = lengths ? _lengthStmt(db, _collectionLengthSqlOf) : null;
  const folderLength = lengths ? _lengthStmt(db, _folderLengthSqlOf) : null;
  for (const c of rows) {
    let len;
    if (c.kind === 'folder') {
      c.child_count = childCount.get(c.id).n;
      c.item_count = folderCount.get(c.id).n;   // DISTINCT media across subtree
      c.first_ids = [];
      len = lengths ? folderLength.get(c.id) : null;
    } else {
      c.child_count = 0;
      c.item_count = collCount.get(c.id).n;
      c.first_ids = firstIds.all(c.id).map(r => r.media_id);
      len = lengths ? collLength.get(c.id) : null;
    }
    // The total length (collectionLength).
    if (len) Object.assign(c, _lengthFields(len));
  }
  return rows;
}

/**
 * Create a collection or folder.
 * @param {string} name
 * @param {{description?:string, parentId?:number|null, kind?:string}} opts
 * @throws {code:'BAD_KIND'|'BAD_PARENT'|'NAME_TAKEN'}
 */
function createCollection(name, opts = {}) {
  const db = get();
  const kind = opts.kind || 'collection';
  if (!COLLECTION_KINDS.has(kind)) throw _collErr(`invalid kind "${kind}"`, 'BAD_KIND');
  const parentId = opts.parentId == null ? null : Number(opts.parentId);
  if (parentId != null) {
    const parent = db.prepare('SELECT kind FROM collections WHERE id = ?').get(parentId);
    if (!parent) throw _collErr('parent not found', 'BAD_PARENT');
    if (parent.kind !== 'folder') throw _collErr('parent must be a folder', 'BAD_PARENT');
  }
  _assertNameFree(db, name, parentId, null);
  const info = db.prepare(
    'INSERT INTO collections (name, description, parent_id, kind, sort_order) VALUES (?, ?, ?, ?, ?)'
  ).run(name, (opts.description || '').toString(), parentId, kind, _nextSortOrder(db, parentId));
  return db.prepare('SELECT * FROM collections WHERE id = ?').get(info.lastInsertRowid);
}

/** One past the highest sort_order among a folder's children, so a new or moved
 *  collection shows last (sort_order is 0 everywhere until a Duplicate numbers it). */
function _nextSortOrder(db, parentId) {
  return db.prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM collections WHERE parent_id IS ?')
    .get(parentId).n;
}

/** Case-insensitive name uniqueness within a parent scope. */
function _assertNameFree(db, name, parentId, excludeId) {
  const clash = db.prepare(`
    SELECT id FROM collections
    WHERE LOWER(name) = LOWER(?)
      AND parent_id IS ?
      AND id IS NOT ?
    LIMIT 1
  `).get(name.trim(), parentId, excludeId);
  if (clash) throw _collErr('a collection with that name already exists here', 'NAME_TAKEN');
}

/**
 * Duplicate a collection: same kind, description and folder, placed right
 * after the original, named "<name> copy" ("copy 2", "copy 3"... when taken
 * among siblings), with every item at the same position so the playlist
 * order is identical. One transaction. Folders are refused.
 * @throws {code:'NOT_FOUND'|'FOLDER_TARGET'}
 * @returns {object} the new collections row
 */
function duplicateCollection(id) {
  const db = get();
  return db.transaction(() => {
    const src = db.prepare('SELECT * FROM collections WHERE id = ?').get(id);
    if (!src) throw _collErr('collection not found', 'NOT_FOUND');
    if (src.kind === 'folder') throw _collErr('folders cannot be duplicated', 'FOLDER_TARGET');

    const taken = new Set(db.prepare('SELECT LOWER(name) AS n FROM collections WHERE parent_id IS ?')
      .all(src.parent_id).map(r => r.n));
    const base = src.name.trim();
    let name = `${base} copy`;
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${base} copy ${n}`;

    const info = db.prepare(
      'INSERT INTO collections (name, description, parent_id, kind) VALUES (?, ?, ?, ?)'
    ).run(name, src.description || '', src.parent_id, src.kind);
    const newId = info.lastInsertRowid;

    // sort_order is 0 for every row until now, so ties fall back to creation
    // order. Number the siblings as they show, with the copy right after the
    // original, so it does not land at the end of the folder.
    const setSort = db.prepare('UPDATE collections SET sort_order = ? WHERE id = ?');
    const sibs = db.prepare(
      'SELECT id FROM collections WHERE parent_id IS ? AND id != ? ORDER BY sort_order, created_at, id'
    ).all(src.parent_id, newId).map(r => r.id);
    const at = sibs.indexOf(id);
    sibs.splice(at + 1, 0, newId);
    sibs.forEach((sid, i) => setSort.run(i, sid));

    db.prepare(`
      INSERT INTO collection_items (collection_id, media_id, position, added_at, skipped)
      SELECT ?, media_id, position, added_at, skipped FROM collection_items WHERE collection_id = ?
    `).run(newId, id);
    // Its saved Flow orders too (lib/flow/saved.js), names and all.
    require('./flow/saved').copyAll(db, id, newId);
    // And its Custom order while a shape is in (lib/flow/custom.js).
    require('./flow/custom').copy(db, id, newId);
    return db.prepare('SELECT * FROM collections WHERE id = ?').get(newId);
  })();
}

/** Delete a collection (removes its items) or a folder (re-parents children
 *  up to the folder's own parent — never loses collections or media). */
function deleteCollection(id) {
  const db = get();
  const row = db.prepare('SELECT id, kind, parent_id FROM collections WHERE id = ?').get(id);
  if (!row) return false;
  const run = db.transaction(() => {
    if (row.kind === 'folder') {
      db.prepare('UPDATE collections SET parent_id = ? WHERE parent_id = ?').run(row.parent_id, id);
    } else {
      db.prepare('DELETE FROM collection_items WHERE collection_id = ?').run(id);
      // Its saved Flow orders (lib/flow/saved.js) go with it.
      require('./flow/saved').removeFor(db, id);
      require('./flow/custom').removeFor(db, id);
    }
    return db.prepare('DELETE FROM collections WHERE id = ?').run(id).changes > 0;
  });
  return run();
}

/** True if `ancestorId` is `id` or one of its ancestors (walks parent_id). */
function _isAncestor(db, ancestorId, id) {
  let cur = id;
  const seen = new Set();
  while (cur != null) {
    if (cur === ancestorId) return true;
    if (seen.has(cur)) break;           // paranoia against a pre-existing cycle
    seen.add(cur);
    cur = db.prepare('SELECT parent_id FROM collections WHERE id = ?').get(cur)?.parent_id ?? null;
  }
  return false;
}

/**
 * Update name/description and/or move (parent_id).
 * @throws {code:'NAME_TAKEN'|'BAD_PARENT'|'CYCLE'}
 * @returns {boolean} true if the row existed and something changed
 */
function updateCollection(id, fields) {
  const db = get();
  const row = db.prepare('SELECT * FROM collections WHERE id = ?').get(id);
  if (!row) return false;

  const sets = [];
  const vals = [];

  // Resolve the destination parent (may be unchanged) for the name check below
  let destParent = row.parent_id;
  const moving = Object.prototype.hasOwnProperty.call(fields, 'parent_id');
  if (moving) {
    const newParent = fields.parent_id == null ? null : Number(fields.parent_id);
    if (newParent != null) {
      const parent = db.prepare('SELECT kind FROM collections WHERE id = ?').get(newParent);
      if (!parent) throw _collErr('parent not found', 'BAD_PARENT');
      if (parent.kind !== 'folder') throw _collErr('parent must be a folder', 'BAD_PARENT');
      // Reject moving a folder into itself or one of its own descendants
      if (row.kind === 'folder' && _isAncestor(db, id, newParent)) {
        throw _collErr('cannot move a folder into its own subtree', 'CYCLE');
      }
    }
    destParent = newParent;
    sets.push('parent_id = ?');
    vals.push(newParent);
    // Into another folder: last there, not at the number it had in the old one
    if (newParent !== row.parent_id) { sets.push('sort_order = ?'); vals.push(_nextSortOrder(db, newParent)); }
  }

  const newName = typeof fields.name === 'string' && fields.name.trim() ? fields.name.trim() : null;
  if (newName || moving) {
    // A rename OR a move can collide with a sibling in the destination scope
    _assertNameFree(db, newName || row.name, destParent, id);
  }
  if (newName) { sets.push('name = ?'); vals.push(newName); }
  if (typeof fields.description === 'string') {
    sets.push('description = ?');
    vals.push(fields.description.trim());
  }
  if (sets.length === 0) return false;
  return db.prepare(`UPDATE collections SET ${sets.join(', ')} WHERE id = ?`)
    .run(...vals, id).changes > 0;
}

/** Ordered media ids for a collection (playlist order); for a folder, the
 *  deduped union of its subtree's collections in tree order. */
function getCollectionItems(collectionId) {
  const db = get();
  const row = db.prepare('SELECT kind FROM collections WHERE id = ?').get(collectionId);
  const itemsStmt = db.prepare(
    'SELECT media_id FROM collection_items WHERE collection_id = ? ORDER BY position, added_at'
  );
  if (row && row.kind === 'folder') {
    const seen = new Set();
    const out = [];
    for (const cid of _orderedDescendantCollections(db, collectionId)) {
      for (const r of itemsStmt.all(cid)) {
        if (!seen.has(r.media_id)) { seen.add(r.media_id); out.push(r.media_id); }
      }
    }
    return out;
  }
  return itemsStmt.all(collectionId).map(r => r.media_id);
}

/** Cheap item count (COUNT(*), no row materialization). Folders → subtree DISTINCT. */
/** A collection's kind ('collection' or 'folder'), or null when there is no such collection. */
function collectionKind(collectionId) {
  const row = get().prepare('SELECT kind FROM collections WHERE id = ?').get(collectionId);
  return row ? row.kind : null;
}

function collectionItemCount(collectionId) {
  const db = get();
  const row = db.prepare('SELECT kind FROM collections WHERE id = ?').get(collectionId);
  if (row && row.kind === 'folder') return db.prepare(_folderItemCountSql).get(collectionId).n;
  return db.prepare('SELECT COUNT(*) AS n FROM collection_items WHERE collection_id = ?').get(collectionId).n;
}

/*
 * A collection's total length, for the count over its grid ("640 files ·
 * 41:12:08"), over the members the library lists by default: the grid's
 * types (lib/library-query.js GRID_TYPES; documents are not listed) and not
 * in the trash (the Trashed filter hides them unless asked). listed_count is
 * how many those are, timed_count how many of them are videos and sound
 * files, total_seconds their lengths added up, unknown_seconds_count how many
 * of them have no length yet (pictures have none and count in neither). One
 * query on the collection_items key; a folder: each file across its subtree
 * once. item_count stays every member.
 */
const LISTED_TYPES = ['video', 'audio', 'image', 'gif', 'mix'];   // library-query.js GRID_TYPES (it requires this file)
const _timed = "m.media_type IN ('video', 'audio')";
const _lengthOf = `
  COUNT(*) AS listed,
  COALESCE(SUM(CASE WHEN ${_timed} THEN 1 ELSE 0 END), 0) AS timed,
  COALESCE(SUM(CASE WHEN ${_timed} AND m.duration_seconds > 0 THEN m.duration_seconds END), 0) AS total,
  COALESCE(SUM(CASE WHEN ${_timed} AND NOT COALESCE(m.duration_seconds > 0, 0) THEN 1 ELSE 0 END), 0) AS unknown`;
const _listed = `m.media_type IN (${LISTED_TYPES.map(t => `'${t}'`).join(', ')}) AND COALESCE(m.user_trashed, 0) = 0`;
// The skipped files (Skip on tracks, collection_items.skipped) of those: how
// many, how many are timed, their lengths and how many have none yet. A
// folder has no skips of its own (its answer says 0).
const _skippedOf = (is) => `
  COALESCE(SUM(CASE WHEN ${is} THEN 1 ELSE 0 END), 0) AS s_listed,
  COALESCE(SUM(CASE WHEN ${is} AND ${_timed} THEN 1 ELSE 0 END), 0) AS s_timed,
  COALESCE(SUM(CASE WHEN ${is} AND ${_timed} AND m.duration_seconds > 0 THEN m.duration_seconds END), 0) AS s_total,
  COALESCE(SUM(CASE WHEN ${is} AND ${_timed} AND NOT COALESCE(m.duration_seconds > 0, 0) THEN 1 ELSE 0 END), 0) AS s_unknown`;
// Each member's type, trash mark and length come from the per-file index
// (library-index.js ITEM_INDEX) when it is there, never from the media row:
// a member's row is about 10 KB, and a cold slow drive read one big nested
// folder's rows for 12 s. Same columns, same answer (ix: '' without it).
const _ITEM_IX = ` INDEXED BY ${require('./library-index').ITEM_INDEX}`;
// With the index, CROSS JOIN keeps the members on the outside: one seek in
// the index per member, never a walk of the whole index.
const _joinOf = (ix) => (ix ? 'CROSS JOIN' : 'JOIN');
const _collectionLengthSqlOf = (ix) => `
  SELECT ${_lengthOf}, ${_skippedOf('ci.skipped = 1')}
  FROM collection_items ci ${_joinOf(ix)} media m${ix} ON m.id = ci.media_id
  WHERE ci.collection_id = ? AND ${_listed}`;
// The same, with the skips given (a saved order's own, lib/flow/saved.js) in place of the playlist's.
const _collectionLengthWithSqlOf = (ix) => `
  WITH sk(id) AS (SELECT value FROM json_each(?))
  SELECT ${_lengthOf}, ${_skippedOf('ci.media_id IN (SELECT id FROM sk)')}
  FROM collection_items ci ${_joinOf(ix)} media m${ix} ON m.id = ci.media_id
  WHERE ci.collection_id = ? AND ${_listed}`;
const _folderLengthSqlOf = (ix) => `
  WITH RECURSIVE sub(id) AS (
    SELECT id FROM collections WHERE id = ?
    UNION
    SELECT c.id FROM collections c JOIN sub ON c.parent_id = sub.id
  ), ids AS (
    SELECT DISTINCT ci.media_id AS id FROM sub CROSS JOIN collection_items ci ON ci.collection_id = sub.id
  )
  SELECT ${_lengthOf}
  FROM ids ${_joinOf(ix)} media m${ix} ON m.id = ids.id
  WHERE ${_listed}`;
/** A prepared length statement: sqlOf(' INDEXED BY ...') with the per-file index, sqlOf('') without. */
function _lengthStmt(db, sqlOf) {
  return require('./library-index').withItemIndex(db, () => db.prepare(sqlOf(_ITEM_IX)), () => db.prepare(sqlOf('')));
}

/** The length fields of a collection's answer, from a _lengthOf row. */
const _lengthFields = (r) => ({
  listed_count: r.listed, timed_count: r.timed, total_seconds: Math.round(r.total), unknown_seconds_count: r.unknown,
  // Of those, the skipped ones (total_seconds still counts them: what plays is total minus skipped).
  skipped_count: r.s_listed || 0, skipped_timed_count: r.s_timed || 0,
  skipped_seconds: Math.round(r.s_total || 0), skipped_unknown_count: r.s_unknown || 0,
});

/**
 * A collection's (or folder's) total length, over the members listed by default.
 * @returns {{listed_count: number, timed_count: number, total_seconds: number, unknown_seconds_count: number}}
 */
function collectionLength(collectionId, kind = collectionKind(collectionId)) {
  return _lengthFields(_lengthStmt(get(), kind === 'folder' ? _folderLengthSqlOf : _collectionLengthSqlOf).get(collectionId));
}

/** collectionLength with these files as the skipped ones (a saved order's own skips). */
function collectionLengthWithSkips(collectionId, skipIds) {
  const ids = (skipIds || []).filter(n => Number.isSafeInteger(n) && n > 0);
  return _lengthFields(_lengthStmt(get(), _collectionLengthWithSqlOf).get(JSON.stringify(ids), collectionId));
}

/** First up-to-4 member ids for a collection's mosaic (fresh, no full fetch). */
function collectionFirstIds(collectionId) {
  const db = get();
  return db.prepare(
    'SELECT media_id FROM collection_items WHERE collection_id = ? ORDER BY position, added_at LIMIT 4'
  ).all(collectionId).map(r => r.media_id);
}

/**
 * Per-collection count of how many of the given media ids are members — one
 * query. Powers the picker's all/some/none tri-state without N fetches.
 * @returns {{id:number, member_count:number}[]}
 */
function getMembershipCounts(mediaIds) {
  const db = get();
  const ids = (mediaIds || []).filter(n => Number.isInteger(n) && n > 0);
  if (ids.length === 0) return [];
  const ph = ids.map(() => '?').join(',');
  return db.prepare(`
    SELECT collection_id AS id, COUNT(*) AS member_count
    FROM collection_items
    WHERE media_id IN (${ph})
    GROUP BY collection_id
  `).all(...ids);
}

/** Append media ids (dedup; positions after current max). @returns added count
 *  opts.before (a member id): the new ones go in right before it instead, in
 *  the order given (collection-order.js planInsert); files already in the
 *  collection stay put; a before that is not a member any more means the end.
 *  @throws {code:'FOLDER_TARGET'} folders can't hold media directly */
function addToCollection(collectionId, mediaIds, { before = null } = {}) {
  const db = get();
  const row = db.prepare('SELECT kind FROM collections WHERE id = ?').get(collectionId);
  if (!row) throw _collErr('collection not found', 'BAD_PARENT');
  if (row.kind === 'folder') throw _collErr('folders hold collections, not media', 'FOLDER_TARGET');
  if (before != null) return _insertIntoCollection(collectionId, mediaIds, before);
  const max = db.prepare(
    'SELECT COALESCE(MAX(position), -1) AS p FROM collection_items WHERE collection_id = ?'
  ).get(collectionId).p;
  const ins = db.prepare(`
    INSERT OR IGNORE INTO collection_items (collection_id, media_id, position)
    VALUES (?, ?, ?)
  `);
  const run = db.transaction((ids) => {
    let n = 0, pos = max;
    for (const id of ids) n += ins.run(collectionId, id, ++pos).changes;
    return n;
  });
  return run(mediaIds);
}

/** addToCollection with a place: insert, then rewrite positions 0..n-1, one transaction. */
function _insertIntoCollection(collectionId, mediaIds, before) {
  const db = get();
  const current = db.prepare(
    'SELECT media_id FROM collection_items WHERE collection_id = ? ORDER BY position, added_at'
  ).pluck();
  const ins = db.prepare(`
    INSERT OR IGNORE INTO collection_items (collection_id, media_id, position)
    VALUES (?, ?, ?)
  `);
  const setPos = db.prepare(
    'UPDATE collection_items SET position = ? WHERE collection_id = ? AND media_id = ? AND position IS NOT ?'
  );
  return db.transaction(() => {
    const { order, added } = collectionOrder.planInsert(current.all(collectionId), mediaIds, before);
    if (!added.length) return 0;
    let n = 0;
    const newSet = new Set(added);
    order.forEach((id, i) => {
      if (newSet.has(id)) n += ins.run(collectionId, id, i).changes;
      else setPos.run(i, collectionId, id, i);
    });
    return n;
  })();
}

/**
 * Rearrange a collection's playlist order (lib/collection-order.js has the
 * request shapes). Reads the current order, plans the new one and rewrites
 * positions 0..n-1 in one transaction, so the order never has gaps or ties.
 * @returns {number[]} the new order
 * @throws {code:'NOT_FOUND'|'FOLDER_TARGET'|'BAD_MOVE'|'BAD_BEFORE'|'NOT_MEMBER'|
 *          'BEFORE_IN_MOVE'|'BEFORE_NOT_MEMBER'|'BAD_ORDER'}
 */
function reorderCollection(collectionId, body) {
  return reorderCollectionFull(collectionId, body).order;
}

/**
 * reorderCollection, plus what Flow keeps for the collection (lib/flow/custom.js):
 * `flow` is what the page said it did (custom.cleanFlow: a shape, Custom,
 * by hand, an Undo), undefined when it said nothing, and `skips` (a
 * list) makes exactly those the skipped files in the same transaction.
 * `seen` (a list): the order the page was showing; when it is not exactly
 * the order on disk, throws { code: 'STALE' } and nothing is written.
 * @returns {{ order: number[], custom: object|null, customWas: object|null,
 *             skipped?: number[], was?: number[] }}
 * @throws the codes of reorderCollection and replaceCollectionSkips
 */
function reorderCollectionFull(collectionId, body, { skips, flow, seen } = {}) {
  return get().transaction(() => {
    const before = get().prepare(
      'SELECT media_id FROM collection_items WHERE collection_id = ? ORDER BY position, added_at'
    ).pluck().all(collectionId);
    // The page acted on another order than the one on disk (another window changed it): nothing is written.
    if (Array.isArray(seen) && (seen.length !== before.length || seen.some((id, i) => id !== before[i]))) {
      throw _collErr('This playlist was changed in another window.', 'STALE');
    }
    const custom = require('./flow/custom');
    const order = _reorderCollection(collectionId, custom.planBody(get(), collectionId, before, body, flow));
    const c = custom.afterWrite(get(), collectionId, before, order, flow);
    const out = { order, custom: c.now, customWas: c.was };
    if (Array.isArray(skips)) {
      const r = replaceCollectionSkips(collectionId, skips);
      out.skipped = r.skipped;
      out.was = r.was;
    }
    return out;
  })();
}

function _reorderCollection(collectionId, body) {
  const db = get();
  const kindOf = db.prepare('SELECT kind FROM collections WHERE id = ?');
  const current = db.prepare(
    'SELECT media_id FROM collection_items WHERE collection_id = ? ORDER BY position, added_at'
  ).pluck();
  const setPos = db.prepare(
    'UPDATE collection_items SET position = ? WHERE collection_id = ? AND media_id = ? AND position IS NOT ?'
  );
  const run = db.transaction(() => {
    const row = kindOf.get(collectionId);
    if (!row) throw _collErr('collection not found', 'NOT_FOUND');
    if (row.kind === 'folder') throw _collErr('folders hold collections, not media', 'FOLDER_TARGET');
    const order = collectionOrder.planReorder(current.all(collectionId), body);
    order.forEach((id, i) => setPos.run(i, collectionId, id, i));
    return order;
  });
  return run();
}

/* ── Skip on tracks (collection_items.skipped) ───────────────────────────
   A skipped file keeps its place in the playlist order and shows dimmed;
   playback passes over it (player-core.js nextPlayableIndex). Per
   collection: the same file can be skipped in one and not in another. A
   folder has none of its own and plays every file. */

/** A collection's skipped files, in playlist order ([] for a folder or none). */
function getCollectionSkips(collectionId) {
  return get().prepare(
    'SELECT media_id FROM collection_items WHERE collection_id = ? AND skipped = 1 ORDER BY position, added_at'
  ).pluck().all(collectionId);
}

function _skipTarget(db, collectionId) {
  const row = db.prepare('SELECT kind FROM collections WHERE id = ?').get(collectionId);
  if (!row) throw _collErr('collection not found', 'NOT_FOUND');
  if (row.kind === 'folder') throw _collErr('a folder plays every file; skip files in its collections', 'FOLDER_TARGET');
}

/**
 * Skip (on true) or un-skip these files in a collection. Ids that are not
 * members are left alone. One transaction.
 * @returns {number[]} the collection's skipped files afterwards
 * @throws {code:'NOT_FOUND'|'FOLDER_TARGET'}
 */
function setCollectionSkips(collectionId, mediaIds, on) {
  const db = get();
  const set = db.prepare('UPDATE collection_items SET skipped = ? WHERE collection_id = ? AND media_id = ? AND skipped IS NOT ?');
  return db.transaction(() => {
    _skipTarget(db, collectionId);
    const v = on ? 1 : 0;
    for (const id of mediaIds) set.run(v, collectionId, id, v);
    return getCollectionSkips(collectionId);
  })();
}

/**
 * Make exactly these files the skipped ones (Unskip all sends [], its Undo
 * the list from before). Ids that are not members are left out.
 * @returns {{ skipped: number[], was: number[] }}
 * @throws {code:'NOT_FOUND'|'FOLDER_TARGET'}
 */
function replaceCollectionSkips(collectionId, mediaIds) {
  const db = get();
  return db.transaction(() => {
    _skipTarget(db, collectionId);
    const was = getCollectionSkips(collectionId);
    db.prepare('UPDATE collection_items SET skipped = 0 WHERE collection_id = ? AND skipped = 1').run(collectionId);
    const set = db.prepare('UPDATE collection_items SET skipped = 1 WHERE collection_id = ? AND media_id = ?');
    for (const id of mediaIds) set.run(collectionId, id);
    return { skipped: getCollectionSkips(collectionId), was };
  })();
}

/**
 * Set the playlist order and exactly these skips together, in one
 * transaction (a saved order loaded into the playlist, and its Undo:
 * player-lib/flow.js), so the order and the skips never get out of step.
 * `body` is a reorderCollection request; skips that are not members are
 * left out.
 * @returns {{ order: number[], skipped: number[], was: number[] }}
 * @throws the codes of reorderCollection and replaceCollectionSkips
 */
function reorderCollectionWithSkips(collectionId, body, skips) {
  const r = reorderCollectionFull(collectionId, body, { skips });
  return { order: r.order, skipped: r.skipped, was: r.was };
}

function removeFromCollection(collectionId, mediaIds) {
  const db = get();
  const del = db.prepare('DELETE FROM collection_items WHERE collection_id = ? AND media_id = ?');
  const run = db.transaction((ids) => {
    let n = 0;
    for (const id of ids) n += del.run(collectionId, id).changes;
    // Its saved orders' own skips forget the files taken out (lib/flow/saved.js).
    if (n) require('./flow/saved').pruneSkips(db, collectionId);
    return n;
  });
  return run(mediaIds);
}

/* ── Up next (lib/play-queue.js has the request shapes) ──────────────── */

const QUEUE_PRUNE_SQL = `DELETE FROM play_queue WHERE media_id NOT IN (SELECT id FROM media)
  OR media_id IN (SELECT id FROM media WHERE user_trashed = 1)`;

/**
 * Drop queued files that are gone from the library or in the trash, then
 * answer Up next in order with what a row needs to be drawn.
 */
function getPlayQueue() {
  const db = get();
  return db.transaction(() => {
    db.prepare(QUEUE_PRUNE_SQL).run();
    return db.prepare(`
      SELECT m.id, m.filename, m.filepath, m.media_type, m.duration_seconds, m.thumb_version,
             m.missing_since, q.source, q.added_at
      FROM play_queue q JOIN media m ON m.id = q.media_id
      ORDER BY q.position, q.added_at`).all();
  })();
}

/**
 * Which of these ids can go in Up next: in the library and not in the trash.
 * @returns {{ok:number[], refused:{id:number, reason:'not_found'|'trashed'}[]}}
 */
function _queueSplit(db, ids) {
  const rows = db.prepare('SELECT id, user_trashed FROM media WHERE id IN (SELECT value FROM json_each(?))')
    .all(JSON.stringify(ids));
  const byId = new Map(rows.map(r => [r.id, r]));
  const ok = [];
  const refused = [];
  for (const id of ids) {
    const r = byId.get(id);
    if (!r) refused.push({ id, reason: 'not_found' });
    else if (r.user_trashed) refused.push({ id, reason: 'trashed' });
    else ok.push(id);
  }
  return { ok, refused };
}

/**
 * Write this order as Up next: rows not in it go, positions become 0..n-1.
 * Ids in `fresh` take `source`; the rest keep the source they had.
 */
function _queueWrite(db, order, source = null, fresh = null) {
  db.prepare('DELETE FROM play_queue WHERE media_id NOT IN (SELECT value FROM json_each(?))').run(JSON.stringify(order));
  const up = db.prepare(`INSERT INTO play_queue (media_id, position, source) VALUES (?, ?, ?)
    ON CONFLICT(media_id) DO UPDATE SET position = excluded.position,
      source = CASE WHEN ? THEN excluded.source ELSE play_queue.source END`);
  order.forEach((id, i) => {
    const isFresh = !!(fresh && fresh.has(id));
    up.run(id, i, isFresh ? source : null, isFresh ? 1 : 0);
  });
}

/**
 * Change Up next in one transaction. op: 'add' | 'move' | 'remove' | 'clear'
 * | 'replace', body as in lib/play-queue.js. Files not in the library or in
 * the trash are refused (add, replace) and named in `refused`.
 * @returns {{items: object[], refused: {id:number, reason:string}[]}}
 * @throws {code:'BAD_IDS'|'TOO_MANY'|'BAD_WHERE'|'BAD_SOURCE'|'BAD_MOVE'|'BAD_BEFORE'|
 *          'NOT_MEMBER'|'BEFORE_IN_MOVE'|'BEFORE_NOT_MEMBER'|'BAD_OP'}
 */
function changePlayQueue(op, body) {
  const db = get();
  const b = body && typeof body === 'object' ? body : {};
  const current = db.prepare('SELECT media_id FROM play_queue ORDER BY position, added_at').pluck();
  const run = db.transaction(() => {
    // Gone or trashed files leave first, so the planners only see real ones.
    db.prepare(QUEUE_PRUNE_SQL).run();
    const now = current.all();
    let refused = [];
    if (op === 'add') {
      const ids = playQueue.parseIds(b.ids);
      const where = playQueue.parseWhere(b.where);
      const source = playQueue.parseSource(b.source);
      const split = _queueSplit(db, ids);
      refused = split.refused;
      const order = split.ok.length ? playQueue.planAdd(now, split.ok, where) : now;
      _queueWrite(db, order, source, new Set(split.ok));
    } else if (op === 'move') {
      _queueWrite(db, playQueue.planMove(now, b.move, b.before));
    } else if (op === 'remove') {
      _queueWrite(db, playQueue.planRemove(now, b.ids));
    } else if (op === 'clear') {
      _queueWrite(db, []);
    } else if (op === 'replace') {
      const ids = playQueue.planReplace(b.ids);
      const source = playQueue.parseSource(b.source);
      const split = _queueSplit(db, ids);
      refused = split.refused;
      // Files queued before keep where they came from.
      const had = new Set(now);
      _queueWrite(db, split.ok, source, new Set(split.ok.filter(id => !had.has(id))));
    } else {
      throw Object.assign(new Error('unknown Up next change'), { code: 'BAD_OP' });
    }
    return refused;
  });
  const refused = run();
  return { items: getPlayQueue(), refused };
}

/** Collection membership for one media item (powers picker checkmarks). */
function collectionsForMedia(mediaId) {
  const db = get();
  const member = new Set(db.prepare(
    'SELECT collection_id FROM collection_items WHERE media_id = ?'
  ).all(mediaId).map(r => r.collection_id));
  return getCollections({ lengths: false })
    .filter(c => c.kind !== 'folder')
    .map(c => ({ id: c.id, name: c.name, has: member.has(c.id) }));
}

/** Total items across all collections (achievements: "collected"). */
function totalCollectedCount() {
  const db = get();
  return db.prepare('SELECT COUNT(*) AS n FROM collection_items').get().n;
}

// ── Saved note snippets ─────────────────────────────────────────────────────

// Auto-assign palette so new tags aren't all grey; the user can recolor.
const SAVED_NOTE_PALETTE = ['#7aa8ff', '#4ade80', '#fbbf24', '#f472b6', '#a855f7', '#22d3ee', '#fb7185', '#94a3b8'];

function getSavedNotes() {
  const db = get();
  // sort_order first (manual grouping via drag), id as the stable tiebreak
  // so newly-added snippets land at the END of the list
  return db.prepare('SELECT * FROM saved_notes ORDER BY sort_order ASC, id ASC').all();
}

function addSavedNote(text, color = null) {
  const db = get();
  const existing = db.prepare('SELECT id FROM saved_notes WHERE text = ?').get(text);
  if (existing) {
    if (color) db.prepare('UPDATE saved_notes SET color = ? WHERE id = ?').run(color, existing.id);
    return getSavedNotes();
  }
  const nextOrder = db.prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM saved_notes').get().n;
  const count = db.prepare('SELECT COUNT(*) AS c FROM saved_notes').get().c;
  const c = color || SAVED_NOTE_PALETTE[count % SAVED_NOTE_PALETTE.length];
  db.prepare('INSERT INTO saved_notes (text, color, sort_order) VALUES (?, ?, ?)').run(text, c, nextOrder);
  return getSavedNotes();
}

function setSavedNoteColor(id, color) {
  get().prepare('UPDATE saved_notes SET color = ? WHERE id = ?').run(color || null, id);
  return getSavedNotes();
}

/** Persist a new left-to-right order. ids omitted keep their existing slot after the listed ones. */
function reorderSavedNotes(ids) {
  const db = get();
  const upd = db.prepare('UPDATE saved_notes SET sort_order = ? WHERE id = ?');
  db.transaction((list) => { list.forEach((id, i) => upd.run(i, id)); })(ids);
  return getSavedNotes();
}

function deleteSavedNote(id) {
  const db = get();
  db.prepare('DELETE FROM saved_notes WHERE id = ?').run(id);
  return getSavedNotes();
}

/**
 * Store the generated thumbnail path for a media row, and stamp the version
 * the viewer uses to cache-bust the /thumb URL.
 */
function setThumbnailPath(id, thumbPath) {
  const db = get();
  db.prepare("UPDATE media SET thumbnail_path = ?, thumb_version = CAST(strftime('%s','now') AS INTEGER) WHERE id = ?")
    .run(thumbPath, id);
}

/**
 * Stamp a new thumbnail version without touching thumbnail_path — vault mode,
 * where the bytes live in the secure store and there is no path to record.
 */
function bumpThumbVersion(id, seconds) {
  const db = get();
  if (seconds) {
    db.prepare('UPDATE media SET thumb_version = ? WHERE id = ?').run(Math.floor(seconds), id);
    return;
  }
  db.prepare("UPDATE media SET thumb_version = CAST(strftime('%s','now') AS INTEGER) WHERE id = ?").run(id);
}

/**
 * Record a view: increments the counter and stamps last_viewed_at.
 * @returns {object|null} the updated row
 */
function incrementViewCount(id) {
  const db = get();
  const result = db.prepare(`
    UPDATE media SET view_count = COALESCE(view_count, 0) + 1,
                     last_viewed_at = datetime('now')
    WHERE id = ?
  `).run(id);
  return result.changes > 0 ? getById(id) : null;
}

const HEATMAP_BUCKETS = 100;

/**
 * Increment the EVENT COUNT at the bucket for `position` in a marker heatmap
 * (`hot_heatmap` / `done_heatmap`) — one bump per 🔥/💦 mark, so repeated
 * moments accumulate into a more vibrant tint. Builds the 100-bucket array on
 * first use. `column` is an internal literal, never user input.
 * @param {string} column - 'hot_heatmap' | 'done_heatmap'
 */
function bumpMarkerBucket(id, column, position, duration) {
  if (!(position > 0) || !(duration > 0)) return;
  const db = get();
  const row = db.prepare(`SELECT ${column} AS h FROM media WHERE id = ?`).get(id);
  if (!row) return;

  let heat;
  try { heat = JSON.parse(row.h) || []; } catch { heat = []; }
  if (!Array.isArray(heat) || heat.length !== HEATMAP_BUCKETS) {
    heat = new Array(HEATMAP_BUCKETS).fill(0);
  }
  const bucket = Math.max(0, Math.min(HEATMAP_BUCKETS - 1,
    Math.floor((position / duration) * HEATMAP_BUCKETS)));
  heat[bucket] = (heat[bucket] || 0) + 1;

  db.prepare(`UPDATE media SET ${column} = ? WHERE id = ?`).run(JSON.stringify(heat), id);
}

/**
 * Record a "Done" — the user ended their viewing session on this item.
 * Bumps done_count, stamps time + position, and (for A/V with a known
 * duration) adds a bonus to the activity heatmap at that spot.
 * @returns {object|null} the updated row
 */
function markDone(id, position = 0) {
  const db = get();
  const row = getById(id);
  if (!row) return null;

  db.prepare(`
    UPDATE media SET done_count = COALESCE(done_count, 0) + 1,
                     last_done_at = datetime('now', 'localtime'),
                     last_done_position = ?
    WHERE id = ?
  `).run(Math.round(position * 10) / 10, id);

  bumpMarkerBucket(id, 'done_heatmap', position, row.duration_seconds);

  return getById(id);
}

/**
 * Record a "Hot" — the user flagged an intense moment on this item. Mirrors
 * markDone: bumps hot_count, stamps time + position, and adds a heatmap bonus
 * at that spot (for A/V with a known duration).
 * @returns {object|null} the updated row
 */
function markHot(id, position = 0) {
  const db = get();
  const row = getById(id);
  if (!row) return null;

  db.prepare(`
    UPDATE media SET hot_count = COALESCE(hot_count, 0) + 1,
                     last_hot_at = datetime('now', 'localtime'),
                     last_hot_position = ?
    WHERE id = ?
  `).run(Math.round(position * 10) / 10, id);

  bumpMarkerBucket(id, 'hot_heatmap', position, row.duration_seconds);

  return getById(id);
}

/**
 * Merge sparse watch-seconds into the item's 100-bucket activity heatmap.
 * @param {object} buckets - { bucketIndex: seconds, ... }
 * @returns {number[]} the updated heatmap
 */
function mergeHeatmap(id, buckets) {
  const db = get();
  const row = db.prepare('SELECT watch_heatmap FROM media WHERE id = ?').get(id);
  if (!row) return null;

  let heat;
  try { heat = JSON.parse(row.watch_heatmap) || []; } catch { heat = []; }
  if (!Array.isArray(heat) || heat.length !== HEATMAP_BUCKETS) {
    heat = new Array(HEATMAP_BUCKETS).fill(0);
  }

  for (const [idx, secs] of Object.entries(buckets || {})) {
    const i = Number(idx);
    const s = Number(secs);
    if (Number.isInteger(i) && i >= 0 && i < HEATMAP_BUCKETS && isFinite(s) && s > 0) {
      // Round to 0.1s so the JSON stays compact
      heat[i] = Math.round((heat[i] + Math.min(s, 3600)) * 10) / 10;
    }
  }

  db.prepare('UPDATE media SET watch_heatmap = ? WHERE id = ?')
    .run(JSON.stringify(heat), id);
  return heat;
}

// ── Duplicate detection ────────────────────────────────────────────────────

/**
 * Find a successfully-processed row that matches the given file by
 * normalized name + size within tolerance. Used at scan time to skip
 * re-analyzing rehosted copies. Pure index lookup — no file I/O.
 *
 * @returns {object|null} the best matching row (prefers exact size)
 */
function findDupeCandidate(nameKeyValue, mediaType, filesize, opts = {}) {
  const db = get();
  const tolerance = opts.tolerance ?? config.dupes.sizeTolerance;
  const lo = Math.floor(filesize * (1 - tolerance));
  const hi = Math.ceil(filesize * (1 + tolerance));

  const rows = db.prepare(`
    SELECT * FROM media
    WHERE name_key = ?
      AND media_type = ?
      AND processing_error IS NULL
      AND user_trashed = 0
      AND filesize_bytes BETWEEN ? AND ?
    ORDER BY ABS(filesize_bytes - ?) ASC
    LIMIT 1
  `).all(nameKeyValue, mediaType, lo, hi, filesize);

  return rows[0] || null;
}

/**
 * Assign a dupe group id to a set of rows.
 */
function setDupeGroup(ids, groupId) {
  const db = get();
  const stmt = db.prepare('UPDATE media SET dupe_group = ? WHERE id = ?');
  for (const id of ids) stmt.run(groupId, id);
}

/**
 * Get all members of a dupe group.
 */
function getDupeGroupMembers(groupId) {
  const db = get();
  return db.prepare('SELECT * FROM media WHERE dupe_group = ?').all(groupId);
}

/**
 * Write the same notes JSON to every member of a dupe group.
 * Notes are SHARED across confirmed dupes so deleting one copy never
 * loses them.
 */
function setGroupNotes(groupId, notesJson) {
  const db = get();
  return db.prepare('UPDATE media SET user_notes = ? WHERE dupe_group = ?')
    .run(notesJson, groupId);
}

// ── Trash bookkeeping (files are moved by lib/trash.js) ───────────────────

/**
 * Record that a file was moved to the trash folder.
 * filepath is updated to the trash location so playback keeps working.
 */
function markTrashed(id, trashPath, originalPath) {
  const db = get();
  db.prepare(`
    UPDATE media SET
      user_trashed = 1,
      trashed_original_path = ?,
      trashed_at = datetime('now'),
      filepath = ?
    WHERE id = ?
  `).run(originalPath, trashPath, id);
}

/**
 * Record that a file was restored from trash to its original path.
 */
function markUntrashed(id, originalPath) {
  const db = get();
  db.prepare(`
    UPDATE media SET
      user_trashed = 0,
      trashed_original_path = NULL,
      trashed_at = NULL,
      filepath = ?
    WHERE id = ?
  `).run(originalPath, id);
}

// ── Path migration (moved drives / renamed folders) ───────────────────────
//
// filepath is the library's only file identity, so a drive letter change makes
// every file look brand new and would cost a full rescan. These three helpers
// are what `node vault.js migrate` uses to repoint records instead.

/**
 * Every live (non-trashed) row, with just the columns needed to match a record
 * to a file on disk. One statement rather than a per-row lookup loop — the
 * migrate command touches the whole library and a 100k-row query is cheap
 * next to 100k prepared-statement round trips.
 */
function getMigrationRows() {
  const db = get();
  return db.prepare(`
    SELECT id, filepath, filename, media_type, filesize_bytes, name_key, phash, processing_error
    FROM media
    WHERE user_trashed = 0
    ORDER BY id
  `).all();
}

/**
 * Look a row up by path, ignoring case.
 *
 * getByPath() is exact, but Windows paths are not: the same file can be stored
 * as "K:\Media\x.mp4" by one walk and "k:\media\x.mp4" by another. Migration
 * has to see those as the SAME occupied path, or an "unoccupied" rewrite blows
 * up on filepath's UNIQUE index halfway through the run.
 */
function findByPathInsensitive(filepath) {
  const db = get();
  return db.prepare('SELECT * FROM media WHERE filepath = ? COLLATE NOCASE').get(filepath);
}

/**
 * Point an existing record at a new path, optionally deleting an unscanned
 * stub that already sits there (the row a drag-and-drop import created at the
 * new location before anyone realised the metadata already existed elsewhere).
 *
 * One transaction, because the order matters and half of it is worse than
 * neither half: the stub must be gone BEFORE the UPDATE or the UNIQUE index on
 * filepath rejects it, and a stub deleted without the update landing would lose
 * the row entirely. Nests as a savepoint inside deleteRecords' own transaction.
 *
 * Everything else on the record — id, AI metadata, notes, stars, ratings, view
 * counts, collections — is untouched. That is the entire point.
 */
function repointPath(id, newPath, absorbId = null) {
  const db = get();
  const { nameKey } = require('./dupes');
  const filename = require('path').basename(newPath);
  const run = db.transaction(() => {
    if (absorbId) deleteRecords([absorbId]);
    // A repointed record points at a file that was just found there, so it is
    // no longer missing (lib/watchers/ marks missing_since).
    db.prepare('UPDATE media SET filepath = ?, filename = ?, name_key = ?, missing_since = NULL WHERE id = ?')
      .run(newPath, filename, nameKey(filename), id);
  });
  run();
}

/**
 * Put a set of records into one shared dupe group.
 *
 * Relink uses it for the look-alikes it rejected: when several files under the
 * new root match one record and the tiebreak picks a winner, the losers are
 * very likely copies of the same content. Silently dropping them would hide
 * that, so they join the winner's group and the viewer's ⚠ Dupes filter
 * surfaces the lot.
 *
 * Group id follows the convention the rest of the codebase already uses (see
 * commands/scan.js tryDupeSkip and lib/dupes.js backfillDupes): keep the
 * lowest group any member already belongs to, otherwise the lowest id. Ids
 * that no longer exist — a stub deleted earlier in the same transaction —
 * simply update nothing.
 *
 * @returns {number|null} the group id used, or null if there was nothing to do
 */
function linkDupeGroup(ids) {
  const db = get();
  const unique = [...new Set(ids)].filter(Number.isInteger);
  if (unique.length < 2) return null;
  const rows = db.prepare(
    `SELECT id, dupe_group FROM media WHERE id IN (${unique.map(() => '?').join(',')})`
  ).all(...unique);
  if (rows.length < 2) return null;
  const existing = rows.map(r => r.dupe_group).filter(g => g != null);
  const groupId = existing.length ? Math.min(...existing) : Math.min(...rows.map(r => r.id));
  setDupeGroup(rows.map(r => r.id), groupId);
  return groupId;
}

// ── Saved searches (used by the viewer via the server API) ────────────────

function getSavedSearches() {
  const db = get();
  return db.prepare('SELECT * FROM saved_searches ORDER BY sort_order ASC, created_at DESC').all();
}

function addSavedSearch(name, searchText, filters, sortOrder = 0) {
  const db = get();
  return db.prepare(
    'INSERT INTO saved_searches (name, search_text, filters, sort_order) VALUES (?, ?, ?, ?)'
  ).run(name, searchText, JSON.stringify(filters || {}), sortOrder);
}

function deleteSavedSearch(id) {
  const db = get();
  return db.prepare('DELETE FROM saved_searches WHERE id = ?').run(id);
}

/**
 * Get database statistics
 */
function getStats() {
  const db = get();

  const stats = db.prepare(`
    SELECT
      COUNT(*) as total,
      SUM(CASE WHEN processing_error IS NULL THEN 1 ELSE 0 END) as success,
      SUM(CASE WHEN processing_error IS NOT NULL THEN 1 ELSE 0 END) as errors,
      SUM(CASE WHEN explicit = 1 THEN 1 ELSE 0 END) as explicit_count
    FROM media
  `).get();

  const pending = db.prepare(`
    SELECT COUNT(*) as count FROM pending_operations WHERE executed = 0
  `).get();

  const byContentType = db.prepare(`
    SELECT content_type, COUNT(*) as count FROM media GROUP BY content_type ORDER BY count DESC
  `).all();

  const byLanguage = db.prepare(`
    SELECT language, COUNT(*) as count FROM media GROUP BY language ORDER BY count DESC
  `).all();

  const byMediaType = db.prepare(`
    SELECT media_type, COUNT(*) as count FROM media GROUP BY media_type ORDER BY count DESC
  `).all();

  return { stats, pending, byContentType, byLanguage, byMediaType };
}

/**
 * Get pending operations
 */
function getPendingOperations() {
  const db = get();
  return db.prepare('SELECT * FROM pending_operations WHERE executed = 0 ORDER BY id').all();
}

/**
 * Mark all pending operations as executed
 */
function markAllExecuted() {
  const db = get();
  return db.prepare(`
    UPDATE pending_operations SET executed = 1, executed_at = datetime('now') WHERE executed = 0
  `).run();
}

/**
 * Query media with filters
 */
function query(filters = {}, limit = 50) {
  const db = get();

  let sql = 'SELECT * FROM media WHERE 1=1';
  const params = [];

  if (filters.language) {
    sql += ' AND language LIKE ?';
    params.push(`%${filters.language}%`);
  }
  if (filters.theme) {
    sql += ' AND themes LIKE ?';
    params.push(`%${filters.theme}%`);
  }
  if (filters.content) {
    sql += ' AND content_type LIKE ?';
    params.push(`%${filters.content}%`);
  }
  if (filters.mediaType) {
    sql += ' AND media_type = ?';
    params.push(filters.mediaType);
  }
  if (filters.explicit === 'true') {
    sql += ' AND explicit = 1';
  } else if (filters.explicit === 'false') {
    sql += ' AND explicit = 0';
  }

  sql += ' ORDER BY processed_at DESC LIMIT ?';
  params.push(limit);

  return db.prepare(sql).all(...params);
}

/**
 * Get all media records
 */
function getAll() {
  const db = get();
  const rows = db.prepare(`
    SELECT m.*, mc.themes AS themes_clean, mc.tags AS tags_clean, mc.locations AS locations_clean
    FROM media m LEFT JOIN media_clean mc ON mc.media_id = m.id
    ORDER BY m.filepath
  `).all();
  for (const r of rows) _withDerived(r);
  return rows;
}

// Columns the library browser never reads. The embedding BLOB alone serializes
// as ~10.8 KB of JSON numbers per row (it once pushed the old whole-library
// dump past V8's max string length at ~35k embedded files). Everything else
// ships, so columns added later by MIGRATION_COLUMNS reach the viewer without
// edits here.
const VIEWER_EXCLUDED_COLUMNS = new Set(['embedding', 'audio_transcription']);
let _viewerSelect = null;   // cached per connection, reset by close()

/** `m."col", ...` for every media column not in `excluded` (live schema). */
function _mediaColumnsExcept(excluded) {
  return get().prepare('PRAGMA table_info(media)').all()
    .map(c => c.name).filter(n => !excluded.has(n))
    .map(n => `m."${n}"`).join(', ');
}

function _viewerSql(where) {
  if (!_viewerSelect) _viewerSelect = _mediaColumnsExcept(VIEWER_EXCLUDED_COLUMNS);
  return `
    SELECT ${_viewerSelect}, mc.themes AS themes_clean, mc.tags AS tags_clean, mc.locations AS locations_clean
    FROM media m LEFT JOIN media_clean mc ON mc.media_id = m.id
    ${where}
  `;
}


/**
 * getById() for the library browser: same row, minus VIEWER_EXCLUDED_COLUMNS
 */
function getByIdForViewer(id) {
  return _withDerived(get().prepare(_viewerSql('WHERE m.id = ?')).get(id));
}

/**
 * getByIdForViewer() for a list of ids in one statement, in the order given
 * (missing ids are skipped). The library query's first page uses it.
 */
function getManyForViewer(ids) {
  if (!ids.length) return [];
  const rows = get().prepare(_viewerSql('WHERE m.id IN (SELECT value FROM json_each(?))')).all(JSON.stringify(ids));
  const byId = new Map(rows.map(r => [r.id, _withDerived(r)]));
  return ids.map(id => byId.get(id)).filter(Boolean);
}

/**
 * Every media row in getAll() order and shape, minus the embedding BLOB,
 * one at a time so an export never holds the whole library in memory.
 */
function* iterateForExport() {
  const sql = `
    SELECT ${_mediaColumnsExcept(new Set(['embedding']))},
      mc.themes AS themes_clean, mc.tags AS tags_clean, mc.locations AS locations_clean
    FROM media m LEFT JOIN media_clean mc ON mc.media_id = m.id
    ORDER BY m.filepath
  `;
  for (const r of get().prepare(sql).iterate()) yield _withDerived(r);
}

module.exports = {
  PROBE_VERSION,
  saveStreamInfo, setArtStream, clearThumbnailPaths,
  rowsNeedingProbe,
  getStreamIndex,
  saveStreamIndex,
  deleteStreamIndex,
  init,
  checkKey,
  openChecked,
  adopt,
  isOpen,
  get,
  // A private in-memory database on the same SQLite build, for tokenizer
  // checks (library-query's search caps). Never the library.
  memoryDb: () => new Database(':memory:'),
  close,
  verifyPassword,
  isProcessed,
  hasVisionApiError,
  getProcessingStatus,
  insertStubs,
  UNSCANNED_MARKER,
  getVisionErrorCount,
  saveMedia,
  hasAnalysis,
  keepAnalysis,
  savedTranscript,
  savePendingOperation,
  getMediaId,
  getById,
  getByPath,
  setUserFields,
  setAiFields,
  upsertClean,
  backfillClean,
  distinctCleanThemes,
  cleanArrayJson,
  deleteRecords,
  getSavedNotes,
  addSavedNote,
  setSavedNoteColor,
  reorderSavedNotes,
  deleteSavedNote,
  getCollections,
  createCollection,
  deleteCollection,
  duplicateCollection,
  updateCollection,
  getCollectionItems,
  collectionItemCount,
  collectionLength,
  collectionLengthWithSkips,
  LISTED_TYPES,
  collectionKind,
  collectionFirstIds,
  getMembershipCounts,
  addToCollection,
  reorderCollection,
  reorderCollectionWithSkips,
  reorderCollectionFull,
  removeFromCollection,
  getCollectionSkips,
  setCollectionSkips,
  replaceCollectionSkips,
  getPlayQueue,
  changePlayQueue,
  collectionsForMedia,
  totalCollectedCount,
  setThumbnailPath,
  bumpThumbVersion,
  incrementViewCount,
  markDone,
  markHot,
  mergeHeatmap,
  markTrashed,
  markUntrashed,
  findDupeCandidate,
  linkDupeGroup,
  getMigrationRows,
  findByPathInsensitive,
  repointPath,
  setDupeGroup,
  getDupeGroupMembers,
  setGroupNotes,
  getSavedSearches,
  addSavedSearch,
  deleteSavedSearch,
  getStats,
  getPendingOperations,
  markAllExecuted,
  query,
  getAll,

  getByIdForViewer,
  getManyForViewer,
  iterateForExport,
};
