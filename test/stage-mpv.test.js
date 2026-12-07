/**
 * Stage on mpv (PLAYLISTS_SPEC "Stage host, final"):
 *
 *  - lib/stage/mpv-find.js    where mpv may come from, what it must be, checked
 *                             on every launch, --version only after the checks
 *  - lib/stage/mpv-args.js    the command line: hardening, no unchecked strings
 *  - lib/stage/mpv-ipc.js     JSON IPC over a pipe: requests, events, timeouts,
 *                             reconnect (a fake mpv on a real pipe)
 *  - lib/stage/mpv-host.js    the pipe name, the loadfile form, never detached
 *  - lib/stage/mpv-overlay.js the name and the black sheet, made inert
 *  - lib/stage/mpv-window.js  the window watcher's lines
 *  - lib/stage/engine.js      playback rules with a fake mpv: the next file
 *                             lined up, moving on by itself, skips, the end,
 *                             Hold, lock, resume spots and views
 *
 * No real mpv runs here.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const find = require('../lib/stage/mpv-find');
const { buildArgs, titleArg, geometryArg, hwdecArg, FIXED } = require('../lib/stage/mpv-args');
const { MpvIpc, MpvTimeout, MpvDisconnected, MpvError } = require('../lib/stage/mpv-ipc');
const { makeIpcPath, loadfileTakesIndex, createMpvHost } = require('../lib/stage/mpv-host');
const Overlay = require('../lib/stage/mpv-overlay');
const { parseLine, watchWindow } = require('../lib/stage/mpv-window');
const { createEngine, WAIT_UPCOMING_MS, LOAD_TIMEOUT_MS } = require('../lib/stage/engine');
const TrackProgress = require('../player-lib/track-progress.js');

// mpv-ipc's connect and reconnect retry timers are unref'd (they must never
// hold Vault open), and in the server something always holds the event loop.
// Here nothing does: on Windows the runner's stdio pipes happen to, on Linux
// they do not, and every test from the first pipe wait on was cancelled with
// "event loop already resolved". Each pipe test holds the loop while it runs,
// as the server would, and lets go in its own after hook, pass or fail. A
// hold for the whole file could outlive a failed test and keep the run open
// for good. Pipe tests also carry a time limit, so a wait that never ends
// fails instead of hanging.
const PIPE_TEST = { timeout: 20000 };
function holdLoop(t) {
  const h = setInterval(() => {}, 60 * 60 * 1000);
  t.after(() => clearInterval(h));
}

/* ── Finding mpv ────────────────────────────────────────────────────────── */

/** A fake file system: path -> { size, mtimeMs, real?, dir? } (Windows paths, compared case-blind). */
function fakeFs(files) {
  const get = (p) => files[Object.keys(files).find(k => k.toLowerCase() === String(p).toLowerCase())];
  const stat = (p) => {
    const f = get(p);
    if (!f) { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; }
    return { isFile: () => !f.dir, isDirectory: () => !!f.dir, size: f.size || 1, mtimeMs: f.mtimeMs || 1,
      uid: f.uid || 0, gid: f.gid || 0, mode: f.mode != null ? f.mode : (f.dir ? 0o40755 : 0o100755) };
  };
  const realpath = (p) => { const f = get(p); if (!f) throw new Error('ENOENT'); return f.real || p; };
  realpath.native = realpath;
  return { statSync: stat, realpathSync: realpath, accessSync: () => {} };
}

/** A fake process runner that answers like mpv (or not), and counts runs. */
function fakeRun(answers) {
  const runs = [];
  const run = (file, args, opts, cb) => {
    runs.push({ file, args, opts });
    const a = answers[file];
    setImmediate(() => cb(a === undefined ? new Error('not found') : null, a || ''));
  };
  return { run, runs };
}

const MPV_OUT = 'mpv v0.41.0-244-gaf9c81fa1 Copyright © 2000-2026 mpv/MPlayer/mplayer2 projects\n built on Mar  2 2026\n';

test('checkPath: only a local, absolute file named mpv.exe whose real path is named the same', () => {
  const fsx = fakeFs({
    'C:\\Program Files\\mpv\\mpv.exe': {},
    'D:\\Tools\\MPV.EXE': {},
    'C:\\Windows\\System32\\calc.exe': {},
    'C:\\x\\mpv.exe': { real: 'C:\\Windows\\System32\\calc.exe' },
    'C:\\dir\\mpv.exe': { dir: true },
  });
  const ok = (p) => find.checkPath(p, { platform: 'win32', fsx }).ok;
  assert.strictEqual(ok('C:\\Program Files\\mpv\\mpv.exe'), true);
  assert.strictEqual(ok('D:\\Tools\\MPV.EXE'), true, 'the name is case-blind on Windows');
  assert.strictEqual(ok('C:\\Windows\\System32\\calc.exe'), false, 'any other program');
  assert.strictEqual(ok('C:\\x\\mpv.exe'), false, 'a link to another program');
  assert.strictEqual(ok('C:\\dir\\mpv.exe'), false, 'a folder');
  assert.strictEqual(ok('C:\\nowhere\\mpv.exe'), false, 'a file that is not there');
  assert.strictEqual(ok('mpv.exe'), false, 'a relative path');
  assert.strictEqual(ok('.\\mpv.exe'), false);
  assert.strictEqual(ok('\\\\server\\share\\mpv.exe'), false, 'a network share');
  assert.strictEqual(ok('\\\\?\\C:\\Program Files\\mpv\\mpv.exe'), false, 'a device path');
  assert.strictEqual(ok('C:\\Program Files\\mpv\\mpv.com'), false, 'mpv.com is not mpv.exe');
  assert.strictEqual(ok('C:\\Program Files\\mpv\\mpv.exe\u0000.txt'), false, 'control characters');
  assert.strictEqual(ok(42), false);
  const usr = { '/': { dir: true }, '/usr': { dir: true }, '/usr/bin': { dir: true } };
  assert.strictEqual(find.checkPath('/usr/bin/mpv', { platform: 'linux', fsx: fakeFs({ ...usr, '/usr/bin/mpv': {} }) }).ok, true);
  assert.strictEqual(find.checkPath('/usr/bin/vlc', { platform: 'linux', fsx: fakeFs({ '/usr/bin/vlc': {} }) }).ok, false);
});

test('off Windows: mpv and every folder above it must be root\'s or this user\'s and not writable by others', () => {
  const ME = 1000, MYGID = 1000, OTHER = 1001;
  const base = { '/': { dir: true }, '/usr': { dir: true }, '/usr/bin': { dir: true }, '/usr/bin/mpv': {},
    '/home': { dir: true }, '/home/me': { dir: true, uid: ME, gid: MYGID }, '/home/me/bin': { dir: true, uid: ME, gid: MYGID } };
  const check = (files, p, o = {}) => find.checkPath(p, { platform: o.platform || 'linux', fsx: fakeFs({ ...base, ...files }), uid: ME, gid: MYGID });
  const why = (files, p, o) => { const c = check(files, p, o); return c.ok ? null : c.error; };
  // Allowed: a package's mpv, the user's own, a sticky shared folder above a folder of the user's own.
  assert.strictEqual(why({}, '/usr/bin/mpv'), null);
  assert.strictEqual(why({ '/home/me/bin/mpv': { uid: ME, gid: MYGID } }, '/home/me/bin/mpv'), null);
  assert.strictEqual(why({ '/tmp': { dir: true, mode: 0o41777 }, '/tmp/mine': { dir: true, uid: ME, mode: 0o40700 }, '/tmp/mine/mpv': { uid: ME } }, '/tmp/mine/mpv'), null);
  assert.strictEqual(why({ '/home/me/bin': { dir: true, uid: ME, gid: MYGID, mode: 0o40775 }, '/home/me/bin/mpv': { uid: ME, gid: MYGID, mode: 0o100775 } }, '/home/me/bin/mpv'), null,
    'group write by the user\'s own group');
  // Refused: someone else's file or folder, or one others can write to.
  assert.match(why({ '/tmp': { dir: true, mode: 0o41777 }, '/tmp/x': { dir: true, uid: OTHER, mode: 0o40755 }, '/tmp/x/mpv': { uid: OTHER } }, '/tmp/x/mpv'), /another user/);
  assert.match(why({ '/tmp': { dir: true, mode: 0o41777 }, '/tmp/mpv': { uid: OTHER } }, '/tmp/mpv'), /another user/, 'planted straight in /tmp');
  assert.match(why({ '/tmp': { dir: true, mode: 0o41777 }, '/tmp/x': { dir: true, uid: ME, mode: 0o40777 }, '/tmp/x/mpv': { uid: ME } }, '/tmp/x/mpv'), /Other users can change the folder/,
    'a world-writable folder that is not sticky');
  assert.match(why({ '/home/me/bin/mpv': { uid: ME, mode: 0o100777 } }, '/home/me/bin/mpv'), /Other users can change that mpv/);
  assert.match(why({ '/home/me/bin/mpv': { uid: ME, mode: 0o101777 } }, '/home/me/bin/mpv'), /Other users can change that mpv/, 'sticky means nothing on a file');
  assert.match(why({ '/home/me/bin': { dir: true, uid: ME, gid: 100, mode: 0o40775 }, '/home/me/bin/mpv': { uid: ME } }, '/home/me/bin/mpv'), /Other users can change the folder/,
    'group write by a shared group');
  assert.match(why({ '/opt': { dir: true, uid: OTHER }, '/opt/mpv': { dir: true }, '/opt/mpv/mpv': {} }, '/opt/mpv/mpv'), /another user/, 'any folder above it');
  assert.match(why({ '/usr/bin/mpv': { uid: OTHER } }, '/usr/bin/mpv'), /another user/);
  // The real path is what is checked: a link from a safe place to an unsafe one is refused.
  assert.match(why({ '/tmp': { dir: true, mode: 0o41777 }, '/tmp/x': { dir: true, uid: OTHER }, '/tmp/x/mpv': { uid: OTHER },
    '/home/me/bin/mpv': { real: '/tmp/x/mpv' } }, '/home/me/bin/mpv'), /another user/);
  // macOS: /Applications and Homebrew are group-writable by admin (gid 80).
  const mac = { '/Applications': { dir: true, gid: 80, mode: 0o40775 }, '/Applications/mpv': { dir: true, uid: ME, gid: 80, mode: 0o40775 },
    '/Applications/mpv/mpv': { uid: ME, gid: 80 } };
  assert.strictEqual(why(mac, '/Applications/mpv/mpv', { platform: 'darwin' }), null);
  assert.match(why(mac, '/Applications/mpv/mpv', { platform: 'linux' }), /Other users can change the folder/, 'gid 80 means nothing special on Linux');
  // Windows is unchanged: no owner check there.
  assert.strictEqual(find.checkPath('C:\\Program Files\\mpv\\mpv.exe', { platform: 'win32', fsx: fakeFs({ 'C:\\Program Files\\mpv\\mpv.exe': { uid: OTHER, mode: 0o100777 } }) }).ok, true);
});

