/**
 * People packs, export (lib/peoplepack/export.js): the picker's list, what a
 * pack holds and what it never holds, details off, studios (members only or
 * all), duplicate names merged before encode, and that every pack built here
 * encodes (schema.encode) as it is.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-ppexport-'));
process.env.VAULT_DB = path.join(tmp, 'library.db');
process.env.VAULT_SETTINGS_FILE = path.join(tmp, 'settings.json');
process.env.VAULT_OFFLINE = '1';
delete process.env.VAULT_DB_PASSWORD;

const db = require('../lib/database');
const exporter = require('../lib/peoplepack/export');
const schema = require('../lib/peoplepack/schema');

const sql = () => db.get();
const T = '2026-01-02T03:04:05.000Z';
const MODEL = 'stub-v1';

function person(name, f = {}) {
  return Number(sql().prepare(`INSERT INTO face_people (name, name_key, favorite, hidden, aliases, urls, description, notes,
    year_start, year_end, born, cover_group_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(name, name == null ? null : name.trim().toLowerCase(), f.favorite ? 1 : 0, f.hidden ? 1 : 0, f.aliases ?? null, f.urls ?? null,
      f.description ?? null, f.notes ?? null, f.yearStart ?? null, f.yearEnd ?? null, f.born ?? null, f.cover ?? null, T, T).lastInsertRowid);
}
function studio(name, f = {}) {
  return Number(sql().prepare(`INSERT INTO studios (name, name_key, aliases, urls, description, notes, year_start, year_end, favorite,
    cover_kind, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(name, name.toLowerCase(), f.aliases ?? null, f.urls ?? null, f.description ?? null, f.notes ?? null,
      f.yearStart ?? null, f.yearEnd ?? null, f.favorite ? 1 : 0, f.cover ?? null, T, T).lastInsertRowid);
}
const member = (sid, pid, ys = null, ye = null) => sql().prepare(
  'INSERT INTO studio_people (studio_id, person_id, year_start, year_end, created_at) VALUES (?, ?, ?, ?, ?)').run(sid, pid, ys, ye, T);
function face(pid, file) {
  const mid = Number(sql().prepare(`INSERT INTO media (filepath, filename, media_type, faces_model) VALUES (?, ?, 'video', ?)`)
    .run(path.join(tmp, file), file, MODEL).lastInsertRowid);
  sql().prepare(`INSERT INTO face_groups (media_id, appearances, best_bbox, det_score, model, cluster_id, created_at)
    VALUES (?, 1, '[0,0,0.1,0.1]', 0.99, ?, ?, ?)`).run(mid, MODEL, pid, T);
}
function clear() {
  for (const t of ['face_people', 'face_groups', 'studios', 'studio_people', 'media']) sql().prepare(`DELETE FROM ${t}`).run();
}

test.before(() => { db.init(); });
test.after(() => { db.close(); try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });
test.beforeEach(clear);

test('candidates: named, not hidden people by name, with counts and no private fields', async () => {
  const b = person('bea', { aliases: 'B\nBee', notes: 'secret' });
  const a = person('Al');
  person(null);
  person('Hidden One', { hidden: true });
  const s = studio('Acme');
  member(s, b);
  face(b, 'x.mp4'); face(b, 'y.mp4');
  const { people } = (await exporter.candidates());
  assert.deepStrictEqual(people, [
    { id: a, name: 'Al', aliases: 0, studios: 0, files: 0, fingerprint: false, picture: false },
    { id: b, name: 'bea', aliases: 2, studios: 1, files: 2, fingerprint: false, picture: false },
  ]);
});

test('a pack leaves out notes, favorites, hidden, unnamed people, covers, ids and timestamps', () => {
  const a = person('Anna', { aliases: 'Annie\nAnna', urls: 'https://anna.example\nhttp://192.168.1.4/x\nhttps://u:p@x.example',
    description: 'About Anna', notes: 'PRIVATE NOTE', favorite: true, cover: 77, yearStart: 2010, yearEnd: 2015, born: '1990-04' });
  const hid = person('Hidden', { notes: 'x' });
  sql().prepare('UPDATE face_people SET hidden = 1 WHERE id = ?').run(hid);
  const unnamed = person(null);
  const s = studio('Acme', { notes: 'STUDIO NOTE', favorite: true, cover: 'upload', urls: 'https://acme.example', yearStart: 2000 });
  member(s, a, 2011, 2012);
  const { pack, counts } = exporter.buildPack({ personIds: [a, hid, unnamed, 999], details: true, studios: false, label: 'Mine' });
  assert.deepStrictEqual(counts, { people: 1, studios: 1, memberships: 1, merged: 0, fingerprints: 0, fingerprintPeople: 0 });
  assert.deepStrictEqual(pack, {
    label: 'Mine',
    people: [{ name: 'Anna', aliases: ['Annie'], urls: ['https://anna.example'], description: 'About Anna', born: '1990-04', yearStart: 2010, yearEnd: 2015 }],
    studios: [{ name: 'Acme', aliases: [], urls: ['https://acme.example'], description: null, yearStart: 2000, yearEnd: null }],
    memberships: [{ person: 0, studio: 0, yearStart: 2011, yearEnd: 2012 }],
  });
  const text = JSON.stringify(pack);
  for (const leak of ['PRIVATE', 'STUDIO NOTE', 'favorite', 'hidden', 'cover', T.slice(0, 10), '"id"', 'notes']) {
    assert.ok(!text.includes(leak), `pack holds ${leak}`);
  }
  schema.decode(schema.encode(pack));
});

test('details off: names, other names, studios and memberships only', () => {
  const a = person('Anna', { aliases: 'Annie', urls: 'https://anna.example', description: 'd', born: '1990', yearStart: 2010 });
  const s = studio('Acme', { aliases: 'ACME Films', urls: 'https://acme.example', description: 'd', yearStart: 2000 });
  member(s, a, 2011);
  const { pack } = exporter.buildPack({ personIds: [a], details: false, studios: false });
  assert.deepStrictEqual(pack.people, [{ name: 'Anna', aliases: ['Annie'] }]);
  assert.deepStrictEqual(pack.studios, [{ name: 'Acme', aliases: ['ACME Films'] }]);
  assert.deepStrictEqual(pack.memberships, [{ person: 0, studio: 0, yearStart: null, yearEnd: null }]);
  assert.strictEqual(pack.label, null);
  const decoded = schema.decode(schema.encode(pack));
  assert.strictEqual(decoded.people[0].description, null);
});

test('studios: members only, or every studio; sorted by name key', () => {
  const a = person('zed');
  const b = person('Amy');
  const s1 = studio('Beta');
  studio('alpha');
  member(s1, a);
  const only = exporter.buildPack({ personIds: [a, b], details: false, studios: false }).pack;
  assert.deepStrictEqual(only.people.map(p => p.name), ['Amy', 'zed']);
  assert.deepStrictEqual(only.studios.map(s => s.name), ['Beta']);
  assert.deepStrictEqual(only.memberships, [{ person: 1, studio: 0, yearStart: null, yearEnd: null }]);
  const all = exporter.buildPack({ personIds: [a], details: false, studios: true }).pack;
  assert.deepStrictEqual(all.studios.map(s => s.name), ['alpha', 'Beta']);
  assert.deepStrictEqual(all.memberships, [{ person: 0, studio: 1, yearStart: null, yearEnd: null }]);
  // Studios alone are a pack too.
  const studiosOnly = exporter.buildPack({ personIds: [], details: false, studios: true });
  assert.strictEqual(studiosOnly.counts.people, 0);
  schema.encode(studiosOnly.pack);
});

test('duplicate names by labelKey are merged into one record before encode', () => {
  const a = person('Anna', { aliases: 'A1', urls: 'https://one.example' });
  const b = person('anna​', { aliases: 'A2', urls: 'https://two.example', description: 'from b', yearStart: 2001, yearEnd: 2003 });
  const c = person('ANNA', { born: '1980' });
  const s1 = studio('S1');
  const s2 = studio('S2');
  member(s1, a);
  member(s1, b, 2002);
  member(s2, c);
  const { pack, counts } = exporter.buildPack({ personIds: [a, b, c], details: true, studios: false });
  assert.strictEqual(counts.merged, 2);
  assert.strictEqual(pack.people.length, 1);
  assert.deepStrictEqual(pack.people[0], {
    name: 'Anna', aliases: ['A1', 'A2'], urls: ['https://one.example', 'https://two.example'],
    description: 'from b', born: '1980', yearStart: 2001, yearEnd: 2003,
  });
  assert.deepStrictEqual(pack.memberships, [
    { person: 0, studio: 0, yearStart: 2002, yearEnd: null },
    { person: 0, studio: 1, yearStart: null, yearEnd: null },
  ]);
  schema.decode(schema.encode(pack));
});

test('caps: other names and links cut to what a pack may hold', () => {
  const aliases = Array.from({ length: 30 }, (_, i) => `Alias ${i}`).join('\n');
  const urls = Array.from({ length: 14 }, (_, i) => `https://site${i}.example/p`).join('\n');
  const a = person('Many', { aliases, urls });
  const { pack } = exporter.buildPack({ personIds: [a], details: true, studios: false });
  assert.strictEqual(pack.people[0].aliases.length, 20);
  assert.strictEqual(pack.people[0].urls.length, 10);
  schema.encode(pack);
});

test('bad requests answer 400', () => {
  for (const bad of [{ personIds: 'x' }, { personIds: [1.5] }, { personIds: [1], details: 'yes' }, { personIds: [1], label: 5 },
    { personIds: [1], label: 'x'.repeat(81) }]) {
    assert.throws(() => exporter.buildPack(bad), (e) => e.status === 400, JSON.stringify(bad));
  }
});

/* ── The picker's list in slices (GET /api/peoplepacks/candidates) ───── */

