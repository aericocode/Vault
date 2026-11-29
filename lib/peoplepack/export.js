/**
 * People packs: build the pack object from the library (PEOPLE_PACK_SPEC
 * sections 3.1, 3.2 and 4): names, other names, details, studios, who
 * belongs to which studio, and (when asked) face fingerprints.
 *
 *   candidates()                          -> the export picker's list
 *   buildPack({ personIds, details, studios, label, fingerprints })
 *       -> { pack, counts: { people, studios, memberships, merged, fingerprints, fingerprintPeople } }
 *
 * Fingerprints: 'none', or a list of keeper models (pack model codes; the
 * old 'mine' is the library's own model, 'both' both keepers). Only from a
 * library on a keeper model (AdaFace
 * IR-50 / IR-101; never SFace), in that model, for people whose visible
 * (not hidden) face groups in it span at least FP_MIN_FILES (3) files. Per
 * person: one mean (every such group vector, each file weighing the same:
 * fileMean) and up to 3
 * sub-means (k-means on cosine over the same vectors, each from at least 5
 * vectors in at least 2 files and near the mean, schema subMeanFits), in a
 * random order. Never a single face, never a vector from one file: a pack
 * must not let anyone prove which files the sender has (PEOPLE_PACK_SECURITY
 * section 4). Fingerprints imported from other packs (face_pack_refs) are
 * never read here, so they are never passed on. The other keeper (the one
 * the library is not on) has no stored vectors: lib/peoplepack/other-model.js
 * re-reads up to 12 files per person into face_export_cache (a prepare job
 * with progress) and buildPack only reads that cache; the same fingerprintOf
 * rules apply (per-file means, 3 readable files minimum, sub-means from 5
 * vectors in 2 files). Export never re-reads files itself: with the cache
 * not complete for the chosen people it answers 409 NEED_PREPARE.
 *
 * The pack goes to sealPack() (lib/peoplepack) as it is. What never goes in:
 * notes, favorites, hidden, covers, database ids, file counts, timestamps.
 * Links, description, born and years (also a membership's years) only when
 * `details` is on. Only named, not hidden people.
 *
 * The pack format refuses what an importer would refuse (schema.js), so
 * everything here is trimmed to those rules first: links a stranger may not
 * hand over (private hosts, credentials) are left out, other names and links
 * are cut to the per-record caps, and people whose names collide by labelKey
 * are merged into one record (faces' own name_key is looser than labelKey).
 */

const crypto = require('crypto');
const database = require('../database');
const details = require('../detail-fields');
const schema = require('./schema');
const packRefs = require('../faces/pack-refs');
const otherModel = require('./other-model');

const { LIMITS } = schema;
const VISIBLE = 'g.hidden = 0 AND m.user_trashed = 0 AND g.model = m.faces_model';
const FINGERPRINT_MODES = Object.freeze(['none', 'mine', 'both']);   // or a list of pack model codes
const FP_MIN_FILES = 3;
const SUB_MIN_VECTORS = 5;
const SUB_MIN_FILES = 2;
const SUB_MAX = 3;
const KMEANS_ROUNDS = 12;

function httpError(status, code, message, extra = {}) {
  return Object.assign(new Error(message), { status, code }, extra);
}

/* ── Fingerprints ──────────────────────────────────────────────────────── */

/** The library's model when fingerprints can come from it: { libModel, packModel } or null. */
function fingerprintModel() {
  const st = packRefs.faceState();
  const packModel = st.model ? packRefs.packModelOf(st.model) : null;
  return packModel ? { libModel: st.model, packModel } : null;
}

/** Files per person among visible face groups of this model (trashed files count: the sender has them). */
function filesInModel(db, libModel) {
  return new Map(db.prepare(`SELECT cluster_id AS pid, COUNT(DISTINCT media_id) AS n FROM face_groups
    WHERE cluster_id IS NOT NULL AND hidden = 0 AND model = ? GROUP BY cluster_id`).all(libModel).map(r => [r.pid, r.n]));
}

function normalized(v) {
  let s = 0;
  for (let i = 0; i < v.length; i++) s += v[i] * v[i];
  s = Math.sqrt(s);
  const out = new Float32Array(v.length);
  if (s > 0) for (let i = 0; i < v.length; i++) out[i] = v[i] / s;
  return out;
}
function dot(a, b) { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; }
function meanOf(vecs) {
  const sum = new Float64Array(vecs[0].length);
  for (const v of vecs) for (let i = 0; i < v.length; i++) sum[i] += v[i];
  return normalized(sum);
}

