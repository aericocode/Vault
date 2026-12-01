/* =========================================================================
   PLAYER CORE - Main media player functionality with unified control bar
   
   Layout: [LEFT: media-specific] [CENTER: Prev | Info | Next] [RIGHT: media-specific]
   ========================================================================= */

// Get the current media's position in the results (Library), or -1
function getCurrentMediaIndex(filepath) {
  const row = Library.rowByPath(filepath);
  return row ? Library.indexOf(row.id) : -1;
}

/**
 * Where the file on screen sits in the results right now. The results can
 * be re-run under an open player (a trash, a restore), so the stored index
 * is only the fallback for a file that has left them.
 */
function currentQueueIndex() {
  const id = currentMediaState.currentMediaData?.id;
  const i = id ? Library.indexOf(id) : -1;
  return i !== -1 ? i : currentMediaState.currentIndex;
}

/* ── Known-bad files and hands-free navigation ─────────────────────────────
   A file is known-bad when the shared codec matrix says nothing here can play
   it, or when a previous attempt already failed. Nothing that moves the queue
   on its own (Next, Prev, Random, auto-advance, the queue wrap) should land on
   one: the person is usually not watching, and a dead file that only announces
   itself when the error arrives makes them watch nothing at all.

   Skipping a known-bad file is silent. It was never attempted, so there is
   nothing to report, and the tile's ⚠ and the extension star already say which
   files those are. Only a file that FAILS while playing earns a toast and a
   line in the session tally.

   While mpv is Stage every file the queue lands on plays there, so mpv's
   judgement is the one asked (stage-control.js knownBad): what this
   browser cannot decode, or failed to play, is no reason to pass over a
   file mpv plays. Basic Stage and the player here keep this browser's. */

function isKnownBadMedia(row) {
  if (!row) return false;
  const onMpv = typeof StageControl !== 'undefined' && typeof StageControl.knownBad === 'function' ? StageControl.knownBad(row) : null;
  if (onMpv !== null && onMpv !== undefined) return !!onMpv;
  if (typeof mediaPlaybackState !== 'function') return false;
  try {
    return mediaPlaybackState(row).state === 'no';
  } catch {
    return false;
  }
}

/* The queue is the results (Library): positions and ids, with rows fetched on
   demand. Walking it therefore waits for rows a window at a time, and every
   move goes through one chain so pressing Next twice moves twice. */

const NAV_WINDOW = 40;          // rows fetched per step of a walk
const NAV_STEP_MS = 20000;      // one move that never settles stops holding up the ones after it
let _navChain = Promise.resolve();
let _navHung = null;            // a move that gave way (queueNav) but has not settled yet

/**
 * Run queue moves one after another, never two at once. A move that hangs
 * (a request the server never answers, the id list never arriving) gives
 * way after NAV_STEP_MS: it fails with a TimeoutError, so hands-free
 * playback can try again (autoAdvanceOnEnded), and the moves queued behind
 * it run instead of waiting for good. The move itself may still finish
 * later and open its file: _navHung holds it until it settles, and
 * autoAdvance waits for it before trying again, so one file ending never
 * opens two.
 */
function queueNav(fn) {
  const step = () => {
    let timer;
    const late = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const err = new Error('The move took too long');
        err.name = 'TimeoutError';
        reject(err);
      }, NAV_STEP_MS);
    });
    const work = Promise.resolve().then(fn);
    return Promise.race([work, late]).catch((err) => {
      if (err && err.name === 'TimeoutError') {
        _navHung = work;
        work.catch(() => {}).then(() => { if (_navHung === work) _navHung = null; });
      }
      throw err;
    }).finally(() => clearTimeout(timer));
  };
  const run = _navChain.then(step, step);
  _navChain = run.catch(() => {});
  return run;
}

/**
 * The next index in the results that is not known-bad, walking `step` at a
 * time from `from` (exclusive). Resolves -1 when there is none.
 */
/**
 * The list the queue walks: the results on screen (Library), or, while Stage
 * plays a list the user has browsed away from, that list as it was last on
 * screen (stage-control.js queueList), so Next, Previous and Stage moving on
 * stay in it. Both answer the same calls (known, length, typeAt, rowAt,
 * rowsForRange, indexOf ...).
 */
function queueList() {
  const L = typeof StageControl !== 'undefined' && typeof StageControl.queueList === 'function' ? StageControl.queueList() : null;
  return L || Library;
}

/** Basic Stage (stage-control.js) passes over what it cannot show: videos only. */
function queuePassesOver(type) {
  return typeof StageControl !== 'undefined' && typeof StageControl.passOver === 'function' && StageControl.passOver(type);
}

/**
 * The files skipped in the list the queue walks (Skip on tracks,
 * player-lib/collection-skips.js): the open collection's, or, for the list
 * Stage keeps playing while the user looks elsewhere, the ones it had when
 * it was taken (stage-control.js snapshotList). A Set, or null for none.
 */
function queueSkipSet(L = queueList()) {
  if (L !== Library) return L.skips && L.skips.size ? L.skips : null;
  if (typeof Skips === 'undefined') return null;
  const spec = Library.spec;
  const s = spec && spec.collectionId != null ? Skips.setFor(spec.collectionId) : null;
  return s && s.size ? s : null;
}

/**
 * The next file the queue can play from `from`, going `step` (1 or -1), or
 * -1. passed (optional): an array that gets the rows Basic Stage walked past,
 * so they can be named. Skipped files are passed over without a word: the
 * user chose that.
 */
async function nextPlayableIndex(from, step, passed) {
  const L = queueList();
  // Past the first page the walk needs the id list.
  if (!L.known() && from + step >= L.firstPageIds.length) await L.waitIds();
  const n = L.length();
  const skips = typeof queueSkipSet === 'function' ? queueSkipSet(L) : null;
  for (let i = from + step; i >= 0 && i < n; i += step) {
    const type = L.typeAt(i);
    if (type === 'document' || (L.types && !type)) continue;   // not media
    if (skips && skips.has(L.idAt(i))) continue;
    let row = L.rowAt(i);
    if (!row) {
      const a = step > 0 ? i : Math.max(0, i - NAV_WINDOW + 1);
      await L.rowsForRange(a, a + NAV_WINDOW);
      row = L.rowAt(i);
    }
    if (row && queuePassesOver(row.media_type)) { if (passed) passed.push(row); continue; }
    if (row && !isKnownBadMedia(row)) return i;
  }
  return -1;
}

/** Open the file at this result position as a hands-free move. */
async function playIndexHandsFree(i) {
  const [media] = await queueList().rowsForRange(i, i + 1);
  if (!media) return false;
  playMedia({
    id: media.id,
    filepath: media.filepath,
    filename: media.filename,
    media_type: media.media_type
  }, { source: 'auto' });
  refreshSidebarIfOpen();
  return true;
}

/* ── Up next ───────────────────────────────────────────────────────────────
   Next and a file ending play the first file in Up next (player-lib/
   up-next.js) before the list moves on; Previous and Repeat all stay in the
   list. The list's anchor is the last file that came from the list, so the
   list carries on from there however many Up next files played in between
   (player-lib/up-next-rule.js has the rule, this file walks the list). */

let listAnchor = UpNextRule.NO_ANCHOR;
let playingFromUpNext = false;

/** Where the list stands: the anchor's position in the results, or -1. */
function listAnchorIndex() {
  return UpNextRule.anchorIndex(listAnchor, (id) => queueList().indexOf(id));
}

function upNextCount() {
  return typeof UpNext !== 'undefined' ? UpNext.count() : 0;
}

/**
 * Would a walk of the list from `from` (exclusive), `step` at a time, find a
 * file to play? The same tests nextPlayableIndex makes (not media, skipped,
 * passed over by Basic Stage, known-bad), answered from what is loaded now:
 * a file whose row is not loaded yet counts as one (the walk will look), so
 * only a list known to hold nothing playable that way answers false.
 */
function listHasPlayable(from, step) {
  const L = queueList();
  const n = L.length();
  const skips = queueSkipSet(L);
  for (let i = from + step; i >= 0 && i < n; i += step) {
    const type = L.typeAt(i);
    if (type === 'document' || (L.types && !type)) continue;
    const id = L.idAt(i);
    if (id === undefined) return true;
    if (skips && skips.has(id)) continue;
    const row = L.rowAt(i);
    if (!row) return true;
    if (queuePassesOver(row.media_type)) continue;
    if (!isKnownBadMedia(row)) return true;
  }
  return false;
}

/**
 * Does Next have somewhere to go from the file on screen (Up next, or the
 * list)? Pressed by hand, Next never wraps (UpNextRule.plan), whatever Repeat
 * says, so neither does this.
 */
function playerHasNext() {
  if (upNextCount() > 0) return true;
  if (!queueList().known()) return true;   // before the exact count is in there is always more to come
  return listHasPlayable(listAnchorIndex(), 1);
}

/** Does Previous have somewhere to go (always the list, never Up next; UpNextRule.plan)? */
function playerHasPrev() {
  const anchor = listAnchorIndex();
  if (anchor < 0) return false;
  return listHasPlayable(playingFromUpNext ? anchor + 1 : anchor, -1);
}

/** Next and Previous on the open player follow the list (Up next, skips changing). */
function refreshPlayerNavButtons() {
  if (typeof document === 'undefined') return;
  const overlay = document.getElementById('mediaPlayerOverlay');
  if (!overlay || !overlay.classList.contains('active')) return;
  const next = playerHasNext();
  const prev = playerHasPrev();
  document.querySelectorAll('#mpNext, #mediaPlayerControls [onclick^="playNextMedia"]').forEach((b) => { b.disabled = !next; });
  document.querySelectorAll('#mpPrev, #mediaPlayerControls [onclick^="playPreviousMedia"]').forEach((b) => { b.disabled = !prev; });
}
if (typeof window !== 'undefined' && window.addEventListener) {
  window.addEventListener('vault:skips-changed', () => refreshPlayerNavButtons());
}

/**
 * Play the first file in Up next that can play, taking it (and any before it
 * that cannot: documents, files nothing here can play, files gone from the
 * library) out of Up next. Resolves false when Up next had nothing to play,
 * 'stopped' when the next file's details could not be loaded (it goes back
 * to the front of Up next, and nothing moves on).
 */
async function playUpNextHead(wait) {
  while (upNextCount() > 0) {
    // The first take may still wait what is left of the move's budget; any
    // further one (past a file that cannot play) decides at once.
    const item = await UpNext.shift({ wait });
    wait = 0;
    if (!item) return false;
    let row = null;
    try {
      [row] = await Library.fetchRows([item.id], { strict: true });
    } catch {
      await UpNext.unshift(item);
      showToast('Could not open the next file in Up next. Is Vault still running?', { type: 'error' });
      return 'stopped';
    }
    const type = (row && row.media_type) || item.media_type;
    if (!row || type === 'document' || isKnownBadMedia(row)) continue;
    // Basic Stage cannot show it: used up, as a file that cannot play is, and named.
    if (queuePassesOver(type)) { StageControl.notePassed([row]); continue; }
    playMedia({ id: row.id, filepath: row.filepath, filename: row.filename, media_type: row.media_type },
      { source: 'auto', fromUpNext: true });
    refreshSidebarIfOpen();
    return true;
  }
  return false;
}

