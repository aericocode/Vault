/**
 * A file's tags, the page's side (player-lib/media-tags.js): the "My tags" and
 * "AI tags" groups in the Info panel and the preview pane, a tag's menu, Add a
 * tag with its suggestions, the removed AI tags, and what happens around a
 * change (one request at a time, replies filed under the id they were asked
 * for, a failed load, a locked library). .notes/TAG_CLEANUP_SPEC.md, Screens 2.
 *
 * The markup builders are pure; the loading and changing code runs in a VM
 * with a fake fetch and no page. The routes are test/tag-tidy-routes.test.js.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const read = (...f) => fs.readFileSync(path.join(ROOT, ...f), 'utf8').replace(/\r\n/g, '\n');
const plain = (o) => JSON.parse(JSON.stringify(o));
const tick = (ms = 5) => new Promise(r => setTimeout(r, ms));
const HOSTILE = '<img src=x onerror="alert(1)">\'"&><script>x</script>';

const MT = require('../player-lib/media-tags.js');
const P = MT._pure;
const LOADED = { loaded: true, own: ['summer 2024', 'beach'], ai: ['waves', 'sunset'], removed: ['urban'] };

/** media-tags.js as the page loads it, with a fake server and no document. */
function loadPage({ rows = {}, respond } = {}) {
  const calls = [];
  const toasts = [];
  const undo = [];
  const patched = [];
  const ctx = {
    console, JSON, Math, Object, Array, String, Number, Promise, Error, Date, Map, Set, setTimeout, clearTimeout, encodeURIComponent,
    getMediaById: (id) => rows[id] || null,
    showToast: (msg, o) => toasts.push([msg, (o && o.type) || '']),
    showErrorToast: (err, what) => toasts.push([`error while ${what}`, 'error']),
    showUndoToast: (html, fn) => undo.push({ html, fn }),
    renderResults: () => { ctx.renders = (ctx.renders || 0) + 1; },
    Library: { ownWrite: (p) => p, patchRow: (r) => patched.push(r.id) },
    fetch: async (url, o = {}) => {
      const call = { url, method: o.method || 'GET', body: o.body ? JSON.parse(o.body) : null };
      calls.push(call);
      const out = await respond(call);
      const status = out.status || 200;
      return { ok: status >= 200 && status < 300, status, json: async () => out.body };
    },
  };
  vm.createContext(ctx);
  vm.runInContext(`${read('player-lib', 'media-tags.js')}\nthis.MediaTags = MediaTags;`, ctx);
  return { M: ctx.MediaTags, T: ctx.MediaTags._test, calls, toasts, undo, patched, ctx, rows };
}

/* ── The page ───────────────────────────────────────────────────────────── */

test('page: the script and its stylesheet are loaded, and the Info panel and the preview pane draw the widget', () => {
  const page = read('db-viewer.html');
  assert.ok(page.includes('<link rel="stylesheet" href="./css/media-tags.css">'));
  assert.ok(page.includes('<script src="./player-lib/media-tags.js"></script>'));
  const panel = read('player-lib', 'detail-view.js');
  assert.match(panel, /MediaTags\.html\(media, \{ variant: 'panel' \}\)/);
  assert.match(panel, /\$\{chipSection\('Themes', 'themes'\)\}\s+\$\{chipSection\('Places', 'locations'\)\}/, 'themes and places keep their editor');
  assert.match(read('player-lib', 'dock-edit.js'), /key === 'tags' && typeof MediaTags !== 'undefined'[\s\S]{0,200}MediaTags\.shell\(id, \{ variant: 'dock' \}\)/);
});

