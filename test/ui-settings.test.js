/**
 * The look and behaviour settings in vault-settings.json (lib/ui-settings.js,
 * the `ui` key on /api/settings/app) and the page side that keeps them in step
 * with localStorage (player-lib/settings.js, "Lasting copy").
 *
 * Server: only known keys with the right type and range are stored, nothing
 * reaches a prototype, an oversize change is refused whole, changes merge key
 * by key, an older file without the key still works and keeps its other
 * settings, and the route answers nothing while locked.
 *
 * Page (settings.js run in a vm against the real server): a browser uploads its
 * own choices when the file has none, a second browser takes the file's values
 * (keeping a one-time backup of its own), two tabs do not wipe each other's
 * changes, and a change made while Vault does not answer is kept and sent later.
 */

require('./helpers/no-real-lm');   // never the user's own LM Studio
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const vm = require('node:vm');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-uisettings-'));
const SETTINGS_FILE = path.join(tmp, 'settings.json');
process.env.VAULT_DB = path.join(tmp, 'library.db');
process.env.VAULT_SETTINGS_FILE = SETTINGS_FILE;
process.env.VAULT_OFFLINE = '1';
delete process.env.VAULT_DB_PASSWORD;

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8').replace(/\r\n/g, '\n');

const db = require('../lib/database');
const vault = require('../lib/vault');
const uiSettings = require('../lib/ui-settings');
const { app } = require('../server/index');

let server;
let port;

test.before(async () => {
  db.init();
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  port = server.address().port;
});
test.after(async () => {
  vault._locked = false;
  await new Promise((resolve) => server.close(resolve));
  db.close();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
});

