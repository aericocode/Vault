/* =========================================================================
   FACES TAB - everyone in the library (FACES_PEOPLE_SPEC section 4).

   Lives inside #mainContainer like the Collections tab:
     home    #facesView holds the people grid (search, sort, chips, the
             checking strip, "Same person?" strip, tiles); the library grid
             is emptied (filters.js applyFilters -> facesHomeShowing).
     person  #facesView holds the breadcrumb and the profile column; the
             library grid beside it shows the person's files (filters.js
             currentQuerySpec -> facesPersonQuery: onlyIds + rankedIds in the
             person's order). css/faces-tab.css lays both out in one grid.

   A People | Studios switch (FT.mode, remembered) sits at the start of the
   top row; in Studios mode studios.js draws #facesView instead (studiosRender),
   with or without face search.

   Hooks into other files:
     tabs.js        facesTabEnter() / facesTabLeave()
     filters.js     facesHomeShowing(), facesPersonQuery()
     cards.js       facesTileExtrasHtml(media)   "▶ from 0:04", "✕ Not this person";
                                                 in the library, the face results' tags (faces.js)
                    facesFileTileMin()           the person page's file tile width (its Size slider)
     viewtracker.js facesStartAt(el)             play from the first appearance
     faces.js       facesTabStatusChanged()      status polls repaint the strip
   Server: /api/faces/people*, /api/faces/review (server/faces-routes.js).
   ========================================================================= */

const FT_SORTS = [
  { value: 'files', label: 'Most files' },
  { value: 'screen', label: 'Most time on screen' },
  { value: 'recent', label: 'Recently added' },
  { value: 'name', label: 'Name A to Z' },
];
const FT_FILTERS = [
  { value: 'all', label: 'Everyone' },
  { value: 'named', label: 'Named' },
  { value: 'unnamed', label: 'Not named yet' },
  { value: 'favorites', label: '★ Favorites' },
  { value: 'single', label: 'In only one file' },
  { value: 'hidden', label: 'Hidden' },
];
const FT_PAGE = 200;
const FT_FLIP_MS = 700;

const FT = {
  filter: 'all', sort: 'files', q: '',
  people: [], total: 0, counts: null, limit: FT_PAGE, loaded: false, seq: 0,
  review: { total: 0, pairs: [] },
  reviewSkip: new Set(),     // "a-b" pairs left out this session (one side was just named)
  reviewDirty: false,        // a repaint waited for a name field in the strip to close
  sel: new Map(),            // id -> person (kept while the list changes under it)
  anchor: null,              // last checkbox clicked, for shift ranges
  personId: null, person: null, kind: 'all',
  detailsOpen: false,        // the folded Details section was opened on this page (short windows)
  fileIds: null, fileInfo: {}, filesSeq: 0, filesReady: null,
  faces: new Map(),          // personId -> [{ groupId, mediaId, cropUrl }]
  naming: null,              // the open name editor
  pin: null,                 // a person kept in the grid after a merge or name (ftRevealTile)
  lastCounts: null,
  lastSugg: null,            // people.suggestions from the last status (a fingerprint of the pairs)
  pollTimer: null,
  mode: 'people',            // the People | Studios switch (studios.js draws Studios)
};
try { if (localStorage.getItem('vaultFacesMode') === 'studios') FT.mode = 'studios'; } catch {}

/* ── Small helpers ─────────────────────────────────────────────────────── */

const ftEsc = (s) => escapeHtml(String(s ?? ''));
const ftOnTab = () => typeof currentTab !== 'undefined' && currentTab === 'faces';
// People only (faces.js facesPeopleOnly): people in files without a face, face search off or not set up.
const ftOn = () => (typeof facesPeopleOn === 'function' ? facesPeopleOn() : facesReady());
const ftLite = () => typeof facesPeopleOnly === 'function' && facesPeopleOnly();
const ftView = () => document.getElementById('facesView');
const ftPlural = (n, one, many) => `${Number(n).toLocaleString()} ${n === 1 ? one : many}`;

function ftTime(s) {
  return s ? formatDuration(s) : '0:00';
}

/** The short form for cards and the profile: "50 s", "3 min", "1 h 5 min". '' when unknown. */
function ftScreenShort(s) {
  if (!s || s < 1) return '';
  if (s < 60) return `${Math.max(5, Math.round(s / 5) * 5)} s`;
  const min = Math.round(s / 60);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60), m = min % 60;
  return `${h} h${m ? ` ${m} min` : ''}`;
}

/** A person card's one line: "5 files · 50 s" (the time only for videos, and only when known). */
function ftCardLine(p) {
  const t = p.videos ? ftScreenShort(p.screenS) : '';
  return `${ftPlural(p.files, 'file', 'files')}${t ? ` · ${t}` : ''}`;
}

function ftName(p) { return p && p.name ? p.name : ''; }

/** Names are private (Settings > Privacy): toasts and labels say less. */
const ftPrivate = () => document.body.classList.contains('pm-names');

/** The toast after two or more people became one. */
function ftTogether(p) {
  if (ftPrivate()) return 'Put together.';
  return p && p.name ? `Put together under ${p.name}.` : 'Put together as one person.';
}

/** Same call shape as facesApi; 409 bodies ride along on err.data. */
async function ftApi(url, opts) {
  try {
    const r = await facesApi(url, opts);
    // A change to people may start a sorting run: follow it to its new "Same person?" pairs.
    if (opts && opts.method === 'POST' && /\/api\/faces\/(people|review|groups)/.test(url)) ftWatchSorting();
    return r;
  }
  catch (err) {
    // People routes answer 404 for a person merged away or emptied meanwhile.
    if (err.status === 404 && /\/api\/faces\/(people|review)/.test(url)) err.message = 'That person is no longer in Faces. Refresh to see the latest.';
    throw err;
  }
}

function ftCropImg(url, cls = '') {
  return url ? `<img class="face-crop ${cls}" src="${ftEsc(url)}" alt="" loading="lazy" draggable="false">`
    : facesBlankHtml(cls);
}

/* ── Tab hooks ─────────────────────────────────────────────────────────── */

function facesHomeShowing() {
  if (!ftOnTab()) return false;
  if (FT.mode === 'studios') return typeof studiosOpenId !== 'function' || studiosOpenId() == null;
  return FT.personId == null;
}

/** onlyIds + rankedIds for an open person, or null. */
function facesPersonQuery() {
  if (!ftOnTab() || FT.mode !== 'people' || FT.personId == null) return null;
  const ids = FT.fileIds || [];
  const n = ids.length;
  return { onlyIds: ids.slice(), rankedIds: ids.map((id, i) => ({ id, score: n - i })) };
}

function facesTabEnter() {
  const main = document.getElementById('mainContainer');
  main?.classList.add('faces-on');
  const view = ftView();
  if (view) view.hidden = false;
  ftApplyMode();
  if (FT.personId != null) ftRenderPerson();
  else ftRenderHome();
  facesRefreshStatus({ background: true });
  facesHeaderCount();
  ftPoll();
}

function facesTabLeave() {
  if (FT.personId != null && typeof selectedIds !== 'undefined' && selectedIds.size && typeof clearSelection === 'function') clearSelection();
  ftCloseNaming();
  ftCloseWaiting();
  ftUnpin();
  ftClosePops();
  if (typeof stClosePops === 'function') stClosePops();
  document.getElementById('mainContainer')?.classList.remove('faces-on', 'faces-home', 'faces-person', 'faces-studio');
  const view = ftView();
  if (view) view.hidden = true;
  ftPaintSelBar();
  clearTimeout(FT.pollTimer);
  FT.pollTimer = null;
  if (typeof renderLibraryCount === 'function') renderLibraryCount();
}

function ftApplyMode() {
  const main = document.getElementById('mainContainer');
  if (!main) return;
  const studios = FT.mode === 'studios';
  const studio = studios && typeof studiosOpenId === 'function' && studiosOpenId() != null;
  const person = !studios && FT.personId != null && ftOn();
  main.classList.toggle('faces-home', !person && !studio);
  main.classList.toggle('faces-person', person);
  main.classList.toggle('faces-studio', studio);
}

/** People | Studios, at the start of both views' top row. */
function ftModeSegHtml() {
  const b = (m, label) => `<button type="button" class="${FT.mode === m ? 'on' : ''}" data-ft-mode="${m}" aria-pressed="${FT.mode === m}">${label}</button>`;
  return `<span class="ft-mode" role="group" aria-label="Show">${b('people', 'People')}${b('studios', 'Studios')}</span>`;
}

/** Flip the switch: nothing stays open on either side. */
function ftSetMode(mode) {
  if (FT.mode === mode) return;
  ftCloseNaming();
  ftClosePops();
  ftUnpin();
  ftFlipStop();
  if (typeof studiosReset === 'function') studiosReset();
  FT.mode = mode;
  FT.fromStudio = null;
  try { localStorage.setItem('vaultFacesMode', mode); } catch {}
  FT.personId = null; FT.person = null; FT.fileIds = null; FT.fileInfo = {};
  ftPaintSelBar();
  ftRenderHome();
  applyFilters();
  if (!facesHeaderCount() && typeof renderLibraryCount === 'function') renderLibraryCount();
  ftPoll();
  document.querySelector(`#facesView [data-ft-mode="${mode}"]`)?.focus();
}

/** faces.js calls this after every status answer. */
function facesTabStatusChanged(readyFlipped) {
  if (!ftOnTab() || FT.mode === 'studios') return;   // Studios do not need face search
  if (readyFlipped) {
    ftApplyMode();
    if (FT.personId != null && ftOn()) ftRenderPerson();
    else ftRenderHome();
    if (typeof applyFilters === 'function') applyFilters();
    return;
  }
  if (ftLite()) return;   // people only: nothing here moves by itself
  if (!facesReady()) {
    // Off (or still setting up): the intro card follows the switch.
    const view = ftView();
    if (view) view.innerHTML = ftOffViewHtml();
    return;
  }
  if (FT.personId == null) {
    ftPaintStrip();
    const s = facesStatus || {};
    const c = s.counts || {};
    const key = `${c.indexed || 0}|${s.people ? s.people.total : ''}|${c.people || 0}`;
    if (FT.lastCounts != null && FT.lastCounts !== key) ftReloadSoon();
    FT.lastCounts = key;
    // The "Same person?" pairs changed (the job re-scored people): the strip follows.
    const sk = s.people ? s.people.suggestions : null;
    if (FT.lastSugg != null && sk != null && FT.lastSugg !== sk) ftLoadReview();
    FT.lastSugg = sk;
  }
  ftPoll();
}

let ftReloadTimer = null;
function ftReloadSoon() {
  clearTimeout(ftReloadTimer);
  ftReloadTimer = setTimeout(() => { ftLoadPeople(); ftLoadReview(); }, 400);
}

const FT_POLL_MS = 3000;       // while face checks or sorting run
const FT_WATCH_MS = 1500;      // after a user change, until its sorting run is over
const FT_WATCH_MIN = 6000;     // ... or this long with no run seen (the server waits 1.5 s before one)
const FT_WATCH_MAX = 60000;
const FT_IDLE_MS = 20000;      // otherwise, for changes made elsewhere

/**
 * A user change (a name, merge, add, answer, not-in) may start a sorting run
 * on the server a moment later, and that run re-scores "Same person?". Watch
 * the status until the run has ended and a status read after it (with the
 * new pairs' fingerprint) came back.
 */
function ftWatchSorting() {
  FT.watch = { since: Date.now(), sawSorting: false };
  ftPoll(FT_WATCH_MS);
}

/**
 * Status polling while the Faces home is on screen and the window visible:
 * every few seconds while something moves or a user change is being
 * watched, else a slow idle check. Stops when the tab is hidden or left
 * (the visibility handler and the next render start it again).
 */
function ftPoll(delay) {
  clearTimeout(FT.pollTimer);
  FT.pollTimer = null;
  if (!ftOnTab() || FT.mode !== 'people' || FT.personId != null || !facesReady() || document.hidden) return;
  const s = facesStatus || {};
  const sorting = !!(s.people && s.people.sorting);
  let wait = FT_IDLE_MS;
  const w = FT.watch;
  if (w) {
    if (sorting) w.sawSorting = true;
    const age = Date.now() - w.since;
    if ((!sorting && (w.sawSorting || age >= FT_WATCH_MIN)) || age >= FT_WATCH_MAX) FT.watch = null;
    else wait = FT_WATCH_MS;
  }
  if ((s.queue && s.queue.running) || sorting) wait = Math.min(wait, FT_POLL_MS);
  FT.pollTimer = setTimeout(() => {
    FT.pollTimer = null;
    if (ftOnTab() && !document.hidden) facesRefreshStatus();
  }, delay ?? wait);
}

document.addEventListener('visibilitychange', () => { if (!document.hidden) ftPoll(500); });

/* ── Off: before face search is turned on ──────────────────────────────── */

function ftOffHtml() {
  const s = facesStatus;
  if (!s) return '<div class="ft-off-wait"></div>';
  // Colours come from css/faces-tab.css (.ft-head-svg): the middle head is the accent.
  const head = (main, size) => `<svg class="ft-head-svg${main ? ' is-main' : ''}" width="${size}" height="${size}" viewBox="0 0 72 72"><circle class="ft-head-ring" cx="36" cy="36" r="34" stroke-width="2"></circle><circle class="ft-head-face" cx="36" cy="29" r="11" fill="none" stroke-width="2.5"></circle><path class="ft-head-face" d="M16 58c3-10 11-15 20-15s17 5 20 15" fill="none" stroke-width="2.5"></path></svg>`;
  // Turned on, models still coming: the same card, pointing at the setup.
  const setup = s.enabled && !s.modelsReady;
  return `
    <div class="ft-off">
      <section class="ft-empty">
        <div class="ft-heads" aria-hidden="true">${head(false, 72)}${head(true, 92)}${head(false, 72)}</div>
        <h1>See everyone in your library</h1>
        <ul>
          <li>Every person Vault finds gets a card here.</li>
          <li>Give them a name, and open their card to see every file they are in.</li>
          <li>Search with a photo, or pause a video and find who is on screen.</li>
        </ul>
        <button class="ft-btn ft-btn-lg" type="button" data-ft-turnon>${setup ? 'Finish setting up face search' : 'Turn on face search'}</button>
        <p class="ft-small">Runs entirely on this computer. Nothing is uploaded. Vault downloads three models (about ${facesSetupMB()} MB) once.</p>
      </section>
    </div>`;
}

/** The Off card with the People | Studios switch above it. */
function ftOffViewHtml() {
  // Names waiting for a face work with face search off too (plain rows).
  const wait = ftWaitingPillHtml();
  return `<div class="ft-mode-row">${ftModeSegHtml()}</div><div class="ft-row ft-wait-row ft-wait-off"${wait ? '' : ' hidden'}>${wait}</div>${ftOffHtml()}`;
}

/** Settings > Face search, then the same switch + consent flow as the toggle. */
async function ftTurnOn() {
  if (typeof window.vaultOpenSettings !== 'function') return;
  window.vaultOpenSettings('faces');
  const s = facesStatus;
  if (s && s.enabled) return;   // only the setup is left: the section shows it
  const cb = document.querySelector('#facesSettings [data-faces-setting="enabled"]');
  if (!cb || cb.checked) return;
  cb.checked = true;
  await facesToggleEnabled(cb);
}

/* ── Home ──────────────────────────────────────────────────────────────── */

function ftRenderHome() {
  const view = ftView();
  if (!view) return;
  ftApplyMode();
  if (FT.mode === 'studios') { studiosRender(); ftPaintSelBar(); return; }
  if (!ftOn()) {
    view.innerHTML = ftOffViewHtml();
    ftPaintSelBar();
    ftLoadWaitingCount(true);
    return;
  }
  const lite = ftLite();
  const home = view.querySelector('.ft-home');
  if (!home || home.classList.contains('ft-lite') !== lite) {
    // People only: the grid and its tools, one line offering face search, and
    // nothing that needs face models (checking strip, Same person?, sharing).
    view.innerHTML = `
      <div class="ft-home${lite ? ' ft-lite' : ''}">
        <section class="ft-panel">
          <div class="ft-row">
            ${ftModeSegHtml()}
            <label class="ft-search">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="11" cy="11" r="7"></circle><path d="M20 20l-3.5-3.5"></path></svg>
              <input type="text" id="ftSearch" placeholder="Search people by name" aria-label="Search people by name" autocomplete="off">
            </label>
            <button class="ft-pill" type="button" id="ftSortBtn" aria-haspopup="menu"></button>
            ${ftSizeHtml('ftSize', 'people', 'Card size')}
            ${lite ? '' : `<button class="ft-btn ghost ft-btn-md" type="button" data-ft-share aria-haspopup="menu">Share people${facesIcon('caret', 'ft-caret') || ' ▾'}</button>`}
          </div>
          ${lite ? ftLiteLineHtml() : ''}
          <div class="ft-row ft-chips" id="ftChips" role="group" aria-label="Show"></div>
          <div class="ft-row ft-wait-row" hidden></div>
          <div class="ft-checking" id="ftStrip" hidden></div>
        </section>
        <section class="ft-review" id="ftReview" aria-label="Same person?" hidden></section>
        <div class="ft-grid" id="ftGrid"></div>
        <div class="ft-more-row" id="ftMoreRow" hidden><button class="ft-btn ghost" type="button" data-ft-showmore>Show more people</button></div>
      </div>`;
    view.querySelector('#ftSearch').value = FT.q;
  }
  ftPaintSort();
  ftPaintChips();
  ftPaintStrip();
  ftPaintReview();
  ftPaintGrid();
  ftLoadPeople();
  ftLoadReview();
  ftLoadWaitingCount(true);
  ftPoll();   // back on the home (e.g. from a person page): status checks resume
}

/* ── Size sliders: person cards (home), file tiles (person page) ────────── */

// files: the same range as the library's Size slider, which it starts from.
const FT_SIZE_RANGE = { people: [120, 320, 10], files: [120, 480, 10] };

/** The width the files slider shows before it was first moved: the library's own Size slider. */
function ftFileSizeDefault() {
  if (typeof window.vaultCardMinWidth === 'function') return window.vaultCardMinWidth();
  const size = typeof window.vaultCardSize === 'function' ? window.vaultCardSize() : 'M';
  return (typeof CARD_MIN_WIDTHS !== 'undefined' && CARD_MIN_WIDTHS[size]) || 170;
}

function ftSizeValue(which) {
  const v = typeof window.vaultFacesSize === 'function' ? window.vaultFacesSize(which) : 0;
  if (v) return v;
  return which === 'people' ? 180 : ftFileSizeDefault();
}

function ftSizeHtml(id, which, label) {
  const [min, max, step] = FT_SIZE_RANGE[which];
  return `<label class="ft-size" title="${label}"><span>Size</span>
    <input type="range" id="${id}" data-ft-size="${which}" min="${min}" max="${max}" step="${step}" value="${ftSizeValue(which)}" aria-label="${label}"></label>`;
}

/** cards.js tileMinWidth(): the file tile width on a person's page, or 0 (follow Card size). */
function facesFileTileMin() {
  if (!ftOnTab() || FT.mode !== 'people' || FT.personId == null) return 0;
  return typeof window.vaultFacesSize === 'function' ? window.vaultFacesSize('files') : 0;
}

/** A slider moved: the grid follows live, and the width is remembered. */
function ftSizeInput(input) {
  const which = input.dataset.ftSize;
  const v = Number(input.value);
  if (typeof window.vaultSetFacesSize === 'function') window.vaultSetFacesSize(which, v);
  if (which === 'people') document.getElementById('ftGrid')?.style.setProperty('--ft-min', `${v}px`);
  else if (typeof relayoutLibrary === 'function') relayoutLibrary(true);
}

function ftPaintSort() {
  const b = document.getElementById('ftSortBtn');
  if (b) b.innerHTML = `Sort: ${ftEsc(FT_SORTS.find(s => s.value === FT.sort).label)}${facesIcon('caret', 'ft-caret') || ' ▾'}`;
}

function ftPaintChips() {
  const host = document.getElementById('ftChips');
  if (!host) return;
  const c = FT.counts || {};
  host.innerHTML = FT_FILTERS.map(f => `<button class="ft-chip${FT.filter === f.value ? ' on' : ''}" type="button"
    data-ft-filter="${f.value}" aria-pressed="${FT.filter === f.value}">${f.label}<b>${c[f.value] != null ? Number(c[f.value]).toLocaleString() : ''}</b></button>`).join('');
}

/** "Still checking your library", or the unchecked files, or nothing. */
function ftPaintStrip() {
  const el = document.getElementById('ftStrip');
  if (!el) return;
  if (ftLite()) { el.hidden = true; el.innerHTML = ''; return; }
  const s = facesStatus || {};
  const c = s.counts || {};
  const q = s.queue || {};
  const eligible = c.eligible || 0;
  const indexed = Math.min(c.indexed || 0, eligible);
  const left = Math.max(0, eligible - indexed);
  // While a run goes, its own progress: the same numbers as its section under the Activity button.
  const runDone = (q.done || 0) + (q.failed || 0);
  const runTotal = q.total || 0;
  const ofText = `<b>${runDone.toLocaleString()} of ${runTotal.toLocaleString()}</b>`;
  const runBar = `<span class="ft-bar"><span class="ft-fill" style="width:${runTotal ? Math.min(100, (runDone / runTotal) * 100) : 0}%"></span></span>`;
  let html = '';
  if (q.running && q.paused) {
    html = `<span>Checking is paused: ${ofText} files checked.</span>
      ${runBar}
      <button type="button" class="ft-link" data-ft-queue="resume">Resume</button>`;
  } else if (q.running) {
    html = `<span>Still checking: ${ofText} files. More people will show up as they are found.</span>
      ${runBar}
      <button type="button" class="ft-link" data-ft-queue="pause">Pause</button>`;
  } else if (s.people && s.people.sorting) {
    html = '<span>Sorting faces into people. More people will show up in a moment.</span>';
  } else if (left) {
    html = `<span><b>${left.toLocaleString()}</b> ${left === 1 ? 'photo or video has' : 'photos and videos have'} not been checked yet.</span>
      <button type="button" class="ft-link" data-ft-queue="all">Find faces in the rest</button>`;
  }
  el.hidden = !html;
  if (el.innerHTML !== html) el.innerHTML = html;
}

