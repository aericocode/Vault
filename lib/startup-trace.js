'use strict';
/**
 * Startup trace: a plain text record of what the server does in the first
 * minutes after it starts or unlocks, for finding what holds up the first
 * screen of pictures on a slow drive. Not a feature: nothing in the app
 * switches it on and nothing shows it.
 *
 * On only when the environment variable VAULT_STARTUP_TRACE holds an absolute
 * path to a file (not a folder) that can be opened for writing when Vault
 * starts (read once, here). Otherwise every export below is a no-op and
 * nothing is wrapped. On, it appends lines to that file (each written at
 * once, so a hang still leaves the lines so far), stops by itself five
 * minutes after the first unlock (after the start for a library without a
 * password) with a summary, and never writes more than about 5 MB.
 *
 * It can never break Vault: every hook runs its own work inside a guard, and
 * any error in it (a full disk, the file locked or gone, a bug here) switches
 * the trace off quietly for the rest of the run. Wrapped calls (SQL, the
 * picture store, responses) always return or throw exactly what the real
 * call does.
 *
 * A line: ms since the process started, ms since the last unlock finished
 * (u+…, "-" before one), a kind, then the details. For example
 *   12873.4 u+412.0 REQ GET /api/media/rows 200 38.2ms wait 0.4ms 18034B
 * Each request pattern gets its own line for its first few requests; after
 * that only slow ones do, and the rest are counted in the per-second line.
 *
 * Privacy (the library is private): it never writes file names, folder
 * paths, titles, tags, search text, names, notes, passwords or keys. Request
 * paths are the route patterns from the code (Express's matched route, like
 * /thumb/:id); a request no route matched keeps only its first segment when
 * that is one of a few fixed words and :x for the rest, and the app's static
 * folders write their mount plus :file (the asset name only for a served
 * file whose name looks like an app asset). No query strings, no bodies. SQL
 * is the statement text as the code prepared it (values are bound, not in
 * it), with comments dropped, every quoted literal, long number and unquoted
 * value after = / IN / LIKE / MATCH / GLOB replaced by ?, cut at 300
 * characters; anything mentioning a key or a cipher setting, and ATTACH,
 * VACUUM INTO and backups (they hold file paths), are never written.
 *
 * Disk reads: on Windows one helper process (PowerShell) started once reads
 * this process's IO counters (Win32_Process ReadTransferCount and friends,
 * the same numbers as GetProcessIoCounters) every second; process.
 * resourceUsage() does not have them on Windows. On Linux /proc/self/io.
 */

const path = require('path');
const fs = require('fs');
const FILE = process.env.VAULT_STARTUP_TRACE || '';

const noop = () => {};
const OFF = {
  on: false,
  begin: noop, mark: noop, middleware: null, sqlite: noop, wrapSecure: noop,
  unlockStep: noop, vaultEvent: noop, settle: noop, walk: noop, finish: noop,
  sanitizeSql: (s) => s, routeOf: () => '',
};

/** An absolute path that is not a folder (whether it can be opened is checked in create). */
function usable(file) {
  if (!file || !path.isAbsolute(file)) return false;
  try { if (fs.statSync(file).isDirectory()) return false; } catch (e) { if (!e || e.code !== 'ENOENT') return false; }
  return true;
}

module.exports = usable(FILE) ? create(FILE) : OFF;

/* ── SQL text (no state; also exported for the privacy test) ───────────── */

// Comments and every quoted thing, in one left to right pass so a quote in a
// comment or a comment marker in a literal cannot shift the rest.
const SQL_QUOTED = /--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:[^']|'')*'?|"(?:[^"]|"")*"?|`[^`]*`?|\[[^\]]*\]?/g;
const SQL_KEEP_WORDS = new Set(['NULL', 'NOT', 'CASE', 'SELECT', 'WITH', 'TRUE', 'FALSE', 'EXISTS', 'CURRENT_TIMESTAMP',
  'CURRENT_DATE', 'CURRENT_TIME', 'DEFAULT', 'ALL', 'ANY', 'DISTINCT']);

