/**
 * The Folder and Date added filters, a search for a path in quotes, and the
 * folder list the picker shows (lib/library-folders.js, lib/library-query.js,
 * player-lib/filter-folder-date.js).
 */

require('./helpers/no-real-lm');   // never the user's own LM Studio
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-folders-'));
process.env.VAULT_DB = path.join(tmp, 'library.db');
process.env.VAULT_SETTINGS_FILE = path.join(tmp, 'settings.json');
delete process.env.VAULT_DB_PASSWORD;

const db = require('../lib/database');
const libraryIndex = require('../lib/library-index');
const libraryFolders = require('../lib/library-folders');
const q = require('../lib/library-query');

const WIN = process.platform === 'win32';
const root = WIN ? 'D:\\Media' : '/srv/Media';
const p = (...parts) => [root, ...parts].join(path.sep);

const FILES = {
  top: { filepath: p('top.mp4') },
  stuff: { filepath: p('New Stuff', 'a.mp4'), created_at: '2026-12-01 10:00:00' },
  deep: { filepath: p('New Stuff', 'June', 'b.mp4'), created_at: '2026-12-10 23:30:00' },
  stuff2: { filepath: p('New Stuff 2', 'c.mp4'), created_at: '2026-12-11 00:30:00' },
  bracket: { filepath: p('New Stuff]', 'd.mp4') },
  under: { filepath: p('100%_real', 'e.mp4') },
  underNo: { filepath: p('100x-real', 'f.mp4') },
  trashed: { filepath: p('New Stuff', 'g.mp4'), user_trashed: 1 },
  doc: { filepath: p('Papers', 'h.pdf'), media_type: 'document' },
  undated: { filepath: p('Old', 'i.mp4'), created_at: null, processed_at: null },
};
if (WIN) FILES.slashed = { filepath: 'D:/Media/New Stuff/July/j.mp4' };

