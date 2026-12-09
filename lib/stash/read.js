/**
 * Read what an import needs from a Stash database, in grouped queries (one
 * pass per table; per-scene subqueries took 91 s on 100,000 scenes, grouped
 * reads take under a second) with a tick between rows so the server never
 * waits on a long stretch. Optional tables and columns are probed, so Stash
 * schema 67 (Stash 0.27.0) and anything newer read the same way.
 *
 * The result ("stash") holds plain objects:
 *   items     Map key -> item; key 'scene:<id>' or 'image:<id>'
 *             { kind, id, key, title, details, date, datePrecision, code,
 *               director, photographer, rating, studioId, resume, plays,
 *               lastPlay, oCount, lastO, urls[], tagIds[], performerIds[],
 *               markers[{ title, seconds, end, tagId }], custom[{ field, value }],
 *               fileIds[] (primary first) }
 *   files     Map id -> { id, dir, basename, size, oshash, path }
 *   tags      Map id -> { id, name, sortName }
 *   studios   Map id -> { id, name, parentId, details, favorite, imageBlob, aliases[], urls[] }
 *   groups    [{ id, name, scenes: [{ sceneId, index }] }] (Stash order)
 *   filters   [{ id, name, mode, findFilter, objectFilter, legacy }]
 *   performers Map id -> every performers column as read, plus
 *             { aliasList[], urlList[], customFields[{ field, value }], imageBlob }
 *   counts    { scenes, images }
 */

'use strict';

/* ── Limits ───────────────────────────────────────────────────────────────
 * The file may be someone else's: no value, list or table may be as big as
 * it likes. Text is cut inside SQLite (a 1 GB value never reaches memory
 * here, and nothing that size reaches the user's notes); lists per scene and
 * counts are capped; a library larger than any real Stash is refused in
 * plain words before it is read. Real libraries are far inside all of these.
 */
const LIMITS = {
  long: 100000,        // characters: details, descriptions, custom field values, saved filter JSON
  short: 2000,         // characters: names, titles, aliases, links, dates, codes
  path: 32767,         // characters: a folder path or file name (the longest Windows path)
  perItem: 5000,       // tags, people, markers, links, custom fields of one scene or image; aliases, links of one studio or person
  groupScenes: 100000, // scenes in one group
  filters: 1000,       // saved filters (each one is listed on the Look, fitting or not)
  items: 2000000,      // scenes + images
  rows: 30000000,      // rows read into memory, every table together
  count: 1000000,      // a play / O count or a view count
  seconds: 10000000,   // a resume point or marker time (about 115 days)
};

function tooBig() {
  return Object.assign(new Error('This Stash library is bigger than Vault can import.'), { code: 'STASH_TOO_BIG' });
}

/** A plain table (not a view or virtual table: see source.js hasTable). */
function hasTable(db, name) {
  return !!db.prepare("SELECT 1 FROM pragma_table_list(?) WHERE schema = 'main' AND type = 'table'").get(name);
}

function columns(db, table) {
  if (!hasTable(db, table)) return new Set();
  return new Set(db.prepare(`PRAGMA table_info("${table.replace(/"/g, '""')}")`).all().map((c) => c.name));
}

const q = (c) => `"${String(c).replace(/"/g, '""')}"`;
/** A column (or expression) cut to `max` characters inside SQLite when it is text or a blob; other types as they are. */
function cap(expr, max, as) {
  return `CASE WHEN typeof(${expr}) IN ('text', 'blob') AND length(${expr}) > ${max} THEN substr(${expr}, 1, ${max}) ELSE ${expr} END AS ${q(as)}`;
}
const LONG_COLS = new Set(['details', 'description', 'value', 'find_filter', 'object_filter', 'filter']);
/** A select list for these columns: text ones cut (long or short), ids and numbers as they are. */
function capList(cols) {
  return cols.map((c) => cap(q(c), LONG_COLS.has(c) ? LIMITS.long : LIMITS.short, c)).join(', ');
}

/** A count from Stash: a whole number 0..LIMITS.count. */
function count(v) {
  const n = Number(v);
  if (v == null || v === '' || !Number.isFinite(n) || n <= 0) return 0;
  return Math.min(LIMITS.count, Math.floor(n));
}
/** Seconds from Stash: 0..LIMITS.seconds. */
function seconds(v) {
  const n = Number(v);
  if (v == null || v === '' || !Number.isFinite(n) || n <= 0) return 0;
  return Math.min(LIMITS.seconds, n);
}
/** Push unless the list is full. */
const add = (list, v, max = LIMITS.perItem) => { if (list.length < max) list.push(v); };

