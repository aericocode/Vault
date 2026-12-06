/**
 * People packs: what is inside the lock (lib/peoplepack/schema.js),
 * .notes/PEOPLE_PACK_SECURITY.md section 6 "Content". No crypto here, so
 * these run fast; packs are built by hand to say things Vault never writes.
 *
 *  - Round trip, and the decoded shape: fixed keys, frozen, aliases and
 *    links exactly as detail-fields stores them, records valid readDetails
 *    bodies, unknown record fields dropped, nothing of the sender's added.
 *  - Sections: unknown, repeated, out of order, cut, past the end.
 *  - Manifest: not UTF-8, not JSON, too deep, __proto__ / constructor /
 *    prototype keys (also escaped), repeated keys, unknown top-level keys,
 *    wrong types, newer schemaVersion, every cap.
 *  - Names (control, bidi, zero-width, BOM, HTML, duplicates), links
 *    (javascript:, credentials, private and local hosts), years, born.
 *  - Vectors: NaN, Inf, zero, wrong norm, wrong length, unknown model or kind,
 *    too many per person, sub-mean far from or without its mean, index out
 *    of range.
 *  - encode refuses what decode refuses.
 */

const test = require('node:test');
const assert = require('node:assert');

const schema = require('../lib/peoplepack/schema');
const details = require('../lib/detail-fields');

const { LIMITS, RECORD, DIM } = schema;
const cp = (...c) => String.fromCodePoint(...c);
const BS = String.fromCharCode(92);
const IR50 = 'adaface-ir50-webface4m';
const IR101 = 'adaface-ir101-webface12m';

/* ── Builders ───────────────────────────────────────────────────────────── */

function section(type, body) {
  const h = Buffer.alloc(5);
  h[0] = type;
  h.writeUInt32BE(body.length, 1);
  return Buffer.concat([h, body]);
}

/** A plaintext from manifest JSON text (or an object) and optional vector bytes. */
function raw(manifest, vectors = null) {
  const text = typeof manifest === 'string' ? manifest : JSON.stringify(manifest);
  const parts = [section(1, Buffer.from(text, 'utf8'))];
  if (vectors) parts.push(section(2, vectors));
  return Buffer.concat(parts);
}

const base = (over = {}) => ({
  format: 'vault-people-pack', schemaVersion: 1,
  people: [{ name: 'Anna' }], studios: [], memberships: [],
  ...over,
});

function unit(seed) {
  const v = new Float64Array(DIM);
  let x = seed >>> 0;
  for (let i = 0; i < DIM; i++) { x = (x * 1103515245 + 12345) >>> 0; v[i] = x / 4294967296 - 0.5; }
  return normalise(v);
}
function normalise(v) {
  let s = 0;
  for (const a of v) s += a * a;
  const n = Math.sqrt(s);
  return Float64Array.from(v, (a) => a / n);
}
/** A unit vector at cosine `c` from `a` (b is mixed in for the other direction). */
function near(a, b, c) {
  let dot = 0;
  for (let i = 0; i < DIM; i++) dot += a[i] * b[i];
  const perp = normalise(Float64Array.from(b, (x, i) => x - dot * a[i]));
  const s = Math.sqrt(1 - c * c);
  return Float64Array.from(a, (x, i) => c * x + s * perp[i]);
}

function record(person, model, kind, values) {
  const b = Buffer.alloc(RECORD);
  b.writeUInt32BE(person, 0);
  b[4] = model;
  b[5] = kind;
  for (let i = 0; i < DIM; i++) b.writeFloatLE(values[i], 6 + i * 4);
  return b;
}

/** Decode must refuse with this code; `where` (regex) matches the reason. */
function refuses(buf, where, code = 'PACK_INVALID') {
  assert.throws(() => schema.decode(buf), (e) => {
    assert.strictEqual(e.code, code, `expected ${code}, got ${e.code}: ${e.reason}`);
    if (where) assert.match(e.reason, where);
    assert.strictEqual(e.message, schema.MESSAGES[code]);
    return true;
  });
}
const accepts = (buf) => schema.decode(buf);
const personRefused = (rec, where) => refuses(raw(base({ people: [rec] })), where);

/** encode must refuse too, with the exporter's message. */
function encodeRefuses(pack, where, code = 'PACK_INVALID') {
  assert.throws(() => schema.encode(pack), (e) => {
    assert.strictEqual(e.code, code, `expected ${code}, got ${e.code}: ${e.reason}`);
    if (where) assert.match(e.reason, where);
    if (code === 'PACK_INVALID') assert.strictEqual(e.message, 'Vault could not put this into a people pack.');
    return true;
  });
}

const goodPack = () => ({
  label: '  Weekend   list ',
  people: [
    { name: 'Anna Example', aliases: ['Ann', 'A. Example', 'ann'], urls: ['https://example.com/anna', 'https://example.com/anna'],
      description: 'Line one\nLine two\twith a tab', born: '1990-02-28', yearStart: 2010, yearEnd: 2015 },
    { name: 'Bea' },
  ],
  studios: [{ name: 'Studio One', aliases: ['S1'], urls: ['http://studio-one.example.org/'], yearStart: 2001 }],
  memberships: [{ person: 0, studio: 0, yearStart: 2011, yearEnd: 2012 }, { person: 1, studio: 0 }],
  vectors: [
    { person: 0, model: IR50, kind: 'mean', vector: unit(1) },
    { person: 0, model: IR50, kind: 'sub-mean', vector: near(unit(1), unit(2), 0.8) },
    { person: 0, model: IR101, kind: 'mean', vector: Array.from(unit(3)) },
  ],
});

