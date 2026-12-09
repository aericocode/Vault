'use strict';
// A packaged build (single exe) cannot load a native addon with a plain
// require: inside the exe, require only knows Node's built-in modules, and the
// addons live in runtime/node_modules beside the exe. Every loader must go
// through createRequire the way lib/database.js does. Running from source
// hides the mistake (plain require finds the repo's node_modules), so this
// test reads the source instead. It caught nothing by itself the first time:
// Import from Stash shipped a plain require('better-sqlite3') that only failed
// in the exe.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const NATIVE = ['better-sqlite3', 'better-sqlite3-multiple-ciphers', 'onnxruntime-node', 'onnxruntime-common'];
const DIRS = ['lib', 'server', 'commands'];
const FILES = ['vault.js', 'config.js'];

function jsFiles(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) jsFiles(p, out);
    else if (e.name.endsWith('.js')) out.push(p);
  }
  return out;
}

test('no plain require of a native addon in code the packaged build runs', () => {
  const files = [];
  for (const d of DIRS) if (fs.existsSync(path.join(ROOT, d))) jsFiles(path.join(ROOT, d), files);
  for (const f of FILES) if (fs.existsSync(path.join(ROOT, f))) files.push(path.join(ROOT, f));
  assert.ok(files.length > 50, 'found the source files');
  // A bare `require('name')` or `require("name")`, not `somethingRequire('name')`.
  const names = NATIVE.map((n) => n.replace(/[-]/g, '\\-')).join('|');
  const bare = new RegExp('(^|[^A-Za-z0-9_$.])require\\(\\s*[\'"`](' + names + ')[\'"`]\\s*\\)');
  const hits = [];
  for (const f of files) {
    const lines = fs.readFileSync(f, 'utf8').split(/\r?\n/);
    lines.forEach((line, i) => {
      const code = line.replace(/\/\/.*$/, '');
      if (bare.test(code)) hits.push(path.relative(ROOT, f).replace(/\\/g, '/') + ':' + (i + 1) + '  ' + line.trim());
    });
  }
  assert.deepStrictEqual(hits, [], 'load native addons through createRequire (see lib/database.js):\n' + hits.join('\n'));
});

test('the Stash reader loads SQLite the way the packaged build needs', () => {
  const src = fs.readFileSync(path.join(ROOT, 'lib', 'stash', 'source.js'), 'utf8');
  assert.match(src, /createRequire\(path\.join\(appRoot, 'runtime', 'index\.js'\)\)/);
  assert.match(src, /nativeRequire\('better-sqlite3'\)/);
});
