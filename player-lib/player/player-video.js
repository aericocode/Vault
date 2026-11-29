// =========================================================================
// PLAYER VIDEO - Video player rendering and controls
// =========================================================================

/**
 * reuse: an existing <video> to play this file in instead of a new one
 * (Basic Stage's element, which holds the picture-in-picture window:
 * playMedia). It stays where it is; its listeners from the file before
 * are taken off first, so nothing (an 'ended' moving the queue on) runs
 * twice, and its sound keeps the volume boost it already has.
 */
function renderVideoPlayer(content, controlsContainer, fileUrl, filepath, filename, hasPrev, hasNext, { reuse = null } = {}) {
  let video;
  if (reuse) {
    video = reuse;
    _unbindVideoPlayer(video);
    delete video.dataset.maximizeAt;
    delete video.dataset.maximizePaused;
    content.innerHTML = '';
  } else {
    content.innerHTML = `
    <video id="mediaVideo">
      Your browser doesn't support video playback.
    </video>
  `;
    video = document.getElementById('mediaVideo');
  }
  bindMediaError(video, filepath);

  // Kept for the gear menu's own redraws (player-modern.js).
  currentMediaState.videoCtl = { filepath, filename, hasPrev, hasNext };
  controlsContainer.innerHTML = videoControlsHtml(currentMediaState.videoCtl);

  currentMediaState.element = video;

  // Repeat preference (A-B loop takes over while active)
  video.loop = typeof isRepeatOne === 'function' ? isRepeatOne() : false;

  // Subtitles (3-state CC toggle resolves which track, if any)
  if (typeof applySubtitlesFor === 'function' && currentMediaState.currentMediaData) {
    applySubtitlesFor(currentMediaState.currentMediaData);
  }

  // Setup Web Audio API for volume boost
  setupAudioBoost(video);

  // Apply saved volume (savedVolume is slider position, needs curve)
  const max = currentMediaState.gainNode ? 1.5 : 1;
  applyVolume(sliderToVolume(savedVolume, max));   // also carries the mute flag over
  updateVolumeDisplay(playerIsSilent() ? 0 : savedVolume, max);

  // Playback speed is a session preference, not a per-file one — the freshly
  // rendered chrome always says "1x", so re-apply and re-label it here.
  applySpeedTo(video);
  updateSpeedDisplay();
  attachTailWatchdog(video);

  // Kept on the element, so a file loaded into it later (reuse) takes them off.
  const handlers = {
    loadedmetadata: () => {
      updateTotalTimeLabel();
      // Init AB loop overlay (needed if loop was somehow preserved)
      if (typeof updateAbLoopOverlay === 'function') updateAbLoopOverlay();
    },
    timeupdate: () => {
      const progressBar = document.getElementById('videoProgressBar');
      const currentTimeEl = document.getElementById('currentTime');
      if (progressBar) {
        const progress = (video.currentTime / video.duration) * 100;
        progressBar.style.width = progress + '%';
      }
      if (currentTimeEl) {
        // formatDuration(0/NaN) returns '' — keep the label readable while
        // the stream is still at 0:00 (or stalled)
        currentTimeEl.textContent = formatDuration(video.currentTime) || '0:00';
      }
      updateTotalTimeLabel();
      // The Modern dock's song segments and knob
      if (typeof ModernDock !== 'undefined') ModernDock.update();
      // AB loop check
      if (typeof checkAbLoop === 'function') {
        checkAbLoop(video);
      }
    },
    play: () => {
      syncPlayPauseButton();
      // Playback resuming has to re-arm the idle hide: the chrome now stays put
      // while paused, so without this a pause-then-play from the native element
      // or from autoplay would leave the bar up for good.
      if (typeof scheduleHideControls === 'function') scheduleHideControls();
    },
    pause: () => {
      syncPlayPauseButton();
    },
    ended: () => {
      syncPlayPauseButton();
      if (typeof autoAdvanceOnEnded === 'function') autoAdvanceOnEnded();
    },
  };
  for (const [ev, fn] of Object.entries(handlers)) video.addEventListener(ev, fn);
  video._vpHandlers = handlers;

  video.addEventListener('click', handleVideoClick);
  video.addEventListener('dblclick', handleVideoDoubleClick);

  wireVideoControls();

  // The source comes from the server's playback decision (native file, or an
  // HLS playlist FFmpeg fills in on demand), so it is set asynchronously —
  // hence no src attribute above. Everything else about the element was set up
  // before this point and does not care where the bytes come from.
  attachPlaybackSource(
    video,
    currentMediaState.playbackMediaId || null,
    filepath,
    fileUrl,
  );
}

