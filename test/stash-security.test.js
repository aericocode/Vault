/**
 * Import from Stash against hostile input (security review, 2026-12-08).
 * A Stash database or backup may come from someone else: every string,
 * number, picture and zip entry in it is the other person's. These tests
 * build such files and check what Vault does with them:
 *   - a deflate bomb in a backup: refused before the disk fills; a zip whose
 *     entry inflates past the size it declares: refused; the temp folder goes
 *   - a config.yml beside a picked database naming a \\server\share blobs
 *     folder: never looked at (Windows would send the user's sign-in there)
 *   - a hostile schema: a view or a virtual table where a table should be, a
 *     __proto__ column; the connection runs with trusted_schema off
 *   - huge values and floods (3 MB details, 20,000 markers, 6,000 tags, absurd
 *     counts and resume points): cut, so no note can outgrow what the notes
 *     editor can save, and no count goes wild
 *   - too many rows or scenes: refused in plain words while reading
 *   - a picture blob over the cap in the database: never read into memory
 *   - picture bombs (a PNG / JPEG / WebP that says it is 40,000 pixels wide):
 *     ffmpeg never sees them, for people and for studio pictures
 *   - temp folders an import left behind (Vault stopped mid-import) are swept
 */

'use strict';

require('./helpers/no-real-lm');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-stash-security-'));
process.env.VAULT_DB = path.join(tmp, 'library.db');
process.env.VAULT_SETTINGS_FILE = path.join(tmp, 'settings.json');
process.env.VAULT_THUMBS = path.join(tmp, 'thumbs');
process.env.VAULT_OFFLINE = '1';
delete process.env.VAULT_DB_PASSWORD;

const db = require('../lib/database');
const job = require('../lib/stash/job');
const people = require('../lib/stash/people');
const source = require('../lib/stash/source');
const read = require('../lib/stash/read');
const decide = require('../lib/stash/decide');
const picture = require('../lib/stash/picture');
const { makeStash, makeZip } = require('./helpers/stash-fixture');
const { encodeJpeg } = require('../lib/faces/jpeg');

const covers = [];
const decodes = [];
test.before(() => {
  db.init();
  job._setForTest({ tempRoot: tmp, coverWriter: async (id, buf, type) => { covers.push({ id, type }); } });
  job.setPeopleHandler(people.importPeople);
  people._setForTest({ decode: async (buf, format) => { decodes.push(format); return encodeJpeg({ width: 8, height: 8, data: new Uint8Array(192) }, 90); } });
});
test.after(async () => {
  await job.close();
  db.close();
  require('./helpers/stash-fixture').cleanTemp(tmp)
});

let n = 0;
const dir = () => { const d = path.join(tmp, `d${++n}`); fs.mkdirSync(d, { recursive: true }); return d; };
const tempLeft = (root) => fs.readdirSync(root).filter((x) => x.startsWith('vault-stash-'));

/** A Stash library with its own identity, and a Vault file it matches by path. */
let sn = 0;
function newStash(file) {
  const s = makeStash(file);
  const folderPath = `D:\\Sec${++sn}`;
  const fo = s.folder(folderPath);
  s.db.prepare('UPDATE folders SET created_at = ? WHERE id = ?').run(`2026-01-01T00:00:00Z#sec${sn}`, fo);
  s.matched = (name) => {
    const fp = `${folderPath}\\${name}`;
    const mediaId = Number(db.get().prepare("INSERT INTO media (filepath, filename, media_type, filesize_bytes) VALUES (?, ?, 'video', 1000)")
      .run(fp, name).lastInsertRowid);
    return { fileId: s.file(fo, name, 1000), mediaId };
  };
  return s;
}

async function lookAt(file) {
  await job.open({ file });
  await job._waitForTest();
  return job.status();
}
async function addAll() {
  job.apply({});
  await job._waitForTest();
  const st = job.status();
  assert.strictEqual(st.state, 'done', JSON.stringify(st.error));
  return st.result;
}

/* ── pictures that say they are huge ───────────────────────────────────── */

