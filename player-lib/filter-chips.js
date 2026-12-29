/* =========================================================================
   FILTER CHIPS — the row under the type bubbles, and the More sheet
   =========================================================================
   Round 6 (option B2). What the user sees is a chip per filter; what the app
   READS is unchanged. Every control that applyFilters() and the saved-search
   format depend on still lives in #filterState (db-viewer.html), hidden. The
   chips set those elements' values and dispatch the same events the old
   panel dispatched, so nothing downstream knows the panel is gone.

   Row order: Rating, Duration, Language, Theme (always), then one chip for
   every other filter that is set, then More. The row keeps its height whether
   or not chips are set, so the grid never moves. */

const FCHIP_TRI = [
  { value: '',  label: 'All' },
  { value: '1', label: 'Only' },
  { value: '0', label: 'Hide' },
];

// Dupes: "Hide extras" keeps one copy of each duplicate group (server side)
const FCHIP_DUPES = [
  { value: '',  label: 'All' },
  { value: '1', label: 'Only' },
  { value: '0', label: 'Hide extras' },
];

const FCHIP_SCAN = [
  { value: '',          label: 'All' },
  { value: 'success',   label: 'Done' },
  { value: 'failed',    label: 'Failed' },
  { value: 'unscanned', label: 'Unscanned' },
];

/* One entry per filter the chips expose.
     select   reads/writes a <select> in #filterState, options come from it
     tri      reads/writes a .tri-filter group ('' / '1' / '0', or the scan
              four-way), through the same helpers the old buttons used
     duration reads/writes the two range inputs
     folder, added  read/write a hidden input
   `def` is the value that counts as "not set" — Trashed is the odd one out,
   because hiding the trash is the default, not showing everything. */
const FCHIP_DEFS = {
  // Several stars can be on at once (ratingToggle below).
  rating:      { label: 'Rating',       type: 'multi',    el: 'filterMinRating', def: '0', search: false, anyLabel: 'Any' },
  duration:    { label: 'Duration',     type: 'duration', def: null },
  language:    { label: 'Language',     type: 'select',   el: 'filterLanguage',  def: '',  search: true },
  theme:       { label: 'Theme',        type: 'select',   el: 'filterTheme',     def: '',  search: true },
  content:     { label: 'Content type', type: 'select',   el: 'filterContent',   def: '',  search: true },
  quality:     { label: 'Quality',      type: 'select',   el: 'filterQuality',   def: '',  search: false },
  song:        { label: 'Song',         type: 'select',   el: 'filterSong',      def: '',  search: true },
  // Your own stream tags (player-lib/stream-tags.js fills the list).
  streamTag:   { label: 'Stream tag',   type: 'select',   el: 'filterStreamTag', def: '',  search: true },
  // A path and a span of days, each with its own picker (player-lib/filter-folder-date.js).
  folder:      { label: 'Folder',       type: 'folder',   el: 'filterFolder',    def: '' },
  added:       { label: 'Date added',   type: 'added',    el: 'filterAdded',     def: '' },
  fave:        { label: 'Favorite',       type: 'tri', name: 'filterStarred',     def: '',  options: FCHIP_TRI },
  notes:       { label: 'Notes',        type: 'tri', name: 'filterHasNotes',    def: '',  options: FCHIP_TRI },
  flagged:     { label: 'Flagged',      type: 'tri', name: 'filterFlagged',     def: '',  options: FCHIP_TRI },
  collections: { label: 'Collections',  type: 'tri', name: 'filterCollections', def: '',  options: FCHIP_TRI },
  trashed:     { label: 'Trashed',      type: 'tri', name: 'filterTrashed',     def: '0', options: FCHIP_TRI },
  dupes:       { label: 'Dupes',        type: 'tri', name: 'filterDuplicates',  def: '',  options: FCHIP_DUPES },
  unplayable:  { label: 'Unplayable',   type: 'tri', name: 'filterFailed',      def: '',  options: FCHIP_TRI },
  scan:        { label: 'Scan',         type: 'tri', name: 'filterScanStatus',  def: '',  options: FCHIP_SCAN },
  // Folder watchers (player-lib/watchers-ui.js): the activity pill's Show buttons set these.
  missing:     { label: 'Missing',      type: 'tri', name: 'filterMissing',     def: '',  options: FCHIP_TRI },
  watchNew:    { label: 'Added since you last looked', type: 'tri', name: 'filterWatchNew', def: '',
                 options: [{ value: '', label: 'All' }, { value: '1', label: 'Only' }] },
};

const FCHIP_FIXED = ['rating', 'duration', 'language', 'theme'];
const FCHIP_EXTRA = ['folder', 'added', 'content', 'quality', 'song', 'streamTag', 'fave', 'notes', 'flagged',
  'collections', 'trashed', 'dupes', 'unplayable', 'scan', 'missing', 'watchNew'];

/* ── Duration ─────────────────────────────────────────────────────────── */
// null max = no cap. The minute scale and the weighted slider positions are
// the old ones (posToMinutes / minutesToPos in filters.js) — only the picker
// around them is new.
const FCHIP_DUR_PRESETS = [
  { label: 'Any',          min: 0,  max: null },
  { label: 'under 1 min',  min: 0,  max: 1 },
  { label: '1 to 10 min',  min: 1,  max: 10 },
  { label: 'over 10 min',  min: 10, max: null },
];