/** Take renderVideoPlayer's own listeners off an element that plays another file next. */
function _unbindVideoPlayer(video) {
  const h = video && video._vpHandlers;
  if (!h) return;
  for (const [ev, fn] of Object.entries(h)) video.removeEventListener(ev, fn);
  delete video._vpHandlers;
}

/**
 * The controls for the video on screen: the top bar and dock
 * (player-modern.js). They carry the ids the rest of the player drives
 * (time, play, speed, volume, A-B, repeat, CC).
 * @param {{filepath:string, filename:string, hasPrev:boolean, hasNext:boolean}} ctl
 */
function videoControlsHtml(ctl) {
  return modernVideoControlsHtml(ctl);
}

/** Bind what the freshly drawn controls need: the seek bar, the volume range. */
function wireVideoControls() {
  if (document.getElementById('mpDock') && typeof ModernDock !== 'undefined') ModernDock.mount();

  // Set volume slider max based on whether audio boost is available
  const volumeSlider = document.getElementById('volumeSlider');
  if (volumeSlider) {
    volumeSlider.max = currentMediaState.gainNode ? 1.5 : 1;
  }
}

/** Play or pause on the play button: the dock's icon, the glyph on the audio bar. */
function syncPlayPauseButton() {
  const btn = document.getElementById('playPauseBtn');
  if (!btn) return;
  const el = currentMediaState.element;
  const playing = !!(el && !el.paused && !el.ended);
  if (btn.classList.contains('mp-play')) {
    btn.innerHTML = typeof mpIcon === 'function' ? mpIcon(playing ? 'pause-bold' : 'play-fill') : '';
    btn.setAttribute('aria-label', playing ? 'Pause' : 'Play');
  } else {
    btn.textContent = playing ? '⏸' : '▶';
  }
}

/* ── Watch-activity marks ──────────────────────────────────────────────────
   The dock draws its heat ridge and Hot / Done pins from the item's heatmaps
   (player-modern.js); a new mark redraws them live. */
function drawActivityBar() {
  if (typeof ModernDock !== 'undefined' && ModernDock.mounted()) ModernDock.refreshMarks();
}

// Video control functions
function togglePlay() {
  const video = currentMediaState.element;
  if (!video) return;
  
  if (currentMediaState.audioContext && currentMediaState.audioContext.state === 'suspended') {
    currentMediaState.audioContext.resume();
  }
  
  if (video.paused) {
    video.play().catch(() => {}); // rejected when a teardown aborts the load
    scheduleHideControls();
  } else {
    video.pause();
    showMediaControls();
  }
}

function skipVideo(seconds) {
  const video = currentMediaState.element;
  // duration is NaN until metadata loads — assigning NaN to currentTime throws
  if (!video || !isFinite(video.duration) || video.duration <= 0) return;

  video.currentTime = Math.max(0, Math.min(video.duration, video.currentTime + seconds));
  showMediaControls();
}

function seekVideo(event) {
  const video = currentMediaState.element;
  if (!video || !isFinite(video.duration) || video.duration <= 0) return;

  const bar = event.currentTarget;
  const rect = bar.getBoundingClientRect();
  const percent = (event.clientX - rect.left) / rect.width;
  video.currentTime = percent * video.duration;
}

