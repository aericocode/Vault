/**
 * Exit Vault on the lock screen, on the page side.
 *
 * player-lib/vault-ui.js puts a small, quiet "Exit Vault" button on the lock
 * screen, under the address line and after Unlock in the Tab order. Its press
 * goes to player-lib/exit-vault.js with { locked: true }: the same confirm
 * and the same "Vault has stopped" page as the Settings button, but the
 * confirm says nothing about shares or AI scans (the lock screen shows
 * nothing about the library) and does not even ask the server what is
 * running. Both scripts run in a VM with stub DOM, fetch and dialogs.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const LIB = path.join(__dirname, '..', 'player-lib');
const read = (f) => fs.readFileSync(path.join(LIB, f), 'utf8');
const noop = () => {};

/* ── exit-vault.js, told it is locked ─────────────────────────────────── */

function loadExit({ activity = { share: 'uploading', aiScan: true }, post = { status: 200, body: { ok: true } }, confirmAnswer = true, lockStyle = null } = {}) {
  const t = { fetches: [], confirms: [], alerts: [], navigated: [], blobs: [] };
  const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
  const lockEl = lockStyle ? { id: 'vaultLockScreen' } : null;
  const ctx = {
    console, JSON, Object, String, Array, Promise, Error, RegExp, Number,
    fetch: async (url, opts = {}) => {
      t.fetches.push({ url, method: opts.method || 'GET', headers: opts.headers || {}, body: opts.body });
      if ((opts.method || 'GET') === 'GET') return res(200, activity);
      return res(post.status, post.body);
    },
    vaultConfirm: async (message, o) => { t.confirms.push({ message, o }); return confirmAnswer; },
    vaultAlert: async (message, o) => { t.alerts.push({ message, o }); },
    Blob: class { constructor(parts, o) { this.text = parts.join(''); this.type = o && o.type; t.blobs.push(this); } },
    URL: { createObjectURL: (b) => `blob:http://127.0.0.1:8765/${t.blobs.indexOf(b)}` },
    location: { replace: (u) => t.navigated.push(u) },
    getComputedStyle: (el) => {
      if (el === lockEl) return { getPropertyValue: () => '', backgroundColor: lockStyle.bg, color: lockStyle.color || '' };
      return {
        getPropertyValue: (n) => (el === ctx.document.documentElement ? ((lockStyle && lockStyle.tokens && lockStyle.tokens[n]) || '') : ''),
        backgroundColor: el === ctx.document.body ? 'rgb(15, 15, 15)' : '',
        color: 'rgb(224, 224, 224)',
        fontFamily: "'Segoe UI', sans-serif",
      };
    },
  };
  ctx.document = { documentElement: {}, body: {}, getElementById: (id) => (id === 'vaultLockScreen' ? lockEl : null) };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(read('exit-vault.js'), ctx);
  t.ctx = ctx;
  t.posts = () => t.fetches.filter(f => f.method === 'POST');
  t.gets = () => t.fetches.filter(f => f.method === 'GET');
  return t;
}

const GENERIC = 'Vault will stop on this computer. To use it again, start it from its folder.';

test('locked: the confirm is the generic one, and the server is not asked what is running', async () => {
  const t = loadExit({ confirmAnswer: false });
  assert.strictEqual(await t.ctx.vaultExitVault({ locked: true }), 'cancelled');
  assert.deepStrictEqual(t.gets(), [], 'no GET /api/exit while locked');
  assert.strictEqual(t.confirms.length, 1);
  assert.strictEqual(t.confirms[0].message, GENERIC, 'no line about a share or a scan');
  assert.strictEqual(t.confirms[0].o.title, 'Exit Vault?');
  assert.strictEqual(t.confirms[0].o.okLabel, 'Exit Vault');
  assert.strictEqual(t.confirms[0].o.danger, false, 'nothing hinted by the button colour either');
  assert.deepStrictEqual(t.posts(), []);
});

test('unlocked (Settings) still names the work that would stop', async () => {
  const t = loadExit({ confirmAnswer: false });
  await t.ctx.vaultExitVault();
  assert.strictEqual(t.gets().length, 1);
  assert.ok(t.confirms[0].message.split('\n\n').length > 1);
  // Anything that is not exactly { locked: true } is the Settings press.
  for (const odd of [null, {}, { locked: 'yes' }, { locked: 1 }]) {
    const u = loadExit({ confirmAnswer: false });
    await u.ctx.vaultExitVault(odd);
    assert.strictEqual(u.gets().length, 1, JSON.stringify(odd));
  }
});

test('locked: a yes sends the same POST and shows the same stopped page', async () => {
  const t = loadExit();
  assert.strictEqual(await t.ctx.vaultExitVault({ locked: true }), 'stopped');
  const [p] = t.posts();
  assert.strictEqual(p.url, '/api/exit');
  assert.strictEqual(p.headers['Content-Type'], 'application/json');
  assert.deepStrictEqual(JSON.parse(p.body), { exit: true });
  assert.strictEqual(t.navigated.length, 1);
  assert.match(t.blobs[0].text, /<title>Vault has stopped<\/title>/);
  assert.doesNotMatch(t.blobs[0].text, /<script/i);
});

test('locked: a refused exit says so and the lock screen stays', async () => {
  const t = loadExit({ post: { status: 403, body: { error: 'Vault can only be stopped from its own page.', code: 'EXIT_ORIGIN' } } });
  assert.strictEqual(await t.ctx.vaultExitVault({ locked: true }), 'failed');
  assert.deepStrictEqual(t.navigated, []);
  assert.match(t.alerts[0].message, /^Vault did not stop\. It is still running\./);
});

