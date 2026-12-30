'use strict';
/**
 * Tag clean-up: one idea, one tag. The AI writes "outdoor", "outdoors" and
 * "out_door"; this module folds them into one name without losing a word.
 *
 * media.tags stays what every reader uses (search, tiles, Cove, export): it
 * holds the EFFECTIVE list. What it is made from is kept beside it:
 *
 *   media_tag_src(media_id PK, ai, own, blocked, legacy)
 *     ai       the AI's exact words from the last scan (a JSON array, kept as
 *              it came, whatever is in it)
 *     own      the user's tags on this file
 *     blocked  the AI's words the user removed from this file, as the AI
 *              wrote them (not the name they were merged into): a word is
 *              hidden when it ends up where a blocked word ends up
 *     legacy   media.tags as it was when it could not be read as a list
 *     No row: the file was never touched here. ai is media.tags, the rest is
 *     empty. The row is written, with the tags as they were, in the same
 *     transaction that first changes media.tags.
 *   tag_merges(from_tag PK, to_tag, kind 'user'|'spelling', group_id)
 *   tag_merge_groups(id, kind, to_tag, files)     one row per merge the user sees
 *   tag_apart(id, tags, source 'user'|'split') + tag_apart_pairs(a, b, apart_id)
 *     tags said to be different: never suggested, never merged automatically
 *   tag_spell(skey PK, canon)   spelling key -> the name kept, so a scan folds
 *     a new variant with one lookup
 *   tag_jobs(id, kind, payload, cursor, changed)  work left to do on files
 *   tag_undo(id, token, data)   the rows a change of rules touched, before and
 *     after, for the last 200 changes
 *   tag_meta(key, value)        rev (rules changed), spell_done, vocab, top
 *
 *   effective = unique( resolve(own), then resolve(ai) minus blocked )
 *
 * resolve follows chains (a -> b, b -> c gives c) and cannot loop. Names are
 * compared trimmed, with single spaces, in lower case; a tag is 100 characters
 * at most. A tag nothing was merged into keeps the spelling it was written in.
 *
 * Rules (merges, apart) are written at once; files follow in a job: a walk in
 * id order, a few files per transaction with the cursor in the same
 * transaction, the event loop in between. A file's list is always worked out
 * again from its own words and the rules of that moment, so a job that is run
 * twice, cut by a crash or a lock, or overtaken by a rescan ends the same.
 *
 * The survey (counts, suggestions, the scan's vocabulary) is a pass over the
 * library in the same slices, kept in memory by library version.
 *
 * Every function here takes the connection. Only the background part (pump,
 * tidy, kick) asks lib/database.js for it, and stops when the vault locks.
 */

const crypto = require('crypto');

const TAG_MAX = 100;
const VOCAB_SIZE = 60;
const VOCAB_TAG_MAX = 30;
const LIST_CAP = 100;
const MERGE_TAGS_MAX = 50;
const APART_TAGS_MAX = 40;
const PAGE = 50;
const PAGE_MAX = 200;
const TOP_KEPT = 2000;
const OWN_MAX = 100;        // tags of the user's own on one file
const UNDO_KEPT = 200;

let SLICE_MS = 12;          // one stretch of background work
let INLINE_MS = 60;         // a merge this quick answers without a job
const WALK_ROWS = 250;      // rows read per step
const APPLY_FILES = 40;     // files rewritten per transaction at most
const STEP_MS = 8;          // and no longer than this
const FTS_NEEDLES_MAX = 20;
const FOLD_TAGS_MAX = 200;  // spellings a scan folded, in one waiting job
const PAIR_TOP = 200;       // 'together' looks at the most used tags only
const PAIR_MIN = 5;
const TYPO_TOP = 20000;
const VOCAB_MAX_AGE_MS = 10 * 60 * 1000;
const CLI_VOCAB_MAX_AGE_MS = 60 * 60 * 1000;

// A short neutral start for an empty library; the library's own most used
// tags take over as it grows.
const STARTER = [
  'indoor', 'outdoor', 'close-up', 'solo', 'couple', 'group', 'bedroom', 'bathroom', 'kitchen', 'living room',
  'office', 'beach', 'pool', 'car', 'night', 'daylight', 'pov', 'selfie', 'mirror', 'long hair', 'short hair',
  'blonde', 'brunette', 'redhead', 'tattoo', 'smiling', 'standing', 'sitting', 'lying down', 'dancing',
  'talking', 'music', 'text overlay', 'black and white', 'animated',
];

// Words that only look like a plural of another tag.
const NOT_PLURALS = new Set([
  'jeans', 'shorts', 'pants', 'glasses', 'news', 'tights', 'briefs', 'goods', 'customs', 'woods', 'specs',
  'trunks', 'boxers', 'blinds', 'arms', 'bottoms', 'overalls', 'braces', 'clothes', 'contents', 'manners',
  'scales', 'spectacles', 'trousers', 'series', 'species', 'means', 'physics', 'mathematics', 'politics',
  'athletics', 'headquarters', 'scissors', 'thanks', 'savings', 'earnings', 'surroundings', 'belongings',
]);

// Automatic plurals: everyday nouns with one clear meaning, whose plural is
// the same thing more than once. No names, no clothing, body or slang words
// (bangs, shades, flats, spirits, glasses...). Every other plural pair is
// only offered for review.
const PLURAL_NOUNS = [
  'beach', 'tree', 'flower', 'building', 'mountain', 'river', 'lake', 'cloud', 'door', 'chair',
  'table', 'book', 'bottle', 'plate', 'candle', 'lamp', 'mirror', 'pillow', 'blanket', 'curtain', 'hill',
  'field', 'garden', 'park', 'street', 'road', 'bridge', 'house', 'room', 'bedroom', 'bathroom', 'kitchen',
  'office', 'city', 'town', 'village', 'forest', 'plant', 'animal', 'bird', 'horse',
  'balloon', 'tattoo', 'piercing', 'necklace', 'bracelet', 'earring', 'sofa', 'couch', 'desk', 'carpet',
  'poster', 'painting', 'photo', 'picture', 'screen', 'computer', 'laptop', 'phone', 'camera', 'microphone',
  'guitar', 'piano', 'drum', 'truck', 'bike', 'bicycle', 'motorcycle', 'boat', 'ship', 'train', 'plane', 'airplane',
  'taxi', 'island', 'waterfall', 'pool', 'fountain', 'cave', 'cliff', 'desert', 'meadow', 'mushroom', 'fence',
  'gate', 'stair', 'staircase', 'balcony', 'roof', 'tower', 'castle', 'church', 'temple', 'statue', 'monument',
  'museum', 'shop', 'store', 'restaurant', 'hotel', 'apartment', 'hallway', 'corridor', 'garage', 'barn', 'farm',
  'tent', 'campfire', 'umbrella', 'towel', 'cushion', 'mattress', 'bench', 'ladder', 'bucket', 'basket',
  'backpack', 'suitcase', 'bowl', 'fork', 'spoon', 'sandwich', 'pizza', 'burger', 'cake', 'apple',
  'banana', 'strawberry', 'cherry', 'lemon', 'vegetable', 'fruit', 'drink', 'cocktail', 'party', 'wedding',
  'concert', 'festival', 'parade', 'game', 'puzzle', 'kitten', 'puppy', 'rabbit', 'chicken', 'duck',
  'butterfly', 'spider', 'snake', 'lion', 'tiger', 'elephant', 'monkey', 'dolphin', 'whale', 'shark',
  'turtle', 'frog', 'planet', 'rainbow', 'snowflake', 'sunset', 'sunrise', 'firework', 'costume', 'mask',
  'ribbon', 'sticker', 'logo', 'flag', 'ticket', 'coin', 'clock', 'robot', 'doll', 'kite', 'swing',
  'playground', 'classroom', 'library', 'hospital', 'bathtub', 'sink', 'toilet', 'fireplace',
  'chandelier', 'vase', 'wall', 'skyscraper', 'highway', 'tunnel', 'alley', 'sidewalk', 'crosswalk', 'streetlight',
  'billboard', 'crowd', 'audience', 'selfie', 'landscape', 'portrait', 'cartoon', 'drawing', 'sketch', 'screenshot',
  'meme', 'subtitle', 'caption', 'watermark',
];
const PLURAL_OF = new Map();
for (const w of PLURAL_NOUNS) {
  const p = /(ch|sh|x|s)$/.test(w) ? `${w}es` : /[^aeiou]y$/.test(w) ? `${w.slice(0, -1)}ies` : `${w}s`;
  PLURAL_OF.set(p, w);
}

const FILLER = new Set([
  'scene', 'setting', 'view', 'shot', 'background', 'style', 'type', 'theme', 'themed', 'look', 'image',
  'picture', 'pic', 'area', 'environment', 'vibe', 'aesthetic',
]);

/* ── Names ──────────────────────────────────────────────────────────── */

function bad(message, code = 'BAD_REQUEST', status = 400, extra) {
  return Object.assign(new Error(message), { status, code }, extra || {});
}

// eslint-disable-next-line no-control-regex
const ODD = /[\u0000-\u001f\u007f-\u009f]|\s{2}|^\s|\s$|[^\S ]/;

/** A tag as it is shown: trimmed, single spaces, 100 characters. null when it is not a name. */
function show(v) {
  if (typeof v === 'number' && Number.isFinite(v)) v = String(v);
  if (typeof v !== 'string') return null;
  if (v.length <= TAG_MAX && !ODD.test(v)) return v || null;
  // eslint-disable-next-line no-control-regex
  let s = v.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return null;
  if (s.length > TAG_MAX) {
    const cp = [...s];
    if (cp.length > TAG_MAX) s = cp.slice(0, TAG_MAX).join('').trim();
  }
  return s || null;
}

/** A tag as it is compared. */
function norm(v) {
  const s = show(v);
  return s == null ? null : s.toLowerCase();
}

function arr(text) {
  if (typeof text !== 'string' || !text) return null;
  try { const a = JSON.parse(text); return Array.isArray(a) ? a : null; } catch { return null; }
}

/** The names in a stored list, as compared, each once. */
function namesOfText(text) {
  const a = arr(text);
  if (!a) return [];
  const seen = new Set();
  for (const v of a) {
    const n = norm(v);
    if (n != null) seen.add(n);
  }
  return [...seen];
}

