/**
 * The link between the toy panel at the top right and the toy on Stage
 * (player-lib/toy-link.js): its pure decisions (ToyLink.rules), then the
 * wiring in a VM with the player's real LovenseApi and LovenseSync
 * (player-lib/lovense/), a fake fetch that runs the server's real checks
 * (lib/stage/settings.js validatePatch), and nothing on the network: no toy
 * and no Lovense Remote app is ever contacted here.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ToyLink = require('../player-lib/toy-link.js');
const StageSettings = require('../lib/stage/settings');

const R = ToyLink.rules;
const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const plain = (o) => JSON.parse(JSON.stringify(o));
const tick = (ms = 20) => new Promise(r => setTimeout(r, ms));

const LUSH = { id: 'a1', name: 'lush', nickname: 'Lush 3', battery: 82 };
const NORA = { id: 'n2', name: 'nora', nickname: 'Nora', battery: 64 };
const CFG = { min: 3, max: 15, leadMs: 200, mode: 'pulse', floor: 0.12 };
const motorsOf = (d) => (d.name === 'nora' ? ['Vibrate', 'Rotate'] : ['Vibrate']);
const fresh = () => StageSettings.normalize({});
const knowsLush = () => StageSettings.normalize({ toyAddress: '192.168.1.23', toyDevice: 'a1', toyMin: 5, toyMax: 9, toyLeadMs: 80, toyFeel: 'energy', toyKnown: { a1: { name: 'Lush 3', model: 'lush', motors: ['Vibrate'], min: 5, max: 9 } } });

/* ── Pure decisions ─────────────────────────────────────────────────────── */

test('connect, nothing on the server yet: the address, the port, the toy in use, every toy listed (seeded from the player), and Feel and Timing', () => {
  const out = R.connectPatch({ server: fresh(), ip: '192.168.1.23', devices: [LUSH, NORA], activeId: 'n2', cfg: CFG, motorsOf });
  assert.strictEqual(out.adopt, null);
  assert.deepStrictEqual(plain(out.patch), {
    toyAddress: '192.168.1.23', toyDevice: 'n2',
    toyKnown: {
      a1: { name: 'Lush 3', model: 'lush', motors: ['Vibrate'], min: 3, max: 15 },
      n2: { name: 'Nora', model: 'nora', motors: ['Vibrate', 'Rotate'], min: 3, max: 15 },
    },
    toyLeadMs: 200, toyFeel: 'pulse',
  });
  // The server takes it as it is.
  const st = StageSettings.validatePatch(out.patch, fresh());
  assert.strictEqual(st.ok, true, st.error);
  assert.deepStrictEqual([st.settings.toyDevice, st.settings.toyMin, st.settings.toyMax, st.settings.toyMotors], ['n2', 3, 15, ['Vibrate', 'Rotate']]);
});

test('connect, the server knows a toy: the server wins for it (only a new name is sent, its toy in use is adopted); a new toy is seeded; Feel and Timing are not', () => {
  const server = knowsLush();
  const out = R.connectPatch({ server, ip: '192.168.1.23', devices: [{ ...LUSH, nickname: 'Lush (bed)' }, NORA], activeId: 'n2', cfg: CFG, motorsOf });
  assert.strictEqual(out.adopt, 'a1', 'the panel switches to the toy the server has in use');
  assert.deepStrictEqual(plain(out.patch), {
    toyKnown: { a1: { name: 'Lush (bed)' }, n2: { name: 'Nora', model: 'nora', motors: ['Vibrate', 'Rotate'], min: 3, max: 15 } },
  });
  // Nothing new: nothing to save.
  const same = R.connectPatch({ server, ip: '192.168.1.23', devices: [LUSH], activeId: 'a1', cfg: CFG, motorsOf });
  assert.deepStrictEqual([same.patch, same.adopt], [null, null]);
  // After Disconnect (no address, toys kept): the address comes back, Feel and Timing still the server's.
  const back = R.connectPatch({ server: { ...server, toyAddress: '' }, ip: '192.168.1.40', devices: [LUSH], activeId: 'a1', cfg: CFG, motorsOf });
  assert.deepStrictEqual(plain(back.patch), { toyAddress: '192.168.1.40' });
  // The server's toy in use not listed by the app now: the panel's toy is used.
  const other = R.connectPatch({ server, ip: '192.168.1.23', devices: [NORA], activeId: 'n2', cfg: CFG, motorsOf });
  assert.strictEqual(other.patch.toyDevice, 'n2');
  assert.strictEqual(other.adopt, null);
});