test('off Windows on a real disk: a runnable mpv in a private folder passes, the same folder opened to everyone does not', { skip: process.platform === 'win32' && 'POSIX owners and modes' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-mpv-trust-'));
  try {
    const exe = path.join(dir, 'mpv');
    fs.writeFileSync(exe, '#!/bin/sh\necho mpv 0.38.0\n', { mode: 0o755 });
    fs.chmodSync(exe, 0o755);
    fs.chmodSync(dir, 0o700);
    assert.strictEqual(find.untrustedPosix(fs.realpathSync(exe)), null);
    fs.chmodSync(dir, 0o777);
    assert.match(find.untrustedPosix(fs.realpathSync(exe)), /Other users can change the folder/);
    assert.strictEqual(find.checkPath(exe).ok, false);
    fs.chmodSync(dir, 0o700);
    fs.chmodSync(exe, 0o757);
    assert.match(find.untrustedPosix(fs.realpathSync(exe)), /Other users can change that mpv/);
  } finally {
    fs.chmodSync(dir, 0o700);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('parseVersion: only mpv’s own first line counts', () => {
  assert.strictEqual(find.parseVersion(MPV_OUT).version, 'v0.41.0-244-gaf9c81fa1');
  assert.strictEqual(find.parseVersion('mpv 0.35.1 Copyright').version, '0.35.1');
  assert.strictEqual(find.parseVersion('VLC media player 3.0'), null);
  assert.strictEqual(find.parseVersion(''), null);
  assert.strictEqual(find.parseVersion('mpvx v1.0'), null);
});

test('findMpv: the chosen path, then the usual folders, then absolute PATH folders; --version only after the checks; again on every launch', async () => {
  find._clearVersionCache();
  const chosen = 'E:\\Apps\\mpv\\mpv.exe';
  const fsx = fakeFs({ [chosen]: {}, 'C:\\Program Files\\MPV Player\\mpv.exe': {}, 'C:\\Windows\\System32\\calc.exe': {} });
  const { run, runs } = fakeRun({ [chosen]: MPV_OUT, 'C:\\Program Files\\MPV Player\\mpv.exe': MPV_OUT });
  const env = { PATH: '.;relative\\bin;C:\\Windows\\System32' };
  const a = await find.findMpv({ chosen, platform: 'win32', env, fsx, run });
  assert.deepStrictEqual([a.found, a.path, a.source], [true, chosen, 'chosen']);
  assert.deepStrictEqual(runs[0].args, ['--no-config', '--version']);
  assert.strictEqual(runs[0].opts.shell, false);
  // A chosen path that is gone: the usual folders, and the problem said.
  const b = await find.findMpv({ chosen: 'E:\\Gone\\mpv.exe', platform: 'win32', env, fsx, run });
  assert.deepStrictEqual([b.found, b.source], [true, 'default']);
  assert.ok(b.chosenProblem);
  // Never ran anything that failed the checks (calc.exe, relative PATH entries).
  assert.ok(runs.every(r => /mpv\.exe$/i.test(r.file)), runs.map(r => r.file).join(','));
  // A file that changed since the last launch is asked again; one that did not is remembered.
  const before = runs.length;
  await find.findMpv({ chosen, platform: 'win32', env, fsx, run });
  assert.strictEqual(runs.length, before, 'same file: the --version answer is reused, the checks are not');
  const fsx2 = fakeFs({ [chosen]: { mtimeMs: 99 } });
  await find.findMpv({ chosen, platform: 'win32', env, fsx: fsx2, run });
  assert.strictEqual(runs.length, before + 1);
  // A program named mpv.exe that does not answer as mpv is refused.
  find._clearVersionCache();
  const fake = fakeRun({ [chosen]: 'Hello from something else' });
  const c = await find.findMpv({ chosen, platform: 'win32', env: { PATH: '' }, fsx: fakeFs({ [chosen]: {} }), run: fake.run });
  assert.strictEqual(c.found, false);
  assert.match(c.chosenProblem, /did not answer as mpv/);
});

test('findMpv: PATH entries that are relative, "." or network shares are never used', () => {
  const c = find.pathCandidates({ platform: 'win32', env: { PATH: '.;bin;\\\\srv\\share;"C:\\Tools";D:\\mpv\\' } });
  assert.deepStrictEqual(c, ['C:\\Tools\\mpv.exe', 'D:\\mpv\\mpv.exe']);
  assert.deepStrictEqual(find.pathCandidates({ platform: 'linux', env: { PATH: '.:bin:/usr/bin' } }), ['/usr/bin/mpv']);
  assert.deepStrictEqual(find.defaultLocations('win32', {}).slice(0, 3), [
    'C:\\Program Files\\MPV Player\\mpv.exe', 'C:\\Program Files\\mpv\\mpv.exe', 'C:\\Program Files (x86)\\mpv\\mpv.exe',
  ]);
});

/* ── mpv's command line ─────────────────────────────────────────────────── */

test('arguments: the hardening is all there', () => {
  const args = buildArgs({ ipcPath: '\\\\.\\pipe\\vault-stage-abc', title: 'Vault Stage' });
  for (const a of [
    '--no-config', '--idle=yes', '--force-window=yes', '--keep-open=yes', '--border=no', '--window-dragging=yes',
    '--osc=no', '--osd-level=0', '--hwdec=auto-copy-safe', '--prefetch-playlist=yes', '--background-color=#000000',
    '--keepaspect-window=no', '--auto-window-resize=no', '--focus-on=never', '--ontop=no', '--media-controls=no',
    '--terminal=no', '--msg-level=all=no', '--load-scripts=no', '--ytdl=no', '--input-default-bindings=no',
    '--input-builtin-bindings=no', '--access-references=no', '--demuxer-lavf-o=protocol_whitelist=[file]',
    '--stream-lavf-o=protocol_whitelist=[file]', '--force-media-title=Stage', '--save-position-on-quit=no',
    '--input-ipc-server=\\\\.\\pipe\\vault-stage-abc', '--title=Vault Stage', '--cursor-autohide=1000', '--image-display-duration=inf',
  ]) assert.ok(args.includes(a), a);
  assert.ok(!args.some(a => /input-conf|script=|--include|--wid|--ytdl=yes|--load-scripts=yes/.test(a)));
  assert.throws(() => buildArgs({}), /ipcPath/);
});

test('arguments: the window name is shown as typed, never expanded (no ${path})', () => {
  assert.strictEqual(titleArg('Show ${path} $$'), 'Show $${path} $$$$');
  assert.strictEqual(titleArg('a\nb'), 'a b');
  const args = buildArgs({ ipcPath: 'p', title: '${filename}' });
  assert.ok(args.includes('--title=$${filename}'));
  // Every argument is one of the fixed ones or built from a checked value.
  const dyn = buildArgs({ ipcPath: 'p', title: 'T', bounds: { x: -1900.4, y: 20, w: 1280, h: 720 }, cursorSeconds: 3, volume: 0.5, muted: true });
  for (const a of dyn) {
    if (FIXED.includes(a)) continue;
    assert.match(a, /^--(hwdec=auto-copy-safe|input-ipc-server=p|title=T|cursor-autohide=3000|volume=50|mute=yes|geometry=1280x720\+-1900\+20)$/, a);
  }
});

test('arguments: test switches (silent, off every screen) and sizes', () => {
  const quiet = buildArgs({ ipcPath: 'p', quiet: true, forceMute: true, bounds: { x: 10, y: 10, w: 640, h: 360 }, maximized: true });
  assert.ok(quiet.includes('--geometry=640x360+-20000+0'));
  assert.ok(quiet.includes('--ao=null') && quiet.includes('--mute=yes'));
  assert.ok(!quiet.includes('--window-maximized=yes'), 'a quiet window never fills a screen');
  assert.ok(buildArgs({ ipcPath: 'p' }).includes('--geometry=960x540'));
  assert.ok(buildArgs({ ipcPath: 'p', bounds: { x: 0, y: 0, w: 800, h: 600 }, maximized: true }).includes('--window-maximized=yes'));
  assert.strictEqual(geometryArg({ w: 'x', h: 3 }), null);
  assert.strictEqual(geometryArg({ w: 1920, h: 1080 }), '1920x1080');
  assert.strictEqual(buildArgs({ ipcPath: 'p', cursorSeconds: 999 }).find(a => a.startsWith('--cursor-autohide=')), '--cursor-autohide=60000');
});

test('arguments: hardware decoding copies frames back (no green edge from padded d3d11va frames); off is --hwdec=no; old mpv gets auto-copy', () => {
  const hw = (o) => buildArgs({ ipcPath: 'p', ...o }).filter(a => a.startsWith('--hwdec='));
  assert.deepStrictEqual(hw({}), ['--hwdec=auto-copy-safe'], 'on by default, one --hwdec only');
  assert.deepStrictEqual(hw({ hwdec: true, mpvVersion: '0.41.0' }), ['--hwdec=auto-copy-safe']);
  assert.deepStrictEqual(hw({ hwdec: false, mpvVersion: '0.41.0' }), ['--hwdec=no']);
  assert.ok(!buildArgs({ ipcPath: 'p' }).some(a => /^--hwdec=(auto|auto-safe|d3d11va|dxva2)$/.test(a)), 'never a direct (zero-copy) mode');
  assert.strictEqual(hwdecArg(true, 'v0.29.1'), '--hwdec=auto-copy', 'before auto-copy-safe existed');
  assert.strictEqual(hwdecArg(true, '0.30.0'), '--hwdec=auto-copy-safe');
  assert.strictEqual(hwdecArg(true, 'UNKNOWN'), '--hwdec=auto-copy-safe', 'a version Vault cannot read is taken as recent');
  assert.strictEqual(hwdecArg(true, null), '--hwdec=auto-copy-safe');
  assert.strictEqual(hwdecArg(false, '0.29.0'), '--hwdec=no');
  // The setting: on by default, a boolean, kept with the other Stage settings.
  const S = require('../lib/stage/settings');
  assert.strictEqual(S.DEFAULTS.hwDecoding, true);
  assert.strictEqual(S.normalize({ hwDecoding: false }).hwDecoding, false);
  assert.strictEqual(S.normalize({ hwDecoding: 'no' }, { hwDecoding: false }).hwDecoding, false, 'a bad value keeps what was there');
  assert.strictEqual(S.validatePatch({ hwDecoding: 'off' }).ok, false);
  assert.strictEqual(S.validatePatch({ hwDecoding: false }).settings.hwDecoding, false);
  // The route passes it to mpv when Stage opens.
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'server', 'stage-routes.js'), 'utf8'), /hwdec: s.hwDecoding !== false, mpvVersion: found.version/);
});

/* ── The pipe and the process ───────────────────────────────────────────── */

test('the IPC pipe name is random and unguessable; on Linux a socket in a private folder', () => {
  const a = makeIpcPath('win32').path;
  const b = makeIpcPath('win32').path;
  assert.match(a, /^\\\\\.\\pipe\\vault-stage-[0-9a-f]{32}$/);
  assert.notStrictEqual(a, b);
  if (process.platform !== 'win32') {
    const s = makeIpcPath('linux');
    assert.strictEqual((fs.statSync(path.dirname(s.path)).mode & 0o077), 0, 'only the user can reach the socket folder');
    s.cleanup();
  }
});

test('loadfile: the index form from mpv 0.38 on, the old form before', () => {
  assert.strictEqual(loadfileTakesIndex('v0.41.0-244-gaf9c81fa1'), true);
  assert.strictEqual(loadfileTakesIndex('0.38.0'), true);
  assert.strictEqual(loadfileTakesIndex('v0.37.0'), false);
  assert.strictEqual(loadfileTakesIndex('af9c81fa1'), true);
});