function pngClaiming(w, h) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0); ihdr.write('IHDR', 4, 'latin1');
  ihdr.writeUInt32BE(w, 8); ihdr.writeUInt32BE(h, 12); ihdr[16] = 8; ihdr[17] = 2;
  ihdr.writeUInt32BE(zlib.crc32(ihdr.subarray(4, 21)), 21);
  // One IDAT of zeros that would inflate to the whole frame: what a real bomb carries (cut short here).
  const idat = zlib.deflateSync(Buffer.alloc(1024 * 1024));
  const chunk = Buffer.alloc(12 + idat.length);
  chunk.writeUInt32BE(idat.length, 0); chunk.write('IDAT', 4, 'latin1'); idat.copy(chunk, 8);
  chunk.writeUInt32BE(zlib.crc32(chunk.subarray(4, 8 + idat.length)), 8 + idat.length);
  return Buffer.concat([sig, ihdr, chunk]);
}
const smallJpeg = () => encodeJpeg({ width: 40, height: 30, data: new Uint8Array(40 * 30 * 3) }, 90);
/** Insert a segment (marker + payload) right after SOI. */
const withSegment = (jpeg, marker, payload) => {
  const seg = Buffer.alloc(4 + payload.length);
  seg[0] = 0xff; seg[1] = marker; seg.writeUInt16BE(payload.length + 2, 2); payload.copy(seg, 4);
  return Buffer.concat([jpeg.subarray(0, 2), seg, jpeg.subarray(2)]);
};
const HUGE_SOF = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, 0x9c, 0x40, 0x9c, 0x40, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01]); // 40000 x 40000

test('picture header check: real pictures pass; pictures that say they are huge, or say nothing, do not', () => {
  assert.strictEqual(picture.usableFormat(smallJpeg()), 'jpeg');
  assert.strictEqual(picture.usableFormat(pngClaiming(640, 480)), 'png');
  assert.strictEqual(picture.usableFormat(pngClaiming(40000, 40000)), null, 'PNG bomb');
  assert.strictEqual(picture.usableFormat(pngClaiming(16384, 16384)), null, 'within a side, too many pixels');
  // EXIF / ICC style APP1 noise that happens to hold FF C0 and huge numbers: skipped whole, as ffmpeg skips it.
  assert.strictEqual(picture.usableFormat(withSegment(smallJpeg(), 0xe1, Buffer.concat([Buffer.from('Exif\0\0'), HUGE_SOF, Buffer.alloc(200, 0xff)]))), 'jpeg');
  // A frame header hidden in the bytes after a quantization table (ffmpeg looks for the next FF there): counted.
  const dqt = Buffer.concat([Buffer.alloc(65, 1), HUGE_SOF]);
  assert.strictEqual(picture.usableFormat(withSegment(smallJpeg(), 0xdb, dqt)), null, 'hidden frame header');
  // A second frame header after the image (ffmpeg would read it too).
  assert.strictEqual(picture.usableFormat(Buffer.concat([smallJpeg(), HUGE_SOF])), null, 'second frame');
  assert.strictEqual(picture.usableFormat(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xd9])), null, 'no frame at all');
  assert.strictEqual(picture.usableFormat(Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11])), null, 'frame header cut off');
  // WebP: VP8X canvas and a VP8L frame.
  const webp = (chunks) => {
    const body = Buffer.concat(chunks);
    const head = Buffer.alloc(12); head.write('RIFF', 0, 'latin1'); head.writeUInt32LE(body.length + 4, 4); head.write('WEBP', 8, 'latin1');
    return Buffer.concat([head, body]);
  };
  const chunk = (id, data) => { const h = Buffer.alloc(8); h.write(id, 0, 'latin1'); h.writeUInt32LE(data.length, 4); return Buffer.concat([h, data, Buffer.alloc(data.length & 1)]); };
  const vp8x = (w, h) => { const d = Buffer.alloc(10); d.writeUIntLE(w - 1, 4, 3); d.writeUIntLE(h - 1, 7, 3); return chunk('VP8X', d); };
  const vp8l = (w, h) => { const d = Buffer.alloc(5); d[0] = 0x2f; d.writeUInt32LE(((w - 1) & 0x3fff) | (((h - 1) & 0x3fff) << 14), 1); return chunk('VP8L', d); };
  assert.strictEqual(picture.usableFormat(webp([vp8l(300, 200)])), 'webp');
  assert.strictEqual(picture.usableFormat(webp([vp8x(300, 200), vp8l(300, 200)])), 'webp');
  assert.strictEqual(picture.usableFormat(webp([vp8x(20000, 20000), vp8l(300, 200)])), null, 'huge canvas');
  assert.strictEqual(picture.usableFormat(webp([vp8l(16384, 16384)])), null, 'huge frame');
  assert.strictEqual(picture.usableFormat(Buffer.from('not a picture at all')), null);
});

