/**
 * The toys Vault knows (lib/stage/settings.js toyKnown): several toys, each
 * with its own motors and strength, saved from the toy panel at the top
 * right (player-lib/toy-link.js) and Settings › Toys. Names and ids come
 * from a device on the network: checked, cut and kept off every prototype.
 * One truth: toyMotors, toyMin and toyMax are always the values of the toy
 * toyDevice names (the Stage driver reads only those).
 */

const test = require('node:test');
const assert = require('node:assert');

const S = require('../lib/stage/settings');
const { settingsOf } = require('../lib/toys/stage-driver');

const v = (body, base = {}) => S.validatePatch(body, base);
const ok = (body, base = {}) => { const r = v(body, base); assert.strictEqual(r.ok, true, `${JSON.stringify(body)}: ${r.error}`); return r.settings; };
const bad = (body, base = {}, re = null) => { const r = v(body, base); assert.strictEqual(r.ok, false, JSON.stringify(body)); if (re) assert.match(r.error, re); return r.error; };
const plain = (o) => JSON.parse(JSON.stringify(o));
const LUSH = { name: 'Lush 3', model: 'lush', motors: ['Vibrate'], min: 3, max: 12 };
const NORA = { name: 'Nora', model: 'nora', motors: ['Vibrate', 'Rotate'], min: 1, max: 20 };

test('defaults: no toys known; an old file loads with none', () => {
  assert.deepStrictEqual(S.normalize({}).toyKnown, {});
  assert.deepStrictEqual(S.normalize({ windowName: 'Show', toyAddress: '10.0.0.5', toyDevice: 'a1' }).toyKnown, {});
  assert.ok(Object.isFrozen(S.DEFAULTS.toyKnown));
  const a = S.normalize({});
  a.toyKnown.x = 1;
  assert.deepStrictEqual(S.normalize({}).toyKnown, {}, 'never shared');
  assert.strictEqual(S.TOY_KNOWN_MAX, 16);
});

test('a toy: name cut to one plain line of 40, controls and markup characters gone; motors from the allowlist; min and max 0 to 20; unknown fields dropped', () => {
  const st = ok({ toyKnown: { a1: { name: '  Lush\u0007 <b>3</b>‮ "x"  ', model: 'lush\n', motors: ['Vibrate'], min: 0, max: 20, battery: 50, extra: { deep: true } } } });
  assert.deepStrictEqual(plain(st.toyKnown), { a1: { name: 'Lush b 3 /b x', model: 'lush', motors: ['Vibrate'], min: 0, max: 20 } });
  assert.strictEqual(ok({ toyKnown: { a1: { name: 'x'.repeat(160) } } }).toyKnown.a1.name.length, 40);
  // Missing fields (a name given): the defaults.
  assert.deepStrictEqual(plain(ok({ toyKnown: { a1: { name: 'Lush' } } }).toyKnown.a1), { name: 'Lush', model: '', motors: ['Vibrate'], min: 2, max: 20 });
  for (const e of [
    { name: 5 }, { name: 'x'.repeat(161) }, { model: ['x'] }, { model: 'x'.repeat(161) },
    { motors: ['Explode'] }, { motors: [] }, { motors: 'Vibrate' }, { motors: ['Vibrate', 'Vibrate'] }, { motors: ['Vibrate', 'Rotate', 'Pump', 'Oscillate', 'Fingering'] },
    { min: -1 }, { min: 21 }, { min: 2.5 }, { min: '2' }, { max: 21 }, { max: null },
    { min: 15, max: 3 },
    { a: 1, b: 2, c: 3, d: 4, e: 5, f: 6, g: 7, h: 8, i: 9 },
  ]) bad({ toyKnown: { a1: e } }, {}, null);
  // Not an object of toys.
  for (const k of [[], 'a1', 5, null, [{ a1: LUSH }]]) bad({ toyKnown: k }, {}, /toyKnown must be an object/);
  for (const e of [[], 'x', 5, true]) bad({ toyKnown: { a1: e } }, {}, /each toy must be an object, or null/);
});

test('a new toy must come with a name that is still there once cleaned; nothing blank is stored', () => {
  const base = ok({ toyKnown: { a1: LUSH } });
  // A new id with no name, or a name that cleans away to nothing.
  for (const e of [{}, { model: 'lush' }, { motors: ['Vibrate'], min: 1, max: 5 }, { name: '' }, { name: '   ' }, { name: '\u0000\u0001' }, { name: '<>&"' }]) {
    bad({ toyKnown: { b2: e } }, base, null);
  }
  bad({ toyKnown: { b2: { model: 'lush' } } }, base, /a new toy must come with its name/);
  // A new id made of unknown fields only.
  bad({ toyKnown: { b2: { anything: 1 } } }, base, /must carry at least one of name, model, motors, min, max/);
  // A nested object as the entry (or as a field).
  bad({ toyKnown: { b2: { deep: { deeper: { deepest: { name: 'x' } } } } } }, base, /must carry at least one of/);
  bad({ toyKnown: { b2: { name: { first: 'Lush' } } } }, base, /name must be text/);
  // A known id with unknown fields only: refused too.
  bad({ toyKnown: { a1: { anything: 1 } } }, base, /must carry at least one of/);
  assert.deepStrictEqual(Object.keys(base.toyKnown), ['a1'], 'nothing added by a refused save');
  // A known id: a part is enough.
  assert.strictEqual(ok({ toyKnown: { a1: { min: 4 } } }, base).toyKnown.a1.min, 4);
  assert.deepStrictEqual(plain(ok({ toyKnown: { a1: { motors: ['Vibrate'], extra: 1 } } }, base).toyKnown.a1), LUSH);
  // A stored file written by this build still loads as it was saved.
  const saved = ok({ toyAddress: '192.168.1.23', toyDevice: 'a1', toyKnown: { a1: LUSH, n2: NORA } });
  assert.deepStrictEqual(S.normalize(plain(saved)), saved);
});

