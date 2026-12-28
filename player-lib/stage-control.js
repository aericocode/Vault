/* =========================================================================
   STAGE CONTROL - the Vault window's side of Stage (PLAYLISTS_SPEC 5).

   Stage is the window shared in Discord: the user's own mpv, started and
   driven by the server (lib/stage/engine.js, PLAYLISTS_SPEC "Stage host,
   final"). Everything is run from here: while Stage is open the Stage bar
   along the bottom of the window is its remote (player-lib/stage-bar.js;
   the mini player is hidden under it, its clock Stage's), and every way of
   playing a file (a tile, Next, Up next, Play all, a Wall block) plays it on
   Stage instead (playMedia asks intercept() first, player-core.js).

   The link goes through the server (lib/stage/hub.js): commands out
   (/api/stage/cmd), Stage's reports in over an event stream. Stage moves on
   by itself when a file ends, because this tab is often in the background
   (the streamer is in Discord) where the browser slows its timers or
   freezes the page: every file sent goes with a long list of what comes
   after (Up next first, then the rest of the list, round again with Repeat
   all, player-lib/stage-rules.js upcoming(), UPCOMING_COUNT), the server
   lines the next one up in mpv, and when Stage reports that one of them
   started, the queue here catches up (Up next, the list's anchor) and
   sends a fresh list. A list that cannot be worked out is never sent short
   or empty: Stage keeps the one it has.

   Basic Stage, when mpv is not there (or Settings › Stage says Basic): the
   browser's own picture-in-picture of the mini player's video, in this
   page. No extra program; the mini player keeps playing (its own element,
   volume, Up next, Next and Previous), hidden under the Stage bar, which
   runs it with the Stage pill, Repeat, Hold and the Stage menu. The queue
   moves on with player-core's own logic, each video loaded into the same
   element (player-core.js playMedia reuseEl), so the picture-in-picture
   window never has to move or be asked for again. If the browser closes
   it anyway, Stage stays open and the bar offers to reopen it (pipLeft).
   Videos only: anything else the queue reaches is passed over and said.
   Hold pauses and mutes (it cannot go black). A lock leaves
   picture-in-picture at once.

   The bar's X closes Stage and stops: nothing plays on, in this Vault tab
   or any other (the server's "closed" report says stop). Closing Stage
   any other way (Close Stage in its menu, the window's own close) hands the
   file back to the mini player at the same spot, with sound, and the bar
   goes. Stage vanishing (a crash, sleep) says "Stage was closed", paused.

   Hooks elsewhere: playMedia (intercept), maximizePlayer and closeMiniPlayer
   (on, hideRemote), mini-player.js (miniMediaEl returns the proxy below, the
   volume), app.js (key), up-next.js render (upNextChanged) and its list's
   place (StageBar.anchorRect), the repeat button (repeatChanged).
   ========================================================================= */

