/**
 * What an import would write to one Vault file, from the Stash item matched
 * to it, the file's values now, and the import log. Pure: the Look counts
 * and the Add writes come from the same answers.
 *
 * Rules (STASH_IMPORT_SPEC, "What gets imported"): Vault never replaces a
 * value the user already has, and a second run adds nothing twice.
 *   details note  title (left out when empty or the file's own name), details,
 *                 Date / Code / Director / Photographer / Links / custom
 *                 fields as labelled lines, then markers as "0:04 PMV" or
 *                 "4:00-4:35 Best part" so the times are clickable
 *   tags note     the tag names joined with ", " (parents not added)
 *   rating        stars clamp(round(r / 20), 1, 5), only on a file with none
 *   views         view_count += plays not added before; last_viewed_at the later
 *   resume        last_position, only when Vault's is 0
 *   finishers     done_count += O count not added before; last_done_at the later
 *   studio        only on a file with none
 * A note is added once. When Stash's text changed since, the note Vault wrote
 * is updated in place if it is still exactly as Vault wrote it; a note the
 * user edited or deleted is left alone and not added again.
 */

'use strict';

const { foldCase } = require('../watchers/rules');
const { sha1 } = require('./log');

const KINDS = ['detailsNote', 'tagsNote', 'quickNotes', 'rating', 'views', 'resume', 'finishers', 'studios', 'groups', 'savedSearches', 'people'];

/** Every kind on unless switched off: { kind: false }. */
function normalizeOptions(o) {
  const src = o && typeof o === 'object' ? o : {};
  const out = {};
  for (const k of KINDS) out[k] = src[k] !== false;
  return out;
}

/** 4 -> 0:04, 275 -> 4:35, 3725 -> 1:02:05 (the note player's clickable forms). */
function clock(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

/** A Stash date with its precision (0 day, 1 month, 2 year). */
function dateText(date, precision) {
  const m = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?/.exec(String(date || ''));
  if (!m) return date ? String(date) : null;
  if (precision === 2 || !m[2]) return m[1];
  if (precision === 1 || !m[3]) return `${m[1]}-${m[2]}`;
  return `${m[1]}-${m[2]}-${m[3]}`;
}

const sameName = (title, filename) => {
  if (!title || !filename) return false;
  const t = foldCase(title.trim());
  const f = foldCase(String(filename).trim());
  return t === f || t === f.replace(/\.[^.]+$/, '');
};

// Line breaks (and the white space around them) become one space. Split, not
// /\s*[\r\n]+\s*/g: that pattern backtracks over every run of spaces with no
// line break in it, so 100,000 spaces in one Stash field held the server for
// seconds (quadratic). Same result, in one pass.
const oneLine = (s) => String(s).split(/[\r\n]+/).map((p) => p.trim()).filter(Boolean).join(' ');

/**
 * The longest note an import writes, in characters. Far above any real
 * Stash scene (a long description and hundreds of markers), and far below
 * what would break the file: a file's notes are saved as one request of at
 * most 2 MB (server/index.js), so a note near that size could never be
 * edited or deleted again. A longer one is cut, the same way every run (the
 * log's hash is of the cut text).
 */
const NOTE_MAX = 50000;
/** Log value prefix for a note the import found already there (not one it wrote). */
const NOTE_FOUND = 'found:';
const fitNote = (s) => (s.length > NOTE_MAX ? s.slice(0, NOTE_MAX - 1).trimEnd() + '…' : s);

function detailsNote(item, filename, tags) {
  const lines = [];
  if (item.title && !sameName(item.title, filename)) lines.push(oneLine(item.title));
  if (item.details) lines.push(String(item.details).trim());
  const date = dateText(item.date, item.datePrecision);
  if (date) lines.push(`Date: ${date}`);
  if (item.code) lines.push(`Code: ${oneLine(item.code)}`);
  if (item.director) lines.push(`Director: ${oneLine(item.director)}`);
  if (item.photographer) lines.push(`Photographer: ${oneLine(item.photographer)}`);
  if (item.urls && item.urls.length) lines.push(`Links: ${item.urls.map(oneLine).join(' ')}`);
  for (const c of item.custom || []) lines.push(`${oneLine(c.field)}: ${oneLine(c.value)}`);
  for (const mk of item.markers || []) {
    const label = mk.title || (tags.get(mk.tagId) || {}).name || '';
    const at = mk.end != null && mk.end > mk.seconds ? `${clock(mk.seconds)}-${clock(mk.end)}` : clock(mk.seconds);
    lines.push(label ? `${at} ${oneLine(label)}` : at);
  }
  const text = lines.join('\n').trim();
  return text ? fitNote(text) : null;
}

const NATURAL = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

/** Tag names in Stash's order (sort name, then name), each once. */
function tagNames(item, tags) {
  const list = [];
  const seen = new Set();
  for (const id of item.tagIds || []) {
    const t = tags.get(id);
    if (!t) continue;
    const k = foldCase(t.name);
    if (seen.has(k)) continue;
    seen.add(k);
    list.push(t);
  }
  // Natural order (Tag2 before Tag10), case and accents aside, then a fixed
  // tiebreak: the same text on every run, so the log's hash holds.
  list.sort((a, b) => NATURAL.compare(a.sortName || a.name, b.sortName || b.name)
    || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) || a.id - b.id);
  return list.map((t) => oneLine(t.name));
}