function fchipDurationRange() {
  const min = document.getElementById('durMinSlider');
  const max = document.getElementById('durMaxSlider');
  if (!min || !max) return { min: 0, max: null };
  return {
    min: posToMinutes(Number(min.value)),
    max: Number(max.value) >= 100 ? null : posToMinutes(Number(max.value)),
  };
}

function fchipSetDuration(minM, maxM) {
  const min = document.getElementById('durMinSlider');
  const max = document.getElementById('durMaxSlider');
  if (!min || !max) return;
  min.value = String(minutesToPos(minM || 0));
  max.value = maxM == null ? '100' : String(minutesToPos(maxM));
  if (typeof updateDurationUI === 'function') updateDurationUI();
  applyFilters();
}

function fchipDurationText(min, max) {
  if (!min && max == null) return 'Any';
  if (!min) return `under ${max}m`;
  if (max == null) return `over ${min}m`;
  return `${min}m to ${max}m`;
}

function fchipDurationLabel() {
  const { min, max } = fchipDurationRange();
  const preset = FCHIP_DUR_PRESETS.find(p => p.min === min && p.max === max);
  return preset ? preset.label : fchipDurationText(min, max);
}

/* ── Reading and writing one filter ───────────────────────────────────── */

/* ── Rating: one star or several ─────────────────────────────────────────
   Each star is a row of its own, and any number can be on: 4 and 5 on shows
   the files rated 4 or 5 ("4 and up" is two clicks). The value is the picks
   joined by commas, in this order ('eq4,eq5'), or '0' for any rating; one
   pick alone is the value it always was ('eq3', 'unrated'). Searches saved
   before hold '1'..'5', meaning that star and up: they come back as the
   same stars picked (3 is 3, 4 and 5). */
const RATING_CHOICES = [
  { value: 'unrated', label: 'Unrated' },
  { value: 'eq1', label: '★ 1' },
  { value: 'eq2', label: '★★ 2' },
  { value: 'eq3', label: '★★★ 3' },
  { value: 'eq4', label: '★★★★ 4' },
  { value: 'eq5', label: '★★★★★ 5' },
];

/** The picks a Rating value holds, in list order ([] for any rating). */
function ratingPicks(value) {
  const all = RATING_CHOICES.map(c => c.value);
  const v = String(value == null ? '0' : value);
  if (/^[1-5]$/.test(v)) return all.slice(all.indexOf(`eq${v}`));   // old "and up"
  const parts = v.split(',');
  return all.filter(p => parts.includes(p));
}

/** The Rating value for these picks. All six on is every file: any rating. */
function ratingValue(picks) {
  const on = RATING_CHOICES.map(c => c.value).filter(p => picks.includes(p));
  return on.length && on.length < RATING_CHOICES.length ? on.join(',') : '0';
}

/** A Rating value as the list shows it (an old "3 and up" becomes 3, 4 and 5). */
function ratingNormalize(value) {
  return ratingValue(ratingPicks(value));
}

/** One row clicked: on if it was off, off if it was on. */
function ratingToggle(value, pick) {
  const picks = ratingPicks(value);
  return ratingValue(picks.includes(pick) ? picks.filter(p => p !== pick) : picks.concat(pick));
}

/** The words on a set Rating chip: "★★★ 3", "4 or 5 stars", "Unrated or 1 star". */
function ratingLabel(value) {
  const picks = ratingPicks(value);
  if (!picks.length) return 'Any';
  if (picks.length === 1) return RATING_CHOICES.find(c => c.value === picks[0]).label;
  const stars = picks.filter(p => p !== 'unrated').map(p => Number(p.slice(2)));
  const words = (picks.includes('unrated') ? ['Unrated'] : []).concat(stars.map(String));
  const list = words.length > 1 ? `${words.slice(0, -1).join(', ')} or ${words[words.length - 1]}` : words[0];
  return stars.length ? `${list} ${stars.length === 1 && stars[0] === 1 ? 'star' : 'stars'}` : list;
}

function fchipValue(key) {
  const d = FCHIP_DEFS[key];
  if (!d) return null;
  if (d.el) return document.getElementById(d.el)?.value ?? d.def;
  if (d.type === 'tri') return getTriFilterValue(d.name);
  if (d.type === 'duration') {
    const { min, max } = fchipDurationRange();
    return (min === 0 && max == null) ? null : `${min}|${max}`;
  }
  return null;
}

function fchipIsSet(key) {
  return fchipValue(key) !== FCHIP_DEFS[key].def;
}

/** The words on a set chip, after "Language:". */
function fchipValueLabel(key) {
  const d = FCHIP_DEFS[key];
  if (d.type === 'duration') return fchipDurationLabel();
  const v = fchipValue(key);
  if (d.type === 'tri') return (d.options.find(o => o.value === v)?.label) || v;
  if (d.type === 'multi') return ratingLabel(v);
  if (d.type === 'folder') return folderLabel(v);
  if (d.type === 'added') return addedLabel(v);
  const sel = document.getElementById(d.el);
  if (!sel) return v;
  const opt = [...sel.options].find(o => o.value === v);
  return opt ? opt.textContent.trim() : v;
}

