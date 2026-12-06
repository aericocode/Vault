/**
 * The Lovense Remote app, from the server (lib/toys/lovense-remote.js),
 * against a fake app on 127.0.0.1: the toys it lists made safe (hostile
 * names, ids that are not tokens, too many toys), each failure as find's
 * codes, the wire format of the player's toy panel, the dead-man timeSec 2 on
 * every level command, and Stop sent twice 80 ms apart.
 */
'use strict';

require('./helpers/no-real-lm');
const test = require('node:test');
const assert = require('node:assert');
const Lovense = require('../lib/toys/lovense-remote');
const { startFakeLovense } = require('./helpers/fake-lovense');

const BIDI = String.fromCharCode(0x202e);
const ZW = String.fromCharCode(0x200b);
const LS = String.fromCharCode(0x2028);
const NUL = String.fromCharCode(0);
const ESC = String.fromCharCode(0x1b);

test('find: the toys the app lists, in a safe shape (hostile names, odd ids, battery, the list capped)', async (t) => {
  const many = {};
  for (let i = 0; i < 40; i++) many[`t${i}`] = { name: 'lush', nickName: `Toy ${i}` };
  const hostile = {
    good1: { name: 'lush', nickName: 'Lush 3', battery: 80 },
    good2: { name: '<img src=x onerror=alert(1)>', nickName: '"quoted" & \'single\' `tick`', battery: '57' },
    ctl: { name: `a${NUL}b${ESC}[31mred${LS}x${BIDI}evil${ZW}`, nickName: '', battery: 101 },
    long: { name: 'n'.repeat(5000), nickName: 'y'.repeat(300), battery: -1 },
    'not a token!': { name: 'lush' },
    __proto__x: { name: 'ok id' },
    numname: { name: 42, nickName: { a: 1 }, battery: '80%' },
    empty: { name: '', nickName: '   ' },
    nullish: null,
    ['x'.repeat(41)]: { name: 'id too long' },
  };
  const fake = await startFakeLovense({ toys: hostile });
  t.after(() => fake.close());
  const remote = Lovense.createLovenseRemote();
  const toys = await remote.find(fake.target());
  const ids = toys.map(x => x.id);
  assert.deepStrictEqual(ids, ['good1', 'good2', 'ctl', 'long', '__proto__x', 'numname', 'empty']);
  for (const toy of toys) {
    assert.deepStrictEqual(Object.keys(toy).filter(k => !['id', 'name', 'model', 'battery'].includes(k)), [], 'nothing else');
    for (const k of ['name', 'model']) {
      assert.strictEqual(typeof toy[k], 'string');
      assert.ok(Array.from(toy[k]).length <= Lovense.NAME_MAX, `${toy.id} ${k} length`);
      assert.ok(!/[<>&"'`]/.test(toy[k]), `${toy.id} ${k}: nothing HTML means`);
      for (const ch of toy[k]) {
        const c = ch.codePointAt(0);
        assert.ok(c >= 0x20 && c !== 0x7f && !(c >= 0x80 && c <= 0x9f) && !(c >= 0x200b && c <= 0x200f) && !(c >= 0x2028 && c <= 0x202e) && !(c >= 0x2060 && c <= 0x2069) && c !== 0xfeff, `${toy.id} ${k}: U+${c.toString(16)}`);
      }
    }
    if ('battery' in toy) assert.ok(Number.isInteger(toy.battery) && toy.battery >= 0 && toy.battery <= 100);
  }
  const by = Object.fromEntries(toys.map(x => [x.id, x]));
  assert.deepStrictEqual(by.good1, { id: 'good1', name: 'Lush 3', model: 'lush', battery: 80 });
  assert.strictEqual(by.good2.battery, 57);
  assert.ok(!('battery' in by.ctl) && !('battery' in by.long) && !('battery' in by.numname));
  assert.strictEqual(by.numname.name, 'Toy', 'no usable name: Toy');
  assert.strictEqual(by.empty.name, 'Toy');
  assert.strictEqual(by.ctl.model, 'a b [31mred x evil');

  // At most MAX_TOYS, toys as an object (not a string) too.
  fake.toys = many;
  fake.toysAsString = false;
  const capped = await remote.find(fake.target());
  assert.strictEqual(capped.length, Lovense.MAX_TOYS);
});

test('find: each failure as one code (not reachable, not the app, no toys, refused addresses)', async (t) => {
  const fake = await startFakeLovense();
  t.after(() => fake.close());
  const remote = Lovense.createLovenseRemote();
  const codeOf = (target) => remote.find(target).then(() => 'found', (e) => e.code);
  for (const [mode, want] of [['notlovense', 'NOT_LOVENSE'], ['malformed', 'NOT_LOVENSE'], ['redirect', 'NOT_LOVENSE'], ['huge', 'NOT_LOVENSE'], ['refuse', 'NOT_LOVENSE'], ['close', 'UNREACHABLE']]) {
    fake.mode = mode;
    assert.strictEqual(await codeOf(fake.target()), want, mode);
  }
  fake.mode = 'ok';
  fake.toys = {};
  assert.strictEqual(await codeOf(fake.target()), 'NO_TOYS');
  fake.toys = '[not json';
  assert.strictEqual(await codeOf(fake.target()), 'NOT_LOVENSE');
  assert.strictEqual(await codeOf({ address: '8.8.8.8', port: 20010 }), 'NOT_ALLOWED');
  assert.strictEqual(await codeOf({ address: 'lovense.local', port: 20010 }), 'BAD_ADDRESS');
  assert.strictEqual(await codeOf({ address: '127.0.0.1', port: 0 }), 'BAD_ADDRESS');
  // The errors say nothing the app sent.
  fake.mode = 'notlovense';
  const e = await remote.find(fake.target()).catch(x => x);
  assert.ok(!/hello|world/.test(e.message));
});

test('find: a stalled app is "not reachable" after the connect limit (2.5 s)', { timeout: 10000 }, async (t) => {
  const fake = await startFakeLovense({ mode: 'stall' });
  t.after(() => fake.close());
  const t0 = performance.now();
  const e = await Lovense.createLovenseRemote().find(fake.target()).catch(x => x);
  const took = performance.now() - t0;
  assert.strictEqual(e.code, 'UNREACHABLE');
  assert.ok(took >= 2400 && took < 4000, `${took} ms`);
});

test('setLevel and stop: the panel\'s wire format; timeSec 2 on every level; 0 is a Stop; Stop twice 80 ms apart', async (t) => {
  const fake = await startFakeLovense();
  t.after(() => fake.close());
  const remote = Lovense.createLovenseRemote();
  const tg = fake.target();
  assert.strictEqual(await remote.setLevel(tg, { toy: 'a1b2c3d4e5f6', motors: ['Vibrate'], level: 12 }), true);
  assert.deepStrictEqual(fake.log[0].body, { command: 'Function', action: 'Vibrate:12', timeSec: 2, toy: 'a1b2c3d4e5f6', apiVer: 1 });
  await remote.setLevel(tg, { toy: 'a1b2c3d4e5f6', motors: ['Vibrate1', 'Vibrate2'], level: 25 });
  assert.deepStrictEqual(fake.log[1].body, { command: 'Function', action: 'Vibrate1:20,Vibrate2:20', timeSec: 2, toy: 'a1b2c3d4e5f6', apiVer: 1 });
  // Motors outside the allowlist never travel; none left: the primary motor.
  await remote.setLevel(tg, { toy: 'a1b2c3d4e5f6', motors: ['Vibrate:20,Rotate', 'Pump', 'Pump', '__proto__'], level: 3.6 });
  assert.strictEqual(fake.log[2].body.action, 'Pump:4');
  await remote.setLevel(tg, { toy: 'a1b2c3d4e5f6', motors: 'Vibrate', level: 5 });
  assert.strictEqual(fake.log[3].body.action, 'Vibrate:5');
  await remote.setLevel(tg, { toy: 'a1b2c3d4e5f6', level: 0 });
  assert.deepStrictEqual(fake.log[4].body, { command: 'Function', action: 'Stop', timeSec: 0, toy: 'a1b2c3d4e5f6', apiVer: 1 });
  for (const e of fake.levels()) assert.strictEqual(e.body.timeSec, 2, 'the dead-man on every level command');
  // A toy id that is not a token: nothing sent.
  await assert.rejects(remote.setLevel(tg, { toy: 'a"b', level: 5 }), (e) => e.code === 'BAD_TOY');
  assert.strictEqual(fake.log.length, 5);
  // The app saying no: false.
  fake.mode = 'refuse';
  assert.strictEqual(await remote.setLevel(tg, { toy: 'a1b2c3d4e5f6', level: 5 }), false);
  fake.mode = 'ok';
  fake.clear();
  await remote.stop(tg, 'a1b2c3d4e5f6');
  const stops = fake.stops();
  assert.strictEqual(stops.length, 2);
  for (const s of stops) assert.deepStrictEqual(s.body, { command: 'Function', action: 'Stop', timeSec: 0, toy: 'a1b2c3d4e5f6', apiVer: 1 });
  const gap = stops[1].at - stops[0].at;
  assert.ok(gap >= 70 && gap < 400, `${gap} ms apart`);
  // stop never throws, even with nobody there.
  fake.mode = 'close';
  await remote.stop(tg, 'a1b2c3d4e5f6');
  await remote.stop(tg, 'not ok!');
});

test('the motor allowlist is the player panel\'s actuators', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'player-lib', 'lovense', 'lovense-api.js'), 'utf8');
  const verbs = new Set([...src.matchAll(/verb: '([A-Za-z0-9]+)'/g)].map(m => m[1]));
  assert.deepStrictEqual([...verbs].sort(), [...Lovense.ACTIONS].sort());
});

test('stop options: the second Stop can be called off just before it goes (a newer level supersedes it); each answer is told; without options both always go', async (t) => {
  const fake = await startFakeLovense();
  t.after(() => fake.close());
  const remote = Lovense.createLovenseRemote();
  const tg = fake.target();
  let answered = 0;
  let asked = 0;
  await remote.stop(tg, 'a1b2c3d4e5f6', { second: () => { asked++; return false; }, answered: () => { answered++; } });
  assert.deepStrictEqual([fake.stops().length, asked, answered], [1, 1, 1], 'called off: one Stop');
  fake.clear();
  answered = 0;
  await remote.stop(tg, 'a1b2c3d4e5f6', { second: () => true, answered: () => { answered++; } });
  assert.deepStrictEqual([fake.stops().length, answered], [2, 2]);
  fake.clear();
  // A hook that throws never keeps the second Stop back.
  await remote.stop(tg, 'a1b2c3d4e5f6', { second: () => { throw new Error('x'); }, answered: () => { throw new Error('y'); } });
  assert.strictEqual(fake.stops().length, 2);
});
