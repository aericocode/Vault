/**
 * Toy on Stage, the page's side: the Stage bar's toy button and menu
 * (player-lib/stage-bar.js, stage-control.js, stage-toy.js), Settings › Toys
 * (player-lib/toys-settings-ui.js), its search entries,
 * and the one-owner guard that keeps the player's own toy loop quiet while
 * Stage drives the toy (player-lib/lovense/lovense-sync.js). The server side
 * (lib/toys, the routes) is test/stage-toy.test.js.
 *
 * stage-control.js runs in a VM with a fake page (the harness of
 * test/stage-subs.test.js); the Settings page and the player's loop the same way.
 * The link between the toy panel and the server is test/toys-link.test.js.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const StageToy = require('../player-lib/stage-toy.js');
const StageBarRules = require('../player-lib/stage-bar.js');
const StageSettings = require('../lib/stage/settings');
const { validateCommand } = require('../lib/stage/hub');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const plain = (o) => JSON.parse(JSON.stringify(o));
const tick = (ms = 20) => new Promise(r => setTimeout(r, ms));
const HOSTILE = '<img src=x onerror="alert(1)">\'"&><script>x</script>';
const NO_SETUP = 'Connect a toy with the toy button at the top right of Vault.';

/** The player's actuator catalog (lovense-api.js), loaded as the page loads it. */
function loadLovenseApi(store = {}) {
  const ctx = {
    console, JSON, Math, Object, Array, String, Number, Promise, Error, Date, setTimeout, clearTimeout,
    crypto: globalThis.crypto,
    localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(read('player-lib/lovense/lovense-api.js'), ctx);
  return ctx.LovenseApi;
}
const API = loadLovenseApi();
const catalog = (m) => API.deviceActuators({ name: m });

/* ── The menu's markup, every state ─────────────────────────────────────── */

const ON = { toyOn: true, toyMin: 2, toyMax: 14, toyFeel: 'energy' };
const menu = (report, settings = ON, namesHidden = false) => StageToy.menuHtml({ report, settings, namesHidden });

test('menu: connected (following): heading, status, the switch, Strength 2 to 14 of 20, Feel, Pause and the closing note', () => {
  const h = menu({ type: 'toy', state: 'following', name: 'Lush 3' });
  assert.ok(h.startsWith('<div class="sm-h">Toy on Stage</div><div class="tm-status" role="status"><span class="tm-dot tm-dot-ok" aria-hidden="true"></span><span class="tm-name">Lush 3</span><span class="tm-sub">connected</span></div>'));
  assert.match(h, /role="menuitemcheckbox" aria-checked="true" aria-label="Follow the beats on Stage" data-toy-act="follow">/);
  assert.match(h, /<span class="tm-q" data-toy-range-words>2 to 14 of 20<\/span>/);
  assert.match(h, /aria-label="Strength, 2 to 14 of 20" data-toy-range-box>/);
  assert.match(h, /value="2" aria-label="Lowest strength"[^>]*data-toy-range="min">/);
  assert.match(h, /value="14" aria-label="Highest strength"[^>]*data-toy-range="max">/);
  assert.match(h, /aria-pressed="true" data-toy-feel="energy">Energy<\/button><button type="button" class="tm-pill" aria-pressed="false" data-toy-feel="pulse">Pulse</);
  assert.match(h, /aria-label="Pause the toy, the file keeps playing" data-toy-act="pause"><span[^>]*>.*<\/span><span class="sm-l">Pause the toy<\/span><span class="sm-s tm-s">the file keeps playing<\/span>/);
  assert.ok(h.endsWith('<div class="sm-sep"></div><div class="sm-note tm-note">The toy stops when Stage is paused, on Hold or closed.</div>'));
  assert.ok(!/disabled/.test(h), 'nothing dimmed');
  for (const s of ['ready', 'finding', 'nobeats', 'paused']) assert.match(menu({ state: s, name: 'Lush 3' }), /<span class="tm-sub">connected<\/span>/, s);
});

test('menu: looking for it, off, and paused (Start the toy again)', () => {
  const c = menu({ state: 'connecting', name: '' });
  assert.match(c, /tm-dot-wait[^]*<span class="tm-name">Toy<\/span><span class="tm-sub">looking for it<\/span>/, 'no name yet: Toy');
  const off = menu({ state: 'off', name: 'Lush 3' }, { ...ON, toyOn: false });
  assert.match(off, /tm-dot-off[^]*<span class="tm-sub">off<\/span>/);
  assert.match(off, /aria-checked="false" aria-label="Follow the beats on Stage" data-toy-act="follow">/);
  assert.match(off, /data-toy-act="pause" disabled aria-disabled="true">/, 'nothing to pause while off');
  const p = menu({ state: 'paused', name: 'Lush 3' });
  assert.match(p, /aria-label="Start the toy again" data-toy-act="resume"><span[^>]*>[^]*?<\/span><span class="sm-l">Start the toy again<\/span><\/button>/);
  assert.ok(!p.includes('data-toy-act="pause"'));
});

test('menu: not reachable in red, Try again, and everything under it dimmed and out of reach', () => {
  const h = menu({ state: 'unreachable', name: 'Lush 3', why: 'noanswer' });
  assert.match(h, /<div class="tm-status" role="status" title="Nothing answered at the address the toy was connected at\."><span class="tm-dot tm-dot-bad"[^>]*><\/span><span class="tm-name">Lush 3<\/span><span class="tm-sub tm-sub-bad">not reachable<\/span><\/div><button type="button" role="menuitem" aria-label="Try again" data-toy-act="retry">/);
  const dim = h.slice(h.indexOf('<div class="tm-dim" aria-disabled="true">'));
  assert.ok(dim.length > 100, 'a dimmed group');
  for (const re of [/data-toy-act="follow" disabled/, /data-toy-range="min" disabled/, /data-toy-range="max" disabled/, /data-toy-feel="energy" disabled/, /data-toy-feel="pulse" disabled/, /data-toy-act="pause" disabled/]) assert.match(dim, re);
  assert.ok(!/data-toy-act="retry"[^>]*disabled/.test(h), 'Try again is not');
});

test('menu: finding the beats with the percent and its line; no beats; beats that could not be found with Try again', () => {
  const f = menu({ state: 'finding', name: 'Lush 3', beats: { status: 'running', progress: 40 } });
  assert.match(f, /class="sm-busy" aria-disabled="true" aria-busy="true" aria-label="Finding the beats, 40 percent" data-toy-finding>/);
  assert.match(f, /<span class="sm-l">Finding the beats<\/span><span class="sm-s sm-pct">40%<\/span>/);
  assert.match(f, /role="progressbar" aria-label="Finding the beats" aria-valuemin="0" aria-valuemax="100" aria-valuenow="40"><span class="sm-bar-fill" style="width: 40%">/);
  assert.match(f, /<div class="sm-note sm-make-note">The toy starts when the beats are found\.<\/div>/);
  assert.ok(!f.includes('beat bar'), 'the beat bar is not built yet');
  assert.match(menu({ state: 'finding', name: 'x', beats: { status: 'queued', progress: 250 } }), /100%/, 'kept in range');
  const n = menu({ state: 'nobeats', name: 'Lush 3', beats: { status: 'nobeats', progress: 100 } });
  assert.match(n, /<div class="sm-note tm-quiet" data-toy-nobeats="nobeats">No beats found in this file, so the toy rests\.<\/div>/);
  assert.ok(!n.includes('data-toy-act="retry"'));
  const e = menu({ state: 'nobeats', name: 'Lush 3', beats: { status: 'error', progress: 0 } });
  assert.match(e, /data-toy-nobeats="error">The beats could not be found for this file\.<\/div><button type="button" role="menuitem" aria-label="Try again" data-toy-act="retry">/);
});

test('menu: a hostile toy name stays text (markup, quotes, attribute breakers); privacy mode always says Toy', () => {
  const h = menu({ state: 'unreachable', name: HOSTILE, why: 'notoy' });
  assert.ok(!/<img|<script|onerror="/.test(h), 'no markup from the name');
  assert.ok(h.includes('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;&#39;&quot;&amp;&gt;&lt;script&gt;x&lt;/script&gt;'));
  assert.match(menu({ state: 'following', name: 'Lush 3' }, ON, true), /<span class="tm-name">Toy<\/span>/);
  assert.ok(!menu({ state: 'following', name: 'Lush 3' }, ON, true).includes('Lush'));
  // A report that is not one: nothing taken from it.
  assert.strictEqual(StageToy.reportOf({ state: 'dancing', name: 'x' }), null);
  assert.deepStrictEqual(plain(StageToy.reportOf({ state: 'finding', name: 3, beats: { status: 'running', progress: 'a' }, why: '<b>' })), { state: 'finding', name: '', beats: { status: 'running', progress: 0 } });
});

/* ── The bar's button ───────────────────────────────────────────────────── */

test('button: every state, its classes and name; hidden on Basic Stage, while closed and before a report', () => {
  const v = (toy, more = {}) => plain(StageBarRules.view({ hasFile: true, toy, toyOn: true, ...more }).toy);
  assert.deepStrictEqual(v(null), { show: false, off: false, state: null, on: false, warn: false, menu: false, label: 'Toy on Stage' });
  assert.strictEqual(v({ state: 'following', name: 'a' }, { basic: true }).show, false, 'Basic: hidden');
  assert.deepStrictEqual(v({ state: 'nosetup', name: '' }), { show: true, off: true, state: 'nosetup', on: false, warn: false, menu: false, label: 'No toy connected' });
  assert.deepStrictEqual(v({ state: 'off', name: 'a' }, { toyOn: false }), { show: true, off: false, state: 'off', on: false, warn: false, menu: true, label: 'Toy on Stage, off' });
  assert.deepStrictEqual(v({ state: 'unreachable', name: 'a' }), { show: true, off: false, state: 'unreachable', on: true, warn: true, menu: true, label: 'Toy on Stage, not reachable' });
  const labels = { connecting: 'Toy on Stage, looking for it', ready: 'Toy on Stage, connected', finding: 'Toy on Stage, finding the beats', nobeats: 'Toy on Stage, no beats to follow', paused: 'Toy on Stage, paused', following: 'Toy on Stage, following the beats' };
  for (const [state, label] of Object.entries(labels)) {
    assert.deepStrictEqual(v({ state, name: 'a' }), { show: true, off: false, state, on: true, warn: false, menu: true, label }, state);
    assert.strictEqual(v({ state, name: 'a' }, { toyOn: false }).on, false, `${state}: not lit while the setting says off`);
  }
  for (const l of Object.values(StageBarRules.TOY_LABELS)) assert.ok(!/[–—]/.test(l), l);
});

test('button: in the bar between the subtitles button and Hold, hidden to begin with, the toy icon', () => {
  const html = read('db-viewer.html');
  const at = (id) => html.indexOf(`id="${id}"`);
  assert.ok(at('stageBarSubs') < at('stageBarToy') && at('stageBarToy') < at('stageBarHold'));
  assert.match(html, /<button type="button" class="sb-btn sb-toy" id="stageBarToy" data-sb-act="toy" title="Toy on Stage" aria-label="Toy on Stage" aria-haspopup="menu" aria-expanded="false" hidden><span class="sb-g"><\/span><\/button>/);
  assert.ok(html.indexOf('player-lib/stage-toy.js') > 0 && html.indexOf('player-lib/stage-toy.js') < html.indexOf('player-lib/stage-control.js'), 'loaded before stage-control.js');
  assert.ok(html.indexOf('player-lib/stage-toy.js') < html.indexOf('player-lib/stage-settings-ui.js'));
  assert.match(read('player-lib/icons.js'), /toy: '<rect x="8\.5" y="4" width="7" height="16" rx="3\.5"\/><path d="M5 8\.5v7M19 8\.5v7M2 10\.5v3M22 10\.5v3"\/>'/);
  const bar = read('player-lib/stage-bar.js');
  assert.match(bar, /setGlyph\(toy, '〰', 'toy'\)/);
  assert.match(bar, /kind === 'toy' \? \$\('stageBarToy'\)/, 'the menu opens above its button');
  const css = read('css/stage-remote.css');
  assert.match(css, /\.sb-btn\.sb-toy\.off \{ border-style: dashed;/);
  assert.match(css, /\.sb-btn\.sb-toy\.warn::after \{/);
});

/* ── The page: stage-control.js in a VM ─────────────────────────────────── */

/**
 * stage-control.js in a VM with mpv Stage open on file k1 (test/stage-subs.test.js
 * controlPage, with stage-toy.js loaded): every view painted, every request
 * (posts), toast, element added (els) and window event (events) is kept.
 */
function controlPage({ settings = { tips: false }, basic = false, failSettings = false, ui = null } = {}) {
  const views = [];
  const posts = [];
  const toasts = [];
  const streams = [];
  const events = [];
  class FakeEventSource {
    constructor() { this.on = {}; this.readyState = 1; streams.push(this); }
    addEventListener(name, fn) { this.on[name] = fn; }
    close() { this.readyState = 2; }
    emit(name, data) { if (this.on[name]) this.on[name]({ data: JSON.stringify(data) }); }
  }
  FakeEventSource.CLOSED = 2;
  const cls = () => { const s = new Set(); return { contains: (c) => s.has(c), add: (c) => s.add(c), remove: (c) => s.delete(c), toggle() {} }; };
  const els = { miniPlayer: { classList: cls(), getBoundingClientRect: () => ({ left: 0, top: 400, right: 300, bottom: 600, width: 300, height: 200 }) }, miniPlayerMedia: { innerHTML: '' } };
  const makeEl = () => {
    const attrs = {};
    const el = {
      listeners: {}, hidden: true, style: {}, innerHTML: '', offsetWidth: 300, offsetHeight: 200,
      addEventListener(n, fn) { el.listeners[n] = fn; }, setAttribute(n, v) { attrs[n] = String(v); }, getAttribute: (n) => (n in attrs ? attrs[n] : null),
      querySelector: () => null, contains: () => false, focus() {}, attrs,
    };
    return el;
  };
  const StageBar = new Proxy({ paint: (v) => views.push(v) }, { get: (o, k) => (k in o ? o[k] : () => {}) });
  const lib = { length: () => 1, idAt: () => 101, indexOf: () => 0, row: (id) => ({ id, filename: `${id}.mp4`, media_type: 'video' }), rowAt: () => ({ id: 101, filename: '101.mp4', media_type: 'video' }), rowsForRange: async () => [], fetchRows: async () => [], ids: Uint32Array.from([101]) };
  const ctx = {
    document: {
      body: { classList: cls(), appendChild: (el) => { if (el.id) els[el.id] = el; } }, addEventListener() {}, removeEventListener() {},
      documentElement: { clientWidth: 1200, clientHeight: 800 }, activeElement: null,
      getElementById: (id) => els[id] || null, querySelector: () => null, querySelectorAll: () => [],
      createElement: makeEl,
    },
    window: { addEventListener() {}, dispatchEvent: (e) => events.push(e) },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init && init.detail; } },
    console: { ...console, warn() {} }, setTimeout: (fn, ms) => { const h = setTimeout(fn, ms); h.unref(); return h; }, clearTimeout, setInterval: () => 0, clearInterval() {},
    Promise, JSON, Math, Date, Error, TypeError, Event, EventTarget, Map, Set, Uint32Array, Uint8Array, Array,
    MutationObserver: class { observe() {} }, EventSource: FakeEventSource,
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    showToast: (text) => toasts.push(text), showErrorToast: (err) => toasts.push(`error: ${err.message}`),
    currentMediaState: { type: 'video', currentIndex: 0 }, Library: lib,
    UpNext: { items: () => [], count: () => 0, ids: () => [], take: async () => {}, add() {}, playerChanged() {}, closePopover() {} },
    listAnchorIndex: () => 0, repeatMode: () => 'off', noteFileOpened() {}, queueNav: (fn) => fn(), miniPlayerOpen() {},
    StageBar, StageBarRules, requestAnimationFrame: () => 0,
    ...(ui ? { LovenseUI: ui } : {}),
    fetch: async (url, o = {}) => {
      if (o.body) posts.push({ url, body: JSON.parse(o.body) });
      if (url === '/api/stage/settings' && o.body && failSettings) return { ok: false, status: 400, json: async () => ({ error: 'Strength: the weakest cannot be above the strongest.' }) };
      if (url === '/api/stage/settings' && o.body) settings = { ...settings, ...JSON.parse(o.body) };
      const answer = url === '/api/stage/state' ? { open: false, mpv: basic ? { found: false, choice: 'basic' } : { found: true, choice: 'mpv' }, settings }
        : url === '/api/stage/open' ? { ok: true, mode: 'mpv' }
          : url === '/api/stage/settings' ? JSON.parse(o.body) : { ok: true };
      return { ok: true, status: 200, json: async () => answer };
    },
  };
  vm.createContext(ctx);
  vm.runInContext(`${read('player-lib/stage-rules.js')}\n${read('player-lib/stage-subs.js')}\n${read('player-lib/stage-toy.js')}\n${read('player-lib/stage-control.js')}\nglobalThis.__sc = StageControl;`, ctx);
  const stream = () => streams[streams.length - 1];
  return {
    SC: ctx.__sc, views, stream, posts, toasts, els, ctx, events,
    server: () => settings,
    toy(r) { stream().emit('toy', { type: 'toy', ...r }); },
    async open() {
      await tick(10);
      await ctx.__sc.openStage();
      stream().emit('sync', { open: true, volume: 1, current: { key: 'k1', id: 101, filename: '101.mp4', media_type: 'video' }, status: { key: 'k1', t: 3, d: 30, paused: false, state: 'playing' } });
      await tick(150);
    },
  };
}
const press = { preventDefault() {} };
/** A click on a row of the open toy menu, as its listener sees it. */
function clickRow(p, dataset, extra = {}) {
  const b = { dataset, getAttribute: () => null, ...extra };
  p.els.stageToyMenu.listeners.click({ target: { closest: () => b } });
}
const cmds = (p) => p.posts.filter(x => x.url === '/api/stage/cmd' && x.body.type === 'toy').map(x => x.body);
const saves = (p) => p.posts.filter(x => x.url === '/api/stage/settings').map(x => x.body);

test('page: no toy connected: the button is dim and named so, and a click opens the toy setup at the top right (no menu, no toast)', async () => {
  const opened = [];
  const ui = { available: () => true, openPanel: () => { opened.push('panel'); return true; } };
  const p = controlPage({ settings: { tips: false, toyOn: false }, ui });
  await p.open();
  assert.strictEqual(p.views.at(-1).toy.show, false, 'before a report: hidden');
  p.toy({ state: 'nosetup', name: '' });
  assert.deepStrictEqual(plain(p.views.at(-1).toy), { show: true, off: true, state: 'nosetup', on: false, warn: false, menu: false, label: 'No toy connected' });
  p.SC.toyMenu(press);
  assert.deepStrictEqual(opened, ['panel'], 'the toy panel opens');
  assert.deepStrictEqual(p.toasts, [], 'no go-to-Settings toast');
  assert.ok(!p.els.stageToyMenu, 'no menu');
});

test('page: no toy connected on a page without the toy button: the click says where to connect one', async () => {
  for (const ui of [null, { available: () => false, openPanel: () => { throw new Error('not called'); } }, { openPanel: () => false }]) {
    const p = controlPage({ settings: { tips: false, toyOn: false }, ui });
    await p.open();
    p.toy({ state: 'nosetup', name: '' });
    p.SC.toyMenu(press);
    assert.deepStrictEqual(p.toasts, [NO_SETUP], JSON.stringify(ui && Object.keys(ui)));
    assert.ok(!p.els.stageToyMenu, 'no menu');
  }
  assert.ok(!/Settings › Stage/.test(read('player-lib/stage-toy.js')), 'no Settings › Stage wording about the toy');
});

test('page: the toy report comes with the sync too; the button goes when Stage closes, and the menu with it', async () => {
  const p = controlPage({ settings: { tips: false, ...ON } });
  await p.open();
  p.stream().emit('sync', { open: true, volume: 1, toy: { type: 'toy', state: 'following', name: 'Lush 3' }, current: { key: 'k1', id: 101, filename: '101.mp4', media_type: 'video' }, status: { key: 'k1', t: 4, d: 30, paused: false, state: 'playing' } });
  assert.strictEqual(p.views.at(-1).toy.on, true);
  p.SC.toyMenu(press);
  assert.strictEqual(p.els.stageToyMenu.hidden, false);
  p.stream().emit('closed', { stop: true, current: null, t: 4, paused: false });
  assert.strictEqual(p.SC._state().open, false);
  assert.strictEqual(p.els.stageToyMenu.hidden, true, 'the menu went with Stage');
  assert.strictEqual(p.SC.toyOwnsDevice(), false);
});

test('page: the switch saves only toyOn; Feel saves only toyFeel; the menu stays open and shows it', async () => {
  const p = controlPage({ settings: { tips: false, ...ON } });
  await p.open();
  p.toy({ state: 'following', name: 'Lush 3' });
  p.SC.toyMenu(press);
  const m = p.els.stageToyMenu;
  assert.strictEqual(m.hidden, false);
  assert.strictEqual(m.attrs['aria-label'], 'Toy on Stage');
  assert.match(m.innerHTML, /<span class="tm-name">Lush 3<\/span>/);
  clickRow(p, { toyAct: 'follow' });
  await tick();
  assert.deepStrictEqual(saves(p), [{ toyOn: false }]);
  assert.strictEqual(m.hidden, false, 'still open');
  assert.match(m.innerHTML, /aria-checked="false" aria-label="Follow the beats on Stage"/);
  clickRow(p, { toyFeel: 'pulse' });
  await tick();
  assert.deepStrictEqual(saves(p), [{ toyOn: false }, { toyFeel: 'pulse' }]);
  assert.match(m.innerHTML, /aria-pressed="true" data-toy-feel="pulse"/);
  // The same Feel again: nothing to save.
  clickRow(p, { toyFeel: 'pulse' });
  await tick();
  assert.strictEqual(saves(p).length, 2);
  assert.strictEqual(cmds(p).length, 0, 'no command for a setting');
});

/** A Strength control as the menu has it: two inputs in a box, the words beside them. */
function fakeRange(lo, hi) {
  const words = { textContent: '' };
  const fill = { style: {} };
  const mk = (which, v) => ({ dataset: { toyRange: which }, value: String(v), attrs: {}, setAttribute(n, x) { this.attrs[n] = x; }, closest(sel) { return sel === '[data-toy-range-box]' ? box : sel === '[data-toy-range]' ? this : null; } });
  const holder = { querySelector: (sel) => (sel === '[data-toy-range-words]' ? words : null) };
  const box = {
    attrs: {}, setAttribute(n, x) { this.attrs[n] = x; }, classList: { toggle() {} },
    querySelector: (sel) => (sel === '[data-toy-range="min"]' ? min : sel === '[data-toy-range="max"]' ? max : sel === '.toy-range-fill' ? fill : null),
    closest: (sel) => (sel === '[data-toy-strength]' ? holder : null),
  };
  const min = mk('min', lo);
  const max = mk('max', hi);
  return { box, min, max, words, fill };
}

test('page: Strength saves toyMin and toyMax together, once things rest after a release, and the low end never passes the high one', async () => {
  const p = controlPage({ settings: { tips: false, ...ON } });
  await p.open();
  p.toy({ state: 'following', name: 'Lush 3' });
  p.SC.toyMenu(press);
  const m = p.els.stageToyMenu;
  const r = fakeRange(2, 14);
  // Dragging the low end past the high one: it stops there, nothing saved on the way.
  r.min.value = '17';
  m.listeners.input({ target: r.min });
  assert.strictEqual(r.min.value, '14');
  assert.strictEqual(r.words.textContent, '14 to 14 of 20');
  assert.strictEqual(r.box.attrs['aria-label'], 'Strength, 14 to 14 of 20');
  r.min.value = '5';
  m.listeners.input({ target: r.min });
  assert.strictEqual(saves(p).length, 0, 'nothing on a move');
  // A report arriving while it is held does not draw the menu again under the pointer.
  const before = m.innerHTML;
  p.toy({ state: 'following', name: 'Lush 3 (moved)' });
  assert.strictEqual(m.innerHTML, before, 'not drawn while held');
  m.listeners.change({ target: r.min });
  await tick(450);
  assert.deepStrictEqual(saves(p), [{ toyMin: 5, toyMax: 14 }]);
  assert.match(m.innerHTML, /Lush 3 \(moved\)/, 'drawn after the release');
  // The high end below the low one: it stops at it.
  const q = fakeRange(5, 14);
  q.max.value = '1';
  m.listeners.input({ target: q.max });
  assert.deepStrictEqual([q.min.value, q.max.value], ['5', '5']);
  m.listeners.change({ target: q.max });
  await tick(450);
  assert.deepStrictEqual(saves(p).at(-1), { toyMin: 5, toyMax: 5 });
  // Let go where it was: nothing to save.
  const z = fakeRange(5, 5);
  m.listeners.change({ target: z.max });
  await tick(450);
  assert.strictEqual(saves(p).length, 2);
  for (const s of saves(p)) assert.deepStrictEqual(Object.keys(s).sort(), ['toyMax', 'toyMin']);
});

test('page: a save the server refuses is taken back and said', async () => {
  const p = controlPage({ settings: { tips: false, ...ON }, failSettings: true });
  await p.open();
  p.toy({ state: 'following', name: 'Lush 3' });
  p.SC.toyMenu(press);
  clickRow(p, { toyAct: 'follow' });
  await tick();
  assert.match(p.els.stageToyMenu.innerHTML, /aria-checked="true" aria-label="Follow the beats on Stage"/, 'back as it was');
  assert.ok(p.toasts.some(t => t.startsWith('error:')));
});

test('page: Pause the toy, Start the toy again and Try again send the commands the server takes', async () => {
  const p = controlPage({ settings: { tips: false, ...ON } });
  await p.open();
  p.toy({ state: 'following', name: 'Lush 3' });
  p.SC.toyMenu(press);
  clickRow(p, { toyAct: 'pause' });
  await tick();
  p.toy({ state: 'paused', name: 'Lush 3' });
  assert.match(p.els.stageToyMenu.innerHTML, /data-toy-act="resume"/);
  assert.strictEqual(p.views.at(-1).toy.label, 'Toy on Stage, paused');
  clickRow(p, { toyAct: 'resume' });
  await tick();
  p.toy({ state: 'unreachable', name: 'Lush 3', why: 'noanswer' });
  assert.strictEqual(p.views.at(-1).toy.warn, true);
  clickRow(p, { toyAct: 'retry' });
  await tick();
  assert.deepStrictEqual(cmds(p), [{ type: 'toy', pause: true }, { type: 'toy', pause: false }, { type: 'toy', retry: true }]);
  for (const c of cmds(p)) assert.strictEqual(validateCommand(c).ok, true, JSON.stringify(c));
  // A dimmed row does nothing.
  clickRow(p, { toyAct: 'follow' }, { disabled: true });
  await tick();
  assert.strictEqual(saves(p).length, 0);
});

test('page: the menu is drawn again in place when a report comes, without closing or losing the keyboard', async () => {
  const p = controlPage({ settings: { tips: false, ...ON } });
  await p.open();
  p.toy({ state: 'finding', name: 'Lush 3', beats: { status: 'running', progress: 10 } });
  p.SC.toyMenu(press);
  const m = p.els.stageToyMenu;
  const focused = [];
  m.contains = (x) => !!(x && x.inMenu);
  m.querySelector = (sel) => ({ disabled: false, focus: () => focused.push(sel) });
  p.ctx.document.activeElement = { inMenu: true, dataset: { toyFeel: 'pulse' } };
  p.toy({ state: 'finding', name: 'Lush 3', beats: { status: 'running', progress: 55 } });
  assert.strictEqual(m.hidden, false, 'still open');
  assert.match(m.innerHTML, /55%/);
  assert.deepStrictEqual(focused, ['[data-toy-feel="pulse"]'], 'the keyboard stays on Pulse');
  // On Pause, and the report says paused: the keyboard lands on Start the toy again.
  p.ctx.document.activeElement = { inMenu: true, dataset: { toyAct: 'pause' } };
  p.toy({ state: 'paused', name: 'Lush 3' });
  assert.strictEqual(focused.at(-1), '[data-toy-act="pause"], [data-toy-act="resume"]');
  // The same report again: nothing drawn, nothing moved.
  const n = focused.length;
  p.toy({ state: 'paused', name: 'Lush 3' });
  assert.strictEqual(focused.length, n);
  // No longer set up (the address was cleared in Settings): the menu closes, the button says so.
  p.toy({ state: 'nosetup', name: '' });
  assert.strictEqual(m.hidden, true);
});

test('page: privacy mode: the menu says Toy at once, whatever name the page had', async () => {
  const p = controlPage({ settings: { tips: false, ...ON } });
  await p.open();
  p.toy({ state: 'following', name: 'Lush 3' });
  p.SC.toyMenu(press);
  p.ctx.document.body.classList.add('pm-names');
  p.toy({ state: 'following', name: 'Lush 3' });   // a report from before the server heard
  assert.ok(!p.els.stageToyMenu.innerHTML.includes('Lush'));
  assert.match(p.els.stageToyMenu.innerHTML, /<span class="tm-name">Toy<\/span>/);
  // A hostile name with privacy off: text only.
  p.ctx.document.body.classList.remove('pm-names');
  p.toy({ state: 'following', name: HOSTILE });
  assert.ok(!/<img|<script/.test(p.els.stageToyMenu.innerHTML));
});

test('page: Stage owns the toy while it is set up and not off; the page is told each time that changes', async () => {
  const p = controlPage({ settings: { tips: false, ...ON } });
  await p.open();
  assert.strictEqual(p.SC.toyOwnsDevice(), false, 'no report yet');
  p.toy({ state: 'connecting', name: '' });
  assert.strictEqual(p.SC.toyOwnsDevice(), true);
  for (const s of ['unreachable', 'ready', 'finding', 'nobeats', 'paused', 'following']) { p.toy({ state: s, name: 'a' }); assert.strictEqual(p.SC.toyOwnsDevice(), true, s); }
  p.toy({ state: 'off', name: 'a' });
  assert.strictEqual(p.SC.toyOwnsDevice(), false);
  p.toy({ state: 'nosetup', name: '' });
  assert.strictEqual(p.SC.toyOwnsDevice(), false);
  p.toy({ state: 'following', name: 'a' });
  p.stream().emit('closed', { stop: true, current: null, t: 4, paused: false });
  assert.strictEqual(p.SC.toyOwnsDevice(), false, 'closed');
  assert.deepStrictEqual(p.events.filter(e => e.type === 'vault:stage-toy').map(e => e.detail.owns), [true, false, true, false], 'once per change');
});

/* ── One owner: the player's own loop (lovense-sync.js) ────────────────── */

function loadSync() {
  const sent = [];
  const stops = [];
  const listeners = {};
  let owns = false;
  const ctx = {
    console, JSON, Math, Object, Array, Promise, Error, Float32Array, setTimeout, clearTimeout,
    performance: { now: () => Date.now() + 1e6 },
    localStorage: { getItem: () => null, setItem() {} },
    document: { addEventListener() {}, hidden: false },
    StageControl: { toyOwnsDevice: () => owns },
    LovenseApi: { isConnected: true, activeDeviceId: 'd1', setStrength: (id, s) => { sent.push(s); return Promise.resolve(true); }, stop: (id) => stops.push(id) },
    ToyFeel: require('../player-lib/toy-feel.js'),
  };
  ctx.window = { addEventListener: (n, fn) => { listeners[n] = fn; } };
  vm.createContext(ctx);
  vm.runInContext(read('player-lib/lovense/lovense-sync.js'), ctx);
  const S = ctx.window.LovenseSync;
  S.enabled = true;
  S._video = { paused: false, seeking: false, currentTime: 1, playbackRate: 1, duration: 10, addEventListener() {}, removeEventListener() {} };
  S._env = new Float32Array(400).fill(1);
  return { S, sent, stops, own: (v) => { owns = v; listeners['vault:stage-toy']({ detail: { owns: v } }); }, setOwns: (v) => { owns = v; }, listeners };
}

test('one owner: while Stage drives the toy the player\'s loop sends nothing, and carries on once Stage lets go', async () => {
  const t = loadSync();
  t.S._startLoop();
  await tick(30);
  assert.ok(t.sent.length >= 1, 'the player drives it');
  assert.strictEqual(t.S._running, true);
  // Stage takes the toy: the loop stops at once, quietly (no Stop over Stage's commands).
  t.own(true);
  assert.strictEqual(t.S._running, false);
  const n = t.sent.length;
  await tick(200);
  assert.strictEqual(t.sent.length, n, 'nothing sent');
  assert.deepStrictEqual(t.stops, []);
  // A play here (the preview pane, the mini player) while Stage has it: refused.
  t.S._startLoop();
  assert.strictEqual(t.S._running, false);
  // Stage closes or its toy is turned off: the loop carries on with what plays here.
  t.own(false);
  assert.strictEqual(t.S._running, true);
  await tick(30);
  assert.ok(t.sent.length > n);
  t.S._stopLoop();
});

test('one owner: a loop that missed the event stops itself on its next tick', async () => {
  const t = loadSync();
  t.S._startLoop();
  await tick(20);
  t.setOwns(true);              // no event
  await tick(120);
  assert.strictEqual(t.S._running, false);
  const n = t.sent.length;
  await tick(150);
  assert.strictEqual(t.sent.length, n);
  // Given back while nothing plays here (paused): nothing starts.
  t.S._video.paused = true;
  t.own(false);
  assert.strictEqual(t.S._running, false);
});

/* ── Settings › Toys ────────────────────────────────────────────────────── */

/**
 * stage-settings-ui.js and toys-settings-ui.js in a VM with stage-toy.js and
 * the player's lovense-api.js (its catalog), a fake fetch (routes: (url,
 * body) -> { status, body }), privacy mode on or off, and the toy panel's
 * state (connected: its devices, or null).
 */
function toysPage({ settings = {}, connected = null, privacy = false, routes = () => null, ui = null } = {}) {
  const posts = [];
  const toasts = [];
  const closed = [];
  const bodyCls = new Set(privacy ? ['pm-names'] : []);
  let server = StageSettings.normalize(settings);
  const ctx = {
    console, Math, JSON, Array, Object, String, Number, Boolean, Map, Set, RegExp, Promise, Error, Date, setTimeout, clearTimeout,
    crypto: globalThis.crypto,
    document: { activeElement: null, getElementById: () => null, body: { classList: { contains: (c) => bodyCls.has(c) } } },
    localStorage: { getItem: () => null, setItem() {} },
    showToast: (t) => toasts.push(t), showErrorToast: (e) => toasts.push(`error: ${e.message}`),
    // As player-lib/utils.js escapes (the text, then ").
    escapeHtml: (t) => (t ? String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;') : ''),
    vaultCloseSettings: () => closed.push(true),
    fetch: async (url, o = {}) => {
      const body = o.body ? JSON.parse(o.body) : undefined;
      if (o.method === 'POST') posts.push({ url, body });
      const own = routes(url, body);
      if (own) return { ok: own.status >= 200 && own.status < 300, status: own.status, json: async () => own.body };
      // The real checks and merge rules (lib/stage/settings.js), as the route runs them.
      if (url === '/api/stage/settings' && body) {
        const v = StageSettings.validatePatch(body, server);
        if (!v.ok) return { ok: false, status: 400, json: async () => ({ error: v.error }) };
        server = v.settings;
        return { ok: true, status: 200, json: async () => ({ ...server }) };
      }
      if (url === '/api/stage/settings') return { ok: true, status: 200, json: async () => ({ ...server }) };
      return { ok: false, status: 404, json: async () => ({}) };
    },
    ...(ui ? { LovenseUI: ui } : {}),
  };
  ctx.window = ctx;
  ctx.addEventListener = () => {};
  vm.createContext(ctx);
  vm.runInContext(`${read('player-lib/settings-kit.js')}\n${read('player-lib/stage-toy.js')}\n${read('player-lib/lovense/lovense-api.js')}\n${read('player-lib/stage-countdown.js')}\n${read('player-lib/track-progress.js')}\n${read('player-lib/stage-settings-ui.js')}\n${read('player-lib/toys-settings-ui.js')}
    ;globalThis.__t = {
      set: (s) => { _stageSettings = { ...STAGE_SETTINGS_DEFAULTS, ...s }; _stageConfirmed = { ..._stageSettings }; },
      now: () => _stageSettings,
      html: () => toysSettingsHtml(),
      click: (root, el) => _toysClick(root, { target: { closest: (sel) => (sel.split(',').some(x => x.trim().slice(1, -1).split('=')[0] in el.attrs) ? el : null) } }),
      strength: (s, id, min, max) => _toysStrengthPatch(s, id, min, max),
      apply: (s, p) => _stageApplyPatch(s, p),
      kinds: () => TOY_KINDS.map(k => k.id),
    };`, ctx);
  if (connected) { ctx.LovenseApi.isConnected = true; ctx.LovenseApi.devices = connected; }
  const t = ctx.__t;
  t.set(settings);
  const root = { querySelector: () => null, querySelectorAll: () => [], addEventListener() {} };
  /** A button as _toysClick sees it: its data- attributes. */
  const el = (attrs) => {
    const dataset = {};
    for (const [k, v] of Object.entries(attrs)) dataset[k.replace(/^data-/, '').replace(/-(\w)/g, (m, c) => c.toUpperCase())] = v;
    return { attrs, dataset };
  };
  return { t, ctx, root, el, posts, toasts, closed, saves: () => posts.filter(x => x.url === '/api/stage/settings').map(x => x.body), tests: () => posts.filter(x => x.url === '/api/stage/toy/test') };
}

const LUSH = { name: 'Lush 3', model: 'lush', motors: ['Vibrate'], min: 2, max: 14 };
const NORA = { name: 'Nora', model: 'nora', motors: ['Vibrate'], min: 4, max: 20 };
const ONE = { toyAddress: '192.168.1.23', toyDevice: 'a1', toyMin: 2, toyMax: 14, toyMotors: ['Vibrate'], toyLeadMs: 120, toyFeel: 'energy', toyOn: true, toyKnown: { a1: LUSH } };
const TWO = { ...ONE, toyKnown: { a1: LUSH, n2: NORA } };
const DEVICES = [{ id: 'a1', name: 'lush', nickname: 'Lush 3', battery: 82 }, { id: 'n2', name: 'nora', nickname: 'Nora', battery: 64 }];

test('Toys page: one toy: the connection, the toy in use with its battery, one motor, Strength; Feel and timing; Follow; no tab strip and no address box', () => {
  const p = toysPage({ settings: ONE, connected: DEVICES.slice(0, 1) });
  const h = p.t.html();
  assert.ok(h.startsWith('<div class="toys-page" data-toys-page>'));
  assert.ok(!/role="tablist"|role="tab"/.test(h), 'one kind of toy: no tab strip');
  assert.deepStrictEqual(plain(p.t.kinds()), ['lovense'], 'built from a list of kinds (Lovense only)');
  assert.ok(!/Handy/i.test(h) && !/Handy/i.test(read('player-lib/toys-settings-ui.js')), 'no Handy wording');
  // Card 1: Lovense Remote
  assert.match(h, /<h3 class="settings-card-h">Lovense Remote<\/h3>/);
  assert.match(h, /data-sfind="toysLovense">[\s\S]*<span class="toys-dot on" data-toys-dot aria-hidden="true"><\/span><span data-toys-status>Lovense Remote is connected, 1 toy<\/span>/);
  assert.match(h, /Connect and disconnect with the toy button at the top right of Vault\. The address is typed there and nowhere else\./);
  assert.match(h, /<button type="button" class="settings-btn" data-toys-open>Open toy setup<\/button>/);
  assert.ok(!/type="text"|data-stage-toy-addr|placeholder="192/.test(h), 'no address box');
  assert.ok(!/Use the toy already set up in the player/.test(h));
  // Card 2: Your toys
  assert.match(h, /<h3 class="settings-card-h">Your toys<\/h3>\s*<p class="settings-note toys-card-note">Each toy keeps its own motors and strength\. One toy follows the beats at a time\.<\/p>/);
  assert.match(h, /<div class="toys-toy is-active" data-toys-toy="a1">[\s\S]*<span class="toys-toy-name">Lush 3<\/span>[\s\S]*data-toys-batt="a1">82% battery<\/span>[\s\S]*<span class="toys-inuse">In use<\/span>/);
  const motors = [...h.matchAll(/data-toys-motor="(\w+)" data-toys-id="a1" aria-pressed="(true|false)">([^<]+)</g)].map(m => [m[1], m[2], m[3]]);
  assert.deepStrictEqual(motors, [['Vibrate', 'true', 'Vibrate']], 'a one-motor toy: its single pill');
  assert.match(h, /data-toys-strength="a1">[\s\S]*aria-label="Strength, 2 to 14 of 20" data-toy-range-box>[\s\S]*data-toy-range-words>2 to 14 of 20</);
  assert.ok(!/data-toys-use=|data-toys-forget=/.test(h), 'the toy in use has neither Use nor Forget');
  // Card 3: Feel and timing
  assert.match(h, /<h3 class="settings-card-h">Feel and timing<\/h3>\s*<p class="settings-note toys-card-note">The same for every toy\.<\/p>/);
  assert.match(h, /data-sfind="toysFeel">[\s\S]*data-toys-feel="energy" aria-pressed="true">Energy<\/button><button type="button" class="stage-pic-chip" data-toys-feel="pulse" aria-pressed="false">Pulse</);
  assert.match(h, /data-sfind="toysTiming">[\s\S]*type="number" min="0" max="400" step="10" data-toys-lead value="120"[\s\S]*ms early[\s\S]*data-toys-test>Test the toy<\/button>/);
  // Card 4: Follow the beats on Stage
  assert.match(h, /data-sfind="toysFollow">[\s\S]*Follow the beats on Stage[\s\S]*While Stage plays, Vault itself talks to Lovense Remote, so the toy keeps going when this tab is in the background\. The toy button on the Stage bar switches this too\. Full Stage only\.[\s\S]*<input type="checkbox" data-toys-on checked>/);
  assert.match(h, /<p class="settings-note toys-note">In the player, the Vibe button on the player bar turns the toy on, as before\.<\/p>/);
  assert.match(h, /<div data-toys-more>/, 'shown with a toy');
});

test('Toys page: two toys: each with its own motors (the model\'s catalog) and strength, Use this toy and Forget on the one not in use', () => {
  const p = toysPage({ settings: TWO, connected: DEVICES });
  const h = p.t.html();
  assert.match(h, /Lovense Remote is connected, 2 toys/);
  assert.ok(h.indexOf('data-toys-toy="a1"') < h.indexOf('data-toys-toy="n2"'), 'the toy in use first');
  assert.match(h, /<div class="toys-toy" data-toys-toy="n2">[\s\S]*<span class="toys-toy-name">Nora<\/span>[\s\S]*data-toys-batt="n2">64% battery<\/span>[\s\S]*data-toys-use="n2">Use this toy<\/button>[\s\S]*data-toys-forget="n2" aria-label="Forget Nora">Forget<\/button>/);
  const nora = [...h.matchAll(/data-toys-motor="(\w+)" data-toys-id="n2" aria-pressed="(true|false)">([^<]+)</g)].map(m => [m[1], m[2], m[3]]);
  assert.deepStrictEqual(nora, [['Vibrate', 'true', 'Vibrate'], ['Rotate', 'false', 'Rotate']]);
  assert.match(h, /data-toys-strength="n2">[\s\S]*data-toy-range-words>4 to 20 of 20</);
  // Not connected in this tab: no battery, and the status says Stage keeps the toy.
  const q = toysPage({ settings: TWO });
  const g = q.t.html();
  assert.match(g, /<span class="toys-dot" data-toys-dot aria-hidden="true"><\/span><span data-toys-status>Lovense Remote is not connected in this tab\.<\/span>/);
  assert.match(g, /Stage keeps the toy you connected until you press Disconnect\./);
  assert.match(g, /data-toys-batt="a1"><\/span>/, 'no battery without the panel');
});

test('Toys page: no toy yet: only the connection card says what to do; the rest is hidden with a plain sentence', () => {
  const p = toysPage({ settings: {} });
  const h = p.t.html();
  assert.match(h, /<span data-toys-status>No toy connected yet\.<\/span>[\s\S]*<span data-toys-status-sub>Connect one with the toy button at the top right of Vault\.<\/span>/);
  assert.match(h, /data-toys-open>Open toy setup</);
  assert.match(h, /<p class="settings-note toys-none" data-toys-none>Your toys show here once one is connected with the toy button at the top right of Vault\.<\/p>/);
  assert.match(h, /<div data-toys-more hidden>/, 'Feel, Timing and Follow hidden');
  // Disconnected (no address) but toys remembered: shown.
  assert.match(toysPage({ settings: { ...TWO, toyAddress: '' } }).t.html(), /<div data-toys-more>/);
});

test('Toys page: privacy mode calls every toy Toy (numbered), in names and labels', () => {
  const p = toysPage({ settings: TWO, connected: DEVICES, privacy: true });
  const h = p.t.html();
  assert.ok(!/Lush|Nora/.test(h), 'no toy name');
  assert.match(h, /<span class="toys-toy-name">Toy 1<\/span>[\s\S]*<span class="toys-toy-name">Toy 2<\/span>/);
  assert.match(h, /aria-label="Forget Toy 2"/);
  assert.match(h, /aria-label="Motors of Toy 1"/);
  assert.match(toysPage({ settings: ONE, privacy: true }).t.html(), /<span class="toys-toy-name">Toy<\/span>/, 'one toy: Toy');
});

test('Toys page: a hostile toy name from the network stays text, in the name and in every label', () => {
  const hostile = { ...ONE, toyKnown: { a1: LUSH, e9: { name: HOSTILE, model: HOSTILE, motors: ['Vibrate'], min: 1, max: 2 } } };
  const h = toysPage({ settings: hostile }).t.html();
  assert.ok(!/<img|<script|onerror="/.test(h), 'no markup from the name');
  assert.ok(h.includes('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;'));
  assert.match(h, /aria-label="Forget &lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/);
  // The page uses the app's escapeHtml.
  assert.match(read('player-lib/toys-settings-ui.js'), /typeof escapeHtml === 'function' \? escapeHtml\(/);
});

test('Toys page: Use this toy, Forget, motors, Feel and Strength save the right keys; the last motor stays on', async () => {
  const p = toysPage({ settings: TWO, connected: DEVICES });
  const click = async (attrs) => { p.t.click(p.root, p.el(attrs)); await tick(); };
  await click({ 'data-toys-use': 'n2' });
  assert.deepStrictEqual(plain(p.saves().at(-1)), { toyDevice: 'n2' });
  // The page switches at once to Nora's own values (the server does the same).
  assert.deepStrictEqual([p.t.now().toyDevice, p.t.now().toyMin, p.t.now().toyMax], ['n2', 4, 20]);
  p.t.set(TWO);
  await click({ 'data-toys-forget': 'n2' });
  assert.deepStrictEqual(plain(p.saves().at(-1)), { toyKnown: { n2: null } });
  p.t.set(TWO);
  const n = p.saves().length;
  await click({ 'data-toys-forget': 'a1' });
  assert.strictEqual(p.saves().length, n, 'the toy in use is not forgotten');
  // Motors: the toy in use through the keys in use; another toy through its entry.
  await click({ 'data-toys-motor': 'Rotate', 'data-toys-id': 'n2' });
  assert.deepStrictEqual(plain(p.saves().at(-1)), { toyKnown: { n2: { motors: ['Vibrate', 'Rotate'] } } });
  p.t.set(TWO);
  const m = p.saves().length;
  await click({ 'data-toys-motor': 'Vibrate', 'data-toys-id': 'a1' });
  assert.strictEqual(p.saves().length, m, 'the last motor on stays on');
  await click({ 'data-toys-feel': 'pulse' });
  assert.deepStrictEqual(plain(p.saves().at(-1)), { toyFeel: 'pulse' });
  // Strength: the keys in use for the toy in use, the entry for another.
  assert.deepStrictEqual(plain(p.t.strength(TWO, 'a1', 3, 9)), { toyMin: 3, toyMax: 9 });
  assert.deepStrictEqual(plain(p.t.strength(TWO, 'n2', 5, 6)), { toyKnown: { n2: { min: 5, max: 6 } } });
  // A toyKnown change on the page before the server answers: the others stay.
  const after = p.t.apply(TWO, { toyKnown: { n2: { min: 5 } } });
  assert.deepStrictEqual(plain(Object.keys(after.toyKnown)), ['a1', 'n2']);
  assert.strictEqual(after.toyKnown.n2.min, 5);
  assert.strictEqual(after.toyKnown.n2.name, 'Nora');
});

test('Toys page: Open toy setup closes Settings and opens the panel at the top right; with no panel on the page it says where it is', async () => {
  const opened = [];
  const p = toysPage({ settings: ONE, ui: { available: () => true, openPanel: () => { opened.push(true); return true; } } });
  p.t.click(p.root, p.el({ 'data-toys-open': '' }));
  assert.deepStrictEqual([p.closed.length, opened.length], [1, 1]);
  const q = toysPage({ settings: ONE });
  q.t.click(q.root, q.el({ 'data-toys-open': '' }));
  assert.deepStrictEqual(q.toasts, ['Connect a toy with the toy button at the top right of Vault.']);
  assert.strictEqual(q.closed.length, 0, 'Settings stays open');
});

test('Toys page: Test the toy says what came back in plain words, about the toy button, never an address box', async () => {
  const words = {
    ok: [200, { ok: true, rttMs: 40 }, 'The toy buzzed.'],
    UNREACHABLE: [200, { ok: false, code: 'UNREACHABLE' }, 'Nothing answered at the toy’s address. Check that the Lovense Remote app is open.'],
    NOTOY: [200, { ok: false, code: 'NOTOY' }, 'The toy in use is not connected to the Lovense Remote app.'],
    NOSETUP: [409, { ok: false, code: 'NOSETUP', error: 'x' }, 'Connect a toy first with the toy button at the top right of Vault.'],
    LOCKED: [423, { ok: false, code: 'VAULT_LOCKED', error: 'x' }, 'Vault is locked. Unlock it first.'],
  };
  for (const [k, [status, body, text]] of Object.entries(words)) {
    const out = { textContent: '', classList: { toggle() {} } };
    const p = toysPage({ settings: ONE, routes: (url) => (url === '/api/stage/toy/test' ? { status, body } : null) });
    p.root.querySelector = (sel) => (sel === '[data-toys-page]' ? {} : sel === '[data-toys-test-out]' ? out : null);
    p.t.click(p.root, p.el({ 'data-toys-test': '' }));
    await tick(30);
    assert.deepStrictEqual(plain(p.tests()), [{ url: '/api/stage/toy/test' }], `${k}: no body`);
    assert.strictEqual(out.textContent, text, k);
  }
});

test('Settings search: the toy rows point at Settings › Toys; the address entry is gone', () => {
  const src = read('player-lib/settings-search.js');
  const entries = [...src.matchAll(/\{ page: '(\w+)', id: '(toys\w*)', label: '([^']+)',\s*desc: '([^']+)',\s*keywords: \[([^\]]+)\] \}/g)];
  assert.deepStrictEqual(entries.map(m => m[2]), ['toysLovense', 'toysYours', 'toysFeel', 'toysTiming', 'toysFollow']);
  for (const m of entries) {
    assert.strictEqual(m[1], 'toys', m[2]);
    for (const k of ['toy', 'lovense']) assert.ok(m[5].includes(`'${k}'`), `${m[2]}: ${k}`);
    assert.ok(!/[–—]/.test(m[0]), m[2]);
  }
  assert.ok(!/stageToy|Lovense Remote address/.test(src), 'no Stage toy entries, no address entry');
  // Every entry is on the page.
  const h = toysPage({ settings: ONE }).t.html();
  for (const m of entries) assert.ok(h.includes(`data-sfind="${m[2]}"`), m[2]);
  // The page is in the menu, in You, right after Stage, with the toy icon.
  const kit = read('player-lib/settings-kit.js');
  assert.match(kit, /\{ id: 'stage', title: 'Stage', icon: 'stage' \},\s*\{ id: 'toys', title: 'Toys', icon: 'toy' \},\s*\] \}/);
});

test('no em or en dash in the words the toy adds', () => {
  const p = toysPage({ settings: TWO, connected: DEVICES });
  const texts = [
    JSON.stringify(StageToy.WORDS), JSON.stringify(StageToy.TEST_WORDS), p.t.html(), toysPage({ settings: {} }).t.html(),
    ...StageToy.STATES.map(st => menu({ state: st, name: 'x', beats: { status: 'error', progress: 3 }, why: 'notlovense' })),
    read('player-lib/stage-toy.js'), read('player-lib/stage-bar.js'), read('player-lib/stage-control.js'), read('player-lib/stage-settings-ui.js'),
    read('player-lib/toys-settings-ui.js'), read('player-lib/toy-link.js'),
    // lovense-ui.js (shipped before) has dashes in its old comments: the line added to the panel is checked.
    /const STAGE_LINE = '([^']+)'/.exec(read('player-lib/lovense/lovense-ui.js'))[1],
  ];
  for (const x of texts) assert.ok(!/[–—]/.test(x), x.slice(0, 80));
});

test('panel: one line under the status while connected, and nothing else new; the panel can be opened from elsewhere', () => {
  const ui = read('player-lib/lovense/lovense-ui.js');
  assert.match(ui, /const STAGE_LINE = 'Stage uses this toy too\. Turn it on from the toy button on the Stage bar\.';/);
  assert.match(ui, /<div class="lovense-row lovense-stage-line" id="lovStageLine" hidden>\$\{STAGE_LINE\}<\/div>/);
  assert.match(ui, /if \(stageLine\) stageLine\.hidden = !LovenseApi\.isConnected;/);
  assert.match(ui, /window\.LovenseUI = \{/);
  // Still no connect on page load: connecting stays a gesture.
  assert.match(ui, /NO auto-connect on load/);
  assert.ok(!/LovenseApi\.connect\([^)]*\)[^\n]*DOMContentLoaded/.test(ui));
});

/* ── Strength by keys (after the end-to-end check) ──────────────────────── */

test('page: arrow keys on Strength save once, after the keys rest, not on each key or repeat; closing the menu saves what waits', async () => {
  const p = controlPage({ settings: { tips: false, ...ON } });
  await p.open();
  p.toy({ state: 'following', name: 'Lush 3' });
  p.SC.toyMenu(press);
  const m = p.els.stageToyMenu;
  const r = fakeRange(2, 14);
  // ArrowRight held down: the browser moves the thumb and sends input + change on each repeat.
  for (const v of ['3', '4', '5', '6']) { r.min.value = v; m.listeners.input({ target: r.min }); m.listeners.change({ target: r.min }); await tick(60); }
  assert.strictEqual(saves(p).length, 0, 'nothing while the keys go on');
  const before = m.innerHTML;
  p.toy({ state: 'following', name: 'Lush 3 (moved)' });
  assert.strictEqual(m.innerHTML, before, 'not drawn again under the keyboard');
  await tick(450);
  assert.deepStrictEqual(saves(p), [{ toyMin: 6, toyMax: 14 }]);
  assert.match(m.innerHTML, /Lush 3 \(moved\)/, 'drawn once it rests');
  // A key, then the menu closes at once (Escape, a click outside): saved, not lost.
  const q = fakeRange(6, 14);
  q.max.value = '13';
  m.listeners.input({ target: q.max });
  m.listeners.change({ target: q.max });
  p.stream().emit('settings', {});            // nothing to do with it
  p.SC.toyMenu(press);                         // the button again: the menu closes
  assert.strictEqual(m.hidden, true);
  await tick();
  assert.deepStrictEqual(saves(p).at(-1), { toyMin: 6, toyMax: 13 });
  await tick(450);
  assert.strictEqual(saves(p).length, 2, 'and not saved twice');
});

/**
 * The preview pane's arrow keys (player-lib/dock.js): under Stage they move the
 * pane's pick, and they used to take the arrows from a focused slider too
 * (preventDefault), so Strength in the toy menu did not move by keys.
 */
function dockKeys() {
  const keydowns = [];
  const picked = [];
  const ctx = {
    console, Math, Number, String, Array, Object, JSON, Map, Set, Promise, Date,
    window: { innerWidth: 1600, addEventListener() {} },
    document: {
      readyState: 'loading', addEventListener: (n, fn) => { if (n === 'keydown') keydowns.push(fn); },
      getElementById: (id) => (id === 'miniPlayer' ? { classList: { contains: (c) => c === 'active' } } : null), querySelector: () => null,
    },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    stagePreviewForcing: () => true,
    isTypingTarget: (el) => el.tagName === 'INPUT' && !/^(range|checkbox|radio|button)$/.test(el.type),
    Library: { length: () => 10, indexOf: () => 3, idAt: (i) => 100 + i },
    picked,
  };
  vm.createContext(ctx);
  vm.runInContext(`${read('player-lib/dock.js')}
    _dockShown = true; _dockSelectedId = 103;
    dockModalLayerOpen = () => false; dockGridCols = () => 4; dockReveal = () => {}; dockSelect = (id) => picked.push(id);`, ctx);
  const press = (key, target) => {
    const e = { key, target, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    for (const fn of keydowns) fn(e);
    return e;
  };
  return { press, picked };
}

test('keys: a focused slider keeps its arrow keys; the preview pane does not take them (nor move its pick)', () => {
  const d = dockKeys();
  const slider = { tagName: 'INPUT', type: 'range', closest: () => null };
  for (const key of ['ArrowRight', 'ArrowLeft', 'ArrowUp', 'ArrowDown']) {
    const e = d.press(key, slider);
    assert.strictEqual(e.defaultPrevented, false, key);
  }
  assert.deepStrictEqual(d.picked, [], 'the pick did not move');
  // Elsewhere the pane's arrows are as before.
  const tile = { tagName: 'DIV', closest: () => null };
  const e = d.press('ArrowRight', tile);
  assert.strictEqual(e.defaultPrevented, true);
  assert.deepStrictEqual(d.picked, [104]);
});

/* ── One owner: nothing at all from the player while Stage has the toy ──── */

test('one owner: while Stage drives the toy, pause, end, a new file, the lock and turning it off send no Stop', async () => {
  const t = loadSync();
  t.setOwns(true);
  t.S._stopDevice();
  t.S.lockStop();
  t.S.detach();
  t.S.setEnabled(false);
  assert.deepStrictEqual(t.stops, [], 'no Stop');
  assert.strictEqual(t.sent.length, 0, 'no level');
  // The video's own pause / ended (the handlers it binds).
  const hs = {};
  const video = { paused: false, seeking: false, currentTime: 1, playbackRate: 1, duration: 10, addEventListener: (n, fn) => { hs[n] = fn; }, removeEventListener() {} };
  t.S._video = video;
  t.S._bindVideo(video);
  hs.pause(); hs.ended();
  assert.deepStrictEqual(t.stops, []);
  // Given back: Stop goes out again as it always did.
  t.setOwns(false);
  hs.pause();
  t.S.lockStop();
  assert.strictEqual(t.stops.length, 2);
});

test('one owner: a hidden tab while Stage drives the toy sends no Stop either', () => {
  const t = loadSyncWithDoc();
  t.S._running = true;
  t.setOwns(true);
  t.doc.hidden = true;
  t.fire('visibilitychange');
  assert.deepStrictEqual(t.stops, []);
  t.setOwns(false);
  t.S._running = true;
  t.fire('visibilitychange');
  assert.strictEqual(t.stops.length, 1, 'as before when Stage does not have it');
});

function loadSyncWithDoc() {
  const stops = [];
  const on = {};
  let owns = false;
  const doc = { hidden: false, addEventListener: (n, fn) => { on[n] = fn; } };
  const ctx = {
    console, JSON, Math, Object, Array, Promise, Error, Float32Array, setTimeout, clearTimeout,
    performance: { now: () => Date.now() },
    localStorage: { getItem: () => null, setItem() {} },
    document: doc,
    StageControl: { toyOwnsDevice: () => owns },
    LovenseApi: { isConnected: true, activeDeviceId: 'd1', setStrength: () => Promise.resolve(true), stop: (id) => stops.push(id), stopKeepalive() {} },
    ToyFeel: require('../player-lib/toy-feel.js'),
  };
  ctx.window = { addEventListener() {} };
  vm.createContext(ctx);
  vm.runInContext(read('player-lib/lovense/lovense-sync.js'), ctx);
  const S = ctx.window.LovenseSync;
  S.installSafetyNets();
  return { S, stops, doc, setOwns: (v) => { owns = v; }, fire: (n) => on[n]({ key: 'x' }) };
}
