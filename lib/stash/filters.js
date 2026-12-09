/**
 * Stash saved filters -> Vault saved searches, only when every part fits
 * (STASH_IMPORT_SPEC): mode SCENES; search words; a rating rule; a length
 * rule; exactly one included studio (no search words with it: Vault finds a
 * studio's files when the search text is the studio's name, so the two
 * cannot be saved together); a sort Vault has (any other sort becomes
 * Vault's default, which is not a miss). Anything else is left out and
 * listed with the reason in plain words.
 *
 * A fitting filter becomes exactly what the page itself saves
 * (player-lib/saved-searches.js captureCurrentFilterState).
 */

'use strict';

const MODE_WORDS = {
  PERFORMERS: 'performers', STUDIOS: 'studios', TAGS: 'tags', GROUPS: 'groups', MOVIES: 'groups',
  GALLERIES: 'galleries', IMAGES: 'images', SCENE_MARKERS: 'markers', CHAPTERS: 'chapters',
};

const CRITERION_WORDS = {
  tags: 'tags', performers: 'people', performer_tags: 'people\'s tags', performer_count: 'number of people',
  performer_favorite: 'favorite people', performer_age: 'people\'s age', play_count: 'play count',
  play_duration: 'time played', last_played_at: 'last played', resume_time: 'resume time',
  resolution: 'picture size', orientation: 'orientation', path: 'folder', organized: 'organized',
  o_counter: 'O count', interactive: 'interactive', interactive_speed: 'interactive speed', captions: 'captions',
  galleries: 'galleries', groups: 'groups', movies: 'groups', stash_id_endpoint: 'Stash IDs', stash_id: 'Stash IDs',
  has_markers: 'markers', is_missing: 'missing details', duplicated: 'duplicates', file_count: 'number of files',
  title: 'title', details: 'details', code: 'code', director: 'director', url: 'links', date: 'date',
  created_at: 'date added', updated_at: 'date changed', video_codec: 'video codec', audio_codec: 'audio codec',
  framerate: 'frame rate', bitrate: 'bit rate', phash: 'phash', phash_distance: 'phash', checksum: 'checksum',
  oshash: 'oshash', tag_count: 'number of tags', custom_fields: 'custom fields', rating: 'rating', studios: 'studios',
  scene_markers: 'markers', file_mod_time: 'file date', marker_count: 'markers',
};

/** Stash sort key -> Vault sort field. Anything else: Vault's default (not a miss). */
const SORTS = {
  created_at: 'added', title: 'name', path: 'name', rating: 'rating', duration: 'duration',
  filesize: 'size', file_size: 'size', play_count: 'views', o_counter: 'done',
};
const DEFAULT_SORT = 'added_desc';
const MAX_REASONS = 8;      // rules named in a reason
const MAX_KEY_WORDS = 60;   // characters of an unknown rule's name

/** table[key] only when the table has that key itself (a filter may name constructor or __proto__). */
const own = (table, key) => (Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined);

/** The whole state the page saves, nothing set. */
function defaultState() {
  return {
    searchText: '', metadataOnly: false, fuzzySearch: false, semanticSearch: false,
    mediaTypes: ['video'], safeOnly: false,
    filterContent: '', filterLanguage: '', filterCollections: '', filterStarred: '', filterHasNotes: '',
    filterDuplicates: '', filterFlagged: '', filterScanStatus: '', filterMinRating: '0',
    filterTheme: '', filterQuality: '', durMin: 0, durMax: null, selectedExtensions: [],
    sortValue: DEFAULT_SORT, favesFirst: false,
  };
}

