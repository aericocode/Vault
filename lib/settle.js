'use strict';
/**
 * Quiet start: the heavy background work after a start or an unlock waits
 * until the library is on screen, then runs one job at a time.
 *
 * Measured on a cold slow drive (an encrypted 80k library), the jobs that
 * used to start at once after an unlock (the missing files check, the
 * self-heal, the search index repair, the folder catch-up) read about three
 * times the media table between them, a minute of disk on a slow drive, and
 * held the server while the page reloaded. Each now asks this helper instead
 * of keeping its own timer.
 *
 * Rules:
 * - A session starts with the library open (a start that is not locked, or an
 *   unlock) and ends when it locks. A job is only taken while a session runs;
 *   its owner asks again on the next unlock (its own 'unlocked' listener).
 * - The gate opens MIN_MS after the session started, and not before GRACE_MS
 *   after the first page of the library was served (the first thumbnail or
 *   rows answer, notePage). With no page at all it opens MAX_MS after the
 *   start (Vault used without a browser open).
 * - Jobs run one at a time, in the order they were asked for. A job is
 *   fn({ alive }) and may return a promise; alive() turns false the moment
 *   the library locks, and the job must stop touching the database then.
 *   A lock drops every job not started yet.
 * - Asking again for a job with the same name that is still waiting does
 *   nothing (one catch-up, one sweep).
 *
 * VAULT_SETTLE_MS="min,grace,max" (tests and measurements only) changes the
 * three times.
 */

const DEFAULTS = { minMs: 30000, graceMs: 15000, maxMs: 90000 };
const trace = require('./startup-trace');   // off unless VAULT_STARTUP_TRACE is set

function _fromEnv() {
  const raw = process.env.VAULT_SETTLE_MS;
  if (!raw) return {};
  const [a, b, c] = String(raw).split(',').map(Number);
  const ok = (x) => Number.isFinite(x) && x >= 0;
  const out = {};
  if (ok(a)) out.minMs = a;
  if (ok(b)) out.graceMs = b;
  if (ok(c)) out.maxMs = c;
  return out;
}

function createSettle(opts = {}) {
  const o = { ...DEFAULTS, ..._fromEnv(), ...opts };
  const now = o.now || Date.now;
  const setTimer = o.setTimer || setTimeout;
  const clearTimer = o.clearTimer || clearTimeout;
  const log = o.log || ((m) => console.warn(m));
  let isLocked = o.isLocked || (() => false);
  let session = null;
  let seq = 0;

  function ensureSession() {
    if (session || isLocked()) return session;
    session = { id: ++seq, startedAt: now(), pageAt: null, open: false, queue: [], running: null, timer: null, ended: false, pageWaiters: [] };
    if (o.trace) trace.settle('session', { id: session.id });
    return session;
  }

  function wakePageWaiters(s) {
    const list = s.pageWaiters.splice(0);
    for (const fn of list) { try { fn(); } catch { /* a waiter's own problem */ } }
  }

  function openAt(s) {
    const byPage = s.pageAt == null ? Infinity : Math.max(s.startedAt + o.minMs, s.pageAt + o.graceMs);
    return Math.min(byPage, s.startedAt + Math.max(o.maxMs, o.minMs));
  }

  function schedule(s) {
    if (s.ended || s.open) return;
    if (s.timer) { clearTimer(s.timer); s.timer = null; }
    const wait = openAt(s) - now();
    if (wait <= 0) {
      s.open = true;
      wakePageWaiters(s);
      if (o.trace) {
        const byPage = s.pageAt != null && openAt(s) === Math.max(s.startedAt + o.minMs, s.pageAt + o.graceMs);
        const why = !byPage ? 'max (no page)' : (s.pageAt + o.graceMs >= s.startedAt + o.minMs ? 'first page + grace' : 'min');
        trace.settle('gate open', { why, after: now() - s.startedAt });
      }
      pump(s);
      return;
    }
    s.timer = setTimer(() => { s.timer = null; schedule(s); }, wait);
    if (s.timer && s.timer.unref) s.timer.unref();
  }

  function pump(s) {
    if (s.ended || !s.open || s.running || !s.queue.length) return;
    const job = s.queue.shift();
    s.running = job;
    const alive = () => session === s && !s.ended;
    const t0 = now();
    if (o.trace) trace.settle('start', { name: job.name });
    Promise.resolve()
      .then(() => job.fn({ alive }))
      .catch((err) => log(`[settle] ${job.name}: ${err && err.message}`))
      .finally(() => {
        if (o.trace) trace.settle('end', { name: job.name, ms: now() - t0, alive: alive() ? 'yes' : 'stopped' });
        s.running = null; pump(s);
      });
  }

  return {
    /** Wire the lock check (server: vault.isLocked). */
    setLockProbe(fn) { isLocked = fn; },
    /** The library opened (start or unlock). */
    begin() { const s = ensureSession(); if (s) schedule(s); },
    /** The library locked: drop what has not started; alive() turns false. */
    end() {
      const s = session;
      if (!s) return;
      if (o.trace) trace.settle('session end', { id: s.id, dropped: s.queue.map(j => j.name).join(',') || '-' });
      s.ended = true;
      s.queue.length = 0;
      wakePageWaiters(s);
      if (s.timer) { clearTimer(s.timer); s.timer = null; }
      session = null;
    },
    /** The first page of the library went out (thumbnails or rows). */
    notePage() {
      const s = session;
      if (!s || s.pageAt != null) return;
      s.pageAt = now();
      if (o.trace) trace.settle('page', { after: s.pageAt - s.startedAt });
      wakePageWaiters(s);
      schedule(s);
    },
    /** Run fn after the gate, one job at a time. false when locked. */
    after(name, fn) {
      const s = ensureSession();
      if (!s) return false;
      if (!s.queue.some(j => j.name === name)) {
        s.queue.push({ name, fn });
        if (o.trace) trace.settle('queued', { name });
      }
      schedule(s);
      pump(s);
      return true;
    },
    isOpen() { return !!(session && session.open); },
    /**
     * Resolves once the first page of the library went out (notePage), the
     * gate opened or the session ended, and after capMs at most. With no
     * session (locked, or never begun) at once. For work a request needs
     * soon but that must not read the disk while the first pictures load.
     */
    whenPage(capMs) {
      const s = session;
      if (!s || s.pageAt != null || s.open || s.ended) return Promise.resolve();
      return new Promise((resolve) => {
        let t = null;
        const done = () => { if (t) { clearTimer(t); t = null; } resolve(); };
        s.pageWaiters.push(done);
        t = setTimer(done, capMs);
        if (t && t.unref) t.unref();
      });
    },
    /** For tests and the measurements. */
    status() {
      const s = session;
      if (!s) return { session: null };
      return { session: s.id, open: s.open, pageSeen: s.pageAt != null, waiting: s.queue.map(j => j.name), running: s.running ? s.running.name : null };
    },
  };
}

/**
 * Wait for promise, but at most ms: a job that started long work it must not
 * abort (a folder walk on a share that stopped answering) still gives the
 * queue back. The work itself carries on.
 */
function capped(promise, ms) {
  let t;
  const cap = new Promise((resolve) => { t = setTimeout(resolve, ms); if (t.unref) t.unref(); });
  return Promise.race([Promise.resolve(promise).catch(() => {}), cap]).finally(() => clearTimeout(t));
}

const instance = createSettle({ trace: trace.on });

module.exports = { createSettle, instance, DEFAULTS, capped };
