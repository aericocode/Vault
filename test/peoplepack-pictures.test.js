/**
 * People packs, face pictures (owner's decision 2026-12-05): the pictures
 * section of the pack format (raw 96 x 96 RGB records), the sender picking
 * each person's cover crop, and the receiver never running an image decoder
 * on pack bytes: the look step's picture route answers a JPEG Vault's own
 * encoder made, apply stores one only for a person with no cover of their
 * own, and Take out, deleting or merging a person and Delete all face data
 * remove it, in a plain and an encrypted library.
 */

require('./helpers/no-real-lm');   // never the user's own LM Studio
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-pppics-'));
process.env.VAULT_DB = path.join(tmp, 'library.db');
process.env.VAULT_SETTINGS_FILE = path.join(tmp, 'settings.json');
process.env.VAULT_THUMBS = path.join(tmp, 'thumbs');
process.env.VAULT_TEMP = path.join(tmp, 'temp');
process.env.VAULT_SECURE_ASSETS = path.join(tmp, 'secure_assets.db');
process.env.VAULT_OFFLINE = '1';
process.env.VAULT_DISABLE_NATIVE_PICKER = '1';
delete process.env.VAULT_DB_PASSWORD;

const db = require('../lib/database');
const faces = require('../lib/faces/service');
const secureAssets = require('../lib/secure-assets');
const store = require('../lib/faces/store');
const people = require('../lib/faces/people');
const frames = require('../lib/faces/frames');
const pics = require('../lib/faces/pack-pictures');
const { encodeJpeg } = require('../lib/faces/jpeg');
const peoplepack = require('../lib/peoplepack');
const schema = require('../lib/peoplepack/schema');
const exporter = require('../lib/peoplepack/export');
const importer = require('../lib/peoplepack/import');
const server = require('../server/index');
const { createFakes } = require('./helpers/faces-fakes');

const fk = createFakes();
const svc = faces.setInstance(faces.createService({
  modelStore: fk.modelStore, engineFactory: fk.engineFactory, analyze: fk.analyze, frames: fk.frames, tmpDir: tmp,
}));

const noFfmpeg = childProcess.spawnSync(require('../lib/ffmpeg-locate').resolve('ffmpeg'), ['-version'], { windowsHide: true }).status !== 0;
const { PICTURE_SIDE: SIDE, PICTURE_PIXELS: PIXELS, PICTURE_RECORD: REC, LIMITS } = schema;
const PW = 'pack password 123';
const T = '2026-01-02T03:04:05.000Z';
const MODEL = 'stub-v1';
const sql = () => db.get();
let srv, base;

/* ── Helpers ───────────────────────────────────────────────────────────── */

async function call(method, p, bodyIn) {
  const init = { method, headers: {} };
  if (bodyIn !== undefined) {
    if (Buffer.isBuffer(bodyIn)) { init.body = bodyIn; init.headers['Content-Type'] = 'application/octet-stream'; }
    else { init.body = JSON.stringify(bodyIn); init.headers['Content-Type'] = 'application/json'; }
  }
  const r = await fetch(base + p, init);
  const buf = Buffer.from(await r.arrayBuffer());
  let body;
  try { body = JSON.parse(buf.toString('utf8')); } catch { body = buf; }
  return { status: r.status, body, headers: r.headers };
}
const get = (p) => call('GET', p);
const post = (p, b) => call('POST', p, b === undefined ? {} : b);