test('picture bombs from Stash never reach ffmpeg: a person\'s picture and a studio\'s picture', async () => {
  const file = path.join(dir(), 'stash-go.sqlite');
  const s = newStash(file);
  const bomb = 'b'.repeat(32);
  const good = 'c'.repeat(32);
  s.blob(bomb, pngClaiming(40000, 40000));
  s.blob(good, smallJpeg());
  const pBomb = s.performer({ name: 'Bomb Person', image_blob: bomb });
  const pGood = s.performer({ name: 'Good Person', image_blob: good });
  const stBomb = s.studio({ name: 'Bomb Studio', image_blob: bomb });
  const a = s.matched('a.mp4');
  const b = s.matched('b.mp4');
  s.scene({ title: 'A', performers: [pBomb], studio_id: stBomb }, [a.fileId]);
  s.scene({ title: 'B', performers: [pGood] }, [b.fileId]);
  s.close();
  covers.length = 0;
  decodes.length = 0;
  assert.strictEqual((await lookAt(file)).state, 'ready');
  const r = await addAll();
  assert.deepStrictEqual(decodes, ['jpeg'], 'only the real picture was decoded');
  assert.deepStrictEqual([r.people.pictures.added, r.people.pictures.failed], [1, 1]);
  assert.deepStrictEqual(covers, [], 'the studio bomb never reached the cover upload');
  assert.strictEqual(r.studios.picturesFailed, 1);
  await job.close();
});

/* ── backups ───────────────────────────────────────────────────────────── */

test('backup: a deflate bomb is refused before it fills the disk; an entry that inflates past its size is refused; no temp folder stays', async () => {
  const d = dir();
  const root = dir();
  // 12 MB of zeros deflate to a few KB: the zip is tiny, the database would not be.
  const bombZip = path.join(d, 'bomb.zip');
  makeZip(bombZip, [{ name: 'stash-go.sqlite', data: Buffer.alloc(12 * 1024 * 1024) }]);
  assert.ok(fs.statSync(bombZip).size < 100 * 1024);
  await assert.rejects(source.openSource(bombZip, { tempRoot: root, zipLimits: { freeBytes: () => 8 * 1024 * 1024, minFreeBytes: 0 } }),
    (err) => err.code === 'STASH_ZIP_NO_ROOM' && !/[\\/]/.test(err.message));
  assert.deepStrictEqual(tempLeft(root), []);
  // Room enough (the real free space of this disk): the same bytes are written and then refused as not SQLite.
  await assert.rejects(source.openSource(bombZip, { tempRoot: root, zipLimits: { minFreeBytes: 0 } }), { code: 'STASH_NOT_STASH' });
  assert.deepStrictEqual(tempLeft(root), []);

  // A lie: the directory says 1,000 bytes, the deflate stream holds 5 MB.
  const lieZip = path.join(d, 'lie.zip');
  makeZip(lieZip, [{ name: 'stash-go.sqlite', data: Buffer.alloc(5 * 1024 * 1024) }]);
  const buf = fs.readFileSync(lieZip);
  const cen = buf.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  buf.writeUInt32LE(1000, cen + 24);
  buf.writeUInt32LE(1000, 22);
  fs.writeFileSync(lieZip, buf);
  await assert.rejects(source.openSource(lieZip, { tempRoot: root }), { code: 'STASH_ZIP_TOO_BIG' });
  assert.deepStrictEqual(tempLeft(root), []);
});

test('backup: temp folders an import left behind are swept after a day; a fresh one (another Vault importing) is kept', async () => {
  const d = dir();
  const root = dir();
  const old = path.join(root, 'vault-stash-old123');
  const fresh = path.join(root, 'vault-stash-new456');
  const other = path.join(root, 'something-else');
  for (const p of [old, fresh, other]) { fs.mkdirSync(p); fs.writeFileSync(path.join(p, 'stash.sqlite'), 'x'); }
  const twoDays = new Date(Date.now() - 2 * 24 * 3600 * 1000);
  fs.utimesSync(old, twoDays, twoDays);
  fs.utimesSync(other, twoDays, twoDays);
  const dbFile = path.join(d, 'stash-go.sqlite');
  const s = makeStash(dbFile); s.close();
  const zipFile = path.join(d, 'backup.zip');
  makeZip(zipFile, [{ name: 'stash-go.sqlite', data: fs.readFileSync(dbFile) }]);
  const src = await source.openSource(zipFile, { tempRoot: root });
  try {
    assert.ok(!fs.existsSync(old), 'the day-old leftover is gone');
    assert.ok(fs.existsSync(fresh), 'a fresh one is kept');
    assert.ok(fs.existsSync(other), 'nothing else is touched');
  } finally { src.close(); }
  assert.deepStrictEqual(tempLeft(root), ['vault-stash-new456'], 'this import\'s own folder went on close');
});

