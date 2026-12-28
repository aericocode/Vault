/**
 * Stage (PLAYLISTS_SPEC 5, "Stage host, final"): the window shared in
 * Discord is the user's mpv, driven by the server, run from the mini player
 * as its remote.
 *
 *  - player-lib/stage-rules.js   what Stage plays next by itself (Up next,
 *                                then the list), resume, views, GIF loops
 *  - lib/stage/settings.js       Settings › Stage, checked
 *  - lib/stage/geometry.js       size presets: the picture, not the window
 *  - lib/stage/hub.js            the Control <-> Stage link through the server
 *  - server/stage-routes.js      the routes behind the lock gate and guards;
 *                                opening Stage with a fake mpv
 *  - no WebView2 leftovers
 *
 * mpv itself (finding it, its arguments, the IPC, the engine) is in
 * test/stage-mpv.test.js. No window is ever opened here: every launch uses a
 * fake mpv host, and VAULT_DISABLE_NATIVE_PICKER=1 keeps the picker shut.
 */

require('./helpers/no-real-lm');   // never the user's own LM Studio
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-stage-'));
process.env.VAULT_DB = path.join(tmp, 'library.db');
process.env.VAULT_SETTINGS_FILE = path.join(tmp, 'settings.json');
process.env.VAULT_OFFLINE = '1';
process.env.VAULT_DISABLE_NATIVE_PICKER = '1';
delete process.env.VAULT_DB_PASSWORD;

const ROOT = path.join(__dirname, '..');
const Rules = require('../player-lib/stage-rules');
const stageSettings = require('../lib/stage/settings');
const geometry = require('../lib/stage/geometry');
const { createHub, validateCommand, validateReport, MAX_UPCOMING } = require('../lib/stage/hub');

/* ── Upcoming: what Stage moves on to by itself ─────────────────────────── */

test('upcoming: Up next first, then the list carries on from its anchor', () => {
  const out = Rules.upcoming({ upNext: [{ id: 50 }, { id: 51 }], anchor: 2, length: 6, repeat: 'off', count: 3 });
  assert.deepStrictEqual(out, [{ via: 'upnext', id: 50 }, { via: 'upnext', id: 51 }, { via: 'list', index: 3 }]);
});

test('upcoming: files that cannot play are passed over, in Up next and in the list', () => {
  const out = Rules.upcoming({
    upNext: [{ id: 50, ok: false }, { id: 51 }], anchor: 0, length: 5,
    okAt: (i) => i !== 1, repeat: 'off', count: 3,
  });
  assert.deepStrictEqual(out, [{ via: 'upnext', id: 51 }, { via: 'list', index: 2 }, { via: 'list', index: 3 }]);
});

test('upcoming: the end of the list with Repeat off is the end; Repeat all starts over', () => {
  assert.deepStrictEqual(Rules.upcoming({ anchor: 4, length: 5, repeat: 'off' }), []);
  assert.deepStrictEqual(Rules.upcoming({ anchor: 4, length: 5, repeat: 'all', count: 2 }), [{ via: 'list', index: 0 }, { via: 'list', index: 1 }]);
  // A whole lap comes back round to the anchor itself, and then round again until count is reached
  // (Stage left on its own for hours keeps going).
  assert.deepStrictEqual(Rules.upcoming({ anchor: 1, length: 2, repeat: 'all', count: 3 }), [{ via: 'list', index: 0 }, { via: 'list', index: 1 }, { via: 'list', index: 0 }]);
  assert.deepStrictEqual(Rules.upcoming({ anchor: 1, length: 3, okAt: (i) => i !== 2, repeat: 'all', count: 5 }).map(p => p.index), [0, 1, 0, 1, 0]);
  // Each lap is the list in its order from just after the anchor: nothing twice in a row.
  assert.deepStrictEqual(Rules.upcoming({ anchor: 2, length: 5, repeat: 'all', count: 12 }).map(p => p.index), [3, 4, 0, 1, 2, 3, 4, 0, 1, 2, 3, 4]);
  const lap = Rules.upcoming({ anchor: 1, length: 4, okAt: (i) => i !== 0, repeat: 'all', count: 9 }).map(p => p.index);
  assert.deepStrictEqual(lap, [2, 3, 1, 2, 3, 1, 2, 3, 1]);
  for (let k = 1; k < lap.length; k++) assert.notStrictEqual(lap[k], lap[k - 1], 'never the same file twice in a row');
});

test('upcoming: a file not known yet (its row has not loaded) ends the answer: nothing is passed over unseen', () => {
  assert.deepStrictEqual(Rules.upcoming({ anchor: 0, length: 6, okAt: (i) => (i === 2 ? false : i < 4 ? true : null), repeat: 'off', count: 9 }).map(p => p.index), [1, 3]);
  assert.deepStrictEqual(Rules.upcoming({ anchor: 3, length: 4, okAt: (i) => (i === 1 ? null : true), repeat: 'all', count: 9 }).map(p => p.index), [0]);
  assert.strictEqual(Rules.upcoming({ anchor: 0, length: 1000, repeat: 'off', count: 500 }).length, 500, 'a long list for Stage to play on its own');
});

test('upcoming: a list of one, or one that only has the anchor to play, does not wrap onto itself', () => {
  assert.deepStrictEqual(Rules.upcoming({ anchor: 0, length: 1, repeat: 'all' }), []);
  assert.deepStrictEqual(Rules.upcoming({ anchor: 2, length: 4, okAt: (i) => i === 2, repeat: 'all' }), []);
});

test('upcoming: Repeat one gives nothing (the file on Stage loops); nothing from the list yet starts at the top', () => {
  assert.deepStrictEqual(Rules.upcoming({ upNext: [{ id: 9 }], anchor: 1, length: 4, repeat: 'one' }), []);
  assert.deepStrictEqual(Rules.upcoming({ anchor: -1, length: 3, repeat: 'off', count: 2 }), [{ via: 'list', index: 0 }, { via: 'list', index: 1 }]);
});

test('upcoming: count limits the answer, Up next alone can fill it', () => {
  assert.deepStrictEqual(Rules.upcoming({ upNext: [{ id: 1 }, { id: 2 }, { id: 3 }], anchor: 0, length: 9 }), [{ via: 'upnext', id: 1 }, { via: 'upnext', id: 2 }]);
});

/* ── Resume, views, pictures, names ─────────────────────────────────────── */

test('resumeAt: the saved spot, as the player does (10 s in, under 90 %)', () => {
  assert.strictEqual(Rules.resumeAt({ last_position: 42, duration_seconds: 100 }), 42);
  assert.strictEqual(Rules.resumeAt({ last_position: 5, duration_seconds: 100 }), 0);
  assert.strictEqual(Rules.resumeAt({ last_position: 95, duration_seconds: 100 }), 0);
  assert.strictEqual(Rules.resumeAt({ last_position: 42, duration_seconds: 100 }, { resume: false }), 0);
  assert.strictEqual(Rules.resumeAt(null), 0);
});