function person(name, f = {}) {
  return Number(sql().prepare(`INSERT INTO face_people (name, name_key, hidden, cover_group_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(name, name == null ? null : name.toLowerCase(), f.hidden ? 1 : 0, f.cover ?? null, T, T).lastInsertRowid);
}
let fileNo = 0;
/** A visible face group of this person in a new file, with a stored crop of one colour. @returns group id */
function face(pid, rgb, { hidden = false, det = 0.99, crop = true } = {}) {
  const file = `f${++fileNo}.jpg`;
  const mid = Number(sql().prepare(`INSERT INTO media (filepath, filename, media_type, faces_model) VALUES (?, ?, 'image', ?)`)
    .run(path.join(tmp, file), file, MODEL).lastInsertRowid);
  const gid = Number(sql().prepare(`INSERT INTO face_groups (media_id, appearances, best_bbox, det_score, model, cluster_id, hidden, created_at)
    VALUES (?, 1, '[0,0,0.2,0.2]', ?, ?, ?, ?, ?)`).run(mid, det, MODEL, pid, hidden ? 1 : 0, T).lastInsertRowid);
  if (crop) assert.ok(store.putCrop(mid, gid, solidJpeg(rgb, 120, 100)));
  store.bump(); store.bumpPeople();
  return gid;
}
function solidJpeg([r, g, b], w, h) {
  const data = new Uint8Array(w * h * 3);
  for (let i = 0; i < w * h; i++) { data[i * 3] = r; data[i * 3 + 1] = g; data[i * 3 + 2] = b; }
  return encodeJpeg({ width: w, height: h, data }, 92);
}
/** 96 x 96 RGB: a gradient so every pixel differs a little. */
function gradient(seed = 0) {
  const px = new Uint8Array(PIXELS);
  for (let y = 0; y < SIDE; y++) for (let x = 0; x < SIDE; x++) {
    const p = (y * SIDE + x) * 3;
    px[p] = (x * 2 + seed) & 255; px[p + 1] = (y * 2 + seed) & 255; px[p + 2] = (x + y + seed) & 255;
  }
  return px;
}
const pic = (person, seed = 0) => ({ person, width: SIDE, height: SIDE, rgb: gradient(seed) });
function clear() {
  for (const t of ['face_people', 'face_groups', 'media', 'studios', 'studio_people', 'people_packs', 'people_pack_changes', 'face_pack_pictures', 'face_pack_refs']) {
    sql().prepare(`DELETE FROM ${t}`).run();
  }
  pics.sweep();
  people.resetCaches();
  store.bump(); store.bumpPeople();
}
const near = (a, b, tol = 12) => Math.abs(a - b) <= tol;

/** A section as schema writes it. */
function section(type, body) {
  const h = Buffer.alloc(5); h[0] = type; h.writeUInt32BE(body.length, 1);
  return Buffer.concat([h, body]);
}
const manifest = (n = 2) => Buffer.from(JSON.stringify({ format: 'vault-people-pack', schemaVersion: 1,
  people: Array.from({ length: n }, (_, i) => ({ name: `P${i}` })), studios: [], memberships: [] }));
function record(person, fill = 7) {
  const b = Buffer.alloc(REC, fill); b.writeUInt32BE(person, 0); return b;
}
function refuses(buf, where) {
  assert.throws(() => schema.decode(buf), (e) => e.code === 'PACK_INVALID' && where.test(e.reason), `expected ${where}`);
}

/**
 * Watch every way an image could be decoded while `fn` runs: the frame
 * helpers (decodeImageBuffer / decodeImage / grabFrame) and child_process
 * spawn / execFile (ffmpeg). @returns {Promise<string[]>} what was called
 */
async function noDecoder(fn) {
  const seen = [];
  const keep = { buf: frames.decodeImageBuffer, img: frames.decodeImage, grab: frames.grabFrame, spawn: childProcess.spawn, execFile: childProcess.execFile };
  frames.decodeImageBuffer = (...a) => { seen.push('decodeImageBuffer'); return keep.buf(...a); };
  frames.decodeImage = (...a) => { seen.push('decodeImage'); return keep.img(...a); };
  frames.grabFrame = (...a) => { seen.push('grabFrame'); return keep.grab(...a); };
  childProcess.spawn = (...a) => { seen.push(`spawn ${a[0]}`); return keep.spawn(...a); };
  childProcess.execFile = (...a) => { seen.push(`execFile ${a[0]}`); return keep.execFile(...a); };
  try { await fn(); } finally {
    Object.assign(frames, { decodeImageBuffer: keep.buf, decodeImage: keep.img, grabFrame: keep.grab });
    childProcess.spawn = keep.spawn;
    childProcess.execFile = keep.execFile;
  }
  return seen;
}

/** Upload a sealed pack and open it through the routes: { token, preview }. */
async function openThroughRoutes(file) {
  const up = await call('POST', '/api/peoplepacks/import/upload', file);
  assert.strictEqual(up.status, 200, JSON.stringify(up.body));
  const op = await post('/api/peoplepacks/import/open', { token: up.body.token, password: PW });
  assert.strictEqual(op.status, 200, JSON.stringify(op.body));
  return op.body;
}

test.before(async () => {
  db.init();
  await new Promise((resolve) => { srv = server.app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${srv.address().port}`;
  await post('/api/faces/settings', { enabled: true });
});

test.after(async () => {
  server._setPeoplePackSaveDialogForTest(null);
  exporter.setFrames(null);
  svc.cancel();
  await svc.settled();
  await new Promise((resolve) => srv.close(resolve));
  try { secureAssets.close(); } catch {}
  db.close();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
});

test.beforeEach(() => { clear(); importer.dropPending(); });

/* ── The format ────────────────────────────────────────────────────────── */

test('schema: pictures round trip as raw RGB, one buffer of their own; pictures off is byte for byte what it was', () => {
  const base0 = { label: 'L', people: [{ name: 'A' }, { name: 'B' }, { name: 'C' }], studios: [], memberships: [] };
  const plainOld = schema.encode(base0);
  // Exactly the manifest section, as before pictures existed: no type 3 anywhere.
  const json = Buffer.from(JSON.stringify({ format: 'vault-people-pack', schemaVersion: 1, label: 'L', people: [{ name: 'A' }, { name: 'B' }, { name: 'C' }], studios: [], memberships: [] }));
  assert.deepStrictEqual(plainOld, section(1, json));
  assert.deepStrictEqual(schema.encode({ ...base0, pictures: [] }), plainOld, 'an empty list writes nothing');

  const bytes = schema.encode({ ...base0, pictures: [pic(0, 1), pic(2, 9)] });
  assert.strictEqual(bytes.length, plainOld.length + 5 + 2 * REC);
  assert.strictEqual(REC, 27652);
  const back = schema.decode(bytes);
  assert.deepStrictEqual(back.pictures.map(p => [p.person, p.width, p.height, p.rgb.length]), [[0, 96, 96, PIXELS], [2, 96, 96, PIXELS]]);
  assert.deepStrictEqual(Buffer.from(back.pictures[0].rgb), Buffer.from(gradient(1)));
  assert.deepStrictEqual(Buffer.from(back.pictures[1].rgb), Buffer.from(gradient(9)));
  assert.strictEqual(back.pictures[0].rgb.buffer, back.pictures[1].rgb.buffer, 'one buffer for all pictures');
  assert.strictEqual(back.pictures[0].rgb.buffer.byteLength, 2 * PIXELS, 'holding only the pixels, never the plaintext');
  bytes.fill(0);
  assert.notStrictEqual(back.pictures[0].rgb[5], 0, 'wiping the plaintext leaves the pictures');
  assert.ok(Object.isFrozen(back.pictures) && Object.isFrozen(back.pictures[0]));
  assert.strictEqual(schema.plaintextSize({ ...base0, pictures: [pic(0), pic(2)] }), plainOld.length + 5 + 2 * REC);
});

test('schema: an unknown key on a picture record is dropped, never written (as for every other record)', () => {
  const base0 = { label: 'L', people: [{ name: 'A' }], studios: [], memberships: [] };
  const plain = schema.encode({ ...base0, pictures: [pic(0, 1)] });
  const extra = schema.encode({ ...base0, pictures: [{ ...pic(0, 1), note: 'D:/private/folder/file.mp4' }] });
  assert.deepStrictEqual(extra, plain, 'byte for byte the same file');
  assert.ok(!extra.includes(Buffer.from('private')));
  assert.deepStrictEqual(Object.keys(schema.decode(extra).pictures[0]).sort(), ['height', 'person', 'rgb', 'width']);
});

test('schema: every malformed pictures section is refused', () => {
  const m = manifest(3);
  const good = Buffer.concat([record(0), record(2)]);
  assert.strictEqual(schema.decode(Buffer.concat([section(1, m), section(3, good)])).pictures.length, 2);
  refuses(Buffer.concat([section(1, m), section(3, Buffer.alloc(0))]), /pictures: section length/);
  refuses(Buffer.concat([section(1, m), section(3, good.subarray(0, good.length - 1))]), /pictures: section length/);
  refuses(Buffer.concat([section(1, m), section(3, Buffer.concat([good, Buffer.alloc(4)]))]), /pictures: section length/);
  refuses(Buffer.concat([section(1, m), section(3, record(3))]), /person out of range/);
  refuses(Buffer.concat([section(1, m), section(3, record(0xffffffff))]), /person out of range/);
  refuses(Buffer.concat([section(1, m), section(3, Buffer.concat([record(1), record(1)]))]), /repeated or out of order/);
  refuses(Buffer.concat([section(1, m), section(3, Buffer.concat([record(2), record(0)]))]), /repeated or out of order/);
  refuses(Buffer.concat([section(1, m), section(3, record(0)), section(3, record(1))]), /type 3 repeated/);
  refuses(Buffer.concat([section(3, record(0)), section(1, m)]), /manifest must come first/);
  // Pictures come after the vectors, never before them.
  const vec = Buffer.alloc(schema.RECORD); vec.writeUInt32BE(0, 0); vec[4] = 1; vec[5] = 0;
  for (let k = 0; k < 512; k++) vec.writeFloatLE(k === 0 ? 1 : 0, 6 + k * 4);
  assert.strictEqual(schema.decode(Buffer.concat([section(1, m), section(2, vec), section(3, record(0))])).vectors.length, 1);
  refuses(Buffer.concat([section(1, m), section(3, record(0)), section(2, vec)]), /type 2 out of order/);
  // Too many: the count cap equals the people cap, and a full-size section cannot even fit the plaintext cap.
  assert.strictEqual(LIMITS.pictures, LIMITS.people);
  assert.ok((LIMITS.pictures + 1) * REC > LIMITS.plaintext);
  // Over the size cap: refused before any section is read (a view, so no 256 MB allocation of our own).
  const over = new Uint8Array(new ArrayBuffer(LIMITS.plaintext + 1), 0, LIMITS.plaintext + 1);
  assert.throws(() => schema.decode(over), (e) => e.code === 'PACK_INVALID' && /plaintext too big/.test(e.reason));
});

test('schema: encode refuses what decode refuses, with the exporter message', () => {
  const p = { people: [{ name: 'A' }, { name: 'B' }], studios: [], memberships: [] };
  const bad = (pictures, where) => assert.throws(() => schema.encode({ ...p, pictures }),
    (e) => e.code === 'PACK_INVALID' && e.message === schema.EXPORT_MESSAGE && where.test(e.reason), String(where));
  bad([pic(2)], /person out of range/);
  bad([pic(1), pic(1)], /repeated or out of order/);
  bad([pic(1), pic(0)], /repeated or out of order/);
  bad([{ ...pic(0), rgb: new Uint8Array(PIXELS - 1) }], /pixels/);
  bad([{ ...pic(0), rgb: Array.from(gradient()) }], /pixels/);
  bad([{ ...pic(0), width: 95 }], /size/);
  bad('nope', /must be a list/);
  bad([null], /not a record/);
  const many = new Array(LIMITS.pictures + 1).fill(pic(0));
  bad(many, /pictures: too many/);
  // Over the plaintext cap: 9,710 records with names only do not fit.
  const crowd = { people: Array.from({ length: 9710 }, (_, i) => ({ name: `Person ${i}` })), studios: [], memberships: [] };
  const shared = gradient();
  assert.throws(() => schema.encode({ ...crowd, pictures: crowd.people.map((_, i) => ({ person: i, width: SIDE, height: SIDE, rgb: shared })) }),
    (e) => e.code === 'PACK_INVALID' && /plaintext too big/.test(e.reason));
});

/* ── The sender ────────────────────────────────────────────────────────── */

test('export: the cover the people list shows, never a hidden face, never an unchosen person, none with the option off', { skip: noFfmpeg }, async () => {
  const red = person('Red');
  face(red, [200, 30, 30], { det: 0.95 });
  const redPick = face(red, [30, 30, 200], { det: 0.99 });   // the automatic pick: highest detection score
  const chosen = person('Chosen');
  face(chosen, [30, 200, 30]);
  const greenCover = face(chosen, [240, 240, 30], { det: 0.9 });
  sql().prepare('UPDATE face_people SET cover_group_id = ? WHERE id = ?').run(greenCover, chosen);   // the user's cover pick wins
  const hid = person('Hid Cover');
  const hiddenGroup = face(hid, [255, 0, 255], { hidden: true, det: 0.999 });
  face(hid, [0, 255, 255], { det: 0.5 });
  sql().prepare('UPDATE face_people SET cover_group_id = ? WHERE id = ?').run(hiddenGroup, hid);   // a hidden face is never a cover
  const bare = person('No Face');
  const other = person('Not Chosen');
  face(other, [10, 10, 10]);
  people.resetCaches();

  const cand = (await exporter.candidates());
  const flag = Object.fromEntries(cand.people.map(p => [p.name, p.picture]));
  assert.deepStrictEqual(flag, { Chosen: true, 'Hid Cover': true, 'No Face': false, 'Not Chosen': true, Red: true });
  assert.deepStrictEqual(cand.pictures, { bytesEach: 27652, side: 96 });

  const off = exporter.buildPack({ personIds: [red, chosen, hid, bare] });
  assert.strictEqual(off.pictureSources, undefined);
  await exporter.addPictures(off);
  assert.strictEqual(off.pack.pictures, undefined, 'option off: no pictures');
  assert.strictEqual(off.counts.pictures, 0);

  const seen = [];
  exporter.setFrames({ ...frames, decodeImageBuffer: (buf, o) => { seen.push(o.format); return frames.decodeImageBuffer(buf, o); } });
  try {
    const built = exporter.buildPack({ personIds: [red, chosen, hid, bare], pictures: true });
    const names = built.pack.people.map(p => p.name);
    assert.deepStrictEqual(names, ['Chosen', 'Hid Cover', 'No Face', 'Red']);
    assert.deepStrictEqual(built.pictureSources, [{ index: 0, groupId: greenCover }, { index: 1, groupId: built.pictureSources[1].groupId }, { index: 3, groupId: redPick }]);
    assert.notStrictEqual(built.pictureSources[1].groupId, hiddenGroup, 'never a hidden face');
    await exporter.addPictures(built);
    assert.deepStrictEqual(seen, ['jpeg', 'jpeg', 'jpeg'], 'the sender\'s own crops, through the decoder pinned to JPEG');
    assert.deepStrictEqual(built.pack.pictures.map(p => p.person), [0, 1, 3]);
    assert.strictEqual(built.counts.pictures, 3);
    const mid = (p) => { const k = (48 * SIDE + 48) * 3; return [p.rgb[k], p.rgb[k + 1], p.rgb[k + 2]]; };
    const [g, h, r] = built.pack.pictures.map(mid);
    assert.ok(near(g[0], 240) && near(g[1], 240) && near(g[2], 30), `the chosen cover: ${g}`);
    assert.ok(near(h[0], 0) && near(h[1], 255) && near(h[2], 255), `the visible face, not the hidden one: ${h}`);
    assert.ok(near(r[0], 30) && near(r[1], 30) && near(r[2], 200), `the automatic cover: ${r}`);
    // It seals: the pack holds exactly these pictures, and nobody unchosen.
    const back = schema.decode(schema.encode(built.pack));
    assert.deepStrictEqual(back.pictures.map(p => p.person), [0, 1, 3]);
    assert.ok(!back.people.some(p => p.name === 'Not Chosen'));
  } finally { exporter.setFrames(null); }
});

test('export: people merged by name take the first cover there is; a crop that will not read leaves that person without one', { skip: noFfmpeg }, async () => {
  const a1 = person('Anna');
  const a2 = person('ANNA');   // the same name by labelKey: one pack record
  face(a1, [10, 10, 10], { crop: false });   // a face, but no stored crop
  const second = face(a2, [250, 250, 250]);
  const b = person('Bo');
  const bg = face(b, [100, 100, 100]);
  people.resetCaches();
  const built = exporter.buildPack({ personIds: [a1, a2, b], pictures: true });
  assert.deepStrictEqual(built.pictureSources, [{ index: 0, groupId: second }, { index: 1, groupId: bg }]);
  exporter.setFrames({ ...frames, decodeImageBuffer: async (buf, o) => { if (buf.equals(store.getCrop(bg))) throw new Error('bad'); return frames.decodeImageBuffer(buf, o); } });
  try {
    await exporter.addPictures(built);
  } finally { exporter.setFrames(null); }
  assert.deepStrictEqual(built.pack.pictures.map(p => p.person), [0]);
  assert.strictEqual(built.counts.pictures, 1);
});

test('export: too many people with pictures for one file is refused before any crop is read, in plain words', async () => {
  const n = 9706;
  const built = {
    pack: { label: null, people: Array.from({ length: n }, (_, i) => ({ name: `Person ${i}`, aliases: [] })), studios: [], memberships: [] },
    counts: {},
    pictureSources: Array.from({ length: n }, (_, i) => ({ index: i, groupId: i + 1 })),
  };
  const sources = built.pictureSources;
  const seen = await noDecoder(async () => {
    await assert.rejects(exporter.addPictures(built), (e) => e.status === 400 && e.code === 'TOO_BIG'
      && e.message === 'These people do not fit in one people pack with face pictures. Choose fewer people, or leave the face pictures out.');
  });
  assert.deepStrictEqual(seen, []);
  assert.strictEqual(exporter.maxPlaintext(), 268369892, 'what fits in a 256 MB file');
  // About 9,690 with short names only fit; fewer with longer records or fingerprints.
  built.pack.people.length = 9690; sources.length = 9690;
  assert.ok(schema.plaintextSize({ ...built.pack, pictures: sources }) <= exporter.maxPlaintext());
});

test('resample: a centre square, area-averaged to 96 x 96', () => {
  const w = 300, h = 200, data = new Uint8Array(w * h * 3);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const p = (y * w + x) * 3;
    const inside = x >= 50 && x < 250;   // the centre square is all white, the sides black
    data[p] = data[p + 1] = data[p + 2] = inside ? 255 : 0;
  }
  const out = exporter.resampleSquare({ width: w, height: h, data });
  assert.strictEqual(out.length, PIXELS);
  assert.ok(out.every(v => v === 255), 'only the centre square');
  const tiny = exporter.resampleSquare({ width: 2, height: 2, data: new Uint8Array([0, 0, 0, 255, 255, 255, 0, 0, 0, 255, 255, 255]) });
  assert.strictEqual(tiny[0], 0);
  assert.strictEqual(tiny[(95) * 3], 255);
});

