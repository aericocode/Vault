/* =========================================================================
   COLLECTIONS - Hierarchical collections (folders of collections + playlists)

   Model: collections.kind = 'folder' | 'collection'. Folders hold other
   collections/folders (via parent_id); ONLY collections hold media items.
   A collection IS a playlist when played; a folder plays as the deduped union
   of its whole subtree.

   Surfaces (flat, emoji-free, app dark tokens):
   - Collections TAB: breadcrumb chips + folder cards + collection mosaic cards,
     drill in/out, per-card ⋯ menu (Rename / Move to… / Duplicate / Delete).
   - Add-to-collection PICKER: instant tree from cache, square checkboxes,
     type-ahead, + New collection / + New folder, optimistic toggle.
   ========================================================================= */

let collectionsList = [];                 // [{id, name, description, parent_id, kind, item_count, child_count, first_ids}]
let collectionMembers = new Map();        // collection id → ordered media_id array (the picker's all/some/none)
let activeCollectionId = null;            // an OPEN collection/folder filters the grid
let currentFolderId = null;               // Collections-tab drill-in context (null = root)

/* ── Inline SVG icons (no external assets — privacy rule) ───────────────── */
const ICON = {
  chevron: '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 6 15 12 9 18"/></svg>',
  folder: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>',
  folderBig: '<svg viewBox="0 0 24 24" width="40" height="40" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>',
  check: '<svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>',
  dash: '<svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="3.5" stroke-linecap="round"><line x1="5" y1="12" x2="19" y2="12"/></svg>',
  plus: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>',
  folderPlus: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v3"/><line x1="12" y1="14" x2="12" y2="20"/><line x1="9" y1="17" x2="15" y2="17"/></svg>',
  dots: '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><circle cx="5" cy="12" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="19" cy="12" r="1.7"/></svg>',
};

/** "1 file", "6 files": what a collection holds, in the words the library uses. */
function collFiles(n) {
  const v = Number(n) || 0;
  return `${v.toLocaleString()} ${v === 1 ? 'file' : 'files'}`;
}

/**
 * A collection's total length as the server added it up (its videos and
 * sound files the library lists by default: not trashed; GET
 * /api/collections, /api/collections/:id and the answers that change its
 * files carry it, with listed_count, how many members the grid lists with no
 * filter set): kept on the collection's entry.
 */
function takeCollectionLength(c, data) {
  if (!c || !data || !Number.isFinite(data.total_seconds)) return;
  c.listed_count = data.listed_count;
  c.timed_count = data.timed_count;
  c.total_seconds = data.total_seconds;
  c.unknown_seconds_count = data.unknown_seconds_count;
  // What the skipped files take off (collection-skips.js); an older server sends none.
  for (const k of ['skipped_count', 'skipped_timed_count', 'skipped_seconds', 'skipped_unknown_count']) {
    if (Number.isFinite(data[k])) c[k] = data[k];
  }
}

/**
 * This page's writes of a collection's order or files go one after another
 * (a drag, Alt+arrows, a shape, Custom, a saved order loaded, Add, Remove,
 * every Undo): each starts once the one before has its answer in, so the
 * order it says it saw (seen, POST /api/collections/:id/order) is the order
 * the page's own last write left, never one in between. A held-down key or
 * quick drags then never trip the server's check on the page's own writes.
 * The counter (seq) moves when a write starts and when it ends: a read of
 * the collection that began before (collectionReadToken) is not taken as
 * the page's copy (collectionReadFresh), so a slow read never puts an older
 * order back under the page.
 */
function collectionOrderTurn(fn) {
  const t = collectionOrderTurn;
  const run = async () => {
    t.seq = (t.seq || 0) + 1;
    try { return await fn(); } finally { t.seq++; }
  };
  const p = (t.tail || Promise.resolve()).then(run, run);
  t.tail = p.catch(() => {});
  return p;
}

/** Taken when a read of a collection starts: { id, seq, n }. */
function collectionReadToken(id) {
  const t = collectionOrderTurn;
  t.reads = (t.reads || 0) + 1;
  return { id, seq: t.seq || 0, n: t.reads };
}

/**
 * The read can stand as the page's copy: no write of this page started or
 * ended since it began, and no later read of the same collection was taken
 * already. A collection the page has no copy of yet always takes it.
 */
function collectionReadFresh(token) {
  const t = collectionOrderTurn;
  if (!token || typeof collectionMembers === 'undefined' || !collectionMembers.has(token.id)) return true;
  const last = (t.lastRead || (t.lastRead = new Map())).get(token.id) || 0;
  if (token.seq !== (t.seq || 0) || token.n < last) return false;
  t.lastRead.set(token.id, token.n);
  return true;
}

/**
 * What the page keeps of a collection, from any server answer about it, in
 * one place and in this order, so no refresh path does half of it:
 *   1. its length fields (takeCollectionLength; the count line reads them),
 *   2. its files (media_ids, when the answer has them),
 *   3. its playlist skips (skipped_ids, collection-skips.js),
 *   4. then what follows: the count line (and the tiles, when the skips
 *      changed), and its saved orders read again when files came or went
 *      (their own skips and length, flow.js flowSavedStale).
 * filesChanged: the caller knows files came or went (an answer without media_ids).
 * read: a read's token (collectionReadToken); a stale read gives its lengths
 * and skips but not its files or what Flow keeps.
 * @returns {boolean} whether its files changed
 */
function takeCollectionAnswer(id, data, { filesChanged = false, read } = {}) {
  if (!data) return false;
  if (read && typeof collectionReadFresh === 'function' && !collectionReadFresh(read)) {
    data = { ...data };
    delete data.media_ids;
    delete data.flow_custom;
  }
  const c = getCollectionById(id);
  if (c) takeCollectionLength(c, data);
  let moved = !!filesChanged;
  let before = null;
  let reordered = false;
  if (Array.isArray(data.media_ids)) {
    before = collectionMembers.has(id) ? collectionMembers.get(id).slice() : null;
    collectionMembers.set(id, data.media_ids);
    if (before) {
      const now = new Set(data.media_ids);
      if (now.size !== before.length || before.some(m => !now.has(m))) moved = true;
      reordered = moved || before.some((m, i) => m !== data.media_ids[i]);
    }
  }
  const active = typeof activeCollectionId !== 'undefined' && activeCollectionId === id;
  // Skips.changed redraws the count line, tiles and selection bar (collection-skips.js).
  if (typeof Skips !== 'undefined' && Array.isArray(data.skipped_ids) && Skips.take(id, data.skipped_ids)) Skips.changed(id);
  else if (active && typeof renderCollectionCount === 'function') renderCollectionCount();
  if (moved && typeof flowSavedStale === 'function') flowSavedStale(id);
  // What Flow keeps for Custom, read again with the files: the panel's lit button follows even when no file moved (another window).
  if (Array.isArray(data.media_ids) && data.flow_custom !== undefined && typeof flowCustomAnswer === 'function') flowCustomAnswer(id, data, { read: true });
  // The order read from the server differs (another window, the library check): the Flow panel's lit button follows.
  if (reordered && typeof flowOrderSynced === 'function') flowOrderSynced(id);
  // Read again while open (a change made elsewhere): files that left are unticked.
  if (active && before && moved && typeof _untickLeftOpenCollection === 'function') _untickLeftOpenCollection(before);
  return moved;
}

/*
 * The open collection's length follows the library: a file probed after it
 * was added (its length now known), trashed or put back moves the library
 * version, and the grid's answer comes again. Then its numbers are asked
 * for once (GET /api/collections/:id), not on opening (openCollection reads
 * them) and not again for the same version.
 */
let _collLengthKey = null;
if (typeof window !== 'undefined' && window.addEventListener) {
  window.addEventListener('vault:results-changed', () => {
    const id = typeof activeCollectionId !== 'undefined' ? activeCollectionId : null;
    const v = typeof Library !== 'undefined' ? Library.version : null;
    if (id == null || v == null) return;
    const key = `${id}|${v}`, before = _collLengthKey;
    if (key === before) return;
    _collLengthKey = key;
    if (!before || !before.startsWith(`${id}|`)) return;   // just opened: already read
    const read = typeof collectionReadToken === 'function' ? collectionReadToken(id) : undefined;
    fetch(`/api/collections/${id}`).then(r => (r.ok ? r.json() : null)).then((data) => {
      if (!data || !getCollectionById(id)) return;
      // Its files and skips too (another window or client may have changed them).
      takeCollectionAnswer(id, data, { read });
      if (activeCollectionId === id && typeof renderReorderNote === 'function') renderReorderNote();
    }).catch(() => {});
  });
}

/** A collections request that failed, as an Error friendlyError can read. */
async function collResponseError(resp) {
  const body = await resp.json().catch(() => ({}));
  const err = new Error(body.error || `Server returned ${resp.status}`);
  err.status = resp.status;
  err.code = body.code;
  if (!body.error) err.name = 'HttpError';
  return err;
}

/* Words for the collection errors the server names by code. */
const COLL_ERROR_TEXT = {
  NAME_TAKEN: 'A collection with that name is already in this folder.',
  CYCLE: 'A folder cannot go inside itself or one of its own folders.',
  BAD_PARENT: 'That folder is no longer there.',
  // Undo of a rearrange (collection-reorder.js) sends the whole old order
  BAD_ORDER: 'Could not undo. Files were added or removed since.',
  // Export (collection-export.js)
  FILES_ENCRYPTED: 'File paths are not available for an encrypted library.',
};

/** One error toast for a collections action ("making the collection"). */
function collErrorToast(err, what) {
  if (err && COLL_ERROR_TEXT[err.code]) showToast(COLL_ERROR_TEXT[err.code], { type: 'error' });
  else showErrorToast(err, what);
}

/* The first load of the list, shared: the boot read (below) and anything that
   needs the list before that read has come back (Back to Stage's goTo). */
