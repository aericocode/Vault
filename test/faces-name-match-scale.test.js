/**
 * Scale check for names in file and folder names (lib/faces/name-match.js):
 * 200,000 synthetic media rows and 5,000 names. Prints the time the pass took,
 * its slice count and its longest synchronous stretch (the slices' own
 * measure, plus an event-loop lag probe). Only the results are asserted; the
 * timings are reported, not asserted, as other work may share this machine.
 */

require('./helpers/no-real-lm');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-namematch-scale-'));
process.env.VAULT_DB = path.join(tmp, 'library.db');
process.env.VAULT_SETTINGS_FILE = path.join(tmp, 'settings.json');
process.env.VAULT_THUMBS = path.join(tmp, 'thumbs');
process.env.VAULT_TEMP = path.join(tmp, 'temp');
process.env.VAULT_OFFLINE = '1';
delete process.env.VAULT_DB_PASSWORD;

const db = require('../lib/database');
const nm = require('../lib/faces/name-match');

const FILES = Number(process.env.VAULT_SCALE_FILES) || 200000;
const NAMES = Number(process.env.VAULT_SCALE_NAMES) || 5000;
const T = '2026-01-02T03:04:05.000Z';
const WORDS = ['scene', 'clip', 'beach', 'hotel', 'part', 'final', 'video', 'take', 'summer', 'night', 'studio', 'raw', 'edit', 'hd'];

test.before(() => db.init());
test.after(() => { db.close(); try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });

test(`scale: ${FILES.toLocaleString()} files, ${NAMES.toLocaleString()} names`, async () => {
  const d = db.get();
  // Seeding speed only: the search-index triggers on media are not needed here.
  for (const t of d.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'media'").all()) d.exec(`DROP TRIGGER "${t.name}"`);
  const tSeed = performance.now();
  const first = (i) => `First${i.toString(36)}`;
  const last = (i) => `Last${(i * 7).toString(36)}`;
  d.transaction(() => {
    const p = d.prepare('INSERT INTO face_people (name, name_key, aliases, created_at, updated_at) VALUES (?, ?, ?, ?, ?)');
    for (let i = 0; i < NAMES; i++) {
      const name = `${first(i)} ${last(i)}`;
      p.run(name, name.toLowerCase(), i % 3 === 0 ? `Alias${i.toString(36)}x` : null, T, T);
    }
    const m = d.prepare("INSERT INTO media (filepath, filename, media_type) VALUES (?, ?, 'video')");
    const rows = [];
    for (let i = 0; i < FILES; i++) {
      const who = (i * 2654435761) % NAMES;
      const named = i % 4 === 0;   // a quarter of the files name someone
      const dir = `D:/Library/${WORDS[i % WORDS.length]}/${i % 10 === 0 ? `${first(who)} ${last(who)}` : `set ${i % 997}`}`;
      const base = `${named ? `${first(who)}.${last(who)}.` : ''}${WORDS[(i >> 3) % WORDS.length]} ${WORDS[(i >> 5) % WORDS.length]} ${i}.mp4`;
      rows.push([`${dir}/${base}`, base]);
    }
    // In path order: the UNIQUE filepath index then fills in order (seeding speed only).
    rows.sort((a, b) => (a[0] < b[0] ? -1 : 1));
    for (const r of rows) m.run(r[0], r[1]);
  })();
  console.log(`[scale] seeded in ${Math.round(performance.now() - tSeed)} ms`);
  // Event-loop lag probe: the longest gap between 5 ms ticks.
  let worstLag = 0, last0 = performance.now();
  const probe = setInterval(() => { const t = performance.now(); worstLag = Math.max(worstLag, t - last0 - 5); last0 = t; }, 5);
  const t0 = performance.now();
  nm.start({ force: true });
  await nm.settled();
  const ms = performance.now() - t0;
  clearInterval(probe);
  const st = nm.lastRunStats();
  const someone = d.prepare('SELECT id FROM face_people ORDER BY id LIMIT 1').get().id;
  console.log(`[scale] ${FILES} files, ${NAMES} names: ${Math.round(ms)} ms, ${st.slices} slices, longest slice ${Math.round(st.longestMs)} ms, worst event-loop lag ${Math.round(worstLag)} ms, heap ${Math.round(process.memoryUsage().heapUsed / 1e6)} MB`);
  assert.strictEqual(nm.status().files, FILES);
  assert.ok(nm.resultOf(someone).count > 0);
});
