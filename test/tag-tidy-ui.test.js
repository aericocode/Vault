/**
 * Tidy up tags, the page side (player-lib/tag-tidy.js, css/tag-tidy.css): the
 * Settings row and its search entry, the files wired into the page, the
 * wording of the four tabs and every state (working, empty, error, locked),
 * which name stays and which tags go, that the calls match the server's
 * routes, no long dashes, rounded rectangles only, and that no tag or file
 * name reaches the page unescaped.
 */

require('./helpers/no-real-lm');   // never the user's own LM Studio
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');
const TT = require('../player-lib/tag-tidy.js');

const HOSTILE = '<img src=x onerror=alert(1)>"Bad"&\'';

const group = (over = {}) => ({
  id: 'abc123def456', kind: 'same', keep: 'outdoor',
  tags: [{ tag: 'outdoor', files: 412 }, { tag: 'outdoors', files: 188 }, { tag: 'outdoor scene', files: 96 }],
  ...over,
});

function stateWith(groups, over = {}) {
  const st = TT.ttNewState();
  st.data = { state: 'ready', autoSpelling: true, moreGroups: false, counts: { review: groups.length, merged: 2, apart: 1, tags: 40 }, groups };
  return Object.assign(st, over);
}

test('settings: the Tidy up tags row on Library and files, its button and its search entry', () => {
  const settings = read('player-lib', 'settings.js');
  const lib = settings.slice(settings.indexOf('function RENDERERS_library'), settings.indexOf('/* ── The playback check'));
  assert.match(lib, /sfind: 'tagTidy'/);
  assert.match(lib, /title: 'Tidy up tags'/);
  assert.match(lib, /data-tag-tidy-open>Tidy up tags<\/button>/);
  const wire = settings.slice(settings.indexOf('function wireLibrarySection'), settings.indexOf('function wireLibrarySection') + 2800);
  assert.match(wire, /\[data-tag-tidy-open\]/);
  assert.match(wire, /openTagTidy\(\)/);
  const search = read('player-lib', 'settings-search.js');
  const line = search.slice(search.indexOf("id: 'tagTidy'") - 40, search.indexOf("id: 'tagTidy'") + 400);
  assert.match(line, /page: 'library', id: 'tagTidy', label: 'Tidy up tags'/);
  assert.match(line, /'merge'/);
  assert.match(line, /'tags'/);
});

test('page: the script and stylesheet are loaded, the script before settings.js and after the dialog shell', () => {
  const page = read('db-viewer.html');
  const at = (s) => { const i = page.indexOf(s); assert.ok(i > 0, `${s} is on the page`); return i; };
  at('href="./css/tag-tidy.css"');
  const script = at('src="./player-lib/tag-tidy.js"');
  assert.ok(script > at('src="./player-lib/share-ui.js"'), 'after share-ui.js (shareModal)');
  assert.ok(script > at('src="./player-lib/selection.js"'), 'after selection.js (showUndoToast)');
  assert.ok(script < at('src="./player-lib/settings.js"'), 'before settings.js');
  assert.match(read('player-lib', 'tag-tidy.js'), /window\.openTagTidy = openTagTidy/);
});

test('the window: title, the sentence under it, the checkbox (on until the server says off) and four tabs', () => {
  const st = TT.ttNewState();
  let h = TT.ttShellHtml(st);
  assert.match(h, /<h3 id="ttTitle"[^>]*>Tidy up tags<\/h3>/);
  assert.match(h, /Pick the name that stays\. Your files are not changed, only their tags in Vault\./);
  assert.match(h, /Merge spelling differences automatically/);
  assert.match(h, /Like beach and beaches, or close up and close-up\. Tags with different words always wait here for you\./);
  assert.match(h, /data-tt-auto[^>]* checked/);
  assert.deepStrictEqual(TT.TT_TABS.map(t => t[1]), ['To review', 'Merged', 'Kept apart', 'All tags']);
  for (const [, name] of TT.TT_TABS) assert.ok(h.includes(`>${name}`), name);
  assert.match(h, /data-t="review"[^>]*aria-pressed="true"/);

  const off = stateWith([]);
  off.data.autoSpelling = false;
  h = TT.ttShellHtml(off);
  assert.doesNotMatch(h, /data-tt-auto[^>]* checked/);
  // The counts of the tabs, the user's own picks counted with the server's groups.
  off.mine = [group({ id: 'mine-1', kind: 'mine' })];
  assert.deepStrictEqual({ ...TT.ttTabCounts(off) }, { review: 1, merged: 2, apart: 1, all: 40 });
});