/**
 * The list file that plays once Up next is empty (the Up next footer says
 * "Then the list carries on: ..."), or null when the list ends there.
 */
async function upNextListContinuation() {
  const from = listAnchorIndex();
  let i = await nextPlayableIndex(from, 1);
  if (i === -1 && repeatMode() === 'all' && queueList().length() >= 2) {
    i = await nextPlayableIndex(-1, 1);
    if (i === from) i = -1;
  }
  if (i === -1) return null;
  const [row] = await queueList().rowsForRange(i, i + 1);
  return row || null;
}

/** Walk the list as UpNextRule.plan said. Resolves true if a file opened. */
async function playListStep(step, from, wrap) {
  // Basic Stage walks past what it cannot show; it says what (and when nothing is left).
  const passed = [];
  const said = (ok) => {
    if (passed.length && typeof StageControl !== 'undefined' && StageControl.notePassed) StageControl.notePassed(passed, { end: !ok });
    return ok;
  };
  const i = await nextPlayableIndex(from, step, passed);
  if (i !== -1) return said(await playIndexHandsFree(i));
  if (!wrap) return said(false);
  // A one-item list would "wrap" onto itself, which is repeat-one's job, not
  // this one's.
  if (queueList().length() < 2) return said(false);
  // Wrapping starts at the top of the list, skipping any known-bad files there
  // just as the forward walk does. Landing back on the file that just ended is
  // repeat-one's job, so that one does not count as a wrap.
  const first = await nextPlayableIndex(-1, 1, passed);
  if (first === -1 || first === from) return said(false);
  return said(await playIndexHandsFree(first));
}

/** The way the queue last moved ('next' or 'prev'): Basic Stage steps past a dead file the same way. */
let lastQueueDir = 'next';

/**
 * One move through Up next and the list (Next, Previous, a file ending).
 * Resolves true when a file opened, false when there was nowhere to go, and
 * 'stopped' when the next file's details could not be loaded (it is still
 * there: trying again later can play it).
 */
async function queueMove(dir, auto) {
  lastQueueDir = dir;
  // A change to Up next still on its way (Shift+U just pressed) lands first,
  // but a slow server never holds the player up for more than a moment:
  // past that the move is decided from Up next as shown.
  // One budget for the whole move: what this wait used, shift() does not get again.
  let left = 0;
  if (typeof UpNext !== 'undefined') {
    const t0 = Date.now();
    await UpNext.settled(UpNext._limits.wait);
    left = Math.max(0, UpNext._limits.wait - (Date.now() - t0));
  }
  const plan = UpNextRule.plan({
    dir, auto, upNextCount: upNextCount(), anchor: listAnchorIndex(),
    fromUpNext: playingFromUpNext, repeat: repeatMode(),
  });
  if (plan.take === 'upnext') {
    const head = await playUpNextHead(left);
    if (head === 'stopped') return 'stopped';
    if (head) return true;
    // Up next held nothing that could play: the list carries on.
    return playListStep(1, listAnchorIndex(), !!auto && repeatMode() === 'all');
  }
  return playListStep(plan.step, plan.from, plan.wrap);
}

// Play next media
function playNextMedia() {
  return queueNav(() => queueMove('next', false));
}

/**
 * Advance the queue, wrapping to the top if the repeat button says "Repeat
 * all".
 *
 * Separate from playNextMedia() because the two answer different questions.
 * playNextMedia is the Next button: at the end of the list it does nothing,
 * and it should keep doing nothing. This is the automatic path — a file ended,
 * or failed to play at all — where stopping dead is what drops someone back to
 * their library mid-stream.
 *
 * @returns {Promise<boolean>} true if it moved to another file.
 */
function playNextMediaOrWrap() {
  return queueNav(() => queueMove('next', true));
}

// Play previous media (always in the list, never Up next)
function playPreviousMedia() {
  return queueNav(() => queueMove('prev', false));
}

const RANDOM_TRIES = 24;

// Play random media from filtered list
function playRandomMedia() {
  return queueNav(async () => {
    await Library.waitIds();
    const n = Library.length();
    if (n < 2) return;
    const cur = currentQueueIndex();
    // Draw from the files that can actually play, minus the one on screen
    // and the skipped ones (Skip on tracks). The rows are fetched for a
    // handful of random picks at once; with most of a list known-bad, a walk
    // from a random spot takes over.
    const skips = typeof queueSkipSet === 'function' ? queueSkipSet(Library) : null;
    const picks = [];
    for (let k = 0; k < RANDOM_TRIES; k++) {
      const i = Math.floor(Math.random() * n);
      if (i !== cur && !picks.includes(i) && !(skips && skips.has(Library.idAt(i)))) picks.push(i);
    }
    await Library.fetchRows(picks.map(i => Library.idAt(i)));
    for (const i of picks) {
      const row = Library.rowAt(i);
      const type = Library.typeAt(i);
      if (row && type !== 'document' && !isKnownBadMedia(row)) { await playIndexHandsFree(i); return; }
    }
    const start = Math.floor(Math.random() * n);
    let i = await nextPlayableIndex(start - 1, 1);
    if (i === cur) i = await nextPlayableIndex(i, 1);
    if (i === -1) i = await nextPlayableIndex(-1, 1);
    if (i !== -1 && i !== cur) await playIndexHandsFree(i);
  });
}

/** Keep the file on screen and its neighbours cached (and never evicted). */
function pinPlayerNeighbours(index) {
  const ids = [];
  if (index >= 0) {
    for (let i = Math.max(0, index - 3); i <= index + 3 && i < Library.length(); i++) {
      const id = Library.idAt(i);
      if (id) ids.push(id);
    }
  }
  const cur = currentMediaState.currentMediaData?.id;
  if (cur && !ids.includes(cur)) ids.push(cur);
  Library.pin('player', ids);
  if (ids.length) Library.fetchRows(ids).catch(() => {});
}

/* A scan that lands on the open file while the player is up (the library
   waits to re-run its search until the player closes, but the open file's
   row is still re-read): show its new description and tags in the sidebar,
   as the old ⏳ watcher did. */
window.addEventListener('vault:row-updated', (e) => {
  const d = e.detail || {};
  if (!d.scanLanded || !sidebarOpen) return;
  if (currentMediaState?.currentMediaData?.id !== d.id) return;
  if (typeof flushPendingNotes === 'function') flushPendingNotes();
  renderSidebar();
});

/**
 * If sidebar is open, re-render it for the new media and autofocus notes.
 */
function refreshSidebarIfOpen() {
  if (!sidebarOpen) return;
  // The video is about to change — save any half-typed note before we wipe
  // the sidebar and re-render it for the new file.
  if (typeof flushPendingNotes === 'function') flushPendingNotes();
  renderSidebar();
  requestAnimationFrame(() => {
    const sidebar = document.getElementById('mediaSidebar');
    const textarea = sidebar?.querySelector('.note-input-field');
    if (textarea) textarea.focus();
    // Scroll sidebar to top
    const body = document.getElementById('mediaSidebarBody');
    if (body) body.scrollTop = 0;
  });
}

/**
 * Generate unified control bar with centered navigation
 * @param {string} leftControls - HTML for left section (media-specific)
 * @param {string} rightControls - HTML for right section (media-specific)
 * @param {boolean} hasPrev - Whether previous media exists
 * @param {boolean} hasNext - Whether next media exists
 * @returns {string} Complete control bar HTML
 */
/**
 * A control glyph for the players without the Modern dock (audio, pictures,
 * documents, mixes): the line icon (player-lib/icons.js vaultIconSwap).
 * Audit V5.
 */
function playerGlyph(emoji, icon) {
  return typeof vaultIconSwap === 'function' ? vaultIconSwap(emoji, icon) : escapeHtml(emoji);
}

/** The play button of those players, playing or not. */
function setPlayerPlayGlyph(btn, playing) {
  btn.innerHTML = playerGlyph(playing ? '⏸' : '▶', playing ? 'pause-bold' : 'play-fill');
  btn.setAttribute('aria-label', playing ? 'Pause' : 'Play');
}

function generateUnifiedControlBar(leftControls, rightControls, hasPrev, hasNext) {
  return `
    <div class="player-controls-wrapper" onclick="event.stopPropagation()">
      <div class="unified-control-bar">
        <div class="controls-left">
          ${leftControls}
        </div>
        <div class="controls-center">
          <button onclick="playPreviousMedia()" class="nav-btn" title="Previous (P)" ${!hasPrev ? 'disabled' : ''}>
            <span class="nav-icon">${playerGlyph('⏮', 'prev-file')}</span>
            <span class="nav-label">Prev</span>
          </button>
          <button onclick="playRandomMedia()" class="nav-btn random-btn" title="Random (R)">
            <span class="nav-icon">${playerGlyph('🎲', 'shuffle')}</span>
          </button>
          <button onclick="showMediaInfo()" class="info-btn" id="infoBtn" title="Show Info (I)">
            <span>${playerGlyph('ℹ️', 'info')}</span>
            <span>Info</span>
          </button>
          <button onclick="playNextMedia()" class="nav-btn" title="Next (N)" ${!hasNext ? 'disabled' : ''}>
            <span class="nav-label">Next</span>
            <span class="nav-icon">${playerGlyph('⏭', 'next-file')}</span>
          </button>
        </div>
        <div class="controls-right">
          ${rightControls}
        </div>
      </div>
    </div>
  `;
}

/* ── Hold the last frame across a move ─────────────────────────────────────
   Every move to another file rebuilds the media element. The new <video> has
   no source until the playback decision comes back, so for a few frames (a
   second or more for a remux stream) it is a blank 300x150 box, then a black
   one, before its first frame lands. Images do the same while they decode.
   That gap is the flash.

   So the outgoing picture is copied to a canvas before the old element is
   torn down, and laid over the stage on top of the new element until that
   one has actually painted a frame. Then it fades out. The canvas copies the
   old element's own layout box, object-fit and transform, so the still sits
   exactly where the picture was. Drawing a video into a canvas that is only
   shown, never read back, works for any source. */

const HOLD_MAX_MS = 3000;    // never freeze on a still longer than this

/** A still of what `el` shows right now, or null if it shows nothing yet. */
function captureHoldFrame(el, box) {
  if (!el || !box || !box.contains(el)) return null;
  let w = 0, h = 0;
  if (el.tagName === 'VIDEO' && el.readyState >= 2) {
    w = el.videoWidth; h = el.videoHeight;
  } else if (el.tagName === 'IMG' && el.complete) {
    w = el.naturalWidth; h = el.naturalHeight;
  }
  if (!w || !h || !el.offsetWidth || !el.offsetHeight) {
    // Next pressed again before the last move painted: keep the still that
    // is already up rather than flashing the blank element under it.
    return box.querySelector(':scope > .player-hold-frame canvas');
  }
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  try { canvas.getContext('2d').drawImage(el, 0, 0, w, h); } catch { return null; }
  const cs = getComputedStyle(el);
  Object.assign(canvas.style, {
    position: 'absolute',
    left: el.offsetLeft + 'px',
    top: el.offsetTop + 'px',
    width: el.offsetWidth + 'px',
    height: el.offsetHeight + 'px',
    objectFit: cs.objectFit || 'contain',
    transform: cs.transform === 'none' ? '' : cs.transform,
    transformOrigin: cs.transformOrigin,
  });
  return canvas;
}

