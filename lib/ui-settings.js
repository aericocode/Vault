/**
 * The look and behaviour settings, kept in vault-settings.json under `ui`.
 *
 * They used to live only in the browser (localStorage vault_settings, see
 * player-lib/settings.js), so clearing site data, another browser, a private
 * window, 127.0.0.1 instead of localhost, or a new port all started over from
 * the defaults. The browser still keeps its copy (theme-boot.js paints from it
 * before anything loads, the lock screen included); this file is the copy that
 * lasts. The browser sends only what changed and the server merges it key by
 * key (and, for theme, privacyHide and popSort, part by part), so two open
 * tabs never wipe each other's changes.
 *
 * vault-settings.json is a plain text file next to Vault, outside the
 * encrypted library. So only preferences go here: nothing that says what is
 * watched or where files are (the last opened file, searches, folder picker
 * places, Flow state, game saves), and no window geometry. Those stay in the
 * browser. Every key is on the list below with its own check, and every id
 * inside a value (a table column, a filter, a privacy category, a selection
 * bar button, a header tab) must be one of a fixed list, so no file name or path can be
 * stored here. Anything else is refused. To store a new setting, add it to
 * SPECS (and to SYNC_KEYS in player-lib/settings.js).
 *
 * The same checks run when the file is read, so a hand-edited file cannot hand
 * the page a value it has no use for.
 */

const appSettings = require('./app-settings');
const ThemeColors = require('../player-lib/theme-colors.js');

/** The key in vault-settings.json that holds these settings. */
const FILE_KEY = 'ui';

/** The most the stored object, or one change, may weigh as JSON. */
const MAX_BYTES = 16 * 1024;

/** How many refused key names are echoed back (they are the sender's own text). */
const MAX_ECHO = 20;

/* The fixed lists the ids inside a value must come from. Each one is a copy of
   a list that lives in a page script (which is not loadable here); the test
   test/ui-settings.test.js reads those scripts and fails when they differ. */
/** player-lib/table-view.js TV_COLUMNS keys. */
const TABLE_COLUMNS = Object.freeze(['thumb', 'title', 'duration', 'rating', 'size', 'added', 'tags']);
/** player-lib/filter-chips.js FCHIP_SORTABLE: the filters whose popover order can be picked. */
const POP_SORT_FILTERS = Object.freeze(['content', 'language', 'theme', 'song', 'quality']);
/** player-lib/settings.js DEFAULTS.privacyHide, keys and defaults. */
const PRIVACY_HIDE_DEFAULTS = Object.freeze({
  paths: true, notes: true, noteChips: true, savedSearches: true,
  importFolders: true, thumbnails: false, fileNames: false, shares: true,
});
const PRIVACY_HIDE_KEYS = Object.freeze(Object.keys(PRIVACY_HIDE_DEFAULTS));
/** player-lib/selection.js SEL_ACTIONS ids. */
const SEL_BAR_ACTIONS = Object.freeze([
  'playnext', 'upnext', 'collect', 'uncollect', 'skip', 'studio', 'streamtag', 'flag', 'unflag', 'stack', 'grid',
  'musicid', 'share', 'retry', 'rescan', 'refresh', 'playable', 'faces', 'restore', 'trash', 'remove',
]);
/** player-lib/settings.js HIDEABLE_TABS: the header tabs that can be hidden (never Library). */
const HIDEABLE_TABS = Object.freeze(['collections', 'faces', 'editor', 'games', 'wall']);

const HEX_RE = /^#[0-9a-f]{6}$/i;

const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
  && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
// Never a key that could reach a prototype. The fixed lists above already
// rule these out; this is a second lock on the same door.
const POISON = new Set(['__proto__', 'constructor', 'prototype']);
const inList = (list, k) => typeof k === 'string' && !POISON.has(k) && list.includes(k);

/* Each check returns { ok: true, value } with a fresh copy, or { ok: false }. */
const OK = (value) => ({ ok: true, value });
const NO = { ok: false };

const bool = () => (v) => (typeof v === 'boolean' ? OK(v) : NO);
const oneOf = (list) => (v) => (typeof v === 'string' && list.includes(v) ? OK(v) : NO);
/** A whole number in [min, max], or one of `also` (a 0 that means "follow another setting"). */
const int = (min, max, also = []) => (v) =>
  (Number.isInteger(v) && ((v >= min && v <= max) || also.includes(v)) ? OK(v) : NO);
const nullOr = (check) => (v) => (v === null ? OK(null) : check(v));
const hex = () => (v) => (typeof v === 'string' && HEX_RE.test(v) ? OK(v.toLowerCase()) : NO);

/** A list of distinct ids, each from `allowed`. */
const idList = (allowed) => (v) => {
  if (!Array.isArray(v) || v.length > allowed.length * 2) return NO;
  if (!v.every(k => inList(allowed, k))) return NO;
  return OK([...new Set(v)]);
};