test('mpv is spawned without a shell and never detached (Windows ends it with Vault through Node’s kill-on-close job)', PIPE_TEST, async (t) => {
  holdLoop(t);
  const seen = [];
  const child = new EventEmitter();
  child.exitCode = null;
  child.signalCode = null;
  child.pid = 4242;
  child.kill = () => { child.exitCode = 1; child.emit('exit', 1); };
  const host = createMpvHost({
    platform: 'win32',
    spawnFn: (file, args, opts) => { seen.push({ file, args, opts }); setImmediate(() => child.kill()); return child; },
    makeIpc: () => ({ path: '\\\\.\\pipe\\vault-stage-none', cleanup: () => {} }),
    ipcOptions: { connectTimeoutMs: 100 },
  });
  const r = await host.start('C:\\mpv\\mpv.exe', (p) => ['--input-ipc-server=' + p]);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(seen[0].opts.shell, false);
  assert.strictEqual(seen[0].opts.detached, false);
  assert.strictEqual(seen[0].opts.stdio, 'ignore');
});

/**
 * A fake mpv on a real pipe (or socket): answers commands, can send events, can hang.
 * It is closed in the test's after hook too, so a failed assertion never leaves it open.
 */
function fakeMpvServer(t, pipePath, { onCommand } = {}) {
  const socks = new Set();
  const server = net.createServer((sock) => {
    socks.add(sock);
    sock.on('close', () => socks.delete(sock));
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        const msg = JSON.parse(line);
        const ans = onCommand ? onCommand(msg.command) : { error: 'success', data: null };
        if (ans === 'hang') continue;
        sock.write(`${JSON.stringify({ request_id: msg.request_id, ...ans })}\n`);
      }
    });
  });
  let closing = null;
  const close = () => closing || (closing = new Promise((r) => { for (const s of socks) s.destroy(); server.close(() => r()); }));
  t.after(close);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(pipePath, () => resolve({
      server,
      emit: (ev) => { for (const s of socks) s.write(`${JSON.stringify(ev)}\n`); },
      dropAll: () => { for (const s of socks) s.destroy(); },
      close,
    }));
  });
}

const testPipe = () => (process.platform === 'win32'
  ? `\\\\.\\pipe\\vault-stage-test-${process.pid}-${Math.random().toString(16).slice(2)}`
  : path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vst-')), 's.sock'));

test('IPC: requests get their own answers, errors are errors, events come as events', PIPE_TEST, async (t) => {
  holdLoop(t);
  const p = testPipe();
  const srv = await fakeMpvServer(t, p, {
    onCommand: (cmd) => (cmd[0] === 'get_property' && cmd[1] === 'volume' ? { error: 'success', data: 80 }
      : cmd[0] === 'bad' ? { error: 'invalid parameter' } : { error: 'success', data: null }),
  });
  const ipc = new MpvIpc(p, { connectTimeoutMs: 2000 });
  t.after(() => ipc.close());
  await ipc.connect();
  const [v, n] = await Promise.all([ipc.get('volume'), ipc.command(['set_property', 'pause', true])]);
  assert.strictEqual(v, 80);
  assert.strictEqual(n, null);
  await assert.rejects(ipc.command(['bad']), (e) => e instanceof MpvError && /invalid parameter/.test(e.message));
  const got = new Promise((resolve) => ipc.once('event', resolve));
  const prop = new Promise((resolve) => ipc.once('property', (name, data) => resolve([name, data])));
  srv.emit({ event: 'property-change', id: 1, name: 'time-pos', data: 3.5 });
  assert.strictEqual((await got).event, 'property-change');
  assert.deepStrictEqual(await prop, ['time-pos', 3.5]);
  ipc.close();
  await srv.close();
});

test('IPC: a request mpv never answers times out; the pipe not there yet is waited for', PIPE_TEST, async (t) => {
  holdLoop(t);
  const p = testPipe();
  const ipc = new MpvIpc(p, { connectTimeoutMs: 10000, requestTimeoutMs: 150 });
  t.after(() => ipc.close());
  // Nothing awaits the connect until the fake is listening. Should it fail
  // in that gap (a slow, busy machine), it fails this test, not the process
  // with an unhandled rejection.
  const connecting = ipc.connect();
  connecting.catch(() => {});
  await new Promise(r => setTimeout(r, 200));      // mpv opens its pipe a moment later
  const srv = await fakeMpvServer(t, p, { onCommand: () => 'hang' });
  await connecting;
  await assert.rejects(ipc.command(['get_property', 'pause']), (e) => e instanceof MpvTimeout);
  assert.strictEqual(ipc.pending.size, 0);
  ipc.close();
  await srv.close();
  await assert.rejects(new MpvIpc(testPipe(), { connectTimeoutMs: 100 }).connect(), (e) => e instanceof MpvDisconnected);
});

test('IPC: a dropped connection fails what was waiting, reconnects while mpv lives, and watches its properties again', PIPE_TEST, async (t) => {
  holdLoop(t);
  const p = testPipe();
  const commands = [];
  const srv = await fakeMpvServer(t, p, { onCommand: (cmd) => { commands.push(cmd); return cmd[0] === 'get_property' ? 'hang' : { error: 'success', data: null }; } });
  const ipc = new MpvIpc(p, { connectTimeoutMs: 2000, requestTimeoutMs: 5000, shouldReconnect: () => true });
  t.after(() => ipc.close());
  await ipc.connect();
  await ipc.observe('time-pos');
  const waiting = ipc.command(['get_property', 'pause']);
  const back = new Promise((resolve) => ipc.once('reconnect', resolve));
  srv.dropAll();
  await assert.rejects(waiting, (e) => e instanceof MpvDisconnected);
  await back;
  await new Promise(r => setTimeout(r, 50));
  assert.strictEqual(commands.filter(c => c[0] === 'observe_property' && c[2] === 'time-pos').length, 2);
  ipc.close();
  await srv.close();
});

test('IPC: no reconnect once mpv is gone; close() ends it for good', PIPE_TEST, async (t) => {
  holdLoop(t);
  const p = testPipe();
  const srv = await fakeMpvServer(t, p);
  const ipc = new MpvIpc(p, { connectTimeoutMs: 2000, shouldReconnect: () => false });
  t.after(() => ipc.close());
  await ipc.connect();
  await ipc.command(['get_property', 'pause']);   // the fake has the connection now
  const closed = new Promise((resolve) => ipc.once('close', resolve));
  srv.dropAll();
  await closed;
  assert.strictEqual(ipc.connected, false);
  await assert.rejects(ipc.command(['get_property', 'pause']), (e) => e instanceof MpvDisconnected);
  ipc.close();
  await srv.close();
});

/*
 * A line too long to read (a file's own text, such as a track title of
 * megabytes) is skipped up to its newline: the connection and every other
 * request survive, and nothing of the line is kept beyond its last few
 * hundred characters. A fake socket, fed by hand, so every chunk boundary is
 * the test's choice.
 */
const { MAX_LINE } = require('../lib/stage/mpv-ipc');

async function fedIpc(t, opts = {}) {
  const sock = new EventEmitter();
  sock.written = [];
  sock.destroyed = false;
  sock.setEncoding = () => {};
  sock.write = (line) => { sock.written.push(JSON.parse(line)); return true; };
  sock.destroy = () => { if (sock.destroyed) return; sock.destroyed = true; process.nextTick(() => sock.emit('close')); };
  const ipc = new MpvIpc('fake', { connectTimeoutMs: 1000, ...opts, connect: () => { process.nextTick(() => sock.emit('connect')); return sock; } });
  t.after(() => ipc.close());
  // A real pipe keeps the process alive while a request waits; this fake one
  // holds nothing, and the request timers are unref'd, so without this the
  // test process can end before a timeout fires (it does on Linux).
  const keepAlive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(keepAlive));
  await ipc.connect();
  // The most ever held for a line, checked after every chunk.
  let most = 0;
  const feed = (s) => { sock.emit('data', s); most = Math.max(most, ipc.buf.length + (ipc.skipTail || '').length); };
  const idOf = (n) => sock.written[n].request_id;
  return { ipc, sock, feed, idOf, most: () => most };
}

const answer = (id, data) => `${JSON.stringify({ data, request_id: id, error: 'success' })}\n`;
const tick = () => new Promise((r) => setImmediate(r));
const settled = (p) => p.then((v) => ({ ok: v }), (e) => ({ err: e }));

test('IPC: normal lines, a line split over chunks and several lines in one chunk all arrive', async (t) => {
  const { ipc, sock, feed, idOf } = await fedIpc(t);
  const a = ipc.get('a'); const b = ipc.get('b'); const c = ipc.get('c');
  const events = [];
  ipc.on('event', (e) => events.push(e.event));
  const two = answer(idOf(1), 'B') + answer(idOf(2), 'C') + '{"event":"idle"}\n';
  const one = answer(idOf(0), 'A');
  feed(one.slice(0, 5)); feed(one.slice(5, 17)); feed(one.slice(17));
  feed(two);
  assert.deepStrictEqual(await Promise.all([a, b, c]), ['A', 'B', 'C']);
  assert.deepStrictEqual(events, ['idle']);
  assert.strictEqual(sock.destroyed, false);
});

test('IPC: an answer too long to read, in many chunks between two normal answers, is skipped; both others arrive and the pipe stays', async (t) => {
  const { ipc, sock, feed, idOf, most } = await fedIpc(t, { requestTimeoutMs: 5000 });
  const first = ipc.get('track-list/0/title');
  const big = settled(ipc.get('track-list/1/title'));
  const third = ipc.get('track-list/2/title');
  feed(answer(idOf(0), 'English'));
  // 3 MiB of escaped text: every quote in the title arrives as \"
  const huge = answer(idOf(1), '"x'.repeat(1024 * 1024));
  assert.ok(huge.length > 2 * MAX_LINE);
  const CHUNK = 64 * 1024;
  const t0 = Date.now();
  for (let i = 0; i < huge.length; i += CHUNK) feed(huge.slice(i, i + CHUNK));
  feed(answer(idOf(2), 'French'));
  assert.strictEqual(await first, 'English');
  assert.strictEqual(await third, 'French');
  const r = await big;
  assert.ok(r.err instanceof MpvError && r.err.code === 'MPV_TOO_LONG', 'the long answer fails at once, not by timeout');
  assert.ok(Date.now() - t0 < 4000);
  assert.strictEqual(sock.destroyed, false);
  assert.strictEqual(ipc.connected, true);
  assert.strictEqual(ipc.pending.size, 0);
  assert.ok(most() <= MAX_LINE + CHUNK, `held ${most()}`);
  assert.strictEqual(ipc.buf, '');
  const after = ipc.get('track-list/3/title');
  feed(answer(idOf(3), 'German'));
  assert.strictEqual(await after, 'German');
});

test('IPC: a line too long to read followed by a normal line in the same chunk', async (t) => {
  const { ipc, sock, feed, idOf } = await fedIpc(t);
  const big = settled(ipc.get('track-list/0/title'));
  const next = ipc.get('pause');
  feed(answer(idOf(0), 'y'.repeat(MAX_LINE + 10)) + answer(idOf(1), true));
  assert.strictEqual(await next, true);
  assert.strictEqual((await big).err.code, 'MPV_TOO_LONG');
  assert.strictEqual(sock.destroyed, false);
  // And the line after it is cut across the chunk boundary.
  const later = ipc.get('volume');
  const tail = answer(idOf(2), 50);
  feed('z'.repeat(MAX_LINE + 1) + '\n' + tail.slice(0, 9));
  feed(tail.slice(9));
  assert.strictEqual(await later, 50);
});

