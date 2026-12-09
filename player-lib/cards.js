/* =========================================================================
   CARDS - Tile/card rendering and pagination

   Grid view renders compact thumbnail-first TILES (48/page, 6-8+ columns)
   with a hover popover for full details. List view keeps the original
   detail-rich card layout.
   ========================================================================= */

// Type icon fallbacks for tiles without thumbnails (audio, documents, 3D…)
const TILE_TYPE_ICONS = {
  video: '🎬',
  image: '🖼️',
  gif: '🎞️',
  audio: '🎵',
  document: '📄',
  mix: '🎛',
};

/**
 * Tooltip for the ⚠ tile badge. The badge used to read "Processing error" and
 * nothing else, so the one piece of information the user needed — WHICH error,
 * and therefore what to install — was reachable only by opening the details
 * modal, which nothing on the tile suggested. Truncated: a title attribute is a
 * glance, not a log; the modal shows the whole thing.
 * @param {string} msg - stored processing_error
 * @returns {string} plain text (the caller escapes it)
 */
const ERROR_TOOLTIP_MAX = 160;
function errorTooltip(msg) {
  const text = String(msg || '').trim();
  if (!text) return 'Processing error';
  const short = text.length > ERROR_TOOLTIP_MAX
    ? text.slice(0, ERROR_TOOLTIP_MAX - 1).trimEnd() + '…'
    : text;
  return `Processing error: ${short}`;
}

/* ── Adaptive grid ────────────────────────────────────────────────────────
   A page is one screenful of whole rows. The column count comes from the card
   size, the row count from the height actually left under the bars, and every
   tile is pinned to that row height, so the last row lands on the bottom edge
   instead of half off it and the document never has to scroll.

   The first tile on screen is the anchor (an index into the results), not a
   page number. Anything that changes how many tiles fit — a resize, a card-size
   change, a bar above the grid appearing — re-slices from the same anchor, so
   the tile the user was looking at stays where it was. */

const CARD_MIN_WIDTHS = { S: 130, M: 170, L: 230 };
const GRID_GAP = 12;          // px — 0.75rem, the grid's own gap
const TILE_ASPECT = 16 / 10;  // .tile-thumb aspect-ratio (css/tiles.css)
// .main-container bottom padding; table-view.js reads it too. Fixed on
// purpose: the selection bar does NOT add to it. The bar sits in the pager's
// strip (no taller than the pager plus its margins) and the pager steps to
// the right while it shows (css/pagination.css), so ticking a file never
// re-lays the grid and the ticked tile stays where it is.
const BOTTOM_RESERVE = 16;
const PAGER_MARGIN = 16;      // .pagination margin-top
const MIN_ROW_H = 90;
// A tile never shrinks below this share of its natural height. Squeezing a row
// to whatever was left over made tiles unreadable on short windows (53% of
// natural at 900x600). When even a single row at this floor does not fit, we
// keep the row at the floor and let the document scroll for the remainder --
// an explicit, rare fallback for very small windows, and the one case where
// pages mode gives up on "never scroll".
const MIN_ROW_RATIO = 0.70;

// The tile's name + meta strip. Content-sized, so it measures the same whether
// or not the tile height is pinned; read off the first rendered tile and kept.
// The constant is only the guess used before anything has rendered.
let tileChromeH = 56;
let pagerH = 44;              // likewise, measured off the rendered pager
let gridMetrics = { cols: 0, rows: 0, tileW: 0, natH: 0, rowH: 0 };

function libraryLayoutMode() {
  return typeof window.vaultLibraryLayout === 'function' ? window.vaultLibraryLayout() : 'pages';
}

function tileMinWidth() {
  // A person's page in the Faces tab has its own Size slider (faces-tab.js).
  const faces = typeof facesFileTileMin === 'function' ? facesFileTileMin() : 0;
  if (faces) return faces;
  // The toolbar's Size slider sets the width directly (settings.js); the
  // S/M/L table is only a fallback for pages without settings.js.
  if (typeof window.vaultCardMinWidth === 'function') return window.vaultCardMinWidth();
  const size = typeof window.vaultCardSize === 'function' ? window.vaultCardSize() : 'M';
  return CARD_MIN_WIDTHS[size] || CARD_MIN_WIDTHS.M;
}

/** Column count, tile width and natural tile height for the grid's width. */
function measureGrid(opts) {
  const grid = document.getElementById('resultsGrid');
  if (!grid) return null;
  const width = opts && opts.noScrollbar ? gridWidthWithoutScrollbar(grid) : grid.clientWidth;
  if (!width) return null;
  const min = tileMinWidth();
  const cols = Math.max(2, Math.floor((width + GRID_GAP) / (min + GRID_GAP)));
  const tileW = (width - (cols - 1) * GRID_GAP) / cols;
  return { grid, width, cols, tileW, natH: tileW / TILE_ASPECT + tileChromeH };
}

/**
 * The grid's width as it will be once a page is on screen. Pages mode fits
 * the page to the window, so the document ends up with no scrollbar; but the
 * content being replaced (the boot skeleton, a page laid for another size)
 * can be showing one right now, and measuring under it lost a column that a
 * later re-layout then found. Measure as if it were gone.
 */
function gridWidthWithoutScrollbar(grid) {
  const html = document.documentElement;
  if (window.innerWidth - html.clientWidth <= 0) return grid.clientWidth;
  const prev = html.style.overflowY;
  html.style.overflowY = 'hidden';
  const width = grid.clientWidth;
  html.style.overflowY = prev;
  return width;
}

/* ── Pages, counted ───────────────────────────────────────────────────────
   The anchor is still the source of truth, but what the pager SHOWS is a page
   number: "Page 22 of 28" survives a resize in a way "449 to 469" does not.
   A resize can leave the anchor part-way into a page; the page number is then
   the page that contains it, and the next step lands on a page boundary. */

function pageCount() {
  return Math.max(1, Math.ceil(Library.length() / Math.max(1, pageSize)));
}

function pageNumber() {
  return Math.min(pageCount(), Math.floor(pageAnchor / Math.max(1, pageSize)) + 1);
}

/** Index of the first tile of the last page. */
function lastPageAnchor() {
  const size = Math.max(1, pageSize);
  return Math.max(0, (Math.ceil(Library.length() / size) - 1) * size);
}

/** Never strand the view past the end of a list that shrank under it. */
function clampPageAnchor() {
  // Before the exact count is in, the end of the list is not known yet.
  if (!Library.known()) return false;
  const next = Math.min(Math.max(0, pageAnchor), lastPageAnchor());
  if (next === pageAnchor) return false;
  pageAnchor = next;
  return true;
}

/**
 * Pin the column count and the row height so one page is exactly one screenful
 * of whole rows. Sets pageSize; returns true if pageSize changed.
 */
function updateGridLayout() {
  const m = measureGrid({ noScrollbar: true });
  if (!m) return false;
  const { grid, cols, natH } = m;

  // Document offset, so it reads the same whether or not the page is scrolled
  const gridTop = grid.getBoundingClientRect().top + window.scrollY;
  // Floor at one minimum row rather than at one natural row: on a short window
  // with a lot of bars there may be less room than a tile wants, and shrinking
  // the row is the graceful answer where insisting on the natural height would
  // just hand the document a scrollbar.
  const availH = Math.max(MIN_ROW_H, window.innerHeight - gridTop - pagerH - PAGER_MARGIN - BOTTOM_RESERVE);
  const floorH = Math.max(MIN_ROW_H, natH * MIN_ROW_RATIO);
  let rows = Math.max(1, Math.round((availH + GRID_GAP) / (natH + GRID_GAP)));
  let rowH = (availH - (rows - 1) * GRID_GAP) / rows;
  // Drop a row rather than crush the tiles: fewer, readable rows beat more
  // rows of slivers. With one row left there is nothing further to drop, so
  // the floor wins and the document scrolls a little.
  while (rows > 1 && rowH < floorH) {
    rows--;
    rowH = (availH - (rows - 1) * GRID_GAP) / rows;
  }
  if (rowH < floorH) rowH = floorH;

  grid.classList.add('grid-pages');
  grid.style.gridTemplateColumns = `repeat(${cols}, 1fr)`;
  grid.style.setProperty('--tile-h', `${rowH.toFixed(1)}px`);
  gridMetrics = { cols, rows, tileW: m.tileW, natH, rowH };

  const newSize = cols * rows;
  if (newSize === pageSize) return false;
  pageSize = newSize;
  clampPageAnchor();
  return true;
}

/**
 * Re-read the two heights the layout can only learn from rendered DOM.
 * Returns true if either moved, i.e. the layout should be redone.
 */
function remeasureGridChrome() {
  let changed = false;
  const tile = document.querySelector('#resultsGrid .media-tile:not(.tile-skel)');
  const thumb = tile && tile.querySelector('.tile-thumb');
  if (thumb && thumb.offsetHeight > 0) {
    const chrome = tile.offsetHeight - thumb.offsetHeight;
    if (chrome > 8 && Math.abs(chrome - tileChromeH) > 1) { tileChromeH = chrome; changed = true; }
  }
  const pager = document.getElementById('pagination');
  if (pager && pager.offsetHeight > 0 && Math.abs(pager.offsetHeight - pagerH) > 1) {
    pagerH = pager.offsetHeight;
    changed = true;
  }
  return changed;
}

/**
 * Belt and braces. If anything above the grid measured a pixel or two off, the
 * document would scroll — and a page that scrolls is not a page. Shave the row
 * height by the overflow rather than leave a scrollbar.
 */
function fitRowHeight() {
  if (!gridMetrics.rows) return;
  const over = document.documentElement.scrollHeight - window.innerHeight;
  if (over <= 1) return;
  // Shave only down to the floor -- past it we accept the scrollbar.
  const floorH = Math.max(MIN_ROW_H, gridMetrics.natH * MIN_ROW_RATIO);
  const rowH = Math.max(floorH, gridMetrics.rowH - over / gridMetrics.rows);
  gridMetrics.rowH = rowH;
  document.getElementById('resultsGrid')?.style.setProperty('--tile-h', `${rowH.toFixed(1)}px`);
}

/* ── Empty states ─────────────────────────────────────────────────────────
   A result with nothing in it says why instead of leaving a blank grid under
   a pager: a brand-new library offers the Add actions, a search or filter
   that matched nothing offers to clear it, and an open collection with no
   files says so. Not for the Collections home and the Faces pages (their own
   cards fill the space) or a search the server refused (the line under the
   search box says why). */