async function ftQueue(act) {
  try {
    if (act === 'all') await ftApi('/api/faces/index', { method: 'POST', json: { all: true } });
    else await ftApi(`/api/faces/queue/${act}`, { method: 'POST' });
  } catch (err) { facesToastError(err); }
  if (act === 'all') facesScanStarted();
  else await facesRefreshStatus();
}

/** People only: the one line offering face search (it finds their faces in your files). */
function ftLiteLineHtml() {
  const setup = !!(facesStatus && facesStatus.enabled);
  return `<div class="ft-row ft-lite-line"><button type="button" class="ft-link" data-ft-turnon>${setup ? 'Finish setting up face search' : 'Turn on face search'}</button>
    <span>to find their faces in your photos and videos.</span></div>`;
}

async function ftLoadPeople() {
  if (!ftOn()) return;
  const seq = ++FT.seq;
  const qs = new URLSearchParams({ filter: FT.filter, sort: FT.sort, q: FT.q, offset: '0', limit: String(FT.limit) });
  let r;
  try { r = await ftApi(`/api/faces/people?${qs}`, { background: true }); }
  catch (err) { if (seq === FT.seq && !FT.loaded) facesToastError(err); return; }
  if (seq !== FT.seq) return;
  FT.people = r.people || [];
  FT.total = r.total || 0;
  FT.counts = r.counts || {};
  FT.loaded = true;
  // Selected people keep their latest numbers (the merge label reads them).
  for (const p of FT.people) if (FT.sel.has(p.id)) FT.sel.set(p.id, p);
  // A kept person the list has again needs no keeping; one it lacks may have
  // been merged away, hidden or emptied meanwhile.
  if (FT.pin && FT.people.some(p => p.id === FT.pin.id)) FT.pin = null;
  else if (FT.pin) ftCheckPin();
  ftPaintChips();
  ftPaintGrid();
  ftPaintSelBar();
  facesHeaderCount();
  ftLoadWaitingCount();
}

/** "18 people" in the header while the tab is showing; database.js asks first. */
function facesHeaderCount() {
  if (ftOnTab() && FT.mode === 'studios') return typeof studiosHeaderCount === 'function' && studiosHeaderCount();
  if (!ftOnTab() || !ftOn() || !FT.counts) return false;
  const el = document.getElementById('totalCount');
  if (el) el.textContent = ftPlural(Number(FT.counts.all || 0), 'person', 'people');
  return true;
}

const ftPairKey = (a, b) => `${Math.min(a, b)}-${Math.max(a, b)}`;

/** A review answer without the pairs left out this session (ftNamePairSide). */
const FT_STRIP_MAX = 16;         // "Same person?" pairs the strip loads (it shows as many as fit one row)
const FT_STRIP_HIDE = 'vaultSamePersonHidden';   // localStorage: the pair count when the strip was hidden

/** The strip was hidden at this many pairs (null: not hidden). Shown again once there are more. */
function ftStripHiddenAt() {
  try { const v = Number(localStorage.getItem(FT_STRIP_HIDE)); return Number.isFinite(v) && v > 0 ? v : null; } catch { return null; }
}
function ftStripHide(n) {
  try { if (n == null) localStorage.removeItem(FT_STRIP_HIDE); else localStorage.setItem(FT_STRIP_HIDE, String(n)); } catch {}
}

function ftReviewMinusSkipped(r) {
  const pairs = (r && r.pairs) || [];
  const keep = pairs.filter(p => !FT.reviewSkip.has(ftPairKey(p.a.id, p.b.id)));
  return { ...r, pairs: keep, total: Math.max(keep.length, (r.total || 0) - (pairs.length - keep.length)) };
}

async function ftLoadReview() {
  if (!facesReady()) return;
  const limit = Math.min(200, FT_STRIP_MAX + FT.reviewSkip.size);
  try { FT.review = ftReviewMinusSkipped(await ftApi(`/api/faces/review?limit=${limit}`, { background: true })); }
  catch { return; }
  ftPaintReview();
  ftWantPackPeople((FT.review.pairs || []).flatMap(pr => [pr.a, pr.b]), () => ftPaintReview());
}

function ftEmptyText() {
  if (FT.q) return `No one called "${ftEsc(FT.q)}".`;
  const c = FT.counts || {};
  switch (FT.filter) {
    case 'named': return 'No one has a name yet. Click Name this person on a face.';
    case 'unnamed': return 'Everyone has a name.';
    case 'favorites': return 'No favorites yet. Open a person and click Favorite.';
    case 'single': return 'Everyone here shows up in more than one file.';
    case 'hidden': return 'No one is hidden.';
    default: return c.hidden ? 'Everyone found so far is hidden.'
      : 'No people yet. They show up here as Vault finds faces in your photos and videos.';
  }
}

const FT_STAR_SVG = (size, fill, stroke = 'none') => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="${fill}" stroke="${stroke}" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><path d="M12 2l3 6.9 7.5.6-5.7 4.9 1.8 7.3L12 17.8 5.4 21.7l1.8-7.3L1.5 9.5 9 8.9z"></path></svg>`;
const FT_PENCIL_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16z"></path></svg>';
const FT_EYE_SVG = (off) => `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"></path><circle cx="12" cy="12" r="3"></circle>${off ? '<path d="M4 4l16 16"></path>' : ''}</svg>`;

/**
 * A person card: the face is the whole card, the name and "5 files · 50 s"
 * sit on a dark fade at the bottom. Hover shows Select (top left) and the
 * quick actions (top right: favorite, hide, rename); a favorite's star sits
 * top right otherwise.
 */
function ftTileHtml(p) {
  const sel = FT.sel.has(p.id);
  const name = ftName(p);
  return `
    <article class="ft-tile${sel ? ' ft-sel' : ''}${p.hidden ? ' ft-hidden' : ''}" data-person="${p.id}" tabindex="0"
      aria-label="${name ? ftEsc(name) : 'Not named yet'}">
      <div class="ft-thumb">
        ${ftCropImg(p.coverUrl, 'ft-img')}
        ${p.favorite ? `<span class="ft-star" aria-label="Favorite">${FT_STAR_SVG(14, '#facc15')}</span>` : ''}
        <button class="ft-check" type="button" aria-label="Select" aria-pressed="${sel}" title="Select (shift-click for a range)">${sel ? '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" aria-hidden="true"><path d="M5 12l5 5 9-10"></path></svg>' : ''}</button>
        <span class="ft-qacts">
          <button class="ft-qbtn${p.favorite ? ' on' : ''}" type="button" data-ft-q="fav" aria-pressed="${!!p.favorite}" title="${p.favorite ? 'Remove from favorites' : 'Favorite'}" aria-label="${p.favorite ? 'Remove from favorites' : 'Favorite'}">${p.favorite ? FT_STAR_SVG(14, '#facc15') : FT_STAR_SVG(14, 'none', 'currentColor')}</button>
          <button class="ft-qbtn" type="button" data-ft-q="hide" title="${p.hidden ? 'Unhide' : 'Hide'}" aria-label="${p.hidden ? 'Unhide' : 'Hide'}">${FT_EYE_SVG(!p.hidden)}</button>
          <button class="ft-qbtn" type="button" data-ft-q="rename" title="${name ? 'Rename' : 'Name this person'}" aria-label="${name ? 'Rename' : 'Name this person'}">${FT_PENCIL_SVG}</button>
        </span>
        <span class="ft-scrub-cap" hidden></span>
        <span class="ft-scrub" hidden></span>
        <div class="ft-cap">
          ${name ? `<div class="ft-name" title="${ftEsc(name)}">${ftEsc(name)}</div>`
            : `<button class="ft-addname" type="button" data-ft-addname="${p.id}">Name this person</button>`}
          <div class="ft-meta">${ftEsc(ftCardLine(p))}</div>
          ${p.toCheck ? `<div class="ft-tocheck">${ftPlural(p.toCheck, 'face', 'faces')} to check</div>` : ''}
        </div>
      </div>
    </article>`;
}

/** Name or rename from a card: the name line turns into the usual name field. */
function ftNameTile(tile, id) {
  const anchor = tile.querySelector('.ft-cap .ft-name, .ft-cap .ft-addname');
  if (!anchor) return;
  const p = FT.people.find(x => x.id === id) || (FT.pin && FT.pin.id === id ? FT.pin : null);
  ftStartNaming({
    host: tile, anchor, id, initial: (p && p.name) || '', inGrid: true,
    onDone: () => { ftLoadPeople(); ftLoadReview(); },
    onClose: () => ftRefocus(document.querySelector(`#ftGrid .ft-tile[data-person="${id}"]`)),
  });
}

/** A card's quick actions: favorite, hide (with Undo), rename. */
async function ftQuickAction(tile, act) {
  const id = Number(tile.dataset.person);
  const p = FT.people.find(x => x.id === id) || (FT.pin && FT.pin.id === id ? FT.pin : null);
  if (!p) return;
  if (act === 'rename') { ftNameTile(tile, id); return; }
  if (act === 'fav') {
    try { await ftApi(`/api/faces/people/${id}`, { method: 'POST', json: { favorite: !p.favorite } }); }
    catch (err) { facesToastError(err); return; }
    showToast(p.favorite ? 'Removed from favorites.' : 'Added to favorites.');
    ftLoadPeople();
    return;
  }
  if (act === 'hide') {
    FT.sel.delete(id);
    if (FT.pin && FT.pin.id === id) ftUnpin();
    await ftHideIds([id], !p.hidden);
  }
}

/** Hide or unhide people; hiding says how to find them again, with Undo. */
async function ftHideIds(ids, hidden) {
  if (!await ftSetHidden(ids, hidden)) return false;
  ftPaintSelBar();
  ftLoadPeople();
  ftHiddenToast(ids, hidden);
  return true;
}

function ftPaintGrid() {
  const grid = document.getElementById('ftGrid');
  if (!grid) return;
  if (FT.naming && FT.naming.inGrid) { FT.gridDirty = true; return; }
  FT.gridDirty = false;
  grid.style.setProperty('--ft-min', `${ftSizeValue('people')}px`);
  if (!FT.loaded) { grid.innerHTML = ''; return; }
  const list = FT.pin && !FT.people.some(p => p.id === FT.pin.id) ? [FT.pin, ...FT.people] : FT.people;
  grid.innerHTML = list.length ? list.map(ftTileHtml).join('')
    : `<div class="ft-none">${ftEmptyText()}</div>`;
  const more = document.getElementById('ftMoreRow');
  if (more) more.hidden = FT.people.length >= FT.total;
}

/* ── "Same person?" strip + dialog ─────────────────────────────────────── */

/** "Not named yet" in a pair: a button that opens the name field for that person. */
function ftNameItHtml(p) {
  return `<div class="ft-nm-slot"><button class="ft-addname ft-nameit" type="button" data-ft-nameit="${p.id}" title="Add a name">Not named yet</button></div>`;
}

/**
 * Someone with no faces of their own whose fingerprints came from a people
 * pack (player-lib/peoplepack.js): their picture is the blank stand-in and
 * they have 0 files, so a short line says where they come from.
 */
function ftFromPack(p) {
  return !!(p && p.name && !p.files && typeof peoplepackFromPack === 'function' && peoplepackFromPack(p.id));
}
const FT_FROM_PACK_HTML = '<div class="pp-from-pack" title="Known from a people pack. No faces of their own yet.">From a people pack</div>';

/**
 * Faces of this person a people pack named by itself ("Name sure matches",
 * lib/faces/pack-auto.js; GET /api/faces/people/:id packNamed): one quiet
 * line with the way to the pack's Undo in Settings, or ''.
 */
function ftPackNamedHtml(p) {
  const n = p && Number.isInteger(p.packNamed) ? p.packNamed : 0;
  if (n <= 0) return '';
  return `<div class="pp-named-line">${n === 1 ? '1 face here was' : `${n.toLocaleString()} faces here were`} named by a people pack. <button type="button" class="ft-link" data-ft-packnamed>People packs in Settings</button></div>`;
}

/** Open Settings, Private sharing, at the People packs card. */
function ftOpenPackSettings() {
  if (typeof window.vaultOpenSettings !== 'function') return;
  window.vaultOpenSettings('sharing');
  setTimeout(() => {
    const card = document.getElementById('ppCard');
    if (card && card.scrollIntoView) card.scrollIntoView({ block: 'start' });
  }, 60);
}

/** Pairs or a page with such a person: fetch who they are once, then draw again. */
function ftWantPackPeople(people, repaint) {
  if (typeof peoplepackLoadPackPeople !== 'function' || typeof peoplepackPackPeopleKnown !== 'function' || peoplepackPackPeopleKnown()) return;
  if (!people.some(p => p && p.name && !p.files)) return;
  peoplepackLoadPackPeople().then(() => { if (peoplepackPackPeopleKnown()) repaint(); });
}

/** A name under a pair's face, or "Not named yet" (opens the name field). */
function ftPairName(p) {
  const name = ftName(p);
  return `<div class="ft-f2">${name ? `<div class="ft-pname">${ftEsc(name)}</div>${ftFromPack(p) ? FT_FROM_PACK_HTML : ''}` : ftNameItHtml(p)}</div>`;
}

/** The three answers' words, everywhere a pair is asked about. */
const FT_SAME_HINT = 'Same puts their files together. Different keeps them apart for good. Skip leaves it for later.';

/**
 * A compact pair card for the strip: the two faces back to back with a "?"
 * between them, the names under them, and Same | Different.
 */
function ftPairCardHtml(pr) {
  return `
    <div class="ft-pair" data-a="${pr.a.id}" data-b="${pr.b.id}">
      <div class="ft-pfaces">${ftCropImg(pr.a.coverUrl)}${ftCropImg(pr.b.coverUrl)}<span class="ft-vs" aria-hidden="true">?</span></div>
      <div class="ft-pnames">${ftPairName(pr.a)}${ftPairName(pr.b)}</div>
      <div class="ft-ans" role="group" aria-label="Same person?">
        <button type="button" class="ft-seg-same" data-ft-answer="same">${facesIcon('check')}<span class="ft-ans-t">Same</span></button>
        <button type="button" class="ft-seg-diff" data-ft-answer="different">${facesIcon('close')}<span class="ft-ans-t">Different</span></button>
      </div>
    </div>`;
}

/**
 * How many pair cards fit one row of the strip (pure). width: the row's
 * inner width; card, gap, more: a card's width, the gap between cards and
 * the "N more" slot's width, in px; count: pairs loaded; total: pairs in all.
 * When every pair fits, all of them show and there is no "N more". Otherwise
 * the last slot is "N more · Review all" and the cards get what is left: at
 * least one card, alone when there is no room for both.
 * @returns {{ show: number, more: boolean }}
 */
function ftStripFit({ width, card, gap = 0, more = 0, count, total }) {
  total = Math.max(0, Number(total) || 0);
  count = Math.max(0, Math.min(Number(count) || 0, total));
  if (!count || !(card > 0) || !(width > 0)) return { show: Math.min(count, 1), more: false };
  const step = card + gap;
  if (count === total && total * card + (total - 1) * gap <= width) return { show: total, more: false };
  const n = Math.floor((width - more) / step);   // n cards, each followed by a gap, then the slot
  if (n < 1) return { show: 1, more: false };
  return { show: Math.min(count, n), more: true };
}

/** Show as many cards as fit the strip's width right now; the rest wait behind "N more". */
function ftFitStrip() {
  const el = document.getElementById('ftReview');
  const row = el && !el.hidden ? el.querySelector('.ft-pairs') : null;
  if (!row || !row.clientWidth) return;
  if (FT.naming && el.contains(FT.naming.host)) return;   // never hide a card with a name field open
  const cards = [...row.querySelectorAll('.ft-pair')];
  const slot = row.querySelector('.ft-pair-more');
  if (!cards.length || !slot) return;
  // Measure at the base size (ft-fitted lets the shown cards grow into the leftover width).
  row.classList.remove('ft-fitted');
  cards[0].hidden = false;
  slot.hidden = false;
  const card = cards[0].getBoundingClientRect().width;
  const more = slot.getBoundingClientRect().width;
  const gap = parseFloat(getComputedStyle(row).columnGap) || 0;
  const total = Math.max((FT.review && FT.review.total) || 0, cards.length);
  const fit = ftStripFit({ width: row.clientWidth, card, gap, more, count: cards.length, total });
  const a = document.activeElement;
  const lost = a && cards.some((c, i) => i >= fit.show && c.contains(a));
  cards.forEach((c, i) => { c.hidden = i >= fit.show; });
  slot.hidden = !fit.more;
  if (fit.more) slot.querySelector('b').textContent = `${(total - fit.show).toLocaleString()} more`;
  row.classList.add('ft-fitted');
  if (lost) (fit.more ? slot : el.querySelector('[data-ft-reviewall]'))?.focus({ preventScroll: true });
}

/* The strip lays itself out again whenever its width changes. */
let ftStripRO = null;
function ftWatchStrip(el) {
  if (typeof ResizeObserver !== 'function' || (ftStripRO && ftStripRO.el === el)) return;
  if (ftStripRO) ftStripRO.ro.disconnect();
  const ro = new ResizeObserver(() => ftFitStrip());
  ro.observe(el);
  ftStripRO = { el, ro };
}

/**
 * Focus in the strip after it was drawn again: the same pair if it is still
 * there, else the next one, else Review all, else the search box. Never the
 * page body.
 */
function ftFocusStrip(pairEl) {
  const el = document.getElementById('ftReview');
  const same = pairEl && el && !el.hidden
    && el.querySelector(`.ft-pair[data-a="${pairEl.dataset.a}"][data-b="${pairEl.dataset.b}"]`);
  const to = (same && same.querySelector('[data-ft-nameit], button'))
    || (el && !el.hidden && (el.querySelector('.ft-pair [data-ft-nameit], .ft-pair button') || el.querySelector('[data-ft-reviewall]')))
    || document.getElementById('ftSearch');
  to?.focus({ preventScroll: true });
}

/** refocus: the focus was in the strip just before (a name field that closed). */
function ftPaintReview({ refocus = false, pairEl = null } = {}) {
  const el = document.getElementById('ftReview');
  if (!el) return;
  // A name field is open in the strip: repaint when it closes.
  if (FT.naming && el.contains(FT.naming.host)) { FT.reviewDirty = true; return; }
  FT.reviewDirty = false;
  if (ftLite()) { el.hidden = true; el.innerHTML = ''; return; }   // people only: no "Same person?"
  const a = document.activeElement;
  const hadFocus = refocus || (a && a !== document.body && el.contains(a));
  const fromPair = pairEl || (hadFocus && a && a.closest ? a.closest('.ft-pair') : null);
  const r = FT.review || {};
  const pairs = r.pairs || [];
  el.hidden = !pairs.length;
  if (!pairs.length) { el.innerHTML = ''; if (hadFocus) ftFocusStrip(null); return; }
  const n = r.total || pairs.length;
  // Hidden by the viewer: a small "Same person? (N)" until there are more pairs than then.
  const hiddenAt = ftStripHiddenAt();
  if (hiddenAt != null && n <= hiddenAt) {
    el.classList.add('ft-review-min');
    el.innerHTML = `<button type="button" class="ft-link ft-same-chip" data-ft-reviewshow aria-label="Show Same person? (${n.toLocaleString()} to look at)">Same person? (${n.toLocaleString()})</button>`;
    if (hadFocus) el.querySelector('[data-ft-reviewshow]').focus();
    return;
  }
  if (hiddenAt != null) ftStripHide(null);   // more pairs since: shown again
  el.classList.remove('ft-review-min');
  // Exactly one row: every loaded pair is drawn, then ftFitStrip hides the
  // ones that do not fit (again on every width change) behind "N more".
  el.innerHTML = `
    <div class="ft-review-h"><h2>Same person?</h2><span>${n.toLocaleString()} to look at. Same puts their files together.</span>
      <button type="button" class="ft-link" data-ft-reviewall>Review all</button>
      <button type="button" class="ft-x ft-review-hide" data-ft-reviewhide aria-label="Hide Same person?" title="Hide">${facesIcon('close') || '×'}</button></div>
    <div class="ft-pairs">${pairs.slice(0, FT_STRIP_MAX).map(ftPairCardHtml).join('')}<button type="button" class="ft-pair-more" data-ft-reviewall hidden><b></b><span>Review all</span></button></div>`;
  ftFitStrip();
  ftWatchStrip(el);
  if (hadFocus) ftFocusStrip(fromPair);
}

/** "Not named yet" in the strip: name that person (Yes when it is the other one). */
function ftNameStripSide(btn) {
  const el = btn.closest('.ft-pair');
  const a = Number(el.dataset.a), b = Number(el.dataset.b);
  const pr = (FT.review.pairs || []).find(x => x.a.id === a && x.b.id === b);
  if (!pr) return;
  const me = Number(btn.dataset.ftNameit) === a ? pr.a : pr.b;
  const other = me === pr.a ? pr.b : pr.a;
  ftNamePairSide(btn, me, other, {
    onSame: async () => {
      el.querySelectorAll('button').forEach(x => { x.disabled = true; });
      const said = await ftAnswer(a, b, 'same');
      if (said == null) { el.querySelectorAll('button').forEach(x => { x.disabled = false; }); return; }
      showToast(said);
      ftLoadReview();
      ftLoadPeople();
    },
    onNamed: (p, how) => {
      ftLoadReview();
      ftLoadPeople();
      ftOpenToast(p, how);
    },
  });
}

