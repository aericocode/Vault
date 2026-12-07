/* =========================================================================
   GAMES — host / tab controller.

   Owns #gamesContainer and mounts 0 or 1 game at a time behind a uniform
   interface: mount(container, {mediaId, savedState, onProgress}) → pause() →
   resume() → getState() → destroy(). Games never touch the server; they emit
   onProgress() at checkpoints and the host debounce-persists to /api/games
   (durable) + localStorage (instant restore).

   Video selection is library-only and in-tab: the home is a searchable video
   picker; an in-game "Change video" opens an overlay picker. Nothing leaves
   the Games tab.
   ========================================================================= */

/* ── Game registry (each game file calls gamesRegister on load) ─────────── */

const GAMES = {};
function gamesRegister(key, def) { GAMES[key] = { key, ...def }; }
window.gamesRegister = gamesRegister;

/* ── Host state ─────────────────────────────────────────────────────────── */

const GAMES_MAX_SAVES = 24;                 // per game (mirrors server cap)
const GAMES_LS_KEY = 'game_saves_v2';       // localStorage mirror of the grouped saves

const gamesState = {
  activeKey: null,       // 'reelorder' | 'framefit' | null
  activeSaveId: null,    // save_id of the running game (new game → fresh id; resume → existing id)
  instance: null,        // mounted game object
  mounted: false,        // is a game (vs the home) in #gamesContainer
  saveTimer: null,       // debounce handle
  saves: {},             // { key: [ {save_id, media_id, state, updated_at}, ... ] } newest-first
  savesLoaded: false,
};

function gamesContainer() { return document.getElementById('gamesContainer'); }

/** Client-side save id — matches the server's shape (repo.genSaveId). */
function gamesNewSaveId() {
  return 's_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 9);
}

/* ── Loading veil (dim + spinner while a picker/library opens) ──────────── */

let _gamesLoadingEl = null;

function gamesShowLoading(host, text) {
  gamesRemoveLoading();
  if (!host) return;
  if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
  const el = document.createElement('div');
  el.className = 'game-loading-overlay games-loading';
  el.innerHTML = `<div class="game-spinner"></div><div>${escapeHtml(text || 'Loading…')}</div>`;
  host.appendChild(el);
  _gamesLoadingEl = el;
}

function gamesRemoveLoading() {
  if (_gamesLoadingEl) { _gamesLoadingEl.remove(); _gamesLoadingEl = null; }
}

/** Show the veil over a host, then lift it once its visible thumbnails settle. */
function gamesLoadingUntilReady(host, text) {
  gamesShowLoading(host, text);
  const start = performance.now();
  const MIN = 300, CAP = 1200;             // keep a perceptible flash; never hang
  let done = false;
  const finish = () => {
    if (done) return; done = true;
    setTimeout(gamesRemoveLoading, Math.max(0, MIN - (performance.now() - start)));
  };
  // Only wait on thumbnails near the viewport — off-screen lazy images never
  // fire their load event, so counting them would hang until the cap.
  const vh = window.innerHeight;
  const imgs = [...host.querySelectorAll('img')].filter(i => {
    if (i.complete) return false;
    const r = i.getBoundingClientRect();
    return r.top < vh + 120 && r.bottom > -120;
  });
  if (!imgs.length) { finish(); return; }
  let pending = imgs.length;
  const tick = () => { if (--pending <= 0) finish(); };
  imgs.forEach(i => { i.addEventListener('load', tick, { once: true }); i.addEventListener('error', tick, { once: true }); });
  setTimeout(finish, CAP);                  // safety cap
}

/* ── Saves (server + localStorage mirror) ───────────────────────────────── */

function gamesReadLocalSaves() {
  try { return JSON.parse(localStorage.getItem(GAMES_LS_KEY) || '{}') || {}; } catch { return {}; }
}
function gamesWriteLocalSaves() {
  try { localStorage.setItem(GAMES_LS_KEY, JSON.stringify(gamesState.saves)); } catch {}
}

