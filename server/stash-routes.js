/**
 * Import from Stash routes (STASH_IMPORT_SPEC), mounted at /api. The work is
 * in lib/stash/ (job.js drives it); this file is the HTTP side.
 *
 *   GET  /api/stash/find            Stash on this computer -> { found: [...] }
 *   POST /api/stash/pick            the file picker (a database or a backup zip)
 *                                   -> { picked } | { canceled } | { fallback, ... }
 *   POST /api/stash/open  { from: 'found', index? } | { from: 'picked' }
 *                                   start the Look -> { job }
 *   GET  /api/stash/job             -> { job } (null when none)
 *   POST /api/stash/apply { options }  start the Add -> { job }
 *   POST /api/stash/add-missing { faces?: boolean }  add the not-in-Vault files
 *                                   that are on this computer (no AI scan; face
 *                                   search of them only with faces: true), then
 *                                   look again -> { job }
 *   POST /api/stash/mapping { from, to }  Stash's folder `from` is the folder
 *                                   `to` here (to: null forgets it); look again -> { job }
 *   POST /api/stash/look            look again -> { job }
 *   GET  /api/stash/imports         the Stash imports Vault remembers -> { imports: [...] }
 *   POST /api/stash/takeout/preview { source }  what Take out would remove and keep
 *                                   (writes nothing) -> { job } (state previewing)
 *   POST /api/stash/takeout { source }  take that import back out -> { job } (state takingOut)
 *   POST /api/stash/cancel { id? }  -> { job }
 *   POST /api/stash/close  { id? }  forget the open library -> { ok: true }
 *                                   (with id: only when the job is still that one)
 *   Typed paths (mapping `to`, the fallback pick `path`) lose one pair of
 *   wrapping quotes first (Windows "Copy as path"), then get every check.
 *
 * Where paths come from: only from Stash's own config (find) and from the
 * picker's output. On Windows no route takes a path from the page: open
 * names "the one found" (by its number in the last find) or "the one
 * picked". Off Windows with no desktop dialog the pick route answers
 * { fallback: true, ... }, the page opens Vault's own folder browser and
 * sends the chosen path back as { path } to the same route, where it gets the
 * same checks as a picker's (playlist-import-routes checkPickedPath). The one
 * other path from the page is a folder placed by hand (POST mapping `to`,
 * from the folder picker, Vault's own browser or typed): the same check, and
 * it must be a folder that is there. It is only ever read (files under it are
 * looked for and, on "Add them to Vault", recorded in place like Add files).
 *
 * Every route sits behind the server's global guards: the Host allowlist,
 * Fetch Metadata, the cross-origin write check and the lock gate (423 while
 * locked) run before any /api route. A lock also stops a running job and
 * closes the Stash library (vault onChange below).
 */

'use strict';

const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const job = require('../lib/stash/job');
job.setPeopleHandler(require('../lib/stash/people').importPeople);   // people + their files (lib/stash/people.js)
const { findStash, sweepStaleTemp } = require('../lib/stash/source');
const { checkPickedPath } = require('./playlist-import-routes');
const { lookablePath, uncHost } = require('../lib/stash/paths');

// Its own remembered folder in the Windows file dialog (IFileDialog::SetClientGuid). Never change it.
const STASH_PICKER_CLIENT_GUID = '7d3e5b2a-41c9-4f0e-8b6d-2a9c1e4f7b30';

const NATIVE_SPEC = {
  mode: 'file', key: 'stash', title: 'Choose your Stash library',
  filter: { label: 'Stash library', exts: ['sqlite', 'zip'] },
};