/* ── The receiver ──────────────────────────────────────────────────────── */

async function packWithPictures() {
  return peoplepack.sealPack({
    label: 'Pics', people: [{ name: 'New Nora' }, { name: 'Faced Fay' }, { name: 'Plain Pat' }, { name: 'Kept Kim' }],
    studios: [], memberships: [], pictures: [pic(0, 3), pic(1, 5), pic(3, 7)],
  }, PW);
}

test('open and look: no image decoder ever runs on pack bytes; the picture route answers Vault\'s own JPEG for the picture token only', async () => {
  const file = await packWithPictures();
  let opened;
  let seen = await noDecoder(async () => { opened = await openThroughRoutes(file); });
  assert.deepStrictEqual(seen, [], 'open and preview');
  const rows = opened.preview.people;
  assert.deepStrictEqual(rows.map(r => r.picture), [true, true, false, true]);
  assert.strictEqual(opened.preview.counts.pictures.inPack, 3);
  const url = rows[0].pictureUrl;
  assert.match(url, /^\/api\/peoplepacks\/import\/picture\/[A-Za-z0-9_-]{32}\/0$/);
  assert.strictEqual(rows[2].pictureUrl, null);
  assert.ok(!url.includes(opened.token), 'the token that opens and applies never goes in a URL');

  let img;
  seen = await noDecoder(async () => { img = await get(url); });
  assert.deepStrictEqual(seen, [], 'serving a picture');
  assert.strictEqual(img.status, 200);
  assert.strictEqual(img.headers.get('content-type'), 'image/jpeg');
  assert.strictEqual(img.headers.get('x-content-type-options'), 'nosniff');
  assert.strictEqual(img.headers.get('cache-control'), 'no-store');
  assert.deepStrictEqual(img.body, encodeJpeg({ width: SIDE, height: SIDE, data: gradient(3) }, pics.QUALITY), 'made by lib/faces/jpeg.js from the pixels');
  assert.ok(!img.body.includes(Buffer.from(gradient(3)).subarray(0, 64)), 'never the raw input');

  const tokenPart = url.split('/')[5];
  assert.strictEqual((await get(`/api/peoplepacks/import/picture/${tokenPart}/2`)).status, 404, 'a person with no picture');
  assert.strictEqual((await get(`/api/peoplepacks/import/picture/${tokenPart}/99`)).status, 404);
  assert.strictEqual((await get(`/api/peoplepacks/import/picture/${tokenPart}/x`)).status, 400);
  assert.strictEqual((await get(`/api/peoplepacks/import/picture/${opened.token}/0`)).status, 410, 'the open token reads no picture');
  assert.strictEqual((await get(`/api/peoplepacks/import/picture/${'A'.repeat(32)}/0`)).status, 410);
  // The picture token does nothing else.
  assert.strictEqual((await post('/api/peoplepacks/import/apply', { token: tokenPart, choices: {} })).status, 410);
  assert.strictEqual((await post('/api/peoplepacks/import/open', { token: tokenPart, password: PW })).status, 410);
  await post('/api/peoplepacks/import/cancel', { token: tokenPart });
  assert.strictEqual((await get(url)).status, 200, 'cancel with the picture token drops nothing');
  // A lock drops the pack and its pictures.
  await post('/api/peoplepacks/import/cancel', { token: opened.token });
  assert.strictEqual((await get(url)).status, 410, 'gone with the pack');
});