/**
 * Lay `still` over `box` until `el` (the new media element) has painted, then
 * fade it away. A later move replaces the whole box, which takes the still
 * with it, so nothing here needs cancelling.
 */
function showHoldFrame(box, still, el) {
  if (!box || !still || !el || !box.contains(el)) return;
  const hold = document.createElement('div');
  hold.className = 'player-hold-frame';
  hold.setAttribute('aria-hidden', 'true');
  hold.appendChild(still);
  box.appendChild(hold);

  let done = false;
  const release = () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    hold.classList.add('releasing');
    setTimeout(() => hold.remove(), 160);
  };
  const timer = setTimeout(release, HOLD_MAX_MS);
  // One more frame after "ready" so the new picture is on screen under the
  // still before the still starts to fade.
  const afterPaint = () => requestAnimationFrame(() => requestAnimationFrame(release));

  if (el.tagName === 'VIDEO') {
    const painted = () => {
      // The frame callback is the precise signal; the timer covers a paused
      // element, which may never present another frame to call back on.
      if (typeof el.requestVideoFrameCallback === 'function') el.requestVideoFrameCallback(release);
      setTimeout(afterPaint, 250);
    };
    if (el.readyState >= 2) painted();
    else el.addEventListener('loadeddata', painted, { once: true });
    el.addEventListener('error', release, { once: true });
  } else if (el.tagName === 'IMG') {
    const ready = () => (el.decode ? el.decode().catch(() => {}) : Promise.resolve()).then(afterPaint);
    if (el.complete) ready();
    else el.addEventListener('load', ready, { once: true });
    el.addEventListener('error', release, { once: true });
  } else {
    release();
  }
}

/* How the file on screen was opened. 'auto' means nothing but the queue asked
   for it (Next, Prev, Random, auto-advance, the wrap), which is what decides
   whether a failure skips on quietly or stops and explains itself. Every call
   site that does not say otherwise is a deliberate open. */
let lastPlaySource = 'user';

/* The file the player was last asked to open, as playMedia got it. Unlike
   currentMediaState.currentMediaData it is there for a file outside the
   current results too (a Wall collection, a saved search), which is what the
   mini player needs to show its name and to expand back to the full player. */
let playingMedia = null;

/**
 * What opening a file changes, wherever it plays (here, or on Stage:
 * player-lib/stage-control.js): the file playMedia was given, its place in
 * the results and its row, the id the playback decision uses, the list's
 * anchor (Up next), the pinned neighbours and the last-opened marks.
 */
let _fileOpenedSeq = 0;         // bumped by every file opened (autoAdvance's retries stand down)

function noteFileOpened(mediaData, { source = 'user', fromUpNext = false, keepAnchor = false } = {}) {
  const { filepath, filename, media_type } = mediaData;
  _fileOpenedSeq++;
  playingMedia = { filepath, filename, media_type };
  lastPlaySource = source === 'auto' ? 'auto' : 'user';
  // Find current index and store full media data
  currentMediaState.currentIndex = getCurrentMediaIndex(filepath);
  currentMediaState.currentMediaData = currentMediaState.currentIndex >= 0
    ? Library.rowByPath(filepath) : null;
  // Stage playing a list the user has browsed away from (queueList): a file
  // the queue moved to by itself, or one not on screen, has its place in
  // that list, so the list carries on from it there.
  let anchorId = currentMediaState.currentMediaData ? currentMediaState.currentMediaData.id : null;
  let anchorAt = currentMediaState.currentIndex;
  let inStageList = false;
  const Q = queueList();
  if (Q !== Library && (source === 'auto' || anchorAt < 0)) {
    const row = Library.rowByPath(filepath) || (Number(mediaData.id) > 0 ? Library.row(Number(mediaData.id)) : null);
    const qi = row ? Q.indexOf(row.id) : -1;
    if (qi >= 0) {
      anchorId = row.id;
      anchorAt = qi;
      inStageList = true;
      if (!currentMediaState.currentMediaData) currentMediaState.currentMediaData = row;
    }
  }
  // The row id the playback decision uses (remux or native, player-stream.js).
  // Unlike currentMediaData it is set for any library file, in the current
  // results or not (a Wall collection, a saved search), so a file that needs
  // converting is converted wherever it was opened from.
  currentMediaState.playbackMediaId = playbackMediaIdFor(mediaData, currentMediaState.currentMediaData, Library.rowByPath);
  // Up next: a file from the list moves the list's anchor, one from Up next
  // (or the same file reopened) leaves it.
  listAnchor = UpNextRule.anchorAfterPlay(listAnchor, {
    fromUpNext, keep: keepAnchor, id: anchorId, index: anchorAt,
  });
  if (!keepAnchor) playingFromUpNext = !!fromUpNext;
  // Stage: which list it plays now, and its track count.
  if (typeof StageControl !== 'undefined' && typeof StageControl.fileOpened === 'function') {
    StageControl.fileOpened({ inStageList, fromUpNext, keep: keepAnchor, auto: source === 'auto' });
  }
  pinPlayerNeighbours(currentMediaState.currentIndex);
  // Remember it so the library can mark this tile on close (keeps the user's place)
  if (currentMediaState.currentMediaData) lastOpenedMediaId = currentMediaState.currentMediaData.id;
  // Settings: record the last-opened media for the "Restore last session" option
  if (typeof vaultRecordLastOpened === 'function' && currentMediaState.currentMediaData) {
    vaultRecordLastOpened(currentMediaState.currentMediaData.id);
  }
  // The playing file's tile gets its border (player-lib/now-playing.js).
  if (typeof NowPlaying !== 'undefined') {
    NowPlaying.set(currentMediaState.playbackMediaId
      || (currentMediaState.currentMediaData && currentMediaState.currentMediaData.id) || Number(mediaData.id) || null);
  }
}

// Main playMedia function
/* fromUpNext: Up next is playing this file, so the list's anchor stays where
   it was (the list carries on from there). keepAnchor: the same file opened
   again in another box (Maximize), which changes nothing about the queue. */
