/* =========================================================================
   SETTINGS › TOYS - the toys Vault knows, for the player and for Stage.

   One page (player-lib/settings.js draws it: RENDERERS.toys, wired by
   toysSettingsWire). The values are the Stage settings on the server
   (toyOn, toyDevice, toyMotors, toyMin, toyMax, toyLeadMs, toyFeel,
   toyKnown; lib/stage/settings.js), read and saved through Settings ›
   Stage's own code (player-lib/stage-settings-ui.js _stageSettings,
   _stageSettingsSave, _stageSettingsRead), so the two pages never disagree.
   player-lib/toy-link.js keeps the player's toy panel on the same values.

   The toy is connected in one place only: the toy button at the top right
   (player-lib/lovense/lovense-ui.js). This page has no address box: "Open
   toy setup" opens that panel.

   The page is built from a list of kinds of toy (TOY_KINDS). There is one,
   Lovense, so no tab strip is drawn; a second kind gets the strip.

   Toy names come from a device on the network: escaped wherever they are
   drawn (escapeHtml), and called Toy in privacy mode (as the Stage bar does).
   ========================================================================= */

const TOYS_RANGE_SAVE_MS = 400;     // Strength: saved this long after the last key or release (as the Stage bar)
const TOYS_LEAD_MAX = 400;          // Timing here goes to 400 ms, as the panel's Lead slider
let _toysTest = null;               // the last Test the toy: { kind, text }
let _toysTestWait = 0;              // too soon to ask again until then (Date.now ms): the server said so
let _toysTesting = false;
const _toysRangeTimers = new Map(); // a Strength save waiting, by toy id
let _toysListSig = '';              // what the toys list was drawn from (drawn again only when it changes)

const _toyRules = () => (typeof StageToy !== 'undefined' ? StageToy : null);
const _toysApi = () => (typeof LovenseApi !== 'undefined' && LovenseApi ? LovenseApi : null);
const _toysEsc = (s) => (typeof escapeHtml === 'function' ? escapeHtml(String(s == null ? '' : s))
  : String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'));
const _toysOwn = (o, k) => !!o && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, k);
const _toysPrivate = () => !!(typeof document !== 'undefined' && document.body && document.body.classList && document.body.classList.contains('pm-names'));

const TOYS_WORDS = Object.freeze({
  remote: 'Lovense Remote',
  none: 'No toy connected yet.',
  noneSub: 'Connect one with the toy button at the top right of Vault.',
  onSub: 'Connect and disconnect with the toy button at the top right of Vault. The address is typed there and nowhere else.',
  away: 'Lovense Remote is not connected in this tab.',
  awaySub: 'Stage keeps the toy you connected until you press Disconnect. Connect with the toy button at the top right of Vault.',
  open: 'Open toy setup',
  yours: 'Your toys',
  yoursNote: 'Each toy keeps its own motors and strength. One toy follows the beats at a time.',
  yoursNone: 'Your toys show here once one is connected with the toy button at the top right of Vault.',
  inUse: 'In use',
  use: 'Use this toy',
  forget: 'Forget',
  feelTiming: 'Feel and timing',
  feelTimingNote: 'The same for every toy.',
  feel: 'Feel',
  feelDesc: 'Energy keeps a soft hum between beats. Pulse gives one short hit on each beat.',
  timing: 'Timing',
  timingDesc: 'Sent this much early, so the toy is on the beat. Raise it if the toy feels late.',
  test: 'Test the toy',
  follow: 'Follow the beats on Stage',
  followDesc: 'While Stage plays, Vault itself talks to Lovense Remote, so the toy keeps going when this tab is in the background. The toy button on the Stage bar switches this too. Full Stage only.',
  playerNote: 'In the player, the Vibe button on the player bar turns the toy on, as before.',
  noPanel: 'Connect a toy with the toy button at the top right of Vault.',
});

/* ── What the page shows (pure, from the settings and the panel) ───────── */

/** The panel's state: connected, and the toys it lists ({ id, battery }). */
function _toysPanel() {
  const A = _toysApi();
  if (!A || !A.isConnected) return { connected: false, devices: [] };
  return { connected: true, devices: (Array.isArray(A.devices) ? A.devices : []).map(d => ({ id: d.id, battery: Number(d.battery) || 0 })) };
}