test('positionToSave and viewCounts follow viewtracker.js', () => {
  assert.strictEqual(Rules.positionToSave(12.34, 100), 12.3);
  assert.strictEqual(Rules.positionToSave(91, 100), 0);
  assert.strictEqual(Rules.positionToSave(0, 100), null);
  assert.strictEqual(Rules.positionToSave(5, 0), null);
  assert.strictEqual(Rules.viewCounts(75, 100), true);
  assert.strictEqual(Rules.viewCounts(74, 100), false);
  assert.strictEqual(Rules.viewCounts(180, 3600), true);
  assert.strictEqual(Rules.viewCounts(10, 0), false);
});

/** A tiny animated GIF: frames with the given delays (hundredths). */
function gif(delays, { globalTable = true } = {}) {
  const b = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0, globalTable ? 0x80 : 0, 0, 0];
  if (globalTable) b.push(0, 0, 0, 255, 255, 255);
  b.push(0x21, 0xFF, 11, ...Buffer.from('NETSCAPE2.0'), 3, 1, 0, 0, 0);   // loop forever
  for (const d of delays) {
    b.push(0x21, 0xF9, 4, 0, d & 0xff, d >> 8, 0, 0);
    b.push(0x2C, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x4C, 0x01, 0);
  }
  b.push(0x3B);
  return Uint8Array.from(b);
}

test('gifLoopSeconds: one loop from the frame delays; tiny delays count as 1/10 s', () => {
  assert.strictEqual(Rules.gifLoopSeconds(gif([50, 50, 100])), 2);
  assert.strictEqual(Rules.gifLoopSeconds(gif([0, 1, 20])), 0.4);
  assert.strictEqual(Rules.gifLoopSeconds(gif([25], { globalTable: false })), 0.25);
  assert.strictEqual(Rules.gifLoopSeconds(Uint8Array.from([1, 2, 3])), 0);
  assert.strictEqual(Rules.gifLoopSeconds(Buffer.from('not a gif at all, just text')), 0);
});

test('pictureMs: the setting for a picture; a GIF plays whole loops, at least one', () => {
  assert.strictEqual(Rules.pictureMs({ media_type: 'image' }, 8), 8000);
  assert.strictEqual(Rules.pictureMs({ media_type: 'gif' }, 8, 3), 9000);     // three 3 s loops cover 8 s
  assert.strictEqual(Rules.pictureMs({ media_type: 'gif' }, 8, 12), 12000);   // one long loop
  assert.strictEqual(Rules.pictureMs({ media_type: 'gif', duration: 5 }, 8, 0), 10000);
  assert.strictEqual(Rules.pictureMs({ media_type: 'gif' }, 8, 0), 8000);
});

test('nameText: no folder, no extension', () => {
  assert.strictEqual(Rules.nameText('C:\\clips\\Night drive part 2.mkv'), 'Night drive part 2');
  assert.strictEqual(Rules.nameText('Harbor at dawn.jpg'), 'Harbor at dawn');
  assert.strictEqual(Rules.nameText('v1.2 final'), 'v1.2 final');
  assert.strictEqual(Rules.nameText('.hidden'), '.hidden');
});

/* ── Settings › Stage ───────────────────────────────────────────────────── */

test('settings: defaults, and a stored object normalised', () => {
  assert.deepStrictEqual(stageSettings.normalize(null), stageSettings.DEFAULTS);
  const s = stageSettings.normalize({ imageSeconds: 9999, cursorSeconds: 0, windowName: '  My\nStage  ', openSize: '4k', showName: 'yes', extra: 1 });
  assert.strictEqual(s.imageSeconds, 600);
  assert.strictEqual(s.cursorSeconds, 1);
  assert.strictEqual(s.windowName, 'My Stage');
  assert.strictEqual(s.openSize, 'free');
  assert.strictEqual(s.showName, true);
  assert.ok(!('extra' in s));
});

test('settings: "On the Stage picture" keys, their defaults, and a file from before 3.12.1 starting from the old keys', () => {
  const D = stageSettings.DEFAULTS;
  assert.deepStrictEqual(
    ['pictureNothing', 'pictureName', 'pictureTime', 'pictureLine', 'pictureTimeFormat', 'pictureStart', 'pictureSeconds', 'pictureMouse', 'pictureStayTime', 'pictureStayLine'].map(k => D[k]),
    [false, true, true, true, 'left', true, 3, true, false, false]);
  assert.ok(!('pictureAlways' in D), 'the test build key is gone');
  // An old file: the name and its moment follow "Show the name", the seconds follow
  // its seconds, Stay Line follows "Always show the progress line", Stay Time is off
  // (the time faded with the name in 3.12.0); time, line and mouse on.
  for (const progressAlways of [true, false, undefined]) {
    const src = { showName: false, nameSeconds: 9, windowName: 'Mine' };
    if (progressAlways !== undefined) src.progressAlways = progressAlways;
    const old = stageSettings.normalize(src);
    assert.deepStrictEqual(
      [old.pictureName, old.pictureStart, old.pictureSeconds, old.pictureStayLine, old.pictureStayTime, old.pictureTime, old.pictureLine, old.pictureMouse, old.pictureNothing, old.pictureTimeFormat],
      [false, false, 9, progressAlways === true, false, true, true, true, false, 'left'], `progressAlways ${progressAlways}`);
  }
  const old = stageSettings.normalize({ showName: false, nameSeconds: 9, progressAlways: true, windowName: 'Mine' });
  // The old keys are kept as they were, for the player and the Wall.
  assert.deepStrictEqual([old.showName, old.nameSeconds, old.progressAlways], [false, 9, true]);
  // Once stored, the Stage keys win, and a change to the old ones (the player's rows) leaves Stage alone.
  const stored = stageSettings.normalize(old);
  const v = stageSettings.validatePatch({ showName: true, nameSeconds: 4, progressAlways: false }, stored);
  assert.strictEqual(v.ok, true);
  assert.deepStrictEqual([v.settings.pictureName, v.settings.pictureStart, v.settings.pictureSeconds, v.settings.pictureStayLine, v.settings.pictureStayTime], [false, false, 9, true, false]);
  assert.deepStrictEqual([v.settings.showName, v.settings.nameSeconds, v.settings.progressAlways], [true, 4, false]);
  // And the Stage keys change Stage only.
  const w = stageSettings.validatePatch({ pictureName: true, pictureSeconds: 12, pictureNothing: true, pictureTimeFormat: 'both', pictureStayTime: true }, stored);
  assert.deepStrictEqual([w.settings.pictureName, w.settings.pictureSeconds, w.settings.pictureNothing, w.settings.pictureTimeFormat, w.settings.pictureStayTime], [true, 12, true, 'both', true]);
  assert.deepStrictEqual([w.settings.showName, w.settings.nameSeconds, w.settings.progressAlways], [false, 9, true]);
  // A stored bad value falls back to what the old keys say, not to a made-up default.
  assert.strictEqual(stageSettings.normalize({ showName: false, pictureName: 'yes' }).pictureName, false);
  assert.strictEqual(stageSettings.normalize({ progressAlways: true, pictureStayLine: 'yes' }).pictureStayLine, true);
  assert.strictEqual(stageSettings.normalize({ pictureSeconds: 99 }).pictureSeconds, 30);
  assert.strictEqual(stageSettings.normalize({ pictureTimeFormat: 'elapsed' }).pictureTimeFormat, 'left');
});