test('connect: bad ids from the app are skipped, the cap of 16 is kept, a toy in use from before toys were remembered keeps its values', () => {
  const out = R.connectPatch({ server: fresh(), ip: '10.0.0.5', devices: [{ id: '__proto__', name: 'x' }, { id: 'a b', name: 'y' }, { id: 'constructor', name: 'z' }, LUSH], activeId: '__proto__', cfg: CFG, motorsOf });
  assert.deepStrictEqual(Object.keys(out.patch.toyKnown), ['a1']);
  assert.ok(!('toyDevice' in out.patch), 'a bad id is never the toy in use');
  const known = Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`t${i}`, { name: `T${i}`, model: '', motors: ['Vibrate'], min: 2, max: 20 }]));
  const full = R.connectPatch({ server: { ...fresh(), toyAddress: '10.0.0.5', toyKnown: known }, ip: '10.0.0.5', devices: [LUSH, NORA, { id: 'x3', name: 'max' }], activeId: 'a1', cfg: CFG, motorsOf });
  assert.deepStrictEqual(Object.keys(full.patch.toyKnown), ['a1'], 'one place left: one added');
  const legacy = StageSettings.normalize({ toyAddress: '10.0.0.5', toyDevice: 'a1', toyMin: 6, toyMax: 11 });
  const l = R.connectPatch({ server: legacy, ip: '10.0.0.5', devices: [LUSH], activeId: 'a1', cfg: CFG, motorsOf });
  assert.deepStrictEqual(plain(l.patch), { toyKnown: { a1: { name: 'Lush 3', model: 'lush' } } }, 'its values stay the server\'s');
  // A hostile name is cut here and cleaned by the server (never refused for its length).
  const h = R.connectPatch({ server: fresh(), ip: '10.0.0.5', devices: [{ id: 'e1', name: 'x'.repeat(500), nickname: '<img onerror=x>'.repeat(40) }], activeId: 'e1', cfg: CFG, motorsOf });
  assert.ok(h.patch.toyKnown.e1.name.length <= 160 && h.patch.toyKnown.e1.model.length <= 160);
  const st = StageSettings.validatePatch(h.patch, fresh());
  assert.strictEqual(st.ok, true);
  assert.ok(!/[<>]/.test(st.settings.toyKnown.e1.name));
});

test('device, motors, Min / Max / Lead / Mode and Disconnect: only what differs from the server', () => {
  const server = StageSettings.validatePatch({ toyKnown: { n2: { name: 'Nora', model: 'nora', motors: ['Vibrate'] } } }, knowsLush()).settings;
  assert.deepStrictEqual(R.devicePatch(server, 'n2'), { toyDevice: 'n2' });
  assert.strictEqual(R.devicePatch(server, 'a1'), null, 'already in use');
  assert.strictEqual(R.devicePatch(server, '__proto__'), null);
  assert.deepStrictEqual(plain(R.motorsPatch(server, 'a1', ['Vibrate', 'Explode'])), null, 'the same allowed motors: nothing');
  assert.deepStrictEqual(plain(R.motorsPatch(server, 'n2', ['Vibrate', 'Rotate'])), { toyKnown: { n2: { motors: ['Vibrate', 'Rotate'] } } });
  assert.strictEqual(R.motorsPatch(server, 'zz', ['Vibrate']), null, 'a toy the server does not know: its connect saves it');
  assert.deepStrictEqual(plain(R.motorsPatch({ ...server, toyDevice: 'n2', toyMotors: ['Vibrate'] }, 'n2', ['Rotate'])), { toyMotors: ['Rotate'] });
  assert.deepStrictEqual(plain(R.cfgPatch(server, { min: 5, max: 12 })), { toyMax: 12 });
  assert.strictEqual(R.cfgPatch(server, { min: 5, max: 9 }), null);
  assert.strictEqual(R.cfgPatch(server, { min: 10 }), null, 'the weakest above the strongest is never sent');
  assert.deepStrictEqual(plain(R.cfgPatch(server, { leadMs: 300, mode: 'pulse' })), { toyLeadMs: 300, toyFeel: 'pulse' });
  assert.strictEqual(R.cfgPatch(server, { leadMs: 5000, mode: 'wild', min: -1 }), null);
  assert.deepStrictEqual(R.disconnectPatch(server), { toyAddress: '' });
  assert.strictEqual(R.disconnectPatch({ ...server, toyAddress: '' }), null);
});

