/**
 * People across the library (FACES_PEOPLE_SPEC sections 1 to 3): reads and
 * user corrections over face_people and face_groups.cluster_id.
 *
 * A person is a set of face groups (one group = one person seen in one file).
 * The sorting job (people-sort.js) creates people and attaches new groups;
 * everything here is what the user does: name, favorite, hide, choose a cover,
 * merge, "Not this person" and the "Same person?" review.
 *
 * Stats (files, videos, photos, screen time, last added) always exclude
 * hidden face groups, trashed media and groups of an older model, and are
 * computed in one aggregate query. The cache is dropped at once by a face
 * write (store.version) or a user's people edit (store.peopleUserVersion);
 * otherwise it lives 2 s, so the sorting job's own writes (and trashing a
 * file, which moves no counter) show up within 2 s without the aggregate
 * running on every poll while it sorts.
 *
 * Every write bumps store.peopleVersion(). Functions return plain objects and
 * throw errors carrying { status, code } for the routes.
 */

const database = require('../database');
const details = require('../detail-fields');
const store = require('./store');
const packPictures = require('./pack-pictures');
const packAuto = require('./pack-auto');
const fileLinks = require('./file-links');

const STATS_TTL_MS = 2000;
const MAX_NAME = 120;
const OFTEN_WITH = 6;
const COVER_MIN_DET = 0.90;
const COVER_SAMPLE = 500;
const FILTERS = Object.freeze(['all', 'named', 'unnamed', 'favorites', 'single', 'hidden']);
const SORTS = Object.freeze(['files', 'screen', 'recent', 'name']);
const KINDS = Object.freeze(['all', 'video', 'photo']);
const SQL_CHUNK = 500;

function httpError(status, code, message, extra = {}) {
  return Object.assign(new Error(message), { status, code }, extra);
}
const notFound = () => httpError(404, 'NOT_FOUND', 'person not found');
const nowIso = () => new Date().toISOString();
const nameKey = (name) => String(name).trim().toLowerCase();

// A group counts toward a person when it is visible, its file is not in the
// trash and it was found by the model that indexed the file.
const VISIBLE = 'g.hidden = 0 AND m.user_trashed = 0 AND g.model = m.faces_model';

/* ── Stats ─────────────────────────────────────────────────────────────── */

let statsCache = null;   // { at, v, uv, map }
let totalCache = null;   // { at, v, uv, n }
const coverCache = new Map();   // person id -> { sig, gid }
store.onPeopleDeleted((ids) => { for (const id of ids) coverCache.delete(id); });

const fresh = (c, v, uv, t) => c && c.v === v && c.uv === uv && t - c.at < STATS_TTL_MS
  && (!c.spacing || c.spacing === spacingKey());

/*
 * Screen time of a video face group: appearances x the spacing between the
 * frames that were checked. Files checked since screen_s existed carry it;
 * for older ones (screen_s NULL) it is worked out at read time from the
 * file's stored spacing, else the spacing the file would get now:
 * max(intervalS, duration / maxFrames). Read time rather than a one-off
 * backfill: it needs the user's current settings (not readable from the
 * schema migration), costs one expression in queries that run anyway, and
 * the numbers become exact by themselves as files are re-checked.
 */
let spacingOf = () => ({ intervalS: 3.5, maxFrames: 2000 });
/** The service hands in its settings (intervalS, maxFrames). */
function setSpacingSource(fn) { spacingOf = fn; statsCache = null; }
function spacing() {
  const s = spacingOf() || {};
  return { iv: Number(s.intervalS) > 0 ? Number(s.intervalS) : 3.5, mf: Number(s.maxFrames) > 0 ? Number(s.maxFrames) : 2000 };
}
const spacingKey = () => { const { iv, mf } = spacing(); return `${iv}/${mf}`; };
const SCREEN = `(CASE WHEN m.media_type = 'video' THEN COALESCE(g.screen_s,
  g.appearances * COALESCE(m.faces_interval_s, MAX(@iv, COALESCE(m.duration_seconds, 0) / @mf))) END)`;

const statsSql = (range) => `SELECT g.cluster_id AS pid, COUNT(*) AS groups, MAX(g.id) AS maxGid,
      COUNT(DISTINCT g.media_id) AS files,
      COUNT(DISTINCT CASE WHEN m.media_type = 'video' THEN g.media_id END) AS videos,
      SUM(${SCREEN}) AS screenS,
      MAX(g.created_at) AS addedAt
    FROM face_groups g JOIN media m ON m.id = g.media_id
    WHERE g.cluster_id IS NOT NULL AND ${VISIBLE}${range ? ' AND g.cluster_id >= @lo AND g.cluster_id < @hi' : ''}
    GROUP BY g.cluster_id`;
function addStats(map, r) {
  map.set(r.pid, {
    groups: r.groups, maxGid: r.maxGid, files: r.files, videos: r.videos, photos: r.files - r.videos,
    screenS: r.screenS == null ? 0 : Math.round(r.screenS * 10) / 10, addedAt: r.addedAt,
  });
}

/** Map person id -> { groups, maxGid, files, videos, photos, screenS, addedAt } (non-empty people only). */
function statsMap() {
  const v = store.version(), uv = store.peopleUserVersion();
  if (fresh(statsCache, v, uv, Date.now())) return statsCache.map;
  const map = new Map();
  for (const r of database.get().prepare(statsSql(false)).iterate(spacing())) addStats(map, r);
  // Fresh from when the read ended: on a big library on a slow drive the read
  // itself can take longer than the cache lasts, and a loop asking for the
  // map would otherwise read it again every time.
  statsCache = { at: Date.now(), v, uv, spacing: spacingKey(), map };
  return map;
}

/**
 * One person's face stats (statsMap's row, EMPTY_STATS when none), read on
 * its own through the person index when the cached map is not fresh: a
 * file's People row needs a cover for a few people, not every person's numbers.
 */
function personStats(id) {
  const v = store.version(), uv = store.peopleUserVersion();
  if (fresh(statsCache, v, uv, Date.now())) return statsCache.map.get(id) || EMPTY_STATS;
  const map = new Map();
  for (const r of database.get().prepare(statsSql(true)).iterate({ ...spacing(), lo: id, hi: id + 1 })) addStats(map, r);
  return map.get(id) || EMPTY_STATS;
}

/**
 * Ranges of person ids, about `size` people each, that together cover every
 * id (the first and last are open-ended): a read per range gives the same
 * per-person rows as one read of all of them.
 */
const _tuning = { personRange: 100 };   // people per range (tests make it small)
function personRanges(db, size = _tuning.personRange) {
  const ids = db.prepare('SELECT id FROM face_people ORDER BY id').pluck().all();
  const out = [];
  let lo = Number.MIN_SAFE_INTEGER;
  for (let i = size; i < ids.length; i += size) { out.push([lo, ids[i]]); lo = ids[i]; }
  out.push([lo, Number.MAX_SAFE_INTEGER]);
  return out;
}

/**
 * statsMap(), read a range of people at a time with `await pause()` between
 * (the event loop free; pause() throws to stop, at a lock). The same map as
 * statsMap(), for one version of the faces: when they changed while it read,
 * it reads again, and the last try is one read in one go. Kept in the same
 * cache.
 */
async function statsMapSliced(pause, { tries = 2 } = {}) {
  for (let i = 0; i < tries; i++) {
    const v = store.version(), uv = store.peopleUserVersion();
    if (fresh(statsCache, v, uv, Date.now())) return statsCache.map;
    const db = database.get();
    const stmt = db.prepare(statsSql(true));
    const map = new Map();
    for (const [lo, hi] of personRanges(db)) {
      for (const r of stmt.iterate({ ...spacing(), lo, hi })) addStats(map, r);
      await pause();
    }
    if (store.version() === v && store.peopleUserVersion() === uv) {
      statsCache = { at: Date.now(), v, uv, spacing: spacingKey(), map };
      return map;
    }
  }
  return statsMap();
}

const EMPTY_STATS = Object.freeze({ groups: 0, maxGid: 0, files: 0, videos: 0, photos: 0, screenS: 0, addedAt: null });

/*
 * People in files without a face (media_people, file-links.js). statsMap()
 * stays the faces alone: "has faces" (Names waiting, Might also be, covers,
 * people packs) reads it. What the Faces tab shows as a person's files reads
 * fullStatsMap(): the faces plus the linked files with no visible face of
 * theirs, so a file with both counts once. A library with no link at all
 * gets statsMap() itself (one index probe decides).
 */