const ID = {};
test.before(() => {
  db.init();
  for (const [key, row] of Object.entries(FILES)) {
    const r = { media_type: 'video', filename: row.filepath.split(/[\\/]/).pop(), created_at: '2020-01-01 00:00:00', tags: '[]', themes: '[]', ...row };
    const cols = Object.keys(r);
    ID[key] = Number(db.get().prepare(`INSERT INTO media (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
      .run(...cols.map(c => r[c])).lastInsertRowid);
  }
});
test.after(() => {
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const nameOf = (id) => Object.keys(ID).find(k => ID[k] === id);
async function found(body) {
  const spec = q.normalizeSpec(body);
  const auto = [...(await q.allIds(spec)).ids];
  try {
    for (const smallSet of [1e9, -1]) {   // the small-set lookup and the index walk agree
      q._tuning.smallSet = smallSet;
      assert.deepStrictEqual([...(await q.allIds(spec)).ids], auto, JSON.stringify(body));
    }
  } finally { q._tuning.smallSet = null; }
  return auto.map(nameOf).sort();
}
const inFolder = (folder, more = {}) => found({ filters: { folder, ...more } });
const slashedToo = (list) => (WIN ? [...list, 'slashed'].sort() : list);

test('folder: its files and its subfolders\', and no folder that only starts the same', async () => {
  assert.deepStrictEqual(await inFolder(p('New Stuff')), slashedToo(['deep', 'stuff']));
  assert.deepStrictEqual(await inFolder(p('New Stuff', 'June')), ['deep']);
  assert.deepStrictEqual(await inFolder(p('New Stuff 2')), ['stuff2']);
  assert.deepStrictEqual(await inFolder(p('100%_real')), ['under'], '% and _ are just letters');
  assert.deepStrictEqual(await inFolder(p('Nowhere')), []);
  assert.deepStrictEqual(await inFolder(p('New Stuff'), { trashed: '1' }), ['trashed'], 'other filters still apply');
});

test('folder: quotes, spaces and a slash at the end do not matter', async () => {
  const want = slashedToo(['deep', 'stuff']);
  for (const f of [p('New Stuff') + path.sep, `"${p('New Stuff')}"`, ` "${p('New Stuff')}${path.sep}" `]) {
    assert.deepStrictEqual(await inFolder(f), want, f);
  }
  const all = Object.keys(FILES).filter(k => k !== 'trashed' && k !== 'doc').sort();
  assert.deepStrictEqual(await inFolder(WIN ? 'D:\\' : '/'), all, 'the top of the disk');
});

test('folder: on Windows neither case nor the kind of slash matters', { skip: !WIN }, async () => {
  const want = ['deep', 'slashed', 'stuff'];
  assert.deepStrictEqual(await inFolder('d:\\media\\NEW STUFF'), want);
  assert.deepStrictEqual(await inFolder('D:/Media/New Stuff/'), want);
  assert.deepStrictEqual(await inFolder('D:'), await inFolder('D:\\'));
});

test('folder: a file moved out of it is gone from the next search', async () => {
  const set = (to) => db.get().prepare('UPDATE media SET filepath = ? WHERE id = ?').run(to, ID.deep);
  set(p('Elsewhere', 'b.mp4'));
  try {
    assert.deepStrictEqual(await inFolder(p('New Stuff')), slashedToo(['stuff']));
  } finally { set(FILES.deep.filepath); }
  assert.deepStrictEqual(await inFolder(p('New Stuff')), slashedToo(['deep', 'stuff']));
});

test('date added: from is included, before is not, and a file with no date is in no range', async () => {
  const added = (addedFrom, addedBefore) => found({ filters: { addedFrom, addedBefore } });
  assert.deepStrictEqual(await added('2026-12-01 10:00:00'), ['deep', 'stuff', 'stuff2']);
  assert.deepStrictEqual(await added('2026-12-01 10:00:01', '2026-12-11 00:30:00'), ['deep']);
  assert.ok(!(await added('', '2027-01-01 00:00:00')).includes('undated'));
  assert.deepStrictEqual(await found({ filters: { folder: p('New Stuff'), addedFrom: '2026-12-05 00:00:00' } }), ['deep']);
});

test('a spec without the new filters is unchanged, and a bad value is refused', () => {
  const plain = q.normalizeSpec({}).filters;
  for (const k of ['folder', 'addedFrom', 'addedBefore']) assert.ok(!(k in plain), k);
  assert.deepStrictEqual(q.normalizeSpec({ filters: { folder: '  ', addedFrom: '' } }).filters, plain);
  for (const filters of [{ folder: 5 }, { folder: 'x'.repeat(40000) }, { addedFrom: 'yesterday' }, { addedBefore: '2026-12-01' }]) {
    assert.throws(() => q.normalizeSpec({ filters }), (e) => e.status === 400, Object.keys(filters)[0]);
  }
});

test('search: a path in quotes finds what the path finds, Fuzzy on or off', async () => {
  const dir = p('New Stuff') + path.sep;
  for (const fuzzy of [false, true]) {
    const s = (text) => found({ search: { text, fuzzy } });
    assert.deepStrictEqual(await s(`"${dir}"`), ['deep', 'stuff'], `fuzzy ${fuzzy}`);
  }
  // A path with NOT in it is a boolean search, which reads its own quotes.
  assert.deepStrictEqual(await found({ search: { text: `"${dir}June" OR "New Stuff 2"` } }), ['deep', 'stuff2']);
});

test('folder list: counts include subfolders, without trashed files and documents', async () => {
  libraryFolders.reset();
  const top = (await libraryFolders.folders()).folders;
  assert.strictEqual(top[0].path, root, 'the way down to the first folder with files is skipped');
  assert.strictEqual(top[0].count, Object.keys(FILES).length - 2);
  assert.ok(!top.some(f => f.name === 'Papers'));
  const stuff = top.find(f => f.name === 'New Stuff');
  assert.deepStrictEqual([stuff.count, stuff.subfolders], WIN ? [3, 2] : [2, 1]);

  const inside = await libraryFolders.folders({ under: stuff.path });
  assert.deepStrictEqual(inside.folders.map(f => f.name), WIN ? ['July', 'June'] : ['June']);
  assert.strictEqual(inside.up, root, 'Back goes one folder up');
  assert.strictEqual((await libraryFolders.folders({ under: root })).up, '', 'and from the first folder to the start');
  assert.deepStrictEqual((await libraryFolders.folders({ under: p('Nowhere') })).folders, []);

  // Every count is what the filter then shows.
  for (const f of top) assert.strictEqual((await inFolder(f.path)).length, f.count, f.path);
});

test('folder list: search by name or by a pasted path, names first', async () => {
  const names = async (text, limit) => (await libraryFolders.folders({ q: text, limit })).folders.map(f => f.name);
  assert.deepStrictEqual((await names('new stuff'.replace('n', WIN ? 'n' : 'N').replace('s', WIN ? 's' : 'S'))).slice(0, 1), ['New Stuff']);
  assert.strictEqual((await names(`"${p('New Stuff', 'June')}${path.sep}"`))[0], 'June');
  assert.deepStrictEqual(await names('no such folder'), []);
  const cut = await libraryFolders.folders({ q: 'New', limit: 1 });
  assert.strictEqual(cut.folders.length, 1);
  assert.ok(cut.total > 1);
});

test('folder list: drives, network shares and files in long lists all have a place', { skip: !WIN }, async () => {
  const add = (f) => Number(db.get().prepare("INSERT INTO media (filepath, filename, media_type) VALUES (?, 'x.mp4', 'video')").run(f).lastInsertRowid);
  const ids = ['E:\\x.mp4', '\\\\nas\\share\\x.mp4', '\\\\nas\\share\\sub\\x.mp4'].map(add);
  libraryFolders.reset();
  try {
    const top = (await libraryFolders.folders()).folders;
    assert.deepStrictEqual(top.map(f => [f.path, f.count]), [['\\\\nas\\share', 2], ['E:\\', 1], ['D:\\Media', 9]]
      .sort((a, b) => top.findIndex(t => t.path === a[0]) - top.findIndex(t => t.path === b[0])));
    const share = await q.allIds(q.normalizeSpec({ filters: { folder: '\\\\nas\\share' } }));
    assert.deepStrictEqual([...share.ids].sort(), ids.slice(1).sort());
  } finally {
    for (const id of ids) db.get().prepare('DELETE FROM media WHERE id = ?').run(id);
    libraryFolders.reset();
  }
});

test('folder list: accented names keep the filter\'s own idea of case, and typing finds them in any case', { skip: !WIN }, async () => {
  const add = (f) => Number(db.get().prepare("INSERT INTO media (filepath, filename, media_type) VALUES (?, 'x.mp4', 'video')").run(f).lastInsertRowid);
  const ids = [p('Ünï', 'x.mp4'), p('ünï', 'y.mp4')].map(add);
  libraryFolders.reset();
  try {
    const { folders } = await libraryFolders.folders({ q: 'ÜNÏ' });
    assert.strictEqual(folders.length, 2);
    for (const f of folders) assert.strictEqual((await q.allIds(q.normalizeSpec({ filters: { folder: f.path } }))).ids.length, f.count, f.path);
  } finally {
    for (const id of ids) db.get().prepare('DELETE FROM media WHERE id = ?').run(id);
    libraryFolders.reset();
  }
});

// ── The browser's side ────────────────────────────────────────────────────

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8').replace(/\r\n/g, '\n');
const ctx = {};
vm.createContext(ctx);
vm.runInContext(`${read('player-lib/filter-folder-date.js')}
  globalThis.api = { ADDED_PRESETS, addedDates, addedFilterSpec, addedLabel, folderLabel, folderParent };`, ctx);
const api = ctx.api;
const same = (a, b) => assert.deepStrictEqual(JSON.parse(JSON.stringify(a)), b);
const utc = (...a) => new Date(...a).toISOString().slice(0, 19).replace('T', ' ');

test('date added: whole days on this computer\'s clock, sent as UTC', () => {
  const now = new Date(2026, 11, 28, 15, 0, 0);
  same(api.addedFilterSpec('', now), {});
  same(api.addedFilterSpec('today', now), { addedFrom: utc(2026, 11, 28) });
  same(api.addedFilterSpec('7d', now), { addedFrom: utc(2026, 11, 22) });
  same(api.addedFilterSpec('2026-12-01..2026-12-05'), { addedFrom: utc(2026, 11, 1), addedBefore: utc(2026, 11, 6) });
  same(api.addedFilterSpec('..2026-12-31'), { addedBefore: utc(2027, 0, 1) });
  same(api.addedFilterSpec('2026-12-01..'), { addedFrom: utc(2026, 11, 1) });
  for (const bad of ['..', 'soon', '2026-12..2027', '2026-99-99..x']) same(api.addedFilterSpec(bad), {});
  // Whatever it makes, the server takes.
  for (const v of ['today', '365d', '0001-01-01..9999-12-31']) q.normalizeSpec({ filters: JSON.parse(JSON.stringify(api.addedFilterSpec(v))) });
});

test('labels: a preset by name, one day as one day, a folder by its own name', () => {
  assert.strictEqual(api.addedLabel('30d'), 'Last 30 days');
  assert.ok(!/ to /.test(api.addedLabel('2026-12-01..2026-12-01')));
  assert.match(api.addedLabel('2026-12-01..2026-12-05'), / to /);
  assert.match(api.addedLabel('2026-12-01..'), /^since /);
  assert.strictEqual(api.folderLabel('D:\\Media\\New Stuff'), 'New Stuff');
  assert.strictEqual(api.folderLabel('/srv/Media'), 'Media');
  assert.strictEqual(api.folderParent('D:\\Media\\New Stuff'), 'D:\\Media');
  assert.strictEqual(api.folderParent('D:\\Media'), 'D:\\');
  assert.strictEqual(api.folderParent('D:\\'), '');
});

test('both filters are saved, restored, cleared and sent', () => {
  const saved = read('player-lib/saved-searches.js');
  assert.match(saved, /filterFolder: document\.getElementById\('filterFolder'\)/);
  assert.match(saved, /filterAdded: document\.getElementById\('filterAdded'\)/);
  assert.match(saved, /\['filterFolder', 'filterAdded'\]/);
  assert.match(read('player-lib/app.js'), /\['filterFolder', 'filterAdded'\]/);
  for (const f of ['player-lib/filters.js', 'player-lib/wall.js']) assert.match(read(f), /addedFilterSpec\(\w+\.filterAdded\)/);
  const html = read('db-viewer.html');
  for (const id of ['filterFolder', 'filterAdded']) assert.match(html, new RegExp(`<input type="hidden" id="${id}"`));
  assert.ok(html.includes('filter-folder-date.js'));
});
