/**
 * Take out: take one Stash import back out of the library, from its import
 * log (lib/stash/log.js), per Stash library (sourceKey). No Stash file is
 * needed.
 *
 * Rule: remove only what the import added AND the user has not changed
 * since. Anything the user touched stays. Files stay in the library (also
 * those "Add them to Vault" added).
 *   notes        the details and tags notes this library wrote, while still
 *                exactly what Vault wrote (sha1 in the log); a dupe group's
 *                shared note once. A note the import found already there
 *                (NOTE_FOUND) is never touched. When another Stash library
 *                found this library's note as its own text, the note stays
 *                and becomes that library's.
 *   rating, resume point, studio   cleared while the file still has the value
 *                this library set (the first library to set one owns it; a
 *                later one sets nothing there)
 *   views, finishers   this library's own amounts subtracted, never below
 *                zero. The date goes back to what it was before this library
 *                wrote it to the latest date still backed: another library's own
 *                latest date, or the user's (a date the user's watching wrote
 *                since stays);
 *                with no date log (an import from before the log kept it),
 *                cleared only when the count is back to zero
 *   links        each person-file link this library stands behind goes, unless
 *                another Stash library stands behind it too
 *   people       made by this library: removed (people.removeEmpty, the "Remove
 *                this person" path, which takes their picture too) while they
 *                have no face, no link of the user's, no studio membership (an
 *                import writes none), no "Same person?" / "Not this person"
 *                answer, no pack fingerprints, and their details (name,
 *                other names, links, description, notes, born, years,
 *                favorite, measurements, hidden) are what the import wrote.
 *                One still linked by another Stash library is handed over to
 *                it (that library's Take out removes them)
 *   studios      made by this library: removed (with their cover) while no file
 *                of the user's and no person uses them and their updated_at is
 *                the one the import left; one still on another library's files
 *                is handed over to it
 *   collections  made by this library: removed while name, description, folder
 *                and files in their order are as the import left them; the
 *                Stash groups folder (made by this library, or by another one and
 *                used by this one) while its name, description and place are as
 *                made and it is empty; with only other libraries' collections in
 *                it, it is handed over to them
 *   saved searches, quick notes   made by this library: removed while unchanged
 * Then the library's log rows go, so importing it again starts fresh.
 *
 * preview: the same walk with no write (counts of removed and kept).
 * The walk is sliced (tick), in short transactions (a time budget each) that
 * each delete the log rows they handled, so a cancel, a lock or a crash leaves
 * a state a second run finishes (it converges). A run that stopped leaves a
 * 'takeout-stopped' row in stash_import_runs, so the list can say so.
 */

'use strict';

const database = require('../database');
const log = require('./log');
const { sha1 } = log;
const { parseNotes, NOTE_FOUND } = require('./decide');

const BATCH = 100;         // files per transaction at most ...
const BATCH_MS = 25;       // ... and no longer than this (also links and people)
const LINK_BATCH = 1000;
const SOURCE_RE = /^[0-9a-f]{16}$/;

function emptySummary() {
  return {
    files: 0,
    notes: { removed: 0, kept: 0 },
    ratings: { removed: 0, kept: 0 },
    resume: { removed: 0, kept: 0 },
    studioOnFiles: { removed: 0, kept: 0 },
    views: { files: 0, plays: 0 },
    finishers: { files: 0, count: 0 },
    links: { removed: 0 },
    people: { removed: 0, kept: 0 },
    studios: { removed: 0, kept: 0 },
    collections: { removed: 0, kept: 0 },
    folder: { removed: 0, kept: 0 },
    savedSearches: { removed: 0, kept: 0 },
    quickNotes: { removed: 0, kept: 0 },
  };
}

const parse = (v) => { try { return v == null ? null : JSON.parse(v); } catch { return null; } };

/** The person detail fields a user edits by hand (not updated_at: linking and pictures move it). */
const PERSON_FIELDS = ['name', 'aliases', 'urls', 'description', 'notes', 'born', 'year_start', 'year_end', 'favorite', 'measurements', 'hidden'];
function personDetailsHash(db, id) {
  const have = new Set(db.prepare('PRAGMA table_info(face_people)').all().map((c) => c.name));
  const cols = PERSON_FIELDS.filter((c) => have.has(c));
  const r = db.prepare(`SELECT ${cols.join(', ')} FROM face_people WHERE id = ?`).get(id);
  return r ? sha1(JSON.stringify(cols.map((c) => r[c] ?? null))) : null;
}