const peopleLib = require('../lib/faces/people');
const STATS_SQL = /MAX\(g\.id\) AS maxGid/;

function countPrepares(re) {
  const conn = sql();
  const real = conn.prepare.bind(conn);
  const seen = { n: 0, after: 0, stop: false };
  conn.prepare = (s) => { if (re.test(s)) seen.n++; if (seen.stop) seen.after++; return real(s); };
  return { seen, off: () => { delete conn.prepare; } };
}

function manyPeople(n) {
  const ids = [];
  for (let i = 0; i < n; i++) {
    const id = person(`P${String(i).padStart(3, '0')}`, { aliases: i % 3 ? null : 'X' });
    for (let k = 0; k <= i % 4; k++) face(id, `p${i}-${k}.mp4`);
    ids.push(id);
  }
  return ids;
}

test('candidates: the people stats are read once for the list, not once a person, even when that read is slow', async () => {
  manyPeople(30);
  peopleLib.resetCaches();
  // A slow drive: every stats read takes 3 s of the clock (longer than the
  // stats cache lasts, which is how the read came to repeat per person).
  const realNow = Date.now;
  let skew = 0;
  Date.now = () => realNow() + skew;
  const conn = sql();
  const real = conn.prepare.bind(conn);
  let reads = 0;
  conn.prepare = (s) => {
    const st = real(s);
    if (!STATS_SQL.test(s)) return st;
    const wrap = (fn) => (...a) => { reads++; skew += 3000; return fn.apply(st, a); };
    return new Proxy(st, { get: (t, k) => (k === 'iterate' || k === 'all') ? wrap(t[k]) : (typeof t[k] === 'function' ? t[k].bind(t) : t[k]) });
  };
  try {
    const { people } = await exporter.candidates();
    assert.strictEqual(people.length, 30);
    assert.strictEqual(reads, 1, 'one stats read for 30 people');
    // And the stats cache counts from the end of a slow read: asked again
    // right after, it is not read again.
    peopleLib.resetCaches();
    reads = 0;
    peopleLib.statsMap();
    peopleLib.statsMap();
    assert.strictEqual(reads, 1);
  } finally { Date.now = realNow; delete conn.prepare; }
});