function keepSqlToken(tok, after) {
  if (/^\?\d*$/.test(tok) || /^[@:$][A-Za-z_]\w*$/.test(tok)) return true;            // bound parameters
  if (/^-?\d{1,12}(\.\d{1,6})?$/.test(tok)) return true;                               // a short number
  if (/^[A-Za-z_]\w*(\.[A-Za-z_]\w*)+$/.test(tok)) return true;                        // t.col
  if (/^[A-Za-z_]\w*$/.test(tok) && /^\s*\(/.test(after)) return true;                  // a function call
  return SQL_KEEP_WORDS.has(tok.toUpperCase());
}

function sanitizeSql(src) {
  let s = String(src == null ? '' : src);
  // Keys and cipher settings, anywhere (also after a ';' in exec text). Any
  // PRAGMA mentioning key or cipher at all; elsewhere the word key (ATTACH ...
  // KEY, a column called key) or any rekey / hexkey / cipher. PRIMARY KEY /
  // FOREIGN KEY are table shapes, and a column like name_key is a name.
  if (/\bpragma\b/i.test(s) && /key|cipher/i.test(s)) return 'PRAGMA (key)';
  if (/\b(?:re|hex|hexre)?key\b|rekey|hexkey|cipher/i.test(s.replace(/\b(?:primary|foreign)\s+key\b/gi, ' '))) return 'SQL (redacted)';
  // Statements that carry file paths.
  if (/\battach\b|\bvacuum\b[\s\S]*\binto\b|\bbackup\b/i.test(s)) return 'SQL (redacted)';
  s = s.replace(SQL_QUOTED, (m) => (m.startsWith('--') || m.startsWith('/*') ? ' ' : '?'));
  s = s.replace(/\s+/g, ' ').trim();
  s = s.replace(/(?:0x[0-9a-f]{11,}|\d{13,})/gi, '?');
  s = s.replace(/\bIN\s*\(([^()]*)\)/gi, (m, list) => {
    if (/^\s*(select|with)\b/i.test(list)) return m;
    return 'IN (' + list.split(',').map(x => (keepSqlToken(x.trim(), '') ? x.trim() : '?')).join(', ') + ')';
  });
  s = s.replace(/([<>!=]?=|\bLIKE\b|\bMATCH\b|\bGLOB\b)(\s*)([^\s,();]+)/gi, (m, op, sp, tok, off, all) =>
    (keepSqlToken(tok, all.slice(off + m.length)) ? m : op + sp + '?'));
  return s.length > 300 ? s.slice(0, 300) + '…' : s;
}

/* ── Request paths (no state; also exported for the privacy test) ──────── */

const STATIC_DIRS = new Set(['css', 'player-lib', 'images']);   // express.static mounts in server/index.js
// First segments of the app's own address space; a request no route matched
// keeps its first segment only when it is one of these.
const TOP_WORDS = new Set(['api', 'thumb', 'scrub', 'frame', 'stream', 'media', 'css', 'player-lib', 'images']);
// Router mount paths (all literal in server/): baseUrl segments outside this
// set are written as :x.
const MOUNT_WORDS = new Set(['api', 'library', 'share', 'peoplepacks', 'gamify', 'music', 'cove', 'games', 'pmv', 'watch']);
const ASSET_SEG = /^[A-Za-z0-9._-]{1,80}$/;
const ASSET_FILE = /\.(css|js|png|svg|ico|woff2|html)$/i;

function routeFromParts(baseUrl, routePath) {
  const base = String(baseUrl || '').split('/').map((seg, i) => (i === 0 || MOUNT_WORDS.has(seg) ? seg : ':x')).join('/');
  return base + (typeof routePath === 'string' ? routePath : '(pattern)');
}

/** The path to write for a request no route matched: never its query, never a name. */
function unmatchedRoute(req, status) {
  const raw = String(req.originalUrl || req.url || '').split(/[?#]/)[0];
  const segs = raw.split('/').slice(1);
  if (segs.length === 0 || (segs.length === 1 && segs[0] === '')) return '/';
  const top = segs[0];
  if (STATIC_DIRS.has(top)) {
    const rest = segs.slice(1);
    const served = (status >= 200 && status < 300) || status === 304;
    const ok = served && rest.length >= 1 && rest.length <= 3
      && rest.every(x => ASSET_SEG.test(x) && !/^\.+$/.test(x)) && ASSET_FILE.test(rest[rest.length - 1]);
    return '/' + top + '/' + (ok ? rest.join('/') : ':file');
  }
  return '/' + segs.map((x, i) => (i === 0 && TOP_WORDS.has(x) ? x : ':x')).join('/');
}

/* ── The trace ────────────────────────────────────────────────────────── */

function create(file, opts = {}) {
  const { performance } = require('perf_hooks');
  const { AsyncLocalStorage } = require('async_hooks');

  const MAX_BYTES = opts.maxBytes || 5 * 1024 * 1024;   // opts: tests only (_create)
  const SUMMARY_MAX = 64 * 1024;  // the summary may go past the cap by at most this
  const RUN_MS = 5 * 60 * 1000;
  const BULK_SINGLE = 400;        // /thumb, /scrub, static: one line each for the first 400
  const THUMB_SINGLE = 100;       // thumb detail (time in the picture store) for the first 100
  const REPEAT_SINGLE = 20;       // any other request pattern: one line each for its first 20
  const SLOW_REQ_MS = 250;        // ... and after that only when it took this long
  let SLOW_SQL_MS = 50;
  const STALL_TICK = 50;
  const STALL_MS = 100;
  const MARK = Symbol('startup-trace');

  const now = () => performance.now();
  const als = new AsyncLocalStorage();
  let fd = null;
  try { fd = fs.openSync(file, 'a'); } catch { return OFF; }
  let writeRaw = (s) => fs.writeSync(fd, s);

  let active = true;
  let bytes = 0;
  let stallTimer = null, secTimer = null, stopTimer = null, ioChild = null;
  let unlockAt = null;          // performance.now() of the last finished unlock
  let firstOpenAt = null;
  let firstUnlockAt = null;
  let currentJob = null;
  const inflight = new Set();
  let bulkSeen = 0;
  let thumbSeen = 0;
  let thumbsOk = 0;
  const milestones = {};        // name -> { t, io }
  const reqAgg = new Map();     // 'GET /x' -> { n, ms, max }
  const sqlAgg = new Map();     // text -> { db, n, ms, max }
  const stalls = [];
  const recentReq = [];         // finished requests, for naming what a stall was
  const recentSql = [];
  const remember = (ring, x) => { ring.push(x); if (ring.length > 60) ring.shift(); };
  let sec = freshSec();
  let io = null;                // latest { t, readBytes, readOps, writeBytes }
  let ioFirst = null;
  const ioHistory = [];         // [{ t, readBytes, readOps }]

  /** Off for good, without writing anything (also after an error here). */
  function stop() {
    active = false;
    try { clearInterval(stallTimer); clearInterval(secTimer); clearTimeout(stopTimer); } catch {}
    try { if (ioChild) ioChild.kill(); } catch {}
    ioChild = null;
    if (fd != null) { try { fs.closeSync(fd); } catch {} fd = null; }
  }
  /** Run trace work; any error in it switches the trace off quietly. */
  function safe(fn) { try { fn(); } catch { stop(); } }
  /** An export: a no-op when off, never throws. */
  const guard = (fn) => function (...a) { if (!active) return undefined; try { return fn.apply(this, a); } catch { stop(); return undefined; } };

  const f1 = (x) => (Math.round(x * 10) / 10).toFixed(1);
  function line(kind, text) {
    const t = now();
    const u = unlockAt == null ? '-' : 'u+' + f1(t - unlockAt);
    return `${f1(t)} ${u} ${kind} ${text}\n`;
  }
  /** Write a line with no cap check; false (and off) when the write fails. */
  function emit(s) {
    try { writeRaw(s); return true; } catch { stop(); return false; }
  }
  function write(kind, text) {
    if (!active) return;
    const s = line(kind, text);
    const n = Buffer.byteLength(s);
    if (bytes + n > MAX_BYTES) { finish('size cap', true); return; }
    if (emit(s)) bytes += n;
  }

  function freshSec() {
    return { sql: {}, sqlN: 0, req: 0, rep: { n: 0, ms: 0, max: 0 }, bulk: { n: 0, ms: 0, max: 0, sec: 0 }, thumbs: { n: 0, ms: 0, max: 0, sec: 0 } };
  }

  function routeOf(req, ctx, status) {
    if (ctx && ctx.route) return ctx.route;
    return unmatchedRoute(req, status);
  }

  /* ── Requests ─────────────────────────────────────────────────────────── */

  function isBulk(route) {
    return route.startsWith('/thumb') || route.startsWith('/scrub') || route.startsWith('/frame')
      || STATIC_DIRS.has(route.split('/')[1]);
  }

  const sizeOf = (chunk, enc) => (!chunk || typeof chunk === 'function' ? 0
    : typeof chunk === 'string' ? Buffer.byteLength(chunk, typeof enc === 'string' && Buffer.isEncoding(enc) ? enc : undefined)
      : chunk.length || 0);

  function track(req, res) {
    const ctx = { start: now(), handlerAt: null, route: null, sent: 0, secMs: 0, secN: 0 };
    // The router sets req.route when a route matches, just before its
    // handler runs: the moment and the pattern, with the mount path as it is
    // at that point.
    let routeObj;
    try {
      Object.defineProperty(req, 'route', {
        configurable: true, enumerable: true,
        get() { return routeObj; },
        set(v) {
          routeObj = v;
          if (active && v && ctx.handlerAt == null) safe(() => { ctx.handlerAt = now(); ctx.route = routeFromParts(req.baseUrl, v.path); });
        },
      });
    } catch { /* no wait time then */ }
    const w = res.write, e = res.end;
    res.write = function (chunk, enc) { if (active) safe(() => { ctx.sent += sizeOf(chunk, enc); }); return w.apply(this, arguments); };
    res.end = function (chunk, enc) { if (active) safe(() => { ctx.sent += sizeOf(chunk, enc); }); return e.apply(this, arguments); };
    inflight.add(ctx);
    let done = false;
    const fin = (how) => {
      if (done) return;
      done = true;
      inflight.delete(ctx);
      if (!active) return;
      const ms = now() - ctx.start;
      const route = routeOf(req, ctx, res.statusCode);
      if (ms > 20) remember(recentReq, { label: req.method + ' ' + route, start: ctx.handlerAt != null ? ctx.handlerAt : ctx.start, end: now(), ms });
      const key = `${req.method} ${route}`;
      const a = reqAgg.get(key) || { n: 0, ms: 0, max: 0 };
      a.n++; a.ms += ms; a.max = Math.max(a.max, ms);
      if (reqAgg.size < 3000 || reqAgg.has(key)) reqAgg.set(key, a);
      sec.req++;
      const isThumb = route.startsWith('/thumb');
      if (isThumb && res.statusCode === 200) {
        thumbsOk++;
        if (thumbsOk === 1) milestone('first thumbnail');
        if (thumbsOk === 31) milestone('31st thumbnail');
      }
      if (route === '/api/media/rows' && !milestones['first rows']) milestone('first rows');
      const wait = ctx.handlerAt == null ? '' : ` wait ${f1(ctx.handlerAt - ctx.start)}ms`;
      const status = how === 'close' ? `${res.statusCode} closed` : String(res.statusCode);
      const secTxt = ctx.secN ? ` store ${f1(ctx.secMs)}ms` : '';
      if (isBulk(route)) {
        const b = isThumb ? sec.thumbs : sec.bulk;
        b.n++; b.ms += ms; b.max = Math.max(b.max, ms); b.sec += ctx.secMs;
        if (isThumb) {
          if (thumbSeen++ < THUMB_SINGLE) write('REQ', `${req.method} ${route} ${status} ${f1(ms)}ms${wait} ${ctx.sent}B${secTxt}`);
          return;
        }
        if (bulkSeen++ < BULK_SINGLE) write('REQ', `${req.method} ${route} ${status} ${f1(ms)}ms${wait} ${ctx.sent}B`);
        return;
      }
      // Polls and stream segments repeat many times a second: after the
      // first few of a pattern, only slow ones get a line of their own.
      if (a.n > REPEAT_SINGLE && ms < SLOW_REQ_MS) {
        sec.rep.n++; sec.rep.ms += ms; sec.rep.max = Math.max(sec.rep.max, ms);
        return;
      }
      write('REQ', `${req.method} ${route} ${status} ${f1(ms)}ms${wait} ${ctx.sent}B${secTxt}`);
    };
    res.once('finish', () => safe(() => fin('finish')));
    res.once('close', () => safe(() => fin('close')));
    return ctx;
  }

  function middleware(req, res, next) {
    if (!active) return next();
    let ctx = null;
    try { ctx = track(req, res); } catch { stop(); ctx = null; }
    if (!ctx) return next();
    return als.run(ctx, next);
  }

  /** Time spent in the encrypted picture store, per request. */
  function wrapSecure(mod) {
    if (!mod || typeof mod.get !== 'function' || mod.get[MARK]) return;
    const orig = mod.get;
    const wrapped = function (...args) {
      if (!active) return orig.apply(this, args);
      const t = now();
      try { return orig.apply(this, args); } finally {
        if (active) safe(() => { const ctx = als.getStore(); if (ctx) { ctx.secMs += now() - t; ctx.secN++; } });
      }
    };
    wrapped[MARK] = true;
    mod.get = wrapped;
  }

  /* ── SQL ──────────────────────────────────────────────────────────────── */

  let mainBase = null;
  function dbLabel(db) {
    const name = db && db.name ? String(db.name) : '';
    if (!name || name === ':memory:') return 'mem';
    const base = path.basename(name).toLowerCase();
    if (base.includes('secure_assets')) return 'assets';
    if (mainBase == null) {
      try { mainBase = path.basename(require('../config').paths.database).toLowerCase(); } catch { mainBase = ''; }
    }
    return base === mainBase ? 'main' : 'other';
  }

  const sqlText = new Map();      // statement source -> its sanitized text
  function noteSql(label, src, ms, rows) {
    sec.sql[label] = (sec.sql[label] || 0) + ms;
    sec.sqlN++;
    let text = sqlText.get(src);
    if (text === undefined) { text = sanitizeSql(src); if (sqlText.size < 5000) sqlText.set(src, text); }
    if (ms > 20) { const e = now(); remember(recentSql, { label: 'SQL ' + label, start: e - ms, end: e, ms, text }); }
    const k = label + ' ' + text;
    const a = sqlAgg.get(k) || { n: 0, ms: 0, max: 0 };
    a.n++; a.ms += ms; a.max = Math.max(a.max, ms);
    if (sqlAgg.size < 3000 || sqlAgg.has(k)) sqlAgg.set(k, a);
    if (ms > SLOW_SQL_MS) write('SQL', `${label} ${f1(ms)}ms${rows == null ? '' : ' rows ' + rows} "${text}"`);
  }

  /** Count an iterator's time and rows without changing it: the same object
   *  comes back, with its own next/return calling the real ones. */
  function instrumentIterator(it, stmt, spent0) {
    const n = it && it.next, r = it && it.return;
    if (typeof n !== 'function') return;
    let spent = spent0, rows = 0, ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      if (active) noteSql(dbLabel(stmt.database), stmt.source, spent, rows);
    };
    if (typeof r === 'function') {
      it.return = function () { try { return r.apply(this, arguments); } finally { if (!ended) safe(end); } };
    }
    it.next = function () {
      const t1 = now();
      let res;
      try { res = n.apply(this, arguments); return res; } finally {
        if (!ended) safe(() => { spent += now() - t1; if (res && res.done) end(); else if (res) rows++; });
      }
    };
  }

  function sqlite(Database) {
    if (!Database || Database[MARK]) return;
    Database[MARK] = true;
    let Stmt;
    try {
      const tmp = new Database(':memory:');
      Stmt = Object.getPrototypeOf(tmp.prepare('SELECT 1'));
      tmp.close();
    } catch { return; }
    const wrapStmt = (name, rowsOf) => {
      const orig = Stmt[name];
      if (typeof orig !== 'function') return;
      Stmt[name] = function (...args) {
        if (!active) return orig.apply(this, args);
        const t = now();
        let out;
        try { out = orig.apply(this, args); return out; } finally {
          if (active) safe(() => noteSql(dbLabel(this.database), this.source, now() - t, rowsOf(out)));
        }
      };
    };
    wrapStmt('run', () => null);
    wrapStmt('get', (r) => (r === undefined ? 0 : 1));
    wrapStmt('all', (r) => (Array.isArray(r) ? r.length : null));
    const origIter = Stmt.iterate;
    if (typeof origIter === 'function') {
      Stmt.iterate = function (...args) {
        if (!active) return origIter.apply(this, args);
        const t = now();
        const it = origIter.apply(this, args);
        if (active) safe(() => instrumentIterator(it, this, now() - t));
        return it;
      };
    }
    const P = Database.prototype;
    for (const name of ['exec', 'pragma']) {
      const orig = P[name];
      if (typeof orig !== 'function') continue;
      P[name] = function (...args) {
        if (!active) return orig.apply(this, args);
        const t = now();
        try { return orig.apply(this, args); } finally {
          if (active) safe(() => noteSql(dbLabel(this), name === 'pragma' ? 'PRAGMA ' + String(args[0]) : String(args[0]), now() - t, null));
        }
      };
    }
  }

  /* ── Disk reads (see the top) ─────────────────────────────────────────── */

  function startIo() {
    const take = (readBytes, readOps, writeBytes) => {
      const s = { t: now(), readBytes, readOps, writeBytes };
      if (!ioFirst) ioFirst = s;
      io = s;
      ioHistory.push({ t: s.t, readBytes, readOps });
      if (ioHistory.length > 2000) ioHistory.splice(0, ioHistory.length - 2000);
    };
    if (process.platform === 'linux') {
      return () => {
        try {
          const txt = fs.readFileSync('/proc/self/io', 'utf8');
          const g = (k) => Number((txt.match(new RegExp('^' + k + ':\\s*(\\d+)', 'm')) || [])[1] || 0);
          take(g('rchar'), g('syscr'), g('wchar'));
        } catch {}
      };
    }
    if (process.platform === 'win32') {
      try {
        const { spawn } = require('child_process');
        const script = [
          'Add-Type -TypeDefinition @"',
          'using System; using System.Runtime.InteropServices;',
          'public static class VaultIo {',
          '  [StructLayout(LayoutKind.Sequential)] public struct C { public ulong RO, WO, OO, RB, WB, OB; }',
          '  [DllImport("kernel32.dll")] public static extern bool GetProcessIoCounters(IntPtr h, out C c);',
          '  [DllImport("kernel32.dll")] public static extern IntPtr OpenProcess(uint a, bool i, int p);',
          '  [DllImport("kernel32.dll")] public static extern uint WaitForSingleObject(IntPtr h, uint ms);',
          '}',
          '"@',
          // PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE: it ends when Vault ends, however it ends.
          `$h = [VaultIo]::OpenProcess(0x101000, $false, ${process.pid})`,
          '$c = New-Object VaultIo+C',
          'while ([VaultIo]::GetProcessIoCounters($h, [ref]$c)) { [Console]::Out.WriteLine("$($c.RB) $($c.RO) $($c.WB)"); [Console]::Out.Flush(); if ([VaultIo]::WaitForSingleObject($h, 250) -ne 0x102) { break } }',
        ].join('\n');
        const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
        ioChild = child;
        let buf = '';
        child.on('error', () => { if (ioChild === child) ioChild = null; });
        child.stdout.on('error', noop);
        child.stdout.on('data', (d) => {
          if (!active) return;
          safe(() => {
            buf += d.toString();
            if (buf.length > 65536) buf = '';
            let i;
            while ((i = buf.indexOf('\n')) >= 0) {
              const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
              const [a, b, c] = l.split(' ').map(Number);
              if (Number.isFinite(a) && Number.isFinite(b) && Number.isFinite(c)) take(a, b, c);
            }
          });
        });
        child.unref();
        if (child.stdout.unref) child.stdout.unref();
        process.once('exit', () => { try { child.kill(); } catch {} });
      } catch { ioChild = null; }
    }
    return noop;
  }

  function ioAt(t) {
    let best = null;
    for (const s of ioHistory) { best = s; if (s.t >= t) break; }
    return best;
  }
  const mb = (b) => (b / 1e6).toFixed(1) + 'MB';

  function milestone(name) {
    milestones[name] = { t: now(), io };
    write('MILESTONE', name + (io && ioFirst ? ` (read so far ${mb(io.readBytes - ioFirst.readBytes)}, ${io.readOps - ioFirst.readOps} ops)` : ''));
  }

  /* ── Events ───────────────────────────────────────────────────────────── */

  function armStop() {
    if (stopTimer) return;
    firstOpenAt = now();
    stopTimer = setTimeout(() => safe(() => finish('5 minutes')), RUN_MS);
    stopTimer.unref();
  }

  function begin({ locked } = {}) {
    write('BOOT', `library ${locked ? 'locked' : 'open'}`);
    if (!locked) armStop();
  }

  function mark(kind, text) { write(kind, text); }

  let stepAt = null, stepNo = null;
  function unlockStep(p) {
    const t = now();
    if (stepNo != null && stepAt != null) write('UNLOCK', `step ${stepNo} done ${f1(t - stepAt)}ms`);
    if (p && p.state === 'running') { stepNo = p.step; stepAt = t; write('UNLOCK', `step ${p.step} start`); }
    else { stepNo = null; stepAt = null; if (p) write('UNLOCK', p.state + (p.step != null ? ' at step ' + p.step : '')); }
  }

  function vaultEvent(e) {
    if (e === 'unlocked') {
      unlockAt = now();
      if (firstUnlockAt == null) firstUnlockAt = unlockAt;
      write('VAULT', 'unlocked'); armStop();
      if (!milestones.unlocked) milestone('unlocked');
    }
    else write('VAULT', e);
  }

  const num = (v) => (typeof v === 'number' ? (Number.isInteger(v) ? String(v) : f1(v)) : v);
  function settle(event, fields = {}) {
    if (event === 'start') currentJob = fields.name;
    if (event === 'end' && currentJob === fields.name) currentJob = null;
    const parts = Object.entries(fields).map(([k, v]) => `${k} ${num(v)}`);
    write('SETTLE', `${event}${parts.length ? ' ' + parts.join(' ') : ''}`);
    if (event === 'page' && !milestones['first page (settle)']) milestone('first page (settle)');
  }

  function walk(event, fields = {}) {
    const parts = Object.entries(fields).map(([k, v]) => `${k} ${num(v)}`);
    write('WALK', `${event} ${parts.join(' ')}`);
  }

  function summaryLines(why) {
    const lines = [];
    const top = (m, n) => [...m.entries()].sort((a, b) => b[1].ms - a[1].ms).slice(0, n);
    lines.push(`SUMMARY ${why}`);
    lines.push('SUMMARY top requests by total time (count, total, max):');
    for (const [k, a] of top(reqAgg, 15)) lines.push(`SUMMARY   ${a.n} ${Math.round(a.ms)}ms max ${Math.round(a.max)}ms ${k}`);
    lines.push('SUMMARY top SQL by total time (count, total, max):');
    for (const [k, a] of top(sqlAgg, 15)) lines.push(`SUMMARY   ${a.n} ${Math.round(a.ms)}ms max ${Math.round(a.max)}ms ${k}`);
    if (ioFirst && io) {
      const at = (t) => { const s = ioAt(t); return s ? `${mb(s.readBytes - ioFirst.readBytes)} ${s.readOps - ioFirst.readOps} ops` : 'n/a'; };
      const base = firstUnlockAt != null ? firstUnlockAt : firstOpenAt;
      for (const name of ['first rows', 'first page (settle)', 'first thumbnail', '31st thumbnail']) {
        if (milestones[name]) lines.push(`SUMMARY read before ${name} (at ${f1(milestones[name].t)}, first sample after it): ${at(milestones[name].t)}`);
      }
      if (base != null) lines.push(`SUMMARY read in the first 60 s after ${firstUnlockAt != null ? 'the first unlock' : 'the start'}: ${at(base + 60000)}`);
      lines.push(`SUMMARY read in total: ${mb(io.readBytes - ioFirst.readBytes)} ${io.readOps - ioFirst.readOps} ops`);
    } else lines.push('SUMMARY disk reads: not available');
    lines.push('SUMMARY longest stalls:');
    for (const s of stalls.slice().sort((a, b) => b.ms - a.ms).slice(0, 10)) lines.push(`SUMMARY   ${f1(s.ms)}ms at ${f1(s.t)} job ${s.job || '-'} request ${s.req || '-'}`);
    return lines;
  }

  /** Once only: every hook is a no-op from its first line on, so nothing it
   *  writes can come back here. The summary bypasses the cap, within its own. */
  function finish(why = 'stopped', capped = false) {
    if (!active) return;
    active = false;
    try {
      if (capped) emit(line('TRACE', 'size cap reached, stopping'));
      let room = SUMMARY_MAX;
      for (const l of summaryLines(why)) {
        const s = line('', l);
        room -= Buffer.byteLength(s);
        if (room < 0 || fd == null || !emit(s)) break;
      }
    } catch {}
    stop();
  }

  /* ── Timers: stalls and the per-second line ───────────────────────────── */

  let lastTick = now();
  stallTimer = setInterval(() => safe(() => {
    const t = now();
    const gap = t - lastTick - STALL_TICK;
    lastTick = t;
    if (gap > STALL_MS) {
      // What ran in the stall: requests still open, and requests and SQL that
      // ended inside it (a handler that blocked has finished by now).
      const from = t - gap - STALL_TICK;
      const overlap = (x) => x.end >= from && x.start <= t;
      const names = [];
      for (const c of inflight) if (c.handlerAt != null) names.push(`${c.route || '?'} open ${f1(t - c.start)}ms`);
      for (const x of recentReq.filter(overlap).sort((a, b) => b.ms - a.ms).slice(0, 3)) names.push(`${x.label} ${f1(x.ms)}ms`);
      const sqls = recentSql.filter(overlap).sort((a, b) => b.ms - a.ms).slice(0, 2).map(x => `${x.label} ${f1(x.ms)}ms "${x.text.slice(0, 80)}"`);
      stalls.push({ t, ms: gap, job: currentJob, req: names[0] || null });
      if (stalls.length > 5000) stalls.splice(0, 1000);
      write('STALL', `${f1(gap)}ms job ${currentJob || '-'}; requests ${names.length ? names.slice(0, 4).join(', ') : '-'}; sql ${sqls.length ? sqls.join(', ') : '-'}`);
    }
  }), STALL_TICK);
  stallTimer.unref();

  const pollIo = startIo();
  let lastIo = null;
  secTimer = setInterval(() => safe(() => {
    pollIo();
    const s = sec; sec = freshSec();
    const sqlTxt = Object.entries(s.sql).map(([k, v]) => `${k}:${Math.round(v)}ms`).join(',') || '0';
    let ioTxt = 'io n/a';
    if (io) {
      const p = lastIo || ioFirst || io;
      ioTxt = `read ${mb(io.readBytes - p.readBytes)} ${io.readOps - p.readOps} ops, write ${mb(io.writeBytes - p.writeBytes)}`;
      lastIo = io;
    }
    const th = s.thumbs.n ? ` thumbs ${s.thumbs.n} ${Math.round(s.thumbs.ms)}ms max ${Math.round(s.thumbs.max)}ms store ${Math.round(s.thumbs.sec)}ms` : '';
    const bk = s.bulk.n ? ` static ${s.bulk.n} ${Math.round(s.bulk.ms)}ms max ${Math.round(s.bulk.max)}ms` : '';
    const rp = s.rep.n ? ` repeats ${s.rep.n} ${Math.round(s.rep.ms)}ms max ${Math.round(s.rep.max)}ms` : '';
    const rss = Math.round(process.memoryUsage.rss() / 1e6);
    write('SEC', `${ioTxt}; rss ${rss}MB; sql ${sqlTxt} (${s.sqlN} calls); requests ${s.req}${th}${bk}${rp}${currentJob ? '; job ' + currentJob : ''}`);
  }), 1000);
  secTimer.unref();

  process.once('exit', () => safe(() => finish('Vault closed')));
  write('START', `pid ${process.pid} node ${process.version} ${process.platform}; process up ${f1(process.uptime() * 1000)}ms; io ${process.platform === 'win32' ? 'GetProcessIoCounters every 250 ms (one PowerShell helper)' : process.platform === 'linux' ? '/proc/self/io' : 'n/a'}`);

  return {
    on: true,
    begin: guard(begin), mark: guard(mark), middleware,
    sqlite: guard(sqlite), wrapSecure: guard(wrapSecure),
    unlockStep: guard(unlockStep), vaultEvent: guard(vaultEvent), settle: guard(settle), walk: guard(walk),
    finish: guard((why) => finish(why)),
    sanitizeSql, routeOf: (req, status) => routeOf(req, null, status),
    // Tests only (test/startup-trace.test.js); nothing a user can set.
    _setSlowSqlMs: (ms) => { SLOW_SQL_MS = ms; },
    _setWriter: (fn) => { writeRaw = fn; },
    _active: () => active,
    _create: (f, o) => create(f, o),
  };
}