function pickerBody(pickCancel) {
  return `        string[] specs = new string[] {
          "Stash library (stash-go.sqlite, backup .zip)", "*.sqlite;*.sqlite.*;*.sqlite3;*.db;*.zip",
          "All files (*.*)", "*.*" };
        IntPtr types = Marshal.AllocCoTaskMem(IntPtr.Size * specs.Length);
        IntPtr[] strs = new IntPtr[specs.Length];
        try {
          for (int i = 0; i < specs.Length; i++) {
            strs[i] = Marshal.StringToCoTaskMemUni(specs[i]);
            Marshal.WriteIntPtr(types, i * IntPtr.Size, strs[i]);
          }
          dlg.SetFileTypes((uint)(specs.Length / 2), types);
          dlg.SetFileTypeIndex(1);
          // FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST | FOS_FILEMUSTEXIST
          dlg.SetOptions(0x40 | 0x800 | 0x1000);
          dlg.SetTitle("Choose your Stash library (stash-go.sqlite or a backup zip)");
          dlg.SetOkButtonLabel("Open");
          uint hr = dlg.Show(owner);
          if (hr != 0) return "${pickCancel}";    // dismissed / closed
          IShellItem item; dlg.GetResult(out item);
          return GetPath(item);
        } finally {
          for (int i = 0; i < strs.Length; i++) if (strs[i] != IntPtr.Zero) Marshal.FreeCoTaskMem(strs[i]);
          Marshal.FreeCoTaskMem(types);
        }
`;
}

const STATUS = {
  STASH_BUSY: 409, STASH_NO_JOB: 409, STASH_NO_PLAN: 409, STASH_NOT_FOUND: 404,
};

function sendErr(res, err) {
  if (err && err.type) return res.status(400).json({ error: 'The request was not valid.', code: 'BAD_INPUT' });
  if (err && err.status && err.code) return res.status(err.status).json({ error: err.message, code: err.code });
  if (err && typeof err.code === 'string' && err.code.startsWith('STASH_')) {
    return res.status(STATUS[err.code] || 400).json({ error: err.message, code: err.code });
  }
  console.error(`[stash import] ${err && err.stack ? err.stack : err}`);
  return res.status(500).json({ error: 'Something went wrong while importing from Stash. See the server log.' });
}

const h = (fn) => async (req, res) => {
  try {
    const out = await fn(req, res);
    if (out !== undefined && !res.headersSent) res.json(out);
  } catch (err) {
    if (!res.headersSent) sendErr(res, err);
  }
};

const body = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});

/**
 * A typed path as Windows "Copy as path" gives it: "D:\Media" with the
 * quotes. One pair of wrapping quotes and the spaces around go; nothing
 * else changes, and the path then gets every check it always got.
 * trim: false keeps leading and trailing spaces (the picked file off
 * Windows: a POSIX file name can end in a space), only the quotes go.
 */
function unquotePath(s, { trim = true } = {}) {
  if (typeof s !== 'string') return s;
  const t = trim ? s.trim() : s;
  if (t.length >= 2 && ((t[0] === '"' && t[t.length - 1] === '"') || (t[0] === "'" && t[t.length - 1] === "'"))) {
    const inner = t.slice(1, -1);
    return trim ? inner.trim() : inner;
  }
  return t;
}
const bad = (message) => Object.assign(new Error(message), { status: 400, code: 'BAD_REQUEST' });

/**
 * "Brought in before": an import whose last Add did not get to the end
 * (stopped, failed, or Vault ended while it ran: its run row in
 * stash_import_runs is still 'running' or says canceled or failed) gets
 * unfinished: true, so the list can say that running it again finishes it.
 * An Add running now in this Vault is not unfinished.
 */
function markUnfinished(list, db = null) {
  try {
    const d = db || require('../lib/database').get();
    const last = d.prepare("SELECT state FROM stash_import_runs WHERE source = ? AND state NOT LIKE 'takeout%' ORDER BY id DESC LIMIT 1");
    const now = job.status();
    const applying = !!now && now.state === 'applying';
    // A take-out running right now: its own run row is the latest, which listImports
    // reads as "stopped part way". Say it is being taken out instead.
    const takingOut = now && now.kind === 'takeout' && now.state === 'takingOut' && now.takeout
      ? now.takeout.source : null;
    return list.map((imp) => {
      const r = last.get(imp.source);
      const st = r ? r.state : null;
      const unfinished = st === 'canceled' || st === 'failed' || (st === 'running' && !applying);
      let out = unfinished ? { ...imp, unfinished: true } : imp;
      if (takingOut && imp.source === takingOut) out = { ...out, takeoutStopped: false, takingOut: true };
      return out;
    });
  } catch { return list; }
}

function fileInfo(p) {
  try {
    const st = fs.statSync(p);
    return { name: path.basename(p), path: p, size: st.size, modified: st.mtime.toISOString() };
  } catch {
    return null;
  }
}

