/**
 * The "Look" step: from what was read and matched, what an import would
 * add, as counts for the screen, plus the plan the Add step follows.
 *
 * plan = {
 *   sourceKey, look,
 *   mediaItem: Map mediaId -> item key (each Vault file gets one Stash item),
 *   targets:   Map item key -> [{ mediaId, how }],
 *   topTags:   [{ id, name, files }] (10 most used by matched files),
 *   studios:   [stash studio id] used by matched items,
 *   groups:    [{ id, name, mediaIds }] with at least one matched file, Stash order,
 *   filters:   convertFilter() answers,
 *   people:    { performers: [record], links: [{ mediaId, performerIds }] },
 *   addPaths:  [path] the files of items not in Vault yet that are on this
 *              computer, as Vault sees them (through the folder mappings),
 *              of a kind Vault imports: what "Add them to Vault" adds,
 * }
 *
 * Not in Vault yet, per Stash item (a scene or an image), first answer wins:
 *   addable      one of its files is on this computer, of a kind Vault imports
 *   inTrash      a file of it is a Vault row in the trash (left alone, never added)
 *   inVault      a file of it is a Vault row another Stash entry took (never added)
 *   unsupported  on this computer, but no file of a kind Vault imports
 *   notThere     under a folder placed by hand, but not there (the hand
 *                mapping's found/total says so: a wrong folder shows at once)
 *   missing      its Stash root folder is here, the file is not (deleted, moved)
 *   unreachable  its Stash root folder is not on this computer (Stash in
 *                Docker or on another computer): listed by root folder, each
 *                one can be placed by hand (job.setMapping)
 * A root folder is a Stash folder with no parent (a library path).
 *
 * Which paths are looked up at all (lib/stash/paths.js lookablePath): the
 * paths come from the Stash file, which may be someone else's, and looking
 * one up on a network share makes Windows send the user's sign-in to that
 * server. So only plain absolute paths are looked up, and a share only on a
 * server Vault already reads (a matched file of Vault's, a learned mapping's
 * Vault folder), one the user placed a folder on by hand, or one named in the
 * library paths of the user's own Stash config (trustedPaths: only for the
 * Stash found through the home folder). Device, pipe, "..", stream and other
 * odd paths never are. A root folder not looked up is unreachable, flagged
 * notChecked when it is on a share, and the user can place it by hand.
 * Lookups are asynchronous, so a slow share never holds the server.
 */

'use strict';

const details = require('../detail-fields');
const log = require('./log');
const { decide, normalizeOptions, tagNames } = require('./decide');
const { convertFilter } = require('./filters');
const fs = require('fs');
const { mappedFolder, segs, fold, pathKey } = require('./match');
const { lookablePath, uncHost } = require('./paths');

const HOW_RANK = { path: 0, mapping: 1, hash: 2 };
const MAX_FOLDERS = 50;
const TOP_TAGS = 10;
const MAX_UNREACHABLE = 20;
const MAX_MAPPINGS = 50;        // learned mappings listed on the Look (the page shows 3)
const MAX_ROOTS = 200;          // Stash root folders read (a real Stash has a few library paths)
const MAX_FOLDER_TEXT = 4096;   // characters of a folder shown on the Look (the mapping route takes no longer one)

/** What is on disk (tests replace it): a plain file, a folder. Asynchronous: a slow share never holds the server. */
const DISK = {
  file: async (p) => { try { return (await fs.promises.stat(p)).isFile(); } catch { return false; } },
  dir: async (p) => { try { return (await fs.promises.stat(p)).isDirectory(); } catch { return false; } },
};

/** The servers Vault may look on (lower case), from paths Vault already reads or the user vouched for. */
function allowedHosts(paths) {
  const hosts = new Set();
  for (const p of paths) {
    const h = uncHost(p);
    if (h && h !== '.' && h !== '?') hosts.add(h);
  }
  return hosts;
}

/** "D:" (a mapped drive root) as the folder "D:\". */
const driveRoot = (p) => (/^[A-Za-z]:$/.test(p) ? `${p}\\` : p);

/** The kind Vault records a path as (lib/import-add.js), or null when Vault does not import it. */
function vaultMediaType(p) { return require('../import-add').mediaTypeOf(p); }

