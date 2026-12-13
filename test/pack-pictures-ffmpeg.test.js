/**
 * People pictures (lib/faces/pack-pictures.js: Import from Stash and people
 * packs) in a plain library: ffmpeg writes <id>.jpg whole, and only then does
 * the row that points at it land. Vault's own process never writes or renames
 * a picture file. Every failure order leaves the database and the disk
 * agreeing: no person points at a missing or half-written picture, and no
 * file is left without something that removes it.
 * Real ffmpeg where there is one. Without one the same rules hold through
 * Vault's own write (lib/picture-file.js writeWithoutFfmpeg); only the two
 * tests about ffmpeg itself skip.
 */

require('./helpers/no-real-lm');   // never the user's own LM Studio
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-packpicff-'));
const thumbsDir = path.join(tmp, 'thumbs é');
const ENV = {
  VAULT_DB: path.join(tmp, 'library.db'), VAULT_SETTINGS_FILE: path.join(tmp, 'settings.json'), VAULT_THUMBS: thumbsDir,
  VAULT_SECURE_ASSETS: path.join(tmp, 'secure_assets.db'), VAULT_TEMP: path.join(tmp, 'temp'), VAULT_OFFLINE: '1',
};
Object.assign(process.env, ENV);
delete process.env.VAULT_DB_PASSWORD;

const db = require('../lib/database');
const secureAssets = require('../lib/secure-assets');
const pictureFile = require('../lib/picture-file');
const packPictures = require('../lib/faces/pack-pictures');
const { encodeJpeg } = require('../lib/faces/jpeg');
const locate = require('../lib/ffmpeg-locate');
const { watchPictureWrites } = require('./helpers/picture-write-spy');

const noFfmpeg = spawnSync(locate.resolve('ffmpeg'), ['-version'], { windowsHide: true }).status !== 0 && 'ffmpeg not available';

let n = 0;
const jpeg = () => { const d = new Uint8Array(96 * 96 * 3); for (let i = 0; i < d.length; i++) d[i] = (i * 5 + n * 31) % 256; n++; return encodeJpeg({ width: 96, height: 96, data: d }, 90); };
const g = () => db.get();
const person = (name) => { const t = new Date().toISOString(); return Number(g().prepare('INSERT INTO face_people (name, name_key, created_at, updated_at) VALUES (?, ?, ?, ?)').run(name, name.toLowerCase(), t, t).lastInsertRowid); };
const rows = () => g().prepare('SELECT id, person_id FROM face_pack_pictures ORDER BY id').all();
const files = () => (fs.existsSync(packPictures.dir()) ? fs.readdirSync(packPictures.dir()).sort() : []);
/** Every row has its whole file and every file its row. */
function agree() {
  const r = rows();
  const want = r.map(x => `${x.id}.jpg`).sort();
  assert.deepStrictEqual(files(), want, 'disk and database agree');
  for (const x of r) assert.ok(pictureFile.isCompleteJpeg(packPictures.filePath(x.id)), `row ${x.id}: a whole picture`);
}
const stamp = () => new Date().toISOString();
const store = (pid, j, ticket) => g().transaction(() => packPictures.putTx(g(), pid, 0, j, stamp(), ticket))();

