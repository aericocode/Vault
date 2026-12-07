/**
 * Vault — database lock/encryption manager.
 *
 * Encryption is SQLite-level via better-sqlite3-multiple-ciphers (ChaCha20-
 * Poly1305 by default — AES-256-class security), applied in place with
 * PRAGMA rekey. "Locked" means the server's DB connection is closed and the
 * key is gone from memory; every data endpoint then answers 423 until
 * unlock() reopens the file with the passphrase.
 *
 * Scope: the password protects the METADATA (descriptions, tags, notes,
 * transcripts, heatmaps, trash mapping). Media files themselves live on disk
 * unencrypted — full at-rest protection needs volume-level encryption.
 *
 * Autolock: after config.security.autolockMinutes without API activity the
 * vault locks itself. A running scan counts as activity — autolock never
 * interrupts one; only a manual lock({force:true}) does.
 *
 * Autolock holds (registerAutolockHold) are narrower than the scan probe:
 * work that the AUTOMATIC lock must not cut short (Share privately packing
 * or uploading). A hold only puts the autolock off while it says yes. It is
 * not activity (the idle clock keeps running, so the vault locks on the first
 * tick after the work ends if nobody came back) and it never makes lock()
 * refuse: a manual lock, forced or not, locks at once and the work is
 * cancelled or paused by its own 'locking' handler. A hold that throws counts
 * as no hold. Each hold owner bounds its own hold (see isWorking in
 * lib/share/service.js).
 */

const fs = require('fs');
const path = require('path');
const config = require('../config');
const database = require('./database');
const secureAssets = require('./secure-assets');
const startupTrace = require('./startup-trace');   // off unless VAULT_STARTUP_TRACE is set

// Every plaintext SQLite file starts with these 16 bytes; an encrypted one
// (any cipher) does not. Reading the header is the one reliable way to know
// whether the file needs a key without guessing at pragmas.
const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'latin1');

const esc = (p) => String(p).replace(/'/g, "''");

/* TEST ONLY: VAULT_TEST_UNLOCK_STEP_DELAY_MS makes each unlock step hold the
   event loop that long (blocking, the way a slow drive does), so the lock
   screen's steps can be seen and tested on a fast drive. One number for every
   step ("800") or one per step ("800,800,6000,800"). Ignored unless set; not a
   user setting and not documented for users. The password step is delayed
   only after the password proved right, so a wrong one still answers at once. */
function _testStepDelay(i) {
  const raw = process.env.VAULT_TEST_UNLOCK_STEP_DELAY_MS;
  if (!raw) return;
  const parts = String(raw).split(',').map(Number);
  const ms = parts.length > 1 ? parts[i] : parts[0];
  if (!(ms > 0)) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(ms, 120000));
}