/** What is narrowing the result right now: { text, filters, focus, collection }. */
function libraryNarrowing() {
  const input = document.getElementById('searchInput');
  return {
    text: input ? input.value.trim() : '',
    filters: typeof anyFilterIsSet === 'function' && anyFilterIsSet(),
    focus: typeof focusIds !== 'undefined' && !!focusIds,
    similar: typeof audioSimScores !== 'undefined' && !!audioSimScores,
    collection: typeof activeCollectionId !== 'undefined' && activeCollectionId != null,
  };
}

function emptyStateHtml() {
  if (!Library.known() || Library.length() > 0 || Library.isEmptyResult) return '';
  if (typeof collectionsHomeShowing === 'function' && collectionsHomeShowing()) return '';
  if (document.getElementById('mainContainer')?.classList.contains('faces-on')) return '';
  const n = libraryNarrowing();
  const ic = (name) => (typeof vaultIcon === 'function' ? vaultIcon(name, 'empty-state-ic') : '');
  const btn = (act, label, primary) =>
    `<button type="button" class="empty-state-btn m-btn${primary ? ' is-primary' : ''}" data-empty-act="${act}">${escapeHtml(label)}</button>`;
  let icon, title, hint, actions;
  if (n.text || n.filters || n.focus || n.similar) {
    icon = ic('search');
    title = n.text ? `No files match "${n.text}"` : 'No files match these filters';
    hint = n.text && n.filters ? 'Check the spelling, or clear the filters to search everything.'
      : n.text ? 'Check the spelling, or try fewer or shorter words.'
      : n.focus ? 'None of these files are left.'
      : 'Try removing a filter or two.';
    actions = (n.text ? btn('clear-search', 'Clear search', !n.filters) : '')
      + (n.filters ? btn('clear-filters', 'Clear filters', true) : '')
      + (n.focus ? btn('clear-focus', 'Show all files', true) : '');
  } else if (n.collection) {
    icon = ic('folder');
    title = 'This collection is empty';
    hint = 'Select files in the Library and choose Add to collection.';
    actions = '';
  } else {
    icon = ic('folder');
    title = 'Your library is empty';
    hint = 'Add a folder or some files to get started. Your files stay where they are.';
    const canFolder = !!document.getElementById('addFolderBtn');
    const canFiles = !!document.getElementById('addFilesBtn');
    actions = (canFolder ? btn('add-folder', 'Add folder', true) : '') + (canFiles ? btn('add-files', 'Add files', !canFolder) : '');
    actions += '<div class="empty-state-note">Or drop files anywhere on this window.</div>';
    // Newcomers from Stash: one quiet line to Settings, Import from Stash.
    if (typeof window.vaultOpenSettings === 'function' && typeof stashImportOpen === 'function') {
      actions += '<div class="empty-state-note empty-state-stash">Coming from Stash? <button type="button" class="share-link-btn" data-empty-act="stash-import">Bring your Stash library over</button></div>';
    }
  }
  return `<div class="empty-state" role="status">
      ${icon}
      <div class="empty-state-title">${escapeHtml(title)}</div>
      <div class="empty-state-hint">${escapeHtml(hint)}</div>
      ${actions ? `<div class="empty-state-actions">${actions}</div>` : ''}
    </div>`;
}

/** Draw the empty state in place of the grid. Returns true if it did. */
function renderEmptyState() {
  const grid = document.getElementById('resultsGrid');
  if (!grid) return false;
  const html = emptyStateHtml();
  if (!html) {
    grid.classList.remove('results-empty');
    return false;
  }
  grid.classList.add('results-empty');
  grid.innerHTML = html;
  // Nothing to draw: no pictures to wait for, so what waits for them goes now.
  markFirstTiles(0);
  // The tile and table skeletons are gone: make them rebuild next time.
  delete grid.dataset.gridShape;
  delete grid.dataset.tvShape;
  pageAnchor = 0;
  currentPage = 1;
  Library.pin('grid', []);
  renderPagination();
  if (typeof renderSelectionBar === 'function') renderSelectionBar();
  return true;
}

document.addEventListener('click', (e) => {
  const b = e.target.closest?.('[data-empty-act]');
  if (!b || !b.closest('#resultsGrid')) return;
  const act = b.dataset.emptyAct;
  if (act === 'add-folder') document.getElementById('addFolderBtn')?.click();
  else if (act === 'add-files') document.getElementById('addFilesBtn')?.click();
  else if (act === 'clear-filters') document.getElementById('clearFiltersBtn')?.click();
  else if (act === 'clear-focus' && typeof clearFocusIds === 'function') clearFocusIds();
  else if (act === 'stash-import' && typeof window.vaultOpenSettings === 'function') {
    // Settings at Library and files, scrolled to Import from Stash (as the tab menu opens a setting).
    window.vaultOpenSettings('library');
    window.vaultSettingsGo?.('library|stashImport');
  }
  else if (act === 'clear-search') {
    if (typeof clearSearchInput === 'function') clearSearchInput();
  }
});

let _inRenderCorrection = false;

function renderResults() {
  // A keep-place re-run is waiting for the id list: the view stays as it is
  // and that run draws it (filters.js). Drawn from the first answer now, the
  // continuous list would come out too short and the browser would move the
  // view up to its end.
  if (typeof libraryDrawHeld === 'function' && libraryDrawHeld()) return;
  if (renderEmptyState()) return;
  // Modern's table view draws rows with this same machinery (player-lib/table-view.js).
  if (typeof tableViewRender === 'function' && tableViewRender()) return;
  if (libraryLayoutMode() === 'continuous') return renderContinuous();

  const grid = document.getElementById('resultsGrid');
  if (grid) grid.classList.remove('grid-continuous');
  updateGridLayout();
  clampPageAnchor();

  const end = Math.min(pageAnchor + pageSize, Library.length());
  currentPage = Math.floor(pageAnchor / Math.max(1, pageSize)) + 1;

  const resultsGrid = document.getElementById('resultsGrid');
  const collCards = typeof renderCollectionCards === 'function' ? renderCollectionCards() : '';
  const tiles = tilesHtml(pageAnchor, end);
  resultsGrid.innerHTML = collCards + tiles.html;
  hydrateThumbs(resultsGrid);
  renderPagination();
  Library.pin('grid', tiles.ids);
  // Rows not fetched yet render as placeholders and fill in as they arrive.
  // A page past what the first answer covered needs the id list first.
  const pastFirst = !Library.known() && pageAnchor + pageSize > Library.firstPageIds.length;
  if (tiles.missing || pastFirst) fillRowsThen(pageAnchor, pageAnchor + pageSize, renderResults);
  else {
    markFirstTiles(tiles.ids.length);
    Library.firstPageShown();
  }

  // Keep the selection bar's "Select page" count/state in sync after paging
  if (typeof renderSelectionBar === 'function') renderSelectionBar();
  if (typeof dockAfterGridRender === 'function') dockAfterGridRender();

  // One correction pass: this render is the only chance to measure the real
  // name-strip and pager heights, and being wrong about them is the difference
  // between the last row fitting and the document scrolling.
  if (!_inRenderCorrection) {
    _inRenderCorrection = true;
    try {
      // The new heights only redraw the page when they change how many tiles
      // fit; otherwise the tiles on screen just take the new row height.
      if (remeasureGridChrome() && updateGridLayout()) renderResults();
      fitRowHeight();
    } finally {
      _inRenderCorrection = false;
    }
    if (!tiles.missing) prefetchAdjacentPages();
  }
}

/* ── Rows on demand ───────────────────────────────────────────────────────
   The grid knows the result as positions and ids (player-lib/library.js);
   the rows themselves arrive per page. A position whose row is not here yet
   gets a placeholder tile of the same size, and the page re-renders once
   when the rows land. */

/** Tile markup for result positions [start, end), with placeholders. */
function tilesHtml(start, end) {
  let html = '';
  let missing = 0;
  const ids = [];
  for (let i = start; i < end; i++) {
    const id = Library.idAt(i);
    const row = id ? Library.row(id) : null;
    if (id) ids.push(id);
    if (row) {
      html += renderTile(row);
      if (Library.needsFetch(id)) missing++;
    } else {
      html += skeletonTileHtml();
      if (!id || Library.needsFetch(id)) missing++;
    }
  }
  return { html, missing, ids };
}

function skeletonTileHtml() {
  return `<div class="media-tile tile-skel" aria-hidden="true">
      <div class="tile-thumb"></div>
      <div class="tile-name">&nbsp;</div>
      <div class="tile-meta">&nbsp;</div>
    </div>`;
}

/* The moment the first real tiles were on screen, as a performance mark
   ("vault-first-tiles"), so a slow start can be measured, not guessed. */
let _firstTilesMarked = false;
function markFirstTiles(n) {
  if (_firstTilesMarked) return;
  if (!n) {
    // An empty first page (no query, or an answer with nothing in it): no
    // pictures to wait for. A page still waiting for its rows is not empty.
    const empty = Library.isEmptyResult || (Library.known() && Library.length() === 0);
    if (empty && typeof Library.picturesShown === 'function') Library.picturesShown();
    return;
  }
  _firstTilesMarked = true;
  try { performance.mark('vault-first-tiles'); } catch {}
  watchFirstPictures();
}

/* Tell Library once every thumbnail on the first screen has loaded (or
   failed, or was hidden for having none), so the start-up reads that waited
   for them go out (Library.afterFirstPictures). Checked every 50 ms: an
   encrypted library's pictures arrive as blobs set later, which no load
   listener on the markup would see. Library's own fallback covers the rest. */
function watchFirstPictures() {
  if (typeof Library.picturesShown !== 'function') return;
  const grid = document.getElementById('resultsGrid');
  // A vault-mode img with no src yet is still loading (thumbs.js thumbImgSettled).
  const shown = (img) => thumbImgSettled(img);
  const t0 = Date.now();
  const check = () => {
    // Bounded: the counts that wait for this have their own few-second cap.
    if (Library.picturesInDone || Date.now() - t0 > 30000) return;
    const vh = window.innerHeight;
    const imgs = grid ? [...grid.querySelectorAll('.media-tile img.tile-img')].filter((img) => {
      const r = img.getBoundingClientRect();
      return r.width > 0 && r.bottom > 0 && r.top < vh;
    }) : [];
    if (imgs.every(shown)) Library.picturesShown();
    else setTimeout(check, 50);
  };
  check();
}

