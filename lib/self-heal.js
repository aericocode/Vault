/**
 * Self-heal — un-stick rows that failed only because a tool was missing.
 *
 * Every tool-missing processing_error this app writes ends in an instruction:
 * install ffmpeg, pip install faster-whisper. Doing exactly what the message
 * said used to fix nothing — the row kept its stale ⚠ and its null duration
 * forever, and because getProcessingStatus() maps a stamped error to
 * 'other_error', later scans skipped the file too. The only way out was a
 * per-file rescan nobody is told about.
 *
 * So: on boot (and right after the in-app ffmpeg download), find those rows and,
 * IF the tool has since appeared, put them back to the 'unscanned' sentinel that
 * fresh imports use — ⏳ on the tile, and picked up by the next scan. ffprobe
 * results are cheap and immediate, so duration/width/height are re-probed here
 * too rather than waiting for a scan the user may never run.
 *
 * Rules this file lives by:
 *   • Never throw. A healer that breaks startup is worse than a stale badge.
 *   • Never spawn a probe unless a matching row exists — the whisper check
 *     forks pip, so it must never run on a request path or on a clean library.
 *   • Never touch a row whose file is gone from disk.
 *   • One summary line, not per-file spam.
 */

const fs = require('fs');
const db = require('./database');
const mediaInfo = require('./media-info');
const perr = require('./processing-errors');

const UNSCANNED = db.UNSCANNED_MARKER;

/* ── When the start-up run is worth it ──────────────────────────────────────
   Finding the rows reads every row's processing_error, which sits past the
   long text columns: about one and a half times the whole media table, half
   a minute of disk on a cold slow drive at 80k files. Rows needing a heal are
   only written when a tool is missing (notePending below), so library_meta
   'self_heal' remembers, per tool, whether such rows may be waiting:
     { v, ffprobe: 'none' | 'waiting', whisper: 'none' | 'waiting' }
   The start-up run (startup: true) then reads nothing when nothing waits, or
   when what waits needs a tool that is still not there. A library without
   the record (or an older v) gets one full run. The run after the in-app
   ffmpeg download is always full. */
const STATE_KEY = 'self_heal';
const STATE_VERSION = 1;
const SLICE = 1000;   // rows per read: each read stays short on a cold drive
const tick = () => new Promise(resolve => setImmediate(resolve));

function _state(conn) {
  try {
    const row = conn.prepare('SELECT value FROM library_meta WHERE key = ?').get(STATE_KEY);
    const st = row ? JSON.parse(row.value) : null;
    return st && typeof st === 'object' ? st : null;
  } catch { return null; }
}