/* ── Counts ───────────────────────────────────────────────────────────────
   Every option row carries how many files in the library carry that value.
   Counted over the whole library rather than the current result set, so the
   numbers are stable while you type in the search box and a value with 0
   next to it is honestly empty rather than "empty given what else you set".

   The server keeps these (GET /api/library/facets, held in Library.facets)
   and the popovers read them as they are. Collections is deliberately left
   out, and Song too, because music.js already bakes "(N)" into those option
   labels. Theme carries the most used 1,000; a theme found through the
   popover's search box brings its own count. */

let _fchipCounts = null;     // { src, maps }

function fchipCountMaps() {
  const f = typeof Library !== 'undefined' ? Library.facets : null;
  if (!f) return null;
  if (_fchipCounts && _fchipCounts.src === f) return _fchipCounts.maps;
  const toMap = (obj) => new Map(Object.entries(obj || {}));
  const maps = {
    total: f.total || 0,
    content: toMap(f.content), language: toMap(f.language), quality: toMap(f.quality),
    theme: toMap(f.theme),
    rating: { unrated: 0, 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, ...(f.rating || {}) },
    fave: f.fave || 0, notes: f.notes || 0, flagged: f.flagged || 0, trashed: f.trashed || 0,
    unplayable: f.unplayable || 0, dupes: f.dupes || 0,
    missing: f.missing || 0, watchNew: f.watchNew || 0,
    scan: { success: 0, failed: 0, unscanned: 0, ...(f.scan || {}) },
  };
  _fchipCounts = { src: f, maps };
  return maps;
}

/** Themes beyond the facets' top 1,000 come from the server as you type (6.9). */
function themeSearchIsRemote() {
  const f = typeof Library !== 'undefined' ? Library.facets : null;
  if (!f || !f.theme || f.themeTotal == null) return false;
  return f.themeTotal > Object.keys(f.theme).length;
}

async function fetchThemeMatches(q) {
  const resp = await fetch(`/api/library/themes?q=${encodeURIComponent(q)}&limit=200`);
  if (!resp.ok) return null;
  const data = await resp.json();
  return Array.isArray(data.themes) ? data.themes.map(t => ({ value: t.value, label: t.value, count: t.count })) : null;
}

/** While the search index builds, the Theme filter waits with it. */
function themeChipWaiting() {
  return typeof Library !== 'undefined' && Library.index && Library.index.state !== 'ready';
}

/**
 * The Rating list's counts. The server counts "N and up" (a 4-star file
 * counts towards 1 to 4, lib/library-facets.js); exactly N is N and up less
 * N+1 and up.
 */
function fchipRatingCounts(total, up) {
  const r = (i) => Number(up && up[i]) || 0;
  const out = { '0': total, unrated: r('unrated') };
  for (let i = 1; i <= 5; i++) {
    out[`eq${i}`] = Math.max(0, r(i) - (i < 5 ? r(i + 1) : 0));
  }
  return out;
}

/** { optionValue: count } for one filter, or null when it does not do counts. */
function fchipCountsFor(key) {
  const c = fchipCountMaps();
  if (!c) return null;
  const fromMap = (map) => ({ '': c.total, ...Object.fromEntries(map) });
  const tri = (n) => ({ '': c.total, '1': n, '0': c.total - n });
  switch (key) {
    case 'content':    return fromMap(c.content);
    case 'language':   return fromMap(c.language);
    case 'quality':    return fromMap(c.quality);
    case 'theme':      return fromMap(c.theme);
    case 'rating':     return fchipRatingCounts(c.total, c.rating);
    case 'fave':       return tri(c.fave);
    case 'notes':      return tri(c.notes);
    case 'flagged':    return tri(c.flagged);
    case 'trashed':    return tri(c.trashed);
    case 'unplayable': return tri(c.unplayable);
    case 'dupes':      return tri(c.dupes);
    case 'missing':    return tri(c.missing);
    case 'watchNew':   return { '': c.total, '1': c.watchNew };
    case 'scan':       return { '': c.total, success: c.scan.success,
                                failed: c.scan.failed, unscanned: c.scan.unscanned };
    default:           return null;   // collections, song
  }
}

/** The list a chip's popover offers. "Any" is always first. */
function fchipItems(key) {
  const d = FCHIP_DEFS[key];
  const counts = fchipCountsFor(key);
  const tally = (list) => counts
    ? list.map(it => ({ ...it, count: counts[it.value] != null ? counts[it.value] : 0 }))
    : list;

  if (d.type === 'tri') return tally(d.options.slice());
  if (d.type === 'multi') return tally([{ value: d.def, label: d.anyLabel }].concat(RATING_CHOICES));
  const sel = document.getElementById(d.el);
  if (!sel) return [];
  const opts = [...sel.options];
  // Option 0 is the "All Languages" placeholder — it becomes plain "Any".
  return tally([{ value: d.def, label: d.anyLabel || 'Any' }]
    .concat(opts.slice(1).map(o => ({ value: o.value, label: o.textContent.trim() }))));
}

