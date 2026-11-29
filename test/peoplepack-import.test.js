/**
 * People packs, import (lib/peoplepack/import.js): preview writes nothing and
 * sorts each row into new / already have / needs a look; apply with every
 * choice, never overwriting the receiver's own fields; the same pack twice
 * adds nothing; Take out restores the library exactly when nothing was
 * touched, and keeps rows the receiver edited or attached faces to; the
 * pending pack expires. Round trip through the real sealPack / openPack.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-ppimport-'));
process.env.VAULT_DB = path.join(tmp, 'library.db');
process.env.VAULT_SETTINGS_FILE = path.join(tmp, 'settings.json');
process.env.VAULT_OFFLINE = '1';
delete process.env.VAULT_DB_PASSWORD;

const db = require('../lib/database');
const peoplepack = require('../lib/peoplepack');
const exporter = require('../lib/peoplepack/export');
const importer = require('../lib/peoplepack/import');
const schema = require('../lib/peoplepack/schema');

const sql = () => db.get();
const T = '2026-01-02T03:04:05.000Z';
const PW = 'correct horse battery';

function person(name, f = {}) {
  return Number(sql().prepare(`INSERT INTO face_people (name, name_key, favorite, hidden, aliases, urls, description, notes,
    year_start, year_end, born, cover_group_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(name, name == null ? null : name.trim().toLowerCase(), f.favorite ? 1 : 0, f.hidden ? 1 : 0, f.aliases ?? null, f.urls ?? null,
      f.description ?? null, f.notes ?? null, f.yearStart ?? null, f.yearEnd ?? null, f.born ?? null, f.cover ?? null, T, T).lastInsertRowid);
}
function studio(name, f = {}) {
  return Number(sql().prepare(`INSERT INTO studios (name, name_key, aliases, urls, description, notes, year_start, year_end, favorite,
    created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(name, name.toLowerCase(), f.aliases ?? null, f.urls ?? null, f.description ?? null, f.notes ?? null,
      f.yearStart ?? null, f.yearEnd ?? null, f.favorite ? 1 : 0, T, T).lastInsertRowid);
}
const member = (sid, pid, ys = null) => sql().prepare(
  'INSERT INTO studio_people (studio_id, person_id, year_start, year_end, created_at) VALUES (?, ?, ?, NULL, ?)').run(sid, pid, ys, T);
function clear() {
  for (const t of ['face_people', 'face_groups', 'studios', 'studio_people', 'media', 'people_packs', 'people_pack_changes']) {
    sql().prepare(`DELETE FROM ${t}`).run();
  }
}
/** Every table a pack may touch, as rows. */
function snapshot() {
  return {
    people: sql().prepare('SELECT * FROM face_people ORDER BY id').all(),
    studios: sql().prepare('SELECT * FROM studios ORDER BY id').all(),
    members: sql().prepare('SELECT * FROM studio_people ORDER BY studio_id, person_id').all(),
    packs: sql().prepare('SELECT * FROM people_packs ORDER BY id').all(),
    changes: sql().prepare('SELECT * FROM people_pack_changes ORDER BY id').all(),
  };
}
const row = (id) => sql().prepare('SELECT * FROM face_people WHERE id = ?').get(id);
const srow = (id) => sql().prepare('SELECT * FROM studios WHERE id = ?').get(id);
const byName = (name) => sql().prepare('SELECT * FROM face_people WHERE name = ?').all(name);

/** A decoded pack from plain records (encode + decode, as an import sees it). */
const packOf = (p) => schema.decode(schema.encode({ label: null, studios: [], memberships: [], ...p }));

test.before(() => { db.init(); });
test.after(() => { db.close(); try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });
test.beforeEach(clear);