let _collectionsFirstLoad = null;
let _collectionsLoaded = false;
function collectionsReady() {
  if (_collectionsLoaded) return Promise.resolve();
  if (!_collectionsFirstLoad) {
    _collectionsFirstLoad = loadCollections().catch(() => { _collectionsFirstLoad = null; });
  }
  return _collectionsFirstLoad;
}

async function loadCollections() {
  try {
    collectionsList = await fetch('/api/collections').then(r => r.json());
    // Prefetch memberships for COLLECTIONS only (folders resolve on open) — the
    // add-to-collection picker reads them for its all/some/none boxes. The
    // grid's collection filters run on the server.
    await Promise.all(
      collectionsList.filter(c => c.kind !== 'folder').map(c => fetchCollectionMembers(c.id, true))
    );
  } catch {
    collectionsList = [];
  }
  _collectionsLoaded = true;
  renderCollectionHeader();
  renderCollectionsTabBar();
  // The grid shows the list only on the Collections tab or inside an open
  // collection; anywhere else (the Library at start) it has nothing to redraw.
  const gridUsesList = (typeof currentTab !== 'undefined' && currentTab === 'collections') || activeCollectionId != null;
  if (gridUsesList && typeof renderResults === 'function') renderResults();
  else {
    // What a grid render would have refreshed beside the tiles.
    if (typeof renderSelectionBar === 'function') renderSelectionBar();
    if (typeof dockAfterGridRender === 'function') dockAfterGridRender();
  }
}


/**
 * The check Remove's Undo sends: what Flow keeps for Custom as the
 * collection's last remove answer gave it (DELETE /api/collections/:id/items,
 * kept on the collection's entry as _flowRow), back unchanged (flow.js
 * flowKeepOf), so the Undo is refused when another window changed it since.
 * undefined: the server said nothing about it.
 */
function collectionUndoGuard(id) {
  const c = getCollectionById(id);
  return c && c._flowRow !== undefined && typeof flowKeepOf === 'function' ? flowKeepOf(c._flowRow) : undefined;
}

/** Read a collection again from the server and redraw what shows it (after a refused write). */
async function collectionResync(id) {
  try { await fetchCollectionMembers(id, true); } catch { return; }
  if (typeof flowMembersChanged === 'function') flowMembersChanged(id);
  if (typeof activeCollectionId !== 'undefined' && activeCollectionId === id) {
    if (typeof renderCollectionHeader === 'function') renderCollectionHeader();
    if (typeof applyFilters === 'function') await applyFilters({ keepPage: true });
  }
}

async function fetchCollectionMembers(id, force = false) {
  if (!force && collectionMembers.has(id)) return collectionMembers.get(id);
  const read = typeof collectionReadToken === 'function' ? collectionReadToken(id) : undefined;
  const data = await fetch(`/api/collections/${id}`).then(r => r.json());
  takeCollectionAnswer(id, { ...data, media_ids: data.media_ids || [] }, { read });
  return collectionMembers.get(id);
}

function getCollectionById(id) {
  return collectionsList.find(c => c.id === id);
}

/* ── Tree helpers (client mirror of the server's parent_id tree) ────────── */

/** Root→id chain of folders (for breadcrumbs and path prefixes). */
function _folderPath(id) {
  const path = [];
  let cur = id;
  const seen = new Set();
  while (cur != null && !seen.has(cur)) {
    seen.add(cur);
    const c = getCollectionById(cur);
    if (!c) break;
    path.unshift({ id: c.id, name: c.name });
    cur = c.parent_id ?? null;
  }
  return path;
}

/** "Folder / Sub / " muted prefix for a collection shown out of context. */
function _pathPrefix(c) {
  const p = _folderPath(c.parent_id).map(f => escapeHtml(f.name)).join(' / ');
  return p ? `<span class="coll-path">${p} / </span>` : '';
}

/** Deduped union of a folder subtree's collection members, from the cache. */
function _folderAggregateIds(folderId) {
  const seen = new Set();
  const out = [];
  const walk = (pid) => {
    for (const ch of collectionsList.filter(x => x.parent_id === pid)) {
      if (ch.kind === 'folder') walk(ch.id);
      else for (const m of (collectionMembers.get(ch.id) || [])) {
        if (!seen.has(m)) { seen.add(m); out.push(m); }
      }
    }
  };
  walk(folderId);
  return out;
}

/** Is `folderId` an ancestor (or self) of collection/folder `id`? */
function _isAncestorFolder(folderId, id) {
  let cur = id;
  const seen = new Set();
  while (cur != null && !seen.has(cur)) {
    if (cur === folderId) return true;
    seen.add(cur);
    cur = getCollectionById(cur)?.parent_id ?? null;
  }
  return false;
}

/* ── Collections TAB: breadcrumb + New actions + View all ──────────────── */

function renderCollectionsTabBar() {
  const bar = document.getElementById('collectionsTabBar');
  if (!bar) return;
  // The Modern look's left rail lists the collections too (player-lib/filter-rail.js).
  if (typeof renderFilterRail === 'function') renderFilterRail();
  const show = (typeof currentTab !== 'undefined' && currentTab === 'collections') && activeCollectionId == null;
  if (!show) { bar.style.display = 'none'; bar.innerHTML = ''; return; }
  bar.style.display = 'flex';

  const crumbs = [{ id: null, name: 'Collections' }, ..._folderPath(currentFolderId)];
  const crumbHtml = crumbs.map((cr, i) => {
    const last = i === crumbs.length - 1;
    const arg = cr.id === null ? 'null' : cr.id;
    return `<button class="coll-crumb ${last ? 'current' : ''}" data-crumb-parent="${cr.id === null ? '' : cr.id}" onclick="drillIntoFolder(${arg})">${escapeHtml(cr.name)}</button>`
      + (last ? '' : '<span class="coll-crumb-sep">›</span>');
  }).join('');

  let viewAll = '';
  if (currentFolderId != null) {
    const f = getCollectionById(currentFolderId);
    viewAll = `<button class="coll-viewall" onclick="openCollection(${currentFolderId})" title="Play this folder as one playlist">View all ${collFiles(f ? f.item_count : 0)}</button>`;
  }

  bar.innerHTML = `
    <div class="coll-crumbs">${crumbHtml}</div>
    <div class="coll-tabbar-actions">
      ${viewAll}
      <button class="coll-newbtn" onclick="createFromTab('folder')">${ICON.plus} New folder</button>
      <button class="coll-newbtn" onclick="createFromTab('collection')">${ICON.plus} New collection</button>
      <button class="coll-newbtn" onclick="window.vaultImportPlaylist && window.vaultImportPlaylist()" title="Make a collection from a VLC or PotPlayer playlist">${ICON.plus} Import playlist…</button>
    </div>`;
}

function drillIntoFolder(id) {
  currentFolderId = id;
  closeCardMenu();
  renderCollectionsTabBar();
  renderResults();
}

/** Placeholder that names the destination folder when drilled in. */
function _createPlaceholder(kind, parentId) {
  const noun = kind === 'folder' ? 'folder' : 'collection';
  const f = parentId != null ? getCollectionById(parentId) : null;
  return f ? `New ${noun} in ${f.name}…` : `New ${noun} name…`;
}

function createFromTab(kind) {
  const bar = document.getElementById('collectionsTabBar');
  const actions = bar?.querySelector('.coll-tabbar-actions');
  if (!actions || actions.querySelector('.coll-create-input')) return;
  const input = document.createElement('input');
  input.className = 'coll-create-input';
  input.placeholder = _createPlaceholder(kind, currentFolderId);
  input.addEventListener('keydown', async (e) => {
    if (e.key === 'Escape') { renderCollectionsTabBar(); return; }
    if (e.key === 'Enter') {
      const name = input.value.trim();
      if (!name) { renderCollectionsTabBar(); return; }
      const created = await apiCreateCollection(name, kind, currentFolderId);
      renderCollectionsTabBar();
      if (created) renderResults();
    }
  });
  input.addEventListener('blur', () => setTimeout(renderCollectionsTabBar, 150));
  actions.innerHTML = '';
  actions.appendChild(input);
  input.focus();
}

/** POST a new collection/folder; update local state. @returns created row|null */
async function apiCreateCollection(name, kind, parentId) {
  const resp = await fetch('/api/collections', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, kind, parent_id: parentId ?? null }),
  });
  if (!resp.ok) {
    collErrorToast(await collResponseError(resp), kind === 'folder' ? 'making the folder' : 'making the collection');
    return null;
  }
  const created = await resp.json();
  collectionsList.push({ ...created, item_count: 0, child_count: 0, first_ids: [] });
  if (created.kind !== 'folder') collectionMembers.set(created.id, []);
  return created;
}

/* ── Collection / folder CARDS in the grid ─────────────────────────────── */

/** Tri-filter value: '' include, '1' only, '0' hide. */
function collectionsFilterValue() {
  return typeof getTriFilterValue === 'function' ? getTriFilterValue('filterCollections') : '';
}

/**
 * Card HTML for the Collections tab. Root/folder context shows this folder's
 * direct children (folders first, then collections). A tab search flattens
 * matching collections across all folders with a muted path prefix.
 */
function renderCollectionCards() {
  if (typeof currentTab !== 'undefined' && currentTab !== 'collections') return '';
  if (activeCollectionId != null) return '';

  const q = (document.getElementById('searchInput')?.value || '').trim().toLowerCase();

  if (q) {
    const matches = collectionsList.filter(c => c.kind !== 'folder' && c.name.toLowerCase().includes(q));
    if (matches.length === 0) return `<div class="coll-empty-state">No collections match your search.</div>`;
    return matches.map(c => collectionCardHtml(c, true)).join('');
  }

  const children = collectionsList
    .filter(c => (c.parent_id ?? null) === (currentFolderId ?? null))
    .sort((a, b) => (a.kind === 'folder' ? 0 : 1) - (b.kind === 'folder' ? 0 : 1));

  if (children.length === 0) {
    const msg = currentFolderId == null
      ? 'No collections yet. Select files in the Library and choose Add to collection, or make one above.'
      : 'This folder is empty. Add a collection above.';
    return `<div class="coll-empty-state">${msg}</div>`;
  }
  return children.map(c => c.kind === 'folder' ? folderCardHtml(c) : collectionCardHtml(c, false)).join('');
}