test('server to player: only what differs; nothing while the server has no toy; the toy in use and its motors when the panel lists it', () => {
  const server = knowsLush();
  const player = (o = {}) => ({ cfg: { ...CFG }, connected: true, devices: [LUSH, NORA], activeId: 'a1', catalog: (d) => (d.name === 'nora' ? [{ verb: 'Vibrate' }, { verb: 'Rotate' }] : [{ verb: 'Vibrate' }]), motorsFor: () => ['Vibrate'], ...o });
  assert.deepStrictEqual(plain(R.toPlayer(fresh(), player())), { cfg: null, device: null, motors: null }, 'no toy on the server: the player keeps its own');
  assert.deepStrictEqual(plain(R.toPlayer(server, player())), { cfg: { min: 5, max: 9, leadMs: 80, mode: 'energy' }, device: null, motors: null });
  // Already the same: nothing (so nothing echoes).
  assert.deepStrictEqual(plain(R.toPlayer(server, player({ cfg: { min: 5, max: 9, leadMs: 80, mode: 'energy' } }))), { cfg: null, device: null, motors: null });
  // The server's toy in use: the panel switches to it, and to its motors.
  const nora = { ...server, toyDevice: 'n2', toyMotors: ['Vibrate', 'Rotate'] };
  assert.deepStrictEqual(plain(R.toPlayer(nora, player({ cfg: { min: 5, max: 9, leadMs: 80, mode: 'energy' } }))), { cfg: null, device: 'n2', motors: { device: NORA, on: { Vibrate: true, Rotate: true } } });
  // Not connected: no switch, no motors.
  assert.deepStrictEqual(plain(R.toPlayer(nora, player({ connected: false, cfg: { min: 5, max: 9, leadMs: 80, mode: 'energy' } }))), { cfg: null, device: null, motors: null });
  // Motors that toy does not have: the player's choice is left alone.
  assert.strictEqual(R.toPlayer({ ...server, toyMotors: ['Pump'] }, player()).motors, null);
});

test('patches: merged by toy; what still differs from the server', () => {
  assert.deepStrictEqual(plain(R.mergePatch({ toyMin: 1, toyKnown: { a1: { min: 1 } } }, { toyMin: 2, toyKnown: { a1: { max: 5 }, n2: null } })), { toyMin: 2, toyKnown: { a1: { min: 1, max: 5 }, n2: null } });
  const server = knowsLush();
  assert.strictEqual(R.stillNeeded(server, { toyMin: 5, toyKnown: { a1: { name: 'Lush 3', motors: ['Vibrate'] }, zz: null } }), null);
  assert.deepStrictEqual(plain(R.stillNeeded(server, { toyMin: 6, toyKnown: { a1: { name: 'Lush 3', max: 10 }, n2: { name: 'Nora' } } })), { toyMin: 6, toyKnown: { a1: { max: 10 }, n2: { name: 'Nora' } } });
});

/* ── The wiring, in a VM ────────────────────────────────────────────────── */