/**
 * The toys to draw, the one in use first: [{ id, name, model, motors, min,
 * max, active }]. The one in use shows the values in use (toyMotors,
 * toyMin, toyMax: the Stage bar may have just changed them).
 */
function _toysList(s) {
  const known = s && s.toyKnown && typeof s.toyKnown === 'object' ? s.toyKnown : {};
  const R = _toyRules();
  const st = R ? R.settingsOf(s) : { min: s.toyMin, max: s.toyMax };
  const list = Object.keys(known).filter(id => known[id] && typeof known[id] === 'object').map((id) => {
    const e = known[id];
    const active = id === s.toyDevice;
    return {
      id,
      name: typeof e.name === 'string' && e.name ? e.name : 'Toy',
      model: typeof e.model === 'string' ? e.model : '',
      motors: Array.isArray(active ? s.toyMotors : e.motors) ? (active ? s.toyMotors : e.motors).slice() : ['Vibrate'],
      min: active ? st.min : (Number.isInteger(e.min) ? e.min : 2),
      max: active ? st.max : (Number.isInteger(e.max) ? e.max : 20),
      active,
    };
  });
  return list.filter(t => t.active).concat(list.filter(t => !t.active));
}

/** A toy's motors to offer: the ones its model has (the panel's catalog), and any it already uses. */
function _toysMotorChoices(t) {
  const A = _toysApi();
  let cat = [];
  try { cat = A && typeof A.deviceActuators === 'function' ? (A.deviceActuators({ name: t.model || t.name }) || []) : []; } catch { cat = []; }
  const out = cat.filter(a => a && typeof a.verb === 'string').map(a => ({ verb: a.verb, label: typeof a.label === 'string' ? a.label : a.verb }));
  if (!out.length) out.push({ verb: 'Vibrate', label: 'Vibrate' });
  for (const m of t.motors) if (!out.some(a => a.verb === m)) out.push({ verb: m, label: m });
  return out;
}

/** The name to show: Toy in privacy mode (numbered when there are several). */
function _toysName(t, i, count) {
  if (_toysPrivate()) return count > 1 ? `Toy ${i + 1}` : 'Toy';
  return t.name;
}

/** The status card's words: { on, title, sub }. */
function _toysStatus(s, panel) {
  const n = panel.devices.length;
  if (panel.connected) return { on: true, title: `Lovense Remote is connected, ${n} ${n === 1 ? 'toy' : 'toys'}`, sub: TOYS_WORDS.onSub };
  const R = typeof ToyLink !== 'undefined' && ToyLink ? ToyLink.rules : null;
  const has = R ? R.hasToy(s) : (!!s.toyAddress || Object.keys(s.toyKnown || {}).length > 0);
  return has ? { on: false, title: TOYS_WORDS.away, sub: TOYS_WORDS.awaySub } : { on: false, title: TOYS_WORDS.none, sub: TOYS_WORDS.noneSub };
}

/* ── Markup ──────────────────────────────────────────────────────────── */

function _toysToyHtml(t, i, count, panel) {
  const R = _toyRules();
  const name = _toysEsc(_toysName(t, i, count));
  const dev = panel.devices.find(d => d.id === t.id);
  const batt = dev && dev.battery > 0 ? `${dev.battery}% battery` : '';
  const id = _toysEsc(t.id);
  const head = `<div class="toys-toy-head">
            <span class="toys-toy-mark" aria-hidden="true"></span>
            <span class="toys-toy-name">${name}</span>
            <span class="toys-toy-batt" data-toys-batt="${id}">${batt}</span>
            ${t.active ? `<span class="toys-inuse">${TOYS_WORDS.inUse}</span>`
    : `<span class="toys-toy-acts"><button type="button" class="settings-btn settings-btn-quiet" data-toys-use="${id}">${TOYS_WORDS.use}</button>
              <button type="button" class="stage-pic-link toys-forget" data-toys-forget="${id}" aria-label="${TOYS_WORDS.forget} ${name}">${TOYS_WORDS.forget}</button></span>`}
          </div>`;
  const motors = `<div class="toys-toy-row"><span class="toys-toy-l">Motors</span>
            <span class="stage-pic-chips toys-motors" role="group" aria-label="Motors of ${name}">${_toysMotorChoices(t).map(a => `<button type="button" class="stage-pic-chip" data-toys-motor="${_toysEsc(a.verb)}" data-toys-id="${id}" aria-pressed="${t.motors.includes(a.verb) ? 'true' : 'false'}">${_toysEsc(a.label)}</button>`).join('')}</span>
          </div>`;
  const strength = `<div class="toys-toy-row"><span class="toys-toy-l">Strength</span>
            <span class="stage-toy-strength" data-toy-strength data-toys-strength="${id}">${R ? R.rangeHtml({ min: t.min, max: t.max }) : ''}<span class="stage-toy-q" data-toy-range-words>${R ? R.strengthWords(t.min, t.max) : ''}</span></span>
          </div>`;
  return `<div class="toys-toy${t.active ? ' is-active' : ''}" data-toys-toy="${id}">${head}${motors}${strength}</div>`;
}