let _fillToken = 0;

/** What is still missing in [start, end): changes whenever a fill helped. */
function fillState(start, end) {
  let pending = 0;
  const stop = Math.min(end, Library.length());
  for (let i = start; i < stop; i++) {
    const id = Library.idAt(i);
    if (!id || Library.needsFetch(id)) pending++;
  }
  return `${Library.known()}|${Library.length()}|${pending}`;
}

const FILL_RETRY_MAX_MS = 15000;

/**
 * Fetch the rows for [start, end), then run `then` once, unless the view
 * moved on in the meantime (another render asked for something else), or
 * the fetch changed nothing: re-rendering then would only ask again. When
 * the server could not be asked (restarting, a network error), the same
 * fetch is tried again with a growing pause while these tiles stay on screen.
 */
function fillRowsThen(start, end, then, attempt = 0) {
  const token = ++_fillToken;
  const before = fillState(start, end);
  const retry = () => {
    const wait = Math.min(FILL_RETRY_MAX_MS, 1000 * 2 ** attempt);
    setTimeout(() => { if (token === _fillToken) fillRowsThen(start, end, then, attempt + 1); }, wait);
  };
  Library.rowsForRange(start, end).then((rows) => {
    if (token !== _fillToken) return;
    if (fillState(start, end) !== before) { then(); return; }
    if (rows && rows.failed) retry();
  }, () => { if (token === _fillToken) retry(); });
}

let _startPrefetched = false;
window.addEventListener('vault:results-counted', (e) => {
  // The exact count is in: the pager and Select all can say it now. If the
  // list was computed against newer data, the tiles on screen re-read too.
  const versionChanged = !!(e.detail && e.detail.versionChanged);
  if (libraryLayoutMode() === 'continuous') {
    // The list's full length sizes the scroll area; the rows already drawn
    // stay unless the data under them changed.
    _continuousKeepRows = !versionChanged;
    try { renderContinuous(); } finally { _continuousKeepRows = false; }
  } else if (versionChanged || Library.length() === 0) renderResults();
  else {
    renderPagination();
    // At start the page was drawn before the full list was here, when only
    // the first answer's files could be warmed; the redraws that used to
    // follow warmed the pages ahead, so do that once now.
    if (!_startPrefetched && gridShowsPageTiles()) {
      _startPrefetched = true;
      prefetchAdjacentPages();
    }
  }
  if (typeof renderSelectionBar === 'function') renderSelectionBar();
});
window.addEventListener('vault:counting', () => {
  renderPagination();
  if (typeof renderSelectionBar === 'function') renderSelectionBar();
});

/* ── Prefetch ─────────────────────────────────────────────────────────────
   Whatever the user asks for next is almost always a page away, so warm the
   pages either side of this one, nearest first. The depths live in thumbs.js
   (PREFETCH_PAGES_AHEAD / _BEHIND) next to the code that spends them. After a
   new search there is no previous page worth having, so it takes the pages
   ahead and nothing else. */

let _prefetchWide = false;

/* Each range is now two fetches: the rows first (one request for the whole
   span), then the thumbnails, nearest page first. Both start only once the
   page on screen has every row it needs. */
let _prefetchToken = 0;

function prefetchRanges(ranges) {
  if (typeof scheduleThumbPrefetch !== 'function') return;
  const token = ++_prefetchToken;
  const spans = ranges.map(([a, b]) => [Math.max(0, a), Math.max(0, b)]).filter(([a, b]) => b > a);
  if (!spans.length) { scheduleThumbPrefetch([]); return; }
  const batches = () => spans.map(([a, b]) => {
    const out = [];
    for (let i = a; i < b && i < Library.length(); i++) {
      const row = Library.row(Library.idAt(i));
      if (row) out.push(row);
    }
    return out;
  });
  const lo = Math.min(...spans.map(s => s[0]));
  const hi = Math.max(...spans.map(s => s[1]));
  // Before the id list is in, warm only what the first answer carried.
  if (!Library.known() && hi > Library.firstPageIds.length) { scheduleThumbPrefetch(batches()); return; }
  Library.rowsForRange(lo, hi).then(() => {
    if (token === _prefetchToken) scheduleThumbPrefetch(batches());
  }).catch(() => {});
}

function prefetchAdjacentPages() {
  const size = Math.max(1, pageSize);
  const behind = _prefetchWide ? 0 : PREFETCH_PAGES_BEHIND;
  _prefetchWide = false;

  const ranges = [];
  for (let i = 1; i <= PREFETCH_PAGES_AHEAD; i++) {
    ranges.push([pageAnchor + i * size, pageAnchor + (i + 1) * size]);
  }
  for (let i = 1; i <= behind; i++) {
    ranges.push([Math.max(0, pageAnchor - i * size), Math.max(0, pageAnchor - (i - 1) * size)]);
  }
  prefetchRanges(ranges);
}

function prefetchContinuousRows() {
  const { cols, first, last } = contState;
  if (!cols || last < 0) return;
  const above = (_prefetchWide || first <= 0)
    ? [0, 0]
    : [Math.max(0, first - PREFETCH_ROWS_BEHIND) * cols, first * cols];
  _prefetchWide = false;
  const below = [(last + 1) * cols, (last + 1 + PREFETCH_ROWS_AHEAD) * cols];
  prefetchRanges([below, above]);
}

/* ── Where the page starts ────────────────────────────────────────────────
   Every jump goes through here so the anchor stays the single source of
   truth; goToPage() survives as a thin wrapper for older callers. */

function setPageAnchor(index) {
  // Past the first page with the count still coming: wait for the id list,
  // then go (Next stays allowed while the pager says "Page 1 of …").
  if (!Library.known() && index >= Library.firstPageIds.length) {
    const want = index;
    Library.waitIds().then((ids) => { if (ids) setPageAnchor(want); });
    return false;
  }
  const next = Math.min(Math.max(0, Math.round(index)), lastPageAnchor());
  if (next === pageAnchor) return false;
  pageAnchor = next;
  renderResults();
  return true;
}

/**
 * One step is one page, and it lands on a page start: from a part-way anchor
 * (left behind by a resize) Next goes to the top of the following page rather
 * than a screenful further into the middle of nowhere.
 */
function movePage(delta) {
  return setPageAnchor((pageNumber() - 1 + delta) * Math.max(1, pageSize));
}

/** Back to the first tile — a new search or filter has no place to hold. */
function resetPageAnchor() {
  pageAnchor = 0;
  _prefetchWide = true;   // nothing behind us: warm what is ahead instead
  if (libraryLayoutMode() === 'continuous') scrollLibraryToTop();
}

/**
 * Bring the top of the grid back into view without disturbing a short page.
 * @param {{smooth?: boolean}} [opts] smooth: glide there rather than jump
 *        (ignored when the system asks for reduced motion).
 */
function scrollLibraryToTop(opts) {
  const grid = document.getElementById('resultsGrid');
  if (!grid) return;
  const top = grid.getBoundingClientRect().top + window.scrollY;
  if (window.scrollY <= top) return;
  const smooth = !!(opts && opts.smooth) && !prefersReducedMotion();
  window.scrollTo({ top: Math.max(0, top), behavior: smooth ? 'smooth' : 'auto' });
}

/* ── Back to top ──────────────────────────────────────────────────────────
   Only continuous mode needs it: pages mode never scrolls, and its pager
   already has a way back to the first page. The pill earns its place once the
   grid top is a full screen behind — sooner than that, the way back is one
   flick of the wheel and a button would just be in the way.

   Which of the two states it is in lives in JS; whether it is allowed to show
   at all (no player, no modal over the top) is CSS, so nothing has to be
   notified when one of those opens. */

function scrollTopPillShouldShow() {
  if (libraryLayoutMode() !== 'continuous') return false;
  const grid = document.getElementById('resultsGrid');
  if (!grid) return false;
  const top = grid.getBoundingClientRect().top + window.scrollY;
  return window.scrollY - top > window.innerHeight;
}

/**
 * Lift the pill clear of the mini player when the two would sit on each other.
 * The mini player is draggable and resizable, so this asks the rectangles
 * rather than assuming it is still parked in the bottom-right corner.
 */
function liftScrollTopPill(pill) {
  pill.style.bottom = '';
  const mini = document.getElementById('miniPlayer');
  if (!mini || !mini.classList.contains('active')) return;
  const m = mini.getBoundingClientRect();
  const p = pill.getBoundingClientRect();
  const clear = m.right < p.left || m.left > p.right || m.bottom < p.top || m.top > p.bottom;
  if (clear) return;
  const lift = window.innerHeight - m.top + 12;
  const ceiling = window.innerHeight - p.height - 8;
  pill.style.bottom = `${Math.max(0, Math.min(lift, ceiling))}px`;
}

/* What the pill was last set to (null: never). A scroll runs this every
   frame, and only a change of state is worth writing: the class, tabindex and
   bottom it would write again are the ones already there. */
let _pillShown = null;

/**
 * @param {boolean} [scrolled] a scroll frame: nothing but the scroll moved,
 *        so the mini player is where it was and the lift needs no new look.
 */
function updateScrollTopPill(scrolled) {
  const pill = document.getElementById('scrollTopPill');
  if (!pill) return;
  const show = scrollTopPillShouldShow();
  const changed = show !== _pillShown;
  if (!changed && scrolled === true) return;
  _pillShown = show;
  if (changed) {
    pill.classList.toggle('visible', show);
    // The fade takes 140ms to put `visibility` back; the tab order should not
    // wait for it, and should not depend on a frame being painted at all.
    pill.tabIndex = show ? 0 : -1;
  }
  if (show) liftScrollTopPill(pill);
}

// The player calls this when it minimizes, maximizes or closes.
window.vaultUpdateScrollTopPill = updateScrollTopPill;

/** Put the tile at this index on screen. Used at boot only. */
function revealMediaIndex(index) {
  if (index < 0 || index >= Library.length()) return;
  if (libraryLayoutMode() === 'continuous') {
    const cols = Math.max(1, contState.cols);
    const virt = document.querySelector('#resultsGrid .grid-virt');
    if (!virt || !contState.stride) return;
    const virtTop = virt.getBoundingClientRect().top + window.scrollY;
    window.scrollTo({ top: Math.max(0, virtTop + Math.floor(index / cols) * contState.stride) });
    renderContinuousWindow();
    return;
  }
  const size = Math.max(1, pageSize);
  setPageAnchor(Math.floor(index / size) * size);
}