let fullCache = null;   // { face, uv, map }

/** statsMap() plus each person's linked files with no face of theirs (linked = how many). */
function fullStatsMap() {
  const face = statsMap();
  const uv = store.peopleUserVersion();
  if (fullCache && fullCache.face === face && fullCache.uv === uv) return fullCache.map;
  const extra = fileLinks.extraStats(database.get());
  let map = face;
  if (extra.size) {
    map = new Map(face);
    for (const [pid, x] of extra) {
      const s = map.get(pid) || EMPTY_STATS;
      map.set(pid, {
        ...s, files: s.files + x.files, videos: s.videos + x.videos, photos: s.photos + (x.files - x.videos),
        addedAt: !s.addedAt || (x.addedAt && x.addedAt > s.addedAt) ? x.addedAt : s.addedAt, linked: x.files,
      });
    }
  }
  fullCache = { face, uv, map };
  return map;
}

function resetCaches() { statsCache = null; totalCache = null; askCache = null; fullCache = null; coverCache.clear(); }

/* ── Covers ────────────────────────────────────────────────────────────── */

function meanVec(vecs) {
  const out = new Float32Array(vecs.length ? vecs[0].length : 0);
  for (const v of vecs) for (let i = 0; i < out.length; i++) out[i] += v[i];
  return store.normalize(out);
}

/**
 * Cover group for a person: the user's pick while it is still one of the
 * person's visible faces; else the face closest to the person's centroid
 * among clear (det >= 0.90) and larger-than-median faces; else the highest
 * detection score. Cached per person until its membership changes.
 */
function coverGroupId(row, stats) {
  if (!stats || !stats.groups) return null;
  const db = database.get();
  if (row.cover_group_id != null) {
    const ok = db.prepare(`SELECT 1 FROM face_groups g JOIN media m ON m.id = g.media_id
      WHERE g.id = ? AND g.cluster_id = ? AND ${VISIBLE}`).get(row.cover_group_id, row.id);
    if (ok) return row.cover_group_id;
  }
  const sig = `${stats.groups}:${stats.maxGid}`;
  const hit = coverCache.get(row.id);
  if (hit && hit.sig === sig) return hit.gid;
  const groups = db.prepare(`SELECT g.id, g.det_score, g.best_bbox, g.model FROM face_groups g JOIN media m ON m.id = g.media_id
    WHERE g.cluster_id = ? AND ${VISIBLE} ORDER BY COALESCE(g.det_score, 0) DESC, g.id LIMIT ${COVER_SAMPLE}`).all(row.id);
  let gid = groups.length ? groups[0].id : null;
  if (groups.length > 2) {
    const vecs = new Map();
    const ids = groups.map(g => g.id);
    for (let i = 0; i < ids.length; i += SQL_CHUNK) {
      const chunk = ids.slice(i, i + SQL_CHUNK);
      for (const r of db.prepare(`SELECT group_id, embedding FROM face_vectors WHERE group_id IN (${chunk.map(() => '?').join(',')})`).all(...chunk)) {
        if (!vecs.has(r.group_id)) vecs.set(r.group_id, []);
        vecs.get(r.group_id).push(store.decodeEmbedding(r.embedding));
      }
    }
    // During a face model switch a person's faces can be in two models: the
    // cover is chosen among the faces of the model most of them are in.
    const modelOf = new Map(groups.map(g => [g.id, g.model]));
    const byModel = new Map();
    for (const k of vecs.keys()) byModel.set(modelOf.get(k), (byModel.get(modelOf.get(k)) || 0) + 1);
    const top = [...byModel].sort((a, b) => b[1] - a[1])[0]?.[0];
    const means = new Map();
    for (const [k, list] of vecs) if (modelOf.get(k) === top) means.set(k, meanVec(list));
    const centroid = meanVec([...means.values()]);
    const area = (g) => { try { const b = JSON.parse(g.best_bbox); return (b[2] || 0) * (b[3] || 0); } catch { return 0; } };
    const areas = groups.map(area).sort((a, b) => a - b);
    const median = areas[Math.floor(areas.length / 2)];
    const cands = groups.filter(g => (g.det_score || 0) >= COVER_MIN_DET && area(g) >= median && means.has(g.id));
    let best = -2;
    for (const g of cands) {
      const m = means.get(g.id);
      let d = 0;
      for (let i = 0; i < m.length; i++) d += m[i] * centroid[i];
      if (d > best) { best = d; gid = g.id; }
    }
  }
  coverCache.set(row.id, { sig, gid });
  return gid;
}

function cropUrlOf(gid) {
  if (gid == null) return null;
  const g = store.groupInfo(gid);
  return g && store.hasCrop(g.media_id, gid) ? `/api/faces/crop/${gid}` : null;
}

/**
 * The picture to draw for a person: their own cover (a crop of one of their
 * faces) whenever they have a visible face; only a person with none falls
 * back to a face picture a people pack brought (lib/faces/pack-pictures.js).
 * Their own cover always wins once they get a face.
 */
function pictureUrlOf(row, stats) {
  const gid = coverGroupId(row, stats);
  if (gid != null) return cropUrlOf(gid);
  return packPictures.urlFor(row.id);
}

/* ── Shapes ────────────────────────────────────────────────────────────── */

function personRow(id) {
  return database.get().prepare('SELECT * FROM face_people WHERE id = ?').get(id) || null;
}

/*
 * "Check N faces in X" (FACES_REVIEW_SPEC round 4): locked faces the join
 * re-check asks about (face_groups.recheck_ask = their person). Counted per
 * person in one indexed query, cached until people data moves.
 */
let askCache = null;   // { key, map }
function toCheckMap() {
  const key = `${store.version()}/${store.peopleVersion()}/${store.peopleUserVersion()}`;
  if (askCache && askCache.key === key) return askCache.map;
  const map = new Map();
  for (const r of database.get().prepare(`SELECT recheck_ask AS p, COUNT(*) AS n FROM face_groups INDEXED BY idx_face_groups_ask
    WHERE recheck_ask IS NOT NULL AND recheck_ask = cluster_id AND hidden = 0 GROUP BY recheck_ask`).iterate()) map.set(r.p, r.n);
  askCache = { key, map };
  return map;
}

/** The list item shape (spec section 3), plus toCheck (round 4). */
function item(row, stats = fullStatsMap().get(row.id) || EMPTY_STATS) {
  return {
    toCheck: toCheckMap().get(row.id) || 0,
    id: row.id,
    name: row.name || null,
    favorite: !!row.favorite,
    hidden: !!row.hidden,
    files: stats.files,
    videos: stats.videos,
    photos: stats.photos,
    screenS: stats.screenS,
    coverUrl: pictureUrlOf(row, stats),
    addedAt: stats.addedAt,
  };
}

function smallItem(row, stats) {
  return { id: row.id, name: row.name || null, coverUrl: pictureUrlOf(row, stats) };
}

/* ── Listing ───────────────────────────────────────────────────────────── */

const byName = (a, b) => (a.row.name_key || '').localeCompare(b.row.name_key || '');
const SORTERS = {
  // favorites first, then most files, then name (named before unnamed)
  files: (a, b) => (b.row.favorite - a.row.favorite) || (b.s.files - a.s.files)
    || ((a.row.name == null) - (b.row.name == null)) || byName(a, b) || (a.row.id - b.row.id),
  screen: (a, b) => (b.s.screenS - a.s.screenS) || (b.s.files - a.s.files) || (a.row.id - b.row.id),
  recent: (a, b) => String(b.s.addedAt || '').localeCompare(String(a.s.addedAt || '')) || (b.row.id - a.row.id),
  name: (a, b) => ((a.row.name == null) - (b.row.name == null)) || byName(a, b)
    || (b.s.files - a.s.files) || (a.row.id - b.row.id),
};

function matchesFilter(e, filter) {
  const { row, s } = e;
  if (filter === 'hidden') return !!row.hidden;
  if (row.hidden) return false;
  switch (filter) {
    case 'named': return row.name != null;
    case 'unnamed': return row.name == null;
    case 'favorites': return !!row.favorite;
    case 'single': return s.files === 1;
    default: return true;
  }
}

/**
 * GET /api/faces/people. Counts for every filter come from one pass over the
 * (cached) stats; the search box narrows the list, not the counts.
 */
