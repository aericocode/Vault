/**
 * Import from Stash, the page side (player-lib/stash-import.js, css/stash-import.css):
 * the Settings row and its search entry, the files wired into the page, the
 * Add options matching the server's keys exactly, plain words for every job
 * state and phase, no long dashes, and that nothing from a Stash library
 * (paths, tag, studio, group and filter names, reasons) reaches the page
 * unescaped.
 */

require('./helpers/no-real-lm');   // never the user's own LM Studio
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');
const SI = require('../player-lib/stash-import.js');
const { KINDS } = require('../lib/stash/decide');

const HOSTILE = '<img src=x onerror=alert(1)>"Bad"&';

/** A Look as lib/stash/plan.js builds it. */
function lookFixture(over = {}) {
  return {
    stash: { name: 'stash-go.sqlite', kind: 'database', schema: 85, newer: false, pictures: 'filesystem' },
    scenes: { total: 24, matched: 7, byPath: 5, byMapping: 1, byHash: 1, notInVault: 17, withoutFile: 0, files: 8 },
    images: { total: 10, matched: 0, byPath: 0, byMapping: 0, byHash: 0, notInVault: 10, withoutFile: 0, files: 0 },
    mappings: [{ from: '/data/media', to: 'D:\\Media', votes: 6 }],
    hashed: 2,
    notInVault: { count: 27, folders: [{ folder: 'D:\\Media\\wall', count: 20 }, { folder: HOSTILE, count: 1 }], moreFolders: 3,
      addable: 20, unsupported: 1, missing: 2, unreachable: 4, unreachableFolders: [{ folder: HOSTILE, count: 4 }], moreUnreachable: 0 },
    handMappings: [],
    would: { files: 8, detailsNote: 5, tagsNote: 5, rating: 6, views: 2, plays: 4, resume: 1, finishers: 1, finishes: 2, studio: 3 },
    topTags: [{ name: 'PMV', files: 4 }, { name: HOSTILE, files: 2 }],
    quickNotes: { new: 2, names: ['PMV', HOSTILE] },
    studios: { used: 3, new: 3, existing: 0, newNames: [HOSTILE] },
    groups: { count: 1, names: [HOSTILE] },
    savedFilters: { fit: [{ name: 'Long ones' }], noFit: [{ name: HOSTILE, reason: `${HOSTILE} reason` }] },
    people: { performers: 4, withFiles: 4, links: 8 },
    ...over,
  };
}

const ZERO_WOULD = { files: 8, detailsNote: 0, tagsNote: 0, rating: 0, views: 0, plays: 0, resume: 0, finishers: 0, finishes: 0, studio: 0 };

test('settings: the Import from Stash row on Library and files, its button and its search entry', () => {
  const settings = read('player-lib', 'settings.js');
  const lib = settings.slice(settings.indexOf('function RENDERERS_library'), settings.indexOf('/* ── The playback check'));
  assert.match(lib, /sfind: 'stashImport'/);
  assert.match(lib, /title: 'Import from Stash'/);
  assert.match(lib, /data-stash-import-open>Import from Stash<\/button>/);
  const wire = settings.slice(settings.indexOf('function wireLibrarySection'), settings.indexOf('function wireLibrarySection') + 2500);
  assert.match(wire, /\[data-stash-import-open\]/);
  assert.match(wire, /stashImportOpen\(\)/);
  const search = read('player-lib', 'settings-search.js');
  const line = search.slice(search.indexOf("id: 'stashImport'") - 40, search.indexOf("id: 'stashImport'") + 600);
  assert.match(line, /page: 'library', id: 'stashImport', label: 'Import from Stash'/);
  assert.match(line, /'stash'/);
  assert.match(line, /'import'/);
});

test('page: the script and stylesheet are loaded where the people pack ones are', () => {
  const page = read('db-viewer.html');
  const at = (s) => { const i = page.indexOf(s); assert.ok(i > 0, `${s} is on the page`); return i; };
  assert.ok(at('href="./css/stash-import.css"') > at('href="./css/share.css"'));
  const script = at('src="./player-lib/stash-import.js"');
  assert.ok(script > at('src="./player-lib/share-ui.js"'), 'after share-ui.js (shareModal)');
  assert.ok(script > at('src="./player-lib/settings-kit.js"'));
  assert.ok(script < at('src="./player-lib/settings.js"'), 'before settings.js');
  // The exe build ships whole folders (tools/sea/build-app.js CLIENT_ASSETS): nothing to list.
  assert.match(read('tools', 'sea', 'build-app.js'), /CLIENT_ASSETS = \['db-viewer\.html', 'css', 'player-lib', 'images'\]/);
  // Every place that names peoplepack's files names these too.
  for (const f of ['db-viewer.html']) {
    const s = read(f);
    assert.strictEqual(s.includes('peoplepack.js'), s.includes('stash-import.js'), f);
    assert.strictEqual(s.includes('peoplepack.css'), s.includes('stash-import.css'), f);
  }
});

test('add: the options sent are exactly the server keys, every one true or false', () => {
  assert.deepStrictEqual([...SI.SI_OPTION_KEYS].sort(), [...KINDS].sort());
  const rows = SI.siRows(lookFixture());
  const all = SI.siOptions(rows);
  assert.deepStrictEqual(Object.keys(all).sort(), [...KINDS].sort());
  assert.ok(Object.values(all).every(v => v === true), 'everything with something to bring is on by default');
  // One tick covers views, resume points and finishers together.
  const off = SI.siOptions(rows, { views: false, filters: false });
  assert.strictEqual(off.views, false);
  assert.strictEqual(off.resume, false);
  assert.strictEqual(off.finishers, false);
  assert.strictEqual(off.savedSearches, false);
  assert.strictEqual(off.rating, true);
  // Rows with nothing to bring are sent off.
  const zero = SI.siOptions(SI.siRows(lookFixture({ would: ZERO_WOULD })));
  assert.strictEqual(zero.detailsNote, false);
  assert.strictEqual(zero.rating, false);
  assert.strictEqual(zero.views, false);
  assert.strictEqual(zero.people, true);
  // The page sends them as { options } to the route.
  assert.match(read('player-lib', 'stash-import.js'), /siApi\('POST', '\/api\/stash\/apply', \{ options: opts \}\)/);
});