test('settings: a file from a test build with pictureAlways: both Stay keys take its value, and pictureAlways is dropped', () => {
  for (const always of [true, false]) {
    // progressAlways the other way: pictureAlways wins over it for Stage.
    const s = stageSettings.normalize({ showName: true, nameSeconds: 3, progressAlways: !always, pictureAlways: always, pictureName: true });
    assert.deepStrictEqual([s.pictureStayTime, s.pictureStayLine], [always, always], `pictureAlways ${always}`);
    assert.ok(!('pictureAlways' in s), 'not kept');
    assert.strictEqual(s.progressAlways, !always, 'the player and Wall key as it was');
    // Stored again (the route saves what normalize gave): the same, without pictureAlways.
    assert.deepStrictEqual(stageSettings.normalize(s), s);
  }
  // A Stay key stored beside it wins (it is the newer one).
  const both = stageSettings.normalize({ pictureAlways: true, pictureStayLine: false });
  assert.deepStrictEqual([both.pictureStayTime, both.pictureStayLine], [true, false]);
  // A bad pictureAlways counts for nothing: the old keys decide.
  const bad = stageSettings.normalize({ pictureAlways: 'yes', progressAlways: true });
  assert.deepStrictEqual([bad.pictureStayTime, bad.pictureStayLine], [false, true]);
  // The page never sends it: a POST with it is refused.
  const post = stageSettings.validatePatch({ pictureAlways: true }, stageSettings.normalize({}));
  assert.strictEqual(post.ok, false);
  assert.match(post.error, /Unknown Stage setting: pictureAlways/);
});

test('settings: the Stage picture keys are checked like the rest (true or false, whole seconds 1 to 30, left or both)', () => {
  const base = stageSettings.normalize({});
  for (const k of ['pictureNothing', 'pictureName', 'pictureTime', 'pictureLine', 'pictureStart', 'pictureMouse', 'pictureStayTime', 'pictureStayLine']) {
    for (const v of [false, true]) {
      assert.strictEqual(stageSettings.validatePatch({ [k]: v }, base).ok, true, k);
      assert.strictEqual(stageSettings.validatePatch({ [k]: v }, base).settings[k], v, k);
    }
    for (const badValue of ['no', 1, null, 'true']) {
      const bad = stageSettings.validatePatch({ [k]: badValue }, base);
      assert.strictEqual(bad.ok, false, `${k} ${badValue}`);
      assert.match(bad.error, new RegExp(`${k} must be true or false`));
    }
  }
  assert.strictEqual(stageSettings.validatePatch({ pictureSeconds: 30 }, base).settings.pictureSeconds, 30);
  for (const n of [0, 31, 2.5, 'lots']) assert.strictEqual(stageSettings.validatePatch({ pictureSeconds: n }, base).ok, false, String(n));
  assert.strictEqual(stageSettings.validatePatch({ pictureTimeFormat: 'both' }, base).settings.pictureTimeFormat, 'both');
  assert.strictEqual(stageSettings.DEFAULTS.pictureCountdownWas, 'both');
  for (const v of ['warn', 'clock', 'both']) assert.strictEqual(stageSettings.validatePatch({ pictureCountdownWas: v }, base).settings.pictureCountdownWas, v);
  assert.strictEqual(stageSettings.validatePatch({ pictureCountdownWas: 'none' }, base).ok, false);
  assert.strictEqual(stageSettings.normalize({ pictureCountdownWas: 'x' }).pictureCountdownWas, 'both');
  const f = stageSettings.validatePatch({ pictureTimeFormat: 'elapsed' }, base);
  assert.strictEqual(f.ok, false);
  assert.match(f.error, /left or both/);
});

test('settings: a POST body is checked strictly', () => {
  const base = stageSettings.normalize({});
  assert.strictEqual(stageSettings.validatePatch({ imageSeconds: 5 }, base).settings.imageSeconds, 5);
  assert.strictEqual(stageSettings.validatePatch({ openSize: '1080p' }, base).settings.openSize, '1080p');
  assert.strictEqual(stageSettings.validatePatch({ nope: 1 }, base).ok, false);
  assert.strictEqual(stageSettings.validatePatch({ showName: 'no' }, base).ok, false);
  assert.strictEqual(stageSettings.validatePatch({ imageSeconds: 'lots' }, base).ok, false);
  // Out of range is refused, not quietly clamped (the error says the range).
  const far = stageSettings.validatePatch({ nameSeconds: 99 }, base);
  assert.strictEqual(far.ok, false);
  assert.match(far.error, /1 to 30/);
  assert.strictEqual(stageSettings.validatePatch({ cursorSeconds: 0 }, base).ok, false);
  assert.strictEqual(stageSettings.validatePatch({ imageSeconds: 2.5 }, base).ok, false);
  assert.strictEqual(stageSettings.validatePatch({ imageSeconds: '7' }, base).settings.imageSeconds, 7);
  assert.strictEqual(stageSettings.validatePatch({ windowName: '   ' }, base).ok, false);
  assert.strictEqual(stageSettings.validatePatch({ openSize: '4k' }, base).ok, false);
  assert.strictEqual(stageSettings.validatePatch([], base).ok, false);
  // Window names are one printable line, capped.
  assert.strictEqual(stageSettings.cleanWindowName(`a\u0000b\u2028c ${'x'.repeat(100)}`).length, stageSettings.WINDOW_NAME_MAX);
});

/* ── Size presets: the picture's size ───────────────────────────────────── */

test('presets set the client area exactly: the window grows by its frame', () => {
  // A window with invisible borders 7 px left, right and bottom, none on top.
  const win = { x: 100, y: 50, w: 974, h: 547 };
  const client = { x: 107, y: 50, w: 960, h: 540 };
  const f = geometry.frameInsets(win, client);
  assert.deepStrictEqual(f, { l: 7, t: 0, r: 7, b: 7 });
  const r = geometry.windowRectForClient({ w: 1920, h: 1080 }, win, client, { x: 0, y: 0, w: 3840, h: 2088 });
  assert.deepStrictEqual(r, { x: 100, y: 50, w: 1934, h: 1087 });
  assert.deepStrictEqual(geometry.clientSizeFor(r, f), { w: 1920, h: 1080 });
});

