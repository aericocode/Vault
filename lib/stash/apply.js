/**
 * The "Add" step: write what the plan found, with Vault's own functions
 * where they exist, in short transactions that each leave the library and
 * the import log consistent, so a cancel (or a lock) between two of them
 * loses nothing and a second run finishes the job.
 *
 * Order: studios, files (notes, rating, views, resume, finishers, studio),
 * quick notes, groups -> collections, saved filters -> saved searches,
 * people (a handler another module plugs in), studio pictures.
 *
 * Functions used:
 *   studios.create, studios.assign            (lib/studios.js)
 *   database.setGroupNotes                    notes shared across a dupe group
 *   database.addSavedNote                     quick notes
 *   database.createCollection / addToCollection
 *   database.addSavedSearch
 *   studios.setCoverUpload                    the studio picture (decoded and re-encoded by Vault)
 * Raw UPDATEs on media for the counts, rating, resume and the notes column
 * itself: the functions that exist for them (setUserFields through the flags
 * route, incrementViewCount, markDone) score points, fire quests, stamp
 * "now" or fill the heat strip, all of which the import must not do. The
 * search index, the library version and the stats tallies follow those
 * UPDATEs through their own triggers (lib/library-index.js, lib/gamify-tally.js).
 */

'use strict';

const database = require('../database');
const studios = require('../studios');
const details = require('../detail-fields');
const log = require('./log');
const { usableFormat, DECODE } = require('./picture');
const { decide, normalizeOptions, parseNotes, utcText, localText } = require('./decide');
const { ROW_COLS } = require('./plan');

// Files per transaction: at most BATCH, and no more than fit in BATCH_MS, so
// no stretch of work holds the server long (the commit after it costs a few
// tens of ms more, the library's search index included).
const BATCH = 200;
const BATCH_MS = 30;
const FOLDER_NAME = 'Stash groups';

const noteStamp = () => new Date().toLocaleString('en-US', {
  year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit',
});

function emptyResult() {
  return {
    files: 0,
    detailsNotes: { added: 0, updated: 0 },
    tagsNotes: { added: 0, updated: 0 },
    ratings: 0,
    views: { files: 0, plays: 0 },
    resume: 0,
    finishers: { files: 0, count: 0 },
    studios: { created: 0, reused: 0, skipped: 0, leftDeleted: 0, files: 0, pictures: 0, picturesFailed: 0 },
    quickNotes: 0,
    collections: { created: 0, updated: 0, files: 0, folder: false, leftDeleted: 0 },
    savedSearches: { added: 0, already: [] },
    people: null,
    gone: 0,
    canceled: false,
  };
}

/**
 * Sniff a picture type the cover upload takes, for a picture of a size a
 * cover can be (lib/stash/picture.js: a picture bomb never reaches ffmpeg).
 */