test('IPC: an event too long to read is skipped, fails no request, and the events after it come through', async (t) => {
  const { ipc, sock, feed, idOf } = await fedIpc(t, { requestTimeoutMs: 300 });
  const waiting = settled(ipc.get('pause'));
  const events = [];
  ipc.on('event', (e) => events.push(e.event));
  // The file's own text ends as if it were an answer to the waiting request.
  // Inside the string every quote comes escaped, so it cannot pass for one.
  const forged = `","request_id":${idOf(0)},"error":"success"}`;
  const ev = `${JSON.stringify({ event: 'client-message', args: ['a'.repeat(MAX_LINE) + forged] })}\n`;
  for (let i = 0; i < ev.length; i += 100000) feed(ev.slice(i, i + 100000));
  feed('{"event":"idle"}\n');
  await tick();
  assert.deepStrictEqual(events, ['idle']);
  assert.strictEqual(ipc.pending.size, 1, 'the forged ending did not settle the waiting request');
  feed(answer(idOf(0), false));
  assert.deepStrictEqual(await waiting, { ok: false });
  assert.strictEqual(sock.destroyed, false);
});

test('IPC: an answer too long whose request cannot be told from its end runs into its timeout', async (t) => {
  const { ipc, sock, feed, idOf } = await fedIpc(t, { requestTimeoutMs: 150 });
  const big = settled(ipc.get('x'));
  feed(`{"request_id":${idOf(0)},"error":"success","data":"${'q'.repeat(MAX_LINE)}"}\n`);
  const r = await big;
  assert.ok(r.err instanceof MpvTimeout);
  assert.strictEqual(sock.destroyed, false);
  const later = ipc.get('y');
  feed(answer(idOf(1), 2));
  assert.strictEqual(await later, 2);
});

test('IPC: a line that never ends is skipped for as long as it goes on, holding nothing; timeouts still fire; the next line after it is read', async (t) => {
  const { ipc, sock, feed, idOf, most } = await fedIpc(t, { requestTimeoutMs: 100 });
  const waiting = settled(ipc.get('pause'));
  const CHUNK = 256 * 1024;
  const block = 'w'.repeat(CHUNK);
  for (let i = 0; i < 80; i++) feed(block);       // 20 MiB, no newline
  assert.ok(ipc.skipping);
  assert.ok(most() <= MAX_LINE + CHUNK, `held ${most()}`);
  assert.ok(ipc.skipTail.length <= 256);
  assert.ok((await waiting).err instanceof MpvTimeout);
  for (let i = 0; i < 8; i++) feed(block);
  assert.ok(ipc.skipTail.length <= 256);
  assert.strictEqual(sock.destroyed, false);
  const after = ipc.get('volume');
  feed(`www\n${answer(idOf(1), 70)}`);
  assert.strictEqual(await after, 70);
  assert.strictEqual(ipc.skipping, false);
});

/* ── What is drawn over the picture ─────────────────────────────────────── */