/**
 * @param {object} deps from server/index.js
 * @param {Function} deps.spawnPicker  (res, script, kind, onClose, opts) the shared picker runner
 * @param {string} deps.pickCancel     what a picker prints when dismissed
 * @param {{ top: string, bottom: string, clientGuid: string }} deps.scriptParts the open-file shim around the body
 * @param {string} [deps.home]         where to look for Stash (tests)
 * @param {string} [deps.platform]
 */
function buildRouter(deps = {}) {
  const router = express.Router();
  const platform = deps.platform || process.platform;
  const home = () => deps.home || process.env.VAULT_STASH_HOME || os.homedir();
  const script = deps.scriptParts
    ? deps.scriptParts.top.replace(deps.scriptParts.clientGuid, STASH_PICKER_CLIENT_GUID) + pickerBody(deps.pickCancel) + deps.scriptParts.bottom
    : null;
  let found = [];
  // A Vault that stopped mid-import leaves its plain copy of a Stash database
  // in the temp folder: day-old ones go when Vault starts, not only at the
  // next import (source.js sweepStaleTemp; a day, as another Vault may be importing).
  setImmediate(() => { try { sweepStaleTemp(deps.tempRoot || os.tmpdir()); } catch { /* best effort */ } });
  let picked = null;

  try {
    require('../lib/vault').onChange((e) => {
      if (e === 'locked') { found = []; picked = null; job.onLocked(); }
    });
  } catch { /* no vault in some tests */ }

  router.get('/stash/find', h((req, res) => {
    res.set('Cache-Control', 'no-store');
    found = findStash({ home: home() });
    return {
      found: found.map((f, index) => ({
        index, name: path.basename(f.databasePath), path: f.databasePath, configPath: f.configPath,
        size: f.size, modified: f.modified, libraryPaths: f.libraryPaths,
      })),
    };
  }));

  router.post('/stash/pick', (req, res) => {
    const use = (raw, finish) => {
      const p = checkPickedPath(raw, platform);
      if (!p) return finish(400, { error: 'The picker returned a path Vault cannot use.', code: 'BAD_PATH' });
      const info = fileInfo(p);
      if (!info) return finish(404, { error: 'That file could not be found.', code: 'STASH_NOT_FOUND' });
      picked = info;
      return finish(200, { picked: info });
    };
    // Off Windows: the path chosen in Vault's own folder browser after { fallback }.
    const b = body(req);
    if (platform !== 'win32' && b.path !== undefined) {
      if (typeof b.path !== 'string' || !b.path) return res.status(400).json({ error: 'path must be a full path', code: 'BAD_PATH' });
      return use(unquotePath(b.path, { trim: false }), (status, out) => res.status(status).json(out));
    }
    if (!deps.spawnPicker || !script) return res.status(409).json({ error: 'This copy of Vault cannot open a file picker.', code: 'NO_PICKER' });
    return deps.spawnPicker(res, script, 'file', ({ code, out, errOut, finish }) => {
      const raw = platform === 'win32' ? String(out || '').trim() : String(out || '').replace(/\r?\n$/, '');
      if (raw === deps.pickCancel) return finish(200, { canceled: true });
      if (!raw) {
        console.warn('[stash import] picker failed:', (String(errOut || '').trim() || `exit ${code}, no output`).split('\n')[0]);
        return finish(500, { error: 'The file picker could not open. Try again.' });
      }
      return use(raw, finish);
    }, { native: NATIVE_SPEC });
  });

  router.post('/stash/open', h(async (req) => {
    const b = body(req);
    let file;
    let blobsPath = null;
    let trustedPaths = [];
    if (b.from === 'found') {
      const i = b.index === undefined ? 0 : b.index;
      if (!Number.isInteger(i) || i < 0) throw bad('index must be a number from the last find');
      const f = found[i];
      if (!f) throw Object.assign(new Error('Look for Stash on this computer again.'), { status: 409, code: 'STASH_NOT_FOUND_AGAIN' });
      file = f.databasePath;
      blobsPath = f.blobsPath;
      // The user's own Stash config (home folder): its library paths' servers may be looked on.
      trustedPaths = f.libraryPaths || [];
    } else if (b.from === 'picked') {
      if (!picked) throw Object.assign(new Error('Choose a file first.'), { status: 409, code: 'STASH_NOTHING_PICKED' });
      file = picked.path;
    } else {
      throw bad("from must be 'found' or 'picked'");
    }
    return { job: await job.open({ file, blobsPath, trustedPaths }) };
  }));

  router.get('/stash/job', h((req, res) => {
    res.set('Cache-Control', 'no-store');
    return { job: job.status() };
  }));

  router.post('/stash/apply', h((req) => {
    const b = body(req);
    const options = b.options === undefined ? {} : b.options;
    if (!options || typeof options !== 'object' || Array.isArray(options)) throw bad('options must be an object');
    for (const v of Object.values(options)) if (typeof v !== 'boolean') throw bad('each option must be true or false');
    return { job: job.apply(options) };
  }));

  router.post('/stash/add-missing', h((req) => {
    const b = body(req);
    if (b.faces !== undefined && typeof b.faces !== 'boolean') throw bad('faces must be true or false');
    return { job: job.addMissing({ faces: b.faces === true }) };
  }));

  router.post('/stash/look', h(() => ({ job: job.look() })));

  // Take out: needs no Stash file, only the import log (lib/stash/takeout.js).
  router.get('/stash/imports', h((req, res) => {
    res.set('Cache-Control', 'no-store');
    return { imports: markUnfinished(require('../lib/stash/takeout').listImports()) };
  }));
  const sourceOf = (req) => {
    const v = body(req).source;
    if (typeof v !== 'string' || !require('../lib/stash/takeout').SOURCE_RE.test(v)) throw bad('source must be an import from the list');
    return v;
  };
  router.post('/stash/takeout/preview', h(async (req) => ({ job: await job.takeOutPreview(sourceOf(req)) })));
  router.post('/stash/takeout', h(async (req) => ({ job: await job.takeOut(sourceOf(req)) })));

  router.post('/stash/mapping', h(async (req) => {
    const b = body(req);
    if (typeof b.from !== 'string' || !b.from || b.from.length > 4096 || /[\u0000-\u001f]/.test(b.from)) throw bad('from must be a Stash folder');
    if (b.to === null) return { job: job.setMapping(b.from, null) };
    job.checkMapping(b.from);   // an open, idle library with files under from, before the folder is looked at
    let to = typeof b.to === 'string' ? checkPickedPath(unquotePath(b.to), platform) : null;
    // A plain folder path (no device or pipe path, "..", stream or reserved
    // name), checked before anything looks at it. A share is the user's own
    // choice here: its server is the one this check allows.
    if (to && !lookablePath(to, { hosts: new Set([uncHost(to)].filter(Boolean)), platform })) to = null;
    if (!to) throw Object.assign(new Error(platform === 'win32' ? 'Choose a whole folder path, like D:\\Media.' : 'Choose a whole folder path, like /home/you/Videos.'), { status: 400, code: 'BAD_PATH' });
    let st = null;
    try { st = await fs.promises.stat(to); } catch { /* not there */ }
    if (!st) throw Object.assign(new Error('That folder could not be found on this computer. Check the path and that its drive is connected.'), { status: 404, code: 'STASH_FOLDER_NOT_FOUND' });
    if (!st.isDirectory()) throw Object.assign(new Error('That path is a file, not a folder.'), { status: 400, code: 'BAD_PATH' });
    return { job: job.setMapping(b.from, to) };
  }));

  // { id } (optional): only when the job is still that one. A window stops and
  // closes the job it started or shows, never one another window started since.
  const otherJob = (req) => {
    const id = body(req).id;
    if (id === undefined) return false;
    if (typeof id !== 'string') throw bad('id must be a job id');
    const s = job.status();
    return !s || s.id !== id;
  };

  router.post('/stash/cancel', h((req) => (otherJob(req) ? { job: job.status(), skipped: true } : { job: job.cancel() })));

  router.post('/stash/close', h(async (req) => {
    if (otherJob(req)) return { ok: true, skipped: true };
    await job.close();
    picked = null;
    return { ok: true };
  }));

  return router;
}

module.exports = { buildRouter, STASH_PICKER_CLIENT_GUID, NATIVE_SPEC, pickerBody, unquotePath, markUnfinished };