function playMedia(mediaData, opts = {}) {
  // Stage open (player-lib/stage-control.js): the file plays there instead,
  // and the mini player stays its remote.
  if (typeof StageControl !== 'undefined' && StageControl.intercept(mediaData, opts)) return;
  const { source = 'user', fromUpNext = false, keepAnchor = false } = opts || {};
  const { filepath, filename, media_type } = mediaData;
  lastPlaySource = source === 'auto' ? 'auto' : 'user';

  /* Minimized is a mode, not a property of one file. A move the queue made on
     its own — Next, Prev, Random, auto-advance, the wrap, a skip past a file
     that failed — should land in the mini player too; throwing the full
     overlay back over the library mid-stream is exactly what minimizing said
     no to. Only a deliberate open (a tile in the library) or Maximize brings
     the full player back, and only the types the mini player can show. */
  const wasMini = currentMediaState.miniMode === true;
  // Basic Stage (stage-control.js) keeps every file in the mini player, whose
  // picture-in-picture window is the Stage: opts.stayMini.
  const keepMini = wasMini && (lastPlaySource === 'auto' || (opts && opts.stayMini === true))
    && (isVideoLike(media_type) || media_type === 'audio');

  // Basic Stage (stage-control.js) is the mini player's video in the
  // browser's picture-in-picture window, which is what Discord shares. The
  // window belongs to that one element: a new element per file has to ask
  // for the window again, which a browser refuses without a click when this
  // tab is not in front, and the window (and the stream) closes. So while
  // Basic Stage is open the next video loads into the same element (its
  // source changes, the element stays), and the window never moves.
  const miniBoxEl = wasMini ? document.querySelector('#miniPlayerMedia video') : null;
  const reuseEl = keepMini && media_type === 'video' && miniBoxEl
    && typeof StageControl !== 'undefined' && typeof StageControl.basicOn === 'function' && StageControl.basicOn()
    ? miniBoxEl : null;

  // Moving from one picture to the next in the same box (full player to full
  // player, mini to mini): keep the outgoing picture up until the new one has
  // painted. Opening from the library, or changing box, has nothing to hold.
  const holdBox = wasMini
    ? (keepMini && !reuseEl ? document.getElementById('miniPlayerMedia') : null)
    : (document.getElementById('mediaPlayerOverlay')?.classList.contains('active')
      ? document.getElementById('mediaPlayerContent') : null);
  const holdStill = holdBox && ['video', 'image', 'gif'].includes(media_type)
    ? captureHoldFrame(currentMediaState.element, holdBox) : null;

  // Close mini player if active (stop its playback)
  const miniPlayer = document.getElementById('miniPlayer');
  if (miniPlayer && miniPlayer.classList.contains('active')) {
    const miniMedia = document.getElementById('miniPlayerMedia');
    const miniEl = miniMedia?.querySelector('video, audio');
    // Popped out and the queue moving on inside the mini player: keep the
    // browser's picture-in-picture window open and hand it to the next file
    // (mini-player.js). Anything else leaves picture-in-picture here.
    const carryPip = !reuseEl && keepMini && media_type === 'video' && miniPipCarry(miniEl);
    miniPlayerTeardown({ keepPip: carryPip || !!reuseEl });
    if (reuseEl) {
      // Stopped (its spot saved, its download ended) but kept in the page and
      // in picture-in-picture; the next file's source goes into it below.
      reuseEl._keepForNext = true;
      stopMediaElement(reuseEl);
      for (const n of [...miniMedia.childNodes]) if (n !== reuseEl) n.remove();
    } else {
      stopMediaElement(miniEl);
      miniMedia.innerHTML = '';
    }
    miniPlayer.classList.remove('active', 'mini-audio');
    // The corner and size the user chose are remembered (mini-player.js), so
    // nothing to put back here.
    currentMediaState.miniMode = false;
  }

  // ABORT the previous media element's download before replacing it.
  // Removing a <video> from the DOM does NOT stop its stream — the zombie
  // connections pile up against the browser's ~6-per-host limit and after
  // enough video-to-video jumps the NEXT video black-screens for minutes
  // waiting for a free connection.
  if (currentMediaState.element && currentMediaState.element !== reuseEl) stopMediaElement(currentMediaState.element);
  if (typeof stopMixPlayer === 'function') stopMixPlayer(); // all mix tracks, not just master

  const fileUrl = pathToFileUrl(filepath);

  // Clear AB loop from previous media
  if (typeof clearAbLoop === 'function') clearAbLoop();
  // Playback speed is deliberately NOT reset here — it's a session setting, so
  // Next/Prev/Random/maximize keep whatever you set. Each renderer re-applies it
  // to its new element.

  noteFileOpened(mediaData, { source, fromUpNext, keepAnchor });
  
  document.getElementById('mediaPlayerTitle').textContent = filename;
  const overlay = document.getElementById('mediaPlayerOverlay');
  const content = document.getElementById('mediaPlayerContent');
  const controls = document.getElementById('mediaPlayerControls');
  
  // Clean up previous audio context (may already be closed — don't throw).
  // A kept element (Basic Stage) keeps its own: its sound runs through it.
  if (currentMediaState.audioContext && !(reuseEl && reuseEl._boost && reuseEl._boost.audioContext === currentMediaState.audioContext)) {
    try { currentMediaState.audioContext.close().catch(() => {}); } catch {}
  }

  // Reset state but preserve currentIndex and currentMediaData
  const preservedIndex = currentMediaState.currentIndex;
  const preservedMediaData = currentMediaState.currentMediaData;
  const preservedPlaybackId = currentMediaState.playbackMediaId;
  
  currentMediaState = {
    type: media_type,
    element: null,
    zoom: 1,
    rotation: 0,
    panX: 0,
    panY: 0,
    isPanning: false,
    startX: 0,
    startY: 0,
    hideControlsTimeout: null,
    clickTimeout: null,
    isDoubleClick: false,
    currentIndex: preservedIndex,
    audioContext: null,
    gainNode: null,
    mediaSource: null,
    currentMediaData: preservedMediaData,
    playbackMediaId: preservedPlaybackId,
    previousVolume: currentMediaState.previousVolume || 1,
    fontSize: 14,
    wordWrap: true,
    loopA: null,
    loopB: null
  };

  // The Modern dock lets go of the old controls (its menus, its stage watch)
  if (typeof ModernDock !== 'undefined') ModernDock.unmount();

  // Previous and Next follow the list's anchor (a file Up next played sits
  // outside the list's order); Next also has Up next to go to. Skipped and
  // known-bad files on the way do not count: the move would pass over them.
  const hasPrev = playerHasPrev();
  const hasNext = playerHasNext();

  // Render based on media type
  if (media_type === 'video') {
    renderVideoPlayer(content, controls, fileUrl, filepath, filename, hasPrev, hasNext, { reuse: reuseEl });
  } else if (media_type === 'image') {
    renderImagePlayer(content, controls, fileUrl, filepath, hasPrev, hasNext);
  } else if (media_type === 'gif') {
    renderGifPlayer(content, controls, fileUrl, filepath, hasPrev, hasNext);
  } else if (media_type === 'audio') {
    renderAudioPlayer(content, controls, fileUrl, filepath, filename, hasPrev, hasNext);
  } else if (media_type === 'document') {
    renderDocumentPlayer(content, controls, fileUrl, filepath, filename, hasPrev, hasNext);
  } else if (media_type === 'mix' && typeof renderMixPlayer === 'function') {
    renderMixPlayer(content, controls, filepath, filename, hasPrev, hasNext);
  } else {
    // Unknown type
    content.innerHTML = `
      <div class="unsupported-media">
        <div class="unsupported-icon">❓</div>
        <div class="unsupported-text">Unsupported media type: ${media_type}</div>
        <div class="unsupported-filename">${filename}</div>
      </div>
    `;
    controls.innerHTML = generateUnifiedControlBar('', '', hasPrev, hasNext);
  }

  // Opened at a time (a time in a note, a subtitle line, a song): the element
  // starts there in place of the resume point, once its metadata is in
  // (viewtracker.js). Stage takes the same startAt (StageControl.intercept).
  const startEl = currentMediaState.element;
  // opts.paused: start there paused (a time past the end of the file). A
  // kept element (Basic Stage) drops whatever the file before was waiting for.
  if (startEl && startEl.dataset && (startEl.tagName === 'VIDEO' || startEl.tagName === 'AUDIO')) {
    const at = opts && Number.isFinite(opts.startAt) ? Math.max(0, opts.startAt) : null;
    if (at != null) startEl.dataset.startAt = String(at);
    else delete startEl.dataset.startAt;
    if (at != null && opts.paused === true) startEl.dataset.startPaused = '1';
    else delete startEl.dataset.startPaused;
    startEl._noteLoop = null;
    delete startEl.dataset.startDone;     // a new load (viewtracker.js marks it started)
  }

  overlay.classList.add('active');
  applyFillMode();
  document.body.style.overflow = 'hidden';
  // Full player open → tuck the selection bar away (selection is preserved)
  if (typeof renderSelectionBar === 'function') renderSelectionBar();

  // Setup control visibility
  showMediaControls();
  // The name and time left as the file starts, and the pink progress line (player-track.js).
  if (typeof PlayerTrack !== 'undefined') PlayerTrack.fileStarted(media_type);

  // Wake the controls only for movement over the video area (bound to
  // .media-player-main, so the sidebar is excluded; the handler further
  // filters out the side/top gutter). Stable ref → addEventListener dedups.
  const main = document.querySelector('.media-player-main');
  if (main) main.addEventListener('mousemove', handlePlayerPointerMove);

  // Setup click handler on media player content
  content.addEventListener('click', handleContentClick);

  // Straight back down to the mini player. Same tick as the build above, so
  // the full overlay never gets a frame to paint in.
  if (keepMini) minimizePlayer();
  // The Up next list leaves with the mini player it opened from.
  else if (typeof UpNext !== 'undefined') UpNext.closePopover();

  if (holdStill) showHoldFrame(holdBox, holdStill, currentMediaState.element);
  // Up next's "Then the list carries on" follows the file on screen.
  if (typeof UpNext !== 'undefined') UpNext.playerChanged();
}

/* ── Repeat / auto-advance ────────────────────────────────────────
   One button in the control bar answers "what happens when a file ends":
     off  → play the next file, stop at the end of the list
     all  → play the next file, start over at the first at the end of the list
     one  → replay the file that just ended
   The mode lives in the settings store (shared by every player and remembered
   across sessions). A session-only override exists for collections, which want
   the queue to advance without rewriting what the user picked. */

const REPEAT_MODES = ['off', 'all', 'one'];
let repeatOverride = null;   // session-only, cleared the moment the user picks

function repeatMode() {
  if (REPEAT_MODES.includes(repeatOverride)) return repeatOverride;
  const m = typeof window.vaultRepeatMode === 'function' ? window.vaultRepeatMode() : 'off';
  return REPEAT_MODES.includes(m) ? m : 'off';
}

/** Does the element itself repeat? ('one' is the media element's own loop.) */
function isRepeatOne() {
  return repeatMode() === 'one';
}

function setRepeatMode(mode, { persist = true } = {}) {
  if (!REPEAT_MODES.includes(mode)) return;
  if (persist) {
    repeatOverride = null;
    if (typeof window.vaultSetRepeatMode === 'function') window.vaultSetRepeatMode(mode);
  } else {
    repeatOverride = mode;
  }
  // Apply to whatever is playing right now (unless an A-B loop owns it)
  const el = currentMediaState.element;
  if (el && ['VIDEO', 'AUDIO'].includes(el.tagName) &&
      !(typeof abLoopA !== 'undefined' && abLoopA !== null && abLoopB !== null)) {
    el.loop = isRepeatOne();
  }
  updateRepeatButton();
}

function cycleRepeatMode() {
  const next = REPEAT_MODES[(REPEAT_MODES.indexOf(repeatMode()) + 1) % REPEAT_MODES.length];
  setRepeatMode(next); // a manual pick persists
  showMediaControls();
}

const REPEAT_LABELS = { off: 'Repeat: off', all: 'Repeat all', one: 'Repeat this file' };

/** Two arrows in a loop; the "1" badge rides bottom-right in the 'one' state. */
function repeatButtonInner(mode) {
  const badge = mode === 'one'
    ? '<span class="repeat-badge" aria-hidden="true">1</span>'
    : '';
  return `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor"
      stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M17 2l4 4-4 4"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/>
      <path d="M7 22l-4-4 4-4"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/>
    </svg>${badge}`;
}

/* Modern: the line icon (a 1 inside for repeat-one), lit unless off. */
const REPEAT_MODERN_TITLES = { off: 'Repeat: off. Click to repeat the list', all: 'Repeat all. Click to repeat this file', one: 'Repeat this file. Click to turn repeat off' };

function renderRepeatButtonModern(mode) {
  return `<button type="button" onclick="cycleRepeatMode()" id="repeatBtn" class="mp-ic mp-repeat${mode !== 'off' ? ' on' : ''}"
    data-mode="${mode}" title="${REPEAT_MODERN_TITLES[mode]}" aria-label="${REPEAT_LABELS[mode]}"
    >${mpIcon(mode === 'one' ? 'repeat-one' : 'repeat')}</button>`;
}

function renderRepeatButton() {
  const mode = repeatMode();
  if (typeof mpBuildingDock === 'function' && mpBuildingDock()) return renderRepeatButtonModern(mode);
  return `<button onclick="cycleRepeatMode()" id="repeatBtn" class="repeat-btn rep-${mode}"
    data-mode="${mode}" title="${REPEAT_LABELS[mode]}" aria-label="${REPEAT_LABELS[mode]}"
    >${repeatButtonInner(mode)}</button>`;
}

function updateRepeatButton() {
  const mode = repeatMode();
  // Stage moves on by itself: what comes next may have changed.
  if (typeof StageControl !== 'undefined') StageControl.repeatChanged();
  document.querySelectorAll('.mp-repeat').forEach(btn => { btn.outerHTML = renderRepeatButtonModern(mode); });
  document.querySelectorAll('.repeat-btn').forEach(btn => {
    btn.className = `repeat-btn rep-${mode}`;
    btn.dataset.mode = mode;
    btn.title = REPEAT_LABELS[mode];
    btn.setAttribute('aria-label', REPEAT_LABELS[mode]);
    btn.innerHTML = repeatButtonInner(mode);
  });
}

/* ── Fill mode ───────────────────────────────────────────────────────────
   Fill ON: the media grows until it touches the player content area's width
   or its height, whichever comes first — as big as it goes without losing a
   single edge, and without entering OS fullscreen (distinct from the ⛶
   fullscreen button). It used to crop to the area instead, which took the top
   and bottom off a portrait video on a landscape screen. Applies to every
   media type, sticky across files and across sessions. */

let fillMode = localStorage.getItem('player_fill') === '1';

function isFillMode() {
  return fillMode;
}

/** Sync the fill-mode class onto the overlay to match the current pref. */
function applyFillMode() {
  const overlay = document.getElementById('mediaPlayerOverlay');
  if (overlay) overlay.classList.toggle('fill-mode', fillMode);
}

function toggleFillMode() {
  fillMode = !fillMode;
  try { localStorage.setItem('player_fill', fillMode ? '1' : '0'); } catch {}
  applyFillMode();
  updateFillButton();
}

const FILL_TITLE = {
  on: 'Fit to window: on. Click for the file’s own size',
  off: 'Fit to window (grow to the edges, nothing cropped)',
};

