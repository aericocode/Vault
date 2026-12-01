// =========================================================================
// PLAYER STREAM - route playback through /api/playback (native or HLS remux)
//
// The player used to point <video src> straight at the file and hope. Now the
// server decides: the page tells it which codecs THIS browser can actually
// decode, and gets back either the original file (native, Range seeking, no
// change from before) or an HLS playlist that FFmpeg fills in on demand.
//
// Everything downstream of the media element is untouched on purpose. The
// playlist is a VOD playlist, so video.duration is right from the first frame
// and scrubbing, the beat bar, the bar-end times, resume position and A/B loop
// all keep working exactly as they do on a native file.
// =========================================================================

/* ── What can this browser decode? ────────────────────────────────────────── */

// Fixed probe list, in the order the server expects. The tags are the contract
// between this file and player-lib/playback-decide.js — do not rename them.
const CODEC_PROBES = [
  ['h264', 'video/mp4; codecs="avc1.640028"'],
  ['h264hi10', 'video/mp4; codecs="avc1.6E0028"'],
  ['hevc', 'video/mp4; codecs="hvc1.1.6.L120.B0"'],
  ['hevc10', 'video/mp4; codecs="hvc1.2.4.L120.B0"'],
  ['av1', 'video/mp4; codecs="av01.0.08M.08"'],
  ['vp9', 'video/webm; codecs="vp09.00.10.08"'],
  ['vp8', 'video/webm; codecs="vp8"'],
  ['aac', 'audio/mp4; codecs="mp4a.40.2"'],
  ['mp3', 'audio/mpeg'],
  ['opus', 'audio/webm; codecs="opus"'],
  ['flac', 'audio/mp4; codecs="flac"'],
  ['ac3', 'audio/mp4; codecs="ac-3"'],
  ['eac3', 'audio/mp4; codecs="ec-3"'],
];

const CAPS_KEY = 'vaultCodecCaps';
let _capsCache = null;

/**
 * Comma-separated capability string for the playback request. Computed once
 * per browser session: the answers cannot change while the tab is open, and
 * MediaSource.isTypeSupported is slow enough to be worth not repeating.
 */
function codecCaps() {
  if (_capsCache !== null) return _capsCache;
  try {
    const stored = sessionStorage.getItem(CAPS_KEY);
    if (stored) { _capsCache = stored; return _capsCache; }
  } catch { /* private mode — just recompute */ }

  const probe = document.createElement('video');
  const tags = [];
  for (const [tag, type] of CODEC_PROBES) {
    let ok = false;
    try {
      if (window.MediaSource && MediaSource.isTypeSupported) ok = MediaSource.isTypeSupported(type);
      if (!ok) ok = probe.canPlayType(type) === 'probably';
    } catch { ok = false; }
    if (ok) tags.push(tag);
  }
  _capsCache = tags.join(',');
  try { sessionStorage.setItem(CAPS_KEY, _capsCache); } catch {}
  return _capsCache;
}

/* ── The hls.js instance, one at a time ───────────────────────────────────── */

let _hls = null;

/** The media id currently being streamed, for the close beacon below. */
let _streamId = null;

/**
 * A token for THIS player instance, sent as `c` on the playlist and therefore
 * on every segment URI inside it.
 *
 * The server keeps one retention window per client. Without a token it can only
 * tell clients apart by address and user agent, which makes two tabs of the
 * same browser look like one seeking player: the second tab's seek drags the
 * first tab's window off the segments it is about to need, and its requests
 * time out. Minted per player instance, so opening the same file twice is two
 * clients, and it is also what stops one tab's close beacon ending the other
 * tab's stream.
 */
let _clientToken = null;