/** Raw request, so a body can carry keys JSON.stringify would never write. */
function raw(method, target, { body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const h = { ...headers };
    if (body !== undefined) { h['Content-Type'] = 'application/json'; h['Content-Length'] = Buffer.byteLength(body); }
    const req = http.request({ host: '127.0.0.1', port, method, path: target, headers: h }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}
const getApp = () => raw('GET', '/api/settings/app');
const postUi = (ui, extra = {}) => raw('POST', '/api/settings/app', { body: JSON.stringify({ ui, ...extra }) });

const fileNow = () => { try { return JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')); } catch { return null; } };
const resetFile = (obj) => {
  if (obj === undefined) { try { fs.unlinkSync(SETTINGS_FILE); } catch {} return; }
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(obj, null, 2));
};

const THEME_ROSE = { mode: 'light', palette: 'rose', custom: { accent: '#2dd4bf', second: '#f5b83d', tint: true } };
const THEME_FOREST = { mode: 'dark', palette: 'forest', custom: { accent: '#2dd4bf', second: '#f5b83d', tint: true } };

/* ── Server ──────────────────────────────────────────────────────────── */

test('server: no file at all reads as no settings yet, and the first change creates it', async () => {
  resetFile(undefined);
  const g = await getApp();
  assert.strictEqual(g.status, 200);
  assert.strictEqual(g.json.ui, null);
  const p = await postUi({ cardSize: 'L' });
  assert.strictEqual(p.status, 200);
  assert.deepStrictEqual(p.json.ui, { cardSize: 'L' });
  assert.deepStrictEqual(fileNow().ui, { cardSize: 'L' });
});

test('server: an older file without the key keeps every setting it had', async () => {
  resetFile({ serverPort: 9123, autolockMinutes: 5, instanceName: 'Den', stage: { lineColor: '#ff0000' } });
  const g = await getApp();
  assert.strictEqual(g.status, 200);
  assert.strictEqual(g.json.ui, null, 'no ui key reads as none yet');
  const p = await postUi({ privacyMode: true, theme: THEME_ROSE });
  assert.strictEqual(p.status, 200);
  const f = fileNow();
  assert.strictEqual(f.serverPort, 9123);
  assert.strictEqual(f.autolockMinutes, 5);
  assert.strictEqual(f.instanceName, 'Den');
  assert.deepStrictEqual(f.stage, { lineColor: '#ff0000' });
  assert.deepStrictEqual(f.ui, { privacyMode: true, theme: THEME_ROSE });
});

test('server: changes merge key by key, never replacing the whole object', async () => {
  resetFile({ ui: { cardSize: 'L', theme: THEME_ROSE } });
  await postUi({ libraryView: 'table' });
  await postUi({ cardSize: 'S' });
  assert.deepStrictEqual(fileNow().ui, { cardSize: 'S', theme: THEME_ROSE, libraryView: 'table' });
  assert.deepStrictEqual((await getApp()).json.ui, { cardSize: 'S', theme: THEME_ROSE, libraryView: 'table' });
});

test('server: wrong types and out-of-range values are refused, the good ones in the same change kept', async () => {
  resetFile({ ui: { cardSize: 'M' } });
  const bad = {
    privacyMode: 'yes',
    cardSize: 'XL',
    scanWorkers: 99,
    unlockHoldSeconds: 1.5,
    cardMinWidth: 50,
    repeatMode: 'shuffle',
    tableColumns: ['name', { x: 1 }],
    selBarPinned: 'play',
    popSort: { language: 'random' },
    privacyHide: { paths: 'true' },
    theme: { mode: 'light', palette: 'rose', custom: { accent: 'red', second: '#f5b83d', tint: true } },
  };
  const p = await postUi({ ...bad, resumePlayback: false, facesCardWidth: 200 });
  assert.strictEqual(p.status, 200);
  assert.deepStrictEqual([...p.json.uiRejected].sort(), Object.keys(bad).sort());
  assert.deepStrictEqual(fileNow().ui, { cardSize: 'M', resumePlayback: false, facesCardWidth: 200 });

  const all = await postUi(bad);
  assert.strictEqual(all.status, 400, 'nothing usable: refused');
  assert.ok(Array.isArray(all.json.uiRejected));
  assert.deepStrictEqual(fileNow().ui, { cardSize: 'M', resumePlayback: false, facesCardWidth: 200 }, 'file untouched');

  for (const theme of [
    { mode: 'light', palette: 'rose', custom: { accent: '#12345g', second: '#f5b83d', tint: true } },
    { mode: 'light', palette: 'rose', custom: { accent: '#123', second: '#f5b83d', tint: true } },
    { mode: 'light', palette: 'url(javascript:1)', custom: { accent: '#123456', second: '#f5b83d', tint: true } },
    { mode: 'dark', glow: true },
    { custom: { accent: '#123456', shadow: '#000000' } },
    'rose',
  ]) {
    const r = await postUi({ theme });
    assert.strictEqual(r.status, 400, JSON.stringify(theme));
  }
  const ok = await postUi({ theme: { mode: 'system', palette: 'custom', custom: { accent: '#ABCDEF', second: '#00ff00', tint: false } } });
  assert.strictEqual(ok.status, 200);
  assert.deepStrictEqual(fileNow().ui.theme, { mode: 'system', palette: 'custom', custom: { accent: '#abcdef', second: '#00ff00', tint: false } });
});

test('server: unknown keys are dropped, and ui can never reach the port, autolock or Stage settings', async () => {
  resetFile({ serverPort: 9123, autolockMinutes: 5, stage: { lineColor: '#ff0000' }, ui: { cardSize: 'M' } });
  const p = await postUi({
    serverPort: 1025, autolockMinutes: 0, stage: { lineColor: '#000000' }, ui: { x: 1 },
    _lastMediaId: 42, dockWidth: 900, wall: { source: 'c:1' }, libraryDeepOpen: true, cardSize: 'L',
  });
  assert.strictEqual(p.status, 200);
  assert.deepStrictEqual([...p.json.uiRejected].sort(),
    ['_lastMediaId', 'autolockMinutes', 'dockWidth', 'libraryDeepOpen', 'serverPort', 'stage', 'ui', 'wall']);
  const f = fileNow();
  assert.strictEqual(f.serverPort, 9123);
  assert.strictEqual(f.autolockMinutes, 5);
  assert.deepStrictEqual(f.stage, { lineColor: '#ff0000' });
  assert.deepStrictEqual(f.ui, { cardSize: 'L' });
  assert.ok(!('savedPort' in p.json) && !('autolockMinutes' in p.json), 'only ui was changed');
});

test('server: prototype keys are refused and pollute nothing', async () => {
  resetFile({ ui: { cardSize: 'M' } });
  const body = '{"ui":{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}},'
    + '"prototype":{"polluted":true},"toString":"x","hasOwnProperty":1,'
    + '"privacyHide":{"__proto__":true,"paths":true},"popSort":{"__proto__":"az"},'
    + '"tableColumns":["__proto__"],"cardSize":"S"}}';
  const p = await raw('POST', '/api/settings/app', { body });
  assert.strictEqual(p.status, 200);
  assert.strictEqual(({}).polluted, undefined);
  assert.strictEqual(Object.prototype.polluted, undefined);
  for (const k of ['__proto__', 'constructor', 'prototype', 'toString', 'hasOwnProperty', 'privacyHide', 'popSort', 'tableColumns']) {
    assert.ok(p.json.uiRejected.includes(k), `${k} refused`);
  }
  const text = fs.readFileSync(SETTINGS_FILE, 'utf8');
  assert.ok(!/__proto__|polluted|constructor/.test(text), 'nothing of it reached the file');
  assert.deepStrictEqual(fileNow().ui, { cardSize: 'S' });

  // A hand-edited file with the same keys is cleaned on read.
  fs.writeFileSync(SETTINGS_FILE, '{"ui":{"__proto__":{"polluted":true},"cardSize":"L","privacyMode":"yes","bogus":1}}');
  const g = await getApp();
  assert.deepStrictEqual(g.json.ui, { cardSize: 'L' });
  assert.strictEqual(({}).polluted, undefined);
});

test('server: a change that is not an object, or is too large, is refused whole', async () => {
  resetFile({ ui: { cardSize: 'M' } });
  for (const ui of [null, 'cardSize', 7, ['cardSize', 'L']]) {
    const r = await postUi(ui);
    assert.strictEqual(r.status, 400, JSON.stringify(ui));
  }
  const pad = {};
  for (let i = 0; i < 2000; i++) pad[`k${i}`] = 'x'.repeat(10);
  const big = await postUi({ ...pad, cardSize: 'L' });
  assert.strictEqual(big.status, 413);
  assert.strictEqual(big.json.code, 'UI_SETTINGS_TOO_LARGE');
  const bigValue = await postUi({ cardSize: 'L', tableColumns: Array.from({ length: 3000 }, (_, i) => `column${i}`) });
  assert.strictEqual(bigValue.status, 413);
  // Within the size cap but over a list cap: that key only.
  const longList = await postUi({ cardSize: 'L', tableColumns: Array(15).fill('title') });
  assert.strictEqual(longList.status, 200);
  assert.deepStrictEqual(longList.json.uiRejected, ['tableColumns']);
  assert.deepStrictEqual(fileNow().ui, { cardSize: 'L' });
  assert.ok(uiSettings.MAX_BYTES <= 16 * 1024);
});

test('server: the other settings on the route still work, and ui does not disturb them', async () => {
  resetFile({});
  const r = await postUi({ cardSize: 'S' }, { instanceName: 'Attic', passwordPromptSeen: true });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.json.instanceName, 'Attic');
  const f = fileNow();
  assert.strictEqual(f.instanceName, 'Attic');
  assert.strictEqual(f.passwordPromptSeen, true);
  assert.deepStrictEqual(f.ui, { cardSize: 'S' });
  // A bad ui is checked first: the good setting next to it is not applied.
  const bad = await postUi('nope', { instanceName: 'Garage' });
  assert.strictEqual(bad.status, 400);
  assert.strictEqual(fileNow().instanceName, 'Attic');
  // Nothing at all to change is still refused as before.
  const none = await raw('POST', '/api/settings/app', { body: '{}' });
  assert.strictEqual(none.status, 400);
});

test('server: while locked the route answers 423 both ways and the file is not touched', async () => {
  resetFile({ ui: { cardSize: 'M' } });
  const before = fs.readFileSync(SETTINGS_FILE, 'utf8');
  vault.bootLocked();
  try {
    const g = await getApp();
    assert.strictEqual(g.status, 423);
    assert.strictEqual(g.json.ui, undefined, 'nothing of the settings is answered');
    const p = await postUi({ cardSize: 'L' });
    assert.strictEqual(p.status, 423);
  } finally { vault._locked = false; }
  assert.strictEqual(fs.readFileSync(SETTINGS_FILE, 'utf8'), before);
});

test('server: another site\'s page cannot write them', async () => {
  resetFile({ ui: { cardSize: 'M' } });
  const csrf = await raw('POST', '/api/settings/app', {
    body: JSON.stringify({ ui: { cardSize: 'L' } }), headers: { Origin: 'http://evil.example' },
  });
  assert.strictEqual(csrf.status, 403);
  const site = await raw('POST', '/api/settings/app', {
    body: JSON.stringify({ ui: { cardSize: 'L' } }), headers: { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'cors' },
  });
  assert.strictEqual(site.status, 403);
  const read = await raw('GET', '/api/settings/app', { headers: { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'cors' } });
  assert.strictEqual(read.status, 403);
  assert.deepStrictEqual(fileNow().ui, { cardSize: 'M' });
});

test('server: the file is written whole (temporary file, then renamed), with nothing left beside it', async () => {
  resetFile({ ui: { cardSize: 'M' } });
  for (let i = 0; i < 5; i++) await postUi({ cardMinWidth: 200 + i * 10 });
  const left = fs.readdirSync(tmp).filter(f => f.startsWith('settings.json') && f !== 'settings.json');
  assert.deepStrictEqual(left, []);
  assert.strictEqual(fileNow().ui.cardMinWidth, 240);
});

test('server: a stored Classic look (removed in 3.12.1) never reaches a page, is refused, and goes on the next save', async () => {
  resetFile({ ui: { layoutStyle: 'classic', cardSize: 'L' } });
  assert.deepStrictEqual((await getApp()).json.ui, { cardSize: 'L' }, 'not handed to the page');
  const c = await postUi({ layoutStyle: 'classic' });
  assert.strictEqual(c.status, 400, 'an older page sending it is refused');
  assert.deepStrictEqual(c.json.uiRejected, ['layoutStyle']);
  assert.deepStrictEqual(fileNow().ui, { layoutStyle: 'classic', cardSize: 'L' }, 'a refused change writes nothing');
  await postUi({ cardSize: 'S' });
  assert.deepStrictEqual(fileNow().ui, { cardSize: 'S' }, 'scrubbed on the next save');
  // 'modern' (what earlier builds could store) stays valid, so a build that
  // still reads it lands on Modern; this build ignores it.
  const m = await postUi({ layoutStyle: 'modern' });
  assert.strictEqual(m.status, 200);
  assert.deepStrictEqual(fileNow().ui, { cardSize: 'S', layoutStyle: 'modern' });
});

test('server and page agree on which settings are stored', () => {
  const src = read('player-lib/settings.js');
  const m = src.match(/const SYNC_KEYS = \[([\s\S]*?)\];/);
  assert.ok(m, 'SYNC_KEYS found');
  const page = [...m[1].matchAll(/'([A-Za-z]+)'/g)].map(x => x[1]);
  // layoutStyle stays known to the server only, so a stored 'classic' (the
  // look removed in 3.12.1) is refused and scrubbed; the page never sends it.
  assert.ok(uiSettings.KEYS.includes('layoutStyle') && !page.includes('layoutStyle'));
  assert.deepStrictEqual([...page].sort(), uiSettings.KEYS.filter(k => k !== 'layoutStyle').sort());
  for (const never of ['_lastMediaId', 'dockOpen', 'dockWidth', 'railOpen', 'collectionFiltersOpen', 'wall', 'libraryDeepOpen', '_unlockHoldMigrated']) {
    assert.ok(!page.includes(never), `${never} stays in the browser`);
  }
});

/* ── Page: settings.js against the real server ───────────────────────── */

/**
 * One browser tab: settings.js (and what it loads with) in a vm, with its own
 * localStorage (pass the same `store` for two tabs of one browser), timers it
 * runs only when told, and fetch going to the test server for the settings
 * route only.
 */
function openTab(store, { offline = () => false, stripUi = false, postStatus = null, selActions = null } = {}) {
  const listeners = {};
  const docListeners = [];
  const gets = [];
  const inflight = new Set();
  const timers = new Map();
  let nextTimer = 0;
  const posts = [];
  const applied = [];
  const tabsApplied = [];
  const orderApplied = [];
  const noop = () => {};
  const stubEl = () => ({
    addEventListener: noop, appendChild: noop, prepend: noop, insertAdjacentHTML: noop,
    setAttribute: noop, removeAttribute: noop, querySelector: () => stubEl(), querySelectorAll: () => [],
    classList: { add: noop, remove: noop, toggle: noop, contains: () => false }, style: {}, dataset: {},
  });
  const fakeFetch = (url, opts = {}) => {
    const job = (async () => {
      if (url !== '/api/settings/app') return { ok: false, status: 404, json: async () => ({}) };
      if (offline()) throw new TypeError('fetch failed');
      if ((opts.method || 'GET') === 'POST') {
        posts.push(JSON.parse(opts.body));
        const forced = postStatus && postStatus();
        if (forced) return { ok: false, status: forced, json: async () => ({ error: 'forced' }) };
      } else {
        gets.push({ headers: { ...(opts.headers || {}) } });
      }
      const r = await fetch(`http://127.0.0.1:${port}${url}`, { method: opts.method || 'GET', headers: opts.headers, body: opts.body });
      const text = await r.text();
      let data = JSON.parse(text);
      if (stripUi && data && typeof data === 'object') { data = { ...data }; delete data.ui; }
      return { ok: r.ok, status: r.status, json: async () => data };
    })();
    inflight.add(job);
    job.then(() => inflight.delete(job), () => inflight.delete(job));
    return job;
  };
  const ctx = {
    console, Math, JSON, Array, Object, String, Number, Boolean, Map, Set, RegExp, Date, Promise, Error, TypeError, Symbol,
    setTimeout: (fn) => { const id = ++nextTimer; timers.set(id, fn); return id; },
    clearTimeout: (id) => { timers.delete(id); },
    setInterval: () => 0, clearInterval: noop, requestAnimationFrame: noop,
    fetch: fakeFetch,
    localStorage: {
      getItem: (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
      removeItem: (k) => { delete store[k]; },
    },
    sessionStorage: { getItem: () => null, setItem: noop, removeItem: noop },
    location: { port: String(port), hostname: '127.0.0.1' },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init && init.detail; } },
    escapeHtml: (s) => String(s ?? ''), showToast: noop,
    vaultThemeApply: (theme, modern) => applied.push({ theme, modern }),
    // player-lib/tab-visibility.js, which draws the hidden tabs.
    vaultApplyHiddenTabs: (ids) => tabsApplied.push(JSON.parse(JSON.stringify(ids))),
    vaultApplyTabOrder: (ids) => orderApplied.push(JSON.parse(JSON.stringify(ids))),
  };
  ctx.document = {
    readyState: 'complete', body: stubEl(), documentElement: stubEl(),
    addEventListener: (type, fn, capture) => { docListeners.push({ type, fn, capture: !!capture }); },
    removeEventListener: (type, fn, capture) => { const i = docListeners.findIndex(l => l.type === type && l.fn === fn && l.capture === !!capture); if (i >= 0) docListeners.splice(i, 1); },
    getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], createElement: stubEl,
    visibilityState: 'visible',
  };
  ctx.window = ctx;
  ctx.self = ctx;
  ctx.addEventListener = (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); };
  ctx.removeEventListener = (type, fn) => { const l = listeners[type] || []; const i = l.indexOf(fn); if (i >= 0) l.splice(i, 1); };
  ctx.dispatchEvent = noop;
  if (selActions) ctx.SEL_ACTIONS = selActions.map(id => ({ id }));   // as selection.js declares it
  vm.createContext(ctx);
  vm.runInContext(read('player-lib/theme-colors.js'), ctx);
  for (const f of ['icons.js', 'shortcuts.js', 'settings-kit.js', 'thumb-settings-ui.js', 'watchers-ui.js', 'scan-settings-ui.js', 'stage-settings-ui.js', 'share-client.js', 'share-ui.js', 'share-settings-ui.js', 'settings.js']) {
    vm.runInContext(read(path.join('player-lib', f)), ctx);
  }
  /** Let requests finish and run due timers, `rounds` times at most. */
  async function settle(rounds = 12) {
    for (let i = 0; i < rounds; i++) {
      await new Promise(r => setImmediate(r));
      if (inflight.size) { await Promise.allSettled([...inflight]); continue; }
      if (timers.size) {
        const due = [...timers.values()];
        timers.clear();
        for (const fn of due) { try { fn(); } catch {} }
        continue;
      }
      return;
    }
  }
  return {
    ctx, store, posts, gets, applied, tabsApplied, orderApplied, settle,
    /** Fire a window event at this tab's listeners. */
    listeners, docListeners,
    fire: (type, ev = {}) => { for (const fn of listeners[type] || []) fn({ type, ...ev }); },
    timerCount: () => timers.size,
    get: (k) => JSON.parse(JSON.stringify(ctx.vaultSetting(k))),
    blob: () => JSON.parse(store.vault_settings),
    pending: () => JSON.parse(store.vault_settings_pending || '{}'),
  };
}