/** All saves for a game, newest first. */
function gamesSavesFor(key) { return gamesState.saves[key] || []; }

/** Load saves: instant paint from localStorage, then reconcile with the server. */
async function gamesLoadSaves() {
  gamesState.saves = gamesReadLocalSaves();
  try {
    gamesState.saves = await fetch('/api/games/saves').then(r => r.json()) || {};
    gamesWriteLocalSaves();
  } catch { /* keep the localStorage copy */ }
  gamesState.savesLoaded = true;
  return gamesState.saves;
}

/** Insert-or-update one save in the in-memory + localStorage mirror (newest-first). */
function gamesUpsertLocal(key, saveObj) {
  const list = gamesState.saves[key] || (gamesState.saves[key] = []);
  const i = list.findIndex(s => s.save_id === saveObj.save_id);
  if (i >= 0) list[i] = { ...list[i], ...saveObj };
  else list.unshift(saveObj);
  list.sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
  gamesWriteLocalSaves();
}

function gamesRemoveLocal(key, saveId) {
  const list = gamesState.saves[key];
  if (!list) return;
  gamesState.saves[key] = list.filter(s => s.save_id !== saveId);
  gamesWriteLocalSaves();
}

async function gamesPersist(key, saveId, mediaId, state) {
  if (!key || !saveId || !mediaId || !state) return;
  // Instant mirror (optimistic)
  gamesUpsertLocal(key, { save_id: saveId, media_id: mediaId, state, updated_at: new Date().toISOString() });
  // Durable
  try {
    const r = await fetch(`/api/games/saves/${key}/${saveId}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ media_id: mediaId, state }),
    });
    if (r.ok) {
      const { save } = await r.json();
      if (save) gamesUpsertLocal(key, save);
    } else if (r.status === 409) {
      // Over the per-game cap — undo the optimistic mirror entry
      gamesRemoveLocal(key, saveId);
    }
  } catch { /* localStorage covers the gap; next boot reconciles */ }
}

async function gamesDeleteSave(key, saveId) {
  gamesRemoveLocal(key, saveId);
  if (gamesState.activeSaveId === saveId) gamesState.activeSaveId = null; // don't re-save it
  try { await fetch(`/api/games/saves/${key}/${saveId}`, { method: 'DELETE' }); } catch {}
  renderGamesHome();
}

/** Snapshot the active game's state and persist it (immediate). */
function gamesPersistActive() {
  const { activeKey, activeSaveId, instance } = gamesState;
  if (!activeKey || !activeSaveId || !instance) return;
  const state = instance.getState?.();
  if (!state || !state.media_id) return;
  gamesPersist(activeKey, activeSaveId, state.media_id, state);
}

/** Debounced autosave, driven by a game's onProgress() at checkpoints. */
function gamesScheduleSave() {
  clearTimeout(gamesState.saveTimer);
  gamesState.saveTimer = setTimeout(gamesPersistActive, 800);
}

/* ── Tab entry / lifecycle ──────────────────────────────────────────────── */

function renderGames() {
  // Returning to an in-progress game: resume (DOM persists, like the editor mix)
  if (gamesState.mounted && gamesState.instance) {
    gamesState.instance.resume?.();
    return;
  }
  renderGamesHome();
}

/** Called from tabs.js when leaving the Games tab — freeze + save, keep DOM. */
function gamesPauseIfActive() {
  if (gamesState.mounted && gamesState.instance) {
    gamesState.instance.pause?.();
    gamesPersistActive();
  }
}

async function teardownActive() {
  const { instance } = gamesState;
  if (instance) {
    gamesPersistActive();            // capture before destroying
    try { instance.destroy?.(); } catch {}
  }
  clearTimeout(gamesState.saveTimer);
  gamesState.activeKey = null;
  gamesState.activeSaveId = null;
  gamesState.instance = null;
  gamesState.mounted = false;
}

/**
 * Launch a game on a media id. savedState + saveId (optional) restore an
 * in-progress save; otherwise a fresh save id is minted and the game shows its
 * own pre-game setup. New games are blocked once a game hits its save cap.
 */
async function gamesLaunch(key, mediaId, { savedState = null, saveId = null } = {}) {
  const def = GAMES[key];
  if (!def) { showToast('Unknown game'); return; }
  // A saved game can point at a file nothing on screen has loaded yet.
  let media;
  try { [media] = await Library.fetchRows([mediaId], { strict: true }); }
  catch (err) { showErrorToast(err, 'opening the file'); return; }
  if (!media) { showToast('That file is no longer in the library.', { type: 'error' }); return; }
  if (!def.acceptTypes.includes(media.media_type)) {
    showToast(`${def.label} works with ${gamesTypeList(def.acceptTypes)} only.`, { type: 'error' });
    return;
  }
  // A brand-new game (no saveId) needs room under the per-game cap
  if (!saveId && gamesSavesFor(key).length >= GAMES_MAX_SAVES) {
    showToast(`You can keep ${GAMES_MAX_SAVES} saved ${def.label} games. Delete one to start another.`, { type: 'error' });
    return;
  }

  if (gamesState.instance) await teardownActive();
  gamesState.activeSaveId = saveId || gamesNewSaveId();

  const container = gamesContainer();
  container.classList.add('games-playing');   // full-bleed layout while in a game
  container.innerHTML = `
    <div class="games-view">
      <div class="games-topbar">
        <button class="games-btn" id="gamesBackBtn" title="Back to games">${vaultEmojiLabel('⬅ Library')}</button>
        <span class="games-topbar-title">${vaultEmojiLabel(`${def.icon} ${escapeHtml(def.label)}`)}
          <span class="games-topbar-media" title="${escapeHtml(media.filename)}">· ${escapeHtml(media.filename)}</span></span>
        <button class="games-btn" id="gamesChangeBtn" title="Pick a different video (stays in the Games tab)">${vaultEmojiLabel('🔀 Change video')}</button>
      </div>
      <div class="game-root" id="gameRoot"></div>
    </div>`;

  document.getElementById('gamesBackBtn').addEventListener('click', async () => {
    await teardownActive();
    renderGamesHome();
  });
  document.getElementById('gamesChangeBtn').addEventListener('click', () => openGamePickerOverlay(key));

  const inst = def.factory();
  gamesState.activeKey = key;
  gamesState.instance = inst;
  gamesState.mounted = true;

  try {
    await inst.mount(document.getElementById('gameRoot'), {
      mediaId, media, savedState,
      onProgress: () => gamesScheduleSave(),
    });
  } catch (e) {
    console.error('[Games] mount failed:', e);
    showErrorToast(e, 'starting the game');
    await teardownActive();
    renderGamesHome();
  }
}

/** ['video', 'gif', 'image'] -> "videos, GIFs and pictures" */
function gamesTypeList(types) {
  const words = { video: 'videos', gif: 'GIFs', image: 'pictures', audio: 'audio files' };
  const list = types.map(t => words[t] || t);
  return list.length > 1 ? `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}` : (list[0] || '');
}

/* ── Home (per-game rows of save cards) ─────────────────────────────────── */

async function renderGamesHome() {
  const container = gamesContainer();
  if (!container) return;
  container.classList.remove('games-playing');
  if (!gamesState.savesLoaded) await gamesLoadSaves();
  // The save cards name their files: make sure those rows are here.
  const saveIds = Object.values(GAMES).flatMap(def => gamesSavesFor(def.key).map(s => s.media_id));
  if (saveIds.length) await Library.fetchRows(saveIds);

  const rows = Object.values(GAMES).map(renderGameRow).join('');
  container.innerHTML = `
    <div class="games-view games-home">
      <h2 class="games-home-title">${vaultEmojiLabel('🎮 Games')}</h2>
      <div class="games-rows">${rows || '<div class="games-hint">No games installed.</div>'}</div>
    </div>`;
}

/** One game = one row: header + New-game button, then a grid of its save cards. */
function renderGameRow(def) {
  const saves = gamesSavesFor(def.key);
  const atMax = saves.length >= GAMES_MAX_SAVES;
  const cards = saves.map(s => renderSaveCard(def, s)).join('');
  return `
    <div class="games-row" data-game="${def.key}">
      <div class="games-row-head">
        <span class="games-card-icon">${vaultEmojiLabel(def.icon)}</span>
        <div class="games-row-meta">
          <div class="games-card-title">${escapeHtml(def.label)}
            ${saves.length ? `<span class="games-row-count">${saves.length}${atMax ? `/${GAMES_MAX_SAVES}` : ''}</span>` : ''}</div>
          <div class="games-card-desc">${escapeHtml(def.desc || '')}</div>
        </div>
        <button class="games-btn games-btn-primary games-new-btn"
          onclick="renderGamePicker('${def.key}')"
          ${atMax ? 'disabled title="Delete a saved game to start a new one"' : ''}>${vaultEmojiLabel('＋ New game')}</button>
      </div>
      <div class="games-saves-grid">
        ${cards || `<div class="games-hint games-saves-empty">No saved games yet. Start one with “${vaultEmojiLabel('＋ New game', { icon: false })}”.</div>`}
      </div>
    </div>`;
}

/** A single saved game — laid out like a library media card: preview on top,
 *  details underneath (% badge + progress sliver on the thumb, time + actions
 *  below). */
function renderSaveCard(def, save) {
  const media = getMediaById(save.media_id);
  const name = media ? media.filename : `#${save.media_id} · file missing`;
  const st = save.state || {};
  const solved = st.phase === 'solved';
  const pct = Math.max(0, Math.min(100, Math.round((typeof st.progress === 'number' ? st.progress : 0) * 100)));
  const barPct = solved ? 100 : pct;
  const time = st.elapsedMs ? formatDuration(Math.round(st.elapsedMs / 1000)) : '0:00';
  const img = media && !(typeof thumbsOff === 'function' && thumbsOff())
    ? `<img class="games-save-img" loading="lazy" src="/thumb/${media.id}" alt=""
         onerror="this.parentElement.classList.add('games-save-thumb--missing'); this.remove();">`
    : '';
  return `
    <div class="games-save-card" data-save="${save.save_id}">
      <div class="games-save-thumb ${img ? '' : 'games-save-thumb--missing'}">
        ${img}
        <span class="games-save-badge ${solved ? 'solved' : ''}">${solved ? vaultEmojiLabel('✓ Solved') : pct + '%'}</span>
        <div class="games-save-progress" style="width:${barPct}%"></div>
      </div>
      <div class="games-save-info">
        <div class="games-save-name" title="${escapeHtml(name)}">${escapeHtml(name)}</div>
        <div class="games-save-stats">
          <span class="games-save-time" title="Time spent in this saved game">${vaultEmojiLabel(`⏱ ${time}`)}</span>
        </div>
        <div class="games-save-actions">
          <button class="games-btn games-btn-primary" onclick="gamesResumeSave('${def.key}','${save.save_id}')">${vaultEmojiLabel('▶ Resume')}</button>
          <button class="games-btn games-save-del" onclick="gamesDeleteSave('${def.key}','${save.save_id}')" title="Delete this saved game" aria-label="Delete this saved game">${vaultIconSwap('🗑', 'trash')}</button>
        </div>
      </div>
    </div>`;
}

async function gamesResumeSave(key, saveId) {
  const save = gamesSavesFor(key).find(s => s.save_id === saveId);
  if (!save) { showToast('Saved game not found'); return; }
  await gamesLaunch(key, save.media_id, { savedState: save.state, saveId });
}

/* ── Video picker (home grid + in-game overlay share this) ──────────────── */

function _gamesPickerState(key) { return { key, q: '', metadataOnly: false, fuzzy: false, semantic: false }; }
let _pickerState = _gamesPickerState(null);

/** The picker's list, asked of the server (first 200 matches; typing narrows). */
async function gamesPickableMedia(key) {
  const def = GAMES[key];
  const res = await pickerQuery(_pickerState.q, def.acceptTypes, _pickerState);
  if (typeof pickerSetModeIndicator === 'function') pickerSetModeIndicator('gamesPick', res.mode, false);
  return res.items;
}

let _gamesPickSeq = 0;

/** Fill a picker body with the current matches. Resolves once painted. */
async function gamesFillPickerBody(bodyId, onClickFn) {
  const seq = ++_gamesPickSeq;
  let items = [];
  try { items = await gamesPickableMedia(_pickerState.key); } catch (err) {
    if (seq !== _gamesPickSeq) return;
    const b = document.getElementById(bodyId);
    if (b) b.innerHTML = `<div class="games-hint games-picker-empty">${escapeHtml(friendlyError(err, 'searching the library'))}</div>`;
    return;
  }
  if (seq !== _gamesPickSeq) return;
  const b = document.getElementById(bodyId);
  if (b) b.innerHTML = gamesPickerGridHtml(items, onClickFn);
}

/** Wire a picker's search input + option toggles to re-render its body. */
function gamesWirePickerSearch(searchId, bodyId, onClickFn) {
  const search = document.getElementById(searchId);
  const rerender = () => gamesFillPickerBody(bodyId, onClickFn);
  let t = null;
  search?.addEventListener('input', () => {
    clearTimeout(t);
    t = setTimeout(() => { _pickerState.q = search.value; rerender(); }, 200);
  });
  if (typeof bindPickerSearchOptions === 'function') bindPickerSearchOptions('gamesPick', _pickerState, rerender);
}

function gamesPickerGridHtml(items, onClickFn) {
  if (!items.length) {
    return `<div class="games-hint games-picker-empty">${_pickerState.q ? 'No videos match.' : 'No compatible videos in the library.'}</div>`;
  }
  return `<div class="games-picker-grid">${items.map(m => {
    const dur = m.duration_seconds ? formatDuration(m.duration_seconds) : '';
    return `
      <div class="games-pick-tile" data-id="${m.id}" onclick="${onClickFn}(${m.id})" title="${escapeHtml(m.filename)}">
        <div class="tile-thumb ${(typeof thumbsOff === 'function' && thumbsOff()) ? 'thumb-fallback' : ''}">
          ${(typeof thumbsOff === 'function' && thumbsOff()) ? '' : `<img class="tile-img" loading="lazy" src="/thumb/${m.id}" alt=""
            onerror="this.parentElement.classList.add('thumb-fallback'); this.remove();">`}
          <span class="tile-type-icon">${vaultTypeIcon(m.media_type || 'video')}</span>
          ${dur ? `<span class="tile-duration">${dur}</span>` : ''}
        </div>
        <div class="tile-name">${escapeHtml(m.filename)}</div>
      </div>`;
  }).join('')}</div>`;
}

function renderGamePicker(key) {
  const def = GAMES[key];
  _pickerState = _gamesPickerState(key);
  const container = gamesContainer();
  container.classList.remove('games-playing');
  container.innerHTML = `
    <div class="games-view games-home">
      <div class="games-picker-head">
        <button class="games-btn" onclick="renderGamesHome()">${vaultEmojiLabel('⬅ Games')}</button>
        <h2 class="games-home-title">${vaultEmojiLabel(`${def.icon} ${escapeHtml(def.label)}: pick a video`)}</h2>
        <input type="text" class="games-search" id="gamesPickerSearch" placeholder="Search files, tags, notes" autocomplete="off">
        ${typeof pickerSearchOptionsHtml === 'function' ? pickerSearchOptionsHtml('gamesPick', _pickerState) : ''}
      </div>
      <div id="gamesPickerBody"></div>
    </div>`;
  const pickerBody = document.getElementById('gamesPickerBody');
  gamesShowLoading(pickerBody, 'Loading library…');
  gamesFillPickerBody('gamesPickerBody', 'gamesPickAndLaunch')
    .then(() => gamesLoadingUntilReady(pickerBody, 'Loading library…'));
  if (typeof attachHoverScrub === 'function') attachHoverScrub(pickerBody);
  gamesWirePickerSearch('gamesPickerSearch', 'gamesPickerBody', 'gamesPickAndLaunch');
}

function gamesPickAndLaunch(mediaId) {
  gamesLaunch(_pickerState.key, mediaId);
}

/* In-game overlay: change the video without leaving the tab */
function openGamePickerOverlay(key) {
  closeGamePickerOverlay();
  _pickerState = _gamesPickerState(key);
  const ov = document.createElement('div');
  ov.id = 'gamesPickerOverlay';
  ov.className = 'games-picker-overlay';
  ov.innerHTML = `
    <div class="games-picker-panel">
      <div class="games-picker-head">
        <h3>Change video</h3>
        <input type="text" class="games-search" id="gamesOverlaySearch" placeholder="Search files, tags, notes" autocomplete="off">
        ${typeof pickerSearchOptionsHtml === 'function' ? pickerSearchOptionsHtml('gamesPick', _pickerState) : ''}
        <button class="games-btn games-icon-btn" onclick="closeGamePickerOverlay()" title="Close" aria-label="Close">${vaultIconSwap('✕', 'close')}</button>
      </div>
      <div id="gamesOverlayBody"></div>
    </div>`;
  ov.addEventListener('click', (e) => { if (e.target === ov) closeGamePickerOverlay(); });
  document.body.appendChild(ov);
  const overlayBody = document.getElementById('gamesOverlayBody');
  gamesShowLoading(overlayBody, 'Loading library…');
  gamesFillPickerBody('gamesOverlayBody', 'gamesOverlayPick')
    .then(() => gamesLoadingUntilReady(overlayBody, 'Loading library…'));
  if (typeof attachHoverScrub === 'function') attachHoverScrub(overlayBody);
  gamesWirePickerSearch('gamesOverlaySearch', 'gamesOverlayBody', 'gamesOverlayPick');
}

function closeGamePickerOverlay() {
  document.getElementById('gamesPickerOverlay')?.remove();
}

function gamesOverlayPick(mediaId) {
  const key = _pickerState.key;
  closeGamePickerOverlay();
  gamesLaunch(key, mediaId); // fresh game (new save) on the new video
}

/* ── Sidebar "Send to game" entry point ─────────────────────────────────── */

function gamesSendToGame(key, mediaId) {
  // The Games tab is hidden (its button is too): the file stays open.
  if (typeof vaultTabBlocked === 'function' && vaultTabBlocked('games')) return;
  // "Send to game" sits on both detail surfaces, and each is a fixed
  // full-screen layer that would cover the Games tab — dismiss whichever
  // one launched us. The game plays the file itself; nothing needs playback.
  if (typeof closeMediaPlayer === 'function' &&
      document.getElementById('mediaPlayerOverlay')?.classList.contains('active')) {
    closeMediaPlayer();
  }
  if (typeof closeModal === 'function' &&
      document.getElementById('modalOverlay')?.classList.contains('active')) {
    closeModal();
  }
  switchTab('games');
  gamesLaunch(key, mediaId);
}

/* ── Boot: flush active game on unload (server PUT may not finish) ───────── */

document.addEventListener('DOMContentLoaded', () => {
  // Saved games are read once the first screen of pictures is in (opening
  // the Games tab reads them at once if they have not arrived yet).
  const after = typeof Library !== 'undefined' && Library.afterFirstPictures ? Library.afterFirstPictures() : Promise.resolve();
  after.then(() => { if (!gamesState.savesLoaded) gamesLoadSaves(); });
  window.addEventListener('beforeunload', () => {
    const { activeKey, activeSaveId, instance } = gamesState;
    if (!activeKey || !activeSaveId || !instance) return;
    const state = instance.getState?.();
    if (state && state.media_id) {
      gamesUpsertLocal(activeKey, {
        save_id: activeSaveId, media_id: state.media_id, state, updated_at: new Date().toISOString(),
      });
    }
  });
});