function renderFillButton() {
  const t = fillMode ? FILL_TITLE.on : FILL_TITLE.off;
  return `<button onclick="toggleFillMode()" class="control-btn fill-btn ${fillMode ? 'active' : ''}"
    title="${t}" aria-label="Fit to window" aria-pressed="${fillMode ? 'true' : 'false'}">${playerGlyph('⤢', 'fit')}</button>`;
}

function updateFillButton() {
  document.querySelectorAll('.fill-btn').forEach(btn => {
    btn.classList.toggle('active', fillMode);
    btn.title = fillMode ? FILL_TITLE.on : FILL_TITLE.off;
    btn.setAttribute('aria-pressed', fillMode ? 'true' : 'false');
  });
}

/* ── Tail watchdog ───────────────────────────────────────────────────────
   A file that reaches its last frame and never fires 'ended' hangs hands-free
   playback for good: the element sits unpaused at the end of the timeline, the
   queue never advances, and the only way out is a click. A remuxed stream can
   land there when the buffer stops a fraction short of the playlist duration,
   and that is not the only way to get stuck, so this treats a stalled tail as
   the end regardless of the reason.

   Deliberately narrow: playing, inside TAIL_EPSILON of the end, and not one
   millisecond of progress for TAIL_STALL_MS. Normal playback at any speed keeps
   moving, so it can only fire on a file that really is not going anywhere. */

/** How close to duration counts as "at the end". */
const TAIL_EPSILON = 0.3;

/** No progress for this long at the end and the file is treated as finished. */
const TAIL_STALL_MS = 1500;

/** Is an A-B loop armed? It owns the tail while it is, so the watchdog stays out. */
function _abLoopArmed() {
  return typeof abLoopA !== 'undefined' && abLoopA !== null
    && typeof abLoopB !== 'undefined' && abLoopB !== null;
}

/**
 * Watch one media element for a stall at the very end of the file.
 * Idempotent, and the interval clears itself once the element leaves the page.
 */
function attachTailWatchdog(element) {
  if (!element || element._tailWatchdog) return;
  let lastTime = -1;
  let stillSince = 0;

  const timer = setInterval(() => {
    if (!element.isConnected) {
      clearInterval(timer);
      delete element._tailWatchdog;
      return;
    }
    const dur = element.duration;
    if (element.paused || element.ended || !isFinite(dur) || dur <= 0 || _abLoopArmed()) {
      stillSince = 0;
      lastTime = -1;
      return;
    }
    const t = element.currentTime;
    if (Math.abs(t - lastTime) > 0.001) { lastTime = t; stillSince = 0; return; }
    if (dur - t > TAIL_EPSILON) { stillSince = 0; return; }
    if (!stillSince) { stillSince = Date.now(); return; }
    if (Date.now() - stillSince < TAIL_STALL_MS) return;
    stillSince = 0;
    finishStalledTail(element);
  }, 250);

  element._tailWatchdog = timer;
}

/** Stop watching (the element is being torn down). */
function clearTailWatchdog(element) {
  if (element && element._tailWatchdog) {
    clearInterval(element._tailWatchdog);
    delete element._tailWatchdog;
  }
}

/**
 * The tail stalled — take exactly the path 'ended' would have taken, so repeat
 * one still replays and everything else advances the queue.
 */
function finishStalledTail(element) {
  if (element.loop) {
    try { element.currentTime = 0; } catch {}
    element.play().catch(() => {});
    return;
  }
  try { element.pause(); } catch {}
  if (typeof syncPlayPauseButton === 'function') syncPlayPauseButton();
  autoAdvanceOnEnded();
}

/** 'ended' fired → advance the queue (or start over, in repeat-all). */
function autoAdvanceOnEnded() {
  // An A-B loop that runs to the end of the file owns the end: back to A.
  // Checked before repeat-one, since setting a loop turns the element's own
  // loop flag off and 'ended' then does fire.
  if (typeof abLoopWrapAtEnd === 'function' && abLoopWrapAtEnd(currentMediaState.element)) {
    if (typeof syncPlayPauseButton === 'function') syncPlayPauseButton();
    return;
  }
  // 'one' repeats through the element's own loop flag, which means no 'ended'
  // at all — but a stale listener must not advance past the file either.
  if (isRepeatOne()) return;
  autoAdvance();
}

/* A file ended (or failed) and the move to the next one could not be made:
   the next file's details did not load (the server busy or restarting), or
   the move hung. Hands-free playback must not just stop there, so it tries
   again a few times, a little later each time, as long as nothing else has
   played meanwhile. Nowhere to go (the end of the list) is not retried. */
const AUTO_RETRY_MS = [2000, 5000, 10000, 20000];
let _autoAdvanceGen = 0;

/**
 * One console line when a file ending did not move on to another file, with
 * where the list stood, so a report of "it stopped" says which path it took.
 * Never on a normal move. Never throws.
 */
function autoAdvanceDiag(what) {
  try {
    const L = queueList();
    const skips = queueSkipSet(L);
    console.warn(`[Vault next] A file ended but playback did not move on: ${what}.`, {
      at: listAnchorIndex(), of: L.length(), countKnown: L.known(), idsLoaded: !!L.ids,
      ownList: L !== Library, skipped: skips ? skips.size : 0, upNext: upNextCount(),
      repeat: repeatMode(), collection: Library.spec ? Library.spec.collectionId : null,
      tabHidden: typeof document !== 'undefined' ? document.hidden : null,
    });
  } catch (err) {
    console.warn(`[Vault next] A file ended but playback did not move on: ${what}.`, err);
  }
}

function autoAdvance(attempt = 0) {
  const my = ++_autoAdvanceGen;
  const opened = _fileOpenedSeq;
  const again = () => {
    // Something else played since (Next pressed, a tile clicked): that wins.
    if (my !== _autoAdvanceGen || opened !== _fileOpenedSeq) return;
    if (attempt >= AUTO_RETRY_MS.length) {
      showToast('Playback stopped: Vault could not open the next file. Is Vault still running?', { type: 'error' });
      return;
    }
    setTimeout(() => { if (my === _autoAdvanceGen && opened === _fileOpenedSeq) autoAdvance(attempt + 1); }, AUTO_RETRY_MS[attempt]);
  };
  const go = () => {
    if (my !== _autoAdvanceGen || opened !== _fileOpenedSeq) return undefined;
    const diag = (what) => { if (typeof autoAdvanceDiag === 'function') autoAdvanceDiag(what); };
    return playNextMediaOrWrap().then((moved) => {
      if (moved === 'stopped') { diag('the next file could not be loaded, trying again'); again(); }
      else if (!moved) diag('nothing left to move on to');
    }, (err) => { diag(`the move failed (${(err && (err.name || err.message)) || 'unknown'}), trying again`); again(); });
  };
  // A move that gave way is waited for (a while): it may still open the
  // next file, and then this one stands down (opened changed).
  const hung = _navHung;
  if (!hung) return go();
  return Promise.race([hung.catch(() => {}), new Promise(r => setTimeout(r, NAV_STEP_MS))]).then(go);
}

/**
 * The 💦 Done button — placed on the video/audio playback row mirroring the
 * AB-loop button (opposite corner) so it isn't clicked by accident from the
 * center nav.
 */
function renderDoneButton() {
  if (typeof mpBuildingDock === 'function' && mpBuildingDock()) {
    return `<button type="button" onclick="markSessionDone()" class="mp-ic done-btn" title="Done. Marks the end of this viewing here" aria-label="Done">${mpIcon('done')}</button>`;
  }
  // The audio player's bar: the line icon (icons.js vaultIconSwap).
  const title = 'Done. Marks the end of this viewing here';
  const lead = typeof vaultIconSwap === 'function' ? vaultIconSwap('💦 ', 'done') : '💦 ';
  return `<button onclick="markSessionDone()" class="done-btn" title="${title}">${lead}Done</button>`;
}

/**
 * The 🔥 Hot button — same mechanic as Done but a separate counter/metric,
 * used to mark intense moments. Rendered to the LEFT of Done.
 */
function renderHotButton() {
  if (typeof mpBuildingDock === 'function' && mpBuildingDock()) {
    return `<button type="button" onclick="markSessionHot()" class="mp-ic hot-btn" title="Hot moment. Marks this spot (orange on the bar)" aria-label="Hot moment">${mpIcon('hot')}</button>`;
  }
  const title = 'Hot moment. Marks this spot';
  const lead = typeof vaultIconSwap === 'function' ? vaultIconSwap('🔥 ', 'hot') : '🔥 ';
  return `<button onclick="markSessionHot()" class="hot-btn" title="${title}">${lead}Hot</button>`;
}

/**
 * "Hot" — mark an intense moment on this item (count + timestamp, heatmap
 * bonus at the spot). Mirrors markSessionDone; playback continues.
 */
async function markSessionHot() {
  const media = currentMediaState.currentMediaData;
  if (!media || !media.id) return;

  const el = currentMediaState.element;
  const position = (el && ['VIDEO', 'AUDIO'].includes(el.tagName) && isFinite(el.currentTime))
    ? el.currentTime : 0;

  // Flush pending watch-activity first so the server's Hot bonus lands on
  // an up-to-date heatmap
  if (typeof flushWatchHeat === 'function') flushWatchHeat();

  try {
    const resp = await fetch(`/api/media/${media.id}/hot`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ position }),
    });
    if (resp.ok) {
      const updated = await resp.json();
      const item = getMediaById(media.id);
      if (item) {
        item.hot_count = updated.hot_count;
        item.last_hot_at = updated.last_hot_at;
        item.last_hot_position = updated.last_hot_position;
        item.hot_heatmap = updated.hot_heatmap;
        item.watch_heatmap = updated.watch_heatmap;
      }
    }
  } catch {}

  // Toasts carry no emoji
  showToast(`Hot, marked on ${media.filename}`);
  if (typeof drawActivityBar === 'function') drawActivityBar(); // tint the spot live
  renderResults(); // refresh 🔥 badges on the grid behind the player
}

/**
 * "Done" — mark that a viewing session ended on this item (count + timestamp
 * for audio/video, heatmap bonus at the spot). Just the stat + a toast — the
 * video keeps playing. Sortable via "Session ends".
 */
async function markSessionDone() {
  const media = currentMediaState.currentMediaData;
  if (!media || !media.id) return;

  const el = currentMediaState.element;
  const position = (el && ['VIDEO', 'AUDIO'].includes(el.tagName) && isFinite(el.currentTime))
    ? el.currentTime : 0;

  // Flush pending watch-activity first so the server's Done bonus lands on
  // an up-to-date heatmap
  if (typeof flushWatchHeat === 'function') flushWatchHeat();

  try {
    const resp = await fetch(`/api/media/${media.id}/done`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ position }),
    });
    if (resp.ok) {
      const updated = await resp.json();
      const item = getMediaById(media.id);
      if (item) {
        item.done_count = updated.done_count;
        item.last_done_at = updated.last_done_at;
        item.last_done_position = updated.last_done_position;
        item.done_heatmap = updated.done_heatmap;
        item.watch_heatmap = updated.watch_heatmap;
      }
    }
  } catch {}

  showToast(`Done, marked on ${media.filename}`);
  if (typeof drawActivityBar === 'function') drawActivityBar(); // tint the spot live
  renderResults(); // refresh 💦 badges on the grid behind the player
}

