/* =========================================================================
   TOY LINK - one toy setup for the player and Stage.

   The toy is connected in one place: the toy button at the top right
   (player-lib/lovense/lovense-ui.js, the browser talks to the Lovense
   Remote app). The server drives the same toy on Stage
   (lib/toys/stage-driver.js) from the Stage settings (toyAddress, toyPort,
   toyDevice, toyMotors, toyMin, toyMax, toyLeadMs, toyFeel, toyKnown;
   lib/stage/settings.js). This file keeps the two in step:

   Panel to server (POST /api/stage/settings, only ever after a gesture in
   the panel):
     connected     a connect the user asked for succeeded: the address, the
                   port, the toy in use and every toy the app listed
     deviceChanged the Device radio: toyDevice follows
     motorsChanged a Motors checkbox: that toy's motors
     cfgChanged    Min, Max, Lead, Mode (sliders wait TOY_LINK_SAVE_MS)
     disconnected  the Disconnect button, and only it: the address is
                   cleared, so Stage has no toy. A page unload, another tab
                   taking the toy, a failed or dropped connect never clear it:
                   the toy is remembered until you disconnect.
   Server to panel (heard): the values that differ are written into the
   player's own copies (LovenseSync.saveCfg, the toy's motors in
   LovenseApi), and the panel and Settings › Toys repaint. A value heard is
   never answered with a save, and a save only carries what differs from
   what the server has, so nothing echoes back and forth.

   Which side wins: the server, for a toy it knows. The player's own values
   only seed a toy the server has never seen (and Feel and Timing only when
   the server had no toy at all).

   A save refused because Vault is locked, or not answered, is kept quietly
   and tried again with the next change: no toast, no retry loop. A save the
   server says is wrong (400) is dropped. The player's own sync (what it
   sends to the toy, and when) is not touched here.

   The decisions are pure functions (ToyLink.rules, tested on their own);
   the wiring below them talks to the page.
   ========================================================================= */