/** An order: distinct ids from `allowed`, any number of them, each once (a repeat is refused). */
const idOrder = (allowed) => (v) => {
  if (!Array.isArray(v) || v.length > allowed.length) return NO;
  if (!v.every(k => inList(allowed, k)) || new Set(v).size !== v.length) return NO;
  return OK([...v]);
};

/** { id: value } with every id from `allowed`, each value passing `check`. */
const idMap = (allowed, check) => (v) => {
  if (!isPlainObject(v)) return NO;
  const out = {};
  for (const k of Object.keys(v)) {
    if (!inList(allowed, k)) return NO;
    const r = check(v[k]);
    if (!r.ok) return NO;
    out[k] = r.value;
  }
  return OK(out);
};

/* ── theme ───────────────────────────────────────────────────────────── */

const THEME_MODE = oneOf(ThemeColors.MODES);
const THEME_PALETTE = oneOf([...ThemeColors.PALETTE_IDS, 'custom']);
const THEME_CUSTOM = { accent: hex(), second: hex(), tint: bool() };

/** Part of a theme: any of mode, palette, custom (itself any of accent, second, tint). */
function themePart(v) {
  if (!isPlainObject(v)) return NO;
  const out = {};
  for (const k of Object.keys(v)) {
    if (k === 'mode' || k === 'palette') {
      const r = (k === 'mode' ? THEME_MODE : THEME_PALETTE)(v[k]);
      if (!r.ok) return NO;
      out[k] = r.value;
    } else if (k === 'custom') {
      if (!isPlainObject(v.custom)) return NO;
      out.custom = {};
      for (const ck of Object.keys(v.custom)) {
        if (!own(THEME_CUSTOM, ck) || POISON.has(ck)) return NO;
        const r = THEME_CUSTOM[ck](v.custom[ck]);
        if (!r.ok) return NO;
        out.custom[ck] = r.value;
      }
    } else {
      return NO;
    }
  }
  return OK(out);
}

/** A whole theme: { mode, palette, custom: { accent, second, tint } }, every part present. */
function theme(v) {
  const r = themePart(v);
  if (!r.ok) return NO;
  const t = r.value;
  if (!('mode' in t) || !('palette' in t) || !t.custom) return NO;
  if (!('accent' in t.custom) || !('second' in t.custom) || !('tint' in t.custom)) return NO;
  return OK({ mode: t.mode, palette: t.palette, custom: { accent: t.custom.accent, second: t.custom.second, tint: t.custom.tint } });
}

/**
 * Every setting that may be stored, with its check of a whole value. The
 * ranges are the ones player-lib/settings.js clamps to. A null-prototype
 * object, so a key like "constructor" or "__proto__" can never find a check.
 */
const SPECS = Object.assign(Object.create(null), {
  // The Classic look was removed in 3.12.1 and this build never sends this
  // key. It stays known with one value so a stored 'classic' is never handed
  // to a page (an older build reading the file lands on Modern) and is
  // dropped from the file on the next save, while an older page that still
  // sends 'classic' is refused once and does not send it again.
  layoutStyle:     oneOf(['modern']),
  theme,
  cardSize:        oneOf(['S', 'M', 'L']),
  cardMinWidth:    int(120, 480, [0]),        // 0 = follow cardSize
  libraryLayout:   oneOf(['pages', 'continuous']),
  libraryView:     oneOf(['grid', 'table']),
  // The two lists are replaced whole: they are a short list picked in one
  // menu, and an order the user set must not be merged with another tab's.
  tableColumns:    nullOr(idList(TABLE_COLUMNS)),     // null = the default columns
  facesCardWidth:  int(120, 320),
  facesFileWidth:  int(120, 480, [0]),        // 0 = follow cardSize
  privacyMode:     bool(),
  privacyHide:     idMap(PRIVACY_HIDE_KEYS, bool()),
  resumePlayback:  bool(),
  restoreSession:  bool(),
  repeatMode:      oneOf(['off', 'all', 'one']),
  unlockHoldSeconds: int(0, 10),
  scanWorkers:     int(1, 4),
  gamifyHidden:    bool(),
  popSort:         idMap(POP_SORT_FILTERS, oneOf(['az', 'count'])),
  selBarPinned:    nullOr(idList(SEL_BAR_ACTIONS)),   // null = the default buttons
  hiddenTabs:      idList(HIDEABLE_TABS),             // [] = every tab shows
  // The tabs after Library, in the user's order. Any part of the list: the
  // page puts the ids it leaves out after it, in the usual order, so an older
  // file still works and a tab added later shows at the end.
  tabOrder:        idOrder(HIDEABLE_TABS),            // [] = the usual order
});
Object.freeze(SPECS);

/*
 * The settings sent in parts: the browser sends only the parts that changed
 * (a theme's mode alone, one privacy category), and they are merged over the
 * stored value. `part` checks what was sent; the merged result must then pass
 * the whole-value check in SPECS. `base` is the value to merge over when the
 * file has none yet.
 */