/* ── Continuous mode ──────────────────────────────────────────────────────
   The document scrolls as it always did; what changes is that only the rows
   near the viewport exist. The grid becomes a plain block holding one spacer
   the height of the whole list, with a handful of absolutely positioned rows
   inside it. Tiles keep their natural height and nothing snaps — the scroll
   position is whatever the user left it at, to the pixel. */

let contState = { cols: 0, stride: 0, totalRows: 0, first: -1, last: -1 };

/** Which rows to keep in the DOM: the visible ones plus a small buffer. */
function continuousRange(stride, totalRows) {
  const virt = document.querySelector('#resultsGrid .grid-virt');
  if (!virt || !stride) return { first: 0, last: Math.min(totalRows - 1, 5), y: 0 };
  const virtTop = virt.getBoundingClientRect().top + window.scrollY;
  const y = window.scrollY - virtTop;
  const first = Math.max(0, Math.floor(y / stride) - 2);
  const last = Math.min(totalRows - 1, Math.floor((y + window.innerHeight) / stride) + 3);
  return { first, last, y };
}

function renderContinuous() {
  if (typeof libraryDrawHeld === 'function' && libraryDrawHeld()) return;   // see renderResults
  if (renderEmptyState()) return;
  if (typeof tableViewRender === 'function' && tableViewRender()) return;
  const m = measureGrid();
  if (!m) return;
  const { grid, cols, natH } = m;
  const stride = natH + GRID_GAP;
  const total = Library.length();
  const totalRows = Math.ceil(total / cols);

  grid.classList.remove('grid-pages');
  grid.classList.add('grid-continuous');
  grid.style.removeProperty('--tile-h');
  grid.style.removeProperty('grid-template-columns');

  const collCards = typeof renderCollectionCards === 'function' ? renderCollectionCards() : '';

  // Rebuild the skeleton only when its shape changed; scrolling replaces the
  // rows inside it and nothing else, which is the whole point of the spacer.
  // (The row count is not part of it: the spacer's height follows below, so
  // the full count arriving after the first answer keeps the rows drawn.)
  const shape = `${cols}|${Math.round(stride)}|${collCards.length}`;
  let virt = grid.querySelector('.grid-virt');
  if (!virt || grid.dataset.gridShape !== shape) {
    grid.innerHTML =
      (collCards ? `<div class="grid-colls" style="grid-template-columns:repeat(${cols},1fr)">${collCards}</div>` : '') +
      '<div class="grid-virt"></div>';
    grid.dataset.gridShape = shape;
    virt = grid.querySelector('.grid-virt');
  }
  virt.style.height = `${Math.max(0, totalRows * stride - GRID_GAP)}px`;

  contState = { cols, stride, totalRows, first: -1, last: -1 };
  // A new result, sort or filter draws every row afresh; a scroll, and a
  // relayout that changed nothing the rows show, keep the rows they already
  // have (renderContinuousWindow redraws only rows whose markup differs).
  if (!_continuousKeepRows) virt.textContent = '';
  renderContinuousWindow();

  renderPagination();

  // The name strip is the one height only rendered DOM can tell us; a wrong
  // guess would put every row's top a few pixels out.
  if (!_inRenderCorrection) {
    _inRenderCorrection = true;
    try { if (remeasureGridChrome()) renderContinuous(); } finally { _inRenderCorrection = false; }
  }
}

/** Swap in the rows for the current scroll position. */
function renderContinuousWindow() {
  // Held (see renderResults): the result underneath is the new first answer,
  // the rows on the page the old list; mixing them would put the wrong files
  // in rows past the first answer.
  if (typeof libraryDrawHeld === 'function' && libraryDrawHeld()) return;
  if (typeof tableViewActive === 'function' && tableViewActive()) return tvRenderWindow();
  const virt = document.querySelector('#resultsGrid .grid-virt');
  if (!virt) return;
  const { cols, stride, totalRows } = contState;
  const r = continuousRange(stride, totalRows);
  contState.first = r.first;
  contState.last = r.last;

  // Rows drawn for another column count or row height sit in the wrong place.
  const shape = `${cols}|${stride}`;
  if (virt.dataset.rowShape !== shape) {
    virt.textContent = '';
    virt.dataset.rowShape = shape;
  }

  const want = new Map();
  let missing = 0;
  const shownIds = [];
  const total = Library.length();
  for (let row = r.first; row <= r.last; row++) {
    const start = row * cols;
    const end = Math.min(start + cols, total);
    if (end <= start) continue;
    const tiles = tilesHtml(start, end);
    missing += tiles.missing;
    shownIds.push(...tiles.ids);
    want.set(row, tiles.html);
  }
  syncVirtRows(virt, want, (row, html) =>
    `<div class="grid-row" data-row="${row}" style="top:${(row * stride).toFixed(1)}px;grid-template-columns:repeat(${cols},1fr)">`
    + html + '</div>');
  hydrateThumbs(virt);
  Library.pin('grid', shownIds);
  if (missing) fillRowsThen(Math.max(0, r.first) * cols, (r.last + 1) * cols, renderContinuousWindow);
  else {
    markFirstTiles(shownIds.length);
    Library.firstPageShown();
    prefetchContinuousRows();
  }
  updateScrollTopPill();

  // The anchor still means "first tile on screen", which here is the first
  // tile of the first row the viewport actually shows.
  pageAnchor = Math.max(0, Math.min(
    Math.max(0, Library.length() - 1),
    Math.max(0, Math.floor(Math.max(0, r.y) / (stride || 1))) * cols));
  currentPage = Math.floor(pageAnchor / Math.max(1, pageSize)) + 1;

  if (typeof renderSelectionBar === 'function') renderSelectionBar();
  if (typeof dockAfterGridRender === 'function') dockAfterGridRender();
}

/* ── Keeping rows across a scroll ─────────────────────────────────────────
   A scroll that brings a new row in used to throw every row away and parse
   them all again; with 50 cards on a big screen that is a dropped frame on
   every row line crossed. Now each pass works out every row's markup (cheap:
   strings) and touches only the rows whose markup differs from what is on the
   page: rows that left the window go, rows that came in are drawn, and a row
   whose tiles read differently now (a skeleton whose data came in, a new
   count, a selection) is drawn again. Everything else stays as it is, so a
   row the user is hovering, dragging from or tabbing through is not swapped
   out from under them by a scroll. */

/* row element -> { key, html }: which row it is and the markup it was drawn
   from. An element not in here (anything innerHTML put there) is redrawn. */
const _virtRows = new WeakMap();

/**
 * Which rows to take out and which to draw.
 * @param {Map<number,string>} have rows on the page: key -> the markup drawn
 * @param {Map<number,string>} want rows the window needs now, same shape
 * @returns {{remove: number[], add: number[]}} keys; add is ascending
 */
function continuousRowDiff(have, want) {
  const remove = [];
  const add = [];
  for (const [key, html] of have) if (want.get(key) !== html) remove.push(key);
  for (const [key, html] of want) if (have.get(key) !== html) add.push(key);
  add.sort((a, b) => a - b);
  return { remove, add };
}

/**
 * Make `virt`'s children match `want` (key -> markup), in key order, keeping
 * every child whose markup has not changed.
 * @param {(key: number, html: string) => string} wrap the element for one row;
 *        it must be exactly one element.
 */
function syncVirtRows(virt, want, wrap) {
  const have = new Map();
  const els = new Map();
  for (const el of [...virt.children]) {
    const r = _virtRows.get(el);
    if (!r || els.has(r.key)) { el.remove(); continue; }
    have.set(r.key, r.html);
    els.set(r.key, el);
  }
  const { remove, add } = continuousRowDiff(have, want);
  for (const key of remove) els.get(key).remove();

  // Insert each run of new rows in one parse, before the first kept row
  // that comes after it.
  let next = virt.firstElementChild;
  let i = 0;
  while (i < add.length) {
    while (next && _virtRows.get(next).key < add[i]) next = next.nextElementSibling;
    const anchorKey = next ? _virtRows.get(next).key : Infinity;
    let j = i;
    let html = '';
    while (j < add.length && add[j] < anchorKey) { html += wrap(add[j], want.get(add[j])); j++; }
    if (next) next.insertAdjacentHTML('beforebegin', html);
    else virt.insertAdjacentHTML('beforeend', html);
    let el = next ? next.previousElementSibling : virt.lastElementChild;
    for (let k = j - 1; k >= i; k--, el = el.previousElementSibling) {
      _virtRows.set(el, { key: add[k], html: want.get(add[k]) });
    }
    i = j;
  }
}

/**
 * Just past the last result the view holds now. A re-run of the same query
 * that keeps the place (filters.js applyFilters keepPage) needs the results
 * up to here before it draws. Pages mode: the page's first tile (a page past
 * the first answer draws placeholders and fills in). Continuous mode (grid
 * and table): the end of the rows drawn, since the list must stay as tall as
 * the scroll position needs.
 */
function libraryHeldEnd() {
  const end = pageAnchor + 1;
  if (libraryLayoutMode() !== 'continuous' || contState.last < 0) return end;
  return Math.max(end, (contState.last + 1) * Math.max(1, contState.cols));
}

/** Where the viewport sits, expressed as a tile plus a pixel offset. */
function continuousAnchorOffset() {
  const virt = document.querySelector('#resultsGrid .grid-virt');
  if (!virt || !contState.stride) return null;
  const virtTop = virt.getBoundingClientRect().top + window.scrollY;
  const y = window.scrollY - virtTop;
  if (y < 0) return null;                     // still above the grid: nothing to hold
  const row = Math.floor(y / contState.stride);
  return { index: row * contState.cols, offset: y - row * contState.stride };
}

/** Put that tile back at the same place in the viewport after a re-lay. */
function restoreContinuousAnchor(keep) {
  const virt = document.querySelector('#resultsGrid .grid-virt');
  if (!keep || !virt || !contState.stride) return;
  const virtTop = virt.getBoundingClientRect().top + window.scrollY;
  const row = Math.floor(keep.index / Math.max(1, contState.cols));
  window.scrollTo({ top: Math.max(0, virtTop + row * contState.stride + keep.offset) });
  renderContinuousWindow();
}