const vault = {
  _locked: false,
  _lastActivity: Date.now(),
  _scanProbe: () => false,
  _holds: new Map(),   // name -> fn(): true while the autolock must wait (see header)
  _listeners: [],
  _timer: null,
  // Consecutive wrong "current password" entries in changePassword(). Reset on
  // a correct entry and on unlock(); a 3rd miss force-locks the vault.
  _changeFailures: 0,
  CHANGE_FAIL_LIMIT: 3,

  /* ── State inspection ─────────────────────────────────────────────────── */

  /** Header check: is the DB file on disk encrypted? (missing file = no) */
  isFileEncrypted(dbPath = config.paths.database) {
    let fd = null;
    try {
      fd = fs.openSync(path.resolve(dbPath), 'r');
      const buf = Buffer.alloc(16);
      const n = fs.readSync(fd, buf, 0, 16, 0);
      if (n < 16) return false;                // new/empty file — plaintext
      return !buf.equals(SQLITE_MAGIC);
    } catch {
      return false;                            // absent file — nothing to lock
    } finally {
      if (fd !== null) { try { fs.closeSync(fd); } catch {} }
    }
  },

  isEncrypted() { return this.isFileEncrypted(); },
  isLocked() { return this._locked; },
  scanActive() { try { return !!this._scanProbe(); } catch { return false; } },

  status() {
    return {
      encrypted: this.isEncrypted(),
      locked: this._locked,
      scanActive: this.scanActive(),
      autolockMinutes: config.security.autolockMinutes,
    };
  },

  /* ── Wiring ───────────────────────────────────────────────────────────── */

  /** Server start found an encrypted DB and no valid password — begin locked. */
  bootLocked() {
    this._locked = true;
  },

  /** fn() → true while any scan (import queue / rescan) is running. */
  registerScanProbe(fn) { this._scanProbe = fn; },

  /**
   * fn() → true while work is running that the AUTOMATIC lock must wait for.
   * Unlike the scan probe it never blocks lock() and is not activity (see the
   * header). One hold per name: registering a name again replaces it.
   */
  registerAutolockHold(name, fn) { this._holds.set(String(name), fn); },

  /** Does any registered hold say the autolock must wait? A throwing hold says no. */
  autolockHeld() {
    for (const fn of this._holds.values()) {
      try { if (fn()) return true; } catch { /* broken hold: never keeps the vault open */ }
    }
    return false;
  },

  /** cb('encrypted'|'locked'|'unlocked') — queue pause/resume, deferred boot. */
  onChange(cb) { this._listeners.push(cb); },

  _notify(event) {
    for (const cb of this._listeners) { try { cb(event); } catch {} }
  },

  /** Any authenticated API activity — resets the autolock idle clock. */
  touch() { this._lastActivity = Date.now(); },

  /* ── Transitions ──────────────────────────────────────────────────────── */

  /**
   * Create the FIRST password: encrypt a plaintext library in place.
   *
   * Refused once the library is encrypted (VAULT_ALREADY_SET). Re-keying an
   * encrypted library is changePassword()'s job, which first asks for the
   * current password and counts wrong tries toward its lockout. Before this
   * check, anyone holding an unlocked session (a walk-up at an unattended
   * desk, say) could set a new password here without knowing the old one and
   * shut the owner out of their own library.
   *
   * The first encryption also deletes the AI's raw-response log
   * (bad_json_responses.log, lib/llm-client.js): it was written in plain text
   * while there was no password, and it quotes descriptions and file names.
   * From here on that log only gets content-free lines.
   */
  async setPassword(pass) {
    if (this._locked) { const e = new Error('Vault is locked. Unlock it first.'); e.code = 'VAULT_LOCKED'; throw e; }
    if (this.isEncrypted()) {
      const e = new Error('This library already has a password. Use Change password to set a new one.');
      e.code = 'VAULT_ALREADY_SET'; throw e;
    }
    const status = await this._rekey(pass);
    try { require('./llm-client').clearDebugLog(); } catch (e) {
      console.warn(`[Vault] could not delete the old AI response log: ${e.message}`);
    }
    return status;
  },

  /**
   * Encrypt the DB in place under `pass` (first password, or a change while
   * unlocked). INTERNAL: setPassword() and changePassword() are the guarded
   * ways in; no route calls this directly. Refused while a scan is running:
   * rekey rewrites every page and must not race concurrent writes.
   */
  async _rekey(pass) {
    if (this._locked) { const e = new Error('Vault is locked. Unlock it first.'); e.code = 'VAULT_LOCKED'; throw e; }
    if (typeof pass !== 'string' || pass.length < 4) {
      const e = new Error('The password must be at least 4 characters.'); e.code = 'VAULT_BAD_PASS'; throw e;
    }
    if (this.scanActive()) {
      const e = new Error('A scan is running. Wait for it to finish, then set the password.');
      e.code = 'VAULT_SCAN_ACTIVE'; throw e;
    }
    const db = database.get();
    if (typeof db.pragma !== 'function') {
      const e = new Error('This copy of Vault cannot encrypt the library. No password was set. ' + require('./platform').cipherMissingHelp());
      e.code = 'VAULT_NO_CIPHER'; throw e;
    }
    // Every remux producer stops, and is CONFIRMED stopped, before the rekey:
    // an FFmpeg child outliving this call keeps writing plaintext segments into
    // its temp directory while the library around it is being encrypted.
    try { await require('./stream/session').stopAll(); } catch (e) {
      console.warn(`[Vault] stream producers did not stop cleanly: ${e.message}`);
    }
    try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch {}
    db.pragma(`rekey='${esc(pass)}'`);
    if (!this.isFileEncrypted()) {
      // Without the cipher module, rekey is silently ignored (plain SQLite),
      // which is how a source install without build tools ends up here.
      const e = new Error('The library could not be encrypted. No password was set. ' + require('./platform').cipherMissingHelp());
      e.code = 'VAULT_NO_CIPHER'; throw e;
    }
    // Rekey the derived-artifact store to the same passphrase, then sweep any
    // plaintext artifacts written before the vault was enabled into it. Keeps
    // the two DBs in lock-step (both open under the new key from here on).
    secureAssets.rekey(pass);
    // NOT gated on the server's startup adoption pass (server/index.js
    // slowDirsAdopted) — by the time a human has typed a password that pass is
    // long done, and losing the race is harmless anyway: guardSweep skips with
    // a warning and the next migrate call picks the artifacts up.
    try { secureAssets.migrateFromDisk(); } catch (e) { console.warn(`[Vault] secure-assets migration skipped: ${e.message}`); }
    // Nothing to purge for streaming: remuxed segments are never stored, in
    // either mode. stopAll() above already dropped the in-memory rings.
    this.touch();
    this._notify('encrypted');
    return this.status();
  },

  /**
   * Change an existing passphrase: re-confirm the CURRENT one, then rekey to
   * `next`. Wrong-current attempts are counted across calls; the Nth
   * (CHANGE_FAIL_LIMIT) force-locks the vault immediately — the caller who
   * can't prove the current password shouldn't keep an unlocked session.
   *
   * @throws VAULT_LOCKED / VAULT_PLAINTEXT / VAULT_SCAN_ACTIVE / VAULT_BAD_PASS
   *         VAULT_WRONG_CURRENT (with .attemptsLeft) / VAULT_LOCKED_OUT
   */
  async changePassword(current, next) {
    if (this._locked) { const e = new Error('Vault is locked. Unlock it first.'); e.code = 'VAULT_LOCKED'; throw e; }
    if (!this.isEncrypted()) {
      const e = new Error('There is no vault password yet. Create one first.'); e.code = 'VAULT_PLAINTEXT'; throw e;
    }
    if (this.scanActive()) {
      const e = new Error('A scan is running. Wait for it to finish, then change the password.');
      e.code = 'VAULT_SCAN_ACTIVE'; throw e;
    }
    // Validate the NEW password before spending a current-password attempt, so
    // a typo in the new field never burns a strike against the lockout.
    if (typeof next !== 'string' || next.length < 4) {
      const e = new Error('The new password must be at least 4 characters.'); e.code = 'VAULT_BAD_PASS'; throw e;
    }

    if (!database.verifyPassword(current)) {
      this._changeFailures++;
      if (this._changeFailures >= this.CHANGE_FAIL_LIMIT) {
        this._changeFailures = 0;
        await this.lock({ force: true });  // seal it — every queue aborts on 'locking'
        const e = new Error('vault locked'); e.code = 'VAULT_LOCKED_OUT'; throw e;
      }
      const e = new Error('The current password is wrong.'); e.code = 'VAULT_WRONG_CURRENT';
      e.attemptsLeft = this.CHANGE_FAIL_LIMIT - this._changeFailures;
      throw e;
    }

    this._changeFailures = 0;
    // Reuse the rekey path (PRAGMA rekey on both stores). Stays UNLOCKED — a
    // password change isn't a lock; the connection carries on under the new key.
    // _rekey, not setPassword: setPassword refuses an encrypted library.
    return await this._rekey(next);
  },

  /**
   * Close the DB — the vault is sealed until unlock(). Plaintext DBs can't
   * lock (the file would still be readable — set a password first).
   * @param {boolean} force - interrupt a running scan (it re-queues)
   */
  async lock(opts) {
    // While a lock is still closing (it waits for stream producers before it
    // closes the library), an unlock must not start: it would find the old
    // connection still open. unlockInSteps waits until no lock is running.
    // Counted here, and released in finally, so a caller that awaited lock()
    // already sees no lock running.
    this._lockCount++;
    try {
      return await this._lockNow(opts);
    } finally {
      if (--this._lockCount === 0) {
        const waiters = this._lockWaiters;
        this._lockWaiters = [];
        for (const w of waiters) w();
      }
    }
  },
  _lockCount: 0,                     // locks in progress
  _lockWaiters: [],                  // unlocks waiting for them to finish

  async _lockNow({ force = false } = {}) {
    // An unlock between steps: the vault is still locked, so cancel it and
    // wait until it has closed what it opened. If it had already finished, the
    // library is open now and is locked below as usual.
    const run = this._unlockRun;
    if (run) {
      run.abort = true;
      if (run.wake) { const w = run.wake; run.wake = null; w(); }   // no need to wait out a boundary
      try { await run.promise; } catch { /* cancelled, or failed by itself */ }
    }
    if (this._locked) return this.status();
    if (!this.isEncrypted()) {
      const e = new Error('Set a vault password first. Without one the library is not encrypted, so it cannot be locked.'); e.code = 'VAULT_PLAINTEXT'; throw e;
    }
    if (this.scanActive() && !force) {
      const e = new Error('A scan is running. Locking will interrupt it.'); e.code = 'VAULT_SCAN_ACTIVE'; throw e;
    }
    this._locked = true;          // gate closes first — workers see it before the handle dies
    this._notify('locking');      // queues abort/requeue their in-flight item
    // Kill every remux producer BEFORE the DB handles close: each one is an
    // FFmpeg child writing plaintext segments into a temp dir, and a locked
    // vault must leave neither the process nor the bytes behind.
    // AWAITED: database.close() and secureAssets.close() must not run while a
    // child is still exiting, or a segment finishing a millisecond later gets
    // ingested through a handle the lock has already sealed.
    try { await require('./stream/session').stopAll(); } catch {}
    // finally, not a plain sequence: if closing the main DB throws, the derived
    // -artifact store would otherwise stay open on a vault that reports itself
    // locked, and nothing listening for 'locked' would ever hear it. The error
    // still propagates once both have run.
    try {
      database.close();
    } finally {
      secureAssets.close();       // seal the derived-artifact store alongside the main DB
      this._setProgress({ state: 'idle' });
      this._notify('locked');
    }
    return this.status();
  },

  /* ── Unlock, in steps ─────────────────────────────────────────────────
     The unlock is four steps, in this order (UNLOCK_STEPS):
       0 password  the key check, through read-only connections (database.checkKey)
       1 library   open the library read-write, key it, bring the schema up to date
       2 pictures  open the encrypted store of thumbnails and previews
       3 files     build the sort/filter indexes the library lacks (the first
                   unlock after an update), then hand both over, unlock, and
                   run the 'unlocked' listeners
                   (after a locked start: stale job cleanup; the file type
                   repair, once per library, is only queued for the quiet
                   start, server/index.js and lib/settle.js)
     Each step is synchronous, as the whole unlock used to be. unlockInSteps()
     lets the event loop run BETWEEN steps, so the lock screen can ask which
     step is running (unlockProgress, GET /api/vault/unlock-progress). The
     rules that keep that safe:
     - The vault stays locked until the last step: _locked is true and the two
       connections are opened but NOT handed to database / secureAssets
       (openChecked, openUnadopted), so database.get() and secureAssets.conn()
       answer exactly as when locked, and no 'unlocked' listener has run. Step
       3 hands over, flips _locked and notifies in one synchronous block.
     - A wrong password fails in step 0, before the first await and before
       anything is published: the same work, error and answer as before.
     - No transaction is open across a yield (each step is synchronous), so a
       process killed between steps leaves no hot journal behind.
     - Any failure closes both connections and leaves the vault locked.
     - lock() during an unlock cancels it at its next step boundary and waits
       for it (VAULT_UNLOCK_CANCELLED); abandonUnlock() (Exit Vault) closes the
       connections at once. A second unlock while one runs has its password
       checked like any unlock, then gets the running unlock's answer.
     - The progress holds the step number and when it started, and done or
       failed. Never the password, and nothing about the library. */

  UNLOCK_STEPS: ['password', 'library', 'pictures', 'files'],
  _unlockRun: null,                  // { abort, db, assets, promise } while an unlock runs
  _unlockProgress: { state: 'idle' },

  /** What the lock screen may know while locked: the step and how long it has
   *  run, or done / failed. */
  unlockProgress() {
    const p = this._unlockProgress;
    if (p.state === 'running') {
      return { state: 'running', step: p.step, steps: this.UNLOCK_STEPS.length, stepMs: Math.max(0, Date.now() - p.stepAt) };
    }
    if (p.state === 'failed') return { state: 'failed', step: p.step };
    return { state: p.state === 'done' ? 'done' : 'idle' };
  },

  /** DB_ENCRYPTED from either store is a wrong password, in the same words as always. */
  _unlockError(err) {
    if (err && err.code === 'DB_ENCRYPTED') {
      const e = new Error('wrong password'); e.code = 'VAULT_WRONG_PASS'; return e;
    }
    // The library still open from before (a lock that had not finished):
    // unlockInSteps waits for locks, so this is a last guard. Say it plainly,
    // and the lock screen can simply try again.
    if (err && err.code === 'DB_ALREADY_OPEN') {
      const e = new Error('Vault was still closing the library. Unlock it again.'); e.code = 'VAULT_UNLOCK_BUSY'; return e;
    }
    return err;
  },

  /** Close whatever an unlock opened and did not hand over. Safe twice. */
  _discardRun(run) {
    if (run.db) { try { if (run.db.open) run.db.close(); } catch {} run.db = null; }
    if (run.assets) { try { secureAssets.discardOpened(run.assets); } catch {} run.assets = null; }
  },

  /** Step 3, before the hand-over: the library's missing sort/filter indexes
   *  (library-index.js INDEXES), on the connection step 1 opened. Only the
   *  first unlock after an update has any; each is one statement that holds
   *  the server for seconds on a big library, so it runs here, where the lock
   *  screen names the step, and not after the page has reloaded. A library
   *  that has them all pays one read of the schema. A failure never fails
   *  the unlock: the reads have a way without them, and the step after the
   *  unlock (server/library-routes.js startIndexing) tries again. */
  _buildMissingIndexes(db) {
    if (!db || !db.open) return;
    try {
      const t0 = Date.now();
      const done = require('./library-index').createMissingIndexes(db);
      if (done.length) startupTrace.mark('UNLOCK', `step 3 built ${done.length} indexes in ${Date.now() - t0} ms`);
    } catch (err) {
      console.log(`[Vault] could not prepare the library indexes during the unlock (tried again after it): ${err && err.message}`);
    }
  },

  /** The last step: hand both connections over, unlock, tell the listeners.
   *  One synchronous block, so nothing sees a half-open library. */
  _finishUnlock(run, pass) {
    if (database.isOpen()) {
      const e = new Error('The library is already open.'); e.code = 'DB_ALREADY_OPEN'; throw e;
    }
    database.adopt(run.db);
    run.db = null;
    try {
      secureAssets.adoptOpened(run.assets, pass);
    } catch (err) {
      database.close();           // back to locked: no connection either
      throw err;
    }
    run.assets = null;
    this._locked = false;
    this._changeFailures = 0;     // fresh session proves the real password is known
    this.touch();
    this._notify('unlocked');
  },

  /* Progress watchers. The lock screen asks GET /api/vault/unlock-progress
     with the step it last saw; the server holds that request until the step
     changes (server/index.js). A step blocks the event loop, and a request
     that arrives during one can only be read at the next boundary, so the
     answer is sent from _setProgress itself, synchronously, the moment the
     next step begins. At each boundary the unlock then waits, briefly, for the
     lock screen's next request to arrive and be held, so the one after is
     answered the same way. */
  _progressWatchers: new Set(),
  PROGRESS_WAIT_MS: 30,

  /** fn() runs on every progress change. Returns a function that removes it. */
  onUnlockProgress(fn) {
    this._progressWatchers.add(fn);
    return () => this._progressWatchers.delete(fn);
  },

  _setProgress(p) {
    startupTrace.unlockStep(p);
    this._unlockProgress = p;
    for (const fn of this._progressWatchers) { try { fn(); } catch {} }
  },

  /** The progress route saw a request during an unlock; held = it waits for
   *  the next step. Lets the boundary wait end as soon as the next is held. */
  noteProgressRequest(held) {
    const run = this._unlockRun;
    if (!run) return;
    run.watched = true;
    if (held) {
      run.heldNow = true;
      if (run.wake) { const w = run.wake; run.wake = null; w(); }
    }
  },

  /** Let the event loop run (the lock screen's next progress request is read
   *  and held here), then stop if a lock or Exit Vault cancelled the unlock
   *  meanwhile. Waits at most PROGRESS_WAIT_MS, and only when someone is
   *  watching (or at the first boundary, where the lock screen's first
   *  request may still be on its way). */
  async _breathe(run, first = false) {
    await new Promise(r => setImmediate(r));
    await new Promise(r => setImmediate(r));
    if (!run.abort && (run.watched || first) && !run.heldNow) {
      await new Promise((resolve) => {
        const t = setTimeout(() => { run.wake = null; resolve(); }, this.PROGRESS_WAIT_MS);
        run.wake = () => { clearTimeout(t); resolve(); };
      });
    }
    run.heldNow = false;
    if (run.abort) {
      const e = new Error('The library was locked again before it finished opening. Unlock it again.');
      e.code = 'VAULT_UNLOCK_CANCELLED';
      throw e;
    }
  },

  /**
   * Reopen the DB with the passphrase, all in one go (no lock screen to tell).
   * Same steps and rules as unlockInSteps. Wrong password → VAULT_WRONG_PASS.
   */
  unlock(pass) {
    if (!this._locked) return this.status();
    if (this._unlockRun || this._lockCount > 0) {
      const e = new Error('The library is being unlocked or locked.'); e.code = 'VAULT_UNLOCKING'; throw e;
    }
    const run = { abort: false, db: null, assets: null, promise: null };
    try {
      database.checkKey(config.paths.database, pass);
      run.db = database.openChecked(config.paths.database, pass);
      // Same passphrase as the main DB just opened with (a mismatch here would
      // be a bug, not user error).
      run.assets = secureAssets.openUnadopted(pass);
      this._finishUnlock(run, pass);
    } catch (err) {
      this._discardRun(run);
      throw this._unlockError(err);
    }
    return this.status();
  },

  /**
   * The lock screen's unlock: the same steps, with the event loop free between
   * them so unlockProgress() can be read. Resolves with status() once the
   * library is open. Wrong password → VAULT_WRONG_PASS, answered at once.
   */
  async unlockInSteps(pass) {
    if (!this._locked) return this.status();
    // Step 0, before any await, so nothing can run between it and the start
    // of the run below.
    startupTrace.mark('UNLOCK', 'step 0 (password check) start');
    try {
      database.checkKey(config.paths.database, pass);
    } catch (err) {
      startupTrace.mark('UNLOCK', 'step 0 failed');
      throw this._unlockError(err);
    }
    startupTrace.mark('UNLOCK', 'step 0 done');
    // A lock still closing the library, or an unlock that a lock or Exit Vault
    // already cancelled: wait for it to finish, then unlock afresh (the key is
    // checked again then, before the run starts, so nothing can run between).
    let waited = false;
    for (;;) {
      if (this._lockCount > 0) { waited = true; await new Promise(r => this._lockWaiters.push(r)); continue; }
      const r = this._unlockRun;
      if (r && r.abort) { waited = true; await r.promise.catch(() => {}); continue; }
      break;
    }
    if (waited) {
      if (!this._locked) return this.status();
      try {
        database.checkKey(config.paths.database, pass);
      } catch (err) {
        throw this._unlockError(err);
      }
    }
    const running = this._unlockRun;
    if (running) return running.promise;   // right password: the unlock already under way answers
    _testStepDelay(0);
    const run = { abort: false, db: null, assets: null, promise: null, watched: false, heldNow: false, wake: null };
    this._unlockRun = run;
    run.promise = this._runUnlockSteps(run, pass);
    return run.promise;
  },

  async _runUnlockSteps(run, pass) {
    let step = 1;
    // A new step: held progress requests are answered now (synchronously),
    // and a request held from here on is the next one.
    const enter = (i) => {
      step = i;
      run.heldNow = false;
      this._setProgress({ state: 'running', step: i, stepAt: Date.now() });
    };
    try {
      enter(1);
      await this._breathe(run, true);
      _testStepDelay(1);
      run.db = database.openChecked(config.paths.database, pass);
      enter(2);
      await this._breathe(run);
      _testStepDelay(2);
      run.assets = secureAssets.openUnadopted(pass);
      enter(3);
      await this._breathe(run);
      _testStepDelay(3);
      this._buildMissingIndexes(run.db);
      this._finishUnlock(run, pass);
      this._setProgress({ state: 'done' });
      return this.status();
    } catch (err) {
      this._discardRun(run);
      this._setProgress({ state: 'failed', step });
      throw this._unlockError(err);
    } finally {
      if (this._unlockRun === run) this._unlockRun = null;
    }
  },

  /** Exit Vault while an unlock runs: close what it opened now; it stops at
   *  its next step boundary. No-op when no unlock runs. */
  abandonUnlock() {
    const run = this._unlockRun;
    if (!run) return;
    run.abort = true;
    this._discardRun(run);
    if (run.wake) { const w = run.wake; run.wake = null; w(); }
  },

  /* ── Autolock ─────────────────────────────────────────────────────────── */

  /** One autolock check — returns true when it locked. (Exposed for tests.) */
  async _autolockTick() {
    const mins = config.security.autolockMinutes;
    try {
      if (!(mins > 0) || this._locked || !this.isEncrypted()) return false;
      if (this.scanActive()) { this.touch(); return false; }   // scans keep the vault open
      if (Date.now() - this._lastActivity >= mins * 60 * 1000) {
        // Held work (a share packing or uploading): wait, without counting
        // it as activity, so the lock comes on the first tick after it ends.
        if (this.autolockHeld()) return false;
        console.log(`[Vault] auto-locked after ${mins} min of inactivity`);
        await this.lock({ force: false });
        return true;
      }
    } catch { /* scan started between checks — skip this tick */ }
    return false;
  },

  startAutolock() {
    clearInterval(this._timer);
    if (!(config.security.autolockMinutes > 0)) return;
    this._timer = setInterval(() => {
      this._autolockTick().catch(err => console.warn(`[Vault] autolock failed: ${err.message}`));
    }, 60 * 1000);
    if (this._timer.unref) this._timer.unref();
  },

  /**
   * Change the idle timeout at runtime (the Settings modal). 0 turns autolock
   * off entirely. The idle clock is reset on the way in so raising the timeout
   * can't lock the vault the instant it's applied, and the timer is rebuilt
   * because startAutolock() refuses to run one when the value is 0.
   */
  setAutolockMinutes(mins) {
    const n = Math.max(0, Math.min(1440, Math.trunc(Number(mins) || 0)));
    config.security.autolockMinutes = n;
    this.touch();
    this.startAutolock();
    console.log(`[Vault] autolock ${n > 0 ? `set to ${n} min` : 'disabled'}`);
    return n;
  },

  getAutolockMinutes() {
    return config.security.autolockMinutes;
  },
};

module.exports = vault;