/** Send a review answer. @returns the toast text, or null when it failed. */
async function ftAnswer(a, b, answer) {
  let r;
  try { r = await ftApi('/api/faces/review', { method: 'POST', json: { a, b, answer } }); }
  catch (err) { facesToastError(err); return null; }
  FT.faces.delete(a); FT.faces.delete(b);
  return answer === 'same' ? ftTogether(r && r.person) : 'Got it. They stay separate.';
}

let ftDlg = null;   // { pairs, i, total, changed, opener }

async function ftOpenReview() {
  const opener = document.activeElement;
  let r;
  try { r = ftReviewMinusSkipped(await ftApi('/api/faces/review?limit=200')); } catch (err) { facesToastError(err); return; }
  if (!r.pairs || !r.pairs.length) { showToast('Nothing to look at right now.'); return; }
  ftDlg = { pairs: r.pairs, i: 0, total: r.total || r.pairs.length, changed: false, opener };
  const ov = document.createElement('div');
  ov.className = 'ft-overlay';
  ov.id = 'ftReviewDlg';
  ov.addEventListener('mousedown', (e) => { if (e.target === ov) ftCloseReview(); });
  // Keep Tab inside the dialog while it is open.
  ov.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab') return;
    const f = [...ov.querySelectorAll('button:not(:disabled)')];
    if (!f.length) return;
    const first = f[0], last = f[f.length - 1];
    if (e.shiftKey && (document.activeElement === first || !ov.contains(document.activeElement))) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && (document.activeElement === last || !ov.contains(document.activeElement))) { e.preventDefault(); first.focus(); }
  });
  document.body.appendChild(ov);
  ftPaintDialog();
}

function ftPaintDialog(toast) {
  const ov = document.getElementById('ftReviewDlg');
  if (!ov || !ftDlg) return;
  const pr = ftDlg.pairs[ftDlg.i];
  if (!pr) {
    ftCloseReview();
    showToast(toast ? `${toast} That was the last one.` : 'That was the last one.');
    return;
  }
  if (toast) showToast(toast);
  const col = (p, sample) => {
    const name = ftName(p);
    const kinds = [p.videos ? ftPlural(p.videos, 'video', 'videos') : '', p.photos ? ftPlural(p.photos, 'photo', 'photos') : ''].filter(Boolean).join(', ');
    return `<div class="ft-col">
      ${ftCropImg(p.coverUrl, 'ft-big')}
      ${name ? `<div class="ft-who">${ftEsc(name)}</div>` : ftNameItHtml(p)}
      ${ftFromPack(p) ? FT_FROM_PACK_HTML : ''}
      <div class="ft-sub">${ftPlural(p.files, 'file', 'files')}${kinds ? ` · ${kinds}` : ''}</div>
      <div class="ft-files">${((typeof thumbsOff === 'function' && thumbsOff()) ? [] : (sample || [])).slice(0, 3).map(id => `<img class="ft-file tile-img" src="/thumb/${id}" alt="" loading="lazy" onerror="this.style.visibility='hidden'">`).join('')}</div>
    </div>`;
  };
  ov.innerHTML = `
    <div class="ft-dlg" role="dialog" aria-modal="true" aria-label="Same person?">
      <div class="ft-dlg-h"><h2>Same person?</h2><span>${(ftDlg.i + 1).toLocaleString()} of ${ftDlg.total.toLocaleString()}</span>
        <button type="button" class="ft-x" data-ft-dlg="close" aria-label="Close">${facesIcon('close') || '×'}</button></div>
      <div class="ft-cols">${col(pr.a, pr.sample && pr.sample.a)}${col(pr.b, pr.sample && pr.sample.b)}</div>
      <div class="ft-dlg-acts">
        <button class="ft-btn ft-btn-md" type="button" data-ft-dlg="same">${facesIcon('check')}Same</button>
        <button class="ft-btn ghost ft-btn-md" type="button" data-ft-dlg="different">${facesIcon('close')}Different</button>
        <button class="ft-btn ghost ft-btn-md" type="button" data-ft-dlg="skip">${facesIcon('skip')}Skip</button>
        <button type="button" class="ft-link" data-ft-dlg="close">Done for now</button>
      </div>
      <div class="ft-hint">${FT_SAME_HINT}</div>
    </div>`;
  ov.querySelector('[data-ft-dlg="same"]').focus();
  const act = async (what) => {
    if (what === 'close') { ftCloseReview(); return; }
    let said = '';
    if (what !== 'skip') {
      ov.querySelectorAll('button').forEach(x => { x.disabled = true; });
      said = await ftAnswer(pr.a.id, pr.b.id, what);
      if (said == null) { ftPaintDialog(); return; }
      ftDlg.changed = true;
      // A merged person can sit in later pairs too: those pairs are stale now.
      if (what === 'same') ftDlgDropLater([pr.a.id, pr.b.id]);
    }
    ftDlg.i++;
    ftPaintDialog(said);
  };
  ov.querySelectorAll('[data-ft-dlg]').forEach(b => b.addEventListener('click', () => act(b.dataset.ftDlg)));
  ov.querySelectorAll('[data-ft-nameit]').forEach(btn => btn.addEventListener('click', () => {
    const me = Number(btn.dataset.ftNameit) === pr.a.id ? pr.a : pr.b;
    const other = me === pr.a ? pr.b : pr.a;
    ftNamePairSide(btn, me, other, {
      onSame: () => act('same'),
      onNamed: (p, how) => {
        if (!ftDlg || ftDlg.pairs[ftDlg.i] !== pr) return;
        ftDlg.changed = true;
        if (how.merged) ftDlgDropLater([me.id]);
        else if (p) {
          // Later pairs show the new name.
          for (const x of ftDlg.pairs) for (const k of ['a', 'b']) if (x[k].id === me.id) x[k] = { ...x[k], name: p.name };
        }
        ftDlg.i++;
        ftPaintDialog();
        ftOpenToast(p, how);
      },
    });
  }));
}

/** Later pairs with these people are stale (merged away): leave them out. */
function ftDlgDropLater(ids) {
  const gone = new Set(ids);
  ftDlg.pairs = ftDlg.pairs.filter((x, j) => j <= ftDlg.i || !(gone.has(x.a.id) || gone.has(x.b.id)));
}

/**
 * "Not named yet" in a "Same person?" pair (strip or dialog): the usual name
 * field for that person, right there. Picking the person it is being
 * compared with is the same as Yes (onSame). Any other name (new, or another
 * person's: "already in Faces. Same person?") saves it; the pair then leaves
 * the strip for this session and onNamed(person, { merged }) runs.
 */
function ftNamePairSide(btn, me, other, { onSame, onNamed }) {
  ftStartNaming({
    host: btn.parentElement, anchor: btn, id: me.id, me, pairWith: other.id, onSame,
    onDone: (p, how = {}) => {
      FT.reviewSkip.add(ftPairKey(me.id, other.id));
      if (me.id != null) FT.faces.delete(me.id);
      onNamed(p, how);
    },
    onClose: () => ftRefocus(btn),
  });
}

/** After naming from a pair: where the person is now, with Open. */
function ftOpenToast(p, how = {}) {
  if (!p || p.id == null) return;
  const msg = how.merged ? ftEsc(ftTogether(p))
    : ftPrivate() || !p.name ? 'Name saved.' : `Saved as <span class="ft-pm-name">${ftEsc(p.name)}</span>.`;
  showUndoToast(msg, () => {
    if (document.getElementById('ftReviewDlg')) ftCloseReview();
    facesOpenPerson(p.id);
  }, 8000, 'Open');
}

function ftCloseReview() {
  document.getElementById('ftReviewDlg')?.remove();
  const changed = ftDlg && ftDlg.changed;
  const opener = ftDlg && ftDlg.opener;
  ftDlg = null;
  if (changed) ftLoadPeople();
  // Back where the dialog was opened from. The strip redraws (or goes away
  // with the last pair), so look again once it has.
  const back = () => {
    const el = opener && opener.isConnected && opener.offsetParent ? opener
      : document.querySelector('#ftReview:not([hidden]) [data-ft-reviewall]') || document.getElementById('ftSearch');
    el?.focus();
  };
  back();
  ftLoadReview().then(back);
}

/* ── Hover flip-through ────────────────────────────────────────────────── */

let ftFlip = null;   // { tile, timer, i, faces }

async function ftFacesOf(id) {
  if (FT.faces.has(id)) return FT.faces.get(id);
  const p = ftApi(`/api/faces/people/${id}/faces?limit=8`, { background: true }).catch(() => []);
  FT.faces.set(id, p);
  const faces = await p;
  FT.faces.set(id, faces);
  return faces;
}

function ftFlipStart(tile) {
  if (ftLite()) return;   // people only: no faces to flip through
  if (ftFlip && ftFlip.tile === tile) return;
  ftFlipStop();
  const id = Number(tile.dataset.person);
  const me = { tile, timer: null, i: 0, faces: null };
  ftFlip = me;
  me.timer = setTimeout(async () => {
    const faces = await ftFacesOf(id);
    if (ftFlip !== me || !faces || faces.length < 2) return;
    me.faces = faces;
    const cap = tile.querySelector('.ft-scrub-cap');
    const bar = tile.querySelector('.ft-scrub');
    bar.innerHTML = faces.map(() => '<i></i>').join('');
    cap.hidden = false;
    bar.hidden = false;
    const step = () => {
      if (ftFlip !== me) return;
      const img = tile.querySelector('.ft-img');
      if (img) img.src = faces[me.i].cropUrl;
      cap.textContent = `${me.i + 1} of ${faces.length} files`;
      bar.querySelectorAll('i').forEach((x, j) => x.classList.toggle('on', j === me.i));
      me.i = (me.i + 1) % faces.length;
      me.timer = setTimeout(step, FT_FLIP_MS);
    };
    step();
  }, 200);
}

function ftFlipStop() {
  if (!ftFlip) return;
  const { tile, timer } = ftFlip;
  clearTimeout(timer);
  ftFlip = null;
  const p = FT.people.find(x => x.id === Number(tile.dataset.person));
  const img = tile.querySelector('.ft-img');
  if (img && p) img.src = p.coverUrl;
  tile.querySelector('.ft-scrub-cap')?.setAttribute('hidden', '');
  tile.querySelector('.ft-scrub')?.setAttribute('hidden', '');
}

/* ── Naming (tiles and the person header) ──────────────────────────────── */

/**
 * Open a name field in `host` for person `id`. Suggests existing names;
 * picking one asks "X is already in Faces. Same person?".
 * onDone(person|null) runs after a save (null = cancelled).
 *
 * The face results banner (faces.js) uses the same field for a face that may
 * not be anyone yet: `id` is then null (no one to leave out of the
 * suggestions), `me` is the face shown in the same-person question, and
 * `save(name, mergeIfTaken)` does the saving (it answers the person, or
 * throws NAME_TAKEN with data.other, like the people route does). onClose()
 * runs whenever the field closes (saved, cancelled or clicked away from).
 *
 * From a "Same person?" pair, `pairWith` is the person it is compared with:
 * picking that person (or typing their name) runs onSame() instead, the
 * same as answering Yes.
 */
function ftStartNaming({ host, anchor, id, initial = '', inGrid = false, onDone, save = null, me = null, onClose = null, pairWith = null, onSame = null,
  pickPerson = null, newLabel = null, placeholder = 'Add a name' }) {
  ftCloseNaming();
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'ft-field';
  input.value = initial;
  input.placeholder = placeholder;
  input.setAttribute('aria-label', 'Name');
  input.setAttribute('autocomplete', 'off');
  const drop = document.createElement('div');
  drop.className = 'ft-drop';
  drop.setAttribute('role', 'listbox');
  drop.setAttribute('aria-label', 'Names');
  drop.hidden = true;
  const replaced = anchor;
  anchor.replaceWith(input);
  host.appendChild(drop);
  host.classList.add('ft-naming');
  const nm = { id, host, input, drop, replaced, opts: [], hi: 0, seq: 0, inGrid, onDone, note: '', initial, save, me, onClose, pairWith, onSame, pickPerson, newLabel };
  FT.naming = nm;

  const refresh = debounce(() => ftNameOptions(nm), 120);
  input.addEventListener('input', () => { nm.note = ''; nm.ask = null; refresh(); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); ftCloseNaming(); return; }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!nm.opts.length) return;
      nm.hi = (nm.hi + (e.key === 'ArrowDown' ? 1 : -1) + nm.opts.length) % nm.opts.length;
      ftPaintDrop(nm);
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      if (!input.value.trim()) {
        // Clearing an existing name takes the person back to "not named yet".
        if (initial) ftSaveName(nm, '');
        else ftCloseNaming();
        return;
      }
      const v = input.value.trim();
      if (initial && v === initial.trim()) { ftCloseNaming(); return; }   // unchanged
      // Typed faster than the suggestions came back: save what was typed (a
      // name someone else has still comes back as NAME_TAKEN and asks).
      if (nm.optsFor !== v) { ftSaveName(nm, v); return; }
      if (nm.opts[nm.hi]) ftPickOption(nm, nm.opts[nm.hi]);
    }
  });
  drop.addEventListener('mousedown', (e) => e.preventDefault());   // keep the focus in the field
  drop.addEventListener('click', (e) => {
    const o = e.target.closest('[data-opt]');
    if (o) { ftPickOption(nm, nm.opts[Number(o.dataset.opt)]); return; }
    const ask = e.target.closest('[data-ask]');
    if (!ask) return;
    if (ask.dataset.ask === 'yes') ftSaveName(nm, nm.askName, true);
    else {
      nm.ask = null;
      nm.note = 'Try a different name for this person.';
      ftPaintDrop(nm);
      input.focus();
      input.select();
    }
  });
  input.focus();
  input.select();
  if (initial) ftNameOptions(nm);
}

async function ftNameOptions(nm) {
  const v = nm.input.value.trim();
  if (nm.saving || nm.ask) return;   // a save or the same-person question has the box
  const seq = ++nm.seq;
  if (!v) { nm.opts = []; ftPaintDrop(nm); return; }
  let list = [];
  try {
    const qs = new URLSearchParams({ filter: 'named', q: v, sort: 'name', limit: '5', withEmpty: '1' });
    list = ((await ftApi(`/api/faces/people?${qs}`, { background: true })).people || []).filter(p => p.id !== nm.id);
  } catch {}
  if (seq !== nm.seq || FT.naming !== nm) return;
  const same = (x) => x && x.trim().toLowerCase() === v.toLowerCase();
  // An exact match, or the current name unchanged: no 'new name' option.
  const exact = list.some(p => same(p.name)) || (nm.initial && v === nm.initial.trim());
  nm.opts = list.map(p => ({ person: p })).concat(exact ? [] : [{ name: v }]);
  nm.optsFor = v;
  nm.hi = 0;
  nm.ask = null;
  ftPaintDrop(nm);
}

function ftPaintDrop(nm) {
  const d = nm.drop;
  if (nm.ask) {
    const me = nm.me || (FT.person && FT.person.id === nm.id ? FT.person : FT.people.find(p => p.id === nm.id)) || {};
    d.className = 'ft-ask';
    d.setAttribute('role', 'dialog');
    d.setAttribute('aria-label', 'Same person?');
    d.innerHTML = `
      <div class="ft-ask-faces">${ftCropImg(me.coverUrl)}<span aria-hidden="true">+</span>${ftCropImg(nm.ask.coverUrl)}</div>
      <p><b>${ftEsc(nm.ask.name)}</b> is already in Faces. Same person?</p>
      <div class="ft-ask-acts"><button class="ft-btn" type="button" data-ask="yes">Yes, put them together</button>
        <button class="ft-btn ghost" type="button" data-ask="no">No, someone else</button></div>`;
    d.hidden = false;
    d.querySelector('[data-ask="yes"]').focus();
    return;
  }
  d.className = 'ft-drop';
  d.setAttribute('role', 'listbox');
  d.setAttribute('aria-label', 'Names');
  const items = nm.opts.map((o, i) => o.person
    ? `<button class="ft-opt${i === nm.hi ? ' hi' : ''}" type="button" role="option" aria-selected="${i === nm.hi}" data-opt="${i}">${ftCropImg(o.person.coverUrl)}${ftEsc(o.person.name)}<span>${ftPlural(o.person.files, 'file', 'files')}</span></button>`
    : `<button class="ft-opt${i === nm.hi ? ' hi' : ''}" type="button" role="option" aria-selected="${i === nm.hi}" data-opt="${i}"><span class="ft-plus" aria-hidden="true">+</span>${nm.newLabel ? nm.newLabel(ftEsc(o.name)) : nm.initial ? `Rename to "${ftEsc(o.name)}"` : `New person called "${ftEsc(o.name)}"`}</button>`).join('');
  d.innerHTML = (nm.note ? `<div class="ft-drop-note">${nm.note}</div>` : '') + items;
  d.hidden = !items && !nm.note;
}

/** The person picked is the one this pair compares with: that is a Yes. @returns true when handled */
function ftPairSame(nm, personId) {
  if (nm.pairWith == null || personId !== nm.pairWith || !nm.onSame) return false;
  ftCloseNaming();
  nm.onSame();
  return true;
}

function ftPickOption(nm, o) {
  if (!o) return;
  if (o.person && ftPairSame(nm, o.person.id)) return;
  // A picker (add faces to someone): an existing person is simply the answer.
  if (o.person && nm.pickPerson) { ftCloseNaming(); nm.pickPerson(o.person); return; }
  // A name with no faces yet (one a people pack brought in): naming takes it over, nothing to ask.
  if (o.person && !o.person.files && o.person.name) { ftSaveName(nm, o.person.name); return; }
  if (o.person) { nm.seq++; nm.ask = o.person; nm.askName = o.person.name; ftPaintDrop(nm); return; }
  ftSaveName(nm, o.name);
}

async function ftSaveName(nm, name, mergeIfTaken = false) {
  nm.seq++;   // suggestions still on their way must not paint over what comes next
  nm.saving = true;
  let p;
  try {
    p = nm.save ? await nm.save(name, mergeIfTaken)
      : await ftApi(`/api/faces/people/${nm.id}`, { method: 'POST', json: mergeIfTaken ? { name, mergeIfTaken: true } : { name } });
  } catch (err) {
    nm.saving = false;
    if (err.code === 'NAME_TAKEN' && err.data && err.data.other) {
      if (FT.naming !== nm) return;
      if (ftPairSame(nm, err.data.other.id)) return;
      nm.ask = err.data.other;
      nm.askName = err.data.other.name || name;
      ftPaintDrop(nm);
      return;
    }
    facesToastError(err);
    return;
  }
  if (FT.naming !== nm) return;
  ftCloseNaming();
  if (nm.id != null) FT.faces.delete(nm.id);
  if (p && p.id != null) FT.faces.delete(p.id);
  if (mergeIfTaken && nm.pairWith == null) showToast(ftTogether(p));   // pairs say it with an Open button
  if (nm.onDone) nm.onDone(p, { merged: mergeIfTaken });
}

function ftCloseNaming() {
  const nm = FT.naming;
  if (!nm) return;
  FT.naming = null;
  nm.drop.remove();
  nm.host.classList.remove('ft-naming');
  const hadFocus = nm.host.contains(document.activeElement);
  const pairEl = nm.host.closest ? nm.host.closest('#ftReview .ft-pair') : null;
  if (nm.input.isConnected) nm.input.replaceWith(nm.replaced);
  if (nm.inGrid && FT.gridDirty) ftPaintGrid();
  if (FT.reviewDirty) ftPaintReview({ refocus: hadFocus, pairEl });
  if (nm.onClose) nm.onClose();
}

/* ── Selection, merge, hide ────────────────────────────────────────────── */

function ftToggleSel(id, { range = false } = {}) {
  const ids = FT.people.map(p => p.id);
  const byId = new Map(FT.people.map(p => [p.id, p]));
  if (FT.pin && !byId.has(FT.pin.id)) byId.set(FT.pin.id, FT.pin);
  if (range && FT.anchor != null && ids.includes(FT.anchor) && ids.includes(id)) {
    const [a, b] = [ids.indexOf(FT.anchor), ids.indexOf(id)].sort((x, y) => x - y);
    for (let i = a; i <= b; i++) FT.sel.set(ids[i], byId.get(ids[i]));
  } else if (FT.sel.has(id)) FT.sel.delete(id);
  else FT.sel.set(id, byId.get(id));
  FT.anchor = id;
  ftPaintGrid();
  ftPaintSelBar();
}

function ftClearSel() {
  FT.sel.clear();
  FT.anchor = null;
  ftPaintGrid();
  ftPaintSelBar();
}

/** The person a merge keeps: a named one, else the one with the most files. */
function ftMergeTarget(list) {
  const by = (a, b) => (b.files || 0) - (a.files || 0);
  const named = list.filter(p => p && p.name).sort(by);
  return named[0] || list.filter(Boolean).sort(by)[0];
}

function ftPaintSelBar() {
  let bar = document.getElementById('ftSelBar');
  const show = ftOnTab() && FT.mode === 'people' && FT.personId == null && facesReady() && FT.sel.size > 0;
  if (!show) { if (bar) bar.classList.remove('visible'); return; }
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'ftSelBar';
    bar.className = 'ft-selbar';
    bar.setAttribute('role', 'toolbar');
    bar.setAttribute('aria-label', 'Selected people');
    document.body.appendChild(bar);
    bar.addEventListener('click', ftSelBarClick);
  }
  const list = [...FT.sel.values()];
  const n = list.length;
  const target = ftMergeTarget(list);
  const allHidden = list.every(p => p && p.hidden);
  bar.innerHTML = `
    <b>${ftPlural(n, 'person', 'people')} selected</b>
    ${n >= 2 ? `<button class="ft-sbtn primary" type="button" data-ft-sel="merge">${target && target.name ? `Merge into <span class="ft-pm-name">${ftEsc(target.name)}</span>` : 'Merge into one person'}</button>` : ''}
    <button class="ft-sbtn" type="button" data-ft-sel="${allHidden ? 'unhide' : 'hide'}">${allHidden ? 'Unhide' : 'Hide'}</button>
    <button class="ft-sbtn" type="button" data-ft-sel="notface">Not a face</button>
    <button class="ft-sbtn quiet" type="button" data-ft-sel="clear">Clear</button>`;
  bar.classList.add('visible');
}

