/* =========================================================================
   STAGE TOY - the words and markup for "Toy on Stage": the Stage bar's toy
   menu (player-lib/stage-control.js toyMenu) and Settings › Toys
   (player-lib/toys-settings-ui.js). While mpv Stage plays, the SERVER
   keeps the toy in step with the beats (lib/toys/stage-driver.js) and talks
   to the Lovense Remote app; the page only shows what it reports and saves
   the settings. No network here; the DOM only in rangeSync, on elements it
   is handed.

   - reportOf(r)        a toy report as the server sends it, or null
   - ownsToy(r)         the report says Stage drives the toy (the player's
                        own loop stays quiet then, lovense-sync.js)
   - menuHtml(o)        the Stage bar's menu, every state
   - rangeHtml(o)       the two-ended Strength control (menu and Settings)
   - rangeSync(box, k)  keep its two ends apart and its words current
   - testOutcome        what the test route said, in words

   The toy is connected with the toy button at the top right only
   (player-lib/lovense/lovense-ui.js); player-lib/toy-link.js saves it for Stage.

   Every name and error text that comes from the server is untrusted: it is
   escaped here, or set with textContent by the caller.
   ========================================================================= */

const StageToy = (() => {
  const STATES = Object.freeze(['nosetup', 'off', 'connecting', 'unreachable', 'ready', 'finding', 'nobeats', 'paused', 'following']);
  const WHY = Object.freeze(['noanswer', 'notlovense', 'notoy']);
  // The motors the server knows (lib/toys/lovense-remote.js ACTIONS).
  const MOTORS = Object.freeze(['Vibrate', 'Vibrate1', 'Vibrate2', 'Rotate', 'Pump', 'Thrusting', 'Oscillate', 'Fingering']);
  const DEFAULT_PORT = 20010;
  const MAX = 20;                       // the strongest strength there is
  const DEFAULTS = Object.freeze({ toyOn: false, toyMin: 2, toyMax: 20, toyLeadMs: 120, toyFeel: 'energy' });
  const FEELS = Object.freeze([['energy', 'Energy'], ['pulse', 'Pulse']]);
  const PRIVACY_NAME = 'Toy';

  const WORDS = Object.freeze({
    title: 'Toy on Stage',
    noSetup: 'Connect a toy with the toy button at the top right of Vault.',
    follow: 'Follow the beats on Stage',
    strength: 'Strength',
    feel: 'Feel',
    pause: 'Pause the toy', pauseSub: 'the file keeps playing',
    resume: 'Start the toy again',
    retry: 'Try again',
    finding: 'Finding the beats',
    findingNote: 'The toy starts when the beats are found.',
    noBeats: 'No beats found in this file, so the toy rests.',
    beatsFailed: 'The beats could not be found for this file.',
    note: 'The toy stops when Stage is paused, on Hold or closed.',
  });
  // The status row's quiet words, by state.
  const SUB = Object.freeze({
    connecting: 'looking for it', unreachable: 'not reachable', off: 'off',
    ready: 'connected', finding: 'connected', nobeats: 'connected', paused: 'connected', following: 'connected',
  });
  // Said as the status row's tooltip while the app cannot be reached.
  const WHY_WORDS = Object.freeze({
    noanswer: 'Nothing answered at the address the toy was connected at.',
    notlovense: 'Something answered at that address, but not the Lovense Remote app.',
    notoy: 'The Lovense Remote app answered, but the toy is not connected to it.',
  });

  const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const int = (v, lo, hi, d) => (Number.isInteger(v) && v >= lo && v <= hi ? v : d);

  /** A toy report ({ type:'toy', state, name, beats?, why? }) checked field by field, or null. */
  function reportOf(r) {
    if (!r || typeof r !== 'object' || !STATES.includes(r.state)) return null;
    const out = { state: r.state, name: typeof r.name === 'string' ? r.name : '' };
    if (r.beats && typeof r.beats === 'object') {
      const p = Math.round(Number(r.beats.progress));
      out.beats = { status: typeof r.beats.status === 'string' ? r.beats.status : '', progress: Number.isFinite(p) ? Math.min(100, Math.max(0, p)) : 0 };
    }
    if (WHY.includes(r.why)) out.why = r.why;
    return out;
  }

  /** Stage drives the toy: a report whose state is anything but not set up or off. */
  const ownsToy = (r) => { const x = reportOf(r); return !!x && x.state !== 'nosetup' && x.state !== 'off'; };

  /** The toy's settings for the menu and Settings, every value in range (min never above max). */
  function settingsOf(s) {
    const src = s && typeof s === 'object' ? s : {};
    const max = int(src.toyMax, 0, MAX, DEFAULTS.toyMax);
    const min = Math.min(max, int(src.toyMin, 0, MAX, DEFAULTS.toyMin));
    return {
      on: src.toyOn === true, min, max,
      leadMs: int(src.toyLeadMs, 0, 1000, DEFAULTS.toyLeadMs),
      feel: FEELS.some(([v]) => v === src.toyFeel) ? src.toyFeel : DEFAULTS.toyFeel,
    };
  }

  /** "2 to 14 of 20" */
  const strengthWords = (min, max) => `${min} to ${max} of ${MAX}`;

  /**
   * The two-ended Strength control: two range inputs over one track (each
   * end its own slider, so the arrow keys, Home and End work), the part
   * between them filled. Saved on release (change), never on each move.
   */
  function rangeHtml({ min, max, disabled = false } = {}) {
    const lo = int(min, 0, MAX, DEFAULTS.toyMin);
    const hi = Math.max(lo, int(max, 0, MAX, DEFAULTS.toyMax));
    const off = disabled ? ' disabled' : '';
    const top = lo === hi && lo > MAX / 2 ? ' toy-range-lo-top' : '';
    return `<span class="toy-range${top}" role="group" aria-label="${esc(`${WORDS.strength}, ${strengthWords(lo, hi)}`)}" data-toy-range-box>`
      + `<span class="toy-range-track" aria-hidden="true"><span class="toy-range-fill" style="left: ${(lo / MAX) * 100}%; width: ${((hi - lo) / MAX) * 100}%"></span></span>`
      + `<input type="range" class="toy-range-in toy-range-lo" min="0" max="${MAX}" step="1" value="${lo}" aria-label="Lowest strength" aria-valuetext="${lo} of ${MAX}" data-toy-range="min"${off}>`
      + `<input type="range" class="toy-range-in toy-range-hi" min="0" max="${MAX}" step="1" value="${hi}" aria-label="Highest strength" aria-valuetext="${hi} of ${MAX}" data-toy-range="max"${off}>`
      + '</span>';
  }

  /**
   * One end of a Strength control moved (which: 'min' | 'max'): the other end
   * is never passed (the moved one stops at it), the fill and the words
   * follow. box: the [data-toy-range-box]; its words are the
   * [data-toy-range-words] in the same [data-toy-strength]. Returns { min, max }.
   */
  function rangeSync(box, which) {
    const lo = box.querySelector('[data-toy-range="min"]');
    const hi = box.querySelector('[data-toy-range="max"]');
    let a = Math.round(Number(lo.value)) || 0;
    let b = Math.round(Number(hi.value)) || 0;
    if (a > b) {
      if (which === 'max') b = a; else a = b;
      lo.value = String(a);
      hi.value = String(b);
    }
    lo.setAttribute('aria-valuetext', `${a} of ${MAX}`);
    hi.setAttribute('aria-valuetext', `${b} of ${MAX}`);
    const fill = box.querySelector('.toy-range-fill');
    if (fill) { fill.style.left = `${(a / MAX) * 100}%`; fill.style.width = `${((b - a) / MAX) * 100}%`; }
    // Both ends at the top: the low end is drawn over the high one, so it can still be dragged down.
    if (box.classList) box.classList.toggle('toy-range-lo-top', a === b && a > MAX / 2);
    box.setAttribute('aria-label', `${WORDS.strength}, ${strengthWords(a, b)}`);
    const holder = box.closest ? box.closest('[data-toy-strength]') : null;
    const words = holder ? holder.querySelector('[data-toy-range-words]') : null;
    if (words) words.textContent = strengthWords(a, b);
    return { min: a, max: b };
  }

  const SPIN_SVG = '<svg class="sm-spin" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke-width="2.6" stroke-linecap="round" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="8" stroke="rgba(255,255,255,0.18)"></circle><path d="M12 4a8 8 0 0 1 8 8" stroke="currentColor"></path></svg>';
  const RETRY_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M20 11a8 8 0 1 0-2.3 5.7"></path><path d="M20 4v7h-7"></path></svg>';
  const PAUSE_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M9 5v14M15 5v14"></path></svg>';
  const PLAY_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" stroke="none" aria-hidden="true" focusable="false"><path d="M7 4.5v15l12-7.5z"></path></svg>';

  /**
   * The Stage bar's toy menu (stage-control.js toyMenu), as markup.
   * report:      the server's toy report (reportOf), never null here
   * settings:    the Stage settings this page has (toyOn, toyMin, toyMax, toyFeel)
   * namesHidden: privacy mode: the toy is called Toy, whatever the report says
   */
  function menuHtml({ report = null, settings = null, namesHidden = false } = {}) {
    const r = reportOf(report) || { state: 'connecting', name: '' };
    const st = settingsOf(settings);
    const state = r.state;
    const name = namesHidden || !r.name ? PRIVACY_NAME : r.name;
    const bad = state === 'unreachable';
    const dot = bad ? 'bad' : state === 'off' ? 'off' : state === 'connecting' ? 'wait' : 'ok';
    const sub = SUB[state] || '';
    const tip = bad && r.why ? ` title="${esc(WHY_WORDS[r.why])}"` : '';
    let html = `<div class="sm-h">${esc(WORDS.title)}</div>`
      + `<div class="tm-status" role="status"${tip}><span class="tm-dot tm-dot-${dot}" aria-hidden="true"></span>`
      + `<span class="tm-name">${esc(name)}</span><span class="tm-sub${bad ? ' tm-sub-bad' : ''}">${esc(sub)}</span></div>`;
    const retry = `<button type="button" role="menuitem" aria-label="${esc(WORDS.retry)}" data-toy-act="retry"><span class="sm-check tm-ic" aria-hidden="true">${RETRY_SVG}</span><span class="sm-l">${esc(WORDS.retry)}</span></button>`;
    // What this state adds under the status row.
    if (bad) html += retry;
    if (state === 'finding') {
      const pct = r.beats ? r.beats.progress : 0;
      html += `<button type="button" role="menuitem" class="sm-busy" aria-disabled="true" aria-busy="true" aria-label="${esc(WORDS.finding)}, ${pct} percent" data-toy-finding>`
        + `<span class="sm-busy-line"><span class="sm-check" aria-hidden="true">${SPIN_SVG}</span><span class="sm-l">${esc(WORDS.finding)}</span><span class="sm-s sm-pct">${pct}%</span></span>`
        + `<span class="sm-bar" role="progressbar" aria-label="${esc(WORDS.finding)}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><span class="sm-bar-fill" style="width: ${pct}%"></span></span></button>`
        + `<div class="sm-note sm-make-note">${esc(WORDS.findingNote)}</div>`;
    }
    if (state === 'nobeats') {
      const failed = r.beats && r.beats.status === 'error';
      html += `<div class="sm-note tm-quiet" data-toy-nobeats="${failed ? 'error' : 'nobeats'}">${esc(failed ? WORDS.beatsFailed : WORDS.noBeats)}</div>`;
      if (failed) html += retry;
    }
    // The rows: dimmed and out of reach while the app cannot be reached.
    const dis = bad ? ' disabled aria-disabled="true"' : '';
    const sw = `<button type="button" role="menuitemcheckbox" aria-checked="${st.on ? 'true' : 'false'}" aria-label="${esc(WORDS.follow)}" data-toy-act="follow"${dis}>`
      + `<span class="sm-check" aria-hidden="true"></span><span class="sm-l">${esc(WORDS.follow)}</span><span class="tm-switch${st.on ? ' on' : ''}" aria-hidden="true"><i></i></span></button>`;
    const strength = `<div class="tm-strength" data-toy-strength><span class="tm-row-h"><span>${esc(WORDS.strength)}</span><span class="tm-q" data-toy-range-words>${strengthWords(st.min, st.max)}</span></span>`
      + `${rangeHtml({ min: st.min, max: st.max, disabled: bad })}</div>`;
    const feel = `<div class="tm-feel"><span class="tm-feel-l" id="stageToyFeelL">${esc(WORDS.feel)}</span><span class="tm-pills" role="group" aria-labelledby="stageToyFeelL">`
      + FEELS.map(([v, label]) => `<button type="button" class="tm-pill" aria-pressed="${st.feel === v ? 'true' : 'false'}" data-toy-feel="${v}"${dis}>${label}</button>`).join('')
      + '</span></div>';
    // Pause: only while the toy is on for Stage (nothing to pause while off).
    const pauseOff = bad || state === 'off' ? ' disabled aria-disabled="true"' : '';
    const pause = state === 'paused'
      ? `<button type="button" role="menuitem" aria-label="${esc(WORDS.resume)}" data-toy-act="resume"${pauseOff}><span class="sm-check tm-ic" aria-hidden="true">${PLAY_SVG}</span><span class="sm-l">${esc(WORDS.resume)}</span></button>`
      : `<button type="button" role="menuitem" aria-label="${esc(`${WORDS.pause}, ${WORDS.pauseSub}`)}" data-toy-act="pause"${pauseOff}><span class="sm-check tm-ic" aria-hidden="true">${PAUSE_SVG}</span><span class="sm-l">${esc(WORDS.pause)}</span><span class="sm-s tm-s">${esc(WORDS.pauseSub)}</span></button>`;
    const rows = `${sw}${strength}${feel}<div class="sm-sep"></div>${pause}`;
    html += bad ? `<div class="tm-dim" aria-disabled="true">${rows}</div>` : rows;
    html += `<div class="sm-sep"></div><div class="sm-note tm-note">${esc(WORDS.note)}</div>`;
    return html;
  }

  const secondsText = (ms) => { const s = Math.max(1, Math.ceil((Number(ms) || 0) / 1000)); return s === 1 ? '1 second' : `${s} seconds`; };
  const waitWords = (ms) => `Wait ${secondsText(ms)}, then try again.`;
  const serverWords = (body, d) => (body && typeof body.error === 'string' && body.error.trim() ? body.error.trim() : d);

  // The test buzz's answers, in plain words (POST /api/stage/toy/test codes).
  const TEST_WORDS = Object.freeze({
    UNREACHABLE: 'Nothing answered at the toy’s address. Check that the Lovense Remote app is open.',
    NOT_LOVENSE: 'Something answered at the toy’s address, but not the Lovense Remote app.',
    NO_TOYS: 'The Lovense Remote app answered, but no toy is connected to it.',
    NOTOY: 'The toy in use is not connected to the Lovense Remote app.',
    NOSETUP: 'Connect a toy first with the toy button at the top right of Vault.',
    FOLLOWING: 'The toy is busy following a file on Stage.',
    NO_STRENGTH: 'The strongest strength is 0, so the toy would not move.',
    BUSY: 'Vault is already talking to the toy app. Try again in a moment.',
    VAULT_LOCKED: 'Vault is locked. Unlock it first.',
  });

  /** What POST /api/stage/toy/test said: { kind: 'ok' | 'bad' | 'wait', text, waitMs? }. */
  function testOutcome(status, body) {
    const b = body && typeof body === 'object' ? body : {};
    if (status === 200 && b.ok === true) return { kind: 'ok', text: 'The toy buzzed.' };
    if (status === 429 && b.code === 'SLOW_DOWN') { const waitMs = Number(b.retryAfterMs) > 0 ? Number(b.retryAfterMs) : 3000; return { kind: 'wait', waitMs, text: waitWords(waitMs) }; }
    if (status === 429) { const waitMs = Number(b.retryAfterMs) > 0 ? Number(b.retryAfterMs) : 3000; return { kind: 'wait', waitMs, text: TEST_WORDS.BUSY }; }
    if (status === 423) return { kind: 'bad', text: TEST_WORDS.VAULT_LOCKED };
    if (TEST_WORDS[b.code]) return { kind: 'bad', text: TEST_WORDS[b.code] };
    return { kind: 'bad', text: serverWords(b, 'The test could not run. Check that Vault is still running.') };
  }

  return {
    STATES, WHY, MOTORS, DEFAULT_PORT, MAX, DEFAULTS, WORDS, PRIVACY_NAME, TEST_WORDS,
    esc, reportOf, ownsToy, settingsOf, strengthWords, rangeHtml, rangeSync, menuHtml,
    testOutcome, waitWords,
  };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = StageToy;
if (typeof window !== 'undefined') window.StageToy = StageToy;
