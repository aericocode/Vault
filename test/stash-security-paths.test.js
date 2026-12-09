/**
 * Import from Stash: paths a Stash library names itself (security review
 * follow-up, 2026-12-08). Through the real Look and the real "Add them to
 * Vault", with the fs layer guarded (never a network timeout):
 *   - a hostile database naming \\server\share, \\.\pipe, //server, "..",
 *     name:stream and CON paths: no stat, open or existence check ever gets
 *     one, nor the import, its media info or its thumbnails; the share roots
 *     are listed as unreachable with notChecked, a plain local file is added
 *   - placing the share by hand (the user vouches) makes its files addable
 *   - the Stash found through the user's own home config: the servers of its
 *     library paths are looked on; the same database picked by hand: not
 *   - the mapping route: refusals before any look at the folder (no open
 *     library, device and ".." paths), the stat of the folder is async
 *   - two opens at once: the second is refused, no job is orphaned
 *   - the Look's lists are bounded (learned mappings, root folders, folder text)
 *   - ffmpeg's optional time limit, used only for pictures from Stash
 */

'use strict';

require('./helpers/no-real-lm');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-stash-paths-'));
process.env.VAULT_DB = path.join(tmp, 'library.db');
process.env.VAULT_SETTINGS_FILE = path.join(tmp, 'settings.json');
process.env.VAULT_THUMBS = path.join(tmp, 'thumbs');
process.env.VAULT_OFFLINE = '1';
process.env.VAULT_STAGE_NO_MPV = '1';
process.env.VAULT_DISABLE_NATIVE_PICKER = '1';
process.env.VAULT_STASH_HOME = path.join(tmp, 'home');
delete process.env.VAULT_DB_PASSWORD;

const db = require('../lib/database');
const vault = require('../lib/vault');
const job = require('../lib/stash/job');
const people = require('../lib/stash/people');
const picture = require('../lib/stash/picture');
const { makeStash, makeZip } = require('./helpers/stash-fixture');
const { encodeJpeg } = require('../lib/faces/jpeg');
const { app } = require('../server/index');

const WIN = process.platform === 'win32';
const media = path.join(tmp, 'media');
let server, base;

test.before(async () => {
  db.init();
  job._setForTest({ tempRoot: tmp, coverWriter: undefined });
  job.setPeopleHandler(people.importPeople);
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  vault._locked = false;
  await job.close();
  await new Promise((resolve) => server.close(resolve));
  db.close();
  require('./helpers/stash-fixture').cleanTemp(tmp)
});

const post = (p, b) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b || {}) });

/* ── the fs guard ──────────────────────────────────────────────────────── */

/** A path Vault must never look up when a Stash library names it. */
function hostile(p) {
  if (typeof p !== 'string' && !(p instanceof URL)) return false;
  const s = String(p);
  return /^[\\/]{2}/.test(s) || /(^|[\\/])\.\.([\\/]|$)/.test(s) || /^[A-Za-z]:.*:/.test(s) || /(^|[\\/])con(\.[^\\/]*)?$/i.test(s);
}

/**
 * Guard every fs entry point a lookup can take. A hostile path is recorded and
 * refused before the real call; a path on a "share" the test serves (shares:
 * host -> { dirs, files }) gets fake stats, as if Windows had reached it.
 */
