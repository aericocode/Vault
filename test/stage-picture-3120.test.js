/**
 * "On the Stage picture" (3.12.1) against 3.12.0: a settings file from before
 * 3.12.1 (no picture keys) must draw exactly what 3.12.0 drew on mpv Stage.
 *
 * The 3.12.0 engine and the files it needs are taken from the v3.12.0 tag
 * (git show) into a temporary folder, and both engines are driven through
 * the same script (a file starting, ticks, mouse moves, time moving, the
 * countdown warnings and clock, privacy, Hold, a picture, a settings change)
 * with the same fake mpv and clock, over every mix of the old settings. Every
 * command sent to mpv, with its full payload, must be the same. Skipped when
 * git or the tag is not there (a copy without history).
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const TAG = 'v3.12.0';
const FILES = [
  'lib/stage/engine.js', 'lib/stage/mpv-overlay.js', 'lib/stage/mpv-args.js', 'lib/stage/settings.js',
  'player-lib/stage-rules.js', 'player-lib/playlist-time.js', 'player-lib/stage-countdown.js', 'player-lib/track-progress.js',
];

/** The 3.12.0 files in a temporary folder, or null when they cannot be had. */
function oldCopy() {
  // Every file read first: the folder is made only once git has given them all.
  let bodies;
  try {
    bodies = FILES.map(f => execFileSync('git', ['show', `${TAG}:${f}`], { cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 * 1024 * 1024 }));
  } catch {
    return null;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-stage-3120-'));
  FILES.forEach((f, i) => {
    fs.mkdirSync(path.join(dir, path.dirname(f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), bodies[i]);
  });
  return dir;
}

function fakeClock() {
  let t = 1e6;
  let id = 0;
  const q = new Map();
  return {
    now: () => t,
    timers: {
      setTimeout: (fn, ms) => { const k = ++id; q.set(k, { fn, at: t + (ms || 0) }); return k; },
      clearTimeout: (k) => { q.delete(k); },
      setInterval: () => 0,
      clearInterval: () => {},
    },
    async tick(ms) {
      const end = t + ms;
      for (;;) {
        let next = null;
        for (const [k, v] of q) if (v.at <= end && (!next || v.at < next[1].at)) next = [k, v];
        if (!next) break;
        q.delete(next[0]);
        t = next[1].at;
        next[1].fn();
        await new Promise(r => setImmediate(r));
      }
      t = end;
      await new Promise(r => setImmediate(r));
    },
  };
}

/** A fake mpv that keeps every command whole, payload and all. */
function fakeMpv() {
  let entry = 0;
  const m = {
    log: [], playlist: [], props: {},
    alive: () => true,
    async set(name, value) { m.log.push(JSON.stringify(['set', name, value])); m.props[name] = value; return null; },
    async get(name) { return m.props[name]; },
    async command(cmd) {
      // Reading the file's track list (Subtitles on Stage) changes nothing on the picture: not compared.
      // (track-list/count, track-list/N/<field>; this fake lists no tracks)
      if (Array.isArray(cmd) && cmd[0] === 'get_property' && /^track-list(\/|$)/.test(cmd[1])) return null;
      m.log.push(JSON.stringify(cmd));
      if (Array.isArray(cmd) && cmd[0] === 'get_property' && cmd[1] === 'playlist') return m.playlist.map(e => ({ id: e.id, filename: e.file }));
      if (Array.isArray(cmd) && cmd[0] === 'playlist-remove') m.playlist.splice(cmd[1], 1);
      if (Array.isArray(cmd) && cmd[0] === 'stop') m.playlist = [];
      return null;
    },
    async loadfile(file, mode, opts) {
      entry += 1;
      if (mode === 'replace') m.playlist = [];
      m.playlist.push({ id: entry, file, opts });
      m.log.push(JSON.stringify(['loadfile', file, mode, opts]));
      return { playlist_entry_id: entry };
    },
  };
  return m;
}

const PATHS = { 1: 'D:\\m\\city-night-drive.webm', 2: 'D:\\m\\pic.jpg' };
const video = { key: 'a', id: 1, media_type: 'video', filename: 'city-night-drive.webm', duration: 1900, startAt: 0, via: 'list', index: 0 };
const picture = { key: 'p', id: 2, media_type: 'image', filename: 'pic.jpg', duration: 0, startAt: 0, via: 'list', index: 1 };

/** Run the script on one engine; every command mpv got. */
async function run(createEngine, settings) {
  const mpv = fakeMpv();
  const clock = fakeClock();
  const engine = createEngine({
    mpv, report: () => {}, now: clock.now, timers: clock.timers,
    settings: () => settings,
    readFile: async () => Buffer.alloc(0),
    lib: {
      pathFor: (id) => ({ ok: true, path: PATHS[id] }),
      recordView: () => {}, savePosition: () => {}, mergeHeatmap: () => {}, touch: () => {}, isLocked: () => false,
    },
  });
  engine.started({ volume: 1 });
  const settle = () => new Promise(r => setImmediate(r));
  const ev = async (e) => { engine.onEvent(e); await settle(); };
  const prop = (name, data) => ev({ event: 'property-change', name, data });
  const status = () => engine.sendStatus(true);
  const move = async (x) => { await prop('mouse-pos', { x, y: 10, hover: true }); };

  // Fresh items each run: privacy blanks the name in the item itself.
  engine.command({ type: 'load', item: { ...video }, upcoming: [], repeat: 'off', complete: true });
  await settle(); await settle();
  await prop('osd-width', 1280);
  await prop('osd-height', 720);
  await ev({ event: 'start-file', playlist_entry_id: 1 });
  await ev({ event: 'file-loaded' });
  await prop('duration', 1900);
  await prop('time-pos', 10);
  // The start moment, its fade, and after.
  await clock.tick(400); status();
  await clock.tick(1000); await prop('time-pos', 11); status();
  for (let i = 0; i < 8; i++) { await clock.tick(250); status(); }
  await clock.tick(4000); status();
  // The mouse: the first position is not a move, then moves.
  await move(10); await clock.tick(400); status();
  await move(30); await clock.tick(400); status();
  await clock.tick(1500); await move(31); await clock.tick(2500); status();
  for (let i = 0; i < 6; i++) { await clock.tick(250); status(); }
  await clock.tick(5000); status();
  await prop('mouse-pos', { x: 900, y: 900, hover: false }); await clock.tick(400); status();
  // Time moves on: past 30 minutes left (a warning), then into the countdown clock.
  await prop('time-pos', 105); status();
  await clock.tick(2000); status();
  await clock.tick(9000); status();
  await prop('time-pos', 1650); status();
  await clock.tick(1000); await prop('time-pos', 1651); status();
  await move(50); await clock.tick(400); status();
  // Privacy, Hold, a settings change with the same settings.
  engine.command({ type: 'privacy', hideNames: true });
  await move(70); await clock.tick(400); status();
  engine.command({ type: 'privacy', hideNames: false });
  await clock.tick(4000); status();
  engine.command({ type: 'hold', on: true }); status();
  engine.command({ type: 'hold', on: false }); status();
  engine.settingsChanged(settings); status();
  await clock.tick(4000); status();
  // A picture next.
  engine.command({ type: 'load', item: { ...picture }, upcoming: [], repeat: 'off', complete: true });
  await settle(); await settle();
  await ev({ event: 'start-file', playlist_entry_id: 2 });
  await ev({ event: 'file-loaded' });
  await clock.tick(400); status();
  await clock.tick(4000); status();
  return mpv.log;
}

/** Every mix of the settings a file from before 3.12.1 could hold. */
function oldGrid() {
  const out = [];
  const pick = (vals) => vals;
  for (const showName of pick([true, false, undefined, 'x'])) {
    for (const nameSeconds of pick([1, 3, 6, 30, 0, 99, 'x', undefined])) {
      for (const progressAlways of pick([true, false, undefined])) {
        for (const warnOn of [true, false]) {
          for (const countdownOn of [true, false]) {
            const s = { warnOn, countdownOn, countdownMinutes: 5, warnMinutes: [30, 15, 10] };
            if (showName !== undefined) s.showName = showName;
            if (nameSeconds !== undefined) s.nameSeconds = nameSeconds;
            if (progressAlways !== undefined) s.progressAlways = progressAlways;
            out.push(s);
          }
        }
      }
    }
  }
  return out;
}

test('a settings file from before 3.12.1 draws on mpv Stage exactly what 3.12.0 drew (every mpv command, payload and all)', async (t) => {
  const dir = oldCopy();
  if (!dir) { t.skip(`no ${TAG} tag here`); return; }
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const Old = require(path.join(dir, 'lib/stage/engine.js'));
  const OldSettings = require(path.join(dir, 'lib/stage/settings.js'));
  const New = require('../lib/stage/engine');
  const NewSettings = require('../lib/stage/settings');
  assert.notStrictEqual(Old.createEngine, New.createEngine, 'two different engines');
  const grid = oldGrid();
  let commands = 0;
  let overlays = 0;
  let drawn = 0;
  const byId = {};
  for (const stored of grid) {
    const tag = JSON.stringify(stored);
    // As the server hands them over: the stored block through each version's normalize().
    const was = await run(Old.createEngine, OldSettings.normalize(stored));
    const now = await run(New.createEngine, NewSettings.normalize(stored));
    assert.deepStrictEqual(now, was, `normalized ${tag}`);
    // And the block as it is, unnormalized.
    const wasRaw = await run(Old.createEngine, { ...stored });
    const nowRaw = await run(New.createEngine, { ...stored });
    assert.deepStrictEqual(nowRaw, wasRaw, `raw ${tag}`);
    for (const l of [...was, ...wasRaw]) {
      commands++;
      const c = JSON.parse(l);
      if (c && c.name === 'osd-overlay') {
        overlays++;
        if (c.data) { drawn++; byId[c.id] = (byId[c.id] || 0) + 1; }
      }
    }
  }
  // The script must have drawn the name, the line and the countdown, or it proves little.
  const Overlay = require('../lib/stage/mpv-overlay');
  for (const id of [Overlay.NAME_ID, Overlay.PROGRESS_ID]) assert.ok(byId[id] > 1000, `overlay ${id} drawn ${byId[id]} times`);
  assert.ok(Object.keys(byId).length >= 3, `the countdown drawn too: ${JSON.stringify(byId)}`);
  t.diagnostic(`${grid.length} settings mixes x 2 (normalized, raw): ${commands} mpv commands compared, ${overlays} of them osd-overlay (${drawn} drawing something, by overlay id ${JSON.stringify(byId)}), all the same`);
});
