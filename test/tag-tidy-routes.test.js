/**
 * /api/tags/* and /api/media/:id/tags over HTTP against the real Express app
 * (server/tags-routes.js): response shapes, validation, 404, 423, and the old
 * POST /api/media/:id/metadata with a tags list.
 */

require('./helpers/no-real-lm');   // never the user's own LM Studio
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-tag-routes-'));
process.env.VAULT_DB = path.join(tmp, 'library.db');
process.env.VAULT_SETTINGS_FILE = path.join(tmp, 'settings.json');
process.env.VAULT_OFFLINE = '1';
delete process.env.VAULT_DB_PASSWORD;

const config = require('../config');
config.embeddings.enabled = false;
const db = require('../lib/database');
const vault = require('../lib/vault');
const tidy = require('../lib/tag-tidy');
const { app } = require('../server/index');

let server;
let base;
const ids = {};

test.before(async () => {
  db.init();
  db.get().pragma('synchronous = OFF');
  const add = (name, tags) => {
    const fp = path.join(tmp, name);
    db.saveMedia({ filepath: fp, filename: name, mediaType: 'video', tags });
    ids[name] = db.getMediaId(fp);
  };
  add('a.mp4', ['outdoor', 'beach']);
  add('b.mp4', ['outside', 'beach']);
  add('c.mp4', ['Beaches']);
  add('d.mp4', ['garden']);
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  await tidy._idle();
  await new Promise((resolve) => server.close(resolve));
  if (server.closeAllConnections) server.closeAllConnections();
  db.close();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
});

const get = async (p) => { const r = await fetch(base + p); return { status: r.status, body: await r.json() }; };
const post = async (p, body) => {
  const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};
