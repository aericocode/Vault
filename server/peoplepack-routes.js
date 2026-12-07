/**
 * People pack routes (PEOPLE_PACK_SPEC sections 3.3, 4, 7), mounted at /api.
 *
 * Everything is under /api/, so the vault-lock gate (423) and the CSRF guard
 * in server/index.js cover these routes; server/index.js also mounts
 * bodyErrorHandler for /api/peoplepacks right after the JSON parser, so a
 * body that does not parse (it may hold a password) is never quoted in a log.
 *
 *   GET    /peoplepacks/candidates     the export picker's people
 *   GET    /peoplepacks/password       a suggested password
 *   POST   /peoplepacks/prepare        fingerprints in the other face model: plan, password, start
 *   GET    /peoplepacks/prepare        that job's progress
 *   POST   /peoplepacks/prepare/cancel stop it
 *   POST   /peoplepacks/export         build, lock, Save As
 *   POST   /peoplepacks/import/upload  raw file bytes -> { token }
 *   POST   /peoplepacks/import/open    { token, password } -> preview
 *   GET    /peoplepacks/import/picture/:pictureToken/:index  one person's face picture (JPEG Vault encoded)
 *   POST   /peoplepacks/import/apply   { token, choices, label? }
 *   POST   /peoplepacks/import/cancel  { token }
 *   GET    /peoplepacks                imported packs
 *   GET    /peoplepacks/fingerprints   imported fingerprints, per pack (Settings card)
 *   DELETE /peoplepacks/fingerprints   remove all imported fingerprints (also POST /peoplepacks/fingerprints/remove)
 *   GET    /peoplepacks/fingerprints/check         "Check fingerprints": waiting, progress, pause reason
 *   POST   /peoplepacks/fingerprints/check         start it (or carry on after Pause); 409 + plain message when it cannot
 *   POST   /peoplepacks/fingerprints/check/pause   hold it
 *   POST   /peoplepacks/fingerprints/check/cancel  stop it (what is left keeps waiting)
 *   POST   /peoplepacks/:id/name-sure  { on: boolean }: the pack's "Name sure matches" switch
 *   POST   /peoplepacks/:id/undo-names put back the faces the pack named by itself, switch it off
 *   DELETE /peoplepacks/:id            take a pack out (also POST /peoplepacks/:id/remove)
 *
 * Opening is two steps so the password travels in a JSON body, never in a
 * header or the URL: upload the bytes, get a token, then send the password
 * with the token. The file and the decoded pack stay in memory only
 * (lib/peoplepack/import.js), one at a time, 15 minutes at most, and are
 * dropped when the vault locks. Vault never fetches or sends a pack.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const peoplepack = require('../lib/peoplepack');
const exporter = require('../lib/peoplepack/export');
const otherModel = require('../lib/peoplepack/other-model');
const importer = require('../lib/peoplepack/import');
const fpCheck = require('../lib/peoplepack/fp-check');
const packAuto = require('../lib/faces/pack-auto');

// Which face models are on disk (fingerprints) counts only files whose hash
// this process has checked (lib/faces/download.js): wait for that check, off
// the main thread, before answering about them.
function faceModelsChecked() {
  try { return Promise.resolve(require('../lib/faces/service').instance().verifyModels()).catch(() => {}); } catch { return Promise.resolve(); }
}
const names = require('../lib/share/names');
const gate = require('../lib/share/gate');
const fsBrowse = require('../lib/fs-browse');

const EXT = 'vaultpeople';
const UPLOAD_LIMIT = '256mb';   // lib/peoplepack MAX_FILE: 256 MiB

const PACK_STATUS = {
  PACK_NOT_A_PACK: 400,
  PACK_TOO_BIG: 413,
  PACK_UNSUPPORTED: 400,
  PACK_BAD_PASSWORD_OR_DAMAGED: 400,
  PACK_DAMAGED: 400,
  PACK_NO_PASSWORD: 400,
  PACK_PASSWORD_TOO_SHORT: 400,
  PACK_PASSWORD_TOO_LONG: 400,
  PACK_PASSWORD_BAD_CHARS: 400,
  PACK_INVALID: 400,
  PACK_EMPTY: 400,
  PACK_BUSY: 409,
  PACK_TIMEOUT: 503,
  PACK_WORKER_FAILED: 500,
};

function parseId(v) {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 && n <= 0xFFFFFFFF && /^\d+$/.test(String(v)) ? n : null;
}

function vaultLocked() {
  try { return require('../lib/vault').isLocked(); } catch { return false; }
}

const LOCKED = { error: 'Vault is locked. Unlock it first.', code: 'VAULT_LOCKED' };

function sendError(res, err, { exporting = false } = {}) {
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ error: peoplepack.MESSAGES.PACK_TOO_BIG, code: 'PACK_TOO_BIG' });
  }
  if (err && err.type) return res.status(400).json({ error: 'The request was not valid.', code: 'BAD_INPUT' });
  if (err && (err.code === 'DB_ENCRYPTED' || err.code === 'VAULT_LOCKED' || (!err.status && vaultLocked()))) {
    return res.status(423).json(LOCKED);
  }
  if (err instanceof peoplepack.PackError) {
    // reason is a developer note (never a value from the pack or the password): log only.
    if (err.reason) console.warn(`[people pack] ${err.code}: ${err.reason}`);
    // An export the pack rules refuse is Vault's own fault, not the user's.
    const status = exporting && err.code === 'PACK_INVALID' ? 500 : (PACK_STATUS[err.code] || 500);
    return res.status(status).json({ error: peoplepack.messageFor(err), code: err.code });
  }
  if (err && err.status) {
    const out = { error: err.message, code: err.code };
    // The library password gate (checkLibraryPassword): how long to wait, tries left.
    if (Number.isFinite(err.retryAfterMs)) out.retryAfterMs = err.retryAfterMs;
    if (Number.isFinite(err.attemptsLeft)) out.attemptsLeft = err.attemptsLeft;
    // Fingerprints in the other face model (NEED_PREPARE, MODEL_NOT_DOWNLOADED): how many files, which keeper.
    if (Number.isFinite(err.toRead)) out.toRead = err.toRead;
    if (typeof err.model === 'string') out.model = err.model;
    return res.status(err.status).json(out);
  }
  console.error(`[people pack] ${err && err.stack ? err.stack : err}`);
  return res.status(500).json({ error: 'Something went wrong with the people pack. See the server log.' });
}

const h = (fn, opts) => async (req, res) => {
  try {
    const out = await fn(req, res);
    if (out !== undefined && !res.headersSent) res.json(out);
  } catch (err) {
    if (!res.headersSent) sendError(res, err, opts);
  }
};

/** A body that does not parse never reaches Express's default handler (which may quote it). */
function bodyErrorHandler(err, req, res, next) {
  if (!err) return next();
  sendError(res, err);
}