async function ftSelBarClick(e) {
  const b = e.target.closest('[data-ft-sel]');
  if (!b) return;
  const act = b.dataset.ftSel;
  if (act === 'clear') { ftClearSel(); return; }
  const list = [...FT.sel.values()].filter(Boolean);
  if (act === 'notface') {
    if (!await ftNotAFace(list)) return;
    FT.sel.clear();
    ftUnpin();
    ftPaintSelBar();
    ftLoadPeople();
    ftLoadReview();
    return;
  }
  if (act === 'merge') {
    if (list.length > 50) { showToast('Merge up to 50 people at a time.'); return; }
    const target = ftMergeTarget(list);
    b.disabled = true;
    let merged;
    try {
      merged = await ftApi('/api/faces/people/merge', { method: 'POST', json: { ids: list.map(p => p.id), into: target.id } });
    } catch (err) { facesToastError(err); b.disabled = false; return; }
    list.forEach(p => FT.faces.delete(p.id));
    FT.sel.clear();
    showToast(ftTogether(merged));
    ftPaintSelBar();
    ftLoadReview();
    ftUnpin();
    await ftLoadPeople();
    const id = merged && merged.id != null ? merged.id : target.id;
    const tile = ftRevealTile(id, merged);
    // No one had a name: ask for one now, while the person is in front of
    // them, rather than leaving a new "Not named yet" somewhere in the grid.
    if (!target.name && tile && !FT.naming) {
      ftAskName({
        box: tile, crop: tile.querySelector('.ft-thumb'), id, me: merged, inGrid: true,
        onDone: (p, how) => ftNamedAfterMerge(p || merged, how),
        focusBack: () => document.querySelector(`#ftGrid .ft-tile[data-person="${id}"]`),
      });
    }
    return;
  }
  const ids = list.map(p => p.id);
  // Cleared only once it worked (a failure keeps the selection, as before).
  if (!await ftSetHidden(ids, act === 'hide')) return;
  FT.sel.clear();
  ftUnpin();
  ftPaintSelBar();
  ftLoadPeople();
  ftHiddenToast(ids, act === 'hide');
}

/** "Hid 2 people..." with Undo, or "back in Everyone". */
function ftHiddenToast(ids, hidden) {
  if (hidden) {
    showUndoToast(`Hid ${ftPlural(ids.length, 'person', 'people')}. You can find them under Hidden.`, async () => {
      await ftSetHidden(ids, false);
      ftLoadPeople();
    }, 8000);
  } else showToast(`${ftPlural(ids.length, 'person is', 'people are')} back in Everyone.`);
}

async function ftSetHidden(ids, hidden) {
  try {
    for (const id of ids) await ftApi(`/api/faces/people/${id}`, { method: 'POST', json: { hidden } });
    return true;
  } catch (err) { facesToastError(err); ftLoadPeople(); return false; }
}

/* ── After a merge: keep the person in view, ask who it is ────────────── */

/**
 * Scroll person `id`'s tile into view and flash it. A person the list no
 * longer has (the filter hides them now, or they sit past the loaded page)
 * stays pinned at the front of the grid until the view changes (filter, sort,
 * search, leaving the tab), so what was just done never seems to vanish.
 * @returns {Element|null} the tile
 */
function ftRevealTile(id, person) {
  const grid = document.getElementById('ftGrid');
  if (!grid) return null;
  if (!FT.people.some(p => p.id === id)) {
    if (person && person.id === id) { FT.pin = person; ftPaintGrid(); }
  } else if (FT.pin && FT.pin.id === id) {
    FT.pin = null;
    ftPaintGrid();
  }
  const tile = grid.querySelector(`.ft-tile[data-person="${id}"]`);
  if (!tile) return null;
  tile.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  tile.classList.remove('ft-flash');
  void tile.offsetWidth;   // restart the animation
  tile.classList.add('ft-flash');
  return tile;
}

/** The view changed: a pinned person goes back to following the filter. */
function ftUnpin() {
  FT.pin = null;
}

/**
 * Is the kept person still someone to show? Gone (merged away, Not a face,
 * emptied) or hidden outside the Hidden view: let go of them. Otherwise
 * refresh their numbers.
 */
async function ftCheckPin() {
  const id = FT.pin && FT.pin.id;
  if (id == null) return;
  let p = null;
  try { p = await ftApi(`/api/faces/people/${id}`, { background: true }); } catch { p = null; }
  if (!FT.pin || FT.pin.id !== id) return;
  FT.pin = p && (!p.hidden || FT.filter === 'hidden') ? { ...FT.pin, ...p } : null;
  ftPaintGrid();
}

/** Put the focus back on `el` unless the person has already moved it elsewhere. */
function ftRefocus(el) {
  const a = document.activeElement;
  if (el && el.isConnected && (!a || a === document.body)) el.focus({ preventScroll: true });
}

/**
 * "Who is this?": a small dialog beside a face crop, holding the usual name
 * field (suggestions, "already in Faces. Same person?") and Skip for now.
 * Skip, Esc or a click elsewhere leaves the person unnamed. `box` is the
 * positioned element the dialog lives in (a tile, the person header).
 */
function ftAskName({ box, crop, id, me, inGrid = false, onDone, focusBack }) {
  if (!box || !crop) return;
  const pop = document.createElement('div');
  pop.className = 'ft-whois';
  pop.setAttribute('role', 'dialog');
  pop.setAttribute('aria-label', 'Who is this?');
  pop.innerHTML = `
    <div class="ft-whois-title">Who is this?</div>
    <span class="ft-whois-slot"></span>
    <div class="ft-whois-acts"><button class="ft-btn ghost" type="button" data-whois-skip>Skip for now</button></div>`;
  box.appendChild(pop);
  box.classList.add('ft-asking');

  // Beside the crop where there is room, else on its other side, else under it.
  const b = box.getBoundingClientRect();
  const c = crop.getBoundingClientRect();
  const w = pop.offsetWidth;
  let left = c.right + 8;
  let top = c.top;
  if (left + w > innerWidth - 8) left = c.left - 8 - w;
  if (left < 8) { left = c.left; top = c.bottom + 8; }
  left = Math.max(8, Math.min(left, innerWidth - w - 8));
  pop.style.left = `${left - b.left}px`;
  pop.style.top = `${top - b.top}px`;

  // Clicks in here are not clicks on the tile (which would open the person).
  pop.addEventListener('click', (e) => {
    e.stopPropagation();
    if (e.target.closest('[data-whois-skip]')) ftCloseNaming();
  });
  pop.addEventListener('contextmenu', (e) => e.stopPropagation());
  pop.addEventListener('keydown', (e) => e.stopPropagation());

  ftStartNaming({
    host: pop, anchor: pop.querySelector('.ft-whois-slot'), id, me, inGrid, onDone,
    onClose: () => {
      pop.remove();
      box.classList.remove('ft-asking');
      if (focusBack) ftRefocus(focusBack());
    },
  });
}

/** A merged person just got a name in the grid: show where they are now. */
async function ftNamedAfterMerge(p, how = {}) {
  ftLoadReview();
  await ftLoadPeople();
  if (!p || p.id == null) return;
  const shown = FT.people.some(x => x.id === p.id);
  ftRefocus(ftRevealTile(p.id, p));
  if (how.merged || !p.name) return;   // "Put together under ..." already said it
  let msg = ftPrivate() ? 'Name saved.' : `Saved as ${p.name}.`;
  if (!shown) msg += FT.filter === 'unnamed' ? ' They now show under Named.' : ' They stay here until you change the view.';
  showToast(msg);
}

/* ── Person page ───────────────────────────────────────────────────────── */

/**
 * Open a person's page (from a tile, a chip menu, "Often seen with").
 * fromStudio {id, name}: opened from that studio's page; the breadcrumb goes back there.
 */
function facesOpenPerson(id, { fromStudio = null } = {}) {
  // The Faces tab is hidden (player-lib/tab-visibility.js): stay put.
  if (!ftOnTab() && typeof vaultTabBlocked === 'function' && vaultTabBlocked('faces')) return;
  FT.fromStudio = fromStudio;
  ftCloseNaming();
  ftUnpin();
  ftClosePops();
  ftFlipStop();
  if (FT.mode !== 'people') {
    // A person opened from a studio: the switch follows.
    if (typeof studiosReset === 'function') studiosReset();
    FT.mode = 'people';
    try { localStorage.setItem('vaultFacesMode', 'people'); } catch {}
  }
  // A selection belongs to the grid it was made in: none comes along.
  if (typeof selectedIds !== 'undefined' && selectedIds.size && typeof clearSelection === 'function') clearSelection();
  FT.personId = Number(id);
  FT.detailsOpen = false;   // a new page starts folded again (short windows)
  FT.might = null;         // a fresh look every time the page opens
  FT.check = null;
  FT.person = null;
  FT.kind = 'all';
  FT.fileIds = [];
  FT.fileInfo = {};
  if (!ftOnTab()) { switchTab('faces'); return; }
  ftApplyMode();
  ftPaintSelBar();
  ftRenderPerson();
  applyFilters();
  if (typeof scrollLibraryToTop === 'function') scrollLibraryToTop();
}

function ftClosePerson() {
  if (typeof selectedIds !== 'undefined' && selectedIds.size && typeof clearSelection === 'function') clearSelection();
  ftCloseNaming();
  ftClosePops();
  FT.fromStudio = null;
  FT.personId = null;
  FT.person = null;
  FT.fileIds = null;
  FT.fileInfo = {};
  ftApplyMode();
  ftRenderHome();
  applyFilters();
  if (typeof renderSelectionBar === 'function') renderSelectionBar();   // files are not showing any more
}

function ftRenderPerson() {
  const view = ftView();
  if (!view) return;
  if (!ftOn()) { ftRenderHome(); return; }
  view.innerHTML = '<div class="ft-person" id="ftPerson"></div>';
  ftPaintPerson();
  ftLoadPerson();
}

async function ftLoadPerson() {
  const id = FT.personId;
  const seq = ++FT.filesSeq;
  let person, files;
  FT.filesReady = (async () => {
    try {
      [person, files] = await Promise.all([
        ftApi(`/api/faces/people/${id}`),
        ftApi(`/api/faces/people/${id}/files?kind=${FT.kind}`),
      ]);
    } catch (err) {
      if (seq !== FT.filesSeq) return;
      if (err.status === 404) { showToast('That person is no longer in Faces.'); ftClosePerson(); return; }
      facesToastError(err);
      return;
    }
    if (seq !== FT.filesSeq || FT.personId !== id) return;
    FT.person = person;
    if (typeof renderSelectionBar === 'function') renderSelectionBar();   // "Remove selected from <name>"
    if (!FT.counts) ftLoadPeople();   // the header's people count (opened straight into a person)
    // People only: "Might also be", "Check faces" and names in files need face search.
    if (!ftLite()) {
      if (!FT.might || FT.might.personId !== id) ftLoadMight();
      if (!FT.check || FT.check.personId !== id) ftLoadCheck();
      if (!FT.namedAlso || FT.namedAlso.personId !== id) ftLoadNamedAlso(id);
    }
    FT.fileIds = (files.ids || []);
    FT.fileInfo = files.files || {};
    ftPaintPerson();
    ftWantPackPeople([person], () => { if (FT.person === person) ftPaintPerson(); });
    await applyFilters();
  })();
  return FT.filesReady;
}

async function ftLoadFiles() {
  const id = FT.personId;
  const seq = ++FT.filesSeq;
  FT.filesReady = (async () => {
    let files;
    try { files = await ftApi(`/api/faces/people/${id}/files?kind=${FT.kind}`); }
    catch (err) { facesToastError(err); return; }
    if (seq !== FT.filesSeq || FT.personId !== id) return;
    FT.fileIds = (files.ids || []);
    FT.fileInfo = files.files || {};
    await applyFilters();
  })();
  return FT.filesReady;
}

/** "← Faces", or "← <studio>" when the page was opened from a studio's page. */
function ftBackBtnHtml() {
  const s = FT.fromStudio;
  if (s && s.id != null) {
    return `<button class="ft-back" type="button" data-ft-backstudio="${Number(s.id)}" title="Back to this studio">${facesIcon('chev-left') || '←'} <span class="ft-pm-name">${ftEsc(s.name)}</span></button>`;
  }
  return `<button class="ft-back" type="button" data-ft-home>${facesIcon('chev-left') || '←'} Faces</button>`;
}

function ftPaintPerson() {
  const host = document.getElementById('ftPerson');
  if (!host) return;
  const p = FT.person;
  if (!p) {
    host.innerHTML = `<div class="ft-crumb">${ftBackBtnHtml()}</div>`;
    return;
  }
  const name = ftName(p);
  // "5 files · 2 videos · 3 photos · 50 s on screen"
  const stats = [ftPlural(p.files, 'file', 'files')];
  if (p.videos) stats.push(ftPlural(p.videos, 'video', 'videos'));
  if (p.photos) stats.push(ftPlural(p.photos, 'photo', 'photos'));
  const t = p.videos ? ftScreenShort(p.screenS) : '';
  if (t) stats.push(`${t} on screen`);
  const withRows = (p.oftenWith || []).map(o => `<button class="ft-wrow" type="button" data-ft-open="${o.id}" ${ftWithLabel(o)}>${ftCropImg(o.coverUrl)}<span class="${o.name ? 'ft-mini-name' : 'ft-mini-name ft-muted'}">${o.name ? ftEsc(o.name) : 'Not named yet'}</span><span class="ft-wn" title="Files together">${Number(o.shared).toLocaleString()}</span></button>`).join('');
  const seg = [['all', 'All', p.files], ['video', 'Videos', p.videos], ['photo', 'Photos', p.photos]];
  const extra = `${ftDetailsHtml(p)}
    ${withRows ? `<div class="ft-with"><h2>Often seen with</h2><div class="ft-wlist">${withRows}</div></div>` : ''}`;
  host.innerHTML = `
    <div class="ft-crumb">${ftBackBtnHtml()}<span class="ft-sep">/</span>
      <b class="ft-crumb-name${name ? '' : ' ft-muted'}">${name ? ftEsc(name) : 'Not named yet'}</b>${p.hidden ? '<span class="ft-tag">Hidden</span>' : ''}</div>
    <aside class="ft-head ft-side" aria-label="Profile">
      <div class="ft-info">
        ${ftLite() ? `<div class="ft-cover">${ftCropImg(p.coverUrl)}</div>`
          : `<button class="ft-cover" type="button" data-ft-cover aria-haspopup="dialog" aria-label="Change photo">${ftCropImg(p.coverUrl)}<span class="ft-cover-cap">Change photo</span></button>`}
        <div class="ft-title" id="ftTitle">
          ${name ? `<h1>${ftEsc(name)}</h1>` : '<h1 class="ft-muted">Not named yet</h1>'}
          <button class="ft-icon-btn" type="button" data-ft-rename aria-label="${name ? 'Rename' : 'Add a name'}" title="${name ? 'Rename' : 'Add a name'}"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" style="stroke: var(--text-secondary)" stroke-width="2" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16z"></path></svg></button>
          <button class="ft-icon-btn ft-favbtn${p.favorite ? ' on' : ''}" type="button" data-ft-fav aria-pressed="${!!p.favorite}" aria-label="Favorite" title="${p.favorite ? 'Remove from favorites' : 'Add to favorites'}">${facesIcon('star', 'ft-favico') || '★'}</button>
        </div>
        <div class="ft-stats"><span class="ft-stats-full">${ftEsc(stats.join(' · '))}</span><span class="ft-stats-short" title="${ftEsc(stats.join(' · '))}" aria-label="${ftEsc(stats.join(' · '))}">${ftEsc([stats[0], ...(t ? [`${t} on screen`] : [])].join(' · '))}</span></div>
        ${ftFromPack(p) ? FT_FROM_PACK_HTML : ''}
        ${ftPackNamedHtml(p)}
        ${ftLite() ? ftLiteLineHtml() : ''}
        <div class="ft-named-also" id="ftNamedAlso"${ftNamedAlsoHtml() ? '' : ' hidden'}>${ftNamedAlsoHtml()}</div>
        <div class="ft-acts">
          <button class="ft-btn ft-btn-md" type="button" data-ft-play="0">${facesIcon('play', 'ft-bico') || '▶'} Play all</button>
          <button class="ft-btn ghost ft-btn-md ft-dots" type="button" data-ft-play="1" aria-label="Shuffle" title="Shuffle">${facesIcon('shuffle') || 'Shuffle'}</button>
          <button class="ft-btn ghost ft-btn-md ft-dots" type="button" data-ft-more aria-haspopup="menu" aria-label="More actions" title="More actions">${facesIcon('more') || '⋯'}</button>
        </div>
      </div>
      <div class="ft-side-more">${extra}</div>
    </aside>
    <div class="ft-reviews">
      <section class="ft-might ft-tochk" id="ftCheck" aria-label="Check faces" hidden></section>
      <section class="ft-might" id="ftMight" aria-label="Might also be" hidden></section>
    </div>
    <div class="ft-ptools">
      <div class="ft-seg" role="group" aria-label="Show">${seg.map(([k, label, n]) =>
        `<button type="button" class="${FT.kind === k ? 'on' : ''}" data-ft-kind="${k}" aria-pressed="${FT.kind === k}">${label} ${Number(n || 0).toLocaleString()}</button>`).join('')}</div>
      ${ftSizeHtml('ftFileSize', 'files', 'Tile size')}
    </div>`;
  ftPaintCheck();
  ftPaintMight();
  ftFitSide();
  // "Might also be" arrives (or changes) after the files: when it moves the
  // grid's top edge, the pages grid re-lays so it still fits the window.
  if (typeof ResizeObserver === 'function') {
    if (ftSideRO) ftSideRO.disconnect();
    ftSideRO = new ResizeObserver(() => { ftFoldSoon(); if (typeof relayoutLibrary === 'function') relayoutLibrary(false); });
    host.querySelectorAll('#ftCheck, #ftMight, .ft-side').forEach(el => ftSideRO.observe(el));
  }
}
let ftSideRO = null;

/* ── Person page layout: the profile column ────────────────────────────── */

const FT_SIDE_BREAK = 1100;   // under this the column sits on top (css/faces-tab.css)

/**
 * The profile column sticks under the header and never reaches past the
 * bottom of the window (its lower part scrolls inside instead), so a pages
 * grid beside it still fits the screen. Then the files grid re-lays.
 */
function ftFitSide() {
  const side = document.querySelector('#ftPerson .ft-side');
  const main = document.getElementById('mainContainer');
  if (!side || !main) return;
  if (innerWidth < FT_SIDE_BREAK) {
    side.style.maxHeight = '';
  } else {
    const header = document.querySelector('.header');
    const headH = header ? Math.round(header.getBoundingClientRect().height) : 0;
    main.style.setProperty('--ft-stick', `${headH + 12}px`);
    // Where the column starts in the page (under the breadcrumb), stuck or not.
    const crumb = document.querySelector('#ftPerson .ft-crumb');
    const top = crumb ? crumb.getBoundingClientRect().bottom + scrollY + 12 : side.getBoundingClientRect().top + scrollY;
    side.style.maxHeight = `${Math.max(240, innerHeight - top - 16)}px`;
  }
  ftApplyFold();
  requestAnimationFrame(() => { if (typeof relayoutLibrary === 'function') relayoutLibrary(false); });
}

window.addEventListener('resize', () => { if (ftOnTab() && FT.personId != null) ftFitSide(); });

/**
 * Short windows: the photo keeps its size and the column folds instead, in
 * this order (each level keeps the folds before it):
 *   1  "Often seen with" becomes a row of small faces
 *   2  Details folds to one "Details · N of 6 filled" line
 *   3  the photo moves beside the name, smaller
 * Only past level 3 does the column scroll (its lower part, under the buttons).
 * heights[i] is the column's natural height at level i; the first level
 * that fits `avail` wins.
 */
function ftFoldLevel(avail, heights) {
  for (let i = 0; i < heights.length; i++) if (heights[i] <= avail) return i;
  return Math.max(0, heights.length - 1);
}

const FT_FOLDS = ['ft-fold-seen', 'ft-fold-details', 'ft-fold-photo'];
function ftSetFold(side, level) {
  FT_FOLDS.forEach((c, i) => side.classList.toggle(c, level > i));
  side.dataset.fold = String(level);
}

/**
 * Measure the column at each fold level and keep the first that fits. The
 * measuring happens on a hidden copy, so nothing the user is focused on (an
 * open field, the Details line) is hidden for a moment and loses focus.
 */
function ftApplyFold() {
  const side = document.querySelector('#ftPerson .ft-side');
  if (!side) return;
  // A field being edited keeps Details open too, so it never folds away under the typing.
  side.classList.toggle('ft-dopen', !!FT.detailsOpen || !!side.querySelector('.ft-dediting'));
  if (innerWidth < FT_SIDE_BREAK || !side.style.maxHeight) { ftSetFold(side, 0); return; }
  const avail = parseFloat(side.style.maxHeight);
  const probe = side.cloneNode(true);
  probe.querySelectorAll('[id]').forEach(el => el.removeAttribute('id'));
  probe.removeAttribute('aria-label');
  probe.setAttribute('aria-hidden', 'true');
  probe.inert = true;
  Object.assign(probe.style, { position: 'absolute', left: '0', top: '0', width: `${side.offsetWidth}px`, maxHeight: 'none', visibility: 'hidden', pointerEvents: 'none' });
  side.parentNode.appendChild(probe);
  const heights = [];
  for (let i = 0; i <= FT_FOLDS.length; i++) { ftSetFold(probe, i); heights.push(probe.offsetHeight); }
  probe.remove();
  ftSetFold(side, ftFoldLevel(avail, heights));
}

let ftFoldRaf = 0;
function ftFoldSoon() {
  if (ftFoldRaf) return;
  ftFoldRaf = requestAnimationFrame(() => { ftFoldRaf = 0; if (ftOnTab() && FT.personId != null) ftApplyFold(); });
}