/**
 * The player's real lovense-api.js and lovense-sync.js, then toy-link.js, in
 * a VM. The fake server runs lib/stage/settings.js validatePatch; locked:
 * every request is answered 423, as the lock gate does.
 */
function linkPage({ server: start = fresh(), store = {} } = {}) {
  let server = start;
  const reqs = [];
  const heard = [];
  const toasts = [];
  const state = { locked: false, down: false, refuse: false };
  const ctx = {
    console, JSON, Math, Object, Array, String, Number, Promise, Error, Date, Map, Set, RegExp, Float32Array, setTimeout, clearTimeout,
    crypto: globalThis.crypto, performance: { now: () => Date.now() },
    localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } },
    document: { addEventListener() {}, hidden: false },
    ToyFeel: require('../player-lib/toy-feel.js'),
    showToast: (t) => toasts.push(t), showErrorToast: (e) => toasts.push(`error: ${e && e.message}`),
    stageSettingsHeard: (patch, opts) => heard.push({ patch, opts }),
    fetch: async (url, o = {}) => {
      const body = o.body ? JSON.parse(o.body) : undefined;
      reqs.push({ url, method: o.method || 'GET', body });
      if (state.down) throw new Error('offline');
      if (state.refuse && o.method === 'POST') return { ok: false, status: 400, json: async () => ({ error: 'No.' }) };
      if (state.locked) return { ok: false, status: 423, json: async () => ({ error: 'Vault is locked.', code: 'VAULT_LOCKED' }) };
      if (url !== '/api/stage/settings') return { ok: false, status: 404, json: async () => ({}) };
      if (o.method !== 'POST') return { ok: true, status: 200, json: async () => plain(server) };
      const v = StageSettings.validatePatch(body, server);
      if (!v.ok) return { ok: false, status: 400, json: async () => ({ error: v.error }) };
      server = v.settings;
      return { ok: true, status: 200, json: async () => plain(server) };
    },
  };
  ctx.window = ctx;
  ctx.addEventListener = () => {};
  vm.createContext(ctx);
  vm.runInContext(`${read('player-lib/lovense/lovense-api.js')}\n${read('player-lib/lovense/lovense-sync.js')}\n${read('player-lib/toy-link.js')}\nglobalThis.__L = ToyLink;`, ctx);
  const A = ctx.LovenseApi;
  const S = ctx.LovenseSync;
  /** The panel connected (as LovenseApi.connect leaves it), without any network. */
  const connect = (ip, devices, active) => {
    store.lovense_remote_ip = ip;
    A.endpoint = `http://${ip}:20010`;
    A.transport = 'http';
    A.devices = devices.map(d => ({ ...d, actuators: A.deviceActuators(d), verb: 'Vibrate' }));
    A.activeDeviceId = active;
    A.isConnected = true;
  };
  return { L: ctx.__L, A, S, ctx, reqs, heard, toasts, state, connect, server: () => server, posts: () => reqs.filter(r => r.method === 'POST').map(r => r.body), setServer: (s) => { server = s; } };
}

test('wiring: a connect saves the address and every toy; the server\'s values for a known toy come back into the player; one save, no echo', async () => {
  const p = linkPage({ server: knowsLush() });
  p.S.saveCfg({ ...CFG });
  p.connect('192.168.1.23', [LUSH, NORA], 'n2');
  await p.L.connected();
  await tick();
  assert.deepStrictEqual(plain(p.posts()), [{ toyKnown: { n2: { name: 'Nora', model: 'nora', motors: ['Vibrate'], min: 3, max: 15 } } }]);
  assert.strictEqual(p.A.activeDeviceId, 'a1', 'the server\'s toy in use is adopted');
  assert.deepStrictEqual([p.S.cfg.min, p.S.cfg.max, p.S.cfg.leadMs, p.S.cfg.mode], [5, 9, 80, 'energy'], 'the server wins for the toy it knows');
  assert.deepStrictEqual(Object.keys(p.server().toyKnown).sort(), ['a1', 'n2']);
  assert.deepStrictEqual([p.server().toyKnown.a1.min, p.server().toyKnown.a1.max], [5, 9]);
  assert.ok(p.heard.length >= 1 && p.heard.every(h => h.opts && h.opts.fromLink === true), 'Settings is told, marked as the link\'s own news');
  // Hearing it back changes nothing and saves nothing.
  p.L.heard(plain(p.server()));
  await tick(50);
  assert.strictEqual(p.posts().length, 1, 'no echo');
  assert.deepStrictEqual(p.toasts, [], 'quiet');
});