/* ── Seek bar scrubbing + hover time ──────────────────────────────────────
   Shared by the video and audio players (this file loads first, so audio can
   call it). Click-only seeking made you guess and re-click; here the bar
   follows the pointer while the button is held, and hovering shows the time
   under the cursor before you commit to it.

   Everything is bound to the WRAPPER, not the bar, so the activity canvas on
   top of it and the wrapper's own padding all seek too. Pointer capture keeps
   the drag alive when the pointer wanders off the bar mid-scrub.

   @param {HTMLElement} wrapper - .video-progress-wrapper
   @param {HTMLElement} progress - the .video-progress bar (defines the geometry)
   @param {Function} getMediaEl - returns the <video>/<audio> to drive
   @param {Object} [opts] - { hideLabelOnRelease } drops the time pill as soon
     as the button comes back up instead of waiting for the pointer to leave.
     For a bar only a few pixels tall the pointer often never leaves, so the
     pill would just sit there after a click. */
function attachSeekScrubbing(wrapper, progress, getMediaEl, opts) {
  if (!wrapper || !progress) return;

  const label = document.createElement('div');
  label.className = 'seek-hover-time';
  wrapper.appendChild(label);

  let scrubbing = false;
  let pendingX = null;
  let frame = null;

  // Fraction 0..1 of the way along the bar for a client x
  const fractionAt = (clientX) => {
    const rect = progress.getBoundingClientRect();
    if (!rect.width) return 0;
    return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  };

  // Same guard as the click-seek had: duration is NaN until metadata lands,
  // and assigning NaN to currentTime throws.
  const playable = () => {
    const el = getMediaEl();
    return (el && isFinite(el.duration) && el.duration > 0) ? el : null;
  };

  const showLabel = (clientX) => {
    const el = playable();
    if (!el) { label.classList.remove('visible'); return; }
    const rect = progress.getBoundingClientRect();
    const f = fractionAt(clientX);
    label.textContent = formatDuration(f * el.duration) || '0:00';
    // Clamp so the pill never hangs off either end of the bar
    const half = label.offsetWidth / 2;
    const x = Math.max(half, Math.min(rect.width - half, f * rect.width));
    label.style.left = x + 'px';
    label.classList.add('visible');
  };

  const seekTo = (clientX) => {
    const el = playable();
    if (!el) return;
    const f = fractionAt(clientX);
    el.currentTime = f * el.duration;
    // Paint the bar from the pointer straight away — waiting for timeupdate
    // makes the bar lag a fast drag by a visible amount.
    const bar = progress.firstElementChild;
    if (bar) bar.style.width = (f * 100) + '%';
    if (typeof showMediaControls === 'function') showMediaControls();
  };

  wrapper.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    scrubbing = true;
    wrapper.classList.add('scrubbing');
    try { wrapper.setPointerCapture(e.pointerId); } catch {}
    e.preventDefault();
    seekTo(e.clientX);
    showLabel(e.clientX);
  });

  wrapper.addEventListener('pointermove', (e) => {
    showLabel(e.clientX);
    if (!scrubbing) return;
    // Coalesce moves onto animation frames — a drag fires far more pointermove
    // events than the media element can usefully seek to.
    pendingX = e.clientX;
    if (frame !== null) return;
    frame = requestAnimationFrame(() => {
      frame = null;
      if (scrubbing && pendingX !== null) seekTo(pendingX);
    });
  });

  const endScrub = (e) => {
    if (!scrubbing) return;
    scrubbing = false;
    pendingX = null;
    if (frame !== null) { cancelAnimationFrame(frame); frame = null; }
    wrapper.classList.remove('scrubbing');
    try { wrapper.releasePointerCapture(e.pointerId); } catch {}
    if (opts && opts.hideLabelOnRelease) label.classList.remove('visible');
  };

  wrapper.addEventListener('pointerup', endScrub);
  wrapper.addEventListener('pointercancel', endScrub);

  wrapper.addEventListener('pointerleave', () => {
    label.classList.remove('visible');
  });
}

function toggleMute() {
  const video = currentMediaState.element;
  if (!video) return;

  togglePlayerMute();   // owns savedMuted/savedVolume and the store

  const max = currentMediaState.gainNode ? 1.5 : 1;
  applyVolume(sliderToVolume(savedVolume, max));   // sets .muted and the button

  // While muted the slider reads zero, which is what the ear is getting.
  const shown = playerIsSilent() ? 0 : savedVolume;
  const slider = document.getElementById('volumeSlider');
  if (slider) slider.value = shown;
  updateVolumeDisplay(shown, max);
}