function _toysListHtml(s, panel) {
  const list = _toysList(s);
  if (!list.length) return `<p class="settings-note toys-none" data-toys-none>${TOYS_WORDS.yoursNone}</p>`;
  return list.map((t, i) => _toysToyHtml(t, i, list.length, panel)).join('');
}

/** What the toys list is drawn from: drawn again only when this changes. */
function _toysSig(s, panel) {
  return JSON.stringify([_toysList(s).map(t => [t.id, t.name, t.model, t.active, _toysMotorChoices(t).map(a => a.verb)]), _toysPrivate(), panel.connected]);
}

/** The Lovense kind: the four cards of the page. */
function _toysLovenseHtml(s) {
  const panel = _toysPanel();
  const st = _toysStatus(s, panel);
  const R = _toyRules();
  const cfg = R ? R.settingsOf(s) : { on: !!s.toyOn, leadMs: s.toyLeadMs, feel: s.toyFeel };
  const none = _toysList(s).length === 0;
  _toysListSig = _toysSig(s, panel);
  const status = settingsRowHtml({
    sfind: 'toysLovense', cls: 'toys-status',
    title: `<span class="toys-dot${st.on ? ' on' : ''}" data-toys-dot aria-hidden="true"></span><span data-toys-status>${_toysEsc(st.title)}</span>`,
    desc: `<span data-toys-status-sub>${_toysEsc(st.sub)}</span>`,
    control: `<button type="button" class="settings-btn" data-toys-open>${TOYS_WORDS.open}</button>`,
  });
  const yours = `<p class="settings-note toys-card-note">${TOYS_WORDS.yoursNote}</p>
        <div class="toys-list" data-toys-list>${_toysListHtml(s, panel)}</div>`;
  const feel = `<span class="stage-pic-chips" role="group" aria-label="${TOYS_WORDS.feel}">${[['energy', 'Energy'], ['pulse', 'Pulse']].map(([v, label]) => `<button type="button" class="stage-pic-chip" data-toys-feel="${v}" aria-pressed="${cfg.feel === v ? 'true' : 'false'}">${label}</button>`).join('')}</span>`;
  const timing = `<span class="stage-set-pair"><span class="settings-num-wrap">
          <input class="settings-num" type="number" min="0" max="${TOYS_LEAD_MAX}" step="10" data-toys-lead value="${Number(cfg.leadMs) || 0}" aria-label="How early each change is sent, in milliseconds">
          <span class="settings-num-unit">ms early</span></span>
        <button type="button" class="settings-btn settings-btn-quiet" data-toys-test>${TOYS_WORDS.test}</button></span>`;
  const feelCard = `<p class="settings-note toys-card-note">${TOYS_WORDS.feelTimingNote}</p>`
    + settingsRowHtml({ sfind: 'toysFeel', title: TOYS_WORDS.feel, desc: TOYS_WORDS.feelDesc, control: feel })
    + settingsRowHtml({ sfind: 'toysTiming', title: TOYS_WORDS.timing, desc: TOYS_WORDS.timingDesc, extra: '<span class="stage-toy-out" data-toys-test-out role="status"></span>', control: timing });
  const follow = settingsRowHtml({
    tag: 'label', sfind: 'toysFollow', title: TOYS_WORDS.follow, desc: TOYS_WORDS.followDesc,
    control: `<input type="checkbox" data-toys-on ${cfg.on ? 'checked' : ''}><span class="settings-switch" aria-hidden="true"></span>`,
  }) + `<p class="settings-note toys-note">${TOYS_WORDS.playerNote}</p>`;
  return settingsCardHtml({ sfind: 'toys', cls: 'toys-card', title: TOYS_WORDS.remote, body: status })
    + settingsCardHtml({ sfind: 'toysYours', cls: 'toys-card', title: TOYS_WORDS.yours, body: yours })
    + `<div data-toys-more${none ? ' hidden' : ''}>`
    + settingsCardHtml({ cls: 'toys-card', title: TOYS_WORDS.feelTiming, body: feelCard })
    + settingsCardHtml({ cls: 'toys-card', body: follow })
    + '</div>';
}