/** Text out of a Stash value (TEXT, or a BLOB for custom fields and fingerprints). */
function text(v) {
  if (v == null) return null;
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return Buffer.from(v).toString('utf8');
  return String(v);
}

function clean(v) {
  const s = text(v);
  if (s == null) return null;
  const t = s.trim();
  return t || null;
}

/**
 * Iterate a statement's rows, ticking between them. `budget.rows` is what
 * may still be read (every table of one read together): past it the library
 * is refused, counted as it goes rather than by a COUNT first, which would
 * hold the server for as long as a huge table takes to count.
 */
async function each(db, sql, params, fn, tick, budget = null) {
  const stmt = db.prepare(sql);
  // The iterator stays open across the ticks' yields: nothing else uses this
  // read-only connection while a job reads (one job at a time, and the job
  // closes the source only after its run has settled).
  const it = stmt.iterate(...params);
  try {
    for (const row of it) {
      if (budget && --budget.rows < 0) throw tooBig();
      fn(row);
      await tick();
    }
  } finally {
    if (typeof it.return === 'function') it.return();
  }
}

function pushTo(map, key, value) {
  let a = map.get(key);
  if (!a) { a = []; map.set(key, a); }
  a.push(value);
}

function newItem(kind, id) {
  return {
    kind, id, key: `${kind}:${id}`,
    title: null, details: null, date: null, datePrecision: null, code: null, director: null, photographer: null,
    rating: null, studioId: null, resume: 0, plays: 0, lastPlay: null, oCount: 0, lastO: null,
    urls: [], tagIds: [], performerIds: [], markers: [], custom: [], fileIds: [],
  };
}

const num = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

/**
 * @param {object} db the read-only Stash connection
 * @param {{ tick?: Function, progress?: (step: string) => void }} opts
 */
