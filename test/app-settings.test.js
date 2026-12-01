/**
 * Stored preferences: the string getter, and the boot-time port precedence.
 *
 * The port is resolved once, while config/index.js is being required, so it can
 * only honestly be tested from a fresh process. Each case below runs a one-line
 * child with its own prefs file and environment.
 */

require('./helpers/no-real-lm');   // never the user's own LM Studio
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const REPO = path.join(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-settings-'));

process.env.VAULT_SETTINGS_FILE = path.join(tmp, 'prefs.json');
const appSettings = require('../lib/app-settings');

test.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });

test('getString trims, caps and falls back', () => {
  appSettings.set({ instanceName: '  Living room  ', notAString: 7 });
  assert.strictEqual(appSettings.getString('instanceName', '', { max: 40 }), 'Living room');
  assert.strictEqual(appSettings.getString('instanceName', '', { max: 6 }), 'Living');
  assert.strictEqual(appSettings.getString('missing', 'Vault'), 'Vault');
  assert.strictEqual(appSettings.getString('notAString', 'Vault'), 'Vault',
    'a wrong type in the file falls back rather than throwing');
});

/*
 * Saving. The disk is not really filled: fs.writeFileSync and fs.renameSync
 * are swapped for stand-ins that fail the way a full disk or a locked file
 * would, and put back afterwards.
 */
function _tmpLeft() {
  return fs.readdirSync(tmp).filter((f) => f.endsWith('.tmp'));
}

function _withFs(stubs, fn) {
  const saved = {};
  for (const k of Object.keys(stubs)) { saved[k] = fs[k]; fs[k] = stubs[k](saved[k]); }
  const warn = console.warn;
  console.warn = () => {};
  try { return fn(); } finally {
    for (const k of Object.keys(saved)) fs[k] = saved[k];
    console.warn = warn;
  }
}

test('a normal save replaces the file and leaves no temporary file', () => {
  const before = fs.readFileSync(appSettings.SETTINGS_PATH, 'utf8');
  const next = appSettings.trySet({ autolockMinutes: 5 });
  assert.ok(next, 'the save reports success');
  assert.notStrictEqual(fs.readFileSync(appSettings.SETTINGS_PATH, 'utf8'), before);
  assert.strictEqual(appSettings.getInt('autolockMinutes', 30), 5);
  assert.deepStrictEqual(_tmpLeft(), []);
});

test('a temporary file that cannot be written leaves the real file untouched', () => {
  appSettings.set({ autolockMinutes: 5 });
  const before = fs.readFileSync(appSettings.SETTINGS_PATH);
  let inPlace = false;
  const out = _withFs({
    writeFileSync: (real) => (file, data, opts) => {
      if (String(file).endsWith('.tmp')) {
        real(file, String(data).slice(0, 10), opts);     // half written, then the disk is full
        const err = new Error('ENOSPC: no space left on device');
        err.code = 'ENOSPC';
        throw err;
      }
      inPlace = true;
      return real(file, data, opts);
    },
  }, () => appSettings.trySet({ autolockMinutes: 60 }));
  assert.strictEqual(out, null, 'the save reports failure');
  assert.strictEqual(inPlace, false, 'the real file is not written in place');
  assert.ok(fs.readFileSync(appSettings.SETTINGS_PATH).equals(before), 'the real file is byte for byte the same');
  assert.strictEqual(appSettings.getInt('autolockMinutes', 30), 5);
  assert.deepStrictEqual(_tmpLeft(), []);
});

test('a refused rename still saves, in place, and leaves no temporary file', () => {
  appSettings.set({ autolockMinutes: 5 });
  const out = _withFs({
    renameSync: () => () => {
      const err = new Error('EPERM: operation not permitted, rename');
      err.code = 'EPERM';
      throw err;
    },
  }, () => appSettings.trySet({ autolockMinutes: 15 }));
  assert.ok(out, 'the save reports success');
  assert.strictEqual(appSettings.getInt('autolockMinutes', 30), 15);
  assert.deepStrictEqual(_tmpLeft(), []);
});