function folderCardHtml(c) {
  return `
    <div class="media-tile folder-tile" data-coll-id="${c.id}" data-drag-id="${c.id}" data-drag-kind="folder" draggable="true" onclick="drillIntoFolder(${c.id})" title="${escapeHtml(c.name)}">
      <div class="tile-thumb folder-glyph">${ICON.folderBig}</div>
      <div class="tile-name">${escapeHtml(c.name)}</div>
      <div class="tile-meta">${c.child_count} collection${c.child_count === 1 ? '' : 's'} · ${collFiles(c.item_count)}</div>
      <button class="coll-card-menu-btn" onclick="event.stopPropagation(); openCardMenu(${c.id}, this)" title="More">${ICON.dots}</button>
    </div>`;
}

/** A mosaic cell with no picture (yet, or thumbnails off): the file's type icon. */
function collMosaicIconHtml(id) {
  const m = typeof getMediaById === 'function' ? getMediaById(id) : null;
  // Classic's emoji, Modern's line icon (player-lib/icons.js)
  return `<div class="coll-mosaic-icon">${vaultTypeIcon(m && m.media_type)}</div>`;
}

/** The img gave up (thumbs.js retries pending ones first): show the icon in its place. */
function collMosaicFallback(img, id) {
  img.outerHTML = collMosaicIconHtml(id);
}

function collectionCardHtml(c, showPath) {
  const thumbs = (c.first_ids || []).slice(0, 4);
  const off = typeof thumbsOff === 'function' && thumbsOff();
  const cells = Array.from({ length: 4 }, (_, i) => !thumbs[i]
    ? '<div class="coll-mosaic-empty"></div>'
    : off ? collMosaicIconHtml(thumbs[i])
      : `<img class="coll-mosaic-img" loading="lazy" draggable="false" src="/thumb/${thumbs[i]}" alt="" onerror="collMosaicFallback(this, ${Number(thumbs[i])})">`).join('');
  const prefix = showPath ? _pathPrefix(c) : '';
  // An empty collection says so, rather than showing four blank cells.
  const thumb = !thumbs.length
    ? `<div class="tile-thumb coll-mosaic coll-mosaic--empty">${ICON.folderBig}<span class="coll-empty-word">Empty</span></div>`
    : `<div class="tile-thumb coll-mosaic">${cells}</div>`;
  return `
    <div class="media-tile collection-tile" data-coll-id="${c.id}" data-drag-id="${c.id}" data-drag-kind="collection" draggable="true" onclick="openCollection(${c.id})" title="${escapeHtml(c.name)}${c.description ? ': ' + escapeHtml(c.description) : ''}">
      ${thumb}
      <div class="tile-name">${prefix}${escapeHtml(c.name)}</div>
      <div class="tile-meta"><span class="coll-count">${collFiles(c.item_count)}</span></div>
      <button class="coll-card-menu-btn" onclick="event.stopPropagation(); openCardMenu(${c.id}, this)" title="More">${ICON.dots}</button>
    </div>`;
}

/* ── Per-card ⋯ menu: Rename / Move to… / Duplicate / Share privately / Delete ── */

let _cardMenuEl = null;

function openCardMenu(id, btn) {
  closeCardMenu();
  const c = getCollectionById(id);
  if (!c) return;
  const menu = document.createElement('div');
  menu.className = 'coll-card-menu';
  // Share privately (share-ui.js): collections only, and only while the feature is on, as on the selection bar.
  const share = c.kind !== 'folder' && typeof shareEnabled === 'function' && shareEnabled();
  menu.innerHTML = `
    <button class="coll-menu-item" onclick="cardRename(${id})">Rename</button>
    <button class="coll-menu-item" onclick="cardMoveMenu(${id})">Move to…</button>
    ${c.kind === 'folder' ? '' : `<button class="coll-menu-item" onclick="cardDuplicate(${id})">Duplicate</button>`}
    ${share ? `<button class="coll-menu-item" data-coll-act="share" onclick="cardShare(${id})">Share privately</button>` : ''}
    <div class="coll-menu-sep" role="separator"></div>
    <button class="coll-menu-item coll-menu-danger" onclick="cardDelete(${id}, this)">Delete</button>`;
  document.body.appendChild(menu);
  _cardMenuEl = menu;
  const r = btn.getBoundingClientRect();
  menu.style.top = `${Math.min(window.innerHeight - menu.offsetHeight - 8, r.bottom + 4)}px`;
  menu.style.left = `${Math.min(window.innerWidth - menu.offsetWidth - 8, r.left)}px`;
  setTimeout(() => {
    document.addEventListener('pointerdown', _cardMenuOutside, true);
    document.addEventListener('keydown', _cardMenuEsc);
  }, 0);
}

function _cardMenuOutside(e) { if (!e.target.closest('.coll-card-menu')) closeCardMenu(); }
function _cardMenuEsc(e) { if (e.key === 'Escape') closeCardMenu(); }
function closeCardMenu() {
  _cardMenuEl?.remove();
  _cardMenuEl = null;
  document.removeEventListener('pointerdown', _cardMenuOutside, true);
  document.removeEventListener('keydown', _cardMenuEsc);
}

/** Share privately: every file in the collection, in the share window (share-ui.js). */
function cardShare(id) {
  closeCardMenu();
  if (typeof shareOpenForCollection === 'function') shareOpenForCollection(id);
}

async function cardRename(id) {
  closeCardMenu();
  const c = getCollectionById(id);
  const nameEl = document.querySelector(`.media-tile[data-coll-id="${id}"] .tile-name`);
  if (!c || !nameEl) return;
  const input = document.createElement('input');
  input.className = 'coll-create-input';
  input.value = c.name;
  input.addEventListener('keydown', async (e) => {
    if (e.key === 'Escape') { renderResults(); return; }
    if (e.key !== 'Enter') return;
    const v = input.value.trim();
    if (v && v !== c.name) {
      const resp = await fetch(`/api/collections/${id}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: v }),
      });
      if (!resp.ok) {
        collErrorToast(await collResponseError(resp), 'renaming it');
        renderResults(); return;
      }
      c.name = v;
      showToast('Renamed');
    }
    renderResults();
    renderCollectionsTabBar();
  });
  input.addEventListener('blur', () => setTimeout(renderResults, 150));
  nameEl.innerHTML = '';
  nameEl.appendChild(input);
  input.focus();
  input.select();
}

function cardMoveMenu(id) {
  if (!_cardMenuEl) return;
  const folders = collectionsList.filter(f => f.kind === 'folder' && f.id !== id);
  const opts = [`<button class="coll-menu-item" onclick="cardMove(${id}, null)">Top level</button>`]
    .concat(folders.map(f => `<button class="coll-menu-item" onclick="cardMove(${id}, ${f.id})">${escapeHtml(f.name)}</button>`));
  _cardMenuEl.innerHTML = `<div class="coll-menu-head">Move to</div>${opts.join('')}`;
}

async function cardMove(id, parentId) {
  closeCardMenu();
  const resp = await fetch(`/api/collections/${id}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ parent_id: parentId }),
  });
  if (!resp.ok) {
    collErrorToast(await collResponseError(resp), 'moving it');
    return;
  }
  // Refresh the list so parent_ids + folder counts reflect the move (items,
  // hence the membership cache, are unchanged).
  collectionsList = await fetch('/api/collections').then(r => r.json());
  renderResults();
  renderCollectionsTabBar();
  showToast('Moved');
}

async function cardDuplicate(id) {
  closeCardMenu();
  const resp = await fetch(`/api/collections/${id}/duplicate`, { method: 'POST' });
  if (!resp.ok) {
    collErrorToast(await collResponseError(resp), 'duplicating it');
    return;
  }
  const copy = await resp.json();
  // Its saved Flow orders and Custom order are copied on the server (database.js duplicateCollection).
  collectionsList = await fetch('/api/collections').then(r => r.json());
  renderResults();
  renderCollectionsTabBar();
  showToast('Duplicated');
  cardRename(copy.id);   // so the copy can be named straight away
}

async function cardDelete(id, btn) {
  const c = getCollectionById(id);
  if (!btn.dataset.armed) {
    btn.dataset.armed = '1';
    btn.textContent = c && c.kind === 'folder' ? 'Delete folder? Contents move up.' : 'Really delete?';
    btn.classList.add('armed');
    return;
  }
  closeCardMenu();
  const list = await collDeleteRequest(c);
  if (!list) return;
  collectionsList = list;
  collectionMembers.delete(id);
  // The card menu only shows on the cards, with no collection open, so this
  // is a guard: if it was open, the cards view's search and filters come
  // back through applyFilters (filters.js syncSearchScope).
  const wasOpen = activeCollectionId === id;
  if (wasOpen) {
    activeCollectionId = null;
    if (typeof collectionSortLeave === 'function') collectionSortLeave();
    applyFilters();
  } else {
    renderResults();
  }
  // What its view held goes with it (after the switch above, which keeps it).
  if (typeof searchScopeForget === 'function') searchScopeForget(id);
  renderCollectionsTabBar();
  showToast(collDeletedText(c));
}

/** DELETE a collection or folder. @returns the server's new list, or null (toast shown) */
async function collDeleteRequest(c) {
  try {
    const resp = await fetch(`/api/collections/${c ? c.id : 0}`, { method: 'DELETE' });
    if (!resp.ok) throw await collResponseError(resp);
    const list = await resp.json();
    if (!Array.isArray(list)) throw new Error('');
    return list;
  } catch (err) {
    collErrorToast(err, c && c.kind === 'folder' ? 'deleting the folder' : 'deleting the collection');
    return null;
  }
}