test('apply: a picture only for people with no cover of their own; never over one; shown until they get a face; Take out removes it', async () => {
  const faced = person('Faced Fay');
  face(faced, [1, 2, 3]);
  const kim = person('Kept Kim');
  people.resetCaches();
  // Kim already has a picture from an earlier pack: never replaced.
  const earlier = await openThroughRoutes(await peoplepack.sealPack({ people: [{ name: 'Kept Kim' }], studios: [], memberships: [], pictures: [pic(0, 99)] }, PW));
  const first = await post('/api/peoplepacks/import/apply', { token: earlier.token, choices: {} });
  assert.strictEqual(first.body.counts.pictures, 1);
  const kimPic = (await get(`/api/faces/names/${kim}/picture`)).body;

  const opened = await openThroughRoutes(await packWithPictures());
  let ap;
  const seen = await noDecoder(async () => { ap = await post('/api/peoplepacks/import/apply', { token: opened.token, choices: {} }); });
  assert.deepStrictEqual(seen, [], 'apply');
  assert.strictEqual(ap.status, 200, JSON.stringify(ap.body));
  assert.strictEqual(ap.body.counts.pictures, 1, 'only New Nora: Fay has a face, Pat none in the pack, Kim had one');
  const nora = sql().prepare("SELECT id FROM face_people WHERE name = 'New Nora'").get().id;
  const row = sql().prepare('SELECT * FROM face_pack_pictures WHERE person_id = ?').get(nora);
  assert.strictEqual(row.pack_id, ap.body.packId);
  assert.ok(fs.existsSync(pics.filePath(row.id)), 'plain library: a file under thumbnails');
  assert.notStrictEqual(path.resolve(pics.dir()), path.resolve(store.cropDir()), 'never where face crops live');
  assert.ok(sql().prepare("SELECT 1 FROM people_pack_changes WHERE pack_id = ? AND change = 'picture' AND row_id = ?").get(ap.body.packId, nora));
  assert.strictEqual(sql().prepare('SELECT COUNT(*) AS n FROM face_pack_pictures WHERE person_id = ?').get(faced).n, 0, 'never over a cover');
  assert.deepStrictEqual((await get(`/api/faces/names/${kim}/picture`)).body, kimPic, 'never over an earlier picture');

  // Shown wherever a person with no face is drawn.
  const url = `/api/faces/names/${nora}/picture?v=${row.id}`;
  const picker = await get('/api/faces/people?filter=named&q=nora&withEmpty=1');
  assert.strictEqual(picker.body.people[0].coverUrl, url);
  assert.strictEqual((await get(`/api/faces/people/${nora}`)).body.coverUrl, url);
  const waiting = await get('/api/faces/names/waiting?limit=50');
  assert.strictEqual(waiting.body.people.find(p => p.id === nora).coverUrl, url);
  const img = await get(url);
  assert.strictEqual(img.headers.get('content-type'), 'image/jpeg');
  assert.deepStrictEqual(img.body, encodeJpeg({ width: SIDE, height: SIDE, data: gradient(3) }, pics.QUALITY));
  assert.strictEqual((await get(`/api/faces/names/${faced}/picture`)).status, 404);
  // A real face wins.
  face(nora, [9, 9, 9]);
  people.resetCaches();
  assert.match((await get(`/api/faces/people/${nora}`)).body.coverUrl, /^\/api\/faces\/crop\/\d+$/);
  sql().prepare('DELETE FROM face_groups WHERE cluster_id = ?').run(nora);
  store.bump(); people.resetCaches();

  // Take out: the row and the bytes.
  const out = await call('DELETE', `/api/peoplepacks/${ap.body.packId}`);
  assert.strictEqual(out.body.counts.pictures, 1);
  assert.ok(!sql().prepare('SELECT 1 FROM face_pack_pictures WHERE id = ?').get(row.id));
  assert.ok(!fs.existsSync(pics.filePath(row.id)), 'the file is gone');
  assert.strictEqual((await get(url)).status, 404);
  assert.strictEqual((await get(`/api/faces/names/${kim}/picture`)).status, 200, 'the other pack\'s picture stays');
});