/** Visible group vectors (each the normalised mean of its exemplars) of these people in one model. */
function groupVectors(db, libModel, personIds) {
  const decode = require('../faces/store').decodeEmbedding;
  const out = [];   // { mediaId, vec }
  for (let i = 0; i < personIds.length; i += 500) {
    const chunk = personIds.slice(i, i + 500);
    let cur = null;
    for (const r of db.prepare(`SELECT g.id, g.media_id, v.embedding FROM face_groups g JOIN face_vectors v ON v.group_id = g.id
      WHERE g.model = ? AND g.hidden = 0 AND g.cluster_id IN (${chunk.map(() => '?').join(',')}) ORDER BY g.id, v.id`).iterate(libModel, ...chunk)) {
      const e = decode(r.embedding);
      if (e.length !== packRefs.DIM) continue;
      if (!cur || cur.id !== r.id) { if (cur) out.push({ mediaId: cur.mediaId, vec: meanOf(cur.vecs) }); cur = { id: r.id, mediaId: r.media_id, vecs: [] }; }
      cur.vecs.push(e);
    }
    if (cur) out.push({ mediaId: cur.mediaId, vec: meanOf(cur.vecs) });
  }
  return out;
}

/**
 * Up to SUB_MAX clusters of a person's group vectors: k-means on cosine,
 * started from far-apart vectors (the one farthest from the mean, then each
 * next the farthest from those picked). Deterministic.
 * @returns {{ mediaId, vec }[][]}
 */
function clusters(items, mean) {
  const k = Math.min(SUB_MAX, Math.floor(items.length / SUB_MIN_VECTORS));
  if (k < 2) return [];
  const centers = [];
  let first = 0;
  for (let i = 1; i < items.length; i++) if (dot(items[i].vec, mean) < dot(items[first].vec, mean)) first = i;
  centers.push(items[first].vec);
  while (centers.length < k) {
    let far = -1, fs = Infinity;
    for (let i = 0; i < items.length; i++) {
      let near = -Infinity;
      for (const c of centers) near = Math.max(near, dot(items[i].vec, c));
      if (near < fs) { fs = near; far = i; }
    }
    centers.push(items[far].vec);
  }
  let assign = new Array(items.length).fill(-1);
  for (let round = 0; round < KMEANS_ROUNDS; round++) {
    const next = items.map(it => { let b = 0; for (let c = 1; c < centers.length; c++) if (dot(it.vec, centers[c]) > dot(it.vec, centers[b])) b = c; return b; });
    const same = next.every((c, i) => c === assign[i]);
    assign = next;
    if (same) break;
    for (let c = 0; c < centers.length; c++) {
      const members = items.filter((_, i) => assign[i] === c).map(it => it.vec);
      if (members.length) centers[c] = meanOf(members);
    }
  }
  return centers.map((_, c) => items.filter((__, i) => assign[i] === c));
}