function collDeletedText(c) {
  return c && c.kind === 'folder'
    ? 'Folder deleted. What was in it moved up a level.'
    : 'Collection deleted. Its files stay in the library.';
}

/* ── Open / close a collection or folder ───────────────────────────────── */

async function openCollection(id) {
  await fetchCollectionMembers(id, true);   // folders resolve to their aggregate union
  activeCollectionId = id;
  // Playlist order by default (the user can still pick another sort).
  if (typeof collectionSortEnter === 'function') collectionSortEnter();
  renderCollectionHeader();
  renderCollectionsTabBar();
  // Its files' stream tags fresh from the server (player-lib/stream-tags.js).
  if (typeof StreamTags !== 'undefined') StreamTags.refreshCollection(id);
  return applyFilters();
}

function closeCollection() {
  activeCollectionId = null;
  if (typeof collectionSortLeave === 'function') collectionSortLeave();
  renderCollectionHeader();
  renderCollectionsTabBar();
  applyFilters();
}

/**
 * The count line: "8 files · 41:12 · playlist order" while the grid shows the
 * saved order, otherwise what it is sorted by, in the sort menu's own words
 * ("8 files · 41:12 · sorted by name"), or "· shuffled" after Shuffle.
 * Folders say "· folder". The files and their total length are the whole
 * collection's, whatever the grid shows (StageCount.collectionTime: "about"
 * when some lengths are not known yet, none when most are not).
 */
function collectionCountText(c) {
  const t = typeof StageCount !== 'undefined' ? StageCount.collectionTime(c) : null;
  // With a time, the count is of the files that time covers (the ones the
  // grid lists: a trashed member stays in the collection but not in either).
  const listed = c.listed_count != null ? c.listed_count : c.item_count;
  // Skipped files (collection-skips.js): the time is what plays, then what the skips take off.
  const sk = typeof skipCountParts === 'function' ? skipCountParts(c) : null;
  let n = t ? StageCount.listText(listed, sk && sk.seconds != null ? sk.seconds : t.seconds, sk && sk.seconds != null ? sk.about : t.about) : collFiles(c.item_count);
  if (sk) n += `, ${sk.note}`;
  if (c.kind === 'folder') return `${n} · folder`;
  if (typeof Library !== 'undefined' && Library.shuffled) return `${n} · shuffled`;
  const field = typeof currentSortField === 'function' ? currentSortField() : 'playlist';
  if (field === 'playlist') return `${n} · playlist order`;
  const opt = document.querySelector(`#sortSelect option[value="${field}"]`);
  const label = (opt ? opt.textContent : field).trim().toLowerCase();
  return `${n} · sorted by ${label}`;
}

/** Refresh just the count line of an open collection (sort or shuffle changed). */
function renderCollectionCount() {
  const el = document.getElementById('collHeadCount');
  const c = getCollectionById(activeCollectionId);
  if (!el || !c) return;
  const text = collectionCountText(c);
  if (el.textContent !== text) el.textContent = text;
  // The skips: what they take off, in words on hover, and Unskip all beside it.
  const sk = typeof skipCountParts === 'function' ? skipCountParts(c) : null;
  const title = sk ? sk.title : '';
  if (el.title !== title) el.title = title;
  const btn = document.getElementById('collSkips');
  if (btn) {
    const html = typeof skipHeaderHtml === 'function' ? skipHeaderHtml(c) : '';
    if (btn._html !== html) { btn._html = html; btn.innerHTML = html; btn.hidden = !html; }
  }
}

/** Header strip shown while a collection/folder is open (in #collectionsBar). */
function renderCollectionHeader() {
  const bar = document.getElementById('collectionsBar');
  if (!bar) return;
  const c = getCollectionById(activeCollectionId);
  if (typeof renderReorderNote === 'function') renderReorderNote();
  if (!c) {
    bar.style.display = 'none';
    bar.innerHTML = '';
    return;
  }
  const isFolder = c.kind === 'folder';
  bar.style.display = 'flex';
  bar.innerHTML = `
    <button class="coll-back" onclick="closeCollection()" title="Back to all collections">${collGlyph('← ', 'chev-left')}Collections</button>
    <div class="coll-head-main">
      <div class="coll-head-name" id="collHeadName">
        <span class="coll-head-title">${isFolder ? `<span class="coll-head-folder">${ICON.folder}</span>` : ''}${escapeHtml(c.name)}</span>
        <button class="field-edit-btn" onclick="editCollectionName(${c.id})" title="Rename" aria-label="Rename">${collGlyph('✎', 'edit')}</button>
        <span class="coll-count" id="collHeadCount">${collectionCountText(c)}</span>
        <span class="coll-skips" id="collSkips" hidden></span>
      </div>
      <div class="coll-head-desc" id="collHeadDesc" onclick="editCollectionDesc(${c.id})" title="Click to edit description">
        ${c.description ? escapeHtml(c.description) : '<span class="field-empty">Add a description…</span>'}
      </div>
    </div>
    <div class="coll-head-actions">
      <button class="coll-action" onclick="playCollection(${c.id}, false)">Play all</button>
      <button class="coll-action coll-stage" onclick="StageControl.playCollectionOnStage(${c.id})" title="Open Stage, the window you share in Discord, and play this there">${collGlyph('📺 ', 'stage')}Play on Stage</button>
      <button class="coll-action" onclick="playCollection(${c.id}, true)">Shuffle</button>
      ${typeof flowButtonHtml === 'function' ? flowButtonHtml(c) : ''}
      <button class="coll-action" id="collExportBtn" onclick="openCollectionExport(${c.id})" title="Save this list as a playlist file for other players">Export…</button>
      <button class="coll-action coll-delete" id="collDeleteBtn" onclick="deleteCollectionTwoStep(${c.id}, this)">Delete</button>
    </div>
  `;
  // The count line's hover words and Unskip all (collection-skips.js).
  if (typeof renderCollectionCount === 'function') renderCollectionCount();
}

/** Classic's glyph, Modern's line icon (player-lib/icons.js). */
function collGlyph(glyph, icon) {
  return typeof vaultIconSwap === 'function' ? vaultIconSwap(glyph, icon) : escapeHtml(glyph);
}

/* ── Inline rename + description (no popups) ───────────────────────────── */

function _inlineInput(value, placeholder, onSave) {
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'inline-edit-input coll-head-input';
  input.value = value;
  input.placeholder = placeholder;
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') onSave(input.value.trim());
    if (e.key === 'Escape') renderCollectionHeader();
  });
  input.addEventListener('blur', () => setTimeout(renderCollectionHeader, 150));
  return input;
}

function editCollectionName(id) {
  const c = getCollectionById(id);
  const holder = document.getElementById('collHeadName');
  if (!c || !holder) return;
  const input = _inlineInput(c.name, 'Collection name', async (v) => {
    if (v && v !== c.name) {
      const resp = await fetch(`/api/collections/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: v }),
      });
      if (!resp.ok) {
        collErrorToast(await collResponseError(resp), 'renaming the collection');
        renderCollectionHeader(); return;
      }
      c.name = v;
      showToast('Renamed');
    }
    renderCollectionHeader();
    renderResults();
  });
  holder.innerHTML = '';
  holder.appendChild(input);
  input.focus();
  input.select();
}

function editCollectionDesc(id) {
  const c = getCollectionById(id);
  const holder = document.getElementById('collHeadDesc');
  if (!c || !holder || holder.querySelector('input')) return;
  const input = _inlineInput(c.description || '', 'Describe this collection…', async (v) => {
    try {
      const resp = await fetch(`/api/collections/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ description: v }),
      });
      if (!resp.ok) throw await collResponseError(resp);
      c.description = v;
    } catch (err) {
      collErrorToast(err, 'saving the description');
    }
    renderCollectionHeader();
  });
  holder.innerHTML = '';
  holder.appendChild(input);
  input.focus();
}

/* ── Two-step delete (no browser alert) ────────────────────────────────── */

async function deleteCollectionTwoStep(id, btn) {
  const c = getCollectionById(id);
  if (!btn.dataset.armed) {
    btn.dataset.armed = '1';
    btn.textContent = c && c.kind === 'folder' ? 'Delete folder? Contents move up.' : 'Really delete?';
    btn.classList.add('armed');
    setTimeout(() => {
      if (btn.isConnected) {
        delete btn.dataset.armed;
        btn.textContent = 'Delete';
        btn.classList.remove('armed');
      }
    }, 3500);
    return;
  }
  const parent = c ? (c.parent_id ?? null) : null;
  const list = await collDeleteRequest(c);
  if (!list) return;
  collectionsList = list;
  collectionMembers.delete(id);
  if (activeCollectionId === id) {
    activeCollectionId = null;
    currentFolderId = parent;
    if (typeof collectionSortLeave === 'function') collectionSortLeave();
  }
  renderCollectionHeader();
  renderCollectionsTabBar();
  applyFilters();
  // What its view held goes with it (after applyFilters left that view).
  if (typeof searchScopeForget === 'function') searchScopeForget(id);
  showToast(collDeletedText(c));
}

/* ── Playback ──────────────────────────────────────────────────────────── */