test('from the lock screen the stopped page takes the lock screen\'s colors', async () => {
  const t = loadExit({ lockStyle: { bg: 'rgb(11, 11, 16)', tokens: { '--m-text': '#ececf1', '--m-text-2': '#b4b4bf' } } });
  await t.ctx.vaultExitVault({ locked: true });
  const html = t.blobs[0].text;
  assert.match(html, /background:rgb\(11, 11, 16\)/);
  assert.match(html, /color:#ececf1/);
  assert.match(html, /color:#b4b4bf/);
  // A lock screen color that is not plain falls back.
  const bad = loadExit({ lockStyle: { bg: 'red;}</style><script>x</script>' } });
  await bad.ctx.vaultExitVault({ locked: true });
  assert.doesNotMatch(bad.blobs[0].text, /<script/i);
  assert.match(bad.blobs[0].text, /background:#0f0f0f/);
});

/* ── The button on the lock screen (vault-ui.js) ──────────────────────── */

/** A stub element: records listeners, answers any querySelector with another stub. */
function stubEl(tag = 'div') {
  const kids = new Map();
  const n = {
    tag, id: '', innerHTML: '', hidden: false, inert: false, tabIndex: 0, style: {}, dataset: {}, isConnected: true,
    listeners: {},
    classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
    setAttribute(k, v) { this[`@${k}`] = String(v); },
    removeAttribute: noop,
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
    focus() { n.focused = true; },
    querySelectorAll: () => [],
    querySelector(sel) {
      if (!kids.has(sel)) kids.set(sel, stubEl(sel));
      return kids.get(sel);
    },
  };
  return n;
}

function loadLockScreen() {
  const appended = [];
  const document = {
    title: '',
    readyState: 'loading',
    addEventListener: noop,
    getElementById: (id) => appended.find(n => n.id === id) || null,
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: (tag) => stubEl(tag),
    body: { children: appended, appendChild: (n) => { appended.push(n); } },
  };
  const window = { addEventListener: noop, dispatchEvent: () => true };
  const ctx = {
    console, setTimeout, clearTimeout, setInterval, clearInterval, Promise, URL, JSON, Math, Date, Error, TypeError,
    String, Number, Array, Object, Boolean,
    window, document,
    CustomEvent: class { constructor(type) { this.type = type; } },
    location: new URL('http://127.0.0.1:8804/'),
    showToast: noop,
  };
  window.fetch = async () => ({ status: 423, ok: false, json: async () => ({ code: 'VAULT_LOCKED' }) });
  vm.createContext(ctx);
  vm.runInContext(read('vault-ui.js'), ctx);
  return { ctx, window, document, appended };
}

test('the lock screen has a quiet Exit Vault under the address line, after Unlock', async () => {
  const { window, appended } = loadLockScreen();
  // Any data request answering 423 brings the lock screen up.
  await window.fetch('/api/library/query');
  const ov = appended.find(n => n.id === 'vaultLockScreen');
  assert.ok(ov, 'the lock screen is up');
  const html = ov.innerHTML;
  const unlock = html.indexOf('>Unlock</button>');
  const addr = html.indexOf('class="vault-lock-addr"');
  const exit = html.indexOf('id="vaultLockExit"');
  assert.ok(unlock > 0 && unlock < addr && addr < exit, 'Unlock, then the address, then Exit Vault (Tab order too)');
  assert.match(html, /<button type="button" class="vault-lock-exit" id="vaultLockExit"\s+title="Stops Vault on this computer without unlocking it\. Start it again from its folder\.">Exit Vault<\/button>/);
  assert.doesNotMatch(html, /vault-lock-exit[^"]*vault-btn|vault-btn[^"]*vault-lock-exit/, 'not styled as a primary or ordinary button');
  // Inside the form? No: it must never submit the password form.
  assert.ok(exit > html.indexOf('</form>'), 'outside the unlock form');
});

test('pressing it asks exit-vault.js, told the library is locked', async () => {
  const { window, appended } = loadLockScreen();
  await window.fetch('/api/library/query');
  const ov = appended.find(n => n.id === 'vaultLockScreen');
  const btn = ov.querySelector('#vaultLockExit');
  const clicks = btn.listeners.click || [];
  assert.strictEqual(clicks.length, 1, 'one click handler');
  const seen = [];
  window.vaultExitVault = async (o) => { seen.push(o); return 'cancelled'; };
  clicks[0]();
  clicks[0]();   // a second press is exit-vault.js's to ignore (busy)
  await new Promise(r => setImmediate(r));
  assert.deepStrictEqual(JSON.parse(JSON.stringify(seen)), [{ locked: true }, { locked: true }]);
  assert.notStrictEqual(btn.disabled, true, 'never left disabled, so focus can return to it');
  // Without exit-vault.js loaded the press does nothing and throws nothing.
  delete window.vaultExitVault;
  assert.doesNotThrow(() => clicks[0]());
});

test('copy: no em or en dashes in the lock screen exit words', () => {
  const src = read('vault-ui.js');
  const m = /LOCK_EXIT_HINT = '([^']*)'/.exec(src);
  assert.ok(m);
  assert.ok(!/[–—]/.test(m[1]));
  const css = fs.readFileSync(path.join(__dirname, '..', 'css', 'vault.css'), 'utf8');
  assert.match(css, /\.vault-lock-exit:focus-visible\s*\{[^}]*outline: 2px solid/, 'a visible keyboard focus ring');
  assert.doesNotMatch(/\.vault-lock-exit\s*\{[^}]*\}/.exec(css)[0], /--accent|--brand|--danger/, 'never the accent or danger colour at rest');
});
