/**
 * People packs, the page side (player-lib/peoplepack.js), run in a VM with no
 * DOM: the Settings card and its list, the choices a "Need a look" row offers
 * and the choices sent from the preview, the export body, that every piece
 * of pack text is escaped and links are never anchors, the plain words (no
 * long dashes, no look names), the entry points and the name pickers that
 * list people with no faces yet.
 */

require('./helpers/no-real-lm');   // never the user's own LM Studio
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const LIB = path.join(ROOT, 'player-lib');
const read = (f) => fs.readFileSync(path.join(LIB, f), 'utf8');
const noop = () => {};
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const plain = (v) => JSON.parse(JSON.stringify(v));

function load() {
  const calls = [];
  const ctx = {
    Math, JSON, Array, Object, String, Number, Boolean, Map, Set, RegExp, Date, Promise, Error, Symbol, URL,
    console, setTimeout: () => 0, clearTimeout: noop, requestAnimationFrame: noop,
    localStorage: { getItem: () => null, setItem: noop, removeItem: noop },
    escapeHtml: esc, showToast: noop,
    fetch: async (url, init) => { calls.push({ url, init }); return { ok: true, status: 200, json: async () => ({}) }; },
    document: {
      body: { classList: { contains: () => false } },
      querySelector: () => null, querySelectorAll: () => [], getElementById: () => null, addEventListener: noop,
    },
  };
  ctx.window = ctx;
  ctx.__shareNoBoot = true;
  ctx.addEventListener = noop;
  vm.createContext(ctx);
  for (const f of ['settings-kit.js', 'share-client.js', 'share-ui.js', 'peoplepack.js']) vm.runInContext(read(f), ctx, { filename: f });
  return { ctx, calls, run: (src) => vm.runInContext(src, ctx) };
}

const HOSTILE = '<img src=x onerror=alert(1)>"Bad"&';

/** A preview as lib/peoplepack/import.js preview() answers it. */
function previewFixture() {
  const adds = { aliases: ['Aria V.'], urls: ['https://example.com/a'], fields: { description: 'x' } };
  return {
    label: HOSTILE,
    counts: {},
    people: [
      { index: 0, name: 'New Person', aliases: [HOSTILE], urls: ['https://evil.example/<script>'], description: HOSTILE, born: null,
        yearStart: 2009, yearEnd: 2017, status: 'new', choice: { action: 'new' }, candidates: [], canAddNew: true },
      { index: 1, name: 'Mia Rose', aliases: [], urls: [], description: null, born: null, yearStart: null, yearEnd: null,
        status: 'have', choice: { action: 'link', id: 7 }, candidates: [{ id: 7, name: 'Mia Rose', why: 'name', adds, hidden: false, files: 3 }], canAddNew: true },
      { index: 2, name: HOSTILE, aliases: [], urls: [], description: null, born: null, yearStart: null, yearEnd: null,
        status: 'look', choice: { action: 'link', id: 9 }, candidates: [{ id: 9, name: 'Lena K. Moore', why: 'their-alias', adds, hidden: false, files: 0 }], canAddNew: true },
      { index: 3, name: 'Two Ways', aliases: [], urls: [], description: null, born: null, yearStart: null, yearEnd: null,
        status: 'look', choice: { action: 'link', id: 11 }, candidates: [
          { id: 11, name: 'Two Ways', why: 'name', adds, hidden: false, files: 1 },
          { id: 12, name: 'T. Ways', why: 'pack-alias', adds, hidden: true, files: 0 }], canAddNew: true },
    ],
    studios: [
      { index: 0, name: 'Fresh Studio', aliases: [], urls: [], description: null, yearStart: null, yearEnd: null,
        status: 'new', choice: { action: 'new' }, candidates: [], canAddNew: true },
      { index: 1, name: 'Same Studio', aliases: [], urls: [], description: null, yearStart: null, yearEnd: null,
        status: 'look', choice: { action: 'link', id: 4 }, candidates: [{ id: 4, name: 'Same Studio Inc', why: 'their-alias', adds }], canAddNew: true },
    ],
    memberships: [{ person: 0, studio: 0, yearStart: null, yearEnd: null }],
  };
}

test('settings: the People packs card, findable by search, with Make, Open and the empty list', () => {
  const { run } = load();
  run('_ppPacks = []');
  const html = run('peoplepackSettingsHtml()');
  assert.match(html, /data-sfind="peoplePacks"/);
  assert.match(html, /id="ppCard"/);
  assert.match(html, /<button type="button" class="settings-btn" data-pp-act="make">Make a pack<\/button>/);
  assert.match(html, /data-pp-act="open">Open a pack<\/button>/);
  assert.match(html, /Packs you added/);
  assert.match(html, /No packs added yet/);
  assert.match(html, /Taking a pack out removes what it added\. Names you gave and changes you made since then stay\./);
  assert.ok(!html.includes('data-pp-act="fpremove"'), 'no Remove all imported fingerprints before the summary came');
  const search = read('settings-search.js');
  assert.match(search, /page: 'sharing', id: 'peoplePacks'/);
});

test('settings: packs you added, each with a Take out button; a hostile label is escaped', () => {
  const { run } = load();
  run(`_ppPacks = [
    { id: 3, label: ${JSON.stringify(HOSTILE)}, addedAt: '2026-11-14T10:00:00Z', counts: { people: { added: 170, linked: 1 }, studios: { added: 20, linked: 4 } } },
    { id: 2, label: 'Studio list', addedAt: '2026-11-02T10:00:00Z', counts: { people: { added: 0, linked: 0 }, studios: { added: 58, linked: 0 } } },
  ]`);
  const html = run('peoplepackSettingsHtml()');
  assert.ok(!html.includes('<img src=x'), 'no raw markup from a label');
  assert.ok(html.includes(esc(HOSTILE)));
  assert.match(html, /data-pp-takeout="3"/);
  assert.match(html, /data-pp-takeout="2"/);
  assert.match(html, /171 people, 24 studios\./);
  assert.match(html, /58 studios, no people\./);
});

test('take out words: what went and what stayed', () => {
  const { run } = load();
  assert.strictEqual(run('ppTakeOutWords({ people: { removed: 171, kept: 0 }, studios: { removed: 24, kept: 0 } })'),
    'Pack taken out: 171 people and 24 studios removed.');
  assert.strictEqual(run('ppTakeOutWords({ people: { removed: 1, kept: 2 }, studios: { removed: 0, kept: 1 } })'),
    'Pack taken out: 1 person removed. Kept 2 people and 1 studio you used or changed since.');
  assert.strictEqual(run('ppTakeOutWords({})'), 'Pack taken out.');
});