/** Write one filter, then let the existing plumbing re-run the filters. */
function fchipSet(key, value) {
  const d = FCHIP_DEFS[key];
  if (!d) return;
  if (d.el) {
    const sel = document.getElementById(d.el);
    if (!sel) return;
    sel.value = value;
    sel.dispatchEvent(new Event('change'));   // the same event the panel fired
  } else if (d.type === 'tri') {
    setTriFilterValue(d.name, value);
    applyFilters();
  }
}

function fchipClear(key) {
  const d = FCHIP_DEFS[key];
  if (d.type === 'duration') fchipSetDuration(0, null);
  else fchipSet(key, d.def);
}

/* ── Chip markup ──────────────────────────────────────────────────────── */

/** Hovering a set chip: the whole path, where the chip shows only the folder's name. */
function fchipValueTitle(key) {
  return FCHIP_DEFS[key].type === 'folder' ? fchipValue(key) : '';
}

/* Carets and the clear ×: Classic's glyphs, Modern's line icons. */
function fchipCaretInner() {
  return '<span class="vi-c">▾</span>' + (typeof vaultIcon === 'function' ? vaultIcon('caret', 'modern-only') : '');
}
function fchipCaretHtml() {
  return `<span class="fchip-caret" aria-hidden="true">${fchipCaretInner()}</span>`;
}
function fchipClearInner() {
  return typeof vaultIconSwap === 'function' ? vaultIconSwap('×', 'close') : '×';
}

/* The chip is a <span> holding a button, not a single <button>, because the ×
   is a control of its own and a button inside a button is not valid HTML (the
   browser unnests it and the × stops working). It still reads and behaves as
   one pill. */
function fchipHtml(key) {
  const d = FCHIP_DEFS[key];
  const set = fchipIsSet(key);
  const value = set ? fchipValueLabel(key) : '';
  const waiting = key === 'theme' && themeChipWaiting();
  return `<span class="fchip${set ? ' is-set' : ''}${waiting ? ' is-waiting' : ''}" data-fchip-wrap="${key}"${waiting ? ' title="Available when search is ready."' : ''}>
    <button type="button" class="fchip-main" data-fchip="${key}"
            aria-haspopup="true" aria-expanded="false"${waiting ? ' aria-disabled="true"' : ''}>
      <span class="fchip-name">${escapeHtml(d.label)}${set ? ':' : ''}</span>
      ${set ? `<span class="fchip-value" title="${escapeHtml(fchipValueTitle(key))}">${escapeHtml(String(value))}</span>`
            : fchipCaretHtml()}
    </button>
    ${set ? `<button type="button" class="fchip-x" data-fchip-clear="${key}"
        title="Clear this filter" aria-label="Clear the ${escapeHtml(d.label)} filter">${fchipClearInner()}</button>` : ''}
  </span>`;
}

/* Repaint one chip where it stands, instead of building a new one over the
   top of it. A chip whose value changed is still the same chip, and throwing
   its button away takes with it the popover anchored to it, the focus ring on
   it, and any click still being delivered through it. Only what changed is
   touched, and the button element itself is never replaced. */
function fchipPatch(wrap) {
  const key = wrap?.dataset?.fchipWrap;
  const d = FCHIP_DEFS[key];
  const main = wrap?.querySelector('.fchip-main');
  if (!d || !main) return;

  const set = fchipIsSet(key);
  wrap.classList.toggle('is-set', set);
  if (key === 'theme') {
    const waiting = themeChipWaiting();
    wrap.classList.toggle('is-waiting', waiting);
    if (waiting) {
      wrap.title = 'Available when search is ready.';
      main.setAttribute('aria-disabled', 'true');
    } else {
      wrap.removeAttribute('title');
      main.removeAttribute('aria-disabled');
    }
  }

  const name = main.querySelector('.fchip-name');
  if (name) name.textContent = d.label + (set ? ':' : '');

  let value = main.querySelector('.fchip-value');
  let caret = main.querySelector('.fchip-caret');
  if (set) {
    if (caret) { caret.remove(); caret = null; }
    if (!value) {
      value = document.createElement('span');
      value.className = 'fchip-value';
      main.appendChild(value);
    }
    value.textContent = String(fchipValueLabel(key));
    value.title = fchipValueTitle(key);
  } else {
    if (value) { value.remove(); value = null; }
    if (!caret) {
      caret = document.createElement('span');
      caret.className = 'fchip-caret';
      caret.setAttribute('aria-hidden', 'true');
      caret.innerHTML = fchipCaretInner();
      main.appendChild(caret);
    }
  }

  const x = wrap.querySelector('.fchip-x');
  if (set && !x) {
    const clear = document.createElement('button');
    clear.type = 'button';
    clear.className = 'fchip-x';
    clear.dataset.fchipClear = key;
    clear.title = 'Clear this filter';
    clear.setAttribute('aria-label', `Clear the ${d.label} filter`);
    clear.innerHTML = fchipClearInner();
    wrap.appendChild(clear);
  } else if (!set && x) {
    x.remove();
  }
}