const browser = (blob) => ({ vault_settings: JSON.stringify(blob) });

test('page: the first browser uploads its own choices (and only preferences) when the file has none', async () => {
  resetFile({ serverPort: 9123 });
  const tab = openTab(browser({
    layoutStyle: 'classic', cardSize: 'L', theme: THEME_ROSE, privacyMode: true, popSort: { language: 'count' },
    resumePlayback: true,                       // the default: not pinned in the file
    _lastMediaId: 42, dockWidth: 500, dockOpen: true, wall: { source: 'c:7' }, libraryDeepOpen: true,
  }));
  await tab.settle();
  const f = fileNow();
  assert.strictEqual(f.serverPort, 9123);
  // Non-default choices only: resumePlayback on is the default, and the
  // removed Classic look is never uploaded (the browser drops it).
  assert.deepStrictEqual(f.ui, { theme: THEME_ROSE, cardSize: 'L', privacyMode: true, popSort: { language: 'count' } });
  assert.ok(!('layoutStyle' in tab.blob()), 'dropped from the browser copy');
  const text = fs.readFileSync(SETTINGS_FILE, 'utf8');
  for (const never of ['_lastMediaId', 'dockWidth', 'dockOpen', 'wall', 'libraryDeepOpen', 'c:7']) {
    assert.ok(!text.includes(never), `${never} is not in the file`);
  }
  assert.deepStrictEqual(tab.pending(), {}, 'nothing left waiting');
  assert.strictEqual(tab.store.vault_settings_backup, undefined, 'nothing was replaced, so no backup');
  assert.strictEqual(tab.get('cardSize'), 'L');
});

test('page: Classic saved in the browser and in the file lands on one look with nothing sent about it, ever', async () => {
  resetFile({ ui: { layoutStyle: 'classic', cardSize: 'L' } });
  const store = {
    ...browser({ layoutStyle: 'classic', cardSize: 'L' }),
    vault_settings_pending: JSON.stringify({ layoutStyle: 'classic' }),
    vault_settings_rejected: JSON.stringify({ layoutStyle: '"classic"' }),
  };
  const tab = openTab(store);
  await tab.settle();
  assert.strictEqual(tab.ctx.isModernLayout(), true);
  assert.strictEqual(tab.posts.length, 0, 'nothing to send: the file and the browser agree on the rest');
  assert.ok(!('layoutStyle' in tab.blob()));
  assert.strictEqual(store.vault_settings_pending, undefined, 'the old queued value is gone');
  assert.strictEqual(store.vault_settings_rejected, undefined, 'and its refusal memory');
  assert.deepStrictEqual(fileNow().ui, { layoutStyle: 'classic', cardSize: 'L' }, 'the file is not touched just for opening the page');
  const again = openTab(store);
  await again.settle();
  assert.strictEqual(again.posts.length, 0, 'no loop on the next load');
  // The next real change scrubs it from the file too.
  again.ctx.vaultSetCardMinWidth(200);
  await again.settle();
  assert.deepStrictEqual(fileNow().ui, { cardSize: 'L', cardMinWidth: 200 });
});

test('page: a fresh browser uploads nothing, so it cannot pin the defaults over another browser', async () => {
  resetFile(undefined);
  const tab = openTab({});
  await tab.settle();
  assert.strictEqual(tab.posts.length, 0);
  assert.strictEqual((await getApp()).json.ui, null);
});

test('page: the file wins in a second browser, which keeps a one-time backup of its own', async () => {
  resetFile({ ui: { cardSize: 'L', theme: THEME_ROSE, privacyMode: true } });
  const ownBlob = { layoutStyle: 'modern', cardSize: 'S', theme: THEME_FOREST, repeatMode: 'one', _lastMediaId: 9 };
  const store = browser(ownBlob);
  const tab = openTab(store);
  const appliedAtBoot = tab.applied.length;
  await tab.settle();

  assert.strictEqual(tab.get('cardSize'), 'L');
  assert.deepStrictEqual(tab.get('theme'), THEME_ROSE);
  assert.strictEqual(tab.get('privacyMode'), true);
  assert.strictEqual(tab.blob().cardSize, 'L', 'the browser copy follows the file');
  assert.strictEqual(tab.blob()._lastMediaId, 9, 'browser-only keys are left alone');
  assert.ok(tab.applied.length > appliedAtBoot, 'the new theme was put on the page');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(tab.applied[tab.applied.length - 1].theme)), THEME_ROSE);

  const backup = JSON.parse(store.vault_settings_backup);
  assert.deepStrictEqual(JSON.parse(backup.vault_settings).cardSize, 'S');
  assert.deepStrictEqual(JSON.parse(backup.vault_settings).theme, THEME_FOREST);

  // repeatMode was this browser's own choice and the file had none: uploaded.
  assert.strictEqual(fileNow().ui.repeatMode, 'one');
  assert.ok(tab.posts.every(p => !('cardSize' in p.ui) && !('theme' in p.ui)), 'the file\'s values were not sent back over themselves');

  // The backup is written once only.
  resetFile({ ui: { ...fileNow().ui, cardSize: 'M' } });
  const again = openTab(store);
  await again.settle();
  assert.strictEqual(again.get('cardSize'), 'M');
  assert.strictEqual(JSON.parse(JSON.parse(store.vault_settings_backup).vault_settings).cardSize, 'S');
});

test('page: a change is saved at once and sent alone; two tabs do not wipe each other', async () => {
  resetFile({ ui: { cardSize: 'L', libraryView: 'grid' } });
  const store = browser({ cardSize: 'L' });
  const a = openTab(store);
  const b = openTab(store);
  await a.settle();
  await b.settle();
  const postsBefore = a.posts.length + b.posts.length;

  a.ctx.vaultSetRepeatMode('all');
  assert.strictEqual(a.blob().repeatMode, 'all', 'in localStorage at once');
  b.ctx.vaultSetLibraryView('table');           // b still holds the old repeatMode in memory
  await a.settle();
  await b.settle();

  const ui = fileNow().ui;
  assert.strictEqual(ui.repeatMode, 'all');
  assert.strictEqual(ui.libraryView, 'table');
  assert.strictEqual(ui.cardSize, 'L');
  const sent = [...a.posts, ...b.posts].slice(postsBefore);
  assert.ok(sent.length >= 1);
  for (const p of sent) {
    for (const k of Object.keys(p.ui)) assert.ok(['repeatMode', 'libraryView'].includes(k), `only changed keys are sent (${k})`);
  }
  assert.deepStrictEqual(a.pending(), {});
});

test('page: a change made while Vault does not answer waits, survives a reload, and is sent later', async () => {
  resetFile({ ui: { cardSize: 'L' } });
  let down = false;
  const store = browser({ cardSize: 'L' });
  const tab = openTab(store, { offline: () => down });
  await tab.settle();
  down = true;
  tab.ctx.vaultSetLibraryView('table');
  tab.ctx.vaultSetCardMinWidth(300);
  await tab.settle(3);
  assert.deepStrictEqual(tab.pending(), { libraryView: 'table', cardMinWidth: 300 });
  assert.strictEqual(fileNow().ui.libraryView, undefined);
  assert.strictEqual(tab.get('libraryView'), 'table', 'the page keeps the change');

  // The page is reloaded while the file still has older values: the waiting
  // change is kept over them and sent.
  resetFile({ ui: { cardSize: 'L', libraryView: 'grid', cardMinWidth: 150 } });
  const reloaded = openTab(store);
  await reloaded.settle();
  assert.strictEqual(reloaded.get('libraryView'), 'table');
  assert.strictEqual(reloaded.get('cardMinWidth'), 300);
  assert.strictEqual(fileNow().ui.libraryView, 'table');
  assert.strictEqual(fileNow().ui.cardMinWidth, 300);
  assert.deepStrictEqual(reloaded.pending(), {});
});

test('page: the original tab sends its waiting change once Vault answers again', async () => {
  resetFile({ ui: { cardSize: 'L' } });
  let down = false;
  const tab = openTab(browser({ cardSize: 'L' }), { offline: () => down });
  await tab.settle();
  down = true;
  tab.ctx.vaultSetRepeatMode('one');
  await tab.settle(4);
  assert.deepStrictEqual(tab.pending(), { repeatMode: 'one' });
  down = false;
  await tab.settle();                           // the retry timer fires
  assert.strictEqual(fileNow().ui.repeatMode, 'one');
  assert.deepStrictEqual(tab.pending(), {});
});