const body = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) && !Buffer.isBuffer(req.body) ? req.body : {});

function bad(message, code = 'BAD_REQUEST') {
  return Object.assign(new Error(message), { status: 400, code });
}

/** The password from a body: text, else a 400 with the pack's own message. */
function passwordOf(b) {
  if (typeof b.password !== 'string' || !b.password) {
    throw Object.assign(new Error(peoplepack.MESSAGES.PACK_NO_PASSWORD), { status: 400, code: 'PACK_NO_PASSWORD' });
  }
  return b.password;
}

/**
 * The password for a new pack, checked by the sealing rules (format.js
 * passwordBytes) before the pack is built, so a short password is what the
 * user hears about even when the pack would be empty too.
 */
function sealPasswordOf(b) {
  const password = passwordOf(b);
  const s = password.normalize('NFC').trim();
  const fail = (code) => new peoplepack.PackError(code, peoplepack.MESSAGES[code]);
  if (!s) throw fail('PACK_NO_PASSWORD');
  if (/\p{Cc}/u.test(s)) throw fail('PACK_PASSWORD_BAD_CHARS');
  const chars = [...s].length;
  if (chars > peoplepack.PASSWORD_MAX) throw fail('PACK_PASSWORD_TOO_LONG');
  if (chars < peoplepack.PASSWORD_MIN) throw fail('PACK_PASSWORD_TOO_SHORT');
  return password;
}

