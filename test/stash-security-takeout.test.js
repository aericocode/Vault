/**
 * Take out against what the user owned before the import (security review,
 * 2026-12-08). A Stash library (maybe someone else's, maybe built to look
 * like the user's things) is imported, then taken out. Nothing the user had
 * before may go or change: their notes (also one with exactly the text the
 * import would write), rating, a studio with files, a person with a hand-made
 * link, the "Stash groups" folder and a collection in it, a saved search and
 * a quick note with the names the import uses. Two libraries built with the
 * same folder and file dates share one source key (it is predictable): a
 * second import under that key, then Take out, still only removes what the
 * imports made.
 */

'use strict';

require('./helpers/no-real-lm');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-stash-sec-takeout-'));
process.env.VAULT_DB = path.join(tmp, 'library.db');
process.env.VAULT_SETTINGS_FILE = path.join(tmp, 'settings.json');
process.env.VAULT_THUMBS = path.join(tmp, 'thumbs');
process.env.VAULT_OFFLINE = '1';
delete process.env.VAULT_DB_PASSWORD;

const db = require('../lib/database');
const job = require('../lib/stash/job');
const people = require('../lib/stash/people');
const log = require('../lib/stash/log');
const fileLinks = require('../lib/faces/file-links');
const studios = require('../lib/studios');
const { makeStash } = require('./helpers/stash-fixture');

test.before(() => {
  db.init();
  job._setForTest({ tempRoot: tmp, coverWriter: async () => {} });
  job.setPeopleHandler(people.importPeople);
  people._setForTest({ decode: async () => null });
});
test.after(async () => {
  await job.close();
  db.close();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
});

const d = () => db.get();
function addMedia(filepath, fields = {}) {
  const cols = { filepath, filename: path.basename(filepath), media_type: 'video', filesize_bytes: 1000, ...fields };
  const keys = Object.keys(cols);
  return Number(d().prepare(`INSERT INTO media (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`).run(...keys.map((k) => cols[k])).lastInsertRowid);
}
async function run(fn) {
  await fn();
  await job._waitForTest();
  const s = job.status();
  assert.ok(['ready', 'done', 'previewed'].includes(s.state), `${s.state} ${JSON.stringify(s.error)}`);
  return s;
}

/** What the user owned before any import, read back for comparison. */
function owned(ids) {
  const q = (sql, ...a) => d().prepare(sql).all(...a);
  return {
    a: q('SELECT user_notes, user_rating, studio_id, view_count FROM media WHERE id = ?', ids.a),
    c: q('SELECT studio_id FROM media WHERE id = ?', ids.c),
    studio: q('SELECT id, name, notes, updated_at FROM studios WHERE id = ?', ids.studio),
    person: q('SELECT id, name, notes, favorite FROM face_people WHERE id = ?', ids.person),
    userLink: q("SELECT media_id, source FROM media_people WHERE person_id = ? AND source = 'user'", ids.person),
    folder: q('SELECT id, name, kind FROM collections WHERE id = ?', ids.folder),
    coll: q('SELECT id, name FROM collections WHERE id = ?', ids.coll),
    collItems: q('SELECT media_id FROM collection_items WHERE collection_id = ? ORDER BY media_id', ids.coll),
    search: q('SELECT id, name, search_text, filters FROM saved_searches WHERE id = ?', ids.search),
    quick: q('SELECT id, text, color FROM saved_notes WHERE id = ?', ids.quick),
  };
}

function stashLike(file, { title, tag, extraTag = null }) {
  const s = makeStash(file);   // every fixture library has the same dates: the same source key
  const fo = s.folder('D:\\Own');
  const t = s.tag(tag);
  const t2 = extraTag ? s.tag(extraTag) : null;
  const st = s.studio({ name: 'Acme' });                   // the user's studio's name
  const jane = s.performer({ name: 'Jane' });              // the user's person's name
  const fa = s.file(fo, 'a.mp4', 1000);
  const fb = s.file(fo, 'b.mp4', 1000);
  const sa = s.scene({ title, rating: 100, tags: t2 ? [t, t2] : [t], plays: ['2026-07-12T18:24:02Z'] }, [fa]);
  const sb = s.scene({ title: 'B', studio_id: st, performers: [jane], tags: [t] }, [fb]);
  s.group('Series', [[sa, 1], [sb, 2]]);                   // the user's collection's name, in "Stash groups"
  s.filter('Text', 'SCENES', { q: 'beach' }, {});          // the user's saved search's name
  s.close();
  return file;
}

