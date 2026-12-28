/* =========================================================================
   STAGE BAR - the remote while Stage is open: a slim bar docked along the
   bottom of the Vault window, full width, in both looks. The mini player is
   hidden while it shows (it still runs underneath: its element is Basic
   Stage's picture-in-picture video, and for the full Stage its clock is
   Stage's, player-lib/stage-control.js StageMediaProxy), and comes back
   where it was when Stage closes.

   Three parts, left to right:
     - what is on Stage: a small still (a click brings Stage to the front),
       the name (a click shows its tile in the grid, player-lib/now-playing.js),
       the file's favorite heart and rating stars after it (on a narrow bar
       one star with the number, the five in a picker above it),
       the status pill (On Stage / Holding / Finished / Locked),
       Preview (the file on Stage in the preview pane, StagePreview), Back
       to Stage,
       the status line (skipped, getting ready, end of the list ...) and the
       Flow text spot (setFlowText, filled by the Flow order work)
     - Previous file, back 10 s, Play / Pause, forward 10 s, Next file, and
       the seek bar with its times under them
     - + Tag (the file's stream tags, a menu to change them,
       player-lib/stream-tags.js), Up next (its list opens above the bar, player-lib/up-next.js), Repeat,
       Hold, the volume, the Stage menu and Close Stage

   The page keeps the bar's height free: body.stage-bar-on and --stagebar-h
   on <html> (css/stage-remote.css) move the page, the dock, the rail, the
   Wall and the selection bar up; the toasts step over it (utils.js).

   stage-control.js owns what the bar says: it builds a state, view() below
   turns it into what to draw, paint() draws it. The pure parts
   (StageBarRules) are what test/stage-bar.test.js runs.
   ========================================================================= */