async function playCollection(id, shuffle) {
  if (activeCollectionId !== id) await openCollection(id);
  if (Library.length() === 0) { showToast('This collection is empty.'); return; }
  // A collection is a queue, so repeat-one would sit on the first file forever.
  // Step it down to off for this session only, leaving the remembered mode (and
  // repeat-all, which still advances) alone.
  if (typeof repeatMode === 'function' && repeatMode() === 'one' &&
      typeof setRepeatMode === 'function') {
    setRepeatMode('off', { persist: false });
  }
  if (shuffle) {
    // The grid shows the shuffled order too, as it always did. The saved
    // order is never touched. Flow shuffle (Settings › Stage) leans toward
    // files that flow on from the one before (player-lib/flow.js).
    const flowed = typeof flowShuffleCollection === 'function' && await flowShuffleCollection(id);
    if (flowed || await Library.shuffle()) renderResults();
    if (typeof renderReorderNote === 'function') renderReorderNote();
  } else if (typeof switchToPlaylistOrder === 'function' && getCollectionById(id)?.kind !== 'folder'
             && (currentSortField() !== 'playlist' || Library.shuffled)) {
    // Play All plays the saved order: another sort (or a shuffle) on screen
    // goes back to playlist order first, so the grid shows what will play.
    await switchToPlaylistOrder();
  }
  // The first file that is not skipped (collection-skips.js): Skip only
  // changes what plays by itself, and Play all is that.
  let at = 0;
  const skips = typeof Skips !== 'undefined' && getCollectionById(id)?.kind !== 'folder' ? Skips.setFor(id) : null;
  if (skips && skips.size) {
    const ids = await Library.waitIds();
    at = ids ? Array.prototype.findIndex.call(ids, m => !skips.has(m)) : 0;
    if (at < 0) { showToast('Every file here is skipped. Unskip some to play them.'); return; }
  }
  const [first] = await Library.rowsForRange(at, at + 1);
  if (!first) return;
  playMedia({ filepath: first.filepath, filename: first.filename, media_type: first.media_type });
}

/* ── Add-to-collection PICKER (shared: single item + multi-select) ─────── */

let _pickerIds = [];
let _pickerFilter = '';
// 'collection' | 'folder' while the one box at the top names a new one
// (New collection / New folder), else null: the box finds collections.
let _pickerNaming = null;
const COLL_ID_CHUNK = 50000;   // ids per request: well under the 2 MB JSON limit
const PICKER_EXPANDED_KEY = 'collPickerExpanded';

function _pickerExpanded() {
  try { return new Set(JSON.parse(localStorage.getItem(PICKER_EXPANDED_KEY) || '[]')); }
  catch { return new Set(); }
}
function _setPickerExpanded(set) {
  try { localStorage.setItem(PICKER_EXPANDED_KEY, JSON.stringify([...set])); } catch {}
}

let _pickerFromBar = false;      // opened from the selection bar: goes with the selection

/* Files ticked in the grid and added from the selection bar: once the picker
   closes after an add went through, the ticks are cleared, so the next
   search starts with nothing selected. While it is open more collections can
   still be ticked, and a misclick unticked (that add then no longer counts).
   A press on another selection bar button (Trash, Music ID...) closes the
   picker but keeps the ticks for that button. */
let _pickerRun = null;           // { fromBar, added: Set of collection ids, closed, keep }

/** Clear the ticks now? Only for a picker from the selection bar with an add still standing. */
function pickerRunClears(run) {
  return !!(run && run.fromBar && run.closed && !run.keep && run.added && run.added.size > 0);
}

function pickerRunFinish(run) {
  if (!pickerRunClears(run)) return;
  run.added.clear();               // once
  if (typeof selectedIds !== 'undefined' && selectedIds.size && typeof clearSelection === 'function') clearSelection();
}

function openCollectionPicker(ids, anchorEl) {
  _pickerIds = ids.filter(Boolean);
  if (_pickerIds.length === 0) return;
  closeCollectionPicker({ keepSelection: true });
  // One menu at a time: the Studio menu (studios.js) closes when this opens.
  if (typeof stClosePops === 'function') stClosePops();
  _pickerFromBar = !!(anchorEl && anchorEl.closest && anchorEl.closest('#selectionBar'));
  _pickerAnchor = _pickerFromBar ? anchorEl : null;
  _pickerRun = { fromBar: _pickerFromBar, added: new Set(), closed: false, keep: false };
  _pickerFilter = '';
  _pickerNaming = null;

  // Open INSTANTLY from the local cache — no awaited requests.
  const panel = document.createElement('div');
  panel.id = 'collectionPicker';
  panel.className = 'coll-picker';
  panel.innerHTML = buildPickerHtml();
  document.body.appendChild(panel);

  const r = anchorEl?.getBoundingClientRect();
  const top = r ? Math.min(window.innerHeight - panel.offsetHeight - 12, r.bottom + 6) : 120;
  const left = r ? Math.min(window.innerWidth - panel.offsetWidth - 12, r.left) : 120;
  panel.style.top = `${Math.max(8, top)}px`;
  panel.style.left = `${Math.max(8, left)}px`;
  // It grows (a new collection, an open folder): it moves up to stay on screen.
  if (typeof ResizeObserver === 'function') {
    _pickerFit = new ResizeObserver(() => _pickerKeepOnScreen(panel));
    _pickerFit.observe(panel);
  }

  setTimeout(() => document.addEventListener('pointerdown', _pickerOutside, true), 0);
  document.addEventListener('keydown', _pickerEsc, true);

  // ONE background request to true-up any drifted row states.
  refreshPickerMembership();
}

let _pickerFit = null;   // the ResizeObserver keeping the open picker on screen
let _pickerAnchor = null; // the selection bar button it opened from (Esc goes back to it)

/** Move the picker up so its bottom stays 12px above the window's (never past the top). */
function _pickerKeepOnScreen(panel) {
  if (!panel.isConnected) return;
  const over = panel.getBoundingClientRect().bottom - (window.innerHeight - 12);
  if (over > 0) panel.style.top = `${Math.max(8, (parseFloat(panel.style.top) || 0) - over)}px`;
}

function _pickerOutside(e) {
  if (e.target.closest('#collectionPicker')) return;
  // Another selection bar button acts on the ticked files: they stay for it.
  closeCollectionPicker({ keepSelection: !!e.target.closest('#selectionBar') });
}

/**
 * Esc closes the picker, and only the picker: the key stops here so it does
 * not also clear the selection or close what is behind. A name being typed
 * into a New collection / New folder box takes its own Esc (that box goes).
 */
function _pickerEsc(e) {
  if (e.key !== 'Escape' || !document.getElementById('collectionPicker')) return;
  if (e.target && e.target.classList && e.target.classList.contains('coll-create-input')) return;
  // Naming a new one in the top box: Esc goes back to finding (onPickerFilterKey).
  if (_pickerNaming && e.target && e.target.id === 'collPickerFilter') return;
  e.preventDefault();
  e.stopPropagation();
  // Back to the bar button it opened from: Collect, or More when it was
  // opened from the More menu.
  const back = (_pickerAnchor && _pickerAnchor.isConnected && _pickerAnchor)
    || document.querySelector('#selectionBar .sel-collect:not([hidden])') || document.querySelector('#selectionBar .sel-more');
  closeCollectionPicker();
  if (back && _pickerFromBarWas) back.focus();
}
let _pickerFromBarWas = false;

function closeCollectionPicker({ keepSelection = false } = {}) {
  _pickerFromBarWas = _pickerFromBar;
  _pickerFromBar = false;
  if (_pickerFit) { _pickerFit.disconnect(); _pickerFit = null; }
  document.getElementById('collectionPicker')?.remove();
  document.removeEventListener('pointerdown', _pickerOutside, true);
  document.removeEventListener('keydown', _pickerEsc, true);
  const run = _pickerRun;
  _pickerRun = null;
  if (run) {
    run.closed = true;
    run.keep = run.keep || keepSelection;
    pickerRunFinish(run);
  }
}

/** The selection went away (or its bar hid): a picker opened from the bar goes too. */
function closeBarCollectionPicker() {
  if (_pickerFromBar) closeCollectionPicker();
}

/** all | some | none for the selected ids against a collection's cache. */
function _collectionState(c) {
  const members = new Set(collectionMembers.get(c.id) || []);
  let inCount = 0;
  for (const id of _pickerIds) if (members.has(id)) inCount++;
  return inCount === 0 ? 'none' : (inCount === _pickerIds.length ? 'all' : 'some');
}

function _checkboxHtml(state) {
  const inner = state === 'all' ? ICON.check : state === 'some' ? ICON.dash : '';
  return `<span class="coll-check" data-state="${state}">${inner}</span>`;
}

function buildPickerHtml() {
  return `
    <div class="coll-picker-head">${_pickerIds.length > 1 ? `Add ${collFiles(_pickerIds.length)} to a collection` : 'Add to a collection'}</div>
    <input type="text" class="coll-picker-filter" id="collPickerFilter" placeholder="Find a collection or type a new name"
      autocomplete="off" spellcheck="false"
      oninput="onPickerFilter(this.value)" onkeydown="onPickerFilterKey(event)" value="${escapeHtml(_pickerFilter)}">
    <div class="coll-picker-list" id="collPickerList">${buildPickerRows()}</div>
    <div class="coll-picker-topbar" id="collPickerTopBar" data-crumb-parent="">${ICON.folder}<span>Move to top level</span></div>
    <div class="coll-picker-footer">
      <button class="coll-picker-add" data-kind="collection" onclick="pickerCreate('collection')">${ICON.plus} New collection</button>
      <button class="coll-picker-add" data-kind="folder" onclick="pickerCreate('folder')">${ICON.plus} New folder</button>
    </div>
  `;
}

/** Collections whose name holds the find text (folders are not picked). */
function _pickerMatches() {
  const q = _pickerFilter.toLowerCase();
  return collectionsList.filter(c => c.kind !== 'folder' && c.name.toLowerCase().includes(q));
}

/** A collection named exactly this (any case), or null. */
function _pickerExact(name) {
  const q = name.trim().toLowerCase();
  return collectionsList.find(c => c.kind !== 'folder' && c.name.toLowerCase() === q) || null;
}