test('page: while locked nothing is read or sent, and the change waits for the reload after unlock', async () => {
  resetFile({ ui: { cardSize: 'L' } });
  const store = browser({ cardSize: 'S' });
  vault.bootLocked();
  let tab;
  try {
    tab = openTab(store);
    await tab.settle();
    assert.strictEqual(tab.get('cardSize'), 'S', 'the browser copy is used');
    tab.ctx.vaultSetRepeatMode('all');
    await tab.settle();
    assert.strictEqual(tab.posts.length, 0, 'nothing sent while the server has not said it keeps the file');
    assert.deepStrictEqual(tab.pending(), { repeatMode: 'all' });
  } finally { vault._locked = false; }
  const unlocked = openTab(store);              // unlock reloads the page
  await unlocked.settle();
  assert.strictEqual(unlocked.get('cardSize'), 'L');
  assert.strictEqual(fileNow().ui.repeatMode, 'all');
});

test('page: an older server without the settings file copy leaves everything in the browser', async () => {
  resetFile({});
  const tab = openTab(browser({ cardSize: 'L', theme: THEME_ROSE }), { stripUi: true });
  await tab.settle();
  tab.ctx.vaultSetRepeatMode('all');
  await tab.settle();
  assert.strictEqual(tab.posts.length, 0);
  assert.strictEqual(tab.get('cardSize'), 'L');
  assert.strictEqual(fileNow().ui, undefined);
});

/* ── Fix round: parts, fixed lists, out-of-range values, final answers ── */