function list({ filter = 'all', sort = 'files', q = '', offset = 0, limit = 100, withEmpty = false } = {}) {
  if (!FILTERS.includes(filter)) throw httpError(400, 'BAD_FILTER', `filter must be one of ${FILTERS.join(', ')}`);
  if (!SORTS.includes(sort)) throw httpError(400, 'BAD_SORT', `sort must be one of ${SORTS.join(', ')}`);
  // Faces and files the person is in without a face (file-links.js).
  const stats = fullStatsMap();
  const counts = { all: 0, named: 0, unnamed: 0, favorites: 0, single: 0, hidden: 0 };
  const needle = String(q || '').trim().toLowerCase();
  const picked = [];
  for (const row of database.get().prepare('SELECT * FROM face_people').iterate()) {
    const s = stats.get(row.id);
    if (!s) {
      // Empty people (kept names, people a people pack brought in) never show
      // in the grid. withEmpty (name pickers: naming a face, adding a studio
      // member) lists the named, not hidden ones too, at 0 files, outside
      // the counts.
      if (!withEmpty || row.name == null || row.hidden || !['all', 'named'].includes(filter)) continue;
      if (needle && !(row.name_key || '').includes(needle) && !(row.aliases || '').toLowerCase().includes(needle)) continue;
      picked.push({ row, s: EMPTY_STATS });
      continue;
    }
    const e = { row, s };
    if (row.hidden) counts.hidden++;
    else {
      counts.all++;
      if (row.name != null) counts.named++; else counts.unnamed++;
      if (row.favorite) counts.favorites++;
      if (s.files === 1) counts.single++;
    }
    if (!matchesFilter(e, filter)) continue;
    if (needle && !(row.name_key || '').includes(needle) && !(row.aliases || '').toLowerCase().includes(needle)) continue;
    picked.push(e);
  }
  picked.sort(SORTERS[sort]);
  const page = picked.slice(offset, offset + limit);
  return { total: picked.length, counts, people: page.map(e => item(e.row, e.s)) };
}

/** Number of people the Faces tab shows under "Everyone". */
function total() {
  const v = store.version(), uv = store.peopleUserVersion(), t = Date.now();
  if (fresh(totalCache, v, uv, t)) return totalCache.n;
  // The files' trash mark and model from the per-file index (library-index.js
  // ITEM_INDEX) when it is there: never a media row, which a cold slow drive
  // reads for seconds at 12k people.
  const db = database.get();
  // A person in files without a face counts too (file-links.js); a library
  // with no such link runs the query it always ran.
  const links = fileLinks.hasAny(db) ? ` OR EXISTS
    (SELECT 1 FROM media_people mp JOIN media m ON m.id = mp.media_id WHERE mp.person_id = p.id AND m.user_trashed = 0)` : '';
  const sql = (ix) => (links ? `SELECT COUNT(*) AS n FROM face_people p WHERE p.hidden = 0 AND (EXISTS
    (SELECT 1 FROM face_groups g JOIN media m${ix} ON m.id = g.media_id WHERE g.cluster_id = p.id AND ${VISIBLE})${links})`
    : `SELECT COUNT(*) AS n FROM face_people p WHERE p.hidden = 0 AND EXISTS
    (SELECT 1 FROM face_groups g JOIN media m${ix} ON m.id = g.media_id WHERE g.cluster_id = p.id AND ${VISIBLE})`);
  const { withItemIndex, ITEM_INDEX } = require('../library-index');
  const n = withItemIndex(db, () => db.prepare(sql(` INDEXED BY ${ITEM_INDEX}`)), () => db.prepare(sql(''))).get().n;
  totalCache = { at: t, v, uv, n };
  return n;
}

/* ── One person ────────────────────────────────────────────────────────── */

function requirePerson(id) {
  const row = personRow(id);
  if (!row) throw notFound();
  return row;
}

/** GET /api/faces/people/:id: the list item plus coverGroupId and oftenWith. */
function get(id) {
  const row = requirePerson(id);
  const stats = fullStatsMap();
  const s = stats.get(id) || EMPTY_STATS;
  const others = database.get().prepare(`SELECT g2.cluster_id AS pid, COUNT(DISTINCT g2.media_id) AS shared
    FROM face_groups g1 JOIN media m ON m.id = g1.media_id
    JOIN face_groups g2 ON g2.media_id = g1.media_id AND g2.cluster_id IS NOT NULL AND g2.cluster_id != g1.cluster_id
      AND g2.hidden = 0 AND g2.model = m.faces_model
    JOIN face_people p ON p.id = g2.cluster_id AND p.hidden = 0
    WHERE g1.cluster_id = ? AND g1.hidden = 0 AND m.user_trashed = 0 AND g1.model = m.faces_model
    GROUP BY g2.cluster_id ORDER BY shared DESC, g2.cluster_id LIMIT ${OFTEN_WITH}`).all(id);
  const oftenWith = others.map(o => {
    const r = personRow(o.pid);
    return { ...smallItem(r, stats.get(o.pid)), shared: o.shared };
  });
  // Faces of this person a people pack named by itself ("name sure matches",
  // pack-auto.js): only there when there are some, so nothing else changes.
  const packNamed = row.name != null ? require('./pack-auto').namedInPerson(database.get(), id) : 0;
  return {
    ...item(row, s), coverGroupId: coverGroupId(row, s), oftenWith,
    ...details.detailsOut(row, { born: true, measurements: true }),
    // Any face at all (hidden ones and faces in trashed files too): only a
    // person with none can be removed outright (removeEmpty).
    hasFaces: !!database.get().prepare('SELECT 1 FROM face_groups WHERE cluster_id = ? LIMIT 1').get(id),
    studios: require('../studios').studiosOfPerson(id),
    ...(packNamed > 0 ? { packNamed } : {}),
  };
}

/**
 * GET /api/faces/people/:id/files. Videos by the person's screen time in them
 * (then appearances), then photos and GIFs, each tie broken by media id.
 * Files the person is in without a face (file-links.js, not in the trash)
 * are listed too, once: linked: true on each linked file; one with no
 * visible face of theirs has no groupIds and comes after the faced files of
 * its kind (no screen time).
 */
function files(id, kind = 'all') {
  if (!KINDS.includes(kind)) throw httpError(400, 'BAD_KIND', `kind must be one of ${KINDS.join(', ')}`);
  requirePerson(id);
  const kindClause = kind === 'video' ? "AND m.media_type = 'video'" : kind === 'photo' ? "AND m.media_type != 'video'" : '';
  const rows = database.get().prepare(`SELECT g.id, g.media_id, g.appearances, g.first_time_s, ${SCREEN} AS screen_s, m.media_type
    FROM face_groups g JOIN media m ON m.id = g.media_id
    WHERE g.cluster_id = @id AND ${VISIBLE} ${kindClause} ORDER BY g.media_id, g.id`).all({ id, ...spacing() });
  const by = new Map();
  for (const r of rows) {
    let f = by.get(r.media_id);
    if (!f) { f = { video: r.media_type === 'video', screen: 0, out: { firstTimeS: null, appearances: 0, groupIds: [] } }; by.set(r.media_id, f); }
    f.out.appearances += r.appearances;
    f.out.groupIds.push(r.id);
    f.screen += r.screen_s || 0;
    if (r.first_time_s != null && (f.out.firstTimeS == null || r.first_time_s < f.out.firstTimeS)) f.out.firstTimeS = r.first_time_s;
  }
  for (const r of database.get().prepare(`SELECT mp.media_id, m.media_type FROM media_people mp JOIN media m ON m.id = mp.media_id
    WHERE mp.person_id = ? AND m.user_trashed = 0 ${kindClause}`).iterate(id)) {
    const f = by.get(r.media_id);
    if (f) { f.out.linked = true; continue; }
    by.set(r.media_id, { video: r.media_type === 'video', screen: 0, out: { firstTimeS: null, appearances: 0, groupIds: [], linked: true } });
  }
  const ids = [...by.keys()].sort((a, b) => {
    const A = by.get(a), B = by.get(b);
    if (A.video !== B.video) return A.video ? -1 : 1;
    if (A.video) return (B.screen - A.screen) || (B.out.appearances - A.out.appearances) || (a - b);
    return a - b;
  });
  const out = {};
  for (const mid of ids) out[mid] = by.get(mid).out;
  return { ids, files: out };
}

