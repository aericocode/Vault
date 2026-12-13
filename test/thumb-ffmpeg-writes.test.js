/**
 * In a plain library ffmpeg writes covers and hover frames straight to their
 * final name, and Vault's own process never writes a picture file
 * (lib/picture-file.js; ESET's ransomware shield flagged Vault.exe for writing
 * thumbnails in a burst). Checks that:
 *  - a cover and a hover frame are made with ffmpeg given the final path, and
 *    no fs write by this process touches a picture under the thumbs folder
 *    (real ffmpeg; skipped where there is none);
 *  - the pictures are the same bytes the old pipe gave;
 *  - a failed render, a timed-out one, and a file ffmpeg cannot read leave no
 *    file and no thumbnail_path, and the failure counts as before;
 *  - a tile asking while ffmpeg writes gets "pending", never half a picture;
 *    a half-written file left by a hard kill is not taken for a thumbnail;
 *  - nobody in lib/thumbnails.js (or the studio covers) writes a picture file
 *    directly again (source guard).
 * The password-locked library (pipe + secure store) is checked in
 * thumb-secure.test.js.
 */

require('./helpers/no-real-lm');   // never the user's own LM Studio
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-thumbffw-'));
const media = path.join(tmp, 'média files');          // a space and a non-ASCII letter
const thumbsDir = path.join(tmp, 'thumbs dir é');
fs.mkdirSync(media);
process.env.VAULT_DB = path.join(tmp, 'library.db');
process.env.VAULT_SETTINGS_FILE = path.join(tmp, 'settings.json');
process.env.VAULT_TRASH = path.join(tmp, 'trash');
process.env.VAULT_THUMBS = thumbsDir;
process.env.VAULT_OFFLINE = '1';
delete process.env.VAULT_DB_PASSWORD;

const db = require('../lib/database');
const proc = require('../lib/proc');
const thumbnails = require('../lib/thumbnails');
const pictureFile = require('../lib/picture-file');
const ts = require('../lib/thumb-settings');
const locate = require('../lib/ffmpeg-locate');
const { fakeJpeg, fakeRenderer } = require('./helpers/fake-render');
const { watchPictureWrites } = require('./helpers/picture-write-spy');

const FF = locate.resolve('ffmpeg');
const noFfmpeg = spawnSync(FF, ['-version'], { windowsHide: true }).status !== 0 && 'ffmpeg not available';

let seq = 0;
function addRow(name, type, dur, content) {
  const fp = path.join(media, name);
  if (content !== undefined) fs.writeFileSync(fp, content);
  return Number(db.get().prepare('INSERT INTO media (filepath, filename, media_type, duration_seconds, filesize_bytes, art_stream) VALUES (?, ?, ?, ?, 4, -1)')
    .run(fp, name, type, dur).lastInsertRowid);
}
function setSettings(patch) {
  const prev = ts.get();
  const r = ts.update(patch);
  assert.ok(!r.error, r.error);
  thumbnails.settingsChanged(prev, r.value);
}
async function idle() {
  for (let i = 0; i < 300; i++) {
    const q = thumbnails._queueForTest();
    if (q.jobs.size === 0 && q.running === 0) return;
    await new Promise(r => setTimeout(r, 10));
  }
  throw new Error('queue never drained');
}
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const waitFor = async (fn) => { for (let i = 0; i < 300 && !fn(); i++) await new Promise(r => setTimeout(r, 10)); assert.ok(fn(), 'condition never met'); };

test.before(() => {
  db.init();
  setSettings({ make: 'all', keep: 'keep', hover: true, inside: false });
});

test.after(() => {
  thumbnails._setRenderer();
  thumbnails._setArtProber();
  db.close();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
});