/* ── Round trip and shape ───────────────────────────────────────────────── */

test('round trip: encode then decode gives the cleaned pack in a fixed, frozen shape', () => {
  const got = schema.decode(schema.encode(goodPack()));
  assert.deepStrictEqual(Object.keys(got), ['label', 'people', 'studios', 'memberships', 'vectors', 'pictures']);
  assert.strictEqual(got.label, 'Weekend list');
  assert.deepStrictEqual(got.people[0], {
    name: 'Anna Example', aliases: ['Ann', 'A. Example'], urls: ['https://example.com/anna'],
    description: 'Line one\nLine two\twith a tab', born: '1990-02-28', yearStart: 2010, yearEnd: 2015,
  });
  assert.deepStrictEqual(got.people[1], { name: 'Bea', aliases: [], urls: [], description: null, born: null, yearStart: null, yearEnd: null });
  assert.deepStrictEqual(got.studios[0], { name: 'Studio One', aliases: ['S1'], urls: ['http://studio-one.example.org/'], description: null, yearStart: 2001, yearEnd: null });
  assert.deepStrictEqual(got.memberships, [{ person: 0, studio: 0, yearStart: 2011, yearEnd: 2012 }, { person: 1, studio: 0, yearStart: null, yearEnd: null }]);
  assert.strictEqual(got.vectors.length, 3);
  assert.deepStrictEqual(got.vectors.map(v => [v.person, v.model, v.kind]), [[0, IR50, 'mean'], [0, IR50, 'sub-mean'], [0, IR101, 'mean']]);
  for (const v of got.vectors) {
    assert.ok(v.vector instanceof Float32Array && v.vector.length === DIM);
    assert.strictEqual(v.vector.byteOffset, 0);
    assert.strictEqual(v.vector.buffer.byteLength, DIM * 4, 'each vector owns its buffer');
    let s = 0;
    for (const a of v.vector) s += a * a;
    assert.ok(Math.abs(Math.sqrt(s) - 1) < 1e-5);
  }
  for (const x of [got, got.people, got.people[0], got.people[0].aliases, got.people[0].urls, got.studios[0], got.memberships, got.memberships[0], got.vectors, got.vectors[0]]) {
    assert.ok(Object.isFrozen(x));
  }
});

test('aliases and links are exactly what detail-fields stores; a record is a valid readDetails body', () => {
  const got = schema.decode(schema.encode(goodPack()));
  for (const r of [...got.people, ...got.studios]) {
    assert.strictEqual(details.cleanAliases(r.aliases), r.aliases.join('\n') || null);
    assert.strictEqual(details.cleanUrls(r.urls), r.urls.join('\n') || null);
    assert.strictEqual(details.cleanLabel(r.name), r.name);
  }
  const p = got.people[0];
  const patch = details.readDetails({ aliases: p.aliases, urls: p.urls, description: p.description, born: p.born, yearStart: p.yearStart, yearEnd: p.yearEnd }, null, { born: true });
  assert.deepStrictEqual(patch, {
    aliases: 'Ann\nA. Example', urls: 'https://example.com/anna', description: p.description,
    year_start: 2010, year_end: 2015, born: '1990-02-28',
  });
});

test('the written manifest holds only the known fields: unknown input fields never travel', () => {
  const pack = goodPack();
  Object.assign(pack.people[0], { id: 42, notes: 'private note', filePath: 'C:/videos/a.mp4', favorite: true, createdAt: '2026-11-28T10:00:00Z' });
  const buf = schema.encode(pack);
  const text = buf.subarray(5, 5 + buf.readUInt32BE(1)).toString('utf8');
  for (const s of ['private note', 'videos', 'favorite', '2026-11-28', '"id"', 'createdAt']) assert.ok(!text.includes(s), s);
  const m = JSON.parse(text);
  assert.deepStrictEqual(Object.keys(m), ['format', 'schemaVersion', 'label', 'people', 'studios', 'memberships']);
  assert.deepStrictEqual(Object.keys(m.people[0]).sort(), ['aliases', 'born', 'description', 'name', 'urls', 'yearEnd', 'yearStart']);
  // An unknown top-level field on the exporter's input is refused, not dropped.
  encodeRefuses({ ...goodPack(), createdAt: 'now' }, /unknown key/);
});

test('unknown fields inside a record are dropped on decode, never kept', () => {
  const got = accepts(raw(base({ people: [{ name: 'Anna', id: 7, notes: 'x', extra: { deep: [1] } }] })));
  assert.deepStrictEqual(Object.keys(got.people[0]), ['name', 'aliases', 'urls', 'description', 'born', 'yearStart', 'yearEnd']);
});

/* ── Sections ───────────────────────────────────────────────────────────── */