/** As on a computer with no ffmpeg: the resolved ffmpeg cannot be started (ENOENT). */
async function withoutFfmpeg(fn) {
  const keep = locate.resolve;
  locate.resolve = (c) => (c === 'ffmpeg' ? path.join(tmp, 'no ffmpeg here', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg') : keep(c));
  try { return await fn(); } finally { locate.resolve = keep; }
}

test.before(() => { db.init(); });

test('no ffmpeg on this computer: Vault writes the whole picture under a .part- name and renames it; a failed or cut-off write leaves nothing that is shown', async () => {
  await withoutFfmpeg(async () => {
    const pid = person('Fallback Fay');
    const j = jpeg();
    const t = await packPictures.prepare(j, { timeoutMs: 20000 });
    assert.ok(pictureFile.isCompleteJpeg(packPictures.filePath(t.id)), 'whole before the row exists');
    store(pid, j, t);
    t.settle(g());
    assert.ok(packPictures.bytesFor(pid).equals(j), 'the bytes Vault encoded');
    // Killed between the write and the rename: the .part- file goes, no picture.
    const keepRename = fs.renameSync;
    fs.renameSync = () => { throw Object.assign(new Error('killed'), { code: 'EIO' }); };
    try { await assert.rejects(packPictures.prepare(jpeg()), /could not be saved/); } finally { fs.renameSync = keepRename; }
    assert.strictEqual(packPictures._reservedCount(), 0);
    // What a hard kill at that moment leaves: never read, swept.
    const left = path.join(packPictures.dir(), `${t.id + 50}.jpg.part-424242-1`);
    fs.writeFileSync(left, j);
    assert.strictEqual(packPictures.bytesFor(pid).equals(j), true, 'the person still shows their own picture');
    packPictures.sweep();
    assert.ok(!fs.existsSync(left), 'swept');
    agree();
    g().prepare('DELETE FROM face_pack_pictures WHERE person_id = ?').run(pid);   // later tests start with no rows
    packPictures.sweep();
  });
  agree();
});

test('no ffmpeg: a password set or a lock while the picture is written leaves no plain file and no reservation', async () => {
  const vault = require('../lib/vault');
  const keep = pictureFile.writeJpeg;
  for (const how of ['password', 'lock']) {
    pictureFile.writeJpeg = async (...a) => {
      await keep(...a);
      if (how === 'password') secureAssets.enabled = () => true; else vault.bootLocked();
    };
    const keepEnabled = secureAssets.enabled;
    try {
      await withoutFfmpeg(() => assert.rejects(packPictures.prepare(jpeg()), (e) => e.code === 'VAULT_LOCKED'));
    } finally { pictureFile.writeJpeg = keep; secureAssets.enabled = keepEnabled; vault._locked = false; }
    assert.strictEqual(packPictures._reservedCount(), 0, how);
    agree();
  }
});
test.after(() => { db.close(); try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });

test('ffmpeg writes the file first, then the row lands; Vault writes and renames no picture', { skip: noFfmpeg }, async () => {
  const pid = person('Ann');
  const j = jpeg();
  const spy = watchPictureWrites(thumbsDir);
  let ticket;
  try {
    ticket = await packPictures.prepare(j, { timeoutMs: 20000 });
    assert.ok(Number.isInteger(ticket.id));
    assert.ok(pictureFile.isCompleteJpeg(packPictures.filePath(ticket.id)), 'whole before the row exists');
    assert.strictEqual(rows().length, 0);
    store(pid, j, ticket);
  } finally { if (ticket) ticket.settle(g()); spy.stop(); }
  assert.deepStrictEqual(spy.hits, []);
  assert.ok(packPictures.bytesFor(pid).equals(j), 'the bytes Vault encoded, unchanged');
  agree();
});

test('no ticket in a plain library (review pass 6, finding 37): putTx refuses at once, runs no ffmpeg inside the transaction, writes nothing', () => {
  const pid = person('Sync Sam');
  const j = jpeg();
  const cp = require('node:child_process');
  const proc = require('../lib/proc');
  const keep = { spawnSync: cp.spawnSync, runWithInput: proc.runWithInput };
  let spawned = 0;
  cp.spawnSync = (...a) => { spawned++; return keep.spawnSync(...a); };
  proc.runWithInput = (...a) => { spawned++; return keep.runWithInput(...a); };
  const spy = watchPictureWrites(thumbsDir);
  try {
    assert.strictEqual(packPictures.needsTicket(null), true);
    assert.strictEqual(packPictures.needsTicket({ id: null }), true);
    assert.throws(() => store(pid, j, null), (e) => e.code === 'PICTURE_NOT_SAVED');
  } finally { spy.stop(); cp.spawnSync = keep.spawnSync; proc.runWithInput = keep.runWithInput; }
  assert.strictEqual(spawned, 0, 'no ffmpeg run');
  assert.deepStrictEqual(spy.hits, []);
  assert.strictEqual(packPictures.bytesFor(pid), null);
  assert.strictEqual(packPictures._reservedCount(), 0);
  agree();
});

test('settle (review pass 6, finding 36): encrypted or locked at settle time, the plain file goes even when a row has its id', async () => {
  const pid = person('Same Id Sue');
  const other = person('Encrypted Eve');
  const j = jpeg();
  const ticket = await packPictures.prepare(j);
  assert.ok(fs.existsSync(packPictures.filePath(ticket.id)));
  // The library turned encrypted; another import's encrypted insert got the
  // same id (AUTOINCREMENT does not know about the reservation).
  const keep = secureAssets.enabled;
  secureAssets.enabled = () => true;
  try {
    g().prepare('INSERT INTO face_pack_pictures (id, person_id, pack_id, created_at) VALUES (?, ?, 0, ?)').run(ticket.id, other, stamp());
    ticket.settle(g());
  } finally { secureAssets.enabled = keep; }
  assert.ok(!fs.existsSync(packPictures.filePath(ticket.id)), 'no plain file kept for an encrypted row');
  assert.strictEqual(packPictures._reservedCount(), 0);
  g().prepare('DELETE FROM face_pack_pictures WHERE id = ?').run(ticket.id);
  assert.strictEqual(packPictures.bytesFor(pid), null);

  // No usable database at settle time (locked, closed): the row did not land, the file goes.
  const t2 = await packPictures.prepare(jpeg());
  t2.settle(null);
  assert.ok(!fs.existsSync(packPictures.filePath(t2.id)));
  const t3 = await packPictures.prepare(jpeg());
  t3.settle({ prepare() { throw Object.assign(new Error('file is not a database'), { code: 'SQLITE_NOTADB' }); } });
  assert.ok(!fs.existsSync(packPictures.filePath(t3.id)));
  assert.strictEqual(packPictures._reservedCount(), 0);
  agree();
});

test('ffmpeg fails: no file, no row', async () => {
  const keep = pictureFile.writeJpeg;
  pictureFile.writeJpeg = async (buf, dest) => { fs.writeFileSync(dest, buf.subarray(0, 10)); throw new Error('ffmpeg exited 1'); };
  try {
    await assert.rejects(packPictures.prepare(jpeg()), /could not be saved/);
  } finally { pictureFile.writeJpeg = keep; }
  agree();
});

test('a hung ffmpeg hits the time limit: the picture fails, nothing is left', { skip: noFfmpeg }, async () => {
  const t0 = Date.now();
  await assert.rejects(packPictures.prepare(jpeg(), { timeoutMs: 1 }), /could not be saved/);
  assert.ok(Date.now() - t0 < 10000, 'stopped by the limit');
  agree();
});

test('the transaction rolls back, or the person got a face meanwhile: settle removes the file', async () => {
  const pid = person('Rolled Rob');
  const j = jpeg();
  const t1 = await packPictures.prepare(j);
  assert.throws(() => g().transaction(() => { packPictures.putTx(g(), pid, 0, j, stamp(), t1); throw new Error('later step failed'); })());
  t1.settle(g());
  const t2 = await packPictures.prepare(j);
  g().transaction(() => false)();          // covered meanwhile: the importer stores nothing
  t2.settle(g());
  assert.strictEqual(packPictures.bytesFor(pid), null);
  agree();
});

test('a reserved file is never swept while its row is on the way', async () => {
  const pid = person('Waiting Wes');
  const j = jpeg();
  const ticket = await packPictures.prepare(j);
  packPictures.sweep();                    // e.g. a Take out elsewhere runs now
  assert.ok(fs.existsSync(packPictures.filePath(ticket.id)), 'not swept');
  store(pid, j, ticket);
  ticket.settle(g());
  agree();
});

test('the library turns encrypted while ffmpeg writes: the plain file goes, no row', async () => {
  const keepWrite = pictureFile.writeJpeg;
  const keepEnabled = secureAssets.enabled;
  let flipped = false;
  pictureFile.writeJpeg = async (...a) => { await keepWrite(...a); flipped = true; };
  secureAssets.enabled = () => flipped || keepEnabled();
  try {
    await assert.rejects(packPictures.prepare(jpeg()), (e) => e.code === 'VAULT_LOCKED');
  } finally { pictureFile.writeJpeg = keepWrite; secureAssets.enabled = keepEnabled; }
  agree();
});

test('a ticket from a plain library is refused once the library is encrypted', async () => {
  const pid = person('Mode Mo');
  const j = jpeg();
  const ticket = await packPictures.prepare(j);
  const keep = secureAssets.enabled;
  secureAssets.enabled = () => true;
  try { assert.throws(() => store(pid, j, ticket), /could not be saved/); } finally { secureAssets.enabled = keep; }
  ticket.settle(g());
  agree();
});

test('the same person gets a new picture later: a new name, the old file swept', async () => {
  const pid = person('Twice Tia');
  const j1 = jpeg();
  const t1 = await packPictures.prepare(j1); store(pid, j1, t1); t1.settle(g());
  const first = rows().find(r => r.person_id === pid).id;
  g().transaction(() => packPictures.deleteForPeopleTx(g(), [pid]))();   // Take out / delete removes the row
  await packPictures.idle();
  assert.ok(!fs.existsSync(packPictures.filePath(first)), 'old file swept with its row');
  const j2 = jpeg();
  const t2 = await packPictures.prepare(j2); store(pid, j2, t2); t2.settle(g());
  const second = rows().find(r => r.person_id === pid).id;
  assert.ok(second > first, 'never the old name');
  assert.ok(packPictures.bytesFor(pid).equals(j2));
  agree();
});

test('Vault killed between the write and the row: the next process removes the file before it reserves', () => {
  const orphan = 987654;
  fs.writeFileSync(packPictures.filePath(orphan), Buffer.from([0xff, 0xd8, 1, 0xff, 0xd9]));   // what a killed run leaves
  const half = 987655;
  fs.writeFileSync(packPictures.filePath(half), Buffer.from([0xff, 0xd8, 1]));
  db.close();
  try {
    const script = `
      const db = require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'database'))}); db.init();
      const pp = require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'faces', 'pack-pictures'))});
      const { encodeJpeg } = require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'faces', 'jpeg'))});
      const j = encodeJpeg({ width: 8, height: 8, data: new Uint8Array(192).fill(9) }, 90);
      pp.prepare(j).then((t) => { t.settle(db.get()); console.log('ID ' + t.id); db.close(); }, (e) => { console.log('ERR ' + e.message); process.exit(1); });`;
    const r = spawnSync(process.execPath, ['-e', script], { env: { ...process.env, ...ENV }, encoding: 'utf8', windowsHide: true });
    assert.strictEqual(r.status, 0, r.stdout + r.stderr);
    assert.ok(!fs.existsSync(packPictures.filePath(orphan)), 'orphan removed');
    assert.ok(!fs.existsSync(packPictures.filePath(half)), 'half-written orphan removed');
    assert.match(r.stdout, /ID \d+/);
  } finally { db.init(); }
  agree();
});

test('an encrypted library keeps its path: no plain file, the bytes in the store', async () => {
  const pid = person('Locked Lou');
  const j = jpeg();
  const keep = { enabled: secureAssets.enabled, put: secureAssets.put, get: secureAssets.get };
  const box = new Map();
  secureAssets.enabled = () => true;
  secureAssets.put = (m, k, b) => { box.set(`${m}:${k}`, b); return true; };
  secureAssets.get = (m, k) => box.get(`${m}:${k}`) || null;
  const before = files();
  try {
    const ticket = await packPictures.prepare(j);
    assert.strictEqual(ticket.id, null, 'nothing written before the transaction');
    store(pid, j, ticket);
    ticket.settle(g());
    assert.deepStrictEqual(files(), before, 'no plain file');
    assert.ok(packPictures.bytesFor(pid).equals(j));
  } finally { Object.assign(secureAssets, keep); }
  g().prepare('DELETE FROM face_pack_pictures WHERE person_id = ?').run(pid);
  agree();
});