/**
 * Face fingerprints are biometric data: on a password-protected library a
 * pack with fingerprints needs the library password again (spec pick 8),
 * checked through the Share privately gate (lib/share/gate.js: 5 wrong
 * tries in a row, then a minute's wait; the count is shared with Share
 * privately's password routes, so trying here does not buy more guesses).
 * Checked before anything is built. The candidate is never logged or put
 * in an error. Unprotected libraries pass with nothing.
 *   missing  401 NEED_LIBRARY_PASSWORD
 *   wrong    403 WRONG_LIBRARY_PASSWORD
 *   too many 429 GATE_LOCKED (the gate's own message, retryAfterMs)
 */
const NEED_LIBRARY_PASSWORD = 'Type your library password to put face fingerprints in a pack.';
const WRONG_LIBRARY_PASSWORD = 'That is not your library password.';
function wantsFingerprints(mode) {
  return !(mode === undefined || mode === 'none' || (Array.isArray(mode) && !mode.length));
}
const GRANT_BUSY = 'Another save is using this library password check. Finish or cancel it, then try again.';
/**
 * -> null: nothing to check (no fingerprints, or no library password);
 *    { grant }: a live grant for these people and models (prepare: it goes
 *      on, the same token comes back, its lifetime unchanged);
 *    { claim }: export only (claim: true): the grant, held for this export
 *      alone until it settles (consumeGrant / releaseGrant);
 *    { checked: true }: the password was typed and passed just now.
 * A grant is never renewed here: only { checked } may lead to issueGrant.
 */
function checkLibraryPassword(b, mode, { grantKey = null, claim = false } = {}) {
  if (!wantsFingerprints(mode) || !gate.required()) return null;
  const typed = typeof b.libraryPassword === 'string' && b.libraryPassword !== '';
  // A prepare that already checked the password for these people and models.
  if (grantKey && typeof b.fingerprintGrant === 'string') {
    if (!claim) {
      if (grantLive(b.fingerprintGrant, grantKey)) return { grant: b.fingerprintGrant };
    } else {
      const c = claimGrant(b.fingerprintGrant, grantKey);
      if (c && !c.busy) return { claim: c };
      // Held by an export still in flight: single use, so not a second time.
      if (c && c.busy && !typed) throw Object.assign(new Error(GRANT_BUSY), { status: 409, code: 'GRANT_BUSY' });
    }
  }
  const candidate = typeof b.libraryPassword === 'string' ? b.libraryPassword : '';
  try {
    gate.check(candidate);
  } catch (err) {
    if (err.code === 'GATE_NEEDED') throw Object.assign(new Error(NEED_LIBRARY_PASSWORD), { status: 401, code: 'NEED_LIBRARY_PASSWORD' });
    if (err.code === 'GATE_WRONG') {
      throw Object.assign(new Error(WRONG_LIBRARY_PASSWORD), { status: 403, code: 'WRONG_LIBRARY_PASSWORD', attemptsLeft: err.attemptsLeft });
    }
    if (err.code === 'GATE_LOCKED') throw Object.assign(new Error(err.message), { status: 429, code: 'GATE_LOCKED', retryAfterMs: err.retryAfterMs });
    throw err;
  }
  return { checked: true };
}

/*
 * ASKED ONCE FOR PREPARE AND SAVE. Fingerprints in the other face model need
 * a prepare (lib/peoplepack/other-model.js re-reads files), and the library
 * password is checked there, before any file is read. A prepare that passed
 * the check answers a grant: a random token bound to exactly those people and
 * face models, kept in memory only, good for 15 minutes, dropped when the
 * vault locks and used up when a pack is written. The page keeps it in the
 * window's memory and sends it with the export instead of the password, so
 * the user types the password once. Anything else (other people, other
 * models, an old or used token) needs the password again.
 *
 * A grant proves the password was typed at one moment: its 15 minutes run
 * from that check and are never extended. A prepare that presents a live
 * grant goes on and gets the same token back (same expiry); only a real
 * password check issues a token, and a new one revokes every older token
 * (one live grant at a time). Export claims the grant when it accepts it, so
 * a second export with the same token while the first is in flight gets 409
 * GRANT_BUSY; a written pack uses it up, anything else (canceled, bad path,
 * write failed, an error, the page gone) gives it back for another try inside
 * the same 15 minutes. A pack is only written while its export still holds
 * the claim (a lock or a newer grant in the meantime: nothing is written).
 */