/* ── Keeping the row to one line ──────────────────────────────────────────
   The chip row is a single line whose height never changes, because the grid
   sits directly under it and a row that grew a second line would push every
   tile down. Rating, Duration, Language, Theme and More always show. The set
   chips from the More group show only while they fit; the ones that do not
   are folded away and counted on the More chip ("More (3) ▾"). A folded
   filter is still set, and still visible and editable inside the sheet. */

const FCHIP_MORE_LABEL = 'More';

let _fchipRowObserver = null;

function fchipMoreLabel(folded) {
  return (folded > 0 ? `More (${folded}) ` : `${FCHIP_MORE_LABEL} `) + fchipCaretHtml();
}

function fchipFitRow(host) {
  host = host || document.getElementById('filterChipRow');
  const more = host?.querySelector('#moreFiltersChip');
  if (!more) return;

  // Start from everything shown, so shrinking and growing both work from the
  // same baseline rather than from whatever the last pass decided.
  const extras = [...host.querySelectorAll('[data-fchip-wrap]')]
    .filter(el => FCHIP_EXTRA.includes(el.dataset.fchipWrap));
  extras.forEach(el => el.classList.remove('fchip-folded'));
  more.innerHTML = fchipMoreLabel(0);
  // Face search's "Find a person" (player-lib/faces.js) gives way in steps:
  // full label, then the icon alone, then into the More sheet. It is a tool,
  // not a filter, so it never counts on the More chip.
  const face = host.querySelector('#findPersonChip');
  const setFace = (step) => {
    if (!face) return;
    face.classList.toggle('fchip-folded', step === 'folded');
    face.textContent = step === 'full' ? face.dataset.full : face.dataset.compact;
    host.classList.toggle('faces-chip-folded', step === 'folded');
  };
  setFace('full');

  const avail = host.clientWidth;
  if (!avail) return;          // collapsed or not laid out yet; the observer refits

  const gap = parseFloat(getComputedStyle(host).columnGap) || 0;
  const width = (el) => (el.classList.contains('fchip-folded') ? -gap : el.getBoundingClientRect().width);
  // n items need n-1 gaps: one gap per item, minus the one More does not need.
  const fixed = [...host.children]
    .filter(el => el !== more && el !== face && !extras.includes(el))
    .reduce((n, el) => n + width(el) + gap, 0);
  const used = (shown) => fixed + (face ? width(face) + gap : 0)
    + shown.reduce((n, el) => n + width(el) + gap, 0) + width(more);

  if (face && used(extras) > avail) setFace('compact');
  let folded = 0;
  while (folded < extras.length) {
    if (used(extras.slice(0, extras.length - folded)) <= avail) break;
    folded++;
    extras[extras.length - folded].classList.add('fchip-folded');
    // Re-measured next round on purpose: "More (3) ▾" is wider than "More ▾".
    more.innerHTML = fchipMoreLabel(folded);
  }
  if (face && used([]) > avail) setFace('folded');

  more.classList.toggle('is-set', folded > 0);
  more.title = folded === 0
    ? 'Every other filter, in one sheet'
    : `Every other filter, in one sheet. ${folded} set filter${folded === 1 ? '' : 's'} did not fit up here.`;
}

/** Every chip the row shows right now, in order. */
function fchipRowKeys() {
  return FCHIP_FIXED.concat(FCHIP_EXTRA.filter(fchipIsSet));
}

function renderFilterChipRow() {
  const host = document.getElementById('filterChipRow');
  if (!host) return;

  const keys = fchipRowKeys();
  const here = [...host.querySelectorAll('[data-fchip-wrap]')].map(el => el.dataset.fchipWrap);
  const sameChips = host.querySelector('#moreFiltersChip') &&
    here.length === keys.length && here.every((k, i) => k === keys[i]) &&
    // Face search's "Find a person" button sits before More (player-lib/faces.js)
    !!host.querySelector('#findPersonChip') === !!(typeof facesFindChipHtml === 'function' && facesFindChipHtml());

  if (sameChips) {
    // The same chips with new values on them: repaint them in place. Setting
    // a filter used to rebuild this row from scratch, which pulled the chip
    // the user was working with out of the page mid-click.
    host.querySelectorAll('[data-fchip-wrap]').forEach(fchipPatch);
  } else {
    // Keep keyboard focus where it was: a chip that is re-rendered because its
    // own value changed should not drop the user back to the top of the page.
    const focused = document.activeElement?.closest?.('[data-fchip-wrap]')?.dataset.fchipWrap;
    const focusedX = document.activeElement?.hasAttribute?.('data-fchip-clear');

    host.innerHTML = keys.map(fchipHtml).join('') +
      (typeof facesFindChipHtml === 'function' ? facesFindChipHtml() : '') +
      `<button type="button" class="fchip fchip-more" id="moreFiltersChip"
         aria-haspopup="true" aria-expanded="false"
         title="Every other filter, in one sheet">${fchipMoreLabel(0)}</button>`;

    if (focused) {
      const wrap = host.querySelector(`[data-fchip-wrap="${focused}"]`);
      const target = (focusedX && wrap?.querySelector('.fchip-x')) || wrap?.querySelector('.fchip-main');
      target?.focus();
    }
  }

  // Fold whatever does not fit BEFORE anything measures the row.
  fchipFitRow(host);

  // A rebuild writes the More chip out fresh, so it comes back with
  // aria-expanded="false". Put the truth back.
  if (moreSheetIsOpen()) {
    host.querySelector('#moreFiltersChip')?.setAttribute('aria-expanded', 'true');
    syncMoreSheet();
    // A chip appearing or leaving changes the row's wrap, and the sheet hangs
    // off the bottom of that row.
    if (typeof positionFiltersPanel === 'function') positionFiltersPanel();
  }

  updateClearFiltersButton();
  updateSearchOptionsButton();
  // The Filters button counts filters the Collections tab is hiding (player-lib/filter-rail.js).
  if (typeof railUpdateToggle === 'function') railUpdateToggle();
  // The Modern look's left rail shows the same filters (player-lib/filter-rail.js).
  if (typeof renderFilterRail === 'function') renderFilterRail();
}

