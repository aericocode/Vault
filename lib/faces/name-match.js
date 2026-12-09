/**
 * Names in file and folder names: for each named, not hidden person in Faces
 * (with or without faces of their own), the library files whose path names
 * them. Feeds "Names waiting for a face" (people known only by name, such as
 * the ones a people pack brought in) and the person page's "Also named in N
 * files where Vault found no face of them". It never names, merges or moves
 * anything: it only counts and lists.
 *
 * Matching rule
 *   - Both sides are normalised the same way: Unicode NFKD, combining marks
 *     removed (so diacritics go: "Zoë" = "zoe"), lower case, and the letters
 *     that do not decompose folded by hand (FOLD: ø o, ł l, đ d, ð d, ß ss,
 *     ı i, æ ae, œ oe, þ th; capitals too, as lower case comes first). Then any run of
 *     characters that are not a letter or a digit (\p{L}, \p{N}) is one
 *     separator. So "Aria.Vale", "aria_vale", "Aria-Vale", "[Aria Vale]" and
 *     "Aria Vale" all read as the two tokens "aria" "vale". Non-Latin
 *     scripts work the same way ("Анна Петрова", "山田_花子").
 *   - What a file says: every folder name in its path and its file name
 *     without the extension, each one on its own. A name is found within one
 *     of them, never across a folder boundary ("/Aria/Vale/x.mp4" does not
 *     name "Aria Vale"). Only a real media extension is taken off (one the
 *     library's file types know, such as .mp4 or .jpg), so "Aria.Vale" keeps
 *     "vale". Files in the trash, files marked missing and types the library
 *     does not list are left out.
 *   - A name or other name of several tokens matches when its tokens appear
 *     consecutively, as whole tokens. Its joined form ("ariavale") also
 *     matches as one whole token, when the joined form is at least
 *     JOINED_MIN (6) characters (so "Li Na" does not match every "Lina").
 *   - A name or other name of one token matches only when it is at least
 *     SINGLE_MIN (4) characters and appears as a whole token. A token is
 *     never matched inside a longer token ("Vale" never matches "Valerie").
 *   - Too common: a one-token name or other name that matches more than
 *     COMMON_SHARE (5%) of the files looked at AND more than COMMON_MIN (200)
 *     files means nothing: it is reported in `tooCommon` and its files are
 *     not counted. A name of several tokens (or its joined form) is skipped
 *     the same way only past COMMON_SHARE_MULTI (50%) of the files AND more
 *     than COMMON_MIN (200), for example a name that is also the library's
 *     root folder; a library sorted into one folder per person stays well
 *     under half per person.
 *   - Not done: names in scripts written without spaces (Han, Kana, Hangul)
 *     are not looked for inside a longer run of letters ("山田花子" in one
 *     token); a two-character name there is often an everyday word too.
 *   - A person's count is the number of distinct files any of their usable
 *     names or other names matched. Up to IDS_CAP (1000) of those file ids
 *     are kept, newest first.
 *
 * Speed and bounds (the app targets 2 million files):
 *   - The names are turned into a token index first: first token -> the
 *     names starting with it. Each file path is tokenised once and each token
 *     looked up there, so a file costs time in proportion to its tokens, not
 *     to the number of people.
 *   - One pass over media in id order, in slices that stop after SLICE_MS
 *     (25 ms) or SLICE_ROWS rows and yield to the event loop
 *     (setImmediate), so no synchronous stretch is long. A short counting
 *     pass over id ranges comes first, for the progress total and the
 *     too-common limit.
 *   - Results live in memory only (no table): per person { count, ids }.
 *     They are stale when the named people's names, other names or hidden
 *     flags change (checked by a signature, only when the people counter
 *     store.peopleUserVersion moved, which renames, other names and a pack
 *     import all bump) or when the library version (library_meta, moved by
 *     triggers on any file added, removed, renamed, trashed or marked
 *     missing) moved. A stale result is still served, flagged stale.
 *   - When a pass runs: only when the user asks. Listing the waiting names
 *     for the "Names waiting for a face" dialog (waiting() with a limit)
 *     starts one when there is no result or it is stale, and its "Look
 *     again" button (POST /api/faces/names/run) starts one in any case.
 *     Nothing else starts it: not a pack import, not names or files that
 *     changed in the background, not the pill's count (limit 0), not the
 *     person page. A pass that would start only because the library changed
 *     waits at least RERUN_GAP_MS after the last one (the result stays
 *     flagged stale and "Look again" is there). Names that change while a
 *     pass runs leave its result stale; it is not run again by itself.
 *   - It steps aside while something plays (lib/playback-hold.js: the Stage,
 *     the player; status().paused says why) and carries on after.
 *     Locking the vault cancels the pass and drops the results.
 */