function buildPickerRows() {
  if (_pickerNaming) {
    const name = _pickerFilter;
    const what = _pickerNaming === 'folder' ? 'folder' : 'collection';
    return `<div class="coll-picker-empty">${name
      ? `Enter makes the ${what} “${escapeHtml(name)}”${what === 'collection' ? ' with these files' : ''}.`
      : `Type a name for the new ${what}.`} Esc goes back.</div>`;
  }
  if (_pickerFilter) {
    const matches = _pickerMatches();
    // Typed text that is no collection's name yet: offer it as a new one.
    const newRow = _pickerExact(_pickerFilter) ? '' : `<div class="coll-picker-row coll-picker-newrow" onclick="pickerCreateNamed('collection')">
      <span class="coll-newrow-ic">${ICON.plus}</span>
      <span class="coll-picker-name">New collection “${escapeHtml(_pickerFilter)}”</span>
    </div>`;
    return matches.map(c => pickerCollRow(c, 0, true)).join('') + newRow;
  }
  const expanded = _pickerExpanded();
  const out = [];
  const walk = (nodes, depth) => {
    for (const c of nodes) {
      if (c.kind === 'folder') {
        const open = expanded.has(c.id);
        out.push(pickerFolderRow(c, depth, open));
        if (open) walk(collectionsList.filter(x => x.parent_id === c.id), depth + 1);
      } else {
        out.push(pickerCollRow(c, depth, false));
      }
    }
  };
  walk(collectionsList.filter(c => (c.parent_id ?? null) === null), 0);
  return out.join('') || '<div class="coll-picker-empty">No collections yet</div>';
}

function pickerFolderRow(c, depth, open) {
  const nm = escapeHtml(c.name);
  return `<div class="coll-picker-row coll-picker-folder" data-drag-id="${c.id}" data-drag-kind="folder" draggable="true" style="padding-left:${8 + depth * 20}px" onclick="togglePickerFolder(${c.id})">
    <span class="coll-chevron-wrap ${open ? 'open' : ''}">${ICON.chevron}</span>
    <span class="coll-folder-ic">${ICON.folder}</span>
    <span class="coll-picker-name">${nm}</span>
    <span class="coll-count" data-fcount="${c.id}">${c.item_count}</span>
    <span class="coll-folder-actions">
      <button type="button" class="coll-folder-act" title="New collection in ${nm}" onclick="event.stopPropagation(); pickerCreateChild(${c.id}, 'collection')">${ICON.plus}</button>
      <button type="button" class="coll-folder-act" title="New subfolder in ${nm}" onclick="event.stopPropagation(); pickerCreateChild(${c.id}, 'folder')">${ICON.folderPlus}</button>
    </span>
  </div>`;
}

function pickerCollRow(c, depth, showPath) {
  const prefix = showPath ? _pathPrefix(c) : '';
  return `<div class="coll-picker-row coll-picker-coll" data-id="${c.id}" data-drag-id="${c.id}" data-drag-kind="collection" draggable="true" style="padding-left:${8 + depth * 20}px" onclick="togglePickerCollection(${c.id})">
    ${_checkboxHtml(_collectionState(c))}
    <span class="coll-picker-name">${prefix}${escapeHtml(c.name)}</span>
    <span class="coll-count" data-count="${c.id}">${c.item_count}</span>
  </div>`;
}

function onPickerFilter(v) {
  _pickerFilter = v.trim();
  const list = document.getElementById('collPickerList');
  if (list) list.innerHTML = buildPickerRows();
}

/**
 * Enter in the top box. Naming: makes the new one. Finding: the collection
 * named exactly that, or the only match, is ticked or unticked; with no match
 * at all the text becomes a new collection. Esc while naming goes back to
 * finding, the text kept.
 */
function onPickerFilterKey(e) {
  if (e.key === 'Escape' && _pickerNaming) {
    e.preventDefault();
    e.stopPropagation();
    _pickerSetNaming(null);
    return;
  }
  if (e.key !== 'Enter') return;
  e.preventDefault();
  if (_pickerNaming) { pickerCreateNamed(_pickerNaming); return; }
  if (!_pickerFilter) return;
  const exact = _pickerExact(_pickerFilter);
  const matches = _pickerMatches();
  if (exact) togglePickerCollection(exact.id);
  else if (matches.length === 1) togglePickerCollection(matches[0].id);
  else if (matches.length === 0) pickerCreateNamed('collection');
}

/** The top box finds (null) or names a new collection or folder. */
function _pickerSetNaming(kind) {
  _pickerNaming = kind;
  const input = document.getElementById('collPickerFilter');
  if (input) {
    input.classList.toggle('is-naming', !!kind);
    input.placeholder = kind === 'folder' ? 'Name the new folder'
      : kind ? 'Name the new collection' : 'Find a collection or type a new name';
    input.focus();
    const end = input.value.length;
    try { input.setSelectionRange(end, end); } catch { /* not a text box */ }
  }
  document.querySelectorAll('#collectionPicker .coll-picker-add').forEach((b) => {
    b.classList.toggle('is-on', b.dataset.kind === kind);
  });
  const list = document.getElementById('collPickerList');
  if (list) list.innerHTML = buildPickerRows();
}

function togglePickerFolder(id) {
  const set = _pickerExpanded();
  if (set.has(id)) set.delete(id); else set.add(id);
  _setPickerExpanded(set);
  const list = document.getElementById('collPickerList');
  if (list) list.innerHTML = buildPickerRows();
}

function _rebuildPicker() {
  const panel = document.getElementById('collectionPicker');
  if (panel) panel.innerHTML = buildPickerHtml();
}

/** Patch one collection row's checkbox + count in place (data-id targeted). */
function _patchPickerRow(id) {
  const c = getCollectionById(id);
  const row = document.querySelector(`#collectionPicker .coll-picker-coll[data-id="${id}"]`);
  if (c && row) {
    const chk = row.querySelector('.coll-check');
    const state = _collectionState(c);
    if (chk) { chk.dataset.state = state; chk.innerHTML = state === 'all' ? ICON.check : state === 'some' ? ICON.dash : ''; }
    const count = row.querySelector('.coll-count');
    if (count) count.textContent = c.item_count;
  }
}

/** Recompute + repaint ancestor-folder aggregate counts after a toggle. */
function _patchAncestorCounts(collId) {
  let pid = getCollectionById(collId)?.parent_id ?? null;
  const seen = new Set();
  while (pid != null && !seen.has(pid)) {
    seen.add(pid);
    const f = getCollectionById(pid);
    if (!f) break;
    f.item_count = _folderAggregateIds(pid).length;
    const span = document.querySelector(`#collectionPicker [data-fcount="${pid}"]`);
    if (span) span.textContent = f.item_count;
    pid = f.parent_id ?? null;
  }
}

/** POST membership for _pickerIds; correct any drifted row display. */
async function refreshPickerMembership() {
  // Select all can hand the picker a whole library: send the ids in chunks
  // the server's 2 MB body limit takes, and add the counts up.
  const counts = new Map();
  try {
    for (let i = 0; i < _pickerIds.length; i += COLL_ID_CHUNK) {
      const rows = await fetch('/api/collections/membership', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: _pickerIds.slice(i, i + COLL_ID_CHUNK) }),
      }).then(r => r.json());
      if (!Array.isArray(rows)) return;
      for (const r of rows) counts.set(r.id, (counts.get(r.id) || 0) + r.member_count);
    }
  } catch { return; }
  if (!document.getElementById('collectionPicker')) return;
  for (const c of collectionsList) {
    if (c.kind === 'folder') continue;
    const serverIn = counts.get(c.id) || 0;
    const members = new Set(collectionMembers.get(c.id) || []);
    let cacheIn = 0;
    for (const id of _pickerIds) if (members.has(id)) cacheIn++;
    if (serverIn !== cacheIn) {
      // Cache drifted — trust the server for the picker's tri-state. Re-fetch
      // the true id list so the cache (and filters) heal too.
      await fetchCollectionMembers(c.id, true);
      _patchPickerRow(c.id);
      _patchAncestorCounts(c.id);
    }
  }
}

/** Side effects after a membership change (scoped — no blanket re-render). */
function _applyToggleSideEffects(id) {
  // An open collection/folder whose contents changed must re-filter the grid.
  // Same view, files in or out: it keeps the place, as a reorder does (a
  // list that got shorter than the view settles at its new end).
  if (activeCollectionId != null && (activeCollectionId === id || _isAncestorFolder(activeCollectionId, id))) {
    if (activeCollectionId !== id) collectionMembers.set(activeCollectionId, _folderAggregateIds(activeCollectionId));
    renderCollectionHeader();
    if (typeof applyFilters === 'function') applyFilters({ keepPage: true });
    return;
  }
  // Library 📁 tri-filter depends on membership too.
  if (collectionsFilterValue() && typeof applyFilters === 'function') { applyFilters(); return; }
  // Collections tab at root: refresh card counts/mosaics only.
  if (typeof currentTab !== 'undefined' && currentTab === 'collections' && activeCollectionId == null
      && typeof renderResults === 'function') renderResults();
}

async function togglePickerCollection(id) {
  const c = getCollectionById(id);
  if (!c) return;
  const run = _pickerRun;
  const adding = _collectionState(c) !== 'all';
  const ok = await changeCollectionMembership(id, _pickerIds, adding);
  if (!ok || !run) return;
  if (adding) run.added.add(id); else run.added.delete(id);
  // The picker closed while this add was on its way: clear the ticks now.
  pickerRunFinish(run);
}

/**
 * Add (adding true) or remove media ids in one collection: optimistic cache
 * and card update, the request, then the true-up or the rollback. The picker
 * above and the dock pane (dock-edit.js) both use it.
 * @returns {Promise<boolean>} whether the server made the change
 */