test('overlay: the name is inert text (no override blocks, no line breaks), lower left, faded in steps', () => {
  assert.strictEqual(Overlay.assEscape('a{\\b1}b\nc\\Nd'), 'a\\{\\\u2060b1\\}b c\\\u2060Nd');
  const ev = Overlay.nameEvent('My {\\pos(0,0)} clip', 1);
  assert.match(ev, /^\{\\an1\\pos\(41,688\)/);
  assert.ok(ev.endsWith('My \\{\\\u2060pos(0,0)\\} clip'));
  assert.strictEqual(Overlay.nameEvent('   ', 1), '');
  assert.strictEqual(Overlay.alpha(0, 1), '&H00&');
  assert.strictEqual(Overlay.alpha(0, 0), '&HFF&');
  assert.deepStrictEqual(Overlay.fadeSteps('out', 4), [0.75, 0.5, 0.25, 0]);
  assert.strictEqual(Array.from(Overlay.truncate('x'.repeat(200))).length, 80);
  assert.deepStrictEqual(Overlay.overlayCommand(1, ''), { name: 'osd-overlay', id: 1, format: 'none', data: '' });
  assert.strictEqual(Overlay.overlayCommand(2, Overlay.blackEvent(), 10).res_x, 0);
});

test('window watcher: its lines parse strictly; nothing runs off Windows or for a bad handle', () => {
  assert.deepStrictEqual(parseLine('bounds -2700 200 640 360 0 0 -2880 -165 2880 2488'), {
    type: 'bounds', win: { x: -2700, y: 200, w: 640, h: 360 }, max: false, min: false, work: { x: -2880, y: -165, w: 2880, h: 2488 },
  });
  assert.strictEqual(parseLine('bounds 1 2 3'), null);
  assert.strictEqual(parseLine('bounds a b c d 0 0 1 1 1 1'), null);
  assert.deepStrictEqual(parseLine('styles 140E0000 00000100'), { type: 'styles', style: 0x140E0000, ex: 0x100 });
  assert.strictEqual(parseLine('hello'), null);
  assert.strictEqual(watchWindow({ hwnd: 5, mpvPid: 5, platform: 'linux' }), null);
  let spawned = 0;
  assert.strictEqual(watchWindow({ hwnd: -1, mpvPid: 5, platform: 'win32', spawnFn: () => { spawned++; } }), null);
  assert.strictEqual(watchWindow({ hwnd: 1.5, mpvPid: 5, platform: 'win32', spawnFn: () => { spawned++; } }), null);
  assert.strictEqual(spawned, 0);
});

/* ── The engine, with a fake mpv ────────────────────────────────────────── */

/** Timers and a clock the test moves by hand. */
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

/** A fake mpv host: a playlist of entries, commands recorded, events sent by the test. */
function fakeMpv() {
  let entry = 0;
  const m = {
    log: [], playlist: [], props: {}, aliveFlag: true,
    alive: () => m.aliveFlag,
    async set(name, value) { m.log.push(['set', name, value]); m.props[name] = value; return null; },
    async get(name) { return m.props[name]; },
    async command(cmd) {
      m.log.push(Array.isArray(cmd) ? cmd : ['named', cmd.name, cmd.id, cmd.data ? 'data' : 'none']);
      if (Array.isArray(cmd) && cmd[0] === 'get_property' && cmd[1] === 'playlist') return m.playlist.map(e => ({ id: e.id, filename: e.file }));
      if (Array.isArray(cmd) && cmd[0] === 'playlist-remove') m.playlist.splice(cmd[1], 1);
      if (Array.isArray(cmd) && cmd[0] === 'stop') m.playlist = [];
      return null;
    },
    async loadfile(file, mode, opts) {
      entry += 1;
      if (mode === 'replace') m.playlist = [];
      m.playlist.push({ id: entry, file, opts });
      m.log.push(['loadfile', file, mode, opts]);
      return { playlist_entry_id: entry };
    },
    entryOf: (file) => (m.playlist.find(e => e.file === file) || {}).id,
  };
  return m;
}

const PATHS = { 1: 'D:\\m\\one.mp4', 2: 'D:\\m\\two.mp4', 3: 'D:\\m\\three.mp4', 4: 'D:\\m\\pic.jpg', 5: 'D:\\m\\anim.gif' };
const it = (key, id, extra = {}) => ({ key, id, media_type: 'video', filename: `${key}.mp4`, duration: 30, startAt: 0, via: 'list', index: id, ...extra });

function engineFor({ locked = () => false, settings = {} } = {}) {
  const mpv = fakeMpv();
  const clock = fakeClock();
  const reports = [];
  const rec = { views: [], positions: [], heat: [], touches: 0 };
  const engine = createEngine({
    mpv, report: (r) => reports.push(r), now: clock.now, timers: clock.timers,
    settings: () => ({ showName: true, nameSeconds: 3, imageSeconds: 8, windowName: 'Vault Stage', ...settings }),
    readFile: async () => Buffer.alloc(0),
    lib: {
      pathFor: (id) => (PATHS[id] ? { ok: true, path: PATHS[id] } : { ok: false, reason: 'it is not in the library' }),
      recordView: (id, s) => rec.views.push([id, s]),
      savePosition: (id, p) => rec.positions.push([id, p]),
      mergeHeatmap: (id, b) => rec.heat.push([id, b]),
      touch: () => { rec.touches++; },
      isLocked: locked,
    },
  });
  engine.started({ volume: 1 });
  const settle = () => new Promise(r => setImmediate(r));
  const ev = async (e) => { engine.onEvent(e); await settle(); };
  const prop = (name, data) => ev({ event: 'property-change', name, data });
  return { mpv, clock, reports, rec, engine, settle, ev, prop };
}

test('engine: a file goes to mpv as its library path with the next one appended; mpv moving on tells Control (started, auto)', async () => {
  const e = engineFor();
  e.engine.command({ type: 'load', item: it('a', 1), upcoming: [it('b', 2), it('c', 3)], repeat: 'off', paused: false });
  await e.settle(); await e.settle();
  const loads = e.mpv.log.filter(l => l[0] === 'loadfile');
  assert.deepStrictEqual(loads.map(l => [l[1], l[2]]), [[PATHS[1], 'replace'], [PATHS[2], 'append']], 'current + next only');
  await e.ev({ event: 'start-file', playlist_entry_id: 1 });
  await e.ev({ event: 'file-loaded' });
  assert.deepStrictEqual(e.reports.find(r => r.type === 'started'), { type: 'started', key: 'a', auto: false });
  // The file ends; mpv starts the appended one by itself.
  await e.ev({ event: 'end-file', reason: 'eof', playlist_entry_id: 1 });
  await e.ev({ event: 'start-file', playlist_entry_id: 2 });
  await e.ev({ event: 'file-loaded' });
  assert.deepStrictEqual(e.reports.filter(r => r.type === 'started').pop(), { type: 'started', key: 'b', auto: true });
  // ...and the one after is lined up at once (Control may be asleep in a background tab).
  assert.deepStrictEqual(e.mpv.log.filter(l => l[0] === 'loadfile').pop().slice(1, 3), [PATHS[3], 'append']);
  assert.deepStrictEqual(e.engine._state().upcoming, ['c']);
});

test('engine: Control’s new upcoming list keeps a lined-up file that is the same, replaces one that is not', async () => {
  const e = engineFor();
  e.engine.command({ type: 'load', item: it('a', 1), upcoming: [it('b', 2)], repeat: 'off' });
  await e.settle(); await e.settle();
  e.engine.command({ type: 'upcoming', upcoming: [it('b2', 2), it('c', 3)], repeat: 'off' });
  await e.settle();
  assert.strictEqual(e.engine._state().next.key, 'b2', 'the same file, Control’s newest key');
  assert.strictEqual(e.mpv.log.filter(l => l[0] === 'loadfile').length, 2, 'nothing reloaded');
  e.engine.command({ type: 'upcoming', upcoming: [it('c', 3)], repeat: 'off' });
  await e.settle(); await e.settle(); await e.settle();
  assert.ok(e.mpv.log.some(l => l[0] === 'playlist-remove'));
  assert.strictEqual(e.engine._state().next.key, 'c');
  // Repeat one: nothing lined up, the file loops.
  e.engine.command({ type: 'upcoming', upcoming: [], repeat: 'one' });
  await e.settle(); await e.settle();
  assert.strictEqual(e.engine._state().next, null);
  assert.ok(e.mpv.log.some(l => l[0] === 'set' && l[1] === 'loop-file' && l[2] === 'inf'));
});

test('engine: a file that cannot be read or played is skipped and reported; the end of the list waits for Control, then black', async () => {
  const e = engineFor();
  e.engine.command({ type: 'load', item: it('a', 1), upcoming: [it('gone', 99), it('b', 2)], repeat: 'off' });
  await e.settle(); await e.settle();
  assert.deepStrictEqual(e.reports.find(r => r.type === 'skipped'), { type: 'skipped', key: 'gone', reason: 'it is not in the library' });
  assert.strictEqual(e.engine._state().next.key, 'b');
  await e.ev({ event: 'start-file', playlist_entry_id: 1 });
  await e.ev({ event: 'file-loaded' });
  // b fails as it starts: skipped, and with nothing after it the end comes.
  await e.ev({ event: 'end-file', reason: 'eof', playlist_entry_id: 1 });
  await e.ev({ event: 'start-file', playlist_entry_id: 2 });
  await e.ev({ event: 'end-file', reason: 'error', playlist_entry_id: 2 });
  assert.ok(e.reports.some(r => r.type === 'skipped' && r.key === 'b'));
  assert.ok(!e.reports.some(r => r.type === 'finished'), 'not yet: Control may line something up');
  await e.clock.tick(WAIT_UPCOMING_MS + 10);
  assert.ok(e.reports.some(r => r.type === 'finished'));
  assert.ok(e.mpv.log.some(l => l[0] === 'stop'), 'black: mpv idles on its black background');
});

test('engine: the last frame stays at the end (keep-open) and the next file from Control follows without black', async () => {
  const e = engineFor();
  e.engine.command({ type: 'load', item: it('a', 1), upcoming: [], repeat: 'off' });
  await e.settle(); await e.settle();
  await e.ev({ event: 'start-file', playlist_entry_id: 1 });
  await e.ev({ event: 'file-loaded' });
  await e.prop('eof-reached', true);
  assert.strictEqual(e.engine._state().waiting, true);
  e.engine.command({ type: 'upcoming', upcoming: [it('b', 2)], repeat: 'off' });
  await e.settle(); await e.settle();
  assert.deepStrictEqual(e.mpv.log.filter(l => l[0] === 'loadfile').pop().slice(1, 3), [PATHS[2], 'replace']);
  assert.ok(!e.mpv.log.some(l => l[0] === 'stop'));
  await e.clock.tick(WAIT_UPCOMING_MS + 10);
  assert.ok(!e.reports.some(r => r.type === 'finished'));
});

test('engine: pictures are timed here (a paused picture waits); GIFs at least one loop', async () => {
  const e = engineFor({ settings: { imageSeconds: 8 } });
  e.engine.command({ type: 'load', item: it('p', 4, { media_type: 'image' }), upcoming: [it('b', 2)], repeat: 'off' });
  await e.settle(); await e.settle();
  await e.ev({ event: 'start-file', playlist_entry_id: 1 });
  await e.ev({ event: 'file-loaded' });
  await e.clock.tick(3000);
  e.engine.command({ type: 'pause' });
  await e.clock.tick(20000);
  assert.ok(!e.mpv.log.some(l => l[0] === 'playlist-next'), 'paused: still on the picture');
  e.engine.command({ type: 'play' });
  await e.clock.tick(4900);
  assert.ok(!e.mpv.log.some(l => l[0] === 'playlist-next'));
  await e.clock.tick(200);
  assert.ok(e.mpv.log.some(l => l[0] === 'playlist-next'), '8 s of showing, then the next file');
  assert.ok(e.rec.views.some(v => v[0] === 4), 'a picture counts as seen after a short look');
});

test('engine: Hold is black, silent and paused, and comes back as it was', async () => {
  const e = engineFor();
  e.engine.command({ type: 'load', item: it('a', 1), upcoming: [], repeat: 'off' });
  await e.settle(); await e.settle();
  await e.ev({ event: 'start-file', playlist_entry_id: 1 });
  await e.ev({ event: 'file-loaded' });
  await e.prop('pause', false);
  e.engine.command({ type: 'hold', on: true });
  await e.settle();
  const st = e.engine._state();
  assert.strictEqual(st.blackOn, true);
  assert.ok(e.mpv.log.some(l => l[0] === 'set' && l[1] === 'pause' && l[2] === true));
  assert.ok(e.mpv.log.some(l => l[0] === 'set' && l[1] === 'mute' && l[2] === true));
  assert.ok(e.mpv.log.some(l => l[0] === 'named' && l[1] === 'osd-overlay' && l[2] === Overlay.BLACK_ID && l[3] === 'data'));
  e.engine.command({ type: 'hold', on: false });
  await e.settle();
  assert.strictEqual(e.engine._state().blackOn, false);
  assert.deepStrictEqual(e.mpv.log.filter(l => l[0] === 'set' && l[1] === 'pause').pop(), ['set', 'pause', false]);
});

test('engine: a lock stops playback at once (black, unloaded, nothing read or written); the unlock brings the file back paused under Hold', async () => {
  let locked = false;
  const e = engineFor({ locked: () => locked });
  e.engine.command({ type: 'load', item: it('a', 1), upcoming: [it('b', 2)], repeat: 'off' });
  await e.settle(); await e.settle();
  await e.ev({ event: 'start-file', playlist_entry_id: 1 });
  await e.ev({ event: 'file-loaded' });
  locked = true;
  e.engine.lock();
  await e.settle();
  const last = e.mpv.log.slice(-4).map(l => l[0] === 'named' ? `overlay:${l[2]}:${l[3]}` : l[0] === 'set' ? `set:${l[1]}` : l[0]);
  assert.ok(e.mpv.log.some(l => l[0] === 'stop'), 'unloaded');
  assert.ok(e.mpv.log.some(l => l[0] === 'named' && l[2] === Overlay.BLACK_ID && l[3] === 'data'), 'black sheet first');
  assert.ok(last.length);
  const before = e.mpv.log.length;
  const reportsBefore = e.reports.length;
  // Nothing while locked: no file loaded, no report, no record.
  e.engine.command({ type: 'load', item: it('b', 2), upcoming: [] });
  await e.prop('time-pos', 20);
  await e.ev({ event: 'start-file', playlist_entry_id: 2 });
  e.engine.sendStatus(true);
  assert.ok(!e.mpv.log.slice(before).some(l => l[0] === 'loadfile'));
  assert.strictEqual(e.reports.length, reportsBefore);
  assert.strictEqual(e.rec.positions.length, 0);
  locked = false;
  e.engine.unlock({ current: it('a', 1), status: { key: 'a', t: 12.5 }, upcoming: [it('b', 2)], resume: true, hold: true });
  await e.settle(); await e.settle();
  const reload = e.mpv.log.filter(l => l[0] === 'loadfile').find(l => l[2] === 'replace' && e.mpv.log.indexOf(l) > before);
  assert.ok(reload, 'the file comes back');
  assert.strictEqual(reload[3].start, '12.50');
  assert.deepStrictEqual(e.mpv.log.filter(l => l[0] === 'set' && l[1] === 'pause').pop(), ['set', 'pause', true]);
  assert.strictEqual(e.engine._state().hold, true);
  assert.strictEqual(e.engine._state().holdWasPlaying, true, 'Hold off plays it again');
});

test('engine: resume spots, views and the heatmap from mpv’s time-pos, with the player’s rules', async () => {
  const e = engineFor();
  e.engine.command({ type: 'load', item: it('a', 1), upcoming: [], repeat: 'off' });
  await e.settle(); await e.settle();
  await e.ev({ event: 'start-file', playlist_entry_id: 1 });
  await e.ev({ event: 'file-loaded' });
  await e.prop('duration', 20);
  await e.prop('pause', false);
  for (let t = 0; t <= 16; t += 0.5) await e.prop('time-pos', t);
  // 75 % of 20 s watched: one view, with the seconds watched.
  assert.strictEqual(e.rec.views.length, 1);
  assert.strictEqual(e.rec.views[0][0], 1);
  assert.ok(e.rec.views[0][1] >= 15);
  assert.ok(e.rec.positions.some(p => p[0] === 1 && p[1] === 5), 'the spot every 5 s');
  // A jump is not watching.
  await e.prop('time-pos', 2);
  await e.prop('time-pos', 2.5);
  e.engine.command({ type: 'pause' });
  await e.settle();
  assert.deepStrictEqual(e.rec.positions.pop(), [1, 2.5], 'pausing saves the spot');
  assert.ok(e.rec.heat.length >= 1 && Object.keys(e.rec.heat[0][1]).length > 10);
  // Played to the end: the spot goes back to the start.
  await e.prop('time-pos', 19.9);
  e.engine.command({ type: 'play' });
  await e.ev({ event: 'end-file', reason: 'eof', playlist_entry_id: 1 });
  assert.deepStrictEqual(e.rec.positions.pop(), [1, 0]);
});

test('engine: privacy mode drops every name it holds and the name on screen; a playing Stage keeps the auto-lock away', async () => {
  const e = engineFor();
  e.engine.command({ type: 'load', item: it('a', 1, { filename: 'secret.mp4' }), upcoming: [it('b', 2, { filename: 'other.mp4' })], repeat: 'off' });
  await e.settle(); await e.settle();
  await e.ev({ event: 'start-file', playlist_entry_id: 1 });
  await e.ev({ event: 'file-loaded' });
  await e.clock.tick(200);
  assert.ok(e.mpv.log.some(l => l[0] === 'named' && l[2] === Overlay.NAME_ID && l[3] === 'data'), 'the name is drawn');
  e.engine.command({ type: 'privacy', hideNames: true });
  await e.settle();
  assert.deepStrictEqual(e.mpv.log.filter(l => l[0] === 'named' && l[2] === Overlay.NAME_ID).pop(), ['named', 'osd-overlay', Overlay.NAME_ID, 'none']);
  await e.prop('pause', false);
  e.engine.sendStatus(true);
  assert.strictEqual(e.rec.touches, 1);
  e.engine.command({ type: 'hold', on: true });
  e.engine.sendStatus(true);
  assert.strictEqual(e.rec.touches, 1, 'on Hold the auto-lock clock runs');
});

test('engine: a file mpv never starts is skipped after a while', async () => {
  const e = engineFor();
  e.engine.command({ type: 'load', item: it('a', 1), upcoming: [it('b', 2)], repeat: 'off' });
  await e.settle(); await e.settle();
  await e.clock.tick(LOAD_TIMEOUT_MS + 10);
  assert.ok(e.reports.some(r => r.type === 'skipped' && r.key === 'a'));
});

/* ── Verifier follow-ups ────────────────────────────────────────────────── */

test('race: Up next changes just as a file ends and mpv starts the lined-up one: hub, engine and remote agree on what plays', async () => {
  const { createHub } = require('../lib/stage/hub');
  const e = engineFor();
  const sentToControl = [];
  let hubReplies = [];
  const hub = createHub({
    heartbeatMs: 0,
    settings: { get: () => ({}), sizes: ['free'] },
    stage: { alive: () => true, command: (c) => e.engine.command(c), position: () => e.engine.position(), close() {}, lock() {}, unlock() {} },
  });
  // The engine's reports go to this hub (as stage-routes.js wires them).
  e.reports.push = (r) => { hubReplies.push(hub.report(r)); return 0; };
  const { req, res } = (() => {
    const rq = new EventEmitter(); const rs = new EventEmitter();
    rs.writeHead = () => {}; rs.write = (s) => { const m = /^event: (\w+)\ndata: (.*)$/m.exec(s); if (m) sentToControl.push([m[1], JSON.parse(m[2])]); return true; }; rs.end = () => {};
    return { req: rq, res: rs };
  })();
  hub.opened('mpv');
  hub.attach('control', req, res);
  hub.command({ type: 'load', item: it('A', 1, { startAt: 28.8 }), upcoming: [it('B', 2)], repeat: 'off' });
  await e.settle(); await e.settle();
  await e.ev({ event: 'start-file', playlist_entry_id: 1 });
  await e.ev({ event: 'file-loaded' });
  assert.strictEqual(e.engine._state().next.key, 'B');
  // A ends and mpv starts B at once. Control, which has not heard yet, sends
  // a new list for A (the user removed B from Up next): processed by the hub
  // after mpv started B but before the engine said so would have frozen the
  // remote on A. Now the engine says so at start-file...
  await e.ev({ event: 'end-file', reason: 'eof', playlist_entry_id: 1 });
  await e.ev({ event: 'start-file', playlist_entry_id: 2 });
  assert.strictEqual(hub.state().current.key, 'B', 'the hub knows at once');
  // ...so Control's late answer for A is stale and dropped.
  assert.strictEqual(hub.command({ type: 'upcoming', upcoming: [it('C', 3)], repeat: 'off', forKey: 'A' }).body.stale, true);
  assert.ok(sentToControl.some(([ev, d]) => ev === 'started' && d.item.key === 'B' && d.auto === true), 'the remote is told B started');
  assert.ok(hubReplies.every(r => r.status === 200), JSON.stringify(hubReplies.filter(r => r.status !== 200)));
});

test('race, the other order: Control’s new list reaches the hub first, then mpv starts the file it had lined up; the hub still takes it and C stays next', async () => {
  const { createHub } = require('../lib/stage/hub');
  const e = engineFor();
  const replies = [];
  const hub = createHub({
    heartbeatMs: 0, settings: { get: () => ({}), sizes: ['free'] },
    stage: { alive: () => true, command: (c) => { /* the engine has not seen it yet */ e.later = c; }, position: () => e.engine.position() },
  });
  e.reports.push = (r) => { replies.push(hub.report(r)); return 0; };
  hub.opened('mpv');
  hub.command({ type: 'load', item: it('A', 1), upcoming: [it('B', 2)], repeat: 'off' });
  e.engine.command(e.later);
  await e.settle(); await e.settle();
  await e.ev({ event: 'start-file', playlist_entry_id: 1 });
  await e.ev({ event: 'file-loaded' });
  // The user removes B: the hub takes the new list for A (A is still current there)...
  assert.strictEqual(hub.command({ type: 'upcoming', upcoming: [it('C', 3)], repeat: 'off', forKey: 'A' }).status, 200);
  // ...but mpv has already moved on to B before the engine got the list.
  await e.ev({ event: 'end-file', reason: 'eof', playlist_entry_id: 1 });
  await e.ev({ event: 'start-file', playlist_entry_id: 2 });
  assert.deepStrictEqual(replies.map(r => r.status), replies.map(() => 200), 'never "a file it was not given"');
  assert.strictEqual(hub.state().current.key, 'B', 'what mpv plays is current');
  assert.deepStrictEqual(hub.state().upcoming.map(u => u.key), ['C'], 'Control’s list stays next');
  // The engine now gets the list: C is lined up after B.
  e.engine.command(e.later);
  await e.settle(); await e.settle();
  assert.strictEqual(e.engine._state().cur.key, 'B');
  assert.strictEqual(e.engine._state().next.key, 'C');
});

test('race: when the new list arrives before mpv starts the lined-up file, that file is taken out of mpv’s playlist', async () => {
  const e = engineFor();
  e.engine.command({ type: 'load', item: it('A', 1), upcoming: [it('B', 2)], repeat: 'off' });
  await e.settle(); await e.settle();
  e.engine.command({ type: 'upcoming', upcoming: [it('C', 3)], repeat: 'off' });
  await e.settle(); await e.settle(); await e.settle();
  assert.ok(!e.mpv.playlist.some(x => x.file === PATHS[2]), 'B is gone from mpv');
  assert.ok(e.mpv.playlist.some(x => x.file === PATHS[3]), 'C is lined up');
});

test('race: Up next changes while mpv is still answering the append of the next file: the stale entry comes out and the new first file is lined up', async () => {
  const e = engineFor();
  // mpv takes its time answering appends (the next file is opened as it is added).
  const held = [];
  const loadfile = e.mpv.loadfile;
  e.mpv.loadfile = (file, mode, opts) => (mode === 'append'
    ? new Promise((resolve) => held.push(() => resolve(loadfile.call(e.mpv, file, mode, opts))))
    : loadfile.call(e.mpv, file, mode, opts));
  const release = async () => { while (held.length) { held.shift()(); await e.settle(); await e.settle(); } };
  e.engine.command({ type: 'load', item: it('A', 1), upcoming: [it('B', 2)], repeat: 'off' });
  await e.settle(); await e.settle();
  assert.strictEqual(held.length, 1, 'B is on its way into mpv');
  // The user takes B out of Up next before mpv answered.
  e.engine.command({ type: 'upcoming', upcoming: [it('C', 3)], repeat: 'off' });
  await e.settle();
  await release();
  await release();
  assert.ok(!e.mpv.playlist.some(x => x.file === PATHS[2]), 'B is not left in mpv to play next');
  assert.ok(e.mpv.playlist.some(x => x.file === PATHS[3]), 'C is lined up');
  assert.strictEqual(e.engine._state().next.key, 'C');
  // The same file first under Control's newer key: kept, nothing reloaded.
  const e2 = engineFor();
  const held2 = [];
  const lf2 = e2.mpv.loadfile;
  e2.mpv.loadfile = (file, mode, opts) => (mode === 'append'
    ? new Promise((resolve) => held2.push(() => resolve(lf2.call(e2.mpv, file, mode, opts))))
    : lf2.call(e2.mpv, file, mode, opts));
  e2.engine.command({ type: 'load', item: it('A', 1), upcoming: [it('B', 2)], repeat: 'off' });
  await e2.settle(); await e2.settle();
  e2.engine.command({ type: 'upcoming', upcoming: [it('B2', 2), it('C', 3)], repeat: 'off' });
  await e2.settle();
  while (held2.length) { held2.shift()(); await e2.settle(); await e2.settle(); }
  assert.strictEqual(e2.engine._state().next.key, 'B2');
  assert.strictEqual(e2.mpv.log.filter(l => l[0] === 'loadfile' && l[2] === 'append').length, 1, 'B once');
});

test('a long list from Control: Stage plays through it on its own (the Vault tab silent the whole time) and only then waits, then black', async () => {
  const { MAX_UPCOMING, validateCommand } = require('../lib/stage/hub');
  assert.ok(MAX_UPCOMING >= 100, 'deep enough for hours with the tab frozen');
  const many = (n) => Array.from({ length: n }, (_, i) => it(`k${i}`, 1 + (i % 3)));
  assert.strictEqual(validateCommand({ type: 'upcoming', upcoming: many(MAX_UPCOMING) }).ok, true);
  assert.strictEqual(validateCommand({ type: 'upcoming', upcoming: many(MAX_UPCOMING + 1) }).ok, false);
  const e = engineFor();
  const list = many(30);
  e.engine.command({ type: 'load', item: it('first', 1), upcoming: list, repeat: 'off' });
  await e.settle(); await e.settle();
  let entry = e.mpv.playlist[0].id;
  await e.ev({ event: 'start-file', playlist_entry_id: entry });
  await e.ev({ event: 'file-loaded' });
  for (const item of list) {
    const nextEntry = e.mpv.playlist.find(x => x.id !== entry).id;
    await e.ev({ event: 'end-file', reason: 'eof', playlist_entry_id: entry });
    e.mpv.playlist = e.mpv.playlist.filter(x => x.id !== entry);
    await e.ev({ event: 'start-file', playlist_entry_id: nextEntry });
    await e.ev({ event: 'file-loaded' });
    assert.strictEqual(e.engine._state().cur.key, item.key);
    entry = nextEntry;
  }
  assert.strictEqual(e.reports.filter(r => r.type === 'started' && r.auto).length, 30);
  assert.ok(!e.reports.some(r => r.type === 'finished'));
  await e.prop('eof-reached', true);
  await e.clock.tick(WAIT_UPCOMING_MS + 10);
  assert.ok(e.reports.some(r => r.type === 'finished'), 'nothing next at all: the end as before');
});

test('the pipe must answer with the pid of the mpv Vault started, or Vault refuses to drive it', PIPE_TEST, async (t) => {
  holdLoop(t);
  for (const [answer, ok] of [[4242, true], [999, false], [null, false]]) {
    const p = testPipe();
    const srv = await fakeMpvServer(t, p, { onCommand: (cmd) => (cmd[0] === 'get_property' && cmd[1] === 'pid' ? { error: 'success', data: answer } : { error: 'success', data: null }) });
    const child = new EventEmitter();
    child.exitCode = null; child.signalCode = null; child.pid = 4242;
    let killed = false;
    child.kill = () => { killed = true; child.exitCode = 1; child.emit('exit', 1); };
    const host = createMpvHost({ platform: 'linux', spawnFn: () => child, makeIpc: () => ({ path: p, cleanup: () => {} }), watch: () => null });
    const r = await host.start('/usr/bin/mpv', () => []);
    assert.strictEqual(r.ok, ok, `pid ${answer}`);
    assert.strictEqual(killed, !ok);
    if (ok) host.kill();
    await srv.close();
  }
});

/* ── Track progress: the name with the time left, and the pink line ─────── */

/** A file on Stage, loaded, 100 s long, at 10 s, in a 1280x720 window. */
async function trackEngine(settings = {}) {
  const e = engineFor({ settings });
  e.engine.command({ type: 'load', item: it('a', 1, { filename: 'city-night-drive.webm', duration: 100 }), upcoming: [], repeat: 'off' });
  await e.settle(); await e.settle();
  await e.prop('osd-width', 1280);
  await e.prop('osd-height', 720);
  await e.ev({ event: 'start-file', playlist_entry_id: 1 });
  await e.ev({ event: 'file-loaded' });
  await e.prop('duration', 100);
  await e.prop('time-pos', 10);
  return e;
}
const track = (e) => e.engine._state().track;

test('track: as a file starts the name shows with the time left beside it and the pink line on top, then all fade', async () => {
  const e = await trackEngine();
  await e.clock.tick(400);
  let s = track(e);
  assert.strictEqual(s.fade, 1);
  assert.match(s.label, /\}city-night-drive\\h\\h\\h\{\\b0[^}]*\}1:30$/);
  assert.match(s.line, /^\{\\an7\\pos\(0,0\).*\\1c&H000000&.*m 0 0 l 1280 0 1280 3 0 3/);
  assert.match(s.line, /\n.*\\1c&HA34FFF&.*m 0 0 l 128 0 128 3 0 3/, 'pink, filled to 10 %');
  // It keeps up while it shows (the status tick draws it again).
  await e.prop('time-pos', 50);
  e.engine.sendStatus(true);
  s = track(e);
  assert.match(s.label, /0:50$/);
  assert.match(s.line, /l 640 0 640 3 0 3/);
  await e.clock.tick(3000 + 400 + 100);
  s = track(e);
  assert.deepStrictEqual([s.fade, s.label, s.line], [0, '', ''], 'gone after the name seconds');
  assert.deepStrictEqual(e.mpv.log.filter(l => l[0] === 'named' && l[2] === Overlay.PROGRESS_ID).pop(), ['named', 'osd-overlay', Overlay.PROGRESS_ID, 'none']);
});