test('Take out never removes or changes what the user had before, also things named like the import\'s, and notes with the import\'s exact text', async () => {
  // The user's library before any import.
  const ids = {};
  ids.a = addMedia('D:\\Own\\a.mp4', { user_notes: JSON.stringify([{ text: 'PMV', timestamp: 'x' }, { text: 'mine', timestamp: 'y' }]), user_rating: 4 });
  ids.b = addMedia('D:\\Own\\b.mp4');
  ids.c = addMedia('D:\\Own\\c.mp4');
  ids.studio = studios.create({ name: 'Acme', notes: 'my studio' }).id;
  studios.assign({ ids: [ids.c], studioId: ids.studio });
  ids.person = fileLinks.ensurePerson({ name: 'Jane', notes: 'my person' }).id;
  fileLinks.linkFiles(ids.person, [ids.c], 'user');
  ids.folder = db.createCollection('Stash groups', { kind: 'folder' }).id;
  ids.coll = db.createCollection('Series', { parentId: ids.folder }).id;
  db.addToCollection(ids.coll, [ids.a]);
  ids.search = Number(db.addSavedSearch('Text', 'mine', { searchText: 'mine' }, 0).lastInsertRowid);
  db.addSavedNote('PMV');
  ids.quick = d().prepare("SELECT id FROM saved_notes WHERE text = 'PMV'").get().id;
  const before = owned(ids);

  // A library whose notes for a.mp4 are exactly the user's ("mine" as the title, "PMV" as the only tag).
  const one = stashLike(path.join(tmp, 'one.sqlite'), { title: 'mine', tag: 'PMV' });
  await run(() => job.open({ file: one }));
  await run(() => job.apply({}));
  // A second library with the same dates: the same source key, its Stash text now differs (a re-run's "update").
  const two = stashLike(path.join(tmp, 'two.sqlite'), { title: 'mine', tag: 'PMV', extraTag: 'Wall' });
  await run(() => job.open({ file: two }));
  const keyOf = (file) => { const sdb = new (require('better-sqlite3'))(file, { readonly: true }); try { return log.sourceKey(sdb); } finally { sdb.close(); } };
  assert.strictEqual(keyOf(one), keyOf(two), 'two libraries built with the same dates: one source key');
  assert.strictEqual(job.currentPlan().sourceKey, keyOf(one));
  await run(() => job.apply({}));
  const notesA = JSON.parse(d().prepare('SELECT user_notes FROM media WHERE id = ?').get(ids.a).user_notes).map((n) => n.text);
  assert.ok(notesA.includes('PMV') && notesA.includes('mine'), 'the user\'s notes are never rewritten by a re-run: ' + JSON.stringify(notesA));
  await job.close();

  const imports = require('../lib/stash/takeout').listImports();
  assert.strictEqual(imports.length, 1, 'one import in the list (one key)');
  const source = imports[0].source;
  await run(() => job.takeOut(source));
  const after = owned(ids);
  assert.deepStrictEqual(after.a.map((r) => ({ ...r, view_count: undefined })), before.a.map((r) => ({ ...r, view_count: undefined })), 'notes and rating of a.mp4 as the user had them');
  for (const k of ['c', 'studio', 'person', 'userLink', 'folder', 'coll', 'collItems', 'search', 'quick']) {
    assert.deepStrictEqual(after[k], before[k], k);
  }
  // What the imports made is gone: no "Series (2)" collection, no Stash link on b.mp4.
  assert.strictEqual(d().prepare("SELECT COUNT(*) AS n FROM collections WHERE name LIKE 'Series (%'").get().n, 0);
  assert.strictEqual(d().prepare("SELECT COUNT(*) AS n FROM media_people WHERE source = 'stash'").get().n, 0);
  await job.close();
});
