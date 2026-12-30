/**
 * Media Tagger Viewer Server
 *
 * Local-only Express server that serves the viewer UI, the media library
 * API, media files (with HTTP Range support for seeking), and thumbnails.
 *
 * This replaces the old client-side model where db-viewer.html loaded the
 * .db via sql.js/WASM and saved edits back through the File System Access
 * API (Chrome-only). The viewer now works in any browser and media plays
 * over HTTP instead of fragile file:/// URLs.
 *
 * SECURITY: binds to 127.0.0.1 only. This process reads arbitrary paths
 * recorded in the DB and (in a later phase) moves files — never expose it
 * beyond localhost.
 */

// Load .env over config defaults — MUST precede the config require below (and
// runs when the viewer is started directly via `node server/index.js`).
require('../lib/load-env')();

const path = require('path');
const fs = require('fs');
const express = require('express');
const config = require('../config');
const db = require('../lib/database');
const flowCustom = require('../lib/flow/custom');
const thumbnails = require('../lib/thumbnails');
const thumbSettings = require('../lib/thumb-settings');
const trash = require('../lib/trash');
const embeddings = require('../lib/embeddings');
const vault = require('../lib/vault');
// Startup trace (lib/startup-trace.js): off unless VAULT_STARTUP_TRACE is set.
const startupTrace = require('../lib/startup-trace');
if (startupTrace.on) {
  vault.onChange((e) => startupTrace.vaultEvent(e));
  startupTrace.wrapSecure(require('../lib/secure-assets'));
}
// Quiet start (lib/settle.js): heavy background work after a start or an
// unlock waits until the first page of the library has been served, plus a
// grace period, and runs one job at a time. A lock drops what is waiting.
const settle = require('../lib/settle').instance;
settle.setLockProbe(() => vault.isLocked());
vault.onChange((e) => {
  if (e === 'locking' || e === 'locked') settle.end();
  else if (e === 'unlocked') settle.begin();
});
const secureAssets = require('../lib/secure-assets');
const importQueue = require('../lib/import-queue');
const facesService = require('../lib/faces/service');
const appSettings = require('../lib/app-settings');
const uiSettings = require('../lib/ui-settings');
const setupNotices = require('../lib/setup-notices');
const aiSlots = require('../lib/ai-slots');
const lmsCli = require('../lib/lms-cli');
const scanModel = require('../lib/scan-model');
const aiScanMode = require('../lib/ai-scan-mode');
const playbackActivity = require('../lib/playback-activity');
const ownedDir = require('../lib/owned-dir');
const { netFetch } = require('../lib/net');
const { hostCheck } = require('../lib/host-check');
const { fetchMetadataGate } = require('../lib/fetch-metadata');
const pkg = require('../package.json');

const { ROOT } = require('../lib/approot');

const app = express();
if (startupTrace.on) app.use(startupTrace.middleware);

// ── Framing and sniffing headers ────────────────────────────────────────────
// On every response, refusals included, so it comes before anything that can
// answer. It only sets headers and never refuses a request.
//  - Framing: another site's page must not be able to show Vault inside a
//    frame (clickjacking: a hidden frame over a decoy button). Vault does frame
//    its OWN responses (the document player shows a PDF in an iframe), so the
//    policy is same-origin, not "never". X-Frame-Options for older browsers,
//    CSP frame-ancestors for current ones.
//    A response that sets a CSP of its own replaces the header set here (no
//    Vault route does today, but Express's own 404 page sends
//    "default-src 'none'", and frame-ancestors does not fall back to
//    default-src). So the check is repeated just before the headers go out:
//    a CSP without frame-ancestors gets it appended, never replaced.
//  - nosniff: a response is only ever what its Content-Type says, so a file
//    from the library cannot be run as a script or a stylesheet. Every script
//    and stylesheet Vault serves has a proper type: express.static and the
//    SEA asset table (ASSET_TYPES) both send text/javascript and text/css.
//    Media, thumbnails, subtitles and stream segments are not affected:
//    nosniff only changes how browsers treat scripts and styles.
const FRAME_ANCESTORS = "frame-ancestors 'self'";
app.use((req, res, next) => {
  res.set('X-Frame-Options', 'SAMEORIGIN');
  res.set('Content-Security-Policy', FRAME_ANCESTORS);
  res.set('X-Content-Type-Options', 'nosniff');
  // Every way a response starts (res.send, sendFile, pipes, res.end) goes
  // through writeHead, Node's implicit header write included.
  const writeHead = res.writeHead;
  res.writeHead = function writeHeadWithFrameAncestors(...args) {
    if (!res.headersSent) {
      const csp = res.getHeader('Content-Security-Policy');
      if (csp == null || csp === '') res.setHeader('Content-Security-Policy', FRAME_ANCESTORS);
      else if (typeof csp === 'string' && !/frame-ancestors/i.test(csp)) {
        res.setHeader('Content-Security-Policy', `${csp}; ${FRAME_ANCESTORS}`);
      }
    }
    return writeHead.apply(this, args);
  };
  next();
});

// ── Host allowlist (DNS rebinding) ──────────────────────────────────────────
// FIRST gate on purpose (only the headers above come before it), ahead of
// the CSRF guard, the lock gate and the static mounts, so it covers every
// route and anything added later. See lib/host-check.js. The port is the one
// this connection arrived on (the socket's local port): that is the port being
// listened on now, never the saved port for the next launch, and it stays
// right when a test listens on 0.
app.use(hostCheck({ port: (req) => req.socket && req.socket.localPort }));

// ── Fetch Metadata (requests made by another site's page) ───────────────────
// Ahead of the lock gate, so a refused request never counts as the user being
// present (vault.touch()) and never starts any work. See lib/fetch-metadata.js.
app.use(fetchMetadataGate());

// ── CSRF guard (audit finding D) ────────────────────────────────────────────
// The server binds 127.0.0.1 with no CORS config. JSON-body routes are already
// CSRF-resistant (a cross-origin JSON POST forces a preflight the server never
// answers), but a body-less POST like /api/trash/empty is a CORS "simple
// request" a malicious page can auto-submit via a <form>. Reject any non-safe
// method whose Origin header names a DIFFERENT origin than our own. Requests
// with NO Origin header (curl, native tools, same-origin GET-triggered nav)
// pass through — every modern browser attaches Origin to cross-origin writes
// (including form submissions), so this blocks the browser-initiated attack
// without needing any frontend change. `Origin: null` (file:// pages, sandboxed
// iframes, some redirects) is treated as cross-origin and REJECTED.
const _SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
function _allowedOrigins() {
  const port = config.server.port;
  return new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
}
app.use((req, res, next) => {
  if (_SAFE_METHODS.has(req.method)) return next();
  const origin = req.headers.origin;
  if (origin === undefined) return next();            // no Origin → not a browser cross-site write
  if (_allowedOrigins().has(origin)) return next();   // same-origin
  console.warn(`[csrf] rejected ${req.method} ${req.path}, cross-origin Origin: ${origin}`);
  return res.status(403).json({ error: 'cross-origin request forbidden', code: 'CSRF_ORIGIN' });
});

// POST /api/library/query carries focus-set and audio-sim id lists, so that one
// path gets its own 64 MB parser (server/library-routes.js); everything else
// keeps the 2 MB default.
const libraryRoutes = require('./library-routes');
const _jsonDefault = express.json({ limit: '2mb' });
app.use((req, res, next) => (req.path === '/api/library/query'
  ? libraryRoutes.queryJsonParser : _jsonDefault)(req, res, next));
app.use('/api/library', libraryRoutes.bodyErrorHandler);
// Share privately: a bad body never reaches the default handler's log line,
// which can quote the body (server/share-routes.js).
app.use('/api/share', require('./share-routes').bodyErrorHandler);
// People packs: the same, for bodies that carry a pack password.
app.use('/api/peoplepacks', require('./peoplepack-routes').bodyErrorHandler);

// ── Vault lock (routes stay reachable while locked; everything below gates) ──

/**
 * The instance name: what this running Vault calls itself. Free text, or "" for
 * plain "Vault". It lives server-side rather than in localStorage because the
 * LOCK SCREEN has to show it, and that renders before anything has been
 * unlocked or loaded. Held in memory as well as on disk so the status route,
 * which the viewer polls, never reads a file per request.
 */
const INSTANCE_NAME_MAX = 40;
let instanceName = appSettings.getString('instanceName', '', { max: INSTANCE_NAME_MAX });

app.get('/api/vault/status', (req, res) => res.json({ ...vault.status(), instanceName }));

// Create the FIRST vault password: encrypts a plaintext DB in place. An
// encrypted library answers 409 VAULT_ALREADY_SET; changing the password goes
// through /api/vault/changepass, which asks for the current one.
app.post('/api/vault/setpass', async (req, res) => {
  try {
    res.json(await vault.setPassword(String(req.body?.pass ?? '')));
  } catch (err) {
    const status = err.code === 'VAULT_SCAN_ACTIVE' || err.code === 'VAULT_ALREADY_SET' ? 409 : 400;
    res.status(status).json({ error: err.message, code: err.code });
  }
});

// Change an existing passphrase (re-confirm current, then rekey). A wrong
// current password 401s; enough wrong tries force-lock the vault (the client
// then flips to the lock screen off the 423 / locked flag). The lockout
// threshold is deliberately not surfaced to the client.
app.post('/api/vault/changepass', async (req, res) => {
  try {
    res.json(await vault.changePassword(String(req.body?.current ?? ''), String(req.body?.next ?? '')));
  } catch (err) {
    if (err.code === 'VAULT_LOCKED_OUT') {
      return res.status(423).json({ error: err.message, code: err.code, locked: true });
    }
    const status = err.code === 'VAULT_WRONG_CURRENT' ? 401
      : err.code === 'VAULT_SCAN_ACTIVE' ? 409
      : err.code === 'VAULT_LOCKED' ? 423
      : 400;
    res.status(status).json({ error: err.message, code: err.code });
  }
});

// Lock: 409 + {code:'VAULT_SCAN_ACTIVE'} when a scan runs and force isn't set,
// so the client can show the "click again to interrupt" warning state
app.post('/api/vault/lock', async (req, res) => {
  try {
    res.json(await vault.lock({ force: !!req.body?.force }));
  } catch (err) {
    res.status(err.code === 'VAULT_SCAN_ACTIVE' ? 409 : 400).json({ error: err.message, code: err.code });
  }
});

// The unlock runs in steps (lib/vault.js unlockInSteps): the library stays
// locked until the last one, and the event loop runs between them so the lock
// screen can read which step is running. A wrong password answers at once,
// with the same 401 as ever. A lock pressed meanwhile cancels it (409).
app.post('/api/vault/unlock', async (req, res) => {
  try {
    res.json(await vault.unlockInSteps(String(req.body?.pass ?? '')));
  } catch (err) {
    const status = err.code === 'VAULT_WRONG_PASS' ? 401
      : (err.code === 'VAULT_UNLOCK_CANCELLED' || err.code === 'VAULT_UNLOCK_BUSY') ? 409
      : 500;
    res.status(status).json({ error: err.message, code: err.code });
  }
});

// Which unlock step is running: the step number and how long it has run, or
// done / failed. Nothing about the password or the library (vault.unlockProgress).
// ?after=<what the lock screen last saw> waits until that changes (at most
// 5 s): a step holds the event loop, so a request sent during one could only
// be read after it, but a held request is answered the moment the next step
// begins (vault.onUnlockProgress). At most 16 wait at a time.
const _progressKey = (p) => `${p.state}:${p.step ?? ''}`;
const _heldProgress = new Set();
const _PROGRESS_HOLD_MS = 5000;
function _answerProgress(h) {
  if (!_heldProgress.delete(h)) return;
  clearTimeout(h.timer);
  try { h.res.set('Cache-Control', 'no-store'); h.res.json(vault.unlockProgress()); } catch {}
}
vault.onUnlockProgress(() => {
  const key = _progressKey(vault.unlockProgress());
  for (const h of [..._heldProgress]) if (h.after !== key) _answerProgress(h);
});
app.get('/api/vault/unlock-progress', (req, res) => {
  const now = vault.unlockProgress();
  const after = typeof req.query.after === 'string' ? req.query.after.slice(0, 40) : null;
  if (after === null || after !== _progressKey(now) || _heldProgress.size >= 16) {
    vault.noteProgressRequest(false);
    res.set('Cache-Control', 'no-store');
    return res.json(now);
  }
  const h = { res, after, timer: null };
  h.timer = setTimeout(() => _answerProgress(h), _PROGRESS_HOLD_MS);
  _heldProgress.add(h);
  res.on('close', () => { if (_heldProgress.delete(h)) clearTimeout(h.timer); });
  vault.noteProgressRequest(true);
});

// Client-side user activity (throttled) — feeds the autolock idle clock
app.post('/api/vault/touch', (req, res) => { vault.touch(); res.json({ ok: true }); });

// Gate: while locked, every data endpoint answers 423 (the client swaps to the
// lock screen). Static assets and the vault routes above stay reachable so the
// lock screen itself can render.
//
// The prefix test has to be at least as forgiving as Express's own routing, or
// a request can reach a data handler without ever looking like a data path.
// Express matches route paths case-insensitively (/API/settings/app runs the
// /api/settings/app handler) and ignores a trailing slash, so the check is done
// on a lowercased path. It also checks a percent-decoded, slash-collapsed form
// (//api/..., /%61pi/...). Express does not route those today, so this only
// ever closes MORE requests, never fewer: a path counts as data when ANY form
// of it carries a data prefix.
const LOCK_GATED_PREFIXES = ['/api', '/media', '/thumb', '/frame', '/stream', '/scrub'];
function isLockGatedPath(rawPath) {
  const forms = [rawPath];
  try { forms.push(decodeURIComponent(rawPath)); } catch { /* malformed %: raw form only */ }
  return forms.some((f) => {
    const p = f.toLowerCase().replace(/\/{2,}/g, '/');
    return LOCK_GATED_PREFIXES.some(pre => p === pre || p.startsWith(pre + '/'));
  });
}

/* The ONE request the gate lets through while locked: Exit Vault on the lock
   screen. Someone at the computer can already stop a locked Vault (close its
   terminal, end the process); a Vault double-clicked on Linux has neither, so
   without this the only way to stop it was to unlock it first.
   The match is exact on purpose, stricter than routing: POST, and the request
   target byte for byte "/api/exit". No query string, no trailing or doubled
   slash, no other case, no percent-encoding: anything else stays a data path
   and answers 423. It does not call next(): the request goes straight to the
   exit handler, so no other route or middleware past this gate runs while
   locked. The handler keeps every guard it has when unlocked (Origin naming
   this server, Sec-Fetch-Site same-origin when sent, JSON {"exit": true}),
   after the Host, Fetch Metadata and Origin gates above. It never calls
   vault.touch() and never unlocks: the library stays closed until the
   process ends. GET /api/exit (what a stop would cut short) stays behind the
   gate, so a locked Vault's confirm says nothing about shares or scans. */
const EXIT_ROUTE = '/api/exit';
function _isLockedExitRequest(req) {
  return req.method === 'POST' && req.originalUrl === EXIT_ROUTE && req.url === EXIT_ROUTE;
}

app.use((req, res, next) => {
  if (!isLockGatedPath(req.path)) return next();
  if (vault.isLocked()) {
    if (_isLockedExitRequest(req)) return _handleExitPost(req, res);
    return res.status(423).json({ error: 'Vault is locked. Unlock it first.', code: 'VAULT_LOCKED' });
  }
  // Timed background polls (the unscanned-row watcher, for one) mark
  // themselves so they do not count as the user being present; otherwise a
  // library with a single unscanned file could never auto-lock.
  if (req.get('X-Vault-Background') !== '1') vault.touch();
  next();
});

/* ── Gate: no scanning or importing while a migrate job is running ─────────
   The other half of the mutual exclusion. /api/migrate/* already refuses to
   start while a scan is in flight; this refuses the reverse.

   It was not needed while the planners were synchronous — they seized the
   event loop, so no request could be served mid-migrate. Making them yield
   (so the UI stays alive) opened a real window, and the consequence is nasty:
   the scan pipeline writes rows via saveMedia, which UPSERTs on the filepath
   captured when the file was ENQUEUED. Repoint that row mid-scan and the
   UPSERT no longer matches it — it INSERTS a ghost row at the dead path
   carrying the fresh AI metadata, while the real row keeps the stale copy.

   So every route that queues scan work or creates rows by path is closed for
   the duration. Read-only routes stay open: the point is to keep the viewer
   usable during a long migrate, not to take it offline. */
const MIGRATE_BLOCKED_ROUTES = [
  /^\/api\/media\/batch-rescan$/,
  /^\/api\/media\/retry-errors$/,
  /^\/api\/media\/\d+\/rescan$/,
  /^\/api\/import\/add-paths$/,
  /^\/api\/import\/scan-folder$/,
  // PMV render → importToLibrary → insertStubs (lib/pmv/service.js)
  /^\/api\/pmv\/jobs\/[^/]+\/import$/,
  // A PAUSED queue with banked work reads as idle to _scanBusy — deliberately,
  // so pausing a scan is exactly how you make room to run a migrate. That only
  // holds if un-pausing is refused until the migrate is done.
  /^\/api\/import\/queue\/resume$/,
  // The scan panel's Retry and Force refresh queue scans and read files by path.
  /^\/api\/import\/failures\/retry$/,
  /^\/api\/media\/force-refresh$/,
  // Face indexing reads files by path (lib/faces/). Same paused-queue rule.
  /^\/api\/faces\/index$/,
  /^\/api\/faces\/queue\/resume$/,
  /^\/api\/faces\/model-switch\/resume$/,
  /^\/api\/faces\/model-switch\/retry$/,
  /^\/api\/media\/\d+\/find-faces$/,
  // Studios (lib/studios.js): the writes that move files in or out of
  // studios. The folder match reads the paths a migrate is rewriting.
  /^\/api\/media\/studio$/,
  /^\/api\/studios\/auto\/apply$/,
  /^\/api\/studios\/\d+\/merge$/,
  /^\/api\/studios\/\d+\/delete$/,
  // Folder watchers (lib/watchers/): watching a folder and checking one walk
  // it and add rows by path; resume starts every watch again. (Writes the
  // watchers make on their own wait out a migrate in the manager.)
  /^\/api\/watch\/folders$/,
  /^\/api\/watch\/folders\/\d+\/check$/,
  /^\/api\/watch\/resume$/,
];
/** Same rule for DELETE requests. */
const MIGRATE_BLOCKED_DELETE_ROUTES = [
  /^\/api\/studios\/\d+$/,
];

/** Lowercased, percent-decoded, trailing slashes removed: how routing sees it. */
function _normalizeGuardPath(p) {
  let out = String(p || '');
  try { out = decodeURIComponent(out); } catch { /* malformed escape: match as sent */ }
  out = out.toLowerCase().replace(/\/+$/, '');
  return out || '/';
}

app.use((req, res, next) => {
  const list = req.method === 'POST' ? MIGRATE_BLOCKED_ROUTES : req.method === 'DELETE' ? MIGRATE_BLOCKED_DELETE_ROUTES : null;
  if (!list) return next();
  if (!_migrateJob.isRunning()) return next();
  // Express routing ignores case and a trailing slash, so /api/Faces/index/
  // reaches the same handler as /api/faces/index. Match the same way.
  if (!list.some(re => re.test(_normalizeGuardPath(req.path)))) return next();
  res.status(409).json({
    error: 'Vault is updating file paths in the library. Wait for it to finish.',
    code: 'MIGRATE_RUNNING',
    jobId: _migrateJob.currentId(),
  });
});

/* ── Gamification: ON by default, with a hard CLI kill switch ──────────────
   It used to be opt-in on privacy grounds, but that reasoning didn't survive
   contact with the rest of the app: without a database password EVERYTHING is
   already readable — AI descriptions, notes, view counts, finishes. Singling
   out the score changed nothing except making a zero-setup feature invisible
   to everyone. The real fix was to ask for a password on first launch (see
   /api/settings/app passwordPromptSeen), which protects the whole library
   rather than one table of it.

   So the Settings toggle now HIDES the UI while tracking continues, and this
   flag is only for someone who wants the subsystem genuinely inert:
   `--no-gamify` persists {enabled:false}; `--gamify` clears the file, back to
   the default. An absent file means ON, which also makes the stray
   {enabled:true} that used to ship in the repo a harmless no-op. */
const GAMIFY_CONFIG_PATH = path.join(ROOT, 'gamify-config.json');

function resolveGamifyEnabled(args) {
  if (args.includes('--no-gamify')) {
    fs.writeFileSync(GAMIFY_CONFIG_PATH, JSON.stringify({ enabled: false }, null, 2));
    return false;
  }
  if (args.includes('--gamify')) {
    try { fs.unlinkSync(GAMIFY_CONFIG_PATH); } catch {}   // absent == default on
    return true;
  }
  try {
    return JSON.parse(fs.readFileSync(GAMIFY_CONFIG_PATH, 'utf8')).enabled !== false;
  } catch {
    return true;                                          // no file → on
  }
}

let gamifyEnabled = false;
let _gamifyRouter = null;

/**
 * Turn the tracker on/off at runtime and remember the choice.
 *
 * It used to be reachable only as a launch flag, which meant anyone who
 * double-clicks Vault.exe had no way to find it at all. The router is mounted
 * once, unconditionally, and gated on this flag (see below) — so flipping it
 * takes effect without a restart, while `require`ing the gamify modules still
 * only happens if the feature is actually used.
 */
function setGamifyEnabled(on) {
  gamifyEnabled = !!on;
  try {
    // Mirror resolveGamifyEnabled: the file only ever records an explicit OFF.
    if (gamifyEnabled) fs.unlinkSync(GAMIFY_CONFIG_PATH);
    else fs.writeFileSync(GAMIFY_CONFIG_PATH, JSON.stringify({ enabled: false }, null, 2));
  } catch { /* an absent file when enabling is exactly the desired state */ }
  if (gamifyEnabled) {
    // Same settle-on-boot the launch flag does, so the first UI read is current.
    try {
      require('../lib/gamify-tally').installWhenIndexed(db.get());
      require('../lib/gamify').settleDay();
      require('../lib/quests').ensureQuests();
    } catch (err) {
      console.warn(`[Gamify] enable failed: ${err.message}`);
    }
  }
  console.log(`[Gamify] ${gamifyEnabled ? 'enabled' : 'disabled'} from Settings`);
  return gamifyEnabled;
}

// Always answer status (the viewer probes this on load to decide whether to
// show any gamify UI at all); the real routes mount only when enabled.
app.get('/api/gamify/status', (req, res) => {
  if (!gamifyEnabled) return res.json({ enabled: false });
  const gamify = require('../lib/gamify');
  res.json({ enabled: true, stats: gamify.getPublicStats() });
});

// The tracker's real routes. Mounted ALWAYS but gated on the flag, so the
// Settings toggle works without a restart; the router (and everything it pulls
// in) is still only required the first time a request actually gets through.
app.use('/api/gamify', (req, res, next) => {
  if (!gamifyEnabled) return res.status(403).json({ error: 'Obsession Score is turned off.', code: 'GAMIFY_OFF' });
  if (!_gamifyRouter) _gamifyRouter = require('./gamify-routes').buildRouter();
  return _gamifyRouter(req, res, next);
});

/* ── Settings the SERVER owns ─────────────────────────────────────────────
   The look and behaviour settings are browser-side (localStorage), with a
   lasting copy in vault-settings.json under `ui` (lib/ui-settings.js) that
   travels through /api/settings/app below. These two are the server's own:
   the tracker decides which routes answer, and the autolock clock has to be
   correct from process start — before anyone opens the viewer.
   Both persist to disk so they survive a restart with no env vars set, which is
   the only situation a Vault.exe user is ever in. */

/* ── Per-model download consent ───────────────────────────────────────────
   allowModelDownload defaulted to TRUE, so the first Generate press started a
   ~1.5 GB HuggingFace pull and only announced it afterwards, in a console line
   an exe user never sees. That isn't consent.

   Nor is one blanket yes: approving Whisper today must not silently approve a
   Japanese translation pack next month. lib/model-consent.js keys the answer
   per artifact and the env var stays the hard ceiling over all of it. */

const modelConsent = require('../lib/model-consent');

/** Everything the UI needs: the env ceiling, what's approved, what's waiting. */
app.get('/api/settings/model-downloads', (req, res) => res.json(modelConsent.state()));

/** Approve or refuse ONE artifact — see lib/model-consent.js for why per-key. */
app.post('/api/settings/model-downloads', (req, res) => {
  const key = typeof req.body?.key === 'string' ? req.body.key.trim() : '';
  if (!key) return res.status(400).json({ error: 'key required' });
  if (typeof req.body?.allow !== 'boolean') {
    return res.status(400).json({ error: 'allow must be true or false' });
  }
  const r = modelConsent.grant(key, req.body.allow);
  if (!r.ok) {
    return res.status(409).json({
      error: 'Model downloads are turned off for this copy of Vault (SUB_ALLOW_DOWNLOADS=0 or VAULT_OFFLINE=1).',
      code: r.code,
    });
  }
  console.log(`[Models] ${key} download ${r.allowed ? 'ALLOWED' : 'declined'} by the user`);
  res.json({ ...modelConsent.state(), ...r });
});

/** The stored port, or the built-in default when nothing is stored. */
function _savedPort() {
  const stored = appSettings.getInt('serverPort', 0, { min: 0, max: 65535 });
  return (stored >= 1024 && stored <= 65535) ? stored : 8765;
}

app.get('/api/settings/app', (req, res) => {
  res.json({
    gamify: gamifyEnabled,
    autolockMinutes: vault.getAutolockMinutes(),
    encrypted: vault.isEncrypted(),
    // Whether the first-launch "set a password" explainer has been answered.
    // Server-side, not localStorage: it's setup state, and a new browser
    // profile shouldn't re-nag someone who already decided.
    passwordPromptSeen: appSettings.all().passwordPromptSeen === true,
    instanceName,
    // The port in three parts, because they can legitimately disagree: `port`
    // is what we are listening on right now, `savedPort` is what the next
    // launch will use, and `portSource` says whether the field is even
    // editable (MEDIA_TAGGER_PORT outranks the saved value).
    port: config.server.port,
    savedPort: _savedPort(),
    portSource: config.server.portSource,
    restartNeeded: _savedPort() !== config.server.port,
    // Settings > General > AI scan: 'off' | 'on' | 'auto' (lib/ai-scan-mode.js).
    aiScan: aiScanMode.get(),
    // The look and behaviour settings (lib/ui-settings.js); null until a
    // browser has uploaded its own. Like everything on this route it is only
    // answered while unlocked: the lock screen paints from the browser's copy.
    ui: uiSettings.read(),
  });
});

app.post('/api/settings/app', (req, res) => {
  const body = req.body || {};
  const bad = (status, error, extra = {}) => res.status(status).json({ error, ...extra });
  const want = {};

  /* 1. Check everything first. One bad field refuses the whole request, and
        nothing in it has been applied yet. */
  if ('gamify' in body) {
    if (typeof body.gamify !== 'boolean') return bad(400, 'gamify must be true or false');
    want.gamify = body.gamify;
  }

  if ('autolockMinutes' in body) {
    const raw = body.autolockMinutes;
    const n = typeof raw === 'number' ? raw
      : (typeof raw === 'string' && /^\s*\d+\s*$/.test(raw) ? Number(raw) : NaN);
    if (!Number.isInteger(n) || n < 0 || n > 1440) {
      return bad(400, 'autolockMinutes must be an integer 0-1440 (0 = never)');
    }
    want.autolockMinutes = n;
  }

  if ('aiScan' in body) {
    if (!aiScanMode.MODES.includes(body.aiScan)) return bad(400, 'aiScan must be off, on or auto');
    want.aiScan = body.aiScan;
  }

  if ('passwordPromptSeen' in body) {
    if (typeof body.passwordPromptSeen !== 'boolean') return bad(400, 'passwordPromptSeen must be true or false');
    want.passwordPromptSeen = body.passwordPromptSeen;
  }

  if ('instanceName' in body) {
    if (typeof body.instanceName !== 'string') return bad(400, 'instanceName must be text');
    want.instanceName = body.instanceName.trim().slice(0, INSTANCE_NAME_MAX);
  }

  if ('serverPort' in body) {
    // A port set in the environment is not ours to overwrite: silently saving a
    // value that the next launch would ignore is worse than refusing.
    if (config.server.portSource === 'env') {
      return bad(409, 'The port is set by MEDIA_TAGGER_PORT when Vault starts, so it cannot be changed here.');
    }
    const raw = body.serverPort;
    const n = typeof raw === 'number' ? raw
      : (typeof raw === 'string' && /^\s*\d+\s*$/.test(raw) ? Number(raw) : NaN);
    if (!Number.isInteger(n) || n < 1024 || n > 65535) {
      return bad(400, 'serverPort must be a whole number from 1024 to 65535');
    }
    want.serverPort = n;
  }

  // The look and behaviour settings (lib/ui-settings.js). They only ever go
  // under the file's `ui` key, never the port, autolock or Stage settings.
  let uiPlan = null;
  if ('ui' in body) {
    uiPlan = uiSettings.plan(body.ui);
    if (!uiPlan.ok) return bad(uiPlan.status, uiPlan.error, uiPlan.code ? { code: uiPlan.code } : {});
    if (uiPlan.accepted.length === 0 && uiPlan.rejected.length > 0) {
      return bad(400, 'None of those settings can be saved.', { uiRejected: uiSettings.echoRejected(uiPlan.rejected) });
    }
    if (uiPlan.accepted.length === 0) uiPlan = null;     // ui: {} changes nothing
  }

  if (Object.keys(want).length === 0 && !uiPlan) return bad(400, 'nothing to change');

  /* 2. Everything vault-settings.json keeps, in one write. */
  const filePatch = {};
  for (const k of ['autolockMinutes', 'aiScan', 'passwordPromptSeen', 'instanceName', 'serverPort']) {
    if (k in want) filePatch[k] = want[k];
  }
  if (uiPlan) filePatch[uiSettings.FILE_KEY] = uiPlan.fileValue;
  if (Object.keys(filePatch).length && !appSettings.trySet(filePatch) && uiPlan) {
    // The look settings exist only to be kept, so say so. (The others go on
    // being applied for this run, as they always were.)
    return bad(500, 'Vault could not save its settings file.', { code: 'UI_SETTINGS_WRITE_FAILED' });
  }

  /* 3. Put it in force. */
  const out = {};
  if ('gamify' in want) out.gamify = setGamifyEnabled(want.gamify);   // its own file, gamify-config.json
  if ('autolockMinutes' in want) out.autolockMinutes = vault.setAutolockMinutes(want.autolockMinutes);
  if ('aiScan' in want) out.aiScan = aiScanMode.set(want.aiScan, { persist: false });
  if ('passwordPromptSeen' in want) out.passwordPromptSeen = want.passwordPromptSeen;
  if ('instanceName' in want) {
    instanceName = want.instanceName;
    out.instanceName = want.instanceName;
  }
  if ('serverPort' in want) {
    out.savedPort = want.serverPort;
    out.port = config.server.port;
    out.restartNeeded = want.serverPort !== config.server.port;
  }
  if (uiPlan) {
    out.ui = uiPlan.next;
    if (uiPlan.rejected.length) out.uiRejected = uiSettings.echoRejected(uiPlan.rejected);
  }
  res.json({ ...out, encrypted: vault.isEncrypted() });
});