function setVolume(value) {
  const video = currentMediaState.element;
  if (!video) return;

  value = parseFloat(value);
  const max = currentMediaState.gainNode ? 1.5 : 1;
  const actualVolume = sliderToVolume(value, max);

  savedVolume = value; // save the slider position, not the curved value
  // Reaching for the slider is how you unmute without finding the button.
  if (value > 0) {
    currentMediaState.previousVolume = value;
    savedMuted = false;
  }
  saveVolumePrefs();
  applyVolume(actualVolume);
  updateVolumeDisplay(value, max);
}

function applyVolume(value) {
  const video = currentMediaState.element;
  if (!video) return;

  if (currentMediaState.gainNode) {
    currentMediaState.gainNode.gain.value = value;
    video.volume = 1;
  } else {
    video.volume = Math.min(1, value);
  }

  video.muted = playerIsSilent();
  updateMuteButton();
  if (typeof ModernDock !== 'undefined') ModernDock.syncVolume();
}

function updateVolumeDisplay(sliderValue, max) {
  const display = document.getElementById('volumeDisplay');
  const slider = document.getElementById('volumeSlider');
  
  if (display) {
    const percent = Math.round(sliderValue * 100);
    display.textContent = percent + '%';
    
    if (sliderValue > 1) {
      display.classList.add('boosted');
      if (slider) slider.classList.add('boosted');
    } else {
      display.classList.remove('boosted');
      if (slider) slider.classList.remove('boosted');
    }
  }
  if (typeof ModernDock !== 'undefined') ModernDock.syncVolume();
}

// Handle single click on video
function handleVideoClick(e) {
  e.stopPropagation();
  clearTimeout(currentMediaState.clickTimeout);
  
  currentMediaState.clickTimeout = setTimeout(() => {
    if (!currentMediaState.isDoubleClick) {
      togglePlay();
    }
    currentMediaState.isDoubleClick = false;
  }, 250);
}

// Handle double-click on video
function handleVideoDoubleClick(e) {
  e.stopPropagation();
  currentMediaState.isDoubleClick = true;
  clearTimeout(currentMediaState.clickTimeout);
  toggleFullscreen();
}

// Setup Web Audio API for volume boost beyond 100%
function setupAudioBoost(video) {
  if (window.location.protocol === 'file:' || video.src.startsWith('file://')) {
    console.log('Using native audio (file:// protocol)');
    currentMediaState.audioContext = null;
    currentMediaState.gainNode = null;
    currentMediaState.mediaSource = null;
    return;
  }
  
  // An element kept for the next file (Basic Stage) is already wired: an
  // element can feed only one audio graph, ever, so it keeps its own.
  const had = video._boost;
  if (had && had.audioContext && had.audioContext.state !== 'closed') {
    currentMediaState.audioContext = had.audioContext;
    currentMediaState.gainNode = had.gainNode;
    currentMediaState.mediaSource = had.mediaSource;
    if (had.audioContext.state === 'suspended') video.addEventListener('play', () => { had.audioContext.resume().catch(() => {}); }, { once: true });
    return;
  }

  try {
    const audioContext = new (window.AudioContext || window.webkitAudioContext)();
    
    const resumeAudio = () => {
      if (audioContext.state === 'suspended') {
        audioContext.resume().then(() => {
          console.log('AudioContext resumed');
        });
      }
    };
    
    resumeAudio();
    video.addEventListener('play', resumeAudio, { once: true });
    
    const source = audioContext.createMediaElementSource(video);
    const gainNode = audioContext.createGain();
    
    source.connect(gainNode);
    gainNode.connect(audioContext.destination);
    
    currentMediaState.audioContext = audioContext;
    currentMediaState.gainNode = gainNode;
    currentMediaState.mediaSource = source;
    video._boost = { audioContext, gainNode, mediaSource: source };

  } catch (e) {
    console.warn('Web Audio API not available for volume boost:', e);
    currentMediaState.audioContext = null;
    currentMediaState.gainNode = null;
    currentMediaState.mediaSource = null;
  }
}

