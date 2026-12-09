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
  assert.match(html, /Videos and images apart/);
  assert.match(html, /Stash's <code>\/data\/media<\/code> is your <code>D:\\Media<\/code>\./);
  assert.match(html, /27 files are in Stash but not in Vault yet\./);
  assert.match(html, /20 of them are on this computer\./);
  assert.match(html, /data-si-addmissing>Add them to Vault</);
  assert.match(html, /without an AI scan/);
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
  assert.ok(!SI.siLookHtml(lookFixture({ images: { total: 0 } })).includes('Videos and images apart'));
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
  assert.match(SI.siLookHtml(lookFixture({ scenes: { total: 3, matched: 0 }, images: { total: 0, matched: 0 }, notInVault: { count: 3, addable: 3 } })), /Add the files to Vault first\. Their notes, ratings, views, people, studios and groups come with them\./);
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

test('take out: the list of imports, the confirm words from the preview, the summary', () => {
  assert.strictEqual(SI.siImportsHtml([]), '');
  const html = SI.siImportsHtml([
    { source: 'a'.repeat(16), name: 'stash-go.sqlite', lastAt: '2026-12-08T12:00:00Z', files: 1204, people: 312 },
    { source: 'b'.repeat(16), name: HOSTILE, lastAt: null, files: 1, people: 0 },
  ]);
  assert.match(html, /Brought in before/);
  assert.match(html, /Brought in from stash-go\.sqlite, last on [^:]+2026: 1,204 files, 312 people/);
  assert.match(html, /<button type="button" class="share-link-btn si-takeout-btn" data-si-takeout="0" aria-label="Take out stash-go\.sqlite">Take out<\/button>/);
  assert.ok(!html.includes('<img'), 'names escaped');
  assert.match(html, /: 1 file<\/span>/);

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