test('track: a settings file from before 3.12.1 with "Always show the progress line": the line stays, the name and time fade as in 3.12.0', async () => {
  const e = await trackEngine({ progressAlways: true });
  await e.clock.tick(4000);
  let s = track(e);
  assert.strictEqual(s.label, '', 'the name and the time have faded');
  assert.match(s.line, /l 128 0 128 3 0 3/);
  await e.prop('time-pos', 75);
  e.engine.sendStatus(true);
  assert.match(track(e).line, /l 960 0 960 3 0 3/, 'and keeps moving');
  assert.strictEqual(track(e).label, '');
});

test('track: Stay on after, Time and Line: both stay at rest and keep moving; the name still fades', async () => {
  const stay = { showName: true, nameSeconds: 3, pictureStayTime: true, pictureStayLine: true };
  const e = await trackEngine(stay);
  await e.clock.tick(4000);
  let s = track(e);
  assert.match(s.label, /^\{\\an1\\pos\(41,688\)[^}]*\\b0\\1a&H1A&\\3a&H50&\\4a&H60&\}1:30$/, 'the time alone, at full');
  assert.ok(!s.label.includes('city-night'), 'the name has faded');
  assert.match(s.line, /l 128 0 128 3 0 3/);
  await e.prop('time-pos', 75);
  e.engine.sendStatus(true);
  assert.match(track(e).line, /l 960 0 960 3 0 3/);
  assert.match(track(e).label, /0:25$/);
  // Turned off from Settings: gone at once.
  e.engine.settingsChanged({ ...stay, pictureStayTime: false, pictureStayLine: false });
  assert.deepStrictEqual([track(e).label, track(e).line], ['', '']);
  // Only the time: the time, no line.
  e.engine.settingsChanged({ ...stay, pictureStayLine: false });
  assert.match(track(e).label, /\}0:25$/);
  assert.strictEqual(track(e).line, '');
  // Hold (black) hides it; Hold off brings it back.
  e.engine.settingsChanged(stay);
  e.engine.command({ type: 'hold', on: true });
  assert.strictEqual(track(e).line, '');
  e.engine.command({ type: 'hold', on: false });
  e.engine.sendStatus(true);
  assert.notStrictEqual(track(e).line, '');
});