/* ── a config.yml beside a picked database ─────────────────────────────── */

test('a config.yml beside a picked database: a \\\\server\\share blobs folder is never looked at (NTLM)', async () => {
  // Rules first.
  assert.strictEqual(source.safeBesideBlobsPath('\\\\192.0.2.1\\share\\blobs', 'C:\\Users\\me\\Downloads\\stash-go.sqlite'), null);
  assert.strictEqual(source.safeBesideBlobsPath('//192.0.2.1/share/blobs', 'C:\\x\\stash-go.sqlite'), null);
  assert.strictEqual(source.safeBesideBlobsPath('\\\\.\\PhysicalDrive0', 'C:\\x\\stash-go.sqlite'), null);
  assert.strictEqual(source.safeBesideBlobsPath('\\\\?\\C:\\blobs', '\\\\?\\C:\\x\\stash-go.sqlite'), null);
  assert.strictEqual(source.safeBesideBlobsPath('\\\\NAS\\stash\\blobs', '\\\\nas\\stash\\stash-go.sqlite'), '\\\\NAS\\stash\\blobs', 'same server as the database: the user opened it there');
  assert.strictEqual(source.safeBesideBlobsPath('D:\\Stash\\blobs', 'C:\\x\\stash-go.sqlite'), 'D:\\Stash\\blobs');

  const d = dir();
  const file = path.join(d, 'stash-go.sqlite');
  const s = makeStash(file);
  s.performer({ name: 'P', image_blob: 'd'.repeat(32) });
  s.close();
  fs.writeFileSync(path.join(d, 'config.yml'), 'blobs_path: \\\\192.0.2.1\\share\\blobs\nblobs_storage: FILESYSTEM\n');
  const touched = [];
  const net = (p) => /^[\\/]{2}/.test(String(p));
  const realStat = fs.statSync;
  const realLstat = fs.promises.lstat;
  const realRead = fs.promises.readFile;
  fs.statSync = function (p, ...a) { if (net(p)) { touched.push(String(p)); throw new Error('no network in tests'); } return realStat.call(this, p, ...a); };
  fs.promises.lstat = async (p, ...a) => { if (net(p)) { touched.push(String(p)); throw new Error('no network in tests'); } return realLstat(p, ...a); };
  fs.promises.readFile = async (p, ...a) => { if (net(p)) { touched.push(String(p)); throw new Error('no network in tests'); } return realRead(p, ...a); };
  let src;
  try {
    src = await source.openSource(file, { tempRoot: tmp });
    assert.strictEqual(await src.blobs.read('d'.repeat(32)), null);
  } finally {
    fs.statSync = realStat;
    fs.promises.lstat = realLstat;
    fs.promises.readFile = realRead;
    if (src) src.close();
  }
  assert.deepStrictEqual(touched, [], 'no network path was opened');
});

test('paths from Stash: only plain absolute paths, and shares only on a server Vault already uses (lib/stash/paths.js)', () => {
  const { lookablePath, uncHost } = require('../lib/stash/paths');
  const win = (p, hosts = []) => lookablePath(p, { platform: 'win32', hosts: new Set(hosts) });
  assert.strictEqual(win('D:\\Media\\a.mp4'), true);
  assert.strictEqual(win('D:/Media/a.mp4'), true);
  assert.strictEqual(win('\\\\192.0.2.1\\share\\a.mp4'), false, 'a server Vault does not use');
  assert.strictEqual(win('//192.0.2.1/share/a.mp4'), false);
  assert.strictEqual(win('\\\\nas\\media\\a.mp4', ['nas']), true, 'the NAS Vault already reads');
  assert.strictEqual(win('\\\\NAS\\media\\a.mp4', [uncHost('\\\\nas\\other')]), true);
  assert.strictEqual(win('\\\\nas'), false, 'a server with no share');
  for (const bad of ['\\\\.\\pipe\\x', '\\\\?\\C:\\a.mp4', '\\\\.\\PhysicalDrive0', 'D:\\Media\\..\\..\\Users\\me\\a.jpg',
    'D:\\Media\\.\\a.mp4', 'D:\\Media\\a.mp4:secret', 'D:\\Media\\CON', 'D:\\Media\\nul.mp4', 'D:\\Media\\com1.txt',
    'D:\\Media\\a.mp4.', 'D:\\Media\\a.mp4 ', 'Media\\a.mp4', 'D:a.mp4', 'D:\\a\u0000.mp4', '', null]) {
    assert.strictEqual(win(bad, ['.', '?']), false, String(bad));
  }
  const nix = (p) => lookablePath(p, { platform: 'linux' });
  assert.strictEqual(nix('/home/me/a.mp4'), true);
  for (const bad of ['/proc/self/environ', '/dev/zero', '/sys/x', '/home/me/../../etc/passwd', 'relative/a.mp4', '/a//b']) {
    assert.strictEqual(nix(bad), false, bad);
  }
});

