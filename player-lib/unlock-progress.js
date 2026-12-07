/* =========================================================================
   UNLOCK PROGRESS: the ring around the lock while a locked library opens.

   From pressing Unlock until the first screen of pictures is ready, the lock
   screen stays up and shows what Vault is doing: a ring in six parts around
   the lock (one per step: done parts solid, the running part pulsing, the
   rest faint), the step name, "Step 3 of 6, 14 s so far", and "Still
   working…" when one step has run longer than 5 s. Then the lock fades out
   and the library fades in.

   The six steps, in the order Vault does them:
     0-3  on the server, inside the unlock (lib/vault.js UNLOCK_STEPS): the
          lock screen polls GET /api/vault/unlock-progress for the step
     4-5  in the page after the unlock reloads it (player-lib/database.js):
          the library's first page, then the first screen of pictures

   The reload in between: the page carries a marker in sessionStorage (the
   step to resume at, when Unlock was pressed, the instance name the lock
   screen already shows, and the height of the block under the lock so it
   does not move; never the password, nothing about the library).
   This file is loaded blocking in <head>, so it reads the marker before the
   first paint, and a one-line script at the top of <body> mounts the same
   lock screen in its unlocking state before anything else is drawn. The
   marker is removed as soon as it is read: a later reload is an ordinary one.

   Loaded before vault-ui.js, which uses it for the lock screen itself.
   ========================================================================= */