test('server: theme, privacyHide and popSort merge part by part, and the result is always whole and valid', async () => {
  resetFile({ ui: { theme: THEME_ROSE, privacyHide: { paths: true, thumbnails: true }, popSort: { language: 'count' } } });
  assert.strictEqual((await postUi({ theme: { mode: 'dark' } })).status, 200);
  assert.strictEqual((await postUi({ privacyHide: { fileNames: true } })).status, 200);
  assert.strictEqual((await postUi({ popSort: { theme: 'count' } })).status, 200);
  assert.strictEqual((await postUi({ theme: { custom: { accent: '#ABCDEF' } } })).status, 200);
  const ui = fileNow().ui;
  assert.deepStrictEqual(ui.theme, { mode: 'dark', palette: 'rose', custom: { accent: '#abcdef', second: '#f5b83d', tint: true } });
  assert.deepStrictEqual(ui.privacyHide, { paths: true, thumbnails: true, fileNames: true });
  assert.deepStrictEqual(ui.popSort, { language: 'count', theme: 'count' });

  // No theme stored yet: a part is laid over the default theme, so palette
  // "custom" alone still has its colours.
  resetFile({ ui: {} });
  assert.strictEqual((await postUi({ theme: { palette: 'custom' } })).status, 200);
  const t = fileNow().ui.theme;
  assert.strictEqual(t.palette, 'custom');
  assert.match(t.custom.accent, /^#[0-9a-f]{6}$/);
  assert.match(t.custom.second, /^#[0-9a-f]{6}$/);
  assert.strictEqual(typeof t.custom.tint, 'boolean');
  assert.strictEqual(t.mode, 'dark');

  // privacyHide too: one category sent over no stored value is laid over the
  // defaults, so the file always holds every category.
  assert.strictEqual((await postUi({ privacyHide: { thumbnails: true } })).status, 200);
  assert.deepStrictEqual(fileNow().ui.privacyHide, { ...uiSettings.PRIVACY_HIDE_DEFAULTS, thumbnails: true });
});

test('server: ids inside a value must come from the fixed lists, so no file name or path is stored', async () => {
  resetFile({ ui: {} });
  for (const ui of [
    { tableColumns: ['JaneDoe_Scene.mp4'] },
    { tableColumns: ['title', 'C:path'] },
    { selBarPinned: ['share', 'evil'] },
    { popSort: { fileName: 'az' } },
    { privacyHide: { secretFolder: true } },
  ]) {
    const r = await postUi(ui);
    assert.strictEqual(r.status, 400, JSON.stringify(ui));
  }
  assert.deepStrictEqual(fileNow().ui, {});
  const ok = await postUi({
    tableColumns: ['thumb', 'title', 'tags'], selBarPinned: ['share', 'trash'],
    popSort: { song: 'az' }, privacyHide: { shares: false },
  });
  assert.strictEqual(ok.status, 200);
  assert.deepStrictEqual(fileNow().ui.tableColumns, ['thumb', 'title', 'tags']);
});

test('server: the fixed lists match the page scripts they come from', () => {
  const tv = read('player-lib/table-view.js').match(/const TV_COLUMNS = \[([\s\S]*?)\n\];/);
  assert.ok(tv, 'TV_COLUMNS found');
  assert.deepStrictEqual([...tv[1].matchAll(/\{ key: '([A-Za-z]+)'/g)].map(m => m[1]), [...uiSettings.TABLE_COLUMNS]);

  const fc = read('player-lib/filter-chips.js').match(/const FCHIP_SORTABLE = \[([^\]]*)\]/);
  assert.ok(fc, 'FCHIP_SORTABLE found');
  assert.deepStrictEqual([...fc[1].matchAll(/'([A-Za-z]+)'/g)].map(m => m[1]), [...uiSettings.POP_SORT_FILTERS]);

  const sel = read('player-lib/selection.js').match(/const SEL_ACTIONS = \[([\s\S]*?)\n\];/);
  assert.ok(sel, 'SEL_ACTIONS found');
  assert.deepStrictEqual([...sel[1].matchAll(/^  \{ id: '([A-Za-z]+)'/gm)].map(m => m[1]), [...uiSettings.SEL_BAR_ACTIONS]);

  const ph = read('player-lib/settings.js').match(/privacyHide: \{\n([\s\S]*?)\n    \},/);
  assert.ok(ph, 'DEFAULTS.privacyHide found');
  assert.deepStrictEqual([...ph[1].matchAll(/^\s+([A-Za-z]+): (?:true|false)/gm)].map(m => m[1]), [...uiSettings.PRIVACY_HIDE_KEYS]);
  const phDefaults = Object.fromEntries([...ph[1].matchAll(/^\s+([A-Za-z]+): (true|false)/gm)].map(m => [m[1], m[2] === 'true']));
  assert.deepStrictEqual(phDefaults, { ...uiSettings.PRIVACY_HIDE_DEFAULTS });
});

test('server: a mixed request is checked whole first, then saved in one write', async () => {
  const before = vault.getAutolockMinutes();
  resetFile({ autolockMinutes: before, ui: { cardSize: 'M' } });
  const bad = await postUi({ cardSize: 'S' }, { autolockMinutes: 7, serverPort: 'bad' });
  assert.ok(bad.status === 400 || bad.status === 409, `refused (${bad.status})`);
  assert.strictEqual(vault.getAutolockMinutes(), before, 'autolock not applied');
  assert.strictEqual(fileNow().autolockMinutes, before, 'autolock not saved');
  assert.deepStrictEqual(fileNow().ui, { cardSize: 'M' }, 'ui not saved');

  const badUi = await postUi('nope', { autolockMinutes: 7 });
  assert.strictEqual(badUi.status, 400);
  assert.strictEqual(vault.getAutolockMinutes(), before);

  try {
    const good = await postUi({ cardSize: 'S' }, { autolockMinutes: 7, aiScan: 'auto' });
    assert.strictEqual(good.status, 200);
    assert.strictEqual(good.json.autolockMinutes, 7);
    const f = fileNow();
    assert.strictEqual(f.autolockMinutes, 7);
    assert.strictEqual(f.aiScan, 'auto');
    assert.deepStrictEqual(f.ui, { cardSize: 'S' });
  } finally {
    await raw('POST', '/api/settings/app', { body: JSON.stringify({ autolockMinutes: before, aiScan: 'on' }) });
  }
});

test('page: a stale tab does not wipe another tab\'s change inside theme, privacyHide or popSort', async () => {
  resetFile({ ui: { theme: { mode: 'dark', palette: 'vault', custom: { accent: '#2dd4bf', second: '#f5b83d', tint: true } } } });
  // Two browsers (or two tabs that never heard of each other): each holds the
  // other's settings as they were when it loaded.
  const a = openTab(browser({}));
  const b = openTab(browser({}));
  await a.settle();
  await b.settle();

  b.ctx.vaultSetPrivacyHide('thumbnails', true);
  b.ctx.vaultSetTheme({ palette: 'rose' });
  b.ctx.vaultSetPopSort('language', 'count');
  await b.settle();
  a.ctx.vaultSetPrivacyHide('fileNames', true);
  a.ctx.vaultSetTheme({ mode: 'light' });
  a.ctx.vaultSetPopSort('theme', 'count');
  await a.settle();

  const ui = fileNow().ui;
  assert.strictEqual(ui.privacyHide.thumbnails, true, 'B\'s category kept');
  assert.strictEqual(ui.privacyHide.fileNames, true, 'A\'s category saved');
  assert.strictEqual(ui.theme.palette, 'rose', 'B\'s palette kept');
  assert.strictEqual(ui.theme.mode, 'light', 'A\'s brightness saved');
  assert.deepStrictEqual(ui.popSort, { language: 'count', theme: 'count' });
  const lastA = a.posts[a.posts.length - 1].ui;
  assert.deepStrictEqual(lastA.theme, { mode: 'light' }, 'only the changed part is sent');
});

test('page: another tab of the same browser saving updates this tab before its next save', async () => {
  resetFile({ ui: { cardSize: 'L' } });
  const store = browser({ cardSize: 'L', dockWidth: 400 });
  const a = openTab(store);
  const b = openTab(store);
  await a.settle();
  await b.settle();

  a.ctx.vaultSetPrivacyHide('thumbnails', true);
  a.ctx.vaultSetDockWidth(555);
  b.fire('storage', { key: 'vault_settings', newValue: store.vault_settings });
  assert.strictEqual(b.get('privacyHide').thumbnails, true, 'b took a\'s change in memory');
  assert.strictEqual(b.ctx.vaultDockWidth(), 400, 'browser-only settings stay with this tab (its screen shows them)');

  b.ctx.vaultSetLibraryView('table');
  assert.strictEqual(b.blob().privacyHide.thumbnails, true, 'b\'s save did not write back its old value');
  assert.strictEqual(b.blob().dockWidth, 400, 'for browser-only settings the last tab to save wins, as before');
  await a.settle();
  await b.settle();
  for (const p of b.posts) assert.ok(!('privacyHide' in p.ui), 'b does not send a\'s change again');
  assert.strictEqual(fileNow().ui.privacyHide.thumbnails, true);
  assert.strictEqual(fileNow().ui.libraryView, 'table');

  // A storage event for some other key, or a broken value, changes nothing.
  b.fire('storage', { key: 'something_else', newValue: '{"cardSize":"S"}' });
  b.fire('storage', { key: 'vault_settings', newValue: '{not json' });
  b.fire('storage', { key: 'vault_settings', newValue: '{"__proto__":{"polluted":true},"cardSize":"XL"}' });
  assert.strictEqual(b.get('cardSize'), 'M', 'XL is not a size: back to the default, as on load');
  assert.strictEqual(({}).polluted, undefined);
  assert.strictEqual(b.ctx.Object.prototype.polluted, undefined);
});

test('page: out-of-range values from an older version upload once as valid values', async () => {
  resetFile({ ui: null });
  const store = browser({
    unlockHoldSeconds: 15, facesCardWidth: 1000, cardMinWidth: 1000, cardSize: 'XL', scanWorkers: 9, privacyMode: 'yes',
  });
  const tab = openTab(store);
  await tab.settle();
  const ui = fileNow().ui;
  assert.strictEqual(ui.unlockHoldSeconds, 10);
  assert.strictEqual(ui.facesCardWidth, 320);
  assert.strictEqual(ui.cardMinWidth, 480);
  assert.strictEqual(ui.scanWorkers, 4);
  assert.ok(!('cardSize' in ui) && !('privacyMode' in ui), 'unusable values fall back to the default, which is not uploaded');
  assert.deepStrictEqual(tab.pending(), {});
  assert.strictEqual(tab.store.vault_settings_rejected, undefined, 'nothing refused');
  // Next load: nothing more to send.
  const again = openTab(store);
  await again.settle();
  assert.strictEqual(again.posts.length, 0);
});

test('page: a value the server refuses is not sent again on every load', async () => {
  resetFile({ ui: {} });
  const store = browser({ tableColumns: ['title', 'oldColumn'], cardSize: 'L' });
  const tab = openTab(store);
  await tab.settle();
  assert.strictEqual(fileNow().ui.cardSize, 'L');
  assert.strictEqual(fileNow().ui.tableColumns, undefined, 'the unknown column was refused');
  assert.deepStrictEqual(tab.pending(), {});
  assert.ok(JSON.parse(store.vault_settings_rejected).tableColumns, 'remembered as refused');
  assert.deepStrictEqual(tab.get('tableColumns'), ['title', 'oldColumn'], 'kept in this browser');

  const again = openTab(store);
  await again.settle();
  assert.strictEqual(again.posts.length, 0, 'not sent again');

  // Changing it sends the new value, and a value that is taken clears the memory.
  again.ctx.vaultSetTableColumns(['title', 'tags']);
  await again.settle();
  assert.deepStrictEqual(fileNow().ui.tableColumns, ['title', 'tags']);
  assert.strictEqual(store.vault_settings_rejected, undefined);
});

test('page: a final 4xx answer stops the retries; 5xx keeps retrying', async () => {
  resetFile({ ui: { cardSize: 'L' } });
  let status = 404;
  const store = browser({ cardSize: 'L' });
  const tab = openTab(store, { postStatus: () => status });
  await tab.settle();
  tab.ctx.vaultSetRepeatMode('all');
  await tab.settle();
  assert.strictEqual(tab.posts.length, 1, 'one try');
  assert.deepStrictEqual(tab.pending(), {}, 'dropped from the waiting list');
  assert.strictEqual(tab.timerCount(), 0, 'no retry scheduled');
  assert.strictEqual(tab.blob().repeatMode, 'all', 'kept in this browser');

  for (const s of [403, 409]) {
    status = s;
    tab.ctx.vaultSetRepeatMode(s === 403 ? 'one' : 'off');
    await tab.settle();
    assert.deepStrictEqual(tab.pending(), {}, `${s} is final`);
    assert.strictEqual(tab.timerCount(), 0);
  }

  status = 503;
  const before = tab.posts.length;
  tab.ctx.vaultSetLibraryView('table');
  await tab.settle(4);
  assert.ok(tab.posts.length - before >= 2, 'retried');
  assert.deepStrictEqual(tab.pending(), { libraryView: 'table' });
  status = null;
  await tab.settle();
  assert.strictEqual(fileNow().ui.libraryView, 'table');
  assert.deepStrictEqual(tab.pending(), {});
});

test('page: the reconnect read is marked as background; the boot read is the shared one', async () => {
  resetFile({ ui: { cardSize: 'L' } });
  let down = true;
  const tab = openTab(browser({}), { offline: () => down });
  await tab.settle();
  assert.strictEqual(tab.get('cardSize'), 'M', 'boot read failed');
  down = false;
  tab.fire('vault:online');
  await tab.settle();
  assert.strictEqual(tab.get('cardSize'), 'L', 'synced after reconnect');
  assert.strictEqual(tab.gets.length, 1);
  assert.strictEqual(tab.gets[0].headers['X-Vault-Background'], '1');
});

/* ── Round 3: retry cap, selection bar ids, keys from a newer build ───── */

test('page: a server error that never clears stops after a handful of tries, and starts again on a change or reconnect', async () => {
  resetFile({ ui: { cardSize: 'L' } });
  const store = browser({ cardSize: 'L' });
  const tab = openTab(store, { postStatus: () => 500 });
  await tab.settle();
  tab.ctx.vaultSetRepeatMode('all');
  await tab.settle(40);
  assert.strictEqual(tab.posts.length, 8, 'eight tries, then it stops');
  assert.strictEqual(tab.timerCount(), 0, 'no timer left running');
  assert.deepStrictEqual(tab.pending(), { repeatMode: 'all' }, 'the change still waits');

  tab.ctx.vaultSetLibraryView('table');        // a new change starts the tries over
  await tab.settle(40);
  assert.strictEqual(tab.posts.length, 16);
  assert.deepStrictEqual(tab.pending(), { repeatMode: 'all', libraryView: 'table' });

  tab.fire('vault:online');                    // so does Vault answering again
  await tab.settle(40);
  assert.strictEqual(tab.posts.length, 24);
  assert.strictEqual(tab.timerCount(), 0);
});

test('page: selection bar ids this build does not know stay in the browser and are not sent', async () => {
  resetFile({ ui: {} });
  const store = browser({ selBarPinned: ['share', 'futureButton', 'trash'] });
  const known = ['share', 'trash', 'collect'];
  const tab = openTab(store, { selActions: known });
  await tab.settle();
  assert.deepStrictEqual(fileNow().ui.selBarPinned, ['share', 'trash'], 'only the known ids reach the file');
  assert.strictEqual(store.vault_settings_rejected, undefined, 'nothing refused');
  assert.deepStrictEqual(tab.blob().selBarPinned, ['share', 'futureButton', 'trash'], 'localStorage keeps them all');

  // Next load: the file's list matches what would be sent, and the unknown id is kept.
  const again = openTab(store, { selActions: known });
  await again.settle();
  assert.strictEqual(again.posts.length, 0);
  assert.deepStrictEqual(again.get('selBarPinned'), ['share', 'futureButton', 'trash']);

  // Another browser changed the pins: the file wins, the unknown id stays.
  resetFile({ ui: { selBarPinned: ['collect'] } });
  const third = openTab(store, { selActions: known });
  await third.settle();
  assert.deepStrictEqual(third.get('selBarPinned'), ['collect', 'futureButton']);

  // A change here sends the known ids only.
  third.ctx.vaultSetSelBarPinned(['trash', 'futureButton']);
  await third.settle();
  assert.deepStrictEqual(fileNow().ui.selBarPinned, ['trash']);
});

test('server: ui keys written by a newer build stay in the file, are never sent to the page, and cannot outgrow the cap', async () => {
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify({
    serverPort: 9123,
    ui: { cardSize: 'M', hideHeaderTabs: ['faces'], futureNested: { a: 1 } },
  }));
  const g = await getApp();
  assert.deepStrictEqual(g.json.ui, { cardSize: 'M' }, 'unknown keys are not sent to the page');

  const p = await postUi({ cardSize: 'L' });
  assert.strictEqual(p.status, 200);
  assert.deepStrictEqual(p.json.ui, { cardSize: 'L' }, 'nor in the answer');
  assert.deepStrictEqual(fileNow().ui, { hideHeaderTabs: ['faces'], futureNested: { a: 1 }, cardSize: 'L' }, 'kept untouched');
  assert.strictEqual(fileNow().serverPort, 9123);

  // Still refused when sent: only the file itself can carry them.
  const sent = await postUi({ hideHeaderTabs: ['library'], cardSize: 'S' });
  assert.deepStrictEqual(sent.json.uiRejected, ['hideHeaderTabs']);
  assert.deepStrictEqual(fileNow().ui.hideHeaderTabs, ['faces']);

  // Too big together with this build's settings: this build's settings win.
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ ui: { cardSize: 'M', futureBlob: 'x'.repeat(17 * 1024) } }));
  const big = await postUi({ cardSize: 'L' });
  assert.strictEqual(big.status, 200);
  assert.deepStrictEqual(fileNow().ui, { cardSize: 'L' });

  // A prototype key in the file is never carried over.
  fs.writeFileSync(SETTINGS_FILE, '{"ui":{"__proto__":{"polluted":true},"cardSize":"M"}}');
  await postUi({ cardSize: 'S' });
  assert.ok(!fs.readFileSync(SETTINGS_FILE, 'utf8').includes('polluted'));
  assert.strictEqual(({}).polluted, undefined);
});

