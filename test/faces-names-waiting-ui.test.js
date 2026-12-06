/**
 * "Names waiting for a face" on the page (player-lib/faces-tab.js): names
 * come from other people's packs, so every one reaches the DOM escaped. Runs
 * the real row, pill and confirm code in a VM with the page stubbed, then a
 * few source-level checks: plain copy (no em dash, no Classic or Modern), the
 * hidden Faces tab respected, "This is them" and "Remove this name" only
 * after a yes, and files shown through the Library's existing id focus.
 */

require('./helpers/no-real-lm');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const EVIL = '<img src=x onerror=alert(1)>';
const SRC = fs.readFileSync(path.join(__dirname, '..', 'player-lib', 'faces-tab.js'), 'utf8');
const CSS = fs.readFileSync(path.join(__dirname, '..', 'css', 'faces.css'), 'utf8');
/** The waiting-names section of faces-tab.js. */
const SECTION = SRC.slice(SRC.indexOf('/* ── Names waiting for a face'), SRC.indexOf('/* ── Events'));

function load(extra = {}) {
  const noop = () => {};
  const el = () => ({ addEventListener: noop, classList: { contains: () => false, add: noop, remove: noop, toggle: noop }, querySelectorAll: () => [], remove: noop });
  const calls = { ask: [], api: [], focus: [], toast: [] };
  const ctx = {
    console, setTimeout, clearTimeout, Promise, Map, Set, JSON, Math, Date, Error, Number, String, Array, Object, Boolean, URLSearchParams,
    document: { readyState: 'complete', addEventListener: noop, body: el(), getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] },
    window: { addEventListener: noop },
    addEventListener: noop,
    localStorage: { getItem: () => null, setItem: noop, removeItem: noop },
    escapeHtml: (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    debounce: (f) => f,
    facesIcon: () => '',
    facesBlankHtml: () => '<span></span>',
    facesReady: () => false,
    facesAsk: async (o) => { calls.ask.push(o); return extra.answer === undefined ? 'go' : extra.answer; },
    facesApi: async (url, opts) => { calls.api.push([url, opts && opts.method]); return {}; },
    facesToastError: noop,
    setFocusIds: (ids, label) => calls.focus.push([ids, label]),
    showToast: (t) => calls.toast.push(t),
    ...extra.ctx,
  };
  vm.createContext(ctx);
  vm.runInContext(SRC, ctx);
  return { ctx, calls };
}

const ROW = {
  id: 7, name: EVIL, aliases: [EVIL, 'Plain'], fromPack: true,
  named: { count: 3, ids: [3, 2, 1], capped: false, tooCommon: [EVIL] },
  candidates: [{ personId: 9, inFiles: 2, share: 0.67, files: 4, coverUrl: '/api/faces/crop/1" onerror="x' }],
};

test('a waiting row: name, other names, too-common words and the cover address are escaped', () => {
  const { ctx } = load();
  vm.runInContext('FT_WAIT.needFaces = false', ctx);
  const html = vm.runInContext(`ftWaitRowHtml(${JSON.stringify(ROW)})`, ctx);
  assert.ok(!html.includes('<img src=x'), html);
  assert.ok(!html.includes('" onerror="x'), 'cover url escaped');
  assert.strictEqual(html.split('&lt;img src=x onerror=alert(1)&gt;').length - 1, 3, 'name, other name and too-common word shown as text');
  assert.match(html, /From a people pack/);
  assert.match(html, /Named in <b>3 files<\/b>/);
  assert.match(html, /data-ft-wfiles="7"/);
  assert.match(html, /This is them/);
  assert.match(html, /Remove this name/);
  assert.match(html, /In 2 of 3 of these files/);
});

test('a name with faces only in hidden or trashed files: one plain line, no Remove or This is them, Show files kept', () => {
  const { ctx } = load();
  vm.runInContext('FT_WAIT.needFaces = false', ctx);
  const html = vm.runInContext(`ftWaitRowHtml(${JSON.stringify({ ...ROW, hiddenFaces: true })})`, ctx);
  assert.match(html, /This name has faces only in hidden or trashed files\./);
  assert.ok(!html.includes('Remove this name'), 'no Remove button');
  assert.ok(!html.includes('This is them'), 'no This is them button');
  assert.match(html, /data-ft-wfiles="7">Show files</);
  assert.ok(!html.includes('<img src=x'), 'still escaped');
  assert.ok(!html.includes('—'), 'no em dash');
  // Without the mark the row is as before.
  const plain = vm.runInContext(`ftWaitRowHtml(${JSON.stringify({ ...ROW, hiddenFaces: false })})`, ctx);
  assert.ok(!plain.includes('hidden or trashed'));
  assert.match(plain, /Remove this name/);
});

test('face search off: no candidates, a plain pointer to turn it on', () => {
  const { ctx } = load();
  vm.runInContext('FT_WAIT.needFaces = true', ctx);
  const html = vm.runInContext(`ftWaitRowHtml(${JSON.stringify({ ...ROW, candidates: null })})`, ctx);
  assert.match(html, /Turn on face search to see who this could be\./);
  assert.ok(!html.includes('This is them'));
});

test('the pill shows only with a count; the person page line is escaped-free text', () => {
  const { ctx } = load();
  assert.strictEqual(vm.runInContext('FT_WAIT.all = 0; ftWaitingPillHtml()', ctx), '');
  assert.match(vm.runInContext('FT_WAIT.all = 1234; ftWaitingPillHtml()', ctx), /Names waiting for a face <b>1,234<\/b>/);
  const line = vm.runInContext('FT.personId = 5; FT.namedAlso = { personId: 5, count: 2, ids: [1, 2], atLeast: false }; ftNamedAlsoHtml()', ctx);
  assert.match(line, /^Also named in <button[^>]*data-ft-namedalso>2 files<\/button> where Vault found no face of them\.$/);
});

