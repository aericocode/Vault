/**
 * Server-side user preferences — the few settings that must survive a restart
 * WITHOUT the user editing environment variables.
 *
 * The look and behaviour preferences are kept here too, under `ui`, with the
 * browser's localStorage as a fast copy (lib/ui-settings.js). Before that they
 * lived in the browser only, because they're purely about how the UI behaves. That
 * doesn't work for settings the server acts on by itself: the autolock clock has
 * to be right from the moment the process starts, whether or not anyone has
 * opened the viewer yet. Env vars cover that for a CLI user, but someone who
 * double-clicks Vault.exe has nowhere to set one — so the value is stored here
 * instead, next to gamify-config.json.
 *
 * Env still wins on first run: an explicitly-set VAULT_AUTOLOCK_MINUTES seeds
 * the file, and after that the UI owns the value. Anything unreadable falls back
 * to the config default rather than throwing — a corrupt prefs file must never
 * stop the app from booting.
 */

const fs = require('fs');
const path = require('path');
const { ROOT } = require('./approot');

// VAULT_SETTINGS_FILE relocates the prefs file. It exists so the test suite can
// exercise boot-time precedence (which is read once, at require time, so it can
// only be tested in a child process) without writing to the real install.
const SETTINGS_PATH = process.env.VAULT_SETTINGS_FILE
  ? path.resolve(process.env.VAULT_SETTINGS_FILE)
  : path.join(ROOT, 'vault-settings.json');

function _read() {
  try {
    const raw = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};                       // absent or corrupt — defaults apply
  }
}

/*
 * Written to a temporary file next to it, then renamed over it, so a crash or
 * a full disk mid-write leaves the old file whole rather than half a file
 * (which reads as corrupt, and every setting in it falls back to its default).
 * If the temporary file cannot be written (disk full, no permission), the real
 * file is not touched at all and the save reports failure. Only when the
 * temporary file was written but the rename is refused (Windows: another
 * program has the file open for a moment) is the file written in place, as
 * before. The temporary file is always created new ('wx'), so a file or link
 * left at that name is removed first rather than written through.
 */
function _write(obj) {
  const text = JSON.stringify(obj, null, 2);
  const tmp = `${SETTINGS_PATH}.${process.pid}.tmp`;
  try { fs.unlinkSync(tmp); } catch {}        // left over from a crashed run
  try {
    fs.writeFileSync(tmp, text, { flag: 'wx' });
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    console.warn(`[Settings] could not save ${SETTINGS_PATH}: ${err.message}`);
    return false;
  }
  try {
    fs.renameSync(tmp, SETTINGS_PATH);
    return true;
  } catch {
    // Removed before the in-place write, so its space is free for it.
    try { fs.unlinkSync(tmp); } catch {}
  }
  try {
    fs.writeFileSync(SETTINGS_PATH, text);
    return true;
  } catch (err) {
    console.warn(`[Settings] could not save ${SETTINGS_PATH}: ${err.message}`);
    return false;
  }
}

/** All stored values (may be empty). */
function all() {
  return _read();
}

/**
 * A stored integer, clamped, or `fallback` when absent/unusable.
 * @param {string} key
 * @param {number} fallback
 * @param {{min?: number, max?: number}} bounds
 */
function getInt(key, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const v = _read()[key];
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(v)));
}

/**
 * A stored string, trimmed and length-capped, or `fallback` when absent.
 * The cap is applied on READ as well as on write: a hand-edited settings file
 * must not be able to push a 10k-character instance name into the page title.
 * @param {string} key
 * @param {string} fallback
 * @param {{max?: number}} bounds
 */
function getString(key, fallback = '', { max = 200 } = {}) {
  const v = _read()[key];
  if (typeof v !== 'string') return fallback;
  return v.trim().slice(0, max);
}

/** Merge a patch into the stored settings. Returns the new full object. */
function set(patch) {
  const next = { ..._read(), ...patch };
  _write(next);
  return next;
}

/** Like set(), but null when the file could not be written. */
function trySet(patch) {
  const next = { ..._read(), ...patch };
  return _write(next) ? next : null;
}

module.exports = { all, getInt, getString, set, trySet, SETTINGS_PATH };