test('need a look: the choices each row offers', () => {
  const { run, ctx } = load();
  ctx.__pv = previewFixture();
  const vals = (src) => plain(run(src)).map(o => o.value);
  // One candidate with another name: keep my name, use the pack's name, apart, skip.
  assert.deepStrictEqual(vals('ppChoiceOptions(__pv.people[2], "people")'), ['link:9', 'use-pack-name:9', 'apart', 'skip']);
  const labels = plain(run('ppChoiceOptions(__pv.people[2], "people")')).map(o => o.label);
  assert.deepStrictEqual(labels, ['Same person, keep my name', "Same person, use the pack's name", 'Keep them apart', 'Skip this person']);
  // Two candidates: each named; the same-name one has no "use the pack's name".
  const two = plain(run('ppChoiceOptions(__pv.people[3], "people")'));
  assert.deepStrictEqual(two.map(o => o.value), ['link:11', 'link:12', 'use-pack-name:12', 'apart', 'skip']);
  assert.strictEqual(two[0].label, 'Same as Two Ways');
  assert.strictEqual(two[1].label, 'Same as T. Ways, keep my name');
  // Studios never offer "apart".
  assert.deepStrictEqual(vals('ppChoiceOptions(__pv.studios[1], "studios")'), ['link:4', 'use-pack-name:4', 'skip']);
  // No new person allowed: no apart.
  assert.deepStrictEqual(vals('ppChoiceOptions({ ...__pv.people[2], canAddNew: false }, "people")'), ['link:9', 'use-pack-name:9', 'skip']);
});

test('choices sent with Add to my library: defaults, unticked new rows, picked selects, nothing a row does not offer', () => {
  const { run, ctx } = load();
  ctx.__pv = previewFixture();
  // Nothing picked: every row's preview default.
  assert.deepStrictEqual(plain(run('ppBuildChoices(__pv, { people: new Map(), studios: new Map() })')), {
    people: { 0: { action: 'new' }, 1: { action: 'link', id: 7 }, 2: { action: 'link', id: 9 }, 3: { action: 'link', id: 11 } },
    studios: { 0: { action: 'new' }, 1: { action: 'link', id: 4 } },
  });
  const picked = plain(run(`ppBuildChoices(__pv, {
    people: new Map([[0, 'skip'], [2, 'use-pack-name:9'], [3, 'apart']]),
    studios: new Map([[0, 'skip'], [1, 'apart']]),
  })`));
  assert.deepStrictEqual(picked.people[0], { action: 'skip' });
  assert.deepStrictEqual(picked.people[2], { action: 'use-pack-name', id: 9 });
  assert.deepStrictEqual(picked.people[3], { action: 'apart' });
  assert.deepStrictEqual(picked.studios[0], { action: 'skip' });
  assert.deepStrictEqual(picked.studios[1], { action: 'link', id: 4 }, 'a studio cannot be kept apart: back to its default');
  // A made-up id or action never goes out.
  const odd = plain(run('ppBuildChoices(__pv, { people: new Map([[2, "link:999"], [1, "apart"]]), studios: new Map() })'));
  assert.deepStrictEqual(odd.people[2], { action: 'link', id: 9 });
  assert.deepStrictEqual(odd.people[1], { action: 'link', id: 7 });
  // Someone already holds that exact name (canAddNew false): "Keep them apart" is not sent.
  const taken = plain(run(`ppBuildChoices({ ...__pv, people: __pv.people.map(r => r.index === 2 ? { ...r, canAddNew: false } : r) },
    { people: new Map([[2, 'apart']]), studios: new Map() })`));
  assert.deepStrictEqual(taken.people[2], { action: 'link', id: 9 });
});

test('the look step: every piece of pack text is escaped, links are text, sections and counts are there', () => {
  const { run, ctx } = load();
  ctx.__pv = previewFixture();
  const html = run('ppLookHtml({ preview: __pv, values: { people: new Map(), studios: new Map() }, shown: {}, members: ppMemberCounts(__pv) })');
  assert.ok(!html.includes('<img src=x'), 'no raw markup from the pack');
  assert.ok(!html.includes('<script>'), 'no raw script from a link');
  assert.ok(!/<a\b/i.test(html), 'links are never anchors');
  assert.match(html, /<span class="pp-link">https:\/\/evil\.example\/&lt;script&gt;<\/span>/);
  assert.match(html, /Need a look \(3\)/);
  assert.match(html, /You already have \(1\)/);
  assert.match(html, /New people \(1\)/);
  assert.match(html, /Studios \(2\)/);
  assert.match(html, /The pack only adds what you do not have: 1 other name, 1 link and 1 empty detail\./);
  assert.match(html, /data-pp-choice="people:2"/);
  assert.match(html, /data-pp-choice="studios:1"/);
  assert.match(html, /data-pp-tick="people:0" checked/);
  assert.match(html, /1 other name, 1 studio, 1 link, 2009 to 2017/);
  assert.match(html, /Could be 2 people you have: &quot;Two Ways&quot;, &quot;T\. Ways&quot;/);
  assert.ok(!/fingerprint/i.test(html), 'nothing about fingerprints for a pack without them');
});