test('presets: the Stage window (no frame) is the picture; it stays on its monitor', () => {
  const win = { x: 3000, y: 1800, w: 640, h: 360 };
  const r = geometry.windowRectForClient({ w: 1280, h: 720 }, win, win, { x: 0, y: 0, w: 3840, h: 2088 });
  assert.deepStrictEqual(r, { x: 2560, y: 1368, w: 1280, h: 720 });
  // Bigger than the screen: from the work area's corner, still the full size.
  const big = geometry.windowRectForClient({ w: 2560, h: 1440 }, win, win, { x: 0, y: 0, w: 1920, h: 1040 });
  assert.deepStrictEqual(big, { x: 0, y: 0, w: 2560, h: 1440 });
  // A second monitor to the left (negative coordinates) is respected.
  const left = geometry.windowRectForClient({ w: 1280, h: 720 }, { x: -1900, y: 100, w: 640, h: 360 }, { x: -1900, y: 100, w: 640, h: 360 }, { x: -1920, y: 0, w: 1920, h: 1040 });
  assert.deepStrictEqual(left, { x: -1900, y: 100, w: 1280, h: 720 });
});

test('presetOf and usableBounds', () => {
  assert.strictEqual(geometry.presetOf({ x: 0, y: 0, w: 1920, h: 1080 }, stageSettings.SIZE_PRESETS), '1080p');
  assert.strictEqual(geometry.presetOf({ x: 0, y: 0, w: 1919, h: 1080 }, stageSettings.SIZE_PRESETS), 'free');
  assert.deepStrictEqual(geometry.usableBounds({ x: 10.4, y: 20, w: 640, h: 360 }), { x: 10, y: 20, w: 640, h: 360 });
  assert.strictEqual(geometry.usableBounds({ x: 0, y: 0, w: 20, h: 20 }), null);
  assert.strictEqual(geometry.usableBounds({ x: 5000, y: 0, w: 640, h: 360 }, [{ x: 0, y: 0, w: 1920, h: 1040 }]), null);
  assert.ok(geometry.usableBounds({ x: 1800, y: 0, w: 640, h: 360 }, [{ x: 0, y: 0, w: 1920, h: 1040 }]));
});

/* ── The hub ────────────────────────────────────────────────────────────── */

const item = (key, id, extra = {}) => ({ key, id, media_type: 'video', filename: `f${id}.mp4`, duration: 30, ...extra });

test('commands are checked: shapes, keys, ranges, unknown types', () => {
  assert.strictEqual(validateCommand({ type: 'load', item: item('a1', 1) }).ok, true);
  assert.strictEqual(validateCommand({ type: 'load', item: { ...item('a1', 1), media_type: 'document' } }).ok, false);
  assert.strictEqual(validateCommand({ type: 'load', item: item('bad key!', 1) }).ok, false);
  assert.strictEqual(validateCommand({ type: 'load', item: item('a1', -3) }).ok, false);
  assert.strictEqual(validateCommand({ type: 'load', item: item('a1', 1), upcoming: new Array(MAX_UPCOMING + 1).fill(item('b', 2)) }).ok, false);
  assert.strictEqual(validateCommand({ type: 'load', item: item('a1', 1), repeat: 'sometimes' }).ok, false);
  assert.strictEqual(validateCommand({ type: 'seek', t: -1 }).ok, false);
  assert.strictEqual(validateCommand({ type: 'volume', volume: 1.5 }).ok, false);
  assert.strictEqual(validateCommand({ type: 'volume', volume: 0.5, muted: 'yes' }).ok, false);
  assert.strictEqual(validateCommand({ type: 'hold' }).ok, false);
  assert.strictEqual(validateCommand({ type: 'size', preset: '1080p' }, stageSettings.OPEN_SIZES).ok, true);
  assert.strictEqual(validateCommand({ type: 'size', preset: '8k' }, stageSettings.OPEN_SIZES).ok, false);
  assert.strictEqual(validateCommand({ type: 'explode' }).ok, false);
  assert.strictEqual(validateCommand(null).ok, false);
  // Filepaths never travel to Stage.
  const c = validateCommand({ type: 'load', item: { ...item('a1', 1), filepath: 'C:\\secret\\x.mp4' } }).cmd;
  assert.ok(!('filepath' in c.item));
});

test('reports are checked (they come from the engine, in a fixed shape)', () => {
  assert.strictEqual(validateReport({ type: 'status', key: 'a1', state: 'playing', t: 3, d: 30 }).ok, true);
  assert.strictEqual(validateReport({ type: 'status', key: 'a1', state: 'waiting' }).ok, true);
  assert.strictEqual(validateReport({ type: 'status', key: 'a1', state: 'dancing' }).ok, false);
  assert.strictEqual(validateReport({ type: 'started' }).ok, false);
  assert.strictEqual(validateReport({ type: 'skipped', key: 'a1', reason: 'x'.repeat(500) }).rep.reason.length, 200);
  // The page-only reports of the old Stage page are gone.
  for (const type of ['ready', 'bounds', 'closing', 'wall', 'whatever']) assert.strictEqual(validateReport({ type, x: 1, y: 1, w: 9, h: 9 }).ok, false, type);
});

/** A server-sent event stream that records what it was sent. */
function fakeStream() {
  const req = new EventEmitter();
  const res = new EventEmitter();
  res.out = '';
  res.writeHead = () => {};
  res.write = (s) => { res.out += s; return true; };
  res.end = () => { res.ended = true; res.emit('close'); };
  res.events = () => res.out.split('\n\n').filter(b => b.startsWith('event: ')).map((b) => {
    const [e, d] = b.split('\n');
    return { event: e.slice(7), data: JSON.parse(d.slice(6)) };
  });
  return { req, res };
}

/** A hub with a fake Stage runner that records what it was asked. */
function hubFor({ alive = true, position = null } = {}) {
  const calls = [];
  const runner = {
    alive: () => runner._alive,
    _alive: alive,
    command: (c) => calls.push(`cmd:${c.type}`),
    front: () => calls.push('front'),
    size: (p) => calls.push(`size:${p}`),
    close: () => calls.push('close'),
    position: () => position,
    lock: () => calls.push('lock'),
    unlock: (s) => calls.push(`unlock:${s.hold}:${s.resume}`),
    settingsChanged: (st) => calls.push(`settings:${st.windowName}`),
  };
  const hub = createHub({
    stage: runner, heartbeatMs: 0,
    settings: { get: () => stageSettings.normalize({}), sizes: stageSettings.OPEN_SIZES },
  });
  return { hub, calls, runner };
}

test('hub: commands wait for an open Stage; they reach the engine; a Control tab that connects gets the whole session', () => {
  const { hub, calls } = hubFor();
  assert.strictEqual(hub.command({ type: 'play' }).status, 409);
  hub.opened('mpv');
  assert.strictEqual(hub.command({ type: 'load', item: item('a1', 1), upcoming: [item('a2', 2)], repeat: 'all' }).status, 200);
  assert.deepStrictEqual(calls, ['cmd:load']);
  const { req, res } = fakeStream();
  hub.attach('control', req, res);
  const sync = res.events().find(e => e.event === 'sync').data;
  assert.strictEqual(sync.open, true);
  assert.strictEqual(sync.mode, 'mpv');
  assert.strictEqual(sync.current.key, 'a1');
  assert.strictEqual(sync.upcoming[0].key, 'a2');
  assert.strictEqual(sync.repeat, 'all');
  assert.strictEqual(sync.settings.windowName, 'Vault Stage');
});

