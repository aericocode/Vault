/**
 * People packs: face fingerprints in the face model the sender's library is
 * NOT on (PEOPLE_PACK_SPEC sections 2 "Getting a vector in the other model"
 * and 3.2; owner's decision 2026-11-29: Standard, Best or Both at export).
 *
 * The library's own vectors are stored; the other keeper's are not. They are
 * made the one proven way, the model switch's step 2 (lib/faces/model-switch.js
 * reembedGroups, shared, not copied): decode exactly what indexing decoded,
 * find the stored exemplar box again (IoU >= 0.8) and embed that face with
 * the other keeper, so the vector equals what a fresh index in that model
 * gives. Nothing of the library changes: not its model, not its stored
 * vectors, not face_groups.model, not media.faces_model, and the model switch
 * job is never started. The results go to face_export_cache only.
 *
 * WHICH FILES (plan). Per pack person (library people with the same name are
 * pooled as export.js pools them), among their visible (not hidden) face
 * groups in the library's model, in files not in the trash: the best group
 * of each file (highest detection score), files ordered by that score, at
 * most FILE_CAP (12) files. Reason for 12: a fingerprint is a mean of per-file
 * means, so the file is the unit of stability; past about 10 files one more
 * file moves the mean very little (each adds at most 1/n), 12 leaves room for
 * a few unreadable files while keeping sub-means possible (2 clusters of 5+
 * files), and it bounds the re-read at 12 file decodes per person (200 people:
 * at most 2,400 files, usually far fewer since people share files). A person
 * with fewer than 3 such files is not planned at all (FP_MIN_FILES). Per
 * file: that group's stored exemplars (at most 3, store.js MAX_EXEMPLARS).
 * Imported fingerprints (face_pack_refs) are never read.
 *
 * CACHE (face_export_cache, lib/database.js). One row per face group and
 * target model: the group's re-read vector (normalised mean of the exemplars
 * found again), or a failure ('missing' file, 'unreadable', 'nomatch': no
 * exemplar found again) with an empty vector. A row counts only while its
 * sig matches the group now (file id, when it was indexed, group model,
 * exemplar times and boxes); a failure counts only while the file's path,
 * size and mtime are what they were (a file that comes back is read again).
 * Rows go with their group (store.js re-check and media delete), with
 * "Delete all face data", and all at once when a model switch finishes
 * (service.js onFinish: the stored vectors are then the new model's).
 *
 * THE JOB. One at a time, in memory (a restart drops it; the cache keeps
 * what was read, so the next prepare continues). Files one by one, each on
 * ONE engine of the face scan's own pool (service.exportAccess().withEngine),
 * released after every file: a running scan always keeps the rest of its
 * engines and, waiting first in the pool's line, gets the shared one back
 * between files, so it is slowed (at worst to half) but never starved, and
 * nothing extra is loaded beside the scan's engines. It stops at once, writing
 * nothing for the file in hand, on a vault lock, face search turned off, the
 * face model choice changing, "Delete all face data", a model switch or a
 * library migrate, and when the user cancels. It refuses to start during a
 * model switch or a migrate, and never downloads: without the other keeper on
 * disk it does not start (the page runs the consent + download flow first).
 */

const crypto = require('crypto');
const fs = require('fs');
const database = require('../database');
const store = require('../faces/store');
const packRefs = require('../faces/pack-refs');
const { KEEPERS, keeperNameOf } = require('../faces/models');
const { reembedGroups } = require('../faces/model-switch');

const FILE_CAP = 12;
const FP_MIN_FILES = 3;
const DIM = 512;
const SQL_CHUNK = 500;
const STATUSES = Object.freeze(['ok', 'missing', 'unreadable', 'nomatch']);

function httpError(status, code, message, extra = {}) {
  return Object.assign(new Error(message), { status, code }, extra);
}

function inChunks(ids, fn) {
  for (let i = 0; i < ids.length; i += SQL_CHUNK) {
    const chunk = ids.slice(i, i + SQL_CHUNK);
    fn(chunk, chunk.map(() => '?').join(','));
  }
}