const ToyLink = (() => {
  const PORT = 20010;                    // the Lovense Remote app's http port, as the panel uses it
  const SAVE_MS = 400;                   // sliders: saved this long after the last move (as TOY_RANGE_SAVE_MS)
  const MAX_KNOWN = 16;                  // lib/stage/settings.js TOY_KNOWN_MAX
  const TEXT_MAX = 160;                  // a longer name is cut here (the server refuses longer, and keeps 40)
  const MOTORS = Object.freeze(['Vibrate', 'Vibrate1', 'Vibrate2', 'Rotate', 'Pump', 'Thrusting', 'Oscillate', 'Fingering']);
  const MAX_MOTORS = 4;
  const FEELS = Object.freeze(['energy', 'pulse']);
  const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
  const RESERVED = new Set(['__proto__', 'constructor', 'prototype']);
  const TOY_KEYS = Object.freeze(['toyAddress', 'toyPort', 'toyDevice', 'toyMotors', 'toyMin', 'toyMax', 'toyLeadMs', 'toyFeel', 'toyKnown']);

  const own = (o, k) => !!o && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, k);
  const idOk = (v) => typeof v === 'string' && ID_RE.test(v) && !RESERVED.has(v);
  const intIn = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
  const text = (v) => (typeof v === 'string' ? v.slice(0, TEXT_MAX) : '');
  // A name as the server keeps it (lib/toys/lovense-remote.js cleanName): controls,
  // direction and zero-width marks and < > & " ' ` gone, spaces collapsed, at most 40.
  // Built from code points, so no invisible character sits in this file.
  const UNSAFE_RANGES = [[0x00, 0x1f], [0x7f, 0x9f], [0x200b, 0x200f], [0x2028, 0x202e], [0x2060, 0x2069], [0xfeff, 0xfeff]];
  const hex4 = (n) => `\\u${n.toString(16).padStart(4, '0')}`;
  const UNSAFE = new RegExp(`[${UNSAFE_RANGES.map(([a, b]) => `${hex4(a)}-${hex4(b)}`).join('')}<>&"'\`]+`, 'g');
  const cleanText = (v) => Array.from(text(v).replace(UNSAFE, ' ').replace(/\s+/g, ' ').trim()).slice(0, 40).join('').trim();
  const sameList = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => x === b[i]);
  /** The motors to keep: those the server knows, each once, at most four; null when none is left. */
  function motorsOf(list) {
    const out = [];
    if (Array.isArray(list)) for (const m of list) if (MOTORS.includes(m) && !out.includes(m) && out.length < MAX_MOTORS) out.push(m);
    return out.length ? out : null;
  }
  const knownOf = (server) => (server && server.toyKnown && typeof server.toyKnown === 'object' && !Array.isArray(server.toyKnown) ? server.toyKnown : {});
  /** The server has a toy: an address, or a toy it knows (Disconnect keeps those). */
  const hasToy = (server) => !!(server && typeof server.toyAddress === 'string' && server.toyAddress) || Object.keys(knownOf(server)).length > 0;

  /* ── Pure decisions ─────────────────────────────────────────────────── */

  /**
   * After a connect: what to save. o.server: the server's settings now;
   * o.ip; o.devices: LovenseApi.devices ([{ id, name, nickname }]);
   * o.activeId: the panel's toy; o.cfg: LovenseSync.cfg; o.motorsOf(device):
   * the motors the player drives for it. { patch, adopt }: patch holds only
   * what differs from the server (null when nothing does); adopt: a toy the
   * panel should switch to (the server's toy in use, when the app lists it).
   */
  function connectPatch({ server = {}, ip = '', devices = [], activeId = null, cfg = {}, motorsOf: motorsFor = () => null } = {}) {
    const patch = {};
    const known = knownOf(server);
    const list = (Array.isArray(devices) ? devices : []).filter(d => d && idOk(d.id));
    if (typeof ip === 'string' && ip && server.toyAddress !== ip) patch.toyAddress = ip;
    if (server.toyPort !== PORT) patch.toyPort = PORT;
    // The toy in use: the server's when the app lists it (the server wins), else the panel's.
    let adopt = null;
    let device = null;
    if (idOk(server.toyDevice) && list.some(d => d.id === server.toyDevice)) {
      device = server.toyDevice;
      if (activeId !== device) adopt = device;
    } else if (idOk(activeId) && list.some(d => d.id === activeId)) device = activeId;
    if (device && server.toyDevice !== device) patch.toyDevice = device;
    // Every toy listed: known ones keep their values (only a new name is
    // sent); one the server has never seen starts from the player's.
    const min = intIn(cfg.min, 0, 20) ? cfg.min : null;
    const max = intIn(cfg.max, 0, 20) ? cfg.max : null;
    const seedRange = min !== null && max !== null && min <= max;
    const toys = {};
    let room = MAX_KNOWN - Object.keys(known).length;
    for (const d of list) {
      // Never empty: the server refuses a new toy without a name.
      const name = cleanText(d.nickname) || cleanText(d.name) || 'Toy';
      const model = cleanText(d.name);
      if (own(known, d.id)) {
        const e = known[d.id] || {};
        const ch = {};
        if (name && e.name !== name) ch.name = name;
        if (model && e.model !== model) ch.model = model;
        if (Object.keys(ch).length) toys[d.id] = ch;
        continue;
      }
      if (room <= 0) continue;
      room--;
      // The toy in use with no entry yet (from before toys were remembered): its values in use stay.
      if (d.id === server.toyDevice && server.toyAddress) { toys[d.id] = { name, model }; continue; }
      const entry = { name, model };
      const m = motorsOf(motorsFor(d));
      if (m) entry.motors = m;
      if (seedRange) { entry.min = min; entry.max = max; }
      toys[d.id] = entry;
    }
    if (Object.keys(toys).length) patch.toyKnown = toys;
    // Feel and Timing: the player's only while the server has no toy at all.
    if (!hasToy(server)) {
      if (intIn(cfg.leadMs, 0, 1000) && server.toyLeadMs !== cfg.leadMs) patch.toyLeadMs = cfg.leadMs;
      if (FEELS.includes(cfg.mode) && server.toyFeel !== cfg.mode) patch.toyFeel = cfg.mode;
    }
    return { patch: Object.keys(patch).length ? patch : null, adopt };
  }

  /** The Device radio: the toy in use follows (null: nothing to save). */
  function devicePatch(server, id) {
    if (!idOk(id) || (server && server.toyDevice === id)) return null;
    return { toyDevice: id };
  }

  /** A Motors checkbox: that toy's motors (the keys in use when it is the toy in use). */
  function motorsPatch(server, id, verbs) {
    const m = motorsOf(verbs);
    if (!m || !idOk(id) || !server) return null;
    if (server.toyDevice === id) return sameList(server.toyMotors, m) ? null : { toyMotors: m };
    const e = knownOf(server)[id];
    if (!own(knownOf(server), id) || (e && sameList(e.motors, m))) return null;
    return { toyKnown: { [id]: { motors: m } } };
  }

  /** Min, Max, Lead or Mode changed in the panel: the server's keys that differ (null: none). */
  function cfgPatch(server, partial) {
    const s = server || {};
    const p = partial || {};
    const out = {};
    if (intIn(p.min, 0, 20) && s.toyMin !== p.min) out.toyMin = p.min;
    if (intIn(p.max, 0, 20) && s.toyMax !== p.max) out.toyMax = p.max;
    // The weakest never above the strongest (the server would refuse it).
    const min = 'toyMin' in out ? out.toyMin : s.toyMin;
    const max = 'toyMax' in out ? out.toyMax : s.toyMax;
    if (Number.isInteger(min) && Number.isInteger(max) && min > max) { delete out.toyMin; delete out.toyMax; }
    if (intIn(p.leadMs, 0, 1000) && s.toyLeadMs !== p.leadMs) out.toyLeadMs = p.leadMs;
    if (FEELS.includes(p.mode) && s.toyFeel !== p.mode) out.toyFeel = p.mode;
    return Object.keys(out).length ? out : null;
  }

  /** The Disconnect button: Stage no longer has the toy (null when it already has none). */
  function disconnectPatch(server) {
    return server && server.toyAddress ? { toyAddress: '' } : null;
  }

  /**
   * The server's settings into the player's: what to change there, only what
   * differs. player: { cfg, connected, devices, activeId, motorsFor(device) ->
   * verbs on now, catalog(device) -> [{ verb }] }. { cfg, device, motors }:
   * cfg a LovenseSync.saveCfg partial or null; device: a toy for the panel to
   * switch to or null; motors: { device, on: { verb: bool } } or null.
   * Nothing while the server has no toy (the player's values seed it on connect).
   */
  function toPlayer(server, player = {}) {
    const out = { cfg: null, device: null, motors: null };
    if (!server || !hasToy(server)) return out;
    const cfg = player.cfg || {};
    const c = {};
    if (intIn(server.toyMin, 0, 20) && intIn(server.toyMax, 0, 20) && server.toyMin <= server.toyMax) {
      if (cfg.min !== server.toyMin) c.min = server.toyMin;
      if (cfg.max !== server.toyMax) c.max = server.toyMax;
    }
    if (intIn(server.toyLeadMs, 0, 1000) && cfg.leadMs !== server.toyLeadMs) c.leadMs = server.toyLeadMs;
    if (FEELS.includes(server.toyFeel) && cfg.mode !== server.toyFeel) c.mode = server.toyFeel;
    if (Object.keys(c).length) out.cfg = c;
    const devices = Array.isArray(player.devices) ? player.devices : [];
    const dev = idOk(server.toyDevice) && player.connected ? devices.find(d => d && d.id === server.toyDevice) : null;
    if (dev && player.activeId !== dev.id) out.device = dev.id;
    // The motors of the toy in use, on the motors its model has (a list that
    // shares none of them leaves the player's choice alone).
    const m = motorsOf(server.toyMotors);
    if (dev && m && typeof player.catalog === 'function') {
      let cat = [];
      try { cat = (player.catalog(dev) || []).map(a => a && a.verb).filter(v => typeof v === 'string'); } catch { cat = []; }
      if (cat.some(v => m.includes(v))) {
        let now = [];
        try { now = typeof player.motorsFor === 'function' ? (player.motorsFor(dev) || []) : []; } catch { now = []; }
        const want = cat.filter(v => m.includes(v));
        if (!sameList([...now].sort(), [...want].sort())) {
          const on = {};
          for (const v of cat) on[v] = want.includes(v);
          out.motors = { device: dev, on };
        }
      }
    }
    return out;
  }

  /** Two patches as one, the newer over the older; toyKnown merged by toy. */
  function mergePatch(older, newer) {
    if (!older) return newer ? { ...newer } : null;
    if (!newer) return { ...older };
    const out = { ...older, ...newer };
    if (older.toyKnown || newer.toyKnown) {
      const k = { ...(older.toyKnown || {}) };
      for (const id of Object.keys(newer.toyKnown || {})) {
        const v = newer.toyKnown[id];
        k[id] = v === null || k[id] === null || !k[id] ? v : { ...k[id], ...v };
      }
      out.toyKnown = k;
    }
    return out;
  }

  /** What of a patch still differs from the server (null when nothing does). */
  function stillNeeded(server, patch) {
    if (!patch) return null;
    const s = server || {};
    const out = {};
    for (const k of Object.keys(patch)) {
      if (k === 'toyKnown') {
        const known = knownOf(s);
        const toys = {};
        for (const id of Object.keys(patch.toyKnown || {})) {
          const v = patch.toyKnown[id];
          if (v === null) { if (own(known, id)) toys[id] = null; continue; }
          const e = own(known, id) ? known[id] : null;
          const ch = {};
          for (const f of Object.keys(v || {})) {
            if (!e || (Array.isArray(v[f]) ? !sameList(e[f], v[f]) : e[f] !== v[f])) ch[f] = v[f];
          }
          if (Object.keys(ch).length) toys[id] = e ? ch : { ...v };
        }
        if (Object.keys(toys).length) out.toyKnown = toys;
      } else if (Array.isArray(patch[k]) ? !sameList(s[k], patch[k]) : s[k] !== patch[k]) out[k] = patch[k];
    }
    return Object.keys(out).length ? out : null;
  }

  /** The toy keys of a settings object (what Settings › Toys is told). */
  function toyKeys(s) {
    const out = {};
    if (s && typeof s === 'object') for (const k of TOY_KEYS) if (own(s, k)) out[k] = s[k];
    return out;
  }

  const rules = { connectPatch, devicePatch, motorsPatch, cfgPatch, disconnectPatch, toPlayer, mergePatch, stillNeeded, toyKeys, hasToy, PORT, SAVE_MS, MAX_KNOWN };

  /* ── Wiring ─────────────────────────────────────────────────────────── */

  let server = null;          // the server's Stage settings as last read or heard (null: not read yet)
  let queue = null;           // changes waiting to be saved (merged)
  let pendingConnect = null;  // a connect whose save could not be worked out yet (the server was not read)
  let busy = false;           // a save or read on its way
  let timer = null;

  const api = () => (typeof LovenseApi !== 'undefined' ? LovenseApi : null);
  const sync = () => (typeof LovenseSync !== 'undefined' ? LovenseSync : null);

  async function getJson(url, init) {
    const r = await fetch(url, init);
    let body = null;
    try { body = await r.json(); } catch { body = null; }
    return { ok: r.ok, status: r.status, body };
  }

  /** Read the server's settings (quietly). true when read. */
  async function read() {
    try {
      const r = await getJson('/api/stage/settings');
      if (!r.ok || !r.body || typeof r.body !== 'object') return false;
      server = r.body;
      return true;
    } catch { return false; }
  }

  /** The player as toPlayer needs it. */
  function playerNow() {
    const A = api();
    const S = sync();
    return {
      cfg: S ? S.cfg : {},
      connected: !!(A && A.isConnected),
      devices: A ? A.devices : [],
      activeId: A ? A.activeDeviceId : null,
      catalog: (d) => (A ? A.deviceActuators(d) : []),
      motorsFor: (d) => (A ? A.enabledVerbs(d) : []),
    };
  }

  /** Write the server's values into the player's (never saves anything). */
  function applyToPlayer() {
    if (!server || queue || busy) return;
    const plan = toPlayer(server, playerNow());
    const A = api();
    const S = sync();
    if (plan.device && A) A.setActiveDevice(plan.device);
    if (plan.motors && A) for (const [verb, on] of Object.entries(plan.motors.on)) A.setActuatorOn(plan.motors.device, verb, on);
    if (plan.cfg && S) S.saveCfg(plan.cfg);
    if (plan.cfg || plan.device || plan.motors) {
      try { if (typeof LovenseUI !== 'undefined' && LovenseUI.refresh) LovenseUI.refresh(); } catch {}
    }
  }

  /** Tell Settings (Stage and Toys) what the server now has. */
  function tellSettings(s) {
    if (typeof stageSettingsHeard === 'function') { try { stageSettingsHeard(toyKeys(s), { fromLink: true }); } catch {} }
  }

  function add(patch) {
    if (patch) queue = mergePatch(queue, patch);
  }

  function later() {
    clearTimeout(timer);
    timer = setTimeout(() => { timer = null; flush(); }, SAVE_MS);
  }

  let again = false;          // a change came while a save was on its way: send it once that one is answered

  /**
   * Send what waits, one save at a time. Quiet: a save that fails (locked,
   * no answer) is kept and goes with the next change; it is never retried
   * on its own, so a locked vault sees one request per change, no more.
   */
  async function flush() {
    if (busy) { again = true; return; }
    clearTimeout(timer);
    timer = null;
    busy = true;
    again = false;
    let failed = false;
    try {
      if (!server && !(await read())) { failed = true; return; }   // not read (locked?): kept for the next change
      if (pendingConnect) {
        const c = pendingConnect;
        pendingConnect = null;
        const out = connectPatch({ server, ...c });
        // Under any change made since (it is older than them).
        if (out.patch) queue = mergePatch(out.patch, queue);
        if (out.adopt && api() && api().isConnected) api().setActiveDevice(out.adopt);
      }
      const send = stillNeeded(server, queue);
      const sent = queue;
      queue = null;
      if (!send) return;
      let r;
      try {
        r = await getJson('/api/stage/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(send) });
      } catch { r = { ok: false, status: 0 }; }
      if (r.ok && r.body && typeof r.body === 'object') {
        server = r.body;
        tellSettings(server);
      } else {
        failed = true;
        // Locked, too soon, or no answer: kept under any newer change. Refused as wrong (400): dropped.
        if (r.status !== 400) queue = mergePatch(sent, queue);
      }
    } finally {
      busy = false;
    }
    if (!failed && (again || pendingConnect) && (queue || pendingConnect)) { flush(); return; }
    applyToPlayer();
  }

  /* The panel's gestures (player-lib/lovense/lovense-ui.js) */

  /** A connect the user asked for succeeded. */
  async function connected() {
    const A = api();
    const S = sync();
    if (!A || !A.isConnected) return;
    let ip = '';
    try { ip = String(A.savedIP() || ''); } catch { ip = ''; }
    pendingConnect = {
      ip,
      devices: (A.devices || []).map(d => ({ id: d.id, name: d.name, nickname: d.nickname, actuators: d.actuators })),
      activeId: A.activeDeviceId,
      cfg: S ? { ...S.cfg } : {},
      motorsOf: (d) => (A ? A.enabledVerbs(d) : null),
    };
    // Read fresh: the server wins for the toys it knows.
    if (!busy) server = null;
    await flush();
  }

  function deviceChanged(id) { add(devicePatch(server || {}, id)); flush(); }

  function motorsChanged(device) {
    const A = api();
    if (!A || !device) return;
    add(motorsPatch(server, device.id, A.enabledVerbs(device)));
    flush();
  }

  /** Min, Max, Lead (slider: true waits for the moves to rest) or Mode. */
  function cfgChanged(partial, { slider = false } = {}) {
    const S = sync();
    const cfg = S ? S.cfg : {};
    // The whole range goes, so the server never sees half of a move.
    const p = { ...partial };
    if ('min' in p || 'max' in p) { p.min = cfg.min; p.max = cfg.max; }
    add(cfgPatch(server || {}, p));
    if (slider) later(); else flush();
  }

  /** The Disconnect button, and only it. */
  function disconnected() {
    pendingConnect = null;
    if (queue) { delete queue.toyAddress; delete queue.toyPort; if (!Object.keys(queue).length) queue = null; }
    add({ toyAddress: '' });
    flush();
  }

  /** The server's settings, read or changed elsewhere on this page (whole or a part). */
  function heard(s) {
    if (!s || typeof s !== 'object') return;
    if (!server) return;            // not read yet: the first read brings everything
    server = { ...server, ...toyKeys(s) };
    applyToPlayer();
  }

  /** Read once as the page starts (no connect: that stays a gesture), so the player has the server's values. */
  async function start() {
    if (await read()) applyToPlayer();
  }

  /** The server's settings as this page last had them (Settings › Toys reads the rest itself). */
  const serverNow = () => server;

  if (typeof document !== 'undefined' && document && typeof document.addEventListener === 'function' && typeof fetch === 'function') {
    document.addEventListener('DOMContentLoaded', () => { start(); });
  }

  return {
    rules, connected, deviceChanged, motorsChanged, cfgChanged, disconnected, heard, start, flush, serverNow,
    _state: () => ({ server, queue, pendingConnect, busy }),
    _reset: () => { server = null; queue = null; pendingConnect = null; busy = false; clearTimeout(timer); timer = null; },
  };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = ToyLink;
if (typeof window !== 'undefined') window.ToyLink = ToyLink;