test('track: a mouse move over the Stage window brings the three back for the name seconds; more moves keep them up', async () => {
  const e = await trackEngine();
  await e.clock.tick(4000);
  assert.strictEqual(track(e).fade, 0);
  await e.prop('mouse-pos', { x: 10, y: 10, hover: true });
  await e.clock.tick(400);
  assert.strictEqual(track(e).fade, 0, 'the first mouse-pos is where the mouse was, not a move');
  await e.prop('mouse-pos', { x: 30, y: 12, hover: true });
  await e.clock.tick(400);
  assert.strictEqual(track(e).fade, 1);
  assert.match(track(e).label, /city-night-drive.*1:30$/);
  await e.clock.tick(2500);
  await e.prop('mouse-pos', { x: 31, y: 12, hover: true });
  await e.clock.tick(2500);
  assert.strictEqual(track(e).fade, 1, 'a move pushes the fade on');
  await e.clock.tick(1000);
  assert.strictEqual(track(e).fade, 0);
  // Outside the window (hover false) is not a move over it.
  await e.prop('mouse-pos', { x: 900, y: 900, hover: false });
  await e.clock.tick(400);
  assert.strictEqual(track(e).fade, 0);
});

test('track: names off, no start moment; the mouse then shows only the time left and the line. Privacy keeps the name out', async () => {
  const e = await trackEngine({ showName: false });
  await e.clock.tick(400);
  assert.strictEqual(track(e).fade, 0, 'no moment as the file starts');
  await e.prop('mouse-pos', { x: 1, y: 1, hover: true });
  await e.prop('mouse-pos', { x: 5, y: 1, hover: true });
  await e.clock.tick(400);
  assert.ok(!track(e).label.includes('city-night'));
  assert.match(track(e).label, /1:30$/);
  assert.notStrictEqual(track(e).line, '');

  const p = await trackEngine();
  p.engine.command({ type: 'privacy', hideNames: true });
  await p.prop('mouse-pos', { x: 1, y: 1, hover: true });
  await p.prop('mouse-pos', { x: 5, y: 1, hover: true });
  await p.clock.tick(400);
  assert.ok(!track(p).label.includes('city-night'));
  assert.match(track(p).label, /1:30$/);
});

/* ── "On the Stage picture": Show x Appear x Stay x moments, both time formats, Nothing ── */

const PIC_WHATS = [];
for (const name of [false, true]) for (const time of [false, true]) for (const line of [false, true]) PIC_WHATS.push({ name, time, line });
const PIC_WHENS = [];
for (const start of [false, true]) for (const mouse of [false, true]) for (const stayTime of [false, true]) for (const stayLine of [false, true]) PIC_WHENS.push({ start, mouse, stayTime, stayLine });

/** What should show at a moment, worked out on its own (the redesign's rules). */
function picWant(what, when, moment) {
  const brief = moment === 'start' ? when.start : moment === 'mouse' ? when.mouse : false;
  return { name: what.name && brief, time: what.time && (brief || when.stayTime), line: what.line && (brief || when.stayLine) };
}

/** What the engine drew: the name, the time and the line, as true or false (after a status tick, 4 a second on Stage). */
function picDrawn(e, timeText) {
  e.engine.sendStatus(true);
  const s = track(e);
  // The time comes after the name, or first (Stay Time) with the name after it.
  return { name: s.label.includes('city-night-drive'), time: s.label.endsWith(`}${timeText}`) || s.label.includes(`}${timeText}\\h\\h\\h{`), line: s.line !== '' };
}

const picSettings = (what, when, extra = {}) => ({
  pictureName: what.name, pictureTime: what.time, pictureLine: what.line,
  pictureStart: when.start, pictureMouse: when.mouse, pictureStayTime: when.stayTime, pictureStayLine: when.stayLine,
  pictureSeconds: 3, ...extra,
});

/** The Settings page's preview (player-lib/stage-settings-ui.js), run in a VM: what it draws for these settings at a moment. */
const stagePreview = (() => {
  let api = null;
  const body = { cls: new Set(), classList: { contains: (c) => body.cls.has(c) } };
  return (settings, moment, { namesHidden = false } = {}) => {
    body.cls = new Set(namesHidden ? ['pm-names'] : []);
    if (!api) {
      const vm = require('node:vm');
      const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
      const ctx = { console, Math, JSON, Array, Object, String, Number, Boolean, Map, Set, RegExp, Promise, Error, document: { activeElement: null, body },
        localStorage: { getItem: () => null, setItem: () => {} } };
      ctx.window = ctx;
      vm.createContext(ctx);
      vm.runInContext(`${read('player-lib/settings-kit.js')}\n${read('player-lib/stage-countdown.js')}\n${read('player-lib/track-progress.js')}\n${read('player-lib/stage-settings-ui.js')}
        ;globalThis.__pv = (s, m) => { _stagePreviewMoment = m; return _stagePreviewHtml({ ...STAGE_SETTINGS_DEFAULTS, ...s }); };`, ctx);
      api = ctx.__pv;
    }
    const html = api(settings, moment);
    const t = /<span class="stage-pv-t">([^<]*)<\/span>/.exec(html);
    return {
      html,
      shows: { name: html.includes('class="stage-pv-n"'), time: !!t, line: html.includes('class="stage-pv-line"') },
      time: t ? t[1] : '',
      order: [...html.matchAll(/class="stage-pv-(n|t)"/g)].map(m => (m[1] === 'n' ? 'name' : 'time')).join(','),
      countdown: html.includes('class="stage-pv-cd'),
      empty: /<span class="stage-pv-note">Nothing on the picture<\/span>/.test(html),
    };
  };
})();

const PIC_MOMENTS = ['start', 'rest', 'mouse'];

/** Which of the name and the time an engine label draws, in order: 'name,time', 'time,name', 'time', 'name' or ''. */
function labelOrder(label) {
  const at = { name: label.indexOf('city-night-drive'), time: label.search(/\}(\d+:\d\d( \/ \d+:\d\d)?)(\\h|$)/) };
  return Object.keys(at).filter(k => at[k] >= 0).sort((a, b) => at[a] - at[b]).join(',');
}

test('Stage picture: every Show (name, time, line) with every Appear (file starts, mouse) and Stay (time, line), in both time formats, at the start, at rest and after a mouse move; the Settings preview draws the same', async () => {
  let checked = 0;
  for (const format of ['left', 'both']) {
    const engineTime = TrackProgress.timeText(10, 100, format);
    for (const what of PIC_WHATS) {
      for (const when of PIC_WHENS) {
        const settings = picSettings(what, when, { pictureTimeFormat: format });
        const tag = `${format} ${JSON.stringify(what)} ${JSON.stringify(when)}`;
        const p = TrackProgress.stagePicture(settings);
        const drawn = {};
        const order = {};
        const e = await trackEngine(settings);
        await e.clock.tick(400);
        drawn.start = picDrawn(e, engineTime);
        order.start = labelOrder(track(e).label);
        await e.clock.tick(4000);
        drawn.rest = picDrawn(e, engineTime);
        order.rest = labelOrder(track(e).label);
        await e.prop('mouse-pos', { x: 1, y: 1, hover: true });
        await e.prop('mouse-pos', { x: 9, y: 1, hover: true });
        await e.clock.tick(400);
        drawn.mouse = picDrawn(e, engineTime);
        order.mouse = labelOrder(track(e).label);
        await e.clock.tick(4000);
        assert.deepStrictEqual(picDrawn(e, engineTime), picWant(what, when, 'rest'), `rest again ${tag}`);
        for (const m of PIC_MOMENTS) {
          assert.deepStrictEqual(drawn[m], picWant(what, when, m), `engine, ${m}: ${tag}`);
          // The one decision function the engine and the preview both use.
          const { countdown, ...shared } = TrackProgress.stageMoment(p, m);
          assert.deepStrictEqual(shared, drawn[m], `stageMoment, ${m}: ${tag}`);
          assert.strictEqual(countdown, false);
          // The preview on the Settings page: the same three, in the same order, the time in the same words.
          const pv = stagePreview(settings, m);
          assert.deepStrictEqual(pv.shows, drawn[m], `preview, ${m}: ${tag}`);
          assert.strictEqual(pv.order, order[m], `order, ${m}: ${tag}`);
          if (drawn[m].name && drawn[m].time) assert.strictEqual(order[m], when.stayTime ? 'time,name' : 'name,time', `${m}: ${tag}`);
          if (pv.shows.time) assert.strictEqual(pv.time, TrackProgress.timeText(382, 912, format));
          assert.strictEqual(pv.empty, !drawn[m].name && !drawn[m].time && !drawn[m].line, `the empty note, ${m}: ${tag}`);
          checked++;
        }
      }
    }
  }
  assert.strictEqual(checked, 2 * 8 * 16 * 3);
});