(function () {
  const STEPS = [
    'Checking your password',   // server: the key check
    'Opening your library',     // server: open the library file, bring it up to date
    'Opening your pictures',    // server: the encrypted thumbnails and previews
    'Getting things ready',     // server: one-time indexes after an update, unlock, clean up old jobs, queue the file type repair
    'Loading your files',       // page: the library's first page
    'Loading pictures',         // page: the first screen of pictures
  ];
  const N = STEPS.length;
  const RESUME_STEP = 4;          // where the page picks up after the reload
  const SLOW_MS = 5000;
  const KEY = 'vaultUnlocking';
  const MAX_AGE_MS = 15 * 60 * 1000;
  const R = 54;
  const CIRC = 2 * Math.PI * R;

  const LOCK_SVG = `
    <svg viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <path class="lock-shackle" d="M32 48 V38 C32 22 68 22 68 38 V48" fill="none" stroke="#1e1f22" stroke-width="11" stroke-linecap="round"/>
      <path class="lock-shackle" d="M32 48 V38 C32 22 68 22 68 38 V48" fill="none" style="stroke: var(--brand);" stroke-width="8" stroke-linecap="round"/>
      <rect x="22.5" y="44.5" width="55" height="45" rx="9" fill="#1e1f22"/>
      <rect x="24" y="46" width="52" height="42" rx="8" style="fill: var(--brand);"/>
      <path d="M36 58 L48 67 L36 76 Z" fill="#1e1f22"/>
      <path d="M52 58 L64 67 L52 76 Z" fill="#1e1f22"/>
    </svg>`;

  /** The ring in six parts, small gaps, round caps, starting at 12 o'clock. */
  function ringHtml() {
    const seg = CIRC / N - 9;
    const half = (4.5 / CIRC) * 360;
    let s = '<svg class="vault-step-ring" viewBox="0 0 120 120" aria-hidden="true">';
    for (let n = 0; n < N; n++) {
      s += `<circle cx="60" cy="60" r="${R}" fill="none" stroke-width="4"`
        + ` stroke-dasharray="${seg.toFixed(2)} ${(CIRC - seg).toFixed(2)}"`
        + ` transform="rotate(${(-90 + (n * 360) / N + half).toFixed(2)} 60 60)"/>`;
    }
    return s + '</svg>';
  }

  /** The lines under the title while unlocking. */
  function statusHtml() {
    return '<div class="vault-unlock-status">'
      + '<p class="vault-unlock-now" role="status" aria-live="polite"></p>'
      + '<p class="vault-unlock-sub"></p>'
      + '<p class="vault-unlock-slow">Still working…</p>'
      + '</div>';
  }

  /* ── The running display ─────────────────────────────────────────────── */

  let ctl = null;   // { el, t0, step, stepT0, label, timer }

  function part(sel) { return ctl ? ctl.el.querySelector(sel) : null; }

  function paintRing(doneUpTo, current) {
    const circles = ctl ? ctl.el.querySelectorAll('.vault-step-ring circle') : [];
    circles.forEach((c, n) => {
      c.setAttribute('class', n < doneUpTo ? 'done' : n === current ? 'cur' : '');
    });
  }

  function tick() {
    if (!ctl) return;
    const now = Date.now();
    const sub = part('.vault-unlock-sub');
    if (sub) sub.textContent = `Step ${ctl.step + 1} of ${N}, ${Math.max(0, Math.floor((now - ctl.t0) / 1000))} s so far`;
    const slow = part('.vault-unlock-slow');
    if (slow) slow.classList.toggle('on', now - ctl.stepT0 > SLOW_MS);
  }

  /**
   * Show the unlocking state on a lock screen element.
   * @param {Element} el  #vaultLockScreen
   * @param {{name: string, t0: number, step?: number, stepMs?: number}} o
   *        t0 is when Unlock was pressed (Date.now() clock)
   */
  function start(el, { name, t0, step = 0, stepMs = 0, height = 0 }) {
    if (ctl) clearInterval(ctl.timer);
    // The lock keeps its place: the block under it keeps the height it had
    // with the form, so nothing moves when the form goes, and the page after
    // the reload uses the same height (carried in the marker).
    const center = el.querySelector('.vault-lock-center');
    const h = Math.round(Number(height) || (center ? center.offsetHeight : 0));
    if (center && h > 0 && h < 4000) center.style.minHeight = `${h}px`;
    ctl = { el, name: name || 'Vault', t0: Number(t0) || Date.now(), step: -1, stepT0: Date.now(), label: '', timer: null, height: h };
    el.classList.add('unlocking');
    el.setAttribute('aria-busy', 'true');
    const title = el.querySelector('#vaultLockTitle');
    if (title) title.textContent = `Unlocking ${ctl.name}`;
    setStep(step, { stepMs, initial: true });
    ctl.timer = setInterval(tick, 250);
  }

  /** Move to step i (never back). stepMs: how long it has already run. */
  function setStep(i, { stepMs = 0, label = '', initial = false } = {}) {
    if (!ctl) return;
    i = Math.max(0, Math.min(N - 1, Math.trunc(Number(i)) || 0));
    if (i < ctl.step) return;
    const moved = i !== ctl.step;
    if (moved) {
      ctl.step = i;
      ctl.stepT0 = Date.now() - Math.max(0, Number(stepMs) || 0);
    }
    // The ring first: on the first paint of the page after the reload it is
    // already in place, with nothing fading or changing colour.
    paintRing(i, i);
    const text = `${label || STEPS[i]}…`;
    const now = part('.vault-unlock-now');
    if (now && (moved || text !== ctl.label)) {
      now.textContent = text;
      if (moved && !initial) {
        now.classList.remove('in');
        void now.offsetWidth;                       // restart the fade-in
        now.classList.add('in');
      }
    }
    ctl.label = text;
    tick();
  }

  /** Back to the plain lock screen (a failed or cancelled unlock). */
  function stop() {
    if (!ctl) return;
    clearInterval(ctl.timer);
    const el = ctl.el;
    ctl = null;
    el.classList.remove('unlocking');
    el.removeAttribute('aria-busy');
    const center = el.querySelector('.vault-lock-center');
    if (center) center.style.minHeight = '';
    el.querySelectorAll('.vault-step-ring circle').forEach(c => c.setAttribute('class', ''));
    const slow = el.querySelector('.vault-unlock-slow');
    if (slow) slow.classList.remove('on');
  }

  function active() { return !!ctl; }

  /** Before the unlock reloads the page: where the page should pick up. */
  function carryOver(name) {
    if (!ctl) return;
    try {
      sessionStorage.setItem(KEY, JSON.stringify({ step: RESUME_STEP, t0: ctl.t0, name: String(name || '').slice(0, 40), h: ctl.height }));
    } catch { /* no storage: the page loads as an ordinary unlocked start */ }
  }

  /* ── After the reload ────────────────────────────────────────────────── */

  function readMarker() {
    let m = null;
    try {
      m = JSON.parse(sessionStorage.getItem(KEY) || 'null');
      sessionStorage.removeItem(KEY);
    } catch { return null; }
    if (!m || typeof m !== 'object') return null;
    const step = Number(m.step);
    const t0 = Number(m.t0);
    if (!Number.isInteger(step) || step < 0 || step >= N || !Number.isFinite(t0)) return null;
    const age = Date.now() - t0;
    if (age < 0 || age > MAX_AGE_MS) return null;
    const h = Number(m.h);
    return { step, t0, name: typeof m.name === 'string' ? m.name.slice(0, 40) : '', h: Number.isFinite(h) && h > 0 && h < 4000 ? h : 0 };
  }

  const boot = readMarker();
  if (boot) document.documentElement.classList.add('vault-unlock-boot');
  let bootEl = null;

  /** Called by the one-line script at the top of <body>: the unlocking lock
   *  screen, there before the first paint. */
  function mountBoot() {
    if (!boot || bootEl || !document.body) return;
    const ov = document.createElement('div');
    ov.id = 'vaultLockScreen';
    ov.dataset.unlocking = 'boot';
    ov.tabIndex = -1;
    ov.setAttribute('role', 'dialog');
    ov.setAttribute('aria-modal', 'true');
    ov.setAttribute('aria-labelledby', 'vaultLockTitle');
    ov.innerHTML = `
      <div class="vault-lock-center">
        <div class="vault-lock-logo" aria-hidden="true">${LOCK_SVG}${ringHtml()}</div>
        <h1 class="vault-lock-title" id="vaultLockTitle"></h1>
        ${statusHtml()}
      </div>`;
    document.body.appendChild(ov);
    bootEl = ov;
    start(ov, { name: boot.name, t0: boot.t0, step: boot.step, height: boot.h });
  }

  function bootActive() { return !!(bootEl && bootEl.isConnected); }

  /** The page moved on: step 5 (pictures), or step 4's text while the server
   *  gets search ready ("preparing", with its own part N of M). */
  function bootStep(i, label) {
    if (!bootActive() || !ctl || ctl.el !== bootEl) return;
    setStep(i, { label });
  }

  function bootPreparing(index) {
    const steps = Number(index && index.steps) || 0;
    const step = Math.max(1, Math.min(steps, Number(index && index.step) || 0));
    bootStep(RESUME_STEP, steps ? `Getting search ready, part ${step} of ${steps}` : 'Getting search ready');
  }

  function unInert() {
    for (const n of Array.from(document.body.children)) if (n !== bootEl) n.inert = false;
  }

  /** The first screen of pictures is ready: lock out, library in. */
  function finishBoot() {
    if (!bootActive()) return;
    const ov = bootEl;
    if (ctl && ctl.el === ov) {
      clearInterval(ctl.timer);
      tick();
      paintRing(N, -1);
      ctl = null;
    }
    bootEl = null;
    const root = document.documentElement;
    root.classList.add('vault-reveal-from');
    root.classList.remove('vault-unlock-boot');
    unInert();
    void document.body.offsetWidth;               // start the library at 97%, see-through
    root.classList.add('vault-reveal');
    root.classList.remove('vault-reveal-from');
    ov.classList.add('vault-lock-leaving');
    let done = false;
    const end = () => {
      if (done) return;
      done = true;
      ov.remove();
      root.classList.remove('vault-reveal');
      window.dispatchEvent(new CustomEvent('vault:unlock-revealed'));
    };
    ov.addEventListener('transitionend', (e) => { if (e.target === ov && e.propertyName === 'opacity') end(); });
    setTimeout(end, 500);
  }

  /** The library turned out locked after all (locked again meanwhile): take the
   *  unlocking screen away so the ordinary lock screen can come up. */
  function cancelBoot() {
    if (!bootEl) return;
    if (ctl && ctl.el === bootEl) { clearInterval(ctl.timer); ctl = null; }
    const ov = bootEl;
    bootEl = null;
    document.documentElement.classList.remove('vault-unlock-boot');
    unInert();
    ov.remove();
  }

  /* The page after an unlock must never stay behind the unlocking screen with
     no way on. The library's own load takes it away when the first pictures
     are in, on an error (finishBoot) or when the library is locked again (the
     plain lock screen). Two more ways out, both on events, never on a timer
     (a slow drive can take a minute, and "Still working…" says so):
     - the server stops answering (Library's "Can't reach Vault"): the page
       comes in, so that notice and its Try again can be seen;
     - every script has run and the library load never started (a script
       failed): the page comes in as it is. */
  let loading = false;
  function noteLoading() { loading = true; }
  if (boot) {
    window.addEventListener('vault:server-state', (e) => {
      if (e && e.detail && e.detail.offline) finishBoot();
    });
    window.addEventListener('load', () => { if (!loading) finishBoot(); });
  }

  window.VaultUnlock = {
    STEPS, LOCK_SVG, SLOW_MS,
    ringHtml, statusHtml,
    start, setStep, stop, active, carryOver,
    mountBoot, bootActive, bootStep, bootPreparing, finishBoot, cancelBoot, noteLoading,
    get bootElement() { return bootEl; },
  };
})();
