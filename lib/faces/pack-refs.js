/**
 * Face fingerprints from people packs, on the receiver's side
 * (PEOPLE_PACK_SPEC sections 3.2 and 3.3, PEOPLE_PACK_SECURITY section 3).
 *
 * A person in Faces is a set of face groups that each belong to a file, so a
 * fingerprint from someone else's library cannot be a face group. It is a
 * reference vector in face_pack_refs (lib/database.js), kept apart from the
 * receiver's own faces:
 *
 *   - A ref of a pack with "name sure matches" OFF (people_packs.name_sure
 *     = 0) NEVER takes part in an automatic join or a held-face retry: it
 *     only produces QUESTIONS. The "Same person?" rule and "Might also be"
 *     compare an unnamed person with a NAMED person's suggestion vector,
 *     which is the blend below. The existing suggest threshold and margin
 *     rules apply unchanged.
 *   - A ref of a pack with it ON (the default since 2026-12-05, owner's
 *     decision; lib/faces/pack-auto.js has the whole rule) also makes that
 *     person's PACK centroid in the sorting job (loadMeans({ auto: true }),
 *     the same blend, built from those packs' refs only). It is consulted
 *     only for an arriving face the receiver's own faces would start a new
 *     person with (people-sort.js packPath); every other decision uses the
 *     plain centroids, never a ref. "Check fingerprints" also merges
 *     untouched unnamed people. Everything named this way is recorded
 *     (face_pack_auto) and can be undone.
 *
 * Suggestion vector of a named person in one model (blend()):
 *     normalise( n * ownCentroid + REF_WEIGHT * packMean )
 *   n = the person's own visible face groups in that model, ownCentroid
 *   their normalised mean, packMean the normalised mean of every pack's
 *   'mean' vector for that person and model. So all packs together weigh as
 *   much as REF_WEIGHT (3) of the person's own faces: with no faces of their
 *   own the pack mean is the whole vector, at 3 faces the two weigh the same,
 *   at 30 faces the packs are a tenth. Stacking several packs never adds
 *   weight. Sub-means are stored (for the hub check and a later model
 *   switch) but not compared.
 *
 * Models: refs are stored under the pack's model id (adaface-ir50-webface4m
 * / adaface-ir101-webface12m) and only ever compared with faces of that same
 * model. Refs of the model the library is not using stay in the table, so
 * after a model switch they are the ones used. Tests map the stub keeper ids
 * onto those codes with _setStubModelsForTest (never in production).
 *
 * Imported refs are never exported again (lib/peoplepack/export.js reads
 * face groups only).
 *
 * Only refs with set_aside IS NULL are ever compared. A pack's refs are
 * stored 'pending' and the hub check (lib/peoplepack/hub-check.js) decides:
 * NULL (take part), 'hub' / 'twin' (set aside). The check runs only when
 * the user starts it (lib/peoplepack/fp-check.js): nothing here, in the
 * sorting job or in "Might also be" starts it, so with refs waiting Faces
 * behaves exactly as if the pack had no fingerprints. People whose refs
 * changed are kept in face_meta pack_rescore until the sorting job has
 * scored them (survives a restart).
 */

const database = require('../database');

const DIM = 512;
const REF_WEIGHT = 3;
const PACK_MODELS = Object.freeze(['adaface-ir50-webface4m', 'adaface-ir101-webface12m']);
const KINDS = Object.freeze(['mean', 'sub-mean']);

let stubModels = null;   // test hook: { 'stub-ir50': 'adaface-ir50-webface4m', ... }

/** Pack model code of a library model id, or null (SFace, stub, unknown: no fingerprints). */
function packModelOf(libModel) {
  if (PACK_MODELS.includes(libModel)) return libModel;
  return (stubModels && stubModels[libModel]) || null;
}

/** The library model id a pack model code is compared in. */
function libraryModelOf(packModel) {
  if (stubModels) for (const [lib, p] of Object.entries(stubModels)) if (p === packModel) return lib;
  return PACK_MODELS.includes(packModel) ? packModel : null;
}

