/**
 * Person and studio names in the library search (lib/library-query.js
 * nameWiden): a search whose whole text is a person's or studio's name or
 * other name also shows the person's files (visible face groups), the
 * studio's files and the text matches of their other names. A search that
 * names nobody runs exactly the SQL, with exactly the parameters, it ran
 * before; the page line is escaped.
 */

require('./helpers/no-real-lm');   // never the user's own LM Studio
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-namesearch-'));
process.env.VAULT_DB = path.join(tmp, 'library.db');
process.env.VAULT_SETTINGS_FILE = path.join(tmp, 'settings.json');
process.env.VAULT_OFFLINE = '1';
delete process.env.VAULT_DB_PASSWORD;

const db = require('../lib/database');
const q = require('../lib/library-query');

const ID = {};
const T = '2026-01-02T03:04:05.000Z';
const MODEL = 'm1';
const sql = () => db.get();

let n = 0;
function media(key, filename, f = {}) {
  n++;
  const r = sql().prepare(`INSERT INTO media (filepath, filename, media_type, description, faces_model, studio_id, created_at, filesize_bytes, user_trashed)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`).run(`/lib/${filename}`, filename, f.type || 'video', f.description || '', f.facesModel === undefined ? MODEL : f.facesModel,
    f.studio ?? null, `2024-01-${String(n).padStart(2, '0')} 00:00:00`, f.size ?? n * 10);
  ID[key] = Number(r.lastInsertRowid);
  return ID[key];
}
function person(key, name, f = {}) {
  const r = sql().prepare(`INSERT INTO face_people (name, name_key, aliases, hidden, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(name, name == null ? null : name.trim().toLowerCase(), f.aliases ?? null, f.hidden ? 1 : 0, T, T);
  ID[key] = Number(r.lastInsertRowid);
  return ID[key];
}
function studio(key, name, f = {}) {
  const r = sql().prepare(`INSERT INTO studios (name, name_key, aliases, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`)
    .run(name, name.toLowerCase(), f.aliases ?? null, T, T);
  ID[key] = Number(r.lastInsertRowid);
  return ID[key];
}
function face(mediaKey, personKey, f = {}) {
  sql().prepare(`INSERT INTO face_groups (media_id, best_bbox, model, hidden, cluster_id, created_at) VALUES (?, '[0,0,1,1]', ?, ?, ?, ?)`)
    .run(ID[mediaKey], f.model || MODEL, f.hidden ? 1 : 0, personKey == null ? null : ID[personKey], T);
}

test.before(() => {
  db.init();
  sql().pragma('synchronous = OFF');
  person('aria', 'Aria Vale', { aliases: 'Ari V\nAria Valentine' });
  person('hiddenP', 'Shadow Person', { hidden: true });
  person('nofaces', 'Lena Quill', { aliases: 'LQ Star' });
  person('nova', 'Nova');
  person('unnamed', null);
  studio('acme', 'Acme Films', { aliases: 'Acme Co' });
  studio('novaS', 'Nova');
  // Short names: other names too short to use as text.
  person('shortP', 'Rina Moor', { aliases: 'Ri\nRM\nRin' });
  person('red', 'Red');
  person('quiet', 'Quiet Moss', { aliases: 'QM' });
  studio('bmS', 'Bolt Media', { aliases: 'BM' });

  media('ariaNamed', 'Aria Vale beach.mp4');
  media('ariaFace', 'clip_0001.mp4');
  media('ariaFace2', 'holiday.jpg', { type: 'image' });
  media('ariaHiddenFace', 'clip_0002.mp4');
  media('ariaOldModel', 'clip_0003.mp4');
  media('ariaTrashed', 'clip_0004.mp4');
  media('ariaAlias', 'Ari V interview.mp4');
  media('ariaAlias2', 'aria valentine set.mp4');
  media('shadowFace', 'clip_0005.mp4');
  media('lqNamed', 'LQ Star live.mp4');
  media('lenaNamed', 'lena quill.mp4');
  media('acmeFile', 'clip_0006.mp4');
  media('acmeNamed', 'acme films trailer.mp4');
  media('acmeCo', 'Acme Co promo.mp4');
  media('novaFace', 'clip_0007.mp4');
  media('novaStudio', 'clip_0008.mp4');
  media('novaNamed', 'nova.mp4');
  media('doc', 'aria vale notes.pdf', { type: 'document' });
  media('beach', 'beach_sunset.mp4', { description: 'waves at sunset' });
  media('other', 'unrelated.mp4');
  media('rinaNamed', 'rina moor.mp4');
  media('rinaFace', 'clip_0009.mp4');
  media('paris', 'Paris trip.mp4');
  media('safari', 'safari 2019.mp4');
  media('avatar', 'avatar.mp4');
  media('rmFile', 'rm -rf notes.mp4');
  media('rinsed', 'rinsed.mp4');
  media('bmw', 'bmw drive.mp4');
  media('bmFile', 'clip_0010.mp4');
  media('redNamed', 'red car.mp4');
  media('redFace', 'clip_0011.mp4');
  media('quietNamed', 'quiet moss.mp4');
  media('qmNamed', 'QM tape.mp4');
  sql().prepare('UPDATE media SET studio_id = ? WHERE id = ?').run(ID.acme, ID.acmeFile);
  sql().prepare('UPDATE media SET studio_id = ? WHERE id = ?').run(ID.novaS, ID.novaStudio);
  sql().prepare('UPDATE media SET user_trashed = 1 WHERE id = ?').run(ID.ariaTrashed);
  face('ariaFace', 'aria');
  face('ariaFace', 'aria');          // two groups in one file: one result
  face('ariaFace2', 'aria');
  face('ariaHiddenFace', 'aria', { hidden: true });
  face('ariaOldModel', 'aria', { model: 'old' });
  face('ariaTrashed', 'aria');
  face('shadowFace', 'hiddenP');
  face('novaFace', 'nova');
  face('other', 'unnamed');
  face('rinaFace', 'shortP');
  face('redFace', 'red');
  sql().prepare('UPDATE media SET studio_id = ? WHERE id = ?').run(ID.bmS, ID.bmFile);
});
test.after(() => {
  db.close();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
});

const keysOf = (ids) => {
  const back = new Map(Object.entries(ID).filter(([k]) => !/^(aria|hiddenP|nofaces|nova|unnamed|acme|novaS|shortP|red|quiet|bmS)$/.test(k)).map(([k, v]) => [v, k]));
  return [...ids].map(id => back.get(id)).sort();
};
async function run(text, opts = {}, extra = {}) {
  const spec = q.normalizeSpec({ search: { text, ...opts }, ...extra });
  const auto = [...(await q.allIds(spec)).ids];
  try {
    for (const smallSet of [1e9, -1]) {
      q._tuning.smallSet = smallSet;
      assert.deepStrictEqual([...(await q.allIds(spec)).ids], auto, `paths agree: ${text}`);
    }
  } finally { q._tuning.smallSet = null; }
  return auto;
}
const keys = async (text, opts, extra) => keysOf(await run(text, opts, extra));
async function withFeature(on, fn) {
  const was = q._nameSearch.enabled;
  q._nameSearch.enabled = on;
  try { return await fn(); } finally { q._nameSearch.enabled = was; }
}

// ── Widening ────────────────────────────────────────────────────────────────

test('a person name: the text matches, the files with their face, and their other names', async () => {
  assert.deepStrictEqual(await keys('Aria Vale'),
    ['ariaAlias', 'ariaAlias2', 'ariaFace', 'ariaFace2', 'ariaNamed']);
  // Before: the text alone ("aria vale" is inside "aria valentine set").
  assert.deepStrictEqual(await withFeature(false, () => keys('Aria Vale')), ['ariaAlias2', 'ariaNamed']);
  const r = await q.query(q.normalizeSpec({ search: { text: 'Aria Vale' } }));
  assert.deepStrictEqual(r.search.names, { on: true, matches: [{ kind: 'person', id: ID.aria, name: 'Aria Vale' }] });
});

test('hidden faces, faces of an older model and trashed files stay out (as on the person page)', async () => {
  const got = await keys('Aria Vale');
  for (const k of ['ariaHiddenFace', 'ariaOldModel', 'ariaTrashed', 'doc']) assert.ok(!got.includes(k), k);
  // The Trash view still applies the person to trashed files.
  assert.deepStrictEqual(await keys('Aria Vale', {}, { filters: { trashed: '1' } }), ['ariaTrashed']);
});

test('an other name finds the files named with the main name and the faces', async () => {
  assert.deepStrictEqual(await keys('Ari V'), ['ariaAlias', 'ariaAlias2', 'ariaFace', 'ariaFace2', 'ariaNamed']);
  assert.deepStrictEqual(await withFeature(false, () => keys('Ari V')), ['ariaAlias']);
});

test('a studio name and a studio other name', async () => {
  assert.deepStrictEqual(await keys('Acme Films'), ['acmeCo', 'acmeFile', 'acmeNamed']);
  assert.deepStrictEqual(await keys('acme co'), ['acmeCo', 'acmeFile', 'acmeNamed']);
  const r = await q.query(q.normalizeSpec({ search: { text: 'acme co' } }));
  assert.deepStrictEqual(r.search.names.matches, [{ kind: 'studio', id: ID.acme, name: 'Acme Films' }]);
});

test('a hidden person never widens a search', async () => {
  assert.deepStrictEqual(await keys('Shadow Person'), []);
  const r = await q.query(q.normalizeSpec({ search: { text: 'Shadow Person' } }));
  assert.strictEqual(r.search.names, undefined);
});

test('a person with no faces widens the text side only (their other names)', async () => {
  assert.deepStrictEqual(await keys('Lena Quill'), ['lenaNamed', 'lqNamed']);
  assert.deepStrictEqual(await keys('LQ Star'), ['lenaNamed', 'lqNamed']);
});

test('several matches: a person and a studio with the same name are both included', async () => {
  assert.deepStrictEqual(await keys('nova'), ['novaFace', 'novaNamed', 'novaStudio']);
  const r = await q.query(q.normalizeSpec({ search: { text: 'Nova' } }));
  assert.deepStrictEqual(r.search.names.matches.map(m => m.kind), ['person', 'studio']);
});

test('case and spacing follow the name keys; no fuzzy, partial or accent-folded names', async () => {
  const full = ['ariaAlias', 'ariaAlias2', 'ariaFace', 'ariaFace2', 'ariaNamed'];
  assert.deepStrictEqual(await keys('  ARIA   vale '), full);
  assert.deepStrictEqual(await keys('ａｒｉａ vale'), full);   // NFKC, as labelKey
  for (const text of ['Aria', 'Aria Val', 'Aria Vale beach', 'Ária Vale', 'Aira Vale']) {
    const on = await keys(text);
    const off = await withFeature(false, () => keys(text));
    assert.deepStrictEqual(on, off, text);
  }
});

test('fuzzy mode widens the same way; boolean searches and quoted phrases are as before', async () => {
  assert.deepStrictEqual(await keys('Aria Vale', { fuzzy: true }),
    ['ariaAlias', 'ariaAlias2', 'ariaFace', 'ariaFace2', 'ariaNamed']);
  for (const text of ['Aria Vale OR beach', '"Aria Vale"', '"Aria Vale" AND NOT beach', 'NOT "Aria Vale"', 'Aria AND Vale']) {
    const on = await keys(text);
    const off = await withFeature(false, () => keys(text));
    assert.deepStrictEqual(on, off, text);
    const r = await q.query(q.normalizeSpec({ search: { text } }));
    assert.strictEqual(r.search.names, undefined, text);
  }
});

test('"Only match the text" (search.onlyText) switches the widening off and says so', async () => {
  assert.deepStrictEqual(await keys('Aria Vale', { onlyText: true }), ['ariaAlias2', 'ariaNamed']);
  const r = await q.query(q.normalizeSpec({ search: { text: 'Aria Vale', onlyText: true } }));
  assert.deepStrictEqual(r.search.names, { on: false, matches: [{ kind: 'person', id: ID.aria, name: 'Aria Vale' }] });
  assert.throws(() => q.normalizeSpec({ search: { text: 'x', onlyText: 'yes' } }), /search.onlyText must be true or false/);
  // Not sent: the spec is the same object as before.
  assert.deepStrictEqual(Object.keys(q.normalizeSpec({ search: { text: 'x' } }).search).sort(),
    ['fuzzy', 'metadataOnly', 'semantic', 'subtitles', 'text']);
});

// ── Short names ──────────────────────────────────────────────────────────

test('short other names are never run as loose text: no "Paris trip" or "avatar" for a name with "Ri" and "RM"', async () => {
  assert.deepStrictEqual(await keys('Rina Moor'), ['rinaFace', 'rinaNamed']);
  for (const k of ['rmFile', 'rinsed']) assert.ok(!(await keys('Rina Moor')).includes(k), k);
  // The verifier's case: Aria Vale with other names "Ari" and "AV".
  const people = require('../lib/faces/people');
  people.update(ID.aria, { aliases: ['Ari V', 'Aria Valentine', 'Ari', 'AV'] });
  try {
    const got = await keys('Aria Vale');
    for (const k of ['paris', 'safari', 'avatar']) assert.ok(!got.includes(k), k);
    assert.deepStrictEqual(got, ['ariaAlias', 'ariaAlias2', 'ariaFace', 'ariaFace2', 'ariaNamed']);
  } finally { people.update(ID.aria, { aliases: ['Ari V', 'Aria Valentine'] }); }
});

test('a studio other name "BM" never pulls in "bmw drive"', async () => {
  assert.deepStrictEqual(await keys('Bolt Media'), ['bmFile']);
});

test('other names of 4 or more letters run as whole words, never inside a word', async () => {
  person('wordP', 'Tess Lark', { aliases: 'Lark Bird' });
  media('larkBird', 'lark bird song.mp4');
  media('skylark', 'skylarkbird.mp4');
  media('larkBirds', 'lark birds.mp4');
  assert.deepStrictEqual(await keys('Tess Lark'), ['larkBird']);
});

test('a one-word name under 4 letters never widens: text only, no line', async () => {
  for (const text of ['Red', 'BM', 'RM', 'Ri', 'QM']) {
    const on = await keys(text);
    const off = await withFeature(false, () => keys(text));
    assert.deepStrictEqual(on, off, text);
    const r = await q.query(q.normalizeSpec({ search: { text } }));
    assert.strictEqual(r.search.names, undefined, text);
  }
  assert.ok(!(await keys('Red')).includes('redFace'));
});

test('no line when the widening adds nothing (no faces, no usable other names)', async () => {
  assert.deepStrictEqual(await keys('Quiet Moss'), ['quietNamed']);
  for (const onlyText of [false, true]) {
    const r = await q.query(q.normalizeSpec({ search: { text: 'Quiet Moss', onlyText } }));
    assert.strictEqual(r.search.names, undefined, String(onlyText));
  }
  // The same person with a face shows the line again.
  media('quietFace', 'clip_0300.mp4');
  face('quietFace', 'quiet');
  require('../lib/faces/store').bumpPeople();
  const r = await q.query(q.normalizeSpec({ search: { text: 'Quiet Moss' } }));
  assert.deepStrictEqual(r.search.names, { on: true, matches: [{ kind: 'person', id: ID.quiet, name: 'Quiet Moss' }] });
  const off = await q.query(q.normalizeSpec({ search: { text: 'Quiet Moss', onlyText: true } }));
  assert.strictEqual(off.search.names.on, false);
});

// ── The no-match guarantee ─────────────────────────────────────────────────

/**
 * Every statement the query prepares and runs, with its parameters, as text.
 * Temp set names (lq_set_N) are numbered per run, so they are normalised.
 * The names reads (tagged NAMES_TAG) are returned apart.
 */
async function capture(fn) {
  const d = sql();
  const log = [];
  const tagged = [];
  q.clearPlans();   // before the patch: dropping older sets is not this run's SQL
  const origPrepare = d.prepare;
  const origExec = d.exec;
  const norm = (s) => String(s).replace(/lq_set_\d+/g, 'lq_set_N').replace(/\s+/g, ' ').trim();
  d.prepare = function (src) {
    const st = origPrepare.call(this, src);
    const entry = (args) => {
      const line = `${norm(src)} <- ${JSON.stringify(args)}`;
      (String(src).includes(q.NAMES_TAG) ? tagged : log).push(line);
    };
    return new Proxy(st, {
      get(target, prop, receiver) {
        const v = target[prop];
        if (typeof v !== 'function') return v;
        if (['run', 'get', 'all', 'iterate'].includes(prop)) return (...args) => { entry(args); return v.apply(target, args); };
        if (['pluck', 'raw', 'expand', 'safeIntegers'].includes(prop)) return (...args) => { v.apply(target, args); return receiver; };
        return v.bind(target);
      },
    });
  };
  d.exec = function (src) { log.push(`EXEC ${norm(src)}`); return origExec.call(this, src); };
  try {
    await fn();
  } finally {
    d.prepare = origPrepare;
    d.exec = origExec;
  }
  return { log, tagged };
}

const NON_NAME = [
  { search: { text: 'beach' } },
  { search: { text: 'sunset beach' } },
  { search: { text: 'Aria' } },
  { search: { text: 'Aria Valen' } },
  { search: { text: 'ari' } },
  { search: { text: 'x' } },
  { search: { text: 'sunsat', fuzzy: true } },
  { search: { text: 'Aria Vale OR beach' } },
  { search: { text: '"Aria Vale"' } },
  { search: { text: 'beach AND NOT sunset' } },
  { search: { text: 'beach', metadataOnly: true, subtitles: true } },
  { search: { text: 'clip' }, filters: { mediaTypes: ['video'] }, sort: { field: 'name', dir: 'asc' } },
  { search: { text: 'clip' }, sort: { field: 'size', dir: 'asc', favesFirst: true }, pageSize: 2 },
  { search: { text: '' } },
  { search: { text: 'Shadow Person' } },          // a hidden person: no match
  { search: { text: 'beach', onlyText: true } },
];

test('no-match guarantee: same SQL, same parameters and same results with the feature on or off', async () => {
  for (const body of NON_NAME) {
    const spec = q.normalizeSpec(body);
    const runAll = async () => {
      const page = await q.query(spec);
      const all = await q.allIds(spec);
      return { page: page.page.ids, total: page.total, search: page.search, ids: [...all.ids] };
    };
    let off, on;
    const a = await withFeature(false, () => capture(async () => { off = await runAll(); }));
    const b = await withFeature(true, () => capture(async () => { on = await runAll(); }));
    assert.deepStrictEqual(on, off, `results: ${JSON.stringify(body)}`);
    assert.deepStrictEqual(b.log, a.log, `SQL: ${JSON.stringify(body)}`);
    assert.ok(a.log.length > 0);
    assert.strictEqual(a.tagged.length, 0, 'feature off: no names reads at all');
    // With it on, the only extra statements are the tagged names reads.
    for (const line of b.tagged) assert.match(line, /^\/\* lq-names \*\/ (SELECT|PRAGMA) /, line);
  }
});

test('no-match guarantee: "Only match the text" on a name runs the SQL of the feature off', async () => {
  const spec = q.normalizeSpec({ search: { text: 'Aria Vale', onlyText: true } });
  let off, on;
  const a = await withFeature(false, () => capture(async () => { off = [...(await q.allIds(spec)).ids]; }));
  const b = await withFeature(true, () => capture(async () => { on = [...(await q.allIds(spec)).ids]; }));
  assert.deepStrictEqual(on, off);
  assert.deepStrictEqual(b.log, a.log);
});

test('a widened search is the only one whose SQL changes', async () => {
  const spec = q.normalizeSpec({ search: { text: 'Aria Vale' } });
  const a = await withFeature(false, () => capture(() => q.allIds(spec)));
  const b = await withFeature(true, () => capture(() => q.allIds(spec)));
  assert.notDeepStrictEqual(b.log, a.log);
  assert.ok(b.log.some(l => l.includes('face_groups')));
});

// ── Paging, counts, sort ─────────────────────────────────────────────────────

test('paging, totals and sort stay consistent when widened', async () => {
  for (const sort of [{ field: 'name', dir: 'asc' }, { field: 'added', dir: 'desc' }, { field: 'size', dir: 'asc', favesFirst: true },
    { field: 'rating', dir: 'asc' }]) {
    const spec = q.normalizeSpec({ search: { text: 'Aria Vale' }, sort, pageSize: 2 });
    const all = [...(await q.allIds(spec)).ids];
    assert.strictEqual(all.length, 5);
    const r = await q.query(spec);
    assert.deepStrictEqual(r.page.ids, all.slice(0, 2), JSON.stringify(sort));
    assert.strictEqual(r.complete, false);
    const ids = await q.idsForQid(r.qid);
    assert.deepStrictEqual([...ids.ids], all);
    const whole = await q.query(q.normalizeSpec({ search: { text: 'Aria Vale' }, sort, pageSize: 500 }));
    assert.deepStrictEqual(whole.page.ids, all);
    assert.strictEqual(whole.total, 5);
  }
  // Name order really is name order.
  const byName = await run('Aria Vale', {}, { sort: { field: 'name', dir: 'asc' } });
  const names = byName.map(id => sql().prepare('SELECT filename FROM media WHERE id = ?').pluck().get(id));
  assert.deepStrictEqual(names, [...names].sort((x, y) => x.toLowerCase().localeCompare(y.toLowerCase())));
});

test('filters still apply to the widened result', async () => {
  assert.deepStrictEqual(await keys('Aria Vale', {}, { filters: { mediaTypes: ['image'] } }), ['ariaFace2']);
  assert.deepStrictEqual(await keys('Aria Vale', {}, { onlyIds: [ID.ariaFace, ID.other] }), ['ariaFace']);
});

// ── The names cache follows every change ───────────────────────────────────

test('the names cache is rebuilt after a rename, a new other name, a merge, a studio rename and a pack import', async () => {
  const people = require('../lib/faces/people');
  const studios = require('../lib/studios');
  const p = person('tmpP', 'Mira Holt');
  media('miraFace', 'clip_0100.mp4');
  face('miraFace', 'tmpP');
  assert.deepStrictEqual(await keys('Mira Holt'), ['miraFace']);

  // Rename.
  people.update(p, { name: 'Mira Stone' });
  assert.deepStrictEqual(await keys('Mira Holt'), []);
  assert.deepStrictEqual(await keys('Mira Stone'), ['miraFace']);

  // A new other name.
  assert.deepStrictEqual(await keys('Mimi'), []);
  people.update(p, { aliases: 'Mimi' });
  assert.deepStrictEqual(await keys('Mimi'), ['miraFace']);

  // Hide and show.
  people.update(p, { hidden: true });
  assert.deepStrictEqual(await keys('Mimi'), []);
  people.update(p, { hidden: false });
  assert.deepStrictEqual(await keys('Mimi'), ['miraFace']);

  // A merge: the other person's faces now count for the kept one, and the
  // merged-away name stops resolving to its old id.
  const p2 = person('tmpP2', 'Mira Twin');
  media('twinFace', 'clip_0101.mp4');
  face('twinFace', 'tmpP2');
  assert.deepStrictEqual(await keys('Mira Twin'), ['twinFace']);
  people.merge([p, p2], p);
  assert.deepStrictEqual(await keys('Mira Stone'), ['miraFace', 'twinFace']);

  // Studio rename.
  const s = studios.create({ name: 'Bright Lot' }).id;
  media('lotFile', 'clip_0102.mp4');
  sql().prepare('UPDATE media SET studio_id = ? WHERE id = ?').run(s, ID.lotFile);
  assert.deepStrictEqual(await keys('Bright Lot'), ['lotFile']);
  studios.update(s, { name: 'Dark Lot' });
  assert.deepStrictEqual(await keys('Bright Lot'), []);
  assert.deepStrictEqual(await keys('Dark Lot'), ['lotFile']);

  // A people pack import adds a person with other names.
  const schema = require('../lib/peoplepack/schema');
  const importer = require('../lib/peoplepack/import');
  media('packNamed', 'Zed Quarry show.mp4');
  assert.deepStrictEqual(await keys('ZQ Star'), []);
  const pack = schema.decode(schema.encode({ label: null, studios: [], memberships: [], people: [{ name: 'Zed Quarry', aliases: ['ZQ Star'] }] }));
  importer.apply(pack, {}, {});
  assert.deepStrictEqual(await keys('ZQ Star'), ['packNamed']);
});

test('a face found later shows up in the next search (the face set follows the faces store)', async () => {
  const store = require('../lib/faces/store');
  person('lateP', 'Late Bloom');
  media('lateFace', 'clip_0200.mp4');
  assert.deepStrictEqual(await keys('Late Bloom'), []);
  face('lateFace', 'lateP');
  store.bumpPeople();   // what every face write path does
  assert.deepStrictEqual(await keys('Late Bloom'), ['lateFace']);
});

test('a write from another connection is seen too (data_version)', async () => {
  const Database = require('better-sqlite3');
  const other = new Database(process.env.VAULT_DB);
  try {
    other.prepare(`INSERT INTO face_people (name, name_key, aliases, created_at, updated_at) VALUES ('Outside Ed', 'outside ed', 'Eddie Outside', ?, ?)`).run(T, T);
  } finally { other.close(); }
  media('edNamed', 'outside ed.mp4');
  media('edAlias', 'eddie outside.mp4');
  const r = await q.query(q.normalizeSpec({ search: { text: 'Outside Ed' } }));
  assert.ok(r.search.names && r.search.names.matches[0].name === 'Outside Ed');
});

test('the Faces people search and the studios search are untouched', async () => {
  const people = require('../lib/faces/people');
  const studios = require('../lib/studios');
  const names = people.list({ q: 'ari', withEmpty: true }).people.map(p => p.name);
  assert.ok(names.includes('Aria Vale'));
  assert.ok(studios.list({ q: 'acme' }).studios.some(s => s.name === 'Acme Films'));
});

// ── Route ─────────────────────────────────────────────────────────────────

test('over HTTP: search.names comes back, onlyText is accepted, and a locked vault still answers 423', async () => {
  const vault = require('../lib/vault');
  const { app } = require('../server/index');
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (body) => fetch(`${base}/api/library/query`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  try {
    const j = await (await post({ search: { text: 'Acme Films' } })).json();
    assert.deepStrictEqual(j.search.names, { on: true, matches: [{ kind: 'studio', id: ID.acme, name: 'Acme Films' }] });
    assert.deepStrictEqual(Object.keys(j).sort(), ['complete', 'page', 'qid', 'search', 'total', 'version']);
    const off = await (await post({ search: { text: 'Acme Films', onlyText: true } })).json();
    assert.strictEqual(off.search.names.on, false);
    const plain = await (await post({ search: { text: 'beach' } })).json();
    assert.deepStrictEqual(Object.keys(plain.search).sort(), ['closeTerms', 'indexProgress', 'indexState', 'mode']);
    vault.bootLocked();
    try {
      assert.strictEqual((await post({ search: { text: 'Acme Films' } })).status, 423);
    } finally { vault._locked = false; }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// ── Page ──────────────────────────────────────────────────────────────────

function pageNoteFn() {
  const src = fs.readFileSync(path.join(__dirname, '..', 'player-lib', 'filters.js'), 'utf8');
  const start = src.indexOf('function searchNamesNoteHtml(');
  const end = src.indexOf('\nfunction onSearchNoteClick', start);
  assert.ok(start > 0 && end > start);
  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext(`${src.slice(start, end)}\n;globalThis.f = searchNamesNoteHtml;`, ctx);
  return ctx.f;
}
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

test('page: the line names who, escapes names, and offers "Only match the text"', () => {
  const f = pageNoteFn();
  const on = f({ on: true, matches: [{ kind: 'person', id: 1, name: 'Aria Vale' }] }, esc);
  assert.match(on, /Also showing files with Aria Vale \(person\)\./);
  assert.match(on, /data-names="off">Only match the text</);
  const both = f({ on: true, matches: [{ kind: 'person', id: 1, name: 'Nova' }, { kind: 'studio', id: 2, name: 'Nova' }] }, esc);
  assert.match(both, /with Nova \(person\) and from Nova \(studio\)/);
  const off = f({ on: false, matches: [{ kind: 'studio', id: 2, name: 'Acme' }] }, esc);
  assert.match(off, /Only matching the text\./);
  assert.match(off, /data-names="on">Also show files from Acme \(studio\)</);
  const evil = f({ on: true, matches: [{ kind: 'person', id: 3, name: '<img src=x onerror=alert(1)>"\'&' }] }, esc);
  assert.ok(!evil.includes('<img'), evil);
  assert.match(evil, /&lt;img src=x onerror=alert\(1\)&gt;&quot;'&amp;/);
  assert.strictEqual(f({ on: true, matches: [] }, esc), '');
  for (const s of [on, both, off]) assert.ok(!s.includes('—'), 'no em dash');
});

test('page source: onlyText is sent only for the text it was chosen for, and the line is escaped', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'player-lib', 'filters.js'), 'utf8');
  assert.match(src, /if \(typeof _onlyTextFor !== 'undefined' && _onlyTextFor !== null && spec\.search\.text && spec\.search\.text === _onlyTextFor\) spec\.search\.onlyText = true;/);
  assert.match(src, /if \(names\) html \+= searchNamesNoteHtml\(names, escapeHtml\);/);
  // Declared before the spec builder uses it.
  assert.ok(src.indexOf('let _onlyTextFor = null;') < src.indexOf('function currentQuerySpec('));
});

// ── People in files without a face (lib/faces/file-links.js, Import from Stash) ──

test('a person in files without a face: the linked files join the search once, trashed ones and hidden people stay out', async () => {
  const links = require('../lib/faces/file-links');
  person('linkP', 'Mara Linden');
  person('linkHidden', 'Veil Hidden', { hidden: true });
  media('linkOnly', 'clip_0900.mp4');
  media('linkBoth', 'clip_0901.mp4');
  media('linkTrashed', 'clip_0902.mp4');
  media('linkOfHidden', 'clip_0903.mp4');
  sql().prepare('UPDATE media SET user_trashed = 1 WHERE id = ?').run(ID.linkTrashed);
  face('linkBoth', 'linkP');
  assert.deepStrictEqual(await keys('Mara Linden'), ['linkBoth']);
  links.linkFiles(ID.linkP, [ID.linkOnly, ID.linkBoth, ID.linkTrashed], 'stash');
  assert.deepStrictEqual(await keys('Mara Linden'), ['linkBoth', 'linkOnly']);
  links.linkFiles(ID.linkHidden, [ID.linkOfHidden], 'stash');
  assert.deepStrictEqual(await keys('Veil Hidden'), []);
  // A person whose only files are linked widens too (widenUseful sees the links).
  person('linkOnlyP', 'Odile Fenwick');
  media('odile', 'clip_0904.mp4');
  links.linkFiles(ID.linkOnlyP, [ID.odile], 'user');
  const r = await q.query(q.normalizeSpec({ search: { text: 'Odile Fenwick' } }));
  assert.deepStrictEqual(r.search.names.matches, [{ kind: 'person', id: ID.linkOnlyP, name: 'Odile Fenwick' }]);
  assert.deepStrictEqual(keysOf(r.page.ids), ['odile']);
  // Taking the link away is seen by the next search.
  links.unlinkFiles(ID.linkOnlyP, [ID.odile]);
  assert.deepStrictEqual(await keys('Odile Fenwick'), []);
});

test('no-match guarantee holds with links in the library: same SQL as the feature off', async () => {
  assert.ok(require('../lib/faces/file-links').hasAny(sql()));
  for (const body of NON_NAME) {
    const spec = q.normalizeSpec(body);
    let off, on;
    const a = await withFeature(false, () => capture(async () => { off = [...(await q.allIds(spec)).ids]; }));
    const b = await withFeature(true, () => capture(async () => { on = [...(await q.allIds(spec)).ids]; }));
    assert.deepStrictEqual(on, off, JSON.stringify(body));
    assert.deepStrictEqual(b.log, a.log, `SQL: ${JSON.stringify(body)}`);
    for (const line of b.tagged) assert.ok(!line.includes('media_people'), `no link read for a search that names nobody: ${line}`);
  }
});