test('plain library: ffmpeg writes the cover and a hover frame to their final names, Vault writes no picture', { skip: noFfmpeg }, async () => {
  const name = 'clip ü 1.mp4';
  const r = spawnSync(FF, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=480x270:r=10:d=6',
    '-pix_fmt', 'yuv420p', path.join(media, name)], { windowsHide: true });
  assert.strictEqual(r.status, 0, String(r.stderr));
  const id = addRow(name, 'video', 6);

  const calls = [];
  const origRun = proc.run;
  const origBuf = proc.runBuffer;
  proc.run = (cmd, args, o) => { calls.push({ cmd, args: [...args] }); return origRun(cmd, args, o); };
  proc.runBuffer = (cmd, args, o) => { calls.push({ cmd, args: [...args], pipe: true }); return origBuf(cmd, args, o); };
  const spy = watchPictureWrites(thumbsDir);
  let scrub;
  try {
    assert.strictEqual(await thumbnails.ensureThumbnail(db.getById(id)), true);
    scrub = await thumbnails.lookupScrub(db.getById(id), 2);
  } finally {
    spy.stop();
    proc.run = origRun;
    proc.runBuffer = origBuf;
  }
  assert.deepStrictEqual(spy.hits, [], 'Vault itself wrote a picture file');

  const cover = thumbnails.coverPath(id);
  const frame = thumbnails.scrubPath(id, 2);
  const ff = calls.filter(c => /ffmpeg/i.test(path.basename(c.cmd)));
  assert.strictEqual(ff.length, 2, JSON.stringify(calls));
  assert.ok(ff.every(c => !c.pipe && !c.args.includes('pipe:1')), 'no picture came over the pipe');
  assert.strictEqual(ff[0].args.at(-1), cover, 'ffmpeg was given the cover path');
  assert.strictEqual(ff[1].args.at(-1), frame, 'ffmpeg was given the frame path');
  for (const c of ff) {
    assert.ok(c.args.includes('-y'), 'overwrites in place');
    assert.deepStrictEqual(c.args.slice(-7, -1), ['-c:v', 'mjpeg', '-f', 'image2', '-update', '1']);
  }

  assert.ok(pictureFile.isCompleteJpeg(cover));
  assert.ok(pictureFile.isCompleteJpeg(frame));
  assert.strictEqual(db.getById(id).thumbnail_path, cover);
  assert.deepStrictEqual(scrub, { type: 'file', path: frame });
  const hit = thumbnails.lookupThumb(db.getById(id));
  assert.deepStrictEqual(hit, { type: 'file', path: cover });

  // The same bytes the pipe gave before (same args, other output).
  const args = ff[0].args.slice(0, -7);
  const piped = spawnSync(FF, [...args, '-f', 'image2pipe', '-c:v', 'mjpeg', 'pipe:1'], { windowsHide: true, maxBuffer: 16 << 20 });
  assert.strictEqual(piped.status, 0);
  assert.ok(piped.stdout.equals(fs.readFileSync(cover)), 'cover bytes match the old pipe output');
});

test('a file ffmpeg cannot read leaves no picture and no thumbnail_path', { skip: noFfmpeg }, async () => {
  const id = addRow('broken.mp4', 'video', 10, 'this is not a video');
  assert.strictEqual(await thumbnails.ensureThumbnail(db.getById(id)), false);
  assert.ok(!fs.existsSync(thumbnails.coverPath(id)));
  assert.strictEqual(db.getById(id).thumbnail_path, null);
});

test('failed and timed-out renders: the half-written file goes, no thumbnail_path, the failure counts', async () => {
  const failId = addRow('fail.mp4', 'video', 60, 'data');
  const slowId = addRow('slow.mp4', 'video', 60, 'data');
  thumbnails._setRenderer(async (spec) => {
    assert.ok(spec.out, 'a plain library hands ffmpeg the final path');
    fs.writeFileSync(spec.out, Buffer.from([0xFF, 0xD8, 1, 2, 3]));   // ffmpeg got this far
    if (spec.row.id === slowId) throw Object.assign(new Error('Command failed: ffmpeg'), { killed: true, signal: 'SIGTERM' });
    return false;                                                        // ffmpeg exited with an error
  });
  try {
    for (const id of [failId, slowId]) {
      for (let attempt = 1; attempt <= 2; attempt++) {
        assert.strictEqual(thumbnails.enqueueThumbnail(db.getById(id)), 'pending');
        await idle();
        assert.ok(!fs.existsSync(thumbnails.coverPath(id)), `no broken file left (#${id}, try ${attempt})`);
        assert.strictEqual(db.getById(id).thumbnail_path, null);
      }
      assert.strictEqual(thumbnails.isThumbSkipped(id), true, 'failures counted as before');
      assert.strictEqual(thumbnails.lookupThumb(db.getById(id)).type, 'missing', 'and not asked again');
    }
  } finally {
    thumbnails._setRenderer();
  }
});