// =========================================================================
// SKIP BUTTONS - Shared markup for video / audio / mix players
// =========================================================================

/**
 * One skip button: a rotate arrow with the seconds printed inside it.
 * Negative seconds draw the counter-clockwise (rewind) arrow.
 *
 * @param {number} seconds - signed skip amount, e.g. -10 or 5
 * @param {string} onclickExpr - inline handler body, e.g. "skipVideo(-10)"
 * @param {string} title - tooltip, e.g. "-10s (J)"
 */
function renderSkipButton(seconds, onclickExpr, title) {
  const back = seconds < 0;
  const arrow = back
    ? '<path d="M4 12a8 8 0 1 0 2.5-5.8"/><path d="M4 4v5h5"/>'
    : '<path d="M20 12a8 8 0 1 1-2.5-5.8"/><path d="M20 4v5h-5"/>';
  return `<button onclick="${onclickExpr}" class="control-btn skip-btn" title="${title}">
            <span class="skip-icon">
              <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor"
                   stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${arrow}</svg>
              <span class="skip-num">${Math.abs(seconds)}</span>
            </span>
          </button>`;
}

// =========================================================================
// PROGRESS TIMES - elapsed on the left of the bar, total/remaining on the right
// =========================================================================

/* Persisted per browser, not per file: whichever way you last read the right
   hand number is the way you want to read the next one too. */
let showRemainingTime = (() => {
  try { return localStorage.getItem('vault.player.showRemaining') === '1'; } catch { return false; }
})();

/**
 * The time label that sits at one end of the seek bar.
 * @param {'start'|'end'} side
 */
function renderProgressTimes(side) {
  if (side === 'start') {
    return '<span class="progress-time" id="currentTime">0:00</span>';
  }
  return `<span class="progress-time progress-time-total" id="totalTime"
                onclick="toggleTotalTimeMode()"
                title="Click to switch between total and remaining">0:00</span>`;
}

/** Flip the right hand label between total duration and time remaining. */
function toggleTotalTimeMode() {
  showRemainingTime = !showRemainingTime;
  try { localStorage.setItem('vault.player.showRemaining', showRemainingTime ? '1' : '0'); } catch {}
  updateTotalTimeLabel();
}

/**
 * Repaint the right hand time label. Called from loadedmetadata and from every
 * timeupdate (remaining has to tick down), shared by video, audio and mix.
 */
function updateTotalTimeLabel(el) {
  el = el || document.getElementById('totalTime');
  if (!el) return;
  const media = currentMediaState.element;
  const dur = (media && isFinite(media.duration) && media.duration > 0) ? media.duration : 0;
  if (!dur) { el.textContent = '0:00'; return; }
  if (showRemainingTime) {
    const remaining = Math.max(0, dur - (media.currentTime || 0));
    el.textContent = '-' + (formatDuration(remaining) || '0:00');
  } else {
    el.textContent = formatDuration(dur) || '0:00';
  }
}

// =========================================================================
// PLAYBACK SPEED - Shared between video and audio players
// =========================================================================

const SPEED_STEPS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 3];
let currentSpeedIndex = 3; // default 1x

/** The stepper plus the readout, identical in every player. */
function renderSpeedControls() {
  return `
    <div class="speed-control">
      <button onclick="cycleSpeed(-1)" class="control-btn speed-btn" title="Slower (<)">−</button>
      <span class="speed-display" id="speedDisplay"
            onclick="resetSpeed()"
            oncontextmenu="openSpeedMenu(event); return false;"
            title="Click to reset to 1x. Right-click for all speeds">1x</span>
      <button onclick="cycleSpeed(1)" class="control-btn speed-btn" title="Faster (>)">+</button>
    </div>
  `;
}

/** The speed the session is set to right now. */
function currentSpeed() {
  return SPEED_STEPS[currentSpeedIndex];
}

/**
 * Put the session speed on a media element, and make it stick.
 *
 * playbackRate alone does not survive a source change: the HTML media load
 * algorithm resets playbackRate to defaultPlaybackRate every time a source is
 * loaded, and that covers both `el.src = ...` and hls.js attaching MSE. So a
 * rate applied while the player renders (which happens before the server has
 * even said whether the file is native or remuxed) was thrown away a moment
 * later, leaving the file at 1x while the readout still said 2x.
 *
 * Setting defaultPlaybackRate as well makes that reset land on the chosen speed
 * instead of 1x, and the loadedmetadata re-apply covers any path that reaches a
 * fresh source another way.
 */