const GRANT_TTL_MS = 15 * 60 * 1000;
let clock = Date.now;   // tests set their own (_setGrantClockForTest)
// token -> { key, until, claim: handle | null, revoked }
const grants = new Map();

function grantKeyOf(personIds, codes) {
  const ids = Array.isArray(personIds) ? [...new Set(personIds)].sort((a, b) => a - b) : [];
  return crypto.createHash('sha256').update(JSON.stringify([ids, [...codes].sort()])).digest('hex');
}
/** Only after a password check passed. Older tokens: dropped (held by an export in flight: revoked, dropped when it settles). */
function issueGrant(key) {
  for (const [t, g] of grants) {
    if (g.claim) g.revoked = true;
    else grants.delete(t);
  }
  const token = crypto.randomBytes(24).toString('base64url');
  grants.set(token, { key, until: clock() + GRANT_TTL_MS, claim: null, revoked: false });
  return token;
}
/** Issued, not revoked, inside its 15 minutes, for exactly this key (held by an export or not). */
function grantLive(token, key) {
  const g = grants.get(token);
  if (!g || g.revoked) return false;
  if (g.until <= clock()) { if (!g.claim) grants.delete(token); return false; }
  return g.key === key;
}
/** -> a handle this export holds, { busy: true } when another export holds it, or null. */
function claimGrant(token, key) {
  if (!grantLive(token, key)) return null;
  const g = grants.get(token);
  if (g.claim) return { busy: true };
  const handle = { token, entry: g };
  g.claim = handle;
  return handle;
}
function ownsGrant(handle) {
  return !!handle && grants.get(handle.token) === handle.entry && handle.entry.claim === handle;
}
/** May this export still write with it: its own claim, not dropped by a lock, not revoked. */
function holdsGrant(handle) {
  return ownsGrant(handle) && !handle.entry.revoked;
}
/** Not saved: free for another try, unless it ran out or was revoked meanwhile. */
function releaseGrant(handle) {
  if (!ownsGrant(handle)) return;
  if (handle.entry.revoked || handle.entry.until <= clock()) grants.delete(handle.token);
  else handle.entry.claim = null;
}
/** A pack was written: used up. */
function consumeGrant(handle) {
  if (ownsGrant(handle)) grants.delete(handle.token);
}
function dropGrants() { grants.clear(); }

/** The fingerprints option as pack model codes, or [] (none); null when it cannot be read (buildPack says why). */
function codesOf(mode) {
  if (!wantsFingerprints(mode)) return [];
  try { return exporter.fingerprintTargets(mode); } catch { return null; }
}

/**
 * The path the Save As window printed, if Vault will write a pack there:
 * Windows, one line, an absolute drive or UNC path ending in .vaultpeople;
 * elsewhere the same checks as a playlist (lib/fs-browse.js) with this ending.
 */
function checkPackPath(raw, platform = process.platform) {
  if (platform !== 'win32') return fsBrowse.checkSavePath(raw, { exts: [`.${EXT}`] });
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 32767) return null;
  if (/[\u0000-\u001f]/.test(raw)) return null;
  if (!/^(?:[A-Za-z]:\\|\\\\[^\\])/.test(raw) || !path.win32.isAbsolute(raw)) return null;
  if (path.win32.extname(raw).toLowerCase() !== `.${EXT}`) return null;
  return raw;
}

function writePack(target, buf) {
  if (process.platform === 'win32') fs.writeFileSync(target, buf);
  else fsBrowse.writePlaylistFile(target, buf);   // no link followed, no FIFO, this user's file only
}