/** "Often seen with" rows: the name and count for tooltips and screen readers (the small-faces fold shows no text). */
function ftWithLabel(o) {
  const n = Number(o.shared) || 0;
  const label = `${o.name || 'Not named yet'}, ${n.toLocaleString()} ${n === 1 ? 'file' : 'files'} together`;
  return `aria-label="${ftEsc(label)}"${ftPrivate() ? '' : ` title="${ftEsc(label)}"`}`;
}

/* ── Person page: Details on the column, each row edited in place ─────── */

const FT_DETAILS = [
  { key: 'aka', label: 'Other names', add: 'Add other names' },
  { key: 'studio', label: 'Studio', add: 'Add to a studio' },   // the studio picker, not a field
  { key: 'years', label: 'Years active', add: 'Add years' },
  { key: 'born', label: 'Born', add: 'Add a birth date' },
  { key: 'measure', label: 'Measurements', add: 'Add measurements' },
  { key: 'links', label: 'Links', add: 'Add a link' },
  { key: 'desc', label: 'Description', add: 'Add a description' },
  { key: 'notes', label: 'Notes', add: 'Add a note (only for you)' },
];

/** Born as typed: '' when it is fine (empty, 1961, 1961-08 or 1961-08-04), else the sentence to show. */
function ftBornError(born) {
  born = String(born || '').trim();
  if (!born) return '';
  const m = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/.exec(born);
  const ok = m && Number(m[1]) >= 1800 && Number(m[1]) <= 2100 && (!m[2] || (Number(m[2]) >= 1 && Number(m[2]) <= 12))
    && (!m[3] || (Number(m[3]) >= 1 && Number(m[3]) <= new Date(Number(m[1]), Number(m[2]), 0).getDate()));
  return ok ? '' : 'Born needs to look like 1961, 1961-08 or 1961-08-04.';
}

/** Saved links (one per line, or a list) as a list. */
const ftLinkLines = (urls) => (Array.isArray(urls) ? urls : String(urls || '').split(/\s*\n\s*/)).map(u => String(u).trim()).filter(Boolean);

/** A Details field as the person has it now, in the shape a save sends. */
function ftDetailNow(p, key) {
  switch (key) {
    case 'aka': return { aliases: stAliasList(p) };
    case 'studio': return { studios: (p.studios || []).map(s => s.id) };
    case 'years': return { yearStart: p.yearStart ?? null, yearEnd: p.yearEnd ?? null };
    case 'born': return { born: p.born || null };
    case 'measure': return { measurements: p.measurements || '' };
    case 'links': return { urls: ftLinkLines(p.urls) };
    case 'desc': return { description: p.description || '' };
    case 'notes': return { notes: p.notes || '' };
  }
  return {};
}
const ftDetailFilled = (p, key) => Object.values(ftDetailNow(p, key)).some(v => (Array.isArray(v) ? v.length > 0 : v != null && v !== ''));
const ftDetailCount = (p) => `· ${FT_DETAILS.filter(d => ftDetailFilled(p, d.key)).length} of ${FT_DETAILS.length} filled`;

function ftDetailValueHtml(p, key) {
  switch (key) {
    case 'aka': {
      const list = stAliasList(p);
      return list.length ? `<span class="ft-dchips">${list.map(a => `<span class="ft-dchip">${ftEsc(a)}</span>`).join('')}</span>` : '';
    }
    case 'years': return ftEsc(stYears(p.yearStart, p.yearEnd));
    case 'born': return p.born ? ftEsc(stBorn(p.born)) : '';
    case 'measure': return p.measurements ? ftEsc(p.measurements) : '';
    case 'links': return stLinksHtml(p.urls);
    case 'desc': return p.description ? `<span class="ft-dtext">${ftEsc(p.description)}</span>` : '';
    case 'notes': return p.notes ? `<span class="ft-dtext">${ftEsc(p.notes)}</span>` : '';
  }
  return '';
}

/**
 * One row: a button that opens its field, or (links set) a row of links with
 * its own pencil. Studio opens the studio picker (studios.js answers
 * data-st-addto); its chips keep their own buttons (years, remove).
 */
function ftDetailRowHtml(p, d) {
  const pen = facesIcon('edit', 'ft-dpen-ico');
  if (d.key === 'studio') {
    const chips = typeof stPersonChipsHtml === 'function' ? stPersonChipsHtml(p) : '';
    const plus = facesIcon('plus', 'ft-dpen-ico') || '+';
    if (chips) {
      return `<div class="ft-drow ft-drow-studio" data-ft-drow="studio"><span class="ft-dk">${d.label}</span><span class="ft-dv st-chips-row">${chips}</span><button class="ft-dpen" type="button" data-st-addto aria-label="Add to a studio" title="Add to a studio">${plus}</button></div>`;
    }
    return `<button class="ft-drow" type="button" data-ft-drow="studio" data-st-addto aria-haspopup="dialog"><span class="ft-dk">${d.label}</span><span class="ft-dv ft-dadd">${d.add}</span><span class="ft-dpen" aria-hidden="true">${plus}</span></button>`;
  }
  const val = ftDetailValueHtml(p, d.key);
  if (d.key === 'links' && val) {
    return `<div class="ft-drow ft-drow-links" data-ft-drow="links"><span class="ft-dk">${d.label}</span><span class="ft-dv ft-dlinks">${val}</span><button class="ft-dpen" type="button" data-ft-dedit="links" aria-label="Edit links" title="Edit links">${pen}</button></div>`;
  }
  return `<button class="ft-drow" type="button" data-ft-drow="${d.key}" data-ft-dedit="${d.key}"><span class="ft-dk">${d.label}</span>${val
    ? `<span class="ft-dv">${val}</span>` : `<span class="ft-dv ft-dadd">${d.add}</span>`}<span class="ft-dpen" aria-hidden="true">${pen}</span></button>`;
}

function ftDetailsHtml(p) {
  return `<section class="ft-details" aria-label="Details">
    <h2 class="ft-dhead">Details</h2>
    <button class="ft-dfold" type="button" data-ft-dfold aria-expanded="${!!FT.detailsOpen}"><span>Details <span class="ft-dcount">${ftDetailCount(p)}</span></span>${facesIcon('chevron', 'ft-dchev')}</button>
    <div class="ft-drows">${FT_DETAILS.map(d => ftDetailRowHtml(p, d)).join('')}</div>
  </section>`;
}

/** The folded Details line (short windows): opened, it stays open until another page. */
function ftToggleDetails() {
  FT.detailsOpen = !FT.detailsOpen;
  document.querySelector('#ftPerson [data-ft-dfold]')?.setAttribute('aria-expanded', String(FT.detailsOpen));
  ftApplyFold();
}

/** Turn one Details row into its field, right there. Enter or a click away saves, Esc puts it back. */
function ftStartDetailEdit(key) {
  const p = FT.person;
  const d = FT_DETAILS.find(x => x.key === key);
  const row = document.querySelector(`#ftPerson .ft-drow[data-ft-drow="${key}"]:not(.ft-dediting)`);
  if (!p || !d || !row) return;
  // A field that could not save stays open: fix it (or Esc) first.
  const stuck = document.querySelector('#ftPerson .ft-dediting.ft-dhaserr');
  if (stuck) { stuck.querySelector('.ft-din')?.focus(); return; }
  const v = ftDetailNow(p, key);
  const id = `ftD_${key}`;
  const area = (val, ph, rows, pm) => `<textarea class="ft-din m-field${pm ? ' st-pm-field' : ''}" id="${id}" rows="${rows}" placeholder="${ph}">${ftEsc(val)}</textarea>`;
  const lines = 'Enter saves, Shift+Enter adds a line, Esc cancels.';
  let field, hint = 'Enter saves, Esc cancels.';
  switch (key) {
    case 'aka': field = `<input class="ft-din m-field st-pm-field" id="${id}" type="text" data-st-aliases placeholder="${ST_ALIAS_PH}" value="${ftEsc(stAliasText(p))}">`; hint = `Separate names with commas. ${hint}`; break;
    case 'years': field = `<span class="ft-dyears"><input class="ft-din m-field" id="${id}" type="text" inputmode="numeric" maxlength="4" placeholder="Year" value="${v.yearStart ?? ''}"><span class="ft-dto">to</span><input class="ft-din m-field" id="${id}b" type="text" inputmode="numeric" maxlength="4" placeholder="Now" aria-label="Last year" value="${v.yearEnd ?? ''}"></span>`; break;
    case 'born': field = `<input class="ft-din m-field" id="${id}" type="text" maxlength="10" placeholder="1961-08-04" value="${ftEsc(v.born || '')}">`; hint = `1961, 1961-08 or 1961-08-04. ${hint}`; break;
    case 'measure': field = `<input class="ft-din m-field st-pm-field" id="${id}" type="text" maxlength="200" placeholder="86-61-89" value="${ftEsc(v.measurements || '')}">`; break;
    case 'links': field = area(v.urls.join('\n'), 'https://', 2, false); hint = `One per line. ${lines}`; break;
    case 'desc': field = area(v.description, '', 3, true); hint = lines; break;
    case 'notes': field = area(v.notes, 'Only you see this', 3, true); hint = lines; break;
    default: return;
  }
  const ed = document.createElement('div');
  ed.className = 'ft-drow ft-dediting';
  ed.dataset.ftDrow = key;
  ed.innerHTML = `<label class="ft-dk" for="${id}">${d.label}</label><div class="ft-dedit">${field}<div class="ft-dhint">${hint}</div><div class="ft-derr" role="alert" hidden></div></div>`;
  row.replaceWith(ed);
  const st = { key, ed, saving: false, done: false };
  ed.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); ftEndDetailEdit(st, true); return; }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); e.stopPropagation(); ftSaveDetail(st, true); }
  });
  ed.addEventListener('focusout', (e) => {
    if (e.relatedTarget && ed.contains(e.relatedTarget)) return;
    // The window losing focus keeps activeElement here: that is not a click away.
    setTimeout(() => { if (!st.done && ed.isConnected && !ed.contains(document.activeElement)) ftSaveDetail(st, false); }, 0);
  });
  const first = ed.querySelector('.ft-din');
  first.focus();
  first.setSelectionRange(first.value.length, first.value.length);
  ftApplyFold();
}

/** Check and save one open Details field; a problem keeps it open with the reason under it. */
async function ftSaveDetail(st, byKey) {
  const p = FT.person;
  const { ed, key } = st;
  if (st.saving || st.done || !p || !ed.isConnected) return;
  const val = (sel) => (ed.querySelector(sel) || {}).value || '';
  const say = (msg) => {
    const err = ed.querySelector('.ft-derr');
    err.textContent = msg;
    err.hidden = !msg;
    ed.classList.toggle('ft-dhaserr', !!msg);
    if (msg) ftApplyFold();
  };
  let patch, bad = '';
  if (key === 'aka') {
    bad = stTextTooLong([val('input')]);
    patch = { aliases: stReadAliases(val('input')) };
  } else if (key === 'years') {
    const y = stReadYears(val('#ftD_years'), val('#ftD_yearsb'));
    bad = y.error || '';
    patch = { yearStart: y.a, yearEnd: y.b };
  } else if (key === 'born') {
    const b = val('input').trim();
    bad = ftBornError(b);
    patch = { born: b || null };
  } else if (key === 'measure') {
    patch = { measurements: val('input').replace(/\s+/g, ' ').trim() };
  } else if (key === 'links') {
    const l = stReadLinks(val('textarea'));
    bad = l.error || stTextTooLong([val('textarea')]);
    patch = { urls: l.list };
  } else {
    bad = stTextTooLong([val('textarea')]);
    patch = key === 'desc' ? { description: val('textarea').trim() } : { notes: val('textarea').trim() };
  }
  if (bad) { say(bad); return; }
  if (JSON.stringify(patch) === JSON.stringify(ftDetailNow(p, key))) { ftEndDetailEdit(st, byKey); return; }
  st.saving = true;
  ed.classList.add('ft-dsaving');
  let r;
  try { r = await ftApi(`/api/faces/people/${p.id}`, { method: 'POST', json: patch }); }
  catch (ex) {
    st.saving = false;
    ed.classList.remove('ft-dsaving');
    if (!ed.isConnected) { facesToastError(ex); return; }
    // The detail checks (BAD_YEARS, BAD_BORN, BAD_URL) answer in plain sentences.
    say((/^BAD_/.test(ex.code || '') && ex.data && ex.data.error) || ex.message || 'Could not save. Try again.');
    return;
  }
  st.saving = false;
  if (FT.personId === p.id && FT.person) ftMergePerson(r);
  ftEndDetailEdit(st, byKey);
}

/** Put the row back (saved or cancelled), showing the person's value now. */
function ftEndDetailEdit(st, refocus) {
  if (st.done) return;
  st.done = true;
  const { ed, key } = st;
  const p = FT.person;
  const d = FT_DETAILS.find(x => x.key === key);
  if (!ed.isConnected || !p || !d) return;
  const had = ed.contains(document.activeElement);
  const tmp = document.createElement('div');
  tmp.innerHTML = ftDetailRowHtml(p, d);
  const row = tmp.firstElementChild;
  ed.replaceWith(row);
  const count = document.querySelector('#ftPerson .ft-dcount');
  if (count) count.textContent = ftDetailCount(p);
  if (refocus || had) (row.matches('button') ? row : row.querySelector('button'))?.focus({ preventScroll: true });
  ftApplyFold();
}

/** A person answer lands on the open page; the extras it may not carry stay. */
function ftMergePerson(p) {
  if (!p || !FT.person) return;
  Object.assign(FT.person, p, {
    oftenWith: p.oftenWith || FT.person.oftenWith,
    studios: p.studios || FT.person.studios,
  });
}

/** Studio chips changed: the person again (details and studios), not their files. */
async function ftReloadPersonDetails() {
  const id = FT.personId;
  if (id == null) return;
  let p;
  try { p = await ftApi(`/api/faces/people/${id}`, { background: true }); } catch (err) { facesToastError(err); return; }
  if (FT.personId !== id || !FT.person) return;
  ftMergePerson(p);
  ftPaintPerson();
}

/** S5: Edit details (name, other names, years, born, measurements, links, description, notes). */
function ftEditDetails() {
  const p = FT.person;
  if (!p || typeof stOverlay !== 'function') return;
  const v = (x) => ftEsc(x == null ? '' : x);
  const ov = stOverlay(`
    <form class="ft-dlg st-dlg st-form st-form-narrow" role="dialog" aria-modal="true" aria-label="Edit details" novalidate>
      <h2>Edit details</h2>
      <div><label class="st-lbl" for="pdName">Name</label><input class="st-in st-pm-field" id="pdName" type="text" maxlength="200" value="${v(p.name)}" placeholder="Not named yet"></div>
      ${stAliasField('pdAka', p, 'Search finds them by any of these.')}
      ${stYearsInputs('pdY1', 'pdY2', p.yearStart, p.yearEnd)}
      <div><label class="st-lbl" for="pdBorn">Born (optional)</label><input class="st-in" id="pdBorn" type="text" maxlength="10" value="${v(p.born)}" placeholder="1961-08-04, 1961-08 or 1961"></div>
      <div><label class="st-lbl" for="pdMeasure">Measurements (optional)</label><input class="st-in st-pm-field" id="pdMeasure" type="text" maxlength="200" value="${v(p.measurements)}" placeholder="86-61-89"></div>
      ${stLinksField('pdLinks', p.urls, 'Links')}
      <div><label class="st-lbl" for="pdDesc">Description</label><textarea class="st-in st-pm-field" id="pdDesc">${v(p.description)}</textarea></div>
      <div><label class="st-lbl" for="pdNotes">Notes (only for you)</label><textarea class="st-in st-pm-field" id="pdNotes">${v(p.notes)}</textarea></div>
      <div class="st-err" role="alert" hidden></div>
      <div class="st-dacts st-dacts-end"><button class="ft-btn ghost ft-btn-md" type="button" data-pd-cancel>Cancel</button><button class="ft-btn ft-btn-md" type="submit">Save</button></div>
    </form>`);
  const form = ov.querySelector('form');
  const err = form.querySelector('.st-err');
  const say = (msg) => { err.textContent = msg; err.hidden = false; };
  form.querySelector('[data-pd-cancel]').addEventListener('click', () => ov._close());
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const val = (id) => form.querySelector(`#${id}`).value;
    const name = val('pdName').trim();
    const yrs = stReadYears(val('pdY1'), val('pdY2'));
    if (yrs.error) { say(yrs.error); return; }
    const born = val('pdBorn').trim();
    const bornBad = ftBornError(born);
    if (bornBad) { say(bornBad); return; }
    const links = stReadLinks(val('pdLinks'));
    if (links.error) { say(links.error); return; }
    const long = stTextTooLong([val('pdAka'), val('pdDesc'), val('pdNotes'), val('pdLinks')]);
    if (long) { say(long); return; }
    const patch = {
      aliases: stReadAliases(val('pdAka')),
      urls: links.list, description: val('pdDesc').trim(), notes: val('pdNotes').trim(),
      yearStart: yrs.a, yearEnd: yrs.b, born: born || null,
      measurements: val('pdMeasure').replace(/\s+/g, ' ').trim(),
    };
    if (name !== (p.name || '')) patch.name = name;
    if (p.name && !name) {
      const ok = await facesAsk({
        title: 'Remove this person\'s name?',
        html: '<p class="vault-modal-hint">They go back to Not named yet.</p>',
        buttons: [{ label: 'Cancel', value: false }, { label: 'Yes', value: true, primary: true }],
      });
      if (!ok) { form.querySelector('#pdName').focus(); return; }
    }
    const btn = form.querySelector('[type="submit"]');
    btn.disabled = true;
    let r;
    try { r = await ftApi(`/api/faces/people/${p.id}`, { method: 'POST', json: patch }); }
    catch (ex) {
      btn.disabled = false;
      if (ex.code === 'NAME_TAKEN') say('Someone else in Faces already has that name. To put them together, use the pencil next to the name.');
      // The detail checks (BAD_YEARS, BAD_BORN, BAD_URL, BAD_NAME) answer in plain sentences.
      else say((/^BAD_/.test(ex.code || '') && ex.data && ex.data.error) || ex.message || 'Could not save. Try again.');
      return;
    }
    ov._close();
    if (FT.personId === p.id && FT.person) { ftMergePerson(r); ftPaintPerson(); }
    showToast('Saved.');
  });
  form.querySelector('#pdName').focus();
}

async function ftPostPerson(patch) {
  const id = FT.personId;
  try {
    const p = await ftApi(`/api/faces/people/${id}`, { method: 'POST', json: patch });
    if (FT.personId === id && FT.person) ftMergePerson(p);
    return p;
  } catch (err) { facesToastError(err); return null; }
}

async function ftPlay(shuffle, ready = FT.filesReady) {
  if (ready) await ready;
  if (typeof Library === 'undefined' || Library.length() === 0) { showToast('There are no files to play.'); return; }
  // A person's files are a queue: repeat-one would sit on the first file.
  if (typeof repeatMode === 'function' && repeatMode() === 'one' && typeof setRepeatMode === 'function') {
    setRepeatMode('off', { persist: false });
  }
  if (shuffle && await Library.shuffle()) renderResults();
  const [first] = await Library.rowsForRange(0, 1);
  if (first) playMedia({ filepath: first.filepath, filename: first.filename, media_type: first.media_type });
}

async function ftFindMore() {
  const p = FT.person;
  if (!p) return;
  const faces = await ftFacesOf(p.id);
  const gid = p.coverGroupId || (faces && faces[0] && faces[0].groupId);
  if (!gid) { showToast('No face to search with.'); return; }
  const f = (faces || []).find(x => x.groupId === gid);
  await facesOpenFocus({ kind: 'group', id: gid, mediaId: f ? f.mediaId : undefined }, p.coverUrl, 'wide');
}

/* ── Popovers: Change photo, Merge with ───────────────────────────────── */

function ftClosePops() {
  document.getElementById('ftPop')?.remove();
}

function ftPop(anchor, html, label) {
  ftClosePops();
  const pop = document.createElement('div');
  pop.className = 'fpop ft-pop';
  pop.id = 'ftPop';
  pop.setAttribute('role', 'dialog');
  pop.setAttribute('aria-label', label);
  pop.innerHTML = html;
  document.body.appendChild(pop);
  const a = anchor.getBoundingClientRect();
  const r = pop.getBoundingClientRect();
  pop.style.left = `${Math.max(8, Math.min(a.left, innerWidth - r.width - 8))}px`;
  pop.style.top = `${Math.max(8, Math.min(a.bottom + 6, innerHeight - r.height - 8))}px`;
  return pop;
}

async function ftChangePhoto(anchor) {
  const p = FT.person;
  if (!p) return;
  let faces;
  try { faces = await ftApi(`/api/faces/people/${p.id}/faces?limit=24`); } catch (err) { facesToastError(err); return; }
  if (FT.person !== p) return;
  const current = p.coverGroupId;
  const pop = ftPop(anchor, `
    <div class="fpop-title">Choose a photo</div>
    <div class="ft-pick">${faces.map(f => `<button type="button" class="ft-pick-btn${f.groupId === current ? ' on' : ''}" data-cover="${f.groupId}"
      aria-label="Use this photo" aria-pressed="${f.groupId === current}">${ftCropImg(f.cropUrl)}</button>`).join('')}</div>`, 'Choose a photo');
  pop.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-cover]');
    if (!b) return;
    ftClosePops();
    const r = await ftPostPerson({ coverGroupId: Number(b.dataset.cover) });
    if (r) { FT.faces.delete(p.id); ftPaintPerson(); }
  });
  pop.querySelector('.ft-pick-btn')?.focus();
}