/* ── Models ──────────────────────────────────────────────────────────── */

/**
 * A keeper as the export names it, from a pack model code:
 * { packModel, libModel (the id vectors of it carry in this library), name ('ir50'|'ir101'), label }.
 */
function keeperOf(packModel) {
  const libModel = packRefs.libraryModelOf(packModel);
  const name = libModel ? keeperNameOf(libModel) : null;
  return name ? { packModel, libModel, name, label: KEEPERS[name].label } : null;
}

/** The other keeper of a library model id, as keeperOf answers, or null. */
function otherKeeperOf(libModel) {
  const mine = keeperNameOf(libModel);
  if (!mine) return null;
  const otherName = mine === 'ir50' ? 'ir101' : 'ir50';
  for (const code of packRefs.PACK_MODELS) {
    const k = keeperOf(code);
    if (k && k.name === otherName) return k;
  }
  return null;
}

/* ── Plan and signatures ─────────────────────────────────────────────── */

/**
 * The groups to read per pack person (see the header).
 * @param {number[][]} idLists library person ids pooled per pack person
 * @returns {{ id: number, mediaId: number }[][]} one list per pack person ([] = too few files)
 */
function plan(db, libModel, idLists) {
  const all = [...new Set(idLists.flat())];
  const byPerson = new Map();
  inChunks(all, (chunk, q) => {
    for (const r of db.prepare(`SELECT g.id, g.media_id, g.cluster_id, g.det_score FROM face_groups g JOIN media m ON m.id = g.media_id
      WHERE g.model = ? AND g.hidden = 0 AND m.user_trashed = 0 AND g.cluster_id IN (${q})`).all(libModel, ...chunk)) {
      if (!byPerson.has(r.cluster_id)) byPerson.set(r.cluster_id, []);
      byPerson.get(r.cluster_id).push(r);
    }
  });
  return idLists.map((ids) => {
    const rows = ids.flatMap((id) => byPerson.get(id) || [])
      .sort((a, b) => ((b.det_score ?? 0) - (a.det_score ?? 0)) || (a.id - b.id));
    const seen = new Set();
    const out = [];
    for (const r of rows) {
      if (seen.has(r.media_id)) continue;
      seen.add(r.media_id);
      out.push({ id: r.id, mediaId: r.media_id });
      if (out.length >= FILE_CAP) break;
    }
    return out.length >= FP_MIN_FILES ? out : [];
  });
}

function sigOf(mediaId, indexedAt, model, exemplars) {
  return crypto.createHash('sha256').update(JSON.stringify([mediaId, indexedAt ?? null, model,
    exemplars.map((e) => [e.t ?? null, e.bbox ?? null])])).digest('base64').slice(0, 32);
}

/** Group id -> { sig, mediaId, filepath } for these groups as they are now. */
function groupSigs(db, groupIds) {
  const acc = new Map();
  inChunks(groupIds, (chunk, q) => {
    for (const r of db.prepare(`SELECT g.id, g.media_id, g.model, m.faces_indexed_at, m.filepath, v.frame_time_s, v.bbox
      FROM face_groups g JOIN media m ON m.id = g.media_id LEFT JOIN face_vectors v ON v.group_id = g.id
      WHERE g.id IN (${q}) ORDER BY g.id, v.id`).all(...chunk)) {
      let a = acc.get(r.id);
      if (!a) { a = { mediaId: r.media_id, indexedAt: r.faces_indexed_at, model: r.model, filepath: r.filepath, ex: [] }; acc.set(r.id, a); }
      if (r.frame_time_s !== null || r.bbox !== null) a.ex.push({ t: r.frame_time_s, bbox: r.bbox });
    }
  });
  const out = new Map();
  for (const [id, a] of acc) out.set(id, { sig: sigOf(a.mediaId, a.indexedAt, a.model, a.ex), mediaId: a.mediaId, filepath: a.filepath });
  return out;
}