test('sections: empty, cut, past the end, unknown, repeated, out of order, no manifest', () => {
  const m = Buffer.from(JSON.stringify(base()));
  refuses(Buffer.alloc(0), /no manifest/);
  refuses(Buffer.concat([section(1, m), Buffer.from([2, 0, 0])]), /cut short/);
  const past = section(1, m); past.writeUInt32BE(m.length + 1, 1);
  refuses(past, /past the end/);
  // Type 3 is face pictures now (test/peoplepack-pictures.test.js); 4 and up are unknown.
  refuses(Buffer.concat([section(1, m), section(3, Buffer.from('cover'))]), /pictures: section length/);
  refuses(Buffer.concat([section(1, m), section(4, Buffer.from('cover'))]), /unknown type 4/);
  refuses(Buffer.concat([section(1, m), section(0, Buffer.alloc(16))]), /unknown type 0/);
  refuses(Buffer.concat([section(1, m), section(1, m)]), /repeated/);
  refuses(Buffer.concat([section(2, record(0, 1, 0, unit(1))), section(1, m)]), /first/);
  refuses(section(2, record(0, 1, 0, unit(1))), /first/);
  refuses(Buffer.concat([section(1, m), section(2, Buffer.alloc(0))]), /section length/);
  refuses('not a buffer', /not a buffer/);
});

/* ── Manifest ───────────────────────────────────────────────────────────── */

test('manifest: not UTF-8, not JSON, not an object', () => {
  refuses(section(1, Buffer.from([0x7b, 0xff, 0x7d])), /UTF-8/);
  refuses(raw('{"format": "vault-people-pack",'), /JSON|unterminated/);
  refuses(raw('{"format": "vault-people-pack", "x": "open'), /unterminated/);
  refuses(raw('[1,2,3]'), /not an object/);
  refuses(raw('"text"'), /not an object/);
  refuses(raw('null'), /not an object/);
});

test('manifest: nesting deeper than 6 is refused before parsing (6 is fine)', () => {
  const at = (depth) => {
    // top {1} people [2] person {3} x [4] ... : depth - 3 more brackets
    const inner = '['.repeat(depth - 3) + ']'.repeat(depth - 3);
    return `{"format":"vault-people-pack","schemaVersion":1,"people":[{"name":"A","x":${inner}}],"studios":[],"memberships":[]}`;
  };
  accepts(raw(at(6)));
  refuses(raw(at(7)), /too deep/);
  refuses(raw('['.repeat(100000) + ']'.repeat(100000)), /too deep/);
});

test('manifest: __proto__, constructor and prototype keys anywhere, also spelled with escapes', () => {
  const before = Object.keys(Object.prototype).length;
  refuses(raw('{"__proto__":{"polluted":1},"format":"vault-people-pack","schemaVersion":1,"people":[{"name":"A"}],"studios":[],"memberships":[]}'), /forbidden key/);
  refuses(raw('{"format":"vault-people-pack","schemaVersion":1,"people":[{"name":"A","__proto__":{"isAdmin":true}}],"studios":[],"memberships":[]}'), /forbidden key/);
  refuses(raw('{"format":"vault-people-pack","schemaVersion":1,"people":[{"name":"A","x":{"constructor":{"prototype":1}}}],"studios":[],"memberships":[]}'), /forbidden key/);
  refuses(raw('{"format":"vault-people-pack","schemaVersion":1,"people":[{"name":"A","prototype":1}],"studios":[],"memberships":[]}'), /forbidden key/);
  const escaped = '"' + BS + 'u005f_proto__"';
  refuses(raw(`{"format":"vault-people-pack","schemaVersion":1,"people":[{"name":"A",${escaped}:{"p":1}}],"studios":[],"memberships":[]}`), /forbidden key/);
  // As a VALUE it is just text.
  assert.strictEqual(accepts(raw(base({ people: [{ name: '__proto__' }] }))).people[0].name, '__proto__');
  assert.strictEqual(({}).polluted, undefined);
  assert.strictEqual(({}).isAdmin, undefined);
  assert.strictEqual(Object.keys(Object.prototype).length, before);
});

test('manifest: a repeated key is refused (JSON.parse would keep the last one quietly)', () => {
  refuses(raw('{"format":"vault-people-pack","schemaVersion":1,"schemaVersion":1,"people":[{"name":"A"}],"studios":[],"memberships":[]}'), /repeated key/);
  refuses(raw('{"format":"vault-people-pack","schemaVersion":1,"people":[{"name":"A","name":"B"}],"studios":[],"memberships":[]}'), /repeated key/);
  // The same key in two different objects is fine.
  accepts(raw(base({ people: [{ name: 'A' }, { name: 'B' }] })));
});

test('manifest: unknown top-level key, wrong format, wrong or newer schemaVersion, missing lists', () => {
  refuses(raw(base({ sender: 'me' })), /unknown top-level key/);
  refuses(raw(base({ appVersion: '3.12.1' })), /unknown top-level key/);
  refuses(raw(base({ format: 'vault-songseed' })), /format/);
  refuses(raw(base({ schemaVersion: 2 })), /schemaVersion 2/, 'PACK_UNSUPPORTED');
  for (const v of [0, -1, 1.5, '1', null]) refuses(raw(base({ schemaVersion: v })), /schemaVersion/);
  const { memberships, ...noMembers } = base();
  refuses(raw(noMembers), /memberships: must be a list/);
  refuses(raw(base({ people: {} })), /people: must be a list/);
  refuses(raw(base({ people: [], studios: [] })), /nothing in it/, 'PACK_EMPTY');
  assert.strictEqual(accepts(raw(base({ people: [], studios: [{ name: 'Only a studio' }] }))).studios.length, 1);
});