test('hub: the engine moving on by itself makes the upcoming file current and tells Control; a key it was not given is refused', () => {
  const { hub } = hubFor();
  hub.opened();
  hub.command({ type: 'load', item: item('a1', 1), upcoming: [item('a2', 2), item('a3', 3)] });
  const { req, res } = fakeStream();
  hub.attach('control', req, res);
  assert.strictEqual(hub.report({ type: 'started', key: 'a2', auto: true }).status, 200);
  const st = hub.state();
  assert.strictEqual(st.current.key, 'a2');
  assert.deepStrictEqual(st.upcoming.map(u => u.key), ['a3']);
  const ev = res.events().find(e => e.event === 'started').data;
  assert.strictEqual(ev.auto, true);
  assert.strictEqual(ev.item.key, 'a2');
  assert.strictEqual(hub.report({ type: 'started', key: 'zz', auto: true }).status, 409);
  // A stale answer for a file Stage has moved past is dropped.
  assert.strictEqual(hub.command({ type: 'upcoming', upcoming: [item('b1', 9)], forKey: 'a1' }).body.stale, true);
  assert.deepStrictEqual(hub.state().upcoming.map(u => u.key), ['a3']);
});

test('hub: skipped files are reported with what they were; status keeps Control’s pause on Hold', () => {
  const { hub } = hubFor();
  hub.opened();
  hub.command({ type: 'load', item: item('a1', 1), upcoming: [item('a2', 2)] });
  const { req, res } = fakeStream();
  hub.attach('control', req, res);
  hub.report({ type: 'skipped', key: 'a2', reason: 'it can’t be played' });
  assert.strictEqual(res.events().find(e => e.event === 'skipped').data.item.id, 2);
  assert.deepStrictEqual(hub.state().upcoming, []);
  hub.report({ type: 'status', key: 'a1', state: 'paused', t: 4, d: 30, paused: true, hold: false });
  assert.strictEqual(hub.state().paused, true);
  hub.command({ type: 'play' });
  hub.report({ type: 'status', key: 'a1', state: 'paused', t: 4, d: 30, paused: true, hold: true });
  assert.strictEqual(hub.state().paused, false, 'on Hold the engine is paused, Control still wants play');
});

test('hub: Control’s Close asks the engine where it is, closes mpv, and its exit says closed', () => {
  const { hub, calls, runner } = hubFor({ position: { key: 'a1', t: 12.5, paused: false } });
  hub.opened();
  hub.command({ type: 'load', item: item('a1', 1) });
  const { req, res } = fakeStream();
  hub.attach('control', req, res);
  const out = hub.command({ type: 'close' });
  assert.strictEqual(out.status, 200);
  assert.strictEqual(out.body.last.t, 12.5);
  assert.ok(calls.includes('close'));
  runner._alive = false;
  hub.stageExited({ byUser: true });
  const closed = res.events().find(e => e.event === 'closed');
  assert.ok(closed);
  assert.strictEqual(closed.data.current.key, 'a1');
  assert.strictEqual(hub.state().open, false);
});

test('hub: mpv ending on its own (a crash) is gone, paused; the window’s own close button is closed', () => {
  const a = hubFor();
  a.hub.opened();
  a.hub.command({ type: 'load', item: item('a1', 1) });
  const s1 = fakeStream();
  a.hub.attach('control', s1.req, s1.res);
  a.hub.stageExited({ byUser: false });
  assert.ok(s1.res.events().find(e => e.event === 'gone'));

  const b = hubFor({ position: { key: 'a1', t: 3, paused: true } });
  b.hub.opened();
  b.hub.command({ type: 'load', item: item('a1', 1) });
  const s2 = fakeStream();
  b.hub.attach('control', s2.req, s2.res);
  b.hub.closeRequested();
  assert.ok(b.calls.includes('close'));
  b.hub.stageExited({ byUser: false });   // whatever mpv says: Vault asked it to close
  const closed = s2.res.events().find(e => e.event === 'closed');
  assert.ok(closed);
  assert.strictEqual(closed.data.t, 3);
  assert.strictEqual(closed.data.paused, true);
});

test('hub: a lock blacks Stage out at once (the engine is told), ends every stream, refuses commands and reports; the unlock comes back under Hold', () => {
  const { hub, calls } = hubFor();
  hub.opened();
  hub.command({ type: 'load', item: item('a1', 1) });
  const { req, res } = fakeStream();
  hub.attach('control', req, res);
  hub.lock();
  assert.ok(calls.includes('lock'));
  assert.ok(res.ended);
  assert.ok(res.events().some(e => e.event === 'locked'));
  assert.strictEqual(hub.count(), 0);
  assert.strictEqual(hub.command({ type: 'play' }).status, 423);
  assert.strictEqual(hub.report({ type: 'status', key: 'a1', state: 'playing' }).status, 423);
  hub.unlock();
  // It was playing: Hold on, and Hold off plays again (resume).
  assert.ok(calls.includes('unlock:true:true'), calls.join(' '));
  assert.strictEqual(hub.state().hold, true);
  assert.strictEqual(hub.command({ type: 'hold', on: false }).status, 200);
  assert.strictEqual(hub.state().resume, false);
});

test('hub: mpv gone while locked: the session ends at the unlock', () => {
  const { hub, runner } = hubFor();
  hub.opened();
  hub.lock();
  runner._alive = false;
  hub.unlock();
  assert.strictEqual(hub.state().open, false);
});

test('hub: privacy mode hiding file names reaches the engine and leaves no names in the session', () => {
  const { hub, calls } = hubFor();
  hub.opened();
  hub.command({ type: 'load', item: item('a1', 1, { filename: 'secret.mp4' }), upcoming: [item('a2', 2, { filename: 'other.mp4' })] });
  hub.command({ type: 'privacy', hideNames: true });
  assert.ok(calls.includes('cmd:privacy'));
  const st = hub.state();
  assert.strictEqual(st.current.filename, '');
  assert.strictEqual(st.upcoming[0].filename, '');
  assert.strictEqual(st.hideNames, true);
});

test('hub: front and size go to the runner only while mpv runs; settings reach mpv and the remote', () => {
  const { hub, calls, runner } = hubFor();
  hub.opened();
  hub.command({ type: 'front' });
  hub.command({ type: 'size', preset: '1080p' });
  hub.settingsChanged();
  assert.deepStrictEqual(calls, ['front', 'size:1080p', 'settings:Vault Stage']);
  runner._alive = false;
  hub.command({ type: 'front' });
  assert.deepStrictEqual(calls, ['front', 'size:1080p', 'settings:Vault Stage']);
});

/* ── No WebView2 leftovers ──────────────────────────────────────────────── */