test('a group: the most used name stays, a click picks another, x leaves one out, a typed name is a new one', () => {
  const g = group();
  assert.strictEqual(TT.ttKeepOf(g, null), 'outdoor');
  assert.deepStrictEqual(TT.ttGoing(g, null).map(t => t.tag), ['outdoors', 'outdoor scene']);
  let h = TT.ttGroupHtml(g, null);
  assert.match(h, /<b>outdoors<\/b>, <b>outdoor scene<\/b> will become <b>outdoor<\/b>\. Changes up to 284 files\./);
  assert.match(h, /aria-pressed="true" title="This name stays"><span class="tt-m-name">outdoor<\/span><span class="tt-n">stays, 412<\/span>/);
  assert.match(h, /aria-label="Leave out outdoors" title="Leave this one out"/);
  assert.match(h, />Use another name<\/button>/);
  assert.match(h, />Keep apart<\/button>/);
  assert.match(h, /class="vault-btn vault-btn-primary" data-tt="merge"[^>]*>Merge<\/button>/);

  const ui = { keep: 'outdoors', custom: null, out: ['outdoor scene'], naming: false };
  assert.strictEqual(TT.ttKeepOf(g, ui), 'outdoors');
  assert.deepStrictEqual(TT.ttGoing(g, ui).map(t => t.tag), ['outdoor']);
  h = TT.ttGroupHtml(g, ui);
  assert.match(h, /<b>outdoor<\/b> will become <b>outdoors<\/b>\. Changes up to 412 files\./);
  assert.match(h, /class="tt-m tt-out"/);
  assert.match(h, /aria-label="Put back outdoor scene" title="Put back"/);

  // Everything left out: nothing to merge, and Merge is off.
  h = TT.ttGroupHtml(g, { keep: null, custom: null, out: ['outdoors', 'outdoor scene'], naming: false });
  assert.match(h, /Nothing left to merge\. Put a tag back in, or keep them apart\./);
  assert.match(h, /data-tt="merge"[^>]* disabled>Merge/);

  // A typed name: trimmed, single spaces, lowercase; a member's name just picks that member.
  assert.deepStrictEqual(TT.ttTypedName(g, '  Out   Side '), { keep: null, custom: 'out side' });
  assert.deepStrictEqual(TT.ttTypedName(g, 'OUTDOORS'), { keep: 'outdoors', custom: null });
  assert.strictEqual(TT.ttTypedName(g, '   '), null);
  assert.strictEqual(TT.ttTypedName(g, 'x'.repeat(300)).custom.length, TT.TT_NAME_MAX);
  const named = { keep: null, custom: 'outside', out: [], naming: false, info: { name: 'outside', isNew: true } };
  assert.deepStrictEqual(TT.ttGoing(g, named).map(t => t.tag), ['outdoor', 'outdoors', 'outdoor scene']);
  h = TT.ttGroupHtml(g, named);
  assert.match(h, /class="tt-m tt-keep"><span class="tt-m-new">outside<span class="tt-n">new name<\/span>/);
  assert.match(h, /will become <b>outside<\/b>\. Changes up to 696 files\./);
  // While a name is typed: a field with the server's length cap and "Use this name".
  h = TT.ttRenameHtml(g, { ...named, naming: true });
  assert.match(h, /<input type="text"[^>]*aria-label="Another name" maxlength="100"[^>]*value="outside">/);
  assert.match(h, />Use this name<\/button>/);
});