function shuffle(list) {
  for (let i = list.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
}

/**
 * Every file weighs the same: the normalised mean of each file's own mean.
 * A plain mean over faces lets one file with many faces (a long video next
 * to two stills) make nearly the whole vector, which someone holding that
 * file could match at about 0.99, proving the sender has it
 * (PEOPLE_PACK_SECURITY section 4). Balanced, the file can make at most
 * 1 / (number of files) of it.
 */
function fileMean(items) {
  const byFile = new Map();
  for (const it of items) {
    if (!byFile.has(it.mediaId)) byFile.set(it.mediaId, []);
    byFile.get(it.mediaId).push(it.vec);
  }
  return meanOf([...byFile.values()].map(meanOf));
}

/**
 * One person's fingerprint in one model from their group vectors
 * ({ mediaId, vec }[]), or null (fewer than FP_MIN_FILES files). The mean
 * and each sub-mean weigh every file the same (fileMean).
 * @returns {{ mean: Float32Array, subs: Float32Array[] } | null}
 */
function fingerprintOf(items) {
  if (new Set(items.map(it => it.mediaId)).size < FP_MIN_FILES) return null;
  const mean = fileMean(items);
  const subs = [];
  for (const group of clusters(items, mean)) {
    if (group.length < SUB_MIN_VECTORS || new Set(group.map(it => it.mediaId)).size < SUB_MIN_FILES) continue;
    const sub = fileMean(group);
    if (schema.subMeanFits(mean, sub)) subs.push(sub);
  }
  return { mean, subs: shuffle(subs) };
}

/**
 * The keeper models a fingerprints option asks for, as pack model codes, the
 * library's own first: [] for 'none'. Accepts 'mine', 'both', or a list of
 * pack model codes (library model ids of a keeper are taken too).
 * @throws 400 BAD_REQUEST / NO_FINGERPRINTS
 */
function fingerprintTargets(fingerprints) {
  if (fingerprints === 'none' || (Array.isArray(fingerprints) && !fingerprints.length)) return [];
  const listed = Array.isArray(fingerprints) && fingerprints.length <= 4 && fingerprints.every(v => typeof v === 'string');
  if (!listed && !FINGERPRINT_MODES.includes(fingerprints)) {
    throw httpError(400, 'BAD_REQUEST', 'fingerprints must be none, or a list of face models');
  }
  const fm = fingerprintModel();
  if (!fm) throw httpError(400, 'NO_FINGERPRINTS', 'Fingerprints can only be shared from a library on the Standard or Best face model.');
  const other = otherModel.otherKeeperOf(fm.libModel);
  let codes;
  if (fingerprints === 'mine') codes = [fm.packModel];
  else if (fingerprints === 'both') codes = [fm.packModel, ...(other ? [other.packModel] : [])];
  else {
    codes = fingerprints.map(v => packRefs.packModelOf(v) || v);
    if (!codes.every(c => c === fm.packModel || (other && c === other.packModel))) {
      throw httpError(400, 'BAD_REQUEST', 'fingerprints lists a face model Vault does not know');
    }
  }
  return [...new Set(codes)].sort((a, b) => (a === fm.packModel ? -1 : b === fm.packModel ? 1 : 0));
}

/**
 * The pack's vector records for its people (pack index -> the library
 * person ids pooled under that record), per asked model: the library's own
 * from its stored vectors, the other keeper's from face_export_cache
 * (other-model.js; 409 NEED_PREPARE when it is not complete).
 * @returns {{ vectors, models: { id, label, mine, people, none, unreadable }[] }}
 *   people: pack people with a fingerprint in that model; none: chosen pack
 *   people without one; unreadable: of those, people with enough files of
 *   which too few could be read again (other model only)
 */
function fingerprintVectors(db, groupsOfPeople, codes) {
  if (!codes.length) return { vectors: [], models: [] };
  const fm = fingerprintModel();
  const vectors = [];
  const models = [];
  const push = (index, model, fp) => {
    vectors.push({ person: index, model, kind: 'mean', vector: fp.mean });
    for (const sub of fp.subs) vectors.push({ person: index, model, kind: 'sub-mean', vector: sub });
  };
  // Other model first: a cache that is not complete stops here, before any work.
  const cached = new Map();
  for (const code of codes.filter(c => c !== fm.packModel)) {
    const target = otherModel.keeperOf(code);
    const got = otherModel.cachedItems(db, fm.libModel, target, groupsOfPeople);
    if (!got.complete) {
      throw httpError(409, 'NEED_PREPARE', `Vault needs to read ${got.toRead.toLocaleString('en-US')} of your files again for the ${target.label} model first.`,
        { model: code, toRead: got.toRead });
    }
    cached.set(code, got);
  }
  for (const code of codes) {
    let people = 0, unreadable = 0;
    if (code === fm.packModel) {
      groupsOfPeople.forEach((ids, index) => {
        const fp = fingerprintOf(groupVectors(db, fm.libModel, ids));
        if (fp) { push(index, code, fp); people++; }
      });
      models.push({ id: code, label: modelLabel(code), mine: true, people, none: groupsOfPeople.length - people, unreadable: 0 });
      continue;
    }
    const got = cached.get(code);
    got.items.forEach((items, index) => {
      const fp = items.length ? fingerprintOf(items) : null;
      if (fp) { push(index, code, fp); people++; } else if (got.unreadable[index]) unreadable++;
    });
    models.push({ id: code, label: modelLabel(code), mine: false, people, none: groupsOfPeople.length - people, unreadable });
  }
  return { vectors, models };
}

function modelLabel(code) {
  const k = otherModel.keeperOf(code);
  return k ? k.label : code;
}

/**
 * Library person ids pooled per pack person, as buildPack pools them (named,
 * not hidden, same name by labelKey): what a prepare plans for.
 * @returns {number[][]}
 */
function pooledPeople(personIds) {
  if (!Array.isArray(personIds) || personIds.length > LIMITS.people * 2
    || !personIds.every(v => Number.isInteger(v) && v > 0 && v <= 0xFFFFFFFF)) {
    throw httpError(400, 'BAD_REQUEST', 'personIds must be a list of person ids');
  }
  const rows = idsIn(database.get(), 'face_people', [...new Set(personIds)], 'AND name IS NOT NULL AND hidden = 0');
  return groupByKey(rows, LIMITS.personName).map(([, list]) => list.map(r => r.id));
}

/**
 * Named, not hidden people for the export picker, by name. fingerprint:
 * this person meets the 3-files rule in the library's model (false for
 * everyone when the library cannot give fingerprints; the page says "name
 * only" for them). otherFiles: files Vault would still read for this person
 * in the other keeper (0 = cached; absent = too few files for one there).
 * fingerprints.models: per keeper { id (pack model code), label ('Standard'
 * | 'Best'), name ('ir50' | 'ir101'), mine, downloaded, sizeHint, bytes },
 * the library's own first, so the page can draw the selector and its costs.
 * @returns {{ people: { id, name, aliases, studios, files, fingerprint, otherFiles? }[],
 *   fingerprints: { available, model, minFiles, fileCap, models } }}
 */
function candidates() {
  const db = database.get();
  const fm = fingerprintModel();
  const fpFiles = fm ? filesInModel(db, fm.libModel) : new Map();
  const files = new Map(db.prepare(`SELECT g.cluster_id AS pid, COUNT(DISTINCT g.media_id) AS n
    FROM face_groups g JOIN media m ON m.id = g.media_id WHERE g.cluster_id IS NOT NULL AND ${VISIBLE}
    GROUP BY g.cluster_id`).all().map(r => [r.pid, r.n]));
  const studios = new Map(db.prepare('SELECT person_id AS pid, COUNT(*) AS n FROM studio_people GROUP BY person_id')
    .all().map(r => [r.pid, r.n]));
  const rows = db.prepare('SELECT id, name, aliases FROM face_people WHERE name IS NOT NULL AND hidden = 0').all();
  const people = rows
    .map(r => ({ key: details.labelKey(r.name), id: r.id, name: r.name,
      aliases: details.aliasList(r.aliases).length, studios: studios.get(r.id) || 0, files: files.get(r.id) || 0,
      fingerprint: (fpFiles.get(r.id) || 0) >= FP_MIN_FILES }))
    .filter(p => p.key)
    .sort((a, b) => a.key.localeCompare(b.key) || (a.id - b.id))
    .map(({ key, ...p }) => p);
  const models = [];
  if (fm) {
    let keepers = {};
    try { keepers = require('../faces/service').instance().exportAccess().keepers() || {}; } catch { /* no faces service */ }
    const { FACE_MODELS, KEEPERS } = require('../faces/models');
    const other = otherModel.otherKeeperOf(fm.libModel);
    const mine = otherModel.keeperOf(fm.packModel);
    for (const [k, isMine] of [[mine, true], [other, false]]) {
      if (!k) continue;
      const meta = FACE_MODELS[KEEPERS[k.name].key];
      models.push({ id: k.packModel, label: k.label, name: k.name, mine: isMine,
        downloaded: isMine ? true : !!(keepers[k.name] && keepers[k.name].present !== false),
        sizeHint: meta.sizeHint, bytes: meta.bytes });
    }
    if (other) {
      const toRead = otherModel.filesToReadPerPerson(db, fm.libModel, other, people.map(p => p.id));
      for (const p of people) if (toRead.has(p.id)) p.otherFiles = toRead.get(p.id);
    }
  }
  return { people, fingerprints: { available: !!fm, model: fm ? fm.packModel : null, minFiles: FP_MIN_FILES,
    fileCap: otherModel.FILE_CAP, models } };
}

/** Other names as the pack takes them: cleaned, not the record's own name, one per labelKey, at most 20. */
function packAliases(list, ownKey) {
  const out = [];
  const seen = new Set([ownKey]);
  for (const raw of list) {
    if (out.length >= LIMITS.aliases) break;
    const s = details.cleanLabel(raw);
    if (!s || s.length > LIMITS.alias || !schema.hasVisible(s)) continue;   // blank-looking: an importer refuses it
    const k = details.labelKey(s);
    if (seen.has(k)) continue;
    if ([...out, s].join('\n').length > details.MAX_TEXT) break;
    seen.add(k);
    out.push(s);
  }
  return out;
}

/** Links as the pack takes them: only ones an importer accepts, at most 10. */
function packUrls(list) {
  const out = [];
  for (const raw of list) {
    if (out.length >= LIMITS.urls) break;
    const s = String(raw).trim();
    if (!s || s.length > LIMITS.url || out.includes(s) || schema.importUrlProblem(s)) continue;
    if ([...out, s].join('\n').length > details.MAX_TEXT) break;
    out.push(s);
  }
  return out;
}

const urlList = (v) => String(v || '').split('\n').map(s => s.trim()).filter(Boolean);

/** A description the pack accepts (5,000 characters at most), else none. */
const packDescription = (v) => (v && v.length <= LIMITS.description ? v : null);

/** Years only as a valid pair (an end year needs a start year, not before it). */
function packYears(start, end) {
  const ok = (y) => Number.isInteger(y) && y >= details.YEAR_MIN && y <= details.YEAR_MAX;
  if (!ok(start)) return { yearStart: null, yearEnd: null };
  return { yearStart: start, yearEnd: ok(end) && end >= start ? end : null };
}

function packBorn(v) {
  if (v == null) return null;
  try { return details.cleanBorn(v); } catch { return null; }
}

/**
 * Several library rows that become one pack record (same labelKey): the
 * first (lowest id) gives the name; the others add what it lacks and their
 * other names and links, the way a merge in Faces does.
 */
function mergeRows(rows) {
  const kept = { ...rows[0] };
  for (const r of rows.slice(1)) {
    for (const col of ['description', 'born']) if (kept[col] == null && r[col] != null) kept[col] = r[col];
    if (kept.year_start == null && r.year_start != null) { kept.year_start = r.year_start; kept.year_end = r.year_end; }
    kept.aliases = [...details.aliasList(kept.aliases), ...details.aliasList(r.aliases), r.name].join('\n');
    kept.urls = [...urlList(kept.urls), ...urlList(r.urls)].join('\n');
  }
  return kept;
}

function personRecord(row, withDetails) {
  const name = details.cleanLabel(row.name);
  const rec = { name, aliases: packAliases(details.aliasList(row.aliases), details.labelKey(name)) };
  if (withDetails) {
    rec.urls = packUrls(urlList(row.urls));
    rec.description = packDescription(row.description);
    rec.born = packBorn(row.born);
    Object.assign(rec, packYears(row.year_start, row.year_end));
  }
  return rec;
}

function studioRecord(row, withDetails) {
  const name = details.cleanLabel(row.name);
  const rec = { name, aliases: packAliases(details.aliasList(row.aliases), details.labelKey(name)) };
  if (withDetails) {
    rec.urls = packUrls(urlList(row.urls));
    rec.description = packDescription(row.description);
    Object.assign(rec, packYears(row.year_start, row.year_end));
  }
  return rec;
}

/** Group rows by labelKey of their name, each group in id order; groups sorted by key. */
function groupByKey(rows, maxName) {
  const by = new Map();
  for (const r of [...rows].sort((a, b) => a.id - b.id)) {
    const name = details.cleanLabel(r.name || '');
    if (!name || name.length > maxName || !schema.hasVisible(name)) continue;
    const k = details.labelKey(name);
    if (!by.has(k)) by.set(k, []);
    by.get(k).push(r);
  }
  return [...by.entries()].sort((a, b) => a[0].localeCompare(b[0]));
}

function idsIn(db, table, ids, where = '') {
  const out = [];
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    out.push(...db.prepare(`SELECT * FROM ${table} WHERE id IN (${chunk.map(() => '?').join(',')}) ${where}`).all(...chunk));
  }
  return out;
}