function applySpeedTo(element) {
  if (!element || typeof element.playbackRate !== 'number') return;
  const rate = currentSpeed();
  try { element.defaultPlaybackRate = rate; } catch {}
  try { element.playbackRate = rate; } catch {}
  if (!element._speedBound) {
    element._speedBound = true;
    element.addEventListener('loadedmetadata', () => applySpeedTo(element));
  }
}

/**
 * Apply the speed at currentSpeedIndex to the playing element and relabel.
 */
function applyCurrentSpeed() {
  applySpeedTo(currentMediaState.element);
  updateSpeedDisplay();
}

/**
 * Cycle playback speed up (+1) or down (-1).
 */
function cycleSpeed(direction) {
  if (!currentMediaState.element) return;
  currentSpeedIndex = Math.max(0, Math.min(SPEED_STEPS.length - 1, currentSpeedIndex + direction));
  applyCurrentSpeed();
}

/**
 * Jump straight to one of the SPEED_STEPS (the right-click menu).
 */
function setSpeedIndex(index) {
  if (index < 0 || index >= SPEED_STEPS.length) return;
  currentSpeedIndex = index;
  applyCurrentSpeed();
  closeSpeedMenu();
}

/**
 * Reset speed to 1x.
 */
function resetSpeed() {
  currentSpeedIndex = SPEED_STEPS.indexOf(1);
  applyCurrentSpeed();
  closeSpeedMenu();
}

/**
 * Update the speed display element.
 */
function updateSpeedDisplay() {
  const display = document.getElementById('speedDisplay');
  if (!display) return;
  // The element's own rate is the truth: if anything ever resets it behind our
  // back the readout says so instead of quietly lying about the speed.
  const el = currentMediaState.element;
  const live = (el && typeof el.playbackRate === 'number' && el.playbackRate > 0)
    ? Math.round(el.playbackRate * 100) / 100 : null;
  const speed = live === null ? currentSpeed() : live;
  display.textContent = speed + 'x';
  display.classList.toggle('speed-modified', speed !== 1);
  // The mini player's time line carries the speed too, when it is not 1x
  if (currentMediaState.miniMode && typeof miniUpdateTimeline === 'function') miniUpdateTimeline();
}

/* ── Speed menu (right-click the readout) ────────────────────────────────
   Built on demand rather than once at startup: the control bar is thrown away
   and re-rendered on every media change, so a cached node would end up
   orphaned. */
function _speedMenuOutside(e) {
  const menu = document.getElementById('speedMenu');
  if (menu && !menu.contains(e.target)) closeSpeedMenu();
}

function _speedMenuKey(e) {
  if (e.key === 'Escape') { e.stopPropagation(); closeSpeedMenu(); }
}

function closeSpeedMenu() {
  const menu = document.getElementById('speedMenu');
  if (menu) menu.remove();
  document.removeEventListener('mousedown', _speedMenuOutside, true);
  document.removeEventListener('keydown', _speedMenuKey, true);
}

function openSpeedMenu(event) {
  if (event) event.preventDefault();
  const display = document.getElementById('speedDisplay');
  if (!display || !display.parentElement) return;
  closeSpeedMenu();

  const menu = document.createElement('div');
  menu.className = 'speed-menu';
  menu.id = 'speedMenu';
  menu.innerHTML = SPEED_STEPS.map((s, i) =>
    `<button type="button" class="speed-menu-item${i === currentSpeedIndex ? ' selected' : ''}"
             onclick="setSpeedIndex(${i})">${s}x</button>`).join('');
  display.parentElement.appendChild(menu);

  // Deferred so the click/contextmenu that opened it doesn't immediately close it
  setTimeout(() => {
    document.addEventListener('mousedown', _speedMenuOutside, true);
    document.addEventListener('keydown', _speedMenuKey, true);
  }, 0);
}