/* ── Hidden header tabs (hiddenTabs, player-lib/tab-visibility.js) ───── */

test('server: hiddenTabs takes only a list of hideable tab ids', async () => {
  resetFile({ ui: {} });
  const ok = await postUi({ hiddenTabs: ['games', 'wall', 'games'] });
  assert.strictEqual(ok.status, 200);
  assert.deepStrictEqual(fileNow().ui.hiddenTabs, ['games', 'wall'], 'each id once');
  assert.strictEqual((await postUi({ hiddenTabs: [] })).status, 200, 'none hidden');
  assert.deepStrictEqual(fileNow().ui.hiddenTabs, []);

  for (const hiddenTabs of [
    ['library'],                       // Vault opens there: never hidden
    ['games', 'library'],
    ['settings'],                      // not a tab
    ['Games'],
    ['games', 'C:/Media/secret'],
    ['__proto__'],
    'games',                           // wrong types
    null,
    { games: true },
    [1],
    [['games']],
    true,
    Array(11).fill('games'),           // over the list cap
  ]) {
    const r = await postUi({ hiddenTabs, cardSize: 'S' });
    assert.strictEqual(r.status, 200, JSON.stringify(hiddenTabs));
    assert.deepStrictEqual(r.json.uiRejected, ['hiddenTabs'], JSON.stringify(hiddenTabs));
  }
  assert.deepStrictEqual(fileNow().ui.hiddenTabs, [], 'the stored list was never replaced');

  // A hand-edited file with a bad list is cleaned on read.
  resetFile({ ui: { hiddenTabs: ['library', 'games'], cardSize: 'L' } });
  assert.deepStrictEqual((await getApp()).json.ui, { cardSize: 'L' });
});

test('server: the hideable tabs match settings.js and the tabs in db-viewer.html', () => {
  const page = read('player-lib/settings.js').match(/const HIDEABLE_TABS = \[([^\]]*)\]/);
  assert.ok(page, 'HIDEABLE_TABS found');
  assert.deepStrictEqual([...page[1].matchAll(/'([a-z]+)'/g)].map(m => m[1]), [...uiSettings.HIDEABLE_TABS]);
  const boot = read('player-lib/tab-visibility.js').match(/const HIDEABLE = \[([^\]]*)\]/);
  assert.ok(boot, 'tab-visibility.js HIDEABLE found');
  assert.deepStrictEqual([...boot[1].matchAll(/'([a-z]+)'/g)].map(m => m[1]), [...uiSettings.HIDEABLE_TABS]);
  const html = read('db-viewer.html');
  const nav = html.match(/<nav class="app-tabs" id="appTabs">([\s\S]*?)<\/nav>/);
  assert.ok(nav, 'the header tabs found');
  const tabs = [...nav[1].matchAll(/data-tab="([a-z]+)"/g)].map(m => m[1]);
  assert.strictEqual(tabs[0], 'library');
  assert.deepStrictEqual(tabs.slice(1), [...uiSettings.HIDEABLE_TABS], 'every tab but Library, in header order');
  // Each hideable tab has its first-paint rule (css/tab-visibility.css).
  const css = read('css/tab-visibility.css');
  for (const id of uiSettings.HIDEABLE_TABS) {
    assert.ok(css.includes(`html[data-hidden-tabs~="${id}"] .app-tab[data-tab="${id}"]`), `${id} hidden before the first paint`);
  }
});

test('page: hidden tabs load cleaned, upload once, and a change sends only the list', async () => {
  resetFile({ ui: {} });
  const store = browser({ hiddenTabs: ['wall', 'library', 'bogus', 'games', 'wall'] });
  const tab = openTab(store);
  await tab.settle();
  assert.deepStrictEqual(tab.get('hiddenTabs'), ['games', 'wall'], 'known ids only, in header order');
  assert.deepStrictEqual(fileNow().ui.hiddenTabs, ['games', 'wall']);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(tab.ctx.vaultHiddenTabs())), ['games', 'wall']);

  const before = tab.posts.length;
  tab.ctx.vaultSetTabHidden('editor', true);
  assert.deepStrictEqual(tab.tabsApplied[tab.tabsApplied.length - 1], ['editor', 'games', 'wall'], 'drawn at once');
  tab.ctx.vaultSetTabHidden('library', true);
  assert.deepStrictEqual(tab.get('hiddenTabs'), ['editor', 'games', 'wall'], 'Library cannot be hidden');
  tab.ctx.vaultSetTabHidden('wall', false);
  await tab.settle();
  assert.deepStrictEqual(fileNow().ui.hiddenTabs, ['editor', 'games']);
  assert.ok(tab.posts.length > before);
  for (const p of tab.posts.slice(before)) assert.deepStrictEqual(Object.keys(p.ui), ['hiddenTabs']);

  // A fresh install shows every tab and uploads nothing for it.
  resetFile(undefined);
  const fresh = openTab({});
  await fresh.settle();
  assert.deepStrictEqual(fresh.get('hiddenTabs'), []);
  assert.strictEqual(fresh.posts.length, 0);
});

test('page: another tab of the same browser hiding a tab redraws this one; the file wins in another browser', async () => {
  resetFile({ ui: {} });
  const store = browser({});
  const a = openTab(store);
  const b = openTab(store);
  await a.settle();
  await b.settle();
  a.ctx.vaultSetTabHidden('games', true);
  const drawn = b.tabsApplied.length;
  b.fire('storage', { key: 'vault_settings', newValue: store.vault_settings });
  assert.deepStrictEqual(b.get('hiddenTabs'), ['games']);
  assert.ok(b.tabsApplied.length > drawn, 'b drew the change');
  assert.deepStrictEqual(b.tabsApplied[b.tabsApplied.length - 1], ['games']);
  await a.settle();
  assert.deepStrictEqual(fileNow().ui.hiddenTabs, ['games']);

  // Another browser: its own copy says nothing is hidden; the file says Faces and Games.
  resetFile({ ui: { hiddenTabs: ['faces', 'games'] } });
  const other = openTab(browser({}));
  await other.settle();
  assert.deepStrictEqual(other.get('hiddenTabs'), ['faces', 'games']);
  assert.deepStrictEqual(other.tabsApplied[other.tabsApplied.length - 1], ['faces', 'games'], 'drawn when the file answered');
});