function tagsNote(item, tags) {
  const names = tagNames(item, tags);
  return names.length ? fitNote(names.join(', ')) : null;
}

/** Stash 0..100 -> Vault stars 1..5, or null for none. */
function stars(r) {
  const n = Number(r);
  if (r == null || !Number.isFinite(n) || n <= 0) return null;
  return Math.min(5, Math.max(1, Math.round(n / 20)));
}

const pad = (n) => String(n).padStart(2, '0');
function parseStashTime(s) {
  if (!s) return null;
  let str = String(s).trim();
  // "2026-07-12 18:24:02" without a zone is UTC in Stash.
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(str)) str = str.replace(' ', 'T') + 'Z';
  const t = Date.parse(str);
  return Number.isFinite(t) ? new Date(t) : null;
}
/** last_viewed_at is written by datetime('now'): UTC 'YYYY-MM-DD HH:MM:SS'. */
function utcText(s) {
  const d = parseStashTime(s);
  if (!d) return null;
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}
/** last_done_at is written by datetime('now', 'localtime'): local 'YYYY-MM-DD HH:MM:SS'. */
function localText(s) {
  const d = parseStashTime(s);
  if (!d) return null;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
const later = (a, b) => (!a ? b || null : !b ? a : (a >= b ? a : b));

function parseNotes(json) {
  if (!json) return [];
  try {
    const a = JSON.parse(json);
    return Array.isArray(a) ? a : [];
  } catch {
    return null;   // not a list: never written over
  }
}

/**
 * One note decision.
 * @returns {null | { op: 'add'|'update'|'log', text, hash, index? }}
 *   log: the exact text is already there (record it, write nothing)
 */
function noteDecision(want, notes, logged) {
  if (!want || !notes) return null;
  const hash = sha1(want);
  if (logged === hash || logged === NOTE_FOUND + hash) return null;
  // The exact text is already there and Vault did not write it (the user's
  // own note, or a dupe group's copy written through another file): logged
  // as found, so neither a later run (update) nor Take out ever changes it.
  if (notes.some((n) => n && n.text === want)) return { op: 'log', text: want, hash: NOTE_FOUND + hash };
  if (logged && !String(logged).startsWith(NOTE_FOUND)) {
    const index = notes.findIndex((n) => n && typeof n.text === 'string' && sha1(n.text) === logged);
    return index >= 0 ? { op: 'update', text: want, hash, index } : null;
  }
  return { op: 'add', text: want, hash };
}

/**
 * @param {object} row  the Vault file now: { id, filename, user_notes, user_rating, view_count,
 *                      last_viewed_at, last_position, done_count, last_done_at, studio_id }
 * @param {object} item the Stash item
 * @param {Map<string, string>} logs this file's log (kind -> value)
 * @param {object} opts normalizeOptions()
 * @param {Map} tags    Stash tags
 * @returns {object} { details, tags, rating, views, resume, done, studio } (null = nothing)
 */
function decide(row, item, logs, opts, tags) {
  const lg = logs || new Map();
  const notes = parseNotes(row.user_notes);
  const out = { details: null, tags: null, rating: null, views: null, resume: null, done: null, studio: null };
  if (opts.detailsNote) out.details = noteDecision(detailsNote(item, row.filename, tags), notes, lg.get('details'));
  if (opts.tagsNote) out.tags = noteDecision(tagsNote(item, tags), notes, lg.get('tags'));
  if (opts.rating && !lg.has('rating') && !(Number(row.user_rating) > 0)) {
    const s = stars(item.rating);
    if (s) out.rating = s;
  }
  if (opts.views) {
    const before = Number(lg.get('views')) || 0;
    const add = Math.max(0, (item.plays || 0) - before);
    const last = later(row.last_viewed_at, utcText(item.lastPlay));
    if (add > 0 || (item.plays > 0 && last !== (row.last_viewed_at || null))) {
      out.views = { add, last, logged: Math.max(before, item.plays || 0) };
    }
  }
  if (opts.resume && !lg.has('resume') && !(Number(row.last_position) > 0) && item.resume > 0) {
    out.resume = Math.round(item.resume * 10) / 10;
  }
  if (opts.finishers) {
    const before = Number(lg.get('done')) || 0;
    const add = Math.max(0, (item.oCount || 0) - before);
    const last = later(row.last_done_at, localText(item.lastO));
    if (add > 0 || (item.oCount > 0 && last !== (row.last_done_at || null))) {
      out.done = { add, last, logged: Math.max(before, item.oCount || 0) };
    }
  }
  if (opts.studios && item.studioId != null && !lg.has('studio') && row.studio_id == null) out.studio = item.studioId;
  return out;
}

module.exports = {
  KINDS, NOTE_MAX, NOTE_FOUND, normalizeOptions, decide, detailsNote, tagsNote, tagNames, stars, clock, dateText,
  utcText, localText, later, parseNotes, noteDecision,
};
