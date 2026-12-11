/* =========================================================================
   NOTES / FLAGS - User fields persisted through the viewer server API

   Writes are optimistic: the in-memory item updates immediately (snappy UI),
   then the change POSTs to /api/media/:id/flags, one save at a time per file
   (postFlags). On failure a toast shows and the server's value is read back
   at once.

   The old File System Access API machinery (file handles, manual save,
   auto-save, download fallback, Firefox warning) is gone — the server owns
   the .db now.
   ========================================================================= */

/** A glyph the Modern Info panel shows as a line icon; Classic keeps it (icons.js). */
function _panelGlyph(emoji, icon) {
  return typeof vaultPanelIconSwap === 'function' ? vaultPanelIconSwap(emoji, icon) : escapeHtml(emoji);
}

/**
 * POST user-editable fields for a media item.
 * @param {object} item - the in-memory media row (must have .id)
 * @param {object} fields - e.g. { user_starred: 1 }
 * @param {{quiet?: boolean}} [opts] quiet: no toast on failure (a bulk
 *   action reports once, for all of them)
 * @returns {Promise<boolean>} whether the server saved it
 */
/* Saves for one file go out one at a time, in the order they were made (the
   next waits for the answer to the one before), and an answer never puts
   back a field the page has changed again since (a newer save of that field
   is still waiting or on its way). So what was clicked last is what ends up
   saved and shown, however fast the clicks and however slow the answers.
   id -> { chain: the last save's promise, pending: Map(field -> saves not done) } */
const _flagSaves = new Map();

async function postFlags(item, fields, { quiet = false } = {}) {
  let st = _flagSaves.get(item.id);
  if (!st) { st = { chain: Promise.resolve(), pending: new Map() }; _flagSaves.set(item.id, st); }
  const keys = Object.keys(fields || {});
  for (const k of keys) st.pending.set(k, (st.pending.get(k) || 0) + 1);
  // A newer save of this field than this one is waiting or on its way.
  const newer = (k) => (st.pending.get(k) || 0) > (keys.includes(k) ? 1 : 0);
  const done = () => {
    for (const k of keys) {
      const n = (st.pending.get(k) || 0) - 1;
      if (n > 0) st.pending.set(k, n); else st.pending.delete(k);
    }
  };
  const run = st.chain.then(async () => {
    try {
      // An edit of ours bumps the library version like any other change; the
      // grid does not re-run its search for it (Library.ownWrite), as before.
      const resp = await Library.ownWrite(fetch(`/api/media/${item.id}/flags`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(fields),
      }));
      if (!resp.ok) throw new Error(`Server returned ${resp.status}`);
      // Sync canonical values back (cheap safety net for races), but never
      // clobber last_position unless this request actually wrote it (it
      // changes continuously during playback), nor a field changed again since
      const updated = await resp.json();
      if (!('last_position' in fields)) delete updated.last_position;
      for (const k of ['embedding', 'audio_transcription']) delete updated[k];
      for (const k of Object.keys(updated)) if (newer(k)) delete updated[k];
      Object.assign(item, updated);
      done();
      Library.patchRow(item);
      return true;
    } catch (err) {
      console.error('[Flags] Save failed:', err);
      if (!quiet) showToast('⚠ Save failed: ' + err.message);
      // The page must not keep showing a value the server does not have.
      await _flagsResync(item, keys.filter((k) => !newer(k)));
      done();
      return false;
    }
  });
  st.chain = run.catch(() => {});
  return run;
}

/**
 * After a failed save: the server's values for these fields back on the
 * page. A file the server no longer has leaves the cache (Library.forget,
 * which tells the page: vault:rows-removed).
 */
async function _flagsResync(item, keys) {
  try {
    const resp = await fetch('/api/media/rows', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Vault-Background': '1' },
      body: JSON.stringify({ ids: [item.id] }),
    });
    if (!resp.ok) return;
    const row = ((await resp.json()).rows || []).find((r) => r && r.id === item.id);
    if (!row) {
      if (Library.forget) Library.forget([item.id]);
    } else {
      for (const k of keys) if (k in row) item[k] = row[k];
      Library.patchRow(item);
    }
  } catch { return; }
  if (item.filepath && typeof refreshAllStarRatingSections === 'function') refreshAllStarRatingSections(item.filepath);
  if (typeof renderResults === 'function') renderResults();
}

/**
 * Get notes for a media item by filepath.
 * Returns parsed array of {text, timestamp} or empty array.
 */
function getNotes(filepath) {
  const item = Library.rowByPath(filepath);
  return item ? safeParseJSON(item.user_notes || '', []) : [];
}

/**
 * Save notes array for a given filepath (in-memory + server).
 * Notes are shared across confirmed dupes (same dupe_group): the server
 * propagates the write to the whole group, so mirror it locally too.
 */
function saveNotesToDb(filepath, notesArray) {
  return !!saveNotesToDbSaved(filepath, notesArray);
}

/** saveNotesToDb, handing back the save (postFlags' promise: resolves to
 *  whether the server saved it), or null when the row is not loaded. */