async function changeCollectionMembership(id, mediaIds, adding, { quiet = false, inTurn = false } = {}) {
  // In the page's turn for order writes (collectionOrderTurn), so a drag right after it sees what it left.
  if (!inTurn && typeof collectionOrderTurn === 'function') {
    return collectionOrderTurn(() => changeCollectionMembership(id, mediaIds, adding, { quiet, inTurn: true }));
  }
  const c = getCollectionById(id);
  if (!c) return false;

  // Snapshot for rollback
  const prevMembers = (collectionMembers.get(id) || []).slice();
  const openBefore = _openMembersNow();
  const prevCount = c.item_count;
  const prevFirst = c.first_ids;

  // Optimistic cache + card state update
  const prevSet = new Set(prevMembers);
  const pickSet = new Set(mediaIds);
  const next = adding
    ? prevMembers.concat(mediaIds.filter(x => !prevSet.has(x)))
    : prevMembers.filter(x => !pickSet.has(x));
  collectionMembers.set(id, next);
  c.item_count = next.length;
  c.first_ids = next.slice(0, 4);
  _patchPickerRow(id);
  _patchAncestorCounts(id);
  _applyToggleSideEffects(id);
  // Files that left the open collection are not left ticked out of sight.
  const unticked = _untickLeftOpenCollection(openBefore);

  try {
    // Chunked like the membership check (2 MB body limit); adding and
    // removing are both safe to split: each chunk is its own idempotent set
    // change, and the last answer carries the final count and mosaic.
    let data = null;
    for (let i = 0; i < mediaIds.length; i += COLL_ID_CHUNK) {
      const resp = await fetch(`/api/collections/${id}/items`, {
        method: adding ? 'POST' : 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: mediaIds.slice(i, i + COLL_ID_CHUNK) }),
      });
      if (!resp.ok) throw new Error('request failed');
      data = await resp.json();
    }
    // True-up authoritative count + mosaic from the response (no follow-up GET).
    c.item_count = data.item_count;
    if (Array.isArray(data.first_ids)) c.first_ids = data.first_ids;
    // A remove answers the order right before it (the server's, the one its Undo puts back) and what Flow keeps.
    if (!adding) { c._flowRow = data.flow_custom; c._removeBefore = Array.isArray(data.order_before) ? data.order_before : undefined; }
    takeCollectionAnswer(id, data, { filesChanged: true });
    _patchPickerRow(id);
    _patchAncestorCounts(id);
    // The grid's query above ran before the server had the change (it can
    // come back with the files still in): once more, now that it has.
    _applyToggleSideEffects(id);
    // The open Flow panel follows, now that the server has the change (flow.js).
    if (typeof flowMembersChanged === 'function') flowMembersChanged(id);
    if (!quiet) showToast(adding ? `📁 Added to ${c.name}` : `Removed from ${c.name}`);
    return true;
  } catch {
    collectionMembers.set(id, prevMembers);
    c.item_count = prevCount;
    c.first_ids = prevFirst;
    _patchPickerRow(id);
    _patchAncestorCounts(id);
    _applyToggleSideEffects(id);
    if (typeof flowMembersChanged === 'function') flowMembersChanged(id);
    // They are back in the grid: ticked again, as they were.
    if (unticked.length) _retick(unticked);
    showErrorToast(null, adding ? `adding to ${c.name}` : `taking files out of ${c.name}`);
    // A chunked change can fail part-way: read back what the server kept.
    if (mediaIds.length > COLL_ID_CHUNK) {
      fetchCollectionMembers(id, true).then(() => { _patchPickerRow(id); _patchAncestorCounts(id); }).catch(() => {});
    }
    return false;
  }
}

/* ── Ticked files and the open collection ────────────────────────────── */

/** The files the open collection or folder holds now (a copy), or null when none is open. */
function _openMembersNow() {
  if (activeCollectionId == null) return null;
  return (collectionMembers.get(activeCollectionId) || []).slice();
}

/**
 * Untick the files that were in the open collection (before) and are not
 * any more: they are gone from the grid, so a "4 selected" over a grid
 * without them would act on files the user cannot see. Returns them.
 */
function _untickLeftOpenCollection(before) {
  if (!before || activeCollectionId == null || typeof selectedIds === 'undefined') return [];
  const now = new Set(collectionMembers.get(activeCollectionId) || []);
  const gone = before.filter(m => !now.has(m) && selectedIds.has(m));
  if (!gone.length) return gone;
  gone.forEach(m => selectedIds.delete(m));
  _selectionRedraw();
  return gone;
}

function _retick(ids) {
  if (typeof selectedIds === 'undefined') return;
  ids.forEach(m => selectedIds.add(m));
  _selectionRedraw();
}

function _selectionRedraw() {
  if (typeof selectionChanged === 'function') selectionChanged();
  if (typeof syncTileCheckboxes === 'function') syncTileCheckboxes();
  if (typeof renderSelectionBar === 'function') renderSelectionBar();
}

/** The open collection (not a folder), or null. Remove from this collection acts on it. */
function openPlainCollection() {
  const c = activeCollectionId != null ? getCollectionById(activeCollectionId) : null;
  return c && c.kind !== 'folder' ? c : null;
}

/** How many of the ticked files the open collection holds (the selection bar's button). */
function selectedInOpenCollection() {
  const c = openPlainCollection();
  if (!c || typeof selectedIds === 'undefined') return [];
  // The collection's own list, walked once (a Select all can tick far more files than it holds).
  return (collectionMembers.get(c.id) || []).filter(m => selectedIds.has(m));
}

/**
 * The selection bar's Remove from this collection: the ticked files leave
 * the open collection (the files themselves are not touched), the grid
 * follows, they are unticked, and Undo puts them back in their places.
 */
async function removeSelectedFromCollection() {
  const c = openPlainCollection();
  if (!c) return;
  const ids = selectedInOpenCollection();
  if (!ids.length) { showToast('None of the selected files are in this collection.'); return; }
  const cached = (collectionMembers.get(c.id) || []).slice();
  const ok = await changeCollectionMembership(c.id, ids, false, { quiet: true });
  if (!ok) return;
  const guard = typeof collectionUndoGuard === 'function' ? collectionUndoGuard(c.id) : undefined;
  // The server's order right before the remove (the page's copy may have been behind another window).
  const order = Array.isArray(c._removeBefore) ? c._removeBefore.slice() : cached;
  // Ticked files the collection never held (a search can hide them) stay ticked.
  ids.forEach(m => selectedIds.delete(m));
  _selectionRedraw();
  const what = ids.length === 1 ? '1 file' : `${ids.length.toLocaleString()} files`;
  showUndoToast(`Removed ${what} from ${escapeHtml(c.name)}`, () => undoRemoveFromCollection(c.id, ids, order, guard));
}

/**
 * Undo: the files go back in, then the earlier order (the server's order
 * from right before the remove) is put back, kept to the files there are
 * (files added since go at the end), in the page's turn for order writes.
 * The order write says what the page saw (seen: its copy plus the files
 * just put back at the end, as the server appends them) and carries flow,
 * the check of what Flow keeps (collectionUndoGuard). Another window
 * changed either since (409 STALE): the files are back, at the end, and
 * the order is left as that window made it.
 */
function undoRemoveFromCollection(id, ids, order, flow) {
  if (typeof collectionOrderTurn === 'function') return collectionOrderTurn(() => _undoRemoveNow(id, ids, order, flow));
  return _undoRemoveNow(id, ids, order, flow);
}
async function _undoRemoveNow(id, ids, order, flow) {
  const c = getCollectionById(id);
  if (!c) return;
  const write = (p) => (typeof Library !== 'undefined' && Library.ownWrite ? Library.ownWrite(p) : p);
  try {
    for (let i = 0; i < ids.length; i += COLL_ID_CHUNK) {
      const resp = await write(fetch(`/api/collections/${id}/items`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: ids.slice(i, i + COLL_ID_CHUNK) }),
      }));
      if (!resp.ok) throw await collResponseError(resp);
    }
    // The page's copy with the files back at the end, as the server put them.
    const had = (collectionMembers.get(id) || []).slice();
    const hadSet = new Set(had);
    const seen = had.concat(ids.filter((m, i) => !hadSet.has(m) && ids.indexOf(m) === i));
    collectionMembers.set(id, seen);
    // The order from before, kept to those files: gone ones dropped, new ones at the end.
    const inSeen = new Set(seen), put = new Set();
    const want = order.filter(m => inSeen.has(m) && !put.has(m) && put.add(m)).concat(seen.filter(m => !put.has(m)));
    const body = { order: want, seen };
    if (flow !== undefined) body.flow = flow;
    const resp = await write(fetch(`/api/collections/${id}/order`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }));
    if (!resp.ok) {
      const err = await collResponseError(resp);
      if (err.code === 'STALE') {
        showToast(`Put back in ${c.name}. The order was changed in another window, so they are at the end.`);
        if (typeof collectionResync === 'function') await collectionResync(id);
        _patchAncestorCounts(id);
        return;
      }
      throw err;
    }
    const data = await resp.json();
    collectionMembers.set(id, data.order);
    if (typeof flowMembersChanged === 'function') flowMembersChanged(id);
    c.item_count = data.item_count;
    if (Array.isArray(data.first_ids)) c.first_ids = data.first_ids;
    takeCollectionAnswer(id, data, { filesChanged: true });
    _patchAncestorCounts(id);
    if (activeCollectionId === id) {
      renderCollectionHeader();
      await applyFilters({ keepPage: true });
    }
    showToast(`Put back in ${c.name}`);
  } catch (err) {
    collErrorToast(err, `putting the files back in ${c.name}`);
    // Whatever the server holds now is what the grid should show.
    fetchCollectionMembers(id, true).then(() => {
      if (activeCollectionId === id) { renderCollectionHeader(); applyFilters({ keepPage: true }); }
    }).catch(() => {});
  }
}

/**
 * New collection / New folder: the one box at the top takes the name,
 * starting from what was typed to find one. Pressed again: back to finding.
 */
function pickerCreate(kind) {
  if (!document.getElementById('collectionPicker')) return;
  _pickerSetNaming(_pickerNaming === kind ? null : kind);
}

let _pickerCreating = false;   // one make at a time (Enter held, a double click)