/** player-lib/tab-visibility.js in a vm: what it puts on <html> before the first paint. */
function bootTabVisibility(blob, { toasts = [] } = {}) {
  const attrs = {};
  const vars = {};
  const store = blob === undefined ? {} : { vault_settings: typeof blob === 'string' ? blob : JSON.stringify(blob) };
  const ctx = {
    console, JSON, Array, Set, Object, String,
    localStorage: { getItem: (k) => (k in store ? store[k] : null) },
    showToast: (m) => toasts.push(m),
    addEventListener: () => {},
  };
  ctx.document = {
    readyState: 'loading',
    addEventListener: () => {},
    getElementById: () => null,
    documentElement: {
      setAttribute: (k, v) => { attrs[k] = String(v); },
      removeAttribute: (k) => { delete attrs[k]; },
      style: { setProperty: (k, v) => { vars[k] = String(v); }, removeProperty: (k) => { delete vars[k]; } },
    },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(read('player-lib/tab-visibility.js'), ctx);
  return { ctx, attrs, vars };
}

test('tab visibility: the hidden tabs are on <html> before the first paint, and a request for one is refused out loud', () => {
  assert.strictEqual(bootTabVisibility({ hiddenTabs: ['games', 'wall'] }).attrs['data-hidden-tabs'], 'games wall');
  assert.strictEqual(bootTabVisibility({ hiddenTabs: [] }).attrs['data-hidden-tabs'], undefined);
  assert.strictEqual(bootTabVisibility(undefined).attrs['data-hidden-tabs'], undefined, 'nothing stored: all shown');
  assert.strictEqual(bootTabVisibility('{not json').attrs['data-hidden-tabs'], undefined);
  assert.strictEqual(bootTabVisibility({ hiddenTabs: 'games' }).attrs['data-hidden-tabs'], undefined);
  // Library never; nothing that could break out of the attribute's word list.
  const odd = bootTabVisibility({ hiddenTabs: ['wall', 'library', 'games', 'a b', '"x"', 7, 'games', 'settings'] });
  assert.strictEqual(odd.attrs['data-hidden-tabs'], 'games wall', 'only the fixed ids, each once, in header order');
  // A huge hand-made list: the attribute is still at most the five ids.
  const huge = bootTabVisibility({ hiddenTabs: [...Array.from({ length: 50000 }, (_, i) => `t${i}x`), 'faces'] });
  assert.strictEqual(huge.attrs['data-hidden-tabs'], 'faces');

  const toasts = [];
  const { ctx, attrs } = bootTabVisibility({ hiddenTabs: ['games'] }, { toasts });
  assert.strictEqual(ctx.vaultTabHidden('games'), true);
  assert.strictEqual(ctx.vaultTabHidden('library'), false);
  assert.strictEqual(ctx.vaultTabBlocked('wall'), false);
  assert.strictEqual(toasts.length, 0);
  assert.strictEqual(ctx.vaultTabBlocked('games'), true);
  assert.strictEqual(toasts.length, 1);
  assert.match(toasts[0], /Games tab is hidden/);
  assert.ok(!toasts[0].includes('\u2014'), 'no em dash');

  ctx.vaultApplyHiddenTabs(['faces', 'library']);
  assert.strictEqual(attrs['data-hidden-tabs'], 'faces');
  assert.strictEqual(ctx.vaultTabHidden('games'), false);
  ctx.vaultApplyHiddenTabs([]);
  assert.strictEqual(attrs['data-hidden-tabs'], undefined);
});

/* ── Tab order (tabOrder) ─────────────────────────────────────────────── */

test('server: tabOrder takes an order of hideable tab ids, any part of it, each once', async () => {
  resetFile({ ui: {} });
  assert.strictEqual((await postUi({ tabOrder: ['wall', 'games', 'editor', 'faces', 'collections'] })).status, 200);
  assert.deepStrictEqual(fileNow().ui.tabOrder, ['wall', 'games', 'editor', 'faces', 'collections'], 'kept in the given order');
  assert.strictEqual((await postUi({ tabOrder: ['games'] })).status, 200, 'a part of the list');
  assert.deepStrictEqual(fileNow().ui.tabOrder, ['games']);
  assert.strictEqual((await postUi({ tabOrder: [] })).status, 200, 'the usual order');
  assert.deepStrictEqual(fileNow().ui.tabOrder, []);

  for (const tabOrder of [
    ['games', 'games'],                // a repeat
    ['wall', 'games', 'wall'],
    ['library'],                       // always first, never in the list
    ['library', 'games'],
    ['settings'],                      // not a tab
    ['Games'],
    ['games', 'C:/Media/secret'],
    ['__proto__'],
    'games',                           // wrong types
    null,
    { games: 0 },
    [1],
    [['games']],
    true,
    ['collections', 'faces', 'editor', 'games', 'wall', 'wall'],   // longer than the list
  ]) {
    const r = await postUi({ tabOrder, cardSize: 'M' });
    assert.strictEqual(r.status, 200, JSON.stringify(tabOrder));
    assert.deepStrictEqual(r.json.uiRejected, ['tabOrder'], JSON.stringify(tabOrder));
  }
  assert.deepStrictEqual(fileNow().ui.tabOrder, [], 'the stored order was never replaced');

  // A hand-edited file with a bad order is cleaned on read.
  resetFile({ ui: { tabOrder: ['wall', 'wall'], cardSize: 'L' } });
  assert.deepStrictEqual((await getApp()).json.ui, { cardSize: 'L' });
});

test('server: every hideable tab has its first-paint order rule and its pill', () => {
  const css = read('css/tab-visibility.css');
  uiSettings.HIDEABLE_TABS.forEach((id, i) => {
    assert.ok(css.includes(`.app-tab[data-tab="${id}"] { order: var(--tab-pos-${id}, ${i + 1}); }`), `${id} drawn in order before the first paint`);
  });
  const page = read('player-lib/settings.js');
  for (const id of uiSettings.HIDEABLE_TABS) assert.ok(new RegExp(`\\b${id}: \\{ label: `).test(page), `${id} has a pill`);
});

test('page: the tab order loads cleaned, uploads once, a change sends only the order, and the usual order is never stored', async () => {
  resetFile({ ui: {} });
  const store = browser({ tabOrder: ['wall', 'library', 'bogus', 'wall', 'faces'] });
  const tab = openTab(store);
  await tab.settle();
  const full = ['wall', 'faces', 'collections', 'editor', 'games'];
  assert.deepStrictEqual(tab.get('tabOrder'), full, 'known ids once, the rest after in the usual order');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(tab.ctx.vaultTabOrder())), full);
  assert.deepStrictEqual(fileNow().ui.tabOrder, full, 'uploaded once');

  const before = tab.posts.length;
  tab.ctx.vaultSetTabOrder(['games']);
  const now = ['games', 'collections', 'faces', 'editor', 'wall'];
  assert.deepStrictEqual(tab.orderApplied[tab.orderApplied.length - 1], now, 'drawn at once');
  tab.ctx.vaultSetTabOrder(['games', 'library', 'games']);
  assert.deepStrictEqual(tab.get('tabOrder'), now, 'Library is never in the order; a repeat counts once');
  await tab.settle();
  assert.deepStrictEqual(fileNow().ui.tabOrder, now);
  assert.ok(tab.posts.length > before);
  for (const p of tab.posts.slice(before)) assert.deepStrictEqual(Object.keys(p.ui), ['tabOrder']);

  // Back to the usual order: stored as [] (nothing to send next time).
  tab.ctx.vaultSetTabOrder(['collections', 'faces', 'editor', 'games', 'wall']);
  assert.deepStrictEqual(tab.get('tabOrder'), []);
  await tab.settle();
  assert.deepStrictEqual(fileNow().ui.tabOrder, []);

  // A fresh install keeps the usual order and uploads nothing for it.
  resetFile(undefined);
  const fresh = openTab({});
  await fresh.settle();
  assert.deepStrictEqual(fresh.get('tabOrder'), []);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(fresh.ctx.vaultTabOrder())), ['collections', 'faces', 'editor', 'games', 'wall']);
  assert.strictEqual(fresh.posts.length, 0);

  // An older file with part of an order: the rest follows in the usual order.
  resetFile({ ui: { tabOrder: ['editor'] } });
  const older = openTab(browser({}));
  await older.settle();
  assert.deepStrictEqual(older.get('tabOrder'), ['editor', 'collections', 'faces', 'games', 'wall']);
});

test('page: another tab of the same browser reordering redraws this one', async () => {
  resetFile({ ui: {} });
  const store = browser({});
  const a = openTab(store);
  const b = openTab(store);
  await a.settle();
  await b.settle();
  a.ctx.vaultSetTabOrder(['wall', 'collections']);
  const drawn = b.orderApplied.length;
  b.fire('storage', { key: 'vault_settings', newValue: store.vault_settings });
  const want = ['wall', 'collections', 'faces', 'editor', 'games'];
  assert.deepStrictEqual(b.get('tabOrder'), want);
  assert.ok(b.orderApplied.length > drawn, 'b drew the change');
  assert.deepStrictEqual(b.orderApplied[b.orderApplied.length - 1], want);
  await a.settle();
  assert.deepStrictEqual(fileNow().ui.tabOrder, want);
});

test('page: the Tabs card moves by one place, drops before or after a pill, and a small press is a click', () => {
  const tab = openTab({});
  const ops = tab.ctx.vaultTabOrderOps;
  const order = ['collections', 'faces', 'editor', 'games', 'wall'];
  const j = (v) => JSON.parse(JSON.stringify(v));
  assert.deepStrictEqual(j(ops.moveBy(order, 'faces', -1)), ['faces', 'collections', 'editor', 'games', 'wall']);
  assert.deepStrictEqual(j(ops.moveBy(order, 'collections', -1)), order, 'first after Library stays');
  assert.deepStrictEqual(j(ops.moveBy(order, 'wall', 1)), order, 'last stays');
  assert.deepStrictEqual(j(ops.moveBy(order, 'editor', 1)), ['collections', 'faces', 'games', 'editor', 'wall']);
  assert.deepStrictEqual(j(ops.drop(order, 'wall', 'collections', false)), ['wall', 'collections', 'faces', 'editor', 'games']);
  assert.deepStrictEqual(j(ops.drop(order, 'collections', 'games', true)), ['faces', 'editor', 'games', 'collections', 'wall']);
  assert.deepStrictEqual(j(ops.drop(order, 'faces', 'faces', true)), order);
  assert.strictEqual(ops.dragStarted(0, 0), false);
  assert.strictEqual(ops.dragStarted(3, 4), false, 'a 5px wobble is still a click');
  assert.strictEqual(ops.dragStarted(6, 0), true);
  assert.strictEqual(ops.dragStarted(-4, -5), true);
});

test('tab order: drawn before the first paint, and Move left / right pass over hidden tabs', () => {
  const usual = bootTabVisibility({});
  assert.deepStrictEqual(usual.vars, {}, 'the usual order sets nothing');
  const { vars } = bootTabVisibility({ tabOrder: ['wall', 'games'] });
  assert.deepStrictEqual(vars, { '--tab-pos-wall': '1', '--tab-pos-games': '2', '--tab-pos-collections': '3', '--tab-pos-faces': '4', '--tab-pos-editor': '5' });
  // Odd and huge hand-made lists: only the five ids, each once.
  const odd = bootTabVisibility({ tabOrder: ['library', 'x;y', 'faces', 'faces', 7, ...Array(50000).fill('t')] });
  assert.deepStrictEqual(Object.keys(odd.vars).sort(), ['--tab-pos-collections', '--tab-pos-editor', '--tab-pos-faces', '--tab-pos-games', '--tab-pos-wall']);
  assert.strictEqual(odd.vars['--tab-pos-faces'], '1');
  assert.deepStrictEqual(bootTabVisibility({ tabOrder: 'wall' }).vars, {});

  const { ctx, vars: live } = bootTabVisibility({});
  ctx.vaultApplyTabOrder(['editor']);
  assert.strictEqual(live['--tab-pos-editor'], '1');
  ctx.vaultApplyTabOrder([]);
  assert.deepStrictEqual(live, {}, 'back to the usual order');

  const mv = (list, hidden, id, dir) => { const r = ctx.vaultTabMoveVisible(list, hidden, id, dir); return r && JSON.parse(JSON.stringify(r)); };
  const order = ['collections', 'faces', 'editor', 'games', 'wall'];
  assert.deepStrictEqual(mv(order, [], 'editor', -1), ['collections', 'editor', 'faces', 'games', 'wall']);
  assert.deepStrictEqual(mv(order, [], 'editor', 1), ['collections', 'faces', 'games', 'editor', 'wall']);
  assert.strictEqual(mv(order, [], 'collections', -1), null, 'cannot pass Library');
  assert.strictEqual(mv(order, [], 'wall', 1), null, 'already last');
  // Faces and Editor hidden: Games and Collections trade places, the hidden two stay put.
  assert.deepStrictEqual(mv(order, ['faces', 'editor'], 'games', -1), ['games', 'faces', 'editor', 'collections', 'wall']);
  assert.deepStrictEqual(mv(order, ['faces', 'editor'], 'collections', 1), ['games', 'faces', 'editor', 'collections', 'wall']);
  // Only hidden tabs to the left: no Move left.
  assert.strictEqual(mv(order, ['collections', 'faces'], 'editor', -1), null);
  assert.strictEqual(mv(order, ['wall'], 'games', 1), null);
});