test('round trip: export, seal, open, preview, apply into an empty library; the same pack again adds nothing', async () => {
  const a = person('Anna', { aliases: 'Annie', urls: 'https://anna.example', description: 'About', notes: 'mine', born: '1990', yearStart: 2010, favorite: true });
  const b = person('Bo');
  const s = studio('Acme', { aliases: 'Acme Films', notes: 'mine', yearStart: 2000, yearEnd: 2010 });
  member(s, a, 2011);
  member(s, b);
  const built = exporter.buildPack({ personIds: [a, b], details: true, studios: false, label: 'From me' });
  const file = await peoplepack.sealPack(built.pack, PW);
  clear();   // the friend's library: empty

  const pack = await peoplepack.openPack(file, PW);
  const before = snapshot();
  const pv = importer.preview(pack);
  assert.deepStrictEqual(snapshot(), before, 'preview wrote something');
  assert.deepStrictEqual(pv.counts, {
    people: { total: 2, new: 2, have: 0, look: 0 }, studios: { total: 1, new: 1, have: 0, look: 0 }, memberships: { total: 2, wouldAdd: 2 },
    fingerprints: { inPack: 0, forMyModel: 0, people: 0, peopleForMyModel: 0 }, faceMatches: 0, looksLikeUnnamed: 0,
  });
  assert.deepStrictEqual(pv.people.map(p => [p.name, p.status, p.choice.action]), [['Anna', 'new', 'new'], ['Bo', 'new', 'new']]);

  const res = importer.apply(pack, {}, {});
  assert.ok(res.packId > 0);
  assert.strictEqual(res.label, 'From me');
  assert.deepStrictEqual(res.counts, {
    people: { added: 2, linked: 0, renamed: 0, skipped: 0 }, studios: { added: 1, linked: 0, renamed: 0, skipped: 0 },
    memberships: 2, aliases: 0, links: 0, fields: 0, fingerprints: 0, fingerprintPeople: 0,
    setAside: { people: 0, fingerprints: 0 }, fingerprintsWaiting: 0, fingerprintsChecking: false,
  });
  const [anna] = byName('Anna');
  assert.deepStrictEqual(
    [anna.aliases, anna.urls, anna.description, anna.born, anna.year_start, anna.notes, anna.favorite, anna.hidden, anna.name_key],
    ['Annie', 'https://anna.example', 'About', '1990', 2010, null, 0, 0, 'anna']);
  const acme = sql().prepare("SELECT * FROM studios WHERE name = 'Acme'").get();
  assert.deepStrictEqual([acme.aliases, acme.notes, acme.year_start, acme.year_end, acme.favorite], ['Acme Films', null, 2000, 2010, 0]);
  assert.strictEqual(sql().prepare('SELECT year_start FROM studio_people WHERE studio_id = ? AND person_id = ?').get(acme.id, anna.id).year_start, 2011);
  assert.deepStrictEqual(importer.listPacks().packs.map(p => [p.id, p.label, p.counts.memberships]), [[res.packId, 'From me', 2]]);

  // Again: everything is "already have", linked, and nothing is new.
  const pv2 = importer.preview(pack);
  assert.deepStrictEqual(pv2.people.map(p => [p.status, p.choice.action, p.choice.id]), [['have', 'link', anna.id], ['have', 'link', byName('Bo')[0].id]]);
  assert.deepStrictEqual(pv2.people[0].candidates[0].adds, { aliases: [], urls: [], fields: {} });
  assert.strictEqual(pv2.counts.memberships.wouldAdd, 0);
  const mid = snapshot();
  const again = importer.apply(pack, {}, {});
  assert.strictEqual(again.packId, null);
  assert.deepStrictEqual(snapshot(), mid);
});