/**
 * The pack object for the chosen people.
 * @param {{ personIds: number[], details?: boolean, studios?: boolean, label?: string|null,
 *   fingerprints?: 'none'|'mine'|'both'|string[] }} opts
 *   studios: true = every studio in the library; otherwise only studios the
 *   chosen people are members of. fingerprints: see the header (default none).
 * @returns {{ pack, counts: { people, studios, memberships, merged, fingerprints, fingerprintPeople, models } }}
 *   models (only with fingerprints asked): per face model { id, label, mine, people, none, unreadable } (fingerprintVectors).
 *   merged: library people folded into another record because their names
 *   are the same by labelKey (their faces are pooled for the fingerprint).
 *   fingerprints: vectors in the pack; fingerprintPeople: people with one.
 * @throws 400 BAD_REQUEST for a malformed request, NO_FINGERPRINTS when
 *   fingerprints cannot be made; 409 NEED_PREPARE when the other model's
 *   vectors are not all read yet (other-model.js prepare first)
 */
function buildPack({ personIds, details: withDetails = false, studios: allStudios = false, label = null, fingerprints = 'none' } = {}) {
  if (!Array.isArray(personIds) || personIds.length > LIMITS.people * 2
    || !personIds.every(v => Number.isInteger(v) && v > 0 && v <= 0xFFFFFFFF)) {
    throw httpError(400, 'BAD_REQUEST', 'personIds must be a list of person ids');
  }
  for (const [k, v] of [['details', withDetails], ['studios', allStudios]]) {
    if (typeof v !== 'boolean') throw httpError(400, 'BAD_REQUEST', `${k} must be true or false`);
  }
  if (label !== null && typeof label !== 'string') throw httpError(400, 'BAD_REQUEST', 'label must be text');
  const fpCodes = fingerprintTargets(fingerprints);
  const cleanLabelText = label == null ? null : (details.cleanLabel(label) || null);
  if (cleanLabelText && cleanLabelText.length > LIMITS.label) {
    throw httpError(400, 'BAD_LABEL', `The label can be ${LIMITS.label} characters at most.`);
  }

  const db = database.get();
  const rows = idsIn(db, 'face_people', [...new Set(personIds)], 'AND name IS NOT NULL AND hidden = 0');
  const groups = groupByKey(rows, LIMITS.personName);
  if (groups.length > LIMITS.people) throw httpError(400, 'TOO_MANY', `A people pack can hold ${LIMITS.people.toLocaleString('en-US')} people at most.`);

  // Library person id -> its place in the pack.
  const indexOf = new Map();
  const people = groups.map(([, list], i) => {
    for (const r of list) indexOf.set(r.id, i);
    return personRecord(mergeRows(list), withDetails);
  });
  const merged = groups.reduce((n, [, list]) => n + list.length - 1, 0);

  // Studios: the chosen people's (explicit memberships), or all of them.
  const memberRows = [];
  const ids = [...indexOf.keys()];
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    memberRows.push(...db.prepare(`SELECT studio_id, person_id, year_start, year_end FROM studio_people
      WHERE person_id IN (${chunk.map(() => '?').join(',')}) ORDER BY studio_id, person_id`).all(...chunk));
  }
  const studioRows = allStudios
    ? db.prepare('SELECT * FROM studios').all()
    : idsIn(db, 'studios', [...new Set(memberRows.map(m => m.studio_id))]);
  const sgroups = groupByKey(studioRows, LIMITS.studioName);
  if (sgroups.length > LIMITS.studios) throw httpError(400, 'TOO_MANY', `A people pack can hold ${LIMITS.studios.toLocaleString('en-US')} studios at most.`);
  const studioIndex = new Map();
  const studios = sgroups.map(([, list], i) => {
    for (const r of list) studioIndex.set(r.id, i);
    return studioRecord(mergeRows(list), withDetails);
  });

  const pairs = new Map();
  for (const m of memberRows) {
    const p = indexOf.get(m.person_id);
    const s = studioIndex.get(m.studio_id);
    if (p === undefined || s === undefined) continue;
    const key = `${p}:${s}`;
    const years = withDetails ? packYears(m.year_start, m.year_end) : { yearStart: null, yearEnd: null };
    const had = pairs.get(key);
    if (!had) pairs.set(key, { person: p, studio: s, ...years });
    else if (had.yearStart == null && years.yearStart != null) Object.assign(had, years);
  }
  const memberships = [...pairs.values()].sort((a, b) => (a.person - b.person) || (a.studio - b.studio));

  const { vectors, models: fpModels } = fingerprintVectors(db, groups.map(([, list]) => list.map(r => r.id)), fpCodes);
  const pack = { label: cleanLabelText, people, studios, memberships };
  if (vectors.length) pack.vectors = vectors;
  return { pack, counts: { people: people.length, studios: studios.length, memberships: memberships.length, merged,
    fingerprints: vectors.length, fingerprintPeople: new Set(vectors.map(v => v.person)).size, ...(fpModels.length ? { models: fpModels } : {}) } };
}

module.exports = { candidates, buildPack, fingerprintOf, fingerprintTargets, fingerprintModel, pooledPeople, FINGERPRINT_MODES, FP_MIN_FILES, SUB_MIN_VECTORS, SUB_MIN_FILES };