/** GET /api/faces/people/:id/faces: one face per file, the cover's file first. */
function faces(id, limit = 8) {
  const row = requirePerson(id);
  const s = statsMap().get(id);
  const cover = coverGroupId(row, s);
  const rows = database.get().prepare(`SELECT g.id, g.media_id FROM face_groups g JOIN media m ON m.id = g.media_id
    WHERE g.cluster_id = ? AND ${VISIBLE} ORDER BY COALESCE(g.det_score, 0) DESC, g.id`).all(id);
  const seen = new Set();
  const out = [];
  const coverRow = rows.find(r => r.id === cover);
  for (const r of coverRow ? [coverRow, ...rows] : rows) {
    if (seen.has(r.media_id)) continue;
    seen.add(r.media_id);
    out.push({ groupId: r.id, mediaId: r.media_id, cropUrl: cropUrlOf(r.id) });
    if (out.length >= limit) break;
  }
  return out;
}

/* ── Corrections ───────────────────────────────────────────────────────── */

/**
 * Every face of the person is the user's decision now (a merge): locked,
 * confirmed, nothing left to ask. Except `keep`: faces a people pack named
 * that the user never acted on one by one (pack-auto.js liveBeforeMerge),
 * which stay as they are so Undo can still put them back.
 */
function lockMembers(db, id, keep = null) {
  if (keep && keep.size) {
    db.prepare(`UPDATE face_groups SET person_locked = 1, confirmed = 1, recheck_ask = NULL WHERE cluster_id = ?
      AND id NOT IN (SELECT value FROM json_each(?))`).run(id, JSON.stringify([...keep]));
    return;
  }
  db.prepare('UPDATE face_groups SET person_locked = 1, confirmed = 1, recheck_ask = NULL WHERE cluster_id = ?').run(id);
}

/** Would the Faces grid show this person (any visible face in a file not in the trash)? */
function isVisible(db, id) {
  return !!db.prepare(`SELECT 1 FROM face_groups g JOIN media m ON m.id = g.media_id
    WHERE g.cluster_id = ? AND ${VISIBLE} LIMIT 1`).get(id);
}

/**
 * Move every group of `from` people into `into`, lock them (not the faces a
 * people pack named that are still the pack's: their records follow them),
 * carry rejects and decisions over, and delete the merged people. Inside a
 * transaction.
 */
function mergeInto(db, into, from, { lock = true } = {}) {
  const stamp = nowIso();
  const target = personRow(into);
  // Faces a people pack named and the user never acted on stay the pack's:
  // a merge of whole people is not a decision about each of them (pack-auto.js).
  const present = from.filter(pid => pid !== into && personRow(pid));
  const live = packAuto.liveBeforeMerge(db, into, present);
  const keepJson = JSON.stringify([...live.keep]);
  let name = target.name, key = target.name_key;
  let favorite = target.favorite;
  let kept = target;   // the survivor's detail columns as they build up
  for (const pid of from) {
    const r = personRow(pid);
    if (!r) continue;
    if (name == null && r.name != null) { name = r.name; key = r.name_key; }
    if (r.favorite) favorite = 1;
    // Details: the survivor keeps its own, takes what it lacks, and gains
    // the other's other names (STUDIOS_SPEC section 1).
    const extra = r.name != null && r.name_key !== key ? [r.name] : [];
    const dp = details.mergeDetails(kept, r, { born: true, measurements: true, extraAliases: extra });
    if (Object.keys(dp).length) {
      const cols = Object.keys(dp);
      db.prepare(`UPDATE face_people SET ${cols.map(c => `${c} = ?`).join(', ')} WHERE id = ?`).run(...cols.map(c => dp[c]), into);
      kept = { ...kept, ...dp };
    }
    // Studio memberships move; where both were members the survivor's years stay.
    db.prepare(`INSERT OR IGNORE INTO studio_people (studio_id, person_id, year_start, year_end, created_at)
      SELECT studio_id, ?, year_start, year_end, created_at FROM studio_people WHERE person_id = ?`).run(into, pid);
    db.prepare('DELETE FROM studio_people WHERE person_id = ?').run(pid);
    db.prepare('UPDATE face_groups SET cluster_id = ? WHERE cluster_id = ?').run(into, pid);
    // Files they are in without a face follow; a file both had keeps the
    // survivor's link, and a file the user took the survivor off stays off.
    // The "taken off" marks follow too.
    if (db.prepare(`INSERT OR IGNORE INTO media_people (media_id, person_id, source, created_at)
      SELECT mp.media_id, ?, mp.source, mp.created_at FROM media_people mp WHERE mp.person_id = ?
        AND NOT EXISTS (SELECT 1 FROM media_people_removed r WHERE r.person_id = ? AND r.media_id = mp.media_id)`).run(into, pid, into).changes
      + db.prepare('DELETE FROM media_people WHERE person_id = ?').run(pid).changes
      + db.prepare(`INSERT OR IGNORE INTO media_people_removed (media_id, person_id, removed_at)
        SELECT media_id, ?, removed_at FROM media_people_removed WHERE person_id = ?`).run(into, pid).changes
      + db.prepare('DELETE FROM media_people_removed WHERE person_id = ?').run(pid).changes) store.bumpLinks();
    // Fingerprints from people packs follow the survivor (still tagged with their pack).
    db.prepare('UPDATE face_pack_refs SET person_id = ? WHERE person_id = ?').run(into, pid);
    // A pack's face picture follows only into a survivor with no cover (no
    // visible face, no picture of their own); otherwise it goes.
    packPictures.mergeTx(db, into, pid, (id) => isVisible(db, id));
    db.prepare('INSERT OR IGNORE INTO face_person_rejects (person_id, group_id) SELECT ?, group_id FROM face_person_rejects WHERE person_id = ?').run(into, pid);
    db.prepare('DELETE FROM face_person_rejects WHERE person_id = ?').run(pid);
    for (const d of db.prepare('SELECT a, b, decision, created_at FROM face_pair_decisions WHERE a = ? OR b = ?').all(pid, pid)) {
      const o = d.a === pid ? d.b : d.a;
      if (o !== into && !from.includes(o)) {
        db.prepare('INSERT OR IGNORE INTO face_pair_decisions (a, b, decision, created_at) VALUES (?, ?, ?, ?)')
          .run(Math.min(into, o), Math.max(into, o), d.decision, d.created_at);
      }
    }
    db.prepare('DELETE FROM face_pair_decisions WHERE a = ? OR b = ?').run(pid, pid);
    db.prepare('DELETE FROM face_person_suggestions WHERE a = ? OR b = ?').run(pid, pid);
    db.prepare('DELETE FROM face_people WHERE id = ?').run(pid);
    coverCache.delete(pid);
  }
  // A face the user just put into this person is no longer "not this person"
  // (a face the pack named keeps its rejects: Undo puts it back with them).
  db.prepare(`DELETE FROM face_person_rejects WHERE person_id = ? AND group_id IN (SELECT id FROM face_groups WHERE cluster_id = ?)
    AND group_id NOT IN (SELECT value FROM json_each(?))`).run(into, into, keepJson);
  db.prepare('DELETE FROM face_person_suggestions WHERE a = ? OR b = ?').run(into, into);
  // Faces the join re-check took out of `into` are back: nothing to offer any more.
  db.prepare('UPDATE face_groups SET recheck_from = NULL WHERE cluster_id = ? AND recheck_from = ?').run(into, into);
  packAuto.mergeFollowTx(db, into, present, live, key);
  if (lock) lockMembers(db, into, live.keep);
  db.prepare('UPDATE face_people SET name = ?, name_key = ?, favorite = ?, updated_at = ? WHERE id = ?')
    .run(name, key, favorite, stamp, into);
}

/** POST /api/faces/people/merge { ids, into }. @returns {{person, merged:number[]}} */
function merge(ids, into) {
  const db = database.get();
  const from = ids.filter(id => id !== into);
  for (const id of ids) if (!personRow(id)) throw notFound();
  db.transaction(() => mergeInto(db, into, from))();
  store.bumpPeople();
  coverCache.delete(into);
  return { person: get(into), merged: from };
}

/** A name from a request: text, spaces collapsed; '' or null = no name. Throws BAD_NAME. */
function cleanName(raw) {
  if (raw !== null && raw !== undefined && typeof raw !== 'string') throw httpError(400, 'BAD_NAME', 'name must be text');
  const name = raw == null ? '' : raw.replace(/\s+/g, ' ').trim();
  if (name.length > MAX_NAME) throw httpError(400, 'BAD_NAME', `names are ${MAX_NAME} characters at most`);
  return name || null;
}