const tidyReady = async () => {
  for (let i = 0; i < 100; i++) {
    const r = await get('/api/tags/tidy');
    if (r.body.state === 'ready') return r;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error('the tidy list never became ready');
};

test('the setting is on by default, is stored in the settings file, and takes true or false only', async () => {
  const first = await tidyReady();
  assert.strictEqual(first.body.autoSpelling, true);
  for (const v of ['yes', 1, null, undefined]) {
    const r = await post('/api/tags/settings', { mergeTagSpellings: v });
    assert.deepStrictEqual([r.status, r.body.code], [400, 'BAD_SETTING']);
  }
  const off = await post('/api/tags/settings', { mergeTagSpellings: false });
  assert.deepStrictEqual([off.status, off.body.mergeTagSpellings], [200, false]);
  assert.strictEqual(JSON.parse(fs.readFileSync(process.env.VAULT_SETTINGS_FILE, 'utf8')).mergeTagSpellings, false);
  assert.strictEqual((await get('/api/tags/tidy')).body.autoSpelling, false);
  const on = await post('/api/tags/settings', { mergeTagSpellings: true });
  assert.strictEqual(on.body.mergeTagSpellings, true);
  await tidy._idle();
});

test('GET /api/tags/tidy: the shape, and the first tidy merged the spelling by itself', async () => {
  const r = await tidyReady();
  assert.deepStrictEqual(Object.keys(r.body).sort(), ['autoSpelling', 'counts', 'groups', 'moreGroups', 'state']);
  assert.deepStrictEqual(Object.keys(r.body.counts).sort(), ['apart', 'merged', 'review', 'tags']);
  assert.strictEqual(r.body.counts.merged, 1);
  for (const g of r.body.groups) {
    assert.ok(typeof g.id === 'string' && ['spelling', 'same', 'together'].includes(g.kind));
    assert.ok(g.tags.every(t => typeof t.tag === 'string' && Number.isInteger(t.files)) && typeof g.keep === 'string');
  }
  const c = await get(`/api/media/${ids['c.mp4']}/tags`);
  assert.deepStrictEqual(c.body, { own: [], ai: ['beach'], removed: [] });
  const job = await get('/api/tags/job');
  assert.deepStrictEqual(job.body, { running: false, kind: null, done: 0, total: 0 });
});

test('merge, the merged list, split again', async () => {
  const m = await post('/api/tags/merge', { tags: ['outdoor', 'outside'], keep: 'outdoor' });
  assert.strictEqual(m.status, 200);
  assert.deepStrictEqual(Object.keys(m.body).sort(), ['files', 'keep', 'mergeId', 'undo']);
  assert.deepStrictEqual([m.body.files, m.body.keep], [1, 'outdoor']);
  assert.deepStrictEqual((await get(`/api/media/${ids['b.mp4']}/tags`)).body.ai, ['outdoor', 'beach']);
  const list = await get('/api/tags/merges?q=outside&offset=0');
  assert.strictEqual(list.body.total, 1);
  const row = list.body.merges[0];
  assert.deepStrictEqual(Object.keys(row).sort(), ['createdAt', 'files', 'from', 'id', 'kind', 'to']);
  assert.deepStrictEqual([row.id, row.kind, row.from, row.to, row.files], [m.body.mergeId, 'user', ['outside'], 'outdoor', 1]);
  assert.strictEqual((await get('/api/tags/merges')).body.total, 2);
  const tags = await get('/api/tags?q=outside');
  assert.deepStrictEqual([tags.body.total, tags.body.mergedInto], [0, 'outdoor']);
  const s = await post(`/api/tags/merges/${m.body.mergeId}/split`, {});
  assert.deepStrictEqual([Object.keys(s.body).sort(), s.body.files], [['files', 'undo'], 1]);
  assert.deepStrictEqual((await get(`/api/media/${ids['b.mp4']}/tags`)).body.ai, ['outside', 'beach']);
  assert.strictEqual((await post(`/api/tags/merges/${m.body.mergeId}/split`, {})).status, 404);
  const apart = await get('/api/tags/apart');
  assert.strictEqual(apart.body.total, 1);
  assert.deepStrictEqual([apart.body.apart[0].tags, apart.body.apart[0].source], [['outdoor', 'outside'], 'split']);
  const lifted = await post('/api/tags/apart/remove', { id: apart.body.apart[0].id });
  assert.deepStrictEqual([lifted.body.ok, typeof lifted.body.undo], [true, 'string']);
});

test('kept apart: add, list, remove', async () => {
  const a = await post('/api/tags/apart', { tags: ['Garden', 'beach'] });
  assert.deepStrictEqual([a.status, a.body.tags], [200, ['beach', 'garden']]);
  const list = await get('/api/tags/apart');
  assert.deepStrictEqual(Object.keys(list.body.apart[0]).sort(), ['createdAt', 'id', 'source', 'tags']);
  assert.strictEqual(list.body.apart[0].source, 'user');
  assert.strictEqual((await get('/api/tags/tidy')).body.counts.apart, 1);
  assert.strictEqual((await post('/api/tags/apart/remove', { id: a.body.id })).status, 200);
  assert.strictEqual((await post('/api/tags/apart/remove', { id: a.body.id })).status, 404);
});

test('a file\'s tags: add, remove, make it mine, restore; the row comes back with the answer', async () => {
  const id = ids['a.mp4'];
  const add = await post(`/api/media/${id}/tags`, { op: 'add', tag: '  My   Trip ' });
  assert.strictEqual(add.status, 200);
  assert.deepStrictEqual(Object.keys(add.body).sort(), ['ai', 'own', 'removed', 'row']);
  assert.deepStrictEqual([add.body.own, add.body.ai, add.body.removed], [['My Trip'], ['outdoor', 'beach'], []]);
  assert.strictEqual(add.body.row.id, id);
  assert.deepStrictEqual(JSON.parse(add.body.row.tags), ['My Trip', 'outdoor', 'beach']);
  assert.deepStrictEqual(JSON.parse(add.body.row.tags_clean), ['my trip', 'outdoor', 'beach']);
  const rem = await post(`/api/media/${id}/tags`, { op: 'remove', tag: 'beach' });
  assert.deepStrictEqual([rem.body.own, rem.body.ai, rem.body.removed], [['My Trip'], ['outdoor'], ['beach']]);
  const own = await post(`/api/media/${id}/tags`, { op: 'own', tag: 'outdoor' });
  assert.deepStrictEqual([own.body.own, own.body.ai], [['My Trip', 'outdoor'], []]);
  const back = await post(`/api/media/${id}/tags`, { op: 'restore', tag: 'beach' });
  assert.deepStrictEqual([back.body.ai, back.body.removed], [['beach'], []]);
  const all = await get('/api/tags?q=trip&limit=5');
  assert.deepStrictEqual(Object.keys(all.body).sort(), ['state', 'tags', 'total']);
});

test('the old metadata route with a tags list keeps the AI\'s words', async () => {
  const id = ids['d.mp4'];
  const r = await post(`/api/media/${id}/metadata`, { tags: ['flowers'], description: 'A garden' });
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(JSON.parse(r.body.tags), ['flowers']);
  assert.strictEqual(r.body.description, 'A garden');
  assert.deepStrictEqual((await get(`/api/media/${id}/tags`)).body, { own: ['flowers'], ai: [], removed: ['garden'] });
  assert.strictEqual(db.get().prepare('SELECT ai FROM media_tag_src WHERE media_id = ?').pluck().get(id), '["garden"]');
});

test('validation: what is not a tag, a list, an id or a page is a 400, a missing file a 404', async () => {
  const cases = [
    ['/api/tags/merge', {}, 'BAD_TAGS'],
    ['/api/tags/merge', { tags: 'outdoor', keep: 'x' }, 'BAD_TAGS'],
    ['/api/tags/merge', { tags: [], keep: 'x' }, 'BAD_TAGS'],
    ['/api/tags/merge', { tags: ['a', 5], keep: 'x' }, 'BAD_TAG'],
    ['/api/tags/merge', { tags: ['a', 'b'] }, 'BAD_TAG'],
    ['/api/tags/merge', { tags: ['a', 'b'], keep: '   ' }, 'BAD_TAG'],
    ['/api/tags/merge', { tags: ['a', 'b'], keep: 'k'.repeat(101) }, 'TAG_TOO_LONG'],
    ['/api/tags/merge', { tags: ['a', 'A', ' a '], keep: 'a' }, 'NOTHING_TO_MERGE'],
    ['/api/tags/merge', { tags: Array.from({ length: 51 }, (_, i) => `t${i}`), keep: 'a' }, 'TOO_MANY_TAGS'],
    ['/api/tags/apart', { tags: ['only one'] }, 'BAD_TAGS'],
    ['/api/tags/apart', { tags: ['a', 'A'] }, 'BAD_TAGS'],
    ['/api/tags/apart/remove', { id: '1' }, 'BAD_ID'],
    ['/api/tags/apart/remove', {}, 'BAD_ID'],
    [`/api/media/${ids['a.mp4']}/tags`, { op: 'delete', tag: 'x' }, 'BAD_OP'],
    [`/api/media/${ids['a.mp4']}/tags`, { op: 'add' }, 'BAD_TAG'],
    [`/api/media/${ids['a.mp4']}/tags`, { op: 'add', tag: ['x'] }, 'BAD_TAG'],
    [`/api/media/${ids['a.mp4']}/tags`, { op: 'own', tag: 'never seen' }, 'NOT_AN_AI_TAG'],
    ['/api/media/abc/tags', { op: 'add', tag: 'x' }, 'BAD_ID'],
    ['/api/tags/merges/0/split', {}, 'BAD_ID'],
    ['/api/tags/undo', {}, 'BAD_TOKEN'],
    ['/api/tags/undo', { token: 'x'.repeat(32) }, 'BAD_TOKEN'],
    [`/api/media/${ids['a.mp4']}/metadata`, { tags: Array.from({ length: 150 }, (_, i) => `typed ${i}`) }, 'TOO_MANY_TAGS'],
  ];
  for (const [p, body, code] of cases) {
    const r = await post(p, body);
    assert.deepStrictEqual([r.status, r.body.code], [400, code], `${p} ${JSON.stringify(body).slice(0, 60)}`);
    assert.ok(!/—/.test(r.body.error));
  }
  for (const p of ['/api/tags?offset=-1', '/api/tags?limit=0', '/api/tags?limit=201', '/api/tags?offset=1.5', '/api/tags/merges?offset=x', `/api/tags?q=${'q'.repeat(201)}`, '/api/tags?q=a&q=b']) {
    const r = await get(p);
    assert.deepStrictEqual([r.status, r.body.code], [400, 'BAD_QUERY'], p);
  }
  assert.strictEqual((await get('/api/media/987654/tags')).status, 404);
  assert.strictEqual((await post('/api/media/987654/tags', { op: 'add', tag: 'x' })).status, 404);
  assert.strictEqual((await get('/api/media/0/tags')).status, 400);
  // Nothing above made a merge or a rule.
  assert.strictEqual((await get('/api/tags/merges')).body.total, 1);
});

test('undo over HTTP: the merge is taken back once, then the token is stale', async () => {
  const add = (name, tags) => {
    const fp = path.join(tmp, name);
    db.saveMedia({ filepath: fp, filename: name, mediaType: 'video', tags });
    ids[name] = db.getMediaId(fp);
  };
  add('e.mp4', ['yard']);
  add('f.mp4', ['lawn']);
  const m = await post('/api/tags/merge', { tags: ['yard', 'lawn'], keep: 'yard' });
  assert.match(m.body.undo, /^[0-9a-f]{32}$/);
  assert.deepStrictEqual((await get(`/api/media/${ids['f.mp4']}/tags`)).body.ai, ['yard']);
  const u = await post('/api/tags/undo', { token: m.body.undo });
  assert.deepStrictEqual([u.status, u.body], [200, { files: 1 }]);
  assert.deepStrictEqual((await get(`/api/media/${ids['f.mp4']}/tags`)).body.ai, ['lawn']);
  assert.strictEqual((await get('/api/tags/merges?q=lawn')).body.total, 0);
  const again = await post('/api/tags/undo', { token: m.body.undo });
  assert.deepStrictEqual([again.status, again.body.code], [409, 'UNDO_STALE']);
  assert.ok(again.body.error.length > 10 && !/\u2014/.test(again.body.error));
  const k = await post('/api/tags/apart', { tags: ['yard', 'lawn'] });
  assert.match(k.body.undo, /^[0-9a-f]{32}$/);
  assert.deepStrictEqual((await post('/api/tags/undo', { token: k.body.undo })).body, { files: 0 });
  assert.ok(!(await get('/api/tags/apart')).body.apart.some(a => a.id === k.body.id));
});

test('switching the setting on merges the spellings that waited, without anything else asking', async () => {
  await post('/api/tags/settings', { mergeTagSpellings: false });
  const add = (name, tags) => {
    const fp = path.join(tmp, name);
    db.saveMedia({ filepath: fp, filename: name, mediaType: 'video', tags });
    ids[name] = db.getMediaId(fp);
  };
  add('g.mp4', ['lamp']);
  add('h.mp4', ['lamp']);
  add('i.mp4', ['Lamps']);
  await tidyReady();                 // the count is current: nothing is due by itself
  assert.deepStrictEqual((await get(`/api/media/${ids['i.mp4']}/tags`)).body.ai, ['Lamps']);
  const on = await post('/api/tags/settings', { mergeTagSpellings: true });
  assert.strictEqual(on.body.autoSpelling, true);
  // No GET /api/tags/tidy from here on: the switch alone must do it.
  for (let i = 0; i < 100; i++) {
    if (db.get().prepare("SELECT 1 FROM tag_merges WHERE from_tag = 'lamps'").get() && !(await get('/api/tags/job')).body.running) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.deepStrictEqual((await get(`/api/media/${ids['i.mp4']}/tags`)).body.ai, ['lamp']);
  await tidy._idle();
});

test('every route is 423 while the vault is locked', async () => {
  vault.bootLocked();
  try {
    for (const p of ['/api/tags/tidy', '/api/tags', '/api/tags/merges', '/api/tags/apart', '/api/tags/job', `/api/media/${ids['a.mp4']}/tags`]) {
      assert.strictEqual((await get(p)).status, 423, p);
    }
    for (const [p, body] of [['/api/tags/merge', { tags: ['a', 'b'], keep: 'a' }], ['/api/tags/apart', { tags: ['a', 'b'] }],
      ['/api/tags/settings', { mergeTagSpellings: true }], [`/api/media/${ids['a.mp4']}/tags`, { op: 'add', tag: 'x' }], ['/api/tags/merges/1/split', {}],
      ['/api/tags/undo', { token: '0'.repeat(32) }]]) {
      assert.strictEqual((await post(p, body)).status, 423, p);
    }
  } finally {
    vault._locked = false;
  }
});