/**
 * @param {object} deps
 * @param {(res, name: string, onClose: Function) => void} deps.saveDialog
 *   opens the Save As window (server/index.js spawnPicker with SAVER_PS1);
 *   onClose({ code, out, errOut, finish }) like the playlist export
 * @param {string} deps.pickCancel what the window prints when dismissed
 */
function buildRouter({ saveDialog, pickCancel = 'PICK_CANCEL' } = {}) {
  const router = express.Router();
  let dialog = saveDialog;

  // The decoded pack and the fingerprint grants never outlive a lock (the
  // faces service stops a running prepare itself: exportAccess onStop).
  try { require('../lib/vault').onChange((e) => { if (e === 'locked') { importer.dropPending(); dropGrants(); } }); } catch { /* no vault in some tests */ }

  // fingerprints.needsLibraryPassword: export with fingerprints asks for libraryPassword (checkLibraryPassword).
  router.get('/peoplepacks/candidates', h(async () => {
    await faceModelsChecked();
    const out = await exporter.candidates();
    out.fingerprints.needsLibraryPassword = gate.required();
    return out;
  }));

  router.get('/peoplepacks/password', h((req, res) => {
    res.set('Cache-Control', 'no-store');
    return { password: names.randomPassword() };
  }));

  /*
   * Fingerprints in the face model the library is not on (other-model.js).
   *   POST /peoplepacks/prepare { personIds, models: [pack model code] | 'both' | 'mine', libraryPassword? }
   *     -> { ready, models: [{ id, label, downloaded, files, cached, people }], job, started, grant?, needsDownload? }
   *     ready: every chosen person's vectors in those models are in the
   *     cache (export can seal now). Otherwise, with the model on disk, the
   *     library password is checked (401 / 403 / 429 as for export) and the
   *     job starts (or the running one for the same files is reused);
   *     without the model on disk nothing starts and needsDownload names the
   *     keeper ('ir50' | 'ir101') for the page's consent + download flow.
   *     409 MODEL_SWITCH_RUNNING / MIGRATE_RUNNING / FACES_OFF refuse a start.
   *   GET  /peoplepacks/prepare        -> { job } (status, or null)
   *   POST /peoplepacks/prepare/cancel -> { job }
   * job: { id, state 'running'|'done'|'stopped'|'canceled', reason, message,
   *   model, label, files: { done, total }, people: { done, total },
   *   skipped: { missing, unreadable, nomatch } }
   */
  router.post('/peoplepacks/prepare', h(async (req) => {
    await faceModelsChecked();
    const b = body(req);
    const idLists = exporter.pooledPeople(b.personIds);
    const codes = exporter.fingerprintTargets(b.models === undefined ? 'none' : b.models);
    if (!codes.length) throw bad('Choose at least one face model.');
    const fm = exporter.fingerprintModel();
    const targets = codes.filter(c => c !== fm.packModel).map(c => otherModel.keeperOf(c));
    const planned = otherModel.prepare({ idLists, libModel: fm.libModel, targets, start: false });
    const missing = planned.models.find(m => m.files > 0 && !m.downloaded);
    if (missing) {
      return { ...planned, started: false, needsDownload: targets.find(t => t.packModel === missing.id).name };
    }
    const key = grantKeyOf(b.personIds, codes);
    let grant;
    if (gate.required()) {
      // Before any file is read: prepare is the expensive, sensitive step.
      // A live grant goes on with the same token (never a new one or a longer one).
      const ok = checkLibraryPassword(b, codes, { grantKey: key });
      grant = ok && ok.grant ? ok.grant : issueGrant(key);
    }
    if (planned.ready) return { ...planned, started: false, ...(grant ? { grant } : {}) };
    const out = otherModel.prepare({ idLists, libModel: fm.libModel, targets, start: true });
    return { ...out, started: true, ...(grant ? { grant } : {}) };
  }));

  router.get('/peoplepacks/prepare', h((req, res) => {
    res.set('Cache-Control', 'no-store');
    return { job: otherModel.status() };
  }));

  router.post('/peoplepacks/prepare/cancel', h(() => ({ job: otherModel.cancel() })));

  /*
   * { personIds, options: { details, studios, label, fingerprints: 'none' | [pack model code] ('mine', 'both' too), pictures?: boolean },
   *   password, libraryPassword? | fingerprintGrant?, path? }
   * -> { path, counts } | { canceled: true } | { fallback: true, ... } (off
   * Windows with no desktop dialog: the page opens Vault's own folder
   * browser, then sends the same body again with path).
   * counts.models: per face model { id, label, mine, people, none, unreadable }.
   * counts.pictures: face pictures in the pack (options.pictures; 400 TOO_BIG
   * when the chosen people with pictures would not fit one 256 MB file).
   * 409 NEED_PREPARE: fingerprints in the other model are not all read yet
   * (run prepare; export never re-reads files itself).
   * The pack is built and locked first, so a short password or an empty pack
   * is answered before any window opens.
   */
  router.post('/peoplepacks/export', h(async (req, res) => {
    const b = body(req);
    const password = sealPasswordOf(b);
    const o = b.options && typeof b.options === 'object' ? b.options : {};
    const codes = codesOf(o.fingerprints);
    const grantKey = codes && codes.length ? grantKeyOf(b.personIds, codes) : null;
    const access = checkLibraryPassword(b, o.fingerprints, { grantKey, claim: true });
    // A grant is held from here until this export settles: used up by a
    // written pack, given back by anything else. Every way out ends the
    // response, so 'close' covers errors, 423, cancel, the save window's own
    // answers and a page that went away.
    const held = access && access.claim ? access.claim : null;
    let settled = false;
    const settle = (written) => {
      if (!held || settled) return;
      settled = true;
      if (written) consumeGrant(held); else releaseGrant(held);
    };
    if (held) res.once('close', () => settle(false));
    try {
      return await exportPack(res, b, password, o, held, settle);
    } catch (err) {
      settle(false);
      throw err;
    }
  }, { exporting: true }));

  async function exportPack(res, b, password, o, held, settle) {
    const built = exporter.buildPack({
      personIds: b.personIds,
      details: o.details === undefined ? false : o.details,
      studios: o.studios === undefined ? false : o.studios,
      label: o.label === undefined || o.label === '' ? null : o.label,
      fingerprints: o.fingerprints === undefined ? 'none' : o.fingerprints,
      pictures: o.pictures === undefined ? false : o.pictures,
    });
    // Face pictures (off unless asked): the size is checked first (400
    // TOO_BIG before any crop is read), then the sender's own crops are
    // decoded with the pinned decoder and go in as raw 96 x 96 RGB.
    await exporter.addPictures(built, { isLocked: vaultLocked });
    if (vaultLocked()) return res.status(423).json(LOCKED);
    const sealed = await peoplepack.sealPack(built.pack, password);
    if (vaultLocked()) return res.status(423).json(LOCKED);
    const counts = built.counts;

    const save = (raw, finish) => {
      const target = checkPackPath(raw);
      if (!target) return finish(400, { error: 'Vault cannot save a people pack there. Choose a folder you can write to and a name ending in .vaultpeople.', code: 'BAD_PATH' });
      if (vaultLocked()) return finish(423, LOCKED);
      // The grant this export accepted must still be its own (not dropped by a
      // lock, revoked, or given back because the page went away).
      if (held && !holdsGrant(held)) return finish(401, { error: NEED_LIBRARY_PASSWORD, code: 'NEED_LIBRARY_PASSWORD' });
      try { writePack(target, sealed); } catch (err) {
        return finish(500, { error: `Vault could not write the people pack (${err.code || 'error'}).`, code: 'WRITE_FAILED' });
      }
      settle(true);   // used up
      return finish(200, { path: target, counts });
    };
    // Any answer but a written pack gives the grant back (settle is once only).
    const settleThen = (finish) => (status, out) => { settle(false); return finish(status, out); };

    if (process.platform !== 'win32' && b.path !== undefined) {
      return save(b.path, settleThen((status, out) => res.status(status).json(out)));
    }
    const name = `${names.randomArchiveName()}.${EXT}`;
    dialog(res, name, ({ code, out, errOut, finish: rawFinish }) => {
      const finish = settleThen(rawFinish);
      try {
        const raw = process.platform === 'win32' ? String(out || '').trim() : String(out || '').replace(/\r?\n$/, '');
        if (raw === pickCancel) return finish(200, { canceled: true });
        if (!raw) {
          console.warn('[people pack] save window failed:', (String(errOut || '').trim() || `exit ${code}, no output`).split('\n')[0]);
          return finish(500, { error: 'The save window did not work. Try again.' });
        }
        return save(raw, finish);
      } catch (err) {
        console.warn('[people pack] could not save:', err && err.message);
        return finish(500, { error: 'Vault could not save the people pack. See the server log.' });
      }
    });
    return undefined;
  }

  // Raw bytes (send Content-Type application/octet-stream), 256 MB at most.
  router.post('/peoplepacks/import/upload', express.raw({ type: () => true, limit: UPLOAD_LIMIT }), h((req) => {
    // The body can take a while to arrive: a vault that locked meanwhile keeps nothing.
    if (vaultLocked()) { const e = new Error('locked'); e.code = 'VAULT_LOCKED'; throw e; }
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw bad('That file is empty.', 'PACK_NOT_A_PACK');
    return { token: importer.holdUpload(req.body), size: req.body.length };
  }));

  // { token, password } -> { token, preview }. A wrong password keeps the file for another try.
  router.post('/peoplepacks/import/open', h(async (req) => {
    const b = body(req);
    const password = passwordOf(b);
    const held = importer.pending(b.token);
    if (!held.bytes) throw bad('This people pack is already open.', 'ALREADY_OPEN');
    const pack = await peoplepack.openPack(held.bytes, password);
    if (vaultLocked()) { importer.dropPending(); const e = new Error('locked'); e.code = 'VAULT_LOCKED'; throw e; }
    const opened = importer.setOpened(b.token, pack);
    // Kept with the pack: apply checks the choices against what was shown.
    // Compared in slices (the event loop keeps serving playback meanwhile).
    opened.previewing = importer.previewAsync(pack);
    opened.preview = await opened.previewing;
    if (vaultLocked()) { importer.dropPending(); const e = new Error('locked'); e.code = 'VAULT_LOCKED'; throw e; }
    // Each person row with a picture gets its image URL: the picture token
    // (good for nothing else) and the row's index, both server-issued.
    for (const row of opened.preview.people) row.pictureUrl = row.picture ? importer.pictureUrl(opened, row.index) : null;
    return { token: b.token, preview: opened.preview };
  }));

  /*
   * The look step's face pictures. A GET so the page can use a plain <img>:
   * the token in the path is the open pack's picture token, which reads
   * these pictures and nothing else (it cannot open, apply or cancel the
   * pack), dies with the pack (15 minutes, lock, a new upload, apply) and is
   * compared in constant time. The answer is always a JPEG Vault's own
   * encoder made from the pack's raw pixels: image/jpeg, nosniff (global),
   * never stored by the browser. The lock gate covers it like every /api
   * route.
   */
  router.get('/peoplepacks/import/picture/:pictureToken/:index', h((req, res) => {
    const index = /^\d{1,5}$/.test(String(req.params.index)) ? Number(req.params.index) : NaN;
    if (!Number.isInteger(index)) throw bad('bad index', 'BAD_ID');
    const jpeg = importer.pictureJpeg(String(req.params.pictureToken), index);
    res.set('Content-Type', 'image/jpeg');
    res.set('Cache-Control', 'no-store');
    res.end(jpeg);
  }));

  /*
   * { token, choices: { people?, studios?, keepFingerprints?, keepPictures? }, label? } -> { packId, label, counts }
   * counts.pictures: face pictures stored (only for people with no face or picture of their own).
   * The names, studios, memberships and the fingerprints (as 'pending',
   * never compared) are stored in one transaction, the pack is let go, and
   * the answer comes at once. Nothing starts in the background: the
   * fingerprints wait (counts.fingerprintsWaiting) for "Check fingerprints"
   * (/peoplepacks/fingerprints/check).
   */
  router.post('/peoplepacks/import/apply', h(async (req) => {
    const b = body(req);
    const held = importer.pending(b.token);
    if (!held.pack) throw bad('Type the password for this people pack first.', 'NOT_OPEN');
    // Claimed before the first await: a second click while this one waits is refused.
    if (held.applying) {
      throw Object.assign(new Error('This people pack is already being added.'), { status: 409, code: 'ALREADY_APPLYING' });
    }
    held.applying = true;
    // Dropped or replaced meanwhile (a lock, a new upload, Cancel): 410, nothing written.
    const check = () => {
      if (vaultLocked()) { importer.dropPending(); const e = new Error('locked'); e.code = 'VAULT_LOCKED'; throw e; }
      if (importer.pending(b.token) !== held) throw Object.assign(new Error('This people pack is no longer open. Choose the file again.'), { status: 410, code: 'PACK_EXPIRED' });
    };
    try {
      let shown = held.preview;
      if (!shown) {
        shown = await (held.previewing || importer.previewAsync(held.pack));
        check();
      }
      // Face pictures are encoded first, in batches between turns of the event loop; then one transaction.
      const out = await importer.applyAsync(held.pack, b.choices === undefined ? {} : b.choices, { label: b.label, preview: shown, check });
      importer.dropPending(b.token);   // a second click finds no pack
      return out;
    } finally {
      held.applying = false;   // a refusal (a bad choice, a name taken) leaves the pack open for another try
    }
  }));

  router.post('/peoplepacks/import/cancel', h((req) => {
    importer.dropPending(typeof body(req).token === 'string' ? body(req).token : null);
    return { ok: true };
  }));

  router.get('/peoplepacks', h(() => importer.listPacks()));

  // Before /peoplepacks/:id, so these names are never read as an id.
  router.get('/peoplepacks/fingerprints', h(() => importer.fingerprintsSummary()));
  const removeAll = h(() => importer.removeAllFingerprints());
  router.delete('/peoplepacks/fingerprints', removeAll);
  router.post('/peoplepacks/fingerprints/remove', removeAll);

  // "Check fingerprints" (lib/peoplepack/fp-check.js): only ever on these requests.
  router.get('/peoplepacks/fingerprints/check', h(() => fpCheck.status()));
  router.post('/peoplepacks/fingerprints/check', h(() => fpCheck.start()));
  router.post('/peoplepacks/fingerprints/check/pause', h(() => fpCheck.pause()));
  router.post('/peoplepacks/fingerprints/check/cancel', h(() => fpCheck.cancel()));

  // "Name sure matches" (lib/faces/pack-auto.js): the pack's switch, and Undo these names.
  router.post('/peoplepacks/:id/name-sure', h((req) => {
    const id = parseId(req.params.id);
    if (!id) throw bad('bad id', 'BAD_ID');
    const on = body(req).on;
    if (typeof on !== 'boolean') throw bad('on must be true or false', 'BAD_INPUT');
    return packAuto.setNameSure(id, on);
  }));
  router.post('/peoplepacks/:id/undo-names', h((req) => {
    const id = parseId(req.params.id);
    if (!id) throw bad('bad id', 'BAD_ID');
    return packAuto.undoNames(id);
  }));

  const takeOut = h((req) => {
    const id = parseId(req.params.id);
    if (!id) throw bad('bad id', 'BAD_ID');
    return importer.removePack(id);
  });
  router.delete('/peoplepacks/:id', takeOut);
  router.post('/peoplepacks/:id/remove', takeOut);

  // Body-parser failures on these routes (413 from the raw parser) as JSON.
  router.use((err, req, res, next) => {
    if (!/^\/peoplepacks(\/|$)/.test(req.path)) return next(err);
    sendError(res, err);
  });

  router._setSaveDialogForTest = (fn) => { dialog = fn || saveDialog; };
  return router;
}

module.exports = {
  buildRouter, bodyErrorHandler, checkPackPath, PACK_STATUS, GRANT_TTL_MS,
  /** Tests: the grant clock (expiry without waiting); null for the real one. */
  _setGrantClockForTest: (fn) => { clock = fn || Date.now; },
};