/* ── Required external tools ──────────────────────────────────────────────
   ffmpeg/ffprobe are spawned by name from PATH and are deliberately NOT
   bundled in the portable build. The CLI scan has always refused to start
   without them (commands/scan.js), but the double-click path — which is how
   everyone running Vault.exe starts — never checked. A missing ffmpeg then
   surfaced as a per-file "Could not read media info", on every file, with
   nothing anywhere naming the actual cause.

   Probing costs child processes (isAvailable forks ffprobe; the fpcalc fallback
   forks too), so the answer is cached — but it must not be cached FOREVER. This
   cache predates lib/ffmpeg-locate.js and was justified by "the answer can't
   change while the process runs", which stopped being true the moment tools
   could also be resolved from ROOT: a binary dropped next to Vault is picked up
   by the very next spawn, PATH untouched. A permanent cache turned that into a
   lie the user could only escape by restarting — install ffmpeg out of band,
   reload the page, and the banner still insists it is missing, because the
   first probe of the process said so and nothing ever asked again.

   So: serve the cache only while everything in it is ok. If anything is still
   reported missing, re-probe. That is exactly the state in which the user is
   off installing something, and the only state in which the banner is on
   screen to be wrong; once every tool is ok the cache is served untouched and
   the healthy path costs nothing. (A PATH install is still invisible until a
   restart — a running process can never see a new PATH entry — which is why
   the install-command row keeps its "then restart Vault".) */

/* What to tell someone who installs a tool by hand, per platform: a Linux user
   must never be shown winget. `cmd` is the one line they can copy (null when
   there is no single sane one), `cmdNote` a caveat shown next to it (the
   other big distro family), `url` the always-there manual download page. */
const INSTALL_HINTS = {
  ffmpeg: {
    win32: { cmd: 'winget install ffmpeg', cmdNote: null, url: 'https://www.gyan.dev/ffmpeg/builds/' },
    linux: {
      cmd: 'sudo apt install ffmpeg',
      cmdNote: 'On Fedora: sudo dnf install ffmpeg-free. On Arch: sudo pacman -S ffmpeg',
      url: 'https://ffmpeg.org/download.html#build-linux',
    },
    darwin: { cmd: 'brew install ffmpeg', cmdNote: null, url: 'https://ffmpeg.org/download.html#build-mac' },
    other: { cmd: null, cmdNote: null, url: 'https://ffmpeg.org/download.html' },
  },
  fpcalc: {
    win32: { cmd: null, cmdNote: null, url: 'https://acoustid.org/chromaprint' },
    linux: {
      cmd: 'sudo apt install libchromaprint-tools',
      cmdNote: 'On Fedora: sudo dnf install chromaprint-tools. On Arch: sudo pacman -S chromaprint',
      url: 'https://acoustid.org/chromaprint',
    },
    darwin: { cmd: 'brew install chromaprint', cmdNote: null, url: 'https://acoustid.org/chromaprint' },
    other: { cmd: null, cmdNote: null, url: 'https://acoustid.org/chromaprint' },
  },
};

const installHint = (tool) => INSTALL_HINTS[tool][process.platform] || INSTALL_HINTS[tool].other;

const FFMPEG_INSTALL = installHint('ffmpeg');

/* Everything the one-click downloader knows how to fetch, per platform-arch.
   `entry` matches the binary inside the archive by path suffix, so a version
   bump in the archive's top-level folder name doesn't break extraction;
   `files` are the fixed basenames WE write into ROOT — archive entry names are
   untrusted input, never joined into a path. `archive` picks the extractor:
   'zip' goes through adm-zip, the tar kinds through the system `tar`.
   `verify` must prove the extracted binary actually runs. */
// Windows on ARM runs the x64 builds under emulation, as it always has here.
const PLATFORM_KEY = process.platform === 'win32' ? 'win32-x64' : `${process.platform}-${process.arch}`;

const TOOL_DOWNLOADS = {
  ffmpeg: {
    verify: () => require('../lib/media-info').isAvailable(),
    platforms: {
      'win32-x64': {
        url: 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip',
        archive: 'zip',
        sizeMB: 90,
        files: ['ffmpeg.exe', 'ffprobe.exe'],
        entry: (name) => (p) => p.toLowerCase().endsWith(`/bin/${name}`),
      },
      // BtbN's static build: gpl, so NVENC and libx264 are there for PMV export.
      'linux-x64': {
        url: 'https://github.com/BtbN/FFmpeg-Builds/releases/latest/download/ffmpeg-master-latest-linux64-gpl.tar.xz',
        archive: 'tar.xz',
        sizeMB: 123,   // 128,518,284 bytes measured 2026-09
        files: ['ffmpeg', 'ffprobe'],
        entry: (name) => (p) => p.toLowerCase().endsWith(`/bin/${name}`),
      },
    },
  },
  fpcalc: {
    verify: async () => (await require('../lib/musicid/fingerprint').checkTools()).fpcalcVersion !== null,
    platforms: {
      'win32-x64': {
        url: 'https://github.com/acoustid/chromaprint/releases/download/v1.5.1/chromaprint-fpcalc-1.5.1-windows-x86_64.zip',
        archive: 'zip',
        sizeMB: 1,
        files: ['fpcalc.exe'],
        entry: (name) => (p) => p.toLowerCase().endsWith(`/${name}`),
      },
      'linux-x64': {
        url: 'https://github.com/acoustid/chromaprint/releases/download/v1.5.1/chromaprint-fpcalc-1.5.1-linux-x86_64.tar.gz',
        archive: 'tar.gz',
        sizeMB: 3,     // 2,752,946 bytes measured 2026-09
        files: ['fpcalc'],
        entry: (name) => (p) => p.toLowerCase().endsWith(`/${name}`),
      },
    },
  },
};

/* Resolved once, at startup: what THIS machine can fetch. A tool with no entry
   for this platform-arch (macOS, linux-arm64) is null: the banner hides its
   button and the POST route says so, rather than fetching a binary that
   cannot run here. */
const DOWNLOADABLE_TOOLS = Object.fromEntries(
  Object.entries(TOOL_DOWNLOADS).map(([name, t]) => {
    const v = t.platforms[PLATFORM_KEY];
    return [name, v ? { ...v, verify: t.verify } : null];
  })
);

const NO_DOWNLOAD_HERE =
  'Automatic download is not available on this computer. Install it with the command shown, then restart Vault.';

/** The name a tool's binary has in ROOT here (see lib/ffmpeg-locate.js). */
const localToolName = (tool) => (process.platform === 'win32' ? `${tool}.exe` : tool);

let _toolsCache = null;

function checkTools({ refresh = false } = {}) {
  // A cache with a missing tool in it is a cache that has to be re-earned.
  const allOk = !!_toolsCache && Object.values(_toolsCache).every((t) => t.ok);
  if (_toolsCache && !refresh && allOk) return _toolsCache;
  _toolsCache = {
    ffmpeg: {
      ok: require('../lib/media-info').isAvailable(),
      required: true,
      label: 'Video tools (ffmpeg)',
      feature: 'scanning and thumbnails',
      needed: 'scanning, thumbnails and video length. New files can\'t be processed without them',
      install: FFMPEG_INSTALL,
      downloadable: !!DOWNLOADABLE_TOOLS.ffmpeg,
      sizeMB: DOWNLOADABLE_TOOLS.ffmpeg ? DOWNLOADABLE_TOOLS.ffmpeg.sizeMB : null,
    },
    fpcalc: {
      // existsSync, not a spawn: this runs on every /api/setup-check and the
      // full probe forks two processes. The download path re-verifies properly.
      ok: fs.existsSync(path.join(ROOT, localToolName('fpcalc')))
        || (() => { try { require('child_process').execSync('fpcalc -version', { windowsHide: true, stdio: 'ignore' }); return true; } catch { return false; } })(),
      required: false,
      label: 'Music ID helper (fpcalc)',
      feature: 'Music ID',
      needed: 'Music ID, which recognizes songs in your files. Everything else works without it',
      install: installHint('fpcalc'),
      downloadable: !!DOWNLOADABLE_TOOLS.fpcalc,
      sizeMB: DOWNLOADABLE_TOOLS.fpcalc ? DOWNLOADABLE_TOOLS.fpcalc.sizeMB : null,
    },
  };
  return _toolsCache;
}

app.get('/api/setup-check', (req, res) => {
  const tools = checkTools({ refresh: req.query.refresh === '1' });
  const hidden = setupNotices.sanitizeHidden(appSettings.all()[setupNotices.SETTINGS_KEY], tools);
  res.json(setupNotices.annotate(tools, hidden));
});

/* "Don't show again" on an optional tool's banner row, and Settings > About's
   "Show again". Stored with the other server settings so it holds in every
   browser that opens this library. Required tools are refused: their notice
   always shows while they are missing. Behind the lock gate like every /api/
   data route. */
app.post('/api/setup/hidden', (req, res) => {
  const tools = checkTools();
  const r = setupNotices.applyChange(appSettings.all()[setupNotices.SETTINGS_KEY], req.body, tools);
  if (!r.ok) return res.status(400).json({ error: r.error });
  appSettings.set({ [setupNotices.SETTINGS_KEY]: r.hidden });
  res.json({ hidden: r.hidden });
});

/* ── One-click tool downloads (the Stash onboarding model) ────────────────
   Stash checks PATH, then beside its config, and offers to fetch missing
   tools there — so Windows users never open a terminal. Same here: the
   banner's button calls this, the archive lands in a temp file, the binaries
   are extracted next to Vault (ROOT — where ffmpeg-locate looks), and every
   later spawn picks them up with NO restart, because file resolution —
   unlike PATH — is re-checked per spawn.

   User-initiated only, which matters twice over: it keeps the no-silent-egress
   posture (purpose 'tool' in lib/net.js, same consent shape as the manual
   update check), and it keeps GPL ffmpeg out of the release zip — the USER
   fetches it from the upstream build; Vault never distributes it.

   One job per tool: two clicks share one download rather than racing to write
   the same binary. State survives until the next click, so the client can poll
   after the fact. */

const _toolJobs = new Map();  // tool -> { state: 'downloading'|'extracting'|'done'|'error', pct, error }

const ARCHIVE_EXT = { zip: '.zip', 'tar.gz': '.tar.gz', 'tar.xz': '.tar.xz' };

/** Every file under `dir`, as paths relative to it with forward slashes. */
function _walkRel(dir, base = dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) _walkRel(full, base, out);
    else if (e.isFile()) out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out;
}

/* Tars go through the system `tar` (GNU tar and bsdtar both take -xf and
   sniff the compression themselves). Extraction lands in a throwaway temp
   folder, never in ROOT: entry names in the archive are untrusted, and a
   `../` in one must not be able to write next to the app. Only afterwards are
   the files we asked for copied, to the fixed basenames from `files`. */
function _tarExtract(archivePath, destDir) {
  return new Promise((ok, bad) => {
    const p = require('child_process').spawn('tar', ['-xf', archivePath, '-C', destDir], { stdio: 'ignore' });
    p.on('error', (err) => bad(new Error(
      err.code === 'ENOENT'
        ? 'The tar program is missing, so the download could not be unpacked. Install it, or use one of the other ways to install'
        : `The download could not be unpacked (${err.message})`
    )));
    p.on('close', (code) => (code === 0 ? ok() : bad(new Error(`The download could not be unpacked (tar stopped with code ${code})`))));
  });
}

app.post('/api/setup/download/:tool', (req, res) => {
  // hasOwn, not truthiness: 'constructor' and friends are inherited properties,
  // and a plain lookup would sail past this into a job that cannot work.
  if (!Object.hasOwn(TOOL_DOWNLOADS, req.params.tool)) return res.status(404).json({ error: 'unknown tool' });
  const tool = DOWNLOADABLE_TOOLS[req.params.tool];    // registry lookup — no path from input
  if (!tool) return res.status(400).json({ error: NO_DOWNLOAD_HERE });
  const live = _toolJobs.get(req.params.tool);
  if (live && ['downloading', 'extracting'].includes(live.state)) {
    return res.json({ started: false, ...live });       // already in flight — attach
  }

  const job = { state: 'downloading', pct: 0, error: null };
  _toolJobs.set(req.params.tool, job);
  res.json({ started: true, ...job });

  (async () => {
    const os = require('os');
    // A fresh private folder for the archive and what comes out of it, never a
    // name anyone could guess and plant first in a shared temp folder (/tmp).
    let dlDir = null;
    try {
      dlDir = fs.mkdtempSync(path.join(os.tmpdir(), `vault-${req.params.tool}-`));
      const tmp = path.join(dlDir, `download${ARCHIVE_EXT[tool.archive]}`);
      const resp = await netFetch(tool.url, { purpose: 'tool' });
      if (!resp.ok) throw new Error(`The download failed (the server answered ${resp.status})`);

      // Stream to disk with progress — ffmpeg's archive is 90 MB or more, and
      // adm-zip and tar both need a file anyway; buffering it whole helps nobody.
      const total = Number(resp.headers.get('content-length')) || 0;
      let got = 0;
      const out = fs.createWriteStream(tmp);
      for await (const chunk of resp.body) {
        out.write(chunk);
        got += chunk.length;
        if (total) job.pct = Math.round((got / total) * 100);
      }
      await new Promise((ok, bad) => out.end(err => err ? bad(err) : ok()));

      job.state = 'extracting';
      if (tool.archive === 'zip') {
        const AdmZip = require('adm-zip');
        const zip = new AdmZip(tmp);
        for (const name of tool.files) {
          const entry = zip.getEntries().find(e => !e.isDirectory && tool.entry(name)(e.entryName));
          if (!entry) throw new Error(`The download did not contain ${name}`);
          fs.writeFileSync(path.join(ROOT, name), entry.getData());
        }
      } else {
        const tmpDir = path.join(dlDir, 'unpacked');
        fs.mkdirSync(tmpDir);
        await _tarExtract(tmp, tmpDir);
        const found = _walkRel(tmpDir);
        for (const name of tool.files) {
          const rel = found.find(p => tool.entry(name)(p));
          if (!rel) throw new Error(`The download did not contain ${name}`);
          const dest = path.join(ROOT, name);       // fixed basename, never the archive's
          fs.copyFileSync(path.join(tmpDir, rel), dest);
          fs.chmodSync(dest, 0o755);                // the archive's mode bits do not survive the copy
        }
      }

      // Prove the binary actually runs before declaring victory.
      require('../lib/ffmpeg-locate').invalidate();
      if (!(await tool.verify())) {
        throw new Error(process.platform === 'win32'
          ? 'The downloaded tool would not start. Your antivirus may have blocked it'
          : 'The downloaded tool would not start');
      }
      checkTools({ refresh: true });
      // Files that failed only because this tool was missing are now fixable —
      // and the user is standing right here, having just clicked the button
      // that fixed them. Don't make them find the per-file rescan.
      require('../lib/self-heal').run({ reason: `${req.params.tool} download` })
        .catch(err => console.warn(`[Self-heal] skipped: ${err.message}`));
      Object.assign(job, { state: 'done', pct: 100, files: tool.files });
      console.log(`[Setup] ${req.params.tool} downloaded → ${tool.files.map(f => path.join(ROOT, f)).join(', ')}`);
    } catch (err) {
      Object.assign(job, { state: 'error', pct: 0, error: String(err.message).slice(0, 300) });
      console.warn(`[Setup] ${req.params.tool} download failed: ${job.error}`);
    } finally {
      if (dlDir) { try { fs.rmSync(dlDir, { recursive: true, force: true }); } catch {} }
    }
  })();
});

app.get('/api/setup/download/:tool', (req, res) => {
  res.json(_toolJobs.get(req.params.tool) || { state: 'idle' });
});

// App identity for the Settings → About section. The name is the PRODUCT name,
// deliberately not pkg.name — that is the npm package id (lowercase `vault`) and
// rendering it would put "vault" in the panel instead of "Vault". Version still
// tracks package.json so a release bump shows up here for free. `platform` is
// the SERVER's OS (process.platform): the viewer may be a browser on another
// machine, and words like Recycle Bin / Trash follow the machine that holds
// the files (player-lib/platform-words.js).
app.get('/api/about', (req, res) => {
  res.json({ name: 'Vault', version: pkg.version, platform: process.platform });
});

/* ── Exit Vault (Settings, and the lock screen) ─────────────────────────────
   A Vault double-clicked on Linux runs with no terminal window, so there was
   no visible way to stop it. POST /api/exit runs the same graceful shutdown
   as Ctrl+C (_gracefulExit): it answers first, then shuts down.

   Guards. Every route already has the Host allowlist (DNS rebinding), Fetch
   Metadata (another site's request) and the Origin check for writes. Being
   under /api it also sits behind the lock gate, which lets exactly one
   request through while locked: POST to the exact target "/api/exit", handed
   straight to _handleExitPost (see _isLockedExitRequest by the gate). GET
   /api/exit stays 423 while locked. On top of those, this route alone:
    - needs an Origin naming this server. The general check lets a write with
      no Origin through (curl, native tools); browsers send Origin on every
      POST, so a missing one is never Vault's own page;
    - needs Sec-Fetch-Site same-origin when the browser sends one (the
      general gate also lets `none` through, which a page's fetch never is);
    - needs the JSON body {"exit": true}: a <form> cannot send JSON, and a
      fetch from another origin with it needs a CORS preflight Vault never
      grants.
   A second press while shutting down answers 200 again and does nothing. */

let _exitStarted = false;
// Shutdown is _gracefulExit, plus a last resort: if it has not ended the
// process in EXIT_WATCHDOG_MS (something it waits on hangs), the process ends
// anyway, because a Vault with no terminal would otherwise be left running
// with nothing on screen to stop it. Tests swap this for a stub.
const EXIT_WATCHDOG_MS = 15 * 1000;
const _defaultExit = () => {
  const t = setTimeout(() => {
    console.warn('[exit] shutdown did not finish in time; ending now');
    process.exit(0);
  }, EXIT_WATCHDOG_MS);
  if (t.unref) t.unref();
  return _gracefulExit('exit');
};
let _exitNow = _defaultExit;

/** Why this request may not stop Vault, or null when it may. */
function _exitRefusal(req) {
  const origin = req.headers.origin;
  if (typeof origin !== 'string' || !_allowedOrigins().has(origin)) {
    return { status: 403, error: 'Vault can only be stopped from its own page.', code: 'EXIT_ORIGIN' };
  }
  const site = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
  if (site && site !== 'same-origin') {
    return { status: 403, error: 'Vault can only be stopped from its own page.', code: 'EXIT_SITE' };
  }
  if (!req.is('application/json') || !req.body || req.body.exit !== true) {
    return { status: 400, error: 'Send {"exit": true} as JSON.', code: 'EXIT_BODY' };
  }
  return null;
}

/** What stopping now would cut short, for the line in the page's confirm. */
function _exitActivity() {
  let share = null;
  try {
    // Only asked when the share service is loaded: nothing to stop otherwise.
    const svc = require.cache[require.resolve('../lib/share/service')];
    if (svc && typeof svc.exports.exitActivity === 'function') share = svc.exports.exitActivity();
  } catch {}
  let aiScan = false;
  try {
    aiScan = !!(importQueue.inFlight() || (!aiScanMode.isOff() && importQueue.isActive()) || _rescanning.size > 0);
  } catch {}
  return { share, aiScan };
}

// Behind the lock gate in every state: while locked it answers 423, so the
// lock screen's confirm cannot learn whether a share or a scan is running.
app.get('/api/exit', (req, res) => res.json(_exitActivity()));

/** POST /api/exit. Also called by the lock gate for the exact locked request. */
function _handleExitPost(req, res) {
  const refused = _exitRefusal(req);
  if (refused) {
    console.warn(`[exit] refused (${refused.code})`);
    return res.status(refused.status).json({ error: refused.error, code: refused.code });
  }
  if (_exitStarted) return res.json({ ok: true, stopping: true });
  _exitStarted = true;
  console.log('');
  console.log(`  Exit Vault was pressed ${vault.isLocked() ? 'on the lock screen' : 'in Settings'}. Vault is stopping.`);
  console.log('');
  // The answer goes out before anything stops. Connection: close, so the
  // browser does not send its next request down this socket as it closes.
  let started = false;
  const go = () => {
    if (started) return;
    started = true;
    setImmediate(() => {
      Promise.resolve().then(() => _exitNow()).catch((err) => {
        console.warn(`[exit] shutdown failed: ${err && err.message}`);
      });
    });
  };
  res.on('finish', go);
  res.on('close', go);
  res.set('Connection', 'close');
  res.json({ ok: true });
}

app.post(EXIT_ROUTE, _handleExitPost);

// Settings › About › Copy diagnostics: a plain-text report (version, OS,
// distro, desktop session, GPU, tool versions) for bug reports. Read only,
// and behind the same gates as every /api route (host check, fetch metadata,
// lock). No library paths; the home folder and account name are redacted
// (lib/diagnostics.js).
app.get('/api/diagnostics', async (req, res) => {
  try {
    res.json({ text: await require('../lib/diagnostics').report() });
  } catch (err) {
    res.status(500).json({ error: 'Could not gather diagnostics: ' + err.message });
  }
});

// Manual update check — MANUAL ONLY. This makes exactly ONE request to
// api.github.com, and only when the user clicks "Check for updates" in the
// About panel. Nothing here runs automatically or on a timer; there is no
// background update ping anywhere in the app. Always answers HTTP 200 JSON
// (errors go in the body) so the client never has to handle a thrown route.
function _parseRepoSlug(repo) {
  // package.json `repository` can be a string ('github:owner/repo', a full
  // https URL, optionally .git-suffixed) or an object { url }.
  let s = typeof repo === 'string' ? repo : (repo && repo.url) || '';
  s = s.replace(/^git\+/, '').replace(/\.git$/, '');
  let m = s.match(/^github:([^/]+)\/(.+)$/);
  if (m) return `${m[1]}/${m[2]}`;
  m = s.match(/github\.com[/:]([^/]+)\/(.+)$/);
  if (m) return `${m[1]}/${m[2]}`;
  return null;
}

// Is `latest` newer than `current`? Pre-releases (3.10.0-beta.1) sort before
// their release (lib/version-compare.js).
const { isNewer: _isNewer } = require('../lib/version-compare');

app.get('/api/update-check', async (req, res) => {
  const current = pkg.version;
  const slug = _parseRepoSlug(pkg.repository);
  if (!slug) return res.json({ current, error: 'Update checks are not set up for this copy of Vault.' });

  try {
    const resp = await netFetch(`https://api.github.com/repos/${slug}/releases/latest`, {
      purpose: 'update',
      headers: { 'User-Agent': `${pkg.name}/${pkg.version}`, 'Accept': 'application/vnd.github+json' },
      signal: AbortSignal.timeout(8000),
    });
    if (resp.status === 404) {
      return res.json({ current, error: 'No releases have been published yet.' });
    }
    if (!resp.ok) {
      return res.json({ current, error: `Could not check for updates (GitHub answered ${resp.status}). Try again later.` });
    }
    const data = await resp.json();
    const latest = String(data.tag_name || '').replace(/^v/, '');
    res.json({ current, latest, updateAvailable: _isNewer(latest, current), url: data.html_url });
  } catch (err) {
    // NET_OFF (VAULT_OFFLINE) or any network/timeout failure — surface the
    // reason to the client; never crash the route.
    res.json({ current, error: err.message, code: err.code });
  }
});

// ── Static viewer assets ───────────────────────────────────────────────────
// Packaged (SEA) builds embed the minified client assets INSIDE the exe
// (tools/sea/build-app.js) and serve them from memory here — no readable
// css/player-lib ships on disk. Dev serves the repo files below, same URLs;
// the disk mounts also act as the fallback for anything not embedded.
const seaAssets = (() => {
  try {
    const sea = require('node:sea');
    return sea.isSea() ? sea : null;
  } catch { return null; }   // plain node — no SEA module
})();

const ASSET_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.gif': 'image/gif',
  '.ico': 'image/x-icon', '.json': 'application/json',
  '.woff': 'font/woff', '.woff2': 'font/woff2',
};

if (seaAssets) {
  app.use((req, res, next) => {
    if (req.method !== 'GET') return next();
    let p;
    try { p = decodeURIComponent(req.path); } catch { return next(); }
    // Exact-key lookup into the embedded map — no filesystem involved, so
    // traversal is inert; the guard just keeps junk requests off getAsset.
    const key = p === '/' ? 'db-viewer.html'
      : /^\/(css|player-lib|images)\//.test(p) && !p.includes('..') ? p.slice(1)
      : null;
    if (!key) return next();
    let data;
    try { data = seaAssets.getAsset(key); } catch { return next(); }
    res.set('Content-Type', ASSET_TYPES[path.extname(key).toLowerCase()] || 'application/octet-stream');
    res.set('Cache-Control', 'no-cache');
    res.end(Buffer.from(data));
  });
}

// Serve only the UI directories, not the whole project root (avoids exposing
// the .db, logs, node_modules, etc. — even on localhost, keep it tidy).
app.use('/css', express.static(path.join(ROOT, 'css')));
app.use('/player-lib', express.static(path.join(ROOT, 'player-lib')));
app.use('/images', express.static(path.join(ROOT, 'images')));

app.get('/', (req, res) => {
  // root: option, so a dotted folder above ROOT (e.g. ~/.local/…) is not
  // treated as a dotfile and refused with a 404
  res.sendFile('db-viewer.html', { root: ROOT });
});

// ── Library API ────────────────────────────────────────────────────────────

// The viewer never downloads the whole library: it asks /api/library/* (server/
// library-routes.js) for one page and the ordered id list, and fetches rows on
// demand from POST /api/media/rows below. The *ForViewer reads leave out the
// embedding BLOB and audio_transcription, which the browser never reads.

// Express 5 dropped regex params (:id(\d+)) — validate ids in-handler
function parseId(value) {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
}

app.get('/api/media/:id', (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'bad id' });
  const row = db.getById(id);
  if (!row) return res.status(404).json({ error: 'not found' });
  // File info: the studio it is in ({ id, name } or null).
  res.json({ ...row, studio: require('../lib/studios').studioOfMedia(id) });
});

// The first page of the library going out (a thumbnail or a rows answer)
// starts the quiet start's grace period (lib/settle.js).
app.use((req, res, next) => {
  if (!settle.isOpen() && (req.path === '/api/media/rows' || req.path.startsWith('/thumb/'))) {
    res.once('finish', () => settle.notePage());
  }
  next();
});

// Batch row refetch — fresh values for a set of ids in one request. The
// importer polls this after add-paths until the background-probed durations
// land (hover-scrub gates on duration_seconds), instead of N per-id fetches.
app.post('/api/media/rows', (req, res) => {
  const ids = Array.isArray(req.body?.ids)
    ? req.body.ids.slice(0, 2000).map(parseId).filter(Boolean) : [];
  if (!ids.length) return res.status(400).json({ error: 'ids required' });
  res.json({ rows: ids.map((id) => db.getByIdForViewer(id)).filter(Boolean) });
});