test('label: cleaned text, at most 80 characters, optional', () => {
  assert.strictEqual(accepts(raw(base({ label: 'My' + cp(0x202e) + 'list' }))).label, 'My list');
  assert.strictEqual(accepts(raw(base({ label: '   ' }))).label, null);
  assert.strictEqual(accepts(raw(base({ label: null }))).label, null);
  accepts(raw(base({ label: 'x'.repeat(80) })));
  refuses(raw(base({ label: 'x'.repeat(81) })), /label: too long/);
  refuses(raw(base({ label: 5 })), /label: must be text/);
});

/* ── Caps ───────────────────────────────────────────────────────────────── */

test('counts: people 10,000, studios 5,000, memberships 50,000, aliases 20, links 10', () => {
  const people = Array.from({ length: LIMITS.people }, (_, i) => ({ name: `p${i}` }));
  assert.strictEqual(accepts(raw(base({ people }))).people.length, 10000);
  refuses(raw(base({ people: people.concat([{ name: 'one more' }]) })), /people: too many/);
  const studios = Array.from({ length: LIMITS.studios + 1 }, (_, i) => ({ name: `s${i}` }));
  refuses(raw(base({ studios })), /studios: too many/);
  refuses(raw(base({ studios: [{ name: 'S' }], memberships: Array.from({ length: LIMITS.memberships + 1 }, () => ({ person: 0, studio: 0 })) })), /memberships: too many/);
  personRefused({ name: 'A', aliases: Array.from({ length: 21 }, (_, i) => `a${i}`) }, /too many aliases/);
  accepts(raw(base({ people: [{ name: 'A', aliases: Array.from({ length: 20 }, (_, i) => `a${i}`) }] })));
  personRefused({ name: 'A', urls: Array.from({ length: 11 }, (_, i) => `https://example.com/${i}`) }, /too many links/);
});

test('lengths: person name 120, studio name 200, alias 200, link 2,000 (5,000 joined), description 5,000, manifest 32 MiB', () => {
  accepts(raw(base({ people: [{ name: 'n'.repeat(120) }] })));
  personRefused({ name: 'n'.repeat(121) }, /name too long/);
  accepts(raw(base({ studios: [{ name: 's'.repeat(200) }] })));
  refuses(raw(base({ studios: [{ name: 's'.repeat(201) }] })), /name too long/);
  personRefused({ name: 'A', aliases: ['a'.repeat(201)] }, /alias too long/);
  const url = (n) => 'https://example.com/' + 'x'.repeat(n - 20);
  accepts(raw(base({ people: [{ name: 'A', urls: [url(2000)] }] })));
  personRefused({ name: 'A', urls: [url(2001)] }, /link too long|not a whole/);
  personRefused({ name: 'A', urls: [url(2000), url(1999), url(1998)] }, /links too long/);
  accepts(raw(base({ people: [{ name: 'A', description: 'd'.repeat(5000) }] })));
  personRefused({ name: 'A', description: 'd'.repeat(5001) }, /description too long/);
  const big = Buffer.alloc(LIMITS.manifest + 1, 0x20);
  refuses(section(1, big), /manifest: too big/);
});

/* ── Names, text ────────────────────────────────────────────────────────── */

test('names: control, line break, bidi, zero-width and BOM characters are cleaned out', () => {
  const name = ' A' + String.fromCharCode(1) + 'n' + cp(0x200b) + 'na\n' + cp(0x202e) + 'Exa' + cp(0xfeff) + 'mple' + cp(0x2066) + ' ';
  const got = accepts(raw(base({ people: [{ name, aliases: ['B' + cp(0x200d) + 'ea', String.fromCharCode(7)] }] })));
  assert.strictEqual(got.people[0].name, 'A n na Exa mple');
  assert.deepStrictEqual(got.people[0].aliases, ['B ea']);
  for (const s of [got.people[0].name, ...got.people[0].aliases]) assert.ok(!/[\p{Cc}\p{Cf}]/u.test(s));
});

test('names: empty or all spaces after cleaning, not text, or with a lone surrogate half: refused', () => {
  personRefused({ name: '   ' }, /name is empty/);
  personRefused({ name: cp(0x200b, 0x202e) }, /name is empty/);
  personRefused({ name: '' }, /name is empty/);
  personRefused({}, /name must be text/);
  personRefused({ name: 5 }, /name must be text/);
  personRefused({ name: ['A'] }, /name must be text/);
  personRefused(['A'], /not a record/);
  personRefused(null, /not a record/);
  const lone = '{"format":"vault-people-pack","schemaVersion":1,"people":[{"name":"A' + BS + 'ud800"}],"studios":[],"memberships":[]}';
  refuses(raw(lone), /name must be text/);
});