/* ── Re-layout triggers ───────────────────────────────────────────────────
   The grid is re-laid only when something that feeds the maths actually
   moved: its width, its distance from the top of the document (a bar above it
   appearing or disappearing), the window height, or the card size. Gating on
   that key matters — fitRowHeight() changes the grid's HEIGHT, which the
   observer would otherwise read as a reason to lay out again, forever. */

let _lastLayoutKey = '';

function libraryLayoutKey() {
  const grid = document.getElementById('resultsGrid');
  if (!grid) return '';
  const top = Math.round(grid.getBoundingClientRect().top + window.scrollY);
  return [grid.clientWidth, top, window.innerHeight, tileMinWidth(), libraryLayoutMode()].join('|');
}

let _relayoutWhenShown = false;
let _continuousKeepRows = false;

function relayoutLibrary(force) {
  // Another tab (Editor, Games, Wall) is showing: nothing can be measured,
  // so lay out when the library is back (the grid's resize observer fires).
  if (document.getElementById('mainContainer')?.style.display === 'none') {
    _relayoutWhenShown = true;
    return;
  }
  const key = libraryLayoutKey();
  if (!key) return;
  if (!force && !_relayoutWhenShown && key === _lastLayoutKey) return;
  _relayoutWhenShown = false;
  _lastLayoutKey = key;
  const mode = libraryLayoutMode();
  // A bar above the grid or the window changing size: the page keeps its
  // tiles when the same number still fits, and only takes the new sizes
  // (no redraw, so no flicker while the page starts and its bars settle).
  if (!force && mode === 'pages' && gridShowsPageTiles() && !updateGridLayout()) {
    fitRowHeight();
    _lastLayoutKey = libraryLayoutKey();
    updateScrollTopPill();
    return;
  }
  // A bar above the grid changing height moves every row; hold the tile the
  // user was looking at rather than let the list slide under them.
  const keep = mode === 'continuous' ? continuousAnchorOffset() : null;
  // Continuous: the rows that are still right stay (renderContinuous).
  _continuousKeepRows = !force && mode === 'continuous';
  try { renderResults(); } finally { _continuousKeepRows = false; }
  if (keep) restoreContinuousAnchor(keep);
  _lastLayoutKey = libraryLayoutKey();
  updateScrollTopPill();   // a mode switch decides whether the pill exists at all
}

/** The grid holds a page of tiles drawn in pages mode (not the table, an empty state or continuous rows). */
function gridShowsPageTiles() {
  const grid = document.getElementById('resultsGrid');
  if (!grid || !grid.classList.contains('grid-pages')) return false;
  if (grid.classList.contains('grid-continuous') || grid.classList.contains('grid-table') || grid.classList.contains('results-empty')) return false;
  if (typeof tableViewActive === 'function' && tableViewActive()) return false;
  return !!grid.querySelector('.media-tile');
}

// Settings calls this when the layout mode or card size changes.
window.vaultRelayoutLibrary = () => relayoutLibrary(true);

function initGridObservers() {
  const grid = document.getElementById('resultsGrid');
  if (!grid) return;
  let timer = null;
  const nudge = () => {
    clearTimeout(timer);
    timer = setTimeout(() => relayoutLibrary(false), 80);
  };
  if (typeof ResizeObserver === 'function') {
    const ro = new ResizeObserver(nudge);
    ro.observe(grid);
    // The bars above the grid: showing or hiding one moves the grid's top edge
    // (#appHeader: the "Can't reach Vault" notice grows it.)
    ['#appHeader', '.search-section', '.results-info', '#missingFilesBanner', '#focusFilterBar']
      .forEach(sel => { const el = document.querySelector(sel); if (el) ro.observe(el); });
  }
  window.addEventListener('resize', nudge);

  // Continuous mode: rows come and go as the page scrolls, one pass per frame.
  let scrollQueued = false;
  window.addEventListener('scroll', () => {
    if (scrollQueued) return;
    scrollQueued = true;
    requestAnimationFrame(() => {
      scrollQueued = false;
      updateScrollTopPill(true);
      if (libraryLayoutMode() !== 'continuous') return;
      const r = continuousRange(contState.stride, contState.totalRows);
      if (r.first === contState.first && r.last === contState.last) return;
      renderContinuousWindow();
    });
  }, { passive: true });

  // The mini player moves and resizes under the user's hand, and it shows and
  // hides without going through a render — the pill has to keep clear of
  // wherever it ends up.
  const mini = document.getElementById('miniPlayer');
  if (mini && typeof MutationObserver === 'function') {
    new MutationObserver(updateScrollTopPill)
      .observe(mini, { attributes: true, attributeFilter: ['class', 'style'] });
  }

  // One wheel notch is one page. Debounced, because a trackpad fling arrives
  // as a burst of small deltas and would otherwise flip through several.
  // The listener is on the document, not on the results region: in pages mode
  // the whole screen is the library, so a notch over the header, the search
  // row, the type bar, the chip row, the empty margin beside the grid or the
  // pager means the same thing as a notch over a tile. Everything that is NOT
  // the library says so through the guards below.
  let wheelBlockedUntil = 0;
  const onWheel = (e) => {
    if (libraryLayoutMode() !== 'pages') return;
    if (!e.deltaY) return;
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;   // sideways is not paging
    if (libraryWheelIsSpokenFor(e.target)) return;
    const now = Date.now();
    if (now < wheelBlockedUntil) return;
    wheelBlockedUntil = now + 250;
    movePage(e.deltaY > 0 ? 1 : -1);
  };
  document.addEventListener('wheel', onWheel, { passive: true });
}

/* Everything that floats over the library, or replaces it. Each one either has
   its own wheel behaviour (the player zooms an image, the settings modal
   scrolls its own body) or is a card the user is reading, and paging the grid
   out from under any of them would be the wrong answer. */
const WHEEL_BLOCKING_OVERLAYS = [
  '.filters-panel.active',           // the More sheet, and anything on its mechanics
  '.modal-overlay.active',           // the detail modal
  '.settings-overlay.active',        // Settings
  '.media-player-overlay.active',    // the player (image zoom lives on its wheel)
  '.media-info-overlay.active',
].join(', ');

/**
 * True if this wheel belongs to something other than the library page.
 *
 * Four ways that happens: the library is not the tab on screen; an overlay or
 * a filter popover is open over it; the window is short enough that the page
 * itself scrolls; or the thing under the pointer scrolls itself.
 */
function libraryWheelIsSpokenFor(target) {
  // The library tab has to be the one showing — the editor and the games have
  // their own wheel meanings.
  if (document.getElementById('mainContainer')?.classList.contains('active') !== true) return true;
  if (document.querySelector(WHEEL_BLOCKING_OVERLAYS)) return true;
  if (typeof filterPopoverIsOpen === 'function' && filterPopoverIsOpen()) return true;
  // A short window scrolls the page itself; the wheel is that scrollbar's.
  const doc = document.documentElement;
  if (doc.scrollHeight > doc.clientHeight + 1) return true;
  return ownsItsScroll(target);
}

/**
 * True if the wheel belongs to something under the pointer rather than to the
 * page: a select, a text field, a contenteditable, or any box with its own
 * scrollbar (a popover list, the settings body). Paging the library out from
 * under one of those would be the wrong answer.
 */
function ownsItsScroll(target, root) {
  const stop = root || document.body;
  for (let n = target; n && n !== stop && n !== document.documentElement; n = n.parentElement) {
    if (!(n instanceof Element)) break;
    // The pager's own slider is an input, but it is also the middle of the
    // pager: a wheel there means the same thing as a wheel next to it, and a
    // range slider does nothing with the wheel of its own accord.
    if (n.tagName === 'INPUT' && n.type === 'range') continue;
    if (isTypingTarget(n)) return true;
    const oy = getComputedStyle(n).overflowY;
    if ((oy === 'auto' || oy === 'scroll') && n.scrollHeight > n.clientHeight + 1) return true;
  }
  return false;
}

/** Typing somewhere? Then Page Down belongs to that field, not to the grid. */
function isTypingTarget(el) {
  if (!el) return false;
  const tag = el.tagName;
  // Sliders, checkboxes and buttons take no text, so paging keys still page
  if (tag === 'INPUT') return !/^(range|checkbox|radio|button|submit|reset|color|file|image)$/i.test(el.type);
  return tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
}

document.addEventListener('keydown', (e) => {
  if (libraryLayoutMode() !== 'pages') return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (isTypingTarget(e.target)) return;
  // The player, the mini player and any open modal own these keys first
  if (document.getElementById('mediaPlayerOverlay')?.classList.contains('active')) return;
  if (document.getElementById('miniPlayer')?.classList.contains('active')) return;
  if (document.querySelector('.modal-overlay.active, .settings-overlay.active')) return;
  if (typeof vaultModalOpen === 'function' && vaultModalOpen()) return;
  if (document.getElementById('mainContainer')?.classList.contains('active') !== true) return;
  // Wall, Editor and Games hide the grid: it must not page underneath them
  if (document.getElementById('mainContainer')?.style.display === 'none') return;

  if (e.key === 'PageDown') { movePage(1); }
  else if (e.key === 'PageUp') { movePage(-1); }
  else if (e.key === 'Home') { setPageAnchor(0); }
  else if (e.key === 'End') { setPageAnchor(lastPageAnchor()); }
  else return;
  e.preventDefault();
});

// player-lib scripts are loaded after the document is parsed, so waiting on
// DOMContentLoaded here would wait for an event that already fired.
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initGridObservers);
} else {
  initGridObservers();
}

/** The duration badge: none for pictures (a still image has no length worth
    showing; "0:00" read as a broken video) or anything under a second. */
function tileDurationText(media) {
  if (!media || media.media_type === 'image') return '';
  const s = Number(media.duration_seconds) || 0;
  return s >= 1 ? formatDuration(s) : '';
}

/* ── Compact tile (grid view) ──────────────────────────────────────────────
   The filename carries no tooltip. The hover popover already shows the
   full name (in both looks), so a tooltip only repeated it on top. It also
   kept the name out of reach of privacy mode's blur. The table view, which
   has no popover, keeps its own name tooltip (table-view.js). */