test('a leftover temporary file from a crashed run is replaced, not written through', () => {
  const stale = `${appSettings.SETTINGS_PATH}.${process.pid}.tmp`;
  fs.writeFileSync(stale, 'left over');
  assert.ok(appSettings.trySet({ autolockMinutes: 10 }));
  assert.strictEqual(appSettings.getInt('autolockMinutes', 30), 10);
  assert.deepStrictEqual(_tmpLeft(), []);
});

test('getString on a corrupt file falls back', () => {
  const broken = path.join(tmp, 'broken.json');
  fs.writeFileSync(broken, '{ not json');
  const out = _resolve({ VAULT_SETTINGS_FILE: broken }, 'require("./lib/app-settings").getString("instanceName","Vault")');
  assert.strictEqual(out, 'Vault');
});

/** Run an expression in a child process with a given environment. */
function _resolve(env, expr) {
  return execFileSync(process.execPath, ['-p', expr], {
    cwd: REPO,
    encoding: 'utf8',
    env: { ...process.env, MEDIA_TAGGER_PORT: '', VAULT_SETTINGS_FILE: '', ...env },
  }).trim();
}

const PORT_EXPR = 'JSON.stringify(require("./config").server)';

test('port precedence: env beats stored beats default', () => {
  const prefs = path.join(tmp, 'port.json');

  fs.writeFileSync(prefs, JSON.stringify({}));
  let server = JSON.parse(_resolve({ VAULT_SETTINGS_FILE: prefs }, PORT_EXPR));
  assert.strictEqual(server.port, 8765);
  assert.strictEqual(server.portSource, 'default');

  fs.writeFileSync(prefs, JSON.stringify({ serverPort: 9123 }));
  server = JSON.parse(_resolve({ VAULT_SETTINGS_FILE: prefs }, PORT_EXPR));
  assert.strictEqual(server.port, 9123);
  assert.strictEqual(server.portSource, 'settings');

  server = JSON.parse(_resolve({ VAULT_SETTINGS_FILE: prefs, MEDIA_TAGGER_PORT: '8801' }, PORT_EXPR));
  assert.strictEqual(server.port, 8801);
  assert.strictEqual(server.portSource, 'env', 'the environment still wins');
});

test('an out-of-range stored port is ignored', () => {
  const prefs = path.join(tmp, 'badport.json');
  fs.writeFileSync(prefs, JSON.stringify({ serverPort: 80 }));
  const server = JSON.parse(_resolve({ VAULT_SETTINGS_FILE: prefs }, PORT_EXPR));
  assert.strictEqual(server.port, 8765);
  assert.strictEqual(server.portSource, 'default');
});

const EP_EXPR = 'JSON.stringify([require("./config").lmStudio.endpoints, require("./config").lmStudio.endpointSource])';

test('endpoint precedence: env beats stored beats default', () => {
  const prefs = path.join(tmp, 'eps.json');

  fs.writeFileSync(prefs, JSON.stringify({}));
  let [eps, source] = JSON.parse(_resolve({ VAULT_SETTINGS_FILE: prefs, LM_STUDIO_URLS: '' }, EP_EXPR));
  assert.deepStrictEqual(eps, ['http://localhost:1234/v1/chat/completions']);
  assert.strictEqual(source, 'default');

  fs.writeFileSync(prefs, JSON.stringify({ aiEndpoints: ['http://localhost:9/v1/chat/completions'] }));
  [eps, source] = JSON.parse(_resolve({ VAULT_SETTINGS_FILE: prefs, LM_STUDIO_URLS: '' }, EP_EXPR));
  assert.deepStrictEqual(eps, ['http://localhost:9/v1/chat/completions']);
  assert.strictEqual(source, 'settings');

  [eps, source] = JSON.parse(_resolve(
    { VAULT_SETTINGS_FILE: prefs, LM_STUDIO_URLS: 'http://a:1/v1/chat/completions,http://b:2/v1/chat/completions' },
    EP_EXPR));
  assert.deepStrictEqual(eps, ['http://a:1/v1/chat/completions', 'http://b:2/v1/chat/completions']);
  assert.strictEqual(source, 'env');
});