/* Blank-looking text: letters or symbols by category that draw as nothing, marks with nothing to sit on. */
const BLANKS = [
  ['Hangul filler', cp(0x3164)],
  ['Hangul choseong filler', cp(0x115f)],
  ['Hangul jungseong filler', cp(0x1160)],
  ['halfwidth Hangul filler', cp(0xffa0)],
  ['braille blank', cp(0x2800)],
  ['fillers and spaces', cp(0x3164) + ' ' + cp(0x2800, 0x3164) + ' ' + cp(0xffa0)],
  ['combining marks only', cp(0x301, 0x302, 0x308)],
  ['a mark on a space', ' ' + cp(0x301) + ' '],
  ['a mark on a filler', cp(0x3164, 0x301)],
  ['combining grapheme joiner', cp(0x34f)],
  ['variation selectors', cp(0xfe0f, 0xe0100)],
  ['ideographic space', cp(0x3000)],
  ['private use', cp(0xe000, 0xf8ff)],
  ['unassigned', cp(0x0378)],
];

test('names: nothing visible after cleaning (fillers, braille blank, marks only, private use) is refused, people and studios', () => {
  for (const [what, s] of BLANKS) {
    assert.throws(() => schema.decode(raw(base({ people: [{ name: s }] }))), (e) => e.code === 'PACK_INVALID' && /people\[0\]: name (has nothing visible|is empty)/.test(e.reason), what);
    assert.throws(() => schema.decode(raw(base({ studios: [{ name: s }] }))), (e) => e.code === 'PACK_INVALID' && /studios\[0\]: name (has nothing visible|is empty)/.test(e.reason), what);
  }
  personRefused({ name: cp(0x3164) }, /people\[0\]: name has nothing visible/);
  refuses(raw(base({ people: [{ name: 'Anna' }], studios: [{ name: cp(0x2800) }] })), /studios\[0\]: name has nothing visible/);
  // Escaped in the JSON text is the same character.
  refuses(raw('{"format":"vault-people-pack","schemaVersion":1,"people":[{"name":"' + BS + 'u3164"}],"studios":[],"memberships":[]}'), /name has nothing visible/);
});

test('names: one visible character is enough, and blank-looking characters beside it are kept as typed', () => {
  const ok = [
    'e' + cp(0x301),                 // NFC makes it one letter
    cp(0xd55c, 0xad6d),              // Korean syllables
    cp(0x1100, 0x1161) + cp(0x115f, 0x1161),  // conjoining jamo, one with an initial filler
    cp(0x1f600),                     // emoji (symbol)
    cp(0x2605),                      // star
    '7', '!', '.',
    cp(0x5c71, 0x7530),              // CJK
    cp(0x0645, 0x062d, 0x0645, 0x062f),  // Arabic
    'A' + cp(0x3164),
    cp(0x2800) + 'B' + cp(0x2800),
    cp(0x2764, 0xfe0f),              // heart with a variation selector
  ];
  ok.forEach((name, i) => {
    const got = accepts(raw(base({ people: [{ name }] })));
    assert.strictEqual(got.people[0].name, details.cleanLabel(name), `case ${i}`);
  });
  assert.strictEqual(accepts(raw(base({ people: [{ name: 'A' + cp(0x3164) }] }))).people[0].name, 'A' + cp(0x3164));
});

test('other names: nothing visible is refused; empty after cleaning is still dropped', () => {
  for (const [what, s] of BLANKS) {
    if (!details.cleanLabel(s)) continue;    // cleaned to nothing: dropped, covered below
    assert.throws(() => schema.decode(raw(base({ people: [{ name: 'A', aliases: ['Ann', s] }] }))), (e) => e.code === 'PACK_INVALID' && /people\[0\]: alias has nothing visible/.test(e.reason), what);
    assert.throws(() => schema.decode(raw(base({ studios: [{ name: 'S', aliases: [s] }] }))), (e) => e.code === 'PACK_INVALID' && /studios\[0\]: alias has nothing visible/.test(e.reason), what);
  }
  assert.deepStrictEqual(accepts(raw(base({ people: [{ name: 'A', aliases: ['Ann', '  ', cp(0x200b), String.fromCharCode(7)] }] }))).people[0].aliases, ['Ann']);
  assert.deepStrictEqual(accepts(raw(base({ people: [{ name: 'A', aliases: ['B' + cp(0x3164), cp(0x2800) + '1'] }] }))).people[0].aliases, ['B' + cp(0x3164), cp(0x2800) + '1']);
  // An over-long blank alias is still refused for its length.
  personRefused({ name: 'A', aliases: [cp(0x3164).repeat(201)] }, /alias too long/);
});

test('label: nothing visible reads as no label, an over-long one is still refused', () => {
  for (const [what, s] of BLANKS) assert.strictEqual(accepts(raw(base({ label: s }))).label, null, what);
  assert.strictEqual(accepts(raw(base({ label: cp(0x3164) + 'x' }))).label, cp(0x3164) + 'x');
  refuses(raw(base({ label: cp(0x3164).repeat(81) })), /label: too long/);
});