test('apply: keepPictures false stores none; a bad value is refused', async () => {
  const o = await openThroughRoutes(await packWithPictures());
  assert.strictEqual((await post('/api/peoplepacks/import/apply', { token: o.token, choices: { keepPictures: 'no' } })).body.code, 'BAD_CHOICE');
  const ap = await post('/api/peoplepacks/import/apply', { token: o.token, choices: { keepPictures: false } });
  assert.strictEqual(ap.status, 200, JSON.stringify(ap.body));
  assert.strictEqual(ap.body.counts.pictures, 0);
  assert.strictEqual(sql().prepare('SELECT COUNT(*) AS n FROM face_pack_pictures').get().n, 0);
});

/** A decoded-shape pack of n new people, each with a picture (no sealing: applyAsync takes the pack as openPack gives it). */
function manyWithPictures(n) {
  return {
    label: 'Many', studios: [], memberships: [], vectors: [],
    people: Array.from({ length: n }, (_, i) => ({ name: `Many ${i}`, aliases: [], urls: [], description: null, born: null, yearStart: null, yearEnd: null })),
    pictures: Array.from({ length: n }, (_, i) => pic(i, i)),
  };
}
const picFiles = () => (fs.existsSync(pics.dir()) ? fs.readdirSync(pics.dir()).length : 0);