test('preview: already have, needs a look (other names both ways, two of the same name), and what linking would add', () => {
  const anna = person('Anna', { description: 'mine', aliases: 'Ann' });
  const bee = person('Beatrix', { aliases: 'Bea' });
  const cy1 = person('Cy');
  const cy2 = person('cy');
  const dee = person('Dee');
  const s = studio('Acme');
  studio('Bigco', { aliases: 'BC' });
  const pack = packOf({
    people: [
      { name: 'Anna', aliases: ['Annie', 'ann'], urls: ['https://a.example'], description: 'pack', born: '1991', yearStart: 2001 },
      { name: 'Bea' },
      { name: 'Cy' },
      { name: 'Dora', aliases: ['Dee'] },
      { name: 'Eve' },
    ],
    studios: [{ name: 'Acme', urls: ['https://acme.example'] }, { name: 'BC' }, { name: 'New Co' }],
    memberships: [{ person: 0, studio: 0 }, { person: 4, studio: 2 }],
  });
  const before = snapshot();
  const pv = importer.preview(pack);
  assert.deepStrictEqual(snapshot(), before);
  assert.deepStrictEqual(pv.people.map(p => [p.name, p.status, p.choice]), [
    ['Anna', 'have', { action: 'link', id: anna }],
    ['Bea', 'look', { action: 'link', id: bee }],
    ['Cy', 'look', { action: 'link', id: cy1 }],
    ['Dora', 'look', { action: 'link', id: dee }],
    ['Eve', 'new', { action: 'new' }],
  ]);
  assert.deepStrictEqual(pv.people[0].candidates[0], {
    id: anna, name: 'Anna', why: 'name', hidden: false, files: 0,
    adds: { aliases: ['Annie'], urls: ['https://a.example'], fields: { born: '1991', years: [2001, null] } },
  });
  assert.deepStrictEqual(pv.people[1].candidates.map(c => [c.id, c.why]), [[bee, 'their-alias']]);
  assert.deepStrictEqual(pv.people[1].candidates[0].adds.aliases, []);   // Bea is already one of Beatrix's names
  assert.deepStrictEqual(pv.people[2].candidates.map(c => c.id), [cy1, cy2]);
  assert.deepStrictEqual(pv.people[3].candidates.map(c => [c.id, c.why]), [[dee, 'pack-alias']]);
  assert.deepStrictEqual(pv.people[3].candidates[0].adds.aliases, ['Dora']);
  assert.deepStrictEqual(pv.studios.map(r => [r.name, r.status, r.choice, r.canAddNew]), [
    ['Acme', 'have', { action: 'link', id: s }, false],
    ['BC', 'look', { action: 'link', id: pv.studios[1].candidates[0].id }, true],
    ['New Co', 'new', { action: 'new' }, true],
  ]);
  assert.deepStrictEqual(pv.counts.memberships, { total: 2, wouldAdd: 2 });
});

test('every choice; a linked row only gains, never loses or changes the receiver\'s own fields', () => {
  const keep = { description: 'my words', notes: 'my notes', favorite: true, hidden: true, cover: 5, yearStart: 1999, yearEnd: 2004, born: '1970', aliases: 'Mine', urls: 'https://mine.example' };
  const anna = person('Anna', keep);
  const bob = person('Bob');
  const cat = person('Cat');
  const dan = person('Dan');
  const acme = studio('Acme', { description: 'mine', notes: 'n', favorite: true, yearStart: 1990 });
  const bigco = studio('Bigco');
  studio('Gone Co');
  const pack = packOf({
    people: [
      { name: 'Anna', aliases: ['Annie', 'Mine'], urls: ['https://mine.example', 'https://new.example'], description: 'pack words', born: '1980', yearStart: 2010 },
      { name: 'Robert', aliases: ['Bob'] },
      { name: 'Kitty', aliases: ['Cat'], description: 'cat' },
      { name: 'Dan' },
      { name: 'Eve' },
    ],
    studios: [{ name: 'Acme', description: 'pack', urls: ['https://acme.example'] }, { name: 'BIGCO Films', aliases: ['Bigco'] }, { name: 'Gone Co' }],
    memberships: [{ person: 0, studio: 0 }, { person: 1, studio: 1 }, { person: 2, studio: 0 }, { person: 3, studio: 2 }],
  });
  const res = importer.apply(pack, {
    people: { 0: { action: 'link', id: anna }, 1: { action: 'use-pack-name', id: bob }, 2: { action: 'apart' }, 3: { action: 'skip' } },
    studios: { 1: { action: 'use-pack-name', id: bigco }, 2: { action: 'skip' } },
  }, { label: 'Friend' });
  assert.deepStrictEqual(res.counts, {
    people: { added: 2, linked: 2, renamed: 1, skipped: 1 }, studios: { added: 0, linked: 2, renamed: 1, skipped: 1 },
    memberships: 3, aliases: 3, links: 2, fields: 0, fingerprints: 0, fingerprintPeople: 0,
    setAside: { people: 0, fingerprints: 0 }, fingerprintsWaiting: 0, fingerprintsChecking: false,
  });
  const a = row(anna);
  assert.deepStrictEqual(
    [a.name, a.description, a.notes, a.favorite, a.hidden, a.cover_group_id, a.year_start, a.year_end, a.born, a.updated_at],
    ['Anna', 'my words', 'my notes', 1, 1, 5, 1999, 2004, '1970', T]);
  assert.strictEqual(a.aliases, 'Mine\nAnnie');
  assert.strictEqual(a.urls, 'https://mine.example\nhttps://new.example');
  const b = row(bob);
  assert.deepStrictEqual([b.name, b.name_key, b.aliases], ['Robert', 'robert', 'Bob']);
  assert.deepStrictEqual([byName('Cat').length, byName('Kitty').length], [1, 1]);   // kept apart
  assert.deepStrictEqual(byName('Eve').map(r => r.name), ['Eve']);
  assert.strictEqual(row(dan).aliases, null);
  const s = srow(acme);
  assert.deepStrictEqual([s.description, s.notes, s.favorite, s.year_start, s.urls], ['mine', 'n', 1, 1990, 'https://acme.example']);
  const big = srow(bigco);
  assert.deepStrictEqual([big.name, big.name_key, big.aliases], ['BIGCO Films', 'bigco films', 'Bigco']);
  assert.strictEqual(sql().prepare('SELECT COUNT(*) AS n FROM studio_people WHERE studio_id = ?').get(acme).n, 2);
  assert.ok(!sql().prepare('SELECT 1 FROM studio_people WHERE person_id = ?').get(dan));
});