function ftMoreMenu(anchor) {
  const p = FT.person;
  if (!p) return;
  const r = anchor.getBoundingClientRect();
  const cover = () => document.querySelector('#ftPerson [data-ft-cover]') || anchor;
  // People only: what needs no face model (no "find more", photo, merge or "Not a face").
  // A person with no face at all (in files only through an import, or just a name) can be removed.
  const remove = p.hasFaces === false ? [{ label: 'Remove this person', run: () => ftRemovePerson(p) }] : [];
  if (ftLite()) {
    facesMenu(r.left, r.bottom + 4, [
      { label: 'Edit details', run: () => ftEditDetails() },
      ...(typeof stAddPersonToStudio === 'function' ? [{ label: 'Add to a studio', run: () => stAddPersonToStudio(anchor, FT.person) }] : []),
      { label: p.hidden ? 'Unhide this person' : 'Hide this person', run: () => ftHidePerson(!p.hidden) },
      ...remove,
    ]);
    return;
  }
  facesMenu(r.left, r.bottom + 4, [
    { label: 'Edit details', run: () => ftEditDetails() },
    { label: 'Find more that might be them', run: () => ftFindMore() },
    ...(typeof stAddPersonToStudio === 'function' ? [{ label: 'Add to a studio', run: () => stAddPersonToStudio(anchor, FT.person) }] : []),
    { label: 'Change photo', run: () => ftChangePhoto(cover()) },
    { label: p.hidden ? 'Unhide this person' : 'Hide this person', run: () => ftHidePerson(!p.hidden) },
    { label: 'Merge with…', run: () => ftMergeWith(anchor) },
    { label: 'Not a face', run: async () => { if (await ftNotAFace([p])) ftClosePerson(); } },
    ...remove,
  ]);
}

/**
 * The question before removing a person with no face (the person page, Names
 * waiting): what goes, and that their files stay. files = files they are in.
 */
function ftRemoveAskHtml(name, files) {
  const who = name ? `<b class="ft-pm-name">${ftEsc(name)}</b>` : 'This person';
  const off = files > 0 ? `, and taken off ${files === 1 ? 'the file' : `the ${Number(files).toLocaleString()} files`} they are in. The files themselves stay in your library` : '';
  return `<p class="vault-modal-hint">${who} is removed from Vault, with their other names, links, details, studios and any face fingerprints from a people pack${off}. This cannot be undone.</p>`;
}

/** "Remove this person" on the person page: after a yes, the person goes and the page closes. */
async function ftRemovePerson(p) {
  if (!p || p.hasFaces) return;
  const ok = await facesAsk({
    title: ftPrivate() || !p.name ? 'Remove this person?' : `Remove ${p.name}?`,
    html: ftRemoveAskHtml(ftPrivate() ? '' : p.name, p.files || 0),   // names private: the text says "This person" too
    buttons: [{ label: 'Cancel', value: null }, { label: 'Remove person', value: 'go', danger: true }],
  });
  if (!ok) return;
  try { await ftApi(`/api/faces/names/${p.id}/remove`, { method: 'POST' }); }
  catch (err) { facesToastError(err); return; }
  showToast(ftPrivate() || !p.name ? 'Person removed.' : `Removed ${p.name}.`);
  if (FT.personId === p.id) ftClosePerson();
  ftLoadWaitingCount(true);
  // The last person in files without a face: people only may be over.
  if (typeof facesRefreshStatus === 'function') facesRefreshStatus();
}

async function ftHidePerson(hidden) {
  const id = FT.personId;
  if (!await ftPostPerson({ hidden })) return;
  ftPaintPerson();
  if (hidden) {
    showUndoToast('Hidden from Faces. You can find them under Hidden.', async () => {
      try { await ftApi(`/api/faces/people/${id}`, { method: 'POST', json: { hidden: false } }); } catch (err) { facesToastError(err); return; }
      if (FT.personId === id && FT.person) { FT.person.hidden = false; ftPaintPerson(); }
    }, 8000);
  } else showToast('Back in Everyone.');
}

function ftMergeWith(anchor) {
  const me = FT.person;
  if (!me) return;
  const pop = ftPop(anchor, `
    <div class="fpop-title">Merge with…</div>
    <input type="text" class="ft-field ft-pop-search" placeholder="Search people by name" aria-label="Search people by name" autocomplete="off">
    <div class="ft-pop-list" role="listbox" aria-label="People"></div>`, 'Merge with');
  const input = pop.querySelector('input');
  const listEl = pop.querySelector('.ft-pop-list');
  let seq = 0;
  let rows = [];
  const load = async () => {
    const s = ++seq;
    const qs = new URLSearchParams({ filter: 'all', sort: input.value.trim() ? 'name' : 'files', q: input.value.trim(), limit: '9', withEmpty: '1' });
    let r;
    try { r = await ftApi(`/api/faces/people?${qs}`, { background: true }); } catch { return; }
    if (s !== seq) return;
    rows = (r.people || []).filter(p => p.id !== me.id).slice(0, 8);
    listEl.innerHTML = rows.length ? rows.map((p, i) => `<button class="ft-opt" type="button" role="option" data-pick="${i}">${ftCropImg(p.coverUrl)}<span class="${p.name ? '' : 'ft-muted'}">${p.name ? ftEsc(p.name) : 'Not named yet'}</span><span>${ftPlural(p.files, 'file', 'files')}</span></button>`).join('')
      : '<div class="ft-drop-note">No one matches.</div>';
  };
  input.addEventListener('input', debounce(load, 150));
  listEl.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-pick]');
    if (!b) return;
    const other = rows[Number(b.dataset.pick)];
    ftClosePops();
    // Keep this page's person unless only the other one has a name.
    const into = !me.name && other.name ? other : me;
    let merged;
    try { merged = await ftApi('/api/faces/people/merge', { method: 'POST', json: { ids: [me.id, other.id], into: into.id } }); }
    catch (err) { facesToastError(err); return; }
    FT.faces.delete(me.id); FT.faces.delete(other.id);
    showToast(ftTogether(merged));
    facesOpenPerson(into.id);
    if (into.name) return;
    // Neither had a name: ask for one on the merged person's page.
    await FT.filesReady;
    const head = document.querySelector('#ftPerson .ft-head');
    if (FT.personId !== into.id || !FT.person || !head || FT.naming) return;
    ftAskName({
      box: head, crop: head.querySelector('.ft-cover'), id: into.id, me: FT.person,
      focusBack: () => document.querySelector('#ftPerson [data-ft-more]'),
      onDone: (p, how = {}) => {
        if (p && p.id !== FT.personId) { facesOpenPerson(p.id); return; }
        if (p && FT.person) ftMergePerson(p);
        ftPaintPerson();
        ftRefocus(document.querySelector('#ftPerson [data-ft-more]'));
        if (p && p.name && !how.merged) showToast(ftPrivate() ? 'Name saved.' : `Saved as ${p.name}.`);
      },
    });
  });
  input.focus();
  load();
}

/* ── Not a face (tile menu, selection bar, More menu) ─────────────────── */

/**
 * Every face of these people leaves Faces and face search (things that were
 * picked up by mistake). Asks first: there is no undo.
 * @returns {Promise<boolean>} whether it was done
 */
async function ftNotAFace(list) {
  list = list.filter(Boolean);
  const n = list.length;
  if (!n) return false;
  const ok = await facesAsk({
    title: 'Not a face?',
    html: `<p class="vault-modal-hint">${n === 1 ? 'Every face Vault found for this person' : `Every face Vault found for these ${n.toLocaleString()} people`}
      will be taken out of Faces and face search. Use this for things Vault picked up by mistake, like a pattern or a shadow.</p>`,
    buttons: [{ label: 'Cancel', value: false }, { label: 'Not a face', value: true, danger: true }],
  });
  if (!ok) return false;
  // One person gone meanwhile (merged, emptied) does not stop the rest.
  let done = 0, gone = 0;
  for (const p of list) {
    try {
      await ftApi(`/api/faces/people/${p.id}/not-a-face`, { method: 'POST' });
      done++;
    } catch (err) {
      if (err.status === 404) { gone++; continue; }
      facesToastError(err);
      ftLoadPeople();
      return done + gone > 0;
    }
    FT.faces.delete(p.id);
  }
  const took = done === 1 ? 'Took 1 person out of Faces (not a face).' : `Took ${done.toLocaleString()} people out of Faces (not faces).`;
  const lost = gone ? ` ${gone.toLocaleString()} ${gone === 1 ? 'was' : 'were'} no longer in Faces.` : '';
  showToast(done ? took + lost : `${gone === 1 ? 'That person is' : 'Those people are'} no longer in Faces.`);
  return true;
}

/* ── "Is this X?" on the person page (FACES_REVIEW_SPEC F2b) ───────────── */

const FT_MIGHT_PAGE = 24;
const FT_MIGHT_MAYBE = 12;   // "Maybe" faces shown at first, then "Show N more"

/**
 * Other unnamed people that look like this one (GET .../candidates), one
 * face each, as Yes / No cards. Nothing starts as Yes.
 */
async function ftLoadMight({ more = false } = {}) {
  const id = FT.personId;
  if (id == null) return;
  if (!FT.might || FT.might.personId !== id) {
    FT.might = { personId: id, total: 0, items: [], answers: new Map(), maybeShown: FT_MIGHT_MAYBE, seq: 0 };
  }
  const m = FT.might;
  const seq = ++m.seq;
  const qs = new URLSearchParams({ limit: String(FT_MIGHT_PAGE), offset: String(more ? m.items.length : 0) });
  let r;
  try { r = await ftApi(`/api/faces/people/${id}/candidates?${qs}`, { background: true }); }
  catch { return; }
  if (seq !== m.seq || FT.might !== m || FT.personId !== id) return;
  const items = r.items || [];
  if (!more) m.items = [];
  const have = new Set(m.items.map(i => i.personId));
  for (const it of items) if (!have.has(it.personId)) m.items.push({ ...it, key: String(it.personId) });
  // Answers only for faces still listed.
  const listed = new Set(m.items.map(i => i.personId));
  for (const pid of [...m.answers.keys()]) if (!listed.has(pid)) m.answers.delete(pid);
  m.total = Math.max(r.total || 0, m.items.length);
  ftPaintMight();
}

/** What the section shows: every strong match loaded, and the first "Maybe" ones. */
function ftMightView(m) {
  const likely = m.items.filter(i => i.tier === 'likely');
  const maybe = m.items.filter(i => i.tier !== 'likely');
  const shownMaybe = maybe.slice(0, m.maybeShown);
  const rest = (maybe.length - shownMaybe.length) + Math.max(0, m.total - m.items.length);
  return { likely, maybe, shownMaybe, visible: likely.concat(shownMaybe), rest };
}

function ftMightCounts(m) {
  let yes = 0, no = 0;
  for (const a of m.answers.values()) { if (a === 'yes') yes++; else if (a === 'no') no++; }
  return { yes, no };
}

function ftPaintMight() {
  const el = document.getElementById('ftMight');
  if (!el) return;
  const m = FT.might;
  const p = FT.person;
  if (!m || !p || m.personId !== FT.personId || !m.items.length) { el.hidden = true; el.innerHTML = ''; return; }
  const { likely, shownMaybe, rest } = ftMightView(m);
  const { yes, no } = ftMightCounts(m);
  const who = p.name ? `<span class="ft-pm-name">${ftEsc(p.name)}</span>` : 'this person';
  const open = (list) => list.filter(i => !m.answers.has(i.personId)).length;
  const hadFocus = el.contains(document.activeElement) ? document.activeElement : null;
  const focusKey = hadFocus && hadFocus.closest('.fr-card') ? hadFocus.closest('.fr-card').dataset.frKey : null;
  const focusAns = hadFocus && hadFocus.dataset ? hadFocus.dataset.frAns : null;
  const focusAct = hadFocus && hadFocus.dataset ? hadFocus.dataset.ftMight : null;
  const card = (i) => frCardHtml(i, m.answers.get(i.personId), { who });
  const main = yes ? `Add ${yes.toLocaleString()} to ${who}` : no ? 'Save my answers' : `Add 0 to ${who}`;
  el.hidden = false;
  el.setAttribute('aria-label', p.name && !ftPrivate() ? `Is this ${p.name}?` : 'Is this this person?');
  el.innerHTML = `
    <div class="ft-might-h">
      <h2>Is this ${who}?</h2>
      <span>${ftPlural(m.total, 'face from another file that is', 'faces from other files that are')} not in anyone yet. Say Yes or No to each.</span>
    </div>
    ${likely.length ? `${frSectionHead('Strong matches', 'Vault is fairly sure about these', [
      { attr: 'data-ft-might="yesall"', label: `Yes to all (${likely.length.toLocaleString()})`, disabled: !open(likely) },
      { attr: 'data-ft-might="norest-likely"', label: 'No to the rest', disabled: !open(likely) }])}
      <div class="fr-cards" role="list" aria-label="Strong matches">${likely.map(card).join('')}</div>` : ''}
    ${shownMaybe.length ? `${frSectionHead('Maybe', 'Look closely', [
      { attr: 'data-ft-might="norest-maybe"', label: 'No to the rest', disabled: !open(shownMaybe) }])}
      <div class="fr-cards" role="list" aria-label="Maybe">${shownMaybe.map(card).join('')}</div>` : ''}
    ${rest ? `<div class="ft-might-more"><button class="ft-link" type="button" data-ft-might="more">Show ${Math.min(rest, FT_MIGHT_PAGE).toLocaleString()} more</button></div>` : ''}
    <div class="ft-might-foot">
      <span class="fr-note"><b>${yes.toLocaleString()}</b> yes, <b>${no.toLocaleString()}</b> no. Faces you say No to are not suggested for ${who} again.</span>
      <button class="ft-btn ft-btn-md" type="button" data-ft-might="add"${yes || no ? '' : ' disabled'}>${main}</button>
    </div>`;
  if (typeof hydrateThumbs === 'function') hydrateThumbs(el);
  frKeys(el, {
    answer: (key, a, { toggle }) => {
      const mm = FT.might;
      if (!mm) return;
      const pid = Number(key);
      if (toggle && mm.answers.get(pid) === a) mm.answers.delete(pid); else mm.answers.set(pid, a);
      ftPaintMight();
    },
    frame: (key, c) => frShowFrame(FT.might && FT.might.items.find(i => i.key === key), c.querySelector('.fr-face-btn')),
  });
  if (focusKey) {
    const c = el.querySelector(`.fr-card[data-fr-key="${focusKey}"]`);
    const t = c && (focusAns ? c.querySelector(`[data-fr-ans="${focusAns}"]`) : c.querySelector('.fr-face-btn'));
    if (t) t.focus();
  } else if (focusAct) el.querySelector(`[data-ft-might="${focusAct}"]:not(:disabled)`)?.focus();
}

async function ftMightAction(act, btn) {
  const m = FT.might;
  const p = FT.person;
  if (!m || !p || m.personId !== FT.personId) return;
  const view = ftMightView(m);
  if (act === 'yesall') {
    // Only faces with no answer yet: a No already given stays a No.
    for (const i of view.likely) if (!m.answers.has(i.personId)) m.answers.set(i.personId, 'yes');
    ftPaintMight();
    return;
  }
  if (act === 'norest-likely' || act === 'norest-maybe') {
    // Only the cards of that section that have no answer yet.
    for (const i of act === 'norest-likely' ? view.likely : view.shownMaybe) if (!m.answers.has(i.personId)) m.answers.set(i.personId, 'no');
    ftPaintMight();
    return;
  }
  if (act === 'more') {
    m.maybeShown += FT_MIGHT_PAGE;
    if (view.maybe.length < m.maybeShown && m.items.length < m.total) ftLoadMight({ more: true });
    else ftPaintMight();
    return;
  }
  if (act !== 'add') return;
  const accept = [], reject = [];
  for (const [pid, a] of m.answers) (a === 'yes' ? accept : reject).push(pid);
  if (!accept.length && !reject.length) return;
  btn.disabled = true;
  let r;
  try { r = await ftApi(`/api/faces/people/${m.personId}/candidates`, { method: 'POST', json: { accept, reject } }); }
  catch (err) { facesToastError(err); btn.disabled = false; return; }
  const merged = r && Array.isArray(r.merged) ? r.merged : accept;
  const left = r && Array.isArray(r.skipped) ? r.skipped.length : 0;
  FT.faces.delete(m.personId);
  const name = ftPrivate() ? '' : ftName(r && r.person ? r.person : p);
  // Files the person gained (a merged face can sit in a file they were already in).
  const gained = r && r.person ? (r.person.files || 0) - (p.files || 0) : 0;
  const files = gained > 0 ? gained : m.items.filter(i => merged.includes(i.personId)).reduce((s, i) => s + (i.files || 1), 0);
  const what = ftPlural(files, 'file', 'files');
  const said = [];
  if (merged.length) said.push(name ? `Added ${what} to ${name}.` : `Added ${what} to this person.`);
  if (reject.length) said.push(reject.length === 1 ? 'The face you said No to will not be suggested here again.' : `The ${reject.length.toLocaleString()} faces you said No to will not be suggested here again.`);
  if (left) said.push(`${left.toLocaleString()} could not be added because ${left === 1 ? 'it has' : 'they have'} changed.`);
  const forId = m.personId;
  const undo = reject.slice();
  const msg = said.join(' ') || 'Nothing was added.';
  if (undo.length && !merged.length) {
    // showUndoToast takes HTML (showToast takes text): escaped, as msg can carry a name.
    showUndoToast(ftEsc(msg), async () => {
      try { await ftApi(`/api/faces/people/${forId}/candidates`, { method: 'POST', json: { unreject: undo } }); }
      catch (err) { facesToastError(err); return; }
      if (FT.personId === forId) { FT.might = null; ftLoadMight(); }
    }, 8000);
  } else showToast(msg);
  FT.might = null;       // reloaded fresh with the person
  if (FT.personId === m.personId) ftLoadPerson();
}

/* ── "Check N faces in X" (round 4) ──────────────────────────────────────
   Faces locked in this person before 3.8 (naming used to lock every face)
   that the stricter join rule doubts. Yes keeps the face for good; No takes
   it out into its own unnamed person, recorded as not this person. */

const FT_CHECK_PAGE = 60;

async function ftLoadCheck({ more = false } = {}) {
  const id = FT.personId;
  if (id == null) return;
  if (!FT.check || FT.check.personId !== id) FT.check = { personId: id, total: 0, items: [], answers: new Map(), seq: 0 };
  const c = FT.check;
  const seq = ++c.seq;
  const qs = new URLSearchParams({ limit: String(FT_CHECK_PAGE), offset: String(more ? c.items.length : 0) });
  let r;
  try { r = await ftApi(`/api/faces/people/${id}/to-check?${qs}`, { background: true }); }
  catch { return; }
  if (seq !== c.seq || FT.check !== c || FT.personId !== id) return;
  if (!more) c.items = [];
  const have = new Set(c.items.map(i => i.groupId));
  for (const it of r.items || []) if (!have.has(it.groupId)) c.items.push({ ...it, key: String(it.groupId) });
  c.total = Math.max(r.total || 0, c.items.length);
  ftPaintCheck();
}

function ftPaintCheck() {
  const el = document.getElementById('ftCheck');
  if (!el) return;
  const c = FT.check;
  const p = FT.person;
  if (!c || !p || c.personId !== FT.personId || !c.items.length) { el.hidden = true; el.innerHTML = ''; return; }
  const who = p.name ? `<span class="ft-pm-name">${ftEsc(p.name)}</span>` : 'this person';
  let yes = 0, no = 0;
  for (const a of c.answers.values()) { if (a === 'yes') yes++; else if (a === 'no') no++; }
  const hadFocus = el.contains(document.activeElement) ? document.activeElement : null;
  const focusKey = hadFocus && hadFocus.closest('.fr-card') ? hadFocus.closest('.fr-card').dataset.frKey : null;
  const focusAns = hadFocus && hadFocus.dataset ? hadFocus.dataset.frAns : null;
  const focusAct = hadFocus && hadFocus.dataset ? hadFocus.dataset.ftCheck : null;
  const rest = c.total - c.items.length;
  const openC = c.items.filter(i => !c.answers.has(i.groupId)).length;
  el.hidden = false;
  el.setAttribute('aria-label', p.name && !ftPrivate() ? `Check faces in ${p.name}` : 'Check faces in this person');
  el.innerHTML = `
    <div class="ft-might-h">
      <h2>Check ${ftPlural(c.total, 'face', 'faces')} in ${who}</h2>
      <span>Vault put ${c.total === 1 ? 'this face' : 'these faces'} in ${who} earlier, and ${c.total === 1 ? 'it does' : 'they do'} not look much like ${p.name ? 'them' : 'this person'}. Is this ${who}?</span>
    </div>
    ${frSectionHead('Faces to check', 'Yes keeps a face, No takes it out', [
      { attr: 'data-ft-check="yesall"', label: `Yes to all (${c.items.length.toLocaleString()})`, disabled: !openC },
      { attr: 'data-ft-check="norest"', label: 'No to the rest', disabled: !openC }])}
    <div class="fr-cards" role="list" aria-label="Faces to check">${c.items.map(i => frCardHtml(i, c.answers.get(i.groupId), { who, strong: false })).join('')}</div>
    ${rest > 0 ? `<div class="ft-might-more"><button class="ft-link" type="button" data-ft-check="more">Show ${Math.min(rest, FT_CHECK_PAGE).toLocaleString()} more</button></div>` : ''}
    <div class="ft-might-foot">
      <span class="fr-note"><b>${yes.toLocaleString()}</b> yes, <b>${no.toLocaleString()}</b> no. Yes keeps the face in ${who}. No takes it out.</span>
      <button class="ft-btn ft-btn-md" type="button" data-ft-check="save"${yes || no ? '' : ' disabled'}>Save my answers</button>
    </div>`;
  if (typeof hydrateThumbs === 'function') hydrateThumbs(el);
  frKeys(el, {
    answer: (key, a, { toggle }) => {
      const cc = FT.check;
      if (!cc) return;
      const g = Number(key);
      if (toggle && cc.answers.get(g) === a) cc.answers.delete(g); else cc.answers.set(g, a);
      ftPaintCheck();
    },
    frame: (key, card) => frShowFrame(FT.check && FT.check.items.find(i => i.key === key), card.querySelector('.fr-face-btn')),
  });
  if (!el._ftCheckWired) {
    el._ftCheckWired = true;
    el.addEventListener('click', (e) => {
      const b = e.target instanceof Element ? e.target.closest('[data-ft-check]') : null;
      if (!b || b.disabled) return;
      const cc = FT.check;
      if (b.dataset.ftCheck === 'more') ftLoadCheck({ more: true });
      else if (b.dataset.ftCheck === 'yesall' || b.dataset.ftCheck === 'norest') {
        // Only the faces shown here that have no answer yet.
        if (!cc) return;
        const a = b.dataset.ftCheck === 'yesall' ? 'yes' : 'no';
        for (const i of cc.items) if (!cc.answers.has(i.groupId)) cc.answers.set(i.groupId, a);
        ftPaintCheck();
      } else ftSaveCheck(b);
    });
  }
  if (focusKey) {
    const card = el.querySelector(`.fr-card[data-fr-key="${focusKey}"]`);
    const t = card && (focusAns ? card.querySelector(`[data-fr-ans="${focusAns}"]`) : card.querySelector('.fr-face-btn'));
    if (t) t.focus();
  } else if (focusAct) (el.querySelector(`[data-ft-check="${focusAct}"]:not(:disabled)`) || el.querySelector('[data-ft-check="save"]'))?.focus();
}