/* ── hostile schemas ───────────────────────────────────────────────────── */

test('hostile schema: a view where scenes should be is not Stash; a virtual table is never read; __proto__ columns pollute nothing; trusted_schema is off', async () => {
  const Database = require('better-sqlite3');
  // scenes as a view
  const f1 = path.join(dir(), 'view.sqlite');
  makeStash(f1).close();
  let raw = new Database(f1);
  raw.exec('DROP TABLE scenes; CREATE VIEW scenes AS SELECT 1 AS id, randomblob(10) AS title;');
  raw.close();
  await assert.rejects(source.openSource(f1, { tempRoot: tmp }), { code: 'STASH_NOT_STASH' });

  // tags as an FTS5 virtual table, performers with __proto__ / constructor columns
  const f2 = path.join(dir(), 'vtab.sqlite');
  const s = makeStash(f2);
  const t = s.tag('Real tag');
  const fo = s.folder('D:\\V');
  s.scene({ title: 'S', tags: [t] }, [s.file(fo, 'v.mp4', 100)]);
  s.performer({ name: 'Proto' });
  s.close();
  raw = new Database(f2);
  raw.exec(`DROP TABLE tags; CREATE VIRTUAL TABLE tags USING fts5(id, name, sort_name); INSERT INTO tags VALUES (1, 'From the virtual table', NULL);
    ALTER TABLE performers ADD COLUMN "__proto__" TEXT; ALTER TABLE performers ADD COLUMN "constructor" TEXT;
    UPDATE performers SET "__proto__" = 'polluted', "constructor" = 'also';`);
  raw.close();
  const src = await source.openSource(f2, { tempRoot: tmp });
  try {
    assert.strictEqual(src.db.pragma('trusted_schema', { simple: true }), 0);
    assert.strictEqual(source.hasTable(src.db, 'tags'), false, 'a virtual table is not a table');
    assert.strictEqual(source.hasTable(src.db, 'tags_content'), false, 'nor its shadow tables');
    const st = await read.readStash(src.db);
    assert.strictEqual(st.tags.size, 0, 'the virtual table was never read');
    const p = [...st.performers.values()][0];
    assert.strictEqual(p.name, 'Proto');
    assert.strictEqual(({}).polluted, undefined);
    assert.strictEqual(typeof ({}).constructor, 'function');
    const dd = people.personDetails(p);
    assert.strictEqual(dd.name, 'Proto');
  } finally { src.close(); }
});

/* ── huge values, floods, absurd numbers ───────────────────────────────── */

test('huge values and floods are cut: notes stay editable (well under the 2 MB save), counts and resume points stay sane', async () => {
  const file = path.join(dir(), 'stash-go.sqlite');
  const s = newStash(file);
  const a = s.matched('huge.mp4');
  const im = s.matched('huge.jpg');
  let tagIds = [];
  s.db.transaction(() => {
    tagIds = Array.from({ length: 6000 }, (_, i) => s.tag(`tag ${i} ${'t'.repeat(100)}`));
  })();
  const sceneId = s.scene({ title: 'Huge', details: 'x'.repeat(3 * 1024 * 1024), resume_time: 1e300 }, [a.fileId]);
  s.db.transaction(() => {
    const ins = s.db.prepare("INSERT INTO scene_markers (scene_id, title, seconds, end_seconds, primary_tag_id, created_at, updated_at) VALUES (?, ?, ?, NULL, ?, 'x', 'x')");
    for (let i = 0; i < 20000; i++) ins.run(sceneId, `marker ${i}`, i === 0 ? 1e300 : i, tagIds[0]);
    const tg = s.db.prepare('INSERT INTO scenes_tags (scene_id, tag_id) VALUES (?, ?)');
    for (const t of tagIds) tg.run(sceneId, t);
    const vd = s.db.prepare('INSERT INTO scenes_view_dates (scene_id, view_date) VALUES (?, ?)');
    for (let i = 0; i < 50; i++) vd.run(sceneId, '2026-01-01 00:00:00');
  })();
  s.image({ title: 'Img', o_counter: 1e18 }, [im.fileId]);
  s.close();

  const st = await lookAt(file);
  assert.strictEqual(st.state, 'ready', JSON.stringify(st.error));
  await addAll();
  const row = db.get().prepare('SELECT user_notes, last_position, view_count FROM media WHERE id = ?').get(a.mediaId);
  assert.ok(row.user_notes.length < 2 * 1024 * 1024 / 4, `notes JSON is ${row.user_notes.length} characters`);
  const notes = JSON.parse(row.user_notes);
  assert.strictEqual(notes.length, 2, 'details note and tags note');
  for (const nt of notes) assert.ok(nt.text.length <= decide.NOTE_MAX, `a note of ${nt.text.length}`);
  assert.ok(notes[0].text.endsWith('…'));
  assert.ok(row.last_position > 0 && row.last_position <= read.LIMITS.seconds, `resume ${row.last_position}`);
  assert.strictEqual(row.view_count, 50);
  const img = db.get().prepare('SELECT done_count FROM media WHERE id = ?').get(im.mediaId);
  assert.strictEqual(img.done_count, read.LIMITS.count, 'an absurd O count is capped');
  // Run again: the cut notes are the same text, so nothing is added twice.
  await lookAt(file);
  await addAll();
  assert.strictEqual(JSON.parse(db.get().prepare('SELECT user_notes FROM media WHERE id = ?').get(a.mediaId).user_notes).length, 2);
  await job.close();
});