test('a tile asking while ffmpeg writes gets pending, never half a picture', async () => {
  const id = addRow('busy.mp4', 'video', 60, 'data');
  const gate = deferred();
  thumbnails._setRenderer(async (spec) => {
    fs.writeFileSync(spec.out, Buffer.from([0xFF, 0xD8, 9, 9]));        // half written
    await gate.promise;
    fs.writeFileSync(spec.out, fakeJpeg(`cover ${spec.row.id}`));        // ffmpeg finishes
    return true;
  });
  try {
    assert.strictEqual(thumbnails.lookupThumb(db.getById(id)).type, 'pending');
    await waitFor(() => fs.existsSync(thumbnails.coverPath(id)));
    // The file is on disk, half written: still pending, not counted anywhere.
    assert.strictEqual(thumbnails.lookupThumb(db.getById(id)).type, 'pending');
    assert.strictEqual(thumbnails.peekThumbnail(db.getById(id)), null);
    assert.strictEqual(db.getById(id).thumbnail_path, null);
    const space = await thumbnails.spaceUsed();
    assert.strictEqual(space.covers.count, fs.readdirSync(thumbsDir).filter(n => /^\d+\.jpg$/.test(n)).length - 1,
      'the file being written is not counted');
    gate.resolve();
    await idle();
    const hit = thumbnails.lookupThumb(db.getById(id));
    assert.deepStrictEqual(hit, { type: 'file', path: thumbnails.coverPath(id) });
    assert.strictEqual(db.getById(id).thumbnail_path, thumbnails.coverPath(id));
  } finally {
    thumbnails._setRenderer();
  }
});

test('hover frame: a second ask during the write waits for the same ffmpeg run', async () => {
  const id = addRow('hover.mp4', 'video', 60, 'data');
  const gate = deferred();
  let runs = 0;
  thumbnails._setRenderer(async (spec) => {
    runs++;
    fs.writeFileSync(spec.out, Buffer.from([0xFF, 0xD8, 7]));
    await gate.promise;
    fs.writeFileSync(spec.out, fakeJpeg(`scrub ${spec.idx}`));
    return true;
  });
  try {
    const p1 = thumbnails.lookupScrub(db.getById(id), 1);
    await waitFor(() => fs.existsSync(thumbnails.scrubPath(id, 1)));
    let early = null;
    const p2 = thumbnails.lookupScrub(db.getById(id), 1).then(r => { early = r; return r; });
    await new Promise(r => setTimeout(r, 30));
    assert.strictEqual(early, null, 'not answered with the half-written frame');
    gate.resolve();
    const [a, b] = await Promise.all([p1, p2]);
    assert.deepStrictEqual(a, { type: 'file', path: thumbnails.scrubPath(id, 1) });
    assert.deepStrictEqual(b, a);
    assert.strictEqual(runs, 1);
  } finally {
    thumbnails._setRenderer();
  }
});

test('after a hard kill: a half-written cover or frame on disk is no thumbnail and is made again', async () => {
  const id = addRow('killed.mp4', 'video', 60, 'data');
  fs.mkdirSync(thumbsDir, { recursive: true });
  fs.writeFileSync(thumbnails.coverPath(id), Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 1, 2]));   // cut off
  fs.writeFileSync(thumbnails.scrubPath(id, 0), Buffer.from([0xFF, 0xD8, 3]));
  const outs = [];
  thumbnails._setRenderer(fakeRenderer(async (spec) => { outs.push(spec.out); return `${spec.kind} ${spec.row.id}`; }));
  try {
    assert.strictEqual(thumbnails.peekThumbnail(db.getById(id)), null, 'not adopted');
    assert.strictEqual(thumbnails.lookupThumb(db.getById(id)).type, 'pending');
    await idle();
    assert.ok(pictureFile.isCompleteJpeg(thumbnails.coverPath(id)), 'overwritten by the next render');
    assert.deepStrictEqual(thumbnails.lookupThumb(db.getById(id)), { type: 'file', path: thumbnails.coverPath(id) });
    const s = await thumbnails.lookupScrub(db.getById(id), 0);
    assert.deepStrictEqual(s, { type: 'file', path: thumbnails.scrubPath(id, 0) });
    assert.deepStrictEqual(outs, [thumbnails.coverPath(id), thumbnails.scrubPath(id, 0)]);
  } finally {
    thumbnails._setRenderer();
  }
});