/**
 * Other people holding this name. Same rule as the grid: a person with no
 * visible face in a file outside the trash (an empty kept name, trashed files
 * only, hidden faces only) is not shown, so its name is taken over without
 * asking: it merges into the new holder (faces, favorite, rejects and answers
 * come along). A visible person (also one the user hid) asks first.
 * @returns {{ shown: object|null, absorb: number[] }}
 */
function nameHolders(db, name, exceptId) {
  const others = db.prepare('SELECT * FROM face_people WHERE name_key = ? AND id != ? ORDER BY id').all(nameKey(name), exceptId);
  const shown = others.find(o => isVisible(db, o.id)) || null;
  return { shown, absorb: others.filter(o => o !== shown).map(o => o.id) };
}

const nameTaken = (shown) => httpError(409, 'NAME_TAKEN', 'That name is already in Faces.', { otherId: shown.id, other: item(shown) });

/**
 * POST /api/faces/people/:id { name?, favorite?, hidden?, coverGroupId?, mergeIfTaken?,
 *   aliases?, urls?, description?, notes?, yearStart?, yearEnd?, born? }
 * A name another non-empty person has -> 409 NAME_TAKEN unless mergeIfTaken
 * (then this person merges into that one). A name only an EMPTY person holds
 * (kept after its files were deleted) is simply taken over.
 * @returns {{ person, mergedInto: number|null }}
 */
function update(id, body = {}) {
  const db = database.get();
  const current = requirePerson(id);
  const patch = {};
  if (body.name !== undefined) patch.name = cleanName(body.name);
  // Other names, links, description, notes, years active, born (STUDIOS_SPEC section 2).
  Object.assign(patch, details.readDetails(body, current, { born: true, measurements: true }));
  for (const k of ['favorite', 'hidden']) {
    if (body[k] !== undefined) {
      if (typeof body[k] !== 'boolean') throw httpError(400, 'BAD_REQUEST', `${k} must be true or false`);
      patch[k] = body[k] ? 1 : 0;
    }
  }
  if (body.coverGroupId !== undefined) {
    const g = body.coverGroupId;
    if (g !== null) {
      if (!Number.isInteger(g) || g <= 0) throw httpError(400, 'BAD_COVER', 'coverGroupId must be a face of this person');
      const ok = db.prepare(`SELECT 1 FROM face_groups g JOIN media m ON m.id = g.media_id
        WHERE g.id = ? AND g.cluster_id = ? AND ${VISIBLE}`).get(g, id);
      if (!ok) throw httpError(400, 'BAD_COVER', 'coverGroupId must be a face of this person');
    }
    patch.cover_group_id = g;
  }
  if (body.mergeIfTaken !== undefined && typeof body.mergeIfTaken !== 'boolean') {
    throw httpError(400, 'BAD_REQUEST', 'mergeIfTaken must be true or false');
  }

  let mergedInto = null;
  let absorb = [];   // people holding this name that the grid does not show
  if (patch.name != null) {
    const holders = nameHolders(db, patch.name, id);
    absorb = holders.absorb;
    if (holders.shown) {
      if (body.mergeIfTaken === true) mergedInto = holders.shown.id;
      else throw nameTaken(holders.shown);
    }
  }

  const stamp = nowIso();
  db.transaction(() => {
    const cols = Object.keys(patch);
    if (cols.length) {
      const sets = cols.map(c => `${c} = ?`);
      const vals = cols.map(c => patch[c]);
      if (patch.name !== undefined) { sets.push('name_key = ?'); vals.push(patch.name == null ? null : nameKey(patch.name)); }
      db.prepare(`UPDATE face_people SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`).run(...vals, stamp, id);
    }
    // People only the name tied to (not shown in the grid) come along, but
    // naming is not a decision about each face: nothing is locked by it
    // (FACES_REVIEW_SPEC round 4; 3.7 locked every face here).
    if (absorb.length) mergeInto(db, id, absorb, { lock: false });
    // A chosen cover is a face the user picked as this person.
    if (patch.cover_group_id != null) {
      db.prepare('UPDATE face_groups SET person_locked = 1, confirmed = 1, recheck_ask = NULL WHERE id = ? AND cluster_id = ?').run(patch.cover_group_id, id);
    }
    // Hidden people are never part of a "Same person?" question.
    if (patch.hidden === 1) db.prepare('DELETE FROM face_person_suggestions WHERE a = ? OR b = ?').run(id, id);
    if (mergedInto != null) {
      // The surviving person keeps its own name; this one's other edits
      // (favorite) carry over through mergeInto.
      db.prepare('UPDATE face_people SET name = NULL, name_key = NULL WHERE id = ?').run(id);
      mergeInto(db, mergedInto, [id]);
    }
  })();
  // Faces only change person when names were merged; otherwise the sorting
  // job's centroids stay valid.
  store.bumpPeople({ membership: absorb.length > 0 || mergedInto != null });
  coverCache.delete(id);
  const final = mergedInto ?? id;
  return { person: get(final), mergedInto };
}

/**
 * POST /api/faces/names/:id/remove: delete a person who has no face at all
 * (a name kept with no faces, one a people pack brought in, one an import
 * put in files without a face). Refused with 409 HAS_FACES when any face is
 * theirs, hidden ones and faces in trashed files included: those go through
 * Faces as usual. Their other names, links, studio memberships, pack
 * fingerprints and picture go with them, and they are taken off the files
 * they were in without a face (media_people and its "taken off" marks go by
 * the triggers on face_people); the files stay.
 * @returns {{ removed: number, files: number }} files: how many files they were taken off
 */
function removeEmpty(id) {
  const db = database.get();
  requirePerson(id);
  let files = 0;
  db.transaction(() => {
    if (db.prepare('SELECT 1 FROM face_groups WHERE cluster_id = ? LIMIT 1').get(id)) {
      throw httpError(409, 'HAS_FACES', 'This person has faces in Faces, so the name cannot be removed here.');
    }
    files = db.prepare('SELECT COUNT(*) AS n FROM media_people WHERE person_id = ?').get(id).n;
    db.prepare('DELETE FROM face_person_rejects WHERE person_id = ?').run(id);
    db.prepare('DELETE FROM face_pair_decisions WHERE a = ? OR b = ?').run(id, id);
    db.prepare('DELETE FROM face_person_suggestions WHERE a = ? OR b = ?').run(id, id);
    db.prepare('DELETE FROM studio_people WHERE person_id = ?').run(id);
    db.prepare('DELETE FROM face_pack_refs WHERE person_id = ?').run(id);
    packPictures.deleteForPeopleTx(db, [id]);   // a pack's face picture goes with the name (bytes after the commit)
    db.prepare('DELETE FROM face_people WHERE id = ?').run(id);
  })();
  coverCache.delete(id);
  store.bumpPeople();
  if (files) store.bumpLinks();
  return { removed: id, files };
}

/**
 * "Not this person", step 1: the groups of person `id` in a file.
 * @returns {number[]} group ids (404 when the person is not in that file)
 */
function notInGroups(id, mediaId) {
  requirePerson(id);
  const ids = database.get().prepare('SELECT id FROM face_groups WHERE cluster_id = ? AND media_id = ? ORDER BY id')
    .all(id, mediaId).map(r => r.id);
  if (!ids.length) throw httpError(404, 'NOT_FOUND', 'this person is not in that file');
  return ids;
}

/**
 * "Not this person", step 2, inside the sorting job's transaction (which then
 * sorts the faces again with this person excluded): the faces leave the
 * person, unlocked, and a reject keeps them (and a re-check of them) out of
 * it for good.
 */
function detachForNotIn(db, id, groupIds) {
  const stamp = nowIso();
  for (const gid of groupIds) {
    // Out of the person, with nothing left of its place there (the Undo has a snapshot).
    db.prepare('UPDATE face_groups SET cluster_id = NULL, person_locked = 0, confirmed = 0, recheck_ask = NULL, recheck_from = NULL WHERE id = ? AND cluster_id = ?').run(gid, id);
    db.prepare('INSERT OR IGNORE INTO face_person_rejects (person_id, group_id) VALUES (?, ?)').run(id, gid);
  }
  db.prepare('UPDATE face_people SET updated_at = ? WHERE id = ?').run(stamp, id);
  db.prepare('DELETE FROM face_person_suggestions WHERE a = ? OR b = ?').run(id, id);
  coverCache.delete(id);
}

/**
 * What "Not this person" is about to change, for an exact Undo: per face its
 * person, lock, confirmation, re-check marks and whether person `id` already
 * had a "not this person" reject for it.
 */