/* ── Popovers ─────────────────────────────────────────────────────────── */

/* The list filters: an open set of values read off the library, where "in
   which order" is a real question. Rating and Duration are scales the user
   already knows the order of, and the tri and scan filters are three or four
   fixed options, so neither gets a toggle that could only make them worse. */
const FCHIP_SORTABLE = ['content', 'language', 'theme', 'song', 'quality'];

function fchipPopSort(key) {
  return typeof window.vaultPopSort === 'function' ? window.vaultPopSort(key) : 'az';
}

function openChipPopover(key, anchor) {
  const d = FCHIP_DEFS[key];
  if (!d) return;
  if (d.type === 'duration') return openDurationPopover(anchor);
  if (d.type === 'folder') return openFolderPopover(anchor);
  if (d.type === 'added') return openAddedPopover(anchor);
  if (key === 'theme' && themeChipWaiting()) return;
  if (d.type === 'multi') {
    // Each star row turns on or off and the list stays open, so several can
    // be picked; Any clears them and closes it.
    const picked = () => { const p = ratingPicks(fchipValue(key)); return p.length ? p : [d.def]; };
    openFilterPopover(anchor, {
      title: d.label,
      items: fchipItems(key),
      selected: picked(),
      multi: { clearValue: d.def, selected: picked },
      searchable: false,
      onPick: (v) => fchipSet(key, v === d.def ? d.def : ratingToggle(fchipValue(key), v)),
    });
    return;
  }
  const sortable = FCHIP_SORTABLE.includes(key);
  openFilterPopover(anchor, {
    title: d.label,
    items: fchipItems(key),
    selected: fchipValue(key),
    searchable: !!d.search,
    // A big library has more themes than the list carries: typing asks the
    // server, so every theme can still be found.
    remoteSearch: key === 'theme' && themeSearchIsRemote() ? fetchThemeMatches : null,
    sort: sortable ? {
      mode: fchipPopSort(key),
      onChange: (mode) => window.vaultSetPopSort?.(key, mode),
    } : null,
    onPick: (v) => {
      if (key === 'theme' && typeof ensureSelectOption === 'function') {
        ensureSelectOption(document.getElementById(d.el), v);
      }
      fchipSet(key, v);
    },
  });
}

function openDurationPopover(anchor) {
  const cur = fchipDurationRange();
  openFilterPopover(anchor, {
    title: 'Duration',
    items: [],
    body: `
      <div class="fpop-pills" role="group" aria-label="Duration presets">
        ${FCHIP_DUR_PRESETS.map((p, i) => `
          <button type="button" class="fpop-pill${p.min === cur.min && p.max === cur.max ? ' is-on' : ''}"
                  data-dur-preset="${i}"${i === 0 ? ' data-fpop-focus="1"' : ''}>${p.label}</button>`).join('')}
      </div>
      <div class="fpop-range">
        <div class="fpop-range-label" id="fpopDurLabel"></div>
        <div class="duration-slider">
          <div class="duration-track"><div class="duration-fill" id="fpopDurFill"></div></div>
          <input type="range" id="fpopDurMin" min="0" max="100" step="1" value="${minutesToPos(cur.min)}"
                 aria-label="Shortest">
          <input type="range" id="fpopDurMax" min="0" max="100" step="1" value="${cur.max == null ? 100 : minutesToPos(cur.max)}"
                 aria-label="Longest">
        </div>
        <button type="button" class="fpop-use" id="fpopDurUse"></button>
      </div>`,
    wireBody: (el, api) => {
      const min = el.querySelector('#fpopDurMin');
      const max = el.querySelector('#fpopDurMax');
      const label = el.querySelector('#fpopDurLabel');
      const fill = el.querySelector('#fpopDurFill');
      const use = el.querySelector('#fpopDurUse');
      const read = () => ({
        min: posToMinutes(Number(min.value)),
        max: Number(max.value) >= 100 ? null : posToMinutes(Number(max.value)),
      });
      const paint = () => {
        if (Number(min.value) > Number(max.value)) min.value = max.value;
        const r = read();
        label.textContent = fchipDurationText(r.min, r.max);
        fill.style.left = `${min.value}%`;
        fill.style.width = `${Math.max(0, Number(max.value) - Number(min.value))}%`;
        use.textContent = `Use ${fchipDurationText(r.min, r.max)}`;
      };
      paint();
      [min, max].forEach(s => s.addEventListener('input', paint));
      use.addEventListener('click', () => {
        const r = read();
        api.close();
        fchipSetDuration(r.min, r.max);
      });
      el.querySelectorAll('[data-dur-preset]').forEach(btn => {
        btn.addEventListener('click', () => {
          const p = FCHIP_DUR_PRESETS[Number(btn.dataset.durPreset)];
          api.close();
          fchipSetDuration(p.min, p.max);
        });
      });
      // Arrow keys belong to the sliders and pills here, not to a list.
      el.querySelector('.fpop-pill')?.classList.add('fpop-focusable');
    },
  });
}

