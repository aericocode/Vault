/**
 * People pack routes (server/peoplepack-routes.js) over HTTP against the real
 * Express app: export through a faked Save As window, the two-step open
 * (bytes, then password in the body), apply, cancel, the pack list and Take
 * out; the lock gate and CSRF guard; PackError codes mapped to statuses and
 * plain messages; tokens that expire; and that nothing decrypted is written
 * to disk before the receiver applies it. Also: the Faces people list's
 * withEmpty option, so names a pack brought in can be picked when naming.
 */

require('./helpers/no-real-lm');   // never the user's own LM Studio
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-pproutes-'));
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
const vault = require('../lib/vault');
const peoplepack = require('../lib/peoplepack');
const importer = require('../lib/peoplepack/import');
const server = require('../server/index');
const routes = require('../server/peoplepack-routes');
const { createFakes } = require('./helpers/faces-fakes');

const fk = createFakes();
const svc = faces.setInstance(faces.createService({
  modelStore: fk.modelStore, engineFactory: fk.engineFactory, analyze: fk.analyze, frames: fk.frames, tmpDir: tmp,
}));

let srv, base;
const PW = 'pack password 123';
const MARKER = 'Zyxwquorra Marker';   // a name no other file on this machine holds
const T = '2026-01-02T03:04:05.000Z';
const sql = () => db.get();

async function call(method, p, bodyIn, headers = {}) {
  const init = { method, headers: { ...headers } };
  if (bodyIn !== undefined) {
    if (Buffer.isBuffer(bodyIn)) { init.body = bodyIn; init.headers['Content-Type'] = 'application/octet-stream'; }
    else { init.body = JSON.stringify(bodyIn); init.headers['Content-Type'] = 'application/json'; }
  }
  const r = await fetch(base + p, init);
  const text = await r.text();
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: r.status, body: parsed };
}
const get = (p) => call('GET', p);
const post = (p, b) => call('POST', p, b === undefined ? {} : b);