async function ftSaveCheck(btn) {
  const c = FT.check;
  if (!c || c.personId !== FT.personId) return;
  const keep = [], remove = [];
  for (const [g, a] of c.answers) (a === 'yes' ? keep : remove).push(g);
  if (!keep.length && !remove.length) return;
  btn.disabled = true;
  let r;
  try { r = await ftApi(`/api/faces/people/${c.personId}/to-check`, { method: 'POST', json: { keep, remove } }); }
  catch (err) { facesToastError(err); btn.disabled = false; return; }
  const k = (r.kept || []).length, o = (r.removed || []).length;
  const said = [];
  if (k) said.push(k === 1 ? 'Kept 1 face.' : `Kept ${k.toLocaleString()} faces.`);
  if (o) said.push(o === 1 ? 'Took 1 face out. It will not be put back by itself.' : `Took ${o.toLocaleString()} faces out. They will not be put back by themselves.`);
  showToast(said.join(' ') || 'Nothing changed.');
  FT.faces.delete(c.personId);
  FT.check = null;
  FT.might = null;
  if (FT.personId === c.personId) ftLoadPerson();
}

/* ── Person page: "Remove selected from X" ────────────────────────────── */

/** An Undo that found faces changed meanwhile (they stay where they are now). */
const ftChangedSince = (n) => (n === 1 ? '1 face was changed since and was left as it is.' : `${n.toLocaleString()} faces were changed since and were left as they are.`);

/** The ticked files this person page shows right now (its filter and page): what "Remove selected" acts on. */
function ftTickedShown() {
  if (typeof selectedIds === 'undefined') return [];
  const inPerson = new Set(FT.fileIds || []);
  return [...document.querySelectorAll('#resultsGrid .media-tile[data-id]')].map(t => Number(t.dataset.id))
    .filter(id => selectedIds.has(id) && inPerson.has(id));
}

/** Is a person's file grid showing (selection.js shows the selection bar there too)? */
function facesPersonFilesShowing() {
  return ftOnTab() && FT.mode === 'people' && FT.personId != null;
}

/** The selection bar's button on a person's page (selection.js renderSelectionBar). */
function ftRemoveSelectedButton(n) {
  if (!n || !ftOnTab() || FT.mode !== 'people' || FT.personId == null || !FT.person) return '';
  const p = FT.person;
  const who = p.name ? `<span class="ft-pm-name">${ftEsc(p.name)}</span>` : 'this person';
  return `<button class="sel-btn sel-faces-out" type="button" onclick="ftRemoveSelected()" title="These files do not show this person">${typeof vaultEmojiLabel === 'function' ? vaultEmojiLabel(`✕ Remove selected from ${who}`) : `✕ Remove selected from ${who}`}</button>`;
}

/** "Not this person" for every ticked file at once, after a confirm, with Undo. */
async function ftRemoveSelected() {
  const personId = FT.personId;
  const p = FT.person;
  if (personId == null || !p || typeof selectedIds === 'undefined') return;
  const ids = ftTickedShown();
  if (!ids.length) { showToast('None of the selected files show this person.'); return; }
  const whoHtml = p.name ? `<span class="ft-pm-name">${ftEsc(p.name)}</span>` : 'this person';
  const files = ftPlural(ids.length, 'file', 'files');
  const ok = await facesAsk({
    title: `Take ${files} out of ${p.name && !ftPrivate() ? p.name : 'this person'}?`,
    html: `<p class="vault-modal-hint">${ids.length === 1 ? 'This file' : `These ${files}`} will no longer be in <b>${whoHtml}</b>. Their faces are not put back by themselves. You can undo this right after.</p>`,
    buttons: [{ label: 'Cancel', value: null }, { label: `Take ${files} out`, value: 'go', primary: true }],
  });
  if (!ok || FT.personId !== personId) return;
  const undos = [];
  let gone = false;
  // Files with a face of theirs go through "Not this person" (its link goes too); files they are
  // in only through a link (lib/faces/file-links.js) have the link taken off.
  const linkOnly = (id) => !!FT.fileInfo[id] && !!FT.fileInfo[id].linked && !(FT.fileInfo[id].groupIds || []).length;
  const faced = ids.filter(id => !linkOnly(id));
  const linked = ids.filter(linkOnly);
  try {
    for (let i = 0; i < faced.length && !gone; i += 500) {
      const r = await ftApi(`/api/faces/people/${personId}/not-in`, { method: 'POST', json: { mediaIds: faced.slice(i, i + 500) } });
      if (r.undo) undos.push({ kind: 'restore', undo: r.undo });
      if (!r.person) gone = true;
    }
    for (let i = 0; i < linked.length && !gone; i += 500) {
      const r = await ftApi(`/api/faces/people/${personId}/unlink`, { method: 'POST', json: { mediaIds: linked.slice(i, i + 500) } });
      if (r.undo) undos.push({ kind: 'unlink/undo', undo: r.undo });
      if (!r.person) gone = true;
    }
  } catch (err) { facesToastError(err); if (FT.personId === personId) ftLoadPerson(); return; }
  if (typeof clearSelection === 'function') clearSelection();
  FT.faces.delete(personId);
  if (gone) {
    if (typeof hideUndoToast === 'function') hideUndoToast();
    showToast('Those were their last files, so they are no longer in Faces.');
    if (FT.personId === personId) ftClosePerson();
    return;
  }
  if (FT.personId === personId) ftLoadPerson();
  const name = ftPrivate() ? '' : ftName(p);
  // showUndoToast takes HTML: the person's name is the one piece that needs escaping.
  showUndoToast(name ? `Took ${files} out of ${ftEsc(name)}.` : `Took ${files} out of this person.`, async () => {
    // Each batch's exact state before, newest first.
    let changed = 0;
    try {
      for (const { kind, undo } of undos.reverse()) {
        const u = await ftApi(`/api/faces/people/${personId}/${kind}`, { method: 'POST', json: { undo } });
        changed += (u && u.changed) || 0;
      }
    } catch (err) { facesToastError(err); return; }
    if (changed) showToast(ftChangedSince(changed));
    FT.faces.delete(personId);
    if (FT.personId === personId) ftLoadPerson();
  }, 8000);
}

/* ── Person grid tiles: "from 0:04", "Not this person" ─────────────────── */

/**
 * "Not in this file" on a file the person is in only through a link
 * (lib/faces/file-links.js): the link goes and stays gone (an import does not
 * put it back), with Undo.
 */
async function facesNotInFile(mediaId) {
  const personId = FT.personId;
  if (personId == null || !(FT.fileIds || []).includes(mediaId)) return;
  const p = FT.person;
  let r;
  try { r = await ftApi(`/api/faces/people/${personId}/unlink`, { method: 'POST', json: { mediaIds: [mediaId] } }); }
  catch (err) { facesToastError(err); if (FT.personId === personId) ftLoadPerson(); return; }
  if (!r.person) {
    if (typeof hideUndoToast === 'function') hideUndoToast();
    showToast('That was their last file, so they are no longer in Faces.');
    if (FT.personId === personId) ftClosePerson();
    return;
  }
  if (FT.personId === personId) {
    const at = FT.fileIds.indexOf(mediaId);
    if (at >= 0) FT.fileIds.splice(at, 1);
    delete FT.fileInfo[mediaId];
    if (FT.person) ftMergePerson(r.person);
    ftPaintPerson();
    applyFilters({ keepPage: true });
  }
  if (!r.undo) return;
  const name = ftPrivate() ? '' : ftName(r.person || p);
  showUndoToast(name ? `Took this file off ${ftEsc(name)}.` : 'Took this file off this person.', async () => {
    try { await ftApi(`/api/faces/people/${personId}/unlink/undo`, { method: 'POST', json: { undo: r.undo } }); }
    catch (err) { facesToastError(err); return; }
    if (FT.personId === personId) ftLoadPerson();
  }, 8000);
}

function facesTileExtrasHtml(media) {
  // Library: the face results' tags (faces.js).
  if (!ftOnTab()) return typeof facesResultTagHtml === 'function' ? facesResultTagHtml(media) : '';
  if (FT.mode !== 'people' || FT.personId == null || !media) return '';
  const info = FT.fileInfo[media.id];
  if (!info) return '';
  // In the file without a face of theirs (said by the user or an import):
  // a plain label, and no "Not this person" (that takes faces out).
  if (ftLite() || (info.linked && !(info.groupIds || []).length)) {
    if (!info.linked || (info.groupIds || []).length) return '';   // people only: no "Not this person" (it takes faces out)
    // In the file without a face of theirs: a plain label, and "Not in this file" takes the link off.
    // Face search off: nothing looked for a face, so no "not found yet".
    const lite = ftLite();
    return `<span class="ft-linked" title="${lite ? 'This person was added to this file by hand or by an import. Face search is off, so Vault does not look for faces.' : 'This person was added to this file by hand or by an import. Vault has not found their face in it.'}">${lite ? 'Added to this file' : 'No face found yet'}</span><button class="ft-notme" type="button" onclick="event.stopPropagation(); facesNotInFile(${media.id})"
    title="This person is not in this file" aria-label="Not in this file">${facesIcon('close', 'ft-notme-ico') || '✕'}<span class="ft-notme-text"> Not in this file</span></button>`;
  }
  // Same rule as facesStartAt: under a second is just the start of the file.
  const from = media.media_type === 'video' && info.firstTimeS != null && info.firstTimeS >= 1
    ? `<span class="ft-from" title="This person first shows up at ${ftTime(info.firstTimeS)}">${facesIcon('play', 'ft-from-ico') || '▶'} from ${ftTime(info.firstTimeS)}</span>` : '';
  return `${from}<button class="ft-notme" type="button" onclick="event.stopPropagation(); facesNotThisPerson(${media.id})"
    title="This file does not show this person" aria-label="Not this person">${facesIcon('close', 'ft-notme-ico') || '✕'}<span class="ft-notme-text"> Not this person</span></button>`;
}

/**
 * The file's faces leave this person now. Undo puts them back with a merge
 * (it also clears the reject the split recorded).
 */
async function facesNotThisPerson(mediaId) {
  const personId = FT.personId;
  if (personId == null || !FT.fileIds.includes(mediaId)) return;
  let r;
  try {
    r = await ftApi(`/api/faces/people/${personId}/not-in`, { method: 'POST', json: { mediaId } });
  } catch (err) {
    facesToastError(err);
    if (FT.personId === personId) ftLoadPerson();
    return;
  }
  FT.faces.delete(personId);
  // The last file of an unnamed person: the person is gone, nothing to undo into.
  if (!r.person) {
    if (typeof hideUndoToast === 'function') hideUndoToast();   // an earlier Undo would aim at a person that is gone
    showToast('That was their last file, so they are no longer in Faces.');
    if (FT.personId === personId) ftClosePerson();
    return;
  }
  // A link to the file (lib/faces/file-links.js) went with its faces.
  if (FT.personId === personId) {
    const at = FT.fileIds.indexOf(mediaId);
    if (at >= 0) FT.fileIds.splice(at, 1);
    if (FT.person) ftMergePerson(r.person);
    ftPaintPerson();
    applyFilters({ keepPage: true });
  }
  if (!(r.moved || []).length || !r.undo) return;
  const name = ftPrivate() ? '' : ftName(r.person);
  showUndoToast(name ? `Removed this file from ${ftEsc(name)}.` : 'Removed this file from this person.', async () => {
    // The exact state before (person, lock, confirmation), from the server's snapshot.
    try {
      const u = await ftApi(`/api/faces/people/${personId}/restore`, { method: 'POST', json: { undo: r.undo } });
      if (u && u.changed) showToast(ftChangedSince(u.changed));
    } catch (err) { facesToastError(err); return; }
    FT.faces.delete(personId);
    if (FT.personId === personId) ftLoadPerson();
  }, 8000);
}

/* ── Playing from the person page: start at the first appearance ───────── */

/** viewtracker.js asks this before its resume seek; true = handled. */
function facesStartAt(el) {
  if (!ftOnTab() || FT.mode !== 'people' || FT.personId == null || !el) return false;
  if (el.currentTime > 0.5) return false;   // maximize / mini handover keeps its place
  const m = typeof currentMediaState !== 'undefined' && currentMediaState.currentMediaData;
  const info = m && FT.fileInfo[m.id];
  if (!info || info.firstTimeS == null || info.firstTimeS < 1) return false;
  if (!(el.duration > info.firstTimeS)) return false;
  el.currentTime = info.firstTimeS;
  showToast(`Playing from ${ftTime(info.firstTimeS)}, where this person first shows up.`);
  return true;
}

/* ── Names waiting for a face (lib/faces/name-match.js) ────────────────── */
/*
 * People Vault has a name for but no face yet (names from a people pack,
 * names kept after their files went). A quiet pill on the Faces home (and
 * under the Off card: this works with face search off) opens a dialog that
 * lists them, most named in files first, with where each name shows up in
 * file and folder names and, with face search on, who it could be. Nothing
 * is named until the user clicks This is them and says yes.
 * Server: /api/faces/names/* (server/faces-routes.js).
 */

const FT_WAIT_PAGE = 30;
const FT_WAIT = { all: 0, q: '', rows: [], total: 0, seq: 0, open: false, timer: null, opener: null, needFaces: false, match: null, fp: 0 };

/**
 * The pills: "Names waiting for a face (N)", and "N fingerprints waiting"
 * (face fingerprints from people packs nobody has checked yet: it opens
 * Check fingerprints, player-lib/peoplepack.js), each only when there are some.
 */
function ftWaitingPillHtml() {
  const n = FT_WAIT.all;
  const fp = FT_WAIT.fp;
  const names = n > 0 ? `<button class="ft-pill ft-wait-pill" type="button" data-ft-waiting aria-haspopup="dialog">Names waiting for a face <b>${Number(n).toLocaleString()}</b></button>` : '';
  const fps = fp > 0 && typeof peoplepackOpenFpCheck === 'function'
    ? `<button class="ft-pill ft-wait-pill ft-fpwait-pill" type="button" data-ft-fpwait aria-haspopup="dialog"><b>${Number(fp).toLocaleString()}</b> ${fp === 1 ? 'fingerprint' : 'fingerprints'} waiting</button>` : '';
  return names + fps;
}

function ftPaintWaitingPill() {
  document.querySelectorAll('#facesView .ft-wait-row').forEach((el) => {
    const html = ftWaitingPillHtml();
    el.hidden = !html;
    if (el.innerHTML !== html) el.innerHTML = html;
  });
}

let ftWaitCountAt = 0;
/** The count for the pill (cheap: no rows). */
async function ftLoadWaitingCount(force) {
  if (!ftOnTab() || FT.mode !== 'people') return;
  if (!force && Date.now() - ftWaitCountAt < 3000) { ftPaintWaitingPill(); return; }
  ftWaitCountAt = Date.now();
  try {
    const r = await facesApi('/api/faces/names/waiting?limit=0', { background: true });
    FT_WAIT.all = Number(r.all) || 0;
  } catch { return; }
  // Fingerprints from people packs that wait for Check fingerprints (a read: it starts nothing).
  try {
    const c = await facesApi('/api/peoplepacks/fingerprints/check', { background: true });
    FT_WAIT.fp = c && !c.running ? Number(c.waiting) || 0 : 0;
  } catch { FT_WAIT.fp = 0; }
  ftPaintWaitingPill();
}

function ftWaitNamedHtml(p) {
  const n = p.named;
  if (!n) return '<div class="ft-wait-line ft-muted">Looking for this name in your file and folder names.</div>';
  const common = (n.tooCommon || []).length
    ? `<div class="ft-wait-line ft-muted">Left out as too common: ${n.tooCommon.map(ftEsc).join(', ')}</div>` : '';
  if (!n.count) return `<div class="ft-wait-line ft-muted">Not in any file or folder name.</div>${common}`;
  return `<div class="ft-wait-line">Named in <b>${ftPlural(n.count, 'file', 'files')}</b>
    <button type="button" class="ft-link" data-ft-wfiles="${p.id}">Show files</button></div>${common}`;
}

function ftWaitCandHtml(p) {
  if (FT_WAIT.needFaces) return p.named && p.named.count ? '<div class="ft-wait-line ft-muted">Turn on face search to see who this could be.</div>' : '';
  const c = p.candidates || [];
  if (!c.length) return '';
  const n = p.named ? Math.min(p.named.count, (p.named.ids || []).length) : 0;
  return `<div class="ft-wait-could"><div class="ft-wait-line">Could be</div><div class="ft-wait-cands">${c.map(x => `
    <div class="ft-wait-cand">
      ${ftCropImg(x.coverUrl, 'ft-wait-crop')}
      <div class="ft-wait-cinfo">
        <span class="ft-wait-csub">In ${Number(x.inFiles).toLocaleString()} of ${Number(n).toLocaleString()} of these files</span>
        <span class="ft-wait-cbtns">
          <button type="button" class="ft-btn ft-btn-md" data-ft-wthis="${p.id}" data-ft-wperson="${x.personId}">This is them</button>
          ${typeof facesOpenPerson === 'function' && !(typeof vaultTabBlocked === 'function' && vaultTabBlocked('faces')) ? `<button type="button" class="ft-link" data-ft-wopen="${x.personId}">Open</button>` : ''}
        </span>
      </div>
    </div>`).join('')}</div></div>`;
}

/** Faces only in hidden or trashed files: Remove and This is them would both be refused. */
const FT_WAIT_HIDDEN_FACES = '<div class="ft-wait-line ft-muted ft-wait-hiddenfaces">This name has faces only in hidden or trashed files.</div>';

function ftWaitRowHtml(p) {
  const also = (p.aliases || []).length ? `<div class="ft-wait-also">Also called ${p.aliases.map(ftEsc).join(', ')}</div>` : '';
  return `<li class="ft-wait-item" data-ft-wrow="${p.id}">
    <div class="ft-wait-head">
      ${p.coverUrl ? ftCropImg(p.coverUrl, 'ft-wait-pic') : ''}
      <span class="ft-wait-name ft-pm-name">${ftEsc(p.name)}</span>
      ${p.fromPack ? '<span class="pp-from-pack ft-wait-pack">From a people pack</span>' : ''}
      ${p.hiddenFaces ? '' : `<button type="button" class="ft-link ft-wait-remove" data-ft-wremove="${p.id}">Remove this name</button>`}
    </div>
    ${also}
    ${ftWaitNamedHtml(p)}
    ${p.hiddenFaces ? FT_WAIT_HIDDEN_FACES : ftWaitCandHtml(p)}
  </li>`;
}

function ftWaitStatusHtml() {
  const m = FT_WAIT.match || {};
  if (m.running) {
    if (m.message) return m.message;   // paused while something plays
    const of = m.total ? ` ${Number(m.done).toLocaleString()} of ${Number(m.total).toLocaleString()} files.` : '';
    return `Looking for these names in your file and folder names.${of}`;
  }
  if (m.stale) return 'Your library or names changed since Vault last looked, so these counts may be out of date.';
  return '';
}

function ftPaintWaitStatus() {
  const el = document.getElementById('ftWaitStatus');
  if (!el) return;
  const t = ftWaitStatusHtml();
  el.hidden = !t;
  el.textContent = t;
  // Look again: a stale result is shown as it is; the user starts a new look.
  const again = document.getElementById('ftWaitAgain');
  if (again) {
    const m = FT_WAIT.match || {};
    const show = !!m.stale && !m.running;
    if (!show && again === document.activeElement) document.getElementById('ftWaitSearch')?.focus();
    again.hidden = !show;
  }
}

/** Look again: a new pass over the file and folder names, as asked. */
async function ftWaitLookAgain() {
  let st;
  try { st = await facesApi('/api/faces/names/run', { method: 'POST' }); }
  catch (err) { facesToastError(err); return; }
  if (!FT_WAIT.open) return;
  FT_WAIT.match = st;
  ftPaintWaitStatus();
  ftWaitFollow();
}