/* ── The More sheet ───────────────────────────────────────────────────── */
/* One sheet, three groups. Language, Theme, Duration and Rating are not
   repeated here — they are always in the row above. Setting anything updates
   the state and the row immediately, and the sheet stays open. */

const FCHIP_SHEET = [
  { title: 'About the file', chips: ['folder', 'added', 'content', 'song', 'quality', 'streamTag'] },
  { title: 'Your marks',     segs: ['fave', 'notes', 'flagged', 'collections'] },
  { title: 'Housekeeping',   segs: ['trashed', 'dupes', 'unplayable', 'scan'] },
];

function fsegHtml(key) {
  const d = FCHIP_DEFS[key];
  const v = fchipValue(key);
  return `<div class="fseg-row" data-fseg-row="${key}">
    <span class="fseg-label" id="fsegLabel_${key}">${escapeHtml(d.label)}</span>
    <span class="fseg" role="group" aria-labelledby="fsegLabel_${key}">
      ${d.options.map(o => `
        <button type="button" class="fseg-btn" data-fseg="${key}" data-fseg-value="${escapeHtml(o.value)}"
                aria-pressed="${o.value === v ? 'true' : 'false'}">${escapeHtml(o.label)}</button>`).join('')}
    </span>
  </div>`;
}

/* The three groups sit side by side in a grid that falls to two columns and
   then to one as the sheet narrows (css/filter-chips.css), so a sheet that
   was eight full-width lines tall is now about one group tall with the other
   two beside it. Tab still walks one column at a time, because the DOM order
   is still group by group. */
function renderMoreSheet() {
  const sheet = document.getElementById('moreFiltersSheet');
  if (!sheet) return;
  sheet.innerHTML = `<div class="fsheet-cols">${FCHIP_SHEET.map(g => `
    <div class="fsheet-group">
      <h4 class="fsheet-h">${escapeHtml(g.title)}</h4>
      ${g.chips ? `<div class="fsheet-chips">${g.chips.map(fchipHtml).join('')}</div>` : ''}
      ${g.segs ? `<div class="fsheet-rows">${g.segs.map(fsegHtml).join('')}</div>` : ''}
    </div>`).join('')}</div>
    ${typeof facesSheetHtml === 'function' ? facesSheetHtml() : ''}`;
}

/** Repaint the sheet's pressed states and chip labels without rebuilding it. */
function syncMoreSheet() {
  const sheet = document.getElementById('moreFiltersSheet');
  if (!sheet) return;
  sheet.querySelectorAll('[data-fseg-row]').forEach(row => {
    const v = fchipValue(row.dataset.fsegRow);
    row.querySelectorAll('.fseg-btn').forEach(b =>
      b.setAttribute('aria-pressed', b.dataset.fsegValue === v ? 'true' : 'false'));
  });
  // Repainted, not rebuilt. Swapping a chip for a fresh copy of itself used
  // to detach the button an open popover was anchored to — and the popover
  // then closed itself the next time anything scrolled or resized.
  sheet.querySelectorAll('[data-fchip-wrap]').forEach(fchipPatch);
}

function moreSheetIsOpen() {
  return document.getElementById('moreFiltersSheet')?.classList.contains('active') === true;
}

/* ── Options menu (the four search modifiers) ─────────────────────────── */

const FCHIP_SEARCH_OPTIONS = [
  { id: 'metadataOnly',   label: 'Metadata only', desc: 'Search tags, notes and descriptions only, not the file name or path.' },
  { id: 'fuzzySearch',    label: 'Fuzzy',         desc: 'Match file names and tags that are spelled almost the same.' },
  { id: 'semanticSearch', label: 'Semantic',      desc: 'Find by meaning rather than keywords, using a local model.' },
  { id: 'subtitleSearch', label: 'Subtitles',     desc: 'Also search English subtitle text and transcripts.' },
];

function searchOptionsOnCount() {
  return FCHIP_SEARCH_OPTIONS.filter(o => document.getElementById(o.id)?.checked).length;
}

function updateSearchOptionsButton() {
  const btn = document.getElementById('searchOptionsBtn');
  if (!btn) return;
  const n = searchOptionsOnCount();
  btn.innerHTML = (n ? `Options (${n}) ` : 'Options ') + fchipCaretHtml();
  btn.classList.toggle('is-set', n > 0);
}

