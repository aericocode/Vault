'use strict';
/**
 * Startup trace: a plain text record of what the server does in the first
 * minutes after it starts or unlocks, for finding what holds up the first
 * screen of pictures on a slow drive. Not a feature: nothing in the app
 * switches it on and nothing shows it.
 *
 * On only when the environment variable VAULT_STARTUP_TRACE holds an absolute
 * file path when Vault starts (read once, here). Unset, every export below is
 * a no-op and nothing is wrapped. On, it appends lines to that file (each
 * written at once, so a hang still leaves the lines so far), stops by itself
 * five minutes after the first unlock (after the start for a library without
 * a password) with a summary, and never writes more than about 5 MB.
 *
 * A line: ms since the process started, ms since the last unlock finished
 * (u+…, "-" before one), a kind, then the details. For example
 *   12873.4 u+412.0 REQ GET /api/media/rows 200 38.2ms wait 0.4ms 18034B
 *
 * Privacy (the library is private): it never writes file names, folder
 * paths, titles, tags, search text, names, notes, passwords or keys. Request
 * paths are the route patterns from the code (/thumb/:id), or for anything
 * else the app's own static files, with every other segment written as :x
 * (numbers stay). No query strings, no bodies. SQL is the statement text as
 * the code prepared it (values are bound, not in it), with every quoted
 * literal replaced by ?, cut at 300 characters; key pragmas are never
 * written.
 *
 * Disk reads: on Windows one helper process (PowerShell) started once reads
 * this process's IO counters (Win32_Process ReadTransferCount and friends,
 * the same numbers as GetProcessIoCounters) every second; process.
 * resourceUsage() does not have them on Windows. On Linux /proc/self/io.
 */

const FILE = process.env.VAULT_STARTUP_TRACE || '';
const path = require('path');
const ON = !!FILE && path.isAbsolute(FILE);

const noop = () => {};
const OFF = {
  on: false,
  begin: noop, mark: noop, middleware: null, sqlite: noop, wrapSecure: noop,
  unlockStep: noop, vaultEvent: noop, settle: noop, walk: noop, finish: noop,
  sanitizeSql: (s) => s, routeOf: () => '',
};

if (!ON) {
  module.exports = OFF;
} else {
  module.exports = create();
}