test('a render that ends after the library turned locked leaves no file behind', async () => {
  const id = addRow('lockmid.mp4', 'video', 60, 'data');
  const gate = deferred();
  thumbnails._setRenderer(async (spec) => {
    await gate.promise;
    fs.writeFileSync(spec.out, fakeJpeg('late'));
    return true;
  });
  try {
    assert.strictEqual(thumbnails.enqueueThumbnail(db.getById(id)), 'pending');
    await new Promise(r => setTimeout(r, 20));
    thumbnails.clearMemory();          // what the server does when the vault locks
    gate.resolve();
    await idle();
    await new Promise(r => setTimeout(r, 20));
    assert.ok(!fs.existsSync(thumbnails.coverPath(id)), 'the late file is removed');
    assert.strictEqual(db.getById(id).thumbnail_path, null);
  } finally {
    thumbnails._setRenderer();
  }
});

test('picture-file: whole, half-written and missing files; ffmpeg copies Vault-made JPEG bytes unchanged', { skip: noFfmpeg }, async () => {
  const dir = path.join(tmp, 'pf é');
  fs.mkdirSync(dir);
  const whole = fakeJpeg('x');
  fs.writeFileSync(path.join(dir, 'w.jpg'), whole);
  fs.writeFileSync(path.join(dir, 'h.jpg'), whole.subarray(0, 3));
  assert.strictEqual(pictureFile.isCompleteJpeg(path.join(dir, 'w.jpg')), true);
  assert.strictEqual(pictureFile.isCompleteJpeg(path.join(dir, 'h.jpg')), false);
  assert.strictEqual(pictureFile.isCompleteJpeg(path.join(dir, 'none.jpg')), false);
  pictureFile.removeIfBroken(path.join(dir, 'h.jpg'));
  pictureFile.removeIfBroken(path.join(dir, 'w.jpg'));
  assert.ok(!fs.existsSync(path.join(dir, 'h.jpg')));
  assert.ok(fs.existsSync(path.join(dir, 'w.jpg')));

  const { encodeJpeg } = require('../lib/faces/jpeg');
  const data = new Uint8Array(64 * 48 * 3).fill(120);
  const jpeg = encodeJpeg({ width: 64, height: 48, data }, 85);
  const dest = path.join(dir, '7 % ü.jpg');
  const spy = watchPictureWrites(dir);
  try { await pictureFile.writeJpeg(jpeg, dest); } finally { spy.stop(); }
  assert.deepStrictEqual(spy.hits, []);
  assert.ok(fs.readFileSync(dest).equals(jpeg), 'byte for byte');
  await assert.rejects(pictureFile.writeJpeg(Buffer.from('not a jpeg'), path.join(dir, 'n.jpg')));
  assert.ok(!fs.existsSync(path.join(dir, 'n.jpg')));
});