const StageBarRules = (() => {
  /* The transport sits in the middle of the WINDOW: the two side columns
     are always the same width, so they must each hold the right-hand
     cluster. The seek bar gets a width of its own that only ever grows as
     the window widens (seekWant: about 160 px at 900, 200 at 1100, 450 at
     1600, up to 560), and the middle is just wide enough for it and the
     transport. When the window is too narrow for that, the least needed
     pieces go first, one row always: the 10 s buttons, then the Up next word
     (icon and count stay), then the track count, then the volume slider
     (the button stays), then
     the seek bar's times, then Repeat, then Hold (those two move into the
     Stage menu). Only with all of them gone does the seek bar get narrower
     than it wants (never under SEEK_MIN), and only when even the transport
     does not fit does the bar give up centring (the middle then sits beside
     the left part, nothing overflows). The track count's time left and end
     time are laid out last, only where they fit (TIME_PIECES).

     Sizes in px, measured from the bar by stage-bar.js (NOMINAL until then):
       right      the right cluster with everything in it
       countEnds, countTime, count, unLabel, volSlider, repeat, hold   what
                  each one adds to it (count: the whole track count, its
                  time and end time in it)
       ctrls      the transport row with everything in it; skip: what the
                  two 10 s buttons add
       times      what the two seek times (and their gaps) add to the seek row
       pad, gap   the bar's side padding (both sides) and column gap */
  const SEEK_MIN = 60;
  const SEEK_MAX = 560;
  const THUMB_MIN = 560;              // below this the still goes (the left side is the name's)
  const NOMINAL = { right: 380, countEnds: 0, countTime: 0, count: 0, unLabel: 58, volSlider: 76, repeat: 38, hold: 38, ctrls: 190, skip: 76, times: 84, pad: 28, gap: 14 };
  const COUNT_GAP = 6;                // the right cluster's gap the count brings with it
  // Everything but the time, first to go first.
  const DROP_ORDER = ['skip', 'unLabel', 'count', 'volSlider', 'times', 'repeat', 'hold'];
  // The time left by the track count, then its end time ("· ends 10:42 PM"):
  // laid out after the rest has its room. Each comes in only where it fits,
  // with the Up next word given up for it if that is what it takes (the time
  // matters more than the word), and for the time left the volume slider too
  // (the button stays), never the 10 s buttons or anything else. So a bar
  // never loses a piece to the time unless the time shows.
  const TIME_PIECES = ['countTime', 'countEnds'];
  // Back to Stage and Preview keep their words on a bar at least this wide
  // (the left side is then at least 330 px with the nominal sizes: the
  // still, the pill and both chips with their words, about 327 px measured);
  // narrower, just their icons. By the width, so they never come and go as
  // the other pieces do. A bar that cannot be centred has both in the Stage
  // menu (show.back).
  const BACK_LABEL_WIDTH = 980;
  // The file on Stage's five rating stars sit after its name on a bar at
  // least this wide (the name then keeps about 140 px); narrower, one star
  // with the number, the five in a picker above it. By the width, like
  // Back to Stage's words: never in and out as the other pieces go.
  const STARS_WIDTH = 880;

  /** The five stars fit after the name at a bar this wide (else the "★ 4" button and its picker). */
  function starsFit(width) {
    return (Number(width) || 0) >= STARS_WIDTH;
  }
  // Narrower than this, the heart and the rating are not shown at all: the
  // name never loses to them. Measured on the long name, full and Basic
  // Stage, with Back to Stage or not: from 780 px up the name keeps at least
  // 146 px beside them (about the 140 px the five stars leave it at 880) and
  // nothing is cut off or overlaps the middle; at 770 the full Stage's name
  // would have 136 px, at 640 none.
  const RATE_MIN_WIDTH = 780;

  /** The heart and the rating show beside the name at a bar this wide. */
  function rateFits(width) {
    return (Number(width) || 0) >= RATE_MIN_WIDTH;
  }

  /** The seek bar's width at a bar this wide, before anything has to give: never smaller for a wider bar. */
  function seekWant(width) {
    const w = Number(width) || 0;
    const v = w <= 1100 ? 0.2 * w - 20 : 200 + 0.5 * (w - 1100);
    return Math.round(Math.max(SEEK_MIN, Math.min(SEEK_MAX, v)));
  }

  /**
   * What shows at a bar this wide, how wide the middle and the seek bar are.
   * want (default: width): the width the seek bar's wish is read from: the
   * window's, so a page scrollbar coming and going (the bar is 15 px
   * narrower with it) does not nudge the seek bar.
   * { show: { skip, unLabel, volSlider, thumb, times, repeat, hold },
   *   mid: px, or null when the bar cannot be centred, seek: px, side: px }.
   */
  function layout(width, sizes, want) {
    const w = Number(width) || 0;
    const m = { ...NOMINAL, ...(sizes || {}) };
    const show = { countEnds: true, countTime: true, count: true, skip: true, unLabel: true, volSlider: true, thumb: true, times: true, repeat: true, hold: true, back: true, backLabel: true };
    if (!(w > 0)) return { show, mid: null, seek: null, side: null };
    show.thumb = w >= THUMB_MIN;
    show.backLabel = w >= BACK_LABEL_WIDTH;
    // The count's time left and end time are laid out last, on top of the
    // rest: they only come in where they fit, so they never cost a piece
    // unless they show (see TIME_PIECES).
    const tW = Math.max(0, Number(m.countTime) || 0);
    const eW = Math.max(0, Number(m.countEnds) || 0);
    const countAll = Math.max(0, Number(m.count) || 0);
    const trackW = Math.max(0, countAll - tW - eW);   // the track count and its gap
    // No track count, only the time ("12:34 left" with no list): the count is the time's own.
    const timeOnly = countAll > 0 && (m.countTrack != null ? !(m.countTrack > 0) : trackW <= COUNT_GAP);
    let right = m.right - tW - eW - (timeOnly ? trackW : 0), ctrls = m.ctrls, times = m.times;
    if (timeOnly) show.count = false;
    let seek = seekWant(Number(want) > 0 ? Number(want) : w);
    const space = () => w - m.pad - 2 * m.gap - 2 * right;
    const need = () => Math.max(ctrls, seek + times);
    for (const k of DROP_ORDER) {
      if (space() >= need()) break;
      if (k === 'count' && timeOnly) continue;
      show[k] = false;
      if (k === 'skip') ctrls -= m.skip;
      else if (k === 'times') times = 0;
      else if (k === 'count') right -= trackW;
      else right -= m[k];
    }
    // Room for a piece of the time, giving up the Up next word for it, and
    // for the time left itself the volume slider too (its button stays),
    // never the 10 s buttons or anything else. Without the slider, a bar
    // just wide enough to keep it lost the time over a stretch of widths
    // (about 1330 to 1580 px) while narrower bars, which drop the slider
    // anyway, showed it.
    const fitsWith = (extra) => w - m.pad - 2 * m.gap - 2 * (right + extra) >= need();
    const take = (extra, givable) => {
      if (!(space() >= need())) return false;
      if (fitsWith(extra)) { right += extra; return true; }
      const options = givable.filter((k) => show[k]).map((k) => [k]);
      if (options.length === 2) options.push(givable.slice());
      for (const ks of options) {
        const freed = ks.reduce((n, k) => n + m[k], 0);
        if (fitsWith(extra - freed)) {
          for (const k of ks) show[k] = false;
          right += extra - freed;
          return true;
        }
      }
      return false;
    };
    show.countTime = (timeOnly || show.count) && take(tW + (timeOnly ? trackW : 0), ['unLabel', 'volSlider']);
    show.countEnds = show.countTime && take(eW, ['unLabel']);
    if (timeOnly) show.count = show.countTime;
    if (space() < need()) {
      // Everything optional is gone: the seek bar gives way, down to its minimum.
      if (space() >= Math.max(ctrls, SEEK_MIN)) seek = Math.min(seek, Math.floor(space()));
      else {
        // Not centred: the left part is only what is left over, too little
        // for Back to Stage as well (it moves into the Stage menu).
        show.back = false;
        return { show, mid: null, seek: SEEK_MIN, side: null };
      }
    }
    const mid = Math.max(ctrls, seek + times);
    return { show, mid, seek, side: (w - m.pad - 2 * m.gap - mid) / 2 };
  }

  /**
   * Hovering the seek bar: the time under the pointer and which of the
   * file's hover frames (the five the player's own seek bar uses, server
   * /scrub/:id/:idx) is nearest. x and the bar's left / width in px.
   */
  function previewAt(x, left, width, duration, frameIndex) {
    const d = Number(duration) > 0 ? Number(duration) : 0;
    const wd = Number(width) > 0 ? Number(width) : 0;
    const frac = wd ? Math.max(0, Math.min(1, (Number(x) - Number(left)) / wd)) : 0;
    const t = frac * d;
    const idx = typeof frameIndex === 'function' ? frameIndex(t, d)
      : (d > 0 ? Math.max(0, Math.min(4, Math.round((t / d) * 6) - 1)) : 0);
    return { frac, t, x: frac * wd, idx };
  }

  /**
   * The bar's still: the same picture, at the same URL, as the file's tile in
   * the grid (thumbs.js thumbUrl: the library's own row, which carries the
   * thumbnail's version), a vault-mode copy kept in memory first; '' when
   * the file has no picture (thumbnails off, the server said none).
   *   row      the file on Stage (maybe a bare { id, media_type })
   *   o.libRow the library's row for it, if loaded
   *   o.canShow, o.url, o.blob   thumbs.js canShowThumb, thumbUrl, and the
   *            vault-mode object URL (getThumbBlob) or null
   */
  function thumbSrc(row, o = {}) {
    if (!row || !row.id) return '';
    const r = o.libRow && o.libRow.id === row.id ? { ...row, ...o.libRow } : row;
    if (typeof o.canShow === 'function' && !o.canShow(r)) return '';
    if (o.blob) return o.blob;
    return typeof o.url === 'function' ? (o.url(r) || '') : `/thumb/${r.id}`;
  }

  /** The height the page keeps free under it (0 while it is not shown). */
  function reserve(shown, height) {
    if (!shown) return 0;
    const h = Math.ceil(Number(height) || 0);
    return h > 0 ? h : 0;
  }

  function clock(s) {
    const v = Math.max(0, Math.floor(Number(s) || 0));
    const h = Math.floor(v / 3600);
    const m = Math.floor((v % 3600) / 60);
    const sec = String(v % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
  }

  function pill({ locked, hold, finished, pipClosed }) {
    if (locked) return { word: 'Locked', live: false };
    if (pipClosed) return { word: 'Not showing', live: false };
    if (hold) return { word: 'Holding', live: false };
    if (finished) return { word: 'Finished', live: false };
    return { word: 'On Stage', live: true };
  }

  const REPEAT = {
    off: { title: 'Repeat: off. Click to repeat the list', label: 'Repeat: off' },
    all: { title: 'Repeat all. Click to repeat this file', label: 'Repeat all' },
    one: { title: 'Repeat this file. Click to turn repeat off', label: 'Repeat this file' },
  };

  /**
   * What the bar shows, from what Stage is doing.
   *   s.basic        Basic Stage (picture-in-picture) rather than mpv
   *   s.hasFile      a file is on Stage
   *   s.filename     its name; s.namesHidden: privacy mode hides names
   *   s.mediaType    video / audio / image / gif
   *   s.t, s.d       where it is and how long it is (seconds)
   *   s.paused, s.hold, s.finished, s.locked, s.loading
   *   s.note         a message to show for now (skipped, end of the list ...)
   *   s.pictureLive  Stage reports this picture (its countdown runs)
   *   s.volume, s.volumeMax, s.muted   Stage's sound (Basic: the page's)
   *   s.repeat       off / all / one
   *   s.upNext       files in Up next
   *   s.fmt          optional time formatter (formatDuration), else m:ss
   *   s.back         Back to Stage shows (the user is away from the list
   *                  Stage plays); s.backTitle its tooltip
   *   s.id           the file on Stage (Preview shows while there is one)
   *   s.countTrack, s.countTime, s.countEnds   "Track 12 of 40", "2:14:30
   *                  left", "ends 10:42 PM" (player-lib/stage-count.js,
   *                  stage-control.js withTimeLeft), '' when there is none;
   *                  the track or the time can be alone, the end time only
   *                  goes with the time
   *   s.pipClosed    Basic Stage's picture-in-picture window went away while
   *                  Stage is still open (a click on the bar opens it again)
   *   s.subsOn       mpv Stage shows a subtitle track on the file now
   *   s.subsSetting  Subtitles on Stage is on in Settings (the button is dim
   *                  with a dashed edge while it is not)
   *   s.subsSound    the file on Stage has more than one sound track (the
   *                  button still opens a menu while subtitles are off)
   *   s.toy          the toy on Stage's last report ({ state, name, ... }),
   *                  or null (Stage closed, Basic Stage, not reported yet)
   *   s.toyOn        "Follow the beats on Stage" in the Stage settings
   */
  /** The subtitles button: shown on mpv Stage, dim while off in Settings, a menu behind it unless off with one sound track. */
  function subsView(s) {
    const show = !s.basic;
    const off = show && s.subsSetting !== true;
    return {
      show, off,
      on: show && !off && !!s.subsOn && !s.locked,
      menu: show && (!off || !!s.subsSound),
      label: off ? 'Subtitles on Stage are off in Settings' : 'Subtitles on Stage',
    };
  }

  /* The toy button (Toy on Stage, stage-control.js toyMenu): its name in each
     state of the server's toy report (lib/toys/stage-driver.js). */
  const TOY_STATES = ['nosetup', 'off', 'connecting', 'unreachable', 'ready', 'finding', 'nobeats', 'paused', 'following'];
  const TOY_LABELS = {
    nosetup: 'No toy connected',
    off: 'Toy on Stage, off',
    connecting: 'Toy on Stage, looking for it',
    unreachable: 'Toy on Stage, not reachable',
    ready: 'Toy on Stage, connected',
    finding: 'Toy on Stage, finding the beats',
    nobeats: 'Toy on Stage, no beats to follow',
    paused: 'Toy on Stage, paused',
    following: 'Toy on Stage, following the beats',
  };
  /**
   * The toy button: shown on mpv Stage once the server has said how the toy
   * is (s.toy, its report; none while Stage is closed or on Basic Stage).
   * Not connected: dim with a dashed edge, a click opens the toy setup at
   * the top right (no menu). Lit while the toy is on for Stage (s.toyOn, the setting, and
   * a state other than off), with a warning mark while the app cannot be reached.
   */
  function toyView(s) {
    const r = s.toy && typeof s.toy === 'object' && TOY_STATES.includes(s.toy.state) ? s.toy : null;
    const show = !s.basic && !!r;
    const state = show ? r.state : null;
    const off = show && state === 'nosetup';
    return {
      show, off, state,
      on: show && !off && state !== 'off' && s.toyOn !== false && !s.locked,
      warn: show && state === 'unreachable',
      menu: show && !off,
      label: TOY_LABELS[state] || 'Toy on Stage',
    };
  }

  /**
   * The file on Stage's favorite and rating, beside its name.
   *   s.rate   { starred, rating } from the library's row for s.id, or null
   *            while that row is not known (not loaded yet, not in the
   *            library): nothing shows then, never a guess
   * Hidden with no file and while Stage is locked; shown in privacy mode
   * (they say nothing of the name). A click on the star that is the rating
   * now clears it (sends 0), as in the preview pane (notes.js).
   */
  function rateView(s) {
    const r = s.rate && typeof s.rate === 'object' ? s.rate : null;
    const show = !!s.hasFile && !!s.id && !s.locked && !!r;
    const starred = show && !!r.starred;
    const rating = show ? Math.max(0, Math.min(5, Math.round(Number(r.rating) || 0))) : 0;
    const stars = [1, 2, 3, 4, 5].map((n) => ({
      n, filled: n <= rating, sends: n === rating ? 0 : n, title: n === rating ? 'Clear rating' : `${n}/5`,
    }));
    return {
      show, starred, rating, stars,
      fave: { title: starred ? 'Remove from favorites' : 'Add to favorites' },
      pick: { label: rating ? `Rating: ${rating} of 5. Click to change` : 'Not rated. Click to rate', text: rating ? String(rating) : 'Rate' },
      value: rating ? `${rating}/5` : 'Not rated',
    };
  }

  function view(s) {
    const fmt = typeof s.fmt === 'function' ? (x) => s.fmt(x) || '0:00' : clock;
    const picture = s.mediaType === 'image' || s.mediaType === 'gif';
    const name = s.hasFile ? (s.namesHidden || !s.filename ? 'this file' : String(s.filename)) : 'Stage is open';
    const d = Number(s.d) > 0 ? Number(s.d) : 0;
    const t = Math.max(0, Math.min(d || Infinity, Number(s.t) || 0));

    let note = '';
    if (s.locked) note = 'Stage went black. Unlock to carry on.';
    else if (s.basic && s.pipClosed) note = '';         // the reopen button says it
    else if (s.hold) {
      note = s.basic ? 'Holding: paused and muted. Press Hold again to come back.'
        : `Holding. ${s.hasFile && !picture ? `Paused at ${fmt(t)}. ` : ''}Press Hold again to come back.`;
    } else if (s.note) note = String(s.note);
    else if (s.hasFile && s.loading) note = 'Getting ready…';
    else if (!s.hasFile) note = s.basic ? 'Play a video to show it there.' : 'Play a file to show it there.';

    let now = '', end = '';
    if (s.hasFile && picture) {
      if (s.pictureLive && !s.hold && !s.finished) {
        const left = Math.max(0, Math.ceil(d - t));
        end = s.paused ? `paused · ${left} s left` : `next in ${left} s`;
      }
    } else if (s.hasFile) {
      now = fmt(t);
      end = fmt(d);
    }
    const seekable = !!s.hasFile && !picture && d > 0 && !s.locked;

    const max = Number(s.volumeMax) > 0 ? Number(s.volumeMax) : 1;
    const vol = Math.max(0, Math.min(max, Number(s.volume) || 0));
    const silent = !!s.muted || vol === 0;
    const where = s.basic ? '' : ' Stage';

    const paused = !s.hasFile || !!s.paused || !!s.hold || !!s.finished;
    const n = Math.max(0, Number(s.upNext) || 0);
    const mode = REPEAT[s.repeat] ? s.repeat : 'off';
    return {
      hasFile: !!s.hasFile,
      id: s.hasFile && s.id ? s.id : null,
      mediaType: s.hasFile ? (s.mediaType || null) : null,
      title: name,
      pill: pill(s),
      note,
      play: { paused, label: paused ? 'Play' : 'Pause' },
      seek: { enabled: seekable, fraction: seekable ? t / d : 0, now, end, t, d },
      hold: {
        on: !!s.hold,
        title: s.basic
          ? (s.hold ? 'Holding: paused and muted. Press to come back (H)' : 'Hold: pause and mute. Basic Stage can’t go black (H)')
          : (s.hold ? 'Holding: Stage is black and silent. Press to come back (H)' : 'Hold: Stage goes black and silent (H)'),
      },
      repeat: { mode, title: REPEAT[mode].title, label: REPEAT[mode].label },
      // Subtitles on Stage: mpv Stage only; lit while a track shows on the picture,
      // dim while off in Settings (a click then says where to turn them on).
      subs: subsView(s),
      // Toy on Stage: mpv Stage only, once the server reports the toy.
      toy: toyView(s),
      // The file's favorite and rating, after its name.
      rate: rateView(s),
      volume: {
        silent, value: silent ? 0 : vol, max,
        title: silent ? `Unmute${where}` : (s.basic ? 'Mute' : 'Mute Stage'),
      },
      upNext: { count: n, label: n ? `Up next, ${n === 1 ? '1 file' : `${n} files`}` : 'Up next' },
      front: s.basic ? 'Show the picture-in-picture window' : 'Bring Stage to the front',
      back: { show: !!s.back && !s.locked, title: String(s.backTitle || 'Back to the list Stage is playing from') },
      preview: { show: !!s.hasFile && !!s.id && !s.locked, title: 'Show the file on Stage in the preview' },
      reopen: { show: !!s.basic && !!s.pipClosed && !s.locked, label: 'Picture-in-picture closed, click to reopen' },
      // The time can show without a track count (a file played on its own on
      // mpv Stage); the end time only with the time.
      count: (s.countTrack || s.countTime) && !s.locked
        ? {
          track: s.countTrack ? String(s.countTrack) : '',
          time: s.countTime ? String(s.countTime) : '',
          ends: s.countTime && s.countEnds ? String(s.countEnds) : '',
        }
        : { track: '', time: '', ends: '' },
    };
  }

  return { SEEK_MIN, SEEK_MAX, NOMINAL, DROP_ORDER, TIME_PIECES, BACK_LABEL_WIDTH, STARS_WIDTH, RATE_MIN_WIDTH, TOY_LABELS, seekWant, starsFit, rateFits, rateView, layout, previewAt, thumbSrc, reserve, view, clock };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = StageBarRules;

const StageBar = (typeof document === 'undefined') ? null : (() => {
  const $ = (id) => document.getElementById(id);
  let on = false;
  let flowText = '';
  let watch = null;
  let seekBound = false;
  let last = null;                    // the last view drawn
  let lastPlan = null;                // the last layout, with the sizes it was measured from
  let fitNow = StageBarRules.layout(0).show;  // what shows at the bar's width now

  const media = () => (typeof miniMediaEl === 'function' ? miniMediaEl() : null);

  /** Show the bar (the mini player goes, the page makes room). */
  function show() {
    const bar = $('stageBar');
    if (!bar) return;
    if (!on) {
      on = true;
      bar.hidden = false;
      document.body.classList.add('stage-bar-on');
      // The mini player is hidden now: a control of it that had focus (its
      // Stage button, say) must not keep it, or Space would press it unseen.
      const mini = $('miniPlayer');
      const a = document.activeElement;
      if (mini && a && (a === mini || (mini.contains && mini.contains(a)))) {
        try { if (a.blur) a.blur(); bar.focus({ preventScroll: true }); } catch {}
      }
      bindOnce(bar);
      if (!watch && typeof ResizeObserver === 'function') {
        watch = new ResizeObserver(() => { if (on) relayout(); });
        watch.observe(bar);
      }
      announce(true);
    }
    relayout();
  }

  /** Stage opened or closed (stage-preview.js listens). */
  function announce(shown) {
    try { window.dispatchEvent(new CustomEvent('vault:stage-bar', { detail: { on: shown } })); } catch {}
  }

  /** Hide it: the mini player (if it plays) is back where it was. */
  function hide() {
    const bar = $('stageBar');
    if (!on) return;
    on = false;
    closeRatePop();
    if (bar) bar.hidden = true;
    document.body.classList.remove('stage-bar-on');
    document.documentElement.style.removeProperty('--stagebar-h');
    if (typeof miniLayout === 'function') miniLayout();
    if (typeof vaultPlaceToasts === 'function') vaultPlaceToasts();
    announce(false);
  }

  const NO_CLASSES = {
    countEnds: 'sb-no-countends', countTime: 'sb-no-counttime', count: 'sb-no-count', skip: 'sb-no-skip', unLabel: 'sb-no-label', volSlider: 'sb-no-volslider',
    thumb: 'sb-no-thumb', times: 'sb-no-times', repeat: 'sb-no-repeat', hold: 'sb-no-hold', back: 'sb-no-back', backLabel: 'sb-no-backlabel',
  };

  /** The pieces' widths, with everything showing (StageBarRules.layout sizes). */
  function measure(bar) {
    const width = (el) => (el && el.getBoundingClientRect ? el.getBoundingClientRect().width : 0);
    const row = (el, gap) => {
      if (!el || !el.children) return 0;
      const kids = [...el.children].filter((k) => width(k) > 0);
      return kids.reduce((n, k) => n + width(k), 0) + gap * Math.max(0, kids.length - 1);
    };
    const right = bar.querySelector && bar.querySelector('.sb-right');
    const ctrls = bar.querySelector && bar.querySelector('.sb-ctrls');
    const r = row(right, 6);
    if (!(r > 0)) return null;        // not laid out (no page): the nominal sizes
    const cs = typeof getComputedStyle === 'function' ? getComputedStyle(bar) : null;
    const px = (v, d) => { const n = parseFloat(v); return Number.isFinite(n) ? n : d; };
    const label = bar.querySelector('.sb-un-label');
    const count = $('stageBarCount');
    const countW = width(count);
    return {
      right: r,
      // The track count (nothing while it is hidden): all of it with its gap, and its time.
      count: countW ? countW + 6 : 0,
      countTrack: countW ? width($('stageBarCountTrack')) : 0,
      countTime: countW ? width($('stageBarCountTime')) : 0,
      countEnds: countW ? width($('stageBarCountEnds')) : 0,
      unLabel: width(label) + 6 + 4,  // the word, its gap, and the button's narrower padding without it
      volSlider: width($('stageBarVol')) + 6,
      repeat: width($('stageBarRepeat')) + 6,
      hold: width($('stageBarHold')) + 6,
      ctrls: row(ctrls, 6),
      skip: width($('stageBarBack')) + width($('stageBarFwd')) + 12,
      // Both times as wide as the length (it does not change while the file plays; the
      // time playing does, and must not move the layout every second).
      times: 2 * Math.max(width($('stageBarNow')), width($('stageBarEnd'))) + 16,
      pad: cs ? px(cs.paddingLeft, 14) + px(cs.paddingRight, 14) : 28,
      gap: cs ? px(cs.columnGap, 14) : 14,
    };
  }

  /**
   * The bar's width decides what fits and how wide the middle is (the
   * transport stays in the middle of the window); its height is kept free.
   */
  function relayout() {
    const bar = $('stageBar');
    if (!bar) return;
    // Everything back in to measure it, then out what does not fit (one
    // synchronous pass: nothing is drawn in between).
    for (const c of Object.values(NO_CLASSES)) bar.classList.remove(c);
    bar.classList.remove('sb-uncentered', 'sb-sized');
    const sizes = on ? measure(bar) : null;
    const plan = StageBarRules.layout(bar.clientWidth || window.innerWidth, sizes, window.innerWidth);
    fitNow = plan.show;
    lastPlan = { ...plan, width: bar.clientWidth, sizes };
    for (const [k, c] of Object.entries(NO_CLASSES)) bar.classList.toggle(c, !plan.show[k]);
    bar.classList.toggle('sb-uncentered', plan.mid == null);
    bar.classList.toggle('sb-sized', plan.seek != null);
    // Five stars after the name, or "★ 4" and its picker (whose button is gone on a wide bar).
    // Too narrow for either: neither (the name keeps its room).
    const bw = bar.clientWidth || window.innerWidth;
    const stars = StageBarRules.starsFit(bw);
    const rate = StageBarRules.rateFits(bw);
    bar.classList.toggle('sb-no-stars', !stars);
    bar.classList.toggle('sb-no-rate', !rate);
    if (stars || !rate) closeRatePop();
    else if (ratePopOpen()) placeRatePop();
    if (bar.style && bar.style.setProperty) {
      if (plan.mid == null) bar.style.removeProperty('--sb-mid');
      else bar.style.setProperty('--sb-mid', `${plan.mid}px`);
      bar.style.setProperty('--sb-seek', `${plan.seek}px`);
    }
    const h = StageBarRules.reserve(on, bar.offsetHeight);
    document.documentElement.style.setProperty('--stagebar-h', `${h}px`);
    if (typeof UpNext !== 'undefined' && UpNext.positionPopover) UpNext.positionPopover();
    if (typeof vaultPlaceToasts === 'function') vaultPlaceToasts();
  }

  function act(kind, e) {
    const SC = typeof StageControl !== 'undefined' ? StageControl : null;
    switch (kind) {
      case 'front': if (SC) SC.front(); break;
      // Back to Stage: the list Stage plays from, its file on screen.
      case 'return': if (SC) SC.backToStage(); break;
      // Basic Stage's picture-in-picture went away: this click may open it again.
      case 'reopen': if (SC) SC.front(); break;
      // Preview: the file on Stage in the preview pane (or its details), as a tile click does.
      case 'preview': if (last && last.id && typeof StagePreview !== 'undefined') StagePreview.previewPlaying(last.id); break;
      // The name: the file's tile on screen, with a short glow (player-lib/now-playing.js).
      case 'find': if (last && last.hasFile && typeof NowPlaying !== 'undefined') NowPlaying.reveal(); break;
      case 'prev': if (last && last.hasFile && typeof playPreviousMedia === 'function') playPreviousMedia(); break;
      case 'next': if (last && last.hasFile && typeof playNextMedia === 'function') playNextMedia(); break;
      case 'back': if (typeof miniSkip === 'function') miniSkip(-10); break;
      case 'fwd': if (typeof miniSkip === 'function') miniSkip(10); break;
      case 'play': if (typeof miniTogglePlay === 'function') miniTogglePlay(); break;
      case 'upnext': if (typeof UpNext !== 'undefined') UpNext.togglePopover(); break;
      // The set log (player-lib/stage-setlog.js): what Stage played, for the streamer.
      case 'log': if (typeof SetLog !== 'undefined' && SetLog) SetLog.toggle({ bar: true }); break;
      case 'repeat': if (typeof cycleRepeatMode === 'function') cycleRepeatMode(); break;
      case 'hold': if (SC) SC.toggleHold(); break;
      case 'mute':
        if (typeof miniToggleMute === 'function') miniToggleMute();
        if (SC) SC.paintVolume();       // Basic: a gain change fires no volumechange
        break;
      case 'menu': if (SC) SC.menu(e); break;
      // Subtitles on Stage: which files, this file's tracks and its sound (stage-control.js subsMenu).
      case 'subs': if (SC && SC.subsMenu) SC.subsMenu(e); break;
      // Toy on Stage: follow, strength, feel, pause (stage-control.js toyMenu).
      case 'toy': if (SC && SC.toyMenu) SC.toyMenu(e); break;
      // The X closes Stage and stops (the Stage menu's Close Stage plays on here).
      case 'close': if (SC) SC.closeStageAndStop(); break;
      // + Tag: the file on Stage's stream tags (player-lib/stream-tags.js).
      case 'tag': if (typeof StreamTags !== 'undefined') StreamTags.stageMenu(e.target.closest('[data-sb-act]')); break;
      // The file on Stage's favorite and rating (StageControl: notes.js toggleStar / setRating).
      case 'fave': if (SC && SC.rateFave && last && last.rate && last.rate.show) SC.rateFave(); break;
      case 'rate': {
        const b = e.target.closest('[data-rate]');
        if (SC && SC.rateSet && b && last && last.rate && last.rate.show) SC.rateSet(Number(b.dataset.rate));
        break;
      }
      case 'ratepick':
        if (ratePopOpen()) {
          const mouse = !!(e && e.detail > 0);
          closeRatePop({ focus: !mouse });
          if (mouse) blurBar();
        } else openRatePop({ keyboard: !(e && e.detail > 0) });
        break;
      default: break;
    }
  }

  /* ── The rating picker (a narrow bar's "★ 4" button) ─────────────────── */

  const ratePopOpen = () => { const p = $('stageBarRatePop'); return !!p && !p.hidden; };

  /** Stars as a view's rate says: filled, ★ or ☆, what a click sends and its words. */
  function paintStars(box, rate) {
    if (!box) return;
    const btns = box.querySelectorAll('.sb-star');
    rate.stars.forEach((s, i) => {
      const b = btns[i];
      if (!b) return;
      b.classList.toggle('filled', s.filled);
      const glyph = s.filled ? '★' : '☆';
      if (b.textContent !== glyph) b.textContent = glyph;
      b.dataset.rate = String(s.sends);
      if (b.title !== s.title) { b.title = s.title; b.setAttribute('aria-label', s.title); }
    });
  }

  /** Above the "★ 4" button, inside the window. */
  function placeRatePop() {
    const pop = $('stageBarRatePop');
    const r = anchorRect('ratepick');
    if (!pop || !r) return;
    const w = pop.offsetWidth || 160;
    pop.style.left = `${Math.max(8, Math.min(window.innerWidth - w - 8, r.left - 8))}px`;
    pop.style.bottom = `${Math.max(0, window.innerHeight - r.top + 6)}px`;
  }

  function openRatePop({ keyboard = false } = {}) {
    const pop = $('stageBarRatePop');
    const btn = $('stageBarRatePick');
    if (!pop || !btn || !last || !last.rate || !last.rate.show) return;
    paintRatePop(last.rate);
    pop.hidden = false;
    btn.setAttribute('aria-expanded', 'true');
    placeRatePop();
    if (!pop._sbBound) {
      pop._sbBound = true;
      pop.addEventListener('click', (e) => {
        const b = e.target.closest && e.target.closest('[data-rate]');
        if (!b || !last || !last.rate || !last.rate.show) return;
        const SC = typeof StageControl !== 'undefined' ? StageControl : null;
        if (SC && SC.rateSet) SC.rateSet(Number(b.dataset.rate));
        // A pick closes it. From the keyboard, focus goes back to the button;
        // with the mouse no focus is left on the bar, so Space, N and P go to
        // Stage (as after a click on the heart or a star).
        const mouse = e.detail > 0;
        closeRatePop({ focus: !mouse });
        if (mouse) blurBar();
      });
      // The arrows move between the stars, Escape closes; none of these
      // reach the page's keys (Space plays and pauses, the digits seek).
      pop.addEventListener('keydown', (e) => {
        const stars = [...pop.querySelectorAll('.sb-star')];
        const i = stars.indexOf(document.activeElement);
        let to = null;
        if (e.key === 'ArrowRight' || e.key === 'ArrowUp') to = Math.min(stars.length - 1, i + 1);
        else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') to = Math.max(0, i - 1);
        else if (e.key === 'Home') to = 0;
        else if (e.key === 'End') to = stars.length - 1;
        else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeRatePop({ focus: true }); return; }
        else if (e.key === ' ' || e.key === 'Enter') { e.stopPropagation(); return; }
        else if (e.key === 'Tab') {
          // Tab or Shift+Tab out of it closes it (focus may land where no
          // focusout can tell: the page itself).
          setTimeout(() => { if (ratePopOpen() && !pop.contains(document.activeElement)) closeRatePop(); }, 0);
          return;
        } else { e.stopPropagation(); return; }
        if (to == null) return;
        e.preventDefault();
        e.stopPropagation();
        stars[Math.max(0, to)]?.focus();
      });
      // Tabbing out of it closes it.
      pop.addEventListener('focusout', (e) => {
        const to = e.relatedTarget;
        if (to && !pop.contains(to) && to !== $('stageBarRatePick')) closeRatePop();
      });
    }
    if (!document._sbRateOutside) {
      document._sbRateOutside = true;
      // A press anywhere else closes it (its own button toggles it).
      document.addEventListener('pointerdown', (e) => {
        if (!ratePopOpen()) return;
        const t = e.target;
        if (t && t.closest && (t.closest('#stageBarRatePop') || t.closest('#stageBarRatePick'))) return;
        closeRatePop();
      }, true);
      // Escape with the picker open and the focus elsewhere (opened by a click).
      document.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape' || !ratePopOpen() || pop.contains(document.activeElement)) return;
        e.preventDefault();
        e.stopPropagation();
        closeRatePop({ focus: document.activeElement === btn });
      }, true);
    }
    if (keyboard) {
      const stars = [...pop.querySelectorAll('.sb-star')];
      (stars[Math.max(0, last.rate.rating - 1)] || stars[0])?.focus({ preventScroll: true });
    }
  }

  function paintRatePop(rate) {
    paintStars($('stageBarRatePopStars'), rate);
    const val = $('stageBarRatePopValue');
    if (val && val.textContent !== rate.value) val.textContent = rate.value;
  }

  /** No focus left on the bar or its picker (a mouse pick): Space, N and P go to Stage. */
  function blurBar() {
    const a = document.activeElement;
    const pop = $('stageBarRatePop');
    if (a && a.blur && (contains(a) || (pop && pop.contains(a)))) { try { a.blur(); } catch {} }
  }
  const contains = (el) => !!el && !!$('stageBar')?.contains(el);

  /**
   * Close the picker. focus true: back on its button (Escape, a pick from the
   * keyboard); false: never; unset: back on the button only if focus was in
   * the picker (it would be lost otherwise).
   */
  function closeRatePop({ focus } = {}) {
    const pop = $('stageBarRatePop');
    const btn = $('stageBarRatePick');
    if (!pop || pop.hidden) return;
    const inside = pop.contains(document.activeElement);
    pop.hidden = true;
    if (btn) btn.setAttribute('aria-expanded', 'false');
    const want = focus === undefined ? inside : focus;
    if (btn && want && on && btn.offsetParent !== null) { try { btn.focus({ preventScroll: true }); } catch {} }
  }

  function bindOnce(bar) {
    if (bar._sbBound) return;
    bar._sbBound = true;
    bar.addEventListener('click', (e) => {
      const b = e.target.closest && e.target.closest('[data-sb-act]');
      if (!b || b.disabled) return;
      act(b.dataset.sbAct, e);
      // A mouse press leaves no focus on the button, so Space, N and P
      // (app.js) go to Stage, not to the last button pressed.
      if (e.detail > 0 && b.dataset.sbAct !== 'menu' && b.dataset.sbAct !== 'subs' && b.dataset.sbAct !== 'toy' && b.dataset.sbAct !== 'upnext' && b.dataset.sbAct !== 'tag' && b.dataset.sbAct !== 'log' && b.dataset.sbAct !== 'ratepick') b.blur();
    });
    // The heart and the stars from the keyboard: Space presses the one in
    // hand (the page's Space would play or pause Stage instead), Enter as ever.
    $('stageBarRate')?.addEventListener('keydown', (e) => {
      if (e.key === ' ' && e.target.closest && e.target.closest('button')) e.stopPropagation();
    });
    $('stageBarMenu')?.addEventListener('contextmenu', (e) => act('menu', e));
    const slider = $('stageBarVol');
    if (slider) {
      slider.addEventListener('input', () => {
        if (typeof miniSetVolume === 'function') miniSetVolume(slider.value);
        // Basic between 100 % and 150 % is a gain change: no volumechange to repaint from.
        if (typeof StageControl !== 'undefined') StageControl.paintVolume();
      });
      slider.addEventListener('pointerup', () => slider.blur());
    }
    const seek = $('stageBarSeek');
    if (seek && !seekBound && typeof attachSeekScrubbing === 'function') {
      seekBound = true;
      attachSeekScrubbing(seek, $('stageBarTrack'), () => (last && last.seek.enabled ? media() : null), { hideLabelOnRelease: true });
    }
    // Hovering the seek bar: the nearest hover frame over the time, as on
    // the player's own seek bar.
    if (seek) {
      seek.addEventListener('pointermove', (e) => preview(e.clientX));
      seek.addEventListener('pointerleave', () => preview(null));
      seek.addEventListener('pointerdown', (e) => preview(e.clientX));
    }
    // The seek bar from the keyboard: arrows 5 s, Page Up / Down 10 s, Home / End.
    seek?.addEventListener('keydown', (e) => {
      const el = media();
      if (!el || !last || !last.seek.enabled) return;
      const d = el.duration;
      const steps = { ArrowLeft: -5, ArrowDown: -5, ArrowRight: 5, ArrowUp: 5, PageDown: -10, PageUp: 10 };
      let to = null;
      if (e.key in steps) to = el.currentTime + steps[e.key];
      else if (e.key === 'Home') to = 0;
      else if (e.key === 'End') to = Math.max(0, d - 1);
      if (to === null) return;
      e.preventDefault();
      e.stopPropagation();
      el.currentTime = Math.max(0, Math.min(d, to));
    });
  }

  /**
   * The hover frame over the seek bar at client x (null: hide it). Videos
   * only, and only while hover frames are on (Settings › Library ›
   * Thumbnails); the frames are the player's (thumbs.js scrubUrl, server
   * /scrub/:id/:idx). No frame for the file: the time alone shows (the
   * shared scrub helper's label, player-video.js).
   */
  function preview(x) {
    const seek = $('stageBarSeek');
    const track = $('stageBarTrack');
    if (!seek || !track) return;
    let box = seek.querySelector('.sb-preview');
    const v = last;
    const hoverOn = typeof thumbHoverOn !== 'function' || thumbHoverOn();
    const want = x != null && v && v.seek.enabled && v.id && v.mediaType === 'video' && hoverOn
      && (typeof canShowThumb !== 'function' || canShowThumb({ id: v.id, media_type: 'video' }));
    if (!want) { if (box) box.classList.remove('on'); return; }
    if (!box) {
      box = document.createElement('div');
      box.className = 'sb-preview';
      box.setAttribute('aria-hidden', 'true');
      box.innerHTML = '<img alt="" draggable="false">';
      seek.appendChild(box);
    }
    const img = box.querySelector('img');
    const rect = track.getBoundingClientRect();
    const frameIndex = typeof DockGeom !== 'undefined' && DockGeom.scrubFrameIndex ? DockGeom.scrubFrameIndex : null;
    const p = StageBarRules.previewAt(x, rect.left, rect.width, v.seek.d, frameIndex);
    const key = `${v.id}/${p.idx}`;
    if (box.dataset.key !== key) {
      box.dataset.key = key;
      box.classList.remove('sb-pv-none');
      img.onerror = () => { if (box.dataset.key === key) box.classList.add('sb-pv-none'); };
      img.src = typeof scrubUrl === 'function' ? scrubUrl(v.id, p.idx) : `/scrub/${v.id}/${p.idx}`;
    }
    const half = (box.offsetWidth || 160) / 2;
    box.style.left = `${Math.max(half, Math.min(rect.width - half, p.x))}px`;
    box.classList.add('on');
  }

  function setGlyph(btn, emoji, icon) {
    if (!btn) return;
    const key = `${emoji}|${icon}`;
    if (btn.dataset.glyph === key) return;
    btn.dataset.glyph = key;
    const span = btn.querySelector('.sb-g') || btn;
    span.innerHTML = typeof vaultIconSwap === 'function' ? vaultIconSwap(emoji, icon) : emoji;
  }

  /** Draw a view (StageBarRules.view) and the still (thumb: its URL or ''). */
  function paint(v, { thumb = '' } = {}) {
    if (!v) return;
    last = v;
    const bar = $('stageBar');
    if (!bar) return;
    const title = $('stageBarTitle');
    if (title) {
      title.textContent = v.title;
      // The name finds the file's tile (case 'find'). Privacy mode: no name in
      // the tooltip, whatever the view says (the CSS blurs the text too).
      const find = v.hasFile ? 'Show this file in the library' : '';
      title.title = document.body.classList.contains('pm-names') ? find : [v.title, find].filter(Boolean).join('\n');
    }
    const pill = $('stageBarPill');
    if (pill) {
      pill.classList.toggle('sb-pill-live', v.pill.live);
      const w = pill.querySelector('.sb-pill-word');
      if (w && w.textContent !== v.pill.word) w.textContent = v.pill.word;
    }
    const note = $('stageBarNote');
    if (note && note.textContent !== v.note) { note.textContent = v.note; note.title = v.note; }
    bar.classList.toggle('sb-has-note', !!v.note);

    // Back to Stage (only while the user is away from the list Stage plays)
    // and Basic Stage's way back into picture-in-picture.
    const back = $('stageBarReturn');
    if (back && v.back) {
      back.hidden = !v.back.show;
      back.title = v.back.title;
      back.setAttribute('aria-label', v.back.title);
    }
    // Preview: while a file is on Stage.
    const preview = $('stageBarPreview');
    if (preview && v.preview) preview.hidden = !v.preview.show;
    const reopen = $('stageBarReopen');
    if (reopen && v.reopen) {
      reopen.hidden = !v.reopen.show;
      reopen.title = v.reopen.label;
    }
    bar.classList.toggle('sb-pip-closed', !!(v.reopen && v.reopen.show));

    // The track count and the time left, left of + Tag. Its words growing or
    // shrinking (a digit, the time coming or going) lays the bar out again.
    const count = $('stageBarCount');
    if (count && v.count) {
      const trackEl = $('stageBarCountTrack');
      const timeEl = $('stageBarCountTime');
      const endsEl = $('stageBarCountEnds');
      const ends = v.count.ends || '';
      const was = `${count.hidden ? '' : `${trackEl ? trackEl.textContent : ''}${timeEl ? timeEl.textContent : ''}${endsEl ? endsEl.textContent : ''}`}`;
      const sep = v.count.track ? ' · ' : '';
      if (trackEl) trackEl.textContent = v.count.track;
      if (timeEl) { timeEl.textContent = v.count.time ? `${sep}${v.count.time}` : ''; timeEl.hidden = !v.count.time; }
      if (endsEl) { endsEl.textContent = ends ? ` · ${ends}` : ''; endsEl.hidden = !ends; }
      count.hidden = !(v.count.track || v.count.time);
      count.title = [v.count.track, v.count.time, ends].filter(Boolean).join(', ');
      const now = count.hidden ? '' : `${v.count.track}${v.count.time ? `${sep}${v.count.time}` : ''}${ends ? ` · ${ends}` : ''}`;
      if (was.length !== now.length && on) relayout();
    }

    const img = $('stageBarThumbImg');
    const front = $('stageBarFront');
    if (front) { front.title = v.front; front.setAttribute('aria-label', v.front); }
    if (img) {
      if (!thumb) { img.hidden = true; img.removeAttribute('src'); delete img.dataset.src; }
      else if (img.dataset.src !== thumb) {
        img.dataset.src = thumb;
        img.hidden = true;
        img.style.display = '';
        delete img.dataset.thumbTry;
        front?.classList.remove('thumb-fallback');
        img.onload = () => { img.hidden = false; img.style.display = ''; front?.classList.remove('thumb-fallback'); };
        img.onerror = () => { img.hidden = true; };
        img.src = thumb;
      }
    }

    for (const id of ['stageBarPrev', 'stageBarNext', 'stageBarPlay']) { const b = $(id); if (b) b.disabled = !v.hasFile; }
    for (const id of ['stageBarBack', 'stageBarFwd']) { const b = $(id); if (b) b.disabled = !v.seek.enabled; }
    const play = $('stageBarPlay');
    if (play) {
      setGlyph(play, v.play.paused ? '▶︎' : '⏸︎', v.play.paused ? 'play' : 'pause');
      play.setAttribute('aria-label', v.play.label);
      play.title = `${v.play.label} (Space)`;
      play.classList.toggle('is-paused', v.play.paused);
    }

    const seek = $('stageBarSeek');
    const fill = $('stageBarFill');
    if (fill && !(seek && seek.classList.contains('scrubbing'))) fill.style.width = `${(v.seek.fraction * 100).toFixed(3)}%`;
    if (seek) {
      seek.classList.toggle('sb-seek-off', !v.seek.enabled);
      seek.setAttribute('aria-disabled', v.seek.enabled ? 'false' : 'true');
      seek.tabIndex = v.seek.enabled ? 0 : -1;
      seek.setAttribute('aria-valuemax', String(Math.round(v.seek.d || 0)));
      seek.setAttribute('aria-valuenow', String(Math.round(v.seek.t || 0)));
      seek.setAttribute('aria-valuetext', v.seek.enabled ? `${v.seek.now} of ${v.seek.end}` : (v.seek.end || 'Nothing to seek'));
    }
    const nowEl = $('stageBarNow');
    if (nowEl) nowEl.textContent = v.seek.now;
    const endEl = $('stageBarEnd');
    if (endEl) endEl.textContent = v.seek.end;

    const un = $('stageBarUpNext');
    if (un) un.setAttribute('aria-label', v.upNext.label);
    const badge = $('stageBarUpNextCount');
    if (badge) {
      const was = badge.hidden ? '' : badge.textContent;
      badge.textContent = String(v.upNext.count);
      badge.hidden = !v.upNext.count;
      // The count coming, going or gaining a digit changes the right side's width: lay out again.
      const now = badge.hidden ? '' : badge.textContent;
      if (was.length !== now.length && on) relayout();
    }

    const rep = $('stageBarRepeat');
    if (rep) {
      setGlyph(rep, v.repeat.mode === 'one' ? '🔂' : '🔁', v.repeat.mode === 'one' ? 'repeat-one' : 'repeat');
      rep.title = v.repeat.title;
      rep.setAttribute('aria-label', v.repeat.label);
      rep.classList.toggle('on', v.repeat.mode !== 'off');
      rep.dataset.mode = v.repeat.mode;
    }
    const subs = $('stageBarSubs');
    if (subs && v.subs) {
      setGlyph(subs, 'CC', 'cc');
      subs.classList.toggle('on', v.subs.on);
      subs.classList.toggle('off', v.subs.off);
      if (subs.getAttribute('aria-label') !== v.subs.label) { subs.setAttribute('aria-label', v.subs.label); subs.title = v.subs.label; }
      // Off with nothing but a toast behind it: no menu to announce.
      if (v.subs.menu) subs.setAttribute('aria-haspopup', 'menu'); else subs.removeAttribute('aria-haspopup');
      // Shown or hidden changes the right side's width: lay out again.
      if (subs.hidden !== !v.subs.show) { subs.hidden = !v.subs.show; if (on) relayout(); }
    }
    const toy = $('stageBarToy');
    if (toy && v.toy) {
      setGlyph(toy, '〰', 'toy');
      toy.classList.toggle('on', v.toy.on);
      toy.classList.toggle('off', v.toy.off);
      toy.classList.toggle('warn', v.toy.warn);
      if (toy.getAttribute('aria-label') !== v.toy.label) { toy.setAttribute('aria-label', v.toy.label); toy.title = v.toy.label; }
      // Not set up: a toast, no menu to announce.
      if (v.toy.menu) toy.setAttribute('aria-haspopup', 'menu'); else toy.removeAttribute('aria-haspopup');
      if (toy.hidden !== !v.toy.show) { toy.hidden = !v.toy.show; if (on) relayout(); }
    }
    const hold = $('stageBarHold');
    if (hold) {
      hold.title = v.hold.title;
      hold.setAttribute('aria-pressed', v.hold.on ? 'true' : 'false');
      hold.classList.toggle('on', v.hold.on);
    }
    const mute = $('stageBarMute');
    if (mute) {
      setGlyph(mute, v.volume.silent ? '🔇' : '🔊', v.volume.silent ? 'mute' : 'volume');
      // On a narrow bar the slider opens where the tooltip would be.
      const noTip = !!$('stageBar')?.classList.contains('sb-no-volslider');
      mute.title = noTip ? '' : v.volume.title;
      if (noTip && mute.removeAttribute) mute.removeAttribute('data-tip');   // tooltip.js moved an earlier title there
      mute.setAttribute('aria-label', v.volume.title);
      mute.setAttribute('aria-pressed', v.volume.silent ? 'true' : 'false');
    }
    const slider = $('stageBarVol');
    if (slider && !slider.matches(':active')) {
      slider.max = String(v.volume.max);
      slider.value = String(v.volume.value);
    }
    // The file's favorite and rating, after its name: nothing until its row is
    // known (a new file shows its own values at once, or none), never another's.
    const rateBox = $('stageBarRate');
    if (rateBox && v.rate) {
      const r = v.rate;
      if (r.show) {
        const fave = $('stageBarFave');
        if (fave) {
          fave.classList.toggle('on', r.starred);
          fave.setAttribute('aria-pressed', r.starred ? 'true' : 'false');
          if (fave.title !== r.fave.title) { fave.title = r.fave.title; fave.setAttribute('aria-label', r.fave.title); }
        }
        paintStars($('stageBarStars'), r);
        const pick = $('stageBarRatePick');
        if (pick) {
          pick.classList.toggle('rated', r.rating > 0);
          const star = pick.querySelector('.pk-star');
          const glyph = r.rating ? '★' : '☆';
          if (star && star.textContent !== glyph) star.textContent = glyph;
          const num = pick.querySelector('.pk-num');
          if (num && num.textContent !== r.pick.text) num.textContent = r.pick.text;
          if (pick.title !== r.pick.label) { pick.title = r.pick.label; pick.setAttribute('aria-label', r.pick.label); }
        }
        if (ratePopOpen()) paintRatePop(r);
      } else closeRatePop();
      rateBox.hidden = !r.show;
    }
    // + Tag shows the file on Stage's stream tags.
    if (typeof StreamTags !== 'undefined') StreamTags.paintStage(v.hasFile ? v.id : null);
  }

  /**
   * The Flow order hook: a short "tempo · energy" line beside the status
   * pill, for the file on Stage. '' (or nothing) empties it. Kept across
   * paints and across Stage closing and opening again: the caller sets it
   * whenever the file on Stage changes.
   */
  function setFlowText(text) {
    flowText = String(text == null ? '' : text);
    const el = $('stageBarFlow');
    if (!el) return;
    el.textContent = flowText;
    el.hidden = !flowText;
  }

  /**
   * Where things that open from the bar sit, as a rect: 'upnext' and 'menu'
   * line up with their button, 'tips' with the bar's right end; the top is
   * the bar's top (they open above it). Null while the bar is not shown.
   */
  function anchorRect(kind) {
    const bar = $('stageBar');
    if (!on || !bar) return null;
    const b = bar.getBoundingClientRect();
    const btn = kind === 'upnext' ? $('stageBarUpNext') : kind === 'menu' ? $('stageBarMenu') : kind === 'log' ? $('stageBarLog') : kind === 'subs' ? $('stageBarSubs') : kind === 'toy' ? $('stageBarToy') : kind === 'ratepick' ? $('stageBarRatePick') : null;
    const r = btn ? btn.getBoundingClientRect() : { left: b.right - 380, right: b.right - 12 };
    return { left: r.left, right: r.right, top: b.top, bottom: b.bottom, width: r.right - r.left, height: b.height };
  }

  /** Pieces the bar is too narrow for now (Repeat and Hold go into the Stage menu). */
  function dropped() {
    const out = {};
    for (const k of Object.keys(fitNow)) if (!fitNow[k]) out[k] = true;
    return on ? out : {};
  }

  return { show, hide, paint, relayout, dropped, plan: () => lastPlan, setFlowText, closeRatePop, ratePopOpen, flowText: () => flowText, anchorRect, shown: () => on, contains: (el) => !!el && !!$('stageBar')?.contains(el) };
})();

if (typeof window !== 'undefined') { window.StageBarRules = StageBarRules; window.StageBar = StageBar; }