const database = require('../database');
const details = require('../detail-fields');
const store = require('./store');
const hold = require('../playback-hold');

const SINGLE_MIN = 4;
const JOINED_MIN = 6;
const COMMON_SHARE = 0.05;
const COMMON_SHARE_MULTI = 0.5;
const COMMON_MIN = 200;
const IDS_CAP = 1000;
const SLICE_MS = 25;
const SLICE_ROWS = 5000;
const COUNT_RANGE = 100000;
const RERUN_GAP_MS = 30000;
const LISTED = "('video', 'audio', 'image', 'gif')";

const SEP = /[^\p{L}\p{N}]+/u;
const MARKS = /\p{M}+/gu;
/** Letters NFKD leaves whole (after lower case). */
const FOLD = { 'ø': 'o', 'ł': 'l', 'đ': 'd', 'ð': 'd', 'ß': 'ss', 'ı': 'i', 'æ': 'ae', 'œ': 'oe', 'þ': 'th' };
const FOLD_RE = /[øłđðßıæœþ]/g;
/** Between path components in a token list: never equal to a name token. */
const BOUNDARY = '\u0000';

/** Normalised tokens of any text (see the rule above). */
function tokens(s) {
  return String(s ?? '').normalize('NFKD').replace(MARKS, '').toLowerCase().replace(FOLD_RE, (c) => FOLD[c])
    .split(SEP).filter(Boolean);
}

/** Is ext (lower case, no dot) a media file type the library knows? Cached per ext. */
const mediaExt = new Map();
function isMediaExt(ext) {
  let v = mediaExt.get(ext);
  if (v === undefined) {
    let type = null;
    try { type = require('../../config').getProcessorMediaType('.' + ext); } catch { /* no config: keep the name whole */ }
    v = type === 'video' || type === 'audio' || type === 'image' || type === 'gif';
    if (mediaExt.size < 1000) mediaExt.set(ext, v);
  }
  return v;
}

const charLen = (s) => [...s].length;

/**
 * The token list a file path says: every folder name and the file name
 * without its media extension, with BOUNDARY between them so no name runs
 * from one into the next.
 */
function pathTokens(fp) {
  const parts = String(fp || '').split(/[\\/]+/);
  let base = parts.pop() || '';
  const dot = base.lastIndexOf('.');
  if (dot > 0 && isMediaExt(base.slice(dot + 1).toLowerCase())) base = base.slice(0, dot);
  const out = [];
  for (const p of [...parts, base]) {
    const t = tokens(p);
    if (!t.length) continue;
    if (out.length) out.push(BOUNDARY);
    for (const x of t) out.push(x);
  }
  return out;
}

/**
 * The terms of these people, deduplicated by their token text.
 * A term: { key, toks, single, pids: number[] }.
 * @returns {{ terms: object[], index: Map<string, object[]> }}
 */