function parse(s) {
  if (s == null || s === '') return {};
  try {
    const v = JSON.parse(s);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

const listWords = (a) => (a.length <= 1 ? a.join('') : `${a.slice(0, -1).join(', ')} and ${a[a.length - 1]}`);
const starOf = (v) => Math.min(5, Math.max(1, Math.round(Number(v) / 20)));
const numVal = (x) => (x != null && typeof x === 'object' ? x.value : x);
const num2 = (x) => (x != null && typeof x === 'object' ? x.value2 : undefined);

function ratingPicks(c, scale) {
  const v = Number(numVal(c.value)) * scale;
  const v2 = Number(num2(c.value)) * scale;
  let lo;
  let hi = 5;
  if (c.modifier === 'GREATER_THAN') lo = starOf(v + 1);
  else if (c.modifier === 'EQUALS') { lo = starOf(v); hi = lo; } else if (c.modifier === 'BETWEEN' && Number.isFinite(v2)) { lo = starOf(v); hi = starOf(v2); } else return null;
  if (!Number.isFinite(v) || lo > hi) return null;
  const picks = [];
  for (let s = lo; s <= hi; s++) picks.push(`eq${s}`);
  return picks.join(',');
}

function lengthRange(c) {
  const v = Number(numVal(c.value));
  const v2 = Number(num2(c.value));
  const min = (x) => Math.max(0, Math.round(x / 60));
  if (!Number.isFinite(v)) return null;
  if (c.modifier === 'GREATER_THAN') return { durMin: min(v), durMax: null };
  if (c.modifier === 'LESS_THAN') return { durMin: 0, durMax: Math.max(1, min(v)) };
  if (c.modifier === 'BETWEEN' && Number.isFinite(v2)) return { durMin: min(v), durMax: Math.max(1, min(v2)) };
  return null;
}

/**
 * @param {{ name, mode, findFilter, objectFilter, legacy }} f
 * @param {Map} studios Stash studios (names for an included studio)
 * @returns {{ fit: true, name, searchText, filters } | { fit: false, name, reason }}
 */
function convertFilter(f, studios = new Map()) {
  const no = (reason) => ({ fit: false, name: f.name, reason });
  const mode = String(f.mode || '').toUpperCase();
  if (mode !== 'SCENES') {
    const w = own(MODE_WORDS, mode);
    return no(w ? `It lists ${w}. Vault saved searches find files.` : 'Vault does not know this kind of Stash filter.');
  }
  if (f.legacy) return no('It was saved by an older Stash in a form Vault cannot read.');
  const find = parse(f.findFilter);
  const obj = parse(f.objectFilter);
  if (!find || !obj) return no('Vault could not read this filter.');

  const state = defaultState();
  const misses = [];
  let studioName = null;
  for (const [key, c] of Object.entries(obj)) {
    if (c == null) continue;
    if (key === 'AND' || key === 'OR' || key === 'NOT') { misses.push('combined rules'); continue; }
    if (key === 'rating100' || key === 'rating') {
      const picks = c && typeof c === 'object' ? ratingPicks(c, key === 'rating' ? 20 : 1) : null;
      if (picks) state.filterMinRating = picks; else misses.push('this kind of rating rule');
      continue;
    }
    if (key === 'duration') {
      const r = c && typeof c === 'object' ? lengthRange(c) : null;
      if (r) Object.assign(state, r); else misses.push('this kind of length rule');
      continue;
    }
    if (key === 'studios') {
      const v = c && typeof c === 'object' ? c.value || {} : {};
      const items = Array.isArray(v.items) ? v.items : [];
      const excluded = Array.isArray(v.excluded) ? v.excluded : [];
      if (c.modifier !== 'INCLUDES' && c.modifier !== 'INCLUDES_ALL') { misses.push('this kind of studio rule'); continue; }
      if (excluded.length) misses.push('studios left out');
      if (items.length !== 1) { misses.push('more than one studio'); continue; }
      const first = items[0] && typeof items[0] === 'object' ? items[0] : {};
      if (v.depth != null && Number(v.depth) !== 0) {
        const id = Number(first.id);
        const hasChildren = [...studios.values()].some((s) => s.parentId === id);
        if (hasChildren) { misses.push('studios inside other studios'); continue; }
      }
      const s = studios.get(Number(first.id));
      studioName = (s && s.name) || (typeof first.label === 'string' ? first.label.trim() : '') || null;
      if (!studioName) misses.push('a studio Vault cannot name');
      continue;
    }
    // Tags, performers and everything else. A key Vault does not know is the
    // file's own text: one plain line of it, cut short.
    misses.push(own(CRITERION_WORDS, key) || key.replace(/_/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_KEY_WORDS) || 'a rule');
  }
  const words = typeof find.q === 'string' ? find.q.trim() : '';
  if (words && studioName) misses.push('search words and a studio together');
  if (misses.length) {
    // At most MAX_REASONS named (a filter can hold any number of rules): the reason stays one short line.
    const uniq = [...new Set(misses)];
    const named = uniq.length > MAX_REASONS ? [...uniq.slice(0, MAX_REASONS), 'more'] : uniq;
    return no(`Vault cannot save a search by ${listWords(named)}.`);
  }
  state.searchText = words || studioName || '';
  const field = own(SORTS, String(find.sort || '').toLowerCase());
  if (field) {
    const dir = String(find.direction || '').toUpperCase() === 'ASC' ? 'asc' : 'desc';
    state.sortValue = `${field}_${dir}`;
  }
  return { fit: true, name: f.name, searchText: state.searchText, filters: state };
}

module.exports = { convertFilter, defaultState, SORTS, DEFAULT_SORT };