/** As lib/database.js cleanArrayJson, for the media_clean copy. */
function cleanJson(raw) {
  let a;
  try { a = Array.isArray(raw) ? raw : JSON.parse(raw || '[]'); } catch { a = []; }
  if (!Array.isArray(a)) a = [];
  const seen = new Set();
  const out = [];
  for (const v of a) {
    if (v == null) continue;
    const s = String(v).trim().replace(/\s+/g, ' ').toLowerCase();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return JSON.stringify(out);
}

/** A name the user typed (a tag to add, a name to keep). */
function inputTag(v, what = 'tag') {
  if (typeof v !== 'string') throw bad(`${what} must be text`, 'BAD_TAG');
  // eslint-disable-next-line no-control-regex
  const s = v.normalize('NFC').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) throw bad(`${what} is empty`, 'BAD_TAG');
  if ([...s].length > TAG_MAX) throw bad(`A tag can be ${TAG_MAX} characters at most`, 'TAG_TOO_LONG');
  return s;
}

function inputTags(v, max, min = 1) {
  if (!Array.isArray(v)) throw bad('tags must be a list', 'BAD_TAGS');
  if (v.length > max) throw bad(`${max} tags at most at a time`, 'TOO_MANY_TAGS');
  const out = [];
  for (const t of v) {
    const n = inputTag(t).toLowerCase();
    if (!out.includes(n)) out.push(n);
  }
  if (out.length < min) throw bad(min > 1 ? `Pick at least ${min} different tags` : 'Pick at least one tag', 'BAD_TAGS');
  return out;
}

/* ── Spelling keys ──────────────────────────────────────────────────── */

const wordsOf = (n) => n.split(/[\s_-]+/).filter(Boolean);

/**
 * What stays of a name when case does not count and "_", "-" and a space are
 * the same separator. Words written together are another name ("co-op" is
 * not "coop"). null for a name under 4 characters: those are left alone.
 */
function baseKey(n) {
  const w = wordsOf(n);
  if (!w.length) return null;
  const k = w.join(' ');
  return [...k].length < 4 ? null : k;
}

/**
 * The key automatic merges go by: baseKey, with the last word made singular
 * when it is the plural of an everyday noun on the list.
 */
function autoKey(n) {
  const w = wordsOf(n);
  if (!w.length) return null;
  const one = PLURAL_OF.get(w[w.length - 1]);
  if (one) w[w.length - 1] = one;
  const k = w.join(' ');
  return [...k].length < 4 ? null : k;
}

/** The plain singular of an English word, or null when it is not a plain plural. */
function singular(word) {
  if (!/^[a-z]+$/.test(word) || NOT_PLURALS.has(word)) return null;
  if (word.length >= 6 && word.endsWith('ies')) return `${word.slice(0, -3)}y`;
  if (word.length >= 6 && /(ch|sh|x)es$/.test(word)) return word.slice(0, -2);
  if (word.length >= 5 && word.endsWith('s') && !/(ss|us|is|sses)$/.test(word)) return word.slice(0, -1);
  return null;
}

/** The spelling key of this name's singular (its last word made singular), or null. */
function singularKey(n) {
  const w = wordsOf(n);
  if (!w.length) return null;
  const s = singular(w[w.length - 1]);
  if (!s) return null;
  return baseKey([...w.slice(0, -1), s].join(' '));
}

/**
 * Written like a name ("Carlos") in a list that is not all capitals: its
 * last letter is not a plural.
 */
function nameLike(rawTag, rawList) {
  const s = show(rawTag);
  if (!s) return false;
  const w = wordsOf(s);
  if (!/^\p{Lu}/u.test(w[w.length - 1] || '')) return false;
  let caps = 0;
  let all = 0;
  for (const v of rawList || []) {
    const t = show(v);
    if (!t) continue;
    all++;
    if (/^\p{Lu}/u.test(t)) caps++;
  }
  return caps * 2 <= all;
}

/** One word of a "probably the same" key. */
function stemWord(w, hasWord) {
  if (!/^[a-z]+$/.test(w) || NOT_PLURALS.has(w)) return w;
  let s = w;
  if (s.length >= 5 && s.endsWith('ies')) s = `${s.slice(0, -3)}y`;
  else if (s.length >= 5 && /(ch|sh|x|ss)es$/.test(s)) s = s.slice(0, -2);
  else if (s.length >= 4 && s.endsWith('s') && !/(ss|us|is)$/.test(s)) s = s.slice(0, -1);
  let b = null;
  if (s.length >= 6 && s.endsWith('ing')) b = s.slice(0, -3);
  else if (s.length >= 5 && s.endsWith('ed')) b = s.slice(0, -2);
  if (b == null) return s;
  const short = b.length >= 3 && b[b.length - 1] === b[b.length - 2] ? b.slice(0, -1) : b;
  // dancing -> dance, running -> run, walked -> walk: the form that is a word here.
  for (const c of [`${b}e`, short, b]) if (hasWord(c)) return c;
  return short;
}

function sameKey(n, hasWord) {
  let w = wordsOf(n);
  if (!w.length) return null;
  const kept = w.filter(x => !FILLER.has(x));
  if (kept.length) w = kept;
  const k = w.map(x => stemWord(x, hasWord)).join('');
  return [...k].length < 3 ? null : k;
}

/** One letter added, dropped or changed. */
function within1(a, b) {
  if (a === b) return false;
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > 1) return false;
  let i = 0;
  while (i < la && i < lb && a[i] === b[i]) i++;
  if (la === lb) return a.slice(i + 1) === b.slice(i + 1);
  return la > lb ? a.slice(i + 1) === b.slice(i) : a.slice(i) === b.slice(i + 1);
}

/* ── Schema, statements, rules ──────────────────────────────────────── */

function ensureSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS media_tag_src (
      media_id INTEGER PRIMARY KEY,
      ai       TEXT NOT NULL DEFAULT '[]',
      own      TEXT NOT NULL DEFAULT '[]',
      blocked  TEXT NOT NULL DEFAULT '[]',
      legacy   TEXT
    );
    CREATE TABLE IF NOT EXISTS tag_merge_groups (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      kind       TEXT NOT NULL,
      to_tag     TEXT NOT NULL,
      files      INTEGER NOT NULL DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS tag_merges (
      from_tag   TEXT PRIMARY KEY,
      to_tag     TEXT NOT NULL,
      kind       TEXT NOT NULL,
      group_id   INTEGER NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_tag_merges_group ON tag_merges(group_id);
    CREATE INDEX IF NOT EXISTS idx_tag_merge_groups_to ON tag_merge_groups(to_tag, kind);
    -- Files where a removed word may hide a name: every job looks at these too.
    CREATE INDEX IF NOT EXISTS idx_media_tag_src_blocked ON media_tag_src(media_id) WHERE blocked != '[]';
    CREATE TABLE IF NOT EXISTS tag_undo (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      token      TEXT NOT NULL UNIQUE,
      data       TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS tag_apart (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      tags       TEXT NOT NULL,
      source     TEXT NOT NULL DEFAULT 'user',
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS tag_apart_pairs (
      a TEXT NOT NULL, b TEXT NOT NULL, apart_id INTEGER NOT NULL,
      PRIMARY KEY (a, b, apart_id)
    );
    CREATE INDEX IF NOT EXISTS idx_tag_apart_pairs_id ON tag_apart_pairs(apart_id);
    CREATE TABLE IF NOT EXISTS tag_spell (skey TEXT PRIMARY KEY, canon TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS tag_jobs (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      kind       TEXT NOT NULL,
      payload    TEXT NOT NULL,
      cursor     INTEGER NOT NULL DEFAULT 0,
      changed    INTEGER NOT NULL DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS tag_meta (key TEXT PRIMARY KEY, value);
    INSERT OR IGNORE INTO tag_meta (key, value) VALUES ('rev', 1);
  `);
  // Ids do not change today; if one ever does, the file's words go with it.
  try {
    db.exec(`CREATE TRIGGER IF NOT EXISTS media_tag_src_aid AFTER UPDATE OF id ON media
      WHEN old.id IS NOT new.id BEGIN
        UPDATE OR REPLACE media_tag_src SET media_id = new.id WHERE media_id = old.id;
      END;`);
  } catch { /* no media table yet: nothing to follow */ }
}

const _stmts = new WeakMap();
function q(db, sql) {
  let m = _stmts.get(db);
  if (!m) _stmts.set(db, m = new Map());
  let s = m.get(sql);
  if (!s) m.set(sql, s = db.prepare(sql));
  return s;
}

const getMeta = (db, key) => q(db, 'SELECT value FROM tag_meta WHERE key = ?').pluck().get(key);
function setMeta(db, key, value) {
  q(db, 'INSERT INTO tag_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
}

const _rules = new WeakMap();
/** The merges and the apart pairs, read again only when they changed (also by another process). */
function rules(db) {
  const rev = getMeta(db, 'rev');
  let c = _rules.get(db);
  if (c && c.rev === rev) return c;
  const to = new Map();
  const group = new Map();
  for (const r of q(db, 'SELECT from_tag, to_tag, group_id FROM tag_merges').all()) {
    to.set(r.from_tag, r.to_tag);
    group.set(r.from_tag, r.group_id);
  }
  const apart = new Set();
  for (const r of q(db, 'SELECT a, b FROM tag_apart_pairs').all()) apart.add(`${r.a}\u0000${r.b}`);
  c = { rev, to, group, apart, memo: new Map(), spellDone: Number(getMeta(db, 'spell_done')) === 1 };
  _rules.set(db, c);
  return c;
}

function bump(db) {
  q(db, "UPDATE tag_meta SET value = value + 1 WHERE key = 'rev'").run();
  _rules.delete(db);
}

/** Where a name ends up. A loop (there should be none) stops where it closes. */
function finalOf(c, n) {
  if (!c.to.has(n)) return n;
  const known = c.memo.get(n);
  if (known !== undefined) return known;
  const seen = new Set([n]);
  let cur = n;
  while (c.to.has(cur)) {
    const next = c.to.get(cur);
    if (seen.has(next)) break;
    seen.add(next);
    cur = next;
  }
  c.memo.set(n, cur);
  return cur;
}

const isApart = (c, a, b) => c.apart.has(a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`);

/** May "from" be merged into "to" by itself? The user's merges and keep-aparts win, and nothing may loop. */
function canAdd(c, from, to) {
  if (from === to || c.to.has(from) || isApart(c, from, to)) return false;
  const end = finalOf(c, to);
  if (end === from) return false;
  // Two names kept apart may not meet in a third one either.
  for (const pair of c.apart) {
    const cut = pair.indexOf('\u0000');
    const a = finalOf(c, pair.slice(0, cut));
    const b = finalOf(c, pair.slice(cut + 1));
    if ((a === from && b === end) || (b === from && a === end)) return false;
  }
  return true;
}

/** A merge written inside a transaction, seen at once by what follows in it. */
function noteMerge(c, from, to, gid) {
  c.to.set(from, to);
  c.group.set(from, gid);
  c.memo.clear();
}

/**
 * Merges were only added, and noted in `c` as they were written: the rules
 * changed for everybody else, and this process keeps its copy (reading tens
 * of thousands of merges again after every batch is what made a first tidy slow).
 */
function bumpAdded(db, c) {
  q(db, "UPDATE tag_meta SET value = value + 1 WHERE key = 'rev'").run();
  if (_rules.get(db) === c) c.rev = getMeta(db, 'rev'); else _rules.delete(db);
}

/**
 * The names whose files may show something else after a change of rules:
 * every word that now ends up elsewhere, with where it ended up before and
 * where it does now.
 */
function changedNames(a, b) {
  const names = new Set();
  const look = (n) => {
    const fa = finalOf(a, n);
    const fb = finalOf(b, n);
    if (fa === fb) return;
    names.add(n); names.add(fa); names.add(fb);
  };
  for (const n of a.to.keys()) look(n);
  for (const n of b.to.keys()) if (!a.to.has(n)) look(n);
  return [...names];
}

/** One stored word as it shows on the file: { key, text } or null. */
function out(c, v) {
  const s = show(v);
  if (s == null) return null;
  const n = s.toLowerCase();
  if (!c.to.has(n)) return { key: n, text: s };
  const f = finalOf(c, n);
  return { key: f, text: f, from: n };
}

/** The file's three lists as names, and the redirected words that were used. */
function view(st, c) {
  const own = [];
  const ai = [];
  const removed = [];
  const hits = [];
  const seen = new Set();
  for (const v of st.own) {
    const o = out(c, v);
    if (!o || seen.has(o.key)) continue;
    seen.add(o.key);
    own.push(o.text);
    if (o.from) hits.push(o.from);
  }
  const blocked = new Set();
  for (const v of st.blocked) {
    const o = out(c, v);
    if (!o || blocked.has(o.key) || seen.has(o.key)) continue;
    blocked.add(o.key);
    removed.push(o.text);
  }
  for (const v of st.ai) {
    const o = out(c, v);
    if (!o) continue;
    if (o.from) hits.push(o.from);
    if (seen.has(o.key) || blocked.has(o.key)) continue;
    seen.add(o.key);
    ai.push(o.text);
  }
  return { own, ai, removed, hits };
}

/* ── One file ───────────────────────────────────────────────────────── */

function readState(db, id) {
  const m = q(db, 'SELECT tags FROM media WHERE id = ?').get(id);
  if (!m) return null;
  const s = q(db, 'SELECT ai, own, blocked FROM media_tag_src WHERE media_id = ?').get(id);
  if (s) return { has: true, cur: m.tags, ai: arr(s.ai) || [], own: arr(s.own) || [], blocked: arr(s.blocked) || [] };
  const a = arr(m.tags);
  return {
    has: false, cur: m.tags, ai: a || [], own: [], blocked: [],
    // Not a list: kept word for word, in case it meant something.
    legacy: a || m.tags == null || m.tags === '' ? null : String(m.tags),
  };
}

function sameNames(list, curText) {
  const cur = namesOfText(curText);
  if (cur.length !== list.length) return false;
  for (let i = 0; i < cur.length; i++) if (cur[i] !== list[i].toLowerCase()) return false;
  return true;
}

function writeClean(db, id, json) {
  const clean = cleanJson(json);
  const r = q(db, "UPDATE media_clean SET tags = ?, updated_at = datetime('now') WHERE media_id = ?").run(clean, id);
  if (r.changes) return;
  const m = q(db, 'SELECT themes, locations FROM media WHERE id = ?').get(id);
  if (!m) return;
  q(db, 'INSERT OR REPLACE INTO media_clean (media_id, themes, tags, locations) VALUES (?, ?, ?, ?)')
    .run(id, cleanJson(m.themes), clean, cleanJson(m.locations));
}

/**
 * Write a file's lists and its effective tags. Call inside a transaction.
 * dirty: own or blocked changed. A file nothing applies to is left as it is.
 */
function writeState(db, id, st, dirty) {
  const c = rules(db);
  const v = view(st, c);
  const eff = [...v.own, ...v.ai];
  if (!st.has && !dirty && sameNames(eff, st.cur)) return { changed: false, tags: eff, view: v };
  if (!st.has) {
    q(db, 'INSERT INTO media_tag_src (media_id, ai, own, blocked, legacy) VALUES (?, ?, ?, ?, ?)')
      .run(id, JSON.stringify(st.ai), JSON.stringify(st.own), JSON.stringify(st.blocked), st.legacy || null);
    st.has = true;
  } else if (dirty) {
    q(db, 'UPDATE media_tag_src SET own = ?, blocked = ? WHERE media_id = ?')
      .run(JSON.stringify(st.own), JSON.stringify(st.blocked), id);
  }
  const json = JSON.stringify(eff);
  let changed = false;
  if (json !== st.cur) {
    q(db, 'UPDATE media SET tags = ? WHERE id = ?').run(json, id);
    writeClean(db, id, json);
    changed = true;
  }
  return { changed, tags: eff, view: v };
}

/** { own, ai, removed }: the file's tags as names. null when there is no such file. */
function fileTags(db, id) {
  const st = readState(db, id);
  if (!st) return null;
  const v = view(st, rules(db));
  return { own: v.own, ai: v.ai, removed: v.removed };
}

/** The AI's own words for a file (what a duplicate copies). */
function aiOf(db, id) {
  try {
    const st = readState(db, id);
    return st ? st.ai.slice() : [];
  } catch (err) {
    if (!/no such table/.test(String(err && err.message))) throw err;
    const m = db.prepare('SELECT tags FROM media WHERE id = ?').get(id);
    return (m && arr(m.tags)) || [];
  }
}

const OPS = ['add', 'remove', 'own', 'restore'];

/** Keep these words of the AI's off the file (each once, as the AI wrote them). */
function block(st, words) {
  const have = new Set(st.blocked.map(norm));
  for (const w of words) {
    const s = show(w);
    if (s == null || have.has(s.toLowerCase())) continue;
    have.add(s.toLowerCase());
    st.blocked.push(s);
  }
}

function tooManyOwn() {
  return bad(`A file can have ${OWN_MAX} tags of your own at most. Remove one to add another.`, 'TOO_MANY_TAGS');
}

/**
 * add: a tag of the user's. remove: drop the user's tag, or keep an AI tag off
 * this file. own: "Make it my tag". restore: let a removed AI tag back.
 * A removed tag is kept off as the AI's own words for it, so it stays off
 * when the merge that named it is split again.
 */
function fileOp(db, id, op, tag) {
  if (!OPS.includes(op)) throw bad(`op must be one of ${OPS.join(', ')}`, 'BAD_OP');
  const name = inputTag(tag);
  return db.transaction(() => {
    const st = readState(db, id);
    if (!st) throw bad('not found', 'NOT_FOUND', 404);
    const c = rules(db);
    const key = finalOf(c, name.toLowerCase());
    const is = (v) => { const o = out(c, v); return !!o && o.key === key; };
    if (op === 'add') {
      if (!st.own.some(is)) {
        if (st.own.length >= OWN_MAX) throw tooManyOwn();
        st.own.push(name);
      }
      st.blocked = st.blocked.filter(v => !is(v));
    } else if (op === 'remove') {
      st.own = st.own.filter(v => !is(v));
      block(st, st.ai.filter(is));
    } else if (op === 'own') {
      const word = st.ai.find(is);
      if (word === undefined) throw bad('That is not one of this file\'s AI tags', 'NOT_AN_AI_TAG');
      if (!st.own.some(is)) {
        if (st.own.length >= OWN_MAX) throw tooManyOwn();
        st.own.push(c.to.has(norm(word)) ? key : show(word));
      }
      st.blocked = st.blocked.filter(v => !is(v));
    } else {
      st.blocked = st.blocked.filter(v => !is(v));
    }
    const r = writeState(db, id, st, true);
    touch(db);
    return { own: r.view.own, ai: r.view.ai, removed: r.view.removed };
  })();
}

/**
 * The old editor's way: a whole list for the file. What is new in it becomes
 * a tag of the user's; what is gone leaves their tags, or is kept off the file.
 * More new tags than a file may have of the user's own: refused, nothing is cut.
 */
function setEffective(db, id, list) {
  const want = new Map();
  for (const v of Array.isArray(list) ? list : []) {
    const s = show(v);
    if (s == null) continue;
    want.set(s.toLowerCase(), s);
  }
  return db.transaction(() => {
    const st = readState(db, id);
    if (!st) return false;
    const c = rules(db);
    const keyOf = (v) => { const o = out(c, v); return o ? o.key : null; };
    const wanted = new Map();
    for (const [n, s] of want) wanted.set(finalOf(c, n), s);
    const ownKeys = new Set();
    for (const v of st.own) { const k = keyOf(v); if (k) ownKeys.add(k); }
    const blockedNow = new Set(st.blocked.map(keyOf));
    const aiWords = new Map();
    for (const v of st.ai) {
      const k = keyOf(v);
      if (!k) continue;
      const l = aiWords.get(k);
      if (l) l.push(v); else aiWords.set(k, [v]);
    }
    const now = new Set(ownKeys);
    for (const k of aiWords.keys()) if (!blockedNow.has(k)) now.add(k);
    const adds = new Map();
    for (const [k, s] of wanted) if (!now.has(k)) adds.set(k, s);
    const gone = new Set();
    for (const k of now) if (!wanted.has(k)) gone.add(k);
    const dirty = adds.size > 0 || gone.size > 0;
    if (dirty) {
      if (gone.size) st.own = st.own.filter(v => !gone.has(keyOf(v)));
      if (adds.size) {
        if (st.own.length + adds.size > OWN_MAX) throw tooManyOwn();
        st.blocked = st.blocked.filter(v => !adds.has(keyOf(v)));
        for (const s of adds.values()) st.own.push(s);
      }
      for (const k of gone) if (aiWords.has(k)) block(st, aiWords.get(k));
    }
    writeState(db, id, st, dirty);
    if (dirty) touch(db);
    return true;
  })();
}

/** The user's lists changed without a rule changing: the survey's own-counts are old. */
function touch(db) {
  if (S.cache && S.cache.db === db) S.dirty = true;
}

/* ── Saving a scan ──────────────────────────────────────────────────── */

let _auto = null;          // { at, value } or a test's function
/** Settings > "Merge spelling differences automatically" (default on). */
function autoSpelling() {
  if (typeof _auto === 'function') return !!_auto();
  const now = Date.now();
  if (_auto && now - _auto.at < 2000) return _auto.value;
  let value = true;
  try { value = require('./app-settings').all().mergeTagSpellings !== false; } catch { /* default */ }
  _auto = { at: now, value };
  return value;
}

/**
 * Switched on with a library open: its spelling merges start at once, as on
 * a library that was never tidied (kept in the library, so a restart goes on).
 */
function setAutoSpelling(on, db) {
  if (typeof on !== 'boolean') throw bad('mergeTagSpellings must be true or false', 'BAD_SETTING');
  const saved = require('./app-settings').trySet({ mergeTagSpellings: on });
  if (!saved) throw bad('The setting could not be saved.', 'SETTINGS_NOT_SAVED', 500);
  if (typeof _auto !== 'function') _auto = null;
  S.dirty = true;
  if (on && db) {
    db.transaction(() => { setMeta(db, 'spell_done', 0); bump(db); })();
    S.want = true;
    kick();
  }
  return { mergeTagSpellings: on };
}

function spellingGroup(db, canon) {
  const g = q(db, "SELECT id FROM tag_merge_groups WHERE kind = 'spelling' AND to_tag = ? ORDER BY id LIMIT 1").pluck().get(canon);
  if (g) return g;
  return Number(q(db, "INSERT INTO tag_merge_groups (kind, to_tag) VALUES ('spelling', ?)").run(canon).lastInsertRowid);
}

const spellGet = (db, key) => q(db, 'SELECT canon FROM tag_spell WHERE skey = ?').pluck().get(key);
const spellPut = (db, key, canon) => q(db, 'INSERT OR IGNORE INTO tag_spell (skey, canon) VALUES (?, ?)').run(key, canon);

/**
 * A scan's new words against the spellings already kept: a new variant of a
 * known tag is merged into it here, with one lookup per tag. Only once the
 * library's first tidy is done, so the most used form was chosen first.
 * The variant may stand on other files already (written while the setting was
 * off, or as a tag of the user's): a job brings those in line.
 */
function foldNew(db, raw) {
  const c = rules(db);
  if (!c.spellDone || !autoSpelling()) return;
  const folded = [];
  for (const v of raw) {
    const s = show(v);
    if (s == null) continue;
    const n = s.toLowerCase();
    if (c.to.has(n)) continue;
    const k = autoKey(n);
    if (!k) continue;
    const target = spellGet(db, k);
    if (target === undefined) { spellPut(db, k, n); continue; }
    if (!canAdd(c, n, target)) continue;
    const gid = spellingGroup(db, target);
    q(db, "INSERT OR IGNORE INTO tag_merges (from_tag, to_tag, kind, group_id) VALUES (?, ?, 'spelling', ?)").run(n, target, gid);
    q(db, 'UPDATE tag_merge_groups SET files = files + 1 WHERE id = ?').run(gid);
    noteMerge(c, n, target, gid);      // seen by the rest of this list; the cache is dropped below
    folded.push(n);
  }
  if (!folded.length) return;
  bumpAdded(db, c);
  // One waiting job takes every fold until it starts.
  const open = q(db, "SELECT id, payload FROM tag_jobs WHERE kind = 'fold' AND cursor = 0 ORDER BY id DESC LIMIT 1").get();
  const had = open ? (JSON.parse(open.payload).tags || []) : null;
  if (had && had.length + folded.length <= FOLD_TAGS_MAX) {
    const tags = [...new Set([...had, ...folded])];
    q(db, 'UPDATE tag_jobs SET payload = ? WHERE id = ?').run(JSON.stringify({ tags, count: true, fts: ftsExpr(tags) }), open.id);
  } else {
    addJob(db, 'fold', { tags: folded, count: true });
  }
  if (S.started) setImmediate(kick);
}

/**
 * What a scan's tags become on this file. Call inside the transaction that
 * writes the media row; commit(id) writes the row beside it.
 *   tags: what goes into media.tags.
 * A file that has nothing of the user's and no merged tag gets the scan's
 * list as it came and no row, as before this module existed.
 */
function planSave(db, filepath, tags) {
  const raw = Array.isArray(tags) ? tags : [];
  let cur;
  let src;
  try {
    cur = q(db, 'SELECT id FROM media WHERE filepath = ?').get(filepath);
    src = cur ? q(db, 'SELECT own, blocked FROM media_tag_src WHERE media_id = ?').get(cur.id) : null;
    foldNew(db, raw);
  } catch (err) {
    // A database from before these tables (opened without ensureSchema): as before.
    if (/no such table/.test(String(err && err.message))) return { tags: raw, commit() {} };
    throw err;
  }
  const st = { ai: raw, own: src ? arr(src.own) || [] : [], blocked: src ? arr(src.blocked) || [] : [] };
  const v = view(st, rules(db));
  const eff = [...v.own, ...v.ai];
  const plain = !src && sameNames(eff, JSON.stringify(raw));
  return {
    tags: plain ? raw : eff,
    commit(id) {
      if (plain) return;
      q(db, `INSERT INTO media_tag_src (media_id, ai, own, blocked) VALUES (?, ?, ?, ?)
        ON CONFLICT(media_id) DO UPDATE SET ai = excluded.ai`)
        .run(id, JSON.stringify(raw), JSON.stringify(st.own), JSON.stringify(st.blocked));
    },
  };
}

/** HAS_ANALYSIS's tags term (lib/database.js): the AI's tags, not the user's. */
const AI_TAGS_SQL = "COALESCE((SELECT ai FROM media_tag_src WHERE media_id = media.id), tags, '')";

function cleanupForMedia(db, id) {
  q(db, 'DELETE FROM media_tag_src WHERE media_id = ?').run(id);
}

/* ── Jobs: bring files in line with the rules ───────────────────────── */

function ftsReady(db) {
  try {
    return Number(db.prepare("SELECT value FROM library_meta WHERE key = 'search_built'").pluck().get()) === 1;
  } catch { return false; }
}

/** An FTS expression that finds every file with one of these tags (and more), or null. */
function ftsExpr(tags) {
  if (!tags.length || tags.length > FTS_NEEDLES_MAX) return null;
  const parts = [];
  for (const t of tags) {
    const words = t.split(/[^\p{L}\p{N}]+/u).filter(w => [...w].length >= 3);
    if (!words.length) return null;
    parts.push(`(${words.map(w => `"${w.replace(/"/g, '""')}"`).join(' AND ')})`);
  }
  return `{tags} : (${parts.join(' OR ')})`;
}

function addJob(db, kind, payload, { walk = false } = {}) {
  payload.fts = walk ? null : ftsExpr(payload.tags);
  return Number(q(db, 'INSERT INTO tag_jobs (kind, payload) VALUES (?, ?)').run(kind, JSON.stringify(payload)).lastInsertRowid);
}

/**
 * The next files to look at after `cursor`: { ids, last, end }. Files that
 * show one of the names, and every file with a removed word: there a name may
 * be hidden, so media.tags does not tell.
 */
function candidates(db, p, needles, cursor) {
  let a = null;
  if (p.fts && ftsReady(db)) {
    try {
      const ids = q(db, `SELECT rowid FROM media_search_names WHERE media_search_names MATCH ? AND rowid > ?
        ORDER BY rowid LIMIT ${APPLY_FILES}`).pluck().all(p.fts, cursor);
      a = { ids, last: ids.length ? ids[ids.length - 1] : cursor, end: ids.length < APPLY_FILES };
    } catch { /* an index that cannot answer: the walk below can */ }
  }
  if (!a) {
    const rows = q(db, `SELECT id, tags FROM media WHERE id > ? ORDER BY id LIMIT ${WALK_ROWS}`).all(cursor);
    const ids = [];
    let last = cursor;
    let seen = 0;
    for (const r of rows) {
      seen++;
      last = r.id;
      if (!r.tags || r.tags === '[]') continue;
      const list = arr(r.tags);
      if (!list) continue;
      let hit = false;
      for (const v of list) {
        const n = norm(v);
        if (n != null && needles.has(n)) { hit = true; break; }
      }
      if (!hit) continue;
      ids.push(r.id);
      if (ids.length >= APPLY_FILES) break;
    }
    a = { ids, last, end: rows.length < WALK_ROWS && seen === rows.length };
  }
  const upto = a.end ? 0x7fffffffffff : a.last;
  const b = q(db, `SELECT media_id FROM media_tag_src WHERE blocked != '[]' AND media_id > ? AND media_id <= ?
    ORDER BY media_id LIMIT ${APPLY_FILES}`).pluck().all(cursor, upto);
  if (!b.length) return a;
  let { ids, last, end } = a;
  const stop = b[b.length - 1];
  if (b.length >= APPLY_FILES) {
    // More of them may wait: go on from the last one read.
    if (end || stop < last) { ids = ids.filter(id => id <= stop); last = stop; end = false; }
  } else if (end && stop > last) {
    last = stop;
  }
  const all = [...new Set([...ids, ...b])].sort((x, y) => x - y);
  return { ids: all, last, end };
}

/**
 * Work a job off, a few files per step. Each step is one transaction with the
 * job's cursor in it; the job's row goes with its last step. Returns how many
 * files this run changed.
 */
function* applyGen(db, jobId) {
  let total = 0;
  let p = null;
  let needles = null;
  S.phase = 'job';
  const step = db.transaction(() => {
    const cursor = q(db, 'SELECT cursor FROM tag_jobs WHERE id = ?').pluck().get(jobId);
    if (cursor === undefined) return { end: true, changed: 0 };
    if (!p) {
      // Read once: a first tidy's list of names is long.
      p = JSON.parse(q(db, 'SELECT payload FROM tag_jobs WHERE id = ?').pluck().get(jobId));
      needles = new Set(p.tags);
    }
    const cand = candidates(db, p, needles, cursor);
    const per = new Map();
    let changed = 0;
    let last = cand.last;
    let end = cand.end;
    const t = now();
    for (let i = 0; i < cand.ids.length; i++) {
      const id = cand.ids[i];
      // A rewrite also rewrites the file's search entries: stop on time, not on a count.
      if (i > 0 && now() - t >= STEP_MS) { last = cand.ids[i - 1]; end = false; break; }
      const st = readState(db, id);
      if (!st) continue;
      const r = writeState(db, id, st, false);
      if (!r.changed) continue;
      changed++;
      if (!p.count) continue;
      const c = rules(db);
      const groups = new Set();
      for (const h of r.view.hits) if (needles.has(h) && c.group.has(h)) groups.add(c.group.get(h));
      for (const g of groups) per.set(g, (per.get(g) || 0) + 1);
    }
    for (const [g, n] of per) q(db, 'UPDATE tag_merge_groups SET files = files + ? WHERE id = ?').run(n, g);
    if (end) q(db, 'DELETE FROM tag_jobs WHERE id = ?').run(jobId);
    else q(db, 'UPDATE tag_jobs SET cursor = ?, changed = changed + ? WHERE id = ?').run(last, changed, jobId);
    return { end, changed };
  });
  for (;;) {
    const r = step();
    total += r.changed;
    if (r.end) return total;
    yield;
  }
}

const now = () => Date.now();

/** Run a generator for at most `ms`. { done, value } */
function runFor(gen, ms) {
  const t = now();
  for (;;) {
    const r = gen.next();
    if (r.done) return { done: true, value: r.value };
    if (now() - t >= ms) return { done: false };
  }
}

function runSync(gen) {
  for (;;) {
    const r = gen.next();
    if (r.done) return r.value;
  }
}

function maxId(db) {
  return q(db, 'SELECT max(id) FROM media').pluck().get() || 0;
}

function jobRow(db, id) {
  const j = q(db, 'SELECT id, kind, cursor, changed FROM tag_jobs WHERE id = ?').get(id);
  if (!j) return null;
  const total = maxId(db);
  return { running: true, kind: j.kind === 'fold' ? 'spelling' : j.kind, done: Math.min(j.cursor, total), total };
}

/** { running, kind, done, total }: the work in hand. */
function jobStatus(db) {
  const first = q(db, 'SELECT id FROM tag_jobs ORDER BY id LIMIT 1').pluck().get();
  if (first) return jobRow(db, first);
  // The first tidy of a library: its count of the tags comes before its job.
  if (S.surveying && S.surveyDb === db && autoSpelling() && !rules(db).spellDone) {
    return { running: true, kind: 'spelling', done: S.progress ? S.progress.done : 0, total: S.progress ? S.progress.total : 0 };
  }
  return { running: false, kind: null, done: 0, total: 0 };
}

/** Try a new job on the spot; what is left of it goes to the background. */
function settleJob(db, jobId, answer, estimate) {
  const before = q(db, 'SELECT changed FROM tag_jobs WHERE id = ?').pluck().get(jobId) || 0;
  const r = runFor(applyGen(db, jobId), INLINE_MS);
  S.dirty = true;
  if (r.done) return { ...answer, files: before + r.value };
  const job = jobRow(db, jobId);
  if (!job) return { ...answer, files: before };
  kick();
  const changed = q(db, 'SELECT changed FROM tag_jobs WHERE id = ?').pluck().get(jobId) || 0;
  return { ...answer, files: Math.max(changed, estimate || 0), job };
}

/** How many files carry one of these names, by the last count (0 when there is none). */
function estimateFiles(db, names) {
  const sv = S.cache && S.cache.db === db ? S.cache : null;
  if (!sv) return 0;
  let n = 0;
  for (const t of names) n = Math.max(n, (sv.counts.get(t) || { n: 0 }).n);
  return n;
}

/* ── Undo: the rows a change of rules touched, before and after ─────── */

const MERGE_COLS = 'from_tag, to_tag, kind, group_id, created_at';
const GROUP_COLS = 'id, kind, to_tag, files, created_at';
const APART_COLS = 'id, tags, source, created_at';
const rowMerge = (db, from) => q(db, `SELECT ${MERGE_COLS} FROM tag_merges WHERE from_tag = ?`).get(from) || null;
const rowGroup = (db, id) => q(db, `SELECT ${GROUP_COLS} FROM tag_merge_groups WHERE id = ?`).get(id) || null;
const rowApart = (db, id) => q(db, `SELECT ${APART_COLS} FROM tag_apart WHERE id = ?`).get(id) || null;

/** Call touch.merge/group/apart BEFORE changing a row (or with `true` for a row just made). */
function recorder(db) {
  const before = { merges: new Map(), groups: new Map(), apart: new Map() };
  const read = { merges: rowMerge, groups: rowGroup, apart: rowApart };
  const note = (kind) => (key, isNew) => {
    if (!before[kind].has(key)) before[kind].set(key, isNew ? null : read[kind](db, key));
  };
  return {
    merge: note('merges'), group: note('groups'), apart: note('apart'),
    /** Store it; the token undoes it. */
    save() {
      const data = {};
      for (const kind of Object.keys(before)) {
        data[kind] = [...before[kind]].map(([key, was]) => [key, was, read[kind](db, key)]);
      }
      const token = crypto.randomBytes(16).toString('hex');
      q(db, 'INSERT INTO tag_undo (token, data) VALUES (?, ?)').run(token, JSON.stringify(data));
      q(db, 'DELETE FROM tag_undo WHERE id <= (SELECT max(id) FROM tag_undo) - ?').run(UNDO_KEPT);
      return token;
    },
  };
}

/** Two images of a row, apart from the count of files (jobs move it). */
function sameRow(a, b) {
  if (!a || !b) return !a && !b;
  for (const k of Object.keys(a)) if (k !== 'files' && a[k] !== b[k]) return false;
  return true;
}

function stale() {
  return bad('This can no longer be undone, because these tags were changed again since.', 'UNDO_STALE', 409);
}

/**
 * Put the rules a change touched back exactly as they were: earlier merges
 * with their ids, keep-aparts, kinds. -> { files, job? }
 * 409 UNDO_STALE when one of those rules was changed again since.
 */
function undo(db, token) {
  if (typeof token !== 'string' || !/^[0-9a-f]{32}$/.test(token)) throw bad('That is not an undo token.', 'BAD_TOKEN');
  const made = db.transaction(() => {
    const row = q(db, 'SELECT id, data FROM tag_undo WHERE token = ?').get(token);
    if (!row) throw stale();
    const data = JSON.parse(row.data);
    const read = { merges: rowMerge, groups: rowGroup, apart: rowApart };
    for (const kind of Object.keys(read)) {
      for (const [key, , after] of data[kind] || []) if (!sameRow(read[kind](db, key), after)) throw stale();
    }
    const c = rules(db);
    for (const [from, was] of data.merges || []) {
      q(db, 'DELETE FROM tag_merges WHERE from_tag = ?').run(from);
      if (was) {
        q(db, `INSERT INTO tag_merges (${MERGE_COLS}) VALUES (?, ?, ?, ?, ?)`)
          .run(was.from_tag, was.to_tag, was.kind, was.group_id, was.created_at);
      }
    }
    for (const [id, was] of data.groups || []) {
      q(db, 'DELETE FROM tag_merge_groups WHERE id = ?').run(id);
      if (was) {
        q(db, `INSERT INTO tag_merge_groups (${GROUP_COLS}) VALUES (?, ?, ?, ?, ?)`)
          .run(was.id, was.kind, was.to_tag, was.files, was.created_at);
      }
    }
    for (const [id, was] of data.apart || []) {
      removeApartRow(db, id);
      // The same set said again meanwhile stands as it is.
      if (was && !q(db, 'SELECT 1 FROM tag_apart WHERE tags = ?').get(was.tags)) {
        q(db, `INSERT INTO tag_apart (${APART_COLS}) VALUES (?, ?, ?, ?)`).run(was.id, was.tags, was.source, was.created_at);
        insertApartPairs(db, arr(was.tags) || [], was.id);
      }
    }
    bump(db);
    const after = rules(db);
    // A merge put back must not close a loop with one made since.
    for (const [from, was] of data.merges || []) {
      if (!was) continue;
      const seen = new Set([from]);
      for (let cur = after.to.get(from); cur !== undefined; cur = after.to.get(cur)) {
        if (seen.has(cur)) throw stale();
        seen.add(cur);
      }
    }
    q(db, 'DELETE FROM tag_undo WHERE id = ?').run(row.id);
    const names = changedNames(c, after);
    return { jobId: names.length ? addJob(db, 'undo', { tags: names }) : null, names };
  })();
  S.dirty = true;
  if (made.jobId == null) return { files: 0 };
  return settleJob(db, made.jobId, {}, estimateFiles(db, made.names));
}

/* ── Merges ─────────────────────────────────────────────────────────── */

/**
 * Merge tags into `keep` on every file that has one. keep may be one of them
 * or a new name. -> { mergeId, keep, undo, files, job? }
 * A keep that was itself merged away earlier stays where it went: the tags
 * merged now follow it there, and the answer's keep is the name files get.
 */
function merge(db, body) {
  const b = body && typeof body === 'object' ? body : {};
  const tags = inputTags(b.tags, MERGE_TAGS_MAX);
  const keep = inputTag(b.keep, 'keep').toLowerCase();
  const made = db.transaction(() => {
    const c = rules(db);
    const shown = finalOf(c, keep);
    const roots = [];
    for (const t of tags) {
      const f = finalOf(c, t);
      if (f !== shown && !roots.includes(f)) roots.push(f);
    }
    if (!roots.length) {
      // Already one tag (a name merged away earlier follows its merge): say so when that is why.
      const already = tags.some(t => t !== shown) || keep !== shown;
      throw bad(already ? `These are already merged into "${shown}". Split that merge first to keep another name.`
        : 'Pick at least two different tags to merge.', 'NOTHING_TO_MERGE');
    }
    const rec = recorder(db);
    const gid = Number(q(db, "INSERT INTO tag_merge_groups (kind, to_tag) VALUES ('user', ?)").run(keep).lastInsertRowid);
    rec.group(gid, true);
    const ins = q(db, "INSERT INTO tag_merges (from_tag, to_tag, kind, group_id) VALUES (?, ?, 'user', ?)");
    for (const r of roots) { rec.merge(r); ins.run(r, keep, gid); }
    // Merged by hand: a "keep apart" that named two of them no longer holds.
    const all = new Set([...roots, keep, shown]);
    for (const row of q(db, 'SELECT id, tags FROM tag_apart').all()) {
      const inside = (arr(row.tags) || []).filter(t => all.has(t)).length;
      if (inside >= 2) { rec.apart(row.id); removeApartRow(db, row.id); }
    }
    bump(db);
    // The files to rewrite show one of the names merged away (or hide it behind a removed word).
    const jobId = addJob(db, 'merge', { tags: roots, count: true });
    return { gid, jobId, roots, shown, token: rec.save() };
  })();
  return settleJob(db, made.jobId, { mergeId: made.gid, keep: made.shown, undo: made.token }, estimateFiles(db, made.roots));
}

/** "Split again": every file gets its own words back. -> { undo, files, job? } */
function split(db, gid) {
  const made = db.transaction(() => {
    const g = q(db, 'SELECT id, to_tag FROM tag_merge_groups WHERE id = ?').get(gid);
    if (!g) throw bad('That merge is no longer there.', 'NOT_FOUND', 404);
    // Files show the end of the chain, which may be further on than this merge.
    const shown = finalOf(rules(db), g.to_tag);
    const rec = recorder(db);
    const froms = q(db, 'SELECT from_tag FROM tag_merges WHERE group_id = ?').pluck().all(gid);
    for (const from of froms) rec.merge(from);
    rec.group(gid);
    q(db, 'DELETE FROM tag_merges WHERE group_id = ?').run(gid);
    q(db, 'DELETE FROM tag_merge_groups WHERE id = ?').run(gid);
    // Never merged by itself again, and not suggested either.
    const names = [g.to_tag, ...froms].slice(0, APART_TAGS_MAX);
    if (names.length >= 2) {
      const made = insertApart(db, names, 'split');
      if (made.created) rec.apart(made.id, true);
    }
    bump(db);
    const token = rec.save();
    return { jobId: froms.length ? addJob(db, 'split', { tags: [shown, ...froms] }) : null, shown, token };
  })();
  if (made.jobId == null) { S.dirty = true; return { undo: made.token, files: 0 }; }
  return settleJob(db, made.jobId, { undo: made.token }, estimateFiles(db, [made.shown]));
}

function likeArg(s) {
  return `%${String(s).replace(/[\\%_]/g, m => `\\${m}`)}%`;
}

/** { total, merges: [{ id, kind, from, to, files, createdAt }] }, newest first. */
function listMerges(db, { q: query = '', offset = 0, limit = PAGE } = {}) {
  const needle = norm(query);
  const where = needle
    ? `WHERE g.to_tag LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM tag_merges m WHERE m.group_id = g.id AND m.from_tag LIKE ? ESCAPE '\\')`
    : '';
  const args = needle ? [likeArg(needle), likeArg(needle)] : [];
  const total = db.prepare(`SELECT count(*) FROM tag_merge_groups g ${where}`).pluck().get(...args);
  const rows = db.prepare(`SELECT g.id, g.kind, g.to_tag, g.files, g.created_at FROM tag_merge_groups g ${where}
    ORDER BY g.id DESC LIMIT ${Number(limit)} OFFSET ${Number(offset)}`).all(...args);
  const froms = q(db, 'SELECT from_tag FROM tag_merges WHERE group_id = ? ORDER BY from_tag');
  return {
    total,
    merges: rows.map(g => ({
      id: g.id, kind: g.kind, from: froms.pluck().all(g.id), to: g.to_tag, files: g.files, createdAt: g.created_at,
    })),
  };
}

/* ── Kept apart ─────────────────────────────────────────────────────── */

function insertApartPairs(db, tags, id) {
  const ins = q(db, 'INSERT OR IGNORE INTO tag_apart_pairs (a, b, apart_id) VALUES (?, ?, ?)');
  for (let i = 0; i < tags.length; i++) for (let j = i + 1; j < tags.length; j++) ins.run(tags[i], tags[j], id);
}

/** { id, created }: the same set said again is the entry there is. */
function insertApart(db, names, source) {
  const tags = [...new Set(names)].sort();
  const json = JSON.stringify(tags);
  const have = q(db, 'SELECT id FROM tag_apart WHERE tags = ?').pluck().get(json);
  if (have) return { id: have, created: false };
  const id = Number(q(db, 'INSERT INTO tag_apart (tags, source) VALUES (?, ?)').run(json, source).lastInsertRowid);
  insertApartPairs(db, tags, id);
  return { id, created: true };
}

function removeApartRow(db, id) {
  q(db, 'DELETE FROM tag_apart_pairs WHERE apart_id = ?').run(id);
  return q(db, 'DELETE FROM tag_apart WHERE id = ?').run(id).changes > 0;
}

/** These tags are different things. Splits nothing that is merged already. -> { id, tags, undo } */
function keepApart(db, body) {
  const tags = inputTags(body && body.tags, APART_TAGS_MAX, 2);
  const made = db.transaction(() => {
    const rec = recorder(db);
    const one = insertApart(db, tags, 'user');
    if (one.created) rec.apart(one.id, true);
    bump(db);
    return { id: one.id, token: rec.save() };
  })();
  S.dirty = true;
  return { id: made.id, tags: [...tags].sort(), undo: made.token };
}

function listApart(db) {
  const rows = q(db, 'SELECT id, tags, source, created_at FROM tag_apart ORDER BY id DESC').all();
  return {
    total: rows.length,
    apart: rows.map(r => ({ id: r.id, tags: arr(r.tags) || [], source: r.source, createdAt: r.created_at })),
  };
}

function removeApart(db, id) {
  const token = db.transaction(() => {
    const rec = recorder(db);
    rec.apart(id);
    if (!removeApartRow(db, id)) return null;
    bump(db);
    return rec.save();
  })();
  if (!token) throw bad('That is no longer there.', 'NOT_FOUND', 404);
  S.dirty = true;
  return { ok: true, undo: token };
}

/* ── The survey: counts, suggestions, vocabulary ────────────────────── */

const S = {
  cache: null,        // the last survey: { db, key, at, ms, counts, sorted, groups, distinct }
  dirty: false,       // rules or own tags changed since: count again without waiting
  want: false,        // somebody asked for a fresh one
  started: false,     // the server said the background may run
  pumping: null,
  surveying: false,
  surveyDb: null,
  progress: null,
  phase: null,        // where the survey or a job is, for whoever debugs a slow one
  vocab: null,        // { db, at, value }
  getDb: null,
  stats: { maxSliceMs: 0, slices: 0, longSlices: 0 },
};

function libVersion(db) {
  try { return db.prepare("SELECT value FROM library_meta WHERE key = 'version'").pluck().get() || 0; } catch { return 0; }
}
const surveyKey = (db) => `${libVersion(db)}:${rules(db).rev}`;

/** Tags by how many files carry them, most used first, without one long sort. */
function* sortByCount(counts) {
  const buckets = new Map();
  let i = 0;
  for (const [tag, e] of counts) {
    let b = buckets.get(e.n);
    if (!b) buckets.set(e.n, b = []);
    b.push(tag);
    if (++i % 4000 === 0) yield;
  }
  const sizes = [...buckets.keys()].sort((a, b) => b - a);
  const sorted = [];
  for (const n of sizes) {
    const b = buckets.get(n);
    if (b.length <= 4000) b.sort();
    for (const t of b) {
      sorted.push(t);
      if (++i % 4000 === 0) yield;
    }
  }
  return sorted;
}

function makeUnion() {
  const parent = new Map();
  const find = (x) => {
    let r = x;
    while (parent.has(r) && parent.get(r) !== r) r = parent.get(r);
    let cur = x;
    while (parent.has(cur) && parent.get(cur) !== r) { const nx = parent.get(cur); parent.set(cur, r); cur = nx; }
    return r;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (!parent.has(ra)) parent.set(ra, ra);
    if (!parent.has(rb)) parent.set(rb, rb);
    if (ra !== rb) parent.set(rb, ra);
  };
  return { find, union, parent };
}

/** Was this tag written like a name in the file it was first seen on? */
function nameLikeIn(db, tag, exId) {
  const st = readState(db, exId);
  if (!st) return false;
  const raw = [...st.ai, ...st.own];
  const word = raw.find(v => norm(v) === tag);
  return word !== undefined && nameLike(word, raw);
}

/**
 * Tags that differ only in spelling.
 *   classes  [{ key, canon, members }]: merged by themselves. members are not
 *            the canon, not kept apart from it and not merged yet.
 *   keys     every key with its canon, so a later scan folds with one lookup.
 *   review   [[key, ...]]: classes that differ by a plural that is not on the
 *            list of everyday nouns. Offered, never merged by themselves.
 *   byKey, canonOf  the tags and the kept name of each key.
 */
function* spellingClasses(db, counts, c) {
  const byKey = new Map();
  let i = 0;
  for (const tag of counts.keys()) {
    if (++i % 3000 === 0) yield;
    if (c.to.has(tag)) continue;
    const k = autoKey(tag);
    if (!k) continue;
    const list = byKey.get(k);
    if (list) list.push(tag); else byKey.set(k, [tag]);
  }
  const result = [];
  const keys = [];
  const canonOf = new Map();
  for (const [k, members] of byKey) {
    if (++i % 100 === 0) yield;       // a lookup per key
    let canon = spellGet(db, k);
    if (canon === undefined) {
      // The most used form; then the one written with spaces; then the first by name.
      canon = members[0];
      for (const t of members) {
        const a = counts.get(t).n;
        const b = counts.get(canon).n;
        if (a > b || (a === b && (/[_-]/.test(canon) && !/[_-]/.test(t) || (/[_-]/.test(canon) === /[_-]/.test(t) && t < canon)))) canon = t;
      }
    }
    keys.push([k, canon]);
    canonOf.set(k, canon);
    const rest = members.filter(t => canAdd(c, t, canon));
    if (rest.length) result.push({ key: k, canon, members: rest });
  }
  const uf = makeUnion();
  let looked = 0;
  for (const [k, members] of byKey) {
    if (++i % 3000 === 0) yield;
    const sk = singularKey(k);
    if (!sk || sk === k || !byKey.has(sk)) continue;
    if (++looked % 50 === 0) yield;   // a file is read for each
    if (nameLikeIn(db, members[0], counts.get(members[0]).ex)) continue;
    uf.union(sk, k);
  }
  const sets = new Map();
  for (const k of uf.parent.keys()) {
    if (++i % 3000 === 0) yield;
    const root = uf.find(k);
    const list = sets.get(root);
    if (list) list.push(k); else sets.set(root, [k]);
  }
  return { classes: result, keys, review: [...sets.values()].filter(l => l.length > 1), byKey, canonOf };
}

/**
 * Write the spelling merges and queue the files. Each merge is checked
 * against the rules of the moment it is written: a merge or a keep-apart the
 * user made while the library was being counted wins. Returns the names
 * merged away.
 */
function* applySpelling(db, found, stale) {
  const gone = [];
  const pairs = [];
  for (const cl of found.classes) for (const m of cl.members) pairs.push([m, cl.canon]);
  // The job first: a stop between two batches leaves no merge without its files.
  // A name still standing on a file though it is merged away means work was
  // missed before: then every file is looked at, whatever the search index says.
  let jobId = null;
  if (pairs.length || stale.length) {
    jobId = db.transaction(() => addJob(db, 'spelling',
      { tags: [...pairs.map(p => p[0]), ...stale], count: true }, { walk: stale.length > 0 }))();
  }
  const putKeys = db.transaction((items) => { for (const [k, canon] of items) spellPut(db, k, canon); });
  const putPairs = db.transaction((batch) => {
    const c = rules(db);
    let any = false;
    for (const [from, canon] of batch) {
      if (!canAdd(c, from, canon)) continue;
      const gid = spellingGroup(db, canon);
      q(db, "INSERT INTO tag_merges (from_tag, to_tag, kind, group_id) VALUES (?, ?, 'spelling', ?)").run(from, canon, gid);
      noteMerge(c, from, canon, gid);
      gone.push(from);
      any = true;
    }
    if (any) bumpAdded(db, c);
  });
  for (let i = 0; i < found.keys.length; i += 400) {
    putKeys(found.keys.slice(i, i + 400));
    yield;
  }
  for (let i = 0; i < pairs.length; i += 200) {
    putPairs(pairs.slice(i, i + 200));
    yield;
  }
  db.transaction(() => {
    if (jobId != null && !gone.length && !stale.length) q(db, 'DELETE FROM tag_jobs WHERE id = ?').run(jobId);
    setMeta(db, 'spell_done', 1);
  })();
  // No rule changed by this: the count just made stays the current one.
  rules(db).spellDone = true;
  return gone;
}

function groupId(kind, tags) {
  return crypto.createHash('sha1').update(`${kind}\n${[...tags].sort().join('\n')}`).digest('hex').slice(0, 12);
}

/** Take out members kept apart from a more used member. */
function withoutApart(c, tags, counts) {
  const kept = [];
  for (const t of [...tags].sort((a, b) => counts.get(b).n - counts.get(a).n || (a < b ? -1 : 1))) {
    if (!kept.some(k => isApart(c, k, t))) kept.push(t);
  }
  return kept;
}

function makeGroup(kind, tags, counts, extra) {
  const list = tags.map(t => ({ tag: t, files: counts.get(t).n }));
  const affected = list.slice(1).reduce((s, x) => s + x.files, 0);
  return { id: groupId(kind, tags), kind, tags: list, keep: list[0].tag, affected, ...extra };
}

/**
 * One pass (two when there are pairs to count) over the library.
 * opts.only 'vocab': counts and vocabulary, nothing else (the CLI).
 */
function* surveyGen(db, opts = {}) {
  const t0 = now();
  const key = surveyKey(db);
  let c = rules(db);
  const counts = new Map();
  const themes = new Map();
  const top = maxId(db);
  const twoPass = opts.only !== 'vocab';
  S.progress = { done: 0, total: top * (twoPass ? 2 : 1) };
  S.phase = 'count';

  const sel = q(db, `SELECT m.id AS id, m.tags AS tags, m.themes AS themes, s.own AS own
    FROM media m LEFT JOIN media_tag_src s ON s.media_id = m.id WHERE m.id > ? ORDER BY m.id LIMIT ${WALK_ROWS}`);
  let cursor = 0;
  for (;;) {
    const rows = sel.all(cursor);
    if (!rows.length) break;
    for (const r of rows) {
      if (r.tags && r.tags !== '[]') {
        let own = null;
        if (r.own && r.own !== '[]') {
          own = new Set();
          for (const v of arr(r.own) || []) { const o = out(c, v); if (o) own.add(o.key); }
        }
        for (const n of namesOfText(r.tags)) {
          let e = counts.get(n);
          if (!e) counts.set(n, e = { n: 0, own: 0, ex: r.id });
          e.n++;
          if (own && own.has(n)) e.own++;
        }
      }
      if (r.themes && r.themes !== '[]') {
        for (const t of namesOfText(r.themes)) themes.set(t, (themes.get(t) || 0) + 1);
      }
    }
    cursor = rows[rows.length - 1].id;
    S.progress.done = Math.min(cursor, top);
    yield;
  }

  S.phase = 'sort';
  let sorted = yield* sortByCount(counts);
  S.phase = 'vocab';

  // The scan's vocabulary: what the AI itself wrote most, never the user's own wording.
  const vocabPool = [];
  for (const t of sorted) {
    const e = counts.get(t);
    if (e.n - e.own > 0 && [...t].length <= VOCAB_TAG_MAX && !c.to.has(t)) vocabPool.push(t);
    if (vocabPool.length >= VOCAB_SIZE * 4) break;
  }
  vocabPool.sort((a, b) => (counts.get(b).n - counts.get(b).own) - (counts.get(a).n - counts.get(a).own) || (a < b ? -1 : 1));
  const tagVocab = vocabPool.slice(0, VOCAB_SIZE);
  for (const t of STARTER) {
    if (tagVocab.length >= VOCAB_SIZE) break;
    if (!tagVocab.includes(t) && !c.to.has(t)) tagVocab.push(t);
  }
  const themeVocab = [...themes.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, VOCAB_SIZE).map(e => e[0]);
  yield;
  const lite = sorted.slice(0, TOP_KEPT).map(t => [t, counts.get(t).n, counts.get(t).own]);
  db.transaction(() => {
    setMeta(db, 'vocab', JSON.stringify({ tagVocab, themeVocab, at: now() }));
    setMeta(db, 'top', JSON.stringify({ total: sorted.length, tags: lite }));
  })();
  S.vocab = { db, at: now(), value: { tagVocab, themeVocab } };
  if (!twoPass) return { key, counts, sorted, tagVocab, themeVocab };

  // Spelling: merged here when the setting is on, listed for review when it is off.
  // Plurals that are not on the list of everyday nouns are listed either way.
  const groups = { spelling: [], same: [], together: [] };
  const stale = [];
  for (const t of counts.keys()) if (c.to.has(t)) stale.push(t);
  S.phase = 'spelling';
  const found = yield* spellingClasses(db, counts, c);
  S.phase = 'spelling-write';
  const auto = opts.auto !== undefined ? opts.auto : autoSpelling();
  const spelled = new Map();       // member -> canon, for the lists below
  let merged = false;
  if (auto && (found.classes.length || stale.length || !c.spellDone)) {
    const gone = yield* applySpelling(db, found, stale);
    merged = gone.length > 0 || stale.length > 0;
  }
  // The rules as they are now: the user may have merged or kept apart meanwhile.
  c = rules(db);
  const offer = (tags) => {
    const list = withoutApart(c, [...new Set(tags)].filter(t => counts.has(t) && !c.to.has(t)), counts);
    if (list.length < 2) return;
    for (const t of list) spelled.set(t, list[0]);
    groups.spelling.push(makeGroup('spelling', list, counts));
  };
  let offered = 0;
  if (auto) {
    for (const cl of found.classes) for (const m of cl.members) spelled.set(m, cl.canon);
    yield;
    for (const ks of found.review) {
      offer(ks.map(k => found.canonOf.get(k)));
      if (++offered % 200 === 0) yield;
    }
  } else {
    const inReview = new Set();
    for (const ks of found.review) {
      for (const k of ks) inReview.add(k);
      offer(ks.flatMap(k => found.byKey.get(k)));
      if (++offered % 200 === 0) yield;
    }
    for (const cl of found.classes) {
      if (!inReview.has(cl.key)) offer([cl.canon, ...cl.members]);
      if (++offered % 200 === 0) yield;
    }
  }
  yield;

  S.phase = 'same';
  // Probably the same: without filler words, same stem, or a one-letter typo.
  const live = (t) => !c.to.has(t) && !spelled.has(t);
  const wordSet = new Set();
  let i = 0;
  for (const t of sorted) {
    if (++i % 3000 === 0) yield;
    for (const w of wordsOf(t)) wordSet.add(w);
  }
  const hasWord = (w) => wordSet.has(w);
  const uf = makeUnion();
  const firstBy = new Map();
  for (const t of sorted) {
    if (++i % 2000 === 0) yield;
    if (!live(t)) continue;
    const k = sameKey(t, hasWord);
    if (!k) continue;
    const first = firstBy.get(k);
    if (first === undefined) firstBy.set(k, t);
    else if (!isApart(c, first, t)) uf.union(first, t);
  }
  S.phase = 'typo';
  const variants = new Map();
  const typoPool = sorted.length > TYPO_TOP ? sorted.slice(0, TYPO_TOP) : sorted;
  for (const t of typoPool) {
    if (++i % 300 === 0) yield;
    if (!live(t) || t.length < 6 || t.length > 40 || /\d/.test(t)) continue;
    const seen = new Set();
    for (let p = 0; p <= t.length; p++) {
      const v = p === t.length ? t : t.slice(0, p) + t.slice(p + 1);
      if (seen.has(v)) continue;
      seen.add(v);
      const list = variants.get(v);
      if (!list) { variants.set(v, [t]); continue; }
      for (const other of list) {
        if (other === t || !within1(other, t)) continue;
        const a = counts.get(other).n;
        const b = counts.get(t).n;
        // A typo is rare next to the word it was meant to be.
        if (Math.min(a, b) * 5 > Math.max(a, b) || isApart(c, other, t)) continue;
        uf.union(other, t);
      }
      if (list.length < 8) list.push(t);
    }
  }
  variants.clear();
  S.phase = 'groups';
  const sameSets = new Map();
  for (const t of uf.parent.keys()) {
    if (++i % 3000 === 0) yield;
    const r = uf.find(t);
    const list = sameSets.get(r);
    if (list) list.push(t); else sameSets.set(r, [t]);
  }
  const sameRoot = new Map();
  for (const list of sameSets.values()) {
    const tags = withoutApart(c, list, counts);
    if (tags.length < 2) continue;
    for (const t of tags) sameRoot.set(t, tags[0]);
    groups.same.push(makeGroup('same', tags, counts));
  }
  yield;

  // Often used together: counted among the most used tags only.
  const pairTags = sorted.slice(0, PAIR_TOP).filter(t => counts.get(t).n >= PAIR_MIN && live(t));
  const T = pairTags.length;
  S.phase = 'pairs';
  if (T >= 2) {
    const index = new Map(pairTags.map((t, n) => [t, n]));
    const both = new Uint32Array(T * T);
    const ex = new Uint32Array(T * T * 4);
    const walk = q(db, `SELECT id, tags FROM media WHERE id > ? ORDER BY id LIMIT ${WALK_ROWS}`);
    cursor = 0;
    for (;;) {
      const rows = walk.all(cursor);
      if (!rows.length) break;
      for (const r of rows) {
        if (!r.tags || r.tags === '[]') continue;
        const is = [];
        for (const n of namesOfText(r.tags)) { const x = index.get(n); if (x !== undefined) is.push(x); }
        if (is.length < 2) continue;
        is.sort((a, b) => a - b);
        for (let a = 0; a < is.length; a++) {
          for (let b = a + 1; b < is.length; b++) {
            const p = is[a] * T + is[b];
            const k = both[p]++;
            if (k < 4) ex[p * 4 + k] = r.id;
          }
        }
      }
      cursor = rows[rows.length - 1].id;
      S.progress.done = top + Math.min(cursor, top);
      yield;
    }
    for (let a = 0; a < T; a++) {
      if (a % 20 === 0) yield;
      for (let b = a + 1; b < T; b++) {
        const n = both[a * T + b];
        if (n < PAIR_MIN) continue;
        const ta = pairTags[a];
        const tb = pairTags[b];
        const na = counts.get(ta).n;
        const nb = counts.get(tb).n;
        if (n < 0.85 * Math.min(na, nb) || n < 0.6 * Math.max(na, nb)) continue;
        if (isApart(c, ta, tb)) continue;
        if (sameRoot.has(ta) && sameRoot.get(ta) === sameRoot.get(tb)) continue;
        const p = (a * T + b) * 4;
        const ids = [ex[p], ex[p + 1], ex[p + 2], ex[p + 3]].filter(Boolean);
        groups.together.push({ ...makeGroup('together', [ta, tb], counts), both: n, exampleIds: ids });
      }
    }
  }
  for (const k of Object.keys(groups)) groups[k].sort((a, b) => b.affected - a.affected || (a.id < b.id ? -1 : 1));
  if (merged) {
    // The files change in a job after this; until the next count, say so.
    sorted = sorted.filter(t => !c.to.has(t));
  }
  return { key: merged ? null : key, counts, sorted, groups, tagVocab, themeVocab, ms: now() - t0 };
}

/* ── Background ─────────────────────────────────────────────────────── */

const tick = () => new Promise(resolve => setImmediate(resolve));

function liveDb() {
  if (S.getDb) { try { return S.getDb() || null; } catch { return null; } }
  try { if (require('./vault').isLocked()) return null; } catch { /* no vault here */ }
  try { return require('./database').get(); } catch { return null; }
}

/** Run a generator in stretches of SLICE_MS, the event loop in between. Stops when the library goes away. */
async function drive(gen, db) {
  let t = now();
  for (;;) {
    const r = gen.next();
    if (r.done) return { ok: true, value: r.value };
    const n = now();
    if (n - t < SLICE_MS) continue;
    S.stats.slices++;
    if (n - t > S.stats.maxSliceMs) S.stats.maxSliceMs = n - t;
    if (n - t > 100) S.stats.longSlices++;
    await tick();
    if (liveDb() !== db) return { ok: false };
    t = now();
  }
}

function surveyDue(db) {
  const sv = S.cache && S.cache.db === db ? S.cache : null;
  if (!sv) return true;
  // Never tidied, or the setting was just switched on: the merges come first.
  if (autoSpelling() && !rules(db).spellDone) return true;
  if (sv.key === surveyKey(db)) return false;
  if (S.dirty) return true;
  // Scans change the library all the time: count again only now and then.
  return now() - sv.at > Math.max(20000, sv.ms * 10);
}

/** Jobs first, then a survey when one is wanted. One at a time. */
function pump() {
  if (S.pumping) return S.pumping;
  S.pumping = (async () => {
    try {
      for (;;) {
        const db = liveDb();
        if (!db) return;
        const job = q(db, 'SELECT id FROM tag_jobs ORDER BY id LIMIT 1').pluck().get();
        if (job) {
          const r = await drive(applyGen(db, job), db);
          if (!r.ok) return;
          S.dirty = true;
          continue;
        }
        const first = autoSpelling() && !rules(db).spellDone;
        if (!(S.want || first) || !surveyDue(db)) { S.want = false; return; }
        S.surveying = true;
        S.surveyDb = db;
        let r;
        try { r = await drive(surveyGen(db), db); } finally { S.surveying = false; S.surveyDb = null; S.progress = null; }
        if (!r.ok) return;
        const v = r.value;
        S.cache = { db, key: v.key, at: now(), ms: v.ms, counts: v.counts, sorted: v.sorted, groups: v.groups };
        S.dirty = false;
        S.want = false;
      }
    } catch (err) {
      if (liveDb()) console.warn(`[tags] background work stopped: ${err && err.message}`);
    }
  // Cleared in a later turn, so a run that ended at once is cleared too.
  })().finally(() => { S.pumping = null; });
  return S.pumping;
}

function kick() {
  const p = pump();
  if (p && p.catch) p.catch(() => {});
  return p;
}

/** The server is up and the library is open: finish what was left, tidy a library that never was. */
function start() {
  S.started = true;
  return kick();
}

/** The vault locked: nothing of the library stays in memory, the work waits for the unlock. */
function onLock() {
  S.cache = null;
  S.vocab = null;
  S.want = false;
  S.dirty = false;
}

function configure({ getDb } = {}) {
  S.getDb = getDb || null;
}

const sleep = (ms) => new Promise(resolve => { const t = setTimeout(resolve, ms); if (t.unref) t.unref(); });

function validGroup(c, g) {
  for (const t of g.tags) if (c.to.has(t.tag)) return false;
  for (let i = 0; i < g.tags.length; i++) {
    for (let j = i + 1; j < g.tags.length; j++) if (isApart(c, g.tags[i].tag, g.tags[j].tag)) return false;
  }
  return true;
}

/**
 * The "Tidy up tags" screen's first page. Answers at once: with the last
 * count while a new one runs (state 'working'), fresh on a small library.
 */
async function tidy(db, { waitMs = 250 } = {}) {
  if (surveyDue(db)) S.want = true;
  const p = kick();
  if (p) await Promise.race([p, sleep(waitMs)]);
  const c = rules(db);
  const sv = S.cache && S.cache.db === db ? S.cache : null;
  const pending = !!q(db, 'SELECT 1 FROM tag_jobs LIMIT 1').get();
  const fresh = !!sv && sv.key === surveyKey(db) && !pending;
  const auto = autoSpelling();
  const groups = [];
  let review = 0;
  let more = false;
  if (sv) {
    for (const kind of ['spelling', 'same', 'together']) {
      const list = sv.groups[kind].filter(g => validGroup(c, g));
      review += list.length;
      if (list.length > LIST_CAP) more = true;
      for (const g of list.slice(0, LIST_CAP)) {
        const one = { id: g.id, kind: g.kind, tags: g.tags, keep: g.keep };
        if (g.kind === 'together') {
          one.both = g.both;
          one.examples = [];
          for (const id of g.exampleIds) {
            const m = q(db, 'SELECT id, filename FROM media WHERE id = ?').get(id);
            if (m) one.examples.push({ id: m.id, filename: m.filename });
          }
        }
        groups.push(one);
      }
    }
  }
  const body = {
    state: fresh ? 'ready' : 'working',
    autoSpelling: auto,
    moreGroups: more,
    counts: {
      review,
      merged: q(db, 'SELECT count(*) FROM tag_merge_groups').pluck().get(),
      apart: q(db, 'SELECT count(*) FROM tag_apart').pluck().get(),
      tags: sv ? sv.sorted.length : (storedTop(db) || { total: 0 }).total,
    },
    groups,
  };
  if (!fresh) {
    const job = jobStatus(db);
    if (job.running) body.progress = { done: job.done, total: job.total };
    else if (S.progress) body.progress = { done: S.progress.done, total: S.progress.total };
  }
  return body;
}

function storedTop(db) {
  try { const v = JSON.parse(getMeta(db, 'top') || 'null'); return v && Array.isArray(v.tags) ? v : null; } catch { return null; }
}

/**
 * All tags, most used first: { total, tags: [{ tag, files, own }] }.
 * own: on how many of those files it is the user's own tag.
 * A q that was merged away also gives { mergedInto }. Until the first count
 * is in, the answer comes from the last one kept (state 'working').
 */
function listTags(db, { q: query = '', offset = 0, limit = PAGE } = {}) {
  const needle = norm(query);
  const c = rules(db);
  const sv = S.cache && S.cache.db === db ? S.cache : null;
  if (surveyDue(db)) { S.want = true; kick(); }
  let rows;
  if (sv) {
    const names = needle ? sv.sorted.filter(t => t.includes(needle)) : sv.sorted;
    rows = names.filter(t => !c.to.has(t)).map(t => [t, sv.counts.get(t).n, sv.counts.get(t).own]);
  } else {
    const kept = storedTop(db);
    rows = (kept ? kept.tags : []).filter(r => !c.to.has(r[0]) && (!needle || String(r[0]).includes(needle)));
  }
  const body = {
    total: rows.length,
    tags: rows.slice(offset, offset + limit).map(r => ({ tag: r[0], files: r[1], own: r[2] })),
    state: sv && sv.key === surveyKey(db) ? 'ready' : 'working',
  };
  if (needle && c.to.has(needle)) body.mergedInto = finalOf(c, needle);
  return body;
}

/* ── The scan's vocabulary ──────────────────────────────────────────── */

function storedVocab(db) {
  try {
    const v = JSON.parse(getMeta(db, 'vocab') || 'null');
    if (!v || !Array.isArray(v.tagVocab)) return null;
    return { at: Number(v.at) || 0, tagVocab: v.tagVocab.filter(t => typeof t === 'string'), themeVocab: (Array.isArray(v.themeVocab) ? v.themeVocab : []).filter(t => typeof t === 'string') };
  } catch { return null; }
}

/**
 * { tagVocab, themeVocab } for a scan on the server: what the last count
 * kept, read once a minute at most. Never counts the library itself; an old
 * list asks the background for a new one. An empty library gets the starter.
 */
function scanVocab(db) {
  try {
    if (S.vocab && S.vocab.db === db && now() - S.vocab.at < 60000) return S.vocab.value;
    const kept = storedVocab(db);
    const value = kept ? { tagVocab: kept.tagVocab, themeVocab: kept.themeVocab } : { tagVocab: STARTER.slice(), themeVocab: [] };
    S.vocab = { db, at: now(), value };
    if (S.started && (!kept || now() - kept.at > VOCAB_MAX_AGE_MS)) { S.want = true; kick(); }
    return value;
  } catch {
    return { tagVocab: STARTER.slice(), themeVocab: [] };
  }
}

/** The same for the command line, which has no background: counted now unless a recent list is kept. */
function vocabNow(db) {
  try {
    const kept = storedVocab(db);
    if (kept && now() - kept.at < CLI_VOCAB_MAX_AGE_MS) return { tagVocab: kept.tagVocab, themeVocab: kept.themeVocab };
    const v = runSync(surveyGen(db, { only: 'vocab' }));
    S.progress = null;
    return { tagVocab: v.tagVocab, themeVocab: v.themeVocab };
  } catch {
    return { tagVocab: STARTER.slice(), themeVocab: [] };
  }
}

module.exports = {
  TAG_MAX, OWN_MAX, STARTER, PAGE, PAGE_MAX, OPS, AI_TAGS_SQL,
  ensureSchema, cleanupForMedia,
  show, norm, baseKey, autoKey, singular, singularKey, nameLike, sameKey, within1,
  planSave, aiOf, fileTags, fileOp, setEffective,
  merge, split, undo, listMerges, keepApart, listApart, removeApart,
  tidy, listTags, jobStatus, autoSpelling, setAutoSpelling,
  scanVocab, vocabNow,
  start, onLock, kick, pump, configure,
  // tests
  _surveyGen: surveyGen, _applyGen: applyGen, _runSync: runSync, _rules: rules, _finalOf: finalOf, _state: S,
  _setAuto: (fn) => { _auto = fn; },
  _setTimes: ({ slice, inline } = {}) => { if (slice != null) SLICE_MS = slice; if (inline != null) INLINE_MS = inline; },
  _idle: async () => { while (S.pumping) await S.pumping; },
};