function pictureType(buf) {
  if (!buf || buf.length < 12) return null;
  if (!usableFormat(buf)) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

/** Fit text into a detail field's limit (notes 5000). */
const cap = (s, n = details.MAX_TEXT) => (s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s);

/** A new studio's body for studios.create from a Stash studio. */
function studioBody(s, stashStudios) {
  const aliases = [];
  let total = 0;
  for (const a of s.aliases) {
    const c = details.cleanLabel(a);
    if (!c || c.length > details.MAX_NAME || total + c.length + 1 > details.MAX_TEXT) continue;
    aliases.push(c);
    total += c.length + 1;
  }
  const urls = [];
  total = 0;
  for (const u of s.urls) {
    const t = String(u).trim();
    if (!details.validUrl(t) || total + t.length + 1 > details.MAX_TEXT) continue;
    urls.push(t);
    total += t.length + 1;
  }
  const notes = [];
  if (s.details) notes.push(s.details.trim());
  const parent = s.parentId != null ? stashStudios.get(s.parentId) : null;
  if (parent) notes.push(`Part of: ${details.cleanLabel(parent.name)}`);
  const body = { name: details.cleanLabel(s.name), favorite: !!s.favorite };
  if (aliases.length) body.aliases = aliases;
  if (urls.length) body.urls = urls;
  if (notes.length) body.notes = cap(notes.join('\n'));
  return body;
}

/**
 * @param {object} o
 * @param {object} o.plan     buildPlan()
 * @param {object} o.stash    readStash()
 * @param {object} o.source   openSource() (blobs, name)
 * @param {object} o.options  { kind: false } switches a kind off (decide.KINDS)
 * @param {Function} o.tick   slicer tick: yields, throws Canceled
 * @param {Function} [o.progress] ({ phase, done, total })
 * @param {Function|object} [o.people] the people handler: a function, or an
 *   object with apply(); called as handler(ctx) (see index.js PEOPLE SEAM)
 * @param {Function} [o.coverWriter] (studioId, buf, type) -> Promise; default studios.setCoverUpload
 * @param {object} [o.result] a result object to fill (the job shows it while it runs)
 */
async function applyPlan({ plan, stash, source, options, tick, progress = () => {}, people = null, coverWriter = null, result = emptyResult() }) {
  const opts = normalizeOptions(options);
  const db = database.get();
  log.ensure(db);
  log.prune(db);
  const runId = log.startRun(db, plan.sourceKey, source && source.name);
  const out = result;
  let state = 'done';
  try {
    /* Studios: one per transaction (creating one reads its card back). */
    const studioMap = new Map();   // stash id -> vault id
    const newStudios = [];
    if (opts.studios && plan.studios.length) {
      const byKey = db.prepare('SELECT id FROM studios WHERE name_key = ?');
      const alive = db.prepare('SELECT 1 FROM studios WHERE id = ?');
      const wantStmt = db.prepare(`SELECT 1 FROM media m WHERE m.id = ? AND m.studio_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM stash_import_media l WHERE l.source = ? AND l.media_id = m.id AND l.kind = 'studio' AND l.stamp IS m.created_at)`);
      const stillWanted = (sid) => ((plan.studioFiles && plan.studioFiles.get(sid)) || []).some((id) => wantStmt.get(id, plan.sourceKey));
      let n = 0;
      progress({ phase: 'studios', done: 0, total: plan.studios.length });
      for (const sid of plan.studios) {
        db.transaction(() => {
          const s = stash.studios.get(sid);
          const logged = log.item(db, plan.sourceKey, 'studio', sid);
          if (logged != null && alive.get(logged)) { studioMap.set(sid, logged); return; }
          // Made by an earlier import and deleted by the user since: it
          // stays deleted, and its files get no studio from the import.
          if (logged !== undefined) { out.studios.leftDeleted++; return; }
          // Only when a file will get it: one of the files the Look found
          // still has no studio (and the import has not set one before).
          if (!stillWanted(sid)) return;
          const body = studioBody(s, stash.studios);
          if (!body.name || body.name.length > details.MAX_NAME) { out.studios.skipped++; return; }
          const have = byKey.get(details.labelKey(body.name));
          if (have) {
            studioMap.set(sid, have.id);
            log.setItem(db, plan.sourceKey, 'studio', sid, have.id);
            out.studios.reused++;
            return;
          }
          try {
            const created = studios.create(body);
            studioMap.set(sid, created.id);
            log.setItem(db, plan.sourceKey, 'studio', sid, created.id);
            // Made by this import: Take out removes it while it is as written.
            log.setItem(db, plan.sourceKey, 'studio-created', sid, created.id, { updated_at: studioStamp(db, created.id) });
            out.studios.created++;
            if (s.imageBlob) newStudios.push({ id: created.id, blob: s.imageBlob });
          } catch {
            out.studios.skipped++;
          }
        })();
        progress({ phase: 'studios', done: ++n, total: plan.studios.length });
        await tick();
      }
      await tick(true);
    }

    /* Files: as many as fit in BATCH_MS (BATCH at most) per transaction. */
    const ids = [...plan.mediaItem.keys()];
    const rowStmt = db.prepare(`SELECT ${ROW_COLS} FROM media WHERE id = ?`);
    const otherDates = db.prepare('SELECT value FROM stash_import_media WHERE source != ? AND media_id = ? AND kind = ?');
    const studioAlive = db.prepare('SELECT 1 FROM studios WHERE id = ?');
    const logStmts = log.statements(db, plan.sourceKey);
    const updates = new Map();   // column list -> UPDATE statement
    const update = (id, set) => {
      const cols = Object.keys(set);
      const key = cols.join(',');
      let st = updates.get(key);
      if (!st) updates.set(key, st = db.prepare(`UPDATE media SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`));
      st.run(...cols.map((c) => set[c]), id);
    };
    progress({ phase: 'files', done: 0, total: ids.length });
    let i = 0;
    while (i < ids.length) {
      const started = Date.now();
      const stampNow = noteStamp();
      db.transaction(() => {
        const toStudio = new Map();
        for (let k = 0; k < BATCH && i < ids.length; k++) {
          if (k > 0 && Date.now() - started >= BATCH_MS) break;
          const id = ids[i++];
          // Read now, not from the block read: a dupe group's notes may have
          // been written a moment ago through another member.
          const row = rowStmt.get(id);
          if (!row) { out.gone++; continue; }
          const stamp = row.created_at ?? null;
          const logs = log.mediaLogFor(logStmts, id, stamp);
          const item = stash.items.get(plan.mediaItem.get(id));
          const d = decide(row, item, logs, opts, stash.tags);
          const set = {};

          const notes = parseNotes(row.user_notes);
          let notesChanged = false;
          for (const [kind, dec, counter] of [['details', d.details, out.detailsNotes], ['tags', d.tags, out.tagsNotes]]) {
            if (!dec || !notes) continue;
            if (dec.op === 'add') { notes.push({ text: dec.text, timestamp: stampNow }); counter.added++; notesChanged = true; } else if (dec.op === 'update') { notes[dec.index] = { ...notes[dec.index], text: dec.text }; counter.updated++; notesChanged = true; }
            logStmts.set.run(id, kind, dec.hash, stamp);
          }
          if (notesChanged) set.user_notes = JSON.stringify(notes);
          // decide() saw this row as it is now (same transaction): "only when
          // none" holds without a second check in the UPDATE.
          if (d.rating) {
            set.user_rating = d.rating;
            logStmts.set.run(id, 'rating', String(d.rating), stamp);
            out.ratings++;
          }
          if (d.views) {
            set.view_count = (Number(row.view_count) || 0) + d.views.add;
            set.last_viewed_at = d.views.last;
            logStmts.set.run(id, 'views', String(d.views.logged), stamp);
            logStmts.set.run(id, 'views_date', dateLog(logs.get('views_date'), row.last_viewed_at, utcText(item.lastPlay), otherDates.all(plan.sourceKey, id, 'views_date')), stamp);
            if (d.views.add > 0) { out.views.files++; out.views.plays += d.views.add; }
          }
          if (d.resume) {
            set.last_position = d.resume;
            logStmts.set.run(id, 'resume', String(d.resume), stamp);
            out.resume++;
          }
          if (d.done) {
            set.done_count = (Number(row.done_count) || 0) + d.done.add;
            set.last_done_at = d.done.last;
            logStmts.set.run(id, 'done', String(d.done.logged), stamp);
            logStmts.set.run(id, 'done_date', dateLog(logs.get('done_date'), row.last_done_at, localText(item.lastO), otherDates.all(plan.sourceKey, id, 'done_date')), stamp);
            if (d.done.add > 0) { out.finishers.files++; out.finishers.count += d.done.add; }
          }
          const touched = Object.keys(set).length > 0;
          if (touched) update(id, set);
          if (notesChanged && row.dupe_group != null) database.setGroupNotes(row.dupe_group, set.user_notes);
          if (d.studio != null && studioMap.has(d.studio)) {
            const vid = studioMap.get(d.studio);
            let a = toStudio.get(vid);
            if (!a) toStudio.set(vid, a = []);
            a.push([id, stamp]);
          }
          if (touched || (d.studio != null && studioMap.has(d.studio))) out.files++;
        }
        for (const [vid, list] of toStudio) {
          // Deleted by the user since the studios step (this Add): left
          // deleted, these files get no studio and nothing is logged.
          if (!studioAlive.get(vid)) {
            for (const [sid, v] of studioMap) if (v === vid) { studioMap.delete(sid); out.studios.leftDeleted++; }
            continue;
          }
          out.studios.files += studios.assign({ ids: list.map(([id]) => id), studioId: vid }).changed;
          for (const [id, stamp] of list) logStmts.set.run(id, 'studio', String(vid), stamp);
        }
      })();
      progress({ phase: 'files', done: i, total: ids.length });
      await tick(true);
    }

    /* Quick notes: the most used tags. */
    if (opts.quickNotes && plan.topTags.length) {
      progress({ phase: 'quickNotes', done: 0, total: plan.topTags.length });
      db.transaction(() => {
        const has = db.prepare('SELECT 1 FROM saved_notes WHERE text = ?');
        for (const t of plan.topTags) {
          if (log.item(db, plan.sourceKey, 'quicknote', t.name) !== undefined) continue;
          const made = !has.get(t.name);
          if (made) {
            database.addSavedNote(t.name);
            out.quickNotes++;
          }
          const row = db.prepare('SELECT id, text, color FROM saved_notes WHERE text = ?').get(t.name);
          log.setItem(db, plan.sourceKey, 'quicknote', t.name, row ? row.id : null);
          if (made && row) log.setItem(db, plan.sourceKey, 'quicknote-created', t.name, row.id, { text: row.text, color: row.color });
        }
      })();
      await tick(true);
    }

    /* Groups -> collections inside the "Stash groups" folder. */
    if (opts.groups && plan.groups.length) {
      progress({ phase: 'groups', done: 0, total: plan.groups.length });
      let folderId = null;
      const folderAlive = db.prepare("SELECT 1 FROM collections WHERE id = ? AND kind = 'folder'");
      let folderGone = false;
      // null: the user deleted the folder while this Add ran (left deleted).
      const folder = () => {
        if (folderGone) return null;
        if (folderId != null) {
          if (folderAlive.get(folderId)) return folderId;
          folderGone = true;
          return null;
        }
        const logged = log.item(db, plan.sourceKey, 'folder', 'groups');
        if (logged != null && db.prepare("SELECT 1 FROM collections WHERE id = ? AND kind = 'folder'").get(logged)) return (folderId = logged);
        const found = db.prepare("SELECT id FROM collections WHERE parent_id IS NULL AND kind = 'folder' AND LOWER(name) = LOWER(?) ORDER BY id LIMIT 1").get(FOLDER_NAME);
        if (found) {
          folderId = found.id;
          // Made by another Stash library: this one stands behind it too (the
          // last one taken out removes it while unchanged and empty).
          const made = db.prepare("SELECT value FROM stash_import_items WHERE kind = 'folder-created' AND vault_id = ? AND value IS NOT NULL LIMIT 1").get(folderId);
          if (made) log.setItem(db, plan.sourceKey, 'folder-created', 'groups', folderId, made.value);
        } else {
          folderId = database.createCollection(freeName(db, FOLDER_NAME, null), { kind: 'folder' }).id;
          out.collections.folder = true;
          log.setItem(db, plan.sourceKey, 'folder-created', 'groups', folderId, collectionSnapshot(db, folderId));
        }
        log.setItem(db, plan.sourceKey, 'folder', 'groups', folderId);
        return folderId;
      };
      let n = 0;
      for (const g of plan.groups) {
        db.transaction(() => {
          const logged = log.item(db, plan.sourceKey, 'group', g.id);
          const live = db.prepare('SELECT 1 FROM collections WHERE id = ?');
          const alive = db.prepare('SELECT 1 FROM media WHERE id = ?');
          const ids = g.mediaIds.filter((id) => alive.get(id));
          if (logged !== undefined) {
            // Deleted by the user since: left deleted.
            if (logged == null || !live.get(logged)) return;
            const inColl = db.prepare('SELECT 1 FROM collection_items WHERE collection_id = ? AND media_id = ?');
            // A file this import put in the collection before and that is gone from it now was
            // taken out by the user: it stays out. Only files never added before are new (plan.js agrees).
            const putBefore = db.prepare('SELECT 1 FROM stash_import_coll_items WHERE source = ? AND collection_id = ? AND media_id = ?');
            const fresh = ids.filter((id) => !inColl.get(logged, id) && !putBefore.get(plan.sourceKey, logged, id));
            // Still as this import left it? Then the snapshot follows what it adds
            // now; changed by the user since, it stays the user's (Take out keeps it).
            const snapRow = db.prepare("SELECT value FROM stash_import_items WHERE source = ? AND kind = 'group' AND stash_key = ?").get(plan.sourceKey, String(g.id));
            const untouched = snapRow && snapRow.value === JSON.stringify(collectionSnapshot(db, logged));
            const added = fresh.length ? database.addToCollection(logged, fresh) : 0;
            for (const id of fresh) log.addCollItem(db, plan.sourceKey, logged, id);
            if (untouched) log.setItem(db, plan.sourceKey, 'group', g.id, logged, collectionSnapshot(db, logged));
            if (added) { out.collections.updated++; out.collections.files += added; }
            return;
          }
          if (!ids.length) return;
          const parentId = folder();
          if (parentId == null) { out.collections.leftDeleted++; return; }
          const name = freeName(db, cleanGroupName(g.name), parentId);
          const coll = database.createCollection(name, { parentId });
          out.collections.files += database.addToCollection(coll.id, ids);
          out.collections.created++;
          log.setItem(db, plan.sourceKey, 'group', g.id, coll.id, collectionSnapshot(db, coll.id));
          for (const id of ids) log.addCollItem(db, plan.sourceKey, coll.id, id);
        })();
        progress({ phase: 'groups', done: ++n, total: plan.groups.length });
        await tick();
      }
      await tick(true);
    }

    /* Saved filters -> saved searches. */
    const fits = plan.filters.filter((f) => f.fit);
    if (opts.savedSearches && fits.length) {
      progress({ phase: 'savedSearches', done: 0, total: fits.length });
      db.transaction(() => {
        const byName = db.prepare('SELECT id FROM saved_searches WHERE name = ?');
        for (const f of fits) {
          if (log.item(db, plan.sourceKey, 'filter', f.id) !== undefined) continue;
          const have = byName.get(f.name);
          if (have) {
            out.savedSearches.already.push(f.name);
            log.setItem(db, plan.sourceKey, 'filter', f.id, have.id);
            continue;
          }
          const order = db.prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM saved_searches').get().n;
          const info = database.addSavedSearch(f.name, f.searchText, f.filters, order);
          const sid = Number(info.lastInsertRowid);
          log.setItem(db, plan.sourceKey, 'filter', f.id, sid);
          const made = db.prepare('SELECT name, search_text, filters FROM saved_searches WHERE id = ?').get(sid);
          log.setItem(db, plan.sourceKey, 'filter-created', f.id, sid, made);
          out.savedSearches.added++;
        }
      })();
      await tick(true);
    }

    /* People: written by the handler another module provides. */
    if (opts.people && people) {
      const fn = typeof people === 'function' ? people : (people && typeof people.apply === 'function' ? people.apply.bind(people) : null);
      if (fn) {
        progress({ phase: 'people', done: 0, total: plan.people.links.length });
        out.people = await fn({
          db,
          sourceKey: plan.sourceKey,
          performers: plan.people.performers,
          links: plan.people.links,
          readBlob: (md5) => source.blobs.read(md5),
          tick,
          progress: (done, total) => progress({ phase: 'people', done, total }),
          log: {
            item: (kind, key) => log.item(db, plan.sourceKey, kind, key),
            setItem: (kind, key, vaultId, value) => log.setItem(db, plan.sourceKey, kind, key, vaultId, value),
            addLink: (personId, mediaId) => log.addLink(db, plan.sourceKey, personId, mediaId),
          },
        }) ?? null;
        await tick(true);
      }
    }

    /* Pictures of the studios this run created. */
    if (newStudios.length) {
      const write = coverWriter || ((id, buf, type) => studios.setCoverUpload(id, buf, type, { timeoutMs: DECODE.timeoutMs }));
      progress({ phase: 'pictures', done: 0, total: newStudios.length });
      let n = 0;
      for (const s of newStudios) {
        await tick(true);
        try {
          const buf = await source.blobs.read(s.blob);
          const type = pictureType(buf);
          if (!type) throw new Error('not a picture Vault takes');
          if (!studioAlive.get(s.id)) continue;   // deleted by the user meanwhile
          await write(s.id, buf, type);
          out.studios.pictures++;
          // The cover moved the studio's updated_at: what Take out compares with.
          if (studioAlive.get(s.id)) {
            const sk = db.prepare("SELECT stash_key FROM stash_import_items WHERE source = ? AND kind = 'studio-created' AND vault_id = ?").get(plan.sourceKey, s.id);
            if (sk) log.setItem(db, plan.sourceKey, 'studio-created', sk.stash_key, s.id, { updated_at: studioStamp(db, s.id) });
          }
        } catch (err) {
          if (err && err.code === 'STASH_CANCELED') throw err;
          if (err && err.status === 404) continue;   // deleted while the picture was decoded
          out.studios.picturesFailed++;
        }
        progress({ phase: 'pictures', done: ++n, total: newStudios.length });
      }
    }
    return out;
  } catch (err) {
    state = err && err.code === 'STASH_CANCELED' ? 'canceled' : 'failed';
    if (state === 'canceled') out.canceled = true;
    throw err;
  } finally {
    log.finishRun(db, runId, state, out);
  }
}

/**
 * What a collection (or folder) is now, as Take out compares it: name,
 * description, the folder it is in, and (collections) its files in order.
 */
function collectionSnapshot(db, id) {
  const c = db.prepare('SELECT name, description, parent_id, kind FROM collections WHERE id = ?').get(id);
  if (!c) return null;
  const out = { name: c.name, description: c.description ?? null, parent_id: c.parent_id ?? null };
  if (c.kind !== 'folder') out.items = db.prepare('SELECT media_id FROM collection_items WHERE collection_id = ? ORDER BY position, added_at').pluck().all(id);
  return out;
}

/** A studio's updated_at now (Take out keeps a studio whose stamp moved since: the user's edit). */
function studioStamp(db, id) {
  const r = db.prepare('SELECT updated_at FROM studios WHERE id = ?').get(id);
  return r ? r.updated_at : null;
}

/**
 * The views_date / done_date log of one library for one file: `own`, this
 * library's own latest play / O date (whether or not it had to write it),
 * and `before`, the latest value no library backs (the user's, or what was
 * there before any import). A run again keeps the earlier `before` unless the
 * column now holds a date no library backs (the user watched since): then
 * that date is the newer `before`. Take out puts the latest date still
 * backed by something (lib/stash/takeout.js).
 */
function dateLog(prevJson, current, own, others = []) {
  const parse = (v) => { try { return JSON.parse(v); } catch { return null; } };
  const prev = prevJson ? parse(prevJson) : null;
  const os = others.map((o) => parse(o.value)).filter(Boolean);
  const ownOf = (o) => (o.own !== undefined ? o.own : o.wrote) ?? null;
  const latest = (vs) => vs.filter((v) => v != null).sort().pop() ?? null;
  let before;
  if (prev && Object.prototype.hasOwnProperty.call(prev, 'before')) {
    // Run again. The column holds a date no library backs: the user's, newer than what was logged.
    const backed = new Set([ownOf(prev), ...os.map(ownOf)].filter((v) => v != null));
    if (current != null && !backed.has(current)) before = latest([prev.before ?? null, current]);
    else before = latest([prev.before ?? null, ...os.map((o) => o.before ?? null)]);
  } else if (current != null && os.some((o) => ownOf(o) === current)) {
    // The column now: another library's own date, or the user's (or what was there before any import).
    before = latest(os.map((o) => o.before ?? null));
  } else before = current ?? null;
  return JSON.stringify({ before, own: own ?? null });
}

function cleanGroupName(name) {
  const s = details.cleanLabel(name || '');
  return (s || 'Group').slice(0, 200);
}

/** name, or "name (2)", "name (3)" ... free among a folder's children (case-insensitive). */
function freeName(db, name, parentId) {
  const taken = db.prepare('SELECT 1 FROM collections WHERE LOWER(name) = LOWER(?) AND parent_id IS ?');
  if (!taken.get(name, parentId)) return name;
  for (let n = 2; ; n++) {
    const candidate = `${name} (${n})`;
    if (!taken.get(candidate, parentId)) return candidate;
  }
}

module.exports = { collectionSnapshot, applyPlan, emptyResult, studioBody, pictureType, freeName, FOLDER_NAME };