/** The Stash imports this library remembers, newest first. */
function listImports(db = database.get()) {
  log.ensure(db);
  const sources = new Set();
  for (const r of db.prepare('SELECT DISTINCT source FROM stash_import_items').all()) sources.add(r.source);
  for (const r of db.prepare("SELECT DISTINCT source FROM stash_import_media WHERE source != ''").all()) sources.add(r.source);
  for (const r of db.prepare('SELECT DISTINCT source FROM stash_import_links').all()) sources.add(r.source);
  const out = [];
  for (const source of sources) {
    if (!SOURCE_RE.test(String(source))) continue;
    const runs = db.prepare("SELECT name, started_at, finished_at FROM stash_import_runs WHERE source = ? AND state NOT LIKE 'takeout%' ORDER BY id").all(source);
    const last = runs[runs.length - 1] || null;
    out.push({
      source,
      name: last && last.name ? last.name : null,
      firstAt: runs.length ? runs[0].started_at : null,
      lastAt: last ? (last.finished_at || last.started_at) : null,
      runs: runs.length,
      files: db.prepare('SELECT COUNT(DISTINCT l.media_id) AS n FROM stash_import_media l JOIN media m ON m.id = l.media_id WHERE l.source = ?').get(source).n,
      people: db.prepare(`SELECT COUNT(DISTINCT i.vault_id) AS n FROM stash_import_items i JOIN face_people p ON p.id = i.vault_id
        WHERE i.source = ? AND i.kind = 'person'`).get(source).n,
      // A Take out of it was stopped part way (closed, canceled, locked, or Vault ended)
      // and nothing was imported from it since: an import run after the stopped
      // take-out puts everything back, so the list offers a plain Take out again.
      takeoutStopped: /^takeout/.test(String((db.prepare('SELECT state FROM stash_import_runs WHERE source = ? ORDER BY id DESC LIMIT 1').get(source) || {}).state || '')),
    });
  }
  out.sort((a, b) => String(b.lastAt || '').localeCompare(String(a.lastAt || '')));
  return out;
}

function hasImport(db, source) {
  return typeof source === 'string' && SOURCE_RE.test(source) && listImports(db).some((i) => i.source === source);
}

/** What a collection or folder is now (lib/stash/apply.js wrote the same at import). */
function collectionSnapshot(db, id) {
  return require('./apply').collectionSnapshot(db, id);
}

/**
 * @param {object} db
 * @param {string} source
 * @param {{ dryRun?: boolean, tick?: Function, progress?: Function, out?: object }} o
 */
async function takeOut(db, source, { dryRun = false, tick = async () => {}, progress = () => {}, out = emptySummary() } = {}) {
  log.ensure(db);
  let runId = null;
  if (!dryRun) {
    // Until the last step deletes it: "a take-out of this library is under way or stopped".
    runId = Number(db.prepare("INSERT INTO stash_import_runs (source, name, started_at, state) VALUES (?, NULL, ?, 'takeout')")
      .run(source, new Date().toISOString()).lastInsertRowid);
  }
  try {
    await walk(db, source, { dryRun, tick, progress, out });
  } catch (err) {
    if (runId != null) {
      try { db.prepare("UPDATE stash_import_runs SET state = 'takeout-stopped', finished_at = ? WHERE id = ?").run(new Date().toISOString(), runId); } catch { /* closed */ }
    }
    throw err;
  }
  return out;
}