test('ids: only the plain tokens toyDevice takes; __proto__, constructor and prototype refused; nothing reaches a prototype', () => {
  for (const id of ['a b', '<x>', 'x'.repeat(41), '', '../x', 'a.b', 'constructor', 'prototype']) {
    bad({ toyKnown: { [id]: LUSH } }, {}, /named by its id/);
  }
  // As a page would send it (a parsed body has __proto__ as its own key).
  const body = JSON.parse('{"toyKnown":{"__proto__":{"name":"x","polluted":true},"a1":{"name":"ok"}}}');
  bad(body, {}, /named by its id/);
  const deep = JSON.parse('{"toyKnown":{"a1":{"__proto__":{"min":20,"polluted":true},"name":"ok"}}}');
  const st = ok(deep);
  assert.deepStrictEqual(Object.keys(st.toyKnown.a1).sort(), ['max', 'min', 'model', 'motors', 'name']);
  assert.strictEqual(st.toyKnown.a1.min, 2, 'a value on __proto__ is not read');
  assert.strictEqual(Object.getPrototypeOf(st.toyKnown), Object.prototype);
  assert.strictEqual(Object.getPrototypeOf(st.toyKnown.a1), Object.prototype);
  // A stored file with them: they are left out, the rest loads.
  const stored = JSON.parse('{"toyKnown":{"__proto__":{"name":"x"},"constructor":{"name":"y"},"a1":{"name":"Lush 3"},"bad id":{"name":"z"}}}');
  assert.deepStrictEqual(Object.keys(S.normalize(stored).toyKnown), ['a1']);
  assert.strictEqual(({}).polluted, undefined);
  assert.strictEqual(Object.prototype.polluted, undefined);
  assert.strictEqual(({}).name, undefined);
});

test('caps: at most 16 toys sent, 16 kept; a stored file with more keeps 16', () => {
  const many = (n, from = 0) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`t${from + i}`, { name: `T${from + i}` }]));
  bad({ toyKnown: many(17) }, {}, /up to 16 toys/);
  const st = ok({ toyKnown: many(16) });
  assert.strictEqual(Object.keys(st.toyKnown).length, 16);
  bad({ toyKnown: many(1, 100) }, st, /remembers up to 16 toys\. Forget one first\./);
  // Forget one and add one in the same save: fine.
  assert.strictEqual(Object.keys(ok({ toyKnown: { t0: null, t100: { name: 'New' } } }, st).toyKnown).length, 16);
  // Changing a known one at the cap: fine.
  assert.strictEqual(ok({ toyKnown: { t3: { min: 5 } } }, st).toyKnown.t3.min, 5);
  assert.strictEqual(Object.keys(S.normalize({ toyKnown: many(20) }).toyKnown).length, 16);
});

test('merge by id: two tabs adding different toys keep both; null forgets one; a field sent changes only that field', () => {
  const tabA = ok({ toyKnown: { a1: LUSH } });
  // The other tab never saw Lush: its save of Nora does not wipe it.
  const both = ok({ toyKnown: { n2: NORA } }, tabA);
  assert.deepStrictEqual(Object.keys(both.toyKnown).sort(), ['a1', 'n2']);
  // A name only: the toy's values stay.
  const renamed = ok({ toyKnown: { a1: { name: 'Lush (bed)' } } }, both);
  assert.deepStrictEqual(plain(renamed.toyKnown.a1), { ...LUSH, name: 'Lush (bed)' });
  // Forget one; forgetting one not known does nothing.
  const forgot = ok({ toyKnown: { n2: null, zz: null } }, renamed);
  assert.deepStrictEqual(Object.keys(forgot.toyKnown), ['a1']);
  // min above max against what is stored is refused.
  bad({ toyKnown: { a1: { min: 13 } } }, forgot, /weakest strength cannot be above the strongest/);
  // Round trip through the file: the same.
  assert.deepStrictEqual(S.normalize(plain(forgot)), forgot);
});