function person(name, f = {}) {
  return Number(sql().prepare(`INSERT INTO face_people (name, name_key, aliases, notes, hidden, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(name, name.toLowerCase(), f.aliases ?? null, f.notes ?? null, f.hidden ? 1 : 0, T, T).lastInsertRowid);
}
function clear() {
  for (const t of ['face_people', 'studios', 'studio_people', 'people_packs', 'people_pack_changes']) sql().prepare(`DELETE FROM ${t}`).run();
}

/** Save As stand-in: answers with `out` (a path, '::CANCEL::' as server/index.js prints for a dismissed window, ''), remembers what it was asked. */
function fakeDialog(out) {
  const seen = { calls: 0 };
  server._setPeoplePackSaveDialogForTest((res, name, onClose) => {
    seen.calls++;
    seen.name = name;
    onClose({ code: 0, out: typeof out === 'function' ? out(name) : out, errOut: '', finish: (s, b) => res.status(s).json(b) });
  });
  return seen;
}

async function exportTo(target, personIds, extra = {}) {
  fakeDialog(target);
  return post('/api/peoplepacks/export', { personIds, options: { details: true, studios: false, label: 'Mine' }, password: PW, ...extra });
}

/** Every file under dir (recursive) that holds `needle`. */
function filesHolding(dir, needle, seen = []) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return seen; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) filesHolding(p, needle, seen);
    else if (fileHolds(p, needle)) seen.push(p);
  }
  return seen;
}
function fileHolds(p, needle) {
  try {
    if (fs.statSync(p).size > 64 * 1024 * 1024) return false;
    const buf = fs.readFileSync(p);
    return buf.includes(Buffer.from(needle, 'utf8')) || buf.includes(Buffer.from(needle, 'utf16le'));
  } catch { return false; }   // gone or busy
}

test.before(async () => {
  db.init();
  await new Promise((resolve) => { srv = server.app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${srv.address().port}`;
  await post('/api/faces/settings', { enabled: true });
});

test.after(async () => {
  server._setPeoplePackSaveDialogForTest(null);
  svc.cancel();
  await svc.settled();
  await new Promise((resolve) => srv.close(resolve));
  try { secureAssets.close(); } catch {}
  db.close();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
});

test.beforeEach(() => { clear(); importer.dropPending(); });

test('candidates and a suggested password', async () => {
  const a = person('Anna', { aliases: 'Ann' });
  person('Hidden', { hidden: true });
  const c = await get('/api/peoplepacks/candidates');
  assert.deepStrictEqual(c.body, { people: [{ id: a, name: 'Anna', aliases: 1, studios: 0, files: 0, fingerprint: false, picture: false }],
    fingerprints: { available: false, model: null, minFiles: 3, fileCap: 12, models: [], needsLibraryPassword: false },
    pictures: { bytesEach: 27652, side: 96 } });
  const p = await get('/api/peoplepacks/password');
  assert.strictEqual(p.status, 200);
  assert.match(p.body.password, /^[A-Za-z0-9]{4}(-[A-Za-z0-9]{4}){5}$/);
});

test('export: saves where the window said, under a random .vaultpeople name; cancel; bad path; password checks first', async () => {
  const a = person('Anna', { notes: 'private' });
  const target = path.join(tmp, 'out', 'friend.vaultpeople');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const r = await exportTo(target, [a]);
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  assert.deepStrictEqual(r.body, { path: target, counts: { people: 1, studios: 0, memberships: 0, merged: 0, fingerprints: 0, fingerprintPeople: 0, pictures: 0 } });
  const pack = await peoplepack.openPack(fs.readFileSync(target), PW);
  assert.deepStrictEqual(pack.people.map(p => p.name), ['Anna']);
  assert.strictEqual(pack.label, 'Mine');

  const seen = fakeDialog('::CANCEL::');
  const c = await post('/api/peoplepacks/export', { personIds: [a], password: PW });
  assert.deepStrictEqual([c.status, c.body], [200, { canceled: true }]);
  assert.match(seen.name, /^[A-Za-z0-9]{12}\.vaultpeople$/);

  const bad = await exportTo(path.join(tmp, 'out', 'friend.txt'), [a]);
  assert.deepStrictEqual([bad.status, bad.body.code], [400, 'BAD_PATH']);

  const s2 = fakeDialog(target);
  const short = await post('/api/peoplepacks/export', { personIds: [a], password: 'short' });
  assert.deepStrictEqual([short.status, short.body], [400, { error: 'The password needs at least 12 characters.', code: 'PACK_PASSWORD_TOO_SHORT' }]);
  const none = await post('/api/peoplepacks/export', { personIds: [a] });
  assert.deepStrictEqual([none.status, none.body.code], [400, 'PACK_NO_PASSWORD']);
  const empty = await post('/api/peoplepacks/export', { personIds: [], password: PW });
  assert.deepStrictEqual([empty.status, empty.body], [400, { error: 'This people pack has no people or studios in it.', code: 'PACK_EMPTY' }]);
  // Nothing chosen and a short password: the password is what needs fixing first.
  const emptyShort = await post('/api/peoplepacks/export', { personIds: [], password: 'short' });
  assert.deepStrictEqual([emptyShort.status, emptyShort.body.code], [400, 'PACK_PASSWORD_TOO_SHORT']);
  const emptyBlank = await post('/api/peoplepacks/export', { personIds: [], password: '   ' });
  assert.deepStrictEqual([emptyBlank.status, emptyBlank.body.code], [400, 'PACK_NO_PASSWORD']);
  const badIds = await post('/api/peoplepacks/export', { personIds: 'all', password: PW });
  assert.deepStrictEqual([badIds.status, badIds.body.code], [400, 'BAD_REQUEST']);
  assert.strictEqual(s2.calls, 0, 'the window opened for a request that could not be saved');
});

test('import: upload, wrong password then the right one, preview, apply; tokens are single use', async () => {
  const a = person(MARKER, { aliases: 'Mark' });
  const file = await peoplepack.sealPack({ label: 'Friend', people: [{ name: MARKER, aliases: ['Mark'] }, { name: 'Bo' }], studios: [], memberships: [] }, PW);
  clear();
  person('Bo');
  const tmpBefore = new Set(fs.readdirSync(os.tmpdir()));
  const up = await call('POST', '/api/peoplepacks/import/upload', file);
  assert.strictEqual(up.status, 200, JSON.stringify(up.body));
  assert.strictEqual(up.body.size, file.length);
  const token = up.body.token;
  assert.match(token, /^[A-Za-z0-9_-]{32}$/);

  const none = await post('/api/peoplepacks/import/open', { token });
  assert.deepStrictEqual([none.status, none.body], [400, { error: 'Type the password for this people pack.', code: 'PACK_NO_PASSWORD' }]);
  const wrong = await post('/api/peoplepacks/import/open', { token, password: 'not the password' });
  assert.deepStrictEqual([wrong.status, wrong.body], [400, { error: 'The password is wrong, or the file is damaged.', code: 'PACK_BAD_PASSWORD_OR_DAMAGED' }]);
  const open = await post('/api/peoplepacks/import/open', { token, password: PW });
  assert.strictEqual(open.status, 200, JSON.stringify(open.body));
  assert.strictEqual(open.body.token, token);
  const pv = open.body.preview;
  assert.strictEqual(pv.label, 'Friend');
  assert.deepStrictEqual(pv.people.map(p => [p.name, p.status, p.choice.action]), [[MARKER, 'new', 'new'], ['Bo', 'have', 'link']]);

  // Opened but not applied: nothing decrypted is on disk where Vault writes
  // (its library folder, and anything new in the system temp folder).
  assert.deepStrictEqual(filesHolding(tmp, MARKER), []);
  for (const n of fs.readdirSync(os.tmpdir()).filter(n => !tmpBefore.has(n))) {
    const p = path.join(os.tmpdir(), n);
    const st = fs.statSync(p, { throwIfNoEntry: false });
    const found = !st ? [] : st.isDirectory() ? filesHolding(p, MARKER) : (fileHolds(p, MARKER) ? [p] : []);
    assert.deepStrictEqual(found, [], `found in ${n}`);
  }
  assert.strictEqual(sql().prepare('SELECT COUNT(*) AS n FROM face_people').get().n, 1);

  const again = await post('/api/peoplepacks/import/open', { token, password: PW });
  assert.deepStrictEqual([again.status, again.body.code], [400, 'ALREADY_OPEN']);

  const applied = await post('/api/peoplepacks/import/apply', { token, choices: { people: { 0: { action: 'skip' } } }, label: 'From Sam' });
  assert.strictEqual(applied.status, 200, JSON.stringify(applied.body));
  assert.strictEqual(applied.body.label, 'From Sam');
  assert.deepStrictEqual(applied.body.counts.people, { added: 0, linked: 1, renamed: 0, skipped: 1 });
  assert.strictEqual(applied.body.packId, null);   // linking Bo changed nothing, so no pack was recorded
  const reuse = await post('/api/peoplepacks/import/apply', { token, choices: {} });
  assert.deepStrictEqual([reuse.status, reuse.body.code], [410, 'PACK_EXPIRED']);
  assert.ok(a);
});

test('import: errors map to statuses and plain messages; cancel; expiry', async () => {
  const notPack = await call('POST', '/api/peoplepacks/import/upload', Buffer.from('hello, not a pack at all'));
  const nb = await post('/api/peoplepacks/import/open', { token: notPack.body.token, password: PW });
  assert.deepStrictEqual([nb.status, nb.body], [400, { error: 'This file is not a people pack.', code: 'PACK_NOT_A_PACK' }]);

  const emptyUp = await call('POST', '/api/peoplepacks/import/upload', Buffer.alloc(0));
  assert.deepStrictEqual([emptyUp.status, emptyUp.body.code], [400, 'PACK_NOT_A_PACK']);

  const unknown = await post('/api/peoplepacks/import/open', { token: 'x'.repeat(32), password: PW });
  assert.deepStrictEqual([unknown.status, unknown.body.code], [410, 'PACK_EXPIRED']);
  const notOpen = await call('POST', '/api/peoplepacks/import/upload', Buffer.from('bytes'));
  const early = await post('/api/peoplepacks/import/apply', { token: notOpen.body.token });
  assert.deepStrictEqual([early.status, early.body.code], [400, 'NOT_OPEN']);

  const file = await peoplepack.sealPack({ people: [{ name: 'Eve' }], studios: [], memberships: [] }, PW);
  const up = await call('POST', '/api/peoplepacks/import/upload', file);
  assert.deepStrictEqual(await post('/api/peoplepacks/import/cancel', { token: up.body.token }), { status: 200, body: { ok: true } });
  const gone = await post('/api/peoplepacks/import/open', { token: up.body.token, password: PW });
  assert.strictEqual(gone.status, 410);

  // 15 minutes after opening, the pack is gone.
  let now = Date.now();
  importer._setClockForTest(() => now);
  try {
    const up2 = await call('POST', '/api/peoplepacks/import/upload', file);
    const op = await post('/api/peoplepacks/import/open', { token: up2.body.token, password: PW });
    assert.strictEqual(op.status, 200);
    now += importer.PENDING_MS;
    const late = await post('/api/peoplepacks/import/apply', { token: up2.body.token, choices: {} });
    assert.deepStrictEqual([late.status, late.body], [410, { error: 'This people pack is no longer open. Choose the file again.', code: 'PACK_EXPIRED' }]);
  } finally { importer._setClockForTest(null); }

  // A lock drops the pack being looked at.
  const up3 = await call('POST', '/api/peoplepacks/import/upload', file);
  vault._notify('locked');
  const afterLock = await post('/api/peoplepacks/import/open', { token: up3.body.token, password: PW });
  assert.strictEqual(afterLock.status, 410);

  // Bad JSON: no echo of the body.
  const r = await fetch(`${base}/api/peoplepacks/import/open`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"password":"hunter2hunter2' });
  const b = await r.json();
  assert.deepStrictEqual([r.status, b], [400, { error: 'The request was not valid.', code: 'BAD_INPUT' }]);
});

test('import: a body over 256 MB answers with the pack\'s own message', () => {
  // The raw parser waits for the whole body before it answers, so the error
  // it raises is handed to the handler directly rather than sending 256 MB.
  let out = null;
  const res = { status(s) { out = { status: s }; return this; }, json(b) { out.body = b; return this; } };
  routes.bodyErrorHandler(Object.assign(new Error('too large'), { type: 'entity.too.large', status: 413 }), {}, res, () => {});
  assert.deepStrictEqual(out, { status: 413, body: { error: peoplepack.MESSAGES.PACK_TOO_BIG, code: 'PACK_TOO_BIG' } });
});

test('pack list and Take out', async () => {
  const file = await peoplepack.sealPack({ label: 'L', people: [{ name: 'Eve' }], studios: [{ name: 'Co' }], memberships: [{ person: 0, studio: 0 }] }, PW);
  const up = await call('POST', '/api/peoplepacks/import/upload', file);
  await post('/api/peoplepacks/import/open', { token: up.body.token, password: PW });
  const ap = await post('/api/peoplepacks/import/apply', { token: up.body.token, choices: {} });
  const list = await get('/api/peoplepacks');
  assert.deepStrictEqual(list.body.packs.map(p => [p.id, p.label, p.counts.people.added, p.counts.studios.added, p.counts.memberships]),
    [[ap.body.packId, 'L', 1, 1, 1]]);
  assert.match(list.body.packs[0].addedAt, /^\d{4}-\d\d-\d\dT/);

  // The Faces list leaves people with no faces out, unless a name picker asks.
  const grid = await get('/api/faces/people?filter=named&q=eve');
  assert.deepStrictEqual(grid.body.people, []);
  const picker = await get('/api/faces/people?filter=named&q=eve&withEmpty=1');
  assert.deepStrictEqual(picker.body.people.map(p => [p.name, p.files]), [['Eve', 0]]);
  assert.strictEqual(picker.body.counts.named, 0);

  const del = await call('DELETE', `/api/peoplepacks/${ap.body.packId}`);
  assert.deepStrictEqual(del.body.counts, { people: { removed: 1, kept: 0 }, studios: { removed: 1, kept: 0 }, memberships: 1, details: { removed: 0, kept: 0 }, fingerprints: 0, pictures: 0 });
  assert.deepStrictEqual((await get('/api/peoplepacks')).body, { packs: [] });
  assert.deepStrictEqual((await call('DELETE', `/api/peoplepacks/${ap.body.packId}`)).status, 404);
  assert.deepStrictEqual((await post('/api/peoplepacks/abc/remove')).status, 400);
});

test('gates: every route refuses while locked; cross-site writes refused', async () => {
  vault._locked = true;
  try {
    for (const [m, p, b] of [['GET', '/api/peoplepacks'], ['GET', '/api/peoplepacks/candidates'], ['GET', '/api/peoplepacks/password'],
      ['POST', '/api/peoplepacks/export', { personIds: [], password: PW }], ['POST', '/api/peoplepacks/import/upload', Buffer.from('x')],
      ['POST', '/api/peoplepacks/import/open', { token: 'x', password: PW }], ['POST', '/api/peoplepacks/import/apply', { token: 'x' }],
      ['POST', '/api/peoplepacks/import/cancel', { token: 'x' }], ['DELETE', '/api/peoplepacks/1'],
      ['GET', '/api/peoplepacks/fingerprints'], ['DELETE', '/api/peoplepacks/fingerprints'], ['POST', '/api/peoplepacks/fingerprints/remove'],
      ['GET', '/api/peoplepacks/fingerprints/check'], ['POST', '/api/peoplepacks/fingerprints/check'],
      ['POST', '/api/peoplepacks/fingerprints/check/pause'], ['POST', '/api/peoplepacks/fingerprints/check/cancel']]) {
      const r = await call(m, p, b);
      assert.deepStrictEqual([r.status, r.body.code], [423, 'VAULT_LOCKED'], `${m} ${p}`);
    }
  } finally { vault._locked = false; }
  const x = await call('POST', '/api/peoplepacks/import/cancel', { token: 'x' }, { Origin: 'http://evil.example' });
  assert.strictEqual(x.status, 403);
  const y = await call('DELETE', '/api/peoplepacks/fingerprints', undefined, { Origin: 'http://evil.example' });
  assert.strictEqual(y.status, 403);
  const z = await call('POST', '/api/peoplepacks/fingerprints/check', {}, { Origin: 'http://evil.example' });
  assert.strictEqual(z.status, 403);
});

test('fingerprints: kept on import even with face search off, listed per pack, removed all at once', async () => {
  const vec = new Float32Array(512); vec[3] = 1;
  const file = await peoplepack.sealPack({ label: 'FP', people: [{ name: 'Fern' }], studios: [], memberships: [],
    vectors: [{ person: 0, model: 'adaface-ir50-webface4m', kind: 'mean', vector: vec }] }, PW);
  const up = await call('POST', '/api/peoplepacks/import/upload', file);
  const op = await post('/api/peoplepacks/import/open', { token: up.body.token, password: PW });
  assert.strictEqual(op.body.preview.faces.compared, false);
  assert.strictEqual(typeof op.body.preview.faces.note, 'string');
  assert.deepStrictEqual(op.body.preview.counts.fingerprints, { inPack: 1, forMyModel: 0, people: 1, peopleForMyModel: 0 });
  const bad = await post('/api/peoplepacks/import/apply', { token: up.body.token, choices: { keepFingerprints: 1 } });
  assert.deepStrictEqual([bad.status, bad.body.code], [400, 'BAD_CHOICE']);
  const ap = await post('/api/peoplepacks/import/apply', { token: up.body.token, choices: {} });
  assert.strictEqual(ap.body.counts.fingerprints, 1);
  // Added, not checked: it waits for Check fingerprints, which says plainly why it cannot run.
  assert.strictEqual(ap.body.counts.fingerprintsWaiting, 1);
  assert.ok(!('setAside' in ap.body.counts) && !('fingerprintsChecking' in ap.body.counts));
  const st = await get('/api/peoplepacks/fingerprints/check');
  assert.strictEqual(st.status, 200);
  assert.deepStrictEqual(Object.keys(st.body).sort(), ['canStart', 'done', 'last', 'message', 'paused', 'questions', 'refusal', 'running',
    'setAside', 'total', 'waiting', 'waitingHere']);
  assert.deepStrictEqual([st.body.waiting, st.body.running, st.body.canStart], [1, false, false]);
  const go = await post('/api/peoplepacks/fingerprints/check');
  assert.strictEqual(go.status, 409);
  assert.strictEqual(go.body.code, st.body.refusal.code);
  assert.strictEqual(go.body.error, st.body.refusal.message);
  assert.ok(/\.$/.test(go.body.error) && !/[—–]/.test(go.body.error));
  for (const p of ['/api/peoplepacks/fingerprints/check/pause', '/api/peoplepacks/fingerprints/check/cancel']) {
    const r = await post(p);
    assert.deepStrictEqual([r.status, r.body.running], [200, false], p);
  }
  const sum = await get('/api/peoplepacks/fingerprints');
  assert.deepStrictEqual(sum.body.packs.map(p => [p.id, p.label, p.fingerprints, p.people, p.models]),
    [[ap.body.packId, 'FP', 1, 1, { 'adaface-ir50-webface4m': 1 }]]);
  assert.strictEqual(sum.body.total, 1);
  const del = await call('DELETE', '/api/peoplepacks/fingerprints');
  assert.deepStrictEqual(del.body, { counts: { fingerprints: 1, people: 1 } });
  assert.deepStrictEqual((await get('/api/peoplepacks/fingerprints')).body, { total: 0, people: 0, packs: [], personIds: [],
    setAside: { fingerprints: 0, people: 0 }, waiting: 0, setAsidePersonIds: [] });
  assert.strictEqual((await post('/api/peoplepacks/fingerprints/remove')).status, 200);
  const ex = await post('/api/peoplepacks/export', { personIds: [1], options: { fingerprints: 'mine' }, password: PW });
  assert.deepStrictEqual([ex.status, ex.body.code], [400, 'NO_FINGERPRINTS']);
  await call('DELETE', `/api/peoplepacks/${ap.body.packId}`);
});

test('export with fingerprints asks a password-protected library for its password again, through the share gate', async () => {
  const gate = require('../lib/share/gate');
  const exporter = require('../lib/peoplepack/export');
  const LIB = 'library secret 42';
  const id = person('Gina');
  const origBuild = exporter.buildPack;
  let built = 0;
  exporter.buildPack = (...a) => { built++; return origBuild(...a); };
  const logged = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  for (const k of Object.keys(orig)) console[k] = (...a) => { logged.push(a.map(String).join(' ')); };
  try {
    // Unprotected: nothing asked, either way.
    assert.strictEqual((await get('/api/peoplepacks/candidates')).body.fingerprints.needsLibraryPassword, false);
    let r = await post('/api/peoplepacks/export', { personIds: [id], options: { fingerprints: 'mine' }, password: PW });
    assert.strictEqual(r.body.code, 'NO_FINGERPRINTS');   // past the gate (this library has no keeper model)

    gate._reset();
    let t = 1_000_000;
    gate._setForTest({ encrypted: () => true, verify: (p) => p === LIB, now: () => t });
    assert.strictEqual((await get('/api/peoplepacks/candidates')).body.fingerprints.needsLibraryPassword, true);
    // Names only: no library password needed.
    fakeDialog('::CANCEL::');
    r = await post('/api/peoplepacks/export', { personIds: [id], options: { fingerprints: 'none' }, password: PW });
    assert.deepStrictEqual([r.status, r.body], [200, { canceled: true }]);
    r = await post('/api/peoplepacks/export', { personIds: [id], options: {}, password: PW });
    assert.strictEqual(r.status, 200);
    built = 0;
    // Missing.
    r = await post('/api/peoplepacks/export', { personIds: [id], options: { fingerprints: 'mine' }, password: PW });
    assert.deepStrictEqual([r.status, r.body.code, r.body.error], [401, 'NEED_LIBRARY_PASSWORD', 'Type your library password to put face fingerprints in a pack.']);
    r = await post('/api/peoplepacks/export', { personIds: [id], options: { fingerprints: 'mine' }, password: PW, libraryPassword: 7 });
    assert.strictEqual(r.body.code, 'NEED_LIBRARY_PASSWORD');
    // Wrong, four times: 403 each, with the tries left.
    for (let i = 4; i >= 1; i--) {
      r = await post('/api/peoplepacks/export', { personIds: [id], options: { fingerprints: 'mine' }, password: PW, libraryPassword: `nope ${i}` });
      assert.deepStrictEqual([r.status, r.body.code, r.body.error, r.body.attemptsLeft], [403, 'WRONG_LIBRARY_PASSWORD', 'That is not your library password.', i]);
    }
    // The fifth: the gate's wait, which also refuses the right password.
    r = await post('/api/peoplepacks/export', { personIds: [id], options: { fingerprints: 'mine' }, password: PW, libraryPassword: 'nope 0' });
    assert.deepStrictEqual([r.status, r.body.code, r.body.error], [429, 'GATE_LOCKED', 'Too many wrong passwords. Wait a minute, then try again.']);
    assert.strictEqual(r.body.retryAfterMs, gate.WAIT_MS);
    r = await post('/api/peoplepacks/export', { personIds: [id], options: { fingerprints: 'mine' }, password: PW, libraryPassword: LIB });
    assert.deepStrictEqual([r.status, r.body.code], [429, 'GATE_LOCKED']);
    assert.strictEqual(built, 0, 'a pack was built before the library password passed');
    // After the wait the right password passes; the build runs only then.
    t += gate.WAIT_MS + 1;
    r = await post('/api/peoplepacks/export', { personIds: [id], options: { fingerprints: 'mine' }, password: PW, libraryPassword: LIB });
    assert.strictEqual(r.body.code, 'NO_FINGERPRINTS');
    assert.strictEqual(built, 1);
    // A short pack password is still checked first and says so.
    r = await post('/api/peoplepacks/export', { personIds: [id], options: { fingerprints: 'mine' }, password: 'short' });
    assert.strictEqual(r.body.code, 'PACK_PASSWORD_TOO_SHORT');
  } finally {
    exporter.buildPack = origBuild;
    Object.assign(console, orig);
    gate._reset();
  }
  assert.ok(!logged.some(l => l.includes(LIB) || l.includes('nope ')), 'a library password reached the log');
});

test('Name sure matches: the switch and Undo these names over HTTP; the lock gate, cross-site writes and bad input', async () => {
  clear();
  const vec = new Float32Array(512); vec[5] = 1;
  const file = await peoplepack.sealPack({ label: 'NS', people: [{ name: 'Nia Sure' }], studios: [], memberships: [],
    vectors: [{ person: 0, model: 'adaface-ir50-webface4m', kind: 'mean', vector: vec }] }, PW);
  const up = await call('POST', '/api/peoplepacks/import/upload', file);
  await post('/api/peoplepacks/import/open', { token: up.body.token, password: PW });
  const badChoice = await post('/api/peoplepacks/import/apply', { token: up.body.token, choices: { nameSureMatches: 'yes' } });
  assert.deepStrictEqual([badChoice.status, badChoice.body.code], [400, 'BAD_CHOICE']);
  const ap = await post('/api/peoplepacks/import/apply', { token: up.body.token, choices: { nameSureMatches: false } });
  assert.strictEqual(ap.body.nameSure, false);
  const id = ap.body.packId;
  let row = (await get('/api/peoplepacks')).body.packs.find(p => p.id === id);
  assert.deepStrictEqual([row.nameSure, row.named], [false, { faces: 0, people: 0 }]);
  const on = await post(`/api/peoplepacks/${id}/name-sure`, { on: true });
  assert.deepStrictEqual([on.status, on.body], [200, { id, nameSure: true }]);
  row = (await get('/api/peoplepacks')).body.packs.find(p => p.id === id);
  assert.strictEqual(row.nameSure, true);
  for (const [p, b, status, code] of [[`/api/peoplepacks/${id}/name-sure`, { on: 'yes' }, 400, 'BAD_INPUT'],
    [`/api/peoplepacks/${id}/name-sure`, {}, 400, 'BAD_INPUT'], ['/api/peoplepacks/abc/name-sure', { on: true }, 400, 'BAD_ID'],
    ['/api/peoplepacks/999999/name-sure', { on: true }, 404, 'NOT_FOUND'], ['/api/peoplepacks/abc/undo-names', {}, 400, 'BAD_ID'],
    ['/api/peoplepacks/999999/undo-names', {}, 404, 'NOT_FOUND']]) {
    const r = await post(p, b);
    assert.deepStrictEqual([r.status, r.body.code], [status, code], p);
  }
  const undo = await post(`/api/peoplepacks/${id}/undo-names`, {});
  assert.deepStrictEqual([undo.status, undo.body], [200, { counts: { restored: 0, kept: 0 }, nameSure: false }]);
  vault._locked = true;
  try {
    for (const p of [`/api/peoplepacks/${id}/name-sure`, `/api/peoplepacks/${id}/undo-names`]) {
      const r = await post(p, { on: true });
      assert.deepStrictEqual([r.status, r.body.code], [423, 'VAULT_LOCKED'], p);
    }
  } finally { vault._locked = false; }
  for (const p of [`/api/peoplepacks/${id}/name-sure`, `/api/peoplepacks/${id}/undo-names`]) {
    const r = await call('POST', p, { on: true }, { Origin: 'http://evil.example' });
    assert.strictEqual(r.status, 403, p);
  }
  assert.strictEqual((await get('/api/peoplepacks')).body.packs.find(p => p.id === id).nameSure, false, 'a refused request changed it');
  assert.strictEqual((await call('DELETE', `/api/peoplepacks/${id}`)).status, 200);
});