// Update user-editable fields (star, rating, notes, delete-flag,
// playback-failed). Whitelisted in lib/database.js setUserFields.
app.post('/api/media/:id/flags', (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'bad id' });

  // Gamify quest hooks compare against the values BEFORE this write
  // (rate: previously-unrated only; fave: fresh 0→1; notes: list must GROW)
  const prevRow = gamifyEnabled ? db.getById(id) : null;

  const ok = db.setUserFields(id, req.body || {});
  if (!ok) return res.status(400).json({ error: 'no valid fields or row not found' });

  const row = db.getById(id);

  if (prevRow) {
    const quests = require('../lib/quests');
    if (typeof req.body?.user_rating === 'number' && row.user_rating > 0) {
      const prevRating = prevRow.user_rating || 0;
      quests.onRate(row, prevRating);
      // Telemetry for the ratings-trend line (only when the value changed)
      if (row.user_rating !== prevRating) {
        require('../lib/gamify').logEvent('rate', id, { rating: row.user_rating });
      }
    }
    if (req.body?.user_starred !== undefined && row.user_starred && !prevRow.user_starred) {
      quests.onFave();
    }
    if (typeof req.body?.user_notes === 'string') {
      const noteCount = (v) => {
        try { const a = JSON.parse(v || '[]'); return Array.isArray(a) ? a.length : 0; }
        catch { return 0; }
      };
      if (noteCount(row.user_notes) > noteCount(prevRow.user_notes)) quests.onNote();
    }
  }

  // Notes are SHARED across confirmed dupes — writing notes on any member
  // propagates to the whole group, so deleting a copy never loses them.
  if (typeof req.body?.user_notes === 'string' && row.dupe_group) {
    db.setGroupNotes(row.dupe_group, row.user_notes);
  }

  res.json(row);
});

// Record a view (client fires this once per qualifying view — ≥75% watched
// for video/audio, short dwell for images/docs). When gamify is on, this
// also scores the view and returns the result under row.gamify so the
// client needs no second request.
app.post('/api/media/:id/viewed', (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'bad id' });
  const row = recordViewed(id, Number(req.body?.watch_s) || 0);
  if (!row) return res.status(404).json({ error: 'not found' });
  res.json(row);
});

// One qualifying view: the count, and the gamify score when that is on.
// Shared by the route above and Stage (it plays in mpv, so the server
// records its views itself, server/stage-routes.js).
function recordViewed(id, watchS) {
  const row = db.incrementViewCount(id);
  if (!row) return null;
  if (gamifyEnabled) {
    const gamify = require('../lib/gamify');
    row.gamify = gamify.recordView(id, watchS);
  }
  return row;
}

// "Done" — the user ended their viewing session on this item. Tracks a
// per-item counter + last position (for A/V resume-of-interest) and gives
// the activity heatmap a bonus at that spot.
app.post('/api/media/:id/done', (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'bad id' });
  const row = db.markDone(id, Number(req.body?.position) || 0);
  if (!row) return res.status(404).json({ error: 'not found' });
  // Record this finish in the local play-history log for the Full-Stats
  // "finishers over time" chart (stays in the local DB — nothing is sent anywhere)
  if (gamifyEnabled) require('../lib/gamify').logEvent('finisher', id);
  res.json(row);
});

// "Hot" — the user flagged an intense moment on this item. Same shape as
// Done: a per-item counter + last position, plus a heatmap bonus at the spot.
app.post('/api/media/:id/hot', (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'bad id' });
  const row = db.markHot(id, Number(req.body?.position) || 0);
  if (!row) return res.status(404).json({ error: 'not found' });
  res.json(row);
});

// Watch-activity heatmap flush (sparse {bucket: seconds} accumulated
// client-side during playback; merged additively server-side)
app.post('/api/media/:id/heatmap', (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'bad id' });
  const heat = db.mergeHeatmap(id, req.body?.buckets || {});
  if (!heat) return res.status(404).json({ error: 'not found' });
  res.json({ watch_heatmap: heat });
});

app.get('/api/stats', (req, res) => {
  res.json(db.getStats());
});

// Which DB file is this server actually serving? Shown in the viewer header
// so "wrong library loaded" is diagnosable at a glance.
app.get('/api/dbinfo', (req, res) => {
  const p = path.resolve(config.paths.database);
  res.json({ path: p, filename: path.basename(p) });
});

// ── Correct AI metadata by hand (✏️ edit in the info sidebar) ─────────────
// Whitelisted in lib/database.js setAiFields; arrays arrive as arrays.
app.post('/api/media/:id/metadata', (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'bad id' });
  let ok;
  try {
    ok = db.setAiFields(id, req.body || {});
  } catch (err) {
    // Tags refused in plain words (too many of the user's own on one file).
    if (err && err.status === 400) return res.status(400).json({ error: err.message, code: err.code });
    throw err;
  }
  if (!ok) return res.status(400).json({ error: 'no valid fields or row not found' });
  embeddings.invalidateCache(); // edited text should re-rank in semantic search
  res.json(db.getById(id));
});

// ── No byte-upload import path ──────────────────────────────────────────────
// Vault NEVER copies source media onto local disk. The former POST /api/import
// (which streamed dropped bytes into an imports/ folder) was removed: copying
// content from removable/encrypted source drives into a plaintext local folder
// defeats the whole in-place, vault-gated model. Everything is now referenced
// where it lives via the native pickers below (pick-folder / pick-files →
// add-paths → insertStubs). Dropped items carry no filesystem path browser-side
// (hard security boundary), but resolve-drop below can usually recover the real
// paths from the drag SOURCE window's selection; when it can't, the client
// falls back to the native pickers.

app.get('/api/import/queue', (req, res) => res.json(importQueue.status()));

/** A scan request while Settings > General > AI scan is Off. */
function _aiScanOff(res) {
  return res.status(409).json({ error: aiScanMode.OFF_ERROR, code: aiScanMode.OFF_CODE });
}

// Viewer pages say what their player is doing (player-lib/playback-beat.js),
// for AI scan's Auto mode (lib/playback-activity.js). Sent with the
// background header, so it never counts as the user being present.
app.post('/api/playback/beat', (req, res) => {
  const tab = req.body?.tab;
  const state = req.body?.state;
  if (typeof tab !== 'string' || !/^[A-Za-z0-9_-]{6,40}$/.test(tab)) return res.status(400).json({ error: 'tab must be a short id' });
  if (!['playing', 'paused', 'idle'].includes(state)) return res.status(400).json({ error: 'state must be playing, paused or idle' });
  playbackActivity.report(`tab:${tab}`, state);
  res.json({ ok: true });
});

// Workers PER INSTANCE (IMPORT_WORKERS sets the boot default). The real worker
// count is instances × this, recomputed whenever a model copy is loaded or
// unloaded. Applied live: raising it starts more workers immediately, lowering
// it lets the surplus retire once their current file finishes.
app.post('/api/import/queue/concurrency', (req, res) => {
  // Number() would happily read true as 1 and [4] as 4 — take a real number or
  // a plainly-written integer string (form posts), nothing else.
  const raw = req.body?.n;
  const n = typeof raw === 'number' ? raw
    : (typeof raw === 'string' && /^\s*[+-]?\d+\s*$/.test(raw) ? Number(raw) : NaN);
  if (!Number.isInteger(n) || n < 1 || n > 4) {
    return res.status(400).json({ error: 'n must be an integer 1-4' });
  }
  importQueue.setWorkersPerInstance(n);
  res.json({
    workersPerInstance: importQueue.getWorkersPerInstance(),
    activeSlots: importQueue.activeSlots(),
    concurrency: importQueue.getConcurrency(),
  });
});

// ⏸ Stop dispatching. Files already in flight run to completion — there is no
// clean way to abort a vision call, and killing one mid-write is how you get a
// half-scanned row.
app.post('/api/import/queue/pause', (req, res) => res.json(importQueue.pause()));

// ▶ Resume, clearing a user pause or a model halt alike. When the halt WAS the
// model, probe the endpoints first: resuming into a still-dead backend just
// halts again on the next file, and saying so up front is kinder than watching
// the panel bounce. Advisory only — the resume still happens, because a probe
// that's wrong must never be able to trap the user in a paused queue.
app.post('/api/import/queue/resume', async (req, res) => {
  if (aiScanMode.isOff()) return _aiScanOff(res);
  // 'waiting' is what a model halt became (lib/import-queue.js).
  const by = importQueue.pausedBy();
  const wasModelHalt = by === 'model' || by === 'waiting';
  let warning = null;
  if (wasModelHalt) {
    try {
      const up = await require('../lib/llm-client').isAvailable();
      if (!up) warning = 'No AI server answered. Load the scan model, or files will wait again on the next one.';
    } catch {}
  }
  res.json({ ...importQueue.resume(), warning });
});

// What the viewer polls while no scan panel is showing, so work queued by
// someone else (a watched folder, another tab, a retry) brings the panel up.
// Counts only: cheap enough to ask every few seconds.
app.get('/api/import/queue/summary', (req, res) => {
  const s = importQueue.status();
  res.json({
    active: s.active.length,
    queued: s.pendingCount,
    waiting: s.waiting ? s.waiting.count : 0,
    failed: s.failed,
    done: s.done,
    total: s.total,
  });
});

/* ── Failed and waiting files (the scan panel's Failed and Waiting tabs) ──
   Grouped by reason with a few files per group, never the whole list: a run
   can fail by the hundred thousand. Grouping reads processing_error from the
   database in chunks (lib/scan-failures.js), so files fixed since drop out.
   The result is cached for a few seconds per change of the failure set, as
   the panel polls it while the tab is open. */
let _failCache = null;          // { version, at, sample, value }
const FAIL_CACHE_MS = 3000;
let _failInflight = null;

async function _failureGroups(sample) {
  const version = importQueue.failVersion();
  if (_failCache && _failCache.version === version && _failCache.sample === sample
      && Date.now() - _failCache.at < FAIL_CACHE_MS) return _failCache.value;
  if (_failInflight) return _failInflight;
  _failInflight = (async () => {
    const out = await require('../lib/scan-failures').collect(db.get(), importQueue.failedIds(), { sample });
    // Files fixed since (or gone) leave this run's list.
    if (out.cleared.length) importQueue.forgetFailures(out.cleared);
    const value = { total: out.total, groups: out.groups };
    _failCache = { version: importQueue.failVersion(), at: Date.now(), sample, value };
    return value;
  })().finally(() => { _failInflight = null; });
  return _failInflight;
}