function buildIndex(people) {
  const byKey = new Map();
  // single: a one-token name or other name (the too-common rule applies);
  // a joined form of a longer name is one token too but never skipped.
  const add = (toks, pid, single) => {
    const key = toks.join(' ');
    let t = byKey.get(key);
    if (!t) { t = { key, toks, single, pids: [] }; byKey.set(key, t); }
    else if (single) t.single = true;
    if (!t.pids.includes(pid)) t.pids.push(pid);
  };
  for (const p of people) {
    for (const n of [p.name, ...details.aliasList(p.aliases)]) {
      const toks = tokens(n);
      if (!toks.length) continue;
      if (toks.length === 1) { if (charLen(toks[0]) >= SINGLE_MIN) add(toks, p.id, true); continue; }
      add(toks, p.id, false);
      const joined = toks.join('');
      if (charLen(joined) >= JOINED_MIN) add([joined], p.id, false);
    }
  }
  const terms = [...byKey.values()];
  const index = new Map();
  for (const t of terms) {
    const k = t.toks[0];
    if (!index.has(k)) index.set(k, []);
    index.get(k).push(t);
  }
  return { terms, index };
}

/** Call fn(term) once per term the token list matches. */
function matchTokens(toks, index, fn) {
  for (let i = 0; i < toks.length; i++) {
    const list = index.get(toks[i]);
    if (!list) continue;
    outer: for (const t of list) {
      const n = t.toks.length;
      if (i + n > toks.length) continue;
      for (let j = 1; j < n; j++) if (toks[i + j] !== t.toks[j]) continue outer;
      fn(t);
    }
  }
}

/** Which people does this text name? (tests and one-off checks) */
function namesIn(text, people) {
  const { index } = buildIndex(people);
  const out = new Set();
  matchTokens(pathTokens(text), index, (t) => { for (const p of t.pids) out.add(p); });
  return [...out];
}

/* ── State ─────────────────────────────────────────────────────────────── */

let cache = null;      // { namesSig, libVersion, finishedAt, files, results: Map, tooCommon: Map }
let job = null;        // { gen, done, total, slices, longestMs, promise, reason }
let gen = 0;
let lastPuv = -1, lastSig = null;
let yieldFn = (fn) => setImmediate(fn);
let nowFn = () => Date.now();
let lockedFn = () => { try { return require('../vault').isLocked(); } catch { return false; } };
let sliceMs = SLICE_MS;

function namedPeople(db) {
  return db.prepare('SELECT id, name, aliases FROM face_people WHERE name IS NOT NULL AND hidden = 0 ORDER BY id').all();
}

function sigOf(rows) {
  let s = '';
  for (const r of rows) s += `${r.id}\u0001${r.name}\u0001${r.aliases || ''}\u0002`;
  return s;
}

/** The current names signature, re-read only when the people counter moved. */
function currentSig(db) {
  const puv = store.peopleUserVersion();
  if (puv !== lastPuv || lastSig == null) { lastSig = sigOf(namedPeople(db)); lastPuv = puv; }
  return lastSig;
}

function libVersion(db) {
  try { return require('../library-index').version(db); } catch { return 0; }
}

/** Why the results are not current: null (current), 'none', 'names' or 'library'. */
function staleReason() {
  if (!cache) return 'none';
  const db = database.get();
  if (currentSig(db) !== cache.namesSig) return 'names';
  if (libVersion(db) !== cache.libVersion) return 'library';
  return null;
}

class Cancelled extends Error {}