test('To review: the kinds in order with the mockup\'s words, Merge all for spelling, examples on "together" only', () => {
  const groups = [
    group({ id: 's1', kind: 'spelling', keep: 'beach', tags: [{ tag: 'beach', files: 164 }, { tag: 'beaches', files: 22 }] }),
    group({ id: 's2', kind: 'spelling', keep: 'sunset', tags: [{ tag: 'sunset', files: 119 }, { tag: 'sunsets', files: 8 }] }),
    group({ id: 'n1' }),
    group({ id: 't1', kind: 'together', keep: 'winter', tags: [{ tag: 'winter', files: 62 }, { tag: 'snow', files: 48 }], both: 40,
      examples: [{ id: 7, filename: 'a.mp4' }, { id: 8, filename: HOSTILE }, { id: 9, filename: 'c.mp4' }, { id: 10, filename: 'd.mp4' }, { id: 11, filename: 'e.mp4' }] }),
  ];
  const st = stateWith(groups);
  st.mine = [group({ id: 'mine-1', kind: 'mine' })];
  const h = TT.ttReviewHtml(st);
  const order = ['Picked by you', 'Same word, written differently', 'Probably the same', 'Often used together, may mean different things'];
  let last = -1;
  for (const title of order) { const i = h.indexOf(`<h4>${title}</h4>`); assert.ok(i > last, title); last = i; }
  assert.match(h, /Look them over, then merge them one by one or all at once\./);
  assert.match(h, /Different words that look like one tag\. A quick look is enough\./);
  assert.match(h, /Vault never merges these unless you say so\./);
  assert.match(h, /data-tt="mergeAll" data-kind="spelling"[^>]*>Merge all 2<\/button>/);
  // Every kind with more than one group has the button.
  const twice = TT.ttReviewHtml(stateWith([...groups, group({ id: 'n2' }), { ...groups[3], id: 't2' }]));
  for (const k of ['spelling', 'same', 'together']) assert.match(twice, new RegExp(`data-kind="${k}"[^>]*>Merge all 2</button>`));
  // "together": Merge is not the main button, it says how many files have both, and shows up to 4 files.
  const card = h.slice(h.indexOf('data-group="t1"'));
  assert.match(card, /class="vault-btn" data-tt="merge"/);
  assert.match(card, /40 files have both tags\./);
  assert.strictEqual((card.match(/data-tt="file"/g) || []).length, 4);
  assert.match(card, /data-tt="file" data-id="7"[^>]*title="Open a\.mp4"/);
  assert.match(card, /Files with both tags/);
  assert.ok(!h.slice(0, h.indexOf('data-group="t1"')).includes('data-tt="file"'), 'no examples on the other kinds');
  // One spelling group: no Merge all.
  assert.doesNotMatch(TT.ttReviewHtml(stateWith(groups.slice(0, 1))), /mergeAll/);
  // A group settled in this window is gone at once, before the server answers again.
  st.hidden = { s1: true };
  assert.ok(!TT.ttReviewHtml(st).includes('data-group="s1"'));
});