app.get('/api/import/failures', async (req, res) => {
  const sample = Math.max(1, Math.min(20, parseInt(req.query.sample, 10) || 5));
  try {
    const failed = await _failureGroups(sample);
    res.json({ failed, waiting: importQueue.waitingInfo({ sample: 50 }) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Copy list: every failed file of the run, path and reason, as plain text.
app.get('/api/import/failures/text', async (req, res) => {
  try {
    const text = await require('../lib/scan-failures').asText(db.get(), importQueue.failedIds());
    // File names in it could look like markup: plain text, and nosniff (set
    // on every response at the top of this file) keeps the browser to that.
    res.type('text/plain; charset=utf-8').send(text);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Retry all failed files of the run, or one reason's (`reason`: a group key).
app.post('/api/import/failures/retry', async (req, res) => {
  if (aiScanMode.isOff()) return _aiScanOff(res);
  const reason = req.body?.reason;
  if (reason !== undefined && reason !== null && (typeof reason !== 'string' || !/^[a-z-]{1,40}$/.test(reason))) {
    return res.status(400).json({ error: 'reason must be a group key' });
  }
  try {
    res.json(await importQueue.retryFailures(reason || null));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// The panel was closed: forget this run's failure list.
app.post('/api/import/failures/clear', (req, res) => {
  res.json({ cleared: importQueue.clearFailures() });
});

/* ── The scan model (Settings > Models > Scanning, lib/scan-model.js) ───── */

function _scanSettingsPayload(models) {
  const llm = require('../lib/llm-client');
  return {
    ...scanModel.status(),
    // What a scan asks for right now, and what decided it: AI_MODEL and a
    // pick made in the scan panel or Backend outrank the saved choice.
    current: llm.resolveModel({ forScan: true }) || null,
    envModel: config.lmStudio.model || null,
    sessionModel: llm.getSessionModel({ kind: 'vision' }) || null,
    models,
  };
}

app.get('/api/ai/scan-settings', async (req, res) => {
  let models = [];
  try { models = await scanModel.diskModels({ force: req.query.refresh === '1' }); } catch {}
  res.json(_scanSettingsPayload(models));
});

app.post('/api/ai/scan-settings', async (req, res) => {
  const body = req.body || {};
  const patch = {};
  for (const k of ['scanModel', 'whenNotLoaded', 'gpuFreeForWatch', 'unloadIdleMin']) {
    if (body[k] !== undefined) patch[k] = body[k];
  }
  // A scan model has to read pictures: refuse one LM Studio lists as text only.
  if (typeof patch.scanModel === 'string' && patch.scanModel.trim()) {
    let rows = [];
    try { rows = await scanModel.diskModels(); } catch {}
    const row = rows.find(r => r.modelKey === patch.scanModel.trim());
    if (row && row.vision === false) {
      return res.status(400).json({ error: `${row.modelKey} cannot read pictures (LM Studio lists it as text only). Pick a vision model.` });
    }
  }
  const out = scanModel.setSettings(patch);
  if (out.error) return res.status(400).json({ error: out.error });
  // The temporary pick from the scan panel or Backend is left alone: text
  // features use it too. While one is set it outranks this choice for scans,
  // and the Scanning group says so.
  let models = [];
  try { models = await scanModel.diskModels(); } catch {}
  res.json(_scanSettingsPayload(models));
});

// "Load anyway" on the Waiting tab: load the scan model whatever the room check says.
app.post('/api/ai/scan-model/load', async (req, res) => {
  if (aiScanMode.isOff()) return _aiScanOff(res);
  const w = await importQueue.loadNow();
  res.json({ ok: !!w && w.code === 'loading', wait: w || null, status: scanModel.status() });
});

// "Open LM Studio": start the LM Studio app on this PC (the window, not just
// the server). Only from its usual install places; never a path from the client.
app.post('/api/ai/open-lmstudio', (req, res) => {
  const out = _openLmStudio();
  if (!out.ok) return res.status(404).json({ error: out.error });
  res.json({ ok: true });
});

function _openLmStudio() {
  // LM Studio on Linux is an AppImage saved wherever the user put it: there
  // is no usual place to look, so say what to do instead of "not found".
  if (process.platform !== 'win32' && process.platform !== 'darwin') {
    return { ok: false, error: 'Vault cannot open LM Studio for you here. Open LM Studio yourself, then try again.' };
  }
  const candidates = [];
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA;
    const pf = process.env.ProgramFiles;
    if (local) candidates.push(path.join(local, 'Programs', 'LM Studio', 'LM Studio.exe'), path.join(local, 'Programs', 'lm-studio', 'LM Studio.exe'));
    if (pf) candidates.push(path.join(pf, 'LM Studio', 'LM Studio.exe'));
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/LM Studio.app');
  }
  const exe = candidates.find(p => { try { return fs.existsSync(p); } catch { return false; } });
  if (!exe) {
    return { ok: false, error: process.platform === 'darwin'
      ? 'LM Studio was not found in its usual place. Open it from your Applications folder.'
      : 'LM Studio was not found in its usual place. Open it from the Start menu.' };
  }
  try {
    const { spawn } = require('child_process');
    const child = process.platform === 'darwin'
      ? spawn('open', [exe], { detached: true, stdio: 'ignore' })
      : spawn(exe, [], { detached: true, stdio: 'ignore', windowsHide: false });
    child.on('error', () => {});
    child.unref();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// ── "Which model?" — answering LM Studio's multiple-models 400 ──────────────
// LM Studio only ignores the `model` field while exactly one model is loaded.
// Load a second (Vault's own setup guide causes this — semantic search wants an
// embedding model too) and every scan request is rejected 400 until one is
// named. lib/model-health.js classifies that, the import queue halts on it with
// pausedBy() === 'model-choice', and these two routes let the panel resolve it.
//
// The choice lives in llm-client process memory only — deliberately NOT in
// vault-settings.json. It describes what happens to be loaded right now, and a
// stale saved value would silently pin scans to a model that has since gone.
app.get('/api/ai/models', async (req, res) => {
  const llm = require('../lib/llm-client');
  try {
    // Reads the registry unless asked to check. This route used to probe on
    // every call, and it is called by the Backend tab's 5 s poll and by every
    // scan-panel picker rebuild, which is most of why LM Studio's log was full
    // of Vault. Refresh in Settings > Backend sends ?refresh=1.
    await aiSlots.refresh({ force: req.query.refresh === '1' });
    const states = aiSlots.endpointStates();
    const fams = aiSlots.families(llm.currentFamily({ forScan: true }));
    const models = [];
    for (const f of fams) for (const i of f.instances) if (i.alive) models.push({ id: i.id });
    const errors = states.filter(s => s.error).map(s => `${s.url}: ${s.error}`);
    res.json({
      models,
      // Copies of one model are ONE choice for the picker: naming the family
      // uses all of them, which is the whole point of loading extras.
      families: fams.map(f => ({
        family: f.family,
        vision: aiSlots.familyVision(f.family),
        count: f.instances.filter(i => i.alive).length,
        endpoints: new Set(f.instances.filter(i => i.alive).map(i => i.endpoint)).size,
      })),
      // What a request would carry today: the session pick, unless AI_MODEL
      // (which outranks it) is set.
      current: llm.resolveModel({ forScan: true }) || null,
      // The temporary picks, per kind, so the Backend page can say which is in charge.
      picks: { vision: llm.getSessionModel({ kind: 'vision' }) || null, text: llm.getSessionModel({ kind: 'text' }) || null },
      // What actually decides, per kind, by the same rules a scan uses.
      decides: {
        vision: _decides('vision'),
        text: _decides('text'),
      },
      error: (models.length === 0 && errors.length) ? errors.join('; ') : null,
    });
  } catch (err) {
    // A backend that is down must not turn into a broken picker.
    res.json({ models: [], families: [], current: null, error: err.message });
  }
});

/** Which model a scan of this kind asks for, and what decided it. */
function _decides(kind) {
  const llm = require('../lib/llm-client');
  const model = llm.resolveModel(kind === 'vision' ? { forScan: true } : { forTextScan: true }) || null;
  let by = 'auto';
  if (config.lmStudio.model) by = 'env';
  else if (llm.getSessionModel({ kind })) by = 'pick';
  else if (model) by = 'saved';
  return { model, by };
}

app.post('/api/ai/model-choice', (req, res) => {
  const raw = req.body?.model;
  // 'vision' (pictures and videos) or 'text' (documents, audio): the panel's
  // picker answers for the kind of file that asked. None: both (Backend).
  const kind = req.body?.kind === 'vision' || req.body?.kind === 'text' ? req.body.kind : null;
  const llm = require('../lib/llm-client');
  // null / 'auto' means "stop pinning anything" — the way back out of a choice
  // made for a model that has since been unloaded.
  const clearing = raw === null || raw === undefined
    || (typeof raw === 'string' && (raw.trim() === '' || raw.trim().toLowerCase() === 'auto'));
  if (!clearing && typeof raw !== 'string') {
    return res.status(400).json({ error: 'model must be text, or null for auto' });
  }
  const model = llm.setSessionModel(clearing ? null : raw, { kind });
  // The question this answers clears itself: making the user press Resume
  // straight after picking would be asking the same question twice. A pick
  // for one kind never clears (or holds) the other kind's question.
  const resumed = importQueue.answerChoice(kind);
  res.json({ ok: true, model, family: llm.currentFamily({ forScan: true }), resumed });
});

/* ── AI servers and loaded instances ──────────────────────────────────────
   Two different things share this space and are easy to confuse, so the UI
   copy separates them and so does this code: an ENDPOINT is another program or
   another machine, while an INSTANCE is one more copy of a model loaded inside
   an endpoint that is already there. Nearly everyone wants the second. */

function _endpointsPayload() {
  return { source: config.lmStudio.endpointSource, endpoints: aiSlots.endpointStates() };
}

app.get('/api/ai/endpoints', (req, res) => res.json(_endpointsPayload()));

app.post('/api/ai/endpoints', async (req, res) => {
  if (config.lmStudio.endpointSource === 'env') {
    return res.status(409).json({ error: 'The AI servers are set by LM_STUDIO_URLS when Vault starts, so they cannot be changed here.' });
  }
  const { urls, error } = aiSlots.normalizeEndpoints(req.body?.endpoints);
  if (error) return res.status(400).json({ error });
  appSettings.set({ aiEndpoints: urls });
  config.lmStudio.endpointSource = 'settings';
  try {
    await require('../lib/llm-client').setEndpoints(urls);
  } catch { /* the probe failing is reported per endpoint, not as a save failure */ }
  res.json(_endpointsPayload());
});

app.post('/api/ai/endpoints/test', async (req, res) => {
  const { url, error } = aiSlots.normalizeEndpoint(req.body?.url);
  if (error) return res.status(400).json({ error });
  // The registry's own probe, so "N loaded" here means what it means in the
  // servers list: models in VRAM, not models sitting on disk.
  try {
    const probed = await aiSlots.probe(url);
    if (probed.ids === null) {
      return res.json({ url, reachable: false, loaded: null, error: probed.error });
    }
    res.json({ url, reachable: true, loaded: probed.ids.length, error: null });
  } catch (err) {
    res.json({ url, reachable: false, loaded: null, error: err.message || 'no answer' });
  }
});

function _instancesPayload() {
  const llm = require('../lib/llm-client');
  const current = llm.currentFamily({ forScan: true });
  const activeSlots = importQueue.activeSlots();
  const workersPerInstance = importQueue.getWorkersPerInstance();
  return {
    current,
    // Set when the choice names ONE copy (AI_MODEL=m:2, or a picker that sent
    // an exact id) rather than a family. The family's other rows are still
    // listed so the user can see them, but only this one is being used, and
    // activeSlots counts only this one.
    pinnedId: llm.currentPin({ forScan: true }),
    workersPerInstance,
    activeSlots,
    // The real pool size. It equals activeSlots × workersPerInstance whenever
    // any instance is known, and stays at the pre-slot default when none is, so
    // the footer line never claims the queue is running zero files at a time.
    inFlightMax: importQueue.getConcurrency(),
    families: aiSlots.families(current),
    // When the picture below was last checked against the server. The tab shows
    // it beside Refresh, because a mirror is only as good as its last look and
    // Vault no longer takes one every few seconds.
    lastCheckedAt: aiSlots.lastCheckedAt(),
    // Copies that have been asked for but are not loaded yet. They are not
    // slots and never will be under this id, so they live beside the families
    // rather than inside one: the table draws a placeholder row from them so a
    // 40 s load does not look like a button that did nothing.
    jobs: lmsCli.jobs(),
    // So the table can disable "+ Load another copy" with a reason instead of
    // offering a button that always answers with the same error.
    lmsAvailable: !!lmsCli.findLms(),
  };
}

app.get('/api/ai/instances', async (req, res) => {
  // Unforced reads answer from the cache, so the Backend tab can poll every
  // five seconds without turning into a probe every five seconds.
  try { await aiSlots.refresh({ force: req.query.refresh === '1' }); } catch {}
  res.json(_instancesPayload());
});

app.post('/api/ai/instances/enabled', (req, res) => {
  const { id, endpoint, enabled } = req.body || {};
  if (typeof id !== 'string' || !id.trim() || typeof endpoint !== 'string' || !endpoint.trim()) {
    return res.status(400).json({ error: 'id and endpoint are required' });
  }
  if (typeof enabled !== 'boolean') {
    return res.status(400).json({ error: 'enabled must be true or false' });
  }
  aiSlots.setEnabled(endpoint.trim(), id.trim(), enabled);
  res.json(_instancesPayload());
});

/* ── Loading and unloading copies through the lms CLI ─────────────────────
   Both routes share the same gate: the endpoint has to be the LM Studio on
   this PC and the CLI has to be installed, because `lms` only ever talks to
   its own local instance. Every failure answers with a plain sentence in
   `error`, which the Backend tab shows verbatim. */

/**
 * @returns {{ endpoint: string, id: string }|{ status: number, error: string }}
 */
function _cloneGate(body) {
  const endpoint = typeof body?.endpoint === 'string' ? body.endpoint.trim() : '';
  const id = typeof body?.id === 'string' ? body.id.trim() : '';
  if (!endpoint || !id) return { status: 400, error: 'id and endpoint are required' };
  if (!lmsCli.isLocalEndpoint(endpoint)) {
    return { status: 400, error: 'That AI server is on another machine, so Vault cannot load copies on it.' };
  }
  if (!lmsCli.findLms()) return { status: 400, error: lmsCli.NO_LMS };
  return { endpoint, id };
}

app.post('/api/ai/instances/clone', async (req, res) => {
  const gate = _cloneGate(req.body);
  if (gate.error) return res.status(gate.status).json({ error: gate.error });

  const rows = await lmsCli.psRows();
  const row = lmsCli.findPsRow(rows, gate.id);
  if (!row) {
    return res.status(404).json({ error: 'LM Studio is not reporting that instance any more.' });
  }
  const siblings = new Set(lmsCli.psIdentifiers(rows));
  const family = aiSlots.familyOf(gate.id);
  if (lmsCli.activeJob(family)) {
    return res.status(409).json({ error: 'A copy of that model is already loading.' });
  }
  // Every identifier in this family that is spoken for: loaded right now
  // according to `lms ps`, or claimed by a clone still loading. The bare family
  // id is a candidate like any other, so ejecting the original makes the next
  // copy the original again rather than stacking another suffix on a suffixed
  // id. The registry deliberately does NOT get a say: it is only as fresh as
  // the last probe, and a copy ejected in LM Studio since then would hold its
  // number for nothing. `lms ps` was just read, and for a local LM Studio it is
  // the authority.
  const taken = [...siblings, ...lmsCli.pendingIdentifiers()];
  const identifier = lmsCli.nextIdentifier(family, taken);
  const job = lmsCli.startClone({ family, row, identifier });
  // 202: the load runs on past this response and the registry picks the copy up
  // on its next forced refresh. Holding the request for 40 s would time out in
  // the browser long before LM Studio was done.
  res.status(202).json({
    ok: true,
    identifier,
    job: { family: job.family, identifier: job.identifier, startedAt: job.startedAt, state: job.state, error: job.error },
  });
});

app.post('/api/ai/instances/unload', async (req, res) => {
  const gate = _cloneGate(req.body);
  if (gate.error) return res.status(gate.status).json({ error: gate.error });

  const rows = await lmsCli.psRows();
  const siblings = lmsCli.psIdentifiers(rows);
  if (!siblings.includes(gate.id)) {
    return res.status(404).json({ error: 'LM Studio is not reporting that copy any more.' });
  }
  // The guard is about the FAMILY, not about which copy is the original. It
  // used to refuse the base id, which meant that after ejecting `:1` in LM
  // Studio the remaining copies could not be unloaded from here at all, and
  // that one copy is as good as another: what matters is that the model the
  // user picked for scans does not vanish out from under them by accident.
  const family = aiSlots.familyOf(gate.id);
  const alive = siblings.filter(id => aiSlots.familyOf(id) === family).length;
  if (alive < 2) {
    return res.status(400).json({
      error: 'Vault keeps one copy loaded. Unload it in LM Studio if you want the model gone.',
    });
  }
  // Verified live: `lms unload <id>` takes a positional identifier and has no
  // way to disambiguate further, and the BASE copy's identifier is also the
  // model key, so asking it to unload the base of a family with copies loaded
  // makes LM Studio pick one of them itself (it took `:2` here when asked for
  // the base). Every copy of a family is interchangeable to Vault, so the
  // outcome is the one the user asked for — one copy freed — and the table is
  // refreshed from `lms ps` straight after, so it never claims otherwise.
  const { ok, error } = await lmsCli.unloadInstance(gate.id, 'Unload pressed in Vault');
  if (!ok) return res.status(500).json({ error });
  try { await aiSlots.refresh({ force: true }); } catch {}
  res.json(_instancesPayload());
});

/**
 * Shared body of the two bulk-scan routes below.
 *
 * Both hand work to the import queue rather than scanning inline: the blocking
 * per-item /rescan route holds a request open for the whole AI call, which is
 * fine for one file and hopeless for a thousand. The queue reports in the scan
 * panel and inherits its pause / halt-on-dead-model behaviour for free.
 *
 * @param {boolean} force  include rows that already scanned successfully.
 *   Off, only rows carrying a processing_error (a real failure or the
 *   'unscanned' stub marker) move — so sending an entire selection is safe.
 * @returns {object|{status:number, error:string}} the response body
 */
function _queueBulkScan(rawIds, { force = false } = {}) {
  if (!Array.isArray(rawIds) || rawIds.length === 0) {
    return { status: 400, error: 'ids must be a non-empty array' };
  }
  // Select all can hand this the entire library, so ids arrive by the thousand.
  const ids = [...new Set(rawIds.map(v => (typeof v === 'number' && Number.isInteger(v) ? v
    : (typeof v === 'string' && /^\s*\d+\s*$/.test(v) ? Number(v) : null))).filter(v => v !== null))];
  if (ids.length === 0) return { status: 400, error: 'no valid ids' };

  // One statement per 500 ids, not one per id: getById in a loop cost ~100µs
  // each, so a 20k retry blocked the event loop (no streaming, no thumbnails)
  // for seconds. The WHERE clause does the "needs scanning" filter too.
  const needsScan = force ? '' :
    'AND processing_error IS NOT NULL AND processing_error != \'\'';
  const handle = db.get();
  const rows = [];
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    rows.push(...handle.prepare(
      `SELECT id, filepath, filename, media_type, processing_error FROM media
        WHERE id IN (${chunk.map(() => '?').join(',')})
          AND user_trashed = 0 AND media_type <> 'mix' ${needsScan}`
    ).all(...chunk));
  }

  let queued = 0, alreadyQueued = 0, missing = 0, reprocessed = 0;
  for (const row of rows) {
    if (!fs.existsSync(row.filepath)) { missing++; continue; }
    // enqueue dedupes on filepath; counting its verdict rather than the loop
    // keeps the toast honest when some of the selection is already in flight.
    const { added } = importQueue.enqueue({
      id: row.id, filepath: row.filepath, filename: row.filename, mediaType: row.media_type,
    });
    if (added) {
      queued++;
      if (!row.processing_error) reprocessed++;
    } else {
      alreadyQueued++;
    }
  }
  return { queued, alreadyQueued, missing, reprocessed, skipped: ids.length - rows.length };
}

// Re-queue files whose AI scan never landed — the bulk bar's ↻ Retry errors.
// Not a "rescan": rows that scanned fine are skipped, so sending the whole
// selection is safe and only the failures move.
app.post('/api/media/retry-errors', (req, res) => {
  if (aiScanMode.isOff()) return _aiScanOff(res);
  const out = _queueBulkScan(req.body?.ids, { force: false });
  if (out.status) return res.status(out.status).json({ error: out.error });
  res.json(out);
});

// Mark as playable: clear the "failed to play" mark on the selected files so
// playback tries them again (the bulk bar's Mark as playable). Files without
// the mark are left alone, so sending the whole selection is safe.
app.post('/api/media/clear-playback-failed', (req, res) => {
  const raw = req.body?.ids;
  if (!Array.isArray(raw) || raw.length === 0) return res.status(400).json({ error: 'ids must be a non-empty array' });
  const ids = [...new Set(raw.map(v => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v
    : (typeof v === 'string' && /^\s*\d+\s*$/.test(v) ? Number(v) : null))).filter(v => v !== null))];
  if (ids.length === 0) return res.status(400).json({ error: 'no valid ids' });
  const handle = db.get();
  let cleared = 0;
  handle.transaction(() => {
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      cleared += handle.prepare(
        `UPDATE media SET playback_failed = 0
          WHERE id IN (${chunk.map(() => '?').join(',')}) AND COALESCE(playback_failed, 0) <> 0`
      ).run(...chunk).changes;
    }
  })();
  res.json({ cleared });
});

// Force refresh: read files again (media info, thumbnail, hover frames) and
// clear a stale processing error, without redoing the AI scan (lib/import-add.js
// forceRefresh). A few files answer with the outcome; a big selection runs in
// the background (one ffprobe per file adds up) and answers 202 straight away.
const FORCE_REFRESH_INLINE = 20;
const FORCE_REFRESH_MAX = 100_000;
let _forceRefreshJob = null;      // { total, startedAt } while a background run goes

app.post('/api/media/force-refresh', async (req, res) => {
  const raw = req.body?.ids;
  if (!Array.isArray(raw) || raw.length === 0) return res.status(400).json({ error: 'ids must be a non-empty array' });
  const ids = [...new Set(raw.map(v => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v
    : (typeof v === 'string' && /^\s*\d+\s*$/.test(v) ? Number(v) : null))).filter(v => v !== null))];
  if (!ids.length) return res.status(400).json({ error: 'no valid ids' });
  if (ids.length > FORCE_REFRESH_MAX) return res.status(400).json({ error: `Pick ${FORCE_REFRESH_MAX} files or fewer at a time.` });
  // From a selection: only the files that carry an error (a big selection
  // must not remake every thumbnail in it).
  if (req.body?.onlyErrored === true) {
    const handle = db.get();
    const keep = [];
    for (let i = 0; i < ids.length; i += 900) {
      const chunk = ids.slice(i, i + 900);
      for (const r of handle.prepare(
        `SELECT id FROM media WHERE id IN (${chunk.map(() => '?').join(',')})
           AND processing_error IS NOT NULL AND processing_error != '' AND processing_error != 'unscanned'`
      ).all(...chunk)) keep.push(r.id);
    }
    ids.length = 0;
    ids.push(...keep);
    if (!ids.length) return res.json({ refreshed: [], stillBroken: [], missing: [], queued: [], noProbe: false, rows: [] });
  }
  const importAdd = require('../lib/import-add');
  const isLocked = () => vault.isLocked();
  if (ids.length <= FORCE_REFRESH_INLINE) {
    const out = await importAdd.forceRefresh(ids, { isLocked });
    return res.json({ ...out, rows: out.refreshed.map(id => db.getById(id)).filter(Boolean) });
  }
  if (_forceRefreshJob) return res.status(409).json({ error: 'A force refresh is already running. Try again when it is done.' });
  _forceRefreshJob = { total: ids.length, startedAt: Date.now() };
  res.status(202).json({ started: true, count: ids.length });
  importAdd.forceRefresh(ids, { isLocked })
    .then(out => console.log(`[Refresh] force refresh: ${out.refreshed.length} read again, ${out.stillBroken.length} still unreadable, ${out.missing.length} missing`))
    .catch(err => console.warn(`[Refresh] force refresh failed: ${err.message}`))
    .finally(() => { _forceRefreshJob = null; });
});

// Bulk rescan — the scan-status filter's "Rescan these (N)" button.
//
// Same queue, one extra switch: force also re-runs files that scanned FINE.
// That is a real cost (full AI analysis per file) but not a destructive one —
// the queue drives the same processFile({reprocess, retryErrors}) the per-file
// rescan uses, and db.saveMedia UPSERTs only the AI-derived columns, so notes,
// stars, ratings, flags, view counts and thumbnails all survive. The client
// still confirms before sending force, because the GPU time is the user's.
app.post('/api/media/batch-rescan', (req, res) => {
  if (aiScanMode.isOff()) return _aiScanOff(res);
  const out = _queueBulkScan(req.body?.ids, { force: req.body?.force === true });
  if (out.status) return res.status(out.status).json({ error: out.error });
  res.json(out);
});

/* ── Library migration (Settings › Library) ────────────────────────────────
   The viewer's front end for `node vault.js migrate`. Both routes run the
   SAME planner the CLI does (commands/migrate.js) — it prints nothing and
   throws instead of exiting, precisely so it can be shared.

   /preview plans and returns the report. /apply RE-PLANS from the same inputs
   and writes that: the client never submits a plan. A plan is a list of row
   ids and destination paths, and honouring one from the browser would let a
   crafted request repoint arbitrary records at arbitrary paths — and even an
   honest one goes stale the moment a scan finishes or a file moves between
   the two clicks. Re-planning costs one pass over the library and removes the
   whole class of problem.

   Neither runs while files are being scanned: processFile writes rows by
   filepath, so repointing underneath a live scan is how you get a row pointing
   at one file with another file's metadata. */

/** Shared input parsing — the two routes must agree on what a request means. */
function _migrateParams(body) {
  const raw = body?.mode;
  const mode = raw === 'relink' ? 'relink' : (raw === 'auto' ? 'auto' : 'prefix');
  const str = (v) => (typeof v === 'string' ? v.trim() : '');
  if (mode === 'relink' || mode === 'auto') {
    const newRoot = str(body?.newRoot);
    if (!newRoot) return { error: 'Choose the new folder first.' };
    return { mode, newRoot };
  }
  const oldPrefix = str(body?.oldPrefix);
  const newPrefix = str(body?.newPrefix);
  if (!oldPrefix || !newPrefix) return { error: 'Enter both the old path and the new path.' };
  if (oldPrefix === newPrefix) return { error: 'The old path and the new path are the same.' };
  return { mode, oldPrefix, newPrefix };
}

/**
 * The vault's scan probe: a running scan blocks non-forced locks, keeps the
 * autolock clock alive and refuses a password set or change (a rekey rewrites
 * every page and must not race a scan's writes). A scan that is actually
 * running always counts, in every mode: a file let finish after AI scan went
 * Off, and one cut off for playback in Auto until its abort has unwound
 * (lib/import-queue.js inFlight; a one-file rescan stays in _rescanning until
 * its scan has returned). Only work that is not running is left out: in Off
 * nothing waits in the line, and held for playback in Auto the queue reports
 * idle by itself (lib/import-queue.js isActive).
 */
function _vaultScanProbe() {
  return importQueue.inFlight()
    || (!aiScanMode.isOff() && importQueue.isActive())
    || _rescanning.size > 0
    || facesService.instance().isBusy();
}

/** True while anything is mid-scan — migration has to wait for it. */
function _scanBusy() {
  return importQueue.isActive() || _rescanning.size > 0 || facesService.instance().isBusy();
}

/* ── The migrate job runner ────────────────────────────────────────────────
   A migrate over a real library is minutes of work, so it cannot be "whatever
   the request happens to be doing". It is a JOB: one slot, owned by the
   server, outliving the request that started it.

   That buys three things the user actually asked for. Progress (the planners
   tick as they go). Survival — closing the modal, switching sections or
   reloading the page cannot cancel anything, because nothing is tied to the
   request lifecycle. And a result that waits: the summary stays parked until
   the next job starts or the TTL expires, so a client that wandered off gets
   the full report when it comes back rather than being told to run it again.

   One slot, not a queue: two concurrent migrates would race for the same rows
   and the same destination paths. A second start gets 409 and the jobId, so
   the other tab can attach to the run already going instead. */
const _migrateJob = (() => {
  const RESULT_TTL_MS = 60 * 60 * 1000;   // how long a finished report waits
  // Don't call a rate meaningful until the sample is worth something.
  const ETA_MIN_MS = 2000;
  const ETA_MIN_FRACTION = 0.05;

  let job = null;
  let seq = 0;

  /** Rebaseline whenever the phase or the size of the work changes — a rate
   *  measured while walking a folder says nothing about matching rows. */
  function tick(j, processed, total, phase) {
    if (!j.base || j.base.phase !== phase || j.base.total !== total) {
      j.base = { phase, total, processed, at: Date.now() };
    }
    j.phase = phase;
    j.processed = processed;
    j.total = total;
  }

  function etaMs(j) {
    if (j.done || !j.base || !j.total) return null;
    const dp = j.processed - j.base.processed;
    const dt = Date.now() - j.base.at;
    if (dp <= 0) return null;
    if (dt < ETA_MIN_MS && (dp / j.total) < ETA_MIN_FRACTION) return null;
    return Math.round((j.total - j.processed) * dt / dp);
  }

  async function execute(j) {
    const migrate = require('../commands/migrate');
    const onTick = (p, t, phase) => tick(j, p, t, phase);
    try {
      const report = j.mode === 'auto'
        ? await migrate.planAuto(j.inputs.newRoot, { onTick })
        : j.mode === 'relink'
          ? await migrate.planRelink(j.inputs.newRoot, { onTick })
          : await migrate.planPrefix(j.inputs.oldPrefix, j.inputs.newPrefix, { onTick });

      if (j.kind === 'apply') {
        // Announce 'writing', then HOLD before the transaction starts.
        // apply() is one synchronous block, so without a pause here the phase
        // is set and the loop is seized in the same tick: no poll could
        // observe it, and the UI would jump from "matching" straight to
        // "done" with an unexplained freeze in between. A single setImmediate
        // is too narrow to be reliable — it only helps if a request happens to
        // be queued at that exact instant — so wait long enough that the
        // 1s-interval poller is certain to see it. Negligible next to the
        // write it precedes, and it buys an honest progress line.
        const planned = report.rewrite.length + report.absorb.length;
        tick(j, 0, planned, 'writing');
        await new Promise(r => setTimeout(r, 120));
        j.applied = migrate.apply(report, { onTick });
        // Paths moved, so the cached "missing from disk" tally is meaningless.
        _missingCount.invalidate();
        embeddings.invalidateCache();
      }
      j.summary = migrate.summarize(report);
    } catch (err) {
      j.error = err && err.message ? err.message : String(err);
      j.errorCode = err && err.code ? err.code : null;
    } finally {
      j.done = true;
      j.finishedAt = Date.now();
      j.phase = 'done';
    }
  }

  function expired(j) {
    return j && j.done && (Date.now() - j.finishedAt) > RESULT_TTL_MS;
  }

  return {
    isRunning() { return !!(job && !job.done); },
    currentId() { return job ? job.id : null; },

    /** @returns {{job}|{status,error}} */
    start(kind, params) {
      if (job && !job.done) {
        return { status: 409, error: 'A migrate is already running', jobId: job.id };
      }
      job = {
        id: `mig-${++seq}-${Date.now()}`,
        kind, mode: params.mode, inputs: params,
        startedAt: Date.now(), finishedAt: null,
        phase: 'starting', processed: 0, total: 0, base: null,
        done: false, error: null, errorCode: null, summary: null, applied: null,
      };
      // Deliberately NOT awaited and NOT attached to the request: the run has
      // to outlive whatever HTTP call kicked it off.
      job.promise = execute(job);
      return { job };
    },

    /** Resolve early if the job finishes inside `ms` — the small-library path. */
    async settleWithin(ms) {
      if (!job || job.done) return true;
      const mine = job;
      await Promise.race([mine.promise, new Promise(r => setTimeout(r, ms))]);
      return mine.done;
    },

    /** Serializable snapshot. null once a finished result has aged out. */
    status() {
      if (!job || expired(job)) return null;
      return {
        jobId: job.id,
        running: !job.done,
        kind: job.kind,
        mode: job.mode,
        inputs: job.inputs,
        phase: job.phase,
        processed: job.processed,
        total: job.total,
        elapsedMs: (job.finishedAt || Date.now()) - job.startedAt,
        etaMs: etaMs(job),
        done: job.done,
        error: job.error,
        errorCode: job.errorCode,
        applied: job.applied,
        report: job.summary,
      };
    },
  };
})();

// Face auto-indexing must never enqueue while a migrate runs (the route half
// of that rule is MIGRATE_BLOCKED_ROUTES).
facesService.setMigrateProbe(() => _migrateJob.isRunning());
// The people sorting job and the model switch after a start or an unlock run
// in the quiet start, after the library is on screen (lib/settle.js).
facesService.setStartGate((name, job) => settle.after(name, job));

/* Auto-index hook: the import queue finished a file that add-paths created
   (item.fresh). Fires whether the AI scan succeeded or not: faces do not
   depend on it. The service decides the rest (feature on, auto-index on,
   models ready, no migrate running, eligible kind). */
importQueue.onItemDone((item) => {
  if (!item || !item.fresh) return;
  try { facesService.instance().autoEnqueue(item.id); } catch (err) {
    console.warn(`[Faces] auto-index hook failed for ${item.id}: ${err.message}`);
  }
});

// Locking drops every thumbnail held in memory (the "only while running"
// cache and pictures read from inside files): nothing decrypted outlives it.
thumbnails.setLockProbe(() => vault.isLocked());
vault.onChange((e) => {
  if (e === 'locking' || e === 'locked') thumbnails.clearMemory();
  else if (e === 'unlocked') thumbnails.onUnlock();
});

// Locking stops face work and drops every face vector held in memory.
vault.onChange((e) => {
  if (e === 'locked') facesService.instance().onVaultLocked();
  else if (e === 'unlocked') facesService.instance().onVaultUnlocked();
});

/** Shared start path for both routes — they differ only in `kind`. */
async function _migrateStart(kind, req, res) {
  const p = _migrateParams(req.body);
  if (p.error) return res.status(400).json({ error: p.error });
  if (_scanBusy()) {
    return res.status(409).json({ error: 'A scan is running. Pause it or let it finish first.' });
  }

  const started = _migrateJob.start(kind, p);
  if (started.error) {
    // Hand back the jobId so the caller can attach to the run in progress
    // rather than just being refused.
    return res.status(409).json({ error: started.error, jobId: started.jobId, running: true });
  }

  // Hybrid: a small library finishes before anyone can blink, and making that
  // case round-trip through a poll would be a downgrade. Give it a second.
  const finished = await _migrateJob.settleWithin(1000);
  const s = _migrateJob.status();
  if (finished && s) {
    if (s.error) {
      return res.status(s.errorCode === 'EMIGRATEROOT' ? 400 : 500).json({ error: s.error });
    }
    return res.json({
      ok: true, done: true, jobId: s.jobId, elapsedMs: s.elapsedMs,
      dryRun: kind === 'preview', applied: s.applied, report: s.report,
    });
  }
  res.status(202).json({ ok: true, done: false, jobId: started.job.id });
}

app.post('/api/migrate/preview', (req, res) => { _migrateStart('preview', req, res); });
app.post('/api/migrate/apply', (req, res) => { _migrateStart('apply', req, res); });

// Current or last migrate — progress while it runs, the report once it lands.
// No per-client state: any tab, any reload, same answer.
app.get('/api/migrate/job', (req, res) => {
  res.json(_migrateJob.status() || { running: false, idle: true });
});

/* ── "N files missing from disk": the banner's source ──────────────────────
   One existence check per live row, which on a big library (and on a network
   share that does not answer) must never hold the server. So the sweep is
   lib/missing-sweep.js: rows read a page at a time, every check in a worker
   thread with a timeout, volume by volume (a volume that is not there or does
   not answer is skipped, nothing on it marked), and the same answer kept in
   media.missing_since for the Missing filter. The route answers from cache.

   First call returns {computing:true, count:null} and the client polls. The
   TTL is generous because the answer only changes when files move; a migrate
   apply invalidates it, the header's Refresh only expires it. */
const _missingCount = (() => {
  const TTL_MS = 5 * 60 * 1000;
  let value = null;         // { count, total, at }
  let running = null;       // in-flight promise
  let gen = 0;              // bumped by invalidate(); a sweep started under an
                            // older gen stops at its next step: it was
                            // looking at files from before whatever moved them.

  /**
   * The sweep itself is lib/missing-sweep.js: paged, every existence check in
   * a worker thread with a timeout, volume by volume, and it also brings
   * media.missing_since in line (the Missing filter) with the same answer.
   * `auto`: the timed sweep, which leaves network and removable drives alone.
   */
  async function compute({ auto = false } = {}) {
    const myGen = gen;
    const watchers = require('../lib/watchers');
    let watchedRoots = [];
    let holdRoots = [];
    try {
      const folders = require('../lib/watchers/store').listFolders().filter(f => f.enabled);
      const offline = watchers.manager().offline;
      watchedRoots = folders.map(f => f.path);
      holdRoots = folders.filter(f => offline.has(f.id)).map(f => f.path);
    } catch { /* no watched folders table yet */ }
    const out = await require('../lib/missing-sweep').sweep({
      getDb: () => db.get(),
      stopped: () => myGen !== gen || vault.isLocked() || _migrateJob.isRunning(),
      store: require('../lib/watchers/store'),
      auto, watchedRoots, holdRoots,
    });
    if (!out || myGen !== gen) return null;
    value = { count: out.count, total: out.total, at: Date.now(), skipped: out.skipped };
    return value;
  }

  return {
    invalidate() { value = null; gen++; },
    /** The cached count is out of date, but a sweep under way may finish (watcher writes). */
    expire() { value = null; },
    /** The quiet timed sweep (network and removable drives left alone). */
    sweepQuietly() {
      if (running || vault.isLocked() || _migrateJob.isRunning()) return;
      running = compute({ auto: true }).catch(() => null).finally(() => { running = null; });
    },
    /**
     * Cached answer, kicking off a recompute when there isn't a fresh one. A
     * stale read (the banner) runs the quiet variant that leaves network and
     * removable drives alone; only an explicit check (?refresh=1) probes them.
     */
    get({ full = false } = {}) {
      const fresh = value && (Date.now() - value.at) < TTL_MS;
      // Quiet start (lib/settle.js): right after a start or an unlock the
      // banner gets what the library already knows (the rows marked missing,
      // from the partial index, no file looked at) and the sweep waits for
      // the gate, where it is queued. Only an explicit check sweeps at once.
      if (!fresh && !full && !running && !vault.isLocked() && !settle.isOpen()) {
        settle.after('missing-sweep', () => this.sweepJob());
        if (value) return { ...value, computing: false, stale: true, pending: true };
        let count = null;
        try { count = require('../lib/missing-sweep').knownCount(db.get()); } catch {}
        if (count !== null) return { count, total: null, at: null, computing: false, known: true, pending: true };
        return { count: null, total: null, at: null, computing: false, pending: true };
      }
      if (!fresh && !running && !vault.isLocked()) {
        running = compute({ auto: !full }).catch(() => null).finally(() => { running = null; });
      }
      if (fresh) return { ...value, computing: false };
      return { count: value ? value.count : null, total: value ? value.total : null,
               at: value ? value.at : null, computing: true, stale: !!value };
    },
    /** The quiet sweep as a settle job: resolves when it is done. A count
     *  still fresh (an unlock soon after a lock) needs none. */
    sweepJob() {
      if (value && (Date.now() - value.at) < TTL_MS) return Promise.resolve();
      this.sweepQuietly();
      return running || Promise.resolve();
    },
  };
})();
// The first sweep after a start or an unlock: once the library is on screen.
vault.onChange((e) => { if (e === 'unlocked') settle.after('missing-sweep', () => _missingCount.sweepJob()); });

// ?refresh=1 starts a fresh sweep (the banner, after a relink); ?expire=1
// only drops the cached answer (the header's Refresh), so the next read
// recomputes it in the background instead of a full sweep per click.
app.get('/api/library/missing-count', (req, res) => {
  if (req.query.expire === '1') { _missingCount.expire(); return res.json({ expired: true }); }
  const full = req.query.refresh === '1';
  if (full) _missingCount.invalidate();
  res.json(_missingCount.get({ full }));
});

// Cancel: drop everything still queued. Destructive (the panel makes it a
// two-click confirm), so it never touches rows already scanned.
app.post('/api/import/queue/cancel', (req, res) => {
  const { dropped, active } = importQueue.cancel();
  res.json({ dropped, active, status: importQueue.status() });
});

// ── Path-based import — Vault's ONLY import model: RECORD locations, never
// copy. The browser can't see dropped files' paths (security boundary), but
// this local server can pop a native folder OR file picker and hand the real
// on-disk paths straight to add-paths → insertStubs (no bytes ever copied).

// ── Native pickers (folder + multi-file) — ONE shared C# shim skeleton ─────
// Both pickers use the MODERN IFileOpenDialog (quick links, address bar), not
// the ancient FolderBrowserDialog tree. PowerShell 5.1 can only reach it
// through COM interop, so a C# shim is compiled via Add-Type; the shared
// skeleton lives in PICKER_CS_TOP/_BOTTOM so interop fixes land in BOTH
// pickers at once. Four Windows realities are handled explicitly:
//   • DPI: powershell.exe isn't per-monitor DPI-aware, so on a scaled display
//     (125/150/200%) the dialog rendered at 96 DPI and was bitmap-stretched
//     into a blur. EnsureDpiAware() upgrades the dialog thread to
//     per-monitor-v2 BEFORE any window exists — thread-level first (works even
//     where the process default is locked by a manifest), then process-level
//     fallbacks for older Windows.
//   • COM identity: the interface is declared with IFileOpenDialog's OWN IID
//     (d57c7288-…). It used to carry IFileDialog's (42f85136-…), which the
//     shell answers with a DIFFERENT vtable — every IFileDialog-level method
//     still worked (so the folder picker never failed), but slot 27, where
//     this declaration puts GetResults, held an unrelated function and
//     multi-select silently returned nothing. Confirmed by QI pointer
//     comparison: the two IIDs yield different vtables with different slot-27
//     entries.
//   • on top: the dialog is given a hidden TOPMOST owner window, so it renders
//     above the browser WITHOUT injecting synthetic keystrokes (an earlier
//     Alt-key focus hack dismissed the dialog after ~1s and wedged the
//     process — owner-window z-order is the documented, non-destructive way).
//   • dark mode: best-effort via uxtheme SetPreferredAppMode (undocumented
//     ordinal 135); on systems where it's unavailable the dialog is light.
// A healthy shim ALWAYS prints something: path(s) on OK, or PICK_CANCEL when
// the dialog is dismissed. Empty stdout therefore means the shim itself broke
// (compile/COM error) and the endpoints report THAT loudly instead of faking
// a user cancel.

const PICK_CANCEL = '::CANCEL::';    // stdout sentinel — never a legal path

// Fixed client GUIDs (IFileDialog::SetClientGuid): each kind of Vault window
// opens where Vault last used it, separate from PowerShell's shared state and
// from each other. Never change them, or users lose the remembered folder.
const PICKER_CLIENT_GUID = '9fb4b93b-8fc5-489d-abf9-06d6566a093b';   // add a folder / add files
const SAVER_CLIENT_GUID = '045639f5-70b9-4d34-b5b7-d5b95904a74f';    // save a playlist

const PICKER_CS_TOP = `
$src = @'
using System;
using System.Text;
using System.Runtime.InteropServices;

namespace VaultPick {
  [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")]
  internal class FileOpenDialogRCW {}

  // IFileOpenDialog's OWN IID. With IFileDialog's (42f85136-...) here, the
  // shell hands back a vtable whose GetResults slot is an unrelated function.
  [ComImport, Guid("d57c7288-d4ad-4768-be02-9d969532d960"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  internal interface IFileOpenDialog {
    [PreserveSig] uint Show(IntPtr hwndParent);
    void SetFileTypes(uint c, IntPtr rg);
    void SetFileTypeIndex(uint i);
    void GetFileTypeIndex(out uint o);
    void Advise(IntPtr p, out uint c);
    void Unadvise(uint c);
    void SetOptions(uint fos);
    void GetOptions(out uint fos);
    void SetDefaultFolder(IntPtr si);
    void SetFolder(IntPtr si);
    void GetFolder(out IntPtr si);
    void GetCurrentSelection(out IntPtr si);
    void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string n);
    void GetFileName(out IntPtr n);
    void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string t);
    void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string t);
    void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string t);
    void GetResult(out IShellItem si);
    void AddPlace(IntPtr si, int f);
    void SetDefaultExtension([MarshalAs(UnmanagedType.LPWStr)] string e);
    void Close(uint hr);
    void SetClientGuid(ref Guid g);
    void ClearClientData();
    void SetFilter(IntPtr f);
    void GetResults(out IShellItemArray e);
    void GetSelectedItems(out IntPtr e);
  }

  [ComImport, Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  internal interface IShellItem {
    void BindToHandler(IntPtr pbc, ref Guid bhid, ref Guid riid, out IntPtr ppv);
    void GetParent(out IShellItem ppsi);
    void GetDisplayName(uint sigdn, out IntPtr ppszName);
    void GetAttributes(uint mask, out uint attrs);
    void Compare(IShellItem psi, uint hint, out int order);
  }

  [ComImport, Guid("b63ea76d-1f85-456f-a19c-48159efa858b"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  internal interface IShellItemArray {
    void BindToHandler(IntPtr pbc, ref Guid rbhid, ref Guid riid, out IntPtr ppvOut);
    void GetPropertyStore(int flags, ref Guid riid, out IntPtr ppv);
    void GetPropertyDescriptionList(IntPtr keyType, ref Guid riid, out IntPtr ppv);
    void GetAttributes(int dwAttribFlags, uint sfgaoMask, out uint psfgaoAttribs);
    void GetCount(out uint pdwNumItems);
    void GetItemAt(uint dwIndex, out IShellItem ppsi);
    void EnumItems(out IntPtr ppenumShellItems);
  }

  public static class Picker {
    [DllImport("user32.dll", SetLastError = true)] static extern IntPtr CreateWindowEx(
      uint exStyle, string cls, string name, uint style,
      int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr inst, IntPtr param);
    [DllImport("user32.dll")] static extern bool DestroyWindow(IntPtr h);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("kernel32.dll")] static extern IntPtr GetModuleHandle(string m);
    [DllImport("uxtheme.dll", EntryPoint = "#135")] static extern int SetPreferredAppMode(int mode);
    [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr ctx);
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);
    [DllImport("shcore.dll")] static extern int SetProcessDpiAwareness(int mode);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();

    const uint WS_POPUP = 0x80000000;
    const uint WS_EX_TOPMOST = 0x00000008;
    const uint WS_EX_TOOLWINDOW = 0x00000080;   // keep the owner out of the taskbar

    // Per-monitor-v2 (-4) BEFORE any window exists, or a scaled display gets
    // a 96-DPI bitmap-stretched (blurry) dialog. Thread-level first: it still
    // works when the process default is locked by a manifest; the rest are
    // best-effort fallbacks for older Windows.
    static void EnsureDpiAware() {
      try { if (SetThreadDpiAwarenessContext((IntPtr)(-4)) != IntPtr.Zero) return; } catch {}
      try { if (SetProcessDpiAwarenessContext((IntPtr)(-4))) return; } catch {}
      try { if (SetProcessDpiAwareness(2) == 0) return; } catch {}
      try { SetProcessDPIAware(); } catch {}
    }

    static string GetPath(IShellItem item) {
      IntPtr p; item.GetDisplayName(0x80058000, out p);   // SIGDN_FILESYSPATH
      string s = Marshal.PtrToStringUni(p);
      Marshal.FreeCoTaskMem(p);
      return s == null ? "" : s;
    }

    public static string Pick() {
      EnsureDpiAware();
      try { SetPreferredAppMode(2); } catch {}   // dark mode, best-effort (undocumented)

      // Hidden TOPMOST owner: the dialog renders above it (and thus above the
      // browser) purely by z-order -- no keystroke injection, no window hunt.
      // The dialog's own modal loop pumps this owner, so it never hangs.
      IntPtr owner = CreateWindowEx(WS_EX_TOPMOST | WS_EX_TOOLWINDOW, "STATIC", "",
        WS_POPUP, 0, 0, 0, 0, IntPtr.Zero, IntPtr.Zero, GetModuleHandle(null), IntPtr.Zero);
      try { SetForegroundWindow(owner); } catch {}   // best-effort activation

      try {
        var dlg = (IFileOpenDialog)(object)(new FileOpenDialogRCW());
        // Vault's own remembered folder for adding media (folder and files
        // pickers share it), instead of whatever PowerShell's dialogs last used.
        Guid client = new Guid("${PICKER_CLIENT_GUID}");
        dlg.SetClientGuid(ref client);
`;

// Folder mode: single pick via GetResult (an IFileDialog-level method).
const PICKER_BODY_FOLDER = `        dlg.SetOptions(0x20 | 0x40);               // FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM
        dlg.SetTitle("Add a folder to Vault (files are referenced in place, never copied)");
        dlg.SetOkButtonLabel("Add folder");
        uint hr = dlg.Show(owner);
        if (hr != 0) return "${PICK_CANCEL}";      // dismissed / closed
        IShellItem item; dlg.GetResult(out item);
        return GetPath(item);
`;

// Files mode: multi-select via GetResults -> IShellItemArray (only reachable
// through the true IFileOpenDialog IID above), one filesystem path per line.
const PICKER_BODY_FILES = `        // FOS_FORCEFILESYSTEM | FOS_ALLOWMULTISELECT | FOS_FILEMUSTEXIST
        dlg.SetOptions(0x40 | 0x200 | 0x1000);
        dlg.SetTitle("Add files to Vault (files are referenced in place, never copied)");
        dlg.SetOkButtonLabel("Add files");
        uint hr = dlg.Show(owner);
        if (hr != 0) return "${PICK_CANCEL}";      // dismissed / closed
        IShellItemArray items; dlg.GetResults(out items);
        uint count; items.GetCount(out count);
        StringBuilder sb = new StringBuilder();
        for (uint i = 0; i < count; i++) {
          IShellItem item; items.GetItemAt(i, out item);
          string fp = GetPath(item);
          if (fp.Length != 0) { sb.Append(fp); sb.Append((char)10); }
        }
        return sb.ToString();
`;

const PICKER_CS_BOTTOM = `      } finally {
        if (owner != IntPtr.Zero) DestroyWindow(owner);
      }
    }
  }
}
'@
Add-Type -TypeDefinition $src
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::Out.Write([VaultPick.Picker]::Pick())
`;

// Choose mpv (Settings › Stage, POST /api/stage/mpv/choose): one file, shown
// with an "mpv.exe" filter. Its own remembered folder, apart from adding
// media. What comes back is checked by the route (lib/stage/mpv-find.js:
// named mpv.exe, a local file, answers --version as mpv) before it is kept.
const MPV_PICKER_CLIENT_GUID = 'c2a6f0b1-6a49-4d0e-9a54-7c1b3e8f5d27';
const PICKER_BODY_MPV = `        // FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST | FOS_FILEMUSTEXIST
        dlg.SetOptions(0x40 | 0x800 | 0x1000);
        dlg.SetTitle("Choose mpv.exe, the player Stage runs in");
        dlg.SetOkButtonLabel("Use this mpv");
        dlg.SetFileName("mpv.exe");
        // One filter, "mpv (mpv.exe)": COMDLG_FILTERSPEC is two string pointers.
        IntPtr fName = Marshal.StringToCoTaskMemUni("mpv (mpv.exe)");
        IntPtr fSpec = Marshal.StringToCoTaskMemUni("mpv.exe");
        IntPtr spec = Marshal.AllocCoTaskMem(IntPtr.Size * 2);
        Marshal.WriteIntPtr(spec, 0, fName);
        Marshal.WriteIntPtr(spec, IntPtr.Size, fSpec);
        uint hr;
        try {
          dlg.SetFileTypes(1, spec);
          hr = dlg.Show(owner);
        } finally {
          Marshal.FreeCoTaskMem(spec); Marshal.FreeCoTaskMem(fName); Marshal.FreeCoTaskMem(fSpec);
        }
        if (hr != 0) return "${PICK_CANCEL}";      // dismissed / closed
        IShellItem item; dlg.GetResult(out item);
        return GetPath(item);
`;

const PICKER_PS1 = PICKER_CS_TOP + PICKER_BODY_FOLDER + PICKER_CS_BOTTOM;
const PICKER_FILES_PS1 = PICKER_CS_TOP + PICKER_BODY_FILES + PICKER_CS_BOTTOM;
const PICKER_MPV_PS1 = PICKER_CS_TOP.replace(PICKER_CLIENT_GUID, MPV_PICKER_CLIENT_GUID) + PICKER_BODY_MPV + PICKER_CS_BOTTOM;

// Import playlist (PLAYLISTS_SPEC step 3): one playlist file, filtered to the
// formats lib/playlist/parse.js reads, in its own remembered folder. The
// filter array (COMDLG_FILTERSPEC pairs) is built by hand because the shared
// interface declares SetFileTypes with an IntPtr.
const PLAYLIST_PICKER_CLIENT_GUID = 'c3a4f1d2-6b8e-4f57-9a0c-2e7d5b1f8a46';   // import a playlist
const PICKER_BODY_PLAYLIST = `        string[] specs = new string[] {
          "Playlists (*.m3u, *.m3u8, *.xspf, *.pls, *.dpl)", "*.m3u;*.m3u8;*.xspf;*.pls;*.dpl",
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
          dlg.SetTitle("Import a playlist from VLC or PotPlayer");
          dlg.SetOkButtonLabel("Import playlist");
          uint hr = dlg.Show(owner);
          if (hr != 0) return "${PICK_CANCEL}";    // dismissed / closed
          IShellItem item; dlg.GetResult(out item);
          return GetPath(item);
        } finally {
          for (int i = 0; i < strs.Length; i++) if (strs[i] != IntPtr.Zero) Marshal.FreeCoTaskMem(strs[i]);
          Marshal.FreeCoTaskMem(types);
        }
`;
// "Find in folder…" for the entries of a playlist that were not found. The
// media folders' remembered place (the Add folder picker's), its own words.
const PICKER_BODY_FIND_FOLDER = `        dlg.SetOptions(0x20 | 0x40);               // FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM
        dlg.SetTitle("Find the missing files of the playlist in a folder");
        dlg.SetOkButtonLabel("Look in this folder");
        uint hr = dlg.Show(owner);
        if (hr != 0) return "${PICK_CANCEL}";      // dismissed / closed
        IShellItem item; dlg.GetResult(out item);
        return GetPath(item);
`;
const PLAYLIST_PICKER_PS1 = PICKER_CS_TOP.replace(PICKER_CLIENT_GUID, PLAYLIST_PICKER_CLIENT_GUID)
  + PICKER_BODY_PLAYLIST + PICKER_CS_BOTTOM;
const FIND_FOLDER_PICKER_PS1 = PICKER_CS_TOP + PICKER_BODY_FIND_FOLDER + PICKER_CS_BOTTOM;

// Save As (playlist export, POST /api/collections/:id/export/save). The same
// shim pattern as the pickers above (DPI awareness, hidden TOPMOST owner,
// best-effort dark mode, PICK_CANCEL on dismiss), on the shell's
// IFileSaveDialog. Only IFileDialog-level methods are used, so the interface
// declares those (IFileSaveDialog's own methods come after them in the vtable
// and are left out). Everything that varies comes in through environment
// variables, never spliced into the script text, so a collection name cannot
// change the code: VAULT_SAVE_NAME (default file name), and for files other
// than playlists VAULT_SAVE_EXT (no dot), VAULT_SAVE_TYPE (the file type line)
// and VAULT_SAVE_TITLE (title and button); left out, an M3U8 playlist. Options:
// overwrite prompt, strict file type, path must exist, file system only, not
// read-only. Its own remembered folder (SAVER_CLIENT_GUID; SetClientGuid sits
// in the same IFileDialog slot as in the pickers' interface, just before
// ClearClientData and SetFilter). Prints the chosen path or PICK_CANCEL.
const SAVER_PS1 = `
$src = @'
using System;
using System.Runtime.InteropServices;

namespace VaultSave {
  [ComImport, Guid("C0B4E2F3-BA21-4773-8DBA-335EC946EB8B")]
  internal class FileSaveDialogRCW {}

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  internal struct FilterSpec {
    [MarshalAs(UnmanagedType.LPWStr)] public string Name;
    [MarshalAs(UnmanagedType.LPWStr)] public string Spec;
  }

  [ComImport, Guid("84bccd23-5fde-4cdb-aea4-af64b83d78ab"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  internal interface IFileSaveDialog {
    [PreserveSig] uint Show(IntPtr hwndParent);
    void SetFileTypes(uint c, [MarshalAs(UnmanagedType.LPArray)] FilterSpec[] rg);
    void SetFileTypeIndex(uint i);
    void GetFileTypeIndex(out uint o);
    void Advise(IntPtr p, out uint c);
    void Unadvise(uint c);
    void SetOptions(uint fos);
    void GetOptions(out uint fos);
    void SetDefaultFolder(IntPtr si);
    void SetFolder(IntPtr si);
    void GetFolder(out IntPtr si);
    void GetCurrentSelection(out IntPtr si);
    void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string n);
    void GetFileName(out IntPtr n);
    void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string t);
    void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string t);
    void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string t);
    void GetResult(out IShellItem si);
    void AddPlace(IntPtr si, int f);
    void SetDefaultExtension([MarshalAs(UnmanagedType.LPWStr)] string e);
    void Close(uint hr);
    void SetClientGuid(ref Guid g);
    void ClearClientData();
    void SetFilter(IntPtr f);
  }

  [ComImport, Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  internal interface IShellItem {
    void BindToHandler(IntPtr pbc, ref Guid bhid, ref Guid riid, out IntPtr ppv);
    void GetParent(out IShellItem ppsi);
    void GetDisplayName(uint sigdn, out IntPtr ppszName);
    void GetAttributes(uint mask, out uint attrs);
    void Compare(IShellItem psi, uint hint, out int order);
  }

  public static class Saver {
    [DllImport("user32.dll", SetLastError = true)] static extern IntPtr CreateWindowEx(
      uint exStyle, string cls, string name, uint style,
      int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr inst, IntPtr param);
    [DllImport("user32.dll")] static extern bool DestroyWindow(IntPtr h);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("kernel32.dll")] static extern IntPtr GetModuleHandle(string m);
    [DllImport("uxtheme.dll", EntryPoint = "#135")] static extern int SetPreferredAppMode(int mode);
    [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr ctx);
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);
    [DllImport("shcore.dll")] static extern int SetProcessDpiAwareness(int mode);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();

    const uint WS_POPUP = 0x80000000;
    const uint WS_EX_TOPMOST = 0x00000008;
    const uint WS_EX_TOOLWINDOW = 0x00000080;

    static void EnsureDpiAware() {
      try { if (SetThreadDpiAwarenessContext((IntPtr)(-4)) != IntPtr.Zero) return; } catch {}
      try { if (SetProcessDpiAwarenessContext((IntPtr)(-4))) return; } catch {}
      try { if (SetProcessDpiAwareness(2) == 0) return; } catch {}
      try { SetProcessDPIAware(); } catch {}
    }

    static string Env(string k) { string v = Environment.GetEnvironmentVariable(k); return v == null ? "" : v; }

    public static string Save() {
      EnsureDpiAware();
      try { SetPreferredAppMode(2); } catch {}
      string ext = Env("VAULT_SAVE_EXT"); if (ext == "") ext = "m3u8";
      string typeName = Env("VAULT_SAVE_TYPE"); if (typeName == "") typeName = "M3U8 playlist (*.m3u8)";
      string title = Env("VAULT_SAVE_TITLE"); if (title == "") title = "Save playlist";

      IntPtr owner = CreateWindowEx(WS_EX_TOPMOST | WS_EX_TOOLWINDOW, "STATIC", "",
        WS_POPUP, 0, 0, 0, 0, IntPtr.Zero, IntPtr.Zero, GetModuleHandle(null), IntPtr.Zero);
      try { SetForegroundWindow(owner); } catch {}

      try {
        var dlg = (IFileSaveDialog)(object)(new FileSaveDialogRCW());
        Guid client = new Guid("${SAVER_CLIENT_GUID}");
        dlg.SetClientGuid(ref client);
        uint fos; dlg.GetOptions(out fos);
        // FOS_OVERWRITEPROMPT | FOS_STRICTFILETYPES | FOS_NOCHANGEDIR |
        // FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST | FOS_NOREADONLYRETURN
        dlg.SetOptions(fos | 0x2 | 0x4 | 0x8 | 0x40 | 0x800 | 0x8000);
        var types = new FilterSpec[1];
        types[0].Name = typeName;
        types[0].Spec = "*." + ext;
        dlg.SetFileTypes(1, types);
        dlg.SetFileTypeIndex(1);
        dlg.SetDefaultExtension(ext);
        dlg.SetFileName(Env("VAULT_SAVE_NAME"));
        dlg.SetTitle(title);
        dlg.SetOkButtonLabel(title);
        uint hr = dlg.Show(owner);
        if (hr != 0) return "${PICK_CANCEL}";      // dismissed / closed
        IShellItem item; dlg.GetResult(out item);
        IntPtr p; item.GetDisplayName(0x80058000, out p);   // SIGDN_FILESYSPATH
        string s = Marshal.PtrToStringUni(p);
        Marshal.FreeCoTaskMem(p);
        return s == null ? "" : s;
      } finally {
        if (owner != IntPtr.Zero) DestroyWindow(owner);
      }
    }
  }
}
'@
Add-Type -TypeDefinition $src
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::Out.Write([VaultSave.Saver]::Save())
`;

// One native dialog process at a time (folder OR files) — a second request
// while one is alive is a 409. Shared spawn/collect/cleanup for both pickers:
// Windows-only guard, single-instance guard, BOTH-pipe draining (an unread
// stderr fills its 4KB buffer and deadlocks the child — the "dialog never
// appears + stuck busy" failure), and the 10-min watchdog.
let _picker = null;          // live child process, or null
// opts.env: extra environment for the child (the save dialog takes its
// inputs this way, never inside the script text).
// opts.native: the same dialog off Windows (see NATIVE_SPECS below).
function spawnPicker(res, script, kind, onClose, opts = {}) {
  // Test and scratch servers set this so nothing driving the page (a test
  // run, an automated check) can put a native dialog on the user's desktop.
  // Read per request; off unless set to 1. Off Windows the page then opens
  // Vault's own folder browser, which is not a desktop window.
  if (process.env.VAULT_DISABLE_NATIVE_PICKER === '1') {
    if (process.platform !== 'win32') return res.json(pickerFallback(nativeSpec(kind, opts)));
    return res.status(409).json({ error: 'This copy of Vault cannot open the Windows file picker.' });
  }
  if (process.platform !== 'win32') return spawnDesktopPicker(res, nativeSpec(kind, opts), onClose);
  // Busy only when the child is genuinely alive — a crashed/killed picker can
  // never wedge the button again.
  if (_picker && _picker.exitCode === null) {
    return res.status(409).json({ error: 'A file picker is already open. It may be behind this window.' });
  }

  const { spawn } = require('child_process');
  const os = require('os');
  const scriptPath = path.join(os.tmpdir(), `vault-pick-${Date.now()}.ps1`);
  fs.writeFileSync(scriptPath, script);

  const ps = spawn('powershell',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-STA', '-File', scriptPath],
    { windowsHide: true, ...(opts.env ? { env: { ...process.env, ...opts.env } } : {}) });
  _picker = ps;
  // Decode as one UTF-8 stream: a non-ASCII path split across two chunks
  // would otherwise turn into replacement characters at the seam.
  ps.stdout.setEncoding('utf8');
  ps.stderr.setEncoding('utf8');

  let out = '', errOut = '', sent = false;
  const finish = (status, body) => {
    if (sent) return;
    sent = true;
    _picker = null;
    clearTimeout(watchdog);
    try { fs.unlinkSync(scriptPath); } catch {}
    res.status(status).json(body);
  };
  ps.stdout.on('data', (d) => { out += d.toString(); });
  ps.stderr.on('data', (d) => { errOut += d.toString(); });
  ps.on('error', (err) => finish(500, { error: err.message }));
  ps.on('close', (code) => onClose({ code, out, errOut, finish }));
  // Watchdog: if the dialog sits unanswered this long, kill it and free the
  // button rather than staying "busy" forever.
  const watchdog = setTimeout(() => {
    try { ps.kill('SIGKILL'); } catch {}
    finish(200, { canceled: true, timeout: true });
  }, 10 * 60 * 1000);
}

// ── Pickers off Windows (Linux, macOS) ──────────────────────────────────────
// Linux opens the desktop's own dialog (zenity or kdialog, lib/native-dialog-linux.js).
// When there is none (no display, no tool, it would not start, or macOS),
// the request answers { fallback: true, mode, start, ... } and the page opens
// Vault's in-app folder browser (player-lib/fs-picker.js, GET /api/fs/list).
// Whatever the dialog prints goes through the caller's onClose exactly like
// the Windows script's output: a path per line, or PICK_CANCEL.
const nativeDialog = require('../lib/native-dialog-linux');
const fsBrowse = require('../lib/fs-browse');

// mode: the desktop dialog's; browse: the in-app browser's, when it differs.
// key: which remembered folder it opens in.
const NATIVE_SPECS = {
  folder: { mode: 'folder', key: 'media', title: 'Add a folder to Vault' },
  files: { mode: 'files', key: 'media', title: 'Add files to Vault' },
  playlist: { mode: 'file', key: 'playlist', title: 'Import a playlist from VLC or PotPlayer',
    filter: { label: 'Playlists', exts: ['m3u', 'm3u8', 'xspf', 'pls', 'dpl'] } },
  findFolder: { mode: 'folder', key: 'media', title: 'Find the missing files of the playlist in a folder' },
  save: { mode: 'save', key: 'playlist', title: 'Save playlist', filter: { label: 'Playlists', exts: ['m3u8', 'm3u'] } },
  mpv: { mode: 'file', browse: 'exe', key: 'mpv', title: 'Choose mpv, the player Stage runs in' },
};
function nativeSpec(kind, opts) {
  if (opts && opts.native) return opts.native;
  return kind === 'folder' ? NATIVE_SPECS.folder : NATIVE_SPECS.files;
}

const _pickedDirs = new Map();       // spec key → the folder the last pick was in (this run only)
function pickerStart(spec) {
  return _pickedDirs.get(spec.key) || fsBrowse.defaultStart(spec.browse || spec.mode);
}

/** The answer that sends the page to the in-app folder browser. */
function pickerFallback(spec, start = pickerStart(spec)) {
  const body = { fallback: true, mode: spec.browse || spec.mode, title: spec.title, start };
  if (spec.filter) body.ext = spec.filter.exts.join(',');
  if (spec.name) body.name = spec.name;
  return body;
}

let _noDesktopDialogLogged = false;
function spawnDesktopPicker(res, spec, onClose) {
  if (_picker && _picker.exitCode === null) {
    return res.status(409).json({ error: 'A file picker is already open. It may be behind this window.' });
  }
  const start = pickerStart(spec);
  const d = nativeDialog.openDialog({ ...spec, startDir: start });
  if (d.unavailable) {
    if (!_noDesktopDialogLogged) {
      _noDesktopDialogLogged = true;
      console.log(`[Picker] no desktop file dialog (${d.unavailable}), using Vault's own folder browser`);
    }
    return res.json(pickerFallback(spec, start));
  }
  _picker = d.child;
  let sent = false;
  const finish = (status, body) => {
    if (sent) return;
    sent = true;
    _picker = null;
    clearTimeout(watchdog);
    res.status(status).json(body);
  };
  // The page went away (reload, tab closed): close the dialog with it.
  res.on('close', () => {
    if (sent) return;
    sent = true;
    _picker = null;
    clearTimeout(watchdog);
    try { d.child.kill('SIGTERM'); } catch {}
  });
  // Same 10 minutes as the Windows dialogs.
  const watchdog = setTimeout(() => {
    try { d.child.kill('SIGKILL'); } catch {}
    finish(200, { canceled: true, timeout: true });
  }, 10 * 60 * 1000);
  d.result.then((r) => {
    if (sent) return;
    try {
      // The dialog can stay open for minutes: a vault that locked meanwhile
      // gets nothing back from it, not even the path.
      if (vault.isLocked()) return finish(423, { error: 'Vault is locked. Unlock it first.', code: 'VAULT_LOCKED' });
      if (r.status === 'picked') {
        _pickedDirs.set(spec.key, spec.mode === 'folder' ? r.paths[0] : path.posix.dirname(r.paths[0]));
        return onClose({ code: 0, out: r.paths.join('\n'), errOut: '', finish });
      }
      if (r.status === 'cancel') return onClose({ code: 1, out: PICK_CANCEL, errOut: '', finish });
      console.warn(`[Picker] the ${d.tool} dialog did not open (${r.reason}), using Vault's own folder browser`);
      return finish(200, pickerFallback(spec, start));
    } catch (err) {
      console.warn('[Picker] after the dialog:', err && err.message);
      return finish(500, { error: 'Something went wrong after the file picker closed. See the server log.' });
    }
  });
}

// A healthy shim always prints path(s) or the PICK_CANCEL sentinel, so an
// empty stdout can only mean the shim itself broke (compile/COM error) —
// report that loudly instead of pretending the user canceled.
app.post('/api/import/pick-folder', (req, res) => {
  spawnPicker(res, PICKER_PS1, 'folder', ({ code, out, errOut, finish }) => {
    // Off Windows a folder name may really end in a space: only a line end comes off.
    const raw = process.platform === 'win32' ? out.trim() : out.replace(/\r?\n$/, '');
    if (raw === PICK_CANCEL) return finish(200, { canceled: true });
    if (raw) return finish(200, { path: raw });
    console.warn('[Import] folder picker failed:', (errOut.trim() || `exit ${code}, no output`).split('\n')[0]);
    finish(500, { error: 'The folder picker could not open. Try again.' });
  });
});

// Multi-select file picker → real on-disk paths, registered in place via
// add-paths (no copy). Mirrors pick-folder; returns { paths: [...] }, keeping
// { paths: [] } (dialog OK'd but nothing usable came back) distinct from a
// real { canceled } so the client can toast instead of failing silently.
app.post('/api/import/pick-files', (req, res) => {
  spawnPicker(res, PICKER_FILES_PS1, 'file', ({ code, out, errOut, finish }) => {
    const win = process.platform === 'win32';
    // Off Windows a file name may really end in a space: only line ends come off.
    const raw = win ? out.trim() : out.replace(/\r?\n$/, '');
    if (raw === PICK_CANCEL) return finish(200, { canceled: true });
    const paths = (win ? raw.split(/\r?\n/).map((s) => s.trim()) : raw.split('\n')).filter(Boolean);
    if (paths.length) return finish(200, { paths });
    if (code === 0 && !errOut.trim()) return finish(200, { paths: [] });
    console.warn('[Import] file picker failed:', (errOut.trim() || `exit ${code}, no output`).split('\n')[0]);
    finish(500, { error: 'The file picker could not open. Try again.' });
  });
});

// ── Drop resolution: recover REAL paths for browser drag-drops ─────────────
// The browser never reveals a dropped item's on-disk path (hard security
// boundary), but the drag SOURCE still knows: dragging out of a file manager
// starts by selecting the items, and that selection is still live in the
// source window when the drop lands. This one-shot PowerShell reads every
// candidate selection — Directory Opus listers (dopusrt /info, covers
// Explorer-Replacement setups), File Explorer windows (Shell.Application COM)
// and the desktop (FindWindowSW SWC_DESKTOP) — and the endpoint below matches
// them against the drop's {name,size} payload, stat-verifying every path. On
// no/ambiguous match the client simply falls back to the native pickers, so a
// wrong path can never be added: a candidate only wins when its ENTIRE
// selected set equals the dropped set.
const RESOLVER_PS1 = `
$ErrorActionPreference = 'SilentlyContinue'
$sources = @()

# Directory Opus listers (also handles its Explorer Replacement mode).
foreach ($rt in @("$env:ProgramFiles\\GPSoftware\\Directory Opus\\dopusrt.exe",
                  "\${env:ProgramFiles(x86)}\\GPSoftware\\Directory Opus\\dopusrt.exe")) {
  if (-not (Test-Path $rt)) { continue }
  $tmp = Join-Path $env:TEMP ("vault-drop-" + [guid]::NewGuid().ToString('n') + ".xml")
  & $rt /info "$tmp,listers" | Out-Null
  $deadline = (Get-Date).AddSeconds(2)              # dopusrt writes the file async
  while ((Get-Date) -lt $deadline) {
    if ((Test-Path $tmp) -and (Get-Item $tmp).Length -gt 0) { break }
    Start-Sleep -Milliseconds 50
  }
  try {
    # Load() reads the file as its XML declaration says (UTF-8): Get-Content would
    # read it as the ANSI code page and garble names with emoji or other scripts.
    $x = New-Object xml
    $x.Load($tmp)
    foreach ($tabItems in @($x.results.items)) {
      $sel = @()
      foreach ($it in @($tabItems.item)) { if ($it.sel -eq '1' -and $it.path) { $sel += $it.path } }
      if ($sel.Count) { $sources += ,@($sel) }
    }
  } catch {}
  Remove-Item $tmp -Force
  break
}

# File Explorer windows + the desktop.
try {
  $sh = New-Object -ComObject Shell.Application
  foreach ($w in @($sh.Windows())) {
    try {
      if ($w.FullName -notlike '*explorer.exe') { continue }
      $doc = $w.Document
      if (-not $doc) { continue }
      $sel = @()
      foreach ($it in @($doc.SelectedItems())) { if ($it.Path) { $sel += $it.Path } }
      if ($sel.Count) { $sources += ,@($sel) }
    } catch {}
  }
  try {
    $hwnd = 0
    $desk = $sh.Windows().FindWindowSW(0, $null, 8, [ref]$hwnd, 1)   # SWC_DESKTOP
    if ($desk -and $desk.Document) {
      $sel = @()
      foreach ($it in @($desk.Document.SelectedItems())) { if ($it.Path) { $sel += $it.Path } }
      if ($sel.Count) { $sources += ,@($sel) }
    }
  } catch {}
} catch {}

# One JSON array-of-arrays on stdout (PS 5.1 may flatten singletons — the
# server normalizes).
# Every non-ASCII character goes out as a \\u escape: PowerShell 5.1 writes
# stdout in the console code page, which would turn emoji into '?', and the
# path would then match nothing. Emoji are two UTF-16 units, escaped one by one,
# which is still valid JSON.
$json = if ($sources.Count) { ConvertTo-Json -Depth 3 @($sources) -Compress } else { '[]' }
[regex]::Replace($json, '[^\\x00-\\x7F]', { param($m) '\\u{0:x4}' -f [int][char]$m.Value })
`;

// Resolver runs are short-lived (seconds, no dialog) — one at a time, killed
// hard at 8s. Same both-pipe draining rule as the pickers.
let _resolver = null;
function runResolver(cb) {
  if (_resolver && _resolver.exitCode === null) return cb(null);
  const { spawn } = require('child_process');
  const os = require('os');
  const scriptPath = path.join(os.tmpdir(), `vault-resolve-${Date.now()}.ps1`);
  fs.writeFileSync(scriptPath, RESOLVER_PS1);
  const ps = spawn('powershell',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
    { windowsHide: true });
  _resolver = ps;
  let out = '', done = false;
  const finish = (v) => {
    if (done) return;
    done = true;
    _resolver = null;
    clearTimeout(watchdog);
    try { fs.unlinkSync(scriptPath); } catch {}
    cb(v);
  };
  ps.stdout.on('data', (d) => { out += d.toString(); });
  ps.stderr.on('data', () => {});
  ps.on('error', () => finish(null));
  ps.on('close', () => finish(out));
  const watchdog = setTimeout(() => { try { ps.kill('SIGKILL'); } catch {} finish(null); }, 8000);
}

// PS 5.1 ConvertTo-Json collapses single-element arrays — accept any of
// string / [string] / [[string]] and normalize to [[string]].
function normalizeSelections(raw) {
  let data;
  try { data = JSON.parse(raw); } catch { return []; }
  if (typeof data === 'string') data = [data];
  if (!Array.isArray(data)) return [];
  if (data.length === 0) return [];                  // [] means "no selection", not one empty candidate
  if (data.every((x) => typeof x === 'string')) data = [data];
  return data.filter(Array.isArray).map((sel) => sel.filter((p) => typeof p === 'string'));
}

// A selection wins only if its stat-able items are EXACTLY the dropped set:
// every dropped file matches a distinct selected file (basename + byte size)
// and every dropped folder a distinct selected folder (basename), no extras.
function matchSelection(selPaths, wantFiles, wantDirs) {
  const cand = [];
  for (const p of selPaths) {
    try {
      const st = fs.statSync(p);
      cand.push({ path: p, name: path.basename(p).toLowerCase(), size: st.size, isDir: st.isDirectory() });
    } catch { /* virtual / vanished item — ignore it */ }
  }
  const files = cand.filter((c) => !c.isDir);
  const dirs = cand.filter((c) => c.isDir);
  if (files.length !== wantFiles.length || dirs.length !== wantDirs.length) return null;
  const fpool = [...files];
  for (const w of wantFiles) {
    const i = fpool.findIndex((c) => c.name === String(w.name || '').toLowerCase()
      && (w.size == null || c.size === Number(w.size)));
    if (i < 0) return null;
    fpool.splice(i, 1);
  }
  const dpool = [...dirs];
  for (const name of wantDirs) {
    const i = dpool.findIndex((c) => c.name === String(name || '').toLowerCase());
    if (i < 0) return null;
    dpool.splice(i, 1);
  }
  return {
    files: files.map((c) => ({ path: c.path, size: c.size })),
    dirs: dirs.map((c) => c.path),
  };
}

// Body: { files: [{name,size}...], dirs: [name...] } straight from the drop's
// DataTransfer. Reply: { files: [{path,size}...], dirs: [path...] } on a
// unique match, or { unresolved: <reason> } — the client then falls back to
// the pickers, so this endpoint never guesses.
app.post('/api/import/resolve-drop', (req, res) => {
  if (process.platform !== 'win32') return res.json(fsBrowse.dropPaths(req.body && req.body.paths));
  const wantFiles = Array.isArray(req.body?.files) ? req.body.files.slice(0, 2000) : [];
  const wantDirs = Array.isArray(req.body?.dirs)
    ? req.body.dirs.slice(0, 200).map((d) => String(d)) : [];
  if (!wantFiles.length && !wantDirs.length) {
    return res.status(400).json({ error: 'files or dirs required' });
  }
  runResolver((out) => {
    if (out == null) return res.json({ unresolved: 'resolver failed or busy' });
    const matches = new Map();       // sorted-path-set key → match
    for (const sel of normalizeSelections(out)) {
      const m = matchSelection(sel, wantFiles, wantDirs);
      if (m) matches.set([...m.files.map((f) => f.path), ...m.dirs].sort().join('\n'), m);
    }
    if (matches.size === 1) {
      const m = matches.values().next().value;
      console.log(`[Import] drop resolved in place: ${m.files.length} file(s), ${m.dirs.length} folder(s)`);
      return res.json(m);
    }
    res.json({ unresolved: matches.size ? 'ambiguous' : 'no matching selection' });
  });
});

// Walk a folder and report what's inside — the preview modal's data source.
// No DB writes; the client decides what to add.
app.post('/api/import/scan-folder', (req, res) => {
  const root = String(req.body?.path || '').trim();
  if (!root) return res.status(400).json({ error: 'Enter a folder path.' });
  let st;
  try { st = fs.statSync(root); } catch { return res.status(404).json({ error: 'Folder not found. Check the path and that its drive is connected.' }); }
  if (!st.isDirectory()) return res.status(400).json({ error: 'That path is a file, not a folder.' });

  const MAX_FILES = 50000;                       // sanity cap for a mis-pick like C:\
  const files = [];
  let subdirs = 0, truncated = false;
  const walk = (dir, depth) => {
    if (truncated) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (files.length >= MAX_FILES) { truncated = true; return; }
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { subdirs++; walk(full, depth + 1); }
      else if (e.isFile()) {
        let size = 0;
        try { size = fs.statSync(full).size; } catch {}
        const ext = path.extname(e.name).slice(1).toLowerCase();
        files.push({ path: full, name: e.name, ext, size, depth });
      }
    }
  };
  walk(root, 0);
  res.json({ name: path.basename(root), path: root, subdirs, files, truncated });
});

// Record media rows for existing on-disk paths (the no-copy import). Rows are
// 'unscanned' stubs, playable immediately; AI scan queues per file.
// Duration/dimensions are probed in the BACKGROUND so adding a
// 500-file folder returns instantly.
// collectionId (optional): files dropped while a collection is open go into
// it too, appended to its playlist order in the order given, the ones already
// in the library as well as the new ones (a file already in the collection
// stays where it is; with before, see below). Checked before anything is added, and added in the same
// turn as the rows, so no scan or probe comes between.
app.post('/api/import/add-paths', (req, res) => {
  const paths = Array.isArray(req.body?.paths) ? req.body.paths.map(String) : [];
  if (!paths.length) return res.status(400).json({ error: 'paths required' });
  const rawColl = req.body?.collectionId;
  let collId = null;
  if (rawColl != null) {
    collId = parseId(rawColl);
    if (!collId) return res.status(400).json({ error: 'bad collection id', code: 'BAD_COLLECTION' });
    const kind = db.collectionKind(collId);
    if (!kind) return res.status(404).json({ error: 'That collection is not there any more.', code: 'NOT_FOUND' });
    if (kind === 'folder') return res.status(400).json({ error: 'folders hold collections, not media', code: 'FOLDER_TARGET' });
  }
  // before (optional, with collectionId): a drop "in place". The files new to
  // the collection go in right before this member, in the order given; null,
  // or a file that is not a member any more, means the end as usual.
  const rawBefore = req.body?.before;
  let before = null;
  if (collId && rawBefore != null) {
    before = parseId(rawBefore);
    if (!before) return res.status(400).json({ error: 'before must be a file id', code: 'BAD_BEFORE' });
  }

  // Shared with the folder watchers (lib/import-add.js): stubs, then the AI
  // scan queue, then a background probe + thumbnails.
  const importAdd = require('../lib/import-add');
  const { added, skipped, ids, queued } = importAdd.addPaths(paths);
  let collection;
  if (collId) {
    const n = ids.length ? db.addToCollection(collId, ids, { before }) : 0;
    if (gamifyEnabled && n > 0) require('../lib/quests').onCollect(n);
    collection = { id: collId, added: n, ids, item_count: db.collectionItemCount(collId), first_ids: db.collectionFirstIds(collId), ...db.collectionLength(collId) };
  }
  res.json({ added, skipped, queued, ...(collection ? { collection } : {}) });
  setImmediate(() => { importAdd.probeAndThumb(added, { isLocked: () => vault.isLocked(), requireProbe: true }); });
});

// ── Single-file rescan (fix failed/bad scans without leaving the viewer) ──
// Reuses the CLI scan pipeline (commands/scan.js processFile). Blocks until
// the AI analysis finishes — the client shows a spinner. One rescan per
// file at a time; LM Studio must be running.
const _rescanning = new Set();
// AI scan Auto: a rescan running when playback starts is cut off at once, the
// same as the import line's scans (lib/import-queue.js). It was never in the
// line, so it is not put back: the person who clicked is told instead.
const _rescanCuts = new Map();   // media id -> AbortController
const RESCAN_CUT_MESSAGE = 'Scan stopped because something started playing. It was not put back in the scan line. Start it again when playback is done.';
function _cutRescans() {
  if (!aiScanMode.isAuto() || !playbackActivity.isPlaying()) return;
  for (const ac of _rescanCuts.values()) ac.abort();
}
playbackActivity.onChange((playing) => { if (playing) _cutRescans(); });
aiScanMode.onChange(() => _cutRescans());

app.post('/api/media/:id/rescan', async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'bad id' });
  if (aiScanMode.isOff()) return _aiScanOff(res);
  // Auto and something plays: refused rather than queued, so the click is
  // answered now and nothing starts later by surprise.
  if (aiScanMode.isAuto() && playbackActivity.isPlaying()) {
    return res.status(409).json({
      error: 'Something is playing. AI scan is set to Auto, so it waits until playback stops. Try again then.',
      code: 'AI_SCAN_WAITS_FOR_PLAYBACK',
    });
  }
  const row = db.getById(id);
  if (!row) return res.status(404).json({ error: 'not found' });
  if (!fs.existsSync(row.filepath)) {
    return res.status(409).json({ error: 'The file is missing on disk. It may have been moved, renamed or deleted.' });
  }
  if (_rescanning.has(id)) {
    return res.status(409).json({ error: 'This file is already being rescanned.' });
  }

  _rescanning.add(id);
  const cut = new AbortController();
  _rescanCuts.set(id, cut);
  try {
    const { processFile } = require('../commands/scan');
    require('../lib/frame-extractor').ensureTempDir();

    // A scan like the queue's: it uses the saved scan model, and in
    // automatic mode only models that can read pictures (lib/llm-client.js).
    const vision = ['video', 'image', 'gif', 'mix'].includes(row.media_type);
    // The scan model not loaded: load it the way the queue would (never by
    // naming it in the request, which makes LM Studio load it just in time),
    // or say plainly why not.
    if (vision) {
      // The wait for a load can be minutes. It ends at once when playback
      // starts under Auto (the cut), the person who asked goes away, the
      // vault locks or AI scan is switched Off, and then nothing is scanned.
      const gone = new AbortController();
      const onClose = () => { if (!res.writableEnded) gone.abort(); };
      res.on('close', onClose);
      let ready;
      try {
        ready = await require('../lib/scan-model').loadForScan({ signal: AbortSignal.any([cut.signal, gone.signal]) });
      } finally {
        res.off('close', onClose);
      }
      if (cut.signal.aborted) {
        return res.status(409).json({ error: RESCAN_CUT_MESSAGE, code: 'AI_SCAN_CUT_FOR_PLAYBACK', row: db.getById(id) });
      }
      if (gone.signal.aborted) return;                 // nobody is waiting for the answer
      if (ready.code === 'locked' || vault.isLocked()) return res.status(423).json({ error: 'Vault is locked. Unlock it first.', code: 'VAULT_LOCKED' });
      if (ready.code === 'off' || aiScanMode.isOff()) return _aiScanOff(res);
      if (!ready.ok) {
        return res.status(409).json({ error: ready.reason, code: 'SCAN_MODEL_NOT_LOADED', row: db.getById(id) });
      }
    }
    const result = await aiSlots.runScan({ mediaId: id, scan: true, vision, signal: cut.signal }, () => processFile(
      { path: row.filepath, name: row.filename, mediaType: row.media_type },
      { reprocess: true, retryErrors: true, ...require('../lib/tag-tidy').scanVocab(db.get()) }
    ));

    embeddings.invalidateCache();
    if (cut.signal.aborted && !result.success) {
      return res.status(409).json({ error: RESCAN_CUT_MESSAGE, code: 'AI_SCAN_CUT_FOR_PLAYBACK', row: db.getById(id) });
    }
    if (result.error) {
      // A model-availability failure is reported up WITHOUT stamping the row
      // (commands/scan.js) so a queued retry isn't skipped later. That is right
      // for the queue, but this path has no queue and no picker of its own: the
      // row would be left with whatever stale error it had, and the user would
      // never learn that LM Studio simply wants a model named. So record the
      // real reason here — the scan panel's picker is where it gets fixed.
      if (result.needsModelChoice) {
        try {
          db.get().prepare('UPDATE media SET processing_error = ? WHERE id = ?')
            .run(String(result.error).slice(0, 300), id);
        } catch {}
        return res.json({ ok: false, error: result.error, needsModelChoice: true, row: db.getById(id) });
      }
      // Analysis failed again — row now carries the fresh error
      return res.json({ ok: false, error: result.error, kept: !!result.kept, row: db.getById(id) });
    }
    const updated = db.getById(id);
    res.json({ ok: true, elapsed: result.elapsed, frames: result.frames, row: updated });
  } catch (err) {
    if (cut.signal.aborted) {
      return res.status(409).json({ error: RESCAN_CUT_MESSAGE, code: 'AI_SCAN_CUT_FOR_PLAYBACK', row: db.getById(id) });
    }
    res.status(500).json({ error: err.message, row: db.getById(id) });
  } finally {
    _rescanCuts.delete(id);
    _rescanning.delete(id);
  }
});

// ── Beat bar: downsampled mono audio for in-browser beat detection ─────────
// Two formats from one endpoint:
//   • default (m4a): whole-file AAC-in-MP4 for decodeAudioData consumers (the
//     PMV editor, ensureBeats, and browsers without WebCodecs).
//   • ?fmt=adts: raw ADTS AAC for the streaming beat worker — self-framed, so
//     WebCodecs can decode it without a demuxer, and STREAMED straight from
//     ffmpeg's stdout while extraction runs (first bytes in ~a second even
//     when the full extraction takes a minute), teed into the cache. In vault
//     mode the ADTS path never touches disk in plaintext at all.
const _beatAudioInflight = new Map();
const _adtsInflight = new Map();      // id → Promise<{ok, buf?}> (buf in vault mode)

// One ffmpeg → many sinks: pipe stdout to the live response (if any) and
// collect for the cache. Resolves {ok:true, buf} on clean exit — never
// rejects, so concurrent waiters can't leak an unhandled rejection.
function spawnAdtsExtract(row, res) {
  const { spawn } = require('child_process');
  const ff = spawn(require('../lib/ffmpeg-locate').resolve('ffmpeg'), [
    '-v', 'error', '-i', row.filepath, '-vn',
    '-ac', '1', '-ar', '22050', '-c:a', 'aac', '-b:a', '48k',
    '-f', 'adts', 'pipe:1',
  ], { windowsHide: true });

  const chunks = [];
  let errLine = '';
  ff.stdout.on('data', (d) => chunks.push(d));
  ff.stderr.on('data', (d) => { if (!errLine) errLine = d.toString().split('\n')[0]; });

  if (res) {
    res.set('Content-Type', 'audio/aac');
    ff.stdout.pipe(res);                                   // progressive delivery
    res.on('close', () => { try { ff.stdout.unpipe(res); } catch {} });
  }

  return new Promise((resolve) => {
    const watchdog = setTimeout(() => { try { ff.kill('SIGKILL'); } catch {} }, 600000);
    ff.on('error', (err) => { clearTimeout(watchdog); resolve({ ok: false, err: err.message }); });
    ff.on('close', (code) => {
      clearTimeout(watchdog);
      if (code === 0 && chunks.length) return resolve({ ok: true, buf: Buffer.concat(chunks) });
      resolve({ ok: false, err: errLine || `ffmpeg exit ${code}` });
    });
  });
}

async function beatAudioAdts(req, res, id, row) {
  // Cache hit (complete by construction — only written after a clean exit)
  if (secureAssets.enabled()) {
    const buf = secureAssets.get(id, 'beataudio_adts', '');
    if (buf) { res.set('Content-Type', 'audio/aac'); return res.end(buf); }
  } else {
    const outPath = path.join(config.paths.thumbnailDir, `${id}_beataudio.aac`);
    if (fs.existsSync(outPath) && !_adtsInflight.has(id)) {
      res.set('Content-Type', 'audio/aac');
      return res.sendFile(outPath, (err) => {
        if (err && !res.headersSent) res.status(err.status || 500).end();
      });
    }
  }

  // Extraction already running (another request streams it live): wait for
  // the finished bytes rather than racing the extractor.
  if (_adtsInflight.has(id)) {
    const job = await _adtsInflight.get(id);
    if (!job.ok) return res.status(500).json({ error: 'Could not read the audio from this file.' });
    res.set('Content-Type', 'audio/aac');
    return res.end(job.buf);
  }

  // First requester: stream live while the cache fills.
  const jobPromise = spawnAdtsExtract(row, res);
  _adtsInflight.set(id, jobPromise);
  const job = await jobPromise.finally(() => _adtsInflight.delete(id));

  if (!job.ok) {
    console.warn(`[BeatBar] adts extraction failed for #${id}:`, job.err);
    if (!res.headersSent) return res.status(500).json({ error: 'Could not read the audio from this file.' });
    return res.destroy();                 // mid-stream failure → kill the socket
  }
  // pipe() already ended the response; persist the cache.
  try {
    if (secureAssets.enabled()) {
      secureAssets.put(id, 'beataudio_adts', job.buf, '');
    } else {
      ownedDir.ensureManaged(config.paths.thumbnailDir, 'thumbs');
      const outPath = path.join(config.paths.thumbnailDir, `${id}_beataudio.aac`);
      const tmp = `${outPath}.part-${process.pid}-${Date.now()}`;
      fs.writeFileSync(tmp, job.buf);
      fs.renameSync(tmp, outPath);
    }
  } catch (err) {
    console.warn(`[BeatBar] adts cache write failed for #${id}:`, err.message);
  }
}

// Beat detection audio feeds the beat bar, vibe sync AND the PMV studio
app.get('/api/media/:id/beat-audio', async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).end();
  const row = db.getById(id);
  if (!row || !['video', 'audio'].includes(row.media_type)) return res.status(404).end();
  if (!fs.existsSync(row.filepath)) return res.status(404).end();

  // no-store in ALL modes — this feeds fetch()/arrayBuffer() (not a streamed
  // <audio> element), so no Range support is needed; a full buffer is fine.
  res.set('Cache-Control', 'no-store');

  if (req.query.fmt === 'adts') return beatAudioAdts(req, res, id, row);

  // Vault mode: bytes live encrypted in secure_assets.db. ffmpeg still needs a
  // real file, so extract into the (wiped) temp dir, read into the store, and
  // delete the plaintext temp copy — nothing derived persists under thumbnailDir.
  if (secureAssets.enabled()) {
    let buf = secureAssets.get(id, 'beataudio', '');
    if (!buf) {
      try {
        if (!_beatAudioInflight.has(id)) {
          const proc = require('../lib/proc');
          ownedDir.ensureManaged(config.paths.tempDir, 'temp');
          const tmp = path.join(config.paths.tempDir, `beat_${id}_${process.pid}_${Date.now()}.m4a`);
          _beatAudioInflight.set(id, proc.run('ffmpeg', [
            '-y', '-i', row.filepath, '-vn',
            '-ac', '1', '-ar', '22050', '-c:a', 'aac', '-b:a', '48k',
            tmp,
          ], { timeout: 600000 }).then(() => {
            const b = fs.readFileSync(tmp);
            secureAssets.put(id, 'beataudio', b, '');
            try { fs.unlinkSync(tmp); } catch {}
            return b;
          }).finally(() => _beatAudioInflight.delete(id)));
        }
        buf = await _beatAudioInflight.get(id);
      } catch (err) {
        return res.status(500).json({ error: 'Could not read the audio from this file.' });
      }
    }
    if (!buf) return res.status(404).end();
    res.set('Content-Type', 'audio/mp4');
    return res.end(buf);
  }

  // The cache file only counts once COMPLETE. ffmpeg writes outPath from its
  // first second, so a bare existsSync is true DURING extraction — a request
  // landing in that window (wide on 2h+ videos) used to stream the
  // half-written m4a and the client died with decodeAudioData "invalid
  // content" until the cache finished. Extract to a temp name, rename into
  // place on success (atomic), and make every request during an extraction
  // await it instead of racing it.
  const outPath = path.join(config.paths.thumbnailDir, `${id}_beataudio.m4a`);
  if (!fs.existsSync(outPath) || _beatAudioInflight.has(id)) {
    try {
      if (!_beatAudioInflight.has(id)) {
        const proc = require('../lib/proc');
        ownedDir.ensureManaged(config.paths.thumbnailDir, 'thumbs');
        const tmp = `${outPath}.part-${process.pid}-${Date.now()}`;
        _beatAudioInflight.set(id, proc.run('ffmpeg', [
          '-y', '-i', row.filepath, '-vn',
          '-ac', '1', '-ar', '22050', '-c:a', 'aac', '-b:a', '48k',
          '-f', 'mp4', tmp,
        ], { timeout: 600000 })
          .then(() => fs.renameSync(tmp, outPath))
          .finally(() => {
            _beatAudioInflight.delete(id);
            try { fs.unlinkSync(tmp); } catch {}   // failure/timeout leftovers
          }));
      }
      await _beatAudioInflight.get(id);
    } catch (err) {
      return res.status(500).json({ error: 'Could not read the audio from this file.' });
    }
  }
  res.sendFile(outPath, (err) => {
    if (err && !res.headersSent) res.status(err.status || 500).end();
  });
});

// ── Remove records from the library (DB rows only — files stay on disk) ───
app.post('/api/records/delete', (req, res) => {
  const ids = parseIdList(req.body);
  if (ids.length === 0) return res.status(400).json({ error: 'ids required' });

  // Clean up cached thumbnails/scrub frames before the rows vanish — only in a
  // dir the app owns (missing marker → skip, never unlink files under a
  // user-data directory the thumbs path was mis-pointed at).
  if (ownedDir.guardSweep(config.paths.thumbnailDir, 'record-delete thumbnail cleanup')) {
    for (const id of ids) {
      for (const name of [`${id}.jpg`, ...[0, 1, 2, 3, 4].map(i => `${id}_s${i}.jpg`)]) {
        try { fs.unlinkSync(path.join(config.paths.thumbnailDir, name)); } catch {}
      }
    }
  }

  const deleted = db.deleteRecords(ids);
  thumbnails.forgetIds(ids);
  embeddings.invalidateCache();
  res.json({ deleted });
});

// ── Saved note snippets (quick notes) ──────────────────────────────────────

app.get('/api/note-snippets', (req, res) => {
  res.json(db.getSavedNotes());
});

app.post('/api/note-snippets', (req, res) => {
  const text = (req.body?.text || '').toString().trim();
  if (!text) return res.status(400).json({ error: 'text required' });
  const color = typeof req.body?.color === 'string' ? req.body.color : null;
  res.json(db.addSavedNote(text, color));
});

// Recolor a snippet (empty/absent color clears it back to the default chip)
app.patch('/api/note-snippets/:id', (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'bad id' });
  const color = typeof req.body?.color === 'string' ? req.body.color : null;
  res.json(db.setSavedNoteColor(id, color));
});

