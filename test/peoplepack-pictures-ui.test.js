/**
 * People packs, face pictures on the page (player-lib/peoplepack.js), run
 * in a VM with no DOM: the Make a pack tick (off by default, the warning and
 * the size), the summary and saved lines, the export body; the look step's
 * picture beside a name (fixed size, empty alt, only a server-shaped URL,
 * never pack text), the keep tick (on by default) and its choice; the added
 * lines and the Settings card; and the Names waiting row in Faces.
 */

require('./helpers/no-real-lm');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const LIB = path.join(__dirname, '..', 'player-lib');
const read = (f) => fs.readFileSync(path.join(LIB, f), 'utf8');
const noop = () => {};
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const plain = (v) => JSON.parse(JSON.stringify(v));

function load() {
  const ctx = {
    Math, JSON, Array, Object, String, Number, Boolean, Map, Set, RegExp, Date, Promise, Error, Symbol, URL,
    console, setTimeout: () => 0, clearTimeout: noop, requestAnimationFrame: noop,
    localStorage: { getItem: () => null, setItem: noop, removeItem: noop },
    escapeHtml: esc, showToast: noop,
    fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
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
  return { ctx, run: (src) => vm.runInContext(src, ctx) };
}

const HOSTILE = '<img src=x onerror=alert(1)>"Bad"&';
const TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWxYz012345';
const state = (extra = '') => `({
  people: [{ id: 1, name: 'Aria Vale', aliases: 0, studios: 0, files: 4, fingerprint: false, picture: true },
           { id: 2, name: 'Dana Frost', aliases: 0, studios: 0, files: 2, fingerprint: false, picture: true },
           { id: 3, name: 'Names Only', aliases: 0, studios: 0, files: 0, fingerprint: false, picture: false }],
  chosen: new Set([1, 2, 3]), q: '', filter: 'all', shown: 100, details: true, allStudios: false,
  fp: { available: false, model: null, minFiles: 3, needsLibraryPassword: false, models: [] },
  fingerprints: false, fpChoice: 'mine', pictures: false ${extra} })`;

test('make: the pictures tick is off by default, with the warning and the size per 1,000 people', () => {
  const { run } = load();
  const html = run(`ppMakeHtml(${state()})`);
  assert.match(html, /<input type="checkbox" data-pp-pictures aria-describedby="ppPicHelp ppPicSize"><span>A small face picture of each person<small id="ppPicHelp">Taken from one of your files, so someone who has the same file could recognise it\. Makes the pack bigger: about 28 MB for every 1,000 people\.<\/small>/);
  assert.match(html, /<p class="share-mut share-small pp-pic-size" id="ppPicSize" data-pp-pic-size aria-live="polite" hidden><\/p>/);
  assert.match(run(`ppMakeHtml(${state(', pictures: true')})`), /data-pp-pictures checked/);
  const st = read('peoplepack.js');
  assert.match(st, /\/\/ Face pictures: off until ticked \(owner, 2026-12-05\)\.\s*pictures: false \}/, 'the window starts with it off');
});

test('make: the added size for the current choice, the summary, the export body and the saved lines', () => {
  const { run } = load();
  assert.strictEqual(run(`ppPicSizeLine(${state()})`), '');
  assert.strictEqual(run(`ppPicSizeLine(${state(', pictures: true')})`), 'Adds about 55 KB for 2 pictures.');
  assert.strictEqual(run(`ppPicSizeLine(${state(', pictures: true, chosen: new Set([3])')})`), 'None of the chosen people have a face picture yet, so the pack gets none.');
  assert.strictEqual(run('ppPicSizeText(1000)'), 'about 27.7 MB');
  assert.match(run(`ppMakeSummary(${state(', pictures: true')})`), /A small face picture for 2 of them, which adds about 55 KB\.$/);
  assert.ok(!/picture/.test(run(`ppMakeSummary(${state()})`)));
  assert.strictEqual(plain(run(`ppExportBody(${state()}, { password: 'x' })`)).options.pictures, false);
  assert.strictEqual(plain(run(`ppExportBody(${state(', pictures: true')}, { password: 'x' })`)).options.pictures, true);
  assert.match(run('ppSavedLines({ people: 3, studios: 0, pictures: 2 })'), /<li><b>2<\/b> face pictures<\/li>/);
  assert.ok(!/picture/.test(run('ppSavedLines({ people: 3, studios: 0, pictures: 0 })')));
});