test('choices that cannot be: a studio kept apart, a new studio whose name exists, a bad id, a row gone', () => {
  const acme = studio('Acme');
  const pack = packOf({ people: [{ name: 'Anna' }], studios: [{ name: 'Acme' }] });
  const snap = snapshot();
  assert.throws(() => importer.apply(pack, { studios: { 0: { action: 'apart' } } }), (e) => e.status === 400 && e.code === 'BAD_CHOICE');
  assert.throws(() => importer.apply(pack, { studios: { 0: { action: 'new' } } }), (e) => e.status === 409 && e.code === 'NAME_TAKEN');
  assert.throws(() => importer.apply(pack, { people: { 0: { action: 'link' } } }), (e) => e.code === 'BAD_CHOICE');
  assert.throws(() => importer.apply(pack, { people: { 0: { action: 'link', id: 9999 } } }), (e) => e.status === 400 && e.code === 'BAD_CHOICE');
  const zed = person('Zed');   // in the library, but not a row "Anna" may be
  assert.throws(() => importer.apply(pack, { people: { 0: { action: 'link', id: zed } } }), (e) => e.status === 400 && e.code === 'BAD_CHOICE');
  assert.throws(() => importer.apply(pack, { people: { 0: { action: 'use-pack-name', id: zed } } }), (e) => e.status === 400 && e.code === 'BAD_CHOICE');
  assert.throws(() => importer.apply(pack, { studios: { 0: { action: 'link', id: acme + 1000 } } }), (e) => e.status === 400 && e.code === 'BAD_CHOICE');
  sql().prepare('DELETE FROM face_people WHERE id = ?').run(zed);
  assert.throws(() => importer.apply(pack, 'x'), (e) => e.code === 'BAD_CHOICE');
  assert.deepStrictEqual(snapshot(), snap, 'a refused apply left something behind');
  assert.ok(acme);
});