test('the WebView2 Stage is gone: no host, SDK files, Stage page, switches or install steps', () => {
  for (const f of ['lib/stage/host.js', 'lib/stage/host-script.js', 'lib/stage/sdk.js', 'lib/stage/WEBVIEW2-LICENSE.txt', 'player-lib/stage.html', 'player-lib/stage.js', 'css/stage.css']) {
    assert.ok(!fs.existsSync(path.join(ROOT, f)), `${f} is gone`);
  }
  const files = [
    'tools/sea/build-app.js', 'SETUP.md', 'player-lib/THIRD-PARTY.txt', 'server/stage-routes.js', 'server/index.js',
    'player-lib/stage-control.js', 'player-lib/stage-settings-ui.js', 'db-viewer.html', '.gitignore',
    ...fs.readdirSync(path.join(ROOT, 'lib', 'stage')).map(f => `lib/stage/${f}`),
  ];
  for (const f of files) {
    const text = fs.readFileSync(path.join(ROOT, f), 'utf8');
    for (const word of [/webview2/i, /VAULT_STAGE_HOST/, /VAULT_STAGE_BROWSER_ARGS/, /VAULT_WEBVIEW2_SDK/, /stage-webview/, /runtime\/webview2/]) {
      assert.ok(!word.test(text), `${f} mentions ${word}`);
    }
  }
});

/* ── The routes, on the real app ────────────────────────────────────────── */

const db = require('../lib/database');
const vault = require('../lib/vault');
const appSettings = require('../lib/app-settings');
const { app } = require('../server/index');
let server;
let base;
let port;

test.before(async () => {
  db.init();
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  port = server.address().port;
  base = `http://127.0.0.1:${port}`;
});
test.after(async () => {
  vault._locked = false;
  await new Promise((resolve) => server.close(resolve));
  if (fakeServer) await new Promise((resolve) => fakeServer.close(resolve));
  db.close();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
});

const post = (p, body, headers = {}, at = base) => fetch(at + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

test('GET /api/stage/state: closed, whether mpv is there, the settings', async () => {
  const s = await (await fetch(base + '/api/stage/state')).json();
  assert.strictEqual(s.open, false);
  assert.strictEqual(typeof s.mpv.found, 'boolean');
  // Windows: test servers never open the picker. Elsewhere Vault's own folder browser always works.
  assert.strictEqual(s.mpv.canChoose, process.platform !== 'win32', 'test servers never open the Windows picker');
  assert.strictEqual(s.settings.windowName, 'Vault Stage');
  assert.ok(!('how' in s) && !('popupBounds' in s));
});

test('events are for Control only; commands before Stage opens are refused; the old page routes are gone', async () => {
  assert.strictEqual((await fetch(base + '/api/stage/events?role=stage')).status, 400);
  assert.strictEqual((await fetch(base + '/api/stage/events?role=boss')).status, 400);
  const r = await post('/api/stage/cmd', { type: 'play' });
  assert.strictEqual(r.status, 409);
  assert.strictEqual((await r.json()).code, 'STAGE_CLOSED');
  assert.strictEqual((await post('/api/stage/cmd', { type: 'nope' })).status, 400);
  assert.strictEqual((await post('/api/stage/report', { type: 'status', state: 'playing' })).status, 404);
  const page = await fetch(base + '/stage');
  const text = await page.text();
  assert.ok(page.status !== 200 || !/stage\.js/.test(text), 'no Stage page');
});

test('the events stream answers as server-sent events', async () => {
  const ctl = new AbortController();
  const r = await fetch(base + '/api/stage/events?role=control', { signal: ctl.signal });
  assert.strictEqual(r.status, 200);
  assert.match(r.headers.get('content-type'), /text\/event-stream/);
  const reader = r.body.getReader();
  let text = '';
  while (!/event: sync/.test(text)) text += new TextDecoder().decode((await reader.read()).value);
  ctl.abort();
  assert.match(text, /"open":/);
});

test('cross-origin writes are refused (CSRF guard), and a foreign Host header too', async () => {
  const r = await post('/api/stage/cmd', { type: 'play' }, { Origin: 'http://evil.example' });
  assert.strictEqual(r.status, 403);
  const s = await post('/api/stage/settings', { tips: false }, { Origin: 'http://evil.example' });
  assert.strictEqual(s.status, 403);
  assert.strictEqual((await post('/api/stage/mpv/choose', {}, { Origin: 'http://evil.example' })).status, 403);
  assert.strictEqual((await post('/api/stage/open', {}, { Origin: 'http://evil.example' })).status, 403);
  const http = require('node:http');
  const status = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/api/stage/state', headers: { Host: 'evil.example' } }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.end();
  });
  assert.ok(status >= 400 && status < 500, `foreign Host: ${status}`);
});

test('Settings › Stage: read, saved, checked; the mpv path is not a setting a page can send', async () => {
  const g = await (await fetch(base + '/api/stage/settings')).json();
  assert.strictEqual(g.imageSeconds, 8);
  const r = await post('/api/stage/settings', { imageSeconds: 5, windowName: 'Friday show' });
  assert.strictEqual(r.status, 200);
  const j = await r.json();
  assert.strictEqual(j.imageSeconds, 5);
  assert.strictEqual(j.windowName, 'Friday show');
  assert.strictEqual((await post('/api/stage/settings', { imageSeconds: 'x' })).status, 400);
  assert.strictEqual((await post('/api/stage/settings', { nameSeconds: 31 })).status, 400);
  assert.strictEqual((await post('/api/stage/settings', { surprise: true })).status, 400);
  for (const k of ['mpvPath', 'mpv', 'path', 'stageMpv']) {
    assert.strictEqual((await post('/api/stage/settings', { [k]: 'C:\\Windows\\System32\\calc.exe' })).status, 400, k);
  }
  const stored = JSON.parse(fs.readFileSync(process.env.VAULT_SETTINGS_FILE, 'utf8'));
  assert.strictEqual(stored.stage.windowName, 'Friday show');
  assert.ok(!stored.stageMpv);
  // "On the Stage picture": saved to the file and read back the same.
  const p = await post('/api/stage/settings', { pictureNothing: true, pictureTimeFormat: 'both', pictureSeconds: 7, pictureMouse: false });
  assert.strictEqual(p.status, 200);
  const again = await (await fetch(base + '/api/stage/settings')).json();
  assert.deepStrictEqual([again.pictureNothing, again.pictureTimeFormat, again.pictureSeconds, again.pictureMouse], [true, 'both', 7, false]);
  const file = JSON.parse(fs.readFileSync(process.env.VAULT_SETTINGS_FILE, 'utf8')).stage;
  assert.deepStrictEqual([file.pictureNothing, file.pictureTimeFormat, file.pictureSeconds, file.pictureMouse], [true, 'both', 7, false]);
  assert.strictEqual((await post('/api/stage/settings', { pictureTimeFormat: 'elapsed' })).status, 400);
  assert.strictEqual((await post('/api/stage/settings', { pictureNothing: false })).status, 200);
});