test('wiring: a first connect to an empty server saves the address, the port, the toy in use, its toys and the player\'s Feel and Timing', async () => {
  const p = linkPage();
  p.S.saveCfg({ ...CFG });
  p.connect('192.168.1.23', [LUSH], 'a1');
  await p.L.connected();
  assert.deepStrictEqual(plain(p.posts()), [{ toyAddress: '192.168.1.23', toyDevice: 'a1', toyKnown: { a1: { name: 'Lush 3', model: 'lush', motors: ['Vibrate'], min: 3, max: 15 } }, toyLeadMs: 200, toyFeel: 'pulse' }]);
  assert.deepStrictEqual([p.server().toyAddress, p.server().toyPort, p.server().toyMin, p.server().toyMax], ['192.168.1.23', 20010, 3, 15]);
});

test('wiring: the Device radio, a Motors box, Mode and the sliders save; sliders once things rest; the toy switched to brings its own strength', async () => {
  const p = linkPage();
  p.S.saveCfg({ ...CFG });
  p.connect('192.168.1.23', [LUSH, NORA], 'a1');
  await p.L.connected();
  const n0 = p.posts().length;
  // Nora gets its own strength first (Settings › Toys), then the radio picks it.
  p.setServer(StageSettings.validatePatch({ toyKnown: { n2: { min: 6, max: 7 } } }, p.server()).settings);
  p.L.heard({ toyKnown: p.server().toyKnown });
  p.A.setActiveDevice('n2');
  p.L.deviceChanged('n2');
  await tick(30);
  assert.deepStrictEqual(plain(p.posts().slice(n0)), [{ toyDevice: 'n2' }]);
  assert.deepStrictEqual([p.S.cfg.min, p.S.cfg.max], [6, 7], 'the toy switched to brings its own strength into the player');
  // A Motors box.
  const nora = p.A.devices.find(d => d.id === 'n2');
  p.A.setActuatorOn(nora, 'Rotate', true);
  p.L.motorsChanged(nora);
  await tick(30);
  assert.deepStrictEqual(plain(p.posts().at(-1)), { toyMotors: ['Vibrate', 'Rotate'] });
  // Mode: at once.
  p.S.saveCfg({ mode: 'energy' });
  p.L.cfgChanged({ mode: 'energy' });
  await tick(30);
  assert.deepStrictEqual(plain(p.posts().at(-1)), { toyFeel: 'energy' });
  // A slider dragged: one save, after the moves rest, with the last values.
  const n1 = p.posts().length;
  for (const v of [8, 9, 10, 11]) { p.S.saveCfg({ max: v }); p.L.cfgChanged({ max: v }, { slider: true }); await tick(60); }
  assert.strictEqual(p.posts().length, n1, 'nothing while it moves');
  await tick(450);
  assert.deepStrictEqual(plain(p.posts().slice(n1)), [{ toyMax: 11 }]);
  for (const v of [100, 140]) { p.S.saveCfg({ leadMs: v }); p.L.cfgChanged({ leadMs: v }, { slider: true }); }
  await tick(450);
  assert.deepStrictEqual(plain(p.posts().at(-1)), { toyLeadMs: 140 });
  assert.deepStrictEqual([p.server().toyKnown.n2.max, p.server().toyLeadMs], [11, 140]);
});