test('candidates: read in ranges of people with the server free between, the same answer as one read', async () => {
  manyPeople(23);
  peopleLib.resetCaches();
  const whole = await exporter.candidates({ sliceMs: null });
  const realRange = peopleLib._tuning.personRange;
  peopleLib._tuning.personRange = 4;
  let turns = 0, on = true;
  const spin = () => { if (!on) return; turns++; setImmediate(spin); };
  try {
    peopleLib.resetCaches();
    assert.ok(peopleLib.personRanges(sql()).length >= 6, 'several ranges');
    setImmediate(spin);
    const sliced = await exporter.candidates({ sliceMs: 0 });
    on = false;
    assert.deepStrictEqual(sliced, whole);
    assert.ok(turns >= 20, `other work ran between slices (${turns} turns)`);
    // The stats map from ranges is the same as from one read.
    const ranged = await peopleLib.statsMapSliced(async () => {});
    peopleLib.resetCaches();
    assert.deepStrictEqual([...ranged.entries()].sort((a, b) => a[0] - b[0]), [...peopleLib.statsMap().entries()].sort((a, b) => a[0] - b[0]));
  } finally { peopleLib._tuning.personRange = realRange; on = false; }
});

test('candidates: a lock while it reads answers the lock (423) and reads nothing more', async () => {
  manyPeople(12);
  peopleLib.resetCaches();
  const realRange = peopleLib._tuning.personRange;
  peopleLib._tuning.personRange = 2;
  let locked = false;
  const spy = countPrepares(/./);
  try {
    const p = exporter.candidates({ sliceMs: 0, isLocked: () => locked });
    await new Promise(r => setImmediate(r));
    locked = true;
    spy.seen.stop = true;
    await assert.rejects(p, (err) => err.status === 423 && err.code === 'VAULT_LOCKED');
    assert.strictEqual(spy.seen.after, 0, 'nothing read after the lock');
  } finally { spy.off(); peopleLib._tuning.personRange = realRange; }
});

test('candidates: a change while it reads is read again, so the answer is for one version', async () => {
  const ids = manyPeople(10);
  peopleLib.resetCaches();
  const realRange = peopleLib._tuning.personRange;
  peopleLib._tuning.personRange = 3;
  let changed = false, asks = 0;
  try {
    const p = exporter.candidates({ sliceMs: 0, isLocked: () => {
      // Mid-read, after the first person's files were counted: a new file with their face.
      if (++asks === 5 && !changed) { changed = true; face(ids[0], 'late.mp4'); }   // the library version moves (media triggers)
      return false;
    } });
    const { people } = await p;
    const first = people.find(x => x.id === ids[0]);
    assert.ok(changed);
    assert.strictEqual(first.files, 2, 'the late file is counted');
  } finally { peopleLib._tuning.personRange = realRange; }
});