test('look: counts, the moved files, the mapping, the folders not in Vault, a row per kind, the promise line', () => {
  const html = SI.siLookHtml(lookFixture());
  assert.match(html, /<b>7<\/b><span>Stash scenes and images found in your library/);
  assert.match(html, /They are 8 files in Vault: a Stash scene can have more than one file\./);
  assert.match(html, /<b>2<\/b><span>of those found under a new name or folder/);
  assert.match(html, /<b>27<\/b><span>not in Vault yet/);
  assert.match(html, /Videos and images counted separately/);
  assert.match(html, /Stash's <code>\/data\/media<\/code> is your <code>D:\\Media<\/code>\./);
  assert.match(html, /27 files are in Stash but not in Vault yet\./);
  assert.match(html, /20 of them are on this computer\./);
  assert.match(html, /data-si-addmissing>Add them to Vault</);
  assert.match(html, /No AI scan runs now\./);
  assert.ok(!/close this window/i.test(html), 'no close-the-window instruction any more');
  assert.match(html, /And 3 more folders\./);
  for (const t of ['Notes and details', 'Ratings', 'Views, resume points and finishers', 'Tags', 'Also add my 2 most used tags as quick notes',
    'People', 'Studios', 'Groups as collections', 'Saved filters']) assert.ok(html.includes(t), t);
  assert.match(html, /1 of 2 fit and become saved searches\./);
  assert.match(html, /See the one that does not fit/);
  assert.match(html, /4 views, 1 resume point, 2 finishers/);
  assert.ok(html.includes('Vault never replaces a rating, note or studio you already set. Your Stash library is only read, never changed.'));
  assert.ok(!html.includes('newer than Vault'));
  assert.match(SI.siLookHtml(lookFixture({ stash: { newer: true } })), /This Stash is newer than Vault knows\. Vault tries anyway/);
  // No images: no split.
  assert.ok(!SI.siLookHtml(lookFixture({ images: { total: 0 } })).includes('Videos and images counted separately'));
  // People new / existing when the Look has them, and without them.
  assert.match(SI.siLookHtml(lookFixture({ people: { performers: 4, withFiles: 4, links: 8, new: 3, existing: 1 } })), /3 new, 1 you already have\./);
  assert.match(html, /Each person is linked to their files\./);
});

test('look: a row with nothing to bring is greyed, unticked and says so; a re-run look says it is all there', () => {
  const html = SI.siLookHtml(lookFixture({ would: ZERO_WOULD, quickNotes: { new: 0, names: [] }, studios: { used: 3, new: 0, existing: 3 },
    groups: { count: 0 }, savedFilters: { fit: [], noFit: [] }, people: { performers: 0, withFiles: 0, links: 0 } }));
  assert.match(html, /Everything from this Stash is already in Vault\./);
  assert.strictEqual((html.match(/Nothing to bring/g) || []).length, 9);
  assert.strictEqual((html.match(/ disabled>/g) || []).length, 9);
  assert.ok(!html.includes(' checked'));
  assert.match(SI.siLookHtml(lookFixture({ scenes: { total: 3, matched: 0 }, images: { total: 0, matched: 0 }, notInVault: { count: 3, addable: 0, unreachable: 3 } })), /None of the files in this Stash are in Vault yet/);
  assert.match(SI.siLookHtml(lookFixture({ scenes: { total: 3, matched: 0 }, images: { total: 0, matched: 0 }, notInVault: { count: 3, addable: 3 } })), /Add the files to Vault first\. Then Add to my library brings in their notes, ratings, views, people, studios and groups\./);
});

test('look and add: nothing from Stash reaches the page unescaped', () => {
  const look = SI.siLookHtml(lookFixture({ mappings: [{ from: HOSTILE, to: HOSTILE, votes: 2 }] }));
  const found = SI.siFoundHtml([{ index: 0, name: HOSTILE, path: `C:\\${HOSTILE}\\stash-go.sqlite`, size: 10, modified: '2026-12-08T10:00:00Z' },
    { index: 1, name: 'b', path: '/home/x/.stash/stash-go.sqlite', size: 10, modified: 'nonsense' }]);
  const done = SI.siDoneHtml({ state: 'done', result: { files: 1, savedSearches: { added: 0, already: [HOSTILE] } } });
  const failed = SI.siDoneHtml({ state: 'failed', error: { code: 'STASH_FAILED', message: HOSTILE }, result: null });
  for (const [name, html] of Object.entries({ look, found, done, failed })) {
    assert.ok(!html.includes('<img'), `${name}: no raw markup`);
    assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;&quot;Bad&quot;&amp;'), `${name}: shown as text`);
  }
});

test('open: found once, found several times (pick one), not found, still looking; the hint', () => {
  const one = SI.siFoundHtml([{ index: 0, name: 'stash-go.sqlite', path: 'C:\\Users\\me\\.stash\\stash-go.sqlite', size: 716800, modified: '2026-12-08T15:54:17Z' }]);
  assert.match(one, /Found Stash on this computer</);
  assert.match(one, /In C:\\Users\\me\\.stash, 700 KB, last changed/);
  assert.match(one, /data-si-use>Use this Stash</);
  const two = SI.siFoundHtml([{ index: 0, name: 'a.sqlite', path: '/a/a.sqlite' }, { index: 1, name: 'b.sqlite', path: '/b/b.sqlite' }], 1);
  assert.match(two, /Found Stash on this computer 2 times/);
  assert.strictEqual((two.match(/type="radio"/g) || []).length, 2);
  assert.match(two, /value="1" checked/);
  assert.match(SI.siFoundHtml([]), /Vault did not find Stash on this computer\./);
  assert.match(SI.siFoundHtml(null), /Looking for Stash on this computer\./);
  const open = SI.siOpenHtml();
  assert.match(open, /data-si-pick>Choose a file</);
  assert.match(open, /stash-go\.sqlite/);
  assert.match(open, /Settings, Tasks and press Download backup/);
  assert.strictEqual(SI.siFolderOf('C:\\a\\b.sqlite'), 'C:\\a');
  assert.strictEqual(SI.siFolderOf('/home/x/.stash/stash-go.sqlite'), '/home/x/.stash');
});

test('every job phase and state has plain words', () => {
  const doc = read('lib', 'stash', 'job.js');
  const phases = /phase\s+(reading[\s\S]*?)\n \*\s{3}added\s/.exec(doc)[1].replace(/\*/g, ' ').split(/[\s|]+/).filter(Boolean);
  assert.ok(phases.length >= 11, phases.join(','));
  for (const p of phases) assert.ok(SI.SI_PHASES[p], `phase ${p}`);
  assert.strictEqual(SI.siPhaseText({ state: 'looking', phase: 'hashing', progress: { done: 3, total: 10 } }).text,
    'Looking for files that were renamed or moved: 3 of 10.');
  assert.strictEqual(SI.siPhaseText({ state: 'looking', phase: 'hashing', progress: { done: 3, total: 10 } }).pct, 30);
  assert.strictEqual(SI.siPhaseText({ state: 'opening', phase: 'reading', progress: { done: 0, total: 0 } }).pct, null);
  // Add stopped: done with something, done with nothing, canceled, locked, failed.
  assert.match(SI.siDoneHtml({ state: 'done', result: { files: 2, ratings: 2 } }), /2 files got something new\./);
  assert.match(SI.siDoneHtml({ state: 'done', result: { files: 0, people: null } }), /Nothing new to add\./);
  const canceled = SI.siDoneHtml({ state: 'canceled', error: null, result: { files: 3 } });
  assert.match(canceled, /Stopped\. Nothing is lost: what was added so far stays\. Run it again and it carries on/);
  assert.match(canceled, /Added before it stopped:/);
  assert.match(SI.siDoneHtml({ state: 'canceled', error: { code: 'VAULT_LOCKED', message: 'Vault was locked, so the import stopped.' } }),
    /Vault was locked, so the import stopped\. Nothing is lost/);
  assert.match(SI.siDoneHtml({ state: 'failed', error: { code: 'STASH_FAILED', message: 'Something went wrong while importing from Stash. See the server log.' } }),
    /See the server log\. Nothing is lost.*carries on/);
  // A Look that stopped, an import closed elsewhere, a lock while polling.
  const src = read('player-lib', 'stash-import.js');
  for (const s of ['Stopped. Nothing was changed.', 'The import was closed, maybe in another window. Open it again.',
    'Vault was locked, so the import stopped.', 'The file picker was open for a long time, so Vault closed it. Choose a file again.',
    'Another window started an import from Stash.']) assert.ok(src.includes(s), s);
});

test('add: the summary from the result, people as an object or null, skipped saved searches', () => {
  const r = {
    files: 6, detailsNotes: { added: 5, updated: 1 }, tagsNotes: { added: 5, updated: 0 }, ratings: 6,
    views: { files: 2, plays: 4 }, resume: 1, finishers: { files: 1, count: 2 },
    studios: { created: 3, reused: 0, skipped: 0, files: 3, pictures: 1, picturesFailed: 0 },
    quickNotes: 5, collections: { created: 1, updated: 0, files: 2, folder: true },
    savedSearches: { added: 2, already: ['Old one'] }, gone: 1, canceled: false,
    people: { created: 4, reused: 1, leftOut: 0, links: { added: 8, already: 0 }, pictures: { added: 1, failed: 0 } },
  };
  const lines = SI.siResultLines(r);
  for (const l of ['6 files got something new.', '5 notes with titles, details and markers.', '1 details note brought up to date with Stash.',
    '5 notes with tags.', '6 ratings.', '4 views on 2 files.', '1 resume point.', '2 finishers on 1 file.', '3 new studios.',
    '3 files put in a studio.', '1 studio picture.', '4 new people.', '1 person you already had, linked to more files.',
    '8 links between people and files.', '1 picture of people.', '1 collection made from groups, in the Stash groups folder.',
    '2 saved searches.', '5 quick notes.']) assert.ok(lines.includes(l), l);
  assert.ok(!lines.some(l => /^0 /.test(l)), 'no zero lines');
  assert.deepStrictEqual(SI.siSkippedLines(r), ['You already have saved searches called Old one, so those were left alone.',
    '1 file was no longer in Vault, so it was skipped.']);
  assert.deepStrictEqual(SI.siResultLines({ ...r, people: null }).filter(l => /people|person/.test(l)), []);
  // A re-run that adds nothing: one plain line, no wall of zeros.
  const again = SI.siDoneHtml({ state: 'done', result: { files: 0, detailsNotes: { added: 0, updated: 0 }, savedSearches: { added: 0, already: ['Old one'] }, people: { created: 0, reused: 0, links: { added: 0, already: 8 }, pictures: { added: 0, failed: 0 } } } });
  assert.match(again, /Nothing new to add\. Everything from this Stash is already in your library\./);
  assert.ok(!/\b0 /.test(again));
});

test('server errors are shown in the server\'s own words; a lock says unlock', async () => {
  const realFetch = global.fetch;
  try {
    global.fetch = async () => ({ ok: false, status: 409, json: async () => ({ error: 'A file picker is already open. It may be behind this window.' }) });
    await assert.rejects(SI.siApi('POST', '/api/stash/pick', {}), { message: 'A file picker is already open. It may be behind this window.' });
    global.fetch = async () => ({ ok: false, status: 400, json: async () => ({ error: 'This file is not a Stash library.', code: 'STASH_NOT_STASH' }) });
    await assert.rejects(SI.siApi('POST', '/api/stash/open', { from: 'picked' }), { code: 'STASH_NOT_STASH', message: 'This file is not a Stash library.' });
    global.fetch = async () => ({ ok: false, status: 423, json: async () => ({ error: 'locked', code: 'VAULT_LOCKED' }) });
    await assert.rejects(SI.siApi('GET', '/api/stash/job'), { message: 'Vault is locked. Unlock it first.' });
    global.fetch = async () => { throw new Error('down'); };
    await assert.rejects(SI.siApi('GET', '/api/stash/job'), { message: 'Could not reach Vault. Is it still running?' });
  } finally { global.fetch = realFetch; }
});

test('Linux fallback: Vault\'s own browser shows every file, so a backup named stash-go.sqlite.<date>_<time> shows', () => {
  const src = read('player-lib', 'stash-import.js');
  assert.match(src, /vaultFsPicker\.fromReply\(\{ \.\.\.r, ext: '' \}, \{ kind: 'stash' \}\)/);
  assert.match(src, /siApi\('POST', '\/api\/stash\/pick', \{ path: p \}\)/);
  assert.match(read('player-lib', 'fs-picker.js'), /stash: \{ mode: 'file', title: 'Choose your Stash library'/);
});

test('plain words: no long dashes in the new files or the new Settings lines; badges are not pills', () => {
  const files = [read('player-lib', 'stash-import.js'), read('css', 'stash-import.css')];
  const settings = read('player-lib', 'settings.js');
  files.push(settings.slice(settings.indexOf("sfind: 'stashImport'"), settings.indexOf("sfind: 'stashImport'") + 500));
  const search = read('player-lib', 'settings-search.js');
  files.push(search.slice(search.indexOf("id: 'stashImport'"), search.indexOf("id: 'stashImport'") + 500));
  for (const s of files) assert.ok(!/[\u2013\u2014]/.test(s), 'no en or em dash');
  const css = read('css', 'stash-import.css');
  assert.ok(!/border-radius:\s*(999|50%)/.test(css), 'no pill shapes');
  assert.ok(!/#[0-9a-f]{3,8}\b|rgba?\(/i.test(css.replace(/\/\*[\s\S]*?\*\//g, '')), 'theme colours only');
});

test('not in Vault yet: on this computer or not, folders placed by hand and how they fit, after an add, all escaped', () => {
  const all = SI.siMissingHtml({ count: 34, addable: 34, unreachable: 0, folders: [] }, [], null);
  assert.match(all, /All of them are on this computer\./);
  assert.match(all, /Add them to Vault/);
  assert.ok(!all.includes('data-si-where'));
  const docker = SI.siMissingHtml({ count: 34, addable: 0, unreachable: 34, unreachableFolders: [{ folder: '/data/media', count: 30 }, { folder: HOSTILE, count: 4 }], moreUnreachable: 2 }, [], null);
  assert.ok(!docker.includes('data-si-addmissing'), 'nothing to add yet');
  assert.match(docker, /They are in Stash folders that are not on this computer\. That happens when Stash runs in Docker or on another computer\./);
  assert.match(SI.siMissingHtml({ count: 10, addable: 6, unreachable: 4, unreachableFolders: [] }, [], null), /4 of them are in Stash folders that are not on this computer\./);
  assert.strictEqual((docker.match(/data-si-where="\d"/g) || []).length, 2);
  assert.match(docker, /data-si-where="0">Where is this folder\?</);
  assert.match(docker, /data-si-type="1">Type the path</);
  assert.match(docker, /And 2 more folders\./);
  assert.match(docker, /placeholder="D:\\Media"/);
  const fit = SI.siMissingHtml({ count: 2, addable: 0, missing: 2, unreachable: 0 }, [{ from: '/data/media', to: 'D:\\Media', found: 412, total: 430 }], null);
  assert.match(fit, /Stash's <code>\/data\/media<\/code> is your <code>D:\\Media<\/code>\. <b>412 of 430 files found there\.<\/b>/);
  assert.match(fit, /data-si-change="0">Change</);
  assert.match(fit, /data-si-forget="0">Forget</);
  assert.match(fit, /2 files were not found where Stash keeps them\. They were deleted or moved\./);
  const wrong = SI.siMissingHtml({ count: 30, addable: 0, unreachable: 30, unreachableFolders: [] }, [{ from: '/data/media', to: 'C:\\Wrong', found: 0, total: 30 }], null);
  assert.match(wrong, /class="is-off"/);
  assert.match(wrong, /None of its 30 files are there\. Check the folder\./);
  const after = SI.siMissingHtml({ count: 0 }, [], { files: 34, already: 1, missing: 0, unsupported: 0, total: 35, canceled: false });
  assert.match(after, /34 files were added to Vault, 1 was there already\. The counts above include them now\./);
  const stopped = SI.siMissingHtml({ count: 20, addable: 20 }, [], { files: 14, already: 0, missing: 0, canceled: true });
  assert.match(stopped, /Stopped\. 14 files were added to Vault before that\. They stay in Vault\. Look again to count them\./);
  assert.match(stopped, /data-si-relook>Look again</);
  assert.match(SI.siMissingHtml({ count: 1, addable: 0, unsupported: 1 }, [], null), /1 file is a kind of file Vault does not import\./);
  const hostile = SI.siMissingHtml({ count: 4, unreachable: 4, unreachableFolders: [{ folder: HOSTILE, count: 4 }], folders: [{ folder: HOSTILE, count: 4 }] },
    [{ from: HOSTILE, to: HOSTILE, found: 1, total: 4 }], null);
  assert.ok(!hostile.includes('<img'), 'folder names are text');
  assert.ok(hostile.includes('&lt;img src=x onerror=alert(1)&gt;'));
  // The box shows the folders placed by hand even when everything is in Vault now.
  assert.match(SI.siLookHtml(lookFixture({ notInVault: { count: 0 }, handMappings: [{ from: '/data/media', to: 'D:\\Media', found: 30, total: 30 }] })), /30 of 30 files found there/);
});

test('not in Vault yet: the page calls the routes, asks for a folder with the picker or Vault\'s own browser, and never starts a scan', () => {
  const src = read('player-lib', 'stash-import.js');
  assert.match(src, /siJobGo\(st, '\/api\/stash\/add-missing', \{ faces: !!\(box && box\.checked\) \}\)/);
  assert.match(src, /siJobGo\(st, '\/api\/stash\/mapping', \{ from, to \}\)/);
  assert.match(src, /siJobGo\(st, '\/api\/stash\/mapping', \{ from: hm\.from, to: null \}\)/);
  assert.match(src, /siJobGo\(st, '\/api\/stash\/look', \{\}\)/);
  assert.match(src, /siApi\('POST', '\/api\/import\/pick-folder', \{\}\)/);
  assert.match(src, /vaultFsPicker\.fromReply\(r, \{ kind: 'stashFolder' \}\)/);
  assert.match(read('player-lib', 'fs-picker.js'), /stashFolder: \{ mode: 'folder', title: 'Where is this folder\?'/);
  assert.ok(!/\/api\/import\/add-paths|rescan|\/api\/scan/.test(src), 'no scan from this window');
  assert.strictEqual(SI.SI_PHASES.adding, 'Adding the files to Vault');
});

test('look: the first tile counts Stash scenes (not files); files in the trash or already in Vault get their own line', () => {
  const scenesOnly = SI.siLookHtml(lookFixture({ images: { total: 0 }, scenes: { total: 9, matched: 1, byPath: 1, byMapping: 0, byHash: 0, notInVault: 8, withoutFile: 0, files: 1 } }));
  assert.match(scenesOnly, /<b>1<\/b><span>Stash scene found in your library/);
  assert.ok(!scenesOnly.includes('si-filesnote'), 'one file per scene: no extra line');
  const niv = { count: 3, folders: [], moreFolders: 0, addable: 0, inTrash: 2, inVault: 1, unsupported: 0, missing: 0, unreachable: 0, unreachableFolders: [], moreUnreachable: 0 };
  const html = SI.siMissingHtml(niv, [], null);
  assert.match(html, /2 files are in Vault&#39;s trash\. Vault leaves them alone\./);
  assert.ok(!html.includes('not in Vault yet'), 'they are in Vault: not counted as missing');
  const look = SI.siLookHtml(lookFixture({ notInVault: { ...niv, inVault: 0, count: 2 } }));
  assert.match(look, /<b>0<\/b><span>not in Vault yet/, 'the tile agrees');
  assert.match(look, /si-intrash/, 'the line shows even when nothing else is missing');
  assert.match(SI.siLookHtml(lookFixture({ studios: { used: 0, new: 0, existing: 0, deleted: 1, newNames: [] } })), /1 studio you deleted, left deleted/);
  assert.match(html, /1 file is in Vault already, found for another Stash entry\./);
  assert.ok(!html.includes('data-si-addmissing'), 'nothing offered for adding');
  assert.match(SI.siMissingHtml({ ...niv, inTrash: 1, inVault: 0 }, [], null), /1 file is in Vault&#39;s trash\. Vault leaves it alone\./);
});

test('people after a removal: the row adds up and says it; left-out people are not "added"', () => {
  const rows = SI.siRows(lookFixture({ people: { performers: 4, withFiles: 4, links: 8, new: 0, existing: 3, removed: 1 } }));
  const people = rows.find((r) => r.id === 'people');
  assert.strictEqual(people.badge, '3 people', 'the people brought in, not the one removed');
  assert.match(people.line, /^0 new, 3 you already have\. Each one is linked to their files\. 1 person you removed stays removed\.$/);
  const two = SI.siRows(lookFixture({ people: { performers: 4, withFiles: 4, links: 8, new: 1, existing: 1, removed: 2 } })).find((r) => r.id === 'people');
  assert.match(two.line, /2 people you removed stay removed\./);

  const onlyLeftOut = { files: 0, people: { created: 0, reused: 0, leftOut: 3, leftOutWhy: { noFile: 2, removed: 1, noName: 0 }, links: { added: 0, already: 5 }, pictures: { added: 0, failed: 0 } } };
  assert.deepStrictEqual(SI.siResultLines(onlyLeftOut), [], 'nothing added: the title stays "Nothing new to add"');
  const done = SI.siDoneHtml({ state: 'done', result: onlyLeftOut });
  assert.match(done, /Nothing new to add\./);
  assert.match(done, /1 person you removed stays removed\./);
  assert.match(done, /2 people in Stash have no file in Vault, so were left out\./);
  assert.deepStrictEqual(SI.siSkippedLines({ people: { leftOut: 1, leftOutWhy: { noFile: 0, removed: 0, noName: 1 } } }),
    ['1 person in Stash has no name Vault can use, so was left out.']);
  assert.deepStrictEqual(SI.siSkippedLines({ people: { leftOut: 2 } }), ['2 people were left out.'], 'an older result without the split');
});

/* ── Newcomer polish round ─────────────────────────────────────────────── */

test('coming back: the window asks for the job first and shows it; close and cancel name the job they mean', () => {
  const src = read('player-lib', 'stash-import.js');
  const open = src.slice(src.indexOf('function stashImportOpen'));
  assert.match(open, /await siLoadImports\(st\); await siResume\(st\);/, 'GET /api/stash/job when the window opens');
  const resume = src.slice(src.indexOf('async function siResume'), src.indexOf('async function siResume') + 2500);
  assert.match(resume, /siApi\('GET', '\/api\/stash\/job'\)/);
  assert.match(resume, /job\.action === 'apply' && siSeen\(job\)/, 'a finished Add shown once');
  assert.match(resume, /s === 'previewing' \|\| s === 'takingOut'/, 'a take-out that runs is followed');
  // Close: nothing for a window that started or showed no job, and only that job otherwise.
  assert.match(open, /if \(!id\) return;/);
  assert.match(open, /siApi\('POST', '\/api\/stash\/cancel', \{ id \}\)/);
  assert.match(open, /siApi\('POST', '\/api\/stash\/close', \{ id \}\)/);
  // Open refused as busy: show the running job here.
  assert.match(src, /e\.code === 'STASH_BUSY' && await siResume\(st\)/);
  assert.ok(src.includes('An import from Stash was already running, so Vault shows it here.'));
  assert.match(read('lib', 'stash', 'job.js'), /const BUSY = 'An import from Stash is already running, maybe in another window\. Open Import from Stash in Settings to see it or stop it\.'/);
  // Shown once per job and finish time.
  const seen = { id: 'abc', finishedAt: '2026-12-09T10:00:00Z' };
  assert.strictEqual(SI.siSeen(seen), false);
  SI.siSeen(seen, true);
  assert.strictEqual(SI.siSeen(seen), true);
  assert.strictEqual(SI.siSeen({ ...seen, finishedAt: '2026-12-09T11:00:00Z' }), false, 'the same job finishing again is new');
});

test('coming back: siResume shows a running Look, a finished Add once, and stays on Open for a Look that stopped', async () => {
  const realFetch = global.fetch;
  const els = new Map();
  const el = (sel) => {
    if (!els.has(sel)) {
      els.set(sel, { hidden: false, innerHTML: '', textContent: '', disabled: false, dataset: {}, classList: { toggle() {}, add() {}, remove() {} }, focus() {}, querySelector: () => null, isConnected: true });
    }
    return els.get(sel);
  };
  const mk = () => ({ step: 'open', busy: false, ticked: {}, m: { closed: false, q: el, qa: () => [] }, timer: null });
  global.shareFocus = () => {};
  try {
    const answer = (job) => { global.fetch = async () => ({ ok: true, status: 200, json: async () => ({ job }) }); };
    answer({ id: 'j1', kind: 'import', state: 'looking', phase: 'matching', progress: { done: 1, total: 4 }, look: null, action: 'look' });
    let st = mk();
    assert.strictEqual(await SI.siResume(st), true);
    assert.strictEqual(st.step, 'look');
    assert.strictEqual(st.jobId, 'j1', 'this window now shows it, so it may stop it');
    assert.match(el('[data-si-prog-look]').innerHTML, /Finding your Stash files in Vault: 1 of 4\./);
    st.m.closed = true; clearTimeout(st.timer);

    answer({ id: 'j2', kind: 'import', state: 'canceled', look: null, action: 'look', finishedAt: 'x' });
    st = mk();
    assert.strictEqual(await SI.siResume(st), false, 'a Look that stopped changed nothing: Open');
    assert.strictEqual(st.jobId, undefined);

    const done = { id: 'j3', kind: 'import', state: 'done', action: 'apply', finishedAt: 't3', look: {}, result: { files: 2, ratings: 2 } };
    answer(done);
    st = mk();
    assert.strictEqual(await SI.siResume(st), true);
    assert.strictEqual(st.step, 'add');
    assert.match(el('[data-si-done]').innerHTML, /2 files got something new\./);
    st.m.closed = true;
    st = mk();
    assert.strictEqual(await SI.siResume(st), false, 'its result was shown: Open next time');

    answer(null);
    assert.strictEqual(await SI.siResume(mk()), false);
  } finally { global.fetch = realFetch; delete global.shareFocus; }
});

test('second run: rows count what an Add would change; already there is said; the line shows when nothing changes', () => {
  const again = lookFixture({
    would: ZERO_WOULD, quickNotes: { new: 0, names: [] }, studios: { used: 3, new: 0, existing: 3 },
    groups: { count: 1, names: ['G'], new: 0, grow: 0, already: 1, deleted: 0 },
    savedFilters: { fit: [{ name: 'Long ones', have: true }, { name: 'Short', have: true }], noFit: [] },
    people: { performers: 4, withFiles: 4, links: 8, new: 0, existing: 4, removed: 0, upToDate: 4 },
  });
  const rows = SI.siRows(again);
  const by = (id) => rows.find((r) => r.id === id);
  assert.deepStrictEqual(rows.filter((r) => r.count > 0).map((r) => r.id), []);
  assert.strictEqual(by('people').line, '4 people, all already in Vault with all their files.');
  assert.strictEqual(by('groups').line, '1 group, already in Vault as a collection.');
  assert.strictEqual(by('filters').line, '2 of 2 fit and become saved searches. Those 2 are already in Vault.');
  const html = SI.siLookHtml(again);
  assert.match(html, /Everything from this Stash is already in Vault\. Adding again changes nothing\./);
  assert.strictEqual((html.match(/>Already in Vault</g) || []).length, 3);
  // Some still to do: a collection that grows, one new filter, a person with a new file.
  const some = SI.siRows(lookFixture({
    groups: { count: 2, new: 0, grow: 1, already: 1, deleted: 1 },
    savedFilters: { fit: [{ name: 'A', have: true }, { name: 'B' }], noFit: [] },
    people: { performers: 4, withFiles: 4, links: 8, new: 0, existing: 4, removed: 0, upToDate: 3 },
  }));
  const s = (id) => some.find((r) => r.id === id);
  assert.strictEqual(s('groups').count, 1);
  assert.match(s('groups').line, /1 collection already in Vault gets new files\. 1 collection you deleted stays deleted\./);
  assert.strictEqual(s('filters').count, 1);
  assert.match(s('filters').line, /1 of those 2 is already in Vault\./);
  assert.strictEqual(s('people').count, 1);
  assert.strictEqual(s('people').badge, '1 person');
});

test('counts in files: the box, the tile and the add button agree with "Add them to Vault"', () => {
  const niv = { count: 34, addable: 34, unreachable: 0, folders: [], files: { count: 36, addable: 36, inTrash: 0, inVault: 0, unreachable: 0, missing: 0, unsupported: 0 } };
  const box = SI.siMissingHtml(niv, [], null);
  assert.match(box, /36 files are in Stash but not in Vault yet\./);
  assert.match(box, /All of them are on this computer\./);
  const look = SI.siLookHtml(lookFixture({ scenes: { total: 34, matched: 0, files: 0 }, images: { total: 0 }, notInVault: niv }));
  assert.match(look, /<b>36<\/b><span>files not in Vault yet/);
  // A folder placed by hand: the ones not found there get a line.
  const hand = SI.siMissingHtml({ count: 2, addable: 0, unreachable: 0 }, [{ from: '/data/media', to: 'D:\\Media', found: 32, total: 34 }], null);
  assert.match(hand, /32 of 34 files found there\./);
  assert.match(hand, /The other 2 files are not in that folder\. Stash still lists them, but they were probably moved, renamed or deleted since\./);
  assert.match(SI.siMissingHtml({ count: 1 }, [{ from: '/a', to: 'D:\\A', found: 3, total: 4 }], null), /The other file is not in that folder\. Stash still lists it, but it was probably/);
  assert.ok(!SI.siMissingHtml({ count: 0 }, [{ from: '/a', to: 'D:\\A', found: 4, total: 4 }], null).includes('The other'));
  assert.ok(!SI.siMissingHtml({ count: 4 }, [{ from: '/a', to: 'D:\\A', found: 0, total: 4 }], null).includes('The other'), 'none found: "Check the folder" says it');
});

test('Brought in before: says what the number is; an import that stopped part way says so', () => {
  const html = SI.siImportsHtml([{ source: 'a'.repeat(16), name: 'stash-go.sqlite', lastAt: null, files: 7, people: 4, unfinished: true }]);
  assert.match(html, /Brought in from stash-go\.sqlite: 7 files got details from Stash, and 4 people came over\. The last import stopped part way\. Run the import again to finish it\./);
  const both = SI.siImportsHtml([{ source: 'a'.repeat(16), name: 'x', files: 1, people: 0, unfinished: true, takeoutStopped: true }]);
  assert.ok(!both.includes('Run the import again'), 'a stopped take-out has its own words');
  assert.match(both, /Taking it out was stopped part way\./);
});

test('empty Vault, first Look: Add them to Vault is step 1 and the main button; people come with their files', () => {
  const first = lookFixture({ scenes: { total: 24, matched: 0, files: 0 }, images: { total: 10, matched: 0, files: 0 },
    people: { performers: 4, withFiles: 0, links: 0, new: 0, existing: 0 } });
  assert.strictEqual(SI.siFirstStep(first), true);
  const html = SI.siLookHtml(first);
  assert.match(html, /Step 1: add the files to Vault\./);
  assert.match(html, /class="vault-btn vault-btn-primary" data-si-addmissing>Add them to Vault</);
  assert.match(html, /Add them to Vault adds the files to your library\. They stay where they are on your disk: nothing is copied or moved\. No AI scan runs now\. You can scan them later\./);
  assert.match(html, /Add the files to Vault first\. Then Add to my library brings in/);
  const people = SI.siRows(first).find((r) => r.id === 'people');
  assert.strictEqual(people.line, '4 people are in this Stash. People come over once their files are in Vault.');
  assert.strictEqual(people.count, 0);
  // Most files found already: the usual look, Add to my library is the main button.
  assert.strictEqual(SI.siFirstStep(lookFixture({ notInVault: { count: 2, addable: 2 }, scenes: { total: 24, matched: 22, files: 22 } })), false);
  assert.ok(!SI.siLookHtml(lookFixture({ notInVault: { count: 2, addable: 2 }, scenes: { total: 24, matched: 22, files: 22 } })).includes('Step 1'));
  // What each look-alike button does, beside it.
  const src = read('player-lib', 'stash-import.js');
  assert.strictEqual(SI.siApplyHint(false), 'Add to my library copies the ticked details from Stash to your files in Vault.');
  assert.strictEqual(SI.siApplyHint(true), 'Step 2, after that: Add to my library copies the ticked details from Stash to your files in Vault.');
  assert.match(src, /textContent = siApplyHint\(first\)/);
  assert.match(src, /classList\.toggle\('vault-btn-primary', !first\)/, 'Add to my library stays usable, only less prominent');
});

test('pictures Vault cannot reach: the Look says why and what to do; the result gives the reason', () => {
  const none = lookFixture({ stash: { name: 's', kind: 'database', pictures: 'none', pictureCount: { studios: 1, people: 1 } } });
  assert.strictEqual(SI.siPicturesOut(none), true);
  assert.ok(SI.siLookHtml(none).includes('Vault cannot reach the pictures of studios and people in this Stash: Stash keeps them in a separate folder, not in the library file Vault opened. To bring them too, in Stash open Settings, then Tasks, and choose Download backup. Then choose that backup file here.'));
  assert.strictEqual(SI.siPicturesOut(lookFixture({ stash: { pictures: 'none', pictureCount: { studios: 0, people: 0 } } })), false, 'no pictures in Stash: nothing to say');
  assert.strictEqual(SI.siPicturesOut(lookFixture()), false);
  const done = SI.siDoneHtml({ state: 'done', look: none, result: { files: 1, studios: { picturesFailed: 1 }, people: { pictures: { added: 0, failed: 1 } } } });
  assert.match(done, /Those pictures could not be used because Stash keeps its pictures in a separate folder, not in the library file Vault opened\./);
  assert.ok(!SI.siDoneHtml({ state: 'done', look: lookFixture(), result: { files: 1, studios: { picturesFailed: 1 } } }).includes('could not be used because'));
});

test('small copy: empty Stash, tags, ratings, the moved tile, the split label, the hint, a quoted path', () => {
  assert.match(SI.siLookHtml(lookFixture({ scenes: { total: 0, matched: 0 }, images: { total: 0, matched: 0 }, notInVault: { count: 0 } })),
    /This Stash library has no videos or images in it, so there is nothing to bring in\./);
  const tags = SI.siRows(lookFixture()).find((r) => r.id === 'tags');
  assert.match(tags.line, /They are in each file's notes, not in the Tags filter\. Type a tag name in the library search to find its files\.$/);
  assert.match(SI.siDoneHtml({ state: 'done', result: { files: 1, tagsNotes: { added: 1, updated: 0 } } }), /Your Stash tags are in each file&#39;s notes, not in the Tags filter\./);
  assert.ok(!SI.siDoneHtml({ state: 'done', result: { files: 1, ratings: 1 } }).includes('Stash tags'), 'only when tags came over');
  assert.strictEqual(SI.siRows(lookFixture()).find((r) => r.id === 'rating').line, 'Stash ratings become 1 to 5 stars, on files you have not rated.');
  const noMoved = SI.siLookHtml(lookFixture({ scenes: { total: 3, matched: 3, byMapping: 0, byHash: 0, files: 3 } }));
  assert.ok(!noMoved.includes('of those found under a new name or folder'), 'no "0 of those" tile');
  assert.match(SI.siLookHtml(lookFixture()), /<summary>Videos and images counted separately<\/summary>/);
  const open = SI.siOpenHtml();
  assert.match(open, /It is in the \.stash folder in your home folder, or in the folder where the Stash program is\./);
  assert.match(read('player-lib', 'stash-import.js'), /found\.length \? 'Or choose a file' : 'Choose a file'/);
  for (const [typed, want] of [['"D:\\Media"', 'D:\\Media'], ['  "D:\\Media"  ', 'D:\\Media'], ["'D:\\Media'", 'D:\\Media'], ['D:\\Media', 'D:\\Media'], ['"D:\\Media', '"D:\\Media']]) {
    assert.strictEqual(SI.siUnquote(typed), want, typed);
  }
  assert.match(read('player-lib', 'stash-import.js'), /const to = input \? siUnquote\(input\.value\) : '';/);
});

test('a window that only came back to a running job leaves it running when closed; one that started it stops it', () => {
  const src = read('player-lib', 'stash-import.js');
  const close = src.slice(src.indexOf('st.close = () => {'), src.indexOf('st.close = () => {') + 1200);
  assert.match(close, /if \(wasRunning && !st\.owned\) return;/, 'resumed and still running: detach, no cancel, no close');
  assert.ok(close.indexOf('!st.owned') < close.indexOf("'/api/stash/cancel'"));
  // Owned only by starting something here: Open, Add, add files, a folder, look again, take out.
  assert.match(src, /st\.from = from;\n\s+st\.owned = true;/);
  assert.match(src, /st\.finishedShown = false;\n\s+st\.owned = true;/);
  assert.match(src, /st\.owned = true;   \/\/ this window started this step\n\s+siTake\(st, r\.job\);/);
  assert.match(src, /'\/api\/stash\/takeout\/preview', \{ source: imp\.source \}\);\n\s+st\.owned = true;/);
  // siResume never owns (a reload of the window that started it counts as resumed).
  const resume = src.slice(src.indexOf('async function siResume'), src.indexOf('async function siResume') + 2500);
  assert.ok(!resume.includes('owned = true'));
  // The Cancel buttons in the Look and Add progress still cancel.
  assert.match(src, /\[data-si-cancel-look\]'\)\) \{\n\s+if \(siRunning\(st\.job\)\) siCancelGo\(st\);/);
  assert.match(src, /\[data-si-stop\]'\)\) siCancelGo\(st\);/);
});

test('Brought in before: a take-out running now is "being taken out", not "stopped part way"', () => {
  const html = SI.siImportsHtml([{ source: 'a'.repeat(16), name: 'x', files: 3, people: 0, takeoutStopped: false, takingOut: true, unfinished: true }]);
  assert.match(html, /3 files got details from Stash\. It is being taken out now\./);
  assert.ok(!html.includes('stopped part way'));
  assert.ok(!html.includes('Finish taking out'));
});

test('saved filters: one you deleted after an import stays deleted and is not "already in Vault"', () => {
  const lk = lookFixture({
    would: ZERO_WOULD, quickNotes: { new: 0, names: [] }, studios: { used: 0, new: 0, existing: 0 }, groups: { count: 0 },
    savedFilters: { fit: [{ name: 'A', have: true }, { name: 'B', deleted: true }], noFit: [{ name: 'C', reason: 'r' }] },
    people: { performers: 0, withFiles: 0, links: 0 },
  });
  const f = SI.siRows(lk).find((r) => r.id === 'filters');
  assert.strictEqual(f.count, 0);
  assert.strictEqual(f.line, '2 of 3 fit and become saved searches. 1 of those 2 is already in Vault. 1 saved search you deleted stays deleted.');
  const html = SI.siLookHtml(lk);
  assert.ok(!html.includes('Everything from this Stash is already in Vault'), 'not everything is in Vault');
  assert.match(html, /Nothing new to bring in\. What you deleted after an earlier import stays deleted, so adding again changes nothing\./);
  assert.match(SI.siRows(lookFixture({ savedFilters: { fit: [{ name: 'A', have: true }], noFit: [] } })).find((r) => r.id === 'filters').line,
    /1 of 1 fit and become saved searches\. That one is already in Vault\./);
});

test('the empty library screen points newcomers from Stash at Import from Stash', () => {
  const cards = read('player-lib', 'cards.js');
  assert.match(cards, /Coming from Stash\? <button type="button" class="share-link-btn" data-empty-act="stash-import">Bring your Stash library over<\/button>/);
  assert.match(cards, /window\.vaultOpenSettings\('library'\);\s+window\.vaultSettingsGo\?\.\('library\|stashImport'\);/);
});

test('take out: the list of imports, the confirm words from the preview, the summary', () => {
  assert.strictEqual(SI.siImportsHtml([]), '');
  const html = SI.siImportsHtml([
    { source: 'a'.repeat(16), name: 'stash-go.sqlite', lastAt: '2026-12-08T12:00:00Z', files: 1204, people: 312 },
    { source: 'b'.repeat(16), name: HOSTILE, lastAt: null, files: 1, people: 0 },
  ]);
  assert.match(html, /Brought in before/);
  assert.match(html, /Brought in from stash-go\.sqlite, last on [^:]+2026: 1,204 files got details from Stash, and 312 people came over\./);
  assert.match(html, /<button type="button" class="share-link-btn si-takeout-btn" data-si-takeout="0" aria-label="Take out stash-go\.sqlite">Take out<\/button>/);
  assert.ok(!html.includes('<img'), 'names escaped');
  assert.match(html, /: 1 file got details from Stash\.<\/span>/);

  const preview = {
    files: 3, notes: { removed: 4, kept: 1 }, ratings: { removed: 2, kept: 1 }, resume: { removed: 1, kept: 0 }, studioOnFiles: { removed: 2, kept: 1 },
    views: { files: 2, plays: 5 }, finishers: { files: 1, count: 1 }, links: { removed: 8 }, people: { removed: 3, kept: 1 },
    studios: { removed: 1, kept: 1 }, collections: { removed: 1, kept: 0 }, folder: { removed: 1, kept: 0 }, savedSearches: { removed: 1, kept: 1 }, quickNotes: { removed: 2, kept: 0 },
  };
  assert.strictEqual(SI.siTakeOutMessage(preview),
    'Vault removes what this import brought in and you have not changed since: 4 notes, 2 ratings, 1 resume point, the studio on 2 files, 5 views, 1 finisher, 3 people, 8 links between people and files, 1 studio, 1 collection, the Stash groups folder, 1 saved search and 2 quick notes. Files stay in your library, also the ones it added to Vault. Things you changed since stay: 1 note, 1 rating, 1 studio choice, 1 person, 1 studio and 1 saved search.');
  const none = { notes: { removed: 0, kept: 0 } };
  assert.strictEqual(SI.siTakeOutMessage(none), 'Nothing from this import is left to take out. Vault forgets it, so importing it again later starts fresh. Files stay in your library, also the ones it added to Vault.');
  assert.match(SI.siTakeOutDone(preview), /^Taken out: 4 notes, .* and 2 quick notes\. Kept 1 note, .* and 1 saved search you changed since\.$/);
  assert.strictEqual(SI.siTakeOutDone(none), 'Taken out. Nothing was left to remove.');
  for (const t of [SI.siTakeOutMessage(preview), SI.siTakeOutDone(preview), html]) assert.ok(!/[–—]/.test(t), 'no dashes');
  const src = read('player-lib', 'stash-import.js');
  assert.match(src, /okLabel: 'Take out', cancelLabel: 'Keep it', danger: true/);
  assert.match(src, /siApi\('POST', '\/api\/stash\/takeout\/preview', \{ source: imp\.source \}\)/);
  assert.match(src, /siApi\('POST', '\/api\/stash\/takeout', \{ source: imp\.source \}\)/);
  assert.match(src, /siAfterAdd\(\);\n\s+await siLoadImports\(st, line\);/, 'refreshes what an Add refreshes');
});