/** Stash's root folders (no parent), shortest first; [] when the table cannot tell. */
function stashRoots(sdb) {
  try {
    const cols = new Set(sdb.prepare('PRAGMA table_info(folders)').all().map((c) => c.name));
    if (!cols.has('parent_folder_id')) return [];
    const zip = cols.has('zip_file_id') ? 'AND zip_file_id IS NULL' : '';
    return sdb.prepare(`SELECT substr(path, 1, 32767) AS path FROM folders WHERE parent_folder_id IS NULL ${zip} LIMIT ${MAX_ROOTS}`).pluck().all()
      .filter((p) => typeof p === 'string' && p)
      .map((p) => ({ path: p, segs: segs(p).map(fold) }))
      .sort((a, b) => a.segs.length - b.segs.length);
  } catch { return []; }
}

/** Is `p` (segments, folded) at or under `under`? */
function isUnder(pSegs, underSegs) {
  if (pSegs.length < underSegs.length) return false;
  for (let k = 0; k < underSegs.length; k++) if (pSegs[k] !== underSegs[k]) return false;
  return true;
}

const ROW_COLS = `id, filename, created_at, user_notes, user_rating, view_count, last_viewed_at, last_position,
  done_count, last_done_at, studio_id, dupe_group`;

/** Fresh rows for these ids, in blocks. */
function readRows(db, ids) {
  const out = new Map();
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    for (const r of db.prepare(`SELECT ${ROW_COLS} FROM media WHERE id IN (${chunk.map(() => '?').join(',')})`).all(...chunk)) out.set(r.id, r);
  }
  return out;
}

/**
 * The Vault row at a path, the way Add them to Vault (lib/import-add) looks:
 * exact, then (Windows) any case or either slash. Then, for a file moved
 * to Vault's trash folder, a trashed row that came from that path (only
 * with its index: never a scan of the table). Database reads only.
 *
 * The any-case step (watchers store.rowAt) is a NOCASE lookup that scans the
 * whole media table until the background index idx_media_filepath_nocase
 * exists (a big library just unlocked). Without that index it is not used:
 * one paged pass over media instead, done once per Look and only when a
 * lookup needs it, keeps the rows whose file name some of the asked paths
 * have, keyed by the folded path (match.js pathKey). The number of table
 * passes does not grow with the number of files asked about.
 */
const ROWAT_PAGE = 5000;
let _scans = 0;   // tests: table passes made by the fallback

function hasIndex(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(name);
}

function rowLookup(db, wantNames) {
  const win = process.platform === 'win32';
  const database = require('../database');
  const nocase = win && hasIndex(db, 'idx_media_filepath_nocase');
  const trashIdx = hasIndex(db, 'idx_media_trash_origin');
  const exact = db.prepare('SELECT id, user_trashed FROM media WHERE filepath = ?');
  let folded = null;   // pathKey -> row, built at most once
  const foldedRow = (p) => {
    if (!folded) {
      folded = new Map();
      _scans++;
      const page = db.prepare(`SELECT id, filepath, user_trashed FROM media WHERE id > ? ORDER BY id LIMIT ${ROWAT_PAGE}`);
      let last = 0;
      for (;;) {
        const rows = page.all(last);
        if (!rows.length) break;
        for (const r of rows) {
          last = r.id;
          if (typeof r.filepath !== 'string') continue;
          const sg = segs(r.filepath);
          if (!wantNames.has(fold(sg[sg.length - 1] || ''))) continue;
          const k = pathKey(r.filepath);
          if (!folded.has(k)) folded.set(k, r);
        }
      }
    }
    return folded.get(pathKey(p)) || null;
  };
  return (p) => {
    try {
      let row = database.getByPath(p) || null;
      if (!row && win) {
        if (nocase) row = require('../watchers/store').rowAt(p) || null;
        else {
          const alt = p.includes('\\') ? p.replace(/\\/g, '/') : null;
          row = (alt && exact.get(alt)) || foldedRow(p);
        }
      }
      if (row) return row;
      if (trashIdx) {
        const nc = win ? ' COLLATE NOCASE' : '';
        return db.prepare(`SELECT id, user_trashed FROM media WHERE user_trashed = 1 AND trashed_original_path${nc} = ? LIMIT 1`).get(p) || null;
      }
    } catch { /* no row */ }
    return null;
  };
}