async function runPass(myGen, state) {
  const stopped = () => myGen !== gen || lockedFn();
  const check = () => { if (stopped()) throw new Cancelled(); };
  // Between slices: a turn of the event loop, and a wait while something plays.
  const tick = async () => {
    await new Promise((resolve) => yieldFn(resolve));
    if (!(await hold.wait(state, stopped))) throw new Cancelled();
  };
  // Something playing at the start: no read at all until it stops (status says paused).
  if (!(await hold.wait(state, stopped))) throw new Cancelled();
  let db = database.get();
  let t0 = nowFn();
  const people = namedPeople(db);
  const namesSig = sigOf(people);
  const version = libVersion(db);
  const { terms, index } = buildIndex(people);
  state.slices++;
  state.longestMs = Math.max(state.longestMs, nowFn() - t0);
  await tick(); check(); db = database.get();
  const maxId = db.prepare('SELECT MAX(id) AS m FROM media').get().m || 0;
  // Counting pass: id ranges, a few per slice. The unary + keeps SQLite on the
  // rowid (an index on one of these columns would make each slice a full scan).
  const countQ = db.prepare(`SELECT COUNT(*) AS n FROM media WHERE id > ? AND id <= ? AND +user_trashed = 0
    AND +missing_since IS NULL AND +media_type IN ${LISTED}`);
  let total = 0;
  for (let lo = 0; lo < maxId;) {
    const t0 = nowFn();
    while (lo < maxId && nowFn() - t0 < sliceMs) { total += countQ.get(lo, lo + COUNT_RANGE).n; lo += COUNT_RANGE; }
    state.slices++;
    state.longestMs = Math.max(state.longestMs, nowFn() - t0);
    await tick(); check(); db = database.get();
  }
  state.total = total;
  const limit = Math.max(COMMON_MIN, Math.floor(total * COMMON_SHARE));
  const limitMulti = Math.max(COMMON_MIN, Math.floor(total * COMMON_SHARE_MULTI));
  // Per term: count and its file ids (ascending, each file once); a one-token
  // term past the too-common limit drops its list at once.
  for (const t of terms) { t.count = 0; t.ids = []; t.common = false; }
  const rowsQ = () => database.get().prepare(`SELECT id, filepath FROM media WHERE id > ? AND +user_trashed = 0
    AND +missing_since IS NULL AND +media_type IN ${LISTED} ORDER BY id LIMIT ${SLICE_ROWS}`);
  let after = 0;
  let curId = 0;
  const onTerm = (t) => {
    if (t.lastId === curId) return;
    t.lastId = curId;
    t.count++;
    if (t.common) return;
    if (t.count > (t.single ? limit : limitMulti)) { t.common = true; t.ids = null; return; }
    t.ids.push(curId);
  };
  if (terms.length) {
    for (;;) {
      const t0 = nowFn();
      let n = 0, more = false;
      for (const r of rowsQ().iterate(after)) {
        curId = r.id; after = r.id; n++;
        matchTokens(pathTokens(r.filepath), index, onTerm);
        if (nowFn() - t0 >= sliceMs) { more = true; break; }
      }
      state.done += n;
      state.slices++;
      state.longestMs = Math.max(state.longestMs, nowFn() - t0);
      if (!more && n < SLICE_ROWS) break;
      await tick(); check();
    }
  } else state.done = total;
  // Per person: the union of their usable terms, newest files first.
  const byPerson = new Map();
  const tooCommon = new Map();
  for (const t of terms) {
    for (const pid of t.pids) {
      if (t.common) { if (!tooCommon.has(pid)) tooCommon.set(pid, []); tooCommon.get(pid).push(t.key); continue; }
      if (!t.ids.length) continue;
      if (!byPerson.has(pid)) byPerson.set(pid, []);
      byPerson.get(pid).push(t.ids);
    }
  }
  const results = new Map();
  t0 = nowFn();
  for (const [pid, lists] of byPerson) {
    let ids;
    if (lists.length === 1) ids = lists[0];
    else { const s = new Set(); for (const l of lists) for (const id of l) s.add(id); ids = [...s].sort((a, b) => a - b); }
    const keep = ids.slice(-IDS_CAP).reverse();
    results.set(pid, { count: ids.length, ids: Uint32Array.from(keep) });
    if (nowFn() - t0 >= sliceMs) {
      state.slices++;
      state.longestMs = Math.max(state.longestMs, nowFn() - t0);
      await tick(); check(); t0 = nowFn();
    }
  }
  check();
  return { namesSig, libVersion: version, finishedAt: nowFn(), files: total, results, tooCommon };
}