test('Take out: the library is exactly as before when nothing was touched', () => {
  const anna = person('Anna', { aliases: 'Mine', description: null });
  const bob = person('Bob', { urls: 'https://bob.example' });
  const acme = studio('Acme');
  const bigco = studio('Bigco');
  member(acme, bob, 2001);
  const before = snapshot();
  const pack = packOf({
    people: [
      { name: 'Anna', aliases: ['Annie'], urls: ['https://a.example'], description: 'd', born: '1990', yearStart: 2000, yearEnd: 2002 },
      { name: 'Robert', aliases: ['Bob'] },
      { name: 'Eve', aliases: ['E'] },
    ],
    studios: [{ name: 'Acme', aliases: ['ACME Films'], yearStart: 1990 }, { name: 'Bigco Two', aliases: ['Bigco'] }, { name: 'New Co' }],
    memberships: [{ person: 0, studio: 0 }, { person: 1, studio: 0 }, { person: 2, studio: 2 }, { person: 1, studio: 1 }],
  });
  const res = importer.apply(pack, { people: { 1: { action: 'use-pack-name', id: bob } }, studios: { 1: { action: 'use-pack-name', id: bigco } } });
  assert.notDeepStrictEqual(snapshot(), before);
  const out = importer.removePack(res.packId);
  assert.deepStrictEqual(out.counts, {
    people: { removed: 1, kept: 0 }, studios: { removed: 1, kept: 0 }, memberships: 3, details: { removed: 11, kept: 0 }, fingerprints: 0,
  });
  assert.deepStrictEqual(snapshot(), before);
  assert.deepStrictEqual(importer.listPacks(), { packs: [] });
  assert.ok(anna);
  assert.throws(() => importer.removePack(res.packId), (e) => e.status === 404);
});

test("use the pack's name: the new name leaves the other names; Take out puts the row back exactly", () => {
  const carmen = person('Carmen R.', { aliases: 'Carmen Reyes\nCR' });
  const acme = studio('Acme Co', { aliases: 'X\nACME Films' });
  const before = snapshot();
  const pack = packOf({ people: [{ name: 'Carmen Reyes', aliases: ['CR'] }], studios: [{ name: 'Acme Films' }] });
  const res = importer.apply(pack, { people: { 0: { action: 'use-pack-name', id: carmen } }, studios: { 0: { action: 'use-pack-name', id: acme } } });
  assert.deepStrictEqual([row(carmen).name, row(carmen).aliases], ['Carmen Reyes', 'CR\nCarmen R.']);
  assert.deepStrictEqual([srow(acme).name, srow(acme).aliases], ['Acme Films', 'X\nAcme Co']);
  const out = importer.removePack(res.packId);
  assert.deepStrictEqual(out.counts.details, { removed: 6, kept: 0 });
  assert.deepStrictEqual(snapshot(), before);
});

test("Take out leaves a renamed person's name when someone else has taken the old one since", () => {
  const carmen = person('Carmen R.');
  const res = importer.apply(packOf({ people: [{ name: 'Carmen Reyes', aliases: ['Carmen R.'] }] }),
    { people: { 0: { action: 'use-pack-name', id: carmen } } });
  assert.strictEqual(row(carmen).name, 'Carmen Reyes');
  const other = person('Carmen R.');
  const out = importer.removePack(res.packId);
  assert.deepStrictEqual(out.counts.details, { removed: 1, kept: 1 });   // the other name it added goes, the name stays
  assert.deepStrictEqual([row(carmen).name, row(other).name], ['Carmen Reyes', 'Carmen R.']);
  assert.strictEqual(byName('Carmen R.').length, 1);
});

test('keep them apart / add as new: not for someone whose exact name is taken (stage 1); fine through another name', () => {
  const cat = person('Cat');
  person('Dora', { aliases: 'Kit' });
  const pack = packOf({ people: [{ name: 'cat ' }, { name: 'Kit' }] });
  const pv = importer.preview(pack);
  assert.deepStrictEqual(pv.people.map(p => [p.name, p.status, p.canAddNew]), [['cat', 'have', false], ['Kit', 'look', true]]);
  const snap = snapshot();
  for (const action of ['apart', 'new']) {
    assert.throws(() => importer.apply(pack, { people: { 0: { action } } }), (e) => e.status === 409 && e.code === 'NAME_TAKEN');
  }
  assert.deepStrictEqual(snapshot(), snap);
  const res = importer.apply(pack, { people: { 0: { action: 'link', id: cat }, 1: { action: 'apart' } } });
  assert.deepStrictEqual(res.counts.people, { added: 1, linked: 1, renamed: 0, skipped: 0 });
  assert.strictEqual(byName('Kit').length, 1);
});