/*
 * The kinds of toy, each a tab once there is more than one. Only Lovense
 * today: no tab strip is drawn for one kind.
 */
const TOY_KINDS = [
  { id: 'lovense', label: 'Lovense', html: _toysLovenseHtml },
];

/** The Toys page. */
function toysSettingsHtml() {
  const s = typeof _stageSettings !== 'undefined' ? _stageSettings : {};
  const kinds = TOY_KINDS;
  if (kinds.length === 1) return `<div class="toys-page" data-toys-page>${kinds[0].html(s)}</div>`;
  const strip = `<div class="settings-seg toys-kinds" role="tablist" aria-label="Kind of toy">${kinds.map((k, i) => `
          <button type="button" class="settings-seg-btn" role="tab" id="toysKind-${k.id}" aria-controls="toysKindPanel-${k.id}" aria-selected="${i === 0}" tabindex="${i === 0 ? 0 : -1}">${_toysEsc(k.label)}</button>`).join('')}</div>`;
  return `<div class="toys-page" data-toys-page>${strip}${kinds.map((k, i) => `<div role="tabpanel" id="toysKindPanel-${k.id}" aria-labelledby="toysKind-${k.id}"${i === 0 ? '' : ' hidden'}>${k.html(s)}</div>`).join('')}</div>`;
}

/* ── Painting (after a save, a read, a change heard, the panel connecting) ── */

/** Put the values into the page in place; the toys list is drawn again only when the toys themselves changed. */
function toysSettingsPaint(root) {
  if (!root || !root.querySelector || !root.querySelector('[data-toys-page]')) return;
  const s = typeof _stageSettings !== 'undefined' ? _stageSettings : {};
  const R = _toyRules();
  const panel = _toysPanel();
  const st = _toysStatus(s, panel);
  const title = root.querySelector('[data-toys-status]');
  if (title) title.textContent = st.title;
  const sub = root.querySelector('[data-toys-status-sub]');
  if (sub) sub.textContent = st.sub;
  const dot = root.querySelector('[data-toys-dot]');
  if (dot && dot.classList) dot.classList.toggle('on', st.on);
  const list = root.querySelector('[data-toys-list]');
  const sig = _toysSig(s, panel);
  const active = typeof document !== 'undefined' ? document.activeElement : null;
  const holding = !!(list && active && list.contains && list.contains(active) && active.dataset && active.dataset.toyRange);
  if (list && sig !== _toysListSig && !holding) {
    _toysListSig = sig;
    list.innerHTML = _toysListHtml(s, panel);
  } else if (list) {
    for (const t of _toysList(s)) {
      const sel = (a) => `[${a}="${t.id}"]`;   // ids are plain tokens (lib/toys/lovense-remote.js cleanId)
      root.querySelectorAll(`[data-toys-id="${t.id}"][data-toys-motor]`).forEach((b) => b.setAttribute('aria-pressed', t.motors.includes(b.dataset.toysMotor) ? 'true' : 'false'));
      const box = root.querySelector(`${sel('data-toys-strength')} [data-toy-range-box]`);
      if (box && R && !(box.contains && box.contains(active))) {
        const lo = box.querySelector('[data-toy-range="min"]');
        const hi = box.querySelector('[data-toy-range="max"]');
        if (lo && hi) { lo.value = String(t.min); hi.value = String(t.max); R.rangeSync(box, 'max'); }
      }
      const batt = root.querySelector(sel('data-toys-batt'));
      if (batt) { const d = panel.devices.find(x => x.id === t.id); batt.textContent = d && d.battery > 0 ? `${d.battery}% battery` : ''; }
    }
  }
  const more = root.querySelector('[data-toys-more]');
  if (more) more.hidden = _toysList(s).length === 0;
  const cfg = R ? R.settingsOf(s) : { on: !!s.toyOn, leadMs: s.toyLeadMs, feel: s.toyFeel };
  root.querySelectorAll('[data-toys-feel]').forEach((b) => b.setAttribute('aria-pressed', b.dataset.toysFeel === cfg.feel ? 'true' : 'false'));
  const lead = root.querySelector('[data-toys-lead]');
  if (lead && active !== lead) lead.value = String(cfg.leadMs);
  const on = root.querySelector('[data-toys-on]');
  if (on) on.checked = cfg.on;
  const out = root.querySelector('[data-toys-test-out]');
  if (out) {
    out.textContent = _toysTest ? _toysTest.text : '';
    if (out.classList) {
      out.classList.toggle('ok', !!_toysTest && _toysTest.kind === 'ok');
      out.classList.toggle('bad', !!_toysTest && _toysTest.kind !== 'ok' && _toysTest.kind !== 'busy');
    }
  }
  const testBtn = root.querySelector('[data-toys-test]');
  if (testBtn) testBtn.disabled = _toysTesting || Date.now() < _toysTestWait;
}