/** A preview with picture flags as the open route answers it. */
function preview() {
  const row = (index, name, status, extra = {}) => ({ index, name, aliases: [], urls: [], description: null, born: null, yearStart: null, yearEnd: null,
    status, choice: status === 'new' ? { action: 'new' } : { action: 'link', id: 9 }, candidates: status === 'new' ? [] : [{ id: 9, name: 'Mine', why: 'their-alias', adds: { aliases: [], urls: [], fields: {} } }],
    canAddNew: true, picture: false, pictureUrl: null, ...extra });
  return {
    label: 'L',
    counts: { pictures: { inPack: 3 } },
    people: [
      row(0, HOSTILE, 'new', { picture: true, pictureUrl: `/api/peoplepacks/import/picture/${TOKEN}/0` }),
      row(1, 'Look Lou', 'look', { picture: true, pictureUrl: `/api/peoplepacks/import/picture/${TOKEN}/1` }),
      row(2, 'No Pic', 'new'),
      // A URL that is not the server's shape is never drawn.
      row(3, 'Odd Url', 'new', { picture: true, pictureUrl: 'javascript:alert(1)' }),
      row(4, 'Odd Url Two', 'new', { picture: true, pictureUrl: `/api/peoplepacks/import/picture/${TOKEN}/4" onerror="x` }),
    ],
    studios: [],
    memberships: [],
  };
}
const lookOf = (run, extra = '') => run(`ppLookHtml({ preview: __pv, values: { people: new Map(), studios: new Map() }, shown: {}, members: ppMemberCounts(__pv), keepFp: true${extra} })`);

test('look: a fixed-size picture with empty alt beside the name; only server-shaped URLs; names stay escaped', () => {
  const { run, ctx } = load();
  ctx.__pv = preview();
  const html = lookOf(run);
  assert.ok(html.includes(`<img class="pp-pic" src="/api/peoplepacks/import/picture/${TOKEN}/0" alt="" width="40" height="40" loading="lazy" decoding="async">`), 'new person');
  assert.ok(html.includes(`<img class="pp-pic" src="/api/peoplepacks/import/picture/${TOKEN}/1" alt=""`), 'need a look row');
  assert.ok(html.includes(esc(HOSTILE)) && !html.includes('<img src=x'), 'the name beside it is escaped');
  assert.ok(!/javascript:/.test(html) && !/onerror="x/.test(html), 'a URL of another shape is never drawn');
  assert.strictEqual((html.match(/class="pp-pic"/g) || []).length, 2);
  assert.ok((html.match(/class="pp-av/g) || []).length >= 3, 'the others keep the initials badge');
  assert.strictEqual(run('ppPicHtml("/api/faces/names/12/picture?v=3")'), '<img class="pp-pic" src="/api/faces/names/12/picture?v=3" alt="" width="40" height="40" loading="lazy" decoding="async">');
  for (const bad of ['//evil.example/x.jpg', '/api/faces/crop/1', `/api/peoplepacks/import/picture/${TOKEN}/0?x=1`, 'data:image/jpeg;base64,AA', null, 12]) {
    assert.strictEqual(run(`ppPicHtml(${JSON.stringify(bad)})`), '', String(bad));
  }
});

test('look: keep the face pictures, on by default, with its line; sent with Add to my library', () => {
  const { run, ctx } = load();
  ctx.__pv = preview();
  assert.match(lookOf(run), /<input type="checkbox" data-pp-keeppic checked><span>Keep the face pictures from this pack<small>Used only for people who have no face of their own yet\.<\/small>/);
  assert.match(lookOf(run, ', keepPic: false'), /data-pp-keeppic><span>/);
  ctx.__pv.counts.pictures.inPack = 0;
  assert.ok(!/data-pp-keeppic/.test(lookOf(run)), 'no tick when the pack has no pictures');
  const keep = (extra) => run(`ppApplyChoices({ preview: __pv, values: { people: new Map(), studios: new Map() }${extra} }).keepPictures`);
  assert.strictEqual(keep(''), true);
  assert.strictEqual(keep(', keepPic: true'), true);
  assert.strictEqual(keep(', keepPic: false'), false);
});

test('added and Settings: the counts mention pictures', () => {
  const { run } = load();
  assert.match(run('ppAppliedLines({ people: { added: 2 }, studios: {}, pictures: 2 })'), /<li><b>2<\/b> face pictures, for people who have no face of their own yet<\/li>/);
  assert.ok(!/picture/.test(run('ppAppliedLines({ people: { added: 2 }, studios: {}, pictures: 0 })')));
  assert.match(run("ppPackLine({ addedAt: '2026-12-05T10:00:00Z', fingerprints: 0, counts: { people: { added: 3 }, pictures: 1 } })"), /3 people\. 1 face picture\.$/);
});

test('no long dashes or look names in the new words; Faces draws a waiting name\'s picture through its escaping helper', () => {
  const src = read('peoplepack.js').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.ok(!/[—–]/.test(src));
  assert.ok(!/\bClassic\b|\bModern\b/.test(src));
  const ft = read('faces-tab.js');
  assert.match(ft, /\$\{p\.coverUrl \? ftCropImg\(p\.coverUrl, 'ft-wait-pic'\) : ''\}/);
  const css = fs.readFileSync(path.join(__dirname, '..', 'css', 'peoplepack.css'), 'utf8');
  assert.match(css, /\.pp-pic \{ width: 40px; height: 40px;/);
});