// Persist a drag-reordered list ({ ids: [...] }, left-to-right)
app.post('/api/note-snippets/reorder', (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(n => Number.isInteger(n) && n > 0) : [];
  if (!ids.length) return res.status(400).json({ error: 'ids required' });
  res.json(db.reorderSavedNotes(ids));
});

app.delete('/api/note-snippets/:id', (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'bad id' });
  res.json(db.deleteSavedNote(id));
});

// Semantic search: embed the query (LM Studio) → cosine-rank all embedded
// items. Returns [{id, score}] best-first. 503 if no items are embedded yet
// or the embedding model is unreachable.
app.get('/api/search/semantic', async (req, res) => {
  const q = (req.query.q || '').toString().trim();
  if (!q) return res.status(400).json({ error: 'q required' });

  try {
    const results = await embeddings.search(q, Number(req.query.limit) || 500);
    if (results.length === 0) {
      return res.status(503).json({
        error: 'no embeddings yet. Run: node vault.js embed',
      });
    }
    res.json({ results });
  } catch (err) {
    res.status(503).json({ error: `embedding model unavailable: ${err.message}` });
  }
});

// ── Trash (hard move to config.paths.trashDir, with undo) ─────────────────

function parseIdList(body) {
  const ids = Array.isArray(body?.ids) ? body.ids.map(Number) : [];
  return ids.filter(id => Number.isInteger(id) && id > 0);
}

