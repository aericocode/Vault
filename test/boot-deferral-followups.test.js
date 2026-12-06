/**
 * Follow-ups to the start-up reads that wait for the first screen of pictures
 * (Library.afterFirstPictures). Source checks: these are browser-only paths
 * with no DOM in the test run; they were also tried in a real page.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'player-lib', f), 'utf8');

test('Settings: the model downloads rows are drawn again when the late answer differs', () => {
  const src = read('settings.js');
  assert.match(src, /Library\.afterFirstPictures\(\)\.then\(loadDownloads\)\.then\(syncModelDlRows\)/);
  const sync = src.slice(src.indexOf('function syncServerRows()'), src.indexOf('function syncServerRows()') + 800);
  assert.match(sync, /syncModelDlRows\(\);/, 'opening Privacy (which waits for the answer) redraws them too');
  assert.match(src, /id="settingsModelDl" data-sig=/);
  assert.match(src, /addEventListener\('change', \(\) => onModelConsentChange\(input\)\)/, 'redrawn switches still save');
});

test('studio tags patched onto drawn tiles land where renderTile puts them', () => {
  const cards = read('cards.js');
  const at = (s) => { const i = cards.indexOf(s); assert.ok(i > 0, s); return i; };
  // renderTile's order: ... hot/done, studio tag, face extras, stream tags, resume, checkbox.
  assert.ok(at('tile-hotdone">${hotDone}') < at('studiosTileTagHtml(media)'));
  assert.ok(at('studiosTileTagHtml(media)') < at('facesTileExtrasHtml(media) :'));
  assert.ok(at('facesTileExtrasHtml(media) :') < at('streamTagTileHtml(media) :'));
  assert.ok(at('streamTagTileHtml(media) :') < at('class="tile-resume"'));
  const st = read('studios.js');
  assert.match(st, /:scope > :is\(\.ft-from, \.ft-notme, \.tile-stags, \.tile-resume, \.tile-select, \.tile-actions\)/);
  assert.match(st, /next\.insertAdjacentHTML\('beforebegin', html\)/);
});

test('the library-wide counts wait for the pictures themselves, a few seconds past the fallback at most', () => {
  const src = read('database.js');
  assert.ok(src.includes("const facets = Library.afterPicturesIn().then(() => Library.refreshFacets());"));
  const lib = read('library.js');
  assert.ok(lib.includes("const FACETS_EXTRA_WAIT_MS = 4000;"));
  assert.ok(lib.includes("firstPictures.then(() => new Promise(r => setTimeout(r, FACETS_EXTRA_WAIT_MS)))"));
  // A click or key lets them go at once; cards.js reports the pictures.
  assert.ok(lib.includes("window.addEventListener(ev, picturesShown,"));
  const cards = read('cards.js');
  assert.ok(cards.includes("if (imgs.every(shown)) Library.picturesShown();"));
  assert.ok(cards.includes("if (Library.isEmptyResult && typeof Library.picturesShown === 'function') Library.picturesShown();"));
});

test('self-heal is a settle job after the start or the first unlock, once per run, and waits for an unlock if locked again', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
  const at = src.indexOf('const selfHealJob = ({ alive }) => {');
  assert.ok(at > 0);
  const body = src.slice(at, at + 700);
  assert.ok(body.includes(".run({ reason: 'startup', startup: true, alive })"));
  assert.ok(body.includes("const selfHeal = () => { if (!selfHealed) settle.after('self-heal', selfHealJob); };"));
  assert.ok(body.includes("if (bootedLocked) vault.onChange((e) => { if (e === 'unlocked') selfHeal(); });"));
});