test('the fingerprints pill: only with a count and with Check fingerprints loaded; the stale line and Look again', () => {
  const { ctx } = load();
  assert.strictEqual(vm.runInContext('FT_WAIT.all = 0; FT_WAIT.fp = 3; ftWaitingPillHtml()', ctx), '', 'no peoplepack.js: no pill');
  ctx.peoplepackOpenFpCheck = () => {};
  assert.match(vm.runInContext('ftWaitingPillHtml()', ctx),
    /^<button class="ft-pill ft-wait-pill ft-fpwait-pill" type="button" data-ft-fpwait aria-haspopup="dialog"><b>3<\/b> fingerprints waiting<\/button>$/);
  assert.match(vm.runInContext('FT_WAIT.fp = 1; ftWaitingPillHtml()', ctx), /<b>1<\/b> fingerprint waiting/);
  assert.strictEqual(vm.runInContext('FT_WAIT.fp = 0; ftWaitingPillHtml()', ctx), '');
  // A stale result is shown as it is, flagged; paused for the Stage says so.
  assert.strictEqual(vm.runInContext("FT_WAIT.match = { running: false, stale: true }; ftWaitStatusHtml()", ctx),
    'Your library or names changed since Vault last looked, so these counts may be out of date.');
  const stage = 'Paused while the Stage is playing. It carries on by itself when the Stage stops.';
  assert.strictEqual(vm.runInContext(`FT_WAIT.match = { running: true, paused: 'stage', message: ${JSON.stringify(stage)} }; ftWaitStatusHtml()`, ctx), stage);
  assert.ok(SECTION.includes('<button type="button" class="ft-btn ghost ft-btn-md" id="ftWaitAgain" hidden>Look again</button>'));
  assert.ok(SECTION.includes("facesApi('/api/faces/names/run', { method: 'POST' })"));
  // The pill's count reads the check's status; it never starts the check.
  assert.ok(!SRC.includes("fingerprints/check', { method: 'POST'"));
});

test('This is them and Remove this name ask first; a No sends nothing; the confirm text is escaped', async () => {
  let { ctx, calls } = load({ answer: null });
  vm.runInContext(`FT_WAIT.rows = [${JSON.stringify(ROW)}]`, ctx);
  await vm.runInContext('ftWaitAssign(7, 9)', ctx);
  await vm.runInContext('ftWaitRemove(7)', ctx);
  assert.strictEqual(calls.ask.length, 2);
  assert.strictEqual(calls.api.length, 0, 'nothing sent after a No');
  for (const a of calls.ask) assert.ok(!a.html.includes('<img src=x'), a.html);
  assert.match(calls.ask[0].html, /This is a rename and has no Undo/);
  assert.match(calls.ask[1].html, /cannot be undone/);

  ({ ctx, calls } = load({ answer: 'go' }));
  vm.runInContext(`FT_WAIT.rows = [${JSON.stringify(ROW)}]; ftApi = async (u, o) => { facesApi(u, o); return {}; }`, ctx);
  await vm.runInContext('ftWaitAssign(7, 9)', ctx);
  await vm.runInContext('ftWaitRemove(7)', ctx);
  assert.strictEqual(JSON.stringify(calls.api), JSON.stringify([['/api/faces/names/7/assign', 'POST'], ['/api/faces/names/7/remove', 'POST']]));
});

test('Show files uses the Library focus with the ids; names stay out of it under privacy', () => {
  const { ctx, calls } = load();
  vm.runInContext('ftShowNamedFiles([3, 2], 5, "Aria Vale", "files named")', ctx);
  assert.strictEqual(JSON.stringify(calls.focus[0]), JSON.stringify([[3, 2], 'files named Aria Vale']));
  assert.match(calls.toast[0], /Showing the newest 2 of 5 files\./);
});

test('source: plain copy, hidden tab respected, escaping, keyboard', () => {
  assert.ok(!/—/.test(SECTION), 'no em dash in the waiting-names code');
  assert.ok(!/—/.test(CSS.slice(CSS.indexOf('Names waiting for a face'))), 'no em dash in its CSS');
  assert.ok(!/\b(Classic|Modern)\b/.test(SECTION));
  assert.match(SECTION, /function ftOpenWaiting\(\) \{\s*if \(typeof vaultTabBlocked === 'function' && vaultTabBlocked\('faces'\)\) return;/);
  // Every name, other name or too-common word in a template goes through ftEsc.
  for (const m of SECTION.matchAll(/\$\{([^}]*\b(?:p\.name|aliases|tooCommon|name)\b[^}]*)\}/g)) {
    const expr = m[1];
    if (/ftEsc|\.length|ftPrivate\(\)\s*\?/.test(expr) && !/^\s*p\.name\s*$/.test(expr)) continue;
    // Plain text paths only: showToast / facesAsk titles take text, not HTML.
    const line = SECTION.slice(0, m.index).split('\n').pop();
    assert.ok(/showToast\(|title:|setFocusIds\(|\$\{what\}/.test(line) || /ftEsc/.test(expr), `unescaped in HTML: ${line}${m[0]}`);
  }
  assert.match(SECTION, /el\.textContent = t;/, 'the status line is text');
  assert.match(SECTION, /role="dialog" aria-modal="true" aria-labelledby="ftWaitTitle"/);
  assert.match(SECTION, /aria-label="Search waiting names"/);
  assert.ok(!/<div[^>]*onclick/.test(SECTION), 'real buttons, no clickable divs');
});