function openSearchOptionsPopover(anchor) {
  openFilterPopover(anchor, {
    title: 'Search options',
    items: [],
    body: `<div class="fpop-checks" role="group" aria-label="Search options">
      ${FCHIP_SEARCH_OPTIONS.map(o => `
        <label class="fpop-check">
          <input type="checkbox" data-search-opt="${o.id}" ${document.getElementById(o.id)?.checked ? 'checked' : ''}>
          <span class="fpop-check-text">
            <span class="fpop-check-label">${escapeHtml(o.label)}</span>
            <span class="fpop-check-desc">${escapeHtml(o.desc)}</span>
          </span>
        </label>`).join('')}
    </div>`,
    wireBody: (el) => {
      el.querySelectorAll('[data-search-opt]').forEach(box => {
        box.addEventListener('change', () => {
          const target = document.getElementById(box.dataset.searchOpt);
          if (!target) return;
          target.checked = box.checked;
          target.dispatchEvent(new Event('change'));  // the same event as before
          updateSearchOptionsButton();
        });
      });
      el.querySelector('input')?.classList.add('fpop-focusable');
    },
  });
}

/* ── Clear filters ────────────────────────────────────────────────────── */

/**
 * How many filters are narrowing the grid: each set chip, the type pick,
 * the file extensions and Plays here. The search text and the search options
 * (Metadata only, Fuzzy...) are left out, unlike the rail's "in use" list:
 * they change what a search matches, they hide nothing without search text.
 */
function activeFilterCount() {
  let n = Object.keys(FCHIP_DEFS).filter(fchipIsSet).length;
  if (typeof selectedMediaTypes !== 'undefined' && selectedMediaTypes.length) n++;
  if (typeof selectedExtensions !== 'undefined' && selectedExtensions.length) n++;
  if (typeof safeOnly !== 'undefined' && safeOnly) n++;
  return n;
}

/** Is anything at all narrowing the grid (search text aside)? */
function anyFilterIsSet() {
  return activeFilterCount() > 0;
}

/* Clear filters clears the filters and keeps the search text (app.js). With
   no filter set but text in the search box, the same button reads "Clear
   search" and clears the text instead, so it is never a dead button over a
   search that matched nothing. */
function updateClearFiltersButton() {
  const btn = document.getElementById('clearFiltersBtn');
  if (!btn) return;
  const on = anyFilterIsSet();
  const text = !on && !!document.getElementById('searchInput')?.value.trim();
  btn.disabled = !on && !text;
  btn.dataset.mode = text ? 'search' : 'filters';
  const label = text ? 'Clear search' : 'Clear filters';
  if (btn.textContent !== label) btn.textContent = label;
  btn.title = on ? 'Clear every filter. The search text stays.'
    : text ? 'Clear the search box' : 'No filters set';
}

// Capture phase on the document runs before app.js's listener on the button.
document.addEventListener('click', (e) => {
  const btn = e.target.closest?.('#clearFiltersBtn');
  if (!btn || btn.dataset.mode !== 'search' || btn.disabled) return;
  e.stopPropagation();
  if (typeof clearSearchInput === 'function') clearSearchInput();
}, true);

// Typing changes what the button should say before the search has run.
document.addEventListener('input', (e) => {
  if (e.target && e.target.id === 'searchInput') updateClearFiltersButton();
});

/* ── Wiring ───────────────────────────────────────────────────────────── */

/* Read off the event's path rather than off e.target. These listeners sit on
   the document next to others that re-render the row and the sheet, and a
   control that has been replaced since the click was dispatched has nothing
   above it any more for closest() to walk. */
document.addEventListener('click', (e) => {
  const chip = eventPathTarget(e, '[data-fchip]');
  if (chip) { openChipPopover(chip.dataset.fchip, chip); return; }

  const x = eventPathTarget(e, '[data-fchip-clear]');
  if (x) { e.stopPropagation(); fchipClear(x.dataset.fchipClear); return; }

  const seg = eventPathTarget(e, '[data-fseg]');
  if (seg) { fchipSet(seg.dataset.fseg, seg.dataset.fsegValue); return; }

  const opts = eventPathTarget(e, '#searchOptionsBtn');
  if (opts) { openSearchOptionsPopover(opts); return; }
});

/* Enter and Space open a chip. A native <button> does that on its own, but
   spelling it out keeps Space from scrolling the page underneath and gives
   the sheet's segments the same behaviour as the row. preventDefault stops
   the browser's own synthesized click, so nothing fires twice. */
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== ' ' && e.key !== 'Spacebar') return;
  const t = eventPathTarget(e, '[data-fchip], [data-fchip-clear], [data-fseg], #searchOptionsBtn, #moreFiltersChip');
  if (!t) return;
  e.preventDefault();
  t.click();
});

document.addEventListener('DOMContentLoaded', () => {
  renderFilterChipRow();
  updateSearchOptionsButton();

  // The row's width moves with the window and with the search section opening
  // and closing, and what fits moves with it. Kept in a variable rather than
  // left anonymous, so nothing can collect the observer out from under us.
  const host = document.getElementById('filterChipRow');
  if (host && typeof ResizeObserver === 'function') {
    _fchipRowObserver = new ResizeObserver(() => fchipFitRow(host));
    _fchipRowObserver.observe(host);
  }
  window.addEventListener('resize', () => fchipFitRow());
});