test('page: clicks and keys are heard in the capture phase (the details window keeps its clicks, Escape is taken first)', () => {
  const src = read('player-lib', 'media-tags.js');
  assert.match(src, /document\.addEventListener\('click', onClick, true\)/);
  assert.match(src, /document\.addEventListener\('keydown', onKeydown, true\)/);
  assert.match(src, /window\.addEventListener\('vault:row-updated'/);
  assert.match(src, /window\.addEventListener\('vault:tags-changed', refresh\)/);
});

test('page: Tidy up tags is only called when it is there', () => {
  const src = read('player-lib', 'media-tags.js');
  assert.match(src, /if \(canTidy\(\)\) \{\s+const variant = host\.dataset\.mtVariant;\s+window\.openTagTidy\(\{/);
  assert.ok(!P.innerHtml(LOADED, {}, { variant: 'panel', tidy: false }).includes('Tidy up tags'));
  assert.match(P.innerHtml(LOADED, {}, { variant: 'panel', tidy: true }), /<button type="button" class="mt-link" data-mt-act="tidy">Tidy up tags<\/button>/);
});

test('wording: a rescan says your own tags stay', () => {
  const sel = read('player-lib', 'selection.js');
  assert.match(sel, /const RESCAN_REPLACES = 'New AI tags and descriptions replace the current ones, including a description you edited by hand\. Your own tags stay, and tags you removed stay off\.';/);
  assert.match(sel, /with AI again and replace their AI tags and descriptions\. Your own tags stay`/);
  assert.ok(!/replace the current ones, including any you edited by hand/.test(sel));
  assert.match(read('player-lib', 'metadata-edit.js'), /MediaTags\.stale\(id\)/, 'a rescan loads the lists again');
});

test('copy and looks: no em dashes, no pills, corners of 4 to 6 px', () => {
  const src = read('player-lib', 'media-tags.js');
  const strings = [...src.matchAll(/'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/g)].map(m => m[0]).join('\n');
  assert.ok(!/[\u2013\u2014]/.test(strings), 'no dashes in what a person reads');
  const css = read('css', 'media-tags.css');
  const radii = [...css.matchAll(/border-radius:\s*([^;]+);/g)].map(m => m[1].trim());
  assert.ok(radii.length > 5);
  for (const r of radii) assert.match(r, /^[456]px$/, `radius ${r}`);
  assert.ok(!/#[0-9a-f]{3,8}\b|rgba?\(/i.test(css.replace(/\/\*[\s\S]*?\*\//g, '')), 'colors come from the theme only');
});

/* ── Markup ─────────────────────────────────────────────────────────────── */

test('groups: My tags with Add a tag, AI tags, each tag a button; None yet when a group is empty', () => {
  const h = P.innerHtml(LOADED, {}, { variant: 'panel' });
  assert.match(h, /<h3 class="mpp-lbl mt-lbl"><span>My tags<\/span><button type="button" class="mt-link" data-mt-act="adding" aria-expanded="false">Add a tag<\/button><\/h3>/);
  assert.match(h, /<h3 class="mpp-lbl mt-lbl"><span>AI tags<\/span><\/h3>/);
  assert.match(h, /<button type="button" class="mt-tag mt-tag-own" data-mt-act="sel" data-mt-tag="summer 2024" aria-expanded="false" title="Your tag">summer 2024<\/button>/);
  assert.match(h, /<button type="button" class="mt-tag mt-tag-ai" data-mt-act="sel" data-mt-tag="waves" aria-expanded="false" title="Added by the AI">waves<\/button>/);
  assert.ok(h.indexOf('My tags') < h.indexOf('summer 2024') && h.indexOf('summer 2024') < h.indexOf('AI tags') && h.indexOf('AI tags') < h.indexOf('waves'));
  assert.ok(!h.includes('mt-menu') && !h.includes('mt-input'), 'nothing open to begin with');
  const empty = P.innerHtml({ loaded: true, own: [], ai: [], removed: [] }, {}, { variant: 'panel' });
  assert.strictEqual(empty.split('None yet').length - 1, 2);
  assert.ok(!empty.includes('won\'t come back'));
  // The preview pane uses its own label look.
  assert.match(P.innerHtml(LOADED, {}, { variant: 'dock' }), /<div class="dock-label mt-lbl"><span>My tags<\/span>/);
});

test('menu: an own tag offers Remove from this file; an AI tag Make it my tag and Remove, and don\'t add it again', () => {
  const own = P.innerHtml(LOADED, { sel: 'beach' }, { variant: 'panel' });
  assert.match(own, /data-mt-tag="beach" aria-expanded="true"/);
  assert.match(own, /<p class="mt-note"><b>beach<\/b>: your tag\. Scans never change it\.<\/p><button type="button" class="mt-menu-item" data-mt-act="remove" data-mt-tag="beach">Remove from this file<\/button><\/div>/);
  assert.ok(own.indexOf('mt-menu') < own.indexOf('AI tags'), 'under the My tags group');
  assert.ok(!own.includes('Make it my tag'));
  const ai = P.innerHtml(LOADED, { sel: 'waves' }, { variant: 'panel' });
  assert.match(ai, /<b>waves<\/b>: added by the AI\. A rescan can change it\.<\/p><button type="button" class="mt-menu-item" data-mt-act="own" data-mt-tag="waves">Make it my tag<\/button><button type="button" class="mt-menu-item" data-mt-act="remove" data-mt-tag="waves">Remove, and don't add it again<\/button>/);
  assert.ok(ai.indexOf('mt-menu') > ai.indexOf('AI tags'), 'under the AI tags group');
  assert.ok(!ai.includes('Remove from this file'));
  // A tag that is not on the file opens nothing.
  assert.ok(!P.innerHtml(LOADED, { sel: 'gone' }, { variant: 'panel' }).includes('mt-menu'));
});

test('removed: "N AI tags you removed won\'t come back. Show", then each with allow again', () => {
  const shut = P.innerHtml(LOADED, {}, { variant: 'panel' });
  assert.match(shut, /1 AI tag you removed won't come back\.\s+<button type="button" class="mt-link" data-mt-act="gone" aria-expanded="false">Show<\/button>/);
  assert.ok(!shut.includes('allow again'));
  const open = P.innerHtml({ ...LOADED, removed: ['urban', 'crowd'] }, { gone: true }, { variant: 'panel' });
  assert.match(open, /2 AI tags you removed won't come back\.\s+<button type="button" class="mt-link" data-mt-act="gone" aria-expanded="true">Hide<\/button>/);
  assert.match(open, /<button type="button" class="mt-tag mt-tag-gone" data-mt-act="restore" data-mt-tag="urban">urban: allow again<\/button>/);
  assert.match(open, /data-mt-tag="crowd">crowd: allow again</);
});

test('add: the box, its suggestions under it, and the row Enter adds marked', () => {
  const items = P.suggestions('be', { tags: [{ tag: 'beach', files: 12 }, { tag: 'bedroom', files: 1 }] }, []);
  const h = P.innerHtml(LOADED, { adding: true, text: 'be', items, active: 1 }, { variant: 'panel', uid: 3 });
  assert.match(h, /data-mt-act="adding" aria-expanded="true">Add a tag</);
  assert.match(h, /<input type="text" class="mt-input m-field" maxlength="100" autocomplete="off" spellcheck="false" placeholder="Type a tag"\s+aria-label="Add a tag" role="combobox" aria-expanded="true" aria-controls="mtSug3" aria-autocomplete="list"\s+value="be">/);
  assert.match(h, /<div class="mt-sug-item" role="option" id="mtSug3-0" data-mt-act="pick" data-mt-i="0" aria-selected="false"><span class="mt-sug-text">Add &#34;be&#34;<\/span><span class="mt-sug-note">new tag<\/span>/);
  assert.match(h, /<div class="mt-sug-item is-active" role="option" id="mtSug3-1" data-mt-act="pick" data-mt-i="1" aria-selected="true"><span class="mt-sug-text">beach<\/span><span class="mt-sug-note">12 files<\/span>/);
  assert.match(h, /bedroom<\/span><span class="mt-sug-note">1 file</);
  // Nothing typed: the list is hidden.
  assert.match(P.innerHtml(LOADED, { adding: true, text: '  ' }, { variant: 'panel' }), /role="listbox" aria-label="Tags" hidden>/);
});

test('suggestions: the typed name first, a name that exists with its files, and a merged name as what it became', () => {
  // New name: offered as "Add", then the names that contain it (four at most).
  const many = { tags: ['beach', 'beach ball', 'beaches', 'beach day', 'beachfront', 'sandy beach'].map((tag, i) => ({ tag, files: 10 - i })) };
  assert.deepStrictEqual(plain(P.suggestions(' Bea ', many, [])), [
    { tag: 'Bea', label: 'Add "Bea"', note: 'new tag' },
    { tag: 'beach', label: 'beach', note: '10 files' },
    { tag: 'beach ball', label: 'beach ball', note: '9 files' },
    { tag: 'beaches', label: 'beaches', note: '8 files' },
    { tag: 'beach day', label: 'beach day', note: '7 files' },
  ]);
  // It exists (any case): that name with its count, not "Add", and not twice.
  assert.deepStrictEqual(plain(P.suggestions('BEACH', many, [])).slice(0, 2), [
    { tag: 'beach', label: 'beach', note: '10 files' },
    { tag: 'beach ball', label: 'beach ball', note: '9 files' },
  ]);
  // Merged away: the name it became, and why.
  assert.deepStrictEqual(plain(P.suggestions('outdoors', { tags: [{ tag: 'outdoor', files: 600 }], mergedInto: 'outdoor' }, [])), [
    { tag: 'outdoor', label: 'outdoor', note: 'outdoors was merged into this' },
  ]);
  assert.deepStrictEqual(plain(P.suggestions('outdoors', { tags: [], mergedInto: 'outdoor' }, []))[0].note, 'outdoors was merged into this');
  // Before the server answers (or when it cannot): the typed name can still be added.
  assert.deepStrictEqual(plain(P.suggestions('new one', null, [])), [{ tag: 'new one', label: 'Add "new one"', note: '' }]);
  // The file's own tags are never offered again.
  assert.deepStrictEqual(plain(P.suggestions('beach', many, ['Beach', 'beach ball'])).map(s => s.tag), ['beaches', 'beach day', 'beachfront', 'sandy beach']);
  assert.deepStrictEqual(plain(P.suggestions('beach', { tags: [{ tag: 'beach', files: 3 }] }, ['beach'])), []);
  assert.strictEqual(P.suggestHtml([], 0, 'beach'), '<div class="mt-sug-none">Already one of your tags</div>');
  assert.deepStrictEqual(plain(P.suggestions('   ', many, [])), []);
  // A typed name: single spaces, at most 100 characters.
  assert.strictEqual(P.clean('  slow   mo \n video '), 'slow mo video');
  assert.strictEqual(P.clean('x'.repeat(300)).length, 100);
});

test('escaping: a hostile tag never becomes markup, anywhere it shows', () => {
  const st = { loaded: true, own: [HOSTILE], ai: [`ai ${HOSTILE}`], removed: [`gone ${HOSTILE}`] };
  const items = P.suggestions(HOSTILE, { tags: [{ tag: `x ${HOSTILE}`, files: 2 }], mergedInto: `m ${HOSTILE}` }, []);
  for (const ui of [{ sel: HOSTILE, gone: true, adding: true, text: HOSTILE, items }, { sel: `ai ${HOSTILE}` }]) {
    const h = P.innerHtml(st, ui, { variant: 'panel', tidy: true });
    assert.ok(!/<img|<script|onerror="/.test(h), 'no tag of the hostile text survives');
    assert.ok(h.includes('&#60;img src=x onerror=&#34;alert(1)&#34;&#62;&#39;&#34;&#38;&#62;&#60;script&#62;'));
  }
  // Before the lists arrive, and when they cannot be loaded.
  for (const s of [null, { loaded: false, error: MT.WORDS.LOAD_FAILED, retry: true }]) {
    assert.ok(!/<img|<script/.test(P.innerHtml(s, {}, { variant: 'dock', fallback: [HOSTILE] })));
  }
});

test('not loaded yet: the row\'s tags show, not clickable; a failed load says so with Try again; a locked library says that', () => {
  const wait = P.innerHtml(null, {}, { variant: 'panel', fallback: ['beach', 'waves'] });
  assert.match(wait, /<span class="mt-tag mt-tag-ai mt-tag-wait">beach<\/span><span class="mt-tag mt-tag-ai mt-tag-wait">waves<\/span>/);
  assert.match(wait, /<p class="mt-note mt-wait" role="status">Loading tags<\/p>/);
  assert.ok(!/data-mt-act="(sel|adding)"/.test(wait), 'nothing to press until whose tag each one is is known');
  const failed = P.innerHtml({ loaded: false, error: MT.WORDS.LOAD_FAILED, retry: true }, {}, { variant: 'panel', fallback: ['beach'] });
  assert.match(failed, /<p class="mt-note mt-warn" role="alert">This file&#39;s tags could not be loaded\. <button type="button" class="mt-link" data-mt-act="retry">Try again<\/button><\/p>/);
  assert.ok(failed.includes('>beach</span>'));
  const locked = P.innerHtml({ loaded: false, error: P.failWords(423, 'VAULT_LOCKED'), retry: false }, {}, { variant: 'panel' });
  assert.match(locked, /The library is locked\. Unlock it to change tags\./);
  assert.ok(!locked.includes('Try again'));
});

test('words: what a change says, and what the server turning it down says', () => {
  assert.strictEqual(P.doneWords('add', 'beach'), 'Added beach as your tag');
  assert.strictEqual(P.doneWords('own', 'beach'), 'beach is your tag now');
  assert.strictEqual(P.doneWords('restore', 'beach'), 'Scans can add beach again');
  assert.strictEqual(P.removeWords('beach', false), 'Removed beach');
  assert.strictEqual(P.removeWords('beach', true), 'Removed beach. Scans won\'t add it again.');
  assert.strictEqual(P.failWords(423), 'The library is locked. Unlock it to change tags.');
  assert.strictEqual(P.failWords(404, 'NOT_FOUND'), 'This file is no longer in the library.');
  assert.strictEqual(P.failWords(400, 'TAG_TOO_LONG'), 'That tag is too long. Use 100 characters or fewer.');
  assert.strictEqual(P.failWords(400, 'BAD_TAG'), 'That cannot be used as a tag.');
  assert.strictEqual(P.failWords(400, 'NOT_AN_AI_TAG'), 'The AI no longer gives this file that tag.');
  assert.strictEqual(P.failWords(500), null);
});

test('undo: the ops that put a tag back where it was', () => {
  const before = { own: ['mine'], ai: ['waves'], removed: ['urban'] };
  // Added a new tag: take it off.
  assert.deepStrictEqual(P.undoOps(before, { own: ['mine', 'new'], ai: ['waves'], removed: ['urban'] }, 'new'), ['remove']);
  // Made an AI tag mine (or added it by name): off my tags, and let the AI's back.
  assert.deepStrictEqual(P.undoOps(before, { own: ['mine', 'waves'], ai: [], removed: ['urban'] }, 'waves'), ['remove', 'restore']);
  // Removed an AI tag: allow it again.
  assert.deepStrictEqual(P.undoOps(before, { own: ['mine'], ai: [], removed: ['urban', 'waves'] }, 'waves'), ['restore']);
  // Removed my tag: add it.
  assert.deepStrictEqual(P.undoOps(before, { own: [], ai: ['waves'], removed: ['urban'] }, 'mine'), ['add']);
  // Allowed a removed tag again (or added it): keep it off again.
  assert.deepStrictEqual(P.undoOps(before, { own: ['mine'], ai: ['waves', 'urban'], removed: [] }, 'urban'), ['remove']);
  assert.deepStrictEqual(P.undoOps(before, { own: ['mine', 'urban'], ai: ['waves'], removed: [] }, 'urban'), ['remove']);
  // Nothing changed: nothing to undo.
  assert.deepStrictEqual(P.undoOps(before, before, 'mine'), []);
  assert.deepStrictEqual(P.undoOps(before, before, 'Waves'), []);
});

/* ── Loading and changing ───────────────────────────────────────────────── */

const ROW = (id, tags) => ({ id, filename: `f${id}.mp4`, tags: JSON.stringify(tags) });

test('load: the three lists are filed under the file, and a row whose tags moved on is loaded again', async () => {
  const rows = { 1: ROW(1, ['a', 'b']) };
  const page = loadPage({ rows, respond: async () => ({ body: { own: ['a'], ai: ['b'], removed: ['c'] } }) });
  await page.T.load(1);
  const st = page.T.entry(1);
  assert.deepStrictEqual(plain([st.loaded, st.own, st.ai, st.removed]), [true, ['a'], ['b'], ['c']]);
  assert.strictEqual(page.calls.length, 1);
  assert.strictEqual(page.calls[0].url, '/api/media/1/tags');
  // Nothing moved: no second request.
  page.T.ensure(1);
  assert.strictEqual(page.calls.length, 1);
  // A rescan (or a merge) changed the row: once more.
  rows[1].tags = JSON.stringify(['a', 'z']);
  page.T.ensure(1);
  await tick();
  assert.strictEqual(page.calls.length, 2);
  // Told so directly (MediaTags.refresh after a merge): every list is due again.
  page.M.refresh();
  page.T.ensure(1);
  await tick();
  assert.strictEqual(page.calls.length, 3);
});

test('load: a failure is kept as words with Try again, a locked library and a missing file without it', async () => {
  let answer = { status: 500, body: { error: 'Tags could not do that.' } };
  const page = loadPage({ rows: { 1: ROW(1, ['a']), 2: ROW(2, []), 3: ROW(3, []) }, respond: async () => answer });
  await page.T.load(1);
  assert.deepStrictEqual(plain([page.T.entry(1).loaded, page.T.entry(1).error, page.T.entry(1).retry]), [false, 'This file\'s tags could not be loaded.', true]);
  // It does not ask again by itself (no loop of failing requests).
  page.T.ensure(1);
  assert.strictEqual(page.calls.length, 1);
  answer = { status: 423, body: { error: 'Vault is locked. Unlock it first.', code: 'VAULT_LOCKED' } };
  await page.T.load(2);
  assert.deepStrictEqual(plain([page.T.entry(2).error, page.T.entry(2).retry]), ['The library is locked. Unlock it to change tags.', false]);
  answer = { status: 404, body: { error: 'not found', code: 'NOT_FOUND' } };
  await page.T.load(3);
  assert.deepStrictEqual(plain([page.T.entry(3).error, page.T.entry(3).retry]), ['This file is no longer in the library.', false]);
  // The server not there at all.
  const down = loadPage({ rows: { 1: ROW(1, []) }, respond: async () => { throw new TypeError('Failed to fetch'); } });
  await down.T.load(1);
  assert.deepStrictEqual(plain([down.T.entry(1).loaded, down.T.entry(1).retry]), [false, true]);
});

test('change: the reply updates the lists and the row, the grid is redrawn, and the toast offers Undo', async () => {
  const rows = { 1: ROW(1, ['waves']) };
  const page = loadPage({
    rows,
    respond: async (c) => (c.method === 'GET'
      ? { body: { own: [], ai: ['waves'], removed: [] } }
      : { body: { own: ['waves'], ai: [], removed: [], row: { id: 1, tags: '["waves"]', description: 'new', embedding: 'x' } } }),
  });
  await page.T.load(1);
  const host = { dataset: { mtId: '1' }, _mt: { sel: 'waves' } };
  assert.strictEqual(await page.T.act(host, 'own', 'waves'), true);
  assert.deepStrictEqual(plain(page.calls[1]), { url: '/api/media/1/tags', method: 'POST', body: { op: 'own', tag: 'waves' } });
  assert.deepStrictEqual(plain(page.T.entry(1).own), ['waves']);
  assert.strictEqual(rows[1].description, 'new', 'the loaded row follows');
  assert.ok(!('embedding' in rows[1]));
  assert.deepStrictEqual(page.patched, [1]);
  assert.strictEqual(page.ctx.renders, 1);
  assert.strictEqual(host._mt.sel, null, 'the tag\'s menu is closed');
  assert.strictEqual(page.undo.length, 1);
  assert.strictEqual(page.undo[0].html, 'waves is your tag now');
  // The row's tags are what the lists were made from: no load follows.
  page.T.ensure(1);
  assert.strictEqual(page.calls.length, 2);
});

test('change: a second click while one is on its way is dropped (a double click does a thing once)', async () => {
  let release;
  const gate = new Promise(r => { release = r; });
  const page = loadPage({
    rows: { 1: ROW(1, ['waves']) },
    respond: async (c) => {
      if (c.method === 'GET') return { body: { own: [], ai: ['waves'], removed: [] } };
      await gate;
      return { body: { own: [], ai: [], removed: ['waves'], row: { id: 1, tags: '[]' } } };
    },
  });
  await page.T.load(1);
  const host = { dataset: { mtId: '1' }, _mt: {} };
  const first = page.T.act(host, 'remove', 'waves');
  const second = page.T.act(host, 'remove', 'waves');
  const third = page.T.act(host, 'own', 'waves');
  assert.strictEqual(await second, false);
  assert.strictEqual(await third, false);
  release();
  assert.strictEqual(await first, true);
  assert.strictEqual(page.calls.filter(c => c.method === 'POST').length, 1);
  assert.strictEqual(page.undo[0].html, 'Removed waves. Scans won&#39;t add it again.');
  // Nothing can be changed before the lists are here either.
  const cold = loadPage({ rows: { 2: ROW(2, ['x']) }, respond: async () => ({ body: {} }) });
  assert.strictEqual(await cold.T.act({ dataset: { mtId: '2' }, _mt: {} }, 'remove', 'x'), false);
  assert.strictEqual(cold.calls.length, 0);
});

test('change: a reply lands on the file it was asked for, and a load that started before it does not undo it', async () => {
  let releasePost;
  let releaseGet;
  const postGate = new Promise(r => { releasePost = r; });
  const getGate = new Promise(r => { releaseGet = r; });
  let gets = 0;
  const rows = { 1: ROW(1, ['waves']), 2: ROW(2, ['city']) };
  const page = loadPage({
    rows,
    respond: async (c) => {
      if (c.method === 'POST') { await postGate; return { body: { own: ['waves'], ai: [], removed: [], row: { id: 1, tags: '["waves"]' } } }; }
      if (c.url === '/api/media/2/tags') return { body: { own: [], ai: ['city'], removed: [] } };
      if (++gets === 1) return { body: { own: [], ai: ['waves'], removed: [] } };
      await getGate;                       // a slow, older answer for file 1
      return { body: { own: [], ai: ['waves'], removed: [] } };
    },
  });
  await page.T.load(1);
  const change = page.T.act({ dataset: { mtId: '1' }, _mt: {} }, 'own', 'waves');
  // The panel moves on to another file meanwhile.
  await page.T.load(2);
  page.T.entry(1).sig = null;
  const slow = page.T.load(1);
  releasePost();
  await change;
  releaseGet();
  await slow;
  await tick();
  assert.deepStrictEqual(plain([page.T.entry(1).own, page.T.entry(1).ai]), [['waves'], []], 'the change stands');
  assert.deepStrictEqual(plain([page.T.entry(2).own, page.T.entry(2).ai]), [[], ['city']], 'the other file is untouched');
  assert.strictEqual(rows[2].tags, '["city"]');
});

test('change: turned down by the server: its words as an error toast, nothing changed, no Undo', async () => {
  const cases = [
    [{ status: 423, body: { error: 'Vault is locked. Unlock it first.', code: 'VAULT_LOCKED' } }, 'The library is locked. Unlock it to change tags.'],
    [{ status: 400, body: { error: 'too long', code: 'TAG_TOO_LONG' } }, 'That tag is too long. Use 100 characters or fewer.'],
    [{ status: 400, body: { error: 'That is not one of this file\'s AI tags', code: 'NOT_AN_AI_TAG' } }, 'The AI no longer gives this file that tag.'],
    [{ status: 500, body: { error: 'Tags could not do that.' } }, 'error while changing the tag'],
  ];
  for (const [answer, words] of cases) {
    const page = loadPage({
      rows: { 1: ROW(1, ['waves']) },
      respond: async (c) => (c.method === 'GET' ? { body: { own: [], ai: ['waves'], removed: [] } } : answer),
    });
    await page.T.load(1);
    assert.strictEqual(await page.T.act({ dataset: { mtId: '1' }, _mt: {} }, 'own', 'waves'), false);
    assert.deepStrictEqual(page.toasts, [[words, 'error']]);
    assert.strictEqual(page.undo.length, 0);
    assert.deepStrictEqual(plain(page.T.entry(1).ai), ['waves']);
    assert.strictEqual(page.T.entry(1).busy, false, 'the next click works again');
    assert.strictEqual(page.patched.length, 0);
  }
});

test('undo: pressing Undo sends the ops that put the tag back', async () => {
  let state = { own: [], ai: ['waves'], removed: [] };
  const page = loadPage({
    rows: { 1: ROW(1, ['waves']) },
    respond: async (c) => {
      if (c.method === 'POST') {
        const { op } = c.body;
        if (op === 'own') state = { own: ['waves'], ai: [], removed: [] };
        if (op === 'remove') state = { own: [], ai: [], removed: ['waves'] };
        if (op === 'restore') state = { own: [], ai: ['waves'], removed: [] };
        return { body: { ...state, row: { id: 1, tags: JSON.stringify([...state.own, ...state.ai]) } } };
      }
      return { body: state };
    },
  });
  await page.T.load(1);
  await page.T.act({ dataset: { mtId: '1' }, _mt: {} }, 'own', 'waves');
  page.undo[0].fn();
  await tick(20);
  assert.deepStrictEqual(page.calls.filter(c => c.method === 'POST').map(c => c.body.op), ['own', 'remove', 'restore']);
  assert.deepStrictEqual(plain(page.T.entry(1)).ai, ['waves']);
  assert.deepStrictEqual(page.toasts, [['Undone', '']]);
});

test('lock: clear() drops every list, and an answer still on its way is not filed', async () => {
  const MT = require('../player-lib/media-tags.js');
  const st = MT._test.entry(9001);
  Object.assign(st, { loaded: true, own: ['mine'], ai: ['beach'], removed: ['x'] });
  const realFetch = global.fetch;
  let release;
  global.fetch = () => new Promise((resolve) => { release = () => resolve({ ok: true, status: 200, json: async () => ({ own: ['late'], ai: ['late ai'], removed: [] }) }); });
  let loading;
  try {
    const slow = MT._test.entry(9002);
    loading = MT._test.load(9002);
    MT.clear();
    assert.strictEqual(MT._cache.size, 0);
    release();
    await loading;
    assert.strictEqual(MT._cache.size, 0, 'the late answer made no new entry');
    assert.deepStrictEqual([slow.loaded, slow.own, slow.ai], [false, [], []], 'and was not filed on the old one');
  } finally { global.fetch = realFetch; }
  assert.match(require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'player-lib', 'media-tags.js'), 'utf8'), /html: hostHtml, shell: shellHtml, stale, refresh, mount, clear,/);
});