/** The same sig from a store.switchSnapshot group. */
function snapSig(media, g) {
  return sigOf(media.id, media.faces_indexed_at, g.model, g.vectors.map((v) => ({ t: v.frameTimeS, bbox: v.bboxText })));
}

function defaultStat(p) {
  try { const st = fs.statSync(p); return { size: st.size, mtimeMs: st.mtimeMs }; } catch { return null; }
}
function fileSigOf(filepath, statFn) {
  const st = (statFn || defaultStat)(filepath);
  return st ? `${filepath}|${st.size}|${st.mtimeMs}` : `${filepath}|gone`;
}

function decodeVector(buf) {
  if (!buf || buf.length !== DIM * 4) return null;
  const v = new Float32Array(DIM);
  for (let i = 0; i < DIM; i++) v[i] = buf.readFloatLE(i * 4);
  return v;
}

/**
 * What the cache holds for planned groups in one target model.
 * @returns {{ vectors: Map<number, Float32Array>, failed: Map<number, string>, todo: number[], sigs: Map }}
 *   vectors: groups read; failed: groups that could not be (reason); todo: groups never read, or changed since
 */
function cacheState(db, targetLib, groupIds, { statFn = null } = {}) {
  const sigs = groupSigs(db, groupIds);
  const rows = new Map();
  inChunks(groupIds, (chunk, q) => {
    for (const r of db.prepare(`SELECT group_id, sig, status, file_sig, vector FROM face_export_cache
      WHERE model = ? AND group_id IN (${q})`).all(targetLib, ...chunk)) rows.set(r.group_id, r);
  });
  const vectors = new Map(), failed = new Map(), todo = [];
  const fileSigs = new Map();
  for (const id of groupIds) {
    const s = sigs.get(id);
    const r = rows.get(id);
    if (!s || !r || r.sig !== s.sig || !STATUSES.includes(r.status)) { if (s) todo.push(id); continue; }
    if (r.status === 'ok') {
      const v = decodeVector(r.vector);
      if (v) vectors.set(id, v); else todo.push(id);
      continue;
    }
    if (!fileSigs.has(s.filepath)) fileSigs.set(s.filepath, fileSigOf(s.filepath, statFn));
    if (r.file_sig === fileSigs.get(s.filepath)) failed.set(id, r.status);
    else todo.push(id);
  }
  return { vectors, failed, todo, sigs };
}

/**
 * For export.js: the cached vectors of every planned group of these pack
 * people in one target keeper, as fingerprintOf takes them.
 * @returns {{ complete: boolean, toRead: number, items: ({ mediaId, vec }[])[], unreadable: boolean[] }}
 *   items per pack person (only groups read); unreadable[i]: the person had
 *   enough files but fewer than FP_MIN_FILES could be read.
 */
function cachedItems(db, libModel, target, idLists, opts = {}) {
  const plans = plan(db, libModel, idLists);
  const ids = plans.flat().map((g) => g.id);
  const st = cacheState(db, target.libModel, ids, opts);
  const toRead = new Set(st.todo.map((id) => st.sigs.get(id).mediaId)).size;
  const items = plans.map((p) => p.filter((g) => st.vectors.has(g.id)).map((g) => ({ mediaId: g.mediaId, vec: st.vectors.get(g.id) })));
  const unreadable = plans.map((p, i) => p.length > 0 && new Set(items[i].map((it) => it.mediaId)).size < FP_MIN_FILES);
  return { complete: st.todo.length === 0, toRead, items, unreadable };
}

/**
 * Per library person (not pooled), how many of their planned files still
 * need reading in the target keeper (0 = ready; people with too few files
 * are left out). The picker's "reads about N of your files".
 * @returns {Map<number, number>}
 */