const PARTIAL = Object.assign(Object.create(null), {
  theme: {
    part: themePart,
    base: () => ThemeColors.normalizeTheme(null),
    merge: (base, part) => ({ ...base, ...part, custom: { ...base.custom, ...(part.custom || {}) } }),
  },
  privacyHide: {
    part: SPECS.privacyHide,
    // Over the page's defaults, so the stored value is always every category.
    base: () => ({ ...PRIVACY_HIDE_DEFAULTS }),
    merge: (base, part) => ({ ...base, ...part }),
  },
  popSort: {
    part: SPECS.popSort,
    base: () => ({}),
    merge: (base, part) => ({ ...base, ...part }),
  },
});

const KEYS = Object.freeze(Object.keys(SPECS));
const PARTIAL_KEYS = Object.freeze(Object.keys(PARTIAL));

const isKnown = (k) => typeof k === 'string' && own(SPECS, k) && !POISON.has(k);

/** The size of a value as JSON, or Infinity when it cannot be written. */
function jsonBytes(v) {
  try { return Buffer.byteLength(JSON.stringify(v), 'utf8'); } catch { return Infinity; }
}

/** Only the stored keys that are known and valid (a hand-edited file included). */
function _clean(raw) {
  if (!isPlainObject(raw)) return null;
  const out = {};
  for (const k of Object.keys(raw)) {
    if (!isKnown(k)) continue;
    const r = SPECS[k](raw[k]);
    if (r.ok) out[k] = r.value;
  }
  return out;
}

/**
 * The stored settings, or null when the file has none yet (an older file, a
 * fresh install, or no file at all). The browser uploads its own then.
 */
function read() {
  return _clean(appSettings.all()[FILE_KEY]);
}

/**
 * Work out a change against what is stored now, without writing anything.
 * Returns { ok: false, status, error, code? } when the change as a whole is
 * unusable (not an object, too big), else { ok: true, next, fileValue,
 * accepted, rejected }: `next` is the whole stored object after the change
 * (for the page), `fileValue` the same plus any keys a newer build stored
 * (for the file), `accepted`
 * and `rejected` the key names taken and refused (unknown keys, and values or
 * parts that fail their check).
 */
function plan(patch) {
  if (!isPlainObject(patch)) return { ok: false, status: 400, error: 'ui must be an object of settings' };
  if (jsonBytes(patch) > MAX_BYTES) {
    return { ok: false, status: 413, error: 'Those settings are too large to save.', code: 'UI_SETTINGS_TOO_LARGE' };
  }
  const stored = read() || {};
  const next = { ...stored };
  const accepted = [];
  const rejected = [];
  for (const k of Object.keys(patch)) {
    if (!isKnown(k)) { rejected.push(k); continue; }
    let candidate;
    if (own(PARTIAL, k)) {
      const p = PARTIAL[k];
      const r = p.part(patch[k]);
      if (!r.ok) { rejected.push(k); continue; }
      candidate = p.merge(own(stored, k) ? stored[k] : p.base(), r.value);
    } else {
      candidate = patch[k];
    }
    const whole = SPECS[k](candidate);     // the stored result always passes as a whole
    if (!whole.ok) { rejected.push(k); continue; }
    next[k] = whole.value;
    accepted.push(k);
  }
  if (jsonBytes(next) > MAX_BYTES) {       // cannot happen with the caps above; never write it
    return { ok: false, status: 413, error: 'Those settings are too large to save.', code: 'UI_SETTINGS_TOO_LARGE' };
  }
  // Keys this build does not know (written by a newer Vault) stay in the
  // file as they are: never checked, never sent to the page. Only while the
  // whole object fits the cap; past it, this build's own settings win.
  const raw = appSettings.all()[FILE_KEY];
  let fileValue = next;
  if (isPlainObject(raw)) {
    const extra = {};
    for (const k of Object.keys(raw)) if (!isKnown(k) && !POISON.has(k)) extra[k] = raw[k];
    const withExtra = { ...extra, ...next };
    if (Object.keys(extra).length && jsonBytes(withExtra) <= MAX_BYTES) fileValue = withExtra;
  }
  return { ok: true, next, fileValue, accepted, rejected };
}

/** The refused key names, short and few, for the answer. */
function echoRejected(rejected) {
  return rejected.slice(0, MAX_ECHO).map(k => String(k).slice(0, 40));
}

module.exports = {
  FILE_KEY, KEYS, PARTIAL_KEYS, MAX_BYTES,
  TABLE_COLUMNS, POP_SORT_FILTERS, PRIVACY_HIDE_KEYS, PRIVACY_HIDE_DEFAULTS, SEL_BAR_ACTIONS, HIDEABLE_TABS,
  plan, read, echoRejected,
};