function snapshotGroups(id, groupIds) {
  const db = database.get();
  const row = db.prepare('SELECT id, cluster_id, person_locked, confirmed, recheck_ask, recheck_from FROM face_groups WHERE id = ?');
  const rej = db.prepare('SELECT 1 FROM face_person_rejects WHERE person_id = ? AND group_id = ?');
  return groupIds.map(g => row.get(g)).filter(Boolean).map(r => ({ ...r, hadReject: !!rej.get(id, r.id) }));
}

/**
 * The exact Undo of "Not this person" (POST /people/:id/restore { undo }):
 * every face goes back to the person, lock, confirmation and re-check marks
 * it had, and the reject the removal recorded goes again. A face that
 * changed since the removal left it (s.after: in another person now, locked,
 * confirmed or asked about) is left as it is and counted in `changed`.
 * People the faces were sorted into meanwhile are pruned when that emptied them.
 * @returns {{ person, from: number[], restored: number, changed: number }}
 */
function restoreExact(id, snap) {
  const db = database.get();
  requirePerson(id);
  const cur = db.prepare('SELECT cluster_id, person_locked, confirmed, recheck_ask FROM face_groups WHERE id = ?');
  const set = db.prepare('UPDATE face_groups SET cluster_id = ?, person_locked = ?, confirmed = ?, recheck_ask = ?, recheck_from = ?, sort_held = 0 WHERE id = ?');
  const unrej = db.prepare('DELETE FROM face_person_rejects WHERE person_id = ? AND group_id = ?');
  const out = db.transaction(() => {
    const from = new Set();
    let restored = 0, changed = 0;
    for (const s of snap) {
      const c = cur.get(s.id);
      if (!c) { changed++; continue; }   // gone meanwhile (file deleted, re-checked)
      // Not as the removal left it any more: someone (or something) decided since.
      const after = s.after || {};
      if (c.cluster_id !== (after.cluster_id ?? null) || c.person_locked || c.confirmed || c.recheck_ask != null) { changed++; continue; }
      if (c.cluster_id != null && c.cluster_id !== s.cluster_id) from.add(c.cluster_id);
      set.run(s.cluster_id, s.person_locked, s.confirmed, s.recheck_ask, s.recheck_from, s.id);
      if (!s.hadReject) unrej.run(id, s.id);
      restored++;
    }
    db.prepare('UPDATE face_people SET updated_at = ? WHERE id = ?').run(nowIso(), id);
    store.pruneEmptyPeople(db, [...from]);
    return { from: [...from], restored, changed };
  })();
  store.bumpPeople();
  coverCache.delete(id);
  for (const f of out.from) coverCache.delete(f);
  return { person: get(id), ...out };
}

/**
 * POST /api/faces/people/:id/restore { groupIds }: put these faces (back)
 * into this person, locked, and drop their "not this person" rejects for it.
 * The exact undo of not-in; a person the faces leave is pruned if that left
 * it with no visible face and no name or favorite.
 * @returns {{ person, from: number[] }}
 */
function restore(id, groupIds) {
  const db = database.get();
  requirePerson(id);
  const rows = groupIds.map(g => db.prepare('SELECT id, cluster_id FROM face_groups WHERE id = ?').get(g));
  if (rows.some(r => !r)) throw httpError(404, 'NOT_FOUND', 'face not found');
  const from = [...new Set(rows.map(r => r.cluster_id).filter(c => c != null && c !== id))];
  db.transaction(() => {
    for (const r of rows) {
      // Locked as before 3.8, never confirmed: the exact Undo is restore { undo }.
      db.prepare('UPDATE face_groups SET cluster_id = ?, person_locked = 1, confirmed = 0, recheck_ask = NULL, recheck_from = NULL WHERE id = ?').run(id, r.id);
      db.prepare('DELETE FROM face_person_rejects WHERE person_id = ? AND group_id = ?').run(id, r.id);
    }
    db.prepare('UPDATE face_people SET updated_at = ? WHERE id = ?').run(nowIso(), id);
    store.pruneEmptyPeople(db, from);
  })();
  store.bumpPeople();
  coverCache.delete(id);
  for (const f of from) coverCache.delete(f);
  return { person: get(id), from };
}

/* ── Adding faces (FACES_FEEDBACK_SPEC E2, E3) ─────────────────────────── */

/**
 * Move these face groups into person `id`, inside the caller's transaction.
 * Moved faces are locked and lose their "not this person" reject for `id`.
 * Faces already in the person are listed in `already` (and locked).
 * Skipped: 'gone' (no such face), 'hidden' (hidden or not a face),
 * 'hidden-person' (in a person the user hid; refuseHidden, the review), 'other-named' (in another
 * named person, unless takeFromNamed).
 * @returns {{ moved: number[], already: number[], skipped: {groupId, reason}[], from: number[], locked: number }}
 */
function addGroupsTx(db, id, groupIds, { takeFromNamed = false, refuseHidden = false } = {}) {
  const read = db.prepare(`SELECT g.id, g.cluster_id, g.hidden, g.person_locked, g.confirmed, p.name AS pname, p.hidden AS phidden
    FROM face_groups g LEFT JOIN face_people p ON p.id = g.cluster_id WHERE g.id = ?`);
  const move = db.prepare('UPDATE face_groups SET cluster_id = ?, person_locked = 1, confirmed = 1, recheck_ask = NULL, recheck_from = NULL WHERE id = ?');
  const unreject = db.prepare('DELETE FROM face_person_rejects WHERE person_id = ? AND group_id = ?');
  const moved = [], already = [], skipped = [], from = new Set();
  let locked = 0;
  for (const gid of groupIds) {
    const r = read.get(gid);
    if (!r) { skipped.push({ groupId: gid, reason: 'gone' }); continue; }
    if (r.hidden) { skipped.push({ groupId: gid, reason: 'hidden' }); continue; }
    if (r.cluster_id === id) {
      already.push(gid);
      if (!r.person_locked || !r.confirmed) { db.prepare('UPDATE face_groups SET person_locked = 1, confirmed = 1, recheck_ask = NULL WHERE id = ?').run(gid); locked++; }
      continue;
    }
    // A hidden person's faces are never taken by an add (unhide the person first).
    if (refuseHidden && r.cluster_id != null && r.cluster_id !== id && r.phidden) { skipped.push({ groupId: gid, reason: 'hidden-person' }); continue; }
    if (r.cluster_id != null && r.cluster_id !== id && r.pname != null && !takeFromNamed) {
      skipped.push({ groupId: gid, reason: 'other-named' });
      continue;
    }
    move.run(id, gid);
    unreject.run(id, gid);
    if (r.cluster_id != null) from.add(r.cluster_id);
    moved.push(gid);
  }
  if (moved.length) db.prepare('UPDATE face_people SET updated_at = ? WHERE id = ?').run(nowIso(), id);
  return { moved, already, skipped, from: [...from], locked };
}

function afterAdd(id, from, { membership = true } = {}) {
  store.bumpPeople({ membership });
  coverCache.delete(id);
  for (const f of from) coverCache.delete(f);
}

/**
 * POST /api/faces/people/:id/add { groupIds, takeFromNamed? }. People the
 * faces left are pruned as usual (unless named or favorite).
 * @returns {{ person, moved, skipped, from }}
 */
function add(id, groupIds, opts = {}) {
  const db = database.get();
  requirePerson(id);
  const out = db.transaction(() => {
    const r = addGroupsTx(db, id, groupIds, opts);
    store.pruneEmptyPeople(db, r.from);
    return r;
  })();
  // Nothing moved: no counter moves (a lock alone changes no stats or centroid).
  if (out.moved.length) afterAdd(id, out.from);
  else if (out.locked) store.bumpPeople({ membership: false });
  const { locked, ...rest } = out;
  return { person: get(id), ...rest };
}

/**
 * POST /api/faces/people { name?, groupIds, mergeIfTaken?, takeFromNamed? }:
 * a new person made of these faces. A name another shown person has is
 * NAME_TAKEN (409) unless mergeIfTaken, which adds the faces to that person
 * instead; a name only hidden-from-the-grid people hold is taken over. When
 * none of the faces can be moved nothing is created (409 NO_FACES).
 * @returns {{ person, moved, skipped, from, mergedInto: number|null }}
 */