test('Choose mpv: the native picker only (never a path from the request); off on test servers; Find it again forgets the pick', async () => {
  const r = await post('/api/stage/mpv/choose', { path: 'C:\\Windows\\System32\\calc.exe' });
  if (process.platform === 'win32') assert.strictEqual(r.status, 409, 'VAULT_DISABLE_NATIVE_PICKER: the picker does not open');
  // Off Windows a path from Vault's own folder browser is checked like a picked one: not mpv, refused.
  else assert.strictEqual(r.status, 400);
  assert.ok(!(appSettings.all().stageMpv && appSettings.all().stageMpv.path));
  if (process.platform !== 'win32') {
    // No path: the page is sent to the in-app browser, in the programs mode.
    const j = await (await post('/api/stage/mpv/choose', {})).json();
    assert.strictEqual(j.fallback, true);
    assert.strictEqual(j.mode, 'exe');
    for (const bad of ['/bin/sh', '/proc/self/exe', 'mpv', '/usr/bin/../bin/mpv']) {
      assert.strictEqual((await post('/api/stage/mpv/choose', { path: bad })).status, 400, bad);
    }
    assert.ok(!(appSettings.all().stageMpv && appSettings.all().stageMpv.path));
  }
  appSettings.set({ stageMpv: { path: 'C:\\nowhere\\mpv.exe' } });
  const m = await (await fetch(base + '/api/stage/mpv')).json();
  assert.strictEqual(m.chosen, 'C:\\nowhere\\mpv.exe');
  assert.ok(m.chosenProblem, 'a chosen path that is gone says why');
  assert.notStrictEqual(m.source, 'chosen');
  const f = await (await post('/api/stage/mpv/forget', {})).json();
  assert.strictEqual(f.mpv.chosen, null);
});

test('locked: every Stage route answers 423', async () => {
  vault._locked = true;
  try {
    for (const [m, p] of [['GET', '/api/stage/state'], ['GET', '/api/stage/events?role=control'], ['GET', '/api/stage/settings'],
      ['GET', '/api/stage/mpv'], ['POST', '/api/stage/cmd'], ['POST', '/api/stage/open'], ['POST', '/api/stage/settings'],
      ['POST', '/api/stage/mpv/choose'], ['POST', '/api/stage/mpv/forget']]) {
      const r = m === 'GET' ? await fetch(base + p) : await post(p, { type: 'play' });
      assert.strictEqual(r.status, 423, `${m} ${p}`);
    }
  } finally {
    vault._locked = false;
  }
});

test('locked: making subtitles (the Stage bar\'s Make subtitles now) and reading their progress answer 423 and queue nothing', async () => {
  const subsRepo = require('../lib/subtitles/repo');
  const jobs = () => subsRepo.db().prepare('SELECT COUNT(*) AS n FROM subtitle_jobs').get().n;
  const before = jobs();
  vault._locked = true;
  try {
    for (const [m, p, body] of [
      ['POST', '/api/media/1/subtitles/generate', {}], ['POST', '/api/media/1/subtitles/generate', { fresh: true, lang: 'ja' }],
      ['GET', '/api/media/1/subtitles/info'], ['GET', '/api/media/1/subtitles?lang=en'], ['GET', '/api/subtitles/preflight'],
      ['POST', '/API/media/1/subtitles/generate/', {}], ['POST', '/%61pi/media/1/subtitles/generate', {}],
    ]) {
      const r = m === 'GET' ? await fetch(base + p) : await post(p, body);
      assert.strictEqual(r.status, 423, `${m} ${p}`);
      assert.deepStrictEqual(await r.json(), { error: 'Vault is locked. Unlock it first.', code: 'VAULT_LOCKED' }, `${m} ${p}: the lock gate's answer, nothing about the file`);
    }
  } finally {
    vault._locked = false;
  }
  assert.strictEqual(jobs(), before, 'no job queued');
});

test('the server tells the Stage engine when a file\'s subtitles change (repo.onTracksChanged to stageRouter.subsChanged)', () => {
  const src = fs.readFileSync(path.join(ROOT, 'server', 'index.js'), 'utf8');
  assert.match(src, /require\('\.\.\/lib\/subtitles\/repo'\)\.onTracksChanged\(\(id, langs\) => stageRouter\.subsChanged\(id, langs\)\);/);
  const routes = fs.readFileSync(path.join(ROOT, 'server', 'stage-routes.js'), 'utf8');
  assert.match(routes, /router\.subsChanged = \(id, langs\) => \{ if \(engine\) engine\.subsChanged\(id, langs\); \};/);
});

/* ── Opening Stage with a fake mpv (the routes, the engine, the hub) ────── */

const express = require('express');
const { buildRouter } = require('../server/stage-routes');
let fakeServer = null;

/** A stand-in for lib/stage/mpv-host.js: records what it is asked, plays nothing. */
function fakeHostFactory(log) {
  return (opts) => {
    let alive = false;
    let entry = 0;
    const host = {
      opts,
      async start(exe, argsFor, { mpvVersion } = {}) {
        log.push({ start: exe, args: argsFor('\\\\.\\pipe\\vault-stage-test'), mpvVersion });
        alive = true;
        return { ok: true };
      },
      alive: () => alive,
      command: async (cmd) => { log.push({ cmd }); return null; },
      set: async (name, value) => { log.push({ set: [name, value] }); return null; },
      get: async () => null,
      loadfile: async (file, mode, o) => { log.push({ loadfile: [file, mode, o] }); entry += 1; return { playlist_entry_id: entry }; },
      quit: () => { alive = false; log.push('quit'); setImmediate(() => opts.onExit({ code: 0, asked: true })); },
      kill: () => { alive = false; },
      get pid() { return 1; },
    };
    log.host = host;
    return host;
  };
}

