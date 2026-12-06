/* =========================================================================
   PLAYER TRACK - the time left in the full player
   (player-lib/track-progress.js has the rules and the setting).

   - The time left rides beside the name at the top left: the overlay's
     header (#mediaPlayerLeft, the players without the dock) and the dock's
     top bar (#mpLeft). They show with the
     controls, as the name always has. A long name is cut (ellipsis) so the
     time left always shows in full (css/player/player-base.css).
   - As a file starts the name and time left show on their own for the
     seconds of Settings > Stage "Show the name as a file starts" (the same
     setting as Stage; off there, no moment here either): the overlay's
     .tp-moment class, the buttons hidden.
   - No progress line along the top of the picture: the control bar's own
     seek bar already shows how far along the file is. The Wall and mpv
     Stage keep theirs.
   - Videos, audio and mixes only: pictures and documents have no progress.

   The time left is kept current from the playing element's own timeupdate
   (about 4 a second, one capturing listener on the document for every
   element). The mini player, fullscreen and the Wall under the player are
   untouched: everything here lives in #mediaPlayerOverlay.
   ========================================================================= */

const PlayerTrack = (() => {
  let momentTimer = null;

  const overlay = () => document.getElementById('mediaPlayerOverlay');
  const hasProgress = (type) => type === 'video' || type === 'audio' || type === 'mix';
  const TP = () => (typeof TrackProgress !== 'undefined' ? TrackProgress : null);

  function state() { return typeof currentMediaState !== 'undefined' ? currentMediaState : null; }

  /** The playing <video> or <audio> (a mix's master), or null. */
  function media() {
    const st = state();
    const el = st && st.element;
    return el && (el.tagName === 'VIDEO' || el.tagName === 'AUDIO') && hasProgress(st.type) ? el : null;
  }

  /** The time left as it is now. */
  function update() {
    const ov = overlay();
    const tp = TP();
    if (!ov || !tp || !ov.classList.contains('active')) return;
    const el = media();
    const p = el ? tp.fileProgress(el.currentTime, el.duration) : null;
    const text = p ? tp.leftText(p.left) : '';
    for (const id of ['mediaPlayerLeft', 'mpLeft']) {
      const span = document.getElementById(id);
      if (span && span.textContent !== text) span.textContent = text;
    }
  }

  /** A file opened in the full player (openMedia): the start moment. */
  function fileStarted(type) {
    const ov = overlay();
    const tp = TP();
    if (!ov || !tp) return;
    clearTimeout(momentTimer);
    ov.classList.remove('tp-moment');
    tp.ensure();
    update();
    const s = tp.settings();
    if (!hasProgress(type) || !s.showName) return;
    ov.classList.add('tp-moment');
    momentTimer = setTimeout(() => ov.classList.remove('tp-moment'), s.nameSeconds * 1000);
  }

  function onMedia(e) { if (e.target === media()) update(); }

  if (typeof document !== 'undefined') {
    // Media events do not bubble, but a capturing listener up here sees them all.
    for (const type of ['timeupdate', 'durationchange', 'loadedmetadata', 'seeked']) {
      document.addEventListener(type, onMedia, true);
    }
  }

  return { fileStarted, update };
})();

if (typeof window !== 'undefined') window.PlayerTrack = PlayerTrack;