test('wiring: only Disconnect clears the address; releaseQuiet (another tab), a dropped or failed connect and the page going away never do', async () => {
  const p = linkPage();
  p.connect('192.168.1.23', [LUSH], 'a1');
  await p.L.connected();
  const n = p.reqs.length;
  // Another tab takes the toy: the panel lets go quietly.
  p.A.releaseQuiet();
  await tick(30);
  // A connect that did not succeed: nothing is connected, so nothing is said.
  await p.L.connected();
  await tick(30);
  assert.strictEqual(p.reqs.length, n, 'nothing sent at all');
  assert.strictEqual(p.server().toyAddress, '192.168.1.23', 'remembered');
  // The page going away: the player's own unload Stop only (lovense-sync.js), nothing to the server.
  const sync = read('player-lib/lovense/lovense-sync.js');
  assert.match(sync, /const onUnload = \(\) => \{ LovenseApi\.stopKeepalive\(\); \};/);
  assert.ok(!/ToyLink/.test(sync) && !/ToyLink/.test(read('player-lib/lovense/lovense-api.js')), 'the player\'s sync and api never call the link');
  // The panel calls the link only after its own gestures (lovense-ui.js).
  const ui = read('player-lib/lovense/lovense-ui.js');
  assert.strictEqual((ui.match(/tellLink\('disconnected'\)/g) || []).length, 1, 'one Disconnect call');
  assert.match(ui, /q\('#lovDisconnect'\)\.addEventListener\('click', \(\) => \{\s*LovenseSync\.setEnabled\(false\);\s*LovenseApi\.disconnect\(\);\s*\/\/[^\n]*\n\s*tellLink\('disconnected'\);/);
  assert.match(ui, /const \{ devices, transport \} = await LovenseApi\.connect\(ip\);\s*setStatus\([^\n]*\n\s*tellLink\('connected'\);\s*\} catch/, 'connected only after a connect that worked');
  assert.match(ui, /await LovenseApi\.connect\(ip\);\s*tellLink\('connected'\);\s*\} catch/, 'the Vibe button\'s connect too');
  assert.ok(!/onReleased[^\n]*tellLink|releaseQuiet[^\n]*tellLink/.test(ui));
  // Disconnect, the button: the address goes, every toy stays.
  p.A.disconnect();
  p.L.disconnected();
  await tick(30);
  assert.deepStrictEqual(plain(p.posts().at(-1)), { toyAddress: '' });
  assert.strictEqual(p.server().toyAddress, '');
  assert.deepStrictEqual(Object.keys(p.server().toyKnown), ['a1']);
});

test('wiring: heard from the Stage bar or Settings: written into the player, never answered with a save', async () => {
  const p = linkPage({ server: knowsLush() });
  await p.L.start();
  assert.deepStrictEqual([p.S.cfg.min, p.S.cfg.max], [5, 9], 'read as the page starts');
  const saves = [];
  const real = p.S.saveCfg.bind(p.S);
  p.S.saveCfg = (x) => { saves.push(x); real(x); };
  p.L.heard({ toyMin: 4, toyMax: 8, toyFeel: 'pulse' });
  assert.deepStrictEqual(plain(saves), [{ min: 4, max: 8, mode: 'pulse' }]);
  p.L.heard({ toyMin: 4, toyMax: 8, toyFeel: 'pulse' });
  assert.strictEqual(saves.length, 1, 'the same again: nothing written');
  await tick(500);
  assert.strictEqual(p.posts().length, 0, 'nothing saved for what was heard');
  // Not read yet (a new tab): a part heard is not taken as the whole.
  const q = linkPage({ server: knowsLush() });
  q.L.heard({ toyMin: 1 });
  assert.notStrictEqual(q.S.cfg.min, 1);
});

test('wiring: a locked vault fails quietly, one try per change and no loop; the waiting changes go with the next change once unlocked', async () => {
  const p = linkPage();
  p.state.locked = true;
  p.S.saveCfg({ ...CFG });
  p.connect('192.168.1.23', [LUSH], 'a1');
  await p.L.connected();
  await tick(30);
  assert.deepStrictEqual(p.reqs.map(r => `${r.method} ${r.url}`), ['GET /api/stage/settings'], 'one read, refused');
  await tick(600);
  assert.strictEqual(p.reqs.length, 1, 'no retry loop');
  // A change while still locked: one more try, quiet.
  p.S.saveCfg({ mode: 'energy' });
  p.L.cfgChanged({ mode: 'energy' });
  await tick(30);
  assert.strictEqual(p.reqs.length, 2);
  assert.deepStrictEqual(p.toasts, [], 'no toast');
  // Unlocked: the next change takes the connect and the changes with it.
  p.state.locked = false;
  p.S.saveCfg({ leadMs: 90 });
  p.L.cfgChanged({ leadMs: 90 });
  await tick(50);
  const posts = p.posts();
  assert.strictEqual(posts.length, 1);
  assert.deepStrictEqual([posts[0].toyAddress, posts[0].toyDevice, posts[0].toyLeadMs], ['192.168.1.23', 'a1', 90]);
  // The newer Mode (energy) wins over the one the connect seeded (pulse); the server had energy already, so it is not sent.
  assert.ok(!('toyFeel' in posts[0]));
  assert.deepStrictEqual([p.server().toyAddress, p.server().toyLeadMs, p.server().toyFeel], ['192.168.1.23', 90, 'energy']);
  // A save refused once the server was read (locked between the read and the save): kept, sent with the next change.
  const q = linkPage();
  await q.L.start();
  q.state.locked = true;
  q.S.saveCfg({ mode: 'pulse' });
  q.L.cfgChanged({ mode: 'pulse' });
  await tick(30);
  q.state.locked = false;
  await tick(500);
  assert.strictEqual(q.posts().length, 1, 'not retried by itself');
  q.S.saveCfg({ leadMs: 150 });
  q.L.cfgChanged({ leadMs: 150 });
  await tick(30);
  assert.deepStrictEqual(plain(q.posts().at(-1)), { toyFeel: 'pulse', toyLeadMs: 150 });
  // Vault not answering at all: the same, quiet.
  const r = linkPage();
  r.state.down = true;
  r.connect('192.168.1.23', [LUSH], 'a1');
  await r.L.connected();
  await tick(300);
  assert.strictEqual(r.reqs.length, 1);
  assert.deepStrictEqual(r.toasts, []);
});

test('wiring: a save the server says is wrong (400) is dropped, not sent again with the next change', async () => {
  const p = linkPage({ server: knowsLush() });
  await p.L.start();
  p.state.refuse = true;
  p.S.saveCfg({ mode: 'pulse' });
  p.L.cfgChanged({ mode: 'pulse' });
  await tick(30);
  assert.strictEqual(p.posts().length, 1);
  p.state.refuse = false;
  p.S.saveCfg({ leadMs: 150 });
  p.L.cfgChanged({ leadMs: 150 });
  await tick(30);
  assert.deepStrictEqual(plain(p.posts().at(-1)), { toyLeadMs: 150 }, 'the refused one is not sent again');
  assert.deepStrictEqual(p.toasts, []);
});

test('the link file: loaded after the player\'s toy code and before the panel; no network of its own but the Stage settings route', () => {
  const html = read('db-viewer.html');
  const at = (f) => html.indexOf(`player-lib/${f}`);
  assert.ok(at('lovense/lovense-sync.js') < at('toy-link.js') && at('toy-link.js') < at('lovense/lovense-ui.js'));
  assert.ok(at('stage-settings-ui.js') < at('toys-settings-ui.js') && at('toys-settings-ui.js') < at('settings.js"'));
  const src = read('player-lib/toy-link.js');
  const urls = [...src.matchAll(/'(\/api\/[^']+)'/g)].map(m => m[1]);
  assert.deepStrictEqual([...new Set(urls)], ['/api/stage/settings']);
  assert.ok(!/lovense\.club|https?:\/\//.test(src.replace(/\/\*[\s\S]*?\*\//g, '')), 'never talks to the toy app itself');
});