// Handle clicks on media player content area — minimize instead of close
function handleContentClick(event) {
  const target = event.target;
  const mediaElements = ['mediaVideo', 'mediaImage', 'mediaGif', 'mediaAudio', 'mediaDocument', 'audioCanvas'];
  if (mediaElements.includes(target.id) || target.closest('.document-viewer') || target.closest('.audio-visualization')) {
    return;
  }
  
  if (document.fullscreenElement) {
    return;
  }

  // Sidebar open → this click only dismisses it. Minimizing to the library on
  // the same click meant "just close the sidebar" clicks lost the player; the
  // second click (sidebar now closed) does the normal minimize/close.
  if (sidebarOpen) {
    toggleSidebar();
    return;
  }

  // Only minimize for the types that benefit from continued playback. Mixes
  // count: they used to fall through to closeMediaPlayer(), so a stray click
  // anywhere off the master layer threw the viewer back to the library.
  const type = currentMediaState.type;
  if (isVideoLike(type) || type === 'audio') {
    minimizePlayer();
  } else {
    closeMediaPlayer();
  }
}

// ── Sidebar (replaces info overlay when in player) ──────────────────────

// Track sidebar state
let sidebarOpen = false;

/**
 * Toggle the sidebar. Called by I key or info button.
 */
function showMediaInfo() {
  toggleSidebar();
}

function toggleSidebar() {
  const sidebar = document.getElementById('mediaSidebar');
  if (!sidebar) return;

  // Closing the sidebar shouldn't drop a half-typed note — save it first.
  if (sidebarOpen && typeof flushPendingNotes === 'function') flushPendingNotes();

  sidebarOpen = !sidebarOpen;

  // Mark the overlay so the header (minimize/close) can shrink to the video
  // area instead of sitting on top of the sidebar's own close button.
  document.getElementById('mediaPlayerOverlay')?.classList.toggle('sidebar-open', sidebarOpen);

  if (sidebarOpen) {
    renderSidebar();
    sidebar.classList.add('active');
    // Autofocus notes textarea after render
    requestAnimationFrame(() => {
      const textarea = sidebar.querySelector('.note-input-field');
      if (textarea) textarea.focus({ preventScroll: true });
    });
  } else {
    sidebar.classList.remove('active');
    clearSidebarBody();
  }
}

/**
 * Empty the closed sidebar. The Subtitles/Music sections fill themselves in
 * async via getElementById, and the library modal now renders those same ids —
 * leaving stale markup behind would give the modal's box an invisible twin and
 * whichever one lost the id race would sit on "Loading…" forever.
 */
function clearSidebarBody() {
  const body = document.getElementById('mediaSidebarBody');
  if (!body) return;
  // Flush HERE, not at the call sites. Escape runs closeMediaInfo() before
  // closeMediaPlayer(), so by the time the player's own flush ran the
  // .notes-section it looks for had already been wiped — a typed note went in
  // the bin. Anything that empties this body has to save first, so the one
  // function that empties it is the one that saves.
  if (typeof flushPendingNotes === 'function') flushPendingNotes();
  body.innerHTML = '';
}

/**
 * Render sidebar content for the current media.
 * Reusable — called on toggle and on next/prev navigation.
 */
function renderSidebar() {
  const media = currentMediaState.currentMediaData;
  const body = document.getElementById('mediaSidebarBody');
  if (!body) return;
  const upNext = typeof UpNext !== 'undefined';
  // A file outside the results (Up next can hold anything in the library)
  // has no details here: the panel shows Up next alone.
  if (!media) {
    if (upNext) { body.innerHTML = UpNext.sidebarOnlyHtml(); UpNext.render(); }
    return;
  }

  // The skipped tally is appended here rather than built into
  // renderDetailBody, because it is about the session, not about this file,
  // and the library modal shares that renderer.
  const skipped = typeof renderSkippedSection === 'function' ? renderSkippedSection() : '';
  // The tabbed Info panel (detail-view.js), skipped list in its File tab.
  body.innerHTML = renderDetailPanel(media, { extraFile: skipped });
  detailPanelMounted();
  if (upNext) UpNext.render();
}


function closeMediaInfo() {
  // Close the old info overlay (if it was open)
  document.getElementById('mediaInfoOverlay').classList.remove('active');
  // Close sidebar
  const sidebar = document.getElementById('mediaSidebar');
  if (sidebar) {
    sidebar.classList.remove('active');
    sidebarOpen = false;
    clearSidebarBody();
  }
  document.getElementById('mediaPlayerOverlay')?.classList.remove('sidebar-open');
}

// VLC-style: hide the controls AND the cursor this long after the pointer
// last moved over the video (only while a video is actively playing).
const CONTROLS_HIDE_MS = 2500;

/**
 * Types that behave like a video player: real videos and mixes.
 *
 * A mix is a stack/grid of <video> layers driven by one master, so every
 * video-shaped behaviour — auto-hiding chrome, click-to-minimize, the mini
 * player — should treat it the same. Each of those had its own
 * `type === 'video'` test, and a mix passed none of them.
 */
function isVideoLike(type) {
  return type === 'video' || type === 'mix';
}
// A quick flick over the beat bar (to grab/drag it) shouldn't wake the
// controls — treat a padded region around the beat bar as dead space.
const BEATBAR_DEADZONE_PAD = 24;

// Auto-hide the player chrome after the idle timeout. Only the video player
// hides (images/docs/3D keep their controls). Nothing hides while the video is
// paused — a paused video means the user is about to click something, so the
// bar and the cursor both stay put until playback resumes.
function hidePlayerChrome() {
  const overlay = document.getElementById('mediaPlayerOverlay');
  if (!overlay || !overlay.classList.contains('active')) return;

  const el = currentMediaState.element;
  // A mix is a video as far as the chrome is concerned — its master layer IS a
  // <video>. Excluding it left mixes with the control bar permanently on screen
  // and, because .media-player-content video carries cursor:pointer, a pointer
  // cursor that never went away either.
  if (!isVideoLike(currentMediaState.type) || !el) return;
  if (el.paused) return;
  // Modern: a menu, the scrub preview, a drag or keyboard focus in the dock
  // keeps it up; try again after another idle stretch.
  if (typeof ModernDock !== 'undefined' && ModernDock.hold()) { scheduleHideControls(); return; }

  overlay.classList.remove('controls-visible');
  overlay.classList.add('cursor-hidden');
}

// Show controls and schedule the hide
function showMediaControls() {
  const overlay = document.getElementById('mediaPlayerOverlay');

  if (overlay.classList.contains('active')) {
    overlay.classList.add('controls-visible');
    overlay.classList.remove('cursor-hidden');

    clearTimeout(currentMediaState.hideControlsTimeout);
    currentMediaState.hideControlsTimeout = setTimeout(hidePlayerChrome, CONTROLS_HIDE_MS);
  }
}

function scheduleHideControls() {
  clearTimeout(currentMediaState.hideControlsTimeout);
  currentMediaState.hideControlsTimeout = setTimeout(hidePlayerChrome, CONTROLS_HIDE_MS);
}

// Reveal the cursor WITHOUT popping the playback controls, and re-arm the
// idle hide. Used for the beat bar dead space and the letterbox gutter — the
// user should see their cursor there, just not the control bar.
function revealCursorOnly() {
  const overlay = document.getElementById('mediaPlayerOverlay');
  if (!overlay || !overlay.classList.contains('active')) return;
  overlay.classList.remove('cursor-hidden');
  clearTimeout(currentMediaState.hideControlsTimeout);
  currentMediaState.hideControlsTimeout = setTimeout(hidePlayerChrome, CONTROLS_HIDE_MS);
}

/**
 * Passive pointer-move over the player.
 * - Over the video or the bottom control strip → wake the controls (+ cursor).
 * - Over the beat bar dead space or the side/top letterbox gutter → reveal the
 *   CURSOR only, never the controls (VLC-style: you can see where you're
 *   pointing without the bar flashing).
 * The sidebar isn't handled here at all (listener is bound to .media-player-main).
 */
function handlePlayerPointerMove(e) {
  const overlay = document.getElementById('mediaPlayerOverlay');
  if (!overlay || !overlay.classList.contains('active')) return;

  const x = e.clientX, y = e.clientY;
  const inside = (rect, pad = 0) => rect &&
    x >= rect.left - pad && x <= rect.right + pad &&
    y >= rect.top - pad && y <= rect.bottom + pad;

  // Beat-bar dead space — cursor is revealed below, but never the controls here
  const beatbar = document.querySelector('.beatbar-overlay');
  const overBeatbar = beatbar && beatbar.style.display !== 'none' &&
    inside(beatbar.getBoundingClientRect(), BEATBAR_DEADZONE_PAD);

  // Modern: show / hide by how far down the stage the pointer is (the dock's
  // show zone and hide line, player-modern.js), the beat bar still dead space.
  if (typeof ModernDock !== 'undefined' && ModernDock.mounted()) {
    if (overBeatbar) revealCursorOnly();
    else ModernDock.pointerMove(e);
    return;
  }

  const el = currentMediaState.element;
  const videoRect = (el && el.tagName === 'VIDEO') ? el.getBoundingClientRect() : null;
  // The control bar keeps its layout box even while faded out (opacity 0),
  // so hovering where it sits — including where it overhangs a small video —
  // still counts as the "bottom area".
  const controlBar = document.getElementById('mediaPlayerControls')?.firstElementChild;
  const controlRect = controlBar ? controlBar.getBoundingClientRect() : null;

  if (!overBeatbar && (inside(videoRect) || inside(controlRect, 14))) {
    showMediaControls();
  } else {
    revealCursorOnly();
  }
}

/* ── Unplayable files ───────────────────────────────────────────────────────
   Closing the player is the right answer when someone chose this file: they
   see the toast and go fix it. It is the wrong answer when nothing but the
   queue asked for it, because the person is usually away from the keyboard and
   the player closing puts their whole library on screen. So a file that dies
   during a hands-free move is skipped instead, with a toast naming it, and the
   Info panel keeps the running list.

   The counter stops a list where nothing plays (an unplugged drive) from
   spinning through every file forever. Any file that actually starts resets it,
   so a scattering of bad files never adds up to a false stop. */

let consecutivePlayFailures = 0;

/* Files that were tried and failed during this session. Known-bad files are
   never in here: they are skipped without being opened, so there is nothing to
   report about them. Memory only, cleared by a reload. */
const skippedThisSession = [];

/** Privacy mode with file names hidden must not leak one through a toast. */
function skippedDisplayName(media) {
  if (document.body.classList.contains('pm-names')) return 'a file';
  return (media && media.filename) || 'a file';
}