test('encode refuses blank-looking names and other names, and leaves a blank label out', () => {
  const g = goodPack;
  const withPerson = (rec) => ({ ...g(), people: [rec], memberships: [], vectors: [] });
  for (const [what, s] of BLANKS) {
    assert.throws(() => schema.encode(withPerson({ name: s })), (e) => e.code === 'PACK_INVALID' && e.message === schema.EXPORT_MESSAGE && /name (has nothing visible|is empty)/.test(e.reason), what);
  }
  encodeRefuses(withPerson({ name: cp(0x3164) }), /people\[0\]: name has nothing visible/);
  encodeRefuses(withPerson({ name: cp(0x301, 0x302) }), /people\[0\]: name has nothing visible/);
  encodeRefuses({ ...g(), studios: [{ name: cp(0x2800) }] }, /studios\[0\]: name has nothing visible/);
  encodeRefuses(withPerson({ name: 'A', aliases: [cp(0xffa0)] }), /alias has nothing visible/);
  encodeRefuses({ ...g(), label: cp(0x3164).repeat(81) }, /label: too long/);
  const out = schema.encode({ ...g(), label: cp(0x3164, 0x2800) });
  assert.strictEqual(schema.decode(out).label, null);
  assert.ok(!out.includes(Buffer.from(cp(0x3164), 'utf8')), 'the blank label is not written');
});

test('names: HTML stays plain text (pages escape it), never refused or rewritten', () => {
  const html = '<img src=x onerror=alert(1)><script>alert(2)</script>';
  const got = accepts(raw(base({ people: [{ name: html.slice(0, 120) }], studios: [{ name: '"><svg onload=1>' }] })));
  assert.strictEqual(got.people[0].name, html.slice(0, 120));
  assert.strictEqual(got.studios[0].name, '"><svg onload=1>');
});

test('names: duplicates inside one pack (by labelKey) are refused, people and studios', () => {
  refuses(raw(base({ people: [{ name: 'Anna' }, { name: 'ANNA ' }] })), /people\[1\]: same name as people\[0\]/);
  refuses(raw(base({ people: [{ name: 'Anna' }, { name: cp(0xff21) + 'nna' }] })), /same name/);        // fullwidth A
  refuses(raw(base({ people: [{ name: 'Anna' }, { name: 'Anna' + cp(0x200b) }] })), /same name/);       // zero-width tail
  refuses(raw(base({ studios: [{ name: 'Studio One' }, { name: 'studio  one' }] })), /studios\[1\]: same name as studios\[0\]/);
  // A person and a studio may share a name; "An na" is another name than "Anna".
  accepts(raw(base({ people: [{ name: 'Anna' }, { name: 'An' + cp(0x200b) + 'na' }], studios: [{ name: 'Anna' }] })));
});

test('description: line breaks and tabs kept, other control and all format characters removed', () => {
  const d = 'One\r\nTwo\rThree' + cp(0x2028) + 'Four\tTab' + String.fromCharCode(7) + cp(0x202e) + cp(0x200b) + '!';
  assert.strictEqual(accepts(raw(base({ people: [{ name: 'A', description: d }] }))).people[0].description, 'One\nTwo\nThree\nFour\tTab!');
  assert.strictEqual(accepts(raw(base({ people: [{ name: 'A', description: ' \n ' }] }))).people[0].description, null);
  personRefused({ name: 'A', description: 12 }, /description must be text/);
});

/* ── Links ──────────────────────────────────────────────────────────────── */

test('links: only public http(s) addresses; scripts, credentials, private and local hosts refused', () => {
  const badLinks = [
    'javascript:alert(1)', 'data:text/html,<b>x</b>', 'vbscript:msgbox(1)', 'HTTPS:/x', 'ftp://example.com/',
    'https://user:pw@example.com/', 'https://user@example.com/', 'https://@example.com/',
    'http://127.0.0.1:8766/', 'http://[::1]/', 'http://192.168.1.1', 'http://10.0.0.1/', 'http://169.254.169.254/latest',
    'http://0x7f.1/', 'http://2130706433/', 'http://017700000001/',
    'http://localhost:8766/', 'http://LOCALHOST./', 'http://vault.localhost/', 'http://nas.local/', 'http://router/',
    'http://fritz.lan/', 'http://printer.home.arpa/', 'http://intranet.corp/',
    'https://example.com/"onmouseover="x', "https://example.com/'x", 'https://example.com/`x', 'https://example.com/<x>',
    'https://example.com/a b', 'https://example.com' + BS + '@evil.com', 'https://exa' + cp(0x200b) + 'mple.com/',
    'https://example.com/' + String.fromCharCode(10) + 'x',
  ];
  for (const u of badLinks) {
    assert.ok(schema.importUrlProblem(u.trim()) !== null, `accepted: ${JSON.stringify(u)}`);
    personRefused({ name: 'A', urls: [u] }, /urls\[0\]/);
  }
  personRefused({ name: 'A', urls: 'https://example.com/' }, /urls must be a list/);
  personRefused({ name: 'A', urls: [5] }, /link must be text/);
  const ok = ['https://example.com/a?b=c#d', 'http://studio.example.org:8080/x', 'https://xn--bcher-kva.example/', 'https://Example.COM/'];
  const got = accepts(raw(base({ people: [{ name: 'A', urls: ok.concat(['  https://example.com/a?b=c#d  ', '']) }] })));
  assert.deepStrictEqual(got.people[0].urls, ok);
});