/**
 * @param {object} o { stash, match, db, source, tick }
 *   source: { kind, name, version, newer, blobs: { storage }, db }
 */
async function buildPlan({ stash, match, db, source, tick = async () => {}, disk = DISK, mediaTypeOf = vaultMediaType, trustedPaths = [], rowAt = null }) {
  log.ensure(db);
  const sourceKey = log.sourceKey(source.db);
  if (!rowAt) {
    // File names of the Stash files not matched: the only ones asked about.
    const wantNames = new Set();
    for (const f of stash.files.values()) if (!match.byFile.has(f.id)) wantNames.add(fold(f.basename));
    rowAt = rowLookup(db, wantNames);
  }

  /* Items -> Vault files. */
  const targets = new Map();
  const mediaItem = new Map();
  const itemHow = new Map();
  for (const it of stash.items.values()) {
    const list = [];
    for (const fid of it.fileIds) {
      const m = match.byFile.get(fid);
      if (!m || mediaItem.has(m.mediaId)) continue;
      mediaItem.set(m.mediaId, it.key);
      list.push(m);
    }
    if (list.length) {
      targets.set(it.key, list);
      itemHow.set(it.key, list.reduce((best, m) => (HOW_RANK[m.how] < HOW_RANK[best] ? m.how : best), list[0].how));
    }
  }

  /* Counts per kind, and where the missing ones are. */
  const kinds = { scene: null, image: null };
  for (const k of Object.keys(kinds)) kinds[k] = { total: 0, matched: 0, byPath: 0, byMapping: 0, byHash: 0, notInVault: 0, withoutFile: 0, files: 0 };
  const folders = new Map();
  const roots = stashRoots(source.db);
  const rootOf = (p) => {
    const ps = segs(p).map(fold);
    const r = roots.find((x) => isUnder(ps, x.segs));
    return r ? r.path : null;
  };
  const hosts = allowedHosts([
    ...[...match.rows.values()].map((r) => r.path),
    ...match.mappings.map((m) => m.to),
    ...(Array.isArray(trustedPaths) ? trustedPaths : []),
  ]);
  const lookable = (p) => lookablePath(p, { hosts });
  const dirSeen = new Map();
  const dirHere = async (d) => {
    const k = driveRoot(d);
    if (!lookable(k)) return false;
    let v = dirSeen.get(k);
    if (v === undefined) { v = !!(await disk.dir(k)); dirSeen.set(k, v); }
    return v;
  };
  const fileHere = async (p) => lookable(p) && !!(await disk.file(p));
  const notChecked = new Set();   // unreachable roots on a share Vault did not look on
  const reach = { addable: 0, inTrash: 0, inVault: 0, unsupported: 0, notThere: 0, missing: 0, unreachable: 0 };
  // The same answers counted in files (a Stash scene can have more than one):
  // what the page shows, as "Add them to Vault" counts files too.
  const reachFiles = { count: 0, addable: 0, inTrash: 0, inVault: 0, unsupported: 0, notThere: 0, missing: 0, unreachable: 0 };
  const unreachable = new Map();   // Stash root folder (or the file's own folder) -> files
  const addPaths = [];
  const hand = match.mappings.filter((m) => m.hand).map((m) => ({ ...m, key: m.fromSegs.map(fold), total: 0, found: 0 }));
  const handOf = (p) => { const ps = segs(p).map(fold); return hand.filter((h) => isUnder(ps, h.key)); };
  for (const it of stash.items.values()) {
    const c = kinds[it.kind];
    c.total++;
    const how = itemHow.get(it.key);
    const first = stash.files.get(it.fileIds[0]);
    const hs = first ? handOf(first.path) : [];
    const nf = it.fileIds.filter((fid) => stash.files.has(fid)).length;   // files, for the counts in files
    for (const h of hs) h.total += nf;
    if (how) {
      c.matched++;
      c.files += targets.get(it.key).length;
      if (how === 'path') c.byPath++; else if (how === 'mapping') c.byMapping++; else c.byHash++;
      for (const h of hs) h.found += nf;
    } else {
      c.notInVault++;
      if (!first) { c.withoutFile++; await tick(); continue; }
      reachFiles.count += nf;
      const folder = mappedFolder(first.dir, match.mappings);
      folders.set(folder, (folders.get(folder) || 0) + nf);
      // Is it on this computer, where Vault would look for it?
      let here = false;
      let trashed = false;
      let present = false;
      const paths = [];
      for (const fid of it.fileIds) {
        const f = stash.files.get(fid);
        if (!f) continue;
        const p = mappedFolder(f.path, match.mappings);
        // Already a Vault row (in the trash, or taken by another Stash
        // entry): never offered for adding, it would only be "there already".
        const row = rowAt(p);
        if (row) { if (row.user_trashed) trashed = true; else present = true; continue; }
        if (!(await dirHere(mappedFolder(f.dir, match.mappings))) || !(await fileHere(p))) continue;
        here = true;
        if (mediaTypeOf(p)) paths.push(p);
      }
      if (here) for (const h of hs) h.found += nf;
      if (paths.length) { reach.addable++; reachFiles.addable += paths.length; addPaths.push(...paths); }
      else if (trashed) { reach.inTrash++; reachFiles.inTrash += nf; }
      else if (present) { reach.inVault++; reachFiles.inVault += nf; }
      else if (here) { reach.unsupported++; reachFiles.unsupported += nf; }
      else if (hs.length) { reach.notThere++; reachFiles.notThere += nf; }
      else {
        const root = rootOf(first.path) || first.dir;
        const mappedRoot = mappedFolder(root, match.mappings);
        if (await dirHere(mappedRoot)) { reach.missing++; reachFiles.missing += nf; }
        else {
          reach.unreachable++;
          reachFiles.unreachable += nf;
          unreachable.set(root, (unreachable.get(root) || 0) + nf);
          if (uncHost(mappedRoot) != null && !lookable(driveRoot(mappedRoot))) notChecked.add(root);
        }
      }
    }
    await tick();
  }
  const shown = (folder) => folder.slice(0, MAX_FOLDER_TEXT);
  const unreachableList = [...unreachable].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([folder, count]) => ({ folder: shown(folder), count, ...(notChecked.has(folder) ? { notChecked: true } : {}) }));
  const folderList = [...folders].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([folder, count]) => ({ folder: shown(folder), count }));

  /* What the files would get. */
  const opts = normalizeOptions({});
  const would = { files: mediaItem.size, detailsNote: 0, tagsNote: 0, rating: 0, views: 0, plays: 0, resume: 0, finishers: 0, finishes: 0, studio: 0 };
  const ids = [...mediaItem.keys()];
  const tagFiles = new Map();
  const studioFiles = new Map();   // stash studio id -> Vault files that would get it
  // A duplicate group shares its notes (database.setGroupNotes): the Add
  // writes a note once for the group, so it is counted once.
  const groupNotes = new Set();
  const noteCounts = (r, kind, dec) => {
    if (!dec || dec.op === 'log') return false;
    if (r.dupe_group == null) return true;
    const k = `${r.dupe_group}\u0000${kind}\u0000${dec.text}`;
    if (groupNotes.has(k)) return false;
    groupNotes.add(k);
    return true;
  };
  for (let i = 0; i < ids.length; i += 250) {
    const rows = readRows(db, ids.slice(i, i + 250));
    const stamps = new Map([...rows.values()].map((r) => [r.id, r.created_at ?? null]));
    const logs = log.mediaLogs(db, stamps, sourceKey);
    for (const r of rows.values()) {
      const it = stash.items.get(mediaItem.get(r.id));
      const d = decide(r, it, logs.get(r.id), opts, stash.tags);
      if (noteCounts(r, 'details', d.details)) would.detailsNote++;
      if (noteCounts(r, 'tags', d.tags)) would.tagsNote++;
      if (d.rating) would.rating++;
      if (d.views && d.views.add > 0) { would.views++; would.plays += d.views.add; }
      if (d.resume) would.resume++;
      if (d.done && d.done.add > 0) { would.finishers++; would.finishes += d.done.add; }
      if (d.studio != null && stash.studios.has(d.studio)) {
        let a = studioFiles.get(d.studio);
        if (!a) studioFiles.set(d.studio, a = []);
        a.push(r.id);
      }
      for (const id of new Set(it.tagIds)) if (stash.tags.has(id)) tagFiles.set(id, (tagFiles.get(id) || 0) + 1);
    }
    await tick();
  }

  /* Top tags -> quick notes. */
  const topTags = [...tagFiles].map(([id, files]) => ({ id, name: tagNames({ tagIds: [id] }, stash.tags)[0], files }))
    .filter((t) => t.name)
    .sort((a, b) => b.files - a.files || a.name.localeCompare(b.name))
    .slice(0, TOP_TAGS);
  const savedNotes = new Set(db.prepare('SELECT text FROM saved_notes').pluck().all());
  const quickNew = topTags.filter((t) => !savedNotes.has(t.name) && log.item(db, sourceKey, 'quicknote', t.name) === undefined);

  /* Studios: only those at least one file would get (a file keeps the
     studio it has). A studio an earlier import made and the user deleted
     since stays deleted, and its files get no studio from the import (as
     deleted collections and people). */
  const used = new Set();
  const studioInfo = { used: 0, new: 0, existing: 0, deleted: 0, newNames: [] };
  const byKey = db.prepare('SELECT id FROM studios WHERE name_key = ?');
  const alive = db.prepare('SELECT 1 FROM studios WHERE id = ?');
  for (const [sid, files] of studioFiles) {
    const s = stash.studios.get(sid);
    const name = details.cleanLabel(s.name);
    const logged = log.item(db, sourceKey, 'studio', sid);
    if (logged !== undefined && (logged == null || !alive.get(logged))) { studioInfo.deleted++; continue; }
    if (logged != null || (name && byKey.get(details.labelKey(name)))) studioInfo.existing++;
    else if (name && name.length <= details.MAX_NAME) {
      studioInfo.new++;
      if (studioInfo.newNames.length < 20) studioInfo.newNames.push(name);
    } else continue;   // a name Vault cannot use: left out
    used.add(sid);
    would.studio += files.length;
  }
  studioInfo.used = used.size;

  /* Groups with at least one matched file, items in scene_index order. */
  const groups = [];
  for (const g of stash.groups) {
    const mediaIds = [];
    for (const s of g.scenes) for (const m of targets.get(`scene:${s.sceneId}`) || []) mediaIds.push(m.mediaId);
    if (mediaIds.length) groups.push({ id: g.id, name: g.name, mediaIds: [...new Set(mediaIds)] });
  }
  // What an Add would do with each (as lib/stash/apply.js decides): make a
  // new collection, add files to one an earlier run made, or nothing (all
  // there already, or the collection was deleted since and stays deleted).
  // One matched scene can sit in any number of groups (a hostile Stash), so
  // the lookups are prepared once and run in slices of a few hundred, each
  // slice in one read transaction (one file lock, not one per lookup), with
  // a tick between slices (security review pass 5, finding 29).
  const groupInfo = { new: 0, grow: 0, already: 0, deleted: 0 };
  {
    const groupLog = db.prepare("SELECT vault_id FROM stash_import_items WHERE source = ? AND kind = 'group' AND stash_key = ?");
    const live = db.prepare('SELECT 1 FROM collections WHERE id = ?');
    const inColl = db.prepare('SELECT 1 FROM collection_items WHERE collection_id = ? AND media_id = ?');
    // Put there by this import before and gone now: the user took it out, it stays out (apply.js).
    const putBefore = db.prepare('SELECT 1 FROM stash_import_coll_items WHERE source = ? AND collection_id = ? AND media_id = ?');
    let i = 0;
    const slice = db.transaction(() => {
      let work = 0;
      while (i < groups.length && work < 256) {
        const g = groups[i++];
        work++;
        const r = groupLog.get(sourceKey, String(g.id));
        const logged = r ? r.vault_id : undefined;   // as log.item answers
        if (logged === undefined) { groupInfo.new++; continue; }
        if (logged == null || !live.get(logged)) { groupInfo.deleted++; continue; }
        let grows = false;
        for (const id of g.mediaIds) {
          work++;
          if (!inColl.get(logged, id) && !putBefore.get(sourceKey, logged, id)) { grows = true; break; }
        }
        if (grows) groupInfo.grow++; else groupInfo.already++;
      }
    });
    while (i < groups.length) {
      slice();
      await tick();
    }
  }

  /* Saved filters. A filter an earlier run brought in, or one with the name
     of a saved search you have, is left alone by an Add (apply.js). */
  const filters = stash.filters.map((f) => ({ id: f.id, ...convertFilter(f, stash.studios) }));
  const searchNamed = db.prepare('SELECT 1 FROM saved_searches WHERE name = ?');
  const searchAlive = db.prepare('SELECT 1 FROM saved_searches WHERE id = ?');
  // 'have': it is in Vault; 'deleted': an earlier run brought it in and you deleted it since
  // (an Add leaves it deleted, as collections); null: an Add brings it in.
  const filterState = (f) => {
    const logged = log.item(db, sourceKey, 'filter', f.id);
    if (logged === undefined) return searchNamed.get(f.name) ? 'have' : null;
    if (logged != null && searchAlive.get(logged)) return 'have';
    return searchNamed.get(f.name) ? 'have' : 'deleted';
  };

  /* Pictures this Stash has for studios and people (the Look says when they cannot be reached). */
  let studioPics = 0;
  let peoplePics = 0;
  for (const s of stash.studios.values()) if (s.imageBlob) studioPics++;
  for (const p of stash.performers.values()) if (p.imageBlob) peoplePics++;

  /* People: the records and, per matched file, who is in it (another module writes them). */
  const links = [];
  const withFiles = new Set();
  let linkCount = 0;
  for (const [mediaId, key] of mediaItem) {
    const it = stash.items.get(key);
    const performerIds = [...new Set(it.performerIds)].filter((id) => stash.performers.has(id));
    if (!performerIds.length) continue;
    links.push({ mediaId, performerIds });
    linkCount += performerIds.length;
    for (const id of performerIds) withFiles.add(id);
  }

  const learned = match.mappings.filter((m) => !m.hand);
  const look = {
    stash: {
      name: source.name, kind: source.kind, schema: source.version, newer: !!source.newer,
      pictures: source.blobs ? source.blobs.storage : 'none',
      // How many studios and people in this Stash have a picture (any, not only the ones brought in).
      pictureCount: { studios: studioPics, people: peoplePics },
    },
    scenes: kinds.scene,
    images: kinds.image,
    mappings: learned.slice(0, MAX_MAPPINGS).map((m) => ({ from: m.from, to: m.to, votes: m.votes })),
    moreMappings: Math.max(0, learned.length - MAX_MAPPINGS),
    handMappings: hand.map((h) => ({ from: h.from, to: h.to, found: h.found, total: h.total })),
    hashed: match.hashed,
    notInVault: {
      count: kinds.scene.notInVault + kinds.image.notInVault,
      folders: folderList.slice(0, MAX_FOLDERS),
      moreFolders: Math.max(0, folderList.length - MAX_FOLDERS),
      ...reach,
      files: reachFiles,   // the same in files; folder lists and hand mappings count files too
      unreachableFolders: unreachableList.slice(0, MAX_UNREACHABLE),
      moreUnreachable: Math.max(0, unreachableList.length - MAX_UNREACHABLE),
    },
    would,
    topTags: topTags.map((t) => ({ name: t.name, files: t.files })),
    quickNotes: { new: quickNew.length, names: quickNew.map((t) => t.name) },
    studios: studioInfo,
    groups: { count: groups.length, names: groups.slice(0, 50).map((g) => g.name), ...groupInfo },
    savedFilters: {
      // have: an Add leaves it alone (brought in before, or a saved search of that name is yours).
      fit: filters.filter((f) => f.fit).map((f) => {
        const s = filterState(f);
        return { name: f.name, ...(s === 'have' ? { have: true } : s === 'deleted' ? { deleted: true } : {}) };
      }),
      noFit: filters.filter((f) => !f.fit).map((f) => ({ name: f.name, reason: f.reason })),
    },
    people: {
      performers: stash.performers.size, withFiles: withFiles.size, links: linkCount,
      // new, existing, removed, and of the existing ones: upToDate (an Add changes nothing for them)
      ...(await require('./people').lookCounts(db, sourceKey, stash.performers, withFiles, tick,
        { links, pictures: !!(source.blobs && source.blobs.storage !== 'none') })),
    },
  };

  return {
    sourceKey, look, mediaItem, targets, topTags, studios: [...used], studioFiles, groups, filters,
    people: { performers: [...stash.performers.values()], links },
    addPaths,
    hosts: [...hosts],   // job.addMissing checks every path again with these
  };
}

module.exports = { buildPlan, readRows, ROW_COLS, DISK, allowedHosts, rowLookup, _scans: () => _scans };