test('reading caps: one text value is cut inside SQLite; a picture blob over the cap is never read', async () => {
  const file = path.join(dir(), 'stash-go.sqlite');
  const s = makeStash(file);
  const fo = s.folder('D:\\Caps');
  s.scene({ title: 't'.repeat(10000), details: 'd'.repeat(500000) }, [s.file(fo, 'c.mp4', 100)]);
  s.db.prepare('INSERT INTO blobs (checksum, blob) VALUES (?, zeroblob(?))').run('e'.repeat(32), source.MAX_BLOB_BYTES + 1);
  s.db.prepare('INSERT INTO blobs (checksum, blob) VALUES (?, ?)').run('f'.repeat(32), 'text, not bytes');
  s.close();
  const src = await source.openSource(file, { tempRoot: tmp });
  try {
    const st = await read.readStash(src.db);
    const it = [...st.items.values()][0];
    assert.strictEqual(it.title.length, read.LIMITS.short);
    assert.strictEqual(it.details.length, read.LIMITS.long);
    assert.strictEqual(await src.blobs.read('e'.repeat(32)), null, 'over the 50 MB cap');
    assert.strictEqual(await src.blobs.read('f'.repeat(32)), null, 'not bytes');
  } finally { src.close(); }
  // The library's identity reads 200 characters of a date, whatever the file holds there.
  const Database = require('better-sqlite3');
  const raw = new Database(file);
  raw.prepare('UPDATE folders SET created_at = ?').run('2026-01-01T00:00:00Z' + 'z'.repeat(5 * 1024 * 1024));
  const k1 = require('../lib/stash/log').sourceKey(raw);
  raw.prepare('UPDATE folders SET created_at = ?').run(('2026-01-01T00:00:00Z' + 'z'.repeat(5 * 1024 * 1024)).slice(0, 200));
  assert.strictEqual(require('../lib/stash/log').sourceKey(raw), k1);
  raw.close();
});

test('a library bigger than any real Stash is refused in plain words while it is read', async () => {
  const file = path.join(dir(), 'stash-go.sqlite');
  const s = makeStash(file);
  const fo = s.folder('D:\\Big');
  s.db.transaction(() => { for (let i = 0; i < 40; i++) s.scene({ title: `s${i}` }, [s.file(fo, `f${i}.mp4`, 100)]); })();
  s.close();
  const saved = { ...read.LIMITS };
  try {
    read.LIMITS.rows = 30;
    let st = await lookAt(file);
    assert.strictEqual(st.state, 'failed');
    assert.deepStrictEqual(st.error, { code: 'STASH_TOO_BIG', message: 'This Stash library is bigger than Vault can import.' });
    read.LIMITS.rows = saved.rows;
    read.LIMITS.items = 10;
    st = await lookAt(file);
    assert.strictEqual(st.error && st.error.code, 'STASH_TOO_BIG');
  } finally {
    Object.assign(read.LIMITS, saved);
    await job.close();
  }
});