app.post('/api/trash', async (req, res) => {
  const ids = parseIdList(req.body);
  if (ids.length === 0) return res.status(400).json({ error: 'ids required' });
  try {
    // skipUnchanged (the viewer's queue sends it): an item already in the
    // trash is reported as skipped, not as an error.
    const results = await trash.trashItems(ids, { skipUnchanged: req.body?.skipUnchanged === true });
    embeddings.invalidateCache(); // trashed items leave semantic results
    res.json({ results });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/untrash', async (req, res) => {
  const ids = parseIdList(req.body);
  if (ids.length === 0) return res.status(400).json({ error: 'ids required' });
  try {
    const results = await trash.untrashItems(ids, { skipUnchanged: req.body?.skipUnchanged === true });
    embeddings.invalidateCache();
    res.json({ results });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Destructive delete of LIVE library files (the delete-mode alternatives to
// soft trash): mode 'recycle' → OS Recycle Bin, mode 'hard' → gone from disk.
// Both purge the record for whichever files were removed. Same result shape as
// /api/trash so the client's queue handles all three ops uniformly.
// skipTrashed (the viewer's queue always sends it): a row in the trash is
// refused and reported as skipped, so a file trashed after the viewer's
// confirm stays in the trash. Without it, trashed rows are deleted as before.
app.post('/api/delete', async (req, res) => {
  const ids = parseIdList(req.body);
  const mode = req.body?.mode === 'hard' ? 'hard' : 'recycle';
  if (ids.length === 0) return res.status(400).json({ error: 'ids required' });
  try {
    const results = await trash.deleteItems(ids, mode, { skipTrashed: req.body?.skipTrashed === true });
    const okIds = results.filter(r => r.ok).map(r => r.id);
    if (ownedDir.guardSweep(config.paths.thumbnailDir, 'delete thumbnail cleanup')) {
      for (const id of okIds) {
        for (const name of [`${id}.jpg`, `${id}_beataudio.m4a`,
                            ...[0, 1, 2, 3, 4].map(i => `${id}_s${i}.jpg`)]) {
          try { fs.unlinkSync(path.join(config.paths.thumbnailDir, name)); } catch {}
        }
      }
    }
    if (okIds.length) { db.deleteRecords(okIds); thumbnails.forgetIds(okIds); embeddings.invalidateCache(); }
    res.json({ results });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Permanently empty the trash: delete every trashed file from disk AND purge
// all their records/traces (metadata, notes, subtitles, thumbnails, …).
// Irreversible — the client double-confirms first.
app.post('/api/trash/empty', (req, res) => {
  try {
    const rows = db.get()
      .prepare('SELECT id, filepath, trashed_original_path FROM media WHERE user_trashed = 1')
      .all();
    if (!rows.length) return res.json({ deleted: 0, filesDeleted: 0 });

    const trashDir = path.resolve(config.paths.trashDir);
    // Thumbnail-cache cleanup is gated on the app-owned marker; the trash-file
    // deletion below is separately guarded by the underTrash path check.
    const thumbsOwned = ownedDir.guardSweep(config.paths.thumbnailDir, 'trash-empty thumbnail cleanup');
    let filesDeleted = 0;
    for (const row of rows) {
      // SAFETY: only ever unlink files that actually live under the trash dir.
      // A stale-trash row (file already gone) has filepath === original_path,
      // which is NOT under trashDir — so it's skipped, never touched.
      const fp = row.filepath ? path.resolve(row.filepath) : '';
      const underTrash = fp && (fp === trashDir || fp.startsWith(trashDir + path.sep));
      if (underTrash && row.filepath !== row.trashed_original_path) {
        try { fs.unlinkSync(fp); filesDeleted++; } catch {}
      }
      // Cached thumbnails / scrub frames / beat audio (deleteRecords doesn't)
      if (thumbsOwned) {
        for (const name of [`${row.id}.jpg`, `${row.id}_beataudio.m4a`,
                            ...[0, 1, 2, 3, 4].map(i => `${row.id}_s${i}.jpg`)]) {
          try { fs.unlinkSync(path.join(config.paths.thumbnailDir, name)); } catch {}
        }
      }
    }

    const deleted = db.deleteRecords(rows.map(r => r.id));   // cascades all sub-repos
    thumbnails.forgetIds(rows.map(r => r.id));
    embeddings.invalidateCache();
    res.json({ deleted, filesDeleted });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Collections (custom playlists — see COLLECTIONS_SPEC.md) ──────────────

app.get('/api/collections', (req, res) => {
  res.json(db.getCollections());
});

// Map typed collection errors → HTTP status codes (shared by create/patch/items)
const COLL_ERR_STATUS = { NAME_TAKEN: 409, BAD_PARENT: 400, BAD_KIND: 400, CYCLE: 400, FOLDER_TARGET: 400,
  // POST /api/collections/:id/order (lib/collection-order.js)
  NOT_FOUND: 404, BAD_MOVE: 400, BAD_BEFORE: 400, NOT_MEMBER: 400, BEFORE_IN_MOVE: 400,
  BEFORE_NOT_MEMBER: 400, BAD_ORDER: 400,
  // An Undo over what Flow keeps for Custom after another window changed it (lib/flow/custom.js): nothing written.
  STALE: 409 };

app.post('/api/collections', (req, res) => {
  const name = (req.body?.name || '').toString().trim();
  if (!name) return res.status(400).json({ error: 'name required' });
  const kind = req.body?.kind === 'folder' ? 'folder' : 'collection';
  const parentId = req.body?.parent_id == null ? null : parseId(req.body.parent_id);
  if (req.body?.parent_id != null && !parentId) return res.status(400).json({ error: 'bad parent_id' });
  try {
    res.json(db.createCollection(name, {
      description: (req.body?.description || '').toString(),
      parentId,
      kind,
    }));
  } catch (err) {
    const status = COLL_ERR_STATUS[err.code];
    if (status) return res.status(status).json({ error: err.message, code: err.code });
    throw err;
  }
});

app.patch('/api/collections/:id', (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'bad id' });
  const fields = {};
  if (typeof req.body?.name === 'string') fields.name = req.body.name;
  if (typeof req.body?.description === 'string') fields.description = req.body.description;
  // parent_id: present-and-null moves to root; a number moves under that folder
  if (Object.prototype.hasOwnProperty.call(req.body || {}, 'parent_id')) {
    fields.parent_id = req.body.parent_id == null ? null : parseId(req.body.parent_id);
    if (req.body.parent_id != null && !fields.parent_id) return res.status(400).json({ error: 'bad parent_id' });
  }
  try {
    if (!db.updateCollection(id, fields)) return res.status(400).json({ error: 'nothing to update or not found' });
    res.json({ ok: true });
  } catch (err) {
    const status = COLL_ERR_STATUS[err.code];
    if (status) return res.status(status).json({ error: err.message, code: err.code });
    throw err;
  }
});

// Duplicate a collection (items, order and folder kept) and answer the new
// row. Per-collection settings that live in the browser are copied there.
app.post('/api/collections/:id/duplicate', (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'bad id' });
  try {
    res.json(db.duplicateCollection(id));
  } catch (err) {
    const status = COLL_ERR_STATUS[err.code];
    if (status) return res.status(status).json({ error: err.message, code: err.code });
    throw err;
  }
});

app.delete('/api/collections/:id', (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'bad id' });
  db.deleteCollection(id);   // folder → re-parents children; collection → drops items
  res.json(db.getCollections());
});

app.get('/api/collections/:id', (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'bad id' });
  const mediaIds = db.getCollectionItems(id);
  // What Flow keeps for Custom (lib/flow/custom.js): another window's panel lights the right button from it.
  res.json({ media_ids: mediaIds, skipped_ids: db.getCollectionSkips(id), flow_custom: flowCustom.state(db.get(), id, mediaIds), ...db.collectionLength(id) });
});

// Skip on tracks (db.setCollectionSkips): a skipped file keeps its place and
// playback passes over it. Both answer { skipped_ids, ...the length fields }.
//   POST /api/collections/:id/skips  { ids, skip: true | false }
//   PUT  /api/collections/:id/skips  { ids }  exactly these (Unskip all: [],
//        its Undo the list from before; the answer adds was_ids)
// 404 NOT_FOUND, 400 FOLDER_TARGET (a folder plays every file).
function skipIds(body) {
  const ids = body && body.ids;
  if (!Array.isArray(ids) || ids.length > 200000 || !ids.every(n => Number.isSafeInteger(n) && n > 0)) return null;
  return [...new Set(ids)];
}

app.post('/api/collections/:id/skips', (req, res) => {
  const id = parseId(req.params.id);
  const ids = skipIds(req.body);
  if (!id || !ids || ids.length === 0) return res.status(400).json({ error: 'id + ids required' });
  if (typeof req.body.skip !== 'boolean') return res.status(400).json({ error: 'skip must be true or false' });
  try {
    const skipped = db.setCollectionSkips(id, ids, req.body.skip);
    res.json({ skipped_ids: skipped, ...db.collectionLength(id) });
  } catch (err) {
    const status = COLL_ERR_STATUS[err.code];
    if (status) return res.status(status).json({ error: err.message, code: err.code });
    throw err;
  }
});

app.put('/api/collections/:id/skips', (req, res) => {
  const id = parseId(req.params.id);
  const ids = skipIds(req.body);
  if (!id || !ids) return res.status(400).json({ error: 'id + ids required' });
  try {
    const r = db.replaceCollectionSkips(id, ids);
    res.json({ skipped_ids: r.skipped, was_ids: r.was, ...db.collectionLength(id) });
  } catch (err) {
    const status = COLL_ERR_STATUS[err.code];
    if (status) return res.status(status).json({ error: err.message, code: err.code });
    throw err;
  }
});

// Per-collection membership counts for a set of media ids — the picker derives
// all/some/none from member_count vs ids.length in one request.
app.post('/api/collections/membership', (req, res) => {
  const ids = parseIdList(req.body);
  if (ids.length === 0) return res.status(400).json({ error: 'ids required' });
  res.json(db.getMembershipCounts(ids));
});

app.post('/api/collections/:id/items', (req, res) => {
  const id = parseId(req.params.id);
  const ids = parseIdList(req.body);
  if (!id || ids.length === 0) return res.status(400).json({ error: 'id + ids required' });
  let added;
  try {
    added = db.addToCollection(id, ids);
  } catch (err) {
    const status = COLL_ERR_STATUS[err.code];
    if (status) return res.status(status).json({ error: err.message, code: err.code });
    throw err;
  }
  // Curator quests count NEWLY added pairs only (re-adds are conflict-ignored)
  if (gamifyEnabled && added > 0) require('../lib/quests').onCollect(added);
  res.json({ added, item_count: db.collectionItemCount(id), first_ids: db.collectionFirstIds(id), ...db.collectionLength(id) });
});

app.delete('/api/collections/:id/items', (req, res) => {
  const id = parseId(req.params.id);
  const ids = parseIdList(req.body);
  if (!id || ids.length === 0) return res.status(400).json({ error: 'id + ids required' });
  // The order right before the remove and right after it (one synchronous
  // run, nothing in between): Remove's Undo puts back order_before (the
  // server's, not the page's copy, which can be behind another window), and
  // the page takes media_ids as its copy now.
  const orderBefore = db.getCollectionItems(id);
  const removed = db.removeFromCollection(id, ids);
  const mediaIds = db.getCollectionItems(id);
  // What Flow keeps for Custom (not touched by a remove): Remove's Undo sends it back as a check, so it is refused if another window changed it since.
  res.json({ removed, item_count: db.collectionItemCount(id), first_ids: db.collectionFirstIds(id), media_ids: mediaIds, order_before: orderBefore,
    flow_custom: flowCustom.state(db.get(), id, mediaIds), ...db.collectionLength(id) });
});

// Rearrange the playlist order: { move: [ids], before: id | null } moves a
// block (null = to the end), { order: [ids] } sets the whole order (Undo).
// One transaction rewrites positions 0..n-1. Answers the new order.
// With skips: [ids] too (a saved order loaded, player-lib/flow.js), those
// become exactly the skipped files in the same transaction; the answer adds
// skipped_ids and was_skipped_ids (the skips before, for Undo).
// flow says what the user did, for what the collection keeps for Custom
// (lib/flow/custom.js): { shape, waves?, places? } a Flow shape picked,
// { custom: true } Custom (no order needed: the server writes the kept one),
// { manual: true } an order put in by hand (a drag, a saved order loaded),
// { restore, rev } an Undo. Any write without flow (an import, an older
// Vault) leaves it alone.
// seen: the whole order the page was showing when the user acted (every
// write this Vault's page sends). Checked in the write's transaction: not
// the order on disk now (another window changed it) -> 409 STALE, nothing
// written. Without seen (an older Vault, an import) it is not checked.
app.post('/api/collections/:id/order', (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'bad id' });
  const withSkips = req.body && req.body.skips !== undefined;
  const skips = withSkips ? skipIds({ ids: req.body.skips }) : null;
  if (withSkips && !skips) return res.status(400).json({ error: 'skips must be a list of file ids' });
  const withSeen = req.body && req.body.seen !== undefined;
  const seen = withSeen ? req.body.seen : undefined;
  if (withSeen && (!Array.isArray(seen) || seen.length > 200000 || !seen.every(n => Number.isSafeInteger(n) && n > 0))) {
    return res.status(400).json({ error: 'seen must be a list of file ids', code: 'BAD_SEEN' });
  }
  const withFlow = req.body && req.body.flow !== undefined;
  let flow;
  if (withFlow) {
    try { flow = flowCustom.cleanFlow(req.body.flow); } catch (err) { return res.status(400).json({ error: err.message, code: err.code }); }
  }
  let r;
  try {
    r = db.reorderCollectionFull(id, req.body, { skips: withSkips ? skips : undefined, flow, seen });
  } catch (err) {
    const status = COLL_ERR_STATUS[err.code];
    if (status) return res.status(status).json({ error: err.message, code: err.code });
    throw err;
  }
  const order = r.order;
  const more = withSkips ? { skipped_ids: r.skipped, was_skipped_ids: r.was } : {};
  // What Flow keeps for Custom, after and before this write (always: the
  // page learns which is lit, and an Undo sends the row before back).
  more.flow_custom = r.custom;
  more.flow_custom_was = r.customWas;
  res.json({ order, item_count: order.length, first_ids: order.slice(0, 4), ...more, ...db.collectionLength(id) });
});

// ── Up next (PLAYLISTS_SPEC step 4) ───────────────────────────────────────
// The saved queue that plays before the list carries on (lib/play-queue.js).
// GET answers it in order; each change is one transaction and answers the
// whole list again ({ items, refused }), so the viewer redraws from that.
//   POST /api/queue/add      { ids, where: 'next' | 'end', source? }
//   POST /api/queue/move     { move: [ids], before: id | null }
//   POST /api/queue/remove   { ids }
//   POST /api/queue/clear
//   POST /api/queue/replace  { ids }   the exact list (Undo)
const QUEUE_ERR_STATUS = { BAD_IDS: 400, TOO_MANY: 400, BAD_WHERE: 400, BAD_SOURCE: 400, BAD_MOVE: 400,
  BAD_BEFORE: 400, NOT_MEMBER: 400, BEFORE_IN_MOVE: 400, BEFORE_NOT_MEMBER: 400 };

app.get('/api/queue', (req, res) => {
  res.json({ items: db.getPlayQueue() });
});

for (const op of ['add', 'move', 'remove', 'clear', 'replace']) {
  app.post(`/api/queue/${op}`, (req, res) => {
    try {
      res.json(db.changePlayQueue(op, req.body));
    } catch (err) {
      const status = QUEUE_ERR_STATUS[err.code];
      if (status) return res.status(status).json({ error: err.message, code: err.code });
      throw err;
    }
  });
}

// ── Export a collection as a playlist file (PLAYLISTS_SPEC step 2) ────────
// M3U8 only (for VLC / PotPlayer). links: full | relative | vault.
// GET  /api/collections/:id/export?links=full|vault[&allowPaths=1]
//      → the playlist text (preview, tests). Relative links are worked out
//        from where the playlist is saved, so GET answers 400
//        RELATIVE_NEEDS_SAVE for them.
// POST /api/collections/:id/export/save  { links, allowPaths? }
//      → opens a native Save As window and writes the file where the user
//        chose: { path, count, skipped, fullPathCount } | { canceled: true }
//        (fullPathCount: relative entries written as full paths because the
//        file is on another drive or share than the playlist)
// Errors: 400 bad id / BAD_LINKS / RELATIVE_NEEDS_SAVE, 404 NOT_FOUND, 403
// FILES_ENCRYPTED (full or relative links on an encrypted library: the
// playlist would spell out where the files are, in a plain file next to an
// encrypted library), 409 a picker is already open, 423 locked (the gate
// above, and again after the window closes), 501 not Windows.
// allowPaths: the user read the dialog's warning and still wants full or
// relative links from an encrypted library. Only the exact values count
// (body: true, query: '1'); anything else is no consent, so FILES_ENCRYPTED
// stays the answer by default. It changes nothing for Vault links, a plain
// library, or the lock.
const playlistExport = require('../lib/playlist/export');
const { M3U8: PLAYLIST_M3U8 } = require('../lib/playlist/formats');
const EXPORT_ERR_STATUS = { BAD_LINKS: 400, RELATIVE_NEEDS_SAVE: 400, NOT_FOUND: 404 };

/** Vault links always name 127.0.0.1 and the port this request came in on
 *  (never the Host header, which the client controls). */
const exportBaseUrl = (req) => `http://127.0.0.1:${req.socket.localPort}`;

/** A typed error → its status; anything unexpected → a plain JSON 500 (the
 *  detail goes to the server log, never a stack trace to the client). */
function sendExportErr(res, err) {
  const status = EXPORT_ERR_STATUS[err && err.code];
  if (status) return res.status(status).json({ error: err.message, code: err.code });
  console.warn('[Export] could not build the playlist:', err && err.message);
  if (res.headersSent) return undefined;
  return res.status(500).json({ error: 'could not build the playlist, see the server log' });
}

// Any written path (full or relative) shows where the files are on disk:
// refused in an encrypted library unless the user said yes to that.
const filesRefused = (links, allowPaths) => links !== 'vault' && vault.isEncrypted() && allowPaths !== true;
const FILES_ENCRYPTED_BODY = {
  error: 'file paths are not available for an encrypted library',
  code: 'FILES_ENCRYPTED',
};

/** Shared checks for both routes. Answers the error itself and returns null,
 *  or returns { id, coll }. */
function exportPrecheck(req, res, links, { saving = false, allowPaths = false } = {}) {
  const id = parseId(req.params.id);
  if (!id) { res.status(400).json({ error: 'bad id' }); return null; }
  try {
    playlistExport.checkLinks(links, { saving });
    const coll = playlistExport.collectionRow(id);
    if (filesRefused(links, allowPaths)) { res.status(403).json(FILES_ENCRYPTED_BODY); return null; }
    return { id, coll };
  } catch (err) { sendExportErr(res, err); return null; }
}

app.get('/api/collections/:id/export', (req, res) => {
  const { links } = req.query;
  const pre = exportPrecheck(req, res, links, { allowPaths: req.query.allowPaths === '1' });
  if (!pre) return;
  let out;
  try { out = playlistExport.buildExport(pre.id, { links, baseUrl: exportBaseUrl(req) }); }
  catch (err) { return sendExportErr(res, err); }
  res.set({
    'Content-Type': out.contentType,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Vault-Count': String(out.count),
    'X-Vault-Skipped': String(out.skipped),
    'X-Vault-Skipped-By-You': String(out.skippedByYou),
  });
  res.send(out.text);
});

/**
 * The path the Save As window printed, if it is one we will write to: one
 * line, an absolute Windows path (drive or UNC), ending in .m3u8. Anything
 * else is refused, never repaired.
 *
 * Off Windows (the desktop's dialog or Vault's own folder browser): an
 * absolute, already normalized path ending in .m3u or .m3u8, in a folder
 * that exists, not inside /proc, /sys or /dev (also not through a symlink),
 * and, when the file is already there, a regular file (never a link to one).
 */
function checkSavePath(raw, platform = process.platform) {
  if (platform !== 'win32') return fsBrowse.checkSavePath(raw);
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 32767) return null;
  if (/[\u0000-\u001f]/.test(raw)) return null;
  if (!/^(?:[A-Za-z]:\\|\\\\[^\\])/.test(raw) || !path.win32.isAbsolute(raw)) return null;
  if (path.win32.extname(raw).toLowerCase() !== `.${PLAYLIST_M3U8.ext}`) return null;
  return raw;
}