function _newClientToken() {
  try {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID().replace(/-/g, '');
  } catch {}
  return `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Tell the server the player is done with this stream. Segments are only ever
 * held in memory while a file plays, so this is what frees them (and stops
 * FFmpeg) the moment someone closes the player instead of a minute later, when
 * the server's idle timeout would have done it anyway. Best effort: a beacon
 * that never arrives costs nothing but that minute.
 */
function _closeStream(id, token) {
  if (!id) return;
  const url = `/stream/${id}/close${token ? `?c=${encodeURIComponent(token)}` : ''}`;
  try {
    if (navigator.sendBeacon) navigator.sendBeacon(url, new Blob([], { type: 'text/plain' }));
    else fetch(url, { method: 'POST', keepalive: true }).catch(() => {});
  } catch {}
}

/** Tear down the live hls.js instance, if any. Safe to call at any time. */
function destroyStream() {
  const id = _streamId;
  const token = _clientToken;
  _streamId = null;
  _clientToken = null;
  if (_hls) {
    try { _hls.destroy(); } catch {}
    _hls = null;
  }
  _closeStream(id, token);
}

// A closed tab never reaches destroyStream(); the beacon is the only thing that
// can still be sent from here.
try {
  window.addEventListener('pagehide', () => { _closeStream(_streamId, _clientToken); });
} catch {}

function _supportsHls() {
  return typeof Hls !== 'undefined' && Hls.isSupported();
}

/* ── Attaching a source ───────────────────────────────────────────────────── */

/**
 * The library row id to make the playback decision for. An explicit id in
 * playMedia's argument wins, then the row the file has in the current results,
 * then any row the client already holds for that path (a file outside the
 * results: a Wall collection, a saved search, a person's page). Null only for
 * something that is not a library file at all. Pure, for the tests.
 *
 * @param {{id?: number, filepath?: string}} mediaData
 * @param {{id: number}|null} resultsRow
 * @param {(filepath: string) => ({id: number}|null)} rowByPath
 */
function playbackMediaIdFor(mediaData, resultsRow, rowByPath) {
  const given = Number(mediaData && mediaData.id);
  if (Number.isInteger(given) && given > 0) return given;
  if (resultsRow && resultsRow.id) return resultsRow.id;
  const fp = mediaData && mediaData.filepath;
  const row = fp && typeof rowByPath === 'function' ? rowByPath(fp) : null;
  return (row && row.id) || null;
}

/**
 * Re-state the session playback speed on this element.
 *
 * Loading a source resets playbackRate to defaultPlaybackRate, so every place
 * below that hands the element a new source has to say the speed again. The
 * helper in player-video.js sets defaultPlaybackRate too, which is what makes
 * the reset itself land on the right number.
 */
function _keepSessionSpeed(el) {
  if (typeof applySpeedTo === 'function') applySpeedTo(el);
}

/**
 * Start the player's element, and say so when the browser refuses. An
 * AbortError (a teardown or a newer source) stays quiet as it always has.
 * NotAllowedError is the browser's autoplay block: the file sits paused at
 * its start and hands-free playback stops there, which used to happen
 * without a word (Firefox blocks a start it does not count as the user's).
 */
function _startPlayback(el) {
  let p;
  try { p = el.play(); } catch (err) { _playRefused(el, err); return; }
  if (p && typeof p.catch === 'function') p.catch((err) => _playRefused(el, err));
}

let _autoplayToastAt = 0;
function _playRefused(el, err) {
  if (!err || err.name !== 'NotAllowedError') return;
  if (!el || !el.isConnected) return;
  const auto = typeof lastPlaySource !== 'undefined' && lastPlaySource === 'auto';
  console.warn(`[Vault next] The browser blocked this file from starting on its own (${auto ? 'moved on by itself' : 'opened by hand'}): ${err.message || err.name}`);
  // The queue moved on while this tab was in the background: start the file
  // when the tab is shown again (no toast now; if the browser still says no
  // then, that refusal shows it).
  if (auto && typeof document !== 'undefined' && document.hidden) { _startWhenShown(el); return; }
  if (!auto || typeof showToast !== 'function') return;
  // One toast a minute at most: the message is the same each time.
  if (Date.now() - _autoplayToastAt < 60000) return;
  _autoplayToastAt = Date.now();
  showToast('The browser stopped the next file from starting on its own. Press play to carry on. To stop this, allow autoplay with sound for Vault in the browser (Firefox: the crossed-out play icon in the address bar).', { type: 'error' });
}

/**
 * Start `el` the next time the tab is shown, if it is still the player's
 * file and still paused (nothing else opened or pressed play meanwhile).
 */
function _startWhenShown(el) {
  if (el._startWhenShown) return;
  // A play or a pause on the element while we wait means someone took over
  // (a press in a Picture-in-Picture window, say): the wait is dropped, so a
  // file paused by hand is not started again when the tab comes back.
  const drop = () => {
    document.removeEventListener('visibilitychange', onShow);
    if (typeof el.removeEventListener === 'function') {
      el.removeEventListener('play', drop);
      el.removeEventListener('pause', drop);
    }
    delete el._startWhenShown;
  };
  const onShow = () => {
    if (document.hidden) return;
    drop();
    const current = typeof currentMediaState !== 'undefined' && currentMediaState ? currentMediaState.element : el;
    if (!el.isConnected || current !== el || !el.paused) return;
    _startPlayback(el);
  };
  el._startWhenShown = onShow;
  document.addEventListener('visibilitychange', onShow);
  if (typeof el.addEventListener === 'function') {
    el.addEventListener('play', drop);
    el.addEventListener('pause', drop);
  }
}

/**
 * Point a media element at whatever the server says will play.
 *
 * @param {HTMLMediaElement} el      the <video> or <audio>
 * @param {number|null} mediaId      the library row id (null falls back to the URL)
 * @param {string} filepath          used only for the existing error path
 * @param {string} fallbackUrl       the by-path URL used before this existed
 * @param {{autoplay?: boolean}} opts
 */
async function attachPlaybackSource(el, mediaId, filepath, fallbackUrl, opts = {}) {
  destroyStream();
  _keepSessionSpeed(el);

  // No id (a mix, a stub, anything not in the library): behave exactly as the
  // player did before this feature existed.
  if (!mediaId) {
    delete el.dataset.playbackMediaId;
    el.src = fallbackUrl;
    _keepSessionSpeed(el);
    if (opts.autoplay !== false) _startPlayback(el);
    return { mode: 'native' };
  }

  let info = null;
  try {
    const res = await fetch(`/api/playback/${mediaId}?caps=${encodeURIComponent(codecCaps())}`);
    if (res.ok) info = await res.json();
  } catch { /* server unreachable — fall through to the old behaviour */ }

  // The player may have moved on while the request was in flight.
  if (!el.isConnected) return { mode: 'stale' };

  if (!info) {
    el.dataset.playbackMediaId = String(mediaId);
    el.src = fallbackUrl;
    _keepSessionSpeed(el);
    if (opts.autoplay !== false) _startPlayback(el);
    return { mode: 'native' };
  }

  if (info.mode === 'unsupported') {
    _reportUnplayable(el, mediaId, filepath, info);
    return { mode: 'unsupported', info };
  }

  if (info.mode === 'remux') {
    return _attachRemux(el, mediaId, filepath, info, opts);
  }

  // Native. Remember the server's offer of a remux retry so a media error can
  // take it up once before giving up (rule 4.2.4 is deliberately optimistic).
  el.dataset.playbackFallback = info.fallback || '';
  el.dataset.playbackMediaId = String(mediaId);
  el.src = info.url || fallbackUrl;
  _keepSessionSpeed(el);
  if (opts.autoplay !== false) _startPlayback(el);
  return { mode: 'native', info };
}

function _attachRemux(el, mediaId, filepath, info, opts) {
  el.dataset.playbackFallback = '';
  el.dataset.playbackMediaId = String(mediaId);

  const token = _newClientToken();
  const url = `${info.url}?c=${encodeURIComponent(token)}`;

  // Safari plays HLS natively and does it better than MSE would.
  if (!_supportsHls()) {
    if (el.canPlayType('application/vnd.apple.mpegurl')) {
      _streamId = mediaId;                       // native HLS: the beacon still applies
      _clientToken = token;
      el.src = url;
      _keepSessionSpeed(el);
      if (opts.autoplay !== false) _startPlayback(el);
      return { mode: 'remux', info };
    }
    _reportUnplayable(el, mediaId, filepath, {
      reason: 'This browser cannot play the converted stream Vault produced.',
      hint: null,
    });
    return { mode: 'unsupported', info };
  }

  const hls = new Hls({ maxBufferLength: 60, enableWorker: true });
  _hls = hls;
  _streamId = mediaId;
  _clientToken = token;
  hls.on(Hls.Events.ERROR, (evt, data) => {
    if (!data || !data.fatal) return;
    if (_hls !== hls) return;
    destroyStream();
    // The converted stream arrived and still would not decode: the file is
    // the problem, so it is marked (selection.js only marks a native error
    // once this retry has had its chance). A network error marks nothing.
    if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
      const media = typeof getMediaById === 'function' ? getMediaById(mediaId) : null;
      if (media && typeof _markPlaybackFailed === 'function') _markPlaybackFailed(media);
    }
    if (typeof handleMediaError === 'function') handleMediaError(filepath);
  });
  // MSE attach runs the media load algorithm, which resets playbackRate — so
  // the session speed has to be re-stated on the far side of it, not just once
  // before the element ever had a source.
  hls.on(Hls.Events.MEDIA_ATTACHED, () => _keepSessionSpeed(el));
  hls.on(Hls.Events.MANIFEST_PARSED, () => _keepSessionSpeed(el));
  hls.loadSource(url);
  hls.attachMedia(el);
  if (opts.autoplay !== false) {
    hls.on(Hls.Events.MANIFEST_PARSED, () => { _startPlayback(el); });
  }
  return { mode: 'remux', info };
}

/**
 * A file the server says nothing can play. There is no media error to catch
 * here (we never gave the element a source), so mark the row the way the
 * capture-phase error listener would and then hand off to the player's normal
 * failure path — which closes the player, or skips the file in streaming mode.
 */
function _reportUnplayable(el, mediaId, filepath, info) {
  destroyStream();
  try { el.removeAttribute('src'); el.load(); } catch {}

  const media = typeof getMediaById === 'function' ? getMediaById(mediaId) : null;
  if (media && !media.playback_failed) {
    media.playback_failed = 1;
    if (typeof postFlags === 'function') postFlags(media, { playback_failed: 1 });
  }

  const msg = info.hint ? `${info.reason}\n${info.hint}` : info.reason;
  if (typeof handleMediaError === 'function') handleMediaError(filepath, msg);
  else if (typeof showToast === 'function') showToast(msg);
}

/**
 * The native path failed and the server said a remux was available. Retry
 * through HLS once; returns true when a retry was started.
 */
function retryThroughRemux(el, filepath) {
  if (!el || el.dataset.playbackFallback !== 'remux') return false;
  const mediaId = Number(el.dataset.playbackMediaId);
  if (!mediaId) return false;
  el.dataset.playbackFallback = '';                 // one attempt only
  const wasAt = el.currentTime || 0;
  // The converted stream's metadata carries on from here (viewtracker.js
  // applies it in place of the resume point), paused if it was paused (by
  // hand, or held near the end by a note's time). A time still waiting from
  // before the first source loaded (a note's time) is kept as it is.
  const started = el.dataset.startDone === '1';
  const hold = el.dataset.startAt != null ? el.dataset.startPaused === '1' : (started && el.paused);
  if (el.dataset.startAt == null && wasAt > 0) {
    el.dataset.startAt = String(wasAt);
    if (hold) el.dataset.startPaused = '1';
  }
  delete el.dataset.startDone;                       // a new load: clicks wait for it again
  _attachRemux(el, mediaId, filepath, { url: `/stream/${mediaId}/index.m3u8` }, { autoplay: !hold });
  if (wasAt > 0 && _hls) {
    _hls.on(Hls.Events.MANIFEST_PARSED, () => { try { el.currentTime = wasAt; } catch {} });
  }
  return true;
}

// A file that plays after all is un-marked by the existing capture-phase
// `canplay` listener in selection.js, which fires for a remuxed stream exactly
// as it does for a native one — so nothing extra is needed here.
