/**
 * Background work the user started that steps aside while something plays
 * (lib/playback-activity.js: the Stage, the player, the mini player, an
 * unmuted Wall tile; the same signal AI scan's Auto mode waits on). Used by
 * the people pack fingerprint check (lib/peoplepack/fp-check.js) and the
 * names-in-file-names pass (lib/faces/name-match.js).
 *
 * A job calls wait() between two slices of its work. While something plays
 * it does not come back: state.paused says why ('stage' or 'playing'), and
 * it polls every POLL_MS. Once playback has stopped for SETTLE_MS (the gap
 * between two tracks of a playlist must not start the work again) it
 * clears state.paused and resolves true. It resolves false at once when
 * stopped() says the job was stopped (cancel, lock), from any point.
 */

const playback = require('./playback-activity');

const POLL_MS = 1000;
const SETTLE_MS = 5000;
const timings = { pollMs: POLL_MS, settleMs: SETTLE_MS };
let nowFn = () => Date.now();

const MESSAGES = Object.freeze({
  stage: 'Paused while the Stage is playing. It carries on by itself when the Stage stops.',
  playing: 'Paused while something is playing. It carries on by itself when playback stops.',
});

/** 'stage', 'playing' or null. */
function why() {
  try {
    if (!playback.isPlaying()) return null;
    return playback.stagePlaying() ? 'stage' : 'playing';
  } catch { return null; }
}

function sleep(ms, state) {
  return new Promise((resolve) => {
    const t = setTimeout(done, ms);
    function done() { clearTimeout(t); if (state && state.wake === done) state.wake = null; resolve(); }
    if (state) state.wake = done;   // a cancel or a lock can end the wait early
  });
}

/**
 * @param {{ paused?: string|null, wake?: Function|null }} state the job's state
 * @param {() => boolean} stopped
 * @param {{ extra?: () => boolean }} [opts] extra(): another reason to keep
 *   waiting (a user pause), checked on the same poll
 * @returns {Promise<boolean>} true: go on; false: stopped
 */
async function wait(state, stopped, { extra = null } = {}) {
  let quietSince = null;
  for (;;) {
    if (stopped()) { state.paused = null; return false; }
    const w = why();
    if (w) { state.paused = w; quietSince = null; }
    else if (state.paused === 'stage' || state.paused === 'playing') {
      if (quietSince == null) quietSince = nowFn();
      if (nowFn() - quietSince >= timings.settleMs) state.paused = null;
    }
    const held = state.paused === 'stage' || state.paused === 'playing';
    if (!held && !(extra && extra())) return true;
    await sleep(timings.pollMs, state);
  }
}

/** The plain sentence for a pause reason, or null. */
function messageFor(paused) {
  return MESSAGES[paused] || null;
}

module.exports = {
  wait, why, messageFor, MESSAGES, POLL_MS, SETTLE_MS,
  _setForTest({ pollMs, settleMs, now } = {}) {
    if (pollMs != null) timings.pollMs = pollMs;
    if (settleMs != null) timings.settleMs = settleMs;
    if (now) nowFn = now;
  },
  _resetForTest() { timings.pollMs = POLL_MS; timings.settleMs = SETTLE_MS; nowFn = () => Date.now(); },
};