async function walk(db, source, { dryRun, tick, progress, out }) {
  const write = (fn) => (dryRun ? fn() : db.transaction(fn)());

  /* 1. Files. */
  const studioCleared = new Map();   // studio id -> files whose assignment goes (preview: for the studio step)
  const removedPeople = new Set();   // people the people step removes (preview: for the studio step)
  {
    const total = db.prepare('SELECT COUNT(DISTINCT media_id) AS n FROM stash_import_media WHERE source = ?').get(source).n;
    progress({ phase: 'files', done: 0, total });
    const page = db.prepare(`SELECT DISTINCT media_id FROM stash_import_media WHERE source = ? AND media_id > ? ORDER BY media_id LIMIT ${BATCH}`);
    const logsOf = db.prepare('SELECT kind, value, stamp FROM stash_import_media WHERE source = ? AND media_id = ?');
    const rowOf = db.prepare(`SELECT id, created_at, user_notes, user_rating, last_position, studio_id, dupe_group,
      view_count, last_viewed_at, done_count, last_done_at FROM media WHERE id = ?`);
    const dropLogs = db.prepare('DELETE FROM stash_import_media WHERE source = ? AND media_id = ?');
    const st = {
      foundElsewhere: db.prepare(`SELECT source, media_id, kind FROM stash_import_media WHERE source != ? AND media_id = ?
        AND kind IN ('details', 'tags') AND value = ? LIMIT 1`),
      own: db.prepare('UPDATE stash_import_media SET value = ? WHERE source = ? AND media_id = ? AND kind = ?'),
      groupIds: db.prepare('SELECT id FROM media WHERE dupe_group = ?'),
      // A dupe group's shared note handled through one file: the group's other
      // files' rows for it become "found" (never counted or touched again, also
      // not by a run that finishes a stopped one).
      markNote: db.prepare("UPDATE stash_import_media SET value = ? WHERE source = ? AND media_id = ? AND kind IN ('details', 'tags') AND value = ?"),
      laterDates: db.prepare('SELECT source, value FROM stash_import_media WHERE source != ? AND media_id = ? AND kind = ?'),
    };
    const handledNotes = new Set();   // dupe group + hash: a shared note counts once
    let last = 0;
    let done = 0;
    for (;;) {
      const started = Date.now();
      const ids = page.all(source, last).map((r) => r.media_id);
      if (!ids.length) break;
      write(() => {
        for (const id of ids) {
          if (Date.now() - started >= BATCH_MS && id !== ids[0]) break;
          last = id;
          done++;
          const row = rowOf.get(id);
          const logs = new Map();
          for (const r of logsOf.all(source, id)) {
            if (row && (r.stamp ?? null) === (row.created_at ?? null)) logs.set(r.kind, r.value);
          }
          if (!dryRun) dropLogs.run(source, id);
          if (!row || !logs.size) continue;
          out.files++;
          fileOut(db, row, logs, out, { dryRun, handledNotes, studioCleared, source, st });
        }
      });
      progress({ phase: 'files', done, total });
      await tick(true);
    }
  }

  /* 2. The person-file links this library stands behind. Paged by key. */
  {
    const total = db.prepare('SELECT COUNT(*) AS n FROM stash_import_links WHERE source = ?').get(source).n;
    progress({ phase: 'links', done: 0, total });
    const page = db.prepare(`SELECT person_id, media_id FROM stash_import_links WHERE source = ? AND (person_id, media_id) > (?, ?)
      ORDER BY person_id, media_id LIMIT ${LINK_BATCH}`);
    const isStash = db.prepare("SELECT 1 FROM media_people WHERE person_id = ? AND media_id = ? AND source = 'stash'");
    const otherLib = db.prepare('SELECT 1 FROM stash_import_links WHERE source != ? AND person_id = ? AND media_id = ? LIMIT 1');
    const unlink = db.prepare("DELETE FROM media_people WHERE person_id = ? AND media_id = ? AND source = 'stash'");
    const drop = db.prepare('DELETE FROM stash_import_links WHERE source = ? AND person_id = ? AND media_id = ?');
    let lp = -1;
    let lm = -1;
    let done = 0;
    let any = false;
    for (;;) {
      const rows = page.all(source, lp, lm);
      if (!rows.length) break;
      const started = Date.now();
      write(() => {
        for (const r of rows) {
          if (Date.now() - started >= BATCH_MS && r !== rows[0]) break;
          lp = r.person_id;
          lm = r.media_id;
          done++;
          if (isStash.get(r.person_id, r.media_id) && !otherLib.get(source, r.person_id, r.media_id)) {
            out.links.removed++;
            if (!dryRun) { unlink.run(r.person_id, r.media_id); any = true; }
          }
          if (!dryRun) drop.run(source, r.person_id, r.media_id);
        }
      });
      progress({ phase: 'links', done, total });
      await tick(true);
    }
    if (any) { try { require('../faces/store').bumpLinks(); } catch { /* no faces store */ } }
  }

  /* 3. People this library made. */
  {
    const rows = db.prepare("SELECT stash_key, vault_id, value FROM stash_import_items WHERE source = ? AND kind = 'person-created'").all(source);
    progress({ phase: 'people', done: 0, total: rows.length });
    const alive = db.prepare('SELECT 1 FROM face_people WHERE id = ?');
    const hasFace = db.prepare('SELECT 1 FROM face_groups WHERE cluster_id = ? LIMIT 1');
    // A link no Stash library stands behind: the user's (by hand, or an import's
    // link the user kept). In a preview this library's are still there and count as stood behind.
    const userLinks = db.prepare(`SELECT 1 FROM media_people mp WHERE mp.person_id = ? AND NOT (mp.source = 'stash' AND EXISTS (
      SELECT 1 FROM stash_import_links l WHERE l.person_id = mp.person_id AND l.media_id = mp.media_id)) LIMIT 1`);
    // Work of the user's (or a people pack's) that "Remove this person" would
    // take with them: a studio membership (an import never writes one), a
    // "Same person?" or "Not this person" answer, pack fingerprints.
    const tableOk = (t) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
    const usedBy = [
      ['studio_people', 'SELECT 1 FROM studio_people WHERE person_id = @id LIMIT 1'],
      ['face_pair_decisions', 'SELECT 1 FROM face_pair_decisions WHERE a = @id OR b = @id LIMIT 1'],
      ['face_person_rejects', 'SELECT 1 FROM face_person_rejects WHERE person_id = @id LIMIT 1'],
      ['face_pack_refs', 'SELECT 1 FROM face_pack_refs WHERE person_id = @id LIMIT 1'],
    ].filter(([t]) => tableOk(t)).map(([, sql]) => db.prepare(sql));
    const userWork = (id) => usedBy.some((s) => s.get({ id }));
    const otherLib = db.prepare('SELECT source FROM stash_import_links WHERE source != ? AND person_id = ? LIMIT 1');
    const handOver = db.prepare(`INSERT OR IGNORE INTO stash_import_items (source, kind, stash_key, vault_id, updated_at, value)
      VALUES (?, 'person-created', ?, ?, ?, ?)`);
    const peopleLib = require('../faces/people');
    const seen = new Set();
    // Several people per transaction (each removal is a savepoint inside it), within the time budget.
    let n = 0;
    while (n < rows.length) {
      const started = Date.now();
      write(() => {
        do {
          const r = rows[n++];
          onePerson(r);
        } while (n < rows.length && Date.now() - started < BATCH_MS);
      });
      progress({ phase: 'people', done: n, total: rows.length });
      await tick(true);
    }
    function onePerson(r) {
      const id = r.vault_id;
      if (id != null && !seen.has(id) && alive.get(id)) {
        seen.add(id);
        // Changed by the user since (details differ from what the import wrote), or
        // logged before the snapshot existed (cannot tell): kept.
        const snap = parse(r.value);
        const changed = !snap || !snap.details || snap.details !== personDetailsHash(db, id);
        const other = otherLib.get(source, id);
        if (changed || hasFace.get(id) || userLinks.get(id) || userWork(id)) out.people.kept++;
        else if (other) {
          // Still linked by another Stash library: it takes them over.
          if (!dryRun) handOver.run(other.source, `from-${source}-${id}`, id, new Date().toISOString(), r.value);
        } else {
          out.people.removed++;
          removedPeople.add(id);
          if (!dryRun) {
            try { peopleLib.removeEmpty(id); } catch (err) { if (err && (err.status === 404 || err.status === 409)) { out.people.removed--; out.people.kept++; removedPeople.delete(id); } else throw err; }
          }
        }
      }
    }
  }

  /* 4. Studios this library made. */
  {
    const rows = db.prepare("SELECT stash_key, vault_id, value FROM stash_import_items WHERE source = ? AND kind = 'studio-created'").all(source);
    progress({ phase: 'studios', done: 0, total: rows.length });
    const studiosLib = require('../studios');
    // Files in the studio whose assignment no other Stash library logged: the
    // user's, less the ones the files step takes this library's assignment off
    // (in a real run those are already off the studio, in a preview not yet).
    const userUse = db.prepare(`SELECT COUNT(*) AS n FROM media m WHERE m.studio_id = ? AND NOT EXISTS (
      SELECT 1 FROM stash_import_media l WHERE l.media_id = m.id AND l.kind = 'studio' AND l.value = CAST(m.studio_id AS TEXT)
      AND l.source != ?)`);
    // Members, less the people the people step removes (they had none, but the
    // preview and the run decide from the same outcome either way).
    const memberIds = db.prepare('SELECT person_id FROM studio_people WHERE studio_id = ?');
    const otherUse = db.prepare(`SELECT l.source FROM media m JOIN stash_import_media l ON l.media_id = m.id AND l.kind = 'studio'
      AND l.value = CAST(m.studio_id AS TEXT) WHERE m.studio_id = ? AND l.source != ? LIMIT 1`);
    const handOver = db.prepare(`INSERT OR IGNORE INTO stash_import_items (source, kind, stash_key, vault_id, updated_at, value)
      VALUES (?, 'studio-created', ?, ?, ?, ?)`);
    let n = 0;
    for (const r of rows) {
      const s = r.vault_id != null ? db.prepare('SELECT id, updated_at FROM studios WHERE id = ?').get(r.vault_id) : null;
      if (s) {
        const snap = parse(r.value) || {};
        const users = userUse.get(s.id, source).n - (dryRun ? (studioCleared.get(s.id) || 0) : 0);
        const members = memberIds.pluck().all(s.id).filter((p) => !(dryRun && removedPeople.has(p))).length;
        const other = otherUse.get(s.id, source);
        const unchanged = snap.updated_at != null && snap.updated_at === s.updated_at;
        if (users > 0 || members > 0 || !unchanged) out.studios.kept++;
        else if (other) {
          if (!dryRun) handOver.run(other.source, `from-${source}-${s.id}`, s.id, new Date().toISOString(), r.value);
        } else {
          out.studios.removed++;
          if (!dryRun) studiosLib.remove(s.id);
        }
      }
      progress({ phase: 'studios', done: ++n, total: rows.length });
      await tick();
    }
  }

  /* 5. Collections this library made, then its folder. */
  {
    const rows = db.prepare("SELECT stash_key, vault_id, value FROM stash_import_items WHERE source = ? AND kind = 'group'").all(source);
    progress({ phase: 'collections', done: 0, total: rows.length });
    let n = 0;
    const removedIds = new Set();
    for (const r of rows) {
      const c = r.vault_id != null ? db.prepare("SELECT id FROM collections WHERE id = ? AND kind = 'collection'").get(r.vault_id) : null;
      if (c) {
        const snap = parse(r.value);
        // Logged before the full snapshot existed (no files list): not known to be untouched.
        const same = snap && Array.isArray(snap.items) && JSON.stringify(collectionSnapshot(db, c.id)) === JSON.stringify(snap);
        if (same) {
          out.collections.removed++;
          removedIds.add(c.id);
          if (!dryRun) database.deleteCollection(c.id);
        } else out.collections.kept++;
      }
      progress({ phase: 'collections', done: ++n, total: rows.length });
      await tick();
    }
    const f = db.prepare("SELECT vault_id, value FROM stash_import_items WHERE source = ? AND kind = 'folder-created'").get(source);
    if (f && f.vault_id != null && db.prepare("SELECT 1 FROM collections WHERE id = ? AND kind = 'folder'").get(f.vault_id)) {
      const snap = parse(f.value);
      const same = snap && JSON.stringify(collectionSnapshot(db, f.vault_id)) === JSON.stringify(snap);
      const children = db.prepare('SELECT id FROM collections WHERE parent_id = ?').all(f.vault_id).filter((c) => !removedIds.has(c.id));
      // Children that are other Stash libraries' collections: theirs, not the user's.
      const libOf = db.prepare("SELECT source FROM stash_import_items WHERE kind = 'group' AND vault_id = ? AND source != ? LIMIT 1");
      const libs = children.map((c) => libOf.get(c.id, source));
      if (same && !children.length) {
        out.folder.removed++;
        if (!dryRun) database.deleteCollection(f.vault_id);
      } else if (same && libs.every(Boolean)) {
        // Only other libraries' collections in it: handed over to them (the last removes it).
        if (!dryRun) {
          const give = db.prepare(`INSERT OR IGNORE INTO stash_import_items (source, kind, stash_key, vault_id, updated_at, value)
            VALUES (?, 'folder-created', 'groups', ?, ?, ?)`);
          for (const l of new Set(libs.map((x) => x.source))) give.run(l, f.vault_id, new Date().toISOString(), f.value);
        }
      } else out.folder.kept++;
    }
  }

  /* 6. Saved searches and quick notes this library made. */
  {
    for (const r of db.prepare("SELECT vault_id, value FROM stash_import_items WHERE source = ? AND kind = 'filter-created'").all(source)) {
      const cur = r.vault_id != null ? db.prepare('SELECT name, search_text, filters FROM saved_searches WHERE id = ?').get(r.vault_id) : null;
      if (!cur) continue;
      const snap = parse(r.value) || {};
      if (cur.name === snap.name && cur.search_text === snap.search_text && cur.filters === snap.filters) {
        out.savedSearches.removed++;
        if (!dryRun) database.deleteSavedSearch(r.vault_id);
      } else out.savedSearches.kept++;
    }
    for (const r of db.prepare("SELECT vault_id, value FROM stash_import_items WHERE source = ? AND kind = 'quicknote-created'").all(source)) {
      const cur = r.vault_id != null ? db.prepare('SELECT text, color FROM saved_notes WHERE id = ?').get(r.vault_id) : null;
      if (!cur) continue;
      const snap = parse(r.value) || {};
      if (cur.text === snap.text && (cur.color ?? null) === (snap.color ?? null)) {
        out.quickNotes.removed++;
        if (!dryRun) database.deleteSavedNote(r.vault_id);
      } else out.quickNotes.kept++;
    }
    await tick(true);
  }

  /* 7. Forget this library (its runs too: the 'takeout' marker goes with them). */
  if (!dryRun) {
    progress({ phase: 'log', done: 0, total: 1 });
    db.transaction(() => {
      for (const t of ['stash_import_items', 'stash_import_media', 'stash_import_links', 'stash_import_coll_items', 'stash_import_runs']) {
        db.prepare(`DELETE FROM ${t} WHERE source = ?`).run(source);
      }
    })();
    progress({ phase: 'log', done: 1, total: 1 });
  }
}