async function readStash(db, { tick = async () => {}, progress = () => {} } = {}) {
  const items = new Map();
  const files = new Map();
  const tags = new Map();
  const studios = new Map();
  const performers = new Map();
  const groups = [];
  const filters = [];
  const budget = { rows: LIMITS.rows };
  const read = (sql, fn) => each(db, sql, [], fn, tick, budget);
  const S = LIMITS.short;
  const L = LIMITS.long;
  const newOne = (kind, id) => {
    if (items.size >= LIMITS.items) throw tooBig();
    return newItem(kind, id);
  };

  /* Scenes */
  progress('scenes');
  const sc = columns(db, 'scenes');
  const pick = (cols, wanted) => wanted.filter((c) => cols.has(c));
  const sceneCols = pick(sc, ['id', 'title', 'details', 'date', 'date_precision', 'rating', 'studio_id', 'code', 'director',
    'resume_time', 'play_count', 'last_played_at', 'o_counter', 'url']);
  await read(`SELECT ${capList(sceneCols)} FROM scenes ORDER BY id`, (r) => {
    const it = newOne('scene', r.id);
    it.title = clean(r.title);
    it.details = clean(r.details);
    it.date = clean(r.date);
    it.datePrecision = num(r.date_precision);
    it.rating = num(r.rating);
    it.studioId = num(r.studio_id);
    it.code = clean(r.code);
    it.director = clean(r.director);
    it.resume = seconds(r.resume_time);
    if (r.play_count != null) it.plays = count(r.play_count);
    if (r.last_played_at != null) it.lastPlay = clean(r.last_played_at);
    if (r.o_counter != null) it.oCount = count(r.o_counter);
    if (clean(r.url)) it.urls.push(clean(r.url));
    items.set(it.key, it);
  });

  const scene = (id) => items.get(`scene:${id}`);
  const image = (id) => items.get(`image:${id}`);

  /* Plays and O dates (grouped). Older schemas kept counters on the scene row. */
  progress('history');
  if (hasTable(db, 'scenes_view_dates')) {
    await read(`SELECT scene_id, COUNT(*) AS n, ${cap('MAX(view_date)', S, 'last')} FROM scenes_view_dates GROUP BY scene_id`, (r) => {
      const it = scene(r.scene_id);
      if (it) { it.plays = count(r.n); it.lastPlay = clean(r.last); }
    });
  }
  if (hasTable(db, 'scenes_o_dates')) {
    await read(`SELECT scene_id, COUNT(*) AS n, ${cap('MAX(o_date)', S, 'last')} FROM scenes_o_dates GROUP BY scene_id`, (r) => {
      const it = scene(r.scene_id);
      if (it) { it.oCount = count(r.n); it.lastO = clean(r.last); }
    });
  }
  if (hasTable(db, 'scene_urls')) {
    await read(`SELECT scene_id, ${cap('url', S, 'url')} FROM scene_urls ORDER BY scene_id, position`, (r) => {
      const it = scene(r.scene_id);
      const u = clean(r.url);
      if (it && u && !it.urls.includes(u)) add(it.urls, u);
    });
  }
  if (hasTable(db, 'scenes_tags')) {
    await read('SELECT scene_id, tag_id FROM scenes_tags', (r) => {
      const it = scene(r.scene_id);
      if (it) add(it.tagIds, r.tag_id);
    });
  }
  if (hasTable(db, 'performers_scenes')) {
    await read('SELECT scene_id, performer_id FROM performers_scenes ORDER BY scene_id, performer_id', (r) => {
      const it = scene(r.scene_id);
      if (it) add(it.performerIds, r.performer_id);
    });
  }
  if (hasTable(db, 'scene_markers')) {
    const mc = columns(db, 'scene_markers');
    const end = mc.has('end_seconds') ? 'end_seconds' : 'NULL AS end_seconds';
    await read(`SELECT scene_id, ${cap('title', S, 'title')}, seconds, ${end}, primary_tag_id FROM scene_markers ORDER BY scene_id, seconds, id`, (r) => {
      const it = scene(r.scene_id);
      const e = num(r.end_seconds);
      if (it) add(it.markers, { title: clean(r.title), seconds: seconds(r.seconds), end: e == null ? null : seconds(e), tagId: r.primary_tag_id });
    });
  }
  if (hasTable(db, 'scene_custom_fields')) {
    await read(`SELECT scene_id, ${cap('field', S, 'field')}, ${cap('value', L, 'value')} FROM scene_custom_fields ORDER BY scene_id, field`, (r) => {
      const it = scene(r.scene_id);
      const value = clean(r.value);
      if (it && clean(r.field) && value != null) add(it.custom, { field: clean(r.field), value });
    });
  }
  await read('SELECT scene_id, file_id FROM scenes_files ORDER BY scene_id, "primary" DESC, file_id', (r) => {
    const it = scene(r.scene_id);
    if (it) add(it.fileIds, r.file_id);
  });

  /* Images */
  progress('images');
  let imageCount = 0;
  if (hasTable(db, 'images') && hasTable(db, 'images_files')) {
    const ic = columns(db, 'images');
    const imageCols = pick(ic, ['id', 'title', 'details', 'date', 'date_precision', 'rating', 'studio_id', 'code', 'photographer', 'o_counter', 'url']);
    await read(`SELECT ${capList(imageCols)} FROM images ORDER BY id`, (r) => {
      const it = newOne('image', r.id);
      it.title = clean(r.title);
      it.details = clean(r.details);
      it.date = clean(r.date);
      it.datePrecision = num(r.date_precision);
      it.rating = num(r.rating);
      it.studioId = num(r.studio_id);
      it.code = clean(r.code);
      it.photographer = clean(r.photographer);
      it.oCount = count(r.o_counter);
      if (clean(r.url)) it.urls.push(clean(r.url));
      items.set(it.key, it);
      imageCount++;
    });
    if (hasTable(db, 'image_urls')) {
      await read(`SELECT image_id, ${cap('url', S, 'url')} FROM image_urls ORDER BY image_id, position`, (r) => {
        const it = image(r.image_id);
        const u = clean(r.url);
        if (it && u && !it.urls.includes(u)) add(it.urls, u);
      });
    }
    if (hasTable(db, 'images_tags')) {
      await read('SELECT image_id, tag_id FROM images_tags', (r) => {
        const it = image(r.image_id);
        if (it) add(it.tagIds, r.tag_id);
      });
    }
    if (hasTable(db, 'performers_images')) {
      await read('SELECT image_id, performer_id FROM performers_images ORDER BY image_id, performer_id', (r) => {
        const it = image(r.image_id);
        if (it) add(it.performerIds, r.performer_id);
      });
    }
    if (hasTable(db, 'image_custom_fields')) {
      await read(`SELECT image_id, ${cap('field', S, 'field')}, ${cap('value', L, 'value')} FROM image_custom_fields ORDER BY image_id, field`, (r) => {
        const it = image(r.image_id);
        const value = clean(r.value);
        if (it && clean(r.field) && value != null) add(it.custom, { field: clean(r.field), value });
      });
    }
    await read('SELECT image_id, file_id FROM images_files ORDER BY image_id, "primary" DESC, file_id', (r) => {
      const it = image(r.image_id);
      if (it) add(it.fileIds, r.file_id);
    });
  }

  /* Files: only those a scene or image uses, and not inside a zip. */
  progress('files');
  const wanted = new Set();
  for (const it of items.values()) for (const f of it.fileIds) wanted.add(f);
  const P = LIMITS.path;
  await read(`SELECT f.id, ${cap('f.basename', P, 'basename')}, f.size, f.zip_file_id, ${cap('fo.path', P, 'dir')}
      FROM files f JOIN folders fo ON fo.id = f.parent_folder_id ORDER BY f.id`, (r) => {
    if (!wanted.has(r.id) || r.zip_file_id != null) return;
    const dir = text(r.dir) || '';
    const basename = text(r.basename) || '';
    if (!basename) return;
    const sep = dir.includes('\\') || /^[A-Za-z]:$/.test(dir) ? '\\' : '/';
    const full = dir ? (dir.endsWith('\\') || dir.endsWith('/') ? dir + basename : dir + sep + basename) : basename;
    files.set(r.id, { id: r.id, dir, basename, size: num(r.size), oshash: null, path: full });
  });
  if (hasTable(db, 'files_fingerprints')) {
    await read(`SELECT file_id, ${cap('fingerprint', 64, 'fingerprint')} FROM files_fingerprints WHERE type = 'oshash'`, (r) => {
      const f = files.get(r.file_id);
      if (f) f.oshash = require('./oshash').normalizeHash(r.fingerprint);
    });
  }
  for (const it of items.values()) it.fileIds = it.fileIds.filter((id) => files.has(id));

  /* Tags */
  progress('tags');
  if (hasTable(db, 'tags')) {
    const tc = columns(db, 'tags');
    const sortCol = tc.has('sort_name') ? cap('sort_name', S, 'sort_name') : 'NULL AS sort_name';
    await read(`SELECT id, ${cap('name', S, 'name')}, ${sortCol} FROM tags`, (r) => {
      const name = clean(r.name);
      if (name) tags.set(r.id, { id: r.id, name, sortName: clean(r.sort_name) });
    });
  }

  /* Studios */
  progress('studios');
  if (hasTable(db, 'studios')) {
    const stc = columns(db, 'studios');
    const sCols = pick(stc, ['id', 'name', 'parent_id', 'details', 'favorite', 'image_blob', 'url', 'aliases']);
    await read(`SELECT ${capList(sCols)} FROM studios ORDER BY id`, (r) => {
      const name = clean(r.name);
      if (!name) return;
      const s = {
        id: r.id, name, parentId: num(r.parent_id), details: clean(r.details), favorite: !!num(r.favorite),
        imageBlob: clean(r.image_blob), aliases: [], urls: [],
      };
      if (clean(r.url)) s.urls.push(clean(r.url));
      if (clean(r.aliases)) s.aliases.push(...clean(r.aliases).split(/[,\n]/).map((x) => x.trim()).filter(Boolean).slice(0, LIMITS.perItem));
      studios.set(r.id, s);
    });
    if (hasTable(db, 'studio_aliases')) {
      await read(`SELECT studio_id, ${cap('alias', S, 'alias')} FROM studio_aliases ORDER BY studio_id, alias`, (r) => {
        const s = studios.get(r.studio_id);
        const a = clean(r.alias);
        if (s && a && !s.aliases.includes(a)) add(s.aliases, a);
      });
    }
    if (hasTable(db, 'studio_urls')) {
      await read(`SELECT studio_id, ${cap('url', S, 'url')} FROM studio_urls ORDER BY studio_id, position`, (r) => {
        const s = studios.get(r.studio_id);
        const u = clean(r.url);
        if (s && u && !s.urls.includes(u)) add(s.urls, u);
      });
    }
  }

  /* Groups (called movies before Stash 0.27.0, schema 65) */
  progress('groups');
  const gTable = hasTable(db, 'groups') ? 'groups' : (hasTable(db, 'movies') ? 'movies' : null);
  const gsTable = hasTable(db, 'groups_scenes') ? ['groups_scenes', 'group_id'] : (hasTable(db, 'movies_scenes') ? ['movies_scenes', 'movie_id'] : null);
  if (gTable && gsTable) {
    const byId = new Map();
    await read(`SELECT id, ${cap('name', S, 'name')} FROM "${gTable}" ORDER BY id`, (r) => {
      const g = { id: r.id, name: clean(r.name) || '', scenes: [] };
      byId.set(r.id, g);
      groups.push(g);
    });
    await read(`SELECT "${gsTable[1]}" AS group_id, scene_id, scene_index FROM "${gsTable[0]}"`, (r) => {
      const g = byId.get(r.group_id);
      if (g) add(g.scenes, { sceneId: r.scene_id, index: num(r.scene_index) }, LIMITS.groupScenes);
    });
    for (const g of groups) {
      g.scenes.sort((a, b) => (a.index == null) - (b.index == null) || (a.index ?? 0) - (b.index ?? 0) || a.sceneId - b.sceneId);
    }
  }

  /* Saved filters */
  progress('filters');
  if (hasTable(db, 'saved_filters')) {
    const fc = columns(db, 'saved_filters');
    const legacy = !fc.has('object_filter');
    const cols = ['id', 'name', 'mode', ...(legacy ? (fc.has('filter') ? ['filter'] : []) : ['find_filter', 'object_filter'])];
    await read(`SELECT ${capList(cols)} FROM saved_filters ORDER BY id`, (r) => {
      // An empty name is Stash's remembered default filter for a page, not a saved one.
      const name = clean(r.name);
      if (!name || filters.length >= LIMITS.filters) return;
      filters.push({
        id: r.id, name, mode: clean(r.mode) || '',
        findFilter: legacy ? null : text(r.find_filter), objectFilter: legacy ? null : text(r.object_filter),
        legacy,
      });
    });
  }

  /* Performers: every column, for the people part (another module writes them). */
  progress('performers');
  if (hasTable(db, 'performers')) {
    const pc = [...columns(db, 'performers')];
    await read(`SELECT ${capList(pc)} FROM performers ORDER BY id`, (r) => {
      // A plain object with no prototype: a column may be called __proto__ or constructor.
      const p = Object.create(null);
      for (const [k, v] of Object.entries(r)) p[k] = Buffer.isBuffer(v) ? text(v) : v;
      p.aliasList = [];
      p.urlList = [];
      p.customFields = [];
      p.imageBlob = clean(r.image_blob);
      if (typeof r.aliases === 'string') p.aliasList.push(...r.aliases.split(/[,\n]/).map((x) => x.trim()).filter(Boolean).slice(0, LIMITS.perItem));
      for (const k of ['url', 'twitter', 'instagram']) if (clean(r[k])) p.urlList.push(clean(r[k]));
      performers.set(r.id, p);
    });
    if (hasTable(db, 'performer_aliases')) {
      await read(`SELECT performer_id, ${cap('alias', S, 'alias')} FROM performer_aliases ORDER BY performer_id, alias`, (r) => {
        const p = performers.get(r.performer_id);
        const a = clean(r.alias);
        if (p && a && !p.aliasList.includes(a)) add(p.aliasList, a);
      });
    }
    if (hasTable(db, 'performer_urls')) {
      await read(`SELECT performer_id, ${cap('url', S, 'url')} FROM performer_urls ORDER BY performer_id, position`, (r) => {
        const p = performers.get(r.performer_id);
        const u = clean(r.url);
        if (p && u && !p.urlList.includes(u)) add(p.urlList, u);
      });
    }
    if (hasTable(db, 'performer_custom_fields')) {
      await read(`SELECT performer_id, ${cap('field', S, 'field')}, ${cap('value', L, 'value')} FROM performer_custom_fields ORDER BY performer_id, field`, (r) => {
        const p = performers.get(r.performer_id);
        const value = clean(r.value);
        if (p && clean(r.field) && value != null) add(p.customFields, { field: clean(r.field), value });
      });
    }
  }

  return {
    items, files, tags, studios, groups, filters, performers,
    counts: { scenes: items.size - imageCount, images: imageCount },
  };
}

module.exports = { readStash, hasTable, columns, text, LIMITS };