/* ── Years, born, memberships ───────────────────────────────────────────── */

test('years and born follow the person-details rules', () => {
  accepts(raw(base({ people: [{ name: 'A', yearStart: 1800, yearEnd: 2100, born: '1980' }] })));
  for (const rec of [
    { yearStart: 1799 }, { yearStart: 2101 }, { yearStart: '2010' }, { yearStart: 2010.5 }, { yearEnd: 2010 },
    { yearStart: 2012, yearEnd: 2011 },
  ]) personRefused({ name: 'A', ...rec }, /years/);
  for (const born of ['1980-13', '1980-02-30', '80', 1980, '1980/05/17', '1799', '1980-05-17T00:00']) personRefused({ name: 'A', born }, /born/);
  assert.strictEqual(accepts(raw(base({ people: [{ name: 'A', born: '2000-02-29' }] }))).people[0].born, '2000-02-29');
});

test('memberships: positions in range, whole numbers, no repeats, years checked', () => {
  const pack = (memberships) => raw(base({ people: [{ name: 'A' }, { name: 'B' }], studios: [{ name: 'S' }], memberships }));
  accepts(pack([{ person: 1, studio: 0, yearStart: 2000, yearEnd: 2001 }]));
  refuses(pack([{ person: 2, studio: 0 }]), /person out of range/);
  refuses(pack([{ person: -1, studio: 0 }]), /person out of range/);
  refuses(pack([{ person: 0.5, studio: 0 }]), /person out of range/);
  refuses(pack([{ person: '0', studio: 0 }]), /person out of range/);
  refuses(pack([{ person: 0, studio: 1 }]), /studio out of range/);
  refuses(pack([{ person: 0 }]), /studio out of range/);
  refuses(pack([[0, 0]]), /not a record/);
  refuses(pack([{ person: 0, studio: 0 }, { person: 0, studio: 0, yearStart: 2001 }]), /repeated/);
  refuses(pack([{ person: 0, studio: 0, yearEnd: 2001 }]), /years/);
});

/* ── Vectors ────────────────────────────────────────────────────────────── */

const vpack = (...records) => raw(base({ people: [{ name: 'A' }, { name: 'B' }] }), Buffer.concat(records));

test('vectors: a mean and three sub-means per person per model, both models, re-normalised', () => {
  const m = unit(10);
  const got = accepts(vpack(
    record(0, 1, 0, m),
    record(0, 1, 1, near(m, unit(11), 0.9)), record(0, 1, 1, near(m, unit(12), 0.7)), record(0, 1, 1, near(m, unit(13), 0.51)),
    record(0, 2, 0, unit(14)), record(1, 1, 0, unit(15)),
  ));
  assert.strictEqual(got.vectors.length, 6);
  // Length 1.009 is inside the tolerance and comes back at length 1.
  const long = Float64Array.from(unit(20), (x) => x * 1.009);
  const v = accepts(vpack(record(0, 1, 0, long))).vectors[0].vector;
  let s = 0;
  for (const a of v) s += a * a;
  assert.ok(Math.abs(Math.sqrt(s) - 1) < 1e-6);
});

test('vectors: NaN, infinities, all zeros, wrong length, wrong section size', () => {
  const withValue = (k, x) => { const v = Float64Array.from(unit(1)); v[k] = x; return v; };
  refuses(vpack(record(0, 1, 0, withValue(3, NaN))), /finite/);
  refuses(vpack(record(0, 1, 0, withValue(0, Infinity))), /finite/);
  refuses(vpack(record(0, 1, 0, withValue(511, -Infinity))), /finite/);
  refuses(vpack(record(0, 1, 0, new Float64Array(DIM))), /all zeros/);
  refuses(vpack(record(0, 1, 0, Float64Array.from(unit(1), (x) => x * 0.5))), /length is not 1/);
  refuses(vpack(record(0, 1, 0, Float64Array.from(unit(1), (x) => x * 2))), /length is not 1/);
  refuses(vpack(record(0, 1, 0, Float64Array.from(unit(1), (x) => x * 0.985))), /length is not 1/);
  const r = record(0, 1, 0, unit(1));
  refuses(vpack(r.subarray(0, RECORD - 4)), /section length/);                   // 511 numbers
  refuses(vpack(Buffer.concat([r, Buffer.alloc(4)])), /section length/);         // 513 numbers
  refuses(vpack(Buffer.concat([r, r.subarray(0, 100)])), /section length/);
});

test('vectors: unknown model code or kind, index out of range, too many in all', () => {
  for (const code of [0, 3, 255]) refuses(vpack(record(0, code, 0, unit(1))), /unknown model code/);
  for (const kind of [2, 255]) refuses(vpack(record(0, 1, kind, unit(1))), /unknown kind/);
  refuses(vpack(record(2, 1, 0, unit(1))), /person out of range/);
  refuses(vpack(record(0xffffffff, 1, 0, unit(1))), /person out of range/);
  const tooMany = Buffer.alloc((LIMITS.vectors + 1) * RECORD);
  refuses(vpack(tooMany), /vectors: too many/);
});