test('apply: pictures are encoded before the transaction in batches with a turn of the event loop between them', async () => {
  const n = 3 * importer.PICTURE_BATCH + 5;
  let yields = 0, rowsAtYield = [];
  importer._setApplyForTest({ yieldFn: (fn) => { yields++; rowsAtYield.push(sql().prepare('SELECT COUNT(*) AS n FROM face_people').get().n); setImmediate(fn); } });
  try {
    const r = await importer.applyAsync(manyWithPictures(n), {});
    assert.strictEqual(r.counts.pictures, n);
    assert.strictEqual(r.counts.people.added, n);
    assert.ok(yields >= Math.ceil(n / importer.PICTURE_BATCH), `${yields} turns for ${n} pictures`);
    assert.ok(rowsAtYield.every(x => x === 0), 'something was written while pictures were still being encoded');
    assert.strictEqual(sql().prepare('SELECT COUNT(*) AS n FROM face_pack_pictures').get().n, n);
    // The same bytes apply writes (Vault's own encoder, from the pixels).
    const pid = sql().prepare("SELECT id FROM face_people WHERE name = 'Many 7'").get().id;
    assert.deepStrictEqual(pics.bytesFor(pid), encodeJpeg({ width: SIDE, height: SIDE, data: gradient(7) }, pics.QUALITY));
  } finally { importer._setApplyForTest({ yieldFn: null }); }
});

test('apply: a lock while pictures are encoded writes nothing at all', async () => {
  let yields = 0;
  importer._setApplyForTest({ yieldFn: (fn) => { yields++; setImmediate(fn); }, locked: () => yields >= 2 });
  try {
    await assert.rejects(importer.applyAsync(manyWithPictures(3 * importer.PICTURE_BATCH), {}), (e) => e.code === 'VAULT_LOCKED');
  } finally { importer._setApplyForTest({ yieldFn: null, locked: null }); }
  assert.strictEqual(yields, 2, 'stopped at the first turn after the lock');
  for (const t of ['face_people', 'people_packs', 'people_pack_changes', 'face_pack_pictures']) {
    assert.strictEqual(sql().prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n, 0, t);
  }
  assert.strictEqual(picFiles(), 0, 'no picture bytes');
});

/**
 * Run fn as on a computer with no ffmpeg: the ffmpeg lib/ffmpeg-locate.js
 * resolves cannot be started (ENOENT), exactly what a missing binary gives.
 */