/* ── Actions ─────────────────────────────────────────────────────────── */

const _toysSave = (patch, root) => (typeof _stageSettingsSave === 'function' ? _stageSettingsSave(patch, root) : Promise.resolve());

/** A toy's motors changed: the keys in use for the toy in use, its entry for any other. */
function _toysMotorsPatch(s, id, motors) {
  if (id === s.toyDevice) return { toyMotors: motors };
  return { toyKnown: { [id]: { motors } } };
}

/** A toy's Strength changed: the keys in use for the toy in use, its entry for any other. */
function _toysStrengthPatch(s, id, min, max) {
  if (id === s.toyDevice) return { toyMin: min, toyMax: max };
  return { toyKnown: { [id]: { min, max } } };
}

/** "Open toy setup": Settings closes, the panel at the top right opens (or where it is, said). */
function _toysOpenSetup() {
  const ui = typeof LovenseUI !== 'undefined' && LovenseUI ? LovenseUI : null;
  if (!ui || (typeof ui.available === 'function' && !ui.available())) {
    if (typeof showToast === 'function') showToast(TOYS_WORDS.noPanel);
    return;
  }
  if (typeof vaultCloseSettings === 'function') vaultCloseSettings();
  ui.openPanel();
}

/** POST the test route; { status, body } (status 0: Vault did not answer). */
async function _toysTestPost() {
  try {
    const r = await fetch('/api/stage/toy/test', { method: 'POST' });
    const data = await r.json().catch(() => ({}));
    return { status: r.status, body: data && typeof data === 'object' ? data : {} };
  } catch {
    return { status: 0, body: { error: 'Vault did not answer. Check that it is still running, then try again.' } };
  }
}

/** Test the toy: one short buzz on the toy in use, and what came back in plain words. */
async function _toysTestRun(root) {
  const R = _toyRules();
  if (!R || _toysTesting || Date.now() < _toysTestWait) return;
  _toysTesting = true;
  _toysTest = { kind: 'busy', text: 'Testing…' };
  toysSettingsPaint(root);
  const res = await _toysTestPost();
  _toysTesting = false;
  _toysTest = R.testOutcome(res.status, res.body);
  if (_toysTest.kind === 'wait') {
    _toysTestWait = Date.now() + _toysTest.waitMs;
    setTimeout(() => toysSettingsPaint(root), Math.max(0, _toysTest.waitMs) + 50);
  }
  toysSettingsPaint(root);
}