/** Load a page: from the top (reset) or the next page (Show more). */
async function ftLoadWaiting(reset) {
  const seq = ++FT_WAIT.seq;
  const offset = reset ? 0 : FT_WAIT.rows.length;
  const qs = new URLSearchParams({ q: FT_WAIT.q, offset: String(offset), limit: String(FT_WAIT_PAGE) });
  let r;
  try { r = await facesApi(`/api/faces/names/waiting?${qs}`, { background: true }); }
  catch (err) { if (seq === FT_WAIT.seq) facesToastError(err); return; }
  if (seq !== FT_WAIT.seq || !FT_WAIT.open) return;
  FT_WAIT.all = Number(r.all) || 0;
  FT_WAIT.total = Number(r.total) || 0;
  FT_WAIT.needFaces = !!r.candidatesNeedFaces;
  FT_WAIT.match = r.match || null;
  const list = document.getElementById('ftWaitList');
  if (!list) return;
  const rows = r.people || [];
  if (reset) { FT_WAIT.rows = rows; list.innerHTML = rows.map(ftWaitRowHtml).join(''); }
  else { FT_WAIT.rows = FT_WAIT.rows.concat(rows); list.insertAdjacentHTML('beforeend', rows.map(ftWaitRowHtml).join('')); }
  const empty = document.getElementById('ftWaitEmpty');
  if (empty) {
    empty.hidden = FT_WAIT.rows.length > 0;
    empty.textContent = FT_WAIT.q ? `No waiting name matches "${FT_WAIT.q}".` : 'Every name has a face.';
  }
  const more = document.getElementById('ftWaitMore');
  if (more) more.hidden = FT_WAIT.rows.length >= FT_WAIT.total;
  const count = document.getElementById('ftWaitCount');
  if (count) count.textContent = FT_WAIT.q ? `${Number(FT_WAIT.total).toLocaleString()} of ${Number(FT_WAIT.all).toLocaleString()}` : Number(FT_WAIT.all).toLocaleString();
  ftPaintWaitStatus();
  ftPaintWaitingPill();
  ftWaitFollow();
}

/** While the name pass runs, follow it; when it ends, the counts come in. */
function ftWaitFollow() {
  clearTimeout(FT_WAIT.timer);
  FT_WAIT.timer = null;
  const m = FT_WAIT.match;
  if (!FT_WAIT.open || !m || !m.running) return;   // a stale result waits for Look again
  FT_WAIT.timer = setTimeout(async () => {
    FT_WAIT.timer = null;
    if (!FT_WAIT.open) return;
    let st;
    try { st = await facesApi('/api/faces/names/status', { background: true }); } catch { return; }
    if (!FT_WAIT.open) return;
    const was = FT_WAIT.match;
    FT_WAIT.match = st;
    if (was && was.running && !st.running) ftLoadWaiting(true);
    else { ftPaintWaitStatus(); ftWaitFollow(); }
  }, 1500);
}

function ftOpenWaiting() {
  if (typeof vaultTabBlocked === 'function' && vaultTabBlocked('faces')) return;
  ftCloseWaiting();
  FT_WAIT.open = true;
  FT_WAIT.opener = document.activeElement;
  FT_WAIT.rows = [];
  const ov = document.createElement('div');
  ov.className = 'ft-overlay';
  ov.id = 'ftWaitDlg';
  ov.innerHTML = `
    <div class="ft-dlg ft-wait-dlg" role="dialog" aria-modal="true" aria-labelledby="ftWaitTitle">
      <div class="ft-dlg-h"><h2 id="ftWaitTitle">Names waiting for a face</h2><span id="ftWaitCount"></span>
        <button type="button" class="ft-x" data-ft-wclose aria-label="Close">${facesIcon('close') || '×'}</button></div>
      <p class="ft-wait-intro">People you have a name for but no face yet, such as names from a people pack. Vault looks for each name and its other names in your file and folder names, so you can find them faster.</p>
      <label class="ft-search ft-wait-search">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="11" cy="11" r="7"></circle><path d="M20 20l-3.5-3.5"></path></svg>
        <input type="text" id="ftWaitSearch" placeholder="Search names" aria-label="Search waiting names" autocomplete="off">
      </label>
      <div class="ft-wait-statusrow"><div class="ft-wait-status" id="ftWaitStatus" role="status" hidden></div>
        <button type="button" class="ft-btn ghost ft-btn-md" id="ftWaitAgain" hidden>Look again</button></div>
      <ul class="ft-wait-list" id="ftWaitList"></ul>
      <p class="ft-wait-empty ft-muted" id="ftWaitEmpty" hidden></p>
      <div class="ft-wait-foot"><button type="button" class="ft-btn ghost ft-btn-md" id="ftWaitMore" hidden>Show more names</button></div>
    </div>`;
  ov.addEventListener('mousedown', (e) => { if (e.target === ov) ftCloseWaiting(); });
  ov.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab') return;
    const f = [...ov.querySelectorAll('button:not(:disabled), input')].filter(x => !x.closest('[hidden]'));
    if (!f.length) return;
    const first = f[0], last = f[f.length - 1];
    if (e.shiftKey && (document.activeElement === first || !ov.contains(document.activeElement))) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && (document.activeElement === last || !ov.contains(document.activeElement))) { e.preventDefault(); first.focus(); }
  });
  ov.querySelector('#ftWaitSearch').addEventListener('input', debounce((e) => {
    FT_WAIT.q = String(e.target.value || '').trim();
    ftLoadWaiting(true);
  }, 200));
  ov.querySelector('#ftWaitSearch').value = FT_WAIT.q;
  ov.addEventListener('click', ftWaitClick);
  document.body.appendChild(ov);
  ov.querySelector('#ftWaitSearch').focus();
  ftLoadWaiting(true);
}

function ftCloseWaiting() {
  const ov = document.getElementById('ftWaitDlg');
  FT_WAIT.open = false;
  clearTimeout(FT_WAIT.timer);
  FT_WAIT.timer = null;
  if (!ov) return;
  ov.remove();
  const o = FT_WAIT.opener;
  FT_WAIT.opener = null;
  if (o && o.isConnected && typeof o.focus === 'function') o.focus();
}

const ftWaitRow = (id) => FT_WAIT.rows.find(r => r.id === id) || null;

/** Show these files in the Library (its focus banner says how many and why). */
function ftShowNamedFiles(ids, count, name, what) {
  if (!ids || !ids.length || typeof setFocusIds !== 'function') { showToast('There are no files to show.'); return; }
  const who = ftPrivate() || !name ? 'this name' : name;
  setFocusIds(ids, `${what} ${who}`);
  if (count > ids.length) showToast(`Showing the newest ${ids.length.toLocaleString()} of ${Number(count).toLocaleString()} files.`);
}

async function ftWaitClick(e) {
  const t = e.target instanceof Element ? e.target : null;
  if (!t) return;
  if (t.closest('[data-ft-wclose]')) { ftCloseWaiting(); return; }
  if (t.closest('#ftWaitMore')) { ftLoadWaiting(false); return; }
  if (t.closest('#ftWaitAgain')) { ftWaitLookAgain(); return; }
  const files = t.closest('[data-ft-wfiles]');
  if (files) {
    const p = ftWaitRow(Number(files.dataset.ftWfiles));
    if (!p || !p.named) return;
    ftCloseWaiting();
    ftShowNamedFiles(p.named.ids, p.named.count, p.name, 'files named');
    return;
  }
  const open = t.closest('[data-ft-wopen]');
  if (open) { ftCloseWaiting(); facesOpenPerson(Number(open.dataset.ftWopen)); return; }
  const thisBtn = t.closest('[data-ft-wthis]');
  if (thisBtn) { ftWaitAssign(Number(thisBtn.dataset.ftWthis), Number(thisBtn.dataset.ftWperson)); return; }
  const rm = t.closest('[data-ft-wremove]');
  if (rm) ftWaitRemove(Number(rm.dataset.ftWremove));
}

/** "This is them": the waiting name goes to that face person (a rename), after a yes. */
async function ftWaitAssign(id, personId) {
  const p = ftWaitRow(id);
  if (!p) return;
  const nameHtml = `<b class="ft-pm-name">${ftEsc(p.name)}</b>`;
  const ok = await facesAsk({
    title: ftPrivate() ? 'Give this person the name?' : `Name this person ${p.name}?`,
    html: `<p class="vault-modal-hint">This face person will be called ${nameHtml}. The name's other names, links and studios come along. This is a rename and has no Undo, but you can rename them, or take files out with Not this person, at any time.</p>`,
    buttons: [{ label: 'Cancel', value: null }, { label: 'Yes, this is them', value: 'go', primary: true }],
  });
  if (!ok) return;
  try { await ftApi(`/api/faces/names/${id}/assign`, { method: 'POST', json: { personId } }); }
  catch (err) { facesToastError(err); return; }
  showToast(ftPrivate() ? 'Named.' : `Named ${p.name}.`);
  FT.faces.delete(personId);
  if (FT_WAIT.open) ftLoadWaiting(true);
  ftLoadWaitingCount(true);
  if (facesReady()) { ftLoadPeople(); ftLoadReview(); }
}

/** "Remove this name": an empty person goes, after a yes. */
async function ftWaitRemove(id) {
  const p = ftWaitRow(id);
  if (!p) return;
  const ok = await facesAsk({
    title: ftPrivate() ? 'Remove this name?' : `Remove ${p.name}?`,
    html: ftRemoveAskHtml(ftPrivate() ? '' : p.name, p.files || 0),   // names private: the text says "This person" too
    buttons: [{ label: 'Cancel', value: null }, { label: 'Remove name', value: 'go', danger: true }],
  });
  if (!ok) return;
  try { await facesApi(`/api/faces/names/${id}/remove`, { method: 'POST' }); }
  catch (err) { facesToastError(err); return; }
  showToast(ftPrivate() ? 'Name removed.' : `Removed ${p.name}.`);
  FT_WAIT.rows = FT_WAIT.rows.filter(r => r.id !== id);
  document.querySelector(`#ftWaitList [data-ft-wrow="${id}"]`)?.remove();
  FT_WAIT.all = Math.max(0, FT_WAIT.all - 1);
  FT_WAIT.total = Math.max(0, FT_WAIT.total - 1);
  const count = document.getElementById('ftWaitCount');
  if (count) count.textContent = Number(FT_WAIT.all).toLocaleString();
  ftPaintWaitingPill();
  document.getElementById('ftWaitSearch')?.focus();
  // They were in files: the grid and people only follow.
  if (p.files) { if (typeof facesRefreshStatus === 'function') facesRefreshStatus(); ftLoadPeople(); }
}

/* Person page: "Also named in N files where Vault found no face of them". */
async function ftLoadNamedAlso(id) {
  FT.namedAlso = null;
  let r;
  try { r = await facesApi(`/api/faces/names/${id}`, { background: true }); } catch { return; }
  if (FT.personId !== id) return;
  FT.namedAlso = r && r.noFace && r.noFace.count ? { personId: id, ...r.noFace } : null;
  const el = document.getElementById('ftNamedAlso');
  if (el) { const html = ftNamedAlsoHtml(); el.hidden = !html; el.innerHTML = html; }
}

function ftNamedAlsoHtml() {
  const a = FT.namedAlso;
  if (!a || a.personId !== FT.personId || !a.count) return '';
  const n = ftPlural(a.count, 'file', 'files');
  return `Also named in <button type="button" class="ft-link" data-ft-namedalso>${a.atLeast ? 'at least ' : ''}${n}</button> where Vault found no face of them.`;
}

/* ── Events ────────────────────────────────────────────────────────────── */

function ftWire() {
  const view = ftView();
  if (!view || view._ftWired) return;
  view._ftWired = true;

  view.addEventListener('input', (e) => {
    if (e.target.matches && e.target.matches('[data-ft-size]')) { ftSizeInput(e.target); return; }
    if (e.target.id !== 'ftSearch') return;
    ftSearchInput(e.target.value);
  });

  view.addEventListener('click', async (e) => {
    const t = e.target instanceof Element ? e.target : null;
    if (!t) return;
    const mode = t.closest('[data-ft-mode]');
    if (mode) { ftSetMode(mode.dataset.ftMode); return; }
    if (t.closest('[data-ft-turnon]')) { ftTurnOn(); return; }
    if (t.closest('[data-ft-waiting]')) { ftOpenWaiting(); return; }
    if (t.closest('[data-ft-fpwait]')) { if (typeof peoplepackOpenFpCheck === 'function') peoplepackOpenFpCheck(); return; }
    if (t.closest('[data-ft-namedalso]')) {
      const a = FT.namedAlso;
      if (a && a.personId === FT.personId) ftShowNamedFiles(a.ids, a.count, FT.person && FT.person.name, 'files with no face of them named');
      return;
    }
    const filter = t.closest('[data-ft-filter]');
    if (filter) {
      FT.filter = filter.dataset.ftFilter;
      FT.limit = FT_PAGE;
      ftUnpin();
      ftPaintChips();
      ftLoadPeople();
      return;
    }
    const sortBtn = t.closest('#ftSortBtn');
    if (sortBtn) {
      const r = sortBtn.getBoundingClientRect();
      facesMenu(r.left, r.bottom + 4, FT_SORTS.map(s => ({
        label: s.label, checked: s.value === FT.sort,
        run: () => { FT.sort = s.value; ftUnpin(); ftPaintSort(); ftLoadPeople(); },
      })));
      return;
    }
    const share = t.closest('[data-ft-share]');
    if (share) { e.stopPropagation(); if (typeof peoplepackShareMenu === 'function') peoplepackShareMenu(share); return; }
    const q = t.closest('[data-ft-queue]');
    if (q) { ftQueue(q.dataset.ftQueue); return; }
    if (t.closest('[data-ft-reviewall]')) { if (typeof facesPairsReviewOpen === 'function') facesPairsReviewOpen(t.closest('button')); else ftOpenReview(); return; }
    if (t.closest('[data-ft-reviewhide]')) { ftStripHide((FT.review && FT.review.total) || 1); ftPaintReview({ refocus: true }); return; }
    if (t.closest('[data-ft-reviewshow]')) { ftStripHide(null); ftPaintReview({ refocus: true }); return; }
    const nameIt = t.closest('#ftReview [data-ft-nameit]');
    if (nameIt) { ftNameStripSide(nameIt); return; }
    const ans = t.closest('[data-ft-answer]');
    if (ans) {
      const pair = ans.closest('.ft-pair');
      const hadFocus = pair.contains(document.activeElement);
      pair.querySelectorAll('button').forEach(b => { b.disabled = true; });
      const said = await ftAnswer(Number(pair.dataset.a), Number(pair.dataset.b), ans.dataset.ftAnswer);
      if (said != null) {
        showToast(said);
        // Answered from the keyboard: the focus goes on to the next pair.
        ftLoadReview().then(() => { if (hadFocus && (!document.activeElement || document.activeElement === document.body)) ftFocusStrip(pair); });
        if (ans.dataset.ftAnswer === 'same') ftLoadPeople();
      } else pair.querySelectorAll('button').forEach(b => { b.disabled = false; });
      return;
    }
    if (t.closest('[data-ft-showmore]')) { FT.limit += FT_PAGE; ftLoadPeople(); return; }

    // People tiles
    const tile = t.closest('.ft-tile');
    if (tile) {
      if (t.closest('.ft-naming .ft-field, .ft-drop, .ft-ask, .ft-whois')) return;
      const id = Number(tile.dataset.person);
      if (t.closest('.ft-check')) { e.preventDefault(); ftToggleSel(id, { range: e.shiftKey }); return; }
      const q = t.closest('[data-ft-q]');
      if (q) { ftQuickAction(tile, q.dataset.ftQ); return; }
      if (t.closest('[data-ft-addname]')) { ftNameTile(tile, id); return; }
      if (e.ctrlKey || e.metaKey || e.shiftKey) { ftToggleSel(id, { range: e.shiftKey }); return; }
      facesOpenPerson(id);
      return;
    }

    // Person page: "Is this X?" (the cards answer through frKeys)
    const mightBtn = t.closest('[data-ft-might]');
    if (mightBtn) { ftMightAction(mightBtn.dataset.ftMight, mightBtn); return; }

    // Person page
    const backStudio = t.closest('[data-ft-backstudio]');
    if (backStudio) { const sid = Number(backStudio.dataset.ftBackstudio); FT.fromStudio = null; stOpenStudio(sid); return; }
    if (t.closest('[data-ft-home]')) { ftClosePerson(); return; }
    if (t.closest('[data-ft-dfold]')) { ftToggleDetails(); return; }
    const dedit = t.closest('[data-ft-dedit]');
    if (dedit) { ftStartDetailEdit(dedit.dataset.ftDedit); return; }
    // The links row: a link opens (new tab); the rest of the row edits.
    if (t.closest('.ft-drow-links') && !t.closest('a')) { ftStartDetailEdit('links'); return; }
    // The studio row: its chips and + answer in studios.js; the rest of the row opens the picker too.
    const stRow = t.closest('.ft-drow-studio');
    if (stRow && !t.closest('.st-chip, [data-st-addto]') && FT.person && typeof stAddPersonToStudio === 'function') { stAddPersonToStudio(stRow, FT.person); return; }
    const open = t.closest('[data-ft-open]');
    if (open) { facesOpenPerson(Number(open.dataset.ftOpen)); return; }
    const play = t.closest('[data-ft-play]');
    if (play) { ftPlay(play.dataset.ftPlay === '1'); return; }
    if (t.closest('[data-ft-fav]')) {
      const p = FT.person;
      if (p && await ftPostPerson({ favorite: !p.favorite })) ftPaintPerson();
      return;
    }
    const more = t.closest('[data-ft-more]');
    if (more) { e.stopPropagation(); ftMoreMenu(more); return; }
    if (t.closest('[data-ft-packnamed]')) { ftOpenPackSettings(); return; }
    const cover = t.closest('[data-ft-cover]');
    if (cover) { ftChangePhoto(cover); return; }
    const rename = t.closest('[data-ft-rename]');
    if (rename) {
      const title = document.getElementById('ftTitle');
      const h1 = title && title.querySelector('h1');
      if (!h1 || !FT.person) return;
      ftStartNaming({
        host: title, anchor: h1, id: FT.person.id, initial: FT.person.name || '',
        onDone: (p) => {
          if (p && p.id !== FT.personId) { facesOpenPerson(p.id); return; }
          if (p && FT.person) ftMergePerson(p);
          ftPaintPerson();
        },
      });
      return;
    }
    const kind = t.closest('[data-ft-kind]');
    if (kind && kind.dataset.ftKind !== FT.kind) {
      FT.kind = kind.dataset.ftKind;
      ftPaintPerson();
      ftLoadFiles();
    }
  });

  // People tiles: right-click for Open / Not a face.
  view.addEventListener('contextmenu', (e) => {
    const tile = e.target instanceof Element && e.target.closest('.ft-tile');
    if (!tile || tile.classList.contains('ft-naming')) return;
    const id = Number(tile.dataset.person);
    const p = FT.people.find(x => x.id === id) || (FT.pin && FT.pin.id === id ? FT.pin : null);
    if (!p) return;
    e.preventDefault();
    facesMenu(e.clientX, e.clientY, ftLite() ? [{ label: 'Open', run: () => facesOpenPerson(id) }] : [
      { label: 'Open', run: () => facesOpenPerson(id) },
      { label: 'Not a face', run: async () => {
        if (!await ftNotAFace([p])) return;
        FT.sel.delete(id);
        if (FT.pin && FT.pin.id === id) ftUnpin();
        ftPaintSelBar();
        ftLoadPeople();
        ftLoadReview();
      } },
    ]);
  });

  view.addEventListener('keydown', (e) => {
    const tile = e.target instanceof Element && e.target.classList.contains('ft-tile') ? e.target : null;
    if (tile && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      facesOpenPerson(Number(tile.dataset.person));
    }
  });

  view.addEventListener('mouseover', (e) => {
    const thumb = e.target instanceof Element && e.target.closest('.ft-tile .ft-thumb');
    if (thumb) ftFlipStart(thumb.closest('.ft-tile'));
  });
  view.addEventListener('mouseout', (e) => {
    if (!ftFlip) return;
    const to = e.relatedTarget instanceof Element ? e.relatedTarget.closest('.ft-thumb') : null;
    if (!to || to.closest('.ft-tile') !== ftFlip.tile) ftFlipStop();
  });
}

const ftSearchInput = debounce((v) => {
  FT.q = v.trim();
  FT.limit = FT_PAGE;
  ftUnpin();
  ftLoadPeople();
}, 200);

// Outside clicks close the name field and the popovers.
document.addEventListener('mousedown', (e) => {
  const t = e.target instanceof Element ? e.target : null;
  if (!t) return;
  if (FT.naming && !FT.naming.host.contains(t)) ftCloseNaming();
  if (!t.closest('#ftPop, [data-ft-cover], [data-ft-more], #facesMenu')) ftClosePops();
}, true);

window.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (document.getElementById('ftWaitDlg') && !document.getElementById('facesAsk')) {
    ftCloseWaiting();
    e.preventDefault();
    e.stopImmediatePropagation();
    return;
  }
  const dlg = document.getElementById('ftReviewDlg');
  if (dlg && FT.naming && dlg.contains(FT.naming.host)) ftCloseNaming();   // Esc closes the name field first
  else if (dlg) ftCloseReview();
  else if (document.getElementById('ftPop')) ftClosePops();
  else if (FT.naming) ftCloseNaming();
  else if (ftOnTab() && FT.mode === 'people' && FT.personId == null && FT.sel.size && !document.querySelector('.modal-overlay.active, .media-player-overlay.active, .settings-overlay.active, .fr-panel')) ftClearSel();
  else return;
  e.preventDefault();
  e.stopImmediatePropagation();
}, true);

window.addEventListener('resize', () => ftClosePops());
// The "Same person?" strip shows as many pairs as fit one row (ftWatchStrip
// follows its width; this is for a browser with no ResizeObserver).
if (typeof ResizeObserver !== 'function') window.addEventListener('resize', debounce(() => { if (ftOnTab() && FT.personId == null) ftFitStrip(); }, 100));

// People cards have their own Size slider now. Settings > Card size still
// sizes a person's files until that page's slider is first moved, so its
// slider shows the width the tiles have.
{
  const relayout = window.vaultRelayoutLibrary;
  window.vaultRelayoutLibrary = (...args) => {
    const r = typeof relayout === 'function' ? relayout(...args) : undefined;
    const files = document.getElementById('ftFileSize');
    if (files) files.value = String(ftSizeValue('files'));
    return r;
  };
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ftWire);
else ftWire();