/** Make a collection or folder named as the top box says (at the top level). */
async function pickerCreateNamed(kind) {
  const name = _pickerFilter.trim();
  if (!name || _pickerCreating) {
    document.getElementById('collPickerFilter')?.focus();
    return;
  }
  _pickerCreating = true;
  let created = null;
  try {
    created = await apiCreateCollection(name, kind, null);
  } finally {
    _pickerCreating = false;
  }
  // Not made (the name is taken, ...): the toast says why, the text stays to fix.
  if (!created) { document.getElementById('collPickerFilter')?.focus(); return; }
  _pickerFilter = '';
  _pickerNaming = null;
  if (typeof renderCollectionsTabBar === 'function') renderCollectionsTabBar();
  if (!document.getElementById('collectionPicker')) return;
  _rebuildPicker();
  document.getElementById('collPickerFilter')?.focus();
  if (kind === 'collection') await togglePickerCollection(created.id); // add the files now
}

/** Inline "create inside this folder" from a folder row's +/folder+ button.
 *  Auto-expands the folder and drops an input as its first (indented) child. */
function pickerCreateChild(folderId, kind) {
  const folder = getCollectionById(folderId);
  if (!folder) return;
  const set = _pickerExpanded();
  set.add(folderId);
  _setPickerExpanded(set);
  const list = document.getElementById('collPickerList');
  if (!list) return;
  list.innerHTML = buildPickerRows();

  const folderRow = list.querySelector(`.coll-picker-folder[data-drag-id="${folderId}"]`);
  if (!folderRow) return;
  // Children sit one level deeper than the folder itself.
  const childDepth = _folderPath(folderId).length;

  const row = document.createElement('div');
  row.className = 'coll-picker-row coll-picker-createrow';
  row.style.paddingLeft = `${8 + childDepth * 20}px`;
  const input = document.createElement('input');
  input.className = 'coll-create-input';
  input.placeholder = kind === 'folder' ? `New subfolder in ${folder.name}…` : `New collection in ${folder.name}…`;
  let busy = false;   // an in-flight create must not be cancelled by blur
  input.addEventListener('click', (e) => e.stopPropagation());
  input.addEventListener('keydown', async (e) => {
    if (e.key === 'Escape') { row.remove(); return; }
    if (e.key !== 'Enter' || busy) return;
    const name = input.value.trim();
    if (!name) { row.remove(); return; }
    busy = true;
    const created = await apiCreateCollection(name, kind, folderId);
    busy = false;
    if (created) {
      // apiCreateCollection already updated collectionsList — insert in place.
      list.innerHTML = buildPickerRows();
      renderCollectionsTabBar();
      if (typeof renderResults === 'function') renderResults();
    } else {
      // NAME_TAKEN (or other) — toast already shown; keep the input to correct.
      input.focus();
      input.select();
    }
  });
  input.addEventListener('blur', () => setTimeout(() => { if (!busy) row.remove(); }, 150));
  row.appendChild(input);
  folderRow.insertAdjacentElement('afterend', row);
  input.focus();
}

/* ── Drag & drop: reparent collections/folders (picker + Collections tab) ──
   One document-level delegation set drives both surfaces. Drag sources carry
   data-drag-id / data-drag-kind; drop targets are folder rows/cards (by id)
   and any element with data-crumb-parent (breadcrumbs + the picker top bar). */

let _dragId = null;               // id of the node being dragged
let _dropEl = null;               // element currently highlighted as target
let _dragExpandTimer = null;      // picker collapsed-folder auto-expand timer
let _dragExpandFolderId = null;

/** Can `id` be re-parented under `targetParentId` (null = top level)? */
function _dragCanDrop(id, targetParentId) {
  const node = getCollectionById(id);
  if (!node) return false;
  const prev = node.parent_id ?? null;
  const dest = targetParentId ?? null;
  if (dest === prev) return false;                 // already there (no-op)
  if (dest === id) return false;                   // onto itself
  if (node.kind === 'folder' && dest != null && _isAncestorFolder(id, dest)) return false; // own descendant
  return true;
}

/** Recompute every folder's aggregate item_count + child_count from local state
 *  (structural moves change these; the membership cache is untouched). */
function _recomputeFolderCounts() {
  for (const c of collectionsList) {
    if (c.kind !== 'folder') continue;
    c.child_count = collectionsList.filter(x => (x.parent_id ?? null) === c.id).length;
    c.item_count = _folderAggregateIds(c.id).length;
  }
}

function _rerenderAfterMove() {
  const list = document.getElementById('collPickerList');
  if (list) list.innerHTML = buildPickerRows();
  renderCollectionsTabBar();
  if (typeof renderResults === 'function') renderResults();
}

/** Optimistic re-parent + background PATCH; revert + toast on failure. */
async function _applyMove(id, targetParentId) {
  const node = getCollectionById(id);
  if (!node) return;
  const dest = targetParentId ?? null;
  if (!_dragCanDrop(id, dest)) {
    if (node.kind === 'folder' && dest != null && _isAncestorFolder(id, dest)) {
      showToast(COLL_ERROR_TEXT.CYCLE, { type: 'error' });
    }
    return;
  }
  const prev = node.parent_id ?? null;
  node.parent_id = dest;
  if (dest != null) { const set = _pickerExpanded(); set.add(dest); _setPickerExpanded(set); }
  _recomputeFolderCounts();
  _rerenderAfterMove();

  try {
    const resp = await fetch(`/api/collections/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ parent_id: dest }),
    });
    if (!resp.ok) throw await collResponseError(resp);
    showToast('Moved');
  } catch (e) {
    node.parent_id = prev;
    _recomputeFolderCounts();
    _rerenderAfterMove();
    collErrorToast(e, 'moving it');
  }
}

/** Resolve the drop target under the pointer → its parent id, or undefined. */
function _dropTargetParent(target) {
  const folderRow = target.closest('.coll-picker-folder');
  if (folderRow) return { el: folderRow, parent: Number(folderRow.dataset.dragId) };
  const folderCard = target.closest('.folder-tile');
  if (folderCard) return { el: folderCard, parent: Number(folderCard.dataset.dragId) };
  const crumb = target.closest('[data-crumb-parent]');
  if (crumb) {
    const raw = crumb.getAttribute('data-crumb-parent');
    return { el: crumb, parent: raw === '' ? null : Number(raw) };
  }
  return null;
}

function _clearDropHighlight() {
  if (_dropEl) { _dropEl.classList.remove('drop-target'); _dropEl = null; }
}

function _clearDragState() {
  document.querySelectorAll('.dragging').forEach(el => el.classList.remove('dragging'));
  _clearDropHighlight();
  clearTimeout(_dragExpandTimer);
  _dragExpandTimer = null;
  _dragExpandFolderId = null;
  _dragId = null;
  document.getElementById('collPickerTopBar')?.classList.remove('drag-active');
}

function _onDragStart(e) {
  const src = e.target.closest('[data-drag-id]');
  if (!src) return;                       // not one of our sources
  _dragId = Number(src.dataset.dragId);
  src.classList.add('dragging');
  try { e.dataTransfer.setData('text/plain', String(_dragId)); e.dataTransfer.effectAllowed = 'move'; } catch {}
  document.getElementById('collPickerTopBar')?.classList.add('drag-active');
}

function _onDragOver(e) {
  if (_dragId == null) return;
  const hit = _dropTargetParent(e.target);
  if (!hit || !_dragCanDrop(_dragId, hit.parent)) {
    _clearDropHighlight();
    clearTimeout(_dragExpandTimer);
    _dragExpandFolderId = null;
    return;
  }
  e.preventDefault();
  try { e.dataTransfer.dropEffect = 'move'; } catch {}
  if (_dropEl !== hit.el) { _clearDropHighlight(); hit.el.classList.add('drop-target'); _dropEl = hit.el; }

  // Auto-expand a hovered, collapsed picker folder after ~600ms.
  if (hit.el.classList.contains('coll-picker-folder')) {
    const fid = hit.parent;
    if (!_pickerExpanded().has(fid)) {
      if (_dragExpandFolderId !== fid) {
        clearTimeout(_dragExpandTimer);
        _dragExpandFolderId = fid;
        _dragExpandTimer = setTimeout(() => {
          const set = _pickerExpanded(); set.add(fid); _setPickerExpanded(set);
          const list = document.getElementById('collPickerList');
          if (list) list.innerHTML = buildPickerRows();
          _dropEl = null;   // old row detached by the rebuild
        }, 600);
      }
    } else { clearTimeout(_dragExpandTimer); _dragExpandFolderId = null; }
  } else { clearTimeout(_dragExpandTimer); _dragExpandFolderId = null; }
}

function _onDrop(e) {
  if (_dragId == null) return;
  const hit = _dropTargetParent(e.target);
  if (!hit) return;
  e.preventDefault();
  const id = _dragId;
  const dest = hit.parent;
  _clearDragState();
  _applyMove(id, dest);
}

function _onDragEnd() { _clearDragState(); }

let _dndWired = false;
function initCollectionsDnd() {
  if (_dndWired) return;
  _dndWired = true;
  document.addEventListener('dragstart', _onDragStart);
  document.addEventListener('dragover', _onDragOver);
  document.addEventListener('drop', _onDrop);
  document.addEventListener('dragend', _onDragEnd);
}

function addSelectionToCollection(btn) {
  openCollectionPicker([...selectedIds], btn);
}

// The list and every collection's members (one request each) wait until the
// first screen of pictures is in (Library.afterPicturesIn, or the first click
// or key), so they never hold one of the browser's few connections, or the
// server, while those pictures load. Nothing on the Library at start shows
// them. A locked library never asks: the unlock reloads the page.
document.addEventListener('DOMContentLoaded', () => {
  initCollectionsDnd();
  const after = typeof Library !== 'undefined' && Library.afterPicturesIn ? Library.afterPicturesIn() : Promise.resolve();
  after.then(() => collectionsReady());
});