/**
 * Start a pass, or return the one running. With force false, a pass only
 * starts when the results are missing or stale (library-only staleness waits
 * RERUN_GAP_MS after the last pass).
 * @returns {object} status()
 */
function start({ force = false } = {}) {
  if (lockedFn()) return status();
  if (job) { if (force) job.again = true; return status(); }
  const why = force ? 'asked' : staleReason();
  if (!why) return status();
  // The restart guard: never a new pass within RERUN_GAP_MS of the last one
  // only because files changed. Nothing is scheduled; the result stays
  // flagged stale and the dialog offers Look again.
  if (why === 'library' && cache && nowFn() - cache.finishedAt < RERUN_GAP_MS) return status();
  const myGen = ++gen;
  const state = { gen: myGen, done: 0, total: 0, slices: 0, longestMs: 0, again: false, error: null, startedAt: nowFn(), paused: null, wake: null };
  job = state;
  state.promise = (async () => {
    try {
      const out = await runPass(myGen, state);
      if (myGen === gen) { cache = out; lastStats = { slices: state.slices, longestMs: state.longestMs, ms: nowFn() - state.startedAt, files: state.done }; }
    } catch (err) {
      if (!(err instanceof Cancelled) && myGen === gen) {
        if (!lockedFn()) console.warn(`[Faces] name match failed: ${err && err.message}`);
        state.error = err && err.message ? err.message : String(err);
      }
    } finally {
      if (job === state) job = null;
    }
    // Look again pressed while it ran: once more, as asked.
    if (myGen === gen && state.again && !lockedFn()) start({ force: true });
  })();
  return status();
}

let lastStats = null;

/** Start a pass when the results are missing or stale (the dialog's listing); never throws. */
function ensure() {
  try { return start(); } catch { return status(); }
}

/** GET /api/faces/names/status */
function status() {
  let stale = null;
  try { stale = staleReason(); } catch { stale = 'none'; }
  const paused = job ? job.paused || null : null;
  return {
    running: !!job,
    paused,
    message: hold.messageFor(paused),
    done: job ? job.done : 0,
    total: job ? job.total : 0,
    ready: !!cache,
    stale: !!stale && !!cache,
    files: cache ? cache.files : 0,
    finishedAt: cache ? new Date(cache.finishedAt).toISOString() : null,
  };
}

/** The result for one person, or null when no pass finished yet. */
function resultOf(pid) {
  if (!cache) return null;
  const r = cache.results.get(pid);
  return {
    count: r ? r.count : 0,
    ids: r ? Array.from(r.ids) : [],
    capped: !!r && r.count > r.ids.length,
    tooCommon: cache.tooCommon.get(pid) || [],
  };
}

/** Wait for the running pass (tests). */
async function settled() {
  while (job) await job.promise;
}

/** The vault locked: stop the pass and drop the results. */
function onLocked() {
  gen++;
  if (job && job.wake) job.wake();
  job = null;
  cache = null;
  lastSig = null; lastPuv = -1;
}

function reset() { onLocked(); lastStats = null; }

/* ── Waiting names and "Could be" ──────────────────────────────────────── */

/*
 * "Could be" (face search on only): for a name, among the files it is
 * named in, each UNNAMED, not hidden face person is counted by how many of
 * those files they have a visible face in. A candidate needs at least
 * CAND_MIN_FILES (2) of the files AND at least CAND_MIN_SHARE (40%) of them.
 * With exactly one named file, the faces in it are offered only when that
 * file holds exactly one unnamed person. Ranked by share, then count, at most
 * CAND_MAX (3). People the user said are different from this person (a
 * 'different' answer) are never offered. These are suggestions: nothing is
 * named until the user says "This is them".
 * The files looked at are the kept ids (IDS_CAP newest when a name matched
 * more).
 */
