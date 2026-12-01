/* =========================================================================
   VIEW TRACKER - Counts real views to surface forgotten files

   Rules (owner-defined):
   - video/audio: counts once when CUMULATIVE watch time reaches 75% of the
     duration (seek-proof: only forward progress < 2s per tick accumulates,
     so skipping to the end doesn't count, but watching in pieces does)
   - image/gif/document/3D: counts after a 2s dwell (rapid next/next
     flipping doesn't count)

   Counted once per playback; persisted via POST /api/media/:id/viewed.
   ========================================================================= */

const WATCH_THRESHOLD = 0.75;   // fraction of duration for A/V
const WATCH_THRESHOLD_SECONDS = 180; // OR watch at least this many seconds
const DWELL_MS = 2000;          // dwell for instant-view types
const INSTANT_VIEW_TYPES = ['image', 'gif', 'document'];

async function postViewed(item, watchSeconds = 0) {
  if (!item || !item.id) return;
  item.view_count = (item.view_count || 0) + 1; // optimistic
  try {
    const resp = await fetch(`/api/media/${item.id}/viewed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ watch_s: Math.round(watchSeconds) }),
    });
    if (resp.ok) {
      // Merge ONLY the view fields — assigning the whole row would clobber
      // concurrent local updates (e.g. last_position saved during playback)
      const updated = await resp.json();
      item.view_count = updated.view_count;
      item.last_viewed_at = updated.last_viewed_at;
      // Gamify (opt-in): server attaches scoring results when enabled
      if (updated.gamify) {
        window.dispatchEvent(new CustomEvent('gamify:update', { detail: updated.gamify }));
      }
    }
  } catch (err) {
    console.warn('[Views] failed to record view:', err);
  }
}

/* ── Instant-view types: dwell timer hooked via playMedia wrapper ───────── */

let _dwellTimer = null;

// Wrap the global playMedia (defined in player-core.js, loaded before us).
// Every entry point — tiles, cards, details, next/prev — routes through it.
const _origPlayMedia = playMedia;
playMedia = function (mediaData, ...rest) {
  // ...rest forwards playMedia's options (the hands-free source flag).
  _origPlayMedia(mediaData, ...rest);

  clearTimeout(_dwellTimer);
  if (mediaData && INSTANT_VIEW_TYPES.includes(mediaData.media_type)) {
    const filepath = mediaData.filepath;
    _dwellTimer = setTimeout(() => {
      const item = Library.rowByPath(filepath);
      // Only count if the player is still showing (not closed mid-dwell)
      const overlay = document.getElementById('mediaPlayerOverlay');
      if (item && overlay && overlay.classList.contains('active')) {
        postViewed(item);
      }
    }, DWELL_MS);
  }
};

/* ── Video/audio: cumulative watch time via capture-phase timeupdate ────── */

const RESUME_MIN_S = 10;         // don't bother resuming under 10s in
const RESUME_MAX_FRACTION = 0.9; // ≥90% through → treat as finished
const POSITION_SAVE_EVERY_S = 5; // throttle for position writes
const START_END_BACKOFF_S = 3;   // a start time past the end lands this far before it

/**
 * Where a start time asked for (a time in a note) lands in a file `duration`
 * long: never below 0, and a time at or past the end goes a few seconds
 * before the end, where the callers hold it paused, so the file shows where
 * it landed instead of ending and moving on. An unknown duration leaves the
 * time as asked.
 */
function playStartTarget(secs, duration) {
  const s = Math.max(0, Number(secs) || 0);
  const d = Number(duration);
  if (!(d > 0) || !Number.isFinite(d) || s < d) return s;
  return Math.max(0, d - START_END_BACKOFF_S);
}

let _watch = { src: null, item: null, accumulated: 0, lastTime: null, counted: false, lastSaved: 0, heat: {} };

/* ── Watch-activity heatmap ─────────────────────────────────────────────────
   Real watch-seconds are binned into 100 buckets across the duration and
   flushed to the server (additive merge) on pause / media change / Done.
   Powers the YouTube-style "most watched" curve over the seek bar. */

function flushWatchHeat({ keepalive = false } = {}) {
  const item = _watch.item;
  const buckets = _watch.heat;
  _watch.heat = {};
  if (!item || !item.id) return;

  const total = Object.values(buckets).reduce((s, v) => s + v, 0);
  if (total < 1) return; // noise — not worth a write

  // Round for compact payloads
  for (const k of Object.keys(buckets)) buckets[k] = Math.round(buckets[k] * 10) / 10;

  fetch(`/api/media/${item.id}/heatmap`, {
    method: 'POST',
    keepalive,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ buckets }),
  }).then(r => r.ok ? r.json() : null).then(data => {
    if (data?.watch_heatmap) item.watch_heatmap = JSON.stringify(data.watch_heatmap);
  }).catch(() => {});
}

/** Persist the playback position (throttled by the caller). */
function _savePosition(item, position, { keepalive = false } = {}) {
  if (!item || !item.id) return;
  item.last_position = position;
  fetch(`/api/media/${item.id}/flags`, {
    method: 'POST',
    keepalive,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ last_position: Math.round(position * 10) / 10 }),
  }).catch(() => {});
}

// Auto-resume: when media loads, seek to the stored position
document.addEventListener('loadedmetadata', (e) => {
  const el = e.target;
  if (!(el instanceof HTMLElement)) return;
  if (!['VIDEO', 'AUDIO'].includes(el.tagName)) return;
  if (!el.closest('#mediaPlayerContent') && !el.closest('#miniPlayerMedia')) return;

  // From here on a note's time clicked on this element seeks it in place;
  // before, it waits as data-start-at (notes.js _noteElementLoading). Cleared
  // by anything that loads a new source into it (playMedia, retryThroughRemux).
  el.dataset.startDone = '1';

  // Expanded from the mini player (maximizePlayer): carry on from the exact
  // spot, paused if it was paused. Not a resume, so the setting and the toast
  // do not apply. A converted file gets its source after maximizePlayer
  // returns, which drops any time set on the element before then.
  if (el.dataset.maximizeAt != null) {
    const at = Number(el.dataset.maximizeAt);
    const paused = el.dataset.maximizePaused === '1';
    delete el.dataset.maximizeAt;
    delete el.dataset.maximizePaused;
    if (at > 0) el.currentTime = at;
    if (paused) el.pause();
    return;
  }

  // Opened at a time (playMedia's startAt: a time in a note, a subtitle
  // line, a song), or a time clicked while it was still loading (notes.js,
  // the newest click): start there, whatever the resume setting says, with
  // no "Resumed at". Past the end it waits paused a few seconds before it.
  if (el.dataset.startAt != null) {
    const at = Number(el.dataset.startAt);
    let hold = el.dataset.startPaused === '1';
    delete el.dataset.startAt;
    delete el.dataset.startPaused;
    if (Number.isFinite(at) && at > 0) {
      const target = playStartTarget(at, el.duration);
      el.currentTime = target;
      if (target < at) {
        hold = true;
        showToast(`This file is only ${formatDuration(el.duration) || '0:00'} long, so it is paused near the end`);
      }
    }
    if (hold) el.pause();
    return;
  }

  // Opened from a playing clip on the Wall: continue from the clip's time
  // (player-lib/wall.js). Asked first, so it and the Faces start never both apply.
  if (typeof wallStartAt === 'function' && wallStartAt(el)) return;

  // Played from a person's page in the Faces tab: start where they first
  // show up, instead of the resume point (player-lib/faces-tab.js).
  if (typeof facesStartAt === 'function' && facesStartAt(el)) return;

  // Settings: "Resume playback positions" gates ONLY the auto-seek. Positions
  // are still saved (pause handler below), so re-enabling restores behavior.
  if (typeof vaultSetting === 'function' && vaultSetting('resumePlayback') === false) return;

  const item = _mediaItemFor(el);
  const pos = item?.last_position || 0;
  if (item && pos > RESUME_MIN_S && el.duration > 0 && pos < el.duration * RESUME_MAX_FRACTION) {
    el.currentTime = pos;
    showToast(`⏵ Resumed at ${formatDuration(pos)}`);
  }
}, true);

/** The position to store for `el` now: 0 once effectively finished, null if there is none yet. */
function _positionToSave(el) {
  if (!(el.currentTime > 0) || !(el.duration > 0)) return null;
  return el.currentTime >= el.duration * RESUME_MAX_FRACTION ? 0 : el.currentTime;
}

// Save position + flush the activity heatmap on pause. A pause the user makes
// only: teardown's own pause lands after the element has lost its source (and
// for a converted file hls.js has already detached it), so closing is handled
// by saveWatchNow below instead.
document.addEventListener('pause', (e) => {
  const el = e.target;
  if (!(el instanceof HTMLElement) || !['VIDEO', 'AUDIO'].includes(el.tagName)) return;
  if (!el.closest('#mediaPlayerContent') && !el.closest('#miniPlayerMedia')) return;
  flushWatchHeat();
  const item = _mediaItemFor(el);
  const pos = _positionToSave(el);
  if (item && pos != null) _savePosition(item, pos);
}, true);

/* ── Save at close ──────────────────────────────────────────────────────────
   Closing the player (full or mini), moving to another file, or leaving the
   page saves where the file was and sends its watch heatmap, by the same rules
   as a pause. It runs before the element is torn down, while its time and
   duration still mean something. Mixes are left alone: their layers are not
   one file's playback. */

function _roundPos(p) { return Math.round((p || 0) * 10) / 10; }

function saveWatchNow(el, { keepalive = false } = {}) {
  if (!el || !(el instanceof HTMLElement) || !['VIDEO', 'AUDIO'].includes(el.tagName)) return;
  if (!el.closest('#mediaPlayerContent') && !el.closest('#miniPlayerMedia')) return;
  if (el.closest('.mix-player-stage')) return;
  flushWatchHeat({ keepalive });
  const item = _mediaItemFor(el);
  const pos = _positionToSave(el);
  if (!item || pos == null) return;
  // Already stored (a pause at this spot, or nothing moved since it resumed)
  if (_roundPos(item.last_position) === _roundPos(pos)) return;
  _savePosition(item, pos, { keepalive });
}

// Every teardown of a player element goes through stopMediaElement
// (player-core.js, loaded before us): close, mini close, the next file.
if (typeof stopMediaElement === 'function') {
  const _origStopMediaElement = stopMediaElement;
  stopMediaElement = function (el, ...rest) {
    try { saveWatchNow(el); } catch (err) { console.warn('[Views] save at close failed:', err); }
    // The Wall under the player carries this file on from here (player-lib/wall.js).
    try { if (typeof wallPlayerStopped === 'function') wallPlayerStopped(el); } catch {}
    return _origStopMediaElement(el, ...rest);
  };
}

// Leaving the page never reaches a teardown; keepalive lets the requests
// outlive it.
try {
  window.addEventListener('pagehide', () => {
    document.querySelectorAll('#mediaPlayerContent video, #mediaPlayerContent audio, #miniPlayerMedia video, #miniPlayerMedia audio')
      .forEach(el => saveWatchNow(el, { keepalive: true }));
  });
} catch {}

/**
 * The library row playing in `el`. The id player-stream.js stamps on the
 * element comes first: a converted (remux) file plays through hls.js, whose
 * src is a blob: URL that names no file. The src is the fallback for anything
 * played without that stamp.
 */
function _mediaItemFor(el) {
  const id = Number(el && el.dataset && el.dataset.playbackMediaId);
  const row = id > 0 ? getMediaById(id) : null;
  return row || _mediaItemFromSrc(el && (el.currentSrc || el.src));
}

function _mediaItemFromSrc(src) {
  try {
    const u = new URL(src, location.origin);
    const p = u.searchParams.get('p');
    if (p) return Library.rowByPath(p);
    const m = u.pathname.match(/^\/media\/(\d+)/);
    if (m) return getMediaById(Number(m[1]));
  } catch {}
  return null;
}

document.addEventListener('timeupdate', (e) => {
  const el = e.target;
  if (!(el instanceof HTMLElement)) return;
  if (!['VIDEO', 'AUDIO'].includes(el.tagName)) return;
  if (!el.closest('#mediaPlayerContent') && !el.closest('#miniPlayerMedia')) return;

  const src = el.currentSrc || el.src;
  if (!src) return;

  // New media started — flush the old heatmap, then reset the accumulator
  if (_watch.src !== src) {
    flushWatchHeat();
    _watch = {
      src,
      item: _mediaItemFor(el),
      accumulated: 0,
      lastTime: el.currentTime,
      counted: false,
      lastSaved: el.currentTime,
      heat: {},
    };
    return;
  }

  const delta = el.currentTime - _watch.lastTime;
  _watch.lastTime = el.currentTime;

  // Only small forward steps count as watching (ignores seeks/loops-jumps)
  if (delta > 0 && delta < 2) {
    _watch.accumulated += delta;
    // Bin into the activity heatmap (100 buckets across the duration)
    if (el.duration > 0) {
      const bucket = Math.max(0, Math.min(99, Math.floor((el.currentTime / el.duration) * 100)));
      _watch.heat[bucket] = (_watch.heat[bucket] || 0) + delta;
    }
  }

  // Count the view once the cumulative watch time reaches the threshold % or seconds
  if (!_watch.counted && el.duration > 0 && (_watch.accumulated >= el.duration * WATCH_THRESHOLD || _watch.accumulated >= WATCH_THRESHOLD_SECONDS)) {
    _watch.counted = true;
    if (_watch.item) postViewed(_watch.item, _watch.accumulated);
  }

  // Throttled resume-position save (cleared once effectively finished)
  if (_watch.item && el.duration > 0 &&
      Math.abs(el.currentTime - _watch.lastSaved) >= POSITION_SAVE_EVERY_S) {
    _watch.lastSaved = el.currentTime;
    const finished = el.currentTime >= el.duration * RESUME_MAX_FRACTION;
    _savePosition(_watch.item, finished ? 0 : el.currentTime);
  }
}, true);
