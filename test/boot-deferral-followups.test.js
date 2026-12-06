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

test('the library-wide counts are asked for after the first screen of pictures', () => {
  const src = read('database.js');
  assert.match(src, /const facets = Library\.afterFirstPictures\(\)\.then\(\(\) => Library\.refreshFacets\(\)\);/);
});

test('self-heal runs ten seconds after the start or the first unlock, and waits for an unlock if locked again', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
  const at = src.indexOf('const SELF_HEAL_DELAY_MS = 10 * 1000;');
  assert.ok(at > 0);
  const body = src.slice(at, at + 700);
  assert.match(body, /if \(vault\.isLocked\(\)\) \{ selfHealed = false; return; \}/);
  assert.match(body, /\}, SELF_HEAL_DELAY_MS\);/);
});