test('source guard: thumbnails, people pictures and studio covers never write a picture file themselves', () => {
  const strip = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  const writes = /\b(writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|copyFileSync|copyFile|renameSync|rename|cpSync)\s*\(/;
  for (const rel of ['lib/thumbnails.js', 'lib/faces/pack-pictures.js']) {
    const lines = strip(fs.readFileSync(path.join(__dirname, '..', rel), 'utf8')).split(/\r?\n/);
    const hits = lines.map((l, i) => (writes.test(l) ? `${rel}:${i + 1}  ${l.trim()}` : null)).filter(Boolean);
    assert.deepStrictEqual(hits, [], 'picture files are written by ffmpeg (lib/picture-file.js), never by Vault:\n' + hits.join('\n'));
  }
  // lib/picture-file.js: the one exception, a computer with no ffmpeg at all
  // (writeWithoutFfmpeg: the whole file under a .part- name, then renamed),
  // reached only from writeJpeg when the ffmpeg spawn itself failed (ENOENT).
  const pf = strip(fs.readFileSync(path.join(__dirname, '..', 'lib', 'picture-file.js'), 'utf8'));
  const pfHits = pf.split(/\r?\n/).filter(l => writes.test(l)).map(l => l.trim());
  assert.deepStrictEqual(pfHits, ["fs.writeFileSync(part, buf, { flag: 'wx' });", 'fs.renameSync(part, dest);'], 'only the no-ffmpeg fallback writes');
  const fb = pf.slice(pf.indexOf('function writeWithoutFfmpeg'));
  assert.ok(fb.indexOf("fs.writeFileSync(part, buf, { flag: 'wx' });") > 0 && fb.indexOf('fs.renameSync(part, dest);') > 0, 'both inside writeWithoutFfmpeg');
  assert.match(fb, /const part = `\$\{dest\}\.part-/, 'written under a .part- name first');
  const calls = pf.match(/writeWithoutFfmpeg\(buf, dest\);/g) || [];
  assert.strictEqual(calls.length, 1, 'called from one place');
  assert.match(pf, /if \(ffmpegMissing\(err\)\) \{\s*\n\s*writeWithoutFfmpeg\(buf, dest\);/, 'only when ffmpeg could not be started');
  assert.match(pf, /err\.code === 'ENOENT' && typeof err\.syscall === 'string' && err\.syscall\.startsWith\('spawn'\)/);
  // Studio covers: the plain file comes from pictureFile.writeJpeg only. The one
  // rename is a replacement's whole new picture (<id>.jpg.part-...) taking the
  // old photo's place (security review pass 6, finding 35); a new studio's
  // cover (all Import from Stash sets) is written straight, no rename.
  const studios = strip(fs.readFileSync(path.join(__dirname, '..', 'lib', 'studios.js'), 'utf8'));
  const put = studios.slice(studios.indexOf('async function putCover'), studios.indexOf('function getCover'));
  assert.ok(put.length > 100, 'found putCover');
  assert.match(put, /pictureFile\.writeJpeg\(/);
  const renames = put.split(/\r?\n/).filter(l => writes.test(l));
  assert.deepStrictEqual(renames.map(l => l.trim()), ['fs.renameSync(part, dest);'], 'only the replacement rename');
  // The plain renderer hands ffmpeg the file (absolute); the pipe stays for memory and the encrypted store only.
  const t = strip(fs.readFileSync(path.join(__dirname, '..', 'lib', 'thumbnails.js'), 'utf8'));
  assert.match(t, /pictureFile\.JPEG_FILE_OUT, path\.resolve\(spec\.out\)/);
});

test('a relative thumbnails folder that starts with "-" is never read by ffmpeg as an option (review pass 6, finding 39)', async () => {
  const cwd = process.cwd();
  const config = require('../config');
  const keepDir = config.paths.thumbnailDir;
  const { encodeJpeg } = require('../lib/faces/jpeg');
  const jpeg = encodeJpeg({ width: 16, height: 16, data: new Uint8Array(16 * 16 * 3).fill(60) }, 85);
  const id = addRow('dash.mp4', 'video', 60, 'data');
  const origRun = proc.run;
  const seen = [];
  process.chdir(tmp);
  try {
    // The copy writer (studio covers, people pictures).
    fs.mkdirSync('-rel thumbs', { recursive: true });
    await pictureFile.writeJpeg(jpeg, path.join('-rel thumbs', '1.jpg'));
    assert.ok(fs.readFileSync(path.join(tmp, '-rel thumbs', '1.jpg')).equals(jpeg));
    // The thumbnail renderer: ffmpeg is handed an absolute output path.
    config.paths.thumbnailDir = '-rel thumbs';
    proc.run = async (cmd, args) => { seen.push(args); throw new Error('stopped by the test'); };
    await thumbnails.ensureThumbnail(db.getById(id));
  } finally {
    proc.run = origRun;
    config.paths.thumbnailDir = keepDir;
    process.chdir(cwd);
  }
  assert.strictEqual(seen.length, 1);
  const out = seen[0].at(-1);
  assert.ok(path.isAbsolute(out), out);
  assert.strictEqual(out, path.join(tmp, '-rel thumbs', `${id}.jpg`));
});