test('saved filters: a hostile filter cannot break the Look, plant a sort Vault does not have, or write a page-long reason', () => {
  const { convertFilter, SORTS } = require('../lib/stash/filters');
  const f = (find, obj) => convertFilter({ name: 'F', mode: 'SCENES', findFilter: JSON.stringify(find), objectFilter: JSON.stringify(obj), legacy: false });
  // A sort called constructor / __proto__ is not one of Vault's: the default, never "function Object() ..._desc".
  for (const sort of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
    const r = f({ q: 'beach', sort }, {});
    assert.strictEqual(r.fit, true);
    assert.strictEqual(r.filters.sortValue, 'added_desc', sort);
  }
  assert.ok(Object.values(SORTS).length > 0);
  // A studio rule whose item is null: no crash, a plain reason.
  const nul = f({}, { studios: { modifier: 'INCLUDES', value: { items: [null], depth: 1 } } });
  assert.strictEqual(nul.fit, false);
  assert.strictEqual(nul.reason, 'Vault cannot save a search by a studio Vault cannot name.');
  // Rule names that are Object's own words, and hundreds of unknown rules: a short reason.
  const obj = JSON.parse('{"__proto__": {"x": 1}, "constructor": {"x": 1}}');
  for (let i = 0; i < 300; i++) obj[`rule_${i}_${'z'.repeat(500)}`] = { modifier: 'EQUALS', value: 1 };
  const many = convertFilter({ name: 'F', mode: 'SCENES', findFilter: '{}', objectFilter: JSON.stringify(obj), legacy: false });
  assert.strictEqual(many.fit, false);
  assert.ok(many.reason.length < 800, `reason of ${many.reason.length}`);
  assert.ok(!/native code|object Object/.test(many.reason), many.reason);
  assert.ok(/and more\.$/.test(many.reason), many.reason);
  assert.strictEqual(({}).x, undefined);
});

test('notes: long runs of spaces in Stash fields are joined in one pass (no regex backtracking), with the same text as before', () => {
  const spaces = ' '.repeat(100000);
  const item = {
    title: `T${spaces}x`, code: `C${spaces}y`, director: `D \r\n\r\n  E`, photographer: null, details: null,
    urls: [`u${spaces}`], custom: Array.from({ length: 20 }, (_, i) => ({ field: `f${i}${spaces}`, value: `v${spaces}z` })), markers: [],
  };
  const t = Date.now();
  const note = decide.detailsNote(item, 'file.mp4', new Map());
  assert.ok(Date.now() - t < 1500, `took ${Date.now() - t} ms`);
  assert.ok(note.length <= decide.NOTE_MAX);
  const small = decide.detailsNote({ ...item, title: null, code: null, urls: [], custom: [] }, 'file.mp4', new Map());
  assert.strictEqual(small, 'Director: D E', 'line breaks and the spaces around them become one space');
  // The same answers the old pattern gave, on the shapes it handles.
  const old = (s) => String(s).replace(/\s*[\r\n]+\s*/g, ' ').trim();
  for (const s of ['a  \n  b', 'a\n\nb', '\n a', 'a  \n b', 'a   b', ' \t\r\n x \r\n', 'a\n \n b', '', '\n\n']) {
    const got = decide.detailsNote({ title: null, details: null, code: s, urls: [], custom: [], markers: [] }, 'f.mp4', new Map());
    const want = s ? `Code: ${old(s)}`.trim() : null;
    assert.strictEqual(got, want, JSON.stringify(s));
  }
});

test('notes: a cut note is the same text every time (its hash in the log holds)', () => {
  const item = { title: 'T', details: 'y'.repeat(200000), urls: [], custom: [], markers: [] };
  const one = decide.detailsNote(item, 'file.mp4', new Map());
  const two = decide.detailsNote(item, 'file.mp4', new Map());
  assert.strictEqual(one.length, decide.NOTE_MAX);
  assert.strictEqual(one, two);
});

/* ── the idle WAL copy (source.js fix round) ───────────────────────────── */

/** A Stash database in WAL mode, closed cleanly (no -wal, no -shm). */
function idleWal(file) {
  const s = makeStash(file);
  s.db.pragma('journal_mode = WAL');
  s.scene({ title: 'w' }, [s.file(s.folder('D:\W'), 'w.mp4', 10)]);
  s.close();
  return file;
}