// The Save As window. The default opens the real one (Windows, or the
// desktop's own on Linux); tests swap it, since the real one is a desktop
// window. On Windows the path written to only ever comes from what it
// reports, never the request. Off Windows, when there is no desktop dialog,
// it is the path the user chose in Vault's own folder browser (body.path),
// checked the same way.
const _defaultSaveDialog = (res, env, onClose) => {
  spawnPicker(res, SAVER_PS1, 'save', onClose, {
    env, native: { ...NATIVE_SPECS.save, name: env.VAULT_SAVE_NAME },
  });
};
let _saveDialog = _defaultSaveDialog;

app.post('/api/collections/:id/export/save', (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const { links } = body;
  const allowPaths = body.allowPaths === true;
  const pre = exportPrecheck(req, res, links, { saving: true, allowPaths });
  if (!pre) return;
  const baseUrl = exportBaseUrl(req);
  const env = { VAULT_SAVE_NAME: `${playlistExport.safeFileName(pre.coll.name)}.${PLAYLIST_M3U8.ext}` };
  // Off Windows, with no desktop dialog: the place chosen in Vault's own
  // folder browser (the first answer was { fallback: true }).
  if (process.platform !== 'win32' && body.path !== undefined) {
    if (!checkSavePath(body.path)) {
      return res.status(400).json({ error: 'Vault cannot save a playlist there. Choose a folder you can write to and a name ending in .m3u8 or .m3u.', code: 'BAD_PATH' });
    }
    const finish = (status, b) => res.status(status).json(b);
    try { return onSaveDialogClosed({ code: 0, out: body.path, errOut: '', finish }); } catch (err) {
      console.warn('[Export] could not save the playlist:', err && err.message);
      return finish(500, { error: 'could not save the playlist, see the server log' });
    }
  }
  try {
    // This runs from the child process's close event, outside Express: an
    // error thrown there would take the server down, so it is caught here.
    _saveDialog(res, env, (r) => {
      try { onSaveDialogClosed(r); } catch (err) {
        console.warn('[Export] could not save the playlist:', err && err.message);
        r.finish(500, { error: 'could not save the playlist, see the server log' });
      }
    });
  } catch (err) {
    // e.g. the dialog script could not be written to the temp folder
    console.warn('[Export] save window did not open:', err && err.message);
    if (!res.headersSent) res.status(500).json({ error: 'the save window did not open, see the server log' });
  }

  function onSaveDialogClosed({ code, out, errOut, finish }) {
    // Off Windows a file name may really end in a space: only a line end is taken off.
    const raw = process.platform === 'win32' ? String(out || '').trim() : String(out || '').replace(/\r?\n$/, '');
    if (raw === PICK_CANCEL) return finish(200, { canceled: true });
    if (!raw) {
      console.warn('[Export] save window failed:', (String(errOut || '').trim() || `exit ${code}, no output`).split('\n')[0]);
      return finish(500, { error: 'the save window failed, see the server log' });
    }
    const target = checkSavePath(raw);
    if (!target) {
      console.warn('[Export] save window returned a path that was not used');
      return finish(500, { error: 'the save window returned a path Vault cannot use' });
    }
    // The window can stay open for minutes: look again before writing.
    if (vault.isLocked()) return finish(423, { error: 'vault is locked', code: 'VAULT_LOCKED' });
    if (filesRefused(links, allowPaths)) return finish(403, FILES_ENCRYPTED_BODY);
    let built;
    try {
      // Relative links start from the folder the user chose in the window.
      built = playlistExport.buildExport(pre.id, { links, baseUrl, playlistDir: (process.platform === 'win32' ? path.win32 : path.posix).dirname(target) });
    } catch (err) {
      const status = EXPORT_ERR_STATUS[err && err.code];
      if (status) return finish(status, { error: err.message, code: err.code });
      console.warn('[Export] could not build the playlist:', err && err.message);
      return finish(500, { error: 'could not build the playlist, see the server log' });
    }
    try {
      // Off Windows the folder may be one other users can write to: the
      // write never follows a link or opens a FIFO put there since the check.
      if (process.platform === 'win32') fs.writeFileSync(target, built.text, 'utf8');
      else fsBrowse.writePlaylistFile(target, built.text);
    } catch (err) {
      return finish(500, { error: `could not write the playlist (${err.code || err.message})` });
    }
    finish(200, { path: target, count: built.count, skipped: built.skipped, skippedByYou: built.skippedByYou, fullPathCount: built.fullPathCount });
  }
});

// ── Import a playlist from VLC / PotPlayer (PLAYLISTS_SPEC step 3) ─────────
// server/playlist-import-routes.js; the matching is lib/playlist/import.js.
// Paths only ever come from the pickers, the drop resolver, or the playlist
// file found that way (see the routes file).
const playlistImportRoutes = require('./playlist-import-routes');
app.use(playlistImportRoutes.buildRouter({
  spawnPicker,
  pickCancel: PICK_CANCEL,
  playlistScript: PLAYLIST_PICKER_PS1,
  folderScript: FIND_FOLDER_PICKER_PS1,
  nativeSpecs: { playlist: NATIVE_SPECS.playlist, folder: NATIVE_SPECS.findFolder },
  runResolver,
  normalizeSelections,
  matchSelection,
  isLocked: () => vault.isLocked(),
}));
// An open playlist's review lists paths: it does not outlive a lock.
vault.onChange((e) => { if (e === 'locked') require('../lib/playlist/import').clearSessions(); });

// ── In-app folder browser (Linux and macOS: what the pickers fall back to
//    when there is no desktop file dialog; server/fs-routes.js) ────────────
app.use(require('./fs-routes').buildRouter({ libraryRoots: () => libraryRootFolders() }));

/**
 * The library's own top folders, for the browser's "In your library" list:
 * the watched folders, then the shortest folders that hold the library's
 * files. It skips through the filepath index one folder at a time, so a big
 * library costs a bounded number of small queries, never a full scan.
 */
function libraryRootFolders() {
  const out = new Set();
  try { for (const f of require('../lib/watchers/store').listFolders()) if (f.path) out.add(f.path); } catch {}
  const next = db.get().prepare("SELECT filepath FROM media WHERE filepath > ? AND filepath LIKE '/%' ORDER BY filepath LIMIT 1");
  const folders = [];
  let after = '/';
  const t0 = Date.now();
  for (let i = 0; i < 400 && Date.now() - t0 < 100; i++) {
    const row = next.get(after);
    if (!row) break;
    const dir = path.posix.dirname(row.filepath);
    folders.push(dir);
    after = `${dir}/￿`;          // past every file under this folder
  }
  // Keep the folders that are not inside another one on the list.
  folders.sort((a, b) => a.length - b.length);
  const roots = [];
  for (const d of folders) if (!roots.some((r) => d === r || d.startsWith(`${r}/`))) roots.push(d);
  for (const r of roots) out.add(r);
  return [...out].slice(0, 12);
}

app.get('/api/media/:id/collections', (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'bad id' });
  res.json(db.collectionsForMedia(id));
});

// ── Music ID (fingerprinting, songs, stack mixes — see lib/musicid/) ──────
app.use('/api/music', require('./music-routes').buildRouter());

// ── Move to Cove (Settings tab background job, see lib/cove/) ─────────────
app.use('/api/cove', require('./cove-routes').buildRouter());

// ── Games (per-game save slots — see lib/games/) ──────────────────────────
app.use('/api/games', require('./games-routes').buildRouter());

// ── PMV Studio (beat-cut music videos — see lib/pmv/) ─────────────────────
app.use('/api/pmv', require('./pmv-routes').buildRouter());

// ── Share privately (opt-in, uploads an encrypted archive — see lib/share/) ─
app.use('/api/share', require('./share-routes').buildRouter());

// ── Face search (chips, person focus, search by photo — see lib/faces/) ───
app.use('/api', require('./faces-routes').buildRouter());

// ── Studios (files and people grouped by studio — see lib/studios.js) ──────
app.use('/api', require('./studios-routes').buildRouter());

// ── People packs (names, studios and memberships shared in a password-locked
//    file — see lib/peoplepack/). Export saves through the Save As window. ──
const peoplepackRouter = require('./peoplepack-routes').buildRouter({
  pickCancel: PICK_CANCEL,
  saveDialog: (res, name, onClose) => spawnPicker(res, SAVER_PS1, 'save', onClose, {
    env: {
      VAULT_SAVE_NAME: name, VAULT_SAVE_EXT: 'vaultpeople',
      VAULT_SAVE_TYPE: 'People pack (*.vaultpeople)', VAULT_SAVE_TITLE: 'Save people pack',
    },
    native: { mode: 'save', key: 'peoplepack', title: 'Save people pack', filter: { label: 'People packs', exts: ['vaultpeople'] }, name },
  }),
});
app.use('/api', peoplepackRouter);
app.use('/api', require('./stash-routes').buildRouter({ spawnPicker, pickCancel: PICK_CANCEL, scriptParts: { top: PICKER_CS_TOP, bottom: PICKER_CS_BOTTOM, clientGuid: PICKER_CLIENT_GUID } }));   // Import from Stash (lib/stash/)

// ── Stream tags (lanes of the user's own labels for stream sets, kept apart
//    from the library's tags — see lib/stream-tags.js) ─────────────────────
app.use('/api', require('./stream-tags-routes').buildRouter());

// ── Tag clean-up: merges, kept apart, a file's own and AI tags (lib/tag-tidy.js)
app.use('/api', require('./tags-routes').buildRouter());

// ── Subtitles (whisper transcription + OPUS-MT translation — lib/subtitles/)
app.use('/api', require('./subtitle-routes').buildRouter());

// ── Folder watchers (watched folders, activity pill — see lib/watchers/) ──
app.use('/api/watch', require('./watch-routes').buildRouter());

// ── Playback decision + HLS remux streaming (mounted at the root: it owns
//    both /api/playback|/api/stream and the /stream/:id/* media URLs) ────────
app.use(require('./stream-routes').buildRouter());

// ── Beats on the server (lib/beats/service.js): one file analysed at a time,
//    in memory only; the Stage reads them through lib.beats below. ──────────
const beatsService = require('../lib/beats/service');
beatsService.configure({
  isLocked: () => vault.isLocked(),
  rowFor: (id) => db.getById(id),
});

// ── Stage (the window shared in Discord: the user's mpv, driven from here and
//    run from the mini player remote, see lib/stage/). /api/stage/* is gated. ──
const stageRouter = require('./stage-routes').buildRouter({
  lib: {
    // The file for an id, read from the library (the lock gate and the engine
    // make sure this only happens unlocked). Never a path from the page.
    pathFor: (id) => {
      const row = db.getById(id);
      if (!row || typeof row.filepath !== 'string' || !path.isAbsolute(row.filepath)) return { ok: false, reason: 'it is not in the library' };
      if (!fs.existsSync(row.filepath)) return { ok: false, reason: 'the file is missing' };
      return { ok: true, path: row.filepath };
    },
    recordView: (id, watchS) => { recordViewed(id, watchS); },
    savePosition: (id, pos) => { db.setUserFields(id, { last_position: pos }); },
    mergeHeatmap: (id, buckets) => { db.mergeHeatmap(id, buckets); },
    touch: () => vault.touch(),
    isLocked: () => vault.isLocked(),
    // The set log (lib/stage/setlog.js): kept in the database, names read from the library.
    db: () => db.get(),
    titleFor: (id) => { const row = db.getById(id); return row ? row.filename : null; },
    inLibrary: (id) => { const row = db.getById(id); return !!row && !row.user_trashed; },
    // Even out loudness: the gain for a file from its Flow measurement (lib/flow/loudness.js).
    loudnessGain: (id) => flowService.gainFor(id),
    // Subtitles on Stage: Vault's own subtitles for a file. The text is read
    // as the player's route reads it (from the encrypted store in vault mode,
    // no copy left on disk) and goes to mpv in memory.
    subtitles: {
      info: (id) => {
        const tracks = require('../lib/subtitles/repo').listTracks(id).map(t => ({ lang: t.lang, kind: t.kind }));
        const original = tracks.find(t => t.kind === 'original');
        return { sourceLang: original ? original.lang : null, tracks };
      },
      text: (id, lang) => require('../lib/subtitles/repo').readTrackText(id, lang),
    },
    // Beats on the server (lib/beats/): the beat bar's detector run on the
    // file itself, its energy curve kept per file (encrypted in vault mode),
    // beats picked from it for any sensitivity. Nothing is read or written
    // while locked.
    beats: {
      info: (id) => beatsService.info(id),
      // retry: the Stage bar's "try again" after an analysis failed.
      ensure: (id, o) => beatsService.ensure(id, { retry: !!(o && o.retry === true) }),
      beats: (id, sensitivity) => beatsService.beats(id, sensitivity),
      // The toy's look-ahead: the next files on Stage, analysed in the background.
      ahead: (ids) => beatsService.ahead(ids),
    },
  },
  // "Measure for Flow" may have changed: the measuring queue looks again.
  onSettingsSaved: () => flowService.kick(),
  // Choose mpv in the native file picker (Settings › Stage); off where native
  // dialogs are off (VAULT_DISABLE_NATIVE_PICKER, checked inside spawnPicker).
  pickMpv: (res, done) => spawnPicker(res, PICKER_MPV_PS1, 'file', ({ code, out, errOut, finish }) => {
    const raw = out.trim();
    if (raw === PICK_CANCEL) return done({ canceled: true }, finish);
    if (raw && !/[\r\n]/.test(raw)) return done({ path: raw }, finish);
    console.warn('[Stage] mpv picker failed:', (errOut.trim() || `exit ${code}, no output`).split('\n')[0]);
    finish(500, { error: 'The file picker could not open. Try again.' });
  }, { native: NATIVE_SPECS.mpv }),
});
app.use(stageRouter);
// Subtitles made, edited, fixed or removed for the file on mpv Stage show
// there without the file playing again (in process; the engine reads them
// only for the file on Stage, only unlocked).
require('../lib/subtitles/repo').onTracksChanged((id, langs) => stageRouter.subsChanged(id, langs));
// A file's beats found, replaced or removed: the toy on mpv Stage follows the
// new ones at once (in process; only the file on Stage is looked at, only unlocked).
beatsService.onChanged((id) => stageRouter.beatsChanged(id));

// ── Flow (measure each file's music, Flow order for a collection, see
//    lib/flow/). Measuring waits while locked and while the mpv Stage plays. ──
const flowService = require('../lib/flow/service');
flowService.configure({
  isLocked: () => vault.isLocked(),
  stagePlaying: () => stageRouter.isPlaying(),
  settings: () => require('../lib/stage/settings').normalize(appSettings.all().stage),
});
vault.onChange(() => flowService.kick());
app.use(require('./flow-routes').buildRouter());

// ── Library search (server-side query, facets, id lists — see
//    lib/library-query.js and SERVER_SEARCH_SPEC) ─────────────────────────
app.use('/api/library', libraryRoutes.buildRouter());

// ── Saved searches ─────────────────────────────────────────────────────────

app.get('/api/searches', (req, res) => {
  res.json(db.getSavedSearches());
});

app.post('/api/searches', (req, res) => {
  const { name, search_text, filters, sort_order } = req.body || {};
  if (!name) return res.status(400).json({ error: 'name required' });
  db.addSavedSearch(name, search_text || '', filters || {}, sort_order || 0);
  res.json(db.getSavedSearches());
});

app.delete('/api/searches/:id', (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ error: 'bad id' });
  db.deleteSavedSearch(id);
  res.json(db.getSavedSearches());
});

// ── Media streaming ────────────────────────────────────────────────────────

function streamMediaRow(row, req, res) {
  if (!row) return res.status(404).end();
  if (!fs.existsSync(row.filepath)) {
    // Source file missing — let the client flag it as playback_failed
    return res.status(404).end();
  }
  // res.sendFile handles Content-Type, Range requests (seeking), and caching
  res.sendFile(row.filepath, (err) => {
    if (err && !res.headersSent) res.status(err.status || 500).end();
  });
}