test('vectors: two means, four sub-means, a sub-mean without its mean, a sub-mean far from its mean', () => {
  const m = unit(30);
  refuses(vpack(record(0, 1, 0, m), record(0, 1, 0, unit(31))), /second mean/);
  refuses(vpack(record(0, 1, 0, m), ...[32, 33, 34, 35].map((s) => record(0, 1, 1, near(m, unit(s), 0.8)))), /too many sub-means/);
  refuses(vpack(record(0, 1, 1, near(m, unit(36), 0.9))), /without a mean/);
  refuses(vpack(record(0, 2, 0, m), record(0, 1, 1, near(m, unit(36), 0.9))), /without a mean/);   // mean for the other model only
  refuses(vpack(record(0, 1, 0, m), record(0, 1, 1, near(m, unit(37), 0.45))), /far from its mean/);
  refuses(vpack(record(0, 1, 0, m), record(0, 1, 1, near(m, unit(37), -0.9))), /far from its mean/);
  // One person's sub-mean is never checked against another person's mean.
  refuses(vpack(record(0, 1, 0, m), record(1, 1, 1, near(m, unit(38), 0.9))), /without a mean/);
  assert.strictEqual(schema.subMeanFits(m, near(m, unit(39), schema.SUB_MEAN_MIN_COS + 0.001)), true);
  assert.strictEqual(schema.subMeanFits(m, near(m, unit(39), schema.SUB_MEAN_MIN_COS - 0.001)), false);
});

/* ── encode refuses what decode refuses ─────────────────────────────────── */

test('encode refuses what decode refuses, with the exporter message', () => {
  const g = goodPack;
  const withPerson = (rec) => ({ ...g(), people: [rec], memberships: [], vectors: [] });
  encodeRefuses(withPerson({ name: '  ' }), /name is empty/);
  encodeRefuses(withPerson({ name: 'n'.repeat(121) }), /name too long/);
  encodeRefuses(withPerson({ name: 'A', urls: ['http://192.168.1.1/'] }), /ip address/);
  encodeRefuses(withPerson({ name: 'A', urls: ['https://u:p@example.com/'] }), /user name/);
  encodeRefuses(withPerson({ name: 'A', aliases: 'Ann, Bea' }), /aliases must be a list/);
  encodeRefuses(withPerson({ name: 'A', yearEnd: 2000 }), /years/);
  encodeRefuses(withPerson({ name: 'A', born: '1980-02-30' }), /born/);
  encodeRefuses({ ...g(), people: [{ name: 'Anna' }, { name: 'anna' }], memberships: [], vectors: [] }, /same name/);
  encodeRefuses({ ...g(), label: 'x'.repeat(81) }, /label/);
  encodeRefuses({ ...g(), memberships: [{ person: 9, studio: 0 }] }, /person out of range/);
  encodeRefuses({ ...g(), memberships: [{ person: 0, studio: 0 }, { person: 0, studio: 0 }] }, /repeated/);
  encodeRefuses({ label: null, people: [], studios: [], memberships: [] }, /nothing in it/, 'PACK_EMPTY');
  encodeRefuses({ ...g(), people: Array.from({ length: LIMITS.people + 1 }, (_, i) => ({ name: `p${i}` })), memberships: [], vectors: [] }, /too many/);
  const vec = (over) => ({ ...g(), vectors: [{ person: 0, model: IR50, kind: 'mean', vector: unit(1), ...over }] });
  encodeRefuses(vec({ vector: Float64Array.from(unit(1), (x, i) => (i === 7 ? NaN : x)) }), /finite/);
  encodeRefuses(vec({ vector: unit(1).subarray(0, 511) }), /wrong length/);
  encodeRefuses(vec({ vector: Float64Array.from(unit(1), (x) => x * 2) }), /length is not 1/);
  encodeRefuses(vec({ vector: Array.from(unit(1), String) }), /finite/);
  encodeRefuses(vec({ model: 'sface-2021dec' }), /unknown model/);
  encodeRefuses(vec({ model: 'toString' }), /unknown model/);
  encodeRefuses(vec({ kind: 'exemplar' }), /unknown kind/);
  encodeRefuses(vec({ person: 5 }), /person out of range/);
  encodeRefuses(vec({ vector: 'not numbers' }), /vector must be numbers/);
  const m = unit(40);
  encodeRefuses({ ...g(), vectors: [{ person: 0, model: IR50, kind: 'mean', vector: m }, ...[1, 2, 3, 4].map((s) => ({ person: 0, model: IR50, kind: 'sub-mean', vector: near(m, unit(s), 0.8) }))] }, /too many sub-means/);
  encodeRefuses({ ...g(), vectors: [{ person: 0, model: IR50, kind: 'mean', vector: m }, { person: 0, model: IR50, kind: 'sub-mean', vector: near(m, unit(5), 0.2) }] }, /far from its mean/);
  encodeRefuses(null, /not an object/);
});

test('decode never trusts inherited properties: a pack built on a hostile prototype reads only its own fields', () => {
  const proto = { people: [{ name: 'Injected' }], label: 'from prototype' };
  const pack = Object.assign(Object.create(proto), { studios: [{ name: 'S' }], memberships: [] });
  encodeRefuses(pack, /people: must be a list/);
});