/** One file: its notes, rating, resume point, studio, views and finishers (see the header). */
function fileOut(db, row, logs, out, { dryRun, handledNotes, studioCleared, source, st }) {
  const set = {};

  // Notes: removed while exactly what Vault wrote. A dupe group shares one list.
  // Only notes Vault wrote: one the import found already there (NOTE_FOUND) is the user's.
  const hashes = ['details', 'tags'].map((k) => logs.get(k)).filter((h) => h && !String(h).startsWith(NOTE_FOUND));
  if (hashes.length) {
    const notes = parseNotes(row.user_notes);
    if (notes) {
      let changed = false;
      const members = row.dupe_group != null ? st.groupIds.all(row.dupe_group).map((r) => r.id) : [row.id];
      for (const h of hashes) {
        const gk = row.dupe_group != null ? `${row.dupe_group}\u0000${h}` : null;
        if (gk && handledNotes.has(gk)) continue;   // the group's shared note, handled through another member
        const i = notes.findIndex((n) => n && typeof n.text === 'string' && sha1(n.text) === h);
        if (gk && !dryRun) for (const m of members) if (m !== row.id) st.markNote.run(NOTE_FOUND + h, source, m, h);
        if (i >= 0) {
          // Another Stash library found this very note as its own text: it stays, theirs now.
          let heir = null;
          for (const m of members) { heir = st.foundElsewhere.get(source, m, NOTE_FOUND + h); if (heir) break; }
          if (gk) handledNotes.add(gk);
          if (heir) {
            if (!dryRun) st.own.run(h, heir.source, heir.media_id, heir.kind);
            continue;
          }
          notes.splice(i, 1);
          changed = true;
          out.notes.removed++;
        } else {
          if (gk) handledNotes.add(gk);
          out.notes.kept++;
        }
      }
      if (changed) {
        set.user_notes = notes.length ? JSON.stringify(notes) : '';
        if (row.dupe_group != null && !dryRun) database.setGroupNotes(row.dupe_group, set.user_notes);
      }
    }
  }

  const same = (a, b) => a != null && b != null && Number(a) === Number(b);
  if (logs.has('rating')) {
    if (same(row.user_rating, logs.get('rating'))) { set.user_rating = 0; out.ratings.removed++; } else out.ratings.kept++;
  }
  if (logs.has('resume')) {
    if (same(row.last_position, logs.get('resume'))) { set.last_position = 0; out.resume.removed++; } else out.resume.kept++;
  }
  if (logs.has('studio')) {
    if (same(row.studio_id, logs.get('studio'))) {
      set.studio_id = null;
      out.studioOnFiles.removed++;
      studioCleared.set(row.studio_id, (studioCleared.get(row.studio_id) || 0) + 1);
    } else out.studioOnFiles.kept++;
  }

  for (const [kind, countCol, dateCol, bucket, unit] of [
    ['views', 'view_count', 'last_viewed_at', out.views, 'plays'],
    ['done', 'done_count', 'last_done_at', out.finishers, 'count'],
  ]) {
    if (!logs.has(kind)) continue;
    const amount = Math.max(0, Number(logs.get(kind)) || 0);
    const cur = Math.max(0, Number(row[countCol]) || 0);
    const next = Math.max(0, cur - amount);
    if (next !== cur) { set[countCol] = next; bucket.files++; bucket[unit] += cur - next; }
    const dl = parse(logs.get(`${kind}_date`));
    if (dl) {
      // The date goes to the latest one still backed by something: another
      // library's own latest date, or a value no library backs (the user's,
      // or what was there before any import). A date no library wrote (the
      // user watched since) is the user's and stays.
      const ownOf = (o) => (o.own !== undefined ? o.own : o.wrote) ?? null;
      const otherRows = st.laterDates.all(source, row.id, `${kind}_date`).map((o) => ({ source: o.source, log: parse(o.value) })).filter((o) => o.log);
      const others = otherRows.map((o) => o.log);
      const owns = new Set([ownOf(dl), ...others.map(ownOf)].filter((v) => v != null));
      const cur = row[dateCol] ?? null;
      if (cur != null && owns.has(cur)) {
        const backed = [...others.map(ownOf), dl.before ?? null, ...others.map((o) => o.before ?? null)].filter((v) => v != null).sort();
        const to = backed.length ? backed[backed.length - 1] : null;
        // Plays or finishes still there but no date known for them: the date
        // stays rather than going blank (an import logged before the user's
        // own date was kept, fifth fix round).
        if (to !== cur && !(to == null && next > 0)) set[dateCol] = to;
      }
      // This library's `before` (the user's, or what was there before any
      // import) is not lost with its log: the other libraries on this file take it.
      if (!dryRun && dl.before != null) {
        for (const o of otherRows) {
          if (o.log.before == null || String(o.log.before) < String(dl.before)) {
            st.own.run(JSON.stringify({ ...o.log, before: dl.before }), o.source, row.id, `${kind}_date`);
          }
        }
      }
      // No plays or finishes left: no date either.
      if (next === 0 && (set[dateCol] !== undefined ? set[dateCol] : row[dateCol]) != null) set[dateCol] = null;
    } else if (next === 0 && row[dateCol] != null) set[dateCol] = null;
  }

  const cols = Object.keys(set);
  if (cols.length && !dryRun) {
    db.prepare(`UPDATE media SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).run(...cols.map((c) => set[c]), row.id);
  }
}

module.exports = { listImports, hasImport, takeOut, emptySummary, personDetailsHash, SOURCE_RE };