// Path-based variant — lets the viewer keep passing filepaths around
// (single change in pathToFileUrl) instead of threading ids everywhere.
// Only paths that exist in the DB are served; this is NOT a general file
// server. Defined BEFORE /media/:id so "by-path" isn't captured as an id.
app.get('/media/by-path', (req, res) => {
  const p = req.query.p;
  if (!p) return res.status(400).end();
  streamMediaRow(db.getByPath(p), req, res);
});

app.get('/media/:id', (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).end();
  streamMediaRow(db.getById(id), req, res);
});

// ── Thumbnails ─────────────────────────────────────────────────────────────

/**
 * How long the browser may keep a derived image.
 *
 * Vault mode: never. The disk cache would otherwise hold a decrypted copy of
 * something the user locked, which is the whole point of the vault. The viewer
 * keeps blobs in memory instead, and they go when the vault locks.
 *
 * Plain mode: a year, immutable, but only when the URL carries the ?v= the
 * viewer reads off media.thumb_version. Regenerating a thumbnail bumps that
 * number, so the URL changes with the bytes and "immutable" stays true. A URL
 * with no version gets no-cache, because nothing would ever bust it.
 */
function imageCacheControl(req) {
  // The thumbnail settings add two cases (lib/thumbnails.js cacheControl):
  // "only while running" is no-store, "keep up to" revalidates every time.
  return thumbnails.cacheControl(req);
}

// Hover-scrub preview frames (videos only): /scrub/:id/0 … /scrub/:id/4
app.get('/scrub/:id/:idx', async (req, res) => {
  const id = parseId(req.params.id);
  const idx = Number(req.params.idx);
  if (!id || !Number.isInteger(idx)) return res.status(400).end();
  const row = db.getById(id);
  if (!row) return res.status(404).end();

  res.set('Cache-Control', imageCacheControl(req));
  try {
    const r = await thumbnails.lookupScrub(row, idx);
    // Hover frames switched off (or thumbnails off): say so without running
    // ffmpeg, so a viewer that still asks stops for good.
    if (r.type === 'none') return notCached(res).set('X-Thumb', 'none').status(404).end();
    if (r.type === 'buffer') {
      res.set('Content-Type', 'image/jpeg');
      return res.end(r.buf);
    }
    if (r.type !== 'file') return notCached(res).status(404).end();
    res.sendFile(r.path, (err) => {
      if (err && !res.headersSent) res.status(err.status || 500).end();
    });
  } catch (err) {
    notCached(res).status(500).end();
  }
});

/** A miss must never be the thing the browser keeps for a year. */
function notCached(res) {
  res.set('Cache-Control', 'no-store');
  return res;
}

app.get('/thumb/:id', async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).end();
  let row = db.getById(id);
  if (!row) return res.status(404).end();

  // Custom mixes are virtual files — borrow the first source video's thumb
  if (row.media_type === 'mix') {
    try {
      const mix = require('../lib/musicid/repo').getCustomMix(id);
      const srcId = mix?.media_ids?.[0];
      const src = srcId && db.getById(srcId);
      if (src) row = src;
      else return res.status(404).end();
    } catch { return res.status(404).end(); }
  }

  // This route answers a browser that is holding an <img> open, so it only
  // ever LOOKS. Nothing here runs ffmpeg: a thumbnail that does not exist yet
  // is queued in the background and answered with 404 + X-Thumb: pending, and
  // the tile keeps its placeholder until a retry finds the image there.
  res.set('Cache-Control', imageCacheControl(req));
  try {
    // lookupThumb decides by the thumbnail settings and queues what is
    // missing; it never runs ffmpeg itself.
    const r = thumbnails.lookupThumb(row);
    if (r.type === 'buffer') {
      res.set('Content-Type', 'image/jpeg');
      return res.end(r.buf);
    }
    if (r.type === 'file') {
      return res.sendFile(r.path, (err) => {
        if (err && !res.headersSent) notCached(res).status(err.status || 500).end();
      });
    }
    return sendThumbState(res, r.type);
  } catch (err) {
    notCached(res).status(500).end();
  }
});

/**
 * No thumbnail (yet). X-Thumb is "pending" when the work was queued,
 * "missing" when it never can be (the media file is gone, the render has
 * failed too often, or the file type has no picture), and "off" when
 * thumbnails are switched off in Settings. The viewer keeps waiting only on
 * "pending".
 */
function sendThumbState(res, type) {
  notCached(res).set('X-Thumb', type === 'pending' ? 'pending' : type === 'off' ? 'off' : 'missing');
  return res.status(404).end();
}

// ── Thumbnail settings (Settings > Library > Thumbnails) ──────────────────

app.get('/api/settings/thumbnails', (req, res) => {
  res.json({ ...thumbSettings.get(), bounds: thumbSettings.BOUNDS, encrypted: secureAssets.enabled() });
});

app.post('/api/settings/thumbnails', (req, res) => {
  const prev = thumbSettings.get();
  let r = thumbSettings.update(req.body);
  if (r.error) return res.status(400).json({ error: r.error });
  // Into the disk limit (or back from memory / off): pictures browsers cached
  // for a year must be asked for again, or the server never sees them shown
  // (and could trim what is on screen). New URLs for every tile.
  const sBefore = thumbSettings.storage(prev);
  const sAfter = thumbSettings.storage(r.value);
  if (sBefore !== sAfter && (sAfter === 'cap' || sBefore === 'memory' || sBefore === 'off')) {
    r = { value: thumbSettings.bumpSalt() };
  }
  thumbnails.settingsChanged(prev, r.value);
  // Turning "use pictures inside files" on or off changes the picture of every
  // file that has one: new URLs, so no browser keeps showing the old one.
  if (prev.inside !== r.value.inside) {
    try { db.get().prepare('UPDATE media SET thumb_version = COALESCE(thumb_version, 0) + 1 WHERE art_stream >= 0').run(); } catch {}
  }
  res.json({ ...r.value, bounds: thumbSettings.BOUNDS, encrypted: secureAssets.enabled() });
});

/** Space used by thumbnails, worked out when the Settings fold-out opens. */
app.get('/api/thumbnails/space', async (req, res) => {
  try {
    res.json({ ...(await thumbnails.spaceUsed()), deleting: thumbnails.deleteProgress(), settings: thumbSettings.get() });
  } catch (err) {
    res.status(err.code === 'VAULT_LOCKED' ? 423 : 500).json({ error: err.message });
  }
});

/** What "Remove" in the disk-limit dialog would actually remove right now. */
app.get('/api/thumbnails/trim-estimate', async (req, res) => {
  try {
    res.json(await thumbnails.trimEstimate());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Delete saved thumbnails. what: 'scrub' (hover frames), 'all' (covers and
 * hover frames) or 'trim' (down to the disk limit now). Face crops, beat audio
 * and media files are never touched (see lib/thumbnails.js deleteStored).
 */
app.post('/api/thumbnails/delete', async (req, res) => {
  const what = req.body && req.body.what;
  try {
    if (what === 'trim') {
      const r = await thumbnails.trimToCap({ max: Infinity });
      return res.json({ bytes: r.bytes, count: r.removed });
    }
    if (what !== 'scrub' && what !== 'all') {
      return res.status(400).json({ error: 'what must be "scrub", "all" or "trim"' });
    }
    res.json(await thumbnails.deleteStored(what));
  } catch (err) {
    res.status(err.code === 'VAULT_LOCKED' ? 423 : 500).json({ error: err.message });
  }
});

// ── Startup ────────────────────────────────────────────────────────────────

// Temp frames used to persist forever. Wipe the dir's CONTENTS (not the dir) on
// startup and graceful shutdown so nothing derived — including the plaintext
// temp copies the secure-assets path writes and deletes — is left lying around.
function wipeTempDir() {
  const dir = config.paths.tempDir;
  // Gate on the app-owned marker: never wipe a temp dir pointed at user data.
  if (!ownedDir.guardSweep(dir, 'startup/shutdown temp wipe')) return 0;
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return 0; }
  let n = 0;
  for (const name of names) {
    if (name === ownedDir.MARKER_NAME) continue;   // keep the marker across wipes
    try { fs.rmSync(path.join(dir, name), { recursive: true, force: true }); n++; } catch {}
  }
  return n;
}

/**
 * The one graceful shutdown: Ctrl+C (SIGINT), SIGTERM, SIGHUP, and Exit Vault
 * in Settings (POST /api/exit, signal 'exit'). Ends the process.
 */
const _EXIT_CODES = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };
async function _gracefulExit(signal) {
  // An unlock still between its steps stops here and closes what it opened,
  // so it cannot finish (and open the library) while Vault is stopping.
  try { vault.abandonUnlock(); } catch {}
  // An open Stage window closes the way its own Close does: mpv is asked to
  // quit and waited for (killed if it has not gone in 2 s). It plays files
  // from this server, which is about to stop answering.
  try { await stageRouter.shutdown(); } catch {}
  // Producers first, and WAITED FOR: each owns an FFmpeg child and a temp dir
  // under tempDir, and the children have to be gone before the wipe, or one
  // still writes into the directory being cleared (or outlives the server).
  try { await require('../lib/stream/session').stopAll(); } catch {}
  // Share privately: a 7-Zip still packing is stopped and its work folder
  // (the list of original paths, staged copies, part files) deleted. Only
  // when the share service was loaded; anything it cannot delete is left
  // to the clean-up on the next unlocked start.
  try {
    const svc = require.cache[require.resolve('../lib/share/service')];
    if (svc) await svc.exports.shutdown();
  } catch {}
  // Linux: any other child still running (an ffmpeg render, a Python helper)
  // is asked to stop and given a moment. Ctrl+C in a terminal reaches them
  // anyway; a Vault started with no terminal and stopped by Exit Vault or
  // SIGTERM would otherwise leave them running. See lib/own-children.js.
  try { await require('../lib/own-children').stopOwnChildren(); } catch {}
  try { wipeTempDir(); } catch {}
  try { secureAssets.close(); } catch {}
  // The library closes here rather than with the process: nothing can write
  // after this, since process.exit below runs in the same turn.
  try { db.close(); } catch {}
  // A missing-files probe stuck on an unreachable share would hold the exit
  // for up to ~40 s (Node joins worker threads at exit). Everything above is
  // already done, so end at once in that case.
  try {
    if (require('../lib/exists-check').hasStuckWorkers()) process.kill(process.pid, 'SIGKILL');
  } catch {}
  process.exit(_EXIT_CODES[signal] ?? 0);
}

let _shutdownHooked = false;
function _installShutdownHooks() {
  if (_shutdownHooked) return;
  _shutdownHooked = true;
  process.on('SIGINT', () => _gracefulExit('SIGINT'));
  process.on('SIGTERM', () => _gracefulExit('SIGTERM'));
  // Closing the terminal Vault runs in sends SIGHUP (Linux, macOS; on Windows
  // Node raises it for a closed console window, and Windows ends the process
  // about 10 s later whatever happens). Without this the Stage close, the temp
  // wipe, the asset close and the stream stop above never ran.
  process.on('SIGHUP', () => _gracefulExit('SIGHUP'));
}

function start(args = process.argv.slice(2)) {
  // Boot-phase timing. Off by default (keeps the exe user's console clean);
  // set VAULT_BOOT_TIMING=1 to print a one-line breakdown of where startup
  // spends its wall-clock — the fast way to tell a slow readdir from a slow
  // tool-probe when someone reports a laggy launch.
  const _bootT0 = process.hrtime.bigint();
  const _bootMarks = [];
  let _bootReported = false;
  const _bootMark = (name) => {
    if (!process.env.VAULT_BOOT_TIMING) return;
    const ms = Number(process.hrtime.bigint() - _bootT0) / 1e6;
    // Marks landing after the report (async passes finishing post-listen)
    // print standalone with their absolute offset from process start.
    if (_bootReported) console.log(`[boot-timing] ${name} done @ ${ms.toFixed(0)}ms`);
    else _bootMarks.push([name, ms]);
  };
  const _bootReport = () => {
    _bootReported = true;
    if (!process.env.VAULT_BOOT_TIMING || !_bootMarks.length) return;
    let prev = 0;
    const parts = _bootMarks.map(([n, ms]) => {
      const d = ms - prev; prev = ms; return `${n} ${d.toFixed(0)}ms`;
    });
    console.log(`[boot-timing] ${parts.join('  ·  ')}  ·  total ${prev.toFixed(0)}ms`);
  };

  // Encrypted DB + no/wrong VAULT_DB_PASSWORD → boot LOCKED (the
  // viewer shows the lock screen and unlocks with the passphrase) instead
  // of crashing. Any other init failure is still fatal.
  let bootedLocked = false;
  startupTrace.mark('BOOT', 'library open start');
  try {
    db.init(config.paths.database, config.getDbPassword());
  } catch (err) {
    if (err.code === 'DB_ENCRYPTED') {
      vault.bootLocked();
      bootedLocked = true;
    } else if (err.code === 'VAULT_NO_CIPHER') {
      // Password set but no cipher module — the main DB would be plaintext.
      // Same hard refusal as the secure-assets handler below.
      console.error('');
      console.error('  ✖ Vault misconfiguration. REFUSING TO START');
      console.error('  ' + err.message);
      console.error('');
      process.exit(1);
    } else {
      throw err;
    }
  }

  _bootMark('db.init');

  // App-owned-directory adoption (audit findings A/B/C): before ANY sweep, mark
  // the managed roots the app created. A pre-existing markerless dir is adopted
  // only when empty / all-app-pattern; a dir holding unrecognized user files is
  // left unmarked and every sweep on it is skipped + warned. Runs before
  // wipeTempDir and migrateFromDisk so a legit older-version cache is adopted
  // and its sweeps proceed as before.
  ownedDir.adoptOnStartup(config.paths.tempDir, 'temp', 'temp-frames');
  try {
    ownedDir.adoptOnStartup(require('../lib/video-transcriber').TEMP_AUDIO_DIR, 'tempaudio', 'temp-audio');
  } catch { /* transcriber optional at boot */ }
  // thumbnailDir — and a REDIRECTED subtitles root (VAULT_SUBS outside
  // thumbnailDir, which the parent marker doesn't cover) — can hold the whole
  // library's artifacts on a slow/cold disk, and adoption reads EVERY directory
  // entry. Async, off the boot path: a 100k-file cold readdir never stands
  // between double-click and a reachable UI, and requests are served while it
  // runs. migrateFromDisk (both boot modes) awaits this promise so its sweep
  // still sees the marker adoption just wrote; a per-request sweep (delete
  // cleanup) that raced it would skip-and-warn, never delete.
  const slowDirsAdopted = (async () => {
    await ownedDir.adoptOnStartupAsync(config.paths.thumbnailDir, 'thumbs', 'thumbnails');
    if (secureAssets.subtitlesRedirected()) {
      await ownedDir.adoptOnStartupAsync(secureAssets.subtitlesDir(), 'subs', 'subtitles');
    }
    _bootMark('adopt-slow-dirs');
  })().catch((err) => {
    // Nothing in the pass should reject (every callee self-catches), but the
    // two .then() chains below must never become unhandled rejections.
    console.warn(`[owned-dir] startup adoption pass failed: ${err.message}`);
  });

  // Temp hygiene: clear stale/plaintext temp artifacts on every startup.
  _bootMark('adopt-temp-dirs');
  wipeTempDir();
  _installShutdownHooks();
  _bootMark('wipe-temp');

  // Plaintext derived artifacts -> encrypted store (secureAssets.migrateFromDisk).
  // The sweep deletes each plaintext file once its encrypted copy is stored, so
  // it only runs while the store is OPEN: a locked vault seals the store and
  // refuses every write. It is due after the adoption pass (whose marker gates
  // it). Locked when it comes due (booted locked, or locked before the adoption
  // pass finished)? It waits for the next unlock. Once it has run with the
  // store open it is done for this process; anything it could not store stays
  // on disk for the next start.
  let assetMigrationDone = false;
  const runAssetMigration = () => {
    if (assetMigrationDone || !secureAssets.enabled()) return;
    if (vault.isLocked() || secureAssets.sealed()) return;   // retried on 'unlocked'
    let out = null;
    try {
      out = secureAssets.migrateFromDisk();
    } catch (err) {
      console.warn(`[SecureAssets] migration skipped: ${err.message}`);
      return;                                                 // retried on the next unlock
    }
    if (out && !out.deferred) assetMigrationDone = true;
  };
  vault.onChange((e) => {
    if (e === 'unlocked' && !assetMigrationDone) slowDirsAdopted.then(runAssetMigration);
  });

  if (bootedLocked) {
    // Route mounts skipped their boot-time DB cleanup — run it on first unlock
    let staleJobsDone = false;
    vault.onChange((e) => {
      if (e !== 'unlocked' || staleJobsDone) return;
      staleJobsDone = true;
      try { require('../lib/pmv/repo').failStaleJobs(); } catch {}
      try { require('../lib/subtitles/repo').failStaleJobs(); } catch {}
      try { require('../lib/musicid/exporter').failStaleExports(); } catch {}
    });
    // The secure-assets store opens on first unlock (vault.unlock); the
    // plaintext sweep runs then (runAssetMigration's 'unlocked' listener).
    // Vault-status line (booted locked → encrypted, key not yet available).
    console.log('Vault: LOCKED (encrypted). Unlock in the viewer to open the encrypted secure_assets store');
  } else {
    // Main DB opened cleanly. Open the derived-artifact store with the same
    // password (no-op when vault mode is off). A password set WITHOUT the cipher
    // module is a HARD failure — never silently run plaintext (B2). Migration
    // failures, by contrast, are non-fatal.
    try {
      secureAssets.init(config.getDbPassword());
    } catch (err) {
      if (err.code === 'VAULT_NO_CIPHER') {
        console.error('');
        console.error('  ✖ Vault misconfiguration. REFUSING TO START');
        console.error('  ' + err.message);
        console.error('');
        process.exit(1);
      }
      throw err;
    }
    // Exactly one vault-status line stating the mode (B1).
    if (secureAssets.enabled()) {
      console.log(`Vault: ON. Derived artifacts encrypted in secure_assets.db at ${path.resolve(secureAssets.storePath())}`);
      // After the async adoption pass — the migration sweep is gated on the
      // marker that pass may have just written (and is itself a full-directory
      // walk that has no business on the boot path). If the vault has locked by
      // then, runAssetMigration waits for the next unlock.
      slowDirsAdopted.then(runAssetMigration);
    } else {
      console.log('Vault: OFF. No password set, derived artifacts stored as plain files');
    }
  }

  // One-time repair of images/gifs stored as 'video' by the add-paths flow
  // before 3.5.0 (lib/media-type-repair.js). Once per library, recorded in its
  // library_meta: a library that has had it reads nothing here. While due it
  // is asked for at a plain start and at every unlock, and runs in the quiet
  // start (lib/settle.js) in short slices; a lock stops it and the next
  // unlock asks again (lib/start-jobs.js).
  require('../lib/start-jobs').wireTypeRepair({
    settle, onChange: (cb) => vault.onChange(cb), isLocked: () => vault.isLocked(),
    getDb: () => db.get(), extensions: config.extensions,
  });

  // A running scan blocks non-forced locks and keeps the autolock clock alive.
  // Share privately registers its own, narrower autolock hold (only the
  // automatic lock waits; a manual lock never does): lib/share/service.js.
  // AI scan Off: the import queue never counts (a file finishing after the
  // switch must not hold the lock); held for playback in Auto it reports idle.
  vault.registerScanProbe(_vaultScanProbe);
  // A saved autolock value overrides the config default. Env still wins the very
  // first run (see lib/app-settings.js) — after that this file is the truth, so
  // the exe user who has no env vars still gets the timeout they chose.
  const savedAutolock = appSettings.all().autolockMinutes;
  if (typeof savedAutolock === 'number' && Number.isFinite(savedAutolock)) {
    config.security.autolockMinutes = Math.max(0, Math.min(1440, Math.trunc(savedAutolock)));
  }
  vault.startAutolock();
  // Library search: plain sort/filter indexes now, before listening (one
  // time, minutes at 2M files); the search tables then build in the
  // background, stop on lock and resume on unlock.
  if (!bootedLocked) libraryRoutes.prepareIndexes();
  libraryRoutes.startIndexing(vault);
  gamifyEnabled = resolveGamifyEnabled(args);
  {
    // Settle decay/streak once at startup so the first UI read is current —
    // deferred to first unlock when the vault booted locked (needs the DB).
    // After prepareIndexes: gamify's reads walk the sort indexes. A large
    // library's quest profile then builds in the background (gamify-library).
    // The view tallies (lib/gamify-tally.js) install once per library, as
    // soon as the sort indexes exist (polled after an unlock that creates
    // them), and are checked again after every unlock (idempotent: a
    // drift check, or a retry of an install that failed). The unlock hook is
    // registered even with gamify off: Settings can turn it on later
    // (setGamifyEnabled installs the tallies right then).
    let gamifyBooted = false;
    const bootGamify = () => {
      require('../lib/gamify-tally').installWhenIndexed(db.get());
      if (gamifyBooted) return;
      gamifyBooted = true;
      require('../lib/gamify').settleDay();
      require('../lib/quests').ensureQuests();
    };
    vault.onChange((e) => { if (e === 'unlocked' && gamifyEnabled) bootGamify(); });
    if (gamifyEnabled && !bootedLocked) bootGamify();
    // The quest board's library profile (a pass over every file) waits for the
    // library to be on screen, asked for at a start and at every unlock while
    // it is due; the Full Stats charts still start it at once (start-jobs.js).
    require('../lib/start-jobs').wireGamifyProfile({
      settle, onChange: (cb) => vault.onChange(cb), isLocked: () => vault.isLocked(), enabled: () => gamifyEnabled,
    });
  }
  // People across the library: sort faces that were found before the Faces
  // tab existed (or since the last run). Face model switch (FACE_MODELS_SPEC):
  // files in another model than the active keeper are re-read (also resumes
  // a switch a restart interrupted). Both in the quiet start (lib/settle.js)
  // once the library is on screen, at a start that is not locked and after
  // every unlock (onVaultUnlocked); they stop on lock and defer while a
  // migrate runs.
  try { if (!bootedLocked) facesService.instance().startJobs(); } catch (err) { console.warn(`[Faces] people sorting and model switch not started: ${err.message}`); }
  // Non-blocking: boot must not wait on an LM Studio that is not running. The
  // ticker only spends a request while a scan is actually going.
  aiSlots.boot({ activeProbe: () => importQueue.isActive() || _rescanning.size > 0 });
  // The idle clock for "Unload the scan model after N min idle" (only ever
  // copies Vault loaded itself; see lib/scan-model.js).
  scanModel.boot({ isBusy: () => importQueue.isActive() || _rescanning.size > 0 });
  // Folder watchers: start a few seconds after boot (or on first unlock),
  // stop on lock, catch up on unlock. A migrate holds their writes; a write
  // that marks files missing or back drops the banner's cached count.
  try {
    require('../lib/watchers').boot({
      migrateProbe: () => _migrateJob.isRunning(),
      onChange: () => _missingCount.expire(),
    });
  } catch (err) { console.warn(`[Watch] folder watchers not started: ${err.message}`); }
  _bootMark('db-open-housekeeping');

  const { host, port } = config.server;
  // Express 5 calls this on a failed listen too, with the error. Then nothing
  // here runs (no banner saying Vault is up): the 'error' handler below says
  // what went wrong.
  startupTrace.begin({ locked: bootedLocked });
  const server = app.listen(port, host, (err) => {
    if (err) return;
    startupTrace.mark('BOOT', 'listening');
    _bootMark('listen-ready');
    _bootReport();
    console.log('');
    console.log('  ┌──────────────────────────────────────────────┐');
    console.log('  │  Vault                                       │');
    console.log(`  │  http://${host}:${port}                       │`);
    console.log('  └──────────────────────────────────────────────┘');
    console.log('');
    console.log(`  Database:   ${path.resolve(config.paths.database)}`);
    console.log(`  Vault:      ${vault.isLocked() ? 'LOCKED. Unlock from the viewer (click the logo)' : vault.isEncrypted() ? `unlocked (autolock ${config.security.autolockMinutes || 'off'} min)` : 'no password set (click the logo to create one)'}`);
    console.log(`  Thumbnails: ${path.resolve(config.paths.thumbnailDir)}`);
    console.log(`  Gamify:     ${gamifyEnabled ? 'ON (all data stays local, --no-gamify to disable)' : 'off (start with --gamify to enable)'}`);
    console.log('  Local-only (127.0.0.1). Ctrl+C to stop.');
    console.log('');

    // "Install ffmpeg, then restart Vault" is what those rows' error messages
    // told the user to do — so this is the restart, and nothing was healing.
    // Off the listen path entirely (it re-probes files and may fork pip) and
    // deferred to first unlock when the vault booted locked, since it reads the
    // main DB. Failure here is never fatal.
    // A settle job (lib/settle.js): once the library is on screen, one job at
    // a time, once per run of Vault. It reads nothing unless something could
    // be healed (lib/self-heal.js, startup rule). Asked for at a plain start
    // and at every unlock until a pass has run to the end; a lock before or
    // during it leaves it for the next unlock (lib/start-jobs.js).
    require('../lib/start-jobs').wireSelfHeal({
      settle, onChange: (cb) => vault.onChange(cb), isLocked: () => vault.isLocked(),
      run: (opts) => require('../lib/self-heal').run(opts),
    });

    // Tag clean-up (lib/tag-tidy.js): finish a merge a restart or a lock cut
    // short, and tidy the spellings of a library that never had it. Only here,
    // after the server listens, and in the quiet start like the jobs above.
    require('../lib/start-jobs').wireTagTidy({
      settle, onChange: (cb) => vault.onChange(cb), isLocked: () => vault.isLocked(),
    });

    // Missing marks outside watched folders (a drive plugged back in, files
    // restored while Vault was closed): a quiet sliced re-check once the
    // library is on screen after a start or an unlock (the settle job queued
    // with the 'unlocked' listener above), and every half hour (GET
    // missing-count recomputes once its cache has aged out). Skipped while
    // locked or while a migrate runs.
    if (!bootedLocked) settle.after('missing-sweep', () => _missingCount.sweepJob());
    const sweepTimer = setInterval(() => { settle.after('missing-sweep', () => _missingCount.sweepJob()); }, 30 * 60 * 1000);
    if (sweepTimer.unref) sweepTimer.unref();

    // Say it here, once, in the window the user is already looking at — rather
    // than letting them find out one failed file at a time. Deferred off the
    // listen callback: checkTools() spawns ffprobe/fpcalc synchronously, and on
    // a fresh unsigned exe Defender can hold that first child-process spawn for
    // seconds — the UI should be reachable while that probe runs.
    setImmediate(() => {
      const tools = checkTools();
      if (!tools.ffmpeg.ok) {
        console.log('  ┌──────────────────────────────────────────────────────┐');
        console.log('  │  ⚠  ffmpeg / ffprobe not found on PATH               │');
        console.log('  └──────────────────────────────────────────────────────┘');
        if (FFMPEG_INSTALL.cmd) {
          console.log('  Scanning, thumbnails and duration all need it. Install with:');
          console.log('');
          console.log(`      ${FFMPEG_INSTALL.cmd}`);
          if (FFMPEG_INSTALL.cmdNote) console.log(`      (${FFMPEG_INSTALL.cmdNote})`);
          console.log('');
          console.log(`  …or grab a build from ${FFMPEG_INSTALL.url}`);
        } else {
          console.log('  Scanning, thumbnails and duration all need it.');
          console.log(`  Grab a build from ${FFMPEG_INSTALL.url}`);
        }
        // Only where the button exists: where no build can be fetched (macOS,
        // Linux on ARM), pointing at it would send the user hunting for nothing.
        if (tools.ffmpeg.downloadable) {
          console.log('  Easiest: the viewer that just opened has a ⬇ Download button in the');
          console.log('  banner at the top. It fetches ffmpeg next to Vault, no restart needed.');
        }
        console.log('');
      }
    });
  });
  // A second Vault, or another program on the port: say so plainly and stop,
  // rather than crash with a stack trace.
  server.on('error', (err) => {
    if (err && err.code === 'EADDRINUSE') {
      console.error('');
      console.error(`  Vault could not start: port ${port} is already in use.`);
      console.error(`  Vault may already be running. Open http://${host}:${port} in your browser.`);
      console.error('  Or close the program using that port, then start Vault again.');
      console.error('');
    } else {
      console.error(`  Vault could not start: ${err && err.message}`);
    }
    process.exit(1);
  });
}

if (require.main === module) {
  start();
}

// Tests only: swap the Save As window for a fake (null puts the real one back).
function _setSaveDialogForTest(fn) { _saveDialog = fn || _defaultSaveDialog; }

// Tests only: swap Exit Vault's shutdown for a stub (null puts the real one
// back) and forget that it was pressed.
function _setExitForTest(fn) { _exitNow = fn || _defaultExit; _exitStarted = false; }

module.exports = {
  app, start, run: start, isLockGatedPath, _setSaveDialogForTest, _setExitForTest, _stageRouter: stageRouter, _vaultScanProbe,
  // Tests only: the Ctrl+C / SIGTERM / SIGHUP handlers start() installs.
  _installShutdownHooks,
  // Tests only: fake pickers and drop resolver for Import playlist (null restores).
  _setPlaylistDialogsForTest: playlistImportRoutes._setDialogsForTest,
  _playlistPickerScripts: { playlist: PLAYLIST_PICKER_PS1, folder: FIND_FOLDER_PICKER_PS1 },
  // Tests only: fake Save As window for people pack export (null restores).
  _setPeoplePackSaveDialogForTest: peoplepackRouter._setSaveDialogForTest,
};