function create() {
  const fs = require('fs');
  const { performance } = require('perf_hooks');
  const { AsyncLocalStorage } = require('async_hooks');

  const MAX_BYTES = 5 * 1024 * 1024;
  const RUN_MS = 5 * 60 * 1000;
  const BULK_SINGLE = 400;        // /thumb, /scrub, static: one line each for the first 400
  const THUMB_SINGLE = 100;       // thumb detail (time in the picture store) for the first 100
  let SLOW_SQL_MS = 50;
  const STALL_TICK = 50;
  const STALL_MS = 100;
  const STATIC_DIRS = new Set(['css', 'player-lib', 'images', 'vendor', 'fonts']);

  const now = () => performance.now();
  const als = new AsyncLocalStorage();
  let fd = null;
  try { fd = fs.openSync(FILE, 'a'); } catch { return OFF; }

  let active = true;
  let bytes = 0;
  let unlockAt = null;          // performance.now() of the last finished unlock
  let firstOpenAt = null;
  let firstUnlockAt = null;
  let stopTimer = null;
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
  let ioChild = null;

  const f1 = (x) => (Math.round(x * 10) / 10).toFixed(1);
  function write(kind, text) {
    if (!active) return;
    const t = now();
    const u = unlockAt == null ? '-' : 'u+' + f1(t - unlockAt);
    const s = `${f1(t)} ${u} ${kind} ${text}\n`;
    try { fs.writeSync(fd, s); } catch { return; }
    bytes += Buffer.byteLength(s);
    if (bytes > MAX_BYTES) { try { fs.writeSync(fd, `${f1(t)} ${u} TRACE size cap reached, stopping\n`); } catch {} finish('size cap'); }
  }

  function freshSec() {
    return { sql: {}, sqlN: 0, req: 0, bulk: { n: 0, ms: 0, max: 0, sec: 0 }, thumbs: { n: 0, ms: 0, max: 0, sec: 0 } };
  }

  /* ── Sanitizers (also exported for the privacy test) ──────────────────── */

  function sanitizeSql(src) {
    let s = String(src || '');
    if (/^\s*PRAGMA\b[^;]*\b(re)?key\b/i.test(s) || /\b(re)?key\s*=/i.test(s) && /^\s*PRAGMA/i.test(s)) return 'PRAGMA (key)';
    s = s.replace(/'(?:[^']|'')*'?/g, '?').replace(/"(?:[^"]|"")*"?/g, '?').replace(/`[^`]*`?/g, '?')
      .replace(/\[[^\]]*\]/g, '?');
    s = s.replace(/--[^\n]*/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\s+/g, ' ').trim();
    return s.length > 300 ? s.slice(0, 300) + '…' : s;
  }

  const WORD = /^[a-z][a-z0-9_-]{0,40}$/;
  const NUM = /^\d+(\.[a-z0-9]{1,5})?$/i;
  function cleanSegments(p, keepWord) {
    return p.split('/').map((seg, i) => {
      if (i === 0 || seg === '') return seg;
      if (seg.startsWith(':') && WORD.test(seg.slice(1))) return seg;   // a route parameter name from the code
      if (NUM.test(seg)) return seg;
      return keepWord(seg, i) ? seg : ':x';
    }).join('/');
  }

  /** The path to write for a request: never its query, never a name. */
  function routeOf(req, ctx) {
    if (ctx && ctx.route) return ctx.route;
    const raw = String(req.originalUrl || req.url || '').split('?')[0].split('#')[0];
    const segs = raw.split('/');
    // The app's own static files (code, styles, icons).
    if (STATIC_DIRS.has(segs[1]) && segs.slice(1).every(x => /^[A-Za-z0-9._-]{1,80}$/.test(x))) return raw;
    if (segs.length === 2 && /^[a-z0-9_-]{1,40}\.(html|js|css|svg|png|ico|json|webmanifest)$/i.test(segs[1])) return raw;
    // Anything else: only a fixed set of route words survive.
    return cleanSegments(raw, (seg) => KNOWN_WORDS.has(seg));
  }
  const KNOWN_WORDS = new Set(['api', 'thumb', 'scrub', 'frame', 'stream', 'media', 'library', 'vault', 'settings',
    'rows', 'query', 'ids', 'facets', 'version', 'status', 'unlock', 'unlock-progress', 'lock', 'missing-count',
    'studios', 'faces', 'watch', 'activity', 'import', 'queue', 'stage', 'state', 'gamify', 'searches', 'dbinfo',
    'stream-tags', 'assignments', 'collections', 'playlists', 'share', 'music', 'pmv', 'games', 'cove', 'app',
    'setup-check', 'model-downloads', 'concurrency', 'quests', 'people', 'tags', 'exit']);

  function routeFromParts(baseUrl, routePath) {
    const base = cleanSegments(String(baseUrl || ''), (seg) => WORD.test(seg));
    const rp = typeof routePath === 'string' ? routePath : '(pattern)';
    return base + rp;
  }

  /* ── Requests ─────────────────────────────────────────────────────────── */

  function isBulk(route) {
    return route.startsWith('/thumb') || route.startsWith('/scrub') || route.startsWith('/frame')
      || STATIC_DIRS.has(route.split('/')[1]) || /^\/[^/]*\.(js|css|svg|png|ico|html|webmanifest)$/.test(route);
  }

  function middleware(req, res, next) {
    if (!active) return next();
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
          if (v && ctx.handlerAt == null) { ctx.handlerAt = now(); ctx.route = routeFromParts(req.baseUrl, v.path); }
        },
      });
    } catch { /* no wait time then */ }
    const w = res.write, e = res.end;
    res.write = function (chunk, enc, cb) { if (chunk) ctx.sent += typeof chunk === 'string' ? Buffer.byteLength(chunk, typeof enc === 'string' ? enc : undefined) : chunk.length || 0; return w.call(this, chunk, enc, cb); };
    res.end = function (chunk, enc, cb) { if (chunk && typeof chunk !== 'function') ctx.sent += typeof chunk === 'string' ? Buffer.byteLength(chunk, typeof enc === 'string' ? enc : undefined) : chunk.length || 0; return e.call(this, chunk, enc, cb); };
    inflight.add(ctx);
    let done = false;
    const fin = (how) => {
      if (done) return;
      done = true;
      inflight.delete(ctx);
      if (!active) return;
      const ms = now() - ctx.start;
      const route = routeOf(req, ctx);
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
          if (thumbSeen++ < THUMB_SINGLE) return write('REQ', `${req.method} ${route} ${status} ${f1(ms)}ms${wait} ${ctx.sent}B${secTxt}`);
          return;
        }
        if (bulkSeen++ < BULK_SINGLE) write('REQ', `${req.method} ${route} ${status} ${f1(ms)}ms${wait} ${ctx.sent}B`);
        return;
      }
      write('REQ', `${req.method} ${route} ${status} ${f1(ms)}ms${wait} ${ctx.sent}B${secTxt}`);
    };
    res.once('finish', () => fin('finish'));
    res.once('close', () => fin('close'));
    als.run(ctx, next);
  }

  /** Time spent in the encrypted picture store, per request. */
  function wrapSecure(mod) {
    if (!mod || typeof mod.get !== 'function' || mod.get.__traced) return;
    const orig = mod.get;
    const wrapped = function (...args) {
      if (!active) return orig.apply(this, args);
      const t = now();
      try { return orig.apply(this, args); } finally {
        const ctx = als.getStore();
        if (ctx) { ctx.secMs += now() - t; ctx.secN++; }
      }
    };
    wrapped.__traced = true;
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

  function sqlite(Database) {
    if (!Database || Database.__traced) return;
    Database.__traced = true;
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
          noteSql(dbLabel(this.database), this.source, now() - t, rowsOf(out));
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
        const stmt = this;
        let spent = 0, rows = 0, t = now();
        const it = origIter.apply(this, args);
        spent += now() - t;
        const end = () => { if (spent >= 0) { noteSql(dbLabel(stmt.database), stmt.source, spent, rows); spent = -1; } };
        return {
          next(v) {
            const t1 = now();
            let r;
            try { r = it.next(v); } finally { if (spent >= 0) spent += now() - t1; }
            if (r.done) end(); else rows++;
            return r;
          },
          return(v) { end(); return it.return ? it.return(v) : { done: true, value: v }; },
          throw(err) { end(); if (it.throw) return it.throw(err); throw err; },
          [Symbol.iterator]() { return this; },
        };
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
          noteSql(dbLabel(this), name === 'pragma' ? 'PRAGMA ' + String(args[0]) : String(args[0]), now() - t, null);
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
        ioChild = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
        let buf = '';
        ioChild.stdout.on('data', (d) => {
          buf += d.toString();
          let i;
          while ((i = buf.indexOf('\n')) >= 0) {
            const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
            const [a, b, c] = l.split(' ').map(Number);
            if (Number.isFinite(a)) take(a, b, c);
          }
        });
        ioChild.on('error', () => { ioChild = null; });
        ioChild.unref();
        ioChild.stdout.unref && ioChild.stdout.unref();
        process.once('exit', () => { try { ioChild && ioChild.kill(); } catch {} });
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

  /* ── Timers: stalls and the per-second line ───────────────────────────── */

  let lastTick = now();
  const stallTimer = setInterval(() => {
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
      write('STALL', `${f1(gap)}ms job ${currentJob || '-'}; requests ${names.length ? names.slice(0, 4).join(', ') : '-'}; sql ${sqls.length ? sqls.join(', ') : '-'}`);
    }
  }, STALL_TICK);
  stallTimer.unref();

  const pollIo = startIo();
  let lastIo = null;
  const secTimer = setInterval(() => {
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
    const rss = Math.round(process.memoryUsage.rss() / 1e6);
    write('SEC', `${ioTxt}; rss ${rss}MB; sql ${sqlTxt} (${s.sqlN} calls); requests ${s.req}${th}${bk}${currentJob ? '; job ' + currentJob : ''}`);
  }, 1000);
  secTimer.unref();

  /* ── Events ───────────────────────────────────────────────────────────── */

  function armStop() {
    if (stopTimer) return;
    firstOpenAt = now();
    stopTimer = setTimeout(() => finish('5 minutes'), RUN_MS);
    stopTimer.unref();
  }

  function begin({ locked }) {
    write('BOOT', `library ${locked ? 'locked' : 'open'}`);
    if (!locked) armStop();
  }
  process.once('exit', () => finish('Vault closed'));
  write('START', `pid ${process.pid} node ${process.version} ${process.platform}; process up ${f1(process.uptime() * 1000)}ms; io ${process.platform === 'win32' ? 'GetProcessIoCounters every 250 ms (one PowerShell helper)' : process.platform === 'linux' ? '/proc/self/io' : 'n/a'}`);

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

  function finish(why = 'stopped') {
    if (!active) return;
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
    for (const l of lines) write('', l);
    active = false;
    clearInterval(stallTimer); clearInterval(secTimer); if (stopTimer) clearTimeout(stopTimer);
    try { if (ioChild) ioChild.kill(); } catch {}
    try { fs.closeSync(fd); } catch {}
  }

  return {
    on: true, begin, mark, middleware, sqlite, wrapSecure, unlockStep, vaultEvent, settle, walk, finish,
    sanitizeSql, routeOf: (req) => routeOf(req, null),
    _setSlowSqlMs: (ms) => { SLOW_SQL_MS = ms; },
  };
}