function _toysClick(root, e) {
  const s = _stageSettings;
  if (e.target.closest('[data-toys-open]')) { _toysOpenSetup(); return true; }
  if (e.target.closest('[data-toys-test]')) { _toysTestRun(root); return true; }
  const use = e.target.closest('[data-toys-use]');
  if (use) { if (use.dataset.toysUse !== s.toyDevice) _toysSave({ toyDevice: use.dataset.toysUse }, root); return true; }
  const forget = e.target.closest('[data-toys-forget]');
  if (forget) {
    const id = forget.dataset.toysForget;
    if (id !== s.toyDevice && _toysOwn(s.toyKnown, id)) _toysSave({ toyKnown: { [id]: null } }, root);
    return true;
  }
  const motor = e.target.closest('[data-toys-motor]');
  if (motor) {
    const id = motor.dataset.toysId;
    const t = _toysList(s).find(x => x.id === id);
    if (!t) return true;
    const verb = motor.dataset.toysMotor;
    const next = t.motors.includes(verb) ? t.motors.filter(m => m !== verb) : t.motors.concat(verb);
    // Never none: the last motor on stays on.
    if (next.length && next.length <= 4) _toysSave(_toysMotorsPatch(s, id, next), root);
    return true;
  }
  const feel = e.target.closest('[data-toys-feel]');
  if (feel) { if (feel.dataset.toysFeel !== s.toyFeel) _toysSave({ toyFeel: feel.dataset.toysFeel }, root); return true; }
  return false;
}

/** Wire the page drawn into root (settings.js calls this after drawing it). */
function toysSettingsWire(root) {
  if (!root) return;
  // The Settings body is one element for every page: one set of listeners on it, ever.
  if (!root._toysWired) {
    root._toysWired = true;
    root.addEventListener('click', (e) => {
      if (!e.target || !e.target.closest || !e.target.closest('[data-toys-page]')) return;
      _toysClick(root, e);
    });
    // Strength: each end moves on its own and never passes the other; saved once things rest.
    root.addEventListener('input', (e) => {
      const r = e.target && e.target.closest && e.target.closest('[data-toys-strength] [data-toy-range]');
      if (r && _toyRules()) _toyRules().rangeSync(r.closest('[data-toy-range-box]'), r.dataset.toyRange);
    });
    root.addEventListener('change', (e) => {
      const t = e.target;
      if (!t || !t.closest) return;
      const r = t.closest('[data-toys-strength] [data-toy-range]');
      if (r && _toyRules()) {
        const holder = r.closest('[data-toys-strength]');
        const id = holder.dataset.toysStrength;
        const box = r.closest('[data-toy-range-box]');
        const which = r.dataset.toyRange;
        _toyRules().rangeSync(box, which);
        clearTimeout(_toysRangeTimers.get(id));
        _toysRangeTimers.set(id, setTimeout(() => {
          _toysRangeTimers.delete(id);
          const v = _toyRules().rangeSync(box, which);
          const now = _toysList(_stageSettings).find(x => x.id === id);
          if (now && (v.min !== now.min || v.max !== now.max)) _toysSave(_toysStrengthPatch(_stageSettings, id, v.min, v.max), root);
        }, TOYS_RANGE_SAVE_MS));
        return;
      }
      if (t.closest('[data-toys-on]')) { _toysSave({ toyOn: !!t.checked }, root); return; }
      if (t.closest('[data-toys-lead]')) {
        const v = typeof _stNumValue === 'function' ? _stNumValue(t.value, 0, TOYS_LEAD_MAX) : null;
        // Cleared or not a number: the value it had comes back, nothing saved.
        if (v === null) { t.value = String(_stageSettings.toyLeadMs); return; }
        t.value = String(v);
        if (v !== _stageSettings.toyLeadMs) _toysSave({ toyLeadMs: v }, root);
      }
    });
  }
  // Drawn from what this page last had, then read again each time it shows.
  if (typeof _stageSettingsRead === 'function') _stageSettingsRead(root);
}

// The panel at the top right connected, disconnected or changed toys: the page follows.
if (typeof window !== 'undefined' && window && typeof window.addEventListener === 'function') {
  window.addEventListener('vault:lovense-change', () => {
    const root = typeof document !== 'undefined' && document.getElementById ? document.getElementById('settingsBody') : null;
    if (root) toysSettingsPaint(root);
  });
}