function renderTile(media) {
  const isFlagged = !!media.user_flagged_delete;
  const isTrashed = !!media.user_trashed;
  const hasNotes = media.user_notes && media.user_notes !== '[]' && media.user_notes !== '';
  const isUnscanned = media.processing_error === 'unscanned';
  const hasError = !!media.processing_error && !isUnscanned;
  const rating = media.user_rating || 0;
  const duration = tileDurationText(media);
  // Classic's emoji, Modern's line icon (player-lib/icons.js)
  const icon = vaultTypeIcon(media.media_type);
  // A file we already know has no picture (its source is gone, or the render
  // failed) renders as the type icon straight away. Otherwise every re-render
  // would ask the server again for something it has already said is not there.
  // Thumbnails switched off in Settings: the type icon, nothing asked for.
  const canThumb = canShowThumb(media);
  const isMix = media.media_type === 'mix';
  const isSelected = typeof selectedIds !== 'undefined' && selectedIds.has(media.id);

  // Can this file play at all? The chips ask the same question (filters.js);
  // here the answer only ever adds the ⚠ that playback_failed used to add on
  // its own, now also for files whose codecs this browser has no decoder for
  // and no remux path to.
  const playState = typeof mediaPlaybackState === 'function'
    ? mediaPlaybackState(media)
    : { state: media.playback_failed ? 'no' : 'unknown', reason: 'Failed to play' };
  const cannotPlay = playState.state === 'no';
  const cannotPlayWhy = playState.reason || 'Failed to play';

  // Small indicator row: only what matters at a glance
  const views = media.view_count || 0;
  const doneCount = media.done_count || 0;
  const hotCount = media.hot_count || 0;
  // Each badge: Classic's emoji, Modern's line icon (player-lib/icons.js).
  const ic = vaultIconSwap;
  const indicators = [
    views > 0 ? `<span class="tile-ind ind-views" title="Viewed ${views}×">${ic('👁', 'eye')}${views > 1 ? views : ''}</span>` : '',
    media.user_starred ? `<span class="tile-ind ind-star" title="Favorite">${ic('❤', 'heart')}</span>` : '',
    rating > 0 ? `<span class="tile-ind ind-rating" title="Rated ${rating}/5">${rating}</span>` : '',
    isFlagged ? `<span class="tile-ind ind-flag" title="Flagged">${ic('🚩', 'flag')}</span>` : '',
    media.dupe_group ? '<span class="tile-ind ind-dupe" title="Confirmed duplicate, notes shared">⧉</span>' : '',
    isTrashed ? `<span class="tile-ind ind-trashed" title="In trash">${ic('🗑', 'trash')}</span>` : '',
    cannotPlay ? `<span class="tile-ind ind-error" title="${escapeHtml(cannotPlayWhy)}">${ic('⚠', 'alert')}</span>` : '',
    hasNotes ? `<span class="tile-ind ind-notes" title="Has notes">${ic('📝', 'note')}</span>` : '',
    hasError ? `<span class="tile-ind ind-error" title="${escapeHtml(errorTooltip(media.processing_error))}">${ic('⚠', 'alert')}</span>` : '',
    isUnscanned ? `<span class="tile-ind ind-unscanned" title="Not scanned yet, AI analysis pending">${ic('⏳', 'clock')}</span>` : '',
    (typeof mediaSongIds === 'function' && mediaSongIds(media.id).length > 0)
      ? `<span class="tile-ind ind-music" title="${mediaSongIds(media.id).length === 1 ? '1 song' : `${mediaSongIds(media.id).length} songs`} identified">${ic('🎵', 'audio')}</span>` : '',
  ].filter(Boolean).join('');

  // Hot 🔥 / Done 💦 markers live at the thumb's bottom-LEFT (opposite the
  // duration, which sits bottom-right) to save room on the indicator bar.
  const hotDone = [
    hotCount > 0 ? `<span class="hd-hot" title="Intense moments marked ${hotCount}×">${ic('🔥', 'flame')}${hotCount > 1 ? hotCount : ''}</span>` : '',
    doneCount > 0 ? `<span class="hd-done" title="Finishers: sessions ended here ${doneCount}×">${ic('💦', 'drop')}${doneCount > 1 ? doneCount : ''}</span>` : '',
  ].filter(Boolean).join('');

  // thumbImgAttrs() decides between a plain src and the vault's blob cache;
  // the onerror is the last resort, after thumbs.js has run out of retries.
  const thumb = canThumb
    ? `<img class="tile-img" loading="lazy" ${thumbImgAttrs(media)} alt=""
         onerror="this.parentElement.classList.add('thumb-fallback'); this.remove();">`
    : '';

  // Custom mixes are virtual files — nothing on disk to trash
  const dMode = typeof getDeleteMode === 'function' ? getDeleteMode() : 'soft';
  const delTitle = dMode === 'hard' ? 'Delete permanently (no undo)'
    : dMode === 'recycle'
      ? `Delete to ${typeof vaultPlatformWords === 'function' ? vaultPlatformWords().recycleBinChoice : 'Recycle Bin'}`
      : 'Move to trash';
  const trashBtn = isMix ? '' : (isTrashed
    ? `<button class="tile-btn" onclick="restoreSingle(${media.id})" title="Restore from trash" aria-label="Restore from trash">${ic('♻', 'rescan')}</button>`
    : `<button class="tile-btn ${dMode !== 'soft' ? 'tile-btn-danger' : ''}" onclick="trashSingle(${media.id})" title="${delTitle}" aria-label="${delTitle}">${ic('🗑', 'trash')}</button>`);

  // Resume progress sliver (video/audio with a stored position)
  const resumePct = (['video', 'audio'].includes(media.media_type) &&
    media.last_position > 0 && media.duration_seconds > 0)
    ? Math.min(100, (media.last_position / media.duration_seconds) * 100)
    : 0;

  // Audio-similarity mode: show each tile's % match to the anchor file
  let simChip = '';
  if (typeof audioSimScores !== 'undefined' && audioSimScores) {
    if (media.id === audioSimAnchorId) {
      simChip = '<span class="tile-badge sim-badge sim-anchor" title="Similarity anchor. Other files are ranked against this one">≈ anchor</span>';
    } else if (audioSimScores.has(media.id)) {
      simChip = `<span class="tile-badge sim-badge" title="Audio similarity: rarity-weighted share of songs in common with the anchor">≈${Math.round(audioSimScores.get(media.id) * 100)}%</span>`;
    }
  }

  return `
    <div class="media-tile ${media.missing_since ? 'tile-missing' : ''} ${isFlagged ? 'tile-flagged' : ''} ${isTrashed ? 'tile-trashed' : ''} ${isSelected ? 'tile-selected' : ''} ${cannotPlay ? 'tile-failed' : ''} ${media.id === lastOpenedMediaId ? 'tile-last-opened' : ''}${typeof nowPlayingTileClass === 'function' ? nowPlayingTileClass(media.id) : ''} ${(typeof isCardBusy === 'function' && isCardBusy(media.id)) ? 'tile-busy' : ''}${typeof dockTileClass === 'function' ? dockTileClass(media.id) : ''}${typeof skipTileClass === 'function' ? skipTileClass(media.id) : ''}" data-id="${media.id}"${typeof reorderTileAttr === 'function' ? reorderTileAttr() : ''}>
      <div class="tile-thumb ${canThumb ? '' : 'thumb-fallback'}" onclick="tileThumbClick(${media.id})" ondblclick="tileThumbDblClick(${media.id}, event)">
        ${thumb}
        <span class="tile-type-icon">${icon}</span>
        ${watchTagHtml(media)}
        ${typeof skipTileTag === 'function' ? skipTileTag(media.id) : ''}
        ${typeof upNextTileTag === 'function' ? upNextTileTag(media.id) : ''}
        ${duration ? `<span class="tile-duration">${duration}</span>` : ''}
        ${hotDone ? `<span class="tile-hotdone">${hotDone}</span>` : ''}
        ${typeof studiosTileTagHtml === 'function' ? studiosTileTagHtml(media) : ''}
        ${typeof facesTileExtrasHtml === 'function' ? facesTileExtrasHtml(media) : ''}
        ${typeof streamTagTileHtml === 'function' ? streamTagTileHtml(media) : ''}
        ${resumePct > 2 ? `<div class="tile-resume" style="width:${resumePct.toFixed(1)}%" title="Resume at ${formatDuration(media.last_position)}"></div>` : ''}
        <input type="checkbox" class="tile-select" ${isSelected ? 'checked' : ''}
          onclick="onTileSelect(event, ${media.id})" title="Select (shift-click for range)">
        <div class="tile-actions" onclick="event.stopPropagation()">
          <button class="tile-btn ${media.user_starred ? 'active-star' : ''}" onclick="toggleStar(mediaPathById(${media.id}))" title="${media.user_starred ? 'Remove from favorites' : 'Favorite'}" aria-label="${media.user_starred ? 'Remove from favorites' : 'Favorite'}">${ic(media.user_starred ? '❤' : '🤍', 'heart')}</button>
          <button class="tile-btn ${isFlagged ? 'active-flag' : ''}" onclick="toggleFlagDelete(mediaPathById(${media.id}))" title="${isFlagged ? 'Unflag' : 'Flag'}" aria-label="${isFlagged ? 'Unflag' : 'Flag'}">${ic('🚩', 'flag')}</button>
          ${typeof skipTileButton === 'function' ? skipTileButton(media.id) : ''}
          ${trashBtn}
          <button class="tile-btn" onclick="showDetailsById(${media.id})" title="Details" aria-label="Details">${ic('ⓘ', 'info')}</button>
        </div>
      </div>
      <div class="tile-name">${escapeHtml(media.filename)}</div>
      <div class="tile-meta">
        <span class="tile-badge type-${media.media_type}">${media.media_type}</span>
        ${simChip}
        ${media.language_code && media.language_code !== 'none' ? `<span class="tile-badge lang" title="${escapeHtml(media.language_name || '')}">${escapeHtml(media.language_code.toUpperCase())}</span>` : ''}
        <span class="tile-indicators">${indicators}</span>
      </div>
      ${typeof flowTileHtml === 'function' ? flowTileHtml(media) : ''}
    </div>
  `;
}

/* Folder watchers (player-lib/watchers-ui.js): a file gone from disk is
   dimmed and tagged Missing (everything about it is kept, and it comes back
   when the file does); a file a watched folder added carries New until its
   tile has been on screen. data-watch-new lets watchers-ui.js find it. */