test('Stage picture: the preview countdown is one state Stage can show (the clock when on, else the shortest warning), at the size picked; Nothing draws nothing at all', () => {
  for (const m of PIC_MOMENTS) {
    assert.strictEqual(stagePreview({ countdownOn: true }, m).countdown, true, m);
    assert.match(stagePreview({ countdownOn: true, countdownMinutes: 10 }, m).html, /<span class="stage-pv-c">9:59<\/span><\/div>/);
    assert.match(stagePreview({ warnOn: true, warnMinutes: [30, 15] }, m).html, /<span class="stage-pv-c">15 minutes left<\/span><\/div>/);
    // Both on: the clock alone (a warning at its minutes and the clock in its last minutes never meet).
    const both = stagePreview({ countdownOn: true, warnOn: true, warnMinutes: [30, 15, 10] }, m).html;
    assert.match(both, /<span class="stage-pv-c">4:59<\/span><\/div>/);
    assert.ok(!both.includes('minutes left'));
    assert.strictEqual(stagePreview({}, m).countdown, false);
    const none = stagePreview({ pictureNothing: true, warnOn: true, countdownOn: true, pictureStayTime: true, pictureStayLine: true }, m);
    assert.deepStrictEqual([none.shows, none.countdown, none.empty], [{ name: false, time: false, line: false }, false, true], m);
    assert.deepStrictEqual(TrackProgress.stageMoment(TrackProgress.stagePicture({ pictureNothing: true, warnOn: true }), m), { name: false, time: false, line: false, countdown: false });
  }
  // The corner and the size as set; the sample name is generic.
  assert.match(stagePreview({ countdownOn: true, countdownCorner: 'bottom-left' }, 'rest').html, /class="stage-pv-cd stage-pv-bottom-left stage-pv-cd-medium"/);
  for (const size of ['small', 'medium', 'large']) assert.match(stagePreview({ countdownOn: true, countdownSize: size }, 'rest').html, new RegExp(`stage-pv-cd-${size}"`));
  assert.match(stagePreview({ countdownOn: true, countdownSize: 'huge' }, 'rest').html, /stage-pv-cd-medium"/);
  assert.match(stagePreview({}, 'start').html, /<span class="stage-pv-n">File name<\/span>/);
});

test('Stage picture: with privacy mode hiding file names the preview draws no name, as Stage does', async () => {
  const pv = stagePreview({}, 'start', { namesHidden: true });
  assert.deepStrictEqual(pv.shows, { name: false, time: true, line: true });
  assert.ok(!pv.html.includes('File name'));
  // Stage: no name either, only the time.
  const e = await trackEngine();
  e.engine.command({ type: 'privacy', hideNames: true });
  await e.prop('mouse-pos', { x: 1, y: 1, hover: true });
  await e.prop('mouse-pos', { x: 5, y: 1, hover: true });
  await e.clock.tick(400);
  assert.ok(!track(e).label.includes('city-night'));
  assert.ok(stagePreview({}, 'start').shows.name, 'and back with names shown');
});

test('Stage picture: the time as time left ("1:30") or as played and length ("0:10 / 1:40"), as a file starts and with Stay Time', async () => {
  for (const stayTime of [false, true]) {
    // Stay Time: the time first, the name after it; otherwise the name then the time (3.12.0).
    const shape = (time) => (stayTime ? new RegExp(`\\}${time}\\\\h\\\\h\\\\h\\{\\\\b1[^}]*\\}city-night-drive$`) : new RegExp(`\\}city-night-drive\\\\h\\\\h\\\\h\\{\\\\b0[^}]*\\}${time}$`));
    const left = await trackEngine({ pictureTimeFormat: 'left', pictureStayTime: stayTime });
    await left.clock.tick(400);
    assert.match(track(left).label, shape('1:30'));
    const both = await trackEngine({ pictureTimeFormat: 'both', pictureStayTime: stayTime });
    await both.clock.tick(400);
    assert.match(track(both).label, shape('0:10 \\/ 1:40'));
    await both.prop('time-pos', 62.7);
    both.engine.sendStatus(true);
    assert.match(track(both).label, /\}1:02 \/ 1:40(\\h|$)/, 'the time played rounds down');
    await both.clock.tick(4000);
    assert.strictEqual(/\}1:02 \/ 1:40$/.test(track(both).label), stayTime, `at rest only with Stay Time (${stayTime})`);
  }
  // Changed while Stage is open: the next draw has it.
  const e = await trackEngine({ pictureStayTime: true });
  await e.clock.tick(4000);
  assert.match(track(e).label, /\}1:30$/);
  e.engine.settingsChanged({ pictureStayTime: true, pictureTimeFormat: 'both' });
  assert.match(track(e).label, /\}0:10 \/ 1:40$/);
});

test('Stage picture: Stay Time keeps the time at full while the name fades on its own; without it the time fades with the name', async () => {
  const e = await trackEngine({ pictureStayTime: true });
  await e.clock.tick(400);
  assert.match(track(e).label, /\\b0\\1a&H1A&\\3a&H50&\\4a&H60&\}1:30\\h\\h\\h\{\\b1\\1a&H00&\\3a&H50&\\4a&H60&\}city-night-drive$/, 'both shown at full');
  // Into the fade out: the name dims, the time keeps its full edge.
  await e.clock.tick(3000 + 120);
  assert.ok(track(e).fade > 0 && track(e).fade < 1, 'fading');
  assert.match(track(e).label, /\\b0\\1a&H1A&\\3a&H50&\\4a&H60&\}1:30\\h\\h\\h\{\\b1\\1a&H(?!00)[0-9A-F]{2}&[^}]*\}city-night-drive$/);
  // Without Stay Time: one fade for both, nothing added for the time.
  const f = await trackEngine({ pictureStayTime: false });
  await f.clock.tick(400 + 3000 + 120);
  assert.ok(track(f).fade > 0 && track(f).fade < 1);
  assert.match(track(f).label, /city-night-drive\\h\\h\\h\{\\b0\\1a&H[0-9A-F]{2}&\}1:30$/);
  assert.ok(!/\\b0\\1a&H1A&/.test(track(f).label), 'the time fades too');
});

test('Stage picture: with Stay Time the time never moves: the same place and look as a file starts, mid-fade, at rest and after a mouse move', async () => {
  for (const format of ['left', 'both']) {
    const e = await trackEngine({ pictureStayTime: true, pictureTimeFormat: format });
    const time = TrackProgress.timeText(10, 100, format);
    // The time's part of the label: where it is drawn and how, up to its text.
    const timePart = () => {
      e.engine.sendStatus(true);
      const m = /^(\{\\an1\\pos\(\d+,\d+\)[^}]*\})([^\\{]+)/.exec(track(e).label);
      assert.ok(m, track(e).label);
      return [m[1], m[2]];
    };
    await e.clock.tick(400);
    const start = timePart();
    assert.deepStrictEqual(start[1], time);
    assert.match(start[0], /^\{\\an1\\pos\(41,688\)/);
    assert.ok(track(e).label.includes('city-night-drive'), 'the name beside it');
    await e.clock.tick(3000 + 120);
    assert.ok(track(e).fade > 0 && track(e).fade < 1);
    assert.deepStrictEqual(timePart(), start, `mid-fade (${format})`);
    await e.clock.tick(2000);
    assert.ok(!track(e).label.includes('city-night-drive'), 'the name gone');
    assert.deepStrictEqual(timePart(), start, `at rest (${format})`);
    await e.prop('mouse-pos', { x: 1, y: 1, hover: true });
    await e.prop('mouse-pos', { x: 9, y: 1, hover: true });
    await e.clock.tick(120);
    assert.deepStrictEqual(timePart(), start, `fading in after a mouse move (${format})`);
    await e.clock.tick(400);
    assert.ok(track(e).label.includes('city-night-drive'));
    assert.deepStrictEqual(timePart(), start, `after a mouse move (${format})`);
  }
});

test('Stage picture: Nothing draws nothing at every moment, a mouse move brings nothing back, and turning it off brings back what was on', async () => {
  const all = { pictureName: true, pictureTime: true, pictureLine: true, pictureStart: true, pictureMouse: true, pictureStayTime: true, pictureStayLine: true };
  const e = await trackEngine({ ...all, pictureNothing: true });
  const none = () => assert.deepStrictEqual([track(e).fade, track(e).label, track(e).line], [0, '', '']);
  await e.clock.tick(400);
  none();
  await e.clock.tick(4000);
  none();
  await e.prop('mouse-pos', { x: 1, y: 1, hover: true });
  await e.prop('mouse-pos', { x: 40, y: 30, hover: true });
  await e.clock.tick(400);
  none();
  e.engine.sendStatus(true);
  none();
  const drawn = e.mpv.log.filter(l => l[0] === 'named' && (l[2] === Overlay.NAME_ID || l[2] === Overlay.PROGRESS_ID) && l[3] === 'data');
  assert.deepStrictEqual(drawn, [], 'nothing ever sent to mpv to draw');
  // Turned off while it plays: Stay brings the time and line back at once.
  e.engine.settingsChanged({ ...all, pictureNothing: false });
  assert.match(track(e).label, /1:30$/);
  assert.notStrictEqual(track(e).line, '');
  // And on again: gone at once.
  e.engine.settingsChanged({ ...all, pictureNothing: true });
  none();
});

test('Stage picture: settings from before 3.12.1 start from the old keys (the line stays with "Always show the progress line", the time never); a test build\'s pictureAlways is both', async () => {
  // showName off: no start moment; the mouse shows the time and the line (the test above, "names off").
  const off = TrackProgress.stagePicture({ showName: false, nameSeconds: 7, progressAlways: false });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(off)), { nothing: false, name: false, time: true, line: true, countdown: false, format: 'left', start: false, mouse: true, stayTime: false, stayLine: false, seconds: 7 });
  const on = TrackProgress.stagePicture({ showName: true, nameSeconds: 3, progressAlways: true, warnOn: true });
  assert.deepStrictEqual([on.name, on.start, on.stayTime, on.stayLine, on.countdown, on.seconds], [true, true, false, true, true, 3]);
  for (const always of [true, false]) {
    const t = TrackProgress.stagePicture({ pictureAlways: always, progressAlways: !always });
    assert.deepStrictEqual([t.stayTime, t.stayLine], [always, always], `pictureAlways ${always}`);
  }
  // The Stage keys win over the old ones once they are there.
  const set = TrackProgress.stagePicture({ showName: false, nameSeconds: 7, progressAlways: true, pictureName: true, pictureStart: true, pictureSeconds: 12, pictureMouse: false, pictureStayLine: false, pictureStayTime: true });
  assert.deepStrictEqual([set.name, set.start, set.seconds, set.mouse, set.stayLine, set.stayTime], [true, true, 12, false, false, true]);
  const e = await trackEngine({ showName: true, nameSeconds: 5 });
  await e.clock.tick(400 + 4500);
  assert.strictEqual(track(e).fade, 1, 'the name seconds still count for Stage');
  await e.clock.tick(1000);
  assert.strictEqual(track(e).fade, 0);
});

test('track: a picture shows only its name (no time left, no line); a long name is cut so the time left fits', async () => {
  const e = engineFor({ settings: { progressAlways: true } });
  e.engine.command({ type: 'load', item: it('p', 4, { media_type: 'image', filename: 'pic.jpg' }), upcoming: [], repeat: 'off' });
  await e.settle(); await e.settle();
  await e.ev({ event: 'start-file', playlist_entry_id: 1 });
  await e.ev({ event: 'file-loaded' });
  await e.clock.tick(400);
  assert.match(track(e).label, /\}pic$/, 'the name as Stage shows it (no extension), nothing beside it');
  assert.strictEqual(track(e).line, '');

  const long = 'x'.repeat(200);
  const ev = Overlay.nameEvent(long, 1, { left: '12:34', canvasW: 1280 });
  assert.ok(ev.endsWith('12:34'));
  const name = /\}(x+…)\\h/.exec(ev)[1];
  assert.ok(Array.from(name).length <= Overlay.nameBudget(1280, '12:34'));
  assert.ok(Overlay.nameBudget(640, '12:34') < Overlay.nameBudget(1280, '12:34'), 'a narrow window cuts more');
  assert.strictEqual(Overlay.nameEvent('', 1, { left: '1:00', canvasW: 1280 }).endsWith('}{\\b0\\1a&H1A&}1:00'), true, 'no name: only the time left');
  assert.strictEqual(Overlay.canvasWidth(1920, 1080), 1280);
  assert.strictEqual(Overlay.canvasWidth(0, 1080), 0);
  assert.match(Overlay.lineEvent(0.5, { canvasW: 1280, osdH: 1440 }), /m 0 0 l 1280 0 1280 1.5 0 1.5/, '3 window pixels on a 1440 high window');
});