function _saveState(conn, st) {
  try {
    conn.prepare('INSERT INTO library_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(STATE_KEY, JSON.stringify(st));
  } catch { /* the next start runs in full: safe */ }
}

/**
 * A tool-missing error is about to be written for a file ('ffprobe' or
 * 'whisper'): the next start-up run looks for those rows once the tool is
 * there. Cheap; at most one write per tool and run of Vault.
 */
const _noted = new Set();
function notePending(tool) {
  if (_noted.has(tool)) return;
  try {
    const conn = db.get();
    const st = _state(conn) || { v: 0 };
    if (st[tool] !== 'waiting') { st[tool] = 'waiting'; _saveState(conn, st); }
    _noted.add(tool);
  } catch { /* locked or closed: the scan's own error stays, healed on a full run */ }
}

/** Rows stamped with a tool-missing error, by any of the message prefixes
    (the current wording and the one older builds wrote). One query; used by
    the dry run only. */
function _rowsWithErrorPrefix(prefixes) {
  const stmt = db.get()
    .prepare("SELECT id, filepath FROM media WHERE processing_error LIKE ? || '%'");
  const seen = new Map();
  for (const prefix of prefixes) {
    for (const row of stmt.all(prefix)) seen.set(row.id, row);
  }
  return [...seen.values()];
}

/**
 * The same rows as _rowsWithErrorPrefix (and the legacy audio rows), found a
 * slice of ids at a time with the event loop free between slices, and for
 * both tools in one walk. Same conditions, only bounded by id.
 * @returns {Promise<{ff: Array<{id, filepath}>, whisper: number[]}|null>} null when stopped
 */
async function _collect({ ffprobe, whisper, alive }) {
  const ff = new Map();
  const wh = new Set();
  let lo = 0;
  for (;;) {
    if (!alive()) return null;
    const d = db.get();
    const hi = d.prepare(`SELECT max(id) FROM (SELECT id FROM media WHERE id > ? ORDER BY id LIMIT ${SLICE})`).pluck().get(lo);
    if (hi == null) break;
    const byPrefix = d.prepare("SELECT id, filepath FROM media WHERE id > ? AND id <= ? AND processing_error LIKE ? || '%'");
    if (ffprobe) {
      for (const p of perr.FFPROBE_MISSING_PREFIXES) for (const r of byPrefix.all(lo, hi, p)) ff.set(r.id, r);
    }
    if (whisper) {
      for (const p of perr.WHISPER_MISSING_PREFIXES) for (const r of byPrefix.all(lo, hi, p)) wh.add(r.id);
      for (const id of d.prepare(`
        SELECT id FROM media
        WHERE id > ? AND id <= ?
          AND media_type = 'audio'
          AND processing_error IS NULL
          AND (audio_transcription IS NULL OR audio_transcription = '')
          AND description LIKE ? || ?
      `).pluck().all(lo, hi, '%', perr.AUDIO_PLACEHOLDER_SUFFIX)) wh.add(id);
    }
    lo = hi;
    await tick();
  }
  return { ff: [...ff.values()], whisper: [...wh] };
}

/**
 * ffmpeg/ffprobe arrived → re-probe the rows that failed without it.
 * @returns {Promise<number>} rows healed
 */
async function _healFfprobeRows(rows) {
  if (!rows.length) return 0;
  if (!mediaInfo.isAvailable()) return 0;

  const update = db.get().prepare(`
    UPDATE media SET duration_seconds = ?, width = ?, height = ?, processing_error = ?
    WHERE id = ?
  `);

  let healed = 0;
  for (const row of rows) {
    if (!row.filepath || !fs.existsSync(row.filepath)) continue;  // moved/deleted — leave it
    let info = null;
    try {
      info = await mediaInfo.getInfo(row.filepath);
    } catch { /* a bad file is not a reason to stop healing the rest */ }
    if (!info) continue;
    try {
      update.run(info.duration || null, info.width || null, info.height || null, UNSCANNED, row.id);
      // Same probe, so the codec columns come along for free.
      try { db.saveStreamInfo(row.id, info); } catch {}
      healed++;
    } catch { /* row vanished mid-pass */ }
  }
  return healed;
}

/**
 * faster-whisper arrived → make the audio rows scannable again.
 *
 * Two sets, both retryable and both invisible until now:
 *   1. rows stamped with the tool-missing transcription error (current builds),
 *   2. the legacy lie — status success, no transcription, and the placeholder
 *      description the old audio processor wrote, which made every later scan
 *      skip the file permanently.
 * @param {number[]} ids
 * @returns {number} rows healed
 */
function _healWhisperRows(ids) {
  if (!ids.length) return 0;
  // Only NOW is the pip probe worth its cost.
  if (!require('./video-transcriber').isFasterWhisperAvailable()) return 0;

  // The placeholder description and the model_used 'lm-studio' stamp were both
  // fiction — no model ever ran. Clear them with the reset so the row reads as
  // "not scanned yet" rather than "scanned, and this is what we found". A real
  // description (from before a rescan that failed for want of whisper) stays.
  const reset = db.get().prepare(`
    UPDATE media SET processing_error = @err,
      model_used = CASE WHEN COALESCE(description, '') = '' OR description LIKE '%' || @ph THEN NULL ELSE model_used END,
      description = CASE WHEN description LIKE '%' || @ph THEN '' ELSE COALESCE(description, '') END
    WHERE id = @id
  `);
  let healed = 0;
  const tx = db.get().transaction((list) => {
    for (const id of list) healed += reset.run({ err: UNSCANNED, ph: perr.AUDIO_PLACEHOLDER_SUFFIX, id }).changes;
  });
  try { tx(ids); } catch { return 0; }
  return healed;
}

/**
 * Count the legacy audio rows the whisper backfill would touch, without
 * probing for python or writing anything. Verification/reporting aid.
 * @returns {number}
 */
function countWhisperHealable() {
  try {
    const errored = _rowsWithErrorPrefix(perr.WHISPER_MISSING_PREFIXES).map(r => r.id);
    const legacy = db.get().prepare(`
      SELECT id FROM media
      WHERE media_type = 'audio'
        AND processing_error IS NULL
        AND (audio_transcription IS NULL OR audio_transcription = '')
        AND description LIKE ? || ?
    `).pluck().all('%', perr.AUDIO_PLACEHOLDER_SUFFIX);
    return new Set([...errored, ...legacy]).size;
  } catch {
    return 0;
  }
}

/** What a start-up run should look for: { ffprobe, whisper } (false = skip). */
function startupPlan(conn) {
  const st = _state(conn);
  if (!st || st.v !== STATE_VERSION) return { ffprobe: true, whisper: true, full: true };
  const ffprobe = st.ffprobe === 'waiting' && mediaInfo.isAvailable();
  let whisper = false;
  if (st.whisper === 'waiting') {
    try { whisper = require('./video-transcriber').isFasterWhisperAvailable(); } catch { whisper = false; }
  }
  return { ffprobe, whisper, full: false };
}

/**
 * Run every healer. Fire-and-forget: callers must NOT await this on a path a
 * user is waiting on (it re-probes files and may fork pip).
 * @param {{reason?: string, startup?: boolean, alive?: Function}} opts
 *   startup: the run after a start or an unlock, which skips what cannot
 *   heal (see above); alive: false once the library locks (stops the walk).
 * @returns {Promise<{ffprobe: number, whisper: number, skipped?: boolean}>}
 */
async function run({ reason = 'startup', startup = false, alive = () => true } = {}) {
  const out = { ffprobe: 0, whisper: 0 };
  let plan = { ffprobe: true, whisper: true, full: true };
  try {
    if (startup) plan = startupPlan(db.get());
  } catch (err) {
    console.warn(`[Self-heal] skipped: ${err.message}`);
    return out;
  }
  if (!plan.ffprobe && !plan.whisper) return { ...out, skipped: true };

  let found;
  try {
    found = await _collect({ ffprobe: plan.ffprobe, whisper: plan.whisper, alive });
  } catch (err) {
    console.warn(`[Self-heal] skipped: ${err.message}`);
    return out;
  }
  if (!found) return { ...out, stopped: true };   // locked meanwhile: looked at again later

  try {
    out.ffprobe = await _healFfprobeRows(found.ff);
  } catch (err) {
    console.warn(`[Self-heal] ffprobe pass skipped: ${err.message}`);
  }
  try {
    out.whisper = _healWhisperRows(found.whisper);
  } catch (err) {
    console.warn(`[Self-heal] transcription pass skipped: ${err.message}`);
  }

  // Remember what may still wait: rows left behind while their tool is still
  // missing. Rows left because their file is gone are not waited for (a
  // later tool-missing error, or a full run, looks again).
  try {
    const conn = db.get();
    const prev = _state(conn) || {};
    const st = { v: STATE_VERSION, ffprobe: prev.ffprobe || 'none', whisper: prev.whisper || 'none' };
    if (plan.ffprobe) st.ffprobe = found.ff.length > out.ffprobe && !mediaInfo.isAvailable() ? 'waiting' : 'none';
    if (plan.whisper) {
      let ok = true;
      if (found.whisper.length > out.whisper) {
        try { ok = require('./video-transcriber').isFasterWhisperAvailable(); } catch { ok = false; }
      }
      st.whisper = found.whisper.length > out.whisper && !ok ? 'waiting' : 'none';
    }
    // A tool-missing error written during this run (notePending) keeps its mark.
    if (_noted.has('ffprobe')) st.ffprobe = 'waiting';
    if (_noted.has('whisper')) st.whisper = 'waiting';
    _saveState(conn, st);
  } catch { /* locked meanwhile */ }

  if (out.ffprobe) {
    console.log(`[Self-heal] re-probed ${out.ffprobe} file(s) after ffmpeg became available (${reason}). They now show as ⏳ unscanned; the next scan or a per-file rescan picks them up`);
  }
  if (out.whisper) {
    console.log(`[Self-heal] reset ${out.whisper} audio file(s) now that faster-whisper is available (${reason}). They now show as ⏳ unscanned; the next scan or a per-file rescan picks them up`);
  }
  return out;
}

module.exports = { run, countWhisperHealable, notePending, startupPlan, STATE_KEY, STATE_VERSION };