const StageControl = (() => {
  const STAGEABLE = new Set(['video', 'image', 'gif', 'audio']);
  // How much Stage is handed to play on its own (lib/stage/hub.js
  // MAX_UPCOMING): the rest of the list and Up next, so it keeps going for
  // hours while this tab is in the background, throttled or frozen.
  const UPCOMING_COUNT = 500;
  const SENT_MAX = 3 * UPCOMING_COUNT;
  const LOADING_NOTE_MS = 700;        // "Getting ... ready" only for a file that takes a moment
  const NOTE_MS = 7000;               // how long "Skipped ..." stays

  let open = false;                   // Stage is open (the remote is on)
  let remoteShown = false;
  let mpv = null;                     // is mpv there (server says): { found, path, version, ... }
  // While mpv is Stage, files are judged by what that mpv can play, not by this browser (knownBad).
  let mpvCodecs = null;               // the decoders the running mpv reported (a Set), or null: not known
  const mpvFailed = new Set();        // ids mpv could not play this Stage (the server remembers them too)
  let settings = { showName: true, nameSeconds: 3, windowName: 'Vault Stage', imageSeconds: 8, cursorSeconds: 1, openSize: 'free', muteVault: true, tips: true };
  let es = null;

  // What is on Stage
  let cur = null;                     // { key, row, item }
  let tracks = null;                  // the file on Stage's tracks: { key, subs, audio, showing } (mpv Stage)
  let toy = null;                     // the toy on Stage's last report: { state, name, beats?, why? } (mpv Stage), or null
  let t = 0, d = 0, paused = false, hold = false, state = null, finished = false, locked = false;
  let seekWaiting = null;   // { key, t }: a proxy seek made before the file's length was known
  let volume = 1, muted = false;
  let statusKey = null;
  let stageLeft = null;               // { left, about }: mpv Stage's seconds to the end (its status), or null
  let closeGen = 0;                  // bumped when Stage closes here: a reply still on its way is dropped
  let loadingSince = 0;
  let note = null;                    // { text, until }
  let noteTimer = null;
  let upGen = 0;
  let upTimer = null;
  const sent = new Map();             // key -> { row, via, index } of every file handed to Stage

  const esc = (s) => (typeof escapeHtml === 'function' ? escapeHtml(String(s == null ? '' : s))
    : String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'));
  const $ = (id) => document.getElementById(id);
  const glyph = (emoji, icon) => (typeof vaultIconSwap === 'function' ? vaultIconSwap(emoji, icon) : esc(emoji));
  const fmt = (s) => (typeof formatDuration === 'function' ? (formatDuration(s) || '0:00') : `${Math.round(s)}s`);
  const nameOf = (row) => (document.body.classList.contains('pm-names') ? 'this file' : ((row && row.filename) || 'this file'));

  let keySeq = 0;
  const newKey = () => `k${Date.now().toString(36)}${(++keySeq).toString(36)}`;

  /* ── The remote's media element: Stage's clock, as the mini player reads it ── */

  class StageMediaProxy extends EventTarget {
    get tagName() { return 'STAGE'; }
    get duration() { return d > 0 ? d : NaN; }
    get currentTime() { return t; }
    set currentTime(v) {
      if (!cur || isPicture(cur.row)) return;
      // Length not known yet (the file is still starting): the seek waits
      // for the first report that has it (onStatus). The newest one wins.
      if (!(d > 0)) { seekWaiting = { key: cur.key, t: Number(v) || 0 }; return; }
      seekWaiting = null;
      t = Math.max(0, Math.min(d, Number(v) || 0));
      barClock.report(t, perfNow(), { running: mpvRunning(), d, jump: true });
      cmd({ type: 'seek', t });
      this.dispatchEvent(new Event('timeupdate'));
    }
    get paused() { return paused || hold || finished; }
    get ended() { return finished; }
    get readyState() { return 4; }
    get playbackRate() { return 1; }
    get videoWidth() { return (cur && cur.row && cur.row.width) || 16; }
    get videoHeight() { return (cur && cur.row && cur.row.height) || 9; }
    get muted() { return muted; }
    get volume() { return volume; }
    play() { togglePlay(true); return Promise.resolve(); }
    pause() { togglePlay(false); }
    removeAttribute() {}
  }
  const proxy = new StageMediaProxy();
  const fire = (name) => proxy.dispatchEvent(new Event(name));

  /* ── The bar's line between reports ──────────────────────────────────
     mpv Stage reports where it is about 4 times a second; the bar's line
     (and the mini player's, which reads the proxy) runs on between them
     from the last report every animation frame (SmoothProgress), so it
     glides instead of stepping. Basic Stage reads its own video's time each
     frame. The time labels keep the report cadence. */
  const SP = typeof SmoothProgress !== 'undefined' ? SmoothProgress : null;
  const perfNow = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const barClock = SP ? SP.reportClock() : { report() {}, timeAt: () => t, reset() {} };
  /** mpv Stage plays a timed file on (its time moves). */
  const mpvRunning = () => !!cur && !isPicture(cur.row) && d > 0 && state === 'playing' && !paused && !hold && !finished;
  const lineLoop = SP ? SP.loop(lineFrame) : null;   // lineFrame: next to paint()

  const isPicture = (row) => !!row && (row.media_type === 'image' || row.media_type === 'gif');

  /* ── Server ───────────────────────────────────────────────────────── */

  async function api(path, body) {
    const r = await fetch(path, body === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) { const e = new Error(data.error || `Server returned ${r.status}`); e.status = r.status; e.code = data.code; throw e; }
    return data;
  }

  /**
   * One command to Stage. Resolves its answer, or null when it did not get
   * there. tries: waits (ms) before each further try after a network or
   * server error (a busy or restarting server); load and upcoming use them,
   * since a lost one leaves Stage without its next files. A refusal (4xx)
   * is never tried again.
   */
  const CMD_RETRY_MS = [500, 1500, 4000];
  async function cmd(body, { tries = [] } = {}) {
    const gen = closeGen;
    for (let k = 0; ; k++) {
      try {
        return await api('/api/stage/cmd', body);
      } catch (err) {
        if (err.status === 423) return null;
        if (err.code === 'STAGE_CLOSED') { if (open && !basic) stageGone({ how: 'gone' }); return null; }
        const again = k < tries.length && !(err.status >= 400 && err.status < 500) && gen === closeGen && open;
        if (!again) {
          console.warn('[Stage] command failed:', body.type, err.message);
          return null;
        }
        await new Promise(r => setTimeout(r, tries[k]));
        if (gen !== closeGen || !open) return null;
      }
    }
  }

  /**
   * What the server says about the running mpv (lib/stage/hub.js mpvJudge):
   * its decoders and the files it failed on. Only an answer that carries
   * them changes what is known.
   */
  function takeMpvJudge(s) {
    if (!s || typeof s !== 'object') return;
    if ('mpvCaps' in s) mpvCodecs = Array.isArray(s.mpvCaps) && s.mpvCaps.length ? new Set(s.mpvCaps) : null;
    if (Array.isArray(s.mpvFailed)) {
      mpvFailed.clear();
      for (const id of s.mpvFailed) if (Number.isInteger(id)) mpvFailed.add(id);
    }
  }

  /**
   * Does mpv Stage pass over this file? null when mpv is not Stage (Basic
   * Stage, or no Stage): then this browser's own judgement stands
   * (player-core.js isKnownBadMedia). With mpv as Stage only what is true
   * for mpv counts: mpv already failed on it, or the file's codec is one
   * that mpv reported no decoder for (playback-decide.js decideMpv). What
   * this browser makes of the file (its decoders, the extension, a play
   * that failed here) does not: mpv plays what browsers refuse. A file not
   * probed, or with mpv's decoders not known, is handed over; mpv's own
   * error skips it if it cannot play it.
   */
  function knownBad(row) {
    if (!open || basic) return null;
    if (!row) return false;
    if (mpvFailed.has(row.id)) return true;
    const decide = typeof window !== 'undefined' && window.VaultPlaybackDecide && window.VaultPlaybackDecide.decideMpv;
    if (typeof decide !== 'function') return false;
    try { return decide(row, mpvCodecs).state === 'no'; } catch { return false; }
  }

  /** Is this file passed over by the Stage that is open (mpv's judgement), else by the player here? */
  function stageBad(row) {
    const m = knownBad(row);
    if (m !== null) return m;
    return typeof isKnownBadMedia === 'function' && isKnownBadMedia(row);
  }

  async function refreshState() {
    try {
      const s = await api('/api/stage/state');
      takeMpvJudge(s);
      mpv = s.mpv || null;
      if (s.settings) settings = { ...settings, ...s.settings };
      locked = s.locked === true;   // the state route only answers unlocked
      if ('toy' in s) takeToy(s.toy);
      return s;
    } catch { return null; }
  }

  function connect() {
    if (es) return;
    es = new EventSource('/api/stage/events?role=control');
    const on = (name, fn) => es.addEventListener(name, (e) => {
      let data = {};
      try { data = JSON.parse(e.data || '{}'); } catch {}
      try { fn(data); } catch (err) { console.warn('[Stage]', name, err); }
    });
    on('sync', onSync);
    on('opened', (o) => { open = true; locked = false; takeMpvJudge(o); });
    on('mpvjudge', takeMpvJudge);
    on('status', onStatus);
    on('started', onStarted);
    on('skipped', onSkipped);
    on('finished', onFinished);
    on('closed', (last) => stageGone({ how: 'closed', last }));
    on('gone', (last) => stageGone({ how: 'gone', last }));
    on('settings', (s) => {
      settings = { ...settings, ...s }; applyMute(); paint(); subsMenuRedraw(); toyMenuRedraw();
      // The player's toy panel follows a toy change saved in another tab.
      if (typeof ToyLink !== 'undefined' && ToyLink && typeof ToyLink.heard === 'function') { try { ToyLink.heard(s); } catch {} }
    });
    // Drawn at once: the pill says Locked, the file's heart and stars (and their picker) go.
    on('locked', () => { locked = true; makeDrop(); subsMenuClose(); toyMenuClose(); paint(); });
    // The toy on Stage (lib/toys/stage-driver.js): how it is, on each change.
    on('toy', (r) => { takeToy(r); paint(); toyMenuRedraw(); });
    on('cmd', onOtherControl);
    // The file on Stage's subtitle and sound tracks (mpv Stage, lib/stage/engine.js reportTracks).
    on('tracks', (r) => { tracks = r && r.key ? r : null; makeDone(makeFor()); paint(); subsMenuRedraw(); });
    es.onerror = () => {
      if (!es || es.readyState !== EventSource.CLOSED) return;
      es = null;
      // Refused (locked) or the server restarted: try again in a moment.
      setTimeout(() => { if (open || remoteShown) connect(); }, 3000);
    };
  }

  function disconnect() {
    if (es) { try { es.close(); } catch {} es = null; }
  }

  /* ── Opening Stage ────────────────────────────────────────────────── */

  let opening = null;                 // the open in progress (a promise)

  /**
   * Open Stage (or bring it to the front). then(): what to play once it is
   * open; without it, the file playing here moves there. A second call while
   * Stage is opening waits for that open, then does its own part (its then).
   */
  async function openStage({ then = null } = {}) {
    if (open) {
      front();
      if (then) { if (basic) markListStart(); then(); }
      return;
    }
    if (opening) {
      await opening;
      if (open && then) then();
      return;
    }
    // Basic Stage needs the click that opened it (picture-in-picture asks for
    // one), so it starts from here, after one quick look at what is set.
    opening = (async () => {
      await refreshState();
      if (wantBasic()) { startBasic({ then }); return; }
      await doOpen({ then });
    })();
    try { await opening; } finally { opening = null; }
  }

  async function doOpen({ then }) {
    // What plays here now, taken before anything is torn down.
    const local = then ? null : localPlayback();
    try {
      // Stage starts as loud as the player here, never at full volume by surprise.
      if (typeof savedVolume !== 'undefined') {
        volume = Math.max(0, Math.min(1, Number(savedVolume) || 0));
        muted = savedMuted === true;
      }
      const r = await api('/api/stage/open', { volume, muted });
      if (r && r.mode === 'basic') { startBasic({ then }); return; }
      // Before the first file and its list are worked out (then), not when the event stream catches up.
      takeMpvJudge(r);
    } catch (err) {
      if (err.code === 'MPV_MISSING') { startBasic({ then }); return; }
      if (err.status !== 423) {
        if (typeof showErrorToast === 'function') showErrorToast(err, 'opening Stage');
        else showToast('Stage could not open.', { type: 'error' });
      }
      return;
    }
    open = true;
    connect();
    if (local) {
      stopLocal(local);
      startOnStage(local.mediaData, { startAt: local.t, paused: local.paused, keepAnchor: true });
    } else if (then) {
      then();
    } else {
      showRemote();
      setNote('Stage is open. Play a file to show it there.');
    }
    tipsOnce();
  }

  /** The file playing here (full player or mini player), with its spot, or null. */
  function localPlayback() {
    const overlayOn = !!$('mediaPlayerOverlay')?.classList.contains('active');
    const miniOn = !!$('miniPlayer')?.classList.contains('active') && !remoteShown;
    if (!overlayOn && !miniOn) return null;
    const type = currentMediaState.type;
    if (!STAGEABLE.has(type)) return null;
    const el = miniOn ? document.querySelector('#miniPlayerMedia video, #miniPlayerMedia audio') : currentMediaState.element;
    const data = currentMediaState.currentMediaData || (typeof playingMedia !== 'undefined' ? playingMedia : null);
    if (!data) return null;
    const id = currentMediaState.playbackMediaId || data.id;
    const timed = el && (el.tagName === 'VIDEO' || el.tagName === 'AUDIO');
    return {
      mediaData: { id, filepath: data.filepath, filename: data.filename, media_type: data.media_type || type },
      t: timed && isFinite(el.currentTime) ? el.currentTime : 0,
      paused: timed ? el.paused : false,
      overlayOn, miniOn,
    };
  }

  /** Stop the player here (it saves its spot as it goes, viewtracker.js). */
  function stopLocal(local) {
    if (local.miniOn) closeMiniPlayer();
    else if (local.overlayOn) closeMediaPlayer();
  }

  /* ── Sending files ────────────────────────────────────────────────── */

  function rowFor(mediaData) {
    const id = Number(mediaData && mediaData.id) || currentMediaState.playbackMediaId;
    const fromLib = (id && typeof Library !== 'undefined' && Library.row(id)) || (id && typeof getMediaById === 'function' && getMediaById(id)) || null;
    return fromLib || (mediaData && mediaData.filepath && Library.rowByPath(mediaData.filepath)) || null;
  }

  function itemFor(row, { key = newKey(), startAt = null, via = 'user', index = -1 } = {}) {
    const resume = typeof vaultSetting !== 'function' || vaultSetting('resumePlayback') !== false;
    const item = {
      // Privacy mode with file names hidden: Stage gets no name to show.
      key, id: row.id, media_type: row.media_type, filename: document.body.classList.contains('pm-names') ? '' : String(row.filename || ''),
      duration: Number(row.duration_seconds) > 0 ? Number(row.duration_seconds) : undefined,
      width: Number.isInteger(row.width) && row.width > 0 ? row.width : undefined,
      height: Number.isInteger(row.height) && row.height > 0 ? row.height : undefined,
      startAt: startAt != null ? Math.max(0, startAt) : StageRules.resumeAt(row, { resume }),
      via, index,
    };
    sent.set(key, { row, via, index });
    if (sent.size > SENT_MAX) sent.delete(sent.keys().next().value);
    return item;
  }

  /**
   * playMedia, while Stage is open: the queue moves here as always (Up next,
   * the list's anchor), the file plays there. True when Stage took it.
   */
  function intercept(mediaData, opts) {
    if (!open) return false;
    if (basic) return basicIntercept(mediaData, opts);
    const type = mediaData && mediaData.media_type;
    if (!STAGEABLE.has(type)) {
      showToast('Stage shows videos, pictures and sound. Close Stage to open this here.');
      return true;
    }
    startOnStage(mediaData, opts || {});
    return true;
  }

  function startOnStage(mediaData, { startAt = null, paused: startPaused = false, source = 'user', fromUpNext = false, keepAnchor = false } = {}) {
    noteFileOpened(mediaData, { source, fromUpNext, keepAnchor });
    currentMediaState.type = mediaData.media_type;
    currentMediaState.element = null;
    const row = rowFor(mediaData);
    if (!row || !row.id) { showToast('That file is not in the library, so Stage cannot show it.'); return; }
    mpvFailed.delete(row.id);           // sent on purpose: mpv gets another go at it (engine.js load)
    const via = fromUpNext ? 'upnext' : (currentMediaState.currentIndex >= 0 ? 'list' : 'user');
    const item = itemFor(row, { startAt, via, index: currentMediaState.currentIndex });
    note = null;
    setCurrent(item.key, row);
    t = item.startAt; d = item.duration || 0; paused = startPaused; finished = false;
    loadingSince = Date.now();
    showRemote();
    paint();
    // The upcoming files go with it when they are quick to work out (a file
    // that cannot play moves straight on to them); else they follow as soon
    // as they are worked out, straight from that answer: no timer, which a
    // background tab would slow down. A list worked out before a change
    // still goes (never an empty one in its place); the change's own answer
    // (sendUpcoming) replaces it.
    const my = ++upGen;
    loadingKey = item.key;
    upAfterLoad = false;
    const computing = computeUpcoming();
    computing.catch(() => {});
    const quick = new Promise((resolve) => setTimeout(() => resolve(null), 400));
    Promise.race([computing.catch(() => null), quick]).then((upcoming) => {
      if (!open || !cur || cur.key !== item.key) return;
      const list = Array.isArray(upcoming) ? upcoming : [];
      syncPrivacy();
      // Not worked out in time: an empty list for now, never taken as the end (complete false).
      cmd({ type: 'load', item, paused: startPaused, upcoming: list, repeat: currentRepeat(), complete: list.complete === true }, { tries: CMD_RETRY_MS })
        .then((r) => {
          if (loadingKey === item.key) loadingKey = null;
          // A newer list (an Up next edit) waited for this load: it goes now.
          const waiting = upAfterLoad;
          upAfterLoad = false;
          if (!r || !open || !cur || cur.key !== item.key) return;
          if (waiting || my !== upGen) { sendUpcoming(); return; }
          if (Array.isArray(upcoming)) return;
          computing.then((later) => {
            if (my === upGen && open && cur && cur.key === item.key) sendList(later, item.key);
          }, () => sendUpcoming());
        });
    });
    if (typeof UpNext !== 'undefined') UpNext.playerChanged();
  }

  function setCurrent(key, row) {
    if (make && make.key !== key) makeDrop();   // another file: the wait for the one before goes, silently
    cur = { key, row };
    statusKey = null;
    stageLeft = null;
    paint();
    subsMenuRedraw();   // an open subtitles menu: the new file's tracks once Stage reports them
    if (typeof flowStageCurrent === 'function') flowStageCurrent(row);   // the Stage bar's tempo and energy (flow.js)
  }

  function currentRepeat() { return typeof repeatMode === 'function' ? repeatMode() : 'off'; }

  /* ── The list Stage plays from ────────────────────────────────────────
     Stage keeps playing the list it was started from while the user looks
     around (another collection, the Library tab, the Wall): the queue
     (player-core.js queueList: Next, Previous, Basic Stage moving on) and
     what mpv is handed (computeUpcoming) walk that list's order as it was
     last on screen, until the user is back on it; then the grid's own list
     is used again (a reorder there included). Back to Stage on the bar goes
     back to it. A file opened from outside any list (a person's page in
     Faces, the Wall) leaves no list: the queue goes on with what is on
     screen, as it always did, and there is nowhere to go back to. */

  let source = null;                  // { kind: 'collection' | 'library' | null, tab, cid, ids, types }
  let sourceList = null;              // the list object made from source.ids (snapshotList)

  const stageOn = () => open || basic;

  function viewNow() {
    const tab = typeof currentTab !== 'undefined' ? currentTab : 'library';
    const cid = typeof activeCollectionId !== 'undefined' && activeCollectionId != null ? activeCollectionId : null;
    return { tab, cid };
  }
  const sameView = (a, b) => !!a && !!b && a.tab === b.tab && a.cid === b.cid;
  /** The grid holds the view's own result (not the one before it, in the middle of a switch). */
  function libraryIsView(v) {
    const spec = typeof Library !== 'undefined' ? Library.spec : null;
    return !spec || (spec.collectionId == null ? null : spec.collectionId) === v.cid;
  }

  function takeSource(v) {
    const kind = v.cid != null ? (v.tab === 'collections' ? 'collection' : null) : (v.tab === 'library' ? 'library' : null);
    if (!source || !sameView(source, v)) { upPlayed = 0; lastListIndex = -1; }
    source = { kind, tab: v.tab, cid: v.cid, ids: Library.ids || null, types: Library.types || null, skips: skipsNow(v.cid) };
    if (source.ids) return;
    const s = source;
    Library.waitIds().then((ids) => {
      if (source === s && ids && sameView(viewNow(), s) && libraryIsView(s)) { s.ids = ids; s.types = Library.types; }
    }).catch(() => {});
  }

  /** The files skipped in this collection now (collection-skips.js), or null. */
  function skipsNow(cid) {
    return cid != null && typeof Skips !== 'undefined' ? Skips.setFor(cid) : null;
  }

  /** The list's order as kept, walked the way player-core.js walks Library. */
  function snapshotList(s) {
    if (sourceList && sourceList.ids === s.ids && sourceList.skips === s.skips) return sourceList;
    const ids = s.ids, types = s.types;
    const names = Library.TYPE_NAMES || [];
    sourceList = {
      ids, types,
      // Its skipped files as they were when the user left it (player-core.js queueSkipSet).
      cid: s.cid, skips: s.skips || null,
      known: () => true,
      get firstPageIds() { return ids; },
      waitIds: () => Promise.resolve(ids),
      length: () => ids.length,
      idAt: (i) => (i >= 0 ? ids[i] : undefined),
      indexOf: (id) => (id ? ids.indexOf(Number(id)) : -1),
      typeAt: (i) => (types ? names[types[i]] || '' : ((Library.row(ids[i]) || {}).media_type || '')),
      rowAt: (i) => Library.row(ids[i]),
      rowsForRange: (a, b, opts) => {
        const from = Math.max(0, a), to = Math.min(ids.length, b);
        return Library.fetchRows(Array.from(ids.subarray ? ids.subarray(from, Math.max(from, to)) : ids.slice(from, to)), opts);
      },
    };
    return sourceList;
  }

  /**
   * player-core.js queueList: the list the queue walks while Stage plays
   * one the user has browsed away from, or null (the grid's own, Library).
   */
  function queueList() {
    if (!stageOn() || !source) return null;
    const v = viewNow();
    if (sameView(source, v) && libraryIsView(v)) {
      // On it: the grid's own list, kept for when the user looks elsewhere.
      if (Library.ids) { source.ids = Library.ids; source.types = Library.types; }
      source.skips = skipsNow(source.cid);
      return null;
    }
    return source.ids ? snapshotList(source) : null;
  }
  const listNow = () => queueList() || Library;

  /**
   * player-core.js noteFileOpened, after the list's anchor moved: which list
   * Stage plays now. inStageList: the file was found in the kept list (the
   * queue moved on in it while the user was elsewhere); keep: the same file
   * opened again.
   */
  function fileOpened({ inStageList = false, fromUpNext = false, keep = false, auto = false } = {}) {
    if (!stageOn()) return;
    // An Up next file plays between list files: it never changes the list,
    // even when it is also in what is on screen (the Library tab, say).
    if (!inStageList && !(keep && source) && !(fromUpNext && source)) {
      const v = viewNow();
      if (currentMediaState.currentIndex >= 0 && libraryIsView(v)) takeSource(v);
      else if (!fromUpNext) { source = null; upPlayed = 0; lastListIndex = -1; }
    }
    if (keep) return;
    // The track count: Up next files played so far (StageCount.nextUpPlayed).
    if (typeof StageCount === 'undefined' || !source) return;
    const index = typeof listAnchorIndex === 'function' ? listAnchorIndex() : -1;
    const via = fromUpNext ? 'upnext' : (index >= 0 ? 'list' : 'user');
    upPlayed = StageCount.nextUpPlayed(upPlayed, { via, index, lastIndex: lastListIndex, auto });
    if (via === 'list') lastListIndex = index;
  }

  function forgetSource() { source = null; sourceList = null; upPlayed = 0; lastListIndex = -1; }

  /** Back to Stage shows: Stage plays a collection, or the Library tab, that is not on screen. */
  function canGoBack() {
    if (!stageOn() || !source || !source.kind) return false;
    if (source.kind === 'collection' && typeof getCollectionById === 'function' && !getCollectionById(source.cid)) return false;
    // Its collection is in the Collections tab, which is hidden (player-lib/tab-visibility.js).
    if (source.kind === 'collection' && typeof vaultTabHidden === 'function' && vaultTabHidden('collections')) return false;
    return !sameView(source, viewNow());
  }

  function backTitle() {
    if (!source) return '';
    if (source.kind === 'collection') {
      const c = typeof getCollectionById === 'function' ? getCollectionById(source.cid) : null;
      return c && c.name ? `Back to “${c.name}”, where Stage is playing from` : 'Back to the collection Stage is playing from';
    }
    return 'Back to the Library, where Stage is playing from';
  }

  /** The id of the file on Stage (either Stage), or null. */
  /**
   * The file Basic Stage plays: its row in the results, or (a file from Up
   * next that is not in them, which has none there) the library's row for it.
   */
  function basicRow() {
    if (currentMediaState.currentMediaData) return currentMediaState.currentMediaData;
    const p = typeof playingMedia !== 'undefined' && playingMedia ? playingMedia : null;
    const id = currentMediaState.playbackMediaId;
    if (typeof Library === 'undefined') return null;
    return (id && Library.row && Library.row(id)) || (p && p.filepath && Library.rowByPath && Library.rowByPath(p.filepath)) || null;
  }

  function stageFileId() {
    if (basic) { const r = basicRow(); return (r && r.id) || null; }
    return cur && cur.row ? cur.row.id : null;
  }

  /** Back to Stage: the collection (or the Library tab) Stage plays from, its file on screen and lit up. */
  async function backToStage() {
    if (!canGoBack()) return;
    const s = source;
    const id = stageFileId();
    try {
      if (s.kind === 'collection') {
        if (typeof currentTab !== 'undefined' && currentTab !== 'collections' && typeof switchTab === 'function') switchTab('collections');
        if (activeCollectionId !== s.cid && typeof openCollection === 'function') await openCollection(s.cid);
      } else if (typeof switchTab === 'function') {
        switchTab('library');
      }
    } catch (err) {
      console.warn('[Stage] back to Stage:', err && err.message);
    }
    paint();
    if (!id) return;
    await Library.waitIds().catch(() => null);
    const i = Library.indexOf(id);
    if (i < 0) return;
    if (typeof revealMediaIndex === 'function') revealMediaIndex(i);
    setTimeout(() => { if (typeof highlightCard === 'function') highlightCard(i); }, 150);
  }

  /* ── Track count and time left (player-lib/stage-count.js) ──────────── */

  let upPlayed = 0;                   // Up next files played on Stage since the list started
  let lastListIndex = -1;             // the list file played last
  let countMemo = null;               // { key, before, all } the list's counted files
  let countFetchKey = '';

  /** "Track 12 of 40" and "2:14:30 left" for the file on Stage now ({ track: '', time: '' }: nothing to count). */
  function countText() {
    const none = { track: '', time: '' };
    if (typeof StageCount === 'undefined' || !stageOn()) return none;
    const o = countInputs();
    return withTimeLeft(o ? StageCount.summary(o) : null);
  }

  /**
   * The preview pane's "Plays in 12:30" for a file (StageCount.until, from
   * the same inputs as the bar's count): "On Stage now" for the file on
   * Stage, '' when there is no honest answer (or nothing on Stage).
   */
  function playsInText(id) {
    if (typeof StageCount === 'undefined' || !stageOn() || id == null) return '';
    if (!basic && finished) return '';
    const cid = stageFileId();
    if (cid == null) return '';
    if (cid === id) return StageCount.untilText({ now: true });
    const o = countInputs({ round: true });
    const u = o ? StageCount.until(o, id) : null;
    // Basic Stage: at the video's speed, as the bar's time left.
    const el = basic && u ? basicEl() : null;
    const rate = el && Number(el.playbackRate) > 0 ? Number(el.playbackRate) : 1;
    if (u && rate !== 1) u.seconds = Math.round(u.seconds / rate);
    return StageCount.untilText(u);
  }

  /**
   * What StageCount.summary / until take for the file on Stage now; null with no list to count.
   * round: also the part Repeat all comes back round to (only until() looks at it).
   */
  function countInputs({ round = false } = {}) {
    if (!source) return null;
    const L = listNow();
    if (!L.known || !L.known()) return null;
    const n = L.length();
    const anchor = typeof listAnchorIndex === 'function' ? listAnchorIndex() : -1;
    const ids = L === Library ? Library.ids : L.ids;
    const types = L === Library ? Library.types : L.types;
    const names = Library.TYPE_NAMES || [];
    const typeOf = types ? (i) => names[types[i]] || '' : (i) => L.typeAt(i);
    // Skipped files (collection-skips.js) never play, so they are not counted; one played by hand (the anchor) is.
    const skips = typeof queueSkipSet === 'function' ? queueSkipSet(L) : null;
    const typeAt = skips ? (i) => (i !== anchor && skips.has(ids[i]) ? 'skipped' : typeOf(i)) : typeOf;
    // Counting the list's files is a walk over all of it: once per list, place, skips and Stage.
    if (!countMemo || countMemo.ids !== ids || countMemo.anchor !== anchor || countMemo.basic !== basic || countMemo.n !== n || countMemo.skips !== skips) {
      let before = 0, all = 0;
      for (let i = 0; i < n; i++) {
        if (!StageCount.plays(typeAt(i), basic)) continue;
        all++;
        if (i <= anchor) before++;
      }
      countMemo = { ids, anchor, basic, n, before, all, skips };
    }
    // A file Vault knows will not play is passed over by the queue, so it adds no time and has no
    // "Plays in" of its own: on mpv Stage what mpv cannot play (knownBad), on Basic Stage what this
    // browser cannot (marked unplayable, or a codec it cannot decode).
    const badRow = stageBad;
    // The lengths: the rest of the list (up to TIME_CAP) and Up next, from the rows Vault has.
    const rest = [];
    const restIds = [];
    const restTotal = Math.max(0, countMemo.all - countMemo.before);
    const missing = [];
    const upItems = typeof UpNext !== 'undefined' && UpNext.items ? UpNext.items() : [];
    const fileOf = (r) => (r ? { type: badRow(r) ? 'unplayable' : r.media_type, duration: r.duration_seconds } : null);
    // Repeat all comes back round to the top of the list, up to and including the anchor:
    // those files have a "Plays in" too. Whether anything comes round is StageRules.upcomingPlan's
    // call (not with a list of one, nor when the anchor is all the list has that plays), asked
    // with the files the count passes over; a row not loaded yet counts as one that plays.
    const okAt = (i) => {
      if (!StageCount.plays(typeAt(i), basic)) return false;
      if (i === anchor && skips && skips.has(ids[i])) return false;
      const r = L.rowAt(i);
      return !r || !badRow(r);
    };
    const roundAgain = round && currentRepeat() === 'all' && anchor >= 0
      && StageRules.upcomingPlan({ upNext: [], anchor, length: n, okAt, repeat: 'all', count: 1 }).list.length > 0;
    const wrap = [];
    const wrapIds = [];
    // Past TIME_CAP files there is no time to show: their rows are not looked at.
    if (restTotal + upItems.length <= StageCount.TIME_CAP) {
      for (let i = Math.max(0, anchor + 1); i < n && rest.length < restTotal; i++) {
        if (!StageCount.plays(typeAt(i), basic)) continue;
        const r = L.rowAt(i);
        if (!r) missing.push(L.idAt(i));
        rest.push(fileOf(r));
        restIds.push(L.idAt(i));
      }
    }
    if (roundAgain && restTotal + countMemo.before + upItems.length <= StageCount.TIME_CAP) {
      for (let i = 0; i <= anchor; i++) {
        if (!StageCount.plays(typeAt(i), basic)) continue;
        // A skipped file played by hand (the anchor) is passed over the next time round.
        if (i === anchor && skips && skips.has(ids[i])) continue;
        const r = L.rowAt(i);
        if (!r) missing.push(L.idAt(i));
        wrap.push(fileOf(r));
        wrapIds.push(L.idAt(i));
      }
    }
    const upNext = upItems.map((u) => {
      const r = Library.row(u.id);
      if (!r) missing.push(u.id);
      return r ? { id: u.id, type: badRow(r) ? 'unplayable' : r.media_type, duration: r.duration_seconds } : { id: u.id, type: u.media_type || 'video', duration: null };
    });
    if (missing.length && restTotal + upNext.length <= StageCount.TIME_CAP) {
      const key = `${anchor}|${missing.length}|${missing[0]}`;
      if (key !== countFetchKey) {
        countFetchKey = key;
        Library.fetchRows(missing).then(() => paint(), () => {});
      }
    }
    let ct = 0, cd = 0;
    if (basic) {
      const el = basicEl();
      ct = el ? el.currentTime : 0;
      cd = el && isFinite(el.duration) ? el.duration : 0;
    } else { ct = t; cd = d; }
    return {
      types: typeAt, length: n, anchor, counts: countMemo, upPlayed, upNext, rest, restIds, restTotal, wrap, wrapIds,
      current: { t: ct, d: cd, id: stageFileId() }, repeat: currentRepeat(), basic,
      imageSeconds: settings.imageSeconds,
    };
  }

  /**
   * The bar's words for a count (StageCount.summary, or null with no list):
   * the track, and the time left with the clock time it ends at ("12:00
   * left · ends 10:42 PM"). mpv Stage says its own time left with each
   * status (the same number its countdown on the picture uses: everything
   * it was handed, a file played on its own too); this page's count is the
   * fallback. Basic Stage: at the video's speed. Nothing once the list is over.
   */
  function withTimeLeft(sum) {
    const words = StageCount.text(sum);
    let tl = sum && sum.left != null ? { left: sum.left, about: !!sum.about } : null;
    if (!basic && cur && statusKey === cur.key && stageLeft) tl = stageLeft;
    else if (basic && tl) {
      const el = basicEl();
      const rate = el && Number(el.playbackRate) > 0 ? Number(el.playbackRate) : 1;
      if (rate !== 1) tl = { left: Math.round(tl.left / rate), about: tl.about };
    }
    if (!tl || (!basic && finished)) return { track: words.track, time: '', ends: '' };
    const ends = typeof StageCountdown !== 'undefined' ? StageCountdown.endsAt(tl.left) : null;
    return { track: words.track, time: `${tl.about ? 'about ' : ''}${StageCount.clock(tl.left)} left`, ends: ends || '' };
  }

  /**
   * What Stage moves on to by itself, worked out from Up next and the list
   * as they are now: the rest of the list (round again with Repeat all) and
   * Up next, up to UPCOMING_COUNT files. It fails, rather than answer with a
   * shorter list, when the rows it needs cannot be loaded (the server busy
   * or restarting): Stage then keeps the list it has. A list file whose row
   * is still unknown ends the answer there; it is never passed over unseen.
   */
  async function computeUpcoming() {
    const repeat = currentRepeat();
    if (repeat === 'one') return [];
    const L = listNow();
    const unItems = typeof UpNext !== 'undefined' && UpNext.items ? UpNext.items().slice(0, UPCOMING_COUNT) : [];
    const unRows = unItems.length ? await Library.fetchRows(unItems.map(i => i.id), { strict: true }) : [];
    const byId = new Map((unRows || []).filter(Boolean).map(r => [r.id, r]));
    // What mpv can play (knownBad), not what this browser can: mpv is the one playing these.
    const okRow = (r) => !!r && STAGEABLE.has(r.media_type) && !stageBad(r);
    const upNext = unItems.map(i => ({ id: i.id, ok: okRow(byId.get(i.id)) }));
    if (!L.known()) {
      const ids = await L.waitIds();
      if (!ids) throw new Error('The list changed while Stage was working out what comes next');
    }
    const length = L.length();
    const anchor = typeof listAnchorIndex === 'function' ? listAnchorIndex() : -1;
    // The rows after the anchor (with some to spare for files passed over),
    // and the top of the list for Repeat all.
    const want = Math.max(0, UPCOMING_COUNT - upNext.length) + 50;
    if (length && want) {
      await L.rowsForRange(Math.max(0, anchor + 1), Math.min(length, anchor + 1 + want), { strict: true });
      if (repeat === 'all') await L.rowsForRange(0, Math.min(length, Math.max(0, anchor + 1), want), { strict: true });
    }
    // Skipped files (collection-skips.js) are never lined up.
    const skips = typeof queueSkipSet === 'function' ? queueSkipSet(L) : null;
    const okAt = (i) => {
      const type = L.typeAt(i);
      if (type === 'document') return false;
      if (skips && skips.has(L.idAt(i))) return false;
      const r = L.rowAt(i);
      if (r) return okRow(r);
      // No row: gone from the library (the server said so) is passed over;
      // not loaded yet is unknown, and the answer ends there.
      const id = L.idAt(i);
      return id && typeof Library.needsFetch === 'function' && !Library.needsFetch(id) ? false : null;
    };
    const plan = StageRules.upcomingPlan({ upNext, anchor, length, okAt, repeat, count: UPCOMING_COUNT });
    const out = [];
    let complete = plan.complete;
    for (const p of plan.list) {
      const row = p.via === 'upnext' ? byId.get(p.id) : L.rowAt(p.index);
      if (row) out.push(itemFor(row, { via: p.via, index: p.via === 'list' ? p.index : -1 }));
      else complete = false;
    }
    // complete: this is all Stage will play (Repeat off, nothing cut off), so
    // the end of it is the end of the stream (the countdown on Stage).
    out.complete = complete;
    return out;
  }

  /** Hand Stage a worked-out list for the file on it (forKey), with tries. */
  async function sendList(list, forKey) {
    const r = await cmd({ type: 'upcoming', upcoming: list, repeat: currentRepeat(), forKey, complete: list.complete === true }, { tries: CMD_RETRY_MS });
    // The server is not on that file yet (its load still on the way, or Stage
    // moved on and its report is coming): worked out again shortly, a few times.
    if (r && r.stale && open && cur && cur.key === forKey && staleTries < 3) {
      staleTries++;
      setTimeout(() => { if (cur && cur.key === forKey) sendUpcoming(); }, 500);
      return r;
    }
    if (r && !r.stale) staleTries = 0;
    // Finished, and now there is something to play: carry on.
    if (r && finished && list.length) finished = false;
    paint();
    return r;
  }

  /**
   * Tell Stage what comes next (soon after any change; one answer at a
   * time). When it cannot be worked out, nothing is sent (Stage keeps the
   * list it has: an empty or cut-short one would end the stream early) and
   * it is tried again a little later.
   */
  let upFails = 0;
  let loadingKey = null;              // the file whose load is on its way to Stage
  let upAfterLoad = false;            // a list for it waits for that load
  let staleTries = 0;
  function sendUpcoming() {
    clearTimeout(upTimer);
    upTimer = setTimeout(async () => {
      if (!open || !cur) return;
      const my = ++upGen;
      const forKey = cur.key;
      let list;
      try {
        list = await computeUpcoming();
      } catch (err) {
        console.warn('[Stage] upcoming:', err && err.message);
        if (my === upGen && open && cur && cur.key === forKey) {
          upFails++;
          setTimeout(() => { if (my === upGen) sendUpcoming(); }, Math.min(30000, 2000 * upFails));
        }
        return;
      }
      upFails = 0;
      if (my !== upGen || !open || !cur || cur.key !== forKey) return;
      // Its file's load is still on the way: this list goes right after it
      // (sent first, the server would drop it as being for a file it is not on).
      if (loadingKey === forKey) { upAfterLoad = true; return; }
      await sendList(list, forKey);
    }, 60);
  }

  /* ── What Stage reports ───────────────────────────────────────────── */

  function onSync(s) {
    if (s.settings) settings = { ...settings, ...s.settings };
    takeMpvJudge(s);
    // The server says whether it is locked now: an earlier lock is over once it says not.
    locked = s.locked === true;
    volume = Number.isFinite(s.volume) ? s.volume : volume;
    muted = s.muted === true;
    hold = s.hold === true;
    if ('tracks' in s) tracks = s.tracks && s.tracks.key ? s.tracks : null;
    if ('toy' in s) takeToy(s.toy);
    if (!s.open) {
      if (open && remoteShown) stageGone({ how: 'gone', last: { current: cur && cur.row ? { key: cur.key, id: cur.row.id } : null, t, paused: true } });
      return;
    }
    open = true;
    // This page reloaded (or unlocked) while Stage played: pick up what is on Stage.
    if (s.current && (!cur || cur.key !== s.current.key)) adoptCurrent(s.current, s);
    else if (s.status) onStatus(s.status);
    showRemote();
    paint();
  }

  /**
   * Stage reports a file this page never sent (another tab sent it, or a
   * start this page missed): take what is on Stage from the server, so the
   * remote never stays on the file before.
   */
  let catchUpAt = 0;
  async function catchUp(key) {
    if (Date.now() - catchUpAt < 2000) return;
    catchUpAt = Date.now();
    let s = null;
    try { s = await api('/api/stage/state'); } catch { return; }
    if (!open || !s || !s.current || s.current.key !== key || (cur && cur.key === key)) return;
    adoptCurrent(s.current, s);
  }

  async function adoptCurrent(item, s) {
    const gen = closeGen;
    let row = null;
    try { [row] = await Library.fetchRows([item.id]); } catch {}
    // Stage closed while the row was on its way: nothing to show any more.
    if (gen !== closeGen || !open) return;
    row = row || { id: item.id, filename: item.filename, media_type: item.media_type, duration_seconds: item.duration, width: item.width, height: item.height };
    if (row.filepath) noteFileOpened({ id: row.id, filepath: row.filepath, filename: row.filename, media_type: row.media_type }, {});
    currentMediaState.type = row.media_type;
    currentMediaState.element = null;
    sent.set(item.key, { row, via: item.via, index: item.index });
    setCurrent(item.key, row);
    if (s && s.status) onStatus(s.status);
    if (s && s.locked) setNote('Stage went black. Unlock to carry on.', { sticky: true });
    showRemote();
    paint();
    sendUpcoming();
  }

  function onStatus(r) {
    if (!cur) return;
    if (r.key !== cur.key) {
      // Still the file before: the new one is getting ready.
      if (r.state !== 'loading' && Date.now() - loadingSince > LOADING_NOTE_MS) paint();
      if (r.key && !sent.has(r.key)) catchUp(r.key);
      return;
    }
    const wasPaused = proxy.paused;
    const oldD = d;
    const oldKey = statusKey;
    statusKey = r.key;
    // Stage reports the file: its load got there (even if the answer to it has not).
    if (loadingKey === r.key) { loadingKey = null; if (upAfterLoad) { upAfterLoad = false; sendUpcoming(); } }
    t = r.t; d = r.d || d; paused = r.paused; hold = r.hold; state = r.state;
    // Stage's own count to the end of what it was handed (the countdown on its picture).
    stageLeft = Number.isFinite(r.left) ? { left: r.left, about: r.about === true } : null;
    if (state !== 'loading') loadingSince = 0;
    if (state === 'black') finished = true;
    else if (state === 'playing' || state === 'picture') finished = false;
    // A new file starts its line from where Stage says, never from the last one's.
    barClock.report(t, perfNow(), { running: mpvRunning(), d, jump: oldKey !== r.key });
    // The spot Stage saved, so the next resume here starts right.
    const row = cur.row;
    if (row && !isPicture(row) && d > 0) {
      const pos = StageRules.positionToSave(t, d);
      if (pos !== null) row.last_position = pos;
    }
    if (oldD !== d) fire('durationchange');
    // A seek asked for before the length was known (a time in a note).
    if (seekWaiting && d > 0) {
      const w = seekWaiting;
      seekWaiting = null;
      if (w.key === cur.key) proxy.currentTime = w.t;
    }
    fire('timeupdate');                 // draws the bar (the proxy listener below), once per report
    if (wasPaused !== proxy.paused) fire(proxy.paused ? 'pause' : 'play');
  }

  /** Stage started a file: one Control sent (confirmation), or the next one on its own. */
  function onStarted({ item, auto }) {
    if (!item) return;
    if (!auto) {
      if (cur && cur.key === item.key) { loadingSince = 0; finished = false; paint(); }
      return;
    }
    // Moved on by itself: the queue here catches up, in turn with any Next pressed.
    const gen = closeGen;
    queueNav(async () => {
      const meta = sent.get(item.key);
      let row = meta && meta.row;
      if (!row) { try { [row] = await Library.fetchRows([item.id]); } catch {} }
      if (!row || gen !== closeGen || !open) return;
      const fromUpNext = item.via === 'upnext';
      // Up next gives the file up first (the server's Up next is what the
      // next list is worked out from): a list worked out before that would
      // still have it, and Stage would play it again.
      const took = fromUpNext && typeof UpNext !== 'undefined' ? UpNext.take(item.id) : null;
      noteFileOpened({ id: row.id, filepath: row.filepath, filename: row.filename, media_type: row.media_type },
        { source: 'auto', fromUpNext });
      currentMediaState.type = row.media_type;
      currentMediaState.element = null;
      if (note && note.sticky) note = null;
      setCurrent(item.key, row);
      t = item.startAt || 0; d = item.duration || 0; paused = false; finished = false; loadingSince = 0;
      paint();
      if (typeof UpNext !== 'undefined') UpNext.playerChanged();
      if (typeof refreshSidebarIfOpen === 'function') refreshSidebarIfOpen();
      // Stage already has what comes after (its long list): no hurry, so the
      // new list waits for the take, outside the queue's turn.
      Promise.resolve(took).catch(() => {}).then(() => sendUpcoming());
    });
  }

  function onSkipped({ item, key, failed }) {
    const meta = sent.get(key);
    const row = (meta && meta.row) || item;
    // mpv itself could not play it: passed over from here on while this Stage runs (knownBad).
    if (failed === true && item && Number.isInteger(item.id)) mpvFailed.add(item.id);
    setNote(`Skipped “${nameOf(row)}”: it can’t be played.`);
    // A file from Up next that cannot play is used up, as the player does.
    const took = item && item.via === 'upnext' && typeof UpNext !== 'undefined' ? UpNext.take(item.id) : null;
    if (cur && key === cur.key) Promise.resolve(took).catch(() => {}).then(() => sendUpcoming());
  }

  function onFinished() {
    finished = true;
    paused = true;
    tracks = null;          // no file on Stage: the subtitles button goes out, an open menu empties
    fire('pause');
    const listName = typeof getCollectionById === 'function' && typeof activeCollectionId !== 'undefined' && getCollectionById(activeCollectionId)
      ? getCollectionById(activeCollectionId).name : 'the list';
    setNote(`End of ${listName}.`, { sticky: true });
    paint();
    subsMenuRedraw();
  }

  /** Another Vault tab sent a command (or this one's came back): show what it did. */
  function onOtherControl(c) {
    if (c.type === 'hold') { hold = c.on; paint(); }
    if (c.type === 'volume') { volume = c.volume; muted = c.muted; keepVolume(); paint(); }
  }

  /* ── Remote controls ──────────────────────────────────────────────── */

  function togglePlay(want) {
    if (!open || !cur) return;
    const play = want === undefined ? proxy.paused : want;
    if (hold && play) { setHold(false); return; }
    if (finished && play) {
      // The end: Next if anything is lined up, else the list again from the top.
      finished = false;
      if (typeof playerHasNext === 'function' && playerHasNext()) playNextMedia();
      else if (Library.length()) queueNav(async () => { const i = await nextPlayableIndex(-1, 1); if (i !== -1) await playIndexHandsFree(i); });
      return;
    }
    paused = !play;
    cmd({ type: play ? 'play' : 'pause' });
    fire(play ? 'play' : 'pause');
    paint();
  }

  function setHold(on) {
    hold = !!on;
    cmd({ type: 'hold', on: hold });
    paint();
    fire(hold ? 'pause' : 'play');
  }
  function toggleHold() {
    if (basic) { basicToggleHold(); return; }
    if (open) setHold(!hold);
  }

  /**
   * Stage's level is the player's too (as on Basic Stage): one volume, kept
   * between Stages and restarts, and playback handed back here is as loud.
   */
  function keepVolume() {
    if (typeof savedVolume === 'undefined') return;
    if (volume > 0) currentMediaState.previousVolume = volume;
    savedVolume = volume;
    savedMuted = muted;
    saveVolumePrefs();
  }

  function setVolume(v) {
    volume = Math.max(0, Math.min(1, Number(v) || 0));
    if (volume > 0) muted = false;
    cmd({ type: 'volume', volume, muted });
    keepVolume();
    paint();
  }
  function toggleMute() {
    if (muted || !(volume > 0)) {
      muted = false;
      // The slider was all the way down: back to the last level that could be heard.
      if (!(volume > 0)) {
        const prev = typeof currentMediaState !== 'undefined' ? Number(currentMediaState.previousVolume) : 0;
        volume = prev > 0 ? Math.min(1, prev) : 1;
      }
    } else muted = true;
    cmd({ type: 'volume', volume, muted });
    keepVolume();
    paint();
  }

  function front() {
    if (basic) { pipWhenReady(); return; }
    cmd({ type: 'front' });
  }

  function setSize(preset) { cmd({ type: 'size', preset }); }

  /** Close Stage from here: the file carries on in the mini player at the same spot. */
  async function closeStage() {
    if (basic) { closeBasic({ how: 'closed' }); return; }
    if (!open) return;
    const r = await cmd({ type: 'close' });
    const last = r && r.last ? r.last : { t, paused: proxy.paused };
    // After the end of the list there is no file to carry on with here.
    if (finished) cur = null;
    handBack({ t: last.t != null ? last.t : t, paused: hold || finished || !!last.paused, how: 'closed' });
  }

  /**
   * The Stage bar's X: Stage closes and playback stops, nothing carries on
   * in the mini player (Close Stage in the Stage menu still plays on here).
   */
  async function closeStageAndStop() {
    if (basic) {
      // Basic Stage is the mini player's picture-in-picture: closing the
      // mini player stops the video and closes Stage with it (miniClosing).
      if (typeof closeMiniPlayer === 'function') closeMiniPlayer();
      if (basic) closeBasic({ how: 'mini' });
      return;
    }
    if (!open && !remoteShown) return;
    // The close says it stops, so the server's "closed" report tells every
    // Vault tab to stop too (stageGone), this one included. Nothing here is
    // torn down until Stage has taken the close: a close that never got
    // there would leave mpv playing with nothing to control it.
    if (!(await sendStopClose())) {
      showToast('Stage could not be closed. Check that Vault is still running, then try again.', { type: 'error' });
      return;
    }
    stopHere();
  }

  /** POST the stopping close, tried again on a network or server error. True once Stage has it (or is closed already). */
  async function sendStopClose() {
    const waits = [0, 400, 1200];
    for (const ms of waits) {
      if (ms) await new Promise(r => setTimeout(r, ms));
      try {
        await api('/api/stage/cmd', { type: 'close', stop: true });
        return true;
      } catch (err) {
        if (err.code === 'STAGE_CLOSED') return true;
        if (err.status === 423 || (err.status >= 400 && err.status < 500)) return false;
      }
    }
    return false;
  }

  /** Stage closed with a stop: the remote goes and nothing plays here. */
  function stopHere() {
    if (!open && !remoteShown) return;
    closeGen++;
    open = false;
    makeDrop();
    forgetSource();
    sentHideNames = null;
    hideTips();
    closeMenu();
    leaveRemote();
    disconnect();
    cur = null;
    toy = null;             // no Stage, no toy on it: the player's own toy may drive again
    toyOwnerChanged();
    applyMute();
    if (typeof closeMiniPlayer === 'function') closeMiniPlayer();
    showToast('Stage closed.');
    // A connection kept for a Stage opened again later.
    refreshState();
  }

  /** Stage closed (its own window) or vanished. */
  function stageGone({ how: kind, last }) {
    if (basic) { closeBasic({ how: kind === 'closed' ? 'closed' : 'pip' }); return; }
    if (!open && !remoteShown) return;
    // The Stage bar's X (in this tab or another): playback stops everywhere.
    if (kind === 'closed' && last && last.stop === true) { stopHere(); return; }
    const at = last && last.t != null ? last.t : t;
    // After the end of the list there is no file to carry on with here.
    if (finished) cur = null;
    if (kind === 'closed') handBack({ t: at, paused: !!(last && last.paused), how: 'closed' });
    else handBack({ t: at, paused: true, how: 'gone' });
  }

  /** Back to the mini player: the same file at the same spot (maximizeAt, player-core.js). */
  function handBack({ t: at, paused: wasPaused, how: kind }) {
    if (basic) { closeBasic({ how: kind === 'closed' ? 'closed' : 'pip' }); return; }
    const row = cur && cur.row;
    closeGen++;
    open = false;
    makeDrop();
    forgetSource();
    sentHideNames = null;
    hideTips();
    closeMenu();
    leaveRemote();
    disconnect();
    cur = null;
    toy = null;             // no Stage, no toy on it: the player's own toy may drive again
    toyOwnerChanged();
    applyMute();
    const words = kind === 'gone' ? 'Stage was closed' : 'Stage closed';
    // A file only mpv plays (HEVC, WMV ...) is not opened in this browser, which cannot play it:
    // asked now that Stage is closed (open is false), isKnownBadMedia gives this browser's verdict.
    const playsHere = !(typeof isKnownBadMedia === 'function' && isKnownBadMedia(row));
    if (row && row.filepath && (row.media_type === 'video' || row.media_type === 'audio') && playsHere) {
      playMedia({ id: row.id, filepath: row.filepath, filename: row.filename, media_type: row.media_type }, { keepAnchor: true });
      const el = currentMediaState.element;
      if (el) {
        el.dataset.maximizeAt = String(at || 0);
        if (wasPaused) el.dataset.maximizePaused = '1';
      }
      minimizePlayer();
      showToast(wasPaused ? `${words}. Paused here at ${fmt(at || 0)}.` : `${words}. Playing here from ${fmt(at || 0)}.`);
    } else {
      showToast(`${words}.`);
    }
    // A connection kept for a Stage opened again later.
    refreshState();
  }

  function stageButton(e) {
    if (e && e.button === 2) return;
    if (open) closeStage();
    else openStage();
  }

  /** The full player's Stage button: the file moves there, this shrinks to the remote. */
  function openFromPlayer() { openStage(); }

  /** Play on Stage, in the collection bar. */
  function playCollectionOnStage(id) {
    openStage({ then: () => { if (typeof playCollection === 'function') playCollection(id, false); } });
  }

  function key(e) {
    if (basic) return basicKey(e);
    if (e.key === 'Escape') {
      if (menuOpen()) { closeMenu(); return true; }
      if (subsMenuOpen()) { subsMenuClose(); $('stageBarSubs')?.focus({ preventScroll: true }); return true; }
      if (toyMenuOpen()) { toyMenuClose(); $('stageBarToy')?.focus({ preventScroll: true }); return true; }
      if (tipsOpen()) { hideTips(); return true; }
      return true;                    // Esc never closes Stage by accident
    }
    if (e.key === 'q' || e.key === 'Q') return true;
    if (/^[0-9]$/.test(e.key) && !e.ctrlKey && !e.altKey && !e.metaKey) {
      if (cur && d > 0 && !isPicture(cur.row)) proxy.currentTime = (Number(e.key) / 10) * d;
      return true;
    }
    if ((e.key === 'h' || e.key === 'H') && !e.ctrlKey && !e.altKey && !e.metaKey) { toggleHold(); return true; }
    return false;
  }

  /* ── The remote: the Stage bar (player-lib/stage-bar.js) ──────────── */

  const bar = () => (typeof StageBar !== 'undefined' && StageBar ? StageBar : null);

  /**
   * The full Stage: the mini player box is kept open underneath (its clock is
   * Stage's, through the proxy, so the keys, Up next and the seek helpers
   * work as before) but hidden, and the bar shows.
   */
  function showRemote() {
    const box = $('miniPlayer');
    if (!box) return;
    // The full player is never up while Stage is open.
    if ($('mediaPlayerOverlay')?.classList.contains('active') && !remoteShown) closeMediaPlayer();
    if (!remoteShown) {
      remoteShown = true;
      document.body.classList.add('stage-open');
      box.classList.add('active');
      $('miniPlayerMedia').innerHTML = '';
      currentMediaState.miniMode = false;
      if (typeof miniPlayerOpen === 'function') miniPlayerOpen(proxy, (cur && cur.row && cur.row.media_type) === 'audio' ? 'audio' : 'video');
      applyMute();
      if (typeof renderSelectionBar === 'function') renderSelectionBar();
    }
    syncBar();
  }

  function leaveRemote() {
    const box = $('miniPlayer');
    if (!remoteShown || !box) { remoteShown = false; syncBar(); return; }
    remoteShown = false;
    document.body.classList.remove('stage-open');
    if (typeof miniPlayerTeardown === 'function') miniPlayerTeardown();
    box.classList.remove('active', 'mini-audio');
    $('miniPlayerMedia').innerHTML = '';
    if (typeof UpNext !== 'undefined') UpNext.closePopover();
    syncBar();
  }

  /** A lock hides the remote (Stage stays black); this page reloads on unlock and picks it up again. */
  function hideRemote() {
    hideTips();
    closeMenu();
    leaveRemote();
  }

  /** The bar shows while Stage is open: the full Stage's remote, or Basic Stage. */
  function syncBar() {
    const b = bar();
    if (!b) return;
    if (remoteShown || basic) { b.show(); paint(); } else { b.hide(); ratePin(null); }
  }

  /* ── The file on Stage's favorite and rating (the bar, after its name) ── */

  // The file on Stage is pinned in the library's row cache (never pushed out,
  // refetched with a "row-updated" when the library changes elsewhere), and
  // fetched once if it is not there: the bar shows nothing until it is known.
  let ratePinned = null;
  let rateAsked = null;
  function ratePin(id) {
    const want = id || null;
    if (ratePinned === want || typeof Library === 'undefined' || !Library.pin) return;
    ratePinned = want;
    try { Library.pin('stage', want ? [want] : null); } catch {}
  }
  /** { starred, rating } of the file with this id, from the library's row, or null while not known. */
  // Records the server said are gone (removed here, by another window, or a
  // save refused for want of the row): never shown again (ids are not reused).
  const rateGone = new Set();
  function rateFor(id) {
    ratePin(id);
    if (!id || typeof Library === 'undefined' || !Library.row) return null;
    if (Library.isGone && Library.isGone(id)) rateGone.add(id);
    if (rateGone.has(id)) return null;
    const r = Library.row(id);
    if (!r && Library.fetchRows && (!Library.needsFetch || Library.needsFetch(id)) && rateAsked !== id) {
      rateAsked = id;
      Library.fetchRows([id]).then(() => { if (stageFileId() === id) paint(); }).catch(() => {});
    }
    return r ? { starred: !!r.user_starred, rating: Number(r.user_rating) || 0 } : null;
  }
  /** The cached row of the file on Stage, findable by its path (notes.js looks rows up by path). */
  function rateRow() {
    const id = stageFileId();
    const r = id && typeof Library !== 'undefined' ? Library.row(id) : null;
    if (!r || !r.filepath) return null;
    if (Library.rowByPath && Library.putRow && Library.rowByPath(r.filepath) !== r) Library.putRow(r);
    return r;
  }
  /** The bar's heart: the same as the grid's and the preview pane's (notes.js toggleStar). */
  function rateFave() {
    const r = rateRow();
    if (!r || (!basic && locked) || typeof toggleStar !== 'function') return;
    toggleStar(r.filepath);
    paint();
  }
  /** The bar's stars (0 clears): notes.js setRating, as the preview pane. */
  function rateSet(n) {
    const v = Number(n);
    const r = rateRow();
    if (!r || (!basic && locked) || !(v >= 0 && v <= 5) || typeof setRating !== 'function') return;
    setRating(r.filepath, v);
    paint();
  }
  // A change made elsewhere (the grid, the preview pane, another tab) shows on
  // the bar at once, also while Stage is paused.
  window.addEventListener('vault:row-updated', (e) => {
    if ((remoteShown || basic) && e.detail && e.detail.id != null && e.detail.id === stageFileId()) paint();
  });
  // The file on Stage left the library (removed here, or a save refused because
  // the server no longer has it): its heart and stars go at once.
  window.addEventListener('vault:rows-removed', (e) => {
    const ids = (e.detail && e.detail.ids) || [];
    for (const id of ids) rateGone.add(id);
    if ((remoteShown || basic) && ids.includes(stageFileId())) paint();
  });

  /** The bar's view of what is on Stage (StageBarRules.view), for either Stage. */
  function barState() {
    const repeat = currentRepeat();
    const upNext = typeof UpNext !== 'undefined' && UpNext.count ? UpNext.count() : 0;
    const count = countText();
    const base = {
      namesHidden: namesHidden(), repeat, upNext, fmt: typeof formatDuration === 'function' ? formatDuration : null,
      back: canGoBack(), backTitle: backTitle(), countTrack: count.track, countTime: count.time, countEnds: count.ends || '',
    };
    if (basic) {
      const el = basicEl();
      const miniOn = !!$('miniPlayer')?.classList.contains('active');
      const data = miniOn && el ? basicRow() : null;
      base.rate = rateFor(data && data.id);
      const silent = typeof playerIsSilent === 'function' ? playerIsSilent() : !!(el && el.muted);
      return {
        ...base, basic: true, hasFile: !!data, id: data && data.id, filename: data && data.filename, mediaType: data ? 'video' : null,
        t: el ? el.currentTime : 0, d: el && isFinite(el.duration) ? el.duration : 0, paused: !el || el.paused,
        hold: !!basicHold, finished: false, locked: false, loading: false, note: null, pipClosed: !!data && pipClosed,
        volume: typeof savedVolume !== 'undefined' ? savedVolume : 1, muted: silent,
        volumeMax: typeof _miniVolumeMax === 'function' ? _miniVolumeMax() : 1,
        thumbRow: data,
      };
    }
    const row = cur && cur.row;
    const n = note && (note.sticky || Date.now() < note.until) ? note.text : null;
    return {
      ...base, rate: rateFor(row && row.id), basic: false, hasFile: !!row, id: row && row.id, filename: row && row.filename, mediaType: row && row.media_type,
      t, d, paused, hold, finished, locked, note: n,
      loading: !!(cur && statusKey !== cur.key && loadingSince && Date.now() - loadingSince > LOADING_NOTE_MS),
      pictureLive: !!(cur && statusKey === cur.key),
      subsOn: !!(cur && tracks && tracks.key === cur.key && tracks.showing),
      // On in Settings (the button is dim while off), and a sound choice the menu still offers then.
      subsSetting: subsSettingOn(), subsSound: soundTracks() > 1,
      // Toy on Stage: the server's last report, and "Follow the beats on Stage".
      toy, toyOn: settings.toyOn !== false,
      volume, muted, volumeMax: 1,
      thumbRow: row,
    };
  }

  /** The bar's still: the file's grid thumbnail, at the grid's own URL (StageBarRules.thumbSrc). */
  function thumbFor(row) {
    if (!row || !row.id || typeof canShowThumb !== 'function' || typeof thumbUrl !== 'function') return '';
    const libRow = (typeof Library !== 'undefined' && Library.row && Library.row(row.id))
      || (typeof getMediaById === 'function' && getMediaById(row.id)) || null;
    const blob = typeof thumbsEncrypted === 'function' && thumbsEncrypted() && typeof getThumbBlob === 'function' ? getThumbBlob(row.id) : null;
    return StageBarRules.thumbSrc(row, { libRow, canShow: canShowThumb, url: thumbUrl, blob });
  }

  /** Draw the bar from what is on Stage now. */
  function paint() {
    toyOwnerChanged();
    const b = bar();
    if (!b || !(remoteShown || basic)) return;
    const s = barState();
    if (typeof StageBarRules === 'undefined') return;
    b.paint(StageBarRules.view(s), { thumb: thumbFor(s.thumbRow) });
    if (remoteShown && typeof miniUpdateTimeline === 'function') miniUpdateTimeline();
    // Written after the bar in the same task, so the frame shows the line where it is now.
    if (lineLoop) { lineFrame(); lineLoop.kick(); }
  }

  /**
   * The bar's line at the time now (and the mini player's for mpv Stage):
   * every animation frame while Stage plays a timed file. Answers false (the
   * loop stops) when nothing moves: paused, on Hold, black, locked, a
   * picture, the file still loading, the bar gone. A drag on the line wins.
   */
  function lineFrame() {
    if (!SP || !(remoteShown || basic)) return false;
    let tt, dd;
    if (basic) {
      const el = basicEl();
      if (!el || !SP.playing(el) || basicHold || !$('miniPlayer')?.classList.contains('active')) return false;
      tt = el.currentTime; dd = el.duration;
    } else {
      if (!mpvRunning() || locked || statusKey !== cur.key) return false;
      tt = barClock.timeAt(perfNow()); dd = d;
    }
    const w = SP.pct(SP.fraction(tt, dd));
    const seek = $('stageBarSeek');
    const fill = $('stageBarFill');
    if (fill && !(seek && (seek.classList.contains('scrubbing') || seek.classList.contains('sb-seek-off')))) fill.style.width = w;
    if (!basic && remoteShown) {
      const mseek = $('miniSeek');
      const mfill = $('miniSeekFill');
      if (mfill && !(mseek && mseek.classList.contains('scrubbing'))) mfill.style.width = w;
    }
    return true;
  }

  function setNote(text, { sticky = false } = {}) {
    note = { text, until: Date.now() + NOTE_MS, sticky };
    clearTimeout(noteTimer);
    if (!sticky) noteTimer = setTimeout(() => { note = null; paint(); }, NOTE_MS + 50);
    paint();
  }

  /* ── Vault's own sound while Stage is open ────────────────────────── */

  const mutedByStage = new WeakSet();
  function applyMute() {
    // Basic Stage's sound is this page's own: never muted for it.
    const on = open && !basic && settings.muteVault !== false;
    document.querySelectorAll('video, audio').forEach((el) => {
      if (on && !el.muted) { el.muted = true; mutedByStage.add(el); }
      else if (!on && mutedByStage.has(el)) { el.muted = false; mutedByStage.delete(el); }
    });
  }
  // Anything that starts making sound here while Stage is open (a preview, the Wall).
  document.addEventListener('play', (e) => {
    const el = e.target;
    if (!open || basic || settings.muteVault === false || !(el instanceof HTMLMediaElement) || el.muted) return;
    el.muted = true;
    mutedByStage.add(el);
  }, true);

  /* ── Right-click menu on the Stage button ─────────────────────────── */

  function menuOpen() { return !!$('stageMenu') && !$('stageMenu').hidden; }

  async function menu(e) {
    if (e) e.preventDefault();
    if (!open) return;
    // The bar's Stage button opens and closes it with a click too.
    if (e && e.type === 'click' && menuOpen()) { closeMenu(); return; }
    let size = 'free';
    if (!basic) { try { const s = await api('/api/stage/state'); size = s.size || 'free'; } catch {} }
    let el = $('stageMenu');
    if (!el) {
      el = document.createElement('div');
      el.id = 'stageMenu';
      el.className = 'stage-menu';
      el.setAttribute('role', 'menu');
      document.body.appendChild(el);
      el.addEventListener('click', (ev) => {
        const b = ev.target.closest('[data-stage-act]');
        if (!b) return;
        const act = b.dataset.stageAct;
        closeMenu();
        if (act === 'front') front();
        else if (act === 'close') closeStage();
        else if (act === 'repeat') { if (typeof cycleRepeatMode === 'function') cycleRepeatMode(); }
        else if (act === 'hold') toggleHold();
        else if (act === 'return') backToStage();
        else if (act === 'preview') { const id = stageFileId(); if (id && typeof StagePreview !== 'undefined') StagePreview.previewPlaying(id); }
        else setSize(act);
      });
    }
    const check = (p) => (p === size ? '<span class="sm-check" aria-hidden="true">✓</span>' : '<span class="sm-check" aria-hidden="true"></span>');
    const item = (act, label, sub) => `<button type="button" role="menuitemradio" aria-checked="${act === size}" data-stage-act="${act}">${check(act)}<span class="sm-l">${esc(label)}</span>${sub ? `<span class="sm-s">${esc(sub)}</span>` : ''}</button>`;
    // A bar too narrow for Repeat and Hold has them here instead (StageBarRules.layout).
    const v = typeof StageBarRules !== 'undefined' ? StageBarRules.view(barState()) : null;
    const dropped = bar() && bar().dropped ? bar().dropped() : {};
    const backItem = dropped.back && canGoBack() ? `<button type="button" role="menuitem" data-stage-act="return"><span class="sm-check" aria-hidden="true">↩</span><span class="sm-l">Back to Stage</span><span class="sm-s">where it is playing from</span></button>` : '';
    // Preview goes with Back to Stage (the bar's left side had no room for either).
    const previewItem = dropped.back && v && v.preview && v.preview.show ? `<button type="button" role="menuitem" data-stage-act="preview"><span class="sm-check" aria-hidden="true"></span><span class="sm-l">Preview</span><span class="sm-s">the file on Stage</span></button>` : '';
    const extra = !v ? '' : `${previewItem}${backItem}${dropped.repeat ? `<button type="button" role="menuitem" data-stage-act="repeat"><span class="sm-check"></span><span class="sm-l">${esc(v.repeat.label)}</span><span class="sm-s">click to change</span></button>` : ''}${dropped.hold ? `<button type="button" role="menuitem" data-stage-act="hold"><span class="sm-check" aria-hidden="true">${v.hold.on ? '✓' : ''}</span><span class="sm-l">Hold</span><span class="sm-s">${basic ? 'pause and mute' : 'black and silent'} (H)</span></button>` : ''}`;
    el.innerHTML = basic ? `
      <div class="sm-h">Basic Stage</div>
      <button type="button" role="menuitem" data-stage-act="front"><span class="sm-check"></span><span class="sm-l">Show the picture-in-picture window</span></button>
      <div class="sm-h">Size</div>
      <div class="sm-note">Drag the picture-in-picture window's edge to size it. Sizes need the full Stage (mpv).</div>
      <div class="sm-sep"></div>
      <button type="button" role="menuitem" data-stage-act="close" class="sm-close"><span class="sm-check"></span><span class="sm-l">Close Stage</span><span class="sm-s">plays on here</span></button>` : `
      <div class="sm-h">Stage</div>
      <button type="button" role="menuitem" data-stage-act="front"><span class="sm-check"></span><span class="sm-l">Bring Stage to the front</span></button>
      <div class="sm-h">Size</div>
      ${item('free', 'Free size', 'drag and snap')}
      ${item('720p', '720p', '1280 × 720')}
      ${item('1080p', '1080p', '1920 × 1080')}
      ${item('1440p', '1440p', '2560 × 1440')}
      <div class="sm-sep"></div>
      <button type="button" role="menuitem" data-stage-act="close" class="sm-close"><span class="sm-check"></span><span class="sm-l">Close Stage</span><span class="sm-s">plays on here</span></button>`;
    if (extra) el.insertAdjacentHTML('afterbegin', extra);
    el.hidden = false;
    placeNear(el, 'menu');
    $('stageBarMenu')?.setAttribute('aria-expanded', 'true');
    setTimeout(() => document.addEventListener('pointerdown', menuOutside, true), 0);
    el.querySelector('button')?.focus({ preventScroll: true });
  }

  function menuOutside(e) {
    const el = $('stageMenu');
    if (el && el.contains(e.target)) return;
    // A press on the bar's Stage button: its click closes the menu.
    if ($('stageBarMenu')?.contains(e.target)) return;
    closeMenu();
  }

  function closeMenu() {
    const el = $('stageMenu');
    if (el) el.hidden = true;
    $('stageBarMenu')?.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', menuOutside, true);
    subsMenuClose();
    toyMenuClose();
  }

  /* ── Subtitles on Stage: the bar's CC menu (mpv Stage only) ────────────
     Subtitles are turned on in Settings > Stage > On screen (the Subtitles
     pill). While on, the menu has Every file / Other languages only (the
     same setting as there) and This file: a row shows that track for the
     file on Stage until the file changes (lib/stage/engine.js pickSub), None
     hides them for it. While off, the button is dim and a click says where
     to turn them on, or opens the file's sound tracks when it has more than
     one. The markup is StageSubs.menuHtml (player-lib/stage-subs.js), which
     escapes the track names mpv reports. */

  function subsMenuOpen() { return !!$('stageSubsMenu') && !$('stageSubsMenu').hidden; }

  /** The tracks reported for the file on Stage now (none for an older file). */
  function tracksNow() { return tracks && cur && tracks.key === cur.key ? tracks : null; }

  /**
   * Subtitles on Stage on in Settings: this page's copy of the Stage settings
   * (from the state at open, every sync, and each settings event, so a change
   * in another tab lands here too), else what the last report said.
   */
  function subsSettingOn() {
    if (typeof settings.subsOn === 'boolean') return settings.subsOn;
    const tr = tracksNow();
    return !!(tr && tr.subsOn === true);
  }

  /** How many sound tracks the file on Stage has (the report lists them only when there is more than one). */
  function soundTracks() {
    const tr = tracksNow();
    return tr && Array.isArray(tr.audio) ? tr.audio.length : 0;
  }

  // The file the menu's rows were drawn for: a pick carries its key, and
  // Stage drops a pick that arrives after another file has started.
  let subsMenuKey = null;
  let subsMenuDrawn = '';             // the markup last put in the menu (a poll that changes nothing draws nothing)
  function subsMenuHtml() {
    const tr = tracksNow();
    subsMenuKey = tr ? tr.key : null;
    const g = makeApplies() ? makeFor() : null;
    if (makeApplies() && !g) makeLoad();   // asked once per file; the row comes with the answer
    return StageSubs.menuHtml({ on: subsSettingOn(), for: settings.subsFor, tracks: tr, vault: StageSubs.settingsOf(settings).vault, gen: g ? g.info : null });
  }

  /* ── Make subtitles now (the menu's row for a file Vault has none for) ──
     Asks the server about the file on Stage (its subtitles info) when the
     menu is drawn for it, starts the job on a click, and while a job for it
     runs asks again every 1.5 s, also with the menu closed, so the toast can
     say when they are ready: once the job is over and Stage's tracks report
     lists every track Vault made, in either order. A new file on Stage,
     Stage closing or Vault locking drops the wait (the job carries on). */
  const MAKE_POLL_MS = 1500;
  let make = null;                    // { key, id, info, timer, posting, watching } for one file on Stage
  const makeId = () => { const id = stageFileId(); return Number.isInteger(id) && id > 0 ? id : null; };
  /** mpv Stage, subtitles on with Vault's a source, a video or sound file with an id. */
  function makeApplies() {
    if (!open || basic || locked || !cur || typeof StageSubs === 'undefined') return false;
    const type = cur.row && cur.row.media_type;
    return subsSettingOn() && StageSubs.settingsOf(settings).vault && (type === 'video' || type === 'audio') && makeId() !== null;
  }
  function makeFor() { return make && cur && make.key === cur.key ? make : null; }
  function makeDrop() {
    if (make) clearTimeout(make.timer);
    make = null;
  }
  async function makeInfo(g) {
    try {
      const r = await fetch(`/api/media/${g.id}/subtitles/info`);
      const info = r.ok ? await r.json() : null;
      return info && typeof info === 'object' ? info : null;
    } catch { return null; }
  }
  /** What the server says about the file on Stage now; the row waits for it (a failed ask: no row). */
  async function makeLoad() {
    const id = makeId();
    if (!id || !cur) return;
    if (make && make.key === cur.key && (make.watching || make.posting || make.loading)) return;
    makeDrop();
    const g = { key: cur.key, id, info: null, timer: null, posting: false, watching: false, loading: true };
    make = g;
    const info = await makeInfo(g);
    if (make !== g) return;
    g.loading = false;
    g.info = info;
    if (info && StageSubs.MAKING.includes(info.status)) { g.watching = true; makePoll(g); }
    subsMenuRedraw();
  }
  /** The one poll loop, while a job for this file runs (and until its tracks reach Stage). */
  function makePoll(g) {
    if (g.timer || make !== g) return;
    g.timer = setTimeout(async () => {
      const info = await makeInfo(g);
      g.timer = null;
      if (make !== g || !open || locked || !cur || cur.key !== g.key) return;
      if (info) g.info = info;
      makeDone(g);
      if (make === g && g.watching && StageSubs.MAKING.includes(g.info && g.info.status)) makePoll(g);
      else if (make === g && g.watching && !info) makePoll(g);   // the ask failed: try again
      subsMenuRedraw();
    }, MAKE_POLL_MS);
  }
  /**
   * The end of a job watched here: no speech, failed, or ready once the
   * job is over and the tracks report for this file lists each of Vault's
   * tracks the info names. One toast, once.
   */
  function makeDone(g) {
    if (!g || !g.watching || !g.info || StageSubs.MAKING.includes(g.info.status)) return;
    const st = g.info.status;
    if (st === 'none' || st === 'error') {
      g.watching = false;
      showToast(st === 'none' ? StageSubs.MAKE_WORDS.noSpeech : StageSubs.MAKE_WORDS.failed, st === 'error' ? { type: 'error' } : undefined);
      return;
    }
    const tr = tracksNow();
    if (!tr || tr.key !== g.key) return;
    const refs = new Set((Array.isArray(tr.subs) ? tr.subs : []).map(t => t && String(t.ref)));
    const langs = (Array.isArray(g.info.tracks) ? g.info.tracks : []).map(t => t && t.lang);
    if (!langs.every(l => typeof l === 'string' && refs.has(StageSubs.vaultRef(l)))) return;
    g.watching = false;
    showToast(StageSubs.MAKE_WORDS.ready);
  }
  /** Make subtitles now: start Vault's job for the file on Stage (an active one is reused by the server). */
  async function makeStart(key) {
    const g = makeFor();
    if (!g || g.key !== key || g.posting || g.watching || !makeApplies()) return;
    const id = makeId();
    if (id !== g.id) return;
    g.posting = true;
    let r = null, data = {};
    try {
      r = await fetch(`/api/media/${id}/subtitles/generate`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      data = await r.json().catch(() => ({}));
    } catch {
      g.posting = false;
      if (make === g) showToast('Subtitles could not be started. Check that Vault is still running, then try again.', { type: 'error' });
      return;
    }
    g.posting = false;
    if (make !== g) return;
    if (r.ok) {
      g.info = { ...(g.info || {}), status: StageSubs.MAKING.includes(data && data.status) ? data.status : 'queued', progress: 0, stage: null };
      g.watching = true;
      makePoll(g);
      subsMenuRedraw();
      return;
    }
    // Python missing, the model not downloaded yet, or downloads off: the player's own windows, a retry starting this again.
    if (r.status === 412 && typeof subtitlesHandleGenerateError === 'function'
      && subtitlesHandleGenerateError(r, data, () => makeStart(key))) return;
    showToast(data && typeof data.error === 'string' && data.error ? data.error : 'Subtitles could not be started.', { type: 'error' });
  }

  function subsMenuRedraw() {
    const el = $('stageSubsMenu');
    if (!el || el.hidden || typeof StageSubs === 'undefined') return;
    const html = subsMenuHtml();
    if (html === subsMenuDrawn) { placeNear(el, 'subs'); return; }
    const focused = document.activeElement && el.contains(document.activeElement) ? document.activeElement : null;
    const sel = !focused ? '' : focused.dataset.subsMake !== undefined ? '[data-subs-making]'
      : ['subsFor', 'subsRef', 'subsAudio'].map(k => (focused.dataset[k] ? `[data-${k.replace(/[A-Z]/g, c => `-${c.toLowerCase()}`)}="${focused.dataset[k]}"]` : '')).find(Boolean) || '';
    subsMenuDrawn = html;
    el.innerHTML = html;
    // Keep the keyboard where it was when the menu is drawn again.
    const again = sel ? el.querySelector(sel) : null;
    if (focused) (again || el.querySelector('button'))?.focus({ preventScroll: true });
    placeNear(el, 'subs');
  }

  function subsMenu(e) {
    if (e) e.preventDefault();
    if (!open || basic || locked || typeof StageSubs === 'undefined') return;
    if (subsMenuOpen()) { subsMenuClose(); return; }
    // Off in Settings: say where to turn them on, unless there is a sound track to pick.
    if (!subsSettingOn() && soundTracks() < 2) { showToast(StageSubs.OFF_WORDS); return; }
    closeMenu();
    let el = $('stageSubsMenu');
    if (!el) {
      el = document.createElement('div');
      el.id = 'stageSubsMenu';
      el.className = 'stage-menu stage-subs-menu';
      el.setAttribute('role', 'menu');
      el.setAttribute('aria-label', 'Subtitles on Stage');
      document.body.appendChild(el);
      el.addEventListener('click', (ev) => {
        const b = ev.target.closest('button');
        if (!b || b.getAttribute('aria-disabled') === 'true') return;
        if (b.dataset.subsFor) { setSubsFor(b.dataset.subsFor); return; }
        if (b.dataset.subsMake !== undefined) { const g = makeFor(); if (g) makeStart(g.key); return; }
        const key = subsMenuKey;
        if (b.dataset.subsRef && key) { subsMenuClose(); cmd({ type: 'subs', ref: b.dataset.subsRef, key }); return; }
        if (b.dataset.subsAudio && key) { subsMenuClose(); cmd({ type: 'audio', id: Number(b.dataset.subsAudio), key }); }
      });
    }
    el.hidden = false;
    // Ask the server again on each open (subtitles may have been made or removed elsewhere), unless a job is being watched.
    const g = makeFor();
    if (g && !g.watching && !g.posting) makeDrop();
    subsMenuDrawn = subsMenuHtml();
    el.innerHTML = subsMenuDrawn;
    placeNear(el, 'subs');
    $('stageBarSubs')?.setAttribute('aria-expanded', 'true');
    setTimeout(() => document.addEventListener('pointerdown', subsMenuOutside, true), 0);
    el.querySelector('button')?.focus({ preventScroll: true });
  }

  /** Every file or Other languages only, saved as the Stage setting (the menu stays open to show it took). */
  async function setSubsFor(v) {
    const was = settings.subsFor === 'other' ? 'other' : 'all';
    if (v === was || (v !== 'all' && v !== 'other')) return;
    settings = { ...settings, subsFor: v };
    subsMenuRedraw();
    try {
      const s = await api('/api/stage/settings', { subsFor: v });
      settings = { ...settings, ...s };
    } catch (err) {
      settings = { ...settings, subsFor: was };
      if (typeof showErrorToast === 'function') showErrorToast(err, 'saving the Stage settings');
    }
    subsMenuRedraw();
  }

  function subsMenuOutside(e) {
    const el = $('stageSubsMenu');
    if (el && el.contains(e.target)) return;
    // A press on the bar's CC button: its click closes the menu.
    if ($('stageBarSubs')?.contains(e.target)) return;
    subsMenuClose();
  }

  function subsMenuClose() {
    const el = $('stageSubsMenu');
    if (el) el.hidden = true;
    $('stageBarSubs')?.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', subsMenuOutside, true);
  }

  /* ── Toy on Stage: the bar's toy menu (mpv Stage only) ────────────────
     While mpv Stage plays, the server keeps the toy in step with the beats
     (lib/toys/stage-driver.js) and reports how it is (the 'toy' event, and
     toy in the sync and the state). The bar's toy button shows it; its menu
     saves "Follow the beats on Stage" (toyOn), Strength (toyMin and toyMax,
     on release) and Feel (toyFeel) as Stage settings, and sends Pause the
     toy, Start the toy again and Try again as Stage commands; those values
     reach the player's toy panel through player-lib/toy-link.js (one set of
     values). No toy connected: the button is dim and a click opens the toy
     setup at the top right (player-lib/lovense/lovense-ui.js LovenseUI), or
     says where it is when this page has none. The markup
     is StageToy.menuHtml (player-lib/stage-toy.js), which escapes the toy's
     name. While Stage drives the toy, the player's own toy loop stays quiet
     (toyOwnsDevice, the 'vault:stage-toy' event, lovense-sync.js). */

  const toyRules = () => (typeof StageToy !== 'undefined' ? StageToy : null);

  /** The server's toy report, checked field by field, or null. */
  function takeToy(r) {
    const T = toyRules();
    toy = T ? T.reportOf(r) : null;
    toyOwnerChanged();
  }

  /** Stage drives the toy now: mpv Stage open and the toy neither not set up nor off. */
  function toyOwnsDevice() {
    const T = toyRules();
    return !!(open && !basic && T && T.ownsToy(toy));
  }
  // Said to the page (lovense-sync.js) only when it changes.
  let toyOwned = false;
  function toyOwnerChanged() {
    const now = toyOwnsDevice();
    if (now === toyOwned) return;
    toyOwned = now;
    try { window.dispatchEvent(new CustomEvent('vault:stage-toy', { detail: { owns: now } })); } catch {}
  }

  function toyMenuOpen() { return !!$('stageToyMenu') && !$('stageToyMenu').hidden; }

  let toyMenuDrawn = '';              // the markup last put in the menu (a report that changes nothing draws nothing)
  let toyHeld = false;                // an end of Strength is being dragged: the menu is not drawn again under it
  let toyRedrawLater = false;
  const TOY_RANGE_SAVE_MS = 400;      // Strength by keys: saved once, this long after the last key
  let toyRangeTimer = null;
  let toyRangeSave = null;            // the Strength save waiting for that pause (run at once if the menu closes)
  const toyMenuHtml = () => toyRules().menuHtml({ report: toy, settings, namesHidden: namesHidden() });

  /** Draw the open menu again (a report, a setting, privacy), keeping the keyboard where it was. */
  function toyMenuRedraw() {
    const el = $('stageToyMenu');
    if (!el || el.hidden || !toyRules()) return;
    // Stage closed, Basic, or the toy no longer set up: nothing to show here.
    if (!open || basic || !toy || toy.state === 'nosetup') { toyMenuClose(); return; }
    if (toyHeld) { toyRedrawLater = true; return; }
    toyRedrawLater = false;
    const html = toyMenuHtml();
    if (html === toyMenuDrawn) { placeNear(el, 'toy'); return; }
    const focused = document.activeElement && el.contains(document.activeElement) ? document.activeElement : null;
    const d = (focused && focused.dataset) || {};
    const sel = d.toyAct === 'pause' || d.toyAct === 'resume' ? '[data-toy-act="pause"], [data-toy-act="resume"]'
      : d.toyAct ? `[data-toy-act="${d.toyAct}"]` : d.toyFeel ? `[data-toy-feel="${d.toyFeel}"]`
        : d.toyRange ? `[data-toy-range="${d.toyRange}"]` : '';
    toyMenuDrawn = html;
    el.innerHTML = html;
    const again = sel ? el.querySelector(sel) : null;
    if (focused) (again && !again.disabled ? again : el.querySelector('button:not([disabled])'))?.focus({ preventScroll: true });
    placeNear(el, 'toy');
  }

  function toyMenu(e) {
    if (e) e.preventDefault();
    const T = toyRules();
    if (!open || basic || locked || !T || !toy) return;
    if (toyMenuOpen()) { toyMenuClose(); return; }
    if (toy.state === 'nosetup') {
      // Connecting is done at the top right: open it there, or say where it is.
      const ui = typeof LovenseUI !== 'undefined' && LovenseUI && typeof LovenseUI.openPanel === 'function' ? LovenseUI : null;
      if (!(ui && (typeof ui.available !== 'function' || ui.available()) && ui.openPanel() !== false)) showToast(T.WORDS.noSetup);
      return;
    }
    closeMenu();
    let el = $('stageToyMenu');
    if (!el) {
      el = document.createElement('div');
      el.id = 'stageToyMenu';
      el.className = 'stage-menu stage-toy-menu';
      el.setAttribute('role', 'menu');
      el.setAttribute('aria-label', T.WORDS.title);
      document.body.appendChild(el);
      el.addEventListener('click', (ev) => {
        const b = ev.target.closest('button');
        if (!b || b.disabled || b.getAttribute('aria-disabled') === 'true') return;
        const act = b.dataset.toyAct;
        if (act === 'follow') { setToy({ toyOn: settings.toyOn !== true }); return; }
        if (act === 'pause' || act === 'resume') { cmd({ type: 'toy', pause: act === 'pause' }); return; }
        if (act === 'retry') { cmd({ type: 'toy', retry: true }); return; }
        const feel = b.dataset.toyFeel;
        if ((feel === 'energy' || feel === 'pulse') && feel !== toyRules().settingsOf(settings).feel) setToy({ toyFeel: feel });
      });
      // Strength: each end moves on its own and never passes the other; saved on release.
      el.addEventListener('input', (ev) => {
        const t = ev.target;
        if (!t || !t.dataset || !t.dataset.toyRange) return;
        toyHeld = true;
        toyRules().rangeSync(t.closest('[data-toy-range-box]'), t.dataset.toyRange);
      });
      // A change comes on each release and on each arrow key (and each repeat of
      // one held down): saved once things rest (TOY_RANGE_SAVE_MS), the menu
      // not drawn again under the keyboard meanwhile.
      el.addEventListener('change', (ev) => {
        const t = ev.target;
        if (!t || !t.dataset || !t.dataset.toyRange) return;
        toyHeld = true;
        const box = t.closest('[data-toy-range-box]');
        const which = t.dataset.toyRange;
        toyRules().rangeSync(box, which);
        clearTimeout(toyRangeTimer);
        toyRangeSave = () => {
          toyRangeSave = null;
          toyHeld = false;
          const v = toyRules().rangeSync(box, which);
          const st = toyRules().settingsOf(settings);
          if (v.min !== st.min || v.max !== st.max) setToy({ toyMin: v.min, toyMax: v.max });
          else if (toyRedrawLater) toyMenuRedraw();
        };
        toyRangeTimer = setTimeout(() => { if (toyRangeSave) toyRangeSave(); }, TOY_RANGE_SAVE_MS);
      });
    }
    el.hidden = false;
    toyHeld = false;
    toyMenuDrawn = toyMenuHtml();
    el.innerHTML = toyMenuDrawn;
    placeNear(el, 'toy');
    $('stageBarToy')?.setAttribute('aria-expanded', 'true');
    setTimeout(() => document.addEventListener('pointerdown', toyMenuOutside, true), 0);
    el.querySelector('button:not([disabled])')?.focus({ preventScroll: true });
  }

  /** Save toy settings from the menu: at once on the page, taken back if the server says no. */
  async function setToy(patch) {
    const was = {};
    for (const k of Object.keys(patch)) was[k] = settings[k];
    settings = { ...settings, ...patch };
    paint();
    toyMenuRedraw();
    try {
      const s = await api('/api/stage/settings', patch);
      settings = { ...settings, ...s };
      // Settings › Stage, if drawn on this page, shows it too.
      const heard = {};
      for (const k of Object.keys(patch)) heard[k] = settings[k];
      if (typeof stageSettingsHeard === 'function') stageSettingsHeard(heard);
    } catch (err) {
      settings = { ...settings, ...was };
      if (typeof showErrorToast === 'function') showErrorToast(err, 'saving the Stage settings');
    }
    paint();
    toyMenuRedraw();
  }

  function toyMenuOutside(e) {
    const el = $('stageToyMenu');
    if (el && el.contains(e.target)) return;
    // A press on the bar's toy button: its click closes the menu.
    if ($('stageBarToy')?.contains(e.target)) return;
    toyMenuClose();
  }

  function toyMenuClose() {
    clearTimeout(toyRangeTimer);
    if (toyRangeSave) toyRangeSave();     // a Strength change still waiting: saved, not lost
    const el = $('stageToyMenu');
    if (el) el.hidden = true;
    toyHeld = false;
    toyRedrawLater = false;
    $('stageBarToy')?.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', toyMenuOutside, true);
  }

  /**
   * Above the Stage bar, lined up with the right end of its button (the menu)
   * or of the bar (the tips). Without the bar: above the mini player (below
   * it when it sits at the top), lined up with its outer edge.
   */
  function placeNear(el, kind) {
    const de = document.documentElement;
    const vw = de.clientWidth || window.innerWidth;
    const vh = de.clientHeight || window.innerHeight;
    const gap = 8;
    const w = Math.min(el.offsetWidth || 300, vw - 2 * gap);
    const a = bar() && bar().anchorRect(kind);
    if (a) {
      el.style.left = `${Math.max(gap, Math.min(vw - w - gap, a.right - w))}px`;
      el.style.top = `${Math.max(gap, a.top - gap - el.offsetHeight)}px`;
      return;
    }
    const mini = $('miniPlayer');
    if (!mini) return;
    const r = mini.getBoundingClientRect();
    const right = r.left + r.width / 2 > vw / 2;
    el.style.left = `${Math.max(gap, Math.min(vw - w - gap, right ? r.right - w : r.left))}px`;
    const h = el.offsetHeight;
    const up = r.top - gap - h >= gap || r.top > vh - r.bottom;
    el.style.top = `${up ? Math.max(gap, r.top - gap - h) : Math.min(vh - h - gap, r.bottom + gap)}px`;
  }

  /* ── First-time tips ──────────────────────────────────────────────── */

  function tipsOpen() { return !!$('stageTips') && !$('stageTips').hidden; }

  function showTips() {
    let el = $('stageTips');
    if (!el) {
      el = document.createElement('div');
      el.id = 'stageTips';
      el.className = 'stage-tips';
      el.setAttribute('role', 'dialog');
      el.setAttribute('aria-label', 'Stage is open');
      document.body.appendChild(el);
      el.addEventListener('click', (ev) => {
        if (ev.target.closest('[data-tips]')) hideTips();
      });
    }
    const name = esc(settings.windowName || 'Vault Stage');
    el.innerHTML = basic ? `
      <div class="st-head"><b>Stage is open (Basic)</b><button type="button" class="st-x" data-tips="close" aria-label="Close">${glyph('✕', 'close')}</button></div>
      <ol class="st-list">
        <li>In Discord, start a screen share and pick the browser's window named <b>Picture in picture</b>.</li>
        <li>It shows the address and its controls while the mouse is over it, so keep the mouse away from it.</li>
        <li>Basic Stage plays videos only, and Hold pauses and mutes (it can't go black). Run everything from the Stage bar.</li>
        <li>For the full Stage (its own window, pictures, a black Hold, sizes), install mpv, the free player from mpv.io.</li>
      </ol>
      <div class="st-acts"><button type="button" class="st-btn st-pri" data-tips="ok">Got it</button></div>` : `
      <div class="st-head"><b>Stage is open</b><button type="button" class="st-x" data-tips="close" aria-label="Close">${glyph('✕', 'close')}</button></div>
      <ol class="st-list">
        <li>In Discord, start a screen share and pick the window named <b>${name}</b>.</li>
        <li>Turn on sound in Discord's share options.</li>
        <li>Stage plays in mpv, its own window, so Discord picks up Stage's sound, not your browser's.</li>
        <li>Run everything from the Stage bar. ${settings.muteVault !== false ? 'Vault’s own sound is muted while Stage is open.' : 'Vault’s own sound stays on (Settings › Stage).'}</li>
      </ol>
      <div class="st-acts"><button type="button" class="st-btn st-pri" data-tips="ok">Got it</button></div>`;
    el.hidden = false;
    requestAnimationFrame(() => placeNear(el, 'tips'));
  }

  function hideTips() { const el = $('stageTips'); if (el) el.hidden = true; }

  /**
   * The tips show once: the first open of Stage with the setting on shows
   * them and turns the setting off there and then (dismissed or not), so the
   * next open, a reload or another tab does not show them again. Settings ›
   * Stage turns it back on for one more time. A save that fails only means
   * they show once more. True when they showed.
   */
  function tipsOnce() {
    if (!settings.tips) return false;
    settings.tips = false;
    showTips();
    api('/api/stage/settings', { tips: false }).then(() => {
      // Settings › Stage, if drawn on this page, shows the switch off.
      if (typeof stageSettingsHeard === 'function') stageSettingsHeard({ tips: false });
    }).catch(() => {});
    return true;
  }

  window.addEventListener('resize', () => {
    if (menuOpen()) placeNear($('stageMenu'), 'menu');
    if (subsMenuOpen()) placeNear($('stageSubsMenu'), 'subs');
    if (toyMenuOpen()) placeNear($('stageToyMenu'), 'toy');
    if (tipsOpen()) placeNear($('stageTips'), 'tips');
  });

  /* ── Basic Stage: the browser's picture-in-picture (no mpv) ────────── */

  let basic = false;
  let basicHold = null;               // while held: { wasPlaying, muted }
  let basicListStart = false;         // Play on Stage started a list: its first file may be passed over too
  let listStartTimer = null;
  function markListStart() {
    basicListStart = true;
    clearTimeout(listStartTimer);
    listStartTimer = setTimeout(() => { basicListStart = false; }, 5000);
  }
  const BASIC_LOCK_KEY = 'vault-stage-basic-locked';

  /**
   * Basic when Settings › Stage says so, or mpv is not found: the server's
   * answer from just now (refreshState). If the server could not be asked,
   * what this page last heard decides (Basic if it never heard), and an mpv
   * open then fails with "Could not reach Vault".
   */
  function wantBasic() {
    if (mpv && mpv.choice) return mpv.choice === 'basic';
    return StageRules.playerChoice({ setting: settings.player, mpvFound: !!(mpv && mpv.found) }) === 'basic';
  }

  const basicEl = () => document.querySelector('#miniPlayerMedia video');
  const pipCarrying = () => typeof miniPipCarrying === 'function' && miniPipCarrying();

  function startBasic({ then = null } = {}) {
    const local = then ? null : localPlayback();
    // Sound or a picture in the mini player would go on playing under the
    // Stage bar, out of reach: it stops (before Basic is on, so it is not
    // a close of Stage).
    if (local && local.mediaData.media_type !== 'video' && local.miniOn) stopLocal(local);
    basic = true;
    open = true;
    basicHold = null;
    pipClosed = false;
    document.body.classList.add('stage-basic');
    // A video already playing goes on in Stage: the set log's first file.
    const playingEl = basicEl();
    logFresh = false;
    if (playingEl && !playingEl.paused && local && local.mediaData.media_type === 'video') {
      logSrc = playingEl.currentSrc || '';
      logBasicStart();
    }
    if (local && local.mediaData.media_type !== 'video') {
      showToast('Basic Stage plays videos only. Play a video to show it there.');
    } else if (local && local.overlayOn) {
      minimizePlayer();
    }
    if (then) { markListStart(); then(); }
    basicSettle();
    // The tips say it is open; without them, a toast does.
    if (!tipsOnce() && !local && !then) showToast('Stage is open (Basic). Play a video to show it there.');
  }

  /** The video is in the mini player (hidden under the Stage bar) and in picture-in-picture. */
  function basicSettle() {
    if (!basic) return;
    const overlay = $('mediaPlayerOverlay');
    if (overlay && overlay.classList.contains('active') && currentMediaState.type === 'video') minimizePlayer();
    paintBasic();
    pipWhenReady();
  }

  function paintBasic() {
    if (!basic) return;
    syncBar();
  }

  // Basic Stage's clock is the mini player's own video: the bar follows it.
  for (const ev of ['timeupdate', 'durationchange', 'play', 'pause', 'ended', 'volumechange', 'loadedmetadata', 'emptied']) {
    document.addEventListener(ev, (e) => { if (basic && e.target === basicEl()) paint(); }, true);
  }

  /** Into picture-in-picture once the video knows its size (the browser asks for that). */
  function pipWhenReady() {
    const el = basicEl();
    if (!basic || !el || document.pictureInPictureElement === el || pipCarrying()) return;
    if (!document.pictureInPictureEnabled || typeof el.requestPictureInPicture !== 'function') {
      showToast('This browser has no picture-in-picture, so Basic Stage cannot show. The full Stage needs mpv (Settings › Stage).');
      return;
    }
    const go = () => {
      if (!basic || basicEl() !== el || document.pictureInPictureElement === el) return;
      el.requestPictureInPicture().catch(() => {
        // Asked without a click (the next file, this tab in the background):
        // the bar's Picture-in-picture closed button is the way back then.
        if (pipClosed) { paintBasic(); return; }
        showToast('Press the picture on the Stage bar to show Stage.');
      });
    };
    if (el.readyState >= 1) go();
    else el.addEventListener('loadedmetadata', go, { once: true });
  }

  /**
   * The queue asks (player-core.js nextPlayableIndex): does Basic Stage pass
   * over a file of this type? Pure apart from basic.
   */
  function passOver(mediaType) {
    return basic && !StageRules.basicPlays(mediaType);
  }

  /** The queue walked past these on Basic Stage (names said, nothing opened); end: nothing playable was left. */
  function notePassed(rows, { end = false } = {}) {
    if (!basic) return;
    const list = (rows || []).filter(Boolean);
    if (list.length === 1) showToast(`Skipped “${nameOf(list[0])}”: Basic Stage plays videos only.`);
    else if (list.length > 1) showToast(`Skipped ${list.length} files: Basic Stage plays videos only.`);
    if (end) showToast('Nothing more that Basic Stage can play.');
  }

  /** playMedia while Basic Stage is open: videos play in the mini player (and its window). */
  function basicIntercept(mediaData, opts) {
    const o = opts || {};
    const type = mediaData && mediaData.media_type;
    const listStart = basicListStart;
    basicListStart = false;
    // This file's own row (by id, else by path): never the file playing now.
    const lib = typeof Library !== 'undefined' ? Library : null;
    const known = (mediaData && mediaData.id && lib && lib.row && lib.row(Number(mediaData.id)))
      || (mediaData && mediaData.filepath && lib && lib.rowByPath && lib.rowByPath(mediaData.filepath)) || mediaData;
    const dead = type === 'video' && typeof isKnownBadMedia === 'function' && isKnownBadMedia(known);
    if (dead && !(listStart || o.source === 'auto' || o.fromUpNext)) {
      showToast(`Skipped “${nameOf(mediaData)}”: it can’t be played here.`);
      return true;
    }
    if (!StageRules.basicPlays(type) || dead) {
      if (listStart && typeof getCurrentMediaIndex === 'function' && typeof queueNav === 'function') {
        // Play on Stage's list starts with something Basic cannot show: on to its first video.
        const from = getCurrentMediaIndex(mediaData.filepath);
        // A video that cannot play here is named for what it is, not as "videos only".
        if (dead) showToast(`Skipped “${nameOf(mediaData)}”: it can’t be played here.`);
        const passed = dead ? [] : [mediaData];
        queueNav(async () => {
          const i = await nextPlayableIndex(from, 1, passed);
          notePassed(passed, { end: i === -1 });
          if (i !== -1) await playIndexHandsFree(i);
        });
        return true;
      }
      showToast(dead ? `Skipped “${nameOf(mediaData)}”: it can’t be played here.`
        : o.source === 'auto' || o.fromUpNext
        ? `Skipped “${nameOf(mediaData)}”: Basic Stage plays videos only.`
        : 'Basic Stage plays videos only. Close Stage to open this here.');
      return true;
    }
    if (basicHold) {
      const el = basicEl();
      if (el) el.muted = basicHold.muted;
      basicHold = null;
    }
    // Stays in the mini player (and so in its picture-in-picture window), even when picked from the library.
    if (opts) opts.stayMini = true;
    setTimeout(basicSettle, 0);
    return false;
  }

  /**
   * A video failed while Basic Stage is open (player-core.js
   * handleMediaError): step over it the way the queue was going (Previous
   * goes back past it), say so, and keep the picture-in-picture window,
   * which stays on the file before until the next one loads. Nothing left
   * to play: Stage closes as the mini player does. True when handled.
   */
  function basicMediaFailed(dead) {
    if (!basic) return false;
    // Known now: the queue walks past it from here on (Previous included).
    const row = dead && dead.id && typeof Library !== 'undefined' && Library.row ? Library.row(dead.id) : null;
    if (row) row.playback_failed = 1;
    if (dead) dead.playback_failed = 1;
    const back = typeof lastQueueDir !== 'undefined' && lastQueueDir === 'prev' && typeof lastPlaySource !== 'undefined' && lastPlaySource === 'auto';
    const said = `Skipped “${nameOf(dead)}”: it can’t be played here.`;
    const move = back && typeof queueNav === 'function' && typeof queueMove === 'function'
      ? queueNav(() => queueMove('prev', false))
      : (typeof playNextMediaOrWrap === 'function' ? playNextMediaOrWrap() : Promise.resolve(false));
    // The next file not loading (or the move hanging) is not the end: it is
    // tried again shortly (player-core.js autoAdvance), Stage stays open.
    const later = () => { if (basic && typeof autoAdvance === 'function') autoAdvance(1); };
    Promise.resolve(move).then((moved) => {
      if (moved === 'stopped') { later(); return; }
      if (moved) {
        if (typeof noteSkippedThisSession === 'function') noteSkippedThisSession(dead, 'it can’t be played here');
        showToast(said);
      } else {
        showToast(`${said} Nothing more that Basic Stage can play.`);
        if (typeof closeMediaPlayer === 'function') closeMediaPlayer();
      }
    }, later);
    return true;
  }

  function basicToggleHold() {
    const el = basicEl();
    if (basicHold) {
      const h = basicHold;
      basicHold = null;
      if (el) {
        el.muted = h.muted;
        if (h.wasPlaying) el.play().catch(() => {});
      }
    } else {
      basicHold = { wasPlaying: !!el && !el.paused, muted: !!el && el.muted };
      if (el) { try { el.pause(); el.muted = true; } catch {} }
    }
    paintBasic();
  }

  function basicKey(e) {
    if (e.key === 'Escape') {
      if (menuOpen()) { closeMenu(); return true; }
      if (tipsOpen()) { hideTips(); return true; }
      return true;                    // Esc never closes Stage by accident
    }
    if (e.key === 'q' || e.key === 'Q') return true;
    if ((e.key === 'h' || e.key === 'H') && !e.ctrlKey && !e.altKey && !e.metaKey) { basicToggleHold(); return true; }
    return false;
  }

  /** Close Basic Stage: picture-in-picture goes, the mini player plays on at the same spot. */
  function closeBasic({ how = 'closed' } = {}) {
    if (!basic) return;
    // Stage closed: the set ends (locked: the server pauses it by itself).
    if (how !== 'lock') logBasic('closed');
    logFresh = false;
    logSrc = '';
    basic = false;
    open = false;
    pipClosed = false;
    forgetSource();
    const el = basicEl();
    if (basicHold && el) el.muted = basicHold.muted;
    basicHold = null;
    document.body.classList.remove('stage-basic');
    hideTips();
    closeMenu();
    if (typeof UpNext !== 'undefined' && UpNext.closePopover) UpNext.closePopover();
    try { if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {}); } catch {}
    // The bar goes and the mini player is back where it was.
    syncBar();
    if (how === 'lock') return;
    if (how === 'mini') { showToast('Stage closed.'); return; }
    const words = how === 'pip' ? 'Stage closed (its window was closed)' : 'Stage closed';
    if (el && !el.paused) showToast(`${words}. Playing here from ${fmt(el.currentTime || 0)}.`);
    else if (el) showToast(`${words}. Paused here at ${fmt(el.currentTime || 0)}.`);
    else showToast(`${words}.`);
  }

  // The picture-in-picture window closed (its own close button, the browser
  // dropping it): Stage stays open and the video plays on in the page, so the
  // bar says so ("Not showing") with a button that opens the window again
  // (the browser wants a click for that). It never just closes: with one
  // element for every file (playMedia reuseEl) the window has no reason to
  // go, and when it does, closing Stage under a stream would be worse.
  // leavepictureinpicture fires on the element, which may already be out of
  // the page then, so each element that enters picture-in-picture is
  // watched itself.
  let pipClosed = false;
  function pipLeft() {
    setTimeout(() => {
      if (!basic || document.pictureInPictureElement || pipCarrying()) return;
      if (!pipClosed) {
        pipClosed = true;
        showToast('The picture-in-picture window closed, so Stage is not showing. Press “Picture-in-picture closed” on the Stage bar to show it again.');
      }
      paintBasic();
    }, 400);
  }
  document.addEventListener('enterpictureinpicture', (e) => {
    const el = e.target;
    if (basic && el === basicEl()) { pipClosed = false; paintBasic(); }
    if (!el || el._stageWatched) return;
    el._stageWatched = true;
    el.addEventListener('leavepictureinpicture', () => { el._stageWatched = false; pipLeft(); }, { once: true });
  }, true);

  /* ── The set log (lib/stage/setlog.js): Basic Stage plays in this page,
        so the page tells the server what plays. mpv Stage needs none of
        this: the server hears it from mpv. ─────────────────────────────── */

  let logFresh = false;       // a new file went into the video: its first 'playing' starts a log entry
  let logBeatAt = 0;
  // background: a timed report (the beat), not the user being there, so it
  // never holds off auto-lock. keepalive: still sent as the page goes.
  function logBasic(state, extra, { background = false, keepalive = false } = {}) {
    logBeatAt = Date.now();
    const headers = { 'Content-Type': 'application/json' };
    if (background) headers['X-Vault-Background'] = '1';
    try {
      fetch('/api/stage/setlog/basic', { method: 'POST', headers, keepalive, body: JSON.stringify({ state, ...(extra || {}) }) }).catch(() => {});
    } catch {}
  }
  // The server takes a Basic file as stopped when the page goes quiet
  // (closed, reloaded, crashed), so the page says it is still there:
  // while playing on the video's own clock (it runs in a background tab),
  // and a slower timer for a paused file.
  const LOG_BEAT_MS = 20000;
  const logBeat = () => { if (basic && Date.now() - logBeatAt >= LOG_BEAT_MS) logBasic('beat', null, { background: true }); };
  const logBeatTimer = setInterval(logBeat, LOG_BEAT_MS);
  if (logBeatTimer && logBeatTimer.unref) logBeatTimer.unref();
  document.addEventListener('timeupdate', (e) => { if (isBasicEl(e)) logBeat(); }, true);
  // The page going away (a reload, the tab closed): Basic's file has stopped.
  if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('pagehide', () => { if (basic) logBasic('stopped', null, { background: true, keepalive: true }); });
  }
  function logBasicStart() {
    const r = basicRow();
    // What the video plays says which file it is (its row may still be on
    // its way, for a file this page has not loaded yet); else the row.
    const el = basicEl();
    const m = el && /\/(?:media|stream)\/(\d+)(?:[/?#]|$)/.exec(el.currentSrc || '');
    let id = m ? Number(m[1]) : (r && Number(r.id));
    if (!(Number.isInteger(id) && id > 0)) id = Number(currentMediaState.playbackMediaId);
    // The server names it from the library; the page's name is the fallback.
    if (Number.isInteger(id) && id > 0) logBasic('start', { id, title: r && Number(r.id) === id && typeof r.filename === 'string' ? r.filename.slice(0, 1024) : '' });
  }
  const isBasicEl = (e) => basic && e.target === basicEl();
  let logSrc = '';            // the source of the file logged last: another one is a new file
  // A new element may load before it is in the mini player, so any media
  // element loading counts, and a different source counts too.
  document.addEventListener('loadstart', (e) => {
    const t = e.target;
    if (!basic || !t || typeof t.play !== 'function') return;
    if (t === basicEl() || !t.isConnected || (t.closest && t.closest('#miniPlayerMedia'))) logFresh = true;
  }, true);
  document.addEventListener('playing', (e) => {
    if (!isBasicEl(e)) return;
    const src = e.target.currentSrc || '';
    if (logFresh || src !== logSrc) { logFresh = false; logSrc = src; logBasicStart(); } else logBasic('playing');
  }, true);
  document.addEventListener('pause', (e) => { if (isBasicEl(e) && !e.target.ended) logBasic('paused'); }, true);
  // Ended: the entry ends, and playing it again (same video, same file) is a new one.
  document.addEventListener('ended', (e) => { if (isBasicEl(e)) { logFresh = true; logBasic('stopped'); } }, true);

  // Play pressed while Held: Hold ends and the sound comes back.
  document.addEventListener('play', (e) => {
    if (!basic || !basicHold || e.target !== basicEl()) return;
    e.target.muted = basicHold.muted;
    basicHold = null;
    paintBasic();
  }, true);

  /** The mini player is closing under Basic Stage (closed, a file that failed for good, the playing file trashed): Stage closes. */
  function miniClosing() {
    if (!basic) return;
    closeBasic({ how: 'mini' });
  }

  /**
   * Vault is locking (vault-ui.js haltAllPlayback): out of picture-in-picture
   * and paused at once, so no picture is left on screen. Nothing reopens by
   * itself after the unlock (picture-in-picture needs a click).
   */
  function lockStop() {
    if (!basic) return;
    const el = basicEl();
    if (el) { try { el.pause(); } catch {} }
    try { sessionStorage.setItem(BASIC_LOCK_KEY, '1'); } catch {}
    closeBasic({ how: 'lock' });
  }

  /* ── Privacy mode: file names hidden ──────────────────────────────── */

  // Files are sent without a name while Vault hides file names (itemFor).
  // Turning that on or off while Stage plays tells Stage at once (it drops
  // the names it holds, and a name on screen goes), and the files lined up
  // there are sent again, with or without their names.
  let sentHideNames = null;
  const namesHidden = () => document.body.classList.contains('pm-names');
  function syncPrivacy() {
    const on = namesHidden();
    if (on === sentHideNames) return;
    sentHideNames = on;
    cmd({ type: 'privacy', hideNames: on });
  }
  function privacyChanged() {
    if (!open) return;
    // Basic Stage has no server session: nothing to send, its names are this
    // page's. The bar shows the name either way, so it is drawn again.
    if (!basic) {
      syncPrivacy();
      if (cur) sendUpcoming();
    }
    paint();
    toyMenuRedraw();          // the toy is called Toy at once, before the server says so
  }
  if (typeof MutationObserver === 'function') {
    // From the state at load: a class change that is not about privacy (Basic
    // Stage dressing the page, say) is not a privacy change.
    let was = namesHidden();
    new MutationObserver(() => {
      const now = namesHidden();
      if (now === was) return;
      was = now;
      privacyChanged();
    }).observe(document.body, { attributes: true, attributeFilter: ['class'] });
  }

  /* ── Changes here that change what comes next ─────────────────────── */

  function upNextChanged() {
    paint();                          // the bar's Up next count
    if (open && cur && !basic) sendUpcoming();
  }
  function repeatChanged() {
    if (basic) { paint(); return; }
    if (open && cur) { paint(); sendUpcoming(); }
  }
  // The list Stage plays is the grid on screen and the grid's order changed
  // (a Flow shape or Place tagged files, a drag, a filter): what Stage lines
  // up next follows it, as Next and Previous do (they read the grid itself).
  window.addEventListener('vault:results-changed', () => {
    // queueList() null: Stage plays the grid itself (not a list kept from another view).
    if (open && cur && !basic && !queueList()) sendUpcoming();
  });
  // A file skipped or unskipped (collection-skips.js) in the list Stage plays:
  // what it lines up next and the bar's count follow.
  window.addEventListener('vault:skips-changed', (e) => {
    const cid = e.detail && e.detail.cid;
    if (source && source.cid === cid) source.skips = skipsNow(cid);
    if (!stageOn()) return;
    paint();
    if (open && cur && !basic) sendUpcoming();
  });

  // Keep the loading note and the picture countdown moving even with no reports.
  setInterval(() => { if (remoteShown || basic) paint(); }, 1000);
  // A seek from the bar (the proxy's clock moves at once).
  proxy.addEventListener('timeupdate', () => paint());

  /* ── Boot: Stage may already be open (this page reloaded, or unlocked) ── */

  async function boot() {
    let lockedOut = false;
    try { lockedOut = sessionStorage.getItem(BASIC_LOCK_KEY) === '1'; sessionStorage.removeItem(BASIC_LOCK_KEY); } catch {}
    if (lockedOut) showToast('Basic Stage closed when Vault locked. Press the Stage button to show it again.');
    const s = await refreshState();
    if (s && s.open) { open = true; connect(); }
  }
  window.addEventListener('vault:library-loaded', () => { if (!es) boot(); }, { once: false });
  boot();

  return {
    proxy, intercept, on: () => open && remoteShown, isOpen: () => open, basicOn: () => basic, lockStop, passOver, notePassed, miniClosing, basicMediaFailed,
    openStage, openFromPlayer, playCollectionOnStage, stageButton, closeStage, closeStageAndStop, menu, subsMenu, toyMenu, toyOwnsDevice, front, setSize,
    toggleHold, setVolume, toggleMute, paintVolume: paint, key, hideRemote, rateFave, rateSet,
    upNextChanged, repeatChanged, showTips,
    queueList, fileOpened, backToStage, countText, playsInText, knownBad,
    /** The id of the file on Stage now, or null (the Flow chart's playhead reads proxy for its time). */
    currentId: () => (cur && cur.row ? cur.row.id : null),
    /** Where Stage plays from: { cid } (a collection), { cid: null } (the Library tab), or null (not known). */
    playingFrom: () => (stageOn() && source && source.kind ? { cid: source.kind === 'collection' ? source.cid : null } : null),
    _state: () => ({ open, basic, basicHold: !!basicHold, remoteShown, mpv, cur: cur && { key: cur.key, id: cur.row && cur.row.id }, t, d, paused, hold, finished, volume, muted, note: note && note.text }),
  };
})();