test('Take out keeps what the receiver edited, attached faces to, or used, and drops only the pack\'s record', () => {
  const anna = person('Anna');
  const pack = packOf({
    people: [{ name: 'Anna', aliases: ['Annie'], description: 'pack d' }, { name: 'Eve' }, { name: 'Fay' }, { name: 'Gus' }, { name: 'Hal' }],
    studios: [{ name: 'New Co' }, { name: 'Used Co' }],
    memberships: [{ person: 4, studio: 0 }],
  });
  const res = importer.apply(pack, {});
  const id = (n) => byName(n)[0].id;
  // Eve: edited in Faces (updated_at moves). Fay: a face attached. Gus: the
  // receiver put him in a studio. Hal: untouched (goes, membership too).
  sql().prepare("UPDATE face_people SET notes = 'mine', updated_at = '2027-01-01T00:00:00.000Z' WHERE id = ?").run(id('Eve'));
  const mid = Number(sql().prepare("INSERT INTO media (filepath, filename, media_type) VALUES ('x', 'x', 'video')").run().lastInsertRowid);
  sql().prepare("INSERT INTO face_groups (media_id, appearances, best_bbox, det_score, model, cluster_id, created_at) VALUES (?, 1, '[0,0,0.1,0.1]', 0.99, 'm', ?, ?)").run(mid, id('Fay'), T);
  const usedCo = sql().prepare("SELECT id FROM studios WHERE name = 'Used Co'").get().id;
  member(usedCo, id('Gus'));
  // Anna (linked): the receiver changed the description the pack filled in.
  sql().prepare("UPDATE face_people SET description = 'my own now' WHERE id = ?").run(anna);
  const out = importer.removePack(res.packId);
  assert.deepStrictEqual(out.counts, {
    people: { removed: 1, kept: 3 }, studios: { removed: 1, kept: 1 }, memberships: 1, details: { removed: 1, kept: 1 }, fingerprints: 0,
  });
  assert.deepStrictEqual(sql().prepare('SELECT name FROM face_people ORDER BY id').pluck().all(), ['Anna', 'Eve', 'Fay', 'Gus']);
  assert.deepStrictEqual([row(anna).aliases, row(anna).description], [null, 'my own now']);
  assert.deepStrictEqual(sql().prepare('SELECT name FROM studios').pluck().all(), ['Used Co']);
  assert.strictEqual(sql().prepare('SELECT COUNT(*) AS n FROM people_pack_changes').get().n, 0);
});

test('Take out: a row another pack added to stays until that pack goes too', () => {
  const first = importer.apply(packOf({ people: [{ name: 'Eve' }] }), {});
  const second = importer.apply(packOf({ people: [{ name: 'Eve', aliases: ['Evie'] }] }), {});
  assert.ok(second.packId);
  assert.deepStrictEqual(importer.removePack(first.packId).counts.people, { removed: 0, kept: 1 });
  assert.strictEqual(byName('Eve')[0].aliases, 'Evie');
  importer.removePack(second.packId);
  assert.strictEqual(byName('Eve')[0].aliases, null);   // the row stays: its creating pack is gone
});

test('the pack being looked at: one at a time, in memory, gone after 15 minutes', () => {
  let now = 1_000_000;
  importer._setClockForTest(() => now);
  try {
    const t1 = importer.holdUpload(Buffer.from('one'));
    assert.strictEqual(importer.pending(t1).bytes.toString(), 'one');
    const t2 = importer.holdUpload(Buffer.from('two'));
    assert.throws(() => importer.pending(t1), (e) => e.status === 410 && e.code === 'PACK_EXPIRED');
    importer.setOpened(t2, { people: [] });
    assert.strictEqual(importer.pending(t2).bytes, null);
    now += importer.PENDING_MS - 1;
    assert.ok(importer.pending(t2).pack);
    now += 1;
    assert.throws(() => importer.pending(t2), (e) => e.code === 'PACK_EXPIRED');
    assert.throws(() => importer.pending('x'), (e) => e.code === 'PACK_EXPIRED');
    const t3 = importer.holdUpload(Buffer.from('three'));
    assert.strictEqual(importer.dropPending('not it'), false);
    assert.strictEqual(importer.dropPending(t3), true);
    assert.throws(() => importer.pending(t3), (e) => e.code === 'PACK_EXPIRED');
  } finally { importer._setClockForTest(null); importer.dropPending(); }
});