function saveNotesToDbSaved(filepath, notesArray) {
  const item = Library.rowByPath(filepath);
  if (!item) return null;

  const json = JSON.stringify(notesArray);
  item.user_notes = json;

  if (item.dupe_group) {
    Library.eachCachedRow(m => {
      if (m.dupe_group === item.dupe_group) m.user_notes = json;
    });
  }

  return postFlags(item, { user_notes: json });
}

/* ── Saved note snippets (quick notes) ──────────────────────────────────────
   Reusable snippets, like saved searches but for notes: one click stamps the
   snippet onto the current file instead of retyping it 20 times. Stored
   server-side in the saved_notes table. */

let _noteSnippets = [];

async function loadNoteSnippets() {
  try {
    _noteSnippets = await fetch('/api/note-snippets').then(r => r.json());
  } catch {
    _noteSnippets = [];
  }
}

document.addEventListener('DOMContentLoaded', loadNoteSnippets);

// Colour palette for tag chips (mirrors the beatbar swatch set)
const SNIPPET_COLORS = ['#7aa8ff', '#4ade80', '#fbbf24', '#f472b6', '#a855f7', '#22d3ee', '#fb7185', '#94a3b8'];

function _hexToRgb(hex) {
  const m = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex || '');
  return m ? { r: parseInt(m[1], 16), g: parseInt(m[2], 16), b: parseInt(m[3], 16) } : null;
}

/** Inline style tinting a chip with its colour (subtle fill + solid border). */
function _snippetChipStyle(color) {
  const rgb = _hexToRgb(color);
  if (!rgb) return '';
  return `background: rgba(${rgb.r},${rgb.g},${rgb.b},0.16); border-color: ${color};`;
}