function watchTagHtml(media) {
  if (media.missing_since) {
    // A New file that went missing still counts as seen once it was on screen.
    const seen = media.watch_new ? ` data-watch-new="${media.id}"` : '';
    return `<span class="tile-watch-tag tile-tag-missing"${seen} title="Not on disk right now. Everything about this file is kept.">Missing</span>`;
  }
  if (media.watch_new) {
    return `<span class="tile-watch-tag tile-tag-new" data-watch-new="${media.id}" title="Added by a watched folder">New</span>`;
  }
  return '';
}

/** Look up helpers used by inline tile handlers */
function mediaPathById(id) {
  const m = getMediaById(id);
  return m ? m.filepath : '';
}

function playMediaById(id) {
  const m = getMediaById(id);
  if (!m) return;
  hideTilePopover();
  // Mixes play in the main player too (renderMixPlayer); the sidebar's
  // "🎛 Open in Editor" button covers tweaking
  playMedia({ id: m.id, filepath: m.filepath, filename: m.filename, media_type: m.media_type });
}

/* A click on a tile's picture plays it, except in the Modern look with the
   preview pane docked: there a click picks the tile for the pane and a double
   click plays it (player-lib/dock.js). */
function tileThumbClick(id) {
  // Stage open: a click previews, it never puts the file on Stage (stage-preview.js).
  if (typeof stagePreviewClick === 'function' && stagePreviewClick(id)) return;
  if (typeof dockSelectFromClick === 'function' && dockSelectFromClick(id)) return;
  playMediaById(id);
}

function tileThumbDblClick(id, ev) {
  // A double click on the tick box or a tile button (heart, flag, trash,
  // details) is two presses of that control, not "play this file".
  const t = ev && ev.target;
  if (t && t.closest && t.closest('input, button, label, a, .tile-actions, .tile-select, .tv-actions')) return;
  if (typeof stagePreviewDblClick === 'function' && stagePreviewDblClick(id, ev)) return;
  if (typeof dockIsShown === 'function' && dockIsShown()) playMediaById(id);
}

function showDetailsById(id) {
  const m = getMediaById(id);
  if (!m) return;
  hideTilePopover();
  showDetails(m);
}

/* ── Hover popover (grid view) ─────────────────────────────────────────── */

let _popoverTimer = null;
let _popoverForId = null;

function ensureTilePopover() {
  let el = document.getElementById('tilePopover');
  if (!el) {
    el = document.createElement('div');
    el.id = 'tilePopover';
    el.className = 'tile-popover';
    document.body.appendChild(el);
    // Keep the popover open while the pointer is over it
    el.addEventListener('mouseleave', hideTilePopover);
  }
  return el;
}

function buildPopoverHtml(media) {
  const themes = safeParseJSON(media.themes, []);
  const tags = safeParseJSON(media.tags, []);
  const allTags = [...themes, ...tags].slice(0, 12);
  const duration = tileDurationText(media);
  const fileSize = media.filesize_bytes ? formatFileSize(media.filesize_bytes) : '';
  const rating = media.user_rating || 0;

  const flags = [
    media.user_starred ? '❤ Favorite' : '',
    rating > 0 ? `${'★'.repeat(rating)}${'☆'.repeat(5 - rating)}` : '',
    media.user_flagged_delete ? '🚩 Flagged' : '',
    media.dupe_group ? '⧉ Duplicate (notes shared)' : '',
    media.user_trashed ? '🗑 In trash' : '',
    media.playback_failed ? '⚠ Failed to play' : '',
  ].filter(Boolean)
    // Classic's emoji, Modern's line icon; the rating stars are content.
    .map(f => (/^[★☆]/.test(f) ? f : vaultEmojiLabel(escapeHtml(f))));

  const escapedPath = escapeHtml(media.filepath).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const songCount = typeof mediaSongIds === 'function' ? mediaSongIds(media.id).length : 0;

  return `
    <div class="pop-title">${escapeHtml(media.filename)}</div>
    ${media.description ? `<div class="pop-desc">${escapeHtml(media.description)}</div>` : ''}
    ${allTags.length ? `<div class="pop-tags">${allTags.map(t => `<span class="tag">${escapeHtml(t)}</span>`).join('')}</div>` : ''}
    <div class="pop-meta">${[duration, fileSize, escapeHtml(media.quality_flag), escapeHtml(media.content_type), `${vaultIconSwap('👁 ', 'eye')}${media.view_count || 0} views`].filter(Boolean).join(' • ')}</div>
    <div class="pop-path" title="${escapeHtml(media.filepath)}">
      <span class="pop-path-text">${vaultIconSwap('📁 ', 'folder')}${escapeHtml(media.filepath)}</span>
      <button class="pop-path-copy" onclick="copyPath('${escapedPath}')" title="Copy full path">⧉</button>
    </div>
    ${flags.length ? `<div class="pop-flags">${flags.join(' &nbsp; ')}</div>` : ''}
    ${songCount > 0 && typeof startAudioSimilarity === 'function' ? `
      <div class="pop-actions">
        <button class="pop-action-btn" onclick="startAudioSimilarity(${media.id})"
          title="Rank the library by shared songs with this file">≈ Similar audio (${songCount} song${songCount === 1 ? '' : 's'})</button>
      </div>` : ''}
  `;
}

function showTilePopover(tileEl, media) {
  const pop = ensureTilePopover();
  pop.innerHTML = buildPopoverHtml(media);
  pop.classList.add('visible');
  _popoverForId = media.id;

  // Position beside the tile, clamped to the viewport
  const rect = tileEl.getBoundingClientRect();
  pop.style.left = '0px';
  pop.style.top = '0px';
  const popW = Math.min(340, window.innerWidth - 24);
  pop.style.width = popW + 'px';

  let left = rect.right + 8;
  if (left + popW > window.innerWidth - 12) {
    left = rect.left - popW - 8;           // flip to the left side
  }
  if (left < 12) left = 12;                 // clamp

  const popH = pop.offsetHeight;
  let top = rect.top;
  if (top + popH > window.innerHeight - 12) {
    top = window.innerHeight - popH - 12;
  }
  if (top < 12) top = 12;

  pop.style.left = `${left}px`;
  pop.style.top = `${top}px`;
}

/**
 * May a hover open the popover? Not while files are ticked, not while Shift or
 * Ctrl/Cmd is held, and not over the tick box itself: each means the pointer
 * is about to select, and the popover would sit on the next tile's tick box.
 */
function shouldShowTilePopover({ selectedCount = 0, shiftKey = false, ctrlKey = false, metaKey = false, overCheckbox = false } = {}) {
  return !(selectedCount > 0 || shiftKey || ctrlKey || metaKey || overCheckbox);
}

function hideTilePopover() {
  clearTimeout(_popoverTimer);
  _popoverTimer = null;
  _popoverForId = null;
  const pop = document.getElementById('tilePopover');
  if (pop) pop.classList.remove('visible');
}

/* ── Hover-scrub: cycle preview frames on video tiles (YouTube-style) ──── */

const SCRUB_FRAMES = 5;
const SCRUB_INTERVAL_MS = 450;

let _scrub = { id: null, timer: null, idx: 0, img: null };

function startScrub(tile, media) {
  if (media.media_type !== 'video' || !media.duration_seconds || media.duration_seconds < 3) return;
  // Hover preview frames switched off in Settings: nothing to cycle through.
  if (typeof thumbHoverOn === 'function' && !thumbHoverOn()) return;
  const img = tile.querySelector('.tile-img');
  if (!img) return; // no thumbnail rendered (fallback icon)

  stopScrub();
  _scrub = { id: media.id, timer: null, idx: 0, img };

  const run = _scrub;
  _scrub.timer = setInterval(() => {
    if (!img.isConnected) { stopScrub(); return; }
    const idx = run.idx;
    run.idx = (run.idx + 1) % SCRUB_FRAMES;
    // Vault mode: the frames come from a small memory cache (thumbs.js), so
    // a frame is fetched once, not on every step and every hover.
    if (typeof thumbsEncrypted === 'function' && thumbsEncrypted() && typeof scrubFrameSrc === 'function') {
      scrubFrameSrc(media.id, idx).then((u) => {
        if (_scrub !== run || !img.isConnected) return;
        img.src = u || staticThumbSrc(media.id);
      });
      return;
    }
    // onerror: fall back to the static thumb (e.g. scrub frame unavailable)
    img.onerror = () => { img.onerror = null; img.src = staticThumbSrc(media.id); };
    img.src = scrubUrl(media.id, idx);
  }, SCRUB_INTERVAL_MS);
}

function stopScrub() {
  if (_scrub.timer) clearInterval(_scrub.timer);
  if (_scrub.img && _scrub.img.isConnected && _scrub.id != null) {
    _scrub.img.onerror = null;
    _scrub.img.src = staticThumbSrc(_scrub.id); // restore the static thumb
  }
  _scrub = { id: null, timer: null, idx: 0, img: null };
}

/**
 * Reusable hover-scrub for any tile grid whose tiles carry a data-id and a
 * .tile-img (games picker, PMV picker, …). Same YouTube-style frame cycling
 * as the main library grid. Bound once per container element — safe to call
 * again after the container is re-created by an innerHTML swap.
 */
function attachHoverScrub(container) {
  if (!container || container._scrubBound) return;
  container._scrubBound = true;

  container.addEventListener('mouseover', (e) => {
    const tile = e.target.closest('[data-id]');
    if (!tile || !container.contains(tile)) return;
    const id = Number(tile.dataset.id);
    if (!id || id === _scrub.id) return;
    const media = getMediaById(id);
    if (media) startScrub(tile, media);
  });

  container.addEventListener('mouseout', (e) => {
    const tile = e.target.closest('[data-id]');
    if (!tile) return;
    const to = e.relatedTarget;
    if (to && tile.contains(to)) return;   // moving within the same tile
    stopScrub();
  });
}