test('opening Stage: mpv found and started with Stage’s arguments; files go as library paths; the window’s close button closes it', async () => {
  const log = [];
  const found = { found: true, path: 'C:\\Program Files\\mpv\\mpv.exe', version: 'v0.41.0', source: 'default' };
  const router = buildRouter({
    hostFactory: fakeHostFactory(log),
    find: async () => found,
    lib: { pathFor: (id) => (id === 7 ? { ok: true, path: 'D:\\Media\\seven.mp4' } : { ok: false, reason: 'it is not in the library' }), isLocked: () => false },
    env: { VAULT_STAGE_MUTE: '1', VAULT_STAGE_TEST_QUIET: '1' },
  });
  const app2 = express();
  app2.use(express.json());
  app2.use(router);
  await new Promise((resolve) => { fakeServer = app2.listen(0, '127.0.0.1', resolve); });
  const at = `http://127.0.0.1:${fakeServer.address().port}`;

  const o = await (await post('/api/stage/open', { volume: 0.4 }, {}, at)).json();
  // mpvCaps null: this fake mpv lists no decoders, so nothing is ruled out up front (mpv-caps.js).
  assert.deepStrictEqual(o, { ok: true, mode: 'mpv', mpvCaps: null, mpvFailed: [] });
  const start = log.find(l => l.start);
  assert.strictEqual(start.start, found.path);
  assert.ok(start.args.includes('--no-config'));
  assert.ok(start.args.includes('--volume=40'), 'as loud as the player that opened it');
  assert.ok(start.args.includes('--ao=null') && start.args.includes('--mute=yes'), 'VAULT_STAGE_MUTE: silent');
  assert.ok(start.args.some(a => /^--geometry=\d+x\d+\+-20000\+0$/.test(a)), 'VAULT_STAGE_TEST_QUIET: off every screen');
  assert.ok(start.args.includes('--title=Friday show'), 'the Window name setting from the earlier test');
  // Again: brought to the front, not a second mpv.
  const again = await (await post('/api/stage/open', { volume: 0.9 }, {}, at)).json();
  assert.strictEqual(again.reused, true);
  assert.strictEqual((await (await fetch(`${at}/api/stage/state`)).json()).volume, 0.4, 'an open Stage keeps its level');
  assert.strictEqual(log.filter(l => l.start).length, 1);
  assert.ok(log.some(l => l.set && l.set[0] === 'ontop' && l.set[1] === true));

  const load = await post('/api/stage/cmd', { type: 'load', item: { key: 'k7', id: 7, media_type: 'video', filename: 'seven.mp4', filepath: 'C:\\evil.exe' }, upcoming: [] }, {}, at);
  assert.strictEqual(load.status, 200);
  await new Promise(r => setTimeout(r, 20));
  const lf = log.find(l => l.loadfile);
  assert.deepStrictEqual(lf.loadfile.slice(0, 2), ['D:\\Media\\seven.mp4', 'replace'], 'the path from the library, never from the request');

  // The window's own close button: mpv asks Vault, Vault closes it, Control hears "closed".
  log.host.opts.onEvent({ event: 'client-message', args: ['vault-stage', 'close'] });
  await new Promise(r => setTimeout(r, 20));
  assert.ok(log.includes('quit'));
  const st = await (await fetch(at + '/api/stage/state')).json();
  assert.strictEqual(st.open, false);
});

test('opening Stage without mpv: a clear answer, nothing started', async () => {
  const log = [];
  const router = buildRouter({ hostFactory: fakeHostFactory(log), find: async () => ({ found: false }), lib: {}, env: {} });
  const app3 = express();
  app3.use(express.json());
  app3.use(router);
  const srv = await new Promise((resolve) => { const s = app3.listen(0, '127.0.0.1', () => resolve(s)); });
  try {
    const r = await post('/api/stage/open', {}, {}, `http://127.0.0.1:${srv.address().port}`);
    assert.strictEqual(r.status, 409);
    const j = await r.json();
    assert.strictEqual(j.code, 'MPV_MISSING');
    assert.match(j.error, /mpv/);
    assert.strictEqual(log.length, 0);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});

test('subtitles changed for the file on mpv Stage reach its engine; with no Stage, or for another file, nothing is read', async () => {
  const log = [];
  const infos = [];
  const found = { found: true, path: 'C:\\Program Files\\mpv\\mpv.exe', version: 'v0.41.0', source: 'default' };
  const router = buildRouter({
    hostFactory: fakeHostFactory(log),
    find: async () => found,
    lib: {
      pathFor: () => ({ ok: true, path: 'D:\\Media\\seven.mp4' }), isLocked: () => false,
      subtitles: { info: (id) => { infos.push(id); return { sourceLang: null, tracks: [] }; }, text: () => null },
    },
    env: { VAULT_STAGE_MUTE: '1', VAULT_STAGE_TEST_QUIET: '1' },
  });
  router.subsChanged(7, null);   // no Stage open: nothing, and no throw
  const app5 = express();
  app5.use(express.json());
  app5.use(router);
  const srv = await new Promise((resolve) => { const s = app5.listen(0, '127.0.0.1', () => resolve(s)); });
  const at = `http://127.0.0.1:${srv.address().port}`;
  const wait = () => new Promise(r => setTimeout(r, 20));
  try {
    assert.strictEqual((await post('/api/stage/open', {}, {}, at)).status, 200);
    assert.strictEqual((await post('/api/stage/cmd', { type: 'load', item: { key: 'k7', id: 7, media_type: 'video', filename: 'seven.mp4' }, upcoming: [] }, {}, at)).status, 200);
    await wait();
    log.host.opts.onEvent({ event: 'file-loaded' });
    await wait();
    assert.deepStrictEqual(infos, [7], 'read as the file loaded');
    router.subsChanged(8, null);
    await wait();
    assert.deepStrictEqual(infos, [7], 'another file: nothing read');
    router.subsChanged(7, ['en']);
    await wait();
    assert.deepStrictEqual(infos, [7, 7], 'the file on Stage: read again');
    await post('/api/stage/cmd', { type: 'close' }, {}, at);
    await wait();
    router.subsChanged(7, null);
    await wait();
    assert.deepStrictEqual(infos, [7, 7], 'Stage closed: nothing read');
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});

test('the remote: a second Open while Stage is opening waits for it (its then runs); after the end of the list Close hands back no file; a status for a file it never sent is caught up from the server', () => {
  const src = fs.readFileSync(path.join(ROOT, 'player-lib', 'stage-control.js'), 'utf8');
  assert.match(src, /if \(opening\) \{\s*await opening;\s*if \(open && then\) then\(\);/);
  assert.strictEqual((src.match(/if \(finished\) cur = null;/g) || []).length, 2, 'Close and a vanished Stage hand back no file after the end');
  assert.match(src, /if \(r\.key && !sent\.has\(r\.key\)\) catchUp\(r\.key\);/);
  const ui = fs.readFileSync(path.join(ROOT, 'player-lib', 'stage-settings-ui.js'), 'utf8');
  assert.ok(ui.includes('mpv found: ') && !ui.includes('Full (mpv)'));
});

test('Choose mpv: a vault that locked while the picker was open saves nothing and runs nothing', async () => {
  let locked = false;
  let asked = 0;
  const router = buildRouter({
    hostFactory: fakeHostFactory([]), find: async () => ({ found: false }), env: {}, platform: 'linux',
    lib: { isLocked: () => locked },
    // The picker "stays open" while the vault locks, then answers with a path.
    pickMpv: (res, done) => { asked++; locked = true; done({ path: '/usr/bin/mpv' }, (status, body) => res.status(status).json(body)); },
  });
  const app4 = express();
  app4.use(express.json());
  app4.use(router);
  const srv = await new Promise((resolve) => { const s = app4.listen(0, '127.0.0.1', () => resolve(s)); });
  const at = `http://127.0.0.1:${srv.address().port}`;
  try {
    appSettings.set({ stageMpv: null });
    const r = await post('/api/stage/mpv/choose', {}, {}, at);
    assert.strictEqual(asked, 1);
    assert.strictEqual(r.status, 423);
    assert.strictEqual((await r.json()).code, 'VAULT_LOCKED');
    assert.ok(!(appSettings.all().stageMpv && appSettings.all().stageMpv.path));
    // A path from the page while locked (the server's lock gate is not in this
    // bare router, so the route's own check answers).
    const r2 = await post('/api/stage/mpv/choose', { path: '/usr/bin/mpv' }, {}, at);
    assert.strictEqual(r2.status, 423);
    assert.ok(!(appSettings.all().stageMpv && appSettings.all().stageMpv.path));
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});