test('the look step: a long list is drawn 100 rows at a time with a Show more button', () => {
  const { run, ctx } = load();
  const pv = previewFixture();
  pv.people = Array.from({ length: 10000 }, (_, i) => ({ index: i, name: `P ${i}`, aliases: [], urls: [], description: null, born: null,
    yearStart: null, yearEnd: null, status: 'new', choice: { action: 'new' }, candidates: [], canAddNew: true }));
  pv.memberships = [];
  ctx.__pv = pv;
  const html = run('ppLookHtml({ preview: __pv, values: { people: new Map(), studios: new Map() }, shown: {}, members: new Map() })');
  assert.strictEqual((html.match(/data-pp-tick="people:/g) || []).length, 100);
  assert.match(html, /data-pp-showmore="new">Show 100 more \(9,900 left\)/);
});

test('export: the body the page sends, with only the chosen people', () => {
  const { run } = load();
  const st = '({ people: [{ id: 1 }, { id: 2 }, { id: 3 }], chosen: new Set([1, 3]), details: true, allStudios: false })';
  assert.deepStrictEqual(plain(run(`ppExportBody(${st}, { label: '  Sam\\'s people ', password: 'pw-123456789012' })`)), {
    personIds: [1, 3], options: { details: true, studios: false, label: "Sam's people", fingerprints: 'none', pictures: false }, password: 'pw-123456789012',
  });
  // A studios-only pack with All my studios, and the folder browser's path on the second try.
  assert.deepStrictEqual(plain(run(`ppExportBody({ people: [{ id: 1 }], chosen: new Set(), details: false, allStudios: true }, { password: 'x', path: '/home/u/a.vaultpeople' })`)), {
    personIds: [], options: { details: false, studios: true, label: '', fingerprints: 'none', pictures: false }, password: 'x', path: '/home/u/a.vaultpeople',
  });
  assert.match(run('ppSavedLines({ people: 5, studios: 2, memberships: 3, merged: 2 })'), /2 people with the same name were combined/);
  assert.ok(!/combined/.test(run('ppSavedLines({ people: 5, studios: 2, memberships: 0, merged: 0 })')));
  assert.strictEqual(run('ppMakeSummary({ chosen: new Set(), details: true, allStudios: true })'), 'No people. All your studios, and who belongs to which.');
});

test('no long dashes or look names in what peoplepack.js shows', () => {
  const src = read('peoplepack.js').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '').replace(/<!--[\s\S]*?-->/g, '');
  assert.ok(!/[—–]/.test(src), 'a long dash in its strings');
  assert.ok(!/\bClassic\b|\bModern\b/.test(src), 'a look name in its strings');
  assert.ok(!/localStorage|sessionStorage|indexedDB/.test(src), 'no browser storage');
  assert.ok(!/console\./.test(src), 'nothing logged');
});

test('page: loaded after share-ui.js and before settings.js, with its stylesheet', () => {
  const html = fs.readFileSync(path.join(ROOT, 'db-viewer.html'), 'utf8');
  const scripts = [...html.matchAll(/<script src="\.\/player-lib\/([^"]+)"/g)].map(m => m[1]);
  const i = scripts.indexOf('peoplepack.js');
  assert.ok(i > scripts.indexOf('share-ui.js') && i < scripts.indexOf('settings.js'));
  assert.match(html, /<link rel="stylesheet" href="\.\/css\/peoplepack\.css">/);
  const css = fs.readFileSync(path.join(ROOT, 'css', 'peoplepack.css'), 'utf8');
  assert.ok(!/#[0-9a-f]{3,8}\b|rgba?\(/i.test(css), 'theme colours only');
});

test('entry points: Share people in Faces, Share studios in Studios; name pickers list people with no faces yet', () => {
  const faces = read('faces-tab.js');
  const studios = read('studios.js');
  assert.match(faces, /data-ft-share aria-haspopup="menu">Share people/);
  assert.match(faces, /peoplepackShareMenu\(share\)/);
  assert.match(studios, /data-st-share aria-haspopup="menu">Share studios/);
  assert.match(studios, /peoplepackShareMenu\(share, \{ studios: true \}\)/);
  assert.match(faces, /filter: 'named', q: v, sort: 'name', limit: '5', withEmpty: '1'/, 'naming a face');
  assert.match(faces, /limit: '9', withEmpty: '1'/, 'Merge with');
  assert.match(studios, /limit: '12', withEmpty: '1'/, 'Add a person');
});

/* ── Stage 2: face fingerprints ────────────────────────────────────────── */

const STD = 'adaface-ir50-webface4m';
const BEST = 'adaface-ir101-webface12m';
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A Make a pack state as the window holds it after the candidates came. */
/** The candidates' face models: the library's own first (on mine), the other downloaded or not. */
const MODELS = (otherDownloaded = false, mine = 'ir50') => JSON.stringify([
  { id: mine === 'ir50' ? STD : BEST, label: mine === 'ir50' ? 'Standard' : 'Best', name: mine, mine: true, downloaded: true, bytes: mine === 'ir50' ? 174394454 : 260701576 },
  { id: mine === 'ir50' ? BEST : STD, label: mine === 'ir50' ? 'Best' : 'Standard', name: mine === 'ir50' ? 'ir101' : 'ir50', mine: false, downloaded: otherDownloaded, bytes: mine === 'ir50' ? 260701576 : 174394454 }]);
const makeState = (extra = '') => `({
  people: [{ id: 1, name: 'Aria Vale', aliases: 2, studios: 3, files: 41, fingerprint: true, otherFiles: 12 },
           { id: 2, name: 'Dana Frost', aliases: 0, studios: 0, files: 2, fingerprint: false }],
  chosen: new Set([1, 2]), q: '', filter: 'all', shown: 100, details: true, allStudios: false,
  fp: { available: true, model: '${STD}', minFiles: 3, needsLibraryPassword: false, models: ${MODELS()} },
  fingerprints: false, fpChoice: 'mine' ${extra} })`;

test('make, step 1: the face model selector: Standard, Best, Both, each with its plain line', () => {
  const { run } = load();
  const html = run(`ppFpChooseHtml(${makeState()})`);
  assert.match(html, /<input type="checkbox" data-pp-fp-tick aria-describedby="ppFpHelp">/, 'off and not disabled');
  assert.match(html, /So your friend's Vault can find these people in their files by itself\. Made only for people seen in 3 or more of your files\./);
  assert.match(html, /data-pp-fp-models hidden/, 'the model choice waits for the tick');
  const labels = [...html.matchAll(/data-pp-fp-mode(?: checked)?><span>([^<]+)<small/g)].map(m => m[1]);
  assert.deepStrictEqual(labels, ['Standard', 'Best', 'Both, works for everyone']);
  assert.match(html, /value="mine" data-pp-fp-mode checked><span>Standard<small data-pp-fp-line="mine">The one your library uses\. Ready now\.<\/small>/);
  assert.match(html, /value="other" data-pp-fp-mode><span>Best<small data-pp-fp-line="other">Needs the Best face model \(261 MB download, you are asked first\) and reads about 12 of your files again\. Only the first time\.<\/small>/);
  assert.match(html, /value="both" data-pp-fp-mode><span>Both, works for everyone<small data-pp-fp-line="both">Standard is ready now\. Best needs its face model \(261 MB download, you are asked first\) and reads about 12 of your files again\. Only the first time\.<\/small>/);
  assert.match(html, /If you both use the same one, that one is enough\./);
  // Best already downloaded: no download in the lines.
  const dl = run(`ppFpChooseHtml(${makeState(`, fpChoice: 'both', fp: { available: true, model: '${STD}', minFiles: 3, models: ${MODELS(true)} }`)})`);
  assert.match(dl, /value="both" data-pp-fp-mode checked>/);
  assert.match(dl, /data-pp-fp-line="other">Vault reads about 12 of your files again\. Only the first time\./);
  assert.match(dl, /data-pp-fp-line="both">Standard is ready now\. For Best, Vault reads about 12 of your files again\. Only the first time\./);
  // Read before (in the cache): ready now.
  const cached = run(`ppFpChooseHtml(${makeState(`, fpChoice: 'both', fp: { available: true, model: '${STD}', minFiles: 3, models: ${MODELS(true)} }`).replace('otherFiles: 12', 'otherFiles: 0')})`);
  assert.match(cached, /data-pp-fp-line="other">Ready now\./);
  assert.match(cached, /data-pp-fp-line="both">Both are ready now\./);
  // A library on Best: Standard still comes first; Best is the one it uses.
  const best = run(`ppFpChooseHtml(${makeState(`, fingerprints: true, fp: { available: true, model: '${BEST}', minFiles: 3, models: ${MODELS(false, 'ir101')} }`)})`);
  assert.match(best, /data-pp-fp-tick checked/);
  assert.ok(!/data-pp-fp-models hidden/.test(best));
  assert.match(best, /value="other" data-pp-fp-mode><span>Standard<small data-pp-fp-line="other">Needs the Standard face model \(174 MB download/);
  assert.match(best, /value="mine" data-pp-fp-mode checked><span>Best<small data-pp-fp-line="mine">The one your library uses\. Ready now\./);
  // The old switch is gone.
  assert.ok(!/PP_FP_BOTH_READY|Coming with the next step/.test(read('peoplepack.js')));
});

test('make, step 1: Both is picked when the other model is already here, else the library\'s own', () => {
  const { run } = load();
  assert.strictEqual(run(`ppFpDefaultChoice(${makeState(`, fp: { available: true, models: ${MODELS(true)} }`)})`), 'both');
  assert.strictEqual(run(`ppFpDefaultChoice(${makeState(`, fp: { available: true, models: ${MODELS(false)} }`)})`), 'mine');
  assert.strictEqual(run(`ppFpDefaultChoice(${makeState(', fp: { available: true, models: [] }')})`), 'mine');
  // The window sets it once the candidates came.
  assert.match(read('peoplepack.js'), /if \(!st\.fpChoice\) st\.fpChoice = ppFpDefaultChoice\(st\);/);
});

test('make, step 2: the progress row: download, password, reading (the mockup words, Cancel), ready, stopped; Save waits', () => {
  const { run } = load();
  const row = (prep) => run(`ppPrepHtml(${makeState(`, fingerprints: true, fpChoice: 'both', prep: ${JSON.stringify(prep)}`)})`);
  const reading = row({ phase: 'running', done: 212, total: 640 });
  assert.match(reading, /Getting fingerprints for the Best model/);
  assert.match(reading, /212 of 640 files/);
  assert.match(reading, /You can keep using Vault\. .*Files that have moved or gone are skipped, and those people get fingerprints for your model only\./);
  assert.match(reading, /role="progressbar"[^>]*aria-valuenow="33"/);
  assert.match(reading, /data-pp-prep-cancel>Cancel<\/button>/);
  const dl = row({ phase: 'download', received: 130350788, total: 260701576 });
  assert.match(dl, /Downloading the Best face model/);
  assert.match(dl, /130 of 261 MB/);
  assert.match(row({ phase: 'password' }), /Type your library password above, then press Get fingerprints\. Vault reads about 12 of your files again, only the first time\..*data-pp-prep-go>Get fingerprints/s);
  assert.match(row({ phase: 'ready', skipped: 0 }), /Fingerprints for the Best model are ready/);
  assert.match(row({ phase: 'ready', skipped: 3 }), /3 files had moved, gone or could not be read and were skipped\./);
  const stopped = row({ phase: 'stopped', message: '<b>Vault locked</b>' });
  assert.match(stopped, /&lt;b&gt;Vault locked&lt;\/b&gt;/, 'server words are escaped');
  assert.match(stopped, /data-pp-prep-go>Get fingerprints/);
  // Which choices need it.
  assert.strictEqual(run(`ppFpNeedsOther(${makeState(", fingerprints: true, fpChoice: 'both'")})`), true);
  assert.strictEqual(run(`ppFpNeedsOther(${makeState(", fingerprints: true, fpChoice: 'other'")})`), true);
  assert.strictEqual(run(`ppFpNeedsOther(${makeState(", fingerprints: true, fpChoice: 'mine'")})`), false);
  assert.strictEqual(run(`ppFpNeedsOther(${makeState(", fpChoice: 'both'")})`), false, 'fingerprints off');
  // Save is held until ready, and ppMakeSave refuses before it.
  const src = read('peoplepack.js');
  assert.match(src, /save\.disabled = ppFpNeedsOther\(st\) && !\(st\.prep && st\.prep\.phase === 'ready'\)/);
  assert.match(src, /The fingerprints are not ready yet\./);
});

test('make: prepare asks the library password once; its grant goes with the save instead', () => {
  const { run } = load();
  const body = plain(run(`ppExportBody(${makeState(", fingerprints: true, fpChoice: 'both', grant: 'g123'")}, { password: 'pw', libraryPassword: 'lib' })`));
  assert.deepStrictEqual(body.options.fingerprints, [STD, BEST]);
  assert.strictEqual(body.fingerprintGrant, 'g123');
  assert.ok(!('libraryPassword' in body), 'the password went again with a grant');
  const bestOnly = plain(run(`ppExportBody(${makeState(", fingerprints: true, fpChoice: 'other'")}, { password: 'pw' })`));
  assert.deepStrictEqual(bestOnly.options.fingerprints, [BEST]);
  assert.ok(!('fingerprintGrant' in plain(run(`ppExportBody(${makeState(", grant: 'g123'")}, { password: 'pw' })`))), 'a grant without fingerprints');
  assert.strictEqual(run(`ppPrepKey(${makeState(", fingerprints: true, fpChoice: 'both'")})`), JSON.stringify([[1, 2], [STD, BEST]]));
});

test('make, done: per face model, who got a fingerprint and who did not', () => {
  const { run } = load();
  const html = run(`ppSavedLines({ people: 3, studios: 0, fingerprints: 8, fingerprintPeople: 3, models: [
    { id: '${STD}', label: 'Standard', mine: true, people: 3, none: 0, unreadable: 0 },
    { id: '${BEST}', label: 'Best', mine: false, people: 2, none: 1, unreadable: 1 }] })`);
  assert.match(html, /<li>Standard face model: 3 people got a fingerprint\.<\/li>/);
  assert.match(html, /<li>Best face model: 2 people got a fingerprint, 1 did not \(too few of their files could be read again\)\.<\/li>/);
  const odd = run(`ppSavedLines({ people: 3, studios: 0, models: [{ id: '${BEST}', label: '<i>x</i>', people: 0, none: 3, unreadable: 1 }] })`);
  assert.match(odd, /Standard face model: nobody got a fingerprint, 3 did not \(1 of them: too few of their files could be read again\)\./);
});

test('make, step 1: no fingerprints from a library that cannot make them, with the reason', () => {
  const { run, ctx } = load();
  const st = makeState(', fingerprints: true, fp: { available: false, model: null, minFiles: 3 }');
  ctx.facesStatus = { enabled: false };
  let html = run(`ppFpChooseHtml(${st})`);
  assert.match(html, /data-pp-fp-tick disabled aria-describedby="ppFpHelp ppFpOff">/);
  assert.match(html, /Face search is off/);
  ctx.facesStatus = { enabled: true, modelsReady: true };
  html = run(`ppFpChooseHtml(${st})`);
  assert.match(html, /older face model, which cannot make fingerprints\. To share them, switch model in Settings, Face search\./);
  // A tick that cannot apply sends nothing.
  assert.strictEqual(plain(run(`ppExportBody(${st}, { password: 'x' })`)).options.fingerprints, 'none');
});

test('make, step 1: with the tick on, people in too few files say name only', () => {
  const { run } = load();
  const off = run(`ppMakeRowsHtml(${makeState()})`);
  assert.ok(!/name only/.test(off));
  const on = run(`ppMakeRowsHtml(${makeState(', fingerprints: true')})`);
  assert.match(on, /No studio, in 2 files\. Too few for a fingerprint: name only/);
  assert.match(on, /2 other names, 3 studios, in 41 files<\/small>/, 'someone with a fingerprint keeps the plain line');
});

test('make: the export body says which fingerprints, and the library password only goes with them', () => {
  const { run } = load();
  const off = plain(run(`ppExportBody(${makeState()}, { password: 'pw', libraryPassword: 'lib' })`));
  assert.deepStrictEqual(off.options, { details: true, studios: false, label: '', fingerprints: 'none', pictures: false });
  assert.ok(!('libraryPassword' in off));
  const on = plain(run(`ppExportBody(${makeState(', fingerprints: true')}, { password: 'pw', libraryPassword: 'lib' })`));
  assert.deepStrictEqual(on.options.fingerprints, [STD]);
  assert.strictEqual(on.libraryPassword, 'lib');
  assert.ok(!('libraryPassword' in plain(run(`ppExportBody(${makeState(', fingerprints: true')}, { password: 'pw', libraryPassword: '' })`))));
  // The choice goes as the face models it means.
  assert.deepStrictEqual(plain(run(`ppExportBody(${makeState(", fingerprints: true, fpChoice: 'both'")}, { password: 'pw' })`)).options.fingerprints, [STD, BEST]);
});

test('make, step 2: the notice in the approved words, the tick, the summary and the library password field', () => {
  const { run } = load();
  const html = run(`ppFpLockHtml(${makeState(', fingerprints: true')})`);
  assert.match(html, /<h4 id="ppFpNoteH">This pack holds face fingerprints<\/h4>/);
  assert.match(html, /A face fingerprint is a list of numbers that lets a computer recognise a person's face\. It is not a photo, but anyone who has this file and its password can use it to find these people in other photos and videos, and with effort to make a picture that looks like them\./);
  assert.match(html, /Only include people who appear publicly, and only give the pack to someone you trust\. Vault never sends it anywhere: you pass the file along yourself\./);
  assert.match(html, /<input type="checkbox" id="ppFpOk" data-pp-fp-ok aria-describedby="ppFpOkErr"><span>I understand, and the people in this pack are fine to share\.<\/span>/);
  assert.ok(!/ppLibPass/.test(html), 'no library password field unless Vault asks for one');
  const lib = run(`ppFpLockHtml(${makeState(`, fingerprints: true, fp: { available: true, model: '${STD}', minFiles: 3, needsLibraryPassword: true }`)})`);
  assert.match(lib, /<label class="vault-label" for="ppLibPass">Your library password<\/label>/);
  assert.match(lib, /<input type="password" id="ppLibPass"/);
  assert.match(lib, /Asked again because face fingerprints are sensitive\./);
  assert.match(run(`ppMakeSummary(${makeState(', fingerprints: true')})`),
    /Face fingerprints for 1 of them, for the Standard face model\. 1 person is in too few files and goes in by name only\./);
  assert.ok(!/fingerprint/i.test(run(`ppMakeSummary(${makeState()})`)));
  assert.match(run('ppSavedLines({ people: 2, studios: 0, fingerprints: 4, fingerprintPeople: 1 })'), /<b>4<\/b> face fingerprints for 1 person/);
});

test('make: library password answers go under that field, the rest where they were', () => {
  const { run } = load();
  const place = (code, status) => run(`ppExportErrorPlace(ppError('x', ${JSON.stringify(code)}, ${status}))`);
  assert.strictEqual(place('NEED_LIBRARY_PASSWORD', 401), 'libpass');
  assert.strictEqual(place('WRONG_LIBRARY_PASSWORD', 403), 'libpass');
  assert.strictEqual(place(null, 429), 'libpass', 'too many tries');
  assert.strictEqual(place('PACK_PASSWORD_TOO_SHORT', 400), 'pass');
  assert.strictEqual(place('BAD_LABEL', 400), 'label');
  assert.strictEqual(place('NOT_YET', 400), 'foot');
  // Another save holds the prepare's grant: the server's words at the foot, the grant kept.
  assert.strictEqual(place('GRANT_BUSY', 409), 'foot');
  // The page empties the field before the request goes and never keeps the value.
  const src = read('peoplepack.js');
  assert.match(src, /let libraryPassword = libEl \? libEl\.value : '';\s*if \(libEl\) libEl\.value = '';/);
  assert.match(src, /libraryPassword = '';\s*st\.busy = false;/);
});

/** A preview with faces compared, as lib/peoplepack/import.js preview() answers it. */
function fpPreview() {
  const pv = previewFixture();
  const fp = (models) => ({ models, forMyModel: models.includes(STD) });
  pv.counts = { fingerprints: { inPack: 6, forMyModel: 3, people: 3, peopleForMyModel: 3 }, faceMatches: 2, looksLikeUnnamed: 23 };
  pv.faces = { searchOn: true, model: STD, compared: true, note: null, partial: false };
  pv.people[0] = { ...pv.people[0], fingerprint: fp([STD, BEST]), faceMatch: null, looksLike: { count: 2, ids: [5, 6] }, reason: null };
  pv.people[1] = { ...pv.people[1], fingerprint: fp([STD, BEST]), faceMatch: null, looksLike: { count: 0, ids: [] }, reason: null };
  pv.people.push(
    { index: 4, name: 'Aria Vale', aliases: [], urls: [], description: null, born: null, yearStart: null, yearEnd: null,
      status: 'look', choice: { action: 'link', id: 20 }, canAddNew: true, reason: 'same-face', fingerprint: fp([STD, BEST]),
      faceMatch: { id: 20, name: HOSTILE, score: 0.71 }, looksLike: { count: 0, ids: [] },
      candidates: [{ id: 20, name: HOSTILE, why: 'face', faceScore: 0.71, adds: {}, hidden: false, files: 9 }] },
    { index: 5, name: 'Mia Two', aliases: [], urls: [], description: null, born: null, yearStart: null, yearEnd: null,
      status: 'look', choice: { action: 'skip' }, canAddNew: false, reason: 'faces-disagree', fingerprint: fp([STD]),
      faceMatch: null, looksLike: { count: 0, ids: [] },
      candidates: [{ id: 21, name: 'Mia Two', why: 'name', faceScore: 0.12, adds: {}, hidden: false, files: 4 }] },
    { index: 6, name: 'Lena Kay', aliases: [], urls: [], description: null, born: null, yearStart: null, yearEnd: null,
      status: 'look', choice: { action: 'link', id: 22 }, canAddNew: false, reason: 'face-elsewhere', fingerprint: fp([STD]),
      faceMatch: { id: 23, name: 'Lena K. Moore', score: 0.6 }, looksLike: { count: 0, ids: [] },
      candidates: [{ id: 22, name: 'Lena Kay', why: 'name', faceScore: 0.2, adds: {}, hidden: false, files: 1 },
                   { id: 23, name: 'Lena K. Moore', why: 'face', faceScore: 0.6, adds: {}, hidden: false, files: 7 }] });
  return pv;
}

const lookOf = (run) => run('ppLookHtml({ preview: __pv, values: { people: new Map(), studios: new Map() }, shown: {}, members: ppMemberCounts(__pv), keepFp: true })');

test('open, look: what the fingerprints are for, the look-alike tile, plain reasons, the keep tick; all escaped', () => {
  const { run, ctx } = load();
  ctx.__pv = fpPreview();
  const html = lookOf(run);
  assert.ok(!html.includes('<img src=x'), 'a face match name is escaped');
  assert.match(html, /The pack has face fingerprints for 3 people, for the Standard and Best face models\. Your Vault uses Standard, so those are the ones it will use\./);
  assert.match(html, /<b>23<\/b><span>of your unnamed people look like someone here<\/span>/);
  assert.ok(html.includes(esc(`Same face as your person "${HOSTILE}"`)));
  assert.match(html, /You have a &quot;Mia Two&quot; too, but the faces do not match/);
  assert.match(html, /You have a &quot;Lena Kay&quot; too, but this face looks like your person &quot;Lena K\. Moore&quot;/);
  assert.match(html, /1 other name, 1 studio, 1 link, 2009 to 2017, fingerprints\. Looks like 2 of your unnamed people/);
  assert.match(html, /Same name, and the face matches where both have one\./);
  assert.match(html, /and their face fingerprints\./);
  // Owner, 2026-12-05: "Name sure matches" reverses questions only (this line said "Vault never names a face from a pack by itself.").
  assert.match(html, /<input type="checkbox" data-pp-keepfp checked><span>Keep the face fingerprints from this pack<small>Matches show up in Faces as Same person\? questions, unless you let Vault name the sure ones below\.<\/small>/);
  assert.ok(!/strong matches/i.test(read('peoplepack.js')), 'questions only: no "name strong matches"');
  // Faces disagree on an exact same name: only link or skip, skip by default.
  const opts = plain(run('ppChoiceOptions(__pv.people.find(r => r.index === 5), "people")'));
  assert.deepStrictEqual(opts.map(o => o.value), ['link:21', 'skip']);
  assert.deepStrictEqual(plain(run('ppBuildChoices(__pv, {})')).people[5], { action: 'skip' });
  assert.deepStrictEqual(plain(run('ppBuildChoices(__pv, {})')).people[4], { action: 'link', id: 20 });
});

test('open, look: when faces were not compared the server note shows; partly compared says so; no tile at 0', () => {
  const { run, ctx } = load();
  const pv = fpPreview();
  pv.faces = { searchOn: false, model: null, compared: false, note: 'Face search is off, so faces were not compared.', partial: false };
  pv.counts.looksLikeUnnamed = 0;
  ctx.__pv = pv;
  let html = lookOf(run);
  assert.match(html, /The pack has face fingerprints for 3 people, for the Standard and Best face models\. Face search is off, so faces were not compared\./);
  assert.ok(!/look like someone here/.test(html));
  assert.ok(!/Partly compared/.test(html));
  pv.faces = { searchOn: true, model: STD, compared: true, note: null, partial: true };
  html = lookOf(run);
  assert.match(html, /Partly compared: Vault stopped comparing faces at its time limit\./);
  // A note is drawn as text.
  pv.faces = { searchOn: true, model: STD, compared: false, note: HOSTILE, partial: false };
  html = lookOf(run);
  assert.ok(!html.includes('<img src=x'));
  assert.ok(html.includes(esc(HOSTILE)));
});

test('open, add: keep the fingerprints is sent, on unless unticked', () => {
  const { run, ctx } = load();
  ctx.__pv = fpPreview();
  const keep = (extra) => run(`ppApplyChoices({ preview: __pv, values: { people: new Map(), studios: new Map() }${extra} }).keepFingerprints`);
  assert.strictEqual(keep(', keepFp: true'), true);
  assert.strictEqual(keep(''), true);
  assert.strictEqual(keep(', keepFp: false'), false);
});

test('open, added: fingerprints kept apart and waiting; Answer in Faces only once a check finished and made questions', () => {
  const { run, ctx } = load();
  const lines = run('ppAppliedLines({ people: { added: 2 }, studios: {}, fingerprints: 201, fingerprintPeople: 40, fingerprintsWaiting: 201 })');
  assert.match(lines, /<b>201<\/b> face fingerprints, kept apart from the faces Vault found in your own files/);
  // Adding checks nothing, so the list never claims a check or a set-aside count.
  assert.ok(!/set aside|checking|still/i.test(lines), lines);
  const can = (c) => run(`ppCanAnswerInFaces(${JSON.stringify(c)})`);
  const done = { running: false, waiting: 0, questions: 3, last: { finished: true, setAside: { people: 0, fingerprints: 0 } } };
  assert.strictEqual(can(done), false, 'face search off (no facesReady)');
  ctx.facesReady = () => true;
  assert.strictEqual(can(done), true);
  assert.strictEqual(can(null), false, 'no check yet');
  assert.strictEqual(can({ ...done, last: null, waiting: 5 }), false, 'fingerprints only waiting');
  assert.strictEqual(can({ ...done, running: true }), false, 'a check still running');
  assert.strictEqual(can({ ...done, questions: 0 }), false, 'a check that made no questions');
  assert.strictEqual(can({ ...done, last: { finished: false, stopped: 'canceled' } }), false, 'a stopped check');
  ctx.vaultTabHidden = (id) => id === 'faces';
  assert.strictEqual(can(done), false, 'the Faces tab is hidden');
  const html = run('ppOpenHtml()');
  assert.match(html, /<button type="button" class="vault-btn vault-btn-primary" data-pp-answer hidden>Answer in Faces<\/button>/);
  assert.match(html, /<div class="share-box pp-fpc" data-pp-fpc-host="done" hidden><\/div>/);
  assert.match(html, /You can check them later in Settings, Private sharing, under People packs, or from Faces\./);
  const src = read('peoplepack.js');
  assert.match(src, /async function ppAnswerInFaces\(st\) \{\s*if \(typeof vaultTabBlocked === 'function' && vaultTabBlocked\('faces'\)\) return;/);
  assert.match(src, /facesPairsReviewOpen\(null\)/, 'opens the Same person? review the way Review all does');
});

test('check fingerprints: the line, the buttons and the progress in every state, plain words, escaped', () => {
  const { run, ctx } = load();
  const html = (s, o = {}) => { ctx.__s = s; ctx.__o = o; return run('ppFpcHtml(__s, __o)'); };
  const btns = (h) => [...h.matchAll(/data-pp-fpc="(\w+)"[^>]*>([^<]*)</g)].map(m => [m[1], m[2]]);
  // Waiting, in the Added step: the calm line, Check fingerprints now and Later.
  let h = html({ waiting: 12, running: false }, { kind: 'done' });
  assert.match(h, /12 face fingerprints are waiting\. Vault has not looked through your faces yet\./);
  assert.deepStrictEqual(btns(h), [['start', 'Check fingerprints now'], ['later', 'Later']]);
  assert.match(h, /class="vault-btn vault-btn-primary" data-pp-fpc="start"/);
  assert.ok(!/role="progressbar"/.test(h));
  assert.match(html({ waiting: 1, running: false }, { kind: 'done' }), /1 face fingerprint is waiting\./);
  // Later: the line stays, the buttons go.
  assert.deepStrictEqual(btns(html({ waiting: 12, running: false }, { kind: 'done', later: true })), []);
  // Running: progress, Pause.
  h = html({ waiting: 12, running: true, paused: null, done: 3, total: 4 }, { kind: 'done' });
  assert.match(h, /Checking the face fingerprints against the faces in your library\. 3 of 4 people done\./);
  assert.match(h, /role="progressbar"[^>]*aria-valuenow="75"><i style="width:75%">/);
  assert.deepStrictEqual(btns(h), [['pause', 'Pause']]);
  // Paused by the user: one plain sentence, Carry on.
  h = html({ waiting: 12, running: true, paused: 'you', message: 'Paused. Nothing is checked until you carry on.', done: 1, total: 4 });
  assert.match(h, /Paused\. Nothing is checked until you carry on\./);
  assert.deepStrictEqual(btns(h), [['start', 'Carry on']]);
  // Paused for the Stage: the server's sentence, and Pause is still there.
  h = html({ waiting: 12, running: true, paused: 'stage', message: 'Paused while the Stage is playing. It carries on by itself when the Stage stops.', done: 1, total: 4 });
  assert.match(h, /Paused while the Stage is playing\. It carries on by itself when the Stage stops\./);
  assert.deepStrictEqual(btns(h), [['pause', 'Pause']]);
  // Refused: the server's sentence, escaped.
  h = html({ waiting: 12, running: false }, { kind: 'modal', err: 'Face search is off <b>x</b>.' });
  assert.match(h, /Face search is off &lt;b&gt;x&lt;\/b&gt;\./);
  assert.deepStrictEqual(btns(h), [['start', 'Check fingerprints']]);
  // Finished: what was set aside.
  h = html({ waiting: 0, running: false, last: { finished: true, setAside: { people: 2, fingerprints: 8 } } });
  assert.match(h, /Checked\. 2 people's fingerprints were set aside because they looked like too many different people\. They are not used\./);
  assert.deepStrictEqual(btns(h), []);
  assert.match(html({ waiting: 0, running: false, last: { finished: true, setAside: { people: 0 } } }), /Checked\. None were set aside\./);
  // The Settings card: its row only while something waits, runs or ran; settings buttons; the set-aside count.
  run('_ppFpc = null; _ppFp = { total: 0, people: 0, packs: [], waiting: 0, setAside: { people: 0, fingerprints: 0 } }');
  assert.strictEqual(run('ppFpcRowHtml()'), '');
  run("_ppFpc = { waiting: 7, running: false, last: null }; _ppFp = { total: 9, people: 3, packs: [], waiting: 7, setAside: { people: 1, fingerprints: 2 } }");
  h = run('ppFpcRowHtml()');
  assert.match(h, /Face fingerprints waiting: 7/);
  assert.match(h, /<button type="button" class="settings-btn" data-pp-fpc="start">Check fingerprints<\/button>/);
  assert.match(h, /Set aside: 1 person's fingerprints, because they looked like too many different people\./);
  assert.match(run('peoplepackSettingsHtml()'), /data-pp-fpc-host="card"/);
  // Plain words everywhere the control speaks: no long dashes, no look names.
  const src = read('peoplepack.js');
  const part = src.slice(src.indexOf('/* ── Check fingerprints'), src.indexOf('/* ── Entry points'));
  assert.ok(part.length > 1000);
  assert.ok(!/[\u2014\u2013]/.test(part), 'a long dash');
  assert.ok(!/\b(Classic|Modern)\b/.test(part));
});

test('settings: fingerprint counts on packs, and Remove all imported fingerprints only when there are some', () => {
  const { run } = load();
  run(`_ppPacks = [{ id: 3, label: 'Sam', addedAt: '2026-11-14T10:00:00Z', counts: { people: { added: 2, linked: 0 }, studios: {} }, fingerprints: 402 }]`);
  run('_ppFp = { total: 0, people: 0, packs: [] }');
  let html = run('peoplepackSettingsHtml()');
  assert.match(html, /2 people\. 402 face fingerprints\./);
  assert.ok(!/fpremove/.test(html));
  run('_ppFp = { total: 402, people: 180, packs: [] }');
  html = run('peoplepackSettingsHtml()');
  assert.match(html, /<button type="button" class="settings-btn settings-btn-quiet" data-pp-act="fpremove">Remove all imported fingerprints<\/button>/);
  assert.match(html, /402 fingerprints for 180 people, kept apart from the faces Vault found in your own files\./);
  assert.match(read('peoplepack.js'), /Names, other names and studios from packs stay, and so do questions you already answered in Faces\./);
  assert.strictEqual(run('ppTakeOutWords({ people: { removed: 2 }, studios: { removed: 1 }, fingerprints: 8 })'),
    'Pack taken out: 2 people, 1 studio and 8 face fingerprints removed.');
});

test('faces: someone known only from a pack reads "From a people pack" in pairs and on their page', async () => {
  const { run, ctx } = load();
  ctx.fetch = async () => ({ ok: true, status: 200, json: async () => ({ total: 4, people: 1, packs: [], personIds: [42] }) });
  assert.strictEqual(run('peoplepackFromPack(42)'), false, 'unknown until the summary came');
  await run('peoplepackLoadPackPeople()');
  assert.strictEqual(run('peoplepackFromPack(42)'), true);
  assert.strictEqual(run('peoplepackFromPack(7)'), false);
  const faces = read('faces-tab.js');
  assert.match(faces, /function ftFromPack\(p\) \{\s*return !!\(p && p\.name && !p\.files && typeof peoplepackFromPack === 'function' && peoplepackFromPack\(p\.id\)\);/);
  assert.ok(faces.includes("<div class=\"ft-pname\">${ftEsc(name)}</div>${ftFromPack(p) ? FT_FROM_PACK_HTML : ''}"), 'pair cards (strip and the Same person? panel)');
  assert.match(faces, new RegExp(`${reEsc("${ftFromPack(p) ? FT_FROM_PACK_HTML : ''}")}\\s*<div class="ft-sub">`), 'the older pair dialog');
  assert.match(faces, /ft-stats-short[\s\S]{0,400}ftFromPack\(p\) \? FT_FROM_PACK_HTML/, 'the person page');
  assert.match(faces, /ftWantPackPeople\(\(FT\.review\.pairs \|\| \[\]\)\.flatMap/);
  assert.match(fs.readFileSync(path.join(ROOT, 'css', 'peoplepack.css'), 'utf8'), /\.pp-from-pack \{/);
});

/* ── Name sure matches (lib/faces/pack-auto.js, owner 2026-12-05) ──────── */

test('Name sure matches: the look tick is on by default, greyed with a reason when it cannot work, and goes in the choices', () => {
  const { run, ctx } = load();
  ctx.__pv = fpPreview();
  const html = lookOf(run);
  assert.match(html, /<input type="checkbox" data-pp-namesure checked aria-describedby="ppNsLine"><span>Name sure matches for me<small id="ppNsLine">A face is named by itself only when the match is as strong as Vault needs for your own faces\. Weaker matches are still asked\. You can undo these later in Settings, Private sharing\.<\/small>/);
  assert.strictEqual(plain(run('ppApplyChoices({ preview: __pv, values: { people: new Map(), studios: new Map() }, keepFp: true })')).nameSureMatches, true);
  assert.strictEqual(plain(run('ppApplyChoices({ preview: __pv, values: { people: new Map(), studios: new Map() }, keepFp: true, nameSure: false })')).nameSureMatches, false);
  // Fingerprints not kept: greyed, and not asked for.
  const off = run('ppNameSureTickHtml({ preview: __pv, keepFp: false })');
  assert.match(off, /data-pp-namesure disabled/);
  assert.match(off, /Keep the face fingerprints to use this\./);
  assert.strictEqual(plain(run('ppApplyChoices({ preview: __pv, values: { people: new Map(), studios: new Map() }, keepFp: false })')).nameSureMatches, false);
  // No fingerprints for this Vault's face model: greyed with the reason.
  ctx.__pv.counts.fingerprints.forMyModel = 0;
  assert.ok(ctx.__pv.faces.model, 'set-up: the model is known');
  const none = run('ppNameSureTickHtml({ preview: __pv, keepFp: true })');
  assert.match(none, /data-pp-namesure disabled/);
  assert.match(none, /This pack has no face fingerprints for the face model your Vault uses, so it cannot name anyone\./);
  assert.strictEqual(plain(run('ppApplyChoices({ preview: __pv, values: { people: new Map(), studios: new Map() }, keepFp: true })')).nameSureMatches, false);
  // Face search off (no model known yet): the choice stays on and is stored, for after the check.
  ctx.__pv.faces = { searchOn: false, model: null, compared: false, note: 'Face search is off, so faces were not compared.', partial: false };
  assert.match(run('ppNameSureTickHtml({ preview: __pv, keepFp: true })'), /data-pp-namesure checked aria-describedby="ppNsLine">/);
  assert.strictEqual(plain(run('ppApplyChoices({ preview: __pv, values: { people: new Map(), studios: new Map() }, keepFp: true })')).nameSureMatches, true);
});

test('Name sure matches: the check result says what it named and what waits as questions', () => {
  const { run } = load();
  const line = (last, questions) => run(`ppFpcDoneLine(${JSON.stringify(last)}, ${questions})`);
  assert.strictEqual(line({ finished: true, setAside: { people: 0 }, named: { faces: 12, people: 3 } }, 4),
    'Checked. None were set aside. Named 12 faces in 3 people. 4 more are waiting as questions.');
  assert.strictEqual(line({ finished: true, setAside: { people: 0 }, named: { faces: 1, people: 1 } }, 1),
    'Checked. None were set aside. Named 1 face in 1 person. 1 more is waiting as a question.');
  assert.strictEqual(line({ finished: true, setAside: { people: 0 }, named: { faces: 0, people: 0 } }, 2),
    'Checked. None were set aside. Matches show up in Faces as Same person? questions.');
  assert.match(line({ finished: true, setAside: { people: 2 }, named: { faces: 5, people: 1, capped: 3, sameFile: 1 } }, 0),
    /set aside because they looked like too many different people\. They are not used\. Named 5 faces in 1 person\. Some people matched more of your unnamed people than Vault names in one go, so the rest wait as questions\. Some matches wait as questions because two faces in one file would have gone to the same person\.$/);
  // Unnamed people that matched one pack person but not each other: none named, and said so.
  assert.strictEqual(line({ finished: true, setAside: { people: 0 }, named: { faces: 0, people: 0, different: 20 } }, 20),
    'Checked. None were set aside. 20 unnamed people looked like different people and are waiting as questions.');
  assert.match(line({ finished: true, setAside: { people: 0 }, named: { faces: 2, people: 1, different: 1 } }, 1),
    /Named 2 faces in 1 person\. 1 more is waiting as a question\. 1 unnamed person looked like a different person and is waiting as a question\.$/);
  // After adding a pack: nothing is named or checked until Check fingerprints runs.
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'player-lib', 'peoplepack.js'), 'utf8');
  assert.ok(!/'(Sure matches are named by themselves|Matches wait for you)/.test(src), 'the after-add line promises work that waits for the check');
  assert.match(src, /After you run Check fingerprints, sure matches are named by themselves/);
  // Through the control's own line, with the status's question count.
  assert.match(run('ppFpcLine({ waiting: 0, running: false, questions: 2, last: { finished: true, setAside: { people: 0 }, named: { faces: 3, people: 1 } } })'),
    /Named 3 faces in 1 person\. 2 more are waiting as questions\./);
});

test('Name sure matches: the pack row has the switch, the count and Undo these names; a hostile label is escaped', () => {
  const { run } = load();
  run(`_ppPacks = [
    { id: 7, label: ${JSON.stringify(HOSTILE)}, addedAt: '2026-12-05T10:00:00Z', fingerprints: 4, nameSure: true, named: { faces: 12, people: 3 }, counts: { people: { added: 3 } } },
    { id: 6, label: 'Quiet', addedAt: '2026-12-04T10:00:00Z', fingerprints: 2, nameSure: false, named: { faces: 0, people: 0 }, counts: { people: { added: 2 } } },
    { id: 5, label: 'Names only', addedAt: '2026-12-03T10:00:00Z', fingerprints: 0, counts: { people: { added: 2 } } },
  ]`);
  const html = run('peoplepackSettingsHtml()');
  assert.ok(!html.includes('<img src=x'), 'no raw markup from a label');
  assert.match(html, /<input type="checkbox" data-pp-nssw="7" checked aria-label="Name sure matches from &lt;img src=x onerror=alert\(1\)&gt;&quot;Bad&quot;&amp;">/);
  assert.match(html, /Named by this pack: 12 faces in 3 people<\/span><button type="button" class="share-link-btn" data-pp-undonames="7"/);
  assert.match(html, />Undo these names<\/button>/);
  assert.match(html, /<input type="checkbox" data-pp-nssw="6" aria-label="Name sure matches from Quiet">/);
  assert.ok(!html.includes('data-pp-undonames="6"'), 'nothing named: no Undo');
  assert.ok(!html.includes('data-pp-nssw="5"'), 'a pack with no fingerprints has no switch');
});

test('Name sure matches: the new words are plain (no em or en dashes, never Classic or Modern), and the person page line', () => {
  const src = read('peoplepack.js');
  const block = src.slice(src.indexOf('NAME SURE MATCHES'), src.indexOf('/** What "You already have" would gain'));
  const words = [block, src.slice(src.indexOf('function ppNamedLine'), src.indexOf('/** Wire the card')),
    src.slice(src.indexOf('function ppFpcDoneLine'), src.indexOf('/** The one line the control shows'))].join('\n');
  for (const d of [String.fromCodePoint(0x2014), String.fromCodePoint(0x2013)]) assert.ok(!words.includes(d), 'a dash in the new words');
  assert.ok(!/\b(Classic|Modern)\b/.test(words));
  const ft = fs.readFileSync(path.join(LIB, 'faces-tab.js'), 'utf8');
  const fn = ft.slice(ft.indexOf('function ftPackNamedHtml'), ft.indexOf('/** Open Settings, Private sharing'));
  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext(`${fn}; this.f = ftPackNamedHtml;`, ctx);
  assert.strictEqual(ctx.f({ packNamed: 0 }), '');
  assert.strictEqual(ctx.f({ packNamed: '3<b>' }), '', 'only a number is drawn');
  assert.strictEqual(ctx.f({ packNamed: 1 }), '<div class="pp-named-line">1 face here was named by a people pack. <button type="button" class="ft-link" data-ft-packnamed>People packs in Settings</button></div>');
  assert.match(ctx.f({ packNamed: 4 }), /^<div class="pp-named-line">4 faces here were named by a people pack\./);
  // The page CSS uses existing variables only, and no accent-coloured text.
  const css = fs.readFileSync(path.join(ROOT, 'css', 'peoplepack.css'), 'utf8');
  const ns = css.slice(css.indexOf('/* Name sure matches'), css.indexOf('@media (max-width: 560px)'));
  assert.ok(!/(^|[^-])color:\s*var\(--accent\)/.test(ns));
});