test('tab order: Move left then Move right (and right then left) gives back the exact order, for every order and every set of hidden tabs', () => {
  const { ctx } = bootTabVisibility({});
  const ids = ['collections', 'faces', 'editor', 'games', 'wall'];
  const perms = (a) => (a.length <= 1 ? [a] : a.flatMap((x, i) => perms([...a.slice(0, i), ...a.slice(i + 1)]).map(p => [x, ...p])));
  const orders = perms(ids);
  assert.strictEqual(orders.length, 120);
  let checked = 0;
  for (const order of orders) {
    for (let mask = 0; mask < 32; mask++) {
      const hidden = ids.filter((_, i) => mask & (1 << i));
      for (const id of ids) {
        if (hidden.includes(id)) continue;           // only shown tabs have the menu
        for (const dir of [-1, 1]) {
          const once = ctx.vaultTabMoveVisible(order, hidden, id, dir);
          if (!once) continue;
          assert.notDeepStrictEqual([...once], order, 'a move always changes the order');
          // The shown tabs, in order, really changed (a visible effect).
          const seen = (o) => [...o].filter(t => !hidden.includes(t)).join();
          assert.notStrictEqual(seen(once), seen(order));
          const back = ctx.vaultTabMoveVisible(once, hidden, id, -dir);
          assert.ok(back, `${order} ${hidden} ${id} ${dir}: the reverse move exists`);
          assert.deepStrictEqual([...back], order, `${order} hidden ${hidden}: ${id} ${dir} then back`);
          checked++;
        }
      }
    }
  }
  assert.ok(checked > 1000, `${checked} moves checked`);
});

test('page: a pill press ends with the press, whatever happens to the pointer', () => {
  const tab = openTab({});
  const G = tab.ctx.vaultTabOrderOps.gesture;
  const run = (events) => {
    let g = null; const acts = []; let swallow = false;
    for (const ev of events) { const r = G(g, { pointerId: 1, ...ev }); g = r.g; acts.push(r.act); if (r.swallow) swallow = true; }
    return { g, acts, swallow };
  };
  // A click: no move, no drag, nothing swallowed.
  let r = run([{ type: 'down', x: 10, y: 10 }, { type: 'up', x: 10, y: 10 }]);
  assert.deepStrictEqual(r.acts, ['none', 'none']);
  assert.strictEqual(r.g, null);
  assert.strictEqual(r.swallow, false);
  // A wobble under the threshold is still a click.
  r = run([{ type: 'down', x: 10, y: 10 }, { type: 'move', x: 13, y: 14, buttons: 1 }, { type: 'up', x: 13, y: 14 }]);
  assert.deepStrictEqual(r.acts, ['none', 'none', 'none']);
  assert.strictEqual(r.swallow, false);
  // A drag released in the row: start, move, commit, and its click is swallowed.
  r = run([{ type: 'down', x: 10, y: 10 }, { type: 'move', x: 30, y: 10, buttons: 1 }, { type: 'move', x: 60, y: 12, buttons: 1 }, { type: 'up', x: 60, y: 12 }]);
  assert.deepStrictEqual(r.acts, ['none', 'start', 'move', 'commit']);
  assert.strictEqual(r.g, null);
  assert.strictEqual(r.swallow, true);
  // Released far outside the row: put back.
  r = run([{ type: 'down', x: 10, y: 10 }, { type: 'move', x: 30, y: 10, buttons: 1 }, { type: 'up', x: 30, y: 400, outside: true }]);
  assert.deepStrictEqual(r.acts, ['none', 'start', 'cancel']);
  // Pressed, then moved quickly out and released where the row never saw it:
  // the next move arrives with no button held and ends the press.
  r = run([{ type: 'down', x: 10, y: 10 }, { type: 'move', x: 200, y: 300, buttons: 0 }, { type: 'move', x: 20, y: 10, buttons: 0 }]);
  assert.strictEqual(r.g, null, 'nothing left over');
  assert.deepStrictEqual(r.acts, ['none', 'none', 'none'], 'no drag starts afterwards');
  r = run([{ type: 'down', x: 10, y: 10 }, { type: 'move', x: 40, y: 10, buttons: 1 }, { type: 'move', x: 50, y: 10, buttons: 0 }, { type: 'move', x: 60, y: 10, buttons: 0 }]);
  assert.deepStrictEqual(r.acts, ['none', 'start', 'cancel', 'none']);
  // Cancel, lost capture, blur or Escape mid-drag: called off, its click swallowed, the later release ignored.
  r = run([{ type: 'down', x: 10, y: 10 }, { type: 'move', x: 40, y: 10, buttons: 1 }, { type: 'end', pointerId: undefined }, { type: 'up', x: 40, y: 10 }]);
  assert.deepStrictEqual(r.acts, ['none', 'start', 'cancel', 'none']);
  assert.strictEqual(r.swallow, true);
  // Another pointer's events do not touch this press.
  r = run([{ type: 'down', x: 10, y: 10 }, { type: 'up', x: 10, y: 10, pointerId: 2 }, { type: 'end', pointerId: 2 }]);
  assert.ok(r.g, 'still pressed');
  // The 24px margin around the row.
  const out = tab.ctx.vaultTabOrderOps.outside;
  const rect = { left: 100, right: 500, top: 50, bottom: 90 };
  assert.strictEqual(out(rect, 300, 70), false);
  assert.strictEqual(out(rect, 80, 70), false, 'inside the margin');
  assert.strictEqual(out(rect, 75, 70), true);
  assert.strictEqual(out(rect, 300, 115), true);
});

test('page: a pill press called off before any drag (blur, cancel, Escape, the row going away) swallows its click', () => {
  const tab = openTab({});
  const G = tab.ctx.vaultTabOrderOps.gesture;
  for (const end of [{ type: 'end' }, { type: 'end', pointerId: 1 }, { type: 'move', x: 10, y: 10, buttons: 0 }]) {
    const a = G(null, { type: 'down', pointerId: 1, x: 10, y: 10 });
    const b = G(a.g, { pointerId: 1, ...end });
    assert.strictEqual(b.g, null, JSON.stringify(end));
    assert.strictEqual(b.act, 'none');
    assert.strictEqual(b.swallow, true, `${JSON.stringify(end)}: the later release must not toggle the pill`);
  }
  // A plain click still toggles.
  const a = G(null, { type: 'down', pointerId: 1, x: 10, y: 10 });
  assert.strictEqual(G(a.g, { type: 'up', pointerId: 1, x: 10, y: 10 }).swallow, false);
});

test('page: the page listeners of a pill press live exactly as long as the press, and a section redraw waits for a drag', () => {
  const tab = openTab({});
  const press = tab.ctx.vaultTabOrderOps.press;
  const escKeys = () => tab.docListeners.filter(l => l.type === 'keydown' && l.capture).length;
  const blurs = () => (tab.listeners.blur || []).length;
  const baseKeys = escKeys(), baseBlurs = blurs();

  // A plain press: Escape ends it and is let through (Settings closes).
  let ended = 0;
  press.begin(() => { ended++; press.done(); });
  assert.strictEqual(escKeys(), baseKeys + 1);
  assert.strictEqual(blurs(), baseBlurs + 1);
  const key = tab.docListeners.filter(l => l.type === 'keydown' && l.capture).pop().fn;
  let stopped = false;
  key({ key: 'Escape', preventDefault: () => { stopped = true; }, stopPropagation: () => { stopped = true; } });
  assert.strictEqual(ended, 1);
  assert.strictEqual(stopped, false, 'Escape still reaches Settings');
  assert.strictEqual(escKeys(), baseKeys, 'listener gone with the press');
  assert.strictEqual(blurs(), baseBlurs);
  key({ key: 'Escape', preventDefault: () => { stopped = true; }, stopPropagation: () => { stopped = true; } });
  assert.strictEqual(ended, 1, 'a leftover listener does nothing');

  // A drag: Escape calls it off and is kept from the page; blur ends it too.
  press.begin(() => { ended++; press.done(); });
  press.dragging();
  const key2 = tab.docListeners.filter(l => l.type === 'keydown' && l.capture).pop().fn;
  key2({ key: 'Escape', preventDefault: () => { stopped = true; }, stopPropagation: () => {} });
  assert.strictEqual(ended, 2);
  assert.strictEqual(stopped, true);
  assert.strictEqual(escKeys(), baseKeys);
  press.begin(() => { ended++; press.done(); });
  tab.fire('blur');
  assert.strictEqual(ended, 3);
  assert.strictEqual(blurs(), baseBlurs);

  // Another tab's change during a drag: the redraw waits, then runs once.
  let redraws = 0;
  press.begin(() => { ended++; press.done(); });
  press.dragging();
  press.redraw(() => redraws++);
  press.redraw(() => redraws++);
  assert.strictEqual(redraws, 0, 'not while dragging');
  press.done();
  assert.strictEqual(redraws, 1, 'once, when the drag ends');
  press.redraw(() => redraws++);
  assert.strictEqual(redraws, 2, 'no press: at once');

  // The row going away ends the press and drops a held redraw (it is redrawn anyway).
  press.begin(() => { ended++; press.done(); });
  press.dragging();
  press.redraw(() => redraws++);
  press.abort();
  assert.strictEqual(ended, 4);
  assert.strictEqual(redraws, 2);
  assert.strictEqual(escKeys(), baseKeys);
  assert.strictEqual(blurs(), baseBlurs);
  // A new press ends the old one first.
  press.begin(() => { ended++; press.done(); });
  press.begin(() => { ended++; press.done(); });
  assert.strictEqual(ended, 5);
  assert.strictEqual(escKeys(), baseKeys + 1);
  press.abort();
  assert.strictEqual(escKeys(), baseKeys);
});