/** Float32Array(512), normalised in float64, as a little-endian float32 BLOB. */
function encodeVector(vec) {
  if (!vec || vec.length !== DIM) throw new Error(`a fingerprint has ${DIM} values`);
  let s = 0;
  for (let i = 0; i < DIM; i++) { const v = Number(vec[i]); if (!Number.isFinite(v)) throw new Error('a fingerprint value is not a number'); s += v * v; }
  const n = Math.sqrt(s);
  if (!(n > 0)) throw new Error('a fingerprint is all zeros');
  const buf = Buffer.alloc(DIM * 4);
  for (let i = 0; i < DIM; i++) buf.writeFloatLE(Number(vec[i]) / n, i * 4);
  return buf;
}

function decodeVector(buf) {
  const out = new Float32Array(DIM);
  for (let i = 0; i < DIM; i++) out[i] = buf.readFloatLE(i * 4);
  return out;
}

function normalizeInPlace(v) {
  let s = 0;
  for (let i = 0; i < v.length; i++) s += v[i] * v[i];
  s = Math.sqrt(s);
  if (s > 0) for (let i = 0; i < v.length; i++) v[i] /= s;
  return v;
}

/**
 * Pack means of named, shown people, per library model:
 * Map<libModel, Map<personId, Float32Array>> (each the normalised mean of
 * that person's pack means in that model). Refs whose model maps to no
 * library model are left out.
 */
function loadMeans(db = database.get(), { personIds = null, auto = false } = {}) {
  const out = new Map();
  const sums = new Map();   // `${model}/${pid}` -> Float32Array
  const where = personIds ? `AND r.person_id IN (${personIds.map(() => '?').join(',') || 'NULL'})` : '';
  // auto: only refs of packs with "name sure matches" on (the join side,
  // pack-auto.js). A ref of a pack with it off never reaches a join centroid.
  const onlyAuto = auto ? 'JOIN people_packs k ON k.id = r.pack_id AND k.name_sure = 1' : '';
  // Only refs that passed the hub check (lib/peoplepack/hub-check.js): never
  // a pending or set-aside one.
  for (const r of db.prepare(`SELECT r.person_id AS pid, r.model, r.vector FROM face_pack_refs r
    JOIN face_people p ON p.id = r.person_id AND p.name IS NOT NULL AND p.hidden = 0 ${onlyAuto}
    WHERE r.kind = 'mean' AND r.set_aside IS NULL ${where}`).iterate(...(personIds || []))) {
    const model = libraryModelOf(r.model);
    if (!model) continue;
    const k = `${model}/${r.pid}`;
    let s = sums.get(k);
    if (!s) {
      s = new Float32Array(DIM);
      sums.set(k, s);
      if (!out.has(model)) out.set(model, new Map());
      out.get(model).set(r.pid, s);
    }
    const v = decodeVector(r.vector);
    for (let i = 0; i < DIM; i++) s[i] += v[i];
  }
  for (const s of sums.values()) normalizeInPlace(s);
  return out;
}

/**
 * The suggestion vector (see the header): normalise(n * own/|own| + REF_WEIGHT * ref).
 * @param {Float32Array|null} ownSum  the person's own group vectors summed (any length scale), or null
 * @param {number} n  how many own groups that sum holds
 * @param {ArrayLike<number>} ref  the pack mean (normalised; refScale undoes a quantisation)
 * @returns {Float32Array} normalised
 */
function blend(ownSum, n, ref, refScale = 1) {
  const out = new Float32Array(ref.length);
  let os = 0;
  if (ownSum && n > 0) for (let i = 0; i < ownSum.length; i++) os += ownSum[i] * ownSum[i];
  os = Math.sqrt(os);
  const ow = os > 0 ? n / os : 0;
  for (let i = 0; i < out.length; i++) out[i] = (ow ? ownSum[i] * ow : 0) + REF_WEIGHT * ref[i] * refScale;
  return normalizeInPlace(out);
}

