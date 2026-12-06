/**
 * The pause between the last key in the search box and the search
 * (player-lib/app.js searchDebounceFor). The server answers a search in
 * about 10 ms at 80k files, so the pause is short: 150 ms up to 500,000
 * files, 250 ms past that, and fuzzy search adds 100 ms.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function grab(src, sig) {
  const at = src.indexOf(sig);
  assert.ok(at >= 0, `${sig} is there`);
  let depth = 0;
  for (let i = src.indexOf(') {', at) + 2; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(at, i + 1);
  }
  throw new Error(`${sig}: no end`);
}

const src = fs.readFileSync(path.join(__dirname, '..', 'player-lib', 'app.js'), 'utf8');
const ctx = vm.createContext({});
vm.runInContext(`${grab(src, 'function searchDebounceFor(')}\nglobalThis.__f = searchDebounceFor;`, ctx);
const debounce = ctx.__f;

test('150 ms up to 500,000 files, 250 ms past that', () => {
  for (const n of [0, 1, 999, 1000, 4000, 4001, 80000, 499999, 500000]) assert.strictEqual(debounce(n, false), 150, String(n));
  for (const n of [500001, 2000000]) assert.strictEqual(debounce(n, false), 250, String(n));
});

test('fuzzy search adds 100 ms', () => {
  assert.strictEqual(debounce(80000, true), 250);
  assert.strictEqual(debounce(2000000, true), 350);
});

test('the search box uses it with the library size and the fuzzy switch', () => {
  const fn = grab(src, 'function searchDebounceMs(');
  assert.match(fn, /searchDebounceFor\(n, !!document\.getElementById\('fuzzySearch'\)\?\.checked\)/);
  assert.match(fn, /Library\.facets\.total/);
});