function guardFs({ shares = {} } = {}) {
  const seen = [];
  const share = (p) => {
    const m = /^[\\/]{2}([^\\/]+)/.exec(String(p));
    return m && shares[m[1].toLowerCase()] ? shares[m[1].toLowerCase()] : null;
  };
  const fake = (p) => {
    const sh = share(p);
    const k = String(p).replace(/\//g, '\\').toLowerCase().replace(/\\+$/, '');
    if (sh && sh.dirs.has(k)) return { isFile: () => false, isDirectory: () => true, size: 0, mtimeMs: 0, mtime: new Date(0) };
    if (sh && sh.files.has(k)) return { isFile: () => true, isDirectory: () => false, size: 100, mtimeMs: 0, mtime: new Date(0) };
    return null;
  };
  const notThere = (p) => Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
  const saved = [];
  const wrapSync = (obj, name, onShare) => {
    const real = obj[name];
    saved.push([obj, name, real]);
    obj[name] = function (p, ...a) {
      if (share(p)) return onShare(p);
      if (hostile(p)) { seen.push(`${name} ${p}`); throw notThere(p); }
      return real.call(this, p, ...a);
    };
  };
  const wrapAsync = (obj, name, onShare) => {
    const real = obj[name];
    saved.push([obj, name, real]);
    obj[name] = async function (p, ...a) {
      if (share(p)) return onShare(p);
      if (hostile(p)) { seen.push(`${name} ${p}`); throw notThere(p); }
      return real.call(this, p, ...a);
    };
  };
  const statOf = (p) => { const s = fake(p); if (!s) throw notThere(p); return s; };
  for (const n of ['statSync', 'lstatSync']) wrapSync(fs, n, statOf);
  wrapSync(fs, 'existsSync', (p) => !!fake(p));
  for (const n of ['openSync', 'readdirSync', 'accessSync', 'realpathSync', 'readFileSync']) wrapSync(fs, n, (p) => { throw notThere(p); });
  for (const n of ['stat', 'lstat']) wrapAsync(fs.promises, n, statOf);
  for (const n of ['open', 'access', 'readdir', 'readFile', 'realpath']) wrapAsync(fs.promises, n, (p) => { throw notThere(p); });
  // Callback forms.
  for (const n of ['stat', 'lstat', 'open', 'access']) {
    const real = fs[n];
    saved.push([fs, n, real]);
    fs[n] = function (p, ...a) {
      const cb = a[a.length - 1];
      if (share(p)) { const s = fake(p); return process.nextTick(() => (s ? cb(null, s) : cb(notThere(p)))); }
      if (hostile(p)) { seen.push(`${n} ${p}`); return process.nextTick(() => cb(notThere(p))); }
      return real.call(this, p, ...a);
    };
  }
  return { seen, restore() { for (const [o, n, r] of saved.reverse()) o[n] = r; } };
}

/** import-add with every input recorded (addPaths, and the rows handed to media info and thumbnails). */
function spyImport() {
  const ia = require('../lib/import-add');
  const rec = { added: [], probed: [] };
  job._setForTest({
    importAdd: () => ({
      ...ia,
      addPaths: (p, o) => { rec.added.push(...p); return ia.addPaths(p, o); },
      probeAndThumb: (rows, o) => { rec.probed.push(...rows.map((r) => r.row ? r.row.filepath : r.filepath)); return Promise.resolve(); },
    }),
  });
  return rec;
}

async function lookAt(opts) {
  await job.open(opts);
  await job._waitForTest();
  const st = job.status();
  assert.strictEqual(st.state, 'ready', JSON.stringify(st.error));
  return st;
}
async function addMissing() {
  job.addMissing();
  await job._waitForTest();
  await new Promise((r) => setImmediate(r));
  return job.status();
}

let sn = 0;
/** A Stash library whose folders are all root folders (no parent), as library paths are. */
function stashAt(file) {
  const s = makeStash(file);
  s.root = (p) => {
    const id = s.folder(p);
    s.db.prepare('UPDATE folders SET created_at = ? WHERE id = ?').run(`2026-01-01T00:00:00Z#paths${++sn}`, id);
    return id;
  };
  return s;
}

/* ── the Look and Add them to Vault ────────────────────────────────────── */

test('a hostile Stash: no network, device, "..", stream or CON path is ever looked up, added, probed or thumbnailed; the plain file is added', { skip: !WIN && 'Windows paths' }, async () => {
  fs.mkdirSync(path.join(media, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(media, 'plain.mp4'), Buffer.alloc(100, 1));
  fs.writeFileSync(path.join(media, 'trav.mp4'), Buffer.alloc(101, 1));
  const file = path.join(tmp, 'hostile.sqlite');
  const s = stashAt(file);
  const scene = (dir, name, size = 100) => s.scene({ title: name }, [s.file(s.root(dir), name, size)]);
  scene(String.raw`\\192.0.2.1\share\vids`, 'a.mp4');
  scene(String.raw`\\.\pipe\x`, 'b.mp4');
  scene('//192.0.2.2/w', 'c.mp4');
  scene(String.raw`\\?\C:\Windows`, 'd.mp4');
  scene(`${media}\\sub\\..`, 'trav.mp4', 101);       // really there, through ".."
  scene(media, 'plain.mp4:hidden');
  scene(media, 'CON.mp4');
  scene(media, 'plain.mp4');
  s.close();

  const guard = guardFs();
  const rec = spyImport();
  let st;
  try {
    st = await lookAt({ file });
    const niv = st.look.notInVault;
    assert.strictEqual(niv.addable, 1, JSON.stringify(niv));
    const unreach = Object.fromEntries(niv.unreachableFolders.map((f) => [f.folder, !!f.notChecked]));
    assert.strictEqual(unreach[String.raw`\\192.0.2.1\share\vids`], true, 'a share root: listed, not looked on');
    assert.strictEqual(unreach['//192.0.2.2/w'], true);
    assert.strictEqual(unreach[String.raw`\\.\pipe\x`], true);
    st = await addMissing();
    assert.strictEqual(st.state, 'ready', JSON.stringify(st.error));
    assert.strictEqual(st.added.files, 1);
  } finally {
    guard.restore();
    job._setForTest({ importAdd: () => require('../lib/import-add') });
  }
  assert.deepStrictEqual(guard.seen, [], 'no hostile path reached fs');
  assert.deepStrictEqual(rec.added, [path.join(media, 'plain.mp4')]);
  assert.ok(rec.probed.every((p) => !hostile(p)) && rec.probed.length === 1, JSON.stringify(rec.probed));
  await job.close();
});

test('placing a share by hand (the user vouches for that server) makes its files addable; nothing else on it was looked at before', { skip: !WIN && 'Windows paths' }, async () => {
  const ROOT = String.raw`\\192.0.2.7\library`;
  const file = path.join(tmp, 'nas.sqlite');
  const s = stashAt(file);
  const fo = s.root(ROOT);
  s.scene({ title: 'On the NAS' }, [s.file(fo, 'n.mp4', 100)]);
  s.close();
  const shares = { '192.0.2.7': { dirs: new Set([ROOT.toLowerCase()]), files: new Set([`${ROOT}\\n.mp4`.toLowerCase()]) } };
  // Before: the share is not looked on at all (no share entry in the guard: any lookup would be recorded).
  let guard = guardFs();
  let st;
  try {
    st = await lookAt({ file });
  } finally { guard.restore(); }
  assert.deepStrictEqual(guard.seen, []);
  assert.deepStrictEqual(st.look.notInVault.unreachableFolders, [{ folder: ROOT, count: 1, notChecked: true }]);
  assert.strictEqual(st.look.notInVault.addable, 0);

  // The user places it (the route, as the page sends it): now the server answers.
  guard = guardFs({ shares });
  const rec = { added: [] };
  job._setForTest({ importAdd: () => ({ ...require('../lib/import-add'), addPaths: (p) => { rec.added.push(...p); return { added: [], skipped: { existing: 0, missing: p.length, unsupported: 0 } }; }, probeAndThumb: async () => {} }) });
  try {
    const r = await post('/api/stash/mapping', { from: ROOT, to: ROOT });
    assert.strictEqual(r.status, 200, JSON.stringify(await r.json()));
    await job._waitForTest();
    st = job.status();
    assert.strictEqual(st.look.notInVault.addable, 1, JSON.stringify(st.look.notInVault));
    assert.deepStrictEqual(st.look.handMappings, [{ from: ROOT, to: ROOT, found: 1, total: 1 }]);
    await addMissing();
  } finally {
    guard.restore();
    job._setForTest({ importAdd: () => require('../lib/import-add') });
  }
  assert.deepStrictEqual(guard.seen, []);
  assert.deepStrictEqual(rec.added, [`${ROOT}\\n.mp4`]);
  await job.close();
});

test('the Stash found through the user\'s own home config: its library paths\' servers are looked on; the same file picked: not', { skip: !WIN && 'Windows paths' }, async () => {
  const ROOT = String.raw`\\192.0.2.8\stash`;
  const stashDir = path.join(tmp, 'home', '.stash');
  fs.mkdirSync(stashDir, { recursive: true });
  const file = path.join(stashDir, 'stash-go.sqlite');
  const s = stashAt(file);
  s.scene({ title: 'Mine' }, [s.file(s.root(ROOT), 'm.mp4', 100)]);
  s.close();
  fs.writeFileSync(path.join(stashDir, 'config.yml'), `stash:\n  - path: '${ROOT}'\n`);
  const shares = { '192.0.2.8': { dirs: new Set([ROOT.toLowerCase()]), files: new Set([`${ROOT}\\m.mp4`.toLowerCase()]) } };
  const guard = guardFs({ shares });
  try {
    const found = await (await fetch(`${base}/api/stash/find`)).json();
    assert.deepStrictEqual(found.found[0].libraryPaths, [ROOT]);
    assert.strictEqual((await post('/api/stash/open', { from: 'found' })).status, 200);
    await job._waitForTest();
    assert.strictEqual(job.status().look.notInVault.addable, 1, 'one click: Add them to Vault');
    assert.ok(job.currentPlan().hosts.includes('192.0.2.8'));
    // The same database, picked (or a config.yml beside it): not trusted.
    await job.close();
    await job.open({ file });
    await job._waitForTest();
    assert.strictEqual(job.status().look.notInVault.addable, 0);
    assert.strictEqual(job.status().look.notInVault.unreachableFolders[0].notChecked, true);
  } finally { guard.restore(); }
  assert.deepStrictEqual(guard.seen, []);
  await job.close();
  fs.rmSync(stashDir, { recursive: true, force: true });
});

test('the mapping route: no open library, a device path or ".." is refused before the folder is looked at', { skip: !WIN && 'Windows paths' }, async () => {
  const guard = guardFs();
  try {
    let r = await post('/api/stash/mapping', { from: '/data', to: String.raw`\\192.0.2.9\x` });
    assert.strictEqual(r.status, 409, 'no library open: nothing is looked at');
    const file = path.join(tmp, 'map.sqlite');
    const s = stashAt(file);
    s.scene({ title: 'x' }, [s.file(s.root('/data/media'), 'x.mp4', 10)]);
    s.close();
    await lookAt({ file });
    for (const to of [String.raw`\\.\pipe\x`, String.raw`\\?\C:\Windows`, `${media}\\..\\..`, `${media}\\CON`, `${media}:ads`, String.raw`\\.\PhysicalDrive0`]) {
      r = await post('/api/stash/mapping', { from: '/data/media', to });
      assert.strictEqual(r.status, 400, to);
      assert.strictEqual((await r.json()).code, 'BAD_PATH', to);
    }
    r = await post('/api/stash/mapping', { from: '/not/stash', to: media });
    assert.strictEqual(r.status, 400, 'a folder no Stash file is in');
  } finally { guard.restore(); }
  assert.deepStrictEqual(guard.seen, []);
  await job.close();
});

/* ── the open race ─────────────────────────────────────────────────────── */

test('two opens at once while a library is open: the second is refused, and no job is left behind with its temp copy', async () => {
  const file = path.join(tmp, 'race.sqlite');
  const s = makeStash(file);
  s.scene({ title: 'x' }, [s.file(s.folder('D:\\M'), 'a.mp4', 10)]);
  s.close();
  const zipFile = path.join(tmp, 'race.zip');
  makeZip(zipFile, [{ name: 'stash-go.sqlite', data: fs.readFileSync(file) }]);
  const temps = () => fs.readdirSync(tmp).filter((x) => x.startsWith('vault-stash-'));
  await job.open({ file: zipFile });
  await job._waitForTest();
  const [a, b] = await Promise.allSettled([job.open({ file: zipFile }), job.open({ file: zipFile })]);
  assert.deepStrictEqual([a.status, b.status].sort(), ['fulfilled', 'rejected']);
  assert.strictEqual((a.reason || b.reason).code, 'STASH_BUSY');
  await job._waitForTest();
  await job.close();
  assert.deepStrictEqual(temps(), [], 'every temp copy went with its job');
});

/* ── the Look is bounded ───────────────────────────────────────────────── */

test('the Look is bounded: learned mappings, root folders, folder text', { skip: !WIN && 'Windows paths' }, async () => {
  const file = path.join(tmp, 'many.sqlite');
  const s = stashAt(file);
  s.db.transaction(() => {
    // 60 learned mappings: /s<i>/... -> D:\V<i>\... (two files each, same name and size in Vault).
    for (let i = 0; i < 60; i++) {
      const fo = s.root(`/s${i}/m`);
      for (const n of ['a', 'b']) {
        s.scene({ title: `${n}${i}` }, [s.file(fo, `${n}${i}.mp4`, 1000 + i)]);
        db.get().prepare("INSERT INTO media (filepath, filename, media_type, filesize_bytes) VALUES (?, ?, 'video', ?)")
          .run(`D:\\V${i}\\m\\${n}${i}.mp4`, `${n}${i}.mp4`, 1000 + i);
      }
    }
    // 300 root folders nobody has, one with a 10,000 character name.
    for (let i = 0; i < 300; i++) s.scene({ title: `r${i}` }, [s.file(s.root(`/nowhere/r${i}${i === 0 ? 'x'.repeat(10000) : ''}`), `r${i}.mp4`, 5)]);
  })();
  s.close();
  job._setForTest({ disk: { file: () => false, dir: () => false } });
  try {
    const st = await lookAt({ file });
    assert.strictEqual(st.look.mappings.length, 50);
    assert.strictEqual(st.look.moreMappings, 10);
    assert.ok(st.look.notInVault.unreachableFolders.length <= 20);
    for (const f of [...st.look.notInVault.unreachableFolders, ...st.look.notInVault.folders]) assert.ok(f.folder.length <= 4096);
  } finally {
    job._setForTest({ disk: undefined });
    await job.close();
  }
});

test('the Look keeps answering: one matched scene in 40,000 groups never holds the server long, and the group counts stay right', async () => {
  // Security review pass 5, finding 29: one log lookup per group, each preparing
  // its statement, with no yield: 200,000 groups held the server 6.4 s.
  const N = 40000;
  const dir = path.join(media, 'groups');
  fs.mkdirSync(dir, { recursive: true });
  const vf = path.join(dir, 'g.mp4');
  fs.writeFileSync(vf, Buffer.alloc(10, 1));
  const d = db.get();
  const mid = Number(d.prepare("INSERT INTO media (filepath, filename, media_type, filesize_bytes) VALUES (?, 'g.mp4', 'video', 10)").run(vf).lastInsertRowid);
  const file = path.join(tmp, 'groups.sqlite');
  const s = makeStash(file);
  const ids = [];
  s.db.transaction(() => {
    const sc = s.scene({ title: 'In every group' }, [s.file(s.folder(dir), 'g.mp4', 10)]);
    for (let i = 0; i < N; i++) ids.push(s.group(`G${i}`, [[sc, 0]]));
    s.db.prepare("UPDATE folders SET created_at = '2026-01-01T00:00:00Z#groups'").run();   // its own log key
  })();
  const key = require('../lib/stash/log').sourceKey(s.db);
  s.close();
  // An earlier run made three of them: one collection still has the file, one is empty (it grows), one was deleted.
  const log = require('../lib/stash/log');
  log.ensure(d);
  const coll = (name) => Number(d.prepare('INSERT INTO collections (name) VALUES (?)').run(name).lastInsertRowid);
  const has = coll('has it');
  d.prepare('INSERT INTO collection_items (collection_id, media_id) VALUES (?, ?)').run(has, mid);
  const empty = coll('empty');
  const gone = coll('gone');
  d.prepare('DELETE FROM collections WHERE id = ?').run(gone);
  log.setItem(d, key, 'group', ids[0], has);
  log.setItem(d, key, 'group', ids[1], empty);
  log.setItem(d, key, 'group', ids[2], gone);
  let last = Date.now();
  let longest = 0;
  const iv = setInterval(() => { const n = Date.now(); longest = Math.max(longest, n - last); last = n; }, 5);
  try {
    const st = await lookAt({ file });
    // A stretch at the very end of the Look shows in no timer turn: count it too.
    longest = Math.max(longest, Date.now() - last);
    clearInterval(iv);
    const g = st.look.groups;
    assert.strictEqual(g.count, N);
    assert.strictEqual(g.names.length, 50);
    assert.deepStrictEqual({ new: g.new, grow: g.grow, already: g.already, deleted: g.deleted }, { new: N - 3, grow: 1, already: 1, deleted: 1 });
    assert.ok(longest < 600, `the server was held ${longest} ms in one stretch`);
  } finally {
    clearInterval(iv);
    await job.close();
    d.prepare('DELETE FROM stash_import_items WHERE source = ?').run(key);
    d.prepare('DELETE FROM collection_items WHERE collection_id IN (?, ?)').run(has, empty);
    d.prepare('DELETE FROM collections WHERE id IN (?, ?)').run(has, empty);
    d.prepare('DELETE FROM media WHERE id = ?').run(mid);
  }
});

/* ── ffmpeg's time limit, for pictures from Stash only ─────────────────── */

test('pictures from Stash: ffmpeg is stopped after the time limit and the picture counts as failed; other callers keep no limit', async (t) => {
  const frames = require('../lib/faces/frames');
  const jpeg = encodeJpeg({ width: 40, height: 30, data: new Uint8Array(40 * 30 * 3) }, 90);
  try { await frames.decodeImageBuffer(jpeg, { maxSide: 32, format: 'jpeg' }); } catch { t.skip('no ffmpeg here'); return; }
  await assert.rejects(frames.decodeImageBuffer(jpeg, { maxSide: 32, format: 'jpeg', timeoutMs: 1 }), { code: 'FRAME_DECODE_TIMEOUT' });

  const file = path.join(tmp, 'pics.sqlite');
  const s = stashAt(file);
  s.blob('a'.repeat(32), jpeg);
  const fo = s.root(media);
  fs.writeFileSync(path.join(media, 'pic1.mp4'), Buffer.alloc(100, 2));
  const mid = Number(db.get().prepare("INSERT INTO media (filepath, filename, media_type, filesize_bytes) VALUES (?, 'pic1.mp4', 'video', 100)").run(path.join(media, 'pic1.mp4')).lastInsertRowid);
  const st0 = s.studio({ name: 'Slow Studio', image_blob: 'a'.repeat(32) });
  const p = s.performer({ name: 'Slow Person', image_blob: 'a'.repeat(32) });
  s.scene({ title: 'p', performers: [p], studio_id: st0 }, [s.file(fo, 'pic1.mp4', 100)]);
  s.close();
  const saved = picture.DECODE.timeoutMs;
  picture.DECODE.timeoutMs = 1;
  people._setForTest({ decode: null });
  try {
    await lookAt({ file });
    job.apply({});
    await job._waitForTest();
    const r = job.status().result;
    assert.strictEqual(job.status().state, 'done', JSON.stringify(job.status().error));
    assert.strictEqual(r.people.pictures.failed, 1);
    assert.strictEqual(r.people.pictures.added, 0);
    assert.strictEqual(r.studios.picturesFailed, 1);
    assert.strictEqual(r.studios.pictures, 0);
  } finally {
    picture.DECODE.timeoutMs = saved;
    await job.close();
  }
  assert.ok(mid > 0);
});

/* ── the page ──────────────────────────────────────────────────────────── */

test('page: a share root Vault did not open says so in plain words, next to Where is this folder?; more learned folders are counted', () => {
  const SI = require('../player-lib/stash-import.js');
  const H = '<img src=x onerror=alert(1)>';
  const html = SI.siMissingHtml({ count: 3, addable: 0, unreachable: 3, unreachableFolders: [
    { folder: `\\192.0.2.1\${H}`, count: 2, notChecked: true }, { folder: '/data/media', count: 1 },
  ] }, [], null);
  assert.strictEqual((html.match(/This is a network folder\. Vault does not open network folders just because a Stash library names them\. If it is yours, show Vault where it is\./g) || []).length, 1, 'only on the share root');
  assert.ok(!html.includes(H), 'escaped');
  assert.strictEqual((html.match(/Where is this folder\?/g) || []).length, 2);
  assert.ok(!/—/.test(html));
  const look = SI.siLookHtml({
    stash: {}, scenes: { matched: 1 }, images: {}, notInVault: {}, would: {}, savedFilters: {}, studios: {}, people: {}, groups: {},
    mappings: Array.from({ length: 50 }, (_, i) => ({ from: `/s${i}`, to: `D:\V${i}`, votes: 2 })), moreMappings: 10,
  }, null, null);
  assert.match(look, /And 57 more folders\./);
});

test('page: with names private, removing a person or taking them off a file never shows their name (confirm, toasts, Undo toasts)', async () => {
  const vm = require('node:vm');
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'player-lib', f), 'utf8').replace(/\r\n/g, '\n');
  const tab = read('faces-tab.js');
  const faces = read('faces.js');
  const fn = (src, head) => { const m = new RegExp(`(async )?function ${head}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`).exec(src); assert.ok(m, head); return m[0]; };
  const code = [fn(tab, 'ftRemoveAskHtml'), fn(tab, 'ftRemovePerson'), fn(tab, 'ftWaitRemove'), fn(tab, 'facesNotInFile'), fn(faces, 'facesLinkedOff')].join('\n');
  const run = async (priv) => {
    const shown = [];
    const NAME = 'Secret <b>Name</b>';
    const person = { id: 7, name: NAME, files: 2, hasFaces: false };
    const ctx = {
      shown, document: { querySelector: () => null, getElementById: () => null },
      ftPrivate: () => priv, facesNames: () => priv, ftName: (p) => p.name,
      ftEsc: (s) => String(s).replace(/</g, '&lt;'), escapeHtml: (s) => String(s).replace(/</g, '&lt;'),
      facesAsk: async (o) => { shown.push(o.title, o.html); return 'go'; },
      ftApi: async () => ({ person: { ...person }, undo: 'u1' }), facesApi: async () => ({ person: { ...person }, undo: 'u1' }),
      showToast: (s) => shown.push(s), showUndoToast: (s) => shown.push(s), hideUndoToast: () => {},
      facesToastError: () => {}, ftClosePerson: () => {}, ftLoadWaitingCount: () => {}, facesRefreshStatus: () => {}, ftLoadPeople: () => {},
      ftPaintWaitingPill: () => {}, ftMergePerson: () => {}, ftPaintPerson: () => {}, applyFilters: () => {}, ftLoadPerson: () => {},
      facesPaint: () => {}, facesLoad: () => {},
      facesInfo: new Map([[3, { linked: [{ personId: 7, personName: NAME }] }]]),
      FT: { personId: 7, person: { ...person }, fileIds: [3], fileInfo: {} },
      FT_WAIT: { rows: [{ ...person }], all: 1, total: 1 },
      ftWaitRow: () => ({ ...person }),
    };
    vm.createContext(ctx);
    vm.runInContext(code, ctx);
    await ctx.ftRemovePerson({ ...person });
    await ctx.ftWaitRemove(7);
    await ctx.facesNotInFile(3);
    await ctx.facesLinkedOff(3, 7);
    return shown.filter(Boolean).join('\n');
  };
  const priv = await run(true);
  assert.ok(!/Secret/.test(priv), priv);
  assert.match(priv, /This person is removed from Vault/);
  assert.match(priv, /Person removed\.|Name removed\./);
  assert.match(priv, /Took this file off this person\./);
  assert.match(priv, /Took this person off this file\./);
  const open = await run(false);
  assert.match(open, /Secret &lt;b>Name/, 'names shown (escaped) when not private');
});