test('idle WAL copy: day-old leftover copies are swept; a failed copy, no room, or a copy that is not a database leave no temp folder and nothing beside the file', async () => {
  const d = dir();
  const root = dir();
  const file = idleWal(path.join(d, 'stash-go.sqlite'));
  const before = fs.readdirSync(d).sort();
  const old = path.join(root, 'vault-stash-leftover');
  fs.mkdirSync(old); fs.writeFileSync(path.join(old, 'stash.sqlite'), 'plain copy');
  const twoDays = new Date(Date.now() - 2 * 24 * 3600 * 1000);
  fs.utimesSync(old, twoDays, twoDays);
  const src = await source.openSource(file, { tempRoot: root });
  try {
    assert.strictEqual(src.copied, true);
    assert.ok(!fs.existsSync(old), 'the day-old copy is gone');
  } finally { src.close(); }
  assert.deepStrictEqual(tempLeft(root), []);
  try {
    source._setForTest({ copyFile: async () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); } });
    await assert.rejects(source.openSource(file, { tempRoot: root }));
    assert.deepStrictEqual(tempLeft(root), [], 'failed copy');
    source._setForTest({ copyFile: async (from, to) => fs.promises.copyFile(from, to), freeBytes: () => 10 });
    await assert.rejects(source.openSource(file, { tempRoot: root }), { code: 'STASH_NO_ROOM' });
    assert.deepStrictEqual(tempLeft(root), [], 'no room');
  } finally { source._resetForTest(); }
  // A hostile file: says SQLite and WAL in its header, garbage after it. Read-only, refused, nothing written anywhere.
  const bad = path.join(d, 'bad.sqlite');
  const head = Buffer.alloc(4096, 0x41);
  Buffer.from('SQLite format 3\u0000', 'latin1').copy(head, 0);
  head[18] = 2; head[19] = 2;
  fs.writeFileSync(bad, head);
  const bytes = fs.readFileSync(bad);
  await assert.rejects(source.openSource(bad, { tempRoot: root }), (e) => e.code === 'STASH_NOT_STASH' || e.code === 'STASH_CANNOT_OPEN');
  assert.ok(fs.readFileSync(bad).equals(bytes), 'the file is never written');
  assert.deepStrictEqual(fs.readdirSync(d).sort(), [...before, 'bad.sqlite'].sort(), 'nothing beside it');
  assert.deepStrictEqual(tempLeft(root), []);
});

test('the Stash routes sweep day-old leftover copies when Vault starts (a copy outlives a Vault that stopped mid-import)', async () => {
  const root = dir();
  const old = path.join(root, 'vault-stash-crashed');
  const fresh = path.join(root, 'vault-stash-live');
  for (const p of [old, fresh]) { fs.mkdirSync(p); fs.writeFileSync(path.join(p, 'stash.sqlite'), 'x'); }
  const twoDays = new Date(Date.now() - 2 * 24 * 3600 * 1000);
  fs.utimesSync(old, twoDays, twoDays);
  require('../server/stash-routes').buildRouter({ tempRoot: root });
  await new Promise((r) => setImmediate(r));
  assert.ok(!fs.existsSync(old));
  assert.ok(fs.existsSync(fresh));
});

test('a -journal left by a Stash that stopped while saving: the message says open Stash once or Download backup, never copy the file alone', async () => {
  const Database = require('better-sqlite3');
  const d = dir();
  const live = path.join(dir(), 'stash-go.sqlite');
  makeStash(live).close();   // rollback journal mode
  // A real hot journal: copy the database and its journal while a write is under way.
  const w = new Database(live);
  w.pragma('cache_size = 1');
  w.exec('BEGIN');
  w.prepare('INSERT INTO tags (name, created_at, updated_at) VALUES (?, ?, ?)').run('x'.repeat(100000), 'now', 'now');
  const file = path.join(d, 'stash-go.sqlite');
  fs.copyFileSync(live, file);
  fs.copyFileSync(`${live}-journal`, `${file}-journal`);
  w.exec('ROLLBACK');
  w.close();
  const before = fs.readdirSync(d).sort();
  let err = null;
  try { (await source.openSource(file, { tempRoot: dir() })).close(); } catch (e) { err = e; }
  assert.ok(err, 'a read-only connection cannot roll the journal back');
  assert.strictEqual(err.code, 'STASH_CANNOT_OPEN');
  assert.strictEqual(err.message, source.MESSAGES.STASH_CANNOT_OPEN_JOURNAL);
  assert.match(err.message, /Open Stash once so it can finish/);
  assert.match(err.message, /Download backup/);
  assert.ok(!/copy/i.test(err.message), 'never the bare copy');
  assert.ok(!/[–—]/.test(Object.values(source.MESSAGES).join(' ')), 'no long dashes');
  assert.deepStrictEqual(fs.readdirSync(d).sort(), before, 'nothing written beside it');
});