const CAND_MIN_FILES = 2;
const CAND_MIN_SHARE = 0.4;
const CAND_MAX = 3;
const SQL_CHUNK = 500;

function people() { return require('./people'); }

function candidatesFor(pid, ids) {
  if (!ids.length) return [];
  const db = database.get();
  const P = people();
  const per = new Map();   // person -> Set(media)
  for (let i = 0; i < ids.length; i += SQL_CHUNK) {
    const chunk = ids.slice(i, i + SQL_CHUNK);
    const rows = db.prepare(`SELECT DISTINCT g.cluster_id AS c, g.media_id AS m FROM face_groups g
      JOIN media m ON m.id = g.media_id JOIN face_people p ON p.id = g.cluster_id AND p.name IS NULL AND p.hidden = 0
      WHERE g.media_id IN (${chunk.map(() => '?').join(',')}) AND g.cluster_id IS NOT NULL AND ${P.VISIBLE}`).all(...chunk);
    for (const r of rows) { if (!per.has(r.c)) per.set(r.c, new Set()); per.get(r.c).add(r.m); }
  }
  if (!per.size) return [];
  const different = new Set(db.prepare("SELECT a, b FROM face_pair_decisions WHERE (a = ? OR b = ?) AND decision = 'different'")
    .all(pid, pid).map(r => (r.a === pid ? r.b : r.a)));
  let picked;
  if (ids.length === 1) picked = per.size === 1 ? [...per] : [];
  else picked = [...per].filter(([, s]) => s.size >= CAND_MIN_FILES && s.size / ids.length >= CAND_MIN_SHARE);
  picked = picked.filter(([c]) => !different.has(c))
    .map(([c, s]) => ({ c, n: s.size, share: s.size / ids.length }))
    .sort((a, b) => (b.share - a.share) || (b.n - a.n) || (a.c - b.c)).slice(0, CAND_MAX);
  const stats = P.statsMap();
  return picked.map(({ c, n, share }) => {
    const row = P.personRow(c);
    const s = stats.get(c) || P.EMPTY_STATS;
    return { personId: c, inFiles: n, share: Math.round(share * 100) / 100, files: s.files, coverUrl: P.cropUrlOf(P.coverGroupId(row, s)) };
  });
}

function packCreated(db) {
  try {
    return new Set(db.prepare("SELECT DISTINCT row_id AS id FROM people_pack_changes WHERE target = 'person' AND change = 'created'").all().map(r => r.id));
  } catch { return new Set(); }
}

const namedOut = (r) => (r ? { count: r.count, ids: r.ids, capped: r.capped, tooCommon: r.tooCommon } : null);

/**
 * GET /api/faces/names/waiting { q, offset, limit }: named, not hidden people
 * with no visible face, the most named in files first, then by name. `all`
 * is the count without the search. Candidates only with facesOn. A listing
 * (limit > 0: the dialog is open) starts a pass when there is no result or
 * it is stale; the pill's count (limit 0) never does.
 */