/** Person ids that hold pack refs that take part (any model, any pack). */
function holders(db = database.get()) {
  return new Set(db.prepare('SELECT DISTINCT person_id AS p FROM face_pack_refs WHERE set_aside IS NULL').all().map(r => r.p));
}

/*
 * People whose refs changed and whose "Same person?" pairs are not scored
 * again yet, kept in face_meta so a restart before the sorting job runs
 * loses nothing: a JSON list of person ids. Written in the same transaction
 * as the refs (apply, Take out, remove all, the hub check); the sorting job
 * reads it at the start of its re-score step and deletes it once everything
 * it read is scored (only if nobody added to it meanwhile).
 */
const RESCORE_KEY = 'pack_rescore';
const RESCORE_MAX = 200000;

function addRescore(db, ids) {
  const list = (ids || []).filter(Number.isInteger);
  if (!list.length) return;
  const had = rescoreMark(db);
  const all = [...new Set([...(had ? had.ids : []), ...list])].slice(0, RESCORE_MAX);
  db.prepare(`INSERT INTO face_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
    .run(RESCORE_KEY, JSON.stringify(all));
}

/** { value, ids } or null. */
function rescoreMark(db) {
  const row = db.prepare('SELECT value FROM face_meta WHERE key = ?').get(RESCORE_KEY);
  if (!row) return null;
  let ids = [];
  try { ids = JSON.parse(row.value); } catch { ids = []; }
  return { value: row.value, ids: Array.isArray(ids) ? ids.filter(Number.isInteger) : [] };
}

/** Delete the mark if it still is what was read. */
function clearRescore(db, value) {
  db.prepare('DELETE FROM face_meta WHERE key = ? AND value = ?').run(RESCORE_KEY, value);
}

/**
 * Face search as the pack code sees it: { on, model } (model = the library
 * model id faces are compared in now, or null). Reads the faces service
 * lazily; tests swap it with _setFaceStateForTest.
 */
let faceStateFn = null;
function faceState() {
  if (faceStateFn) return faceStateFn();
  try {
    const svc = require('./service').instance();
    const on = svc.getSettings().enabled === true;
    let model = null;
    try { model = svc.modelId(); } catch { model = null; }
    return { on, model };
  } catch { return { on: false, model: null }; }
}

/**
 * Refs that took part are gone (Take out, Remove all imported fingerprints):
 * they stop being used at once. The people counter moves, so the sorting
 * job rebuilds its centroids and refs whenever it next runs, and "Might
 * also be" drops its cache. The job is NOT told to run: scoring the people
 * again is a scan, and it waits for the job's next run (face_meta
 * pack_rescore keeps the list across a restart).
 */
function dropped() {
  try { require('./store').bumpPeople(); } catch { /* faces not loaded */ }
  try { require('./candidates').reset(); } catch { /* not loaded */ }
}

/**
 * Refs were added or removed for these people: the sorting job reloads its
 * centroids (refs come with them), and these people are scored again so the
 * questions they make (or no longer make) follow. Never waits for the job.
 */
function changed(personIds, { fresh = [] } = {}) {
  try { require('./store').bumpPeople(); } catch { /* faces not loaded */ }
  try { require('./candidates').reset(); } catch { /* not loaded */ }
  try {
    const svc = require('./service').instance();
    svc.packRefsChanged?.(personIds, fresh);
  } catch { /* no faces service: the next run scores everyone it touches */ }
}

module.exports = {
  DIM, REF_WEIGHT, PACK_MODELS, KINDS,
  packModelOf, libraryModelOf, encodeVector, decodeVector, loadMeans, blend, holders, faceState, changed, dropped,
  addRescore, rescoreMark, clearRescore, RESCORE_KEY,
  _setStubModelsForTest(map) { stubModels = map || null; },
  _setFaceStateForTest(fn) { faceStateFn = fn || null; },
};