function noteSkippedThisSession(media, reason) {
  if (!media) return;
  skippedThisSession.push({
    id: media.id,
    filename: media.filename,
    reason: reason || 'it cannot play',
    at: Date.now(),
  });
}

/** The Info panel's "Show them" link: focus the grid on what was skipped. */
function showSkippedThisSession() {
  const ids = skippedThisSession.map(s => s.id).filter(Boolean);
  if (!ids.length || typeof window.vaultShowMediaIds !== 'function') return;
  if (typeof closeMediaPlayer === 'function') closeMediaPlayer();
  const unique = [...new Set(ids)];
  // The focus banner reads "Showing N <label>", so the label carries the
  // singular itself.
  window.vaultShowMediaIds(unique,
    unique.length === 1 ? 'file skipped this session' : 'files skipped this session');
}

/** The "Skipped this session" block appended to the player's Info sidebar. */
function renderSkippedSection() {
  if (!skippedThisSession.length) return '';
  const esc = typeof escapeHtml === 'function' ? escapeHtml : (s => s);
  const rows = skippedThisSession.map(s => `
    <li class="skipped-item">
      <span class="skipped-name">${esc(skippedDisplayName(s))}</span>
      <span class="skipped-why">${esc(s.reason)}</span>
    </li>`).join('');
  return `
    <div class="skipped-section">
      <h3 class="skipped-h">Skipped this session (${skippedThisSession.length})</h3>
      <ul class="skipped-list">${rows}</ul>
      <button type="button" class="skipped-show" onclick="showSkippedThisSession()">Show them</button>
    </div>`;
}

// canplay/loadeddata fire on the media element and do not bubble, hence the
// capture phase — same reason as the listeners in selection.js. Scoped to the
// player's own element so a hover-scrub preview loading in the grid behind it
// cannot quietly reset the count.
function _noteMediaPlayable(e) {
  const el = e.target;
  if (!(el instanceof HTMLElement)) return;
  if (!el.closest('#mediaPlayerContent') && !el.closest('#miniPlayerMedia')) return;
  consecutivePlayFailures = 0;
}
document.addEventListener('canplay', _noteMediaPlayable, true);
document.addEventListener('loadeddata', _noteMediaPlayable, true);

/**
 * Give a freshly rendered player element its error handler. Set in JS, not
 * as an inline onerror="handleMediaError('…')": a JS string literal built
 * from a Windows path breaks on `\u` ("Invalid Unicode escape sequence") and
 * quietly turns other backslash pairs into different characters. Still the
 * element's onerror property, so stopMediaElement() and minimizePlayer()
 * clear it exactly as they cleared the attribute.
 */
function bindMediaError(el, filepath) {
  if (el) el.onerror = () => handleMediaError(filepath);
}

/**
 * @param {string} filepath
 * @param {string} [reason] a specific sentence to show instead of the generic
 *        message — the codec explanation from /api/playback, for example.
 */
function handleMediaError(filepath, reason) {
  // A native attempt the server also offered to remux (an MKV that this
  // browser turned out not to open after all): take that offer once before
  // treating the file as dead. A successful retry leaves no other trace.
  if (!reason && typeof retryThroughRemux === 'function'
      && retryThroughRemux(currentMediaState.element, filepath)) {
    return;
  }

  // Do NOT auto-copy the path to the clipboard (privacy). The capture-phase
  // error listener flags the item as ⚠ unplayable so it's still findable;
  // users can copy the path themselves from the details panel.
  consecutivePlayFailures++;
  const queueLength = Library.length() || 1;
  // Basic Stage: a video this browser cannot play is stepped over, as a
  // picture is, and the picture-in-picture window stays (stage-control.js).
  if (consecutivePlayFailures < queueLength && typeof StageControl !== 'undefined'
      && StageControl.basicMediaFailed && StageControl.basicMediaFailed(currentMediaState.currentMediaData)) {
    return;
  }
  const giveUp = () => {
    consecutivePlayFailures = 0;
    closeMediaPlayer();
    showToast(reason || 'Cannot play this file. Use “Copy Path” to locate it.');
  };
  if (lastPlaySource === 'auto' && consecutivePlayFailures < queueLength) {
    // Capture the file that just died before the queue moves off it.
    const dead = currentMediaState.currentMediaData;
    const why = reason || 'it cannot play';
    // The next file not loading (or the move hanging) is not the end of the
    // list: it is tried again shortly (autoAdvance) rather than closing.
    const later = () => { consecutivePlayFailures = 0; autoAdvance(1); };
    playNextMediaOrWrap().then((moved) => {
      if (moved === 'stopped') { later(); return; }
      if (moved) {
        noteSkippedThisSession(dead, why);
        showToast(`Skipped ${skippedDisplayName(dead)}: ${why}`);
      } else {
        giveUp();
      }
    }, later);
    return;
  }
  giveUp();
}

/**
 * Highlight a card by its position in the results.
 * Scrolls it into view and applies a brief highlight animation.
 */
function highlightCard(filteredIndex) {
  // Grid tiles carry data-id; match on it (robust to collection cards that
  // get prepended, which would throw off a positional index).
  const id = Library.idAt(filteredIndex);
  const card = id
    ? document.querySelector(`.media-tile[data-id="${id}"]`)
    : document.querySelectorAll('.media-tile')[filteredIndex - pageAnchor];
  if (!card) return;

  card.scrollIntoView({ behavior: 'smooth', block: 'center' });
  card.classList.add('card-highlight');
  setTimeout(() => {
    card.classList.remove('card-highlight');
  }, 2000);
}

/* Closing the player no longer moves the library. The single exception is the
   file "Restore last session" reopened at launch: the user never chose a page
   in that case, so the first close is allowed to put the grid where that file
   is. settings.js arms this flag just before it reopens the file. */
function revealLastPlayedIfBooting() {
  if (!window.vaultRevealOnNextClose) return;
  window.vaultRevealOnNextClose = false;
  const lastIndex = currentQueueIndex();
  if (lastIndex < 0 || lastIndex >= Library.length()) return;
  if (typeof revealMediaIndex === 'function') revealMediaIndex(lastIndex);
}

// ── Mini Player ─────────────────────────────────────────────────────────

/**
 * Stop a media element for teardown WITHOUT triggering its error handler.
 *
 * The player markup gives every <video>/<audio> an inline
 * onerror="handleMediaError(...)". Setting `.src = ''` asks the browser to
 * load the empty URL, which fires an async `error` event — that used to run
 * handleMediaError → closeMediaPlayer on a stale path, killing the file the
 * user was actually trying to open next (the "play twice" miniplayer bug).
 *
 * Null the handler first, then detach the source via removeAttribute+load()
 * (which sets networkState to EMPTY without firing error).
 */
function stopMediaElement(el) {
  if (!el) return;
  clearTailWatchdog(el);
  // An hls.js instance holds its own loaders and a worker; detaching the
  // element alone would leave them fetching segments for a file nobody is
  // watching any more.
  if (typeof destroyStream === 'function') destroyStream();
  // Picture-in-picture would be left showing a frozen frame, unless the mini
  // player is handing the window on to the next file (mini-player.js), or
  // the element itself plays the next file (Basic Stage, playMedia reuseEl).
  const keep = el._keepForNext === true;
  delete el._keepForNext;
  if (document.pictureInPictureElement === el && !el._pipCarry && !keep) document.exitPictureInPicture().catch(() => {});
  try { el.onerror = null; el.removeAttribute('onerror'); } catch {}
  try { el.pause(); } catch {}
  try { el.removeAttribute('src'); el.load(); } catch {}
}

/**
 * A media element inside the mini player failed. Report it against whatever
 * the player is on right now rather than a path baked in when the element was
 * built, and only while the element is still the one on screen — a detached
 * element firing its error late must not move the queue.
 */
function handleMiniMediaError(e) {
  const el = e.currentTarget;
  if (!el || !el.closest('#miniPlayerMedia')) return;
  const filepath = currentMediaState.currentMediaData?.filepath || playingMedia?.filepath;
  if (filepath) handleMediaError(filepath);
}

/**
 * Minimize the full player to a floating mini player.
 * Moves the media element (video/audio) without reloading it.
 */
function minimizePlayer() {
  // Leaving fullscreen must be explicit — the mini player lives in the normal
  // page, and skipping this strands the browser in an empty fullscreen state.
  // All of it: over the full-screen Wall, dropping one level would leave the
  // mini player hidden behind the wall.
  exitAllFullscreen();
  // Minimizing hides the sidebar/notes — save a half-typed note first.
  if (typeof flushPendingNotes === 'function') flushPendingNotes();
  // The overlay stays behind in the (hidden) main player — drop it
  if (typeof subtitlesDetach === 'function') subtitlesDetach();

  const type = currentMediaState.type;
  if (!isVideoLike(type) && type !== 'audio') {
    closeMediaPlayer();
    return;
  }

  const element = currentMediaState.element;
  if (!element) {
    closeMediaPlayer();
    return;
  }

  const overlay = document.getElementById('mediaPlayerOverlay');
  const miniPlayer = document.getElementById('miniPlayer');
  const miniMedia = document.getElementById('miniPlayerMedia');
  const miniTitle = document.getElementById('miniPlayerTitle');

  // Set title
  miniTitle.textContent = currentMediaState.currentMediaData?.filename || playingMedia?.filename || 'Playing...';
  // Audio shows its art (or the type icon) where the picture would be
  miniPlayer.classList.remove('mini-audio');

  // The inline onerror carries this file's path and calls closeMediaPlayer;
  // it's meaningless once the media is loaded and only causes stale-path
  // toasts if the element errors while minimized. Drop it — genuine errors
  // are still caught by the capture-phase listener in selection.js.
  element.onerror = null;
  element.removeAttribute('onerror');
  // ...but hands-free playback still has to notice a file that dies while
  // minimized, or a bad file in the queue silently stops the stream. This
  // listener reads the path at the moment it fires, so it can never be stale.
  element.addEventListener('error', handleMiniMediaError);

  // Move the media element to the mini player (preserves playback state)
  if (type === 'mix') {
    // Move the whole stage, not just the master: a mix IS its layers, and the
    // sync engine holds direct references to them, so relocating the subtree
    // keeps it running. Tag the master first — minimize strips ids to avoid
    // duplicates, and maximize needs to know whose currentTime to restore.
    const stage = document.querySelector('.mix-player-stage');
    if (!stage) { closeMediaPlayer(); return; }
    stage.removeEventListener('click', handleVideoClick);
    stage.removeEventListener('dblclick', handleVideoDoubleClick);
    element.dataset.mixMaster = '1';
    element.removeAttribute('id');
    miniMedia.innerHTML = '';
    miniMedia.appendChild(stage);
  } else if (type === 'video') {
    // Remove video click handlers to avoid conflicts
    element.removeEventListener('click', handleVideoClick);
    element.removeEventListener('dblclick', handleVideoDoubleClick);
    element.style.width = '100%';
    element.removeAttribute('id'); // avoid duplicate ID conflicts
    if (element.parentNode === miniMedia) {
      // Already here (Basic Stage's kept element): taking it out of the page,
      // even for a moment, would close its picture-in-picture window.
      for (const n of [...miniMedia.childNodes]) if (n !== element) n.remove();
    } else {
      miniMedia.innerHTML = '';
      miniMedia.appendChild(element);
    }
  } else if (type === 'audio') {
    // Audio has nothing to show: the <audio> rides along hidden and the box
    // shows the file's art, or the type icon (mini-player.js).
    element.removeAttribute('id');
    miniMedia.innerHTML = '';
    miniMedia.appendChild(element);
    miniPlayer.classList.add('mini-audio');
  }

  // Close the full overlay without destroying the element
  if (typeof ModernDock !== 'undefined') ModernDock.unmount();
  clearTimeout(currentMediaState.hideControlsTimeout);
  clearTimeout(currentMediaState.clickTimeout);
  overlay.removeEventListener('mousemove', showMediaControls);

  // Don't close media info — just the overlay
  closeMediaInfo();

  overlay.classList.remove('active', 'controls-visible', 'cursor-hidden');
  document.getElementById('mediaPlayerContent').innerHTML = '';
  document.getElementById('mediaPlayerControls').innerHTML = '';
  document.body.style.overflow = '';

  // Show mini player
  currentMediaState.miniMode = true;
  miniPlayer.classList.add('active');
  // Controls, listeners, and the remembered corner and size (mini-player.js)
  miniPlayerOpen(element, type);
  // Mini player doesn't cover the grid → bring the selection bar back
  if (typeof renderSelectionBar === 'function') renderSelectionBar();
}

