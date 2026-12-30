/**
 * Tag clean-up routes (lib/tag-tidy.js), mounted at /api.
 *
 *   GET  /api/tags/tidy                    { state, progress?, autoSpelling, moreGroups, counts, groups }
 *   POST /api/tags/merge { tags, keep }    { mergeId, keep, undo, files, job? }
 *   GET  /api/tags/merges?q&offset         { total, merges: [{ id, kind, from, to, files, createdAt }] }
 *   POST /api/tags/merges/:id/split        { undo, files, job? }
 *   POST /api/tags/undo { token }          { files, job? }     409 UNDO_STALE
 *   POST /api/tags/apart { tags }          { id, tags, undo }
 *   GET  /api/tags/apart                   { total, apart: [{ id, tags, source, createdAt }] }
 *   POST /api/tags/apart/remove { id }     { ok, undo }
 *   GET  /api/tags?q&offset&limit          { total, tags: [{ tag, files, own }], state, mergedInto? }
 *   GET  /api/tags/job                     { running, kind, done, total }
 *   POST /api/tags/settings { mergeTagSpellings }
 *   GET  /api/media/:id/tags               { own, ai, removed }
 *   POST /api/media/:id/tags { op, tag }   { own, ai, removed, row }
 *
 * Everything is under /api: the vault-lock gate (423), the Host and Fetch
 * Metadata checks and the CSRF guard in server/index.js cover these routes,
 * and the JSON body is the app's 2 MB parser.
 */

const express = require('express');
const database = require('../lib/database');
const tidy = require('../lib/tag-tidy');

function parseId(v) {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 && n <= 0xFFFFFFFF && /^\d+$/.test(String(v)) ? n : null;
}

function vaultLocked() {
  try { return require('../lib/vault').isLocked(); } catch { return false; }
}

function sendError(res, err) {
  if (err && (err.code === 'DB_ENCRYPTED' || err.code === 'VAULT_LOCKED' || (!err.status && vaultLocked()))) {
    return res.status(423).json({ error: 'Vault is locked. Unlock it first.', code: 'VAULT_LOCKED' });
  }
  if (err && err.status) return res.status(err.status).json({ error: err.message, code: err.code });
  console.error(`[tags] ${err && err.stack ? err.stack : err}`);
  return res.status(500).json({ error: 'Tags could not do that.' });
}

const h = (fn) => async (req, res) => {
  try {
    const out = await fn(req, database.get());
    if (out !== undefined && !res.headersSent) res.json(out);
  } catch (err) {
    if (!res.headersSent) sendError(res, err);
  }
};

function idParam(req, res, next) {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'bad id', code: 'BAD_ID' });
  req.sid = id;
  next();
}

const body = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});

function bad(message, code = 'BAD_REQUEST') {
  return Object.assign(new Error(message), { status: 400, code });
}

/** q, offset and limit of a list request. */
function page(req) {
  const query = req.query || {};
  const q = query.q === undefined ? '' : query.q;
  if (typeof q !== 'string' || q.length > 200) throw bad('q must be a short text', 'BAD_QUERY');
  const int = (v, name, fallback, min, max) => {
    if (v === undefined || v === '') return fallback;
    if (typeof v !== 'string' || !/^\d{1,9}$/.test(v)) throw bad(`${name} must be a whole number`, 'BAD_QUERY');
    const n = Number(v);
    if (n < min || n > max) throw bad(`${name} must be ${min} to ${max}`, 'BAD_QUERY');
    return n;
  };
  return {
    q,
    offset: int(query.offset, 'offset', 0, 0, 100000000),
    limit: int(query.limit, 'limit', tidy.PAGE, 1, tidy.PAGE_MAX),
  };
}

function buildRouter() {
  const router = express.Router();

  router.get('/tags/tidy', h((req, db) => tidy.tidy(db)));
  router.get('/tags/job', h((req, db) => tidy.jobStatus(db)));
  router.get('/tags', h((req, db) => tidy.listTags(db, page(req))));

  router.post('/tags/merge', h((req, db) => tidy.merge(db, body(req))));
  router.get('/tags/merges', h((req, db) => tidy.listMerges(db, page(req))));
  router.post('/tags/merges/:id/split', idParam, h((req, db) => tidy.split(db, req.sid)));

  router.post('/tags/undo', h((req, db) => tidy.undo(db, body(req).token)));

  router.get('/tags/apart', h((req, db) => tidy.listApart(db)));
  router.post('/tags/apart', h((req, db) => tidy.keepApart(db, body(req))));
  router.post('/tags/apart/remove', h((req, db) => {
    const id = body(req).id;
    if (!Number.isInteger(id) || id <= 0 || id > 0xFFFFFFFF) throw bad('bad id', 'BAD_ID');
    return tidy.removeApart(db, id);
  }));

  router.post('/tags/settings', h((req, db) => {
    // Switched on: the library's spelling merges start at once, in the background.
    const out = tidy.setAutoSpelling(body(req).mergeTagSpellings, db);
    return { ...out, autoSpelling: out.mergeTagSpellings };
  }));

  router.get('/media/:id/tags', idParam, h((req, db) => {
    const out = tidy.fileTags(db, req.sid);
    if (!out) throw Object.assign(new Error('not found'), { status: 404, code: 'NOT_FOUND' });
    return out;
  }));
  router.post('/media/:id/tags', idParam, h((req, db) => {
    const b = body(req);
    const out = tidy.fileOp(db, req.sid, b.op, b.tag);
    // An edited tag should re-rank in semantic search, as an edit of the other fields does.
    try { require('../lib/embeddings').invalidateCache(); } catch { /* search still works */ }
    return { ...out, row: database.getById(req.sid) };
  }));

  return router;
}

module.exports = { buildRouter };