function waiting({ q = '', offset = 0, limit = 30, facesOn = false } = {}) {
  const db = database.get();
  const P = people();
  const stats = P.statsMap();
  const needle = details.labelKey(String(q || ''));
  const fromPack = packCreated(db);
  let all = 0;
  const picked = [];
  for (const row of db.prepare('SELECT id, name, name_key, aliases FROM face_people WHERE name IS NOT NULL AND hidden = 0').iterate()) {
    if (stats.has(row.id)) continue;
    all++;
    if (needle && !details.labelKey(row.name).includes(needle) && !details.labelKey(row.aliases || '').includes(needle)) continue;
    picked.push(row);
  }
  const res = (id) => (cache && cache.results.get(id)) || null;
  picked.sort((a, b) => ((res(b.id)?.count || 0) - (res(a.id)?.count || 0))
    || String(a.name_key || '').localeCompare(String(b.name_key || '')) || (a.id - b.id));
  const page = limit > 0 ? picked.slice(offset, offset + limit) : [];
  // hiddenFaces: the person has face groups, all hidden or in trashed files
  // (no visible face, so they wait). Remove and "This is them" both refuse
  // such a name, so the page shows a plain line instead of those buttons.
  const withFaces = new Set();
  // files: how many files they are in without a face (file-links.js, a
  // Stash import): the Remove question says they are taken off them.
  const withFiles = new Map();
  if (page.length) {
    const ids = page.map(r => r.id);
    for (const r of db.prepare(`SELECT DISTINCT cluster_id AS c FROM face_groups WHERE cluster_id IN (${ids.map(() => '?').join(',')})`).all(...ids)) withFaces.add(r.c);
    for (const r of db.prepare(`SELECT person_id AS c, COUNT(*) AS n FROM media_people WHERE person_id IN (${ids.map(() => '?').join(',')}) GROUP BY person_id`).all(...ids)) withFiles.set(r.c, r.n);
  }
  return {
    all, total: picked.length, offset,
    candidatesNeedFaces: !facesOn,
    match: limit > 0 ? ensure() : status(),
    people: page.map((row) => {
      const r = resultOf(row.id);
      return {
        id: row.id, name: row.name, aliases: details.aliasList(row.aliases), fromPack: fromPack.has(row.id),
        hiddenFaces: withFaces.has(row.id),
        files: withFiles.get(row.id) || 0,
        // No face of their own: a picture a people pack brought, if any (ids only, never pack text).
        coverUrl: require('./pack-pictures').urlFor(row.id),
        named: namedOut(r),
        candidates: facesOn && r && r.ids.length && !withFaces.has(row.id) ? candidatesFor(row.id, r.ids) : null,
      };
    }),
  };
}

/**
 * GET /api/faces/names/:id: one person's names in files, from the last
 * pass (this never starts one: the person page shows what is known). For a person with
 * faces (facesOn), noFace = the named files where they have no visible face.
 * Candidates only for a person with no visible face, and only with facesOn.
 */
function personMatches(id, { facesOn = false } = {}) {
  const P = people();
  const row = P.requirePerson(id);
  const hasFaces = P.statsMap().has(id);
  const r = resultOf(id);
  const out = {
    id, name: row.name || null, hidden: !!row.hidden, hasFaces,
    named: namedOut(r), noFace: null, candidates: null, candidatesNeedFaces: !facesOn, match: status(),
  };
  if (!r || !row.name || row.hidden) return out;
  if (hasFaces && facesOn) {
    const db = database.get();
    const mine = new Set(db.prepare(`SELECT DISTINCT g.media_id AS m FROM face_groups g JOIN media m ON m.id = g.media_id
      WHERE g.cluster_id = ? AND ${P.VISIBLE}`).all(id).map(x => x.m));
    const ids = r.ids.filter(m => !mine.has(m));
    out.noFace = { count: ids.length, ids, atLeast: r.capped };
  } else if (!hasFaces && facesOn) out.candidates = candidatesFor(id, r.ids);
  return out;
}

module.exports = {
  SINGLE_MIN, JOINED_MIN, COMMON_SHARE, COMMON_SHARE_MULTI, COMMON_MIN, IDS_CAP, SLICE_MS, RERUN_GAP_MS,
  tokens, pathTokens, buildIndex, matchTokens, namesIn,
  CAND_MIN_FILES, CAND_MIN_SHARE, CAND_MAX,
  start, ensure, status, resultOf, staleReason, settled, onLocked, reset,
  waiting, personMatches, candidatesFor,
  lastRunStats: () => lastStats,
  _setForTest({ yieldFn: y, now, locked, sliceMs: sm } = {}) {
    if (y) yieldFn = y;
    if (now) nowFn = now;
    if (locked) lockedFn = locked;
    if (sm != null) sliceMs = sm;
  },
};