/**
 * Maximize from mini player back to full player.
 */
function maximizePlayer() {
  // The remote of an open Stage has no full player: the file would play twice.
  if (typeof StageControl !== 'undefined' && StageControl.on()) return;
  const miniPlayer = document.getElementById('miniPlayer');
  const miniMedia = document.getElementById('miniPlayerMedia');

  // Get the media element back. For a mix the box holds the whole stage, so
  // prefer the tagged master — its clock is the one the mix is synced to, and
  // querySelector would otherwise grab whichever layer is first in the DOM.
  const element = miniMedia.querySelector('[data-mix-master], video, audio');
  // Re-play in full mode using the current media data. A file outside the
  // current results has none, so fall back to the file playMedia was given.
  const mediaData = currentMediaState.currentMediaData || playingMedia;
  if (!element || !mediaData) {
    closeMiniPlayer();
    return;
  }

  // Hide mini player (and leave picture-in-picture: this element goes away)
  miniPlayerTeardown();
  miniPlayer.classList.remove('active', 'mini-audio');
  currentMediaState.miniMode = false;

  // Store the current playback position and playing state
  const wasPlaying = !element.paused;
  const currentTime = element.currentTime;
  // Still loading (viewtracker.js has not started it): there is no spot to
  // carry yet, only what it was going to start with: a note's time waiting
  // (with its pause and range), else the resume point, which the new element
  // works out for itself.
  const loading = !!element.dataset && element.dataset.startDone !== '1'
    && (element.tagName === 'VIDEO' || element.tagName === 'AUDIO');
  const waiting = loading && element.dataset.startAt != null
    ? { at: Number(element.dataset.startAt), paused: element.dataset.startPaused === '1', loop: element._noteLoop || null }
    : null;

  // Clean up the moved element
  miniMedia.innerHTML = '';

  // Re-open the full player (this creates a fresh element). The id keeps the
  // same playback decision (remux or native) for a file outside the results.
  playMedia({
    id: currentMediaState.playbackMediaId || undefined,
    filepath: mediaData.filepath,
    filename: mediaData.filename,
    media_type: mediaData.media_type
  }, { keepAnchor: true });

  // Restore playback position after the new element loads. Its source is
  // attached asynchronously (a converted file's only after the server answers),
  // so the time and paused state are applied on loadedmetadata, ahead of the
  // stored resume point (player-lib/viewtracker.js).
  const newElement = currentMediaState.element;
  if (newElement && waiting) {
    newElement.dataset.startAt = String(waiting.at);
    if (waiting.paused) newElement.dataset.startPaused = '1';
    if (waiting.loop && typeof _noteLoopWhenLoaded === 'function') _noteLoopWhenLoaded(newElement, waiting.loop.a, waiting.loop.b);
  } else if (newElement && !loading) {
    newElement.dataset.maximizeAt = String(currentTime);
    if (!wasPlaying) newElement.dataset.maximizePaused = '1';
  }
}

/**
 * Fully close the mini player — stop playback and clean up.
 */
function closeMiniPlayer() {
  // The remote of an open Stage: only hidden (a lock), Stage carries on.
  if (typeof StageControl !== 'undefined' && StageControl.on()) { StageControl.hideRemote(); return; }
  // Basic Stage is this mini player's picture-in-picture: closing it closes Stage.
  if (typeof StageControl !== 'undefined' && StageControl.basicOn && StageControl.basicOn()) StageControl.miniClosing();
  const miniPlayer = document.getElementById('miniPlayer');
  const miniMedia = document.getElementById('miniPlayerMedia');

  // Stop any playing media (without tripping the inline error handler). A mix
  // has several layers plus a drift-correction interval, so hand it to its own
  // teardown or the followers keep decoding behind a closed mini player.
  miniPlayerTeardown();
  if (currentMediaState.type === 'mix' && typeof stopMixPlayer === 'function') {
    stopMixPlayer();
  } else {
    stopMediaElement(miniMedia.querySelector('video, audio'));
  }

  // Clean up audio context if still around
  if (currentMediaState.audioContext) {
    currentMediaState.audioContext.close().catch(() => {});
    currentMediaState.audioContext = null;
  }

  miniMedia.innerHTML = '';
  miniPlayer.classList.remove('active', 'mini-audio');
  currentMediaState.miniMode = false;
  if (typeof UpNext !== 'undefined') UpNext.closePopover();
  if (typeof vaultPlaceToasts === 'function') vaultPlaceToasts();
  Library.pin('player', null);

  // Re-render so the "last opened" tile border lands, but leave the grid where
  // it was: closing the player used to yank the library to whatever the queue
  // had wandered onto, which lost the place the user actually chose.
  revealLastPlayedIfBooting();
  renderResults();
  // A library change that waited for the player runs now.
  Library.resumeDeferred();
}

/**
 * Toggle play/pause in the mini player.
 */
function miniTogglePlay() {
  const element = miniMediaEl();
  if (!element) return;

  if (element.paused) {
    element.play().catch(() => {});
  } else {
    element.pause();
  }
  updateMiniPlayPause();
}

function closeMediaPlayer(event) {
  if (event && event.target !== event.currentTarget) return;
  
  // Also close mini player if active
  const miniPlayer = document.getElementById('miniPlayer');
  if (miniPlayer && miniPlayer.classList.contains('active')) {
    closeMiniPlayer();
    return;
  }

  const overlay = document.getElementById('mediaPlayerOverlay');
  const content = document.getElementById('mediaPlayerContent');
  
  // Exit fullscreen if active. Nothing to undo on the media element itself —
  // fullscreen size comes from CSS now, not an inline width (and reaching for
  // #mediaVideo here threw outright when the file in fullscreen was an image).
  if (document.fullscreenElement) {
    document.exitFullscreen().catch(() => {});
  }
  
  // Stop video/audio AND abort its download (pause alone keeps the
  // connection alive and starves the per-host connection limit)
  if (currentMediaState.element) {
    if (currentMediaState.type === 'video' || currentMediaState.type === 'audio') {
      stopMediaElement(currentMediaState.element);
      currentMediaState.element = null;
    }
  }

  // Custom mix: stop EVERY track's stream, not just the master
  if (currentMediaState.type === 'mix' && typeof stopMixPlayer === 'function') {
    stopMixPlayer();
    currentMediaState.element = null;
  }

  // Clean up audio context
  if (currentMediaState.audioContext) {
    currentMediaState.audioContext.close();
    currentMediaState.audioContext = null;
  }
  
  // Clear timeouts
  clearTimeout(currentMediaState.hideControlsTimeout);
  clearTimeout(currentMediaState.clickTimeout);
  
  // Remove event listeners
  const main = document.querySelector('.media-player-main');
  if (main) main.removeEventListener('mousemove', handlePlayerPointerMove);
  content.removeEventListener('click', handleContentClick);
  
  // Save any half-typed note before the sidebar is torn down
  if (typeof flushPendingNotes === 'function') flushPendingNotes();

  // Drop the subtitle overlay + its timeupdate listener
  if (typeof subtitlesDetach === 'function') subtitlesDetach();

  // Close media info if open
  closeMediaInfo();
  
  if (typeof ModernDock !== 'undefined') ModernDock.unmount();
  overlay.classList.remove('active', 'controls-visible', 'cursor-hidden');
  document.getElementById('mediaPlayerContent').innerHTML = '';
  document.getElementById('mediaPlayerControls').innerHTML = '';
  document.body.style.overflow = '';
  // Player closed → restore the selection bar if a selection is still active
  if (typeof renderSelectionBar === 'function') renderSelectionBar();


  // Mark the last-opened tile, and otherwise leave the grid exactly where it
  // was — see revealLastPlayedIfBooting for the one exception.
  Library.pin('player', null);
  revealLastPlayedIfBooting();
  renderResults();
  // A library change that waited for the player runs now.
  Library.resumeDeferred();
}

/**
 * Fullscreen, on the overlay and only ever on the overlay.
 *
 * The overlay is the one part of the player that outlives every file, so
 * fullscreen rides through Next, Prev, auto-advance and a jump between media
 * types by itself: the browser never sees its fullscreen element leave the
 * page. Re-entering would need a fresh click, which the queue does not have,
 * so the rule here is simply never to leave.
 *
 * How big the media draws in fullscreen is CSS's job (`:fullscreen` in
 * player-base.css). It used to be an inline width written onto the video
 * element, which meant only the file that was on screen when the button was
 * pressed ever filled the screen.
 */
function toggleFullscreen() {
  const overlay = document.getElementById('mediaPlayerOverlay');

  // Over the full-screen Wall (wall.js openItem), leaving only the player's
  // level would hide the player behind the wall: leave full screen altogether.
  if (typeof wallUnderPlayer === 'function' && wallUnderPlayer()) {
    exitAllFullscreen();
  } else if (document.fullscreenElement) {
    document.exitFullscreen().catch(() => {});
  } else {
    overlay.requestFullscreen().catch(() => {
      if (overlay.webkitRequestFullscreen) {
        overlay.webkitRequestFullscreen();
      } else if (overlay.mozRequestFullScreen) {
        overlay.mozRequestFullScreen();
      }
    });
  }
}

/** Leave every level of full screen (each exitFullscreen drops one). */
function exitAllFullscreen() {
  if (!document.fullscreenElement) return;
  document.exitFullscreen().then(exitAllFullscreen, () => {});
}

// Listen for fullscreen changes
document.addEventListener('fullscreenchange', () => {
  showMediaControls();
});