test('one truth: the toy in use and toyMotors / toyMin / toyMax always agree, whichever side changes', () => {
  // Connect: address, toy in use and its entry together: the entry's values are in use.
  let st = ok({ toyAddress: '192.168.1.23', toyPort: 20010, toyDevice: 'a1', toyKnown: { a1: LUSH, n2: NORA } });
  assert.deepStrictEqual([st.toyMin, st.toyMax, st.toyMotors], [3, 12, ['Vibrate']]);
  // The Stage bar's Strength (the keys in use): written into the toy in use.
  st = ok({ toyMin: 5, toyMax: 9 }, st);
  assert.deepStrictEqual([st.toyKnown.a1.min, st.toyKnown.a1.max], [5, 9]);
  assert.deepStrictEqual([st.toyKnown.n2.min, st.toyKnown.n2.max], [1, 20], 'the other toy keeps its own');
  // Switching toys: the other toy's own values come into use.
  st = ok({ toyDevice: 'n2' }, st);
  assert.deepStrictEqual([st.toyMin, st.toyMax, st.toyMotors], [1, 20, ['Vibrate', 'Rotate']]);
  assert.deepStrictEqual([st.toyKnown.a1.min, st.toyKnown.a1.max], [5, 9], 'Lush kept what it had');
  // Settings › Toys changes the entry of the toy in use: in use at once.
  st = ok({ toyKnown: { n2: { min: 4, motors: ['Rotate'] } } }, st);
  assert.deepStrictEqual([st.toyMin, st.toyMax, st.toyMotors], [4, 20, ['Rotate']]);
  // Switching and setting the strength in one save: what is sent wins, and is written into the toy.
  st = ok({ toyDevice: 'a1', toyMax: 15 }, st);
  assert.deepStrictEqual([st.toyMin, st.toyMax], [5, 15]);
  assert.strictEqual(st.toyKnown.a1.max, 15);
  // The check of min against max uses the toy switched to.
  bad({ toyDevice: 'n2', toyMax: 3 }, st, /weakest strength/);
  assert.strictEqual(v({ toyDevice: 'n2', toyMin: 0, toyMax: 3 }, st).ok, true);
  // The Stage driver reads only the keys in use, and they are the toy's.
  const d = settingsOf(st);
  assert.deepStrictEqual([d.device, d.min, d.max, d.motors], ['a1', 5, 15, ['Vibrate']]);
  // Feel and Timing are shared: switching toys does not change them.
  const f = ok({ toyFeel: 'pulse', toyLeadMs: 200 }, st);
  const g = ok({ toyDevice: 'n2' }, f);
  assert.deepStrictEqual([g.toyFeel, g.toyLeadMs], ['pulse', 200]);
});

test('a toy in use from before toys were remembered: its first entry starts from the values in use', () => {
  const before = S.normalize({ toyAddress: '10.0.0.5', toyDevice: 'a1', toyMin: 6, toyMax: 11, toyMotors: ['Vibrate1', 'Vibrate2'] });
  assert.deepStrictEqual(before.toyKnown, {});
  const st = ok({ toyKnown: { a1: { name: 'Edge 2', model: 'edge' } } }, before);
  assert.deepStrictEqual(plain(st.toyKnown.a1), { name: 'Edge 2', model: 'edge', motors: ['Vibrate1', 'Vibrate2'], min: 6, max: 11 });
  assert.deepStrictEqual([st.toyMin, st.toyMax], [6, 11], 'nothing changed in use');
  // A new toy that is not in use starts from the defaults (or what is sent).
  const n = ok({ toyKnown: { n2: { name: 'Nora' } } }, st);
  assert.deepStrictEqual([n.toyKnown.n2.min, n.toyKnown.n2.max, n.toyKnown.n2.motors], [2, 20, ['Vibrate']]);
});

test('forgetting the toy in use leaves the values in use; Disconnect (no address) keeps every toy', () => {
  let st = ok({ toyAddress: '192.168.1.23', toyDevice: 'a1', toyKnown: { a1: LUSH, n2: NORA } });
  st = ok({ toyAddress: '' }, st);
  assert.deepStrictEqual(Object.keys(st.toyKnown).sort(), ['a1', 'n2'], 'remembered after Disconnect');
  assert.strictEqual(settingsOf(st).address, '', 'Stage has no toy: nothing is sent anywhere');
  st = ok({ toyKnown: { a1: null } }, st);
  assert.deepStrictEqual(Object.keys(st.toyKnown), ['n2']);
  assert.deepStrictEqual([st.toyMin, st.toyMax], [3, 12]);
});

test('the toy keys and the address rule are as strong as before: toyKnown carries no address, and unknown keys are refused', () => {
  // An address inside a toy is dropped, never stored (and never used: only toyAddress is).
  const r = v({ toyKnown: { a1: { name: 'x', address: '8.8.8.8', port: 1 } } });
  assert.strictEqual(r.ok, true);
  assert.ok(!('address' in r.settings.toyKnown.a1) && !('port' in r.settings.toyKnown.a1));
  bad({ toyAddress: '8.8.8.8' }, {}, /outside this computer and your home network/);
  bad({ toyKnownRaw: {} }, {}, /Unknown Stage setting/);
});