function renderNoteSnippets(escapedPath) {
  if (_noteSnippets.length === 0) return '';
  const chips = _noteSnippets.map(s => {
    const escText = escapeHtml(s.text).replace(/'/g, '&#39;');
    return `<span class="note-snippet-chip" draggable="true" data-id="${s.id}" data-text="${escText}"
        style="${_snippetChipStyle(s.color)}"
        onclick="insertNoteSnippet(this)"
        onmouseenter="snippetColorHover(this)" onmouseleave="snippetColorMaybeHide()"
        ondragstart="onSnippetDragStart(event)" ondragend="onSnippetDragEnd(event)">
      ${s.color ? `<span class="note-snippet-dot" style="background:${s.color}"></span>` : ''}
      <span class="note-snippet-label">${escapeHtml(s.text)}</span>
      <button class="note-snippet-del" onclick="event.stopPropagation(); deleteNoteSnippet(${s.id})" title="Forget this snippet">${_panelGlyph('✕', 'close')}</button>
    </span>`;
  }).join('');
  return `<div class="note-snippets" ondragover="onSnippetDragOver(event)" ondrop="onSnippetDrop(event)">${chips}</div>`;
}

/* ── Colour grid on hover (singleton popover, beatbar-style swatches) ────── */

let _snippetColorTimer = null;

function snippetColorHover(chip) {
  if (_dragSnippetId != null) return;        // don't pop while dragging
  clearTimeout(_snippetColorTimer);
  _snippetColorTimer = setTimeout(() => showSnippetColorGrid(chip), 500);
}

function snippetColorMaybeHide() {
  clearTimeout(_snippetColorTimer);
  setTimeout(() => {
    const pop = document.getElementById('snippetColorPopover');
    if (pop && !pop.matches(':hover') && !document.querySelector('.note-snippet-chip:hover')) {
      hideSnippetColorGrid();
    }
  }, 130);
}

function ensureSnippetPopover() {
  let pop = document.getElementById('snippetColorPopover');
  if (!pop) {
    pop = document.createElement('div');
    pop.id = 'snippetColorPopover';
    pop.className = 'snippet-color-popover';
    pop.addEventListener('mouseleave', hideSnippetColorGrid);
    document.body.appendChild(pop);
  }
  return pop;
}

function showSnippetColorGrid(chip) {
  if (!chip || !chip.isConnected) return;
  const id = Number(chip.dataset.id);
  const pop = ensureSnippetPopover();
  pop.innerHTML =
    `<button class="snippet-swatch snippet-swatch-clear" onclick="setSnippetColor(${id}, '')" title="No colour">✕</button>` +
    SNIPPET_COLORS.map(c =>
      `<button class="snippet-swatch" style="background:${c}" onclick="setSnippetColor(${id}, '${c}')" title="${c}"></button>`).join('');
  pop.classList.add('visible');

  // Position above the chip, clamped to the viewport (flip below if needed)
  const r = chip.getBoundingClientRect();
  const pw = pop.offsetWidth, ph = pop.offsetHeight;
  let left = Math.max(8, Math.min(window.innerWidth - pw - 8, r.left + r.width / 2 - pw / 2));
  let top = r.top - ph - 6;
  if (top < 8) top = r.bottom + 6;
  pop.style.left = `${left}px`;
  pop.style.top = `${top}px`;
}

function hideSnippetColorGrid() {
  document.getElementById('snippetColorPopover')?.classList.remove('visible');
}

async function setSnippetColor(id, color) {
  hideSnippetColorGrid();
  try {
    const resp = await fetch(`/api/note-snippets/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ color }),
    });
    if (!resp.ok) throw new Error(`Server returned ${resp.status}`);
    _noteSnippets = await resp.json();
    refreshAllSnippetRows();
  } catch (err) {
    showToast('⚠ Colour update failed: ' + err.message);
  }
}

/* ── Drag to reorder (group tags over time) ─────────────────────────────── */

let _dragSnippetId = null;

function onSnippetDragStart(e) {
  const chip = e.target.closest('.note-snippet-chip');
  if (!chip) return;
  _dragSnippetId = chip.dataset.id;
  chip.classList.add('snippet-dragging');
  hideSnippetColorGrid();
  e.dataTransfer.effectAllowed = 'move';
  try { e.dataTransfer.setData('text/plain', _dragSnippetId); } catch {}
}

/** Find the chip the dragged one should be inserted BEFORE (null = append). */
function _snippetDropTarget(container, x, y) {
  const chips = [...container.querySelectorAll('.note-snippet-chip:not(.snippet-dragging)')];
  let best = null, bestDist = Infinity;
  for (const c of chips) {
    const r = c.getBoundingClientRect();
    if (y < r.top - 6 || y > r.bottom + 6) continue; // only chips on the pointer's row
    const cx = r.left + r.width / 2;
    if (x <= cx && cx - x < bestDist) { bestDist = cx - x; best = c; }
  }
  return best;
}

function onSnippetDragOver(e) {
  if (_dragSnippetId == null) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'move';
  const container = e.currentTarget;
  const dragging = container.querySelector('.note-snippet-chip.snippet-dragging');
  if (!dragging) return; // dragged from another section — ignore
  const before = _snippetDropTarget(container, e.clientX, e.clientY);
  if (before == null) container.appendChild(dragging);
  else if (before !== dragging.nextSibling) container.insertBefore(dragging, before);
}

function onSnippetDrop(e) { e.preventDefault(); }

async function onSnippetDragEnd(e) {
  const chip = e.target.closest('.note-snippet-chip');
  chip?.classList.remove('snippet-dragging');
  if (_dragSnippetId == null) return;
  _dragSnippetId = null;

  const container = chip?.closest('.note-snippets');
  if (!container) return;
  const ids = [...container.querySelectorAll('.note-snippet-chip')].map(c => Number(c.dataset.id));

  try {
    const resp = await fetch('/api/note-snippets/reorder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids }),
    });
    if (resp.ok) { _noteSnippets = await resp.json(); refreshAllSnippetRows(); }
  } catch { /* DOM already reflects the new order; next load reconciles */ }
}

/**
 * 🕐 button → insert the player's current position (e.g. "1:23") into the
 * note box at the cursor. Pairs with the note range/seek links: type
 * "0:11-1:23" and it becomes a clickable A-B loop.
 */
function insertCurrentTimestamp(btnEl) {
  // The player's Info panel (.notes-section) or the preview pane's Notes
  // (dock-edit.js, .dock-field-notes): the note box and the file it is for.
  const section = btnEl?.closest('.notes-section, .dock-field-notes');
  const input = section?.querySelector('.note-input-field, .dock-note-input');
  if (!input) return;
  const item = section.dataset.notesFor
    ? Library.rowByPath(section.dataset.notesFor)
    : (typeof getMediaById === 'function' ? getMediaById(Number(section.dataset.id)) : null);
  const el = notePlayingSource(item);
  if (!el || !isFinite(el.currentTime)) {
    showToast('Play this file first, then the clock button puts in its current time');
    return;
  }
  insertNoteTime(input, formatDuration(el.currentTime) || '0:00');
}

/** Put a time into a note box at the caret, spaced from the words around it. */
function insertNoteTime(input, ts) {
  const start = input.selectionStart ?? input.value.length;
  const end = input.selectionEnd ?? input.value.length;
  const before = input.value.slice(0, start);
  const after = input.value.slice(end);
  // Pad with a space when butting up against existing text, and after the
  // time when nothing follows it, so the words typed next stand apart.
  const lead = before && !/\s$/.test(before) ? ' ' : '';
  const trail = !/^\s/.test(after) ? ' ' : '';
  const insert = `${lead}${ts}${trail}`;
  input.value = before + insert + after;
  const caret = start + insert.length;
  input.focus();
  input.setSelectionRange(caret, caret);
}

/**
 * Chip click → insert the snippet into the note BOX (not straight into a
 * saved note). If text is already there, chain with ", " — so several tags
 * can be stacked into one note comment, then saved with a single Add Note.
 */
function insertNoteSnippet(chipEl) {
  const section = chipEl.closest('.notes-section');
  const input = section?.querySelector('.note-input-field');
  if (!input) return;

  const tag = chipEl.dataset.text || '';
  const existing = input.value.trim();
  input.value = existing ? `${existing.replace(/,\s*$/, '')}, ${tag}` : tag;
  input.focus();
}

/** Save the currently-typed note text as a reusable snippet. */
async function saveNoteSnippet(btnEl) {
  const section = btnEl?.closest('.notes-section');
  const input = section?.querySelector('.note-input-field');
  const text = input?.value.trim();
  if (!text) {
    showToast('Type a note first, then ☆ saves it as a quick note');
    return;
  }
  try {
    const resp = await fetch('/api/note-snippets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    });
    if (!resp.ok) throw new Error(`Server returned ${resp.status}`);
    _noteSnippets = await resp.json();
    refreshAllSnippetRows();
    showToast('☆ Saved as quick note');
  } catch (err) {
    showToast('⚠ Save failed: ' + err.message);
  }
}

async function deleteNoteSnippet(id) {
  try {
    const resp = await fetch(`/api/note-snippets/${id}`, { method: 'DELETE' });
    if (!resp.ok) throw new Error(`Server returned ${resp.status}`);
    _noteSnippets = await resp.json();
    refreshAllSnippetRows();
  } catch (err) {
    showToast('⚠ Delete failed: ' + err.message);
  }
}

/** Redraw the snippet chip rows in every visible notes section. */
function refreshAllSnippetRows() {
  document.querySelectorAll('.notes-section').forEach(section => {
    const filepath = section.dataset.notesFor;
    if (!filepath) return;
    const escapedPath = escapeHtml(filepath).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const existing = section.querySelector('.note-snippets');
    const html = renderNoteSnippets(escapedPath);
    if (existing) {
      if (html) existing.outerHTML = html;
      else existing.remove();
    } else if (html) {
      section.querySelector('.notes-add')?.insertAdjacentHTML('beforebegin', html);
    }
  });
}

/* ── Clickable timestamps (YouTube-style) ───────────────────────────────────
   "2:35" / "1:02:33" inside a note becomes a link that seeks the player.
   If the file isn't playing yet, it opens it and seeks once loaded. */

// A single timestamp fragment: [h:]m:ss[.d|.dd] ("1:56", "0:41.25"). The
// hundredths are for exact A-B loops; the clock button inserts whole seconds.
const _TS = '(?:\\d{1,2}:)?\\d{1,2}:\\d{2}(?:\\.\\d{1,2})?';
// Range ("0:11-1:23" / "0:11 - 1:23") tried FIRST so it wins over singles.
// Dash class covers hyphen + en/em dash (common when text is pasted).
const _TS_LINK_RE = new RegExp(`\\b(${_TS})\\s*[-–—]\\s*(${_TS})\\b|\\b${_TS}\\b`, 'g');

/** "1:56.4" -> 116.4, "1:02:03" -> 3723; null for anything else. */
function _parseTs(ts) {
  const m = /^(?:(\d{1,2}):)?(\d{1,2}):(\d{2}(?:\.\d{1,2})?)$/.exec(String(ts).trim());
  if (!m) return null;
  const secs = (Number(m[1] || 0) * 3600) + (Number(m[2]) * 60) + Number(m[3]);
  return Math.round(secs * 100) / 100;
}

/**
 * Linkify timestamps in note text:
 *   "2:35"        → seek link
 *   "0:11-1:23"   → A-B loop link (also "0:11 - 1:23")
 */
function linkifyTimestamps(escapedText, escapedPath) {
  return escapedText.replace(_TS_LINK_RE, (m, aTs, bTs) => {
    if (aTs) {
      // Range → loop between the two points
      return `<a class="note-ts note-ts-range" href="#" onclick="loopNoteRange('${escapedPath}', '${aTs}', '${bTs}'); return false;" title="Loop ${aTs}–${bTs}">${_panelGlyph('🔁 ', 'repeat')}${aTs}–${bTs}</a>`;
    }
    return `<a class="note-ts" href="#" onclick="seekToNoteTimestamp('${escapedPath}', '${m}'); return false;" title="Jump to ${m}">${m}</a>`;
  });
}

/**
 * Click a note range → set the player's A-B loop to that span (opening the
 * file first if it isn't the one playing).
 */
function loopNoteRange(filepath, aTs, bTs) {
  const a = _parseTs(aTs), b = _parseTs(bTs);
  if (a == null || b == null) return;
  const item = Library.rowByPath(filepath);
  if (!item || typeof setAbLoop !== 'function') return;

  // Same "is it playing" answer as a single time (player, mini player, Stage).
  const el = notePlayingSource(item);
  // Stage has no A-B loop: it plays from the start of the range.
  if (el && el.tagName === 'STAGE') { playMediaAt(item, a); return; }
  if (el) {
    if (_noteElementLoading(el)) {
      _notePendStart(el, Math.min(a, b), false);
      _noteLoopWhenLoaded(el, a, b);
    } else {
      setAbLoop(a, b);
    }
    return;
  }

  // Not playing yet: open it at the loop's start (in place of the resume
  // point), then set the loop once metadata arrives
  if (typeof closeModal === 'function') closeModal();
  playMedia({ id: item.id, filepath: item.filepath, filename: item.filename, media_type: item.media_type }, { startAt: Math.min(a, b) });
  const opened = (typeof currentMediaState !== 'undefined' && currentMediaState) ? currentMediaState.element : null;
  if (opened && (opened.tagName === 'VIDEO' || opened.tagName === 'AUDIO')) _noteLoopWhenLoaded(opened, a, b);
}

/* ── A click while the file is still loading ─────────────────────────────────
   Until viewtracker.js has run its start step for the element's load, a time
   set on the element is lost: the resume step or a source arriving later puts
   it somewhere else. So the time waits on the element (data-start-at, which
   viewtracker.js applies in place of the resume point) and the newest click
   replaces it. "Started" is viewtracker's own mark (data-start-done), not
   readyState, so a click between the metadata arriving and that step running
   waits too. */

function _noteElementLoading(el) {
  return !!(el && el.dataset && el.dataset.startDone !== '1');
}

/** The element starts at `secs` once loaded (paused when asked); replaces any
 *  earlier waiting time or range. */
function _notePendStart(el, secs, paused) {
  el.dataset.startAt = String(secs);
  if (paused) el.dataset.startPaused = '1';
  else delete el.dataset.startPaused;
  el._noteLoop = null;
}

/** Set the A-B loop on `el` once its metadata is in, unless a later click
 *  replaced it meanwhile. One listener per element; the newest range wins. */
function _noteLoopWhenLoaded(el, a, b) {
  el._noteLoop = { a, b };
  if (el._noteLoopWired) return;
  el._noteLoopWired = true;
  el.addEventListener('loadedmetadata', () => {
    el._noteLoopWired = false;
    const loop = el._noteLoop;
    el._noteLoop = null;
    if (!loop || typeof setAbLoop !== 'function') return;
    if (typeof currentMediaState === 'undefined' || !currentMediaState || currentMediaState.element !== el) return;
    setAbLoop(loop.a, loop.b);
  }, { once: true });
}

/** A note time clicked anywhere (the player's Info panel, the library's Info
 *  panel, the preview pane): play this file from there. */
function seekToNoteTimestamp(filepath, ts) {
  const secs = _parseTs(ts);
  if (secs == null) return;
  playMediaAt(Library.rowByPath(filepath), secs);
}

/**
 * The clock of `item` when it is the file playing now, or null: Stage's
 * (mpv) proxy when Stage shows it, else the page's own element in the player
 * or the mini player (Basic Stage plays there too). Same sources the Flow
 * chart's playhead reads (flow.js playSource).
 */
function notePlayingSource(item) {
  if (!item) return null;
  const id = Number(item.id);
  const stage = typeof StageControl !== 'undefined' ? StageControl : null;
  if (stage && stage.isOpen && stage.isOpen() && !(stage.basicOn && stage.basicOn())
      && typeof stage.currentId === 'function') {
    return stage.currentId() === id && stage.proxy ? stage.proxy : null;
  }
  if (typeof currentMediaState === 'undefined' || !currentMediaState) return null;
  const el = currentMediaState.element;
  if (!el || !el.isConnected || !(el.tagName === 'VIDEO' || el.tagName === 'AUDIO')) return null;
  if (!el.closest('#mediaPlayerContent, #miniPlayerMedia')) return null;
  const cur = currentMediaState.playbackMediaId || (currentMediaState.currentMediaData && currentMediaState.currentMediaData.id);
  return Number(cur) === id ? el : null;
}

/**
 * Play `item` from `secs`: a seek when it is already playing (player, mini
 * player, Stage), else it opens with that start (playMedia's startAt, which
 * the player and Stage both take in place of the resume point).
 * @returns {boolean} false when there is no such file to play
 */
function playMediaAt(item, secs) {
  if (!item || !Number.isFinite(secs)) return false;
  secs = Math.max(0, secs);
  const el = notePlayingSource(item);
  // Past the end: a few seconds before it (viewtracker.js playStartTarget),
  // paused there, so it shows where it landed instead of ending and moving on.
  const dur = el && Number(el.duration) > 0 ? Number(el.duration) : Number(item.duration_seconds);
  const target = playStartTarget(secs, dur);
  const clamped = target < secs;
  if (clamped) showToast(`This file is only ${formatDuration(dur) || '0:00'} long, so it is paused near the end`);
  secs = target;
  if (el) {
    // Still loading: the time waits on the element, the newest click wins.
    if (_noteElementLoading(el)) { _notePendStart(el, secs, clamped); return true; }
    if (el.dataset) { delete el.dataset.startAt; delete el.dataset.startPaused; }
    el._noteLoop = null;
    el.currentTime = secs;
    if (clamped) el.pause?.();
    else el.play?.();
    return true;
  }
  if (typeof closeModal === 'function') closeModal();
  playMedia({ id: item.id, filepath: item.filepath, filename: item.filename, media_type: item.media_type }, { startAt: secs, paused: clamped });
  return true;
}

/**
 * One saved note row. Shared by the initial render and every refresh so the
 * two can't drift apart.
 */
function renderNoteEntry(note, i, escapedPath) {
  return `
    <div class="note-entry" data-index="${i}">
      <div class="note-timestamp">${escapeHtml(note.timestamp)}${note.edited ? ' <span class="note-edited" title="Edited ' + escapeHtml(note.edited) + '">· edited</span>' : ''}</div>
      <div class="note-text">${linkifyTimestamps(escapeHtml(note.text), escapedPath)}</div>
      <button class="note-edit" onclick="startNoteEdit(this)" title="Edit this note">${_panelGlyph('✎', 'edit')}</button>
      <button class="note-delete" onclick="deleteNote('${escapedPath}', ${i})" title="Delete this note">${_panelGlyph('✕', 'close')}</button>
    </div>
  `;
}

function renderNotesList(notes, escapedPath) {
  return notes.length
    ? notes.map((note, i) => renderNoteEntry(note, i, escapedPath)).join('')
    : '<div class="notes-empty">No notes yet</div>';
}

/**
 * Add a note with the given text directly (used by quick-note chips).
 */
function addNoteText(filepath, text) {
  addNoteTextSaved(filepath, text);
}

/** addNoteText, resolving to whether the server saved the note (false also
 *  when there was nothing to add). The dock pane uses it to keep a note it
 *  could not save in its box. */
function addNoteTextSaved(filepath, text) {
  text = (text || '').trim();
  if (!text) return Promise.resolve(false);

  const notes = getNotes(filepath);
  notes.push({
    text,
    timestamp: new Date().toLocaleString('en-US', {
      year: 'numeric', month: 'short', day: 'numeric',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    }),
  });

  const saving = saveNotesToDbSaved(filepath, notes);
  if (!saving) return Promise.resolve(false);
  refreshAllNotesSections(filepath);
  showToast(`Note added: ${text.length > 40 ? text.slice(0, 40) + '…' : text}`);
  return saving;
}

/**
 * Auto-submit any half-typed note before the context that owns it goes away
 * (video changes, sidebar closes, player minimizes/closes). Scans every
 * visible notes section and saves whatever is in its input as a real note —
 * so an in-progress note is never silently lost. Empty inputs are skipped.
 */
function flushPendingNotes() {
  // An open ✎ editor is in-progress text too — commit it before the section
  // it lives in is torn down.
  document.querySelectorAll('.note-entry.note-editing .note-edit-field').forEach(ta => commitNoteEdit(ta));

  document.querySelectorAll('.notes-section').forEach(section => {
    const filepath = section.dataset.notesFor;
    const input = section.querySelector('.note-input-field');
    if (!filepath || !input) return;
    const text = input.value.trim();
    if (!text) return;
    input.value = '';              // clear first so a re-render race can't double-add
    addNoteText(filepath, text);
  });
}

/** Clear button → wipe the note input without saving. */
function clearNoteInput(btnEl) {
  const section = btnEl?.closest('.notes-section');
  const input = section?.querySelector('.note-input-field');
  if (input) {
    input.value = '';
    input.focus();
  }
}

/**
 * Add a new timestamped note entry.
 * @param {string} filepath
 * @param {HTMLElement} btnEl - the clicked button, used to find the nearest textarea
 */
function addNote(filepath, btnEl) {
  // Find the textarea in the same notes-section as the clicked button
  const section = btnEl ? btnEl.closest('.notes-section') : null;
  const input = section ? section.querySelector('.note-input-field') : document.querySelector('.note-input-field');
  if (!input) return;

  const text = input.value.trim();
  if (!text) return;

  input.value = '';               // clear first so a re-render race can't double-add
  addNoteText(filepath, text);
}

/* ── Editing an existing note ───────────────────────────────────────────────
   ✎ swaps the note's text for a textarea in place. Enter saves, Shift+Enter
   adds a line, Escape cancels. The edit field is deliberately NOT a
   .note-input-field so flushPendingNotes can tell "edit in progress" from
   "new note half-typed" — it commits both, but they save differently. */

/** Resolve the notes-section / entry / filepath / index around any element. */
function _noteCtx(el) {
  const entry = el?.closest('.note-entry');
  const section = el?.closest('.notes-section');
  return {
    entry, section,
    filepath: section?.dataset.notesFor || '',
    index: entry ? Number(entry.dataset.index) : -1,
  };
}

function _noteStamp() {
  return new Date().toLocaleString('en-US', {
    year: 'numeric', month: 'short', day: 'numeric',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
}

/** ✎ → open the inline editor on this note (no-op if already open). */
function startNoteEdit(btnEl, presetText = null) {
  const { entry, filepath, index } = _noteCtx(btnEl);
  if (!entry || entry.classList.contains('note-editing')) return;
  const note = getNotes(filepath)[index];
  if (!note) return;

  entry.classList.add('note-editing');
  entry.querySelector('.note-text')?.insertAdjacentHTML('afterend', `
    <div class="note-edit-wrap">
      <textarea class="note-textarea note-edit-field" rows="2"></textarea>
      <div class="note-edit-actions">
        <button class="note-clear-btn" onclick="cancelNoteEdit(this)">Cancel</button>
        <button class="note-add-btn" onclick="commitNoteEdit(this)">Save</button>
      </div>
    </div>`);

  const ta = entry.querySelector('.note-edit-field');
  if (!ta) return;
  // Assign through .value — never through HTML — so note text containing
  // quotes/markup round-trips exactly as typed.
  ta.value = presetText == null ? note.text : presetText;
  ta.rows = Math.min(8, Math.max(2, ta.value.split('\n').length));
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);
}

/** Save the open editor on this note. Empty text is refused (✕ deletes). */
function commitNoteEdit(el) {
  const { entry, filepath, index } = _noteCtx(el);
  const ta = entry?.querySelector('.note-edit-field');
  if (!ta) return;

  const text = ta.value.trim();
  const notes = getNotes(filepath);
  if (index < 0 || index >= notes.length) return;
  if (!text) { showToast('Note is empty. Use ✕ to delete it'); return; }
  if (text === notes[index].text) { cancelNoteEdit(el); return; }

  notes[index] = { ...notes[index], text, edited: _noteStamp() };
  // Close BEFORE the refresh: it restores any editor still open in a section,
  // which would otherwise re-open this one right after saving it.
  cancelNoteEdit(el);
  if (saveNotesToDb(filepath, notes)) {
    refreshAllNotesSections(filepath);
    showToast('Note updated');
  }
}

/** Close the editor, discarding changes. */
function cancelNoteEdit(el) {
  const { entry } = _noteCtx(el);
  if (!entry) return;
  entry.querySelector('.note-edit-wrap')?.remove();
  entry.classList.remove('note-editing');
}

/* ── Enter to submit, Shift+Enter for a new line ─────────────────────────────
   One delegated capture-phase listener covers every notes box anywhere in the
   app (modal, sidebar, info overlay) — including sections rendered later. */

function handleNoteKeydown(e) {
  const target = e.target;
  if (!target?.classList) return;
  const isAdd = target.classList.contains('note-input-field');
  const isEdit = target.classList.contains('note-edit-field');
  if (!isAdd && !isEdit) return;

  if (e.key === 'Escape' && isEdit) {
    e.preventDefault();
    e.stopPropagation();
    cancelNoteEdit(target);
    return;
  }
  // isComposing: mid-IME Enter commits the candidate, it isn't a submit
  if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;

  e.preventDefault();
  e.stopPropagation();
  if (isEdit) { commitNoteEdit(target); return; }

  const { section, filepath } = _noteCtx(target);
  if (!section || !filepath) return;
  const text = target.value.trim();
  if (!text) return;
  target.value = '';               // clear first so a re-render race can't double-add
  addNoteText(filepath, text);
}

document.addEventListener('keydown', handleNoteKeydown, true);

/**
 * Delete a note by index.
 */
function deleteNote(filepath, index) {
  const notes = getNotes(filepath);
  if (index < 0 || index >= notes.length) return;

  notes.splice(index, 1);

  if (saveNotesToDb(filepath, notes)) {
    refreshAllNotesSections(filepath);
    showToast('Note deleted');
  }
}

/**
 * Re-render ALL visible notes sections for the given filepath.
 * Handles both the modal and info overlay having notes simultaneously.
 */
function refreshAllNotesSections(filepath) {
  const escapedPath = escapeHtml(filepath).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const notes = getNotes(filepath);

  // Find all notes sections for this filepath
  const sections = document.querySelectorAll(`.notes-section[data-notes-for="${CSS.escape(filepath)}"]`);

  sections.forEach(section => {
    const notesList = section.querySelector('.notes-list');
    if (!notesList) return;

    // An editor open in THIS section survives the re-render (a save from a
    // second notes pane on the same file must not silently eat it).
    const openEdit = section.querySelector('.note-entry.note-editing');
    const pending = openEdit
      ? { index: Number(openEdit.dataset.index), text: openEdit.querySelector('.note-edit-field')?.value ?? '' }
      : null;

    notesList.innerHTML = renderNotesList(notes, escapedPath);
    // The Modern Info panel's Notes tab shows the count.
    if (typeof detailPanelNotesChanged === 'function') detailPanelNotesChanged(section, notes.length);

    if (pending && pending.index >= 0 && pending.index < notes.length) {
      const btn = notesList.querySelector(`.note-entry[data-index="${pending.index}"] .note-edit`);
      if (btn) startNoteEdit(btn, pending.text);
    }
    // NOTE: the add-note box is deliberately left alone — the caller clears
    // its own box, so a save here never wipes text half-typed in another pane.
  });
}

// ── Stars & Ratings ─────────────────────────────────────────────────────

/**
 * Toggle starred state for a media item.
 */
function toggleStar(filepath) {
  const item = Library.rowByPath(filepath);
  if (!item) return;

  const newValue = item.user_starred ? 0 : 1;
  item.user_starred = newValue;
  postFlags(item, { user_starred: newValue });

  refreshAllStarRatingSections(filepath);
  renderResults(); // re-render to update badges
}

/**
 * Set rating for a media item (0-5, 0 = unrated).
 */
function setRating(filepath, rating) {
  const item = Library.rowByPath(filepath);
  if (!item) return;

  rating = Math.max(0, Math.min(5, parseInt(rating) || 0));
  item.user_rating = rating;
  postFlags(item, { user_rating: rating });

  refreshAllStarRatingSections(filepath);
  renderResults(); // re-render to update badges
}

/**
 * Toggle the flagged-for-deletion state for a media item.
 */
function toggleFlagDelete(filepath) {
  const item = Library.rowByPath(filepath);
  if (!item) return;

  const newValue = item.user_flagged_delete ? 0 : 1;
  item.user_flagged_delete = newValue;
  postFlags(item, { user_flagged_delete: newValue });

  renderResults();
}

/**
 * Render the star + rating control HTML.
 * Used in modal, info overlay, and (compactly) on cards.
 * compact (the preview pane, dock.js): a small heart toggle next to the
 * stars on one line, no words. A refresh keeps the variant it replaces.
 * @param {object} media - The media record
 * @param {{compact?: boolean}} [opts]
 * @returns {string} HTML string
 */
function renderStarRatingSection(media, opts) {
  const compact = !!(opts && opts.compact);
  const starred = media.user_starred ? 1 : 0;
  const rating = media.user_rating || 0;
  const escapedPath = escapeHtml(media.filepath).replace(/\\/g, '\\\\').replace(/'/g, "\\'");

  const starClass = starred ? 'star-btn starred' : 'star-btn';
  // Classic's heart emoji, Modern's line heart (filled while faved, css/icons.css)
  const starIcon = typeof vaultIconSwap === 'function' ? vaultIconSwap(starred ? '❤' : '🤍', 'heart') : (starred ? '❤' : '🤍');

  let ratingHtml = '';
  for (let i = 1; i <= 5; i++) {
    const filled = i <= rating;
    ratingHtml += `<button class="rating-star ${filled ? 'filled' : ''}" onclick="setRating('${escapedPath}', ${i === rating ? 0 : i})" title="${i === rating ? 'Clear rating' : i + '/5'}">${filled ? '★' : '☆'}</button>`;
  }

  if (compact) {
    const favTitle = starred ? 'Unfavorite' : 'Favorite';
    return `
    <div class="star-rating-section star-rating-compact" data-star-rating-for="${escapeHtml(media.filepath)}">
      <button class="${starClass}" onclick="toggleStar('${escapedPath}')" title="${favTitle}" aria-label="${favTitle}" aria-pressed="${starred ? 'true' : 'false'}">${starIcon}</button>
      <div class="rating-stars" role="group" aria-label="Rating">${ratingHtml}</div>
      ${rating > 0 ? `<span class="rating-value">${rating}/5</span>` : ''}
    </div>
  `;
  }

  return `
    <div class="star-rating-section" data-star-rating-for="${escapeHtml(media.filepath)}">
      <button class="${starClass}" onclick="toggleStar('${escapedPath}')" title="${starred ? 'Remove from favorites' : 'Add to favorites'}" aria-pressed="${starred ? 'true' : 'false'}">
        ${starIcon}<span class="star-label">Favorite</span>
      </button>
      <div class="rating-control">
        <span class="rating-label">Rating:</span>
        <div class="rating-stars">${ratingHtml}</div>
        ${rating > 0 ? `<span class="rating-value">${rating}/5</span>` : ''}
      </div>
    </div>
  `;
}

/**
 * Render compact star + rating for card badges.
 * @param {object} media
 * @returns {string} HTML badges
 */
function renderCardStarRating(media) {
  let html = '';
  if (media.user_starred) {
    html += '<span class="meta-badge starred-badge">❤ Favorite</span>';
  }
  if (media.user_rating > 0) {
    const stars = '★'.repeat(media.user_rating) + '☆'.repeat(5 - media.user_rating);
    html += `<span class="meta-badge rating-badge">${stars}</span>`;
  }
  return html;
}

/**
 * Refresh all visible star/rating sections for a filepath.
 */
function refreshAllStarRatingSections(filepath) {
  const media = Library.rowByPath(filepath);
  if (!media) return;

  const sections = document.querySelectorAll(`.star-rating-section[data-star-rating-for="${CSS.escape(filepath)}"]`);
  sections.forEach(section => {
    const temp = document.createElement('div');
    temp.innerHTML = renderStarRatingSection(media, { compact: section.classList.contains('star-rating-compact') });
    const newSection = temp.firstElementChild;
    section.replaceWith(newSection);
  });
}