test('To review: Load more for a long list, and a note when the server had more than it sent', () => {
  const many = Array.from({ length: TT.TT_PAGE + 5 }, (_, i) => group({ id: `g${i}` }));
  const st = stateWith(many);
  let h = TT.ttReviewHtml(st);
  assert.strictEqual((h.match(/data-group="/g) || []).length, TT.TT_PAGE);
  assert.match(h, /data-tt="more"[^>]*>Load more<\/button>/);
  assert.match(h, /40 of 45 shown/);
  st.shown = TT.TT_PAGE * 2;
  st.data.moreGroups = true;
  h = TT.ttReviewHtml(st);
  assert.strictEqual((h.match(/data-group="/g) || []).length, 45);
  assert.doesNotMatch(h, /data-tt="more"/);
  assert.match(h, /There are more look-alikes than fit in this list\./);
});

test('states: loading, working with progress, empty, no tags, error and locked', () => {
  const fresh = TT.ttNewState();
  assert.match(TT.ttBodyHtml(fresh), /Loading\./);
  assert.match(TT.ttShellHtml(fresh), /data-tt-auto[^>]* disabled/);

  const working = stateWith([]);
  working.data.state = 'working';
  working.data.progress = { done: 1200, total: 50000 };
  assert.match(TT.ttReviewHtml(working), /Looking through your tags/);
  let s = TT.ttStatusHtml(working);
  assert.match(s, /Vault is going through your tags\. 1,200 of 50,000 files checked\./);
  assert.match(s, /role="progressbar"[^>]*aria-valuenow="2"/);
  delete working.data.progress;
  assert.match(TT.ttStatusHtml(working), /tt-bar-busy/);

  // A merge or a split that runs as a job says so, with how far it is.
  const merging = stateWith([group()], { busy: true, job: { running: true, kind: 'merge', done: 500, total: 1000 } });
  s = TT.ttStatusHtml(merging);
  assert.match(s, /Merging\. 500 of 1,000 files checked\./);
  assert.match(s, /aria-valuenow="50"/);
  assert.match(TT.ttStatusHtml(stateWith([], { busy: true, job: { running: true, kind: 'split', done: 1, total: 4 } })), /Splitting\./);
  assert.strictEqual(TT.ttStatusHtml(stateWith([], { busy: true })), '', 'a quick change says nothing');
  assert.match(TT.ttStatusHtml(stateWith([], { busy: true, batch: { done: 3, total: 52 } })), /Merging\. 3 of 52 groups done\./);
  // It comes after the list, so it never pushes the tabs or the list down.
  const shell = TT.ttShellHtml(stateWith([group()]));
  assert.ok(shell.indexOf('data-tt-status') > shell.indexOf('data-tt-body'));
  assert.strictEqual(TT.ttStatusHtml(stateWith([group()])), '');

  assert.match(TT.ttReviewHtml(stateWith([])), /<h4>All tidy<\/h4><p>New look-alikes will show up here after a scan\.<\/p>/);
  const none = stateWith([]);
  none.data.counts.tags = 0;
  assert.match(TT.ttReviewHtml(none), /No tags yet/);

  const err = stateWith([group()], { err: Object.assign(new Error('Could not reach Vault. Is it still running?'), { code: 'NETWORK' }) });
  let h = TT.ttBodyHtml(err);
  assert.match(h, /role="alert"/);
  assert.match(h, /Could not reach Vault\. Is it still running\?/);
  assert.match(h, /data-tt="retry"[^>]*>Try again<\/button>/);
  h = TT.ttBodyHtml(stateWith([], { err: Object.assign(new Error('x'), { status: 423, code: 'VAULT_LOCKED' }) }));
  assert.match(h, /<h4>Vault is locked<\/h4>/);
  assert.match(h, /Unlock it, then try again\./);
});

test('Merged and Kept apart: the mockup\'s lines, Split again, Review again, Load more, empty', () => {
  const st = stateWith([], { tab: 'merged' });
  assert.match(TT.ttBodyHtml(st), /Loading\./);
  st.merges = { loaded: true, err: null, total: 60, list: [
    { id: 4, kind: 'spelling', from: ['beaches'], to: 'beach', files: 22, createdAt: 1 },
    { id: 3, kind: 'user', from: ['outdoors', 'outdoor scene'], to: 'outdoor', files: 1, createdAt: 1 },
  ], finals: new Map([['beach', 'beach'], ['outdoor', 'outdoor']]) };
  let h = TT.ttBodyHtml(st);
  assert.match(h, /<s>beaches<\/s> is now <b>beach<\/b>/);
  assert.match(h, /Merged automatically\. If a scan says beaches again, Vault saves beach\. Changed 22 files\./);
  assert.match(h, /<s>outdoors<\/s>, <s>outdoor scene<\/s> are now <b>outdoor<\/b>/);
  assert.match(h, /Changed 1 file\./);
  assert.match(h, /data-tt="split" data-id="4"[^>]*>Split again<\/button>/);
  assert.match(h, /data-tt="moreMerged"[^>]*>Load more<\/button>/);
  st.merges = { loaded: true, err: null, total: 0, list: [] };
  assert.match(TT.ttBodyHtml(st), /Nothing merged yet\./);

  st.tab = 'apart';
  st.apart = { loaded: true, err: null, shown: TT.TT_PAGE, list: [
    { id: 9, tags: ['city', 'urban'], source: 'user' }, { id: 8, tags: ['beach', 'beaches'], source: 'split' },
  ] };
  h = TT.ttBodyHtml(st);
  assert.match(h, /<b>city, urban<\/b>/);
  assert.match(h, /Vault won't suggest this again\./);
  assert.match(h, /You split these again\./);
  assert.match(h, /data-tt="reopen" data-id="9"[^>]*>Review again<\/button>/);
  st.apart.list = [];
  assert.match(TT.ttBodyHtml(st), /Nothing here yet\. Groups you keep apart are listed here\./);
});

test('All tags: search, tick to merge, the button counts, Load more, merged-into, and the picked group', () => {
  const st = stateWith([], { tab: 'all' });
  st.all.loaded = true;
  st.all.total = 260;
  st.all.list = [{ tag: 'music', files: 310, own: 0 }, { tag: 'city', files: 1203, own: 2 }, { tag: 'urban', files: 77, own: 0 }];
  let h = TT.ttBodyHtml(st);
  assert.match(h, /placeholder="Search tags" aria-label="Search tags"/);
  assert.match(h, /Tick two or more tags to merge them yourself\./);
  assert.match(h, /data-tt="mergePick"[^>]* disabled>Merge<\/button>/);
  assert.match(h, /<span class="tt-list-name">city<\/span><span class="tt-small">1,203<\/span>/);
  assert.match(h, /data-tt="moreAll"[^>]*>Load more<\/button>/);
  st.all.picked.set('urban', 77);
  st.all.picked.set('city', 1203);
  h = TT.ttBodyHtml(st);
  assert.match(h, /data-tt="mergePick"[^>]*>Merge 2 tags<\/button>/);
  assert.doesNotMatch(h, /data-tt="mergePick"[^>]* disabled/);
  assert.strictEqual((h.match(/ checked/g) || []).length, 2);
  // The picked group: most used first, and that name stays.
  const g = TT.ttMineGroup(st, st.all.picked);
  assert.strictEqual(g.kind, 'mine');
  assert.strictEqual(g.keep, 'city');
  assert.deepStrictEqual(g.tags.map(t => t.tag), ['city', 'urban']);
  assert.match(g.id, /^mine-\d+$/);
  // A search for a name that was merged away says where it went.
  st.all.q = 'Beaches';
  st.all.list = [];
  st.all.mergedInto = 'beach';
  h = TT.ttAllListHtml(st);
  assert.match(h, /<b>beaches<\/b> was merged into <b>beach<\/b>\./);
  assert.match(h, /No tag matches\./);
});

test('nothing a library holds reaches the page unescaped: tags, new names, file names, search text', () => {
  const g = group({ id: 'h1', kind: 'together', keep: HOSTILE, both: 3,
    tags: [{ tag: HOSTILE, files: 5 }, { tag: `${HOSTILE}2`, files: 2 }], examples: [{ id: 3, filename: HOSTILE }] });
  const st = stateWith([g], { ui: { h1: { keep: null, custom: `${HOSTILE}3`, out: [], naming: true } } });
  st.mine = [group({ id: 'mine-1', kind: 'mine', keep: HOSTILE, tags: [{ tag: HOSTILE, files: 5 }, { tag: 'b', files: 1 }] })];
  st.merges = { loaded: true, err: null, total: 1, list: [{ id: 1, kind: 'user', from: [HOSTILE], to: HOSTILE, files: 2 }] };
  st.apart = { loaded: true, err: null, shown: 40, list: [{ id: 1, tags: [HOSTILE, 'b'], source: 'user' }] };
  st.all.loaded = true;
  st.all.q = HOSTILE;
  st.all.mergedInto = HOSTILE;
  st.all.list = [{ tag: HOSTILE, files: 1, own: 0 }];
  st.all.picked.set(HOSTILE, 1);
  const pages = [];
  for (const tab of ['review', 'merged', 'apart', 'all']) { st.tab = tab; pages.push(TT.ttBodyHtml(st)); }
  pages.push(TT.ttBodyHtml(stateWith([], { err: new Error(HOSTILE) })));
  for (const h of pages) {
    assert.ok(!h.includes('<img src=x'), 'no raw tag');
    assert.ok(!/onerror=alert\(1\)>"/.test(h), 'no raw quote after the tag');
    assert.ok(h.includes('&lt;img src=x onerror=alert(1)&gt;&quot;Bad&quot;&amp;&#39;'), 'the escaped text is there');
  }
  assert.strictEqual(TT.ttEsc(HOSTILE), '&lt;img src=x onerror=alert(1)&gt;&quot;Bad&quot;&amp;&#39;');
  // The Undo toast is given HTML (selection.js showUndoToast): its text goes through ttEsc.
  assert.match(read('player-lib', 'tag-tidy.js'), /showUndoToast\(ttEsc\(msg\)/);
});

test('the calls are the server\'s routes, and Undo goes by the server\'s token, last change first', async () => {
  const src = read('player-lib', 'tag-tidy.js');
  const routes = read('server', 'tags-routes.js');
  for (const [client, server] of [
    ["'/api/tags/tidy'", "router.get('/tags/tidy'"], ["'/api/tags/merge'", "router.post('/tags/merge'"],
    ['/api/tags/merges?offset=', "router.get('/tags/merges'"], ['/api/tags/merges/${', "router.post('/tags/merges/:id/split'"],
    ["'/api/tags/apart'", "router.post('/tags/apart'"], ["'/api/tags/apart/remove'", "router.post('/tags/apart/remove'"],
    ['/api/tags?limit=', "router.get('/tags'"], ["'/api/tags/job'", "router.get('/tags/job'"],
    ["'/api/tags/settings'", "router.post('/tags/settings'"],
    ["'/api/tags/undo'", "router.post('/tags/undo'"],
  ]) {
    assert.ok(src.includes(client), `page calls ${client}`);
    assert.ok(routes.includes(server), `server has ${server}`);
  }
  assert.match(src, /mergeTagSpellings: on/);
  // After tags changed: the grid reads again and the open file's tags are told.
  assert.match(src, /Library\.invalidateRows\(\)/);
  assert.match(src, /applyFilters\(\{ keepPage: true \}\)/);
  assert.match(src, /new CustomEvent\('vault:tags-changed'\)/);

  // Undo never rebuilds the rules by hand (a split, a merge, lifting a kept-apart): only the token.
  const undoBlock = src.slice(src.indexOf('async function ttUndoTokens'), src.indexOf('/* ── The window'));
  assert.doesNotMatch(undoBlock, /\/split|\/api\/tags\/merge'|apart\/remove/);
  assert.doesNotMatch(src, /ttUndoMerges/);

  const calls = [];
  const realFetch = global.fetch;
  global.fetch = async (url, init = {}) => {
    calls.push(`${init.method} ${url}${init.body ? ` ${init.body}` : ''}`);
    return { ok: true, status: 200, json: async () => ({ files: 3 }) };
  };
  try {
    await TT.ttUndoTokens(['t1', 't2', 't3'], null);
  } finally { global.fetch = realFetch; }
  assert.deepStrictEqual(calls, [
    'POST /api/tags/undo {"token":"t3"}',
    'POST /api/tags/undo {"token":"t2"}',
    'POST /api/tags/undo {"token":"t1"}',
  ]);

  // Too late (the rules changed since): the server's sentence is what is shown, and the rest is not tried.
  const seen = [];
  global.fetch = async (url, init = {}) => {
    seen.push(init.body);
    return { ok: false, status: 409, json: async () => ({ error: 'These tags changed since. Undo is no longer possible.', code: 'UNDO_STALE' }) };
  };
  try {
    await assert.rejects(TT.ttUndoTokens(['t1', 't2'], null),
      (e) => e.status === 409 && e.code === 'UNDO_STALE' && e.message === 'These tags changed since. Undo is no longer possible.');
  } finally { global.fetch = realFetch; }
  assert.deepStrictEqual(seen, ['{"token":"t2"}']);
  // Every change that can be undone offers it from the token in its answer.
  for (const re of [/if \(r\.undo\) tokens\.push\(r\.undo\)/, /ttUndo\(\[made\.undo\]/, /ttUndo\(\[out\.undo\], 'Merged again'\)/, /ttUndo\(\[out\.undo\], 'Kept apart again'\)/]) assert.match(src, re);
  // The toast names what files really got (the merge answer's keep).
  assert.match(src, /typeof r\.keep === 'string' && r\.keep \? r\.keep : j\.keep/);
});

test('a typed name: new, already a tag with its files, or merged away earlier with the name files get', async () => {
  const g = group();
  const ui = (over) => ({ keep: null, custom: 'city', out: [], naming: false, ...over });
  assert.match(TT.ttChipsHtml(g, ui({})), />city<span class="tt-n">checking<\/span>/);
  assert.match(TT.ttChipsHtml(g, ui({ info: { name: 'city', isNew: true } })), /<span class="tt-n">new name<\/span>/);
  const have = TT.ttChipsHtml(g, ui({ info: { name: 'city', files: 47 } }));
  assert.match(have, /<span class="tt-n">already a tag, 47 files<\/span>/);
  assert.doesNotMatch(have, /new name/);
  const gone = ui({ custom: 'sunsets', info: { name: 'sunsets', into: 'sunset' } });
  assert.match(TT.ttChipsHtml(g, gone), /<span class="tt-n">merged into sunset earlier<\/span>/);
  assert.strictEqual(TT.ttFinalOf(g, gone), 'sunset');
  assert.match(TT.ttSaysHtml(g, gone), /will become <b>sunset<\/b>\. Changes up to 696 files\. <b>sunsets<\/b> was merged into <b>sunset<\/b> earlier, so files get <b>sunset<\/b>\./);
  // What was looked up for another name says nothing about this one; a failed lookup claims nothing.
  assert.match(TT.ttChipsHtml(g, ui({ info: { name: 'other', files: 3 } })), /checking/);
  assert.doesNotMatch(TT.ttChipsHtml(g, ui({ info: { name: 'city' } })), /tt-m-new">city<span/);
  const hostile = TT.ttChipsHtml(g, ui({ custom: 'x', info: { name: 'x', into: HOSTILE } })) + TT.ttSaysHtml(g, ui({ custom: 'x', info: { name: 'x', into: HOSTILE } }));
  assert.ok(!hostile.includes('<img'), 'the name it became is escaped');

  const realFetch = global.fetch;
  const urls = [];
  const answer = (body) => { global.fetch = async (url) => { urls.push(String(url)); return { ok: true, status: 200, json: async () => body }; }; };
  try {
    answer({ total: 2, tags: [{ tag: 'city lights', files: 9 }, { tag: 'city', files: 47 }] });
    assert.deepStrictEqual(await TT.ttLookupName('city'), { name: 'city', files: 47 });
    assert.strictEqual(urls[0], '/api/tags?limit=200&offset=0&q=city');
    answer({ total: 1, tags: [{ tag: 'city lights', files: 9 }] });
    assert.deepStrictEqual(await TT.ttLookupName('city'), { name: 'city', isNew: true });
    answer({ total: 0, tags: [], mergedInto: 'beach' });
    assert.deepStrictEqual(await TT.ttLookupName('sunset'), { name: 'sunset', into: 'beach' });
    global.fetch = async () => ({ ok: false, status: 500, json: async () => ({}) });
    assert.deepStrictEqual(await TT.ttLookupName('city'), { name: 'city' });
  } finally { global.fetch = realFetch; }
});

test('Merged: a chain of merges names the name files get today, never the middle of the chain', async () => {
  const st = stateWith([], { tab: 'merged' });
  st.merges = { list: [{ id: 3, kind: 'user', from: ['close up'], to: 'macro', files: 12 }, { id: 4, kind: 'user', from: ['macro'], to: 'macro shot', files: 0 }], total: 2, loaded: true, err: null, finals: new Map() };
  // Not known yet: no promise about a later scan at all.
  assert.doesNotMatch(TT.ttMergedHtml(st), /If a scan says/);
  const realFetch = global.fetch;
  const urls = [];
  global.fetch = async (url) => {
    urls.push(String(url));
    return { ok: true, status: 200, json: async () => (String(url).endsWith('q=macro') ? { total: 0, tags: [], mergedInto: 'macro shot' } : { total: 1, tags: [] }) };
  };
  try { await TT.ttLoadFinals(st); } finally { global.fetch = realFetch; }
  assert.deepStrictEqual(urls.sort(), ['/api/tags?limit=1&q=macro', '/api/tags?limit=1&q=macro%20shot']);
  const h = TT.ttMergedHtml(st);
  assert.match(h, /<b>macro<\/b> was later merged into <b>macro shot<\/b>\. If a scan says close up again, Vault saves macro shot\./);
  assert.match(h, /If a scan says macro again, Vault saves macro shot\./);
  assert.doesNotMatch(h, /Vault saves macro\./);
  // A name the server sends with the row is used as it is.
  assert.strictEqual(TT.ttMergeFinal({ to: 'a', final: 'c' }, new Map([['a', 'b']])), 'c');
});

test('All tags: the ticked tags show above the list with a way to untick each, also when a search hides their rows', () => {
  const st = stateWith([], { tab: 'all' });
  st.all.loaded = true;
  st.all.q = 'zed';
  st.all.list = [{ tag: 'zed1', files: 4 }];
  assert.strictEqual(TT.ttPickedHtml(st), '');
  st.all.picked.set('forest', 24000);
  st.all.picked.set(HOSTILE, 2);
  const h = TT.ttAllHtml(st);
  assert.match(h, /<div data-tt-picked><div class="tt-picked" role="group" aria-label="Ticked tags">/);
  assert.match(h, /forest<span class="tt-n">24,000<\/span>/);
  assert.match(h, /data-tt="unpick" data-t="forest" data-k="unpick\|forest" aria-label="Untick forest"/);
  assert.ok(h.indexOf('data-tt-picked') < h.indexOf('data-tt-all-list'), 'above the list');
  assert.ok(!h.includes('<img'), 'a ticked name is escaped');
  assert.match(h, />Merge 2 tags</);
});

test('focus and the lock: tabs and Load more keep the focus in the window, and a lock closes it', () => {
  const src = read('player-lib', 'tag-tidy.js');
  // The tabs are drawn again with the list: the pressed tab is remembered like a button in the list.
  assert.match(src, /if \(act && \(body\.contains\(act\) \|\| tabs\.contains\(act\)\)\)/);
  assert.match(src, /ttFocusNew\(st, '\[data-tt-pick\]', had\)/);
  assert.match(src, /ttFocusNew\(st, '\.tt-card\.tt-g', had\)/);
  // Opened from a file's tags: the link is found again when the window closes.
  assert.match(src, /typeof opts\.focusBack === 'function'/);
  assert.match(read('player-lib', 'media-tags.js'), /window\.openTagTidy\(\{\s*focusBack:/);
  assert.match(src, /window\.closeTagTidy = closeTagTidy/);
  const lock = read('player-lib', 'vault-ui.js');
  const body = lock.slice(lock.indexOf('function enterLockedUi'), lock.indexOf('/* ── Shared pieces', lock.indexOf('function enterLockedUi')));
  assert.match(body, /window\.closeTagTidy\(\)/);
  assert.match(body, /MediaTags\.clear\(\)/);
  assert.match(body, /getElementById\('undoToast'\)/);
  assert.match(body, /getElementById\('toast'\)/);
  assert.ok(body.indexOf('closeTagTidy') < body.indexOf('showLockOverlay()'), 'before the lock screen shows');
  // Switching the checkbox on waits for the merges and shows them going.
  assert.match(src, /if \(out\.autoSpelling\) await ttFollowSpelling\(st, tick\)/);
  assert.match(TT.ttStatusHtml(Object.assign(stateWith([]), { job: { running: true, kind: 'spelling', done: 0, total: 0 } })), /Merging spelling differences\./);
});

test('errors from the server: a locked vault, something gone, and words a person can use', async () => {
  const realFetch = global.fetch;
  const answer = (status, body) => { global.fetch = async () => ({ ok: status < 400, status, json: async () => body }); };
  try {
    answer(423, { error: 'Vault is locked. Unlock it first.', code: 'VAULT_LOCKED' });
    await assert.rejects(TT.ttApi('GET', '/api/tags/tidy'), (e) => e.status === 423 && e.code === 'VAULT_LOCKED' && /locked/.test(e.message));
    answer(404, { error: 'That merge is no longer there.', code: 'NOT_FOUND' });
    await assert.rejects(TT.ttApi('POST', '/api/tags/merges/1/split'), (e) => e.message === 'That is no longer there.');
    answer(400, { error: 'Pick at least two different tags to merge.', code: 'NOTHING_TO_MERGE' });
    await assert.rejects(TT.ttApi('POST', '/api/tags/merge', {}), (e) => e.message === 'Pick at least two different tags to merge.');
    answer(400, { error: 'q must be a short text', code: 'BAD_QUERY' });
    await assert.rejects(TT.ttApi('GET', '/api/tags?q=x'), (e) => e.message === 'Something went wrong with the tags. Try again.');
    answer(500, { error: 'SQLITE_BUSY: database is locked' });
    await assert.rejects(TT.ttApi('GET', '/api/tags'), (e) => !/SQLITE/.test(e.message));
    global.fetch = async () => { throw new TypeError('Failed to fetch'); };
    await assert.rejects(TT.ttApi('GET', '/api/tags'), (e) => e.message === 'Could not reach Vault. Is it still running?');
  } finally { global.fetch = realFetch; }
});

test('copy and looks: no long dashes, no pills, theme colours only, phone width handled', () => {
  const js = read('player-lib', 'tag-tidy.js');
  const css = read('css', 'tag-tidy.css');
  for (const [name, text] of [['tag-tidy.js', js], ['tag-tidy.css', css]]) {
    assert.ok(!/[\u2013\u2014]/.test(text), `${name} has no long dash`);
  }
  // Rounded rectangles: every radius is 6px or less (corner lists like "6px 6px 0 0" included).
  for (const m of css.matchAll(/border-radius:\s*([^;]+);/g)) {
    for (const part of m[1].trim().split(/\s+/)) {
      assert.match(part, /^(0|[1-6]px)$/, `border-radius ${m[1]}`);
    }
  }
  // Colours come from the theme (css/variables.css): no hex or rgb() of its own.
  assert.doesNotMatch(css.replace(/\/\*[\s\S]*?\*\//g, ''), /#[0-9a-fA-F]{3,8}\b|rgba?\(/);
  assert.match(css, /@media \(max-width: 620px\)/);
  assert.match(css, /prefers-reduced-motion/);
  // The app's toasts show above the window, and a file opened from an example hides it meanwhile.
  assert.match(css, /body\.tt-open \.undo-toast, body\.tt-open #toast \{ z-index: 9600; \}/);
  assert.match(css, /\.vault-modal-overlay\.tt-peek \{ display: none; \}/);
});