async function withoutFfmpeg(fn) {
  const locate = require('../lib/ffmpeg-locate');
  const keep = locate.resolve;
  locate.resolve = (c) => (c === 'ffmpeg' ? path.join(tmp, 'no ffmpeg here', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg') : keep(c));
  try { return await fn(); } finally { locate.resolve = keep; }
}
// Both ways on every computer: ffmpeg as found here (when there is one), and none.
const WAYS = [...(noFfmpeg ? [] : [['with ffmpeg', (fn) => fn()]]), ['without ffmpeg', withoutFfmpeg]];

for (const [way, run] of WAYS) {
  test(`apply (review pass 6, finding 34), ${way}: a password set and a lock while the pictures are written leave no plain file and no reservation`, async () => {
    const pictureFile = require('../lib/picture-file');
    const vault = require('../lib/vault');
    const keep = { write: pictureFile.writeJpeg, get: db.get };
    let writes = 0;
    // The first picture is written in a plain library. While the second is
    // written, a password is set (the store opens under the key) and the vault
    // locks: the library is closed, so the database cannot be had any more.
    pictureFile.writeJpeg = async (...a) => {
      await keep.write(...a);
      if (++writes === 2) {
        secureAssets.init('pics-test-pass');
        vault.bootLocked();
        db.get = () => { throw Object.assign(new Error('the library is locked'), { code: 'DB_ENCRYPTED' }); };
      }
    };
    try {
      await run(() => assert.rejects(importer.applyAsync(manyWithPictures(4), {}), (e) => e.code === 'VAULT_LOCKED'));
    } finally {
      pictureFile.writeJpeg = keep.write;
      db.get = keep.get;
      vault._locked = false;
      secureAssets.close();
      secureAssets.init(null);
    }
    assert.strictEqual(writes, 2);
    assert.strictEqual(picFiles(), 0, 'no plain picture file left (no .part- file either)');
    assert.strictEqual(pics._reservedCount(), 0, 'no id stays reserved');
    assert.strictEqual(sql().prepare('SELECT COUNT(*) AS n FROM face_pack_pictures').get().n, 0);
  });

  test(`apply, ${way}: a password set while the pictures are written (no lock): the apply stops, nothing plain stays`, async () => {
    const pictureFile = require('../lib/picture-file');
    const keep = pictureFile.writeJpeg;
    let writes = 0;
    pictureFile.writeJpeg = async (...a) => { await keep(...a); if (++writes === 2) secureAssets.init('pics-test-pass'); };
    try {
      await run(() => assert.rejects(importer.applyAsync(manyWithPictures(4), {}), (e) => e.code === 'VAULT_LOCKED'));
    } finally { pictureFile.writeJpeg = keep; secureAssets.close(); secureAssets.init(null); }
    assert.strictEqual(picFiles(), 0);
    assert.strictEqual(pics._reservedCount(), 0);
    assert.strictEqual(sql().prepare('SELECT COUNT(*) AS n FROM face_pack_pictures').get().n, 0);
  });
}

test('apply without ffmpeg (a computer with none): the pack and its pictures land, whole, written by Vault under a .part- name and renamed', async () => {
  const { watchPictureWrites } = require('./helpers/picture-write-spy');
  const pictureFile = require('../lib/picture-file');
  const n = 5;
  const spy = watchPictureWrites(process.env.VAULT_THUMBS);
  let r;
  try { r = await withoutFfmpeg(() => importer.applyAsync(manyWithPictures(n), {})); } finally { spy.stop(); }
  assert.strictEqual(r.counts.people.added, n);
  assert.strictEqual(r.counts.pictures, n);
  assert.strictEqual(r.counts.picturesLeftOut, undefined);
  const rows = sql().prepare('SELECT id, person_id FROM face_pack_pictures ORDER BY id').all();
  assert.strictEqual(rows.length, n);
  assert.deepStrictEqual(fs.readdirSync(pics.dir()).sort(), rows.map(x => `${x.id}.jpg`).sort(), 'one whole file per row, no .part- left');
  for (const x of rows) assert.ok(pictureFile.isCompleteJpeg(pics.filePath(x.id)));
  const pid = sql().prepare("SELECT id FROM face_people WHERE name = 'Many 3'").get().id;
  assert.deepStrictEqual(pics.bytesFor(pid), encodeJpeg({ width: SIDE, height: SIDE, data: gradient(3) }, pics.QUALITY), 'the bytes Vault encoded');
  // Every write is the fallback's: a rename onto <id>.jpg from its .part- file (the .part- write itself is not a picture name).
  assert.strictEqual(spy.hits.length, n, spy.hits.join('\n'));
  for (const h of spy.hits) assert.match(h, /^renameSync .*[\\/]\d+\.jpg$/);
});

test('apply without ffmpeg, password-locked library: unchanged, the pictures go to the encrypted store and no file is written', async () => {
  secureAssets.init('pics-test-pass');
  try {
    assert.ok(secureAssets.enabled());
    const r = await withoutFfmpeg(() => importer.applyAsync(manyWithPictures(3), {}));
    assert.strictEqual(r.counts.pictures, 3);
    assert.strictEqual(picFiles(), 0, 'no plain file');
    for (const x of sql().prepare('SELECT id FROM face_pack_pictures').all()) assert.ok(secureAssets.get(0, `face-pic-${x.id}`));
    sql().prepare('DELETE FROM face_pack_pictures').run();
    pics.sweep();
  } finally {
    secureAssets.close();
    secureAssets.init(null);
  }
});

test('apply: one picture whose write fails or times out is left out and counted; the pack and the other pictures land, nothing orphaned', async () => {
  const pictureFile = require('../lib/picture-file');
  const keep = pictureFile.writeJpeg;
  let calls = 0;
  pictureFile.writeJpeg = async (buf, dest, o) => {
    calls++;
    if (calls === 2) { fs.writeFileSync(dest, buf.subarray(0, 9)); throw Object.assign(new Error('Command failed: ffmpeg'), { code: 1 }); }
    if (calls === 4) throw Object.assign(new Error('Command failed: ffmpeg'), { killed: true, signal: 'SIGTERM' });   // the 20 s limit
    return keep(buf, dest, o);
  };
  let r;
  try { r = await importer.applyAsync(manyWithPictures(6), {}); } finally { pictureFile.writeJpeg = keep; }
  assert.strictEqual(r.counts.people.added, 6, 'every person lands');
  assert.strictEqual(r.counts.pictures, 4);
  assert.strictEqual(r.counts.picturesLeftOut, 2);
  const rows = sql().prepare('SELECT id FROM face_pack_pictures').all();
  assert.strictEqual(rows.length, 4);
  assert.deepStrictEqual(fs.readdirSync(pics.dir()).sort(), rows.map(x => `${x.id}.jpg`).sort(), 'nothing orphaned');
  assert.strictEqual(pics._reservedCount(), 0);
  // The two left out: no picture, never a broken one.
  for (const name of ['Many 1', 'Many 3']) {
    const pid = sql().prepare('SELECT id FROM face_people WHERE name = ?').get(name).id;
    assert.strictEqual(pics.bytesFor(pid), null, name);
  }
});

test('apply: ffmpeg failing every time is given up after three in a row, the rest left out without waiting on it', async () => {
  const pictureFile = require('../lib/picture-file');
  const keep = pictureFile.writeJpeg;
  let calls = 0;
  pictureFile.writeJpeg = async () => { calls++; throw Object.assign(new Error('Command failed: ffmpeg'), { code: 1 }); };
  let r;
  try { r = await importer.applyAsync(manyWithPictures(8), {}); } finally { pictureFile.writeJpeg = keep; }
  assert.strictEqual(calls, 3);
  assert.strictEqual(r.counts.people.added, 8);
  assert.strictEqual(r.counts.pictures, 0);
  assert.strictEqual(r.counts.picturesLeftOut, 8);
  assert.strictEqual(picFiles(), 0);
  assert.strictEqual(pics._reservedCount(), 0);
});

test('apply (review pass 6, finding 37): a picture with no file written before the transaction is left out, never written by ffmpeg inside it', async () => {
  const cp = require('node:child_process');
  const proc = require('../lib/proc');
  const keep = { spawnSync: cp.spawnSync, runWithInput: proc.runWithInput };
  let spawned = 0;
  cp.spawnSync = (...a) => { spawned++; return keep.spawnSync(...a); };
  proc.runWithInput = (...a) => { spawned++; return keep.runWithInput(...a); };
  let r;
  // The synchronous apply has no tickets: the same as a person who had a cover
  // when applyAsync wrote the files and lost it before the transaction.
  try { r = importer.apply(manyWithPictures(3), {}); } finally { cp.spawnSync = keep.spawnSync; proc.runWithInput = keep.runWithInput; }
  assert.strictEqual(spawned, 0, 'no ffmpeg run inside the transaction');
  assert.strictEqual(r.counts.people.added, 3, 'the rest of the pack lands');
  assert.strictEqual(r.counts.pictures, 0);
  assert.strictEqual(picFiles(), 0);
  assert.strictEqual(pics._reservedCount(), 0);
});

test('apply route: a double click while pictures are encoded adds the pack once', async () => {
  const opened = await openThroughRoutes(await peoplepack.sealPack({ people: manyWithPictures(60).people.map(p => ({ name: p.name })),
    studios: [], memberships: [], pictures: manyWithPictures(60).pictures }, PW));
  const [a, b] = await Promise.all([
    post('/api/peoplepacks/import/apply', { token: opened.token, choices: {} }),
    post('/api/peoplepacks/import/apply', { token: opened.token, choices: {} }),
  ]);
  const ok = [a, b].filter(x => x.status === 200);
  const refused = [a, b].filter(x => x.status !== 200);
  assert.strictEqual(ok.length, 1, JSON.stringify([a.status, b.status]));
  assert.ok([409, 410].includes(refused[0].status), JSON.stringify(refused[0].body));
  assert.strictEqual(sql().prepare('SELECT COUNT(*) AS n FROM people_packs').get().n, 1);
  assert.strictEqual(sql().prepare('SELECT COUNT(*) AS n FROM face_pack_pictures').get().n, 60);
  // A refused choice leaves the pack open for another try (the claim is given back).
  const again = await openThroughRoutes(await peoplepack.sealPack({ people: [{ name: 'Late Lu' }], studios: [], memberships: [], pictures: [pic(0, 5)] }, PW));
  assert.strictEqual((await post('/api/peoplepacks/import/apply', { token: again.token, choices: { keepPictures: 1 } })).body.code, 'BAD_CHOICE');
  assert.strictEqual((await post('/api/peoplepacks/import/apply', { token: again.token, choices: {} })).status, 200);
});

test('deleting the name, merging and Delete all face data remove the picture; a merge moves it only to a survivor with no cover', async () => {
  const pack = await peoplepack.sealPack({ people: [{ name: 'Ann One' }, { name: 'Bea Two' }, { name: 'Cy Three' }, { name: 'Di Four' }],
    studios: [], memberships: [], pictures: [pic(0, 1), pic(1, 2), pic(2, 3), pic(3, 4)] }, PW);
  const o = await openThroughRoutes(pack);
  assert.strictEqual((await post('/api/peoplepacks/import/apply', { token: o.token, choices: {} })).body.counts.pictures, 4);
  const id = (n) => sql().prepare('SELECT id FROM face_people WHERE name = ?').get(n).id;
  const picOf = (pid) => sql().prepare('SELECT id FROM face_pack_pictures WHERE person_id = ?').get(pid);
  const ann = id('Ann One'), bea = id('Bea Two'), cy = id('Cy Three'), di = id('Di Four');
  const annPic = picOf(ann).id, beaPic = picOf(bea).id, cyPic = picOf(cy).id;

  // Remove this name (a person with no face).
  assert.strictEqual((await post(`/api/faces/names/${ann}/remove`)).status, 200);
  await pics.idle();
  assert.ok(!picOf(ann));
  assert.ok(!fs.existsSync(pics.filePath(annPic)));

  // Merge Bea into an unnamed person with faces: the survivor has a cover, so Bea's picture goes.
  const faced = person(null);
  face(faced, [5, 5, 5]);
  people.resetCaches();
  people.merge([faced, bea], faced);
  await pics.idle();
  assert.ok(!picOf(faced) && !picOf(bea));
  assert.ok(!fs.existsSync(pics.filePath(beaPic)));

  // Merge Cy into a person with no face and no picture: it moves, bytes untouched.
  const empty = person('Empty Eve');
  people.merge([empty, cy], empty);
  await pics.idle();
  assert.strictEqual(picOf(empty).id, cyPic);
  assert.ok(fs.existsSync(pics.filePath(cyPic)));
  assert.match(people.get(empty).coverUrl, new RegExp(`/api/faces/names/${empty}/picture\\?v=${cyPic}$`));

  // A person pruned with no name and no faces takes it along.
  sql().prepare('UPDATE face_people SET name = NULL, name_key = NULL WHERE id = ?').run(di);
  store.pruneEmptyPeople(sql(), [di]);
  await pics.idle();
  assert.ok(!picOf(di));

  // Delete all face data: every row and file.
  assert.strictEqual((await post('/api/faces/delete-all')).status, 200);
  assert.strictEqual(sql().prepare('SELECT COUNT(*) AS n FROM face_pack_pictures').get().n, 0);
  assert.ok(!fs.existsSync(pics.dir()), 'the folder is gone');
});

test('an encrypted library keeps pack pictures in secure assets, never as plain files; Take out deletes them there', async () => {
  secureAssets.init('pics-test-pass');
  try {
    assert.ok(secureAssets.enabled());
    const o = await openThroughRoutes(await packWithPictures());
    const ap = await post('/api/peoplepacks/import/apply', { token: o.token, choices: {} });
    assert.strictEqual(ap.body.counts.pictures, 3);
    const rows = sql().prepare('SELECT id, person_id FROM face_pack_pictures ORDER BY id').all();
    for (const r of rows) {
      assert.ok(!fs.existsSync(pics.filePath(r.id)), 'no plain file');
      const bytes = secureAssets.get(0, `face-pic-${r.id}`);
      assert.ok(bytes && bytes[0] === 0xff && bytes[1] === 0xd8, 'a JPEG in the encrypted store');
      const img = await get(`/api/faces/names/${r.person_id}/picture`);
      assert.strictEqual(img.status, 200);
      assert.deepStrictEqual(img.body, bytes);
    }
    assert.ok(!fs.existsSync(pics.dir()));
    await call('DELETE', `/api/peoplepacks/${ap.body.packId}`);
    for (const r of rows) assert.strictEqual(secureAssets.get(0, `face-pic-${r.id}`), null);
    // Leftover bytes with no row (a crash mid-apply) are swept.
    secureAssets.put(0, 'face-pic-999999', Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    pics.sweep();
    assert.strictEqual(secureAssets.get(0, 'face-pic-999999'), null);
  } finally {
    secureAssets.close();
    secureAssets.init(null);
  }
});

test('export through the route: options.pictures puts the pictures in, off by default', { skip: noFfmpeg }, async () => {
  const a = person('Ada');
  face(a, [120, 60, 30]);
  people.resetCaches();
  const target = path.join(tmp, 'out', 'p.vaultpeople');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  server._setPeoplePackSaveDialogForTest((res, name, onClose) => onClose({ code: 0, out: target, errOut: '', finish: (s, b) => res.status(s).json(b) }));
  let r = await post('/api/peoplepacks/export', { personIds: [a], options: {}, password: PW });
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  assert.strictEqual(r.body.counts.pictures, 0);
  assert.deepStrictEqual((await peoplepack.openPack(fs.readFileSync(target), PW)).pictures, []);
  r = await post('/api/peoplepacks/export', { personIds: [a], options: { pictures: true }, password: PW });
  assert.strictEqual(r.body.counts.pictures, 1);
  const back = await peoplepack.openPack(fs.readFileSync(target), PW);
  assert.deepStrictEqual(back.pictures.map(p => [p.person, p.width, p.height, p.rgb.length]), [[0, 96, 96, PIXELS]]);
  assert.strictEqual((await post('/api/peoplepacks/export', { personIds: [a], options: { pictures: 'yes' }, password: PW })).status, 400);
});