function create({ name, groupIds, mergeIfTaken = false, takeFromNamed = false }) {
  const db = database.get();
  const clean = cleanName(name);
  let absorb = [];
  if (clean != null) {
    const holders = nameHolders(db, clean, 0);
    if (holders.shown) {
      if (!mergeIfTaken) throw nameTaken(holders.shown);
      return { ...add(holders.shown.id, groupIds, { takeFromNamed }), mergedInto: holders.shown.id };
    }
    absorb = holders.absorb;
  }
  const stamp = nowIso();
  const out = db.transaction(() => {
    const pid = Number(db.prepare('INSERT INTO face_people (name, name_key, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run(clean, clean == null ? null : nameKey(clean), stamp, stamp).lastInsertRowid);
    const r = addGroupsTx(db, pid, groupIds, { takeFromNamed });
    if (!r.moved.length) throw httpError(409, 'NO_FACES', 'None of those faces can be added.', { skipped: r.skipped });
    if (absorb.length) mergeInto(db, pid, absorb, { lock: false });
    store.pruneEmptyPeople(db, r.from);
    return { pid, ...r };
  })();
  afterAdd(out.pid, out.from);
  return { person: get(out.pid), moved: out.moved, already: [], skipped: out.skipped, from: out.from, mergedInto: null };
}

/* ── Reviewing faces one by one (FACES_REVIEW_SPEC F2 to F4) ───────────── */

/**
 * "No, not this person" for single faces, inside the caller's transaction: a
 * reject row (person `id`, face) keeps the face out of the person for good
 * (the sorter never joins it, "Might also be" and "Same person?" never pair
 * its person with this one). Faces already in `id` are skipped ('in-person':
 * taking a face out is "Not this person" on the person page).
 * @returns {{ rejected: number[], skipped: {groupId, reason}[] }}
 */
function rejectGroupsTx(db, id, groupIds) {
  const read = db.prepare('SELECT id, cluster_id FROM face_groups WHERE id = ?');
  const ins = db.prepare('INSERT OR IGNORE INTO face_person_rejects (person_id, group_id) VALUES (?, ?)');
  const unpair = db.prepare('DELETE FROM face_person_suggestions WHERE a = ? AND b = ?');
  const rejected = [], skipped = [];
  for (const gid of groupIds) {
    const r = read.get(gid);
    if (!r) { skipped.push({ groupId: gid, reason: 'gone' }); continue; }
    if (r.cluster_id === id) { skipped.push({ groupId: gid, reason: 'in-person' }); continue; }
    ins.run(id, gid);
    if (r.cluster_id != null) unpair.run(Math.min(id, r.cluster_id), Math.max(id, r.cluster_id));
    rejected.push(gid);
  }
  return { rejected, skipped };
}

/**
 * POST /api/faces/people/:id/review-faces { add, reject }: the answers of the
 * "Is this X?" review, in one go. add = Yes (moved in and locked, never taken
 * from another named person), reject = No (rejectGroupsTx). A face in both
 * lists is refused by the caller.
 * @returns {{ person, moved, already, skipped, rejected, from }}
 */
function reviewFaces(id, add, reject) {
  const db = database.get();
  requirePerson(id);
  const out = db.transaction(() => {
    const a = add.length ? addGroupsTx(db, id, add, { refuseHidden: true }) : { moved: [], already: [], skipped: [], from: [], locked: 0 };
    const r = reject.length ? rejectGroupsTx(db, id, reject) : { rejected: [], skipped: [] };
    store.pruneEmptyPeople(db, a.from);
    return { ...a, rejected: r.rejected, skipped: [...a.skipped, ...r.skipped] };
  })();
  if (out.moved.length) afterAdd(id, out.from);
  else if (out.locked || out.rejected.length) store.bumpPeople({ membership: false });
  const { locked, ...rest } = out;
  return { person: get(id), ...rest };
}

/**
 * POST /api/faces/people/:id/move { from, groupIds, keep }: Compare's answers.
 * groupIds (faces now in person `from`) move into `id` as the user's decision:
 * locked, and `from` keeps a "not this person" reject for each so they never
 * drift back. keep = faces that stay in `from`: `id` gets the reject instead,
 * so Compare does not ask about them again. Faces no longer in `from` are
 * skipped ('moved-on'). `from` is pruned if that emptied it (unless named or
 * a favorite).
 * @returns {{ person, moved, kept, skipped, fromPerson: object|null }}
 */
function moveGroups(id, from, groupIds, keep = []) {
  const db = database.get();
  requirePerson(id);
  requirePerson(from);
  if (id === from) throw httpError(400, 'BAD_IDS', 'from must be another person');
  const fromHidden = !!personRow(from).hidden;
  const read = db.prepare('SELECT id, cluster_id, hidden FROM face_groups WHERE id = ?');
  const move = db.prepare('UPDATE face_groups SET cluster_id = ?, person_locked = 1, confirmed = 1, recheck_ask = NULL, recheck_from = NULL WHERE id = ? AND cluster_id = ?');
  const rej = db.prepare('INSERT OR IGNORE INTO face_person_rejects (person_id, group_id) VALUES (?, ?)');
  const unrej = db.prepare('DELETE FROM face_person_rejects WHERE person_id = ? AND group_id = ?');
  const out = db.transaction(() => {
    const moved = [], kept = [], skipped = [];
    for (const gid of groupIds) {
      const r = read.get(gid);
      if (!r) { skipped.push({ groupId: gid, reason: 'gone' }); continue; }
      if (r.hidden) { skipped.push({ groupId: gid, reason: 'hidden' }); continue; }
      if (fromHidden) { skipped.push({ groupId: gid, reason: 'hidden-person' }); continue; }
      if (r.cluster_id !== from || !move.run(id, gid, from).changes) { skipped.push({ groupId: gid, reason: 'moved-on' }); continue; }
      rej.run(from, gid);
      unrej.run(id, gid);
      moved.push(gid);
    }
    for (const gid of keep) {
      const r = read.get(gid);
      if (!r) { skipped.push({ groupId: gid, reason: 'gone' }); continue; }
      // Only faces that are in `from` now: anything else was not part of this question.
      if (r.cluster_id !== from) { skipped.push({ groupId: gid, reason: 'moved-on' }); continue; }
      rej.run(id, gid);
      kept.push(gid);
    }
    const stamp = nowIso();
    if (moved.length) db.prepare('UPDATE face_people SET updated_at = ? WHERE id IN (?, ?)').run(stamp, id, from);
    db.prepare('DELETE FROM face_person_suggestions WHERE a = ? AND b = ?').run(Math.min(id, from), Math.max(id, from));
    const pruned = store.pruneEmptyPeople(db, [from]);
    return { moved, kept, skipped, pruned };
  })();
  if (out.moved.length) afterAdd(id, [from]);
  else if (out.kept.length) store.bumpPeople({ membership: false });
  return { person: get(id), moved: out.moved, kept: out.kept, skipped: out.skipped, fromPerson: out.pruned ? null : get(from) };
}

/* ── "Check N faces in X" (round 4) ─────────────────────────────────── */

/** The faces of person `id` the re-check asks about: group ids, oldest first. */
function toCheckIds(id) {
  requirePerson(id);
  return database.get().prepare(`SELECT g.id FROM face_groups g JOIN media m ON m.id = g.media_id
    WHERE g.recheck_ask = ? AND g.cluster_id = ? AND ${VISIBLE} ORDER BY g.id`).all(id, id).map(r => r.id);
}

/**
 * POST /api/faces/people/:id/to-check { keep, remove }. keep = Yes, it is
 * them: the face stays, now confirmed, and is never asked about again.
 * remove = No: the face leaves into a new unnamed person of its own, with a
 * "not this person" reject so it never comes back by itself. Faces no
 * longer asked about here are skipped ('moved-on').
 * @returns {{ person, kept, removed: [{ groupId, personId }], skipped }}
 */
function answerToCheck(id, keep, remove) {
  const db = database.get();
  requirePerson(id);
  const read = db.prepare('SELECT id FROM face_groups WHERE id = ? AND cluster_id = ? AND recheck_ask = ?');
  const ok = db.prepare('UPDATE face_groups SET person_locked = 1, confirmed = 1, recheck_ask = NULL WHERE id = ?');
  const insP = db.prepare('INSERT INTO face_people (created_at, updated_at) VALUES (?, ?)');
  const out = db.prepare('UPDATE face_groups SET cluster_id = ?, person_locked = 0, confirmed = 0, recheck_ask = NULL, recheck_from = NULL WHERE id = ?');
  const rej = db.prepare('INSERT OR IGNORE INTO face_person_rejects (person_id, group_id) VALUES (?, ?)');
  const r = db.transaction(() => {
    const kept = [], removed = [], skipped = [];
    const stamp = nowIso();
    for (const g of keep) {
      if (!read.get(g, id, id)) { skipped.push({ groupId: g, reason: 'moved-on' }); continue; }
      ok.run(g);
      kept.push(g);
    }
    for (const g of remove) {
      if (!read.get(g, id, id)) { skipped.push({ groupId: g, reason: 'moved-on' }); continue; }
      const pid = Number(insP.run(stamp, stamp).lastInsertRowid);
      out.run(pid, g);
      rej.run(id, g);
      removed.push({ groupId: g, personId: pid });
    }
    if (removed.length) {
      db.prepare('UPDATE face_people SET updated_at = ? WHERE id = ?').run(stamp, id);
      db.prepare('DELETE FROM face_person_suggestions WHERE a = ? OR b = ?').run(id, id);
    }
    return { kept, removed, skipped };
  })();
  if (r.removed.length) { store.bumpPeople(); coverCache.delete(id); }
  else if (r.kept.length) store.bumpPeople({ membership: false });
  return { person: get(id), ...r };
}

/* ── "Might also be" answers (FACES_FEEDBACK_SPEC E4) ──────────────────── */

/**
 * POST /api/faces/people/:id/candidates { accept, reject }: accepted people
 * merge into this one (faces locked); rejected ones get a 'different'
 * decision. Never merged from here: named people ('named'), hidden people
 * ('hidden') and people with a 'different' answer for this one
 * ('different'); people gone meanwhile are skipped ('gone'). unreject takes a
 * 'different' answer back (the Undo of a rejection), so the person can be
 * suggested again.
 * @returns {{ person, merged: number[], rejected: number[], unrejected: number[], skipped: {personId, reason}[] }}
 */
function answerCandidates(id, accept, reject, unreject = []) {
  const db = database.get();
  requirePerson(id);
  const skipped = [];
  const usable = (pid, forMerge) => {
    const r = personRow(pid);
    if (!r) { skipped.push({ personId: pid, reason: 'gone' }); return false; }
    if (!forMerge) return true;
    if (r.name != null) { skipped.push({ personId: pid, reason: 'named' }); return false; }
    if (r.hidden) { skipped.push({ personId: pid, reason: 'hidden' }); return false; }
    if (db.prepare("SELECT 1 FROM face_pair_decisions WHERE a = ? AND b = ? AND decision = 'different'").get(Math.min(id, pid), Math.max(id, pid))) {
      skipped.push({ personId: pid, reason: 'different' });
      return false;
    }
    return true;
  };
  const merged = accept.filter(pid => usable(pid, true));
  const rejected = reject.filter(pid => usable(pid, false));
  const unrejected = [];
  const stamp = nowIso();
  db.transaction(() => {
    for (const pid of unreject) {
      const n = db.prepare("DELETE FROM face_pair_decisions WHERE a = ? AND b = ? AND decision = 'different'")
        .run(Math.min(id, pid), Math.max(id, pid)).changes;
      if (n) unrejected.push(pid);
    }
    if (merged.length) mergeInto(db, id, merged);
    for (const pid of rejected) {
      const lo = Math.min(id, pid), hi = Math.max(id, pid);
      db.prepare(`INSERT INTO face_pair_decisions (a, b, decision, created_at) VALUES (?, ?, 'different', ?)
        ON CONFLICT(a, b) DO UPDATE SET decision = excluded.decision`).run(lo, hi, stamp);
      db.prepare('DELETE FROM face_person_suggestions WHERE a = ? AND b = ?').run(lo, hi);
    }
  })();
  if (merged.length || rejected.length || unrejected.length) store.bumpPeople({ membership: merged.length > 0 });
  coverCache.delete(id);
  return { person: get(id), merged, rejected, unrejected, skipped };
}

/* ── Review ("Same person?") ───────────────────────────────────────────── */

function sampleMedia(id, n = 3) {
  return database.get().prepare(`SELECT g.media_id AS m, MAX(COALESCE(g.det_score, 0)) AS d
    FROM face_groups g JOIN media m ON m.id = g.media_id
    WHERE g.cluster_id = ? AND ${VISIBLE} GROUP BY g.media_id ORDER BY d DESC, g.media_id LIMIT ?`).all(id, n).map(r => r.m);
}

/** Valid suggestion rows: both people exist, have faces, are not hidden, no decision. Named-vs-unnamed first. */
function validPairs() {
  const stats = statsMap();
  const rows = database.get().prepare(`SELECT s.a, s.b, s.score, pa.name AS an, pb.name AS bn
    FROM face_person_suggestions s
    JOIN face_people pa ON pa.id = s.a AND pa.hidden = 0
    JOIN face_people pb ON pb.id = s.b AND pb.hidden = 0
    WHERE NOT EXISTS (SELECT 1 FROM face_pair_decisions d WHERE d.a = s.a AND d.b = s.b)`).all();
  // A named person known only from a people pack's fingerprints has no face
  // yet; the question is how they get one (lib/faces/pack-refs.js). Only refs
  // that take part count (set_aside IS NULL, as pack-refs.holders): pending
  // and set-aside refs are never compared, so a pair they seem to back is
  // stale and the sorting job drops it on its next score.
  const fromPack = rows.some(r => !stats.has(r.a) || !stats.has(r.b))
    ? new Set(database.get().prepare('SELECT DISTINCT person_id AS p FROM face_pack_refs WHERE set_aside IS NULL').all().map(r => r.p)) : null;
  const shown = (id, name) => stats.has(id) || (name != null && fromPack && fromPack.has(id));
  const out = rows.filter(r => shown(r.a, r.an) && shown(r.b, r.bn) && !(r.an != null && r.bn != null));
  const mixed = (r) => ((r.an != null) !== (r.bn != null) ? 1 : 0);
  out.sort((x, y) => (mixed(y) - mixed(x)) || (y.score - x.score) || (x.a - y.a) || (x.b - y.b));
  return out;
}

/** GET /api/faces/review */
function review(limit = 20) {
  const pairs = validPairs();
  return {
    total: pairs.length,
    pairs: pairs.slice(0, limit).map(p => ({
      a: item(personRow(p.a)), b: item(personRow(p.b)),
      sample: { a: sampleMedia(p.a), b: sampleMedia(p.b) },
    })),
  };
}

/**
 * POST /api/faces/review { a, b, answer }. 'same' merges into the named one,
 * else the one with more files (ties: the older person). 'different' is
 * remembered forever.
 * @returns {{ ok: true, person: object|null, merged: number[] }}
 */
function answer(a, b, ans) {
  if (a === b) throw httpError(400, 'BAD_REQUEST', 'a and b must be two different people');
  const ra = requirePerson(a), rb = requirePerson(b);
  const db = database.get();
  const lo = Math.min(a, b), hi = Math.max(a, b);
  if (ans === 'different') {
    db.transaction(() => {
      db.prepare(`INSERT INTO face_pair_decisions (a, b, decision, created_at) VALUES (?, ?, 'different', ?)
        ON CONFLICT(a, b) DO UPDATE SET decision = excluded.decision`).run(lo, hi, nowIso());
      db.prepare('DELETE FROM face_person_suggestions WHERE a = ? AND b = ?').run(lo, hi);
    })();
    store.bumpPeople({ membership: false });
    return { ok: true, person: null, merged: [] };
  }
  const stats = fullStatsMap();
  const files = (id) => (stats.get(id) || EMPTY_STATS).files;
  let into;
  if ((ra.name != null) !== (rb.name != null)) into = ra.name != null ? a : b;
  else into = files(a) !== files(b) ? (files(a) > files(b) ? a : b) : lo;
  const { person, merged } = merge([a, b], into);
  return { ok: true, person, merged };
}

module.exports = {
  FILTERS, SORTS, KINDS, httpError,
  list, total, get, files, faces, update, merge, removeEmpty, notInGroups, detachForNotIn, restore, review, answer, requirePerson,
  add, create, answerCandidates, cleanName, reviewFaces, moveGroups, toCheckIds, answerToCheck, snapshotGroups, restoreExact,
  statsMap, fullStatsMap, personStats, statsMapSliced, personRanges, _tuning, coverGroupId, cropUrlOf, pictureUrlOf, resetCaches, personRow, setSpacingSource, VISIBLE, EMPTY_STATS,
};