// Delegated hover handling on the results grid
(function initTilePopover() {
  const grid = document.getElementById('resultsGrid');
  if (!grid) return;

  grid.addEventListener('mouseover', (e) => {
    const tile = e.target.closest('.media-tile');
    if (!tile) return;
    const id = Number(tile.dataset.id);

    // Hover-scrub for videos (independent of the popover delay)
    if (id !== _scrub.id) {
      const media = getMediaById(id);
      if (media) startScrub(tile, media);
    }

    if (id === _popoverForId) return;
    // A table row already shows its details in its columns (table-view.js).
    if (tile.classList.contains('tv-row')) return;

    clearTimeout(_popoverTimer);
    _popoverTimer = null;
    // Selecting (files ticked, a modifier held, the pointer on the tick box):
    // no popover, so a run of tick boxes can be clicked left to right.
    if (!shouldShowTilePopover({
      selectedCount: typeof selectedIds !== 'undefined' ? selectedIds.size : 0,
      shiftKey: e.shiftKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey,
      overCheckbox: !!e.target.closest('.tile-select'),
    })) return;
    _popoverTimer = setTimeout(() => {
      const media = getMediaById(id);
      if (media && tile.isConnected) showTilePopover(tile, media);
    }, 150);
  });

  grid.addEventListener('mouseout', (e) => {
    const tile = e.target.closest('.media-tile');
    if (!tile) return;
    // Ignore moves within the same tile or into the popover itself
    const to = e.relatedTarget;
    if (to && (tile.contains(to) || to.closest?.('#tilePopover'))) return;
    stopScrub();
    clearTimeout(_popoverTimer);
    _popoverTimer = null;
    // Small grace period so the pointer can travel into the popover
    setTimeout(() => {
      const pop = document.getElementById('tilePopover');
      if (pop && !pop.matches(':hover') && !document.querySelector('.media-tile:hover')) {
        hideTilePopover();
      }
    }, 80);
  });

  // Hide on scroll — stale positioning looks broken
  window.addEventListener('scroll', () => { hideTilePopover(); stopScrub(); }, { passive: true });
})();

/* ── Detail-rich card (list view) ──────────────────────────────────────── */

function renderCard(media) {
  const themes = safeParseJSON(media.themes, []);
  const tags = safeParseJSON(media.tags, []);
  const allTags = [...themes, ...tags].slice(0, 6);

  const duration = media.duration_seconds
    ? formatDuration(media.duration_seconds)
    : '';

  const fileSize = media.filesize_bytes
    ? formatFileSize(media.filesize_bytes)
    : '';

  const cardUnscanned = media.processing_error === 'unscanned';
  const hasError = media.processing_error && !cardUnscanned;
  const hasNotes = media.user_notes && media.user_notes !== '[]' && media.user_notes !== '';
  const escapedPath = escapeHtml(media.filepath).replace(/\\/g, '\\\\').replace(/'/g, "\\'");

  const isFlagged = media.user_flagged_delete ? true : false;

  return `
    <div class="media-card ${isFlagged ? 'card-flagged' : ''}">
      <div class="card-header">
        <div class="card-title">${escapeHtml(media.filename)}</div>
        <div class="card-path">
          <span>${escapeHtml(truncatePath(media.filepath))}</span>
          <button onclick="copyPath('${escapedPath}')">Copy Path</button>
        </div>
      </div>
      <div class="card-body">
        <div class="card-meta">
          <span class="meta-badge type-${media.media_type}">${media.media_type}</span>
          ${media.language_code && media.language_code !== 'none' ? `<span class="meta-badge language" title="${escapeHtml(media.language_name || '')}">${escapeHtml(media.language_code.toUpperCase())}</span>` : ''}
          ${media.content_type ? `<span class="meta-badge">${escapeHtml(media.content_type)}</span>` : ''}
          ${hasError ? `<span class="meta-badge error" title="${escapeHtml(errorTooltip(media.processing_error))}" data-error="${escapeHtml(media.processing_error)}">${vaultEmojiLabel('⚠ Error')}</span>` : ''}
          ${cardUnscanned ? `<span class="meta-badge unscanned-badge" title="AI analysis pending">${vaultEmojiLabel('⏳ Not scanned')}</span>` : ''}
          ${hasNotes ? `<span class="meta-badge has-notes">${vaultEmojiLabel('📝 Notes')}</span>` : ''}
          ${isFlagged ? `<span class="meta-badge flagged-badge">${vaultEmojiLabel('🚩 Flagged')}</span>` : ''}
          ${typeof renderDuplicateBadge === 'function' ? renderDuplicateBadge(media) : ''}
          ${typeof renderCardStarRating === 'function' ? renderCardStarRating(media) : ''}
        </div>
        ${media.description ? `<div class="card-description">${escapeHtml(media.description)}</div>` : ''}
        <div class="card-tags">
          ${allTags.map(t => `<span class="tag">${escapeHtml(t)}</span>`).join('')}
        </div>
      </div>
      <div class="card-footer">
        <span>${[duration, fileSize, escapeHtml(media.quality_flag)].filter(Boolean).join(' • ')}</span>
        <div style="display: flex; gap: 0.5rem; align-items: center;">
          <button class="expand-btn" onclick="showDetailsById(${media.id})">Details</button>
          <button class="play-btn" onclick="playMediaById(${media.id})">▶ Play</button>
        </div>
      </div>
      <div class="card-quick-actions">
        <button class="card-star-btn ${media.user_starred ? 'starred' : ''}" onclick="event.stopPropagation(); toggleStar('${escapedPath}');" title="${media.user_starred ? 'Remove from favorites' : 'Favorite'}">${media.user_starred ? '❤' : '🤍'}</button>
        <div class="card-rating-inline">${renderCardInlineRating(media, escapedPath)}</div>
        <button class="card-flag-btn ${isFlagged ? 'flagged' : ''}" onclick="event.stopPropagation(); toggleFlagDelete('${escapedPath}');" title="${isFlagged ? 'Unflag' : 'Flag'}">🚩</button>
      </div>
    </div>
  `;
}

/**
 * Render inline clickable rating stars for a card.
 */
function renderCardInlineRating(media, escapedPath) {
  const rating = media.user_rating || 0;
  let html = '';
  for (let i = 1; i <= 5; i++) {
    const filled = i <= rating;
    html += `<button class="card-rating-star ${filled ? 'filled' : ''}" onclick="event.stopPropagation(); quickRate('${escapedPath}', ${i === rating ? 0 : i}, this)" title="${i === rating ? 'Clear' : i + '/5'}">${filled ? '★' : '☆'}</button>`;
  }
  return html;
}

/**
 * Quick-rate from card — updates DB and re-renders just the star row.
 */
function quickRate(filepath, rating, btnEl) {
  if (typeof setRating !== 'function') return;
  setRating(filepath, rating);
  // Re-render the rating stars in this card
  const container = btnEl.closest('.card-rating-inline');
  if (container) {
    const media = Library.rowByPath(filepath);
    if (media) {
      const escapedPath = escapeHtml(filepath).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
      container.innerHTML = renderCardInlineRating(media, escapedPath);
    }
  }
}

/* ── Pagination ───────────────────────────────────────────────────────────
   Prev, where you are, a slider for long jumps, Next. The numbered buttons and
   the "..." jump box are gone: with the page size following the window, a page
   number is a moving target, and the slider covers the one thing the numbers
   were really for, which is getting a long way in one gesture.

   The bar renders even on a single page so its height never changes under the
   grid — the row maths reserves that height, and a bar that came and went
   would re-lay the grid every time a filter narrowed the list to one page.
   On a single page it is only made invisible (.pager-single): Prev and Next
   that can never be pressed are noise. */

let _pagerPages = -1;   // page count the bar was last built for

function renderPagination() {
  const pager = document.getElementById('pagination');
  if (!pager) return;

  // Continuous mode has no pages to step through, and the header already says
  // how many files matched, so the bar goes away entirely.
  if (libraryLayoutMode() === 'continuous') {
    if (pager.firstChild) { pager.innerHTML = ''; _pagerPages = -1; }
    return;
  }

  const count = pageCount();
  // Rebuilding the bar on every page flip made the row blink and dropped the
  // focus and the slider's drag with it. The markup only depends on the page
  // COUNT, so build it when that changes and otherwise just move the label
  // and the slider.
  if (_pagerPages !== count || !pager.querySelector('#pagerRange')) {
    buildPager(count);
    _pagerPages = count;
  }
  updatePagerState();
}

function buildPager(count) {
  const pager = document.getElementById('pagination');
  pager.innerHTML = `
    <button class="pager-btn" id="pagerPrev" title="Previous page (Page Up)">${vaultIconSwap('←', 'chev-left')}<span>Prev</span></button>
    <span class="pager-pos" id="pagerPos" aria-live="polite"></span>
    <input type="range" class="pager-range" id="pagerRange" min="1" max="${count}" step="1"
      value="1" aria-label="Jump to a page" title="Drag to jump">
    <button class="pager-btn" id="pagerNext" title="Next page (Page Down)"><span>Next</span>${vaultIconSwap('→', 'chev-right')}</button>`;

  pager.querySelector('#pagerPrev').addEventListener('click', () => movePage(-1));
  pager.querySelector('#pagerNext').addEventListener('click', () => movePage(1));

  const range = pager.querySelector('#pagerRange');
  // While dragging, only the label moves: re-rendering the grid mid-drag would
  // replace the slider under the pointer and drop the drag.
  range.addEventListener('input', () => {
    setPagerLabel(Number(range.value), pageCount());
  });
  range.addEventListener('change', () => {
    setPageAnchor((Number(range.value) - 1) * Math.max(1, pageSize));
  });
}

/* While the count is still coming the label never shows the previous
   search's total: "Page 1" alone, then "Page 1 of …" once the wait passes
   400 ms (Library.counting), then the exact total. */
function setPagerLabel(page, count) {
  const pos = document.getElementById('pagerPos');
  if (!pos) return;
  pos.textContent = Library.known()
    ? `Page ${page.toLocaleString()} of ${count.toLocaleString()}`
    : Library.counting ? `Page ${page.toLocaleString()} of …` : `Page ${page.toLocaleString()}`;
}

/** Everything about the bar that changes when the page does. */
function updatePagerState() {
  const known = Library.known();
  const count = pageCount();
  const page = known ? pageNumber() : Math.floor(pageAnchor / Math.max(1, pageSize)) + 1;
  setPagerLabel(page, count);
  const range = document.getElementById('pagerRange');
  if (range) {
    if (String(range.value) !== String(page)) range.value = String(page);
    range.disabled = !known || count <= 1;
  }
  const prev = document.getElementById('pagerPrev');
  const next = document.getElementById('pagerNext');
  if (prev) prev.disabled = page <= 1;
  // Before the count is in, Next stays on (the first answer was not all).
  if (next) next.disabled = known ? page >= count : false;
  document.getElementById('pagination')?.classList.toggle('pager-single', known && count <= 1);
}

/** Kept for callers that still think in page numbers. */
function goToPage(page) {
  setPageAnchor((Math.max(1, page) - 1) * Math.max(1, pageSize));
}