function filesToReadPerPerson(db, libModel, target, personIds, opts = {}) {
  const plans = plan(db, libModel, personIds.map((id) => [id]));
  const st = cacheState(db, target.libModel, plans.flat().map((g) => g.id), opts);
  const todo = new Set(st.todo);
  const out = new Map();
  plans.forEach((p, i) => { if (p.length) out.set(personIds[i], p.filter((g) => todo.has(g.id)).length); });
  return out;
}

/* ── The job ─────────────────────────────────────────────────────────── */

let job = null;          // the current (or last) job
let jobSeq = 0;
let accessFn = () => require('../faces/service').instance().exportAccess();
let unsubDelete = null;

function access() { return accessFn(); }

function writeRows(db, targetLib, rows) {
  const ins = db.prepare(`INSERT OR REPLACE INTO face_export_cache (group_id, model, vector, created_at, sig, status, file_sig)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const at = new Date().toISOString();
  db.transaction(() => {
    for (const r of rows) ins.run(r.groupId, targetLib, r.vector || Buffer.alloc(0), at, r.sig, r.status, r.fileSig || null);
  })();
}

function meanVector(list) {
  const sum = new Float64Array(DIM);
  for (const { embedding } of list) for (let i = 0; i < DIM; i++) sum[i] += embedding[i];
  return packRefs.encodeVector(sum);
}

/** Why the job may not run now, or null. */
function blockedReason(a) {
  if (a.isVaultLocked()) return 'locked';
  if (!a.enabled()) return 'off';
  if (a.isMigrateRunning()) return 'migrate';
  if (a.switchActive()) return 'switch';
  return null;
}

const STOP_TEXT = {
  locked: 'Vault locked, so getting fingerprints stopped.',
  off: 'Face search was turned off, so getting fingerprints stopped.',
  model: 'The face model choice changed, so getting fingerprints stopped.',
  deleteAll: 'Face data was deleted, so getting fingerprints stopped.',
  migrate: 'A library move is running. Try again when it is done.',
  switch: 'Vault is switching face model. Try again when that is done.',
  canceled: 'Stopped.',
  failed: 'Getting fingerprints ran into a problem. See the server log.',
};

function refuse(reason) {
  if (reason === 'locked') return httpError(423, 'VAULT_LOCKED', 'Vault is locked. Unlock it first.');
  if (reason === 'off') return httpError(409, 'FACES_OFF', 'Face search is off. Turn it on in Settings, Face search.');
  if (reason === 'migrate') return httpError(409, 'MIGRATE_RUNNING', STOP_TEXT.migrate);
  return httpError(409, 'MODEL_SWITCH_RUNNING', STOP_TEXT.switch);
}

function halted(j, a) {
  if (j.state !== 'running') return true;
  if (a.lockGen() !== j.gen) { stop(j, 'locked'); return true; }
  const why = blockedReason(a);
  if (why) { stop(j, why); return true; }
  return false;
}

function stop(j, why) {
  if (!j || j.state !== 'running') return;
  j.state = why === 'canceled' ? 'canceled' : 'stopped';
  j.reason = why;
}

/** One file: re-read the planned groups in it, write their rows (or nothing when stopped meanwhile). */
async function oneFile(j, a, mediaId) {
  const wanted = j.groupsByMedia.get(mediaId);
  const snap = store.switchSnapshot(mediaId);
  if (!snap) return 'gone';
  const { media } = snap;
  const groups = snap.groups.filter((g) => wanted.has(g.id) && g.model === j.libModel && snapSig(media, g) === j.sigs.get(g.id));
  if (!groups.length) return 'changed';     // re-checked meanwhile: the next prepare plans it again
  const statFn = a.fileStat || null;
  const fail = (status) => {
    if (halted(j, a)) return 'stopped';
    const fileSig = fileSigOf(media.filepath, statFn);
    writeRows(database.get(), j.target.libModel, groups.map((g) => ({ groupId: g.id, sig: snapSig(media, g), status, fileSig })));
    return status;
  };
  const kind = store.kindOf(media);
  if (!kind) return fail('unreadable');
  if (!a.fileExists(media.filepath)) return fail('missing');
  let found;
  try {
    found = await a.withEngine(async (eng) => {
      if (halted(j, a)) return null;
      if (Array.isArray(eng.keeperIds) && !eng.keeperIds.includes(j.target.libModel)) {
        throw httpError(409, 'MODEL_NOT_DOWNLOADED', `The ${j.target.label} face model is not loaded.`);
      }
      return reembedGroups({ eng, frames: a.framesOf(eng), media, kind, groups, to: j.target.libModel,
        settings: a.settings, stop: () => j.state !== 'running' || a.lockGen() !== j.gen });
    });
  } catch (err) {
    if (halted(j, a)) return 'stopped';
    if (err && err.code === 'MODEL_NOT_DOWNLOADED') throw err;
    if (err && (err.code === 'FACE_MODELS_MISSING' || err.code === 'FACE_ENGINE_FAILED')) throw err;
    console.warn(`[people pack] could not read a file for the ${j.target.label} model: ${String(err && err.message || err).slice(0, 200)}`);
    return fail('unreadable');
  }
  if (!found || halted(j, a)) return 'stopped';
  const rows = groups.map((g) => {
    const list = found.get(g.id) || [];
    return list.length
      ? { groupId: g.id, sig: snapSig(media, g), status: 'ok', vector: meanVector(list) }
      : { groupId: g.id, sig: snapSig(media, g), status: 'nomatch', fileSig: fileSigOf(media.filepath, statFn) };
  });
  writeRows(database.get(), j.target.libModel, rows);
  return rows.every((r) => r.status === 'ok') ? 'ok' : 'nomatch';
}

async function run(j, a) {
  const off = a.onStop((why) => stop(j, why));
  try {
    for (const mediaId of j.files) {
      if (halted(j, a)) break;
      const res = await oneFile(j, a, mediaId);
      if (res === 'stopped' || j.state !== 'running') break;
      j.done++;
      if (['missing', 'unreadable', 'nomatch', 'gone'].includes(res)) j.skipped[res === 'gone' ? 'missing' : res]++;
      for (const p of j.peopleOf.get(mediaId) || []) {
        p.left--;
        if (p.left === 0) j.peopleDone++;
      }
    }
    if (j.state === 'running') { j.state = 'done'; j.finishedAt = Date.now(); }
  } catch (err) {
    if (j.state === 'running') {
      j.state = 'stopped';
      j.reason = err && err.code === 'MODEL_NOT_DOWNLOADED' ? 'model-missing' : 'failed';
      if (j.reason === 'failed') console.warn(`[people pack] getting fingerprints stopped: ${err && err.stack ? err.stack : err}`);
    }
  } finally {
    off();
  }
}

/** The job as the page sees it, or null. */
function status() {
  const j = job;
  if (!j) return null;
  const message = j.state === 'stopped' || j.state === 'canceled'
    ? (j.reason === 'model-missing' ? `The ${j.target.label} face model is not here any more. Download it again, or choose your own model.` : (STOP_TEXT[j.reason] || STOP_TEXT.failed))
    : null;
  return {
    id: j.id, state: j.state, reason: j.reason || null, message,
    model: j.target.packModel, label: j.target.label,
    files: { done: j.done, total: j.files.length },
    people: { done: j.peopleDone, total: j.peopleTotal },
    skipped: { ...j.skipped },
  };
}

function cancel() {
  if (job && job.state === 'running') stop(job, 'canceled');
  return status();
}

/** Resolves when the running job (if any) has stopped. Tests. */
async function settled() {
  while (job && job.running) await job.running;
}

/**
 * What a prepare needs and (when allowed) start the job. Does not check the
 * library password: the route does that before calling with start true.
 * @param {{ idLists: number[][], targets: object[] (keeperOf), start: boolean }} opts
 * @returns {{ ready, models: [{ id, label, downloaded, files, cached, people }], job }}
 *   files: files still to read; cached: planned groups already in the cache;
 *   people: pack people with enough files for a fingerprint in that model.
 */
function prepare({ idLists, libModel, targets, start = false, opts = {} }) {
  const db = database.get();
  const a = access();
  const keepers = a.keepers() || {};
  const models = [];
  let todoTarget = null;
  for (const t of targets) {
    const plans = plan(db, libModel, idLists);
    const ids = plans.flat().map((g) => g.id);
    const st = cacheState(db, t.libModel, ids, { statFn: a.fileStat || null, ...opts });
    const files = new Set(st.todo.map((id) => st.sigs.get(id).mediaId));
    const k = keepers[t.name];
    const downloaded = k ? k.present !== false : true;
    models.push({ id: t.packModel, label: t.label, downloaded, files: files.size, cached: st.vectors.size + st.failed.size,
      people: plans.filter((p) => p.length).length });
    if (files.size) todoTarget = { t, plans, st, files };
  }
  const ready = !todoTarget;
  if (ready || !start) return { ready, models, job: ready ? null : reuseStatus(todoTarget) };
  const m = models.find((x) => x.id === todoTarget.t.packModel);
  if (!m.downloaded) throw httpError(409, 'MODEL_NOT_DOWNLOADED', `Download the ${todoTarget.t.label} face model first.`, { model: todoTarget.t.name });
  const why = blockedReason(a);
  if (why) throw refuse(why);
  const key = jobKey(todoTarget);
  if (job && job.state === 'running' && job.key === key) return { ready, models, job: status() };
  if (job && job.state === 'running') stop(job, 'canceled');
  startJob(todoTarget, key, a, libModel);
  return { ready, models, job: status() };
}

function jobKey({ t, files }) {
  return `${t.libModel}:${[...files].sort((x, y) => x - y).join(',')}`;
}

/** The running job's status when it is the one this prepare would start, else null. */
function reuseStatus(todo) {
  return job && job.state === 'running' && job.key === jobKey(todo) ? status() : null;
}

function startJob({ t, plans, st }, key, a, libModel) {
  const todo = new Set(st.todo);
  const groupsByMedia = new Map();
  const sigs = new Map();
  for (const id of st.todo) {
    const s = st.sigs.get(id);
    sigs.set(id, s.sig);
    if (!groupsByMedia.has(s.mediaId)) groupsByMedia.set(s.mediaId, new Set());
    groupsByMedia.get(s.mediaId).add(id);
  }
  const files = [...groupsByMedia.keys()].sort((x, y) => x - y);
  const peopleOf = new Map();
  let peopleTotal = 0;
  for (const p of plans) {
    const mine = [...new Set(p.filter((g) => todo.has(g.id)).map((g) => g.mediaId))];
    if (!mine.length) continue;
    peopleTotal++;
    const rec = { left: mine.length };
    for (const mid of mine) { if (!peopleOf.has(mid)) peopleOf.set(mid, []); peopleOf.get(mid).push(rec); }
  }
  const j = { id: ++jobSeq, key, target: t, libModel, gen: a.lockGen(), state: 'running', reason: null,
    files, groupsByMedia, sigs, peopleOf, peopleTotal, peopleDone: 0, done: 0,
    skipped: { missing: 0, unreadable: 0, nomatch: 0 }, startedAt: Date.now() };
  job = j;
  if (!unsubDelete) {
    // "Delete all face data" from anywhere: whatever the job holds is gone.
    unsubDelete = store.onChange((e) => { if (e && e.kind === 'deleteAll' && job) stop(job, 'deleteAll'); });
  }
  j.running = run(j, a).finally(() => { j.running = null; });
  return j;
}

module.exports = {
  plan, cacheState, cachedItems, filesToReadPerPerson, prepare, status, cancel, settled, keeperOf, otherKeeperOf,
  FILE_CAP, FP_MIN_FILES,
  _setAccessForTest(fn) { accessFn = fn || (() => require('../faces/service').instance().exportAccess()); },
  _resetForTest() { if (job && job.state === 'running') stop(job, 'canceled'); job = null; },
};
