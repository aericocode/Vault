/* =========================================================================
   SETTINGS › STAGE - the window shared in Discord (PLAYLISTS_SPEC 5).

   One page (player-lib/settings.js draws it: RENDERERS.stage,
   wired by stageSettingsWire). The values live on the server
   (GET / POST /api/stage/settings, lib/stage/settings.js), because the
   server runs Stage (mpv) and acts on them; an open Stage takes a change at
   once.

   The Player row says where mpv is (GET /api/stage/mpv). "Choose mpv…" asks
   the server to open the native file picker (POST /api/stage/mpv/choose):
   the page never sends a path, and the server checks what was picked.

   Four tabs (Window, On screen, Sound, Flow order) over the rows; Lanes
   and stream tags stay below them. On screen opens with "On
   the Stage picture": three rows of pills for what mpv Stage draws (Show:
   Name, Time, Line, Countdown, Subtitles, Nothing; the subtitle options
   show under Show while Subtitles is on), when it appears (as a file starts,
   when the mouse moves) and what stays on after (Time, Line), then a small
   drawn preview of the picture at a moment picked; Set up beside Countdown
   opens the countdown's three rows in place. The player's and the Wall's
   own two rows follow.

   A card of rows (settings-kit.js).

   The toy on Stage has its own page, Settings › Toys
   (player-lib/toys-settings-ui.js), on these same settings: it saves
   through _stageSettingsSave and is painted by _stageSettingsPaint.
   ========================================================================= */

const STAGE_SETTINGS_DEFAULTS = {
  showName: true, nameSeconds: 3, progressAlways: false, windowName: 'Vault Stage', imageSeconds: 8,
  cursorSeconds: 1, openSize: 'free', muteVault: true, tips: true, player: 'auto',
  evenLoudness: true, flowMeasure: 'use', flowShuffle: false, hwDecoding: true, flowEdges: 'auto',
  xwayland: true,
  warnOn: false, warnMinutes: [30, 15, 10], countdownOn: false, countdownMinutes: 5,
  countdownCorner: 'top-right', countdownSize: 'medium',
  pictureNothing: false, pictureName: true, pictureTime: true, pictureLine: true, pictureTimeFormat: 'left',
  pictureStart: true, pictureSeconds: 3, pictureMouse: true, pictureStayTime: false, pictureStayLine: false,
  pictureCountdownWas: 'both',
  subsOn: false, subsFor: 'all', subsVault: true, subsFile: true, subsSize: 'medium', subsPlace: 'bottom', subsLook: 'box', subsSpeakers: true,
  toyOn: false, toyAddress: '', toyPort: 20010, toyDevice: '', toyMotors: ['Vibrate'], toyMin: 2, toyMax: 20, toyLeadMs: 120, toyFeel: 'energy',
  beatSensitivity: 2, toyKnown: {},
};

// The countdown on mpv Stage's picture (player-lib/stage-countdown.js).
const STAGE_CORNER_OPTIONS = [
  { value: 'top-right', label: 'Top right' },
  { value: 'top-left', label: 'Top left' },
  { value: 'bottom-right', label: 'Bottom right' },
  { value: 'bottom-left', label: 'Bottom left' },
];
const STAGE_COUNTDOWN_SIZE_OPTIONS = [
  { value: 'small', label: 'Small' },
  { value: 'medium', label: 'Medium' },
  { value: 'large', label: 'Large' },
];

const STAGE_FLOW_MEASURE_OPTIONS = [
  { value: 'use', label: 'Only when I use Flow' },
  { value: 'new', label: 'New files too' },
  { value: 'all', label: 'Whole library now' },
];

// Ignore calm intros and credits (player-lib/flow-order.js, Calm edges).
const STAGE_FLOW_EDGES_OPTIONS = [
  { value: 'auto', label: 'Auto' },
  { value: 'off', label: 'Off' },
  { value: '15', label: '15 s' },
  { value: '30', label: '30 s' },
];

// The player's name moment and progress line (player-lib/track-progress.js fromStage):
// the player and the Wall only. Stage has its own pills ("On the Stage picture").
const STAGE_NAME_DESC = 'The name of the file, top left in the player, with the time left and the pink progress line, for this many seconds as a file opens.';
const STAGE_PROGRESS_DESC = 'The pink line along the top of the picture stays on in the player and on the Wall. The name and time left still fade.';

/* ── "On the Stage picture": what mpv Stage draws, and when ─────────────────
   Pills, one click each (lib/stage/settings.js picture* keys; the engine
   reads them through TrackProgress.stagePicture). Nothing clears the four
   and a second click brings back the ones that were on: they stay stored,
   pictureNothing hides them. The Countdown pill is warnOn and countdownOn. */

const STAGE_PIC_ITEMS = [
  { id: 'name', key: 'pictureName', label: 'Name' },
  { id: 'time', key: 'pictureTime', label: 'Time' },
  { id: 'line', key: 'pictureLine', label: 'Line' },
  { id: 'countdown', label: 'Countdown' },
];
// Appear: the brief moments. Stay on after: what is still there at rest.
const STAGE_PIC_APPEAR = [
  { key: 'pictureStart', label: 'As a file starts' },
  { key: 'pictureMouse', label: 'When the mouse moves' },
];
const STAGE_PIC_STAY = [
  { key: 'pictureStayTime', item: 'time', label: 'Time' },
  { key: 'pictureStayLine', item: 'line', label: 'Line' },
];
const STAGE_PIC_FORMATS = [
  { value: 'both', label: '6:22 / 15:12', title: 'Time played and length' },
  { value: 'left', label: '8:50 left', title: 'Time left in the file' },
];
// The preview's moments (TrackProgress.stageMoment).
const STAGE_PIC_MOMENTS = [
  { id: 'start', label: 'File starts' },
  { id: 'rest', label: 'Playing, at rest' },
  { id: 'mouse', label: 'Mouse moves' },
];
const STAGE_CD_NOTHING = 'Nothing is on, so the countdown and warnings do not show on Stage. Click Nothing again to bring back what was on.';
const STAGE_PIC_NOTE = 'These apply to Stage only. The main player and the Wall keep their own behavior. Full Stage only: Basic Stage is the browser’s picture-in-picture window and shows the video alone.';

/** Each pill's state: Show, Nothing, Appear, Stay on after, and which are dimmed. */
function _stPicState(s) {
  const raw = {
    name: s.pictureName !== false,
    time: s.pictureTime !== false,
    line: s.pictureLine !== false,
    countdown: s.warnOn === true || s.countdownOn === true,
  };
  const hidden = s.pictureNothing === true;
  const items = hidden ? { name: false, time: false, line: false, countdown: false } : raw;
  // quiet: none of the four drawn. Nothing also needs Subtitles off (they are drawn too).
  const quiet = !items.name && !items.time && !items.line && !items.countdown;
  const subs = s.subsOn === true;
  const nothing = quiet && !subs;
  const appear = { pictureStart: s.pictureStart !== false, pictureMouse: s.pictureMouse !== false };
  const stay = { pictureStayTime: s.pictureStayTime === true, pictureStayLine: s.pictureStayLine === true };
  // A Stay pill means something only while its item shows; the Appear pills only while the name, time or line does.
  const stayLive = { pictureStayTime: items.time, pictureStayLine: items.line };
  const appearLive = items.name || items.time || items.line;
  const stays = (stay.pictureStayTime && items.time) || (stay.pictureStayLine && items.line);
  return {
    // stored: what is on under Nothing. The format pills and Set up follow it, so
    // turning Nothing on or off moves no pill (Nothing stays under the mouse).
    items, stored: raw, quiet, subs, nothing, appear, stay, stayLive, appearLive,
    format: s.pictureTimeFormat === 'both' ? 'both' : 'left',
    // Neither moment picked and nothing stays: the name, time and line never show.
    never: appearLive && !appear.pictureStart && !appear.pictureMouse && !stays,
  };
}

/** Which of the countdown's two are on: 'both', 'warn', 'clock', or '' for neither. */
function _stCountdownWas(s) {
  const w = s.warnOn === true, c = s.countdownOn === true;
  return w && c ? 'both' : w ? 'warn' : c ? 'clock' : '';
}

/** The patch for a click on Name, Time, Line or Countdown. */
function _stPicItemPatch(s, id) {
  const st = _stPicState(s);
  const on = !st.items[id];
  const patch = {};
  const was = _stCountdownWas(s);
  if (s.pictureNothing === true) {
    // Leaving Nothing by turning one pill on: only that one is on.
    Object.assign(patch, { pictureNothing: false, pictureName: false, pictureTime: false, pictureLine: false, warnOn: false, countdownOn: false });
    if (was) patch.pictureCountdownWas = was;
  }
  if (id === 'countdown') {
    if (s.pictureNothing === true && was) {
      // The warnings and the clock kept as they were.
      delete patch.warnOn; delete patch.countdownOn; delete patch.pictureCountdownWas;
    } else if (on) {
      // Back to the ones that were on when the pill went off (both, the first time).
      const back = s.pictureCountdownWas === 'warn' || s.pictureCountdownWas === 'clock' ? s.pictureCountdownWas : 'both';
      patch.warnOn = back !== 'clock';
      patch.countdownOn = back !== 'warn';
    } else {
      // Off: both, and which were on is kept for the next click.
      Object.assign(patch, { warnOn: false, countdownOn: false, pictureCountdownWas: was });
    }
  } else {
    patch[STAGE_PIC_ITEMS.find(i => i.id === id).key] = on;
  }
  return patch;
}

/** The patch for a click on Subtitles: subsOn, nothing else (Show for and the look are kept while off). */
function _stPicSubsPatch(s) {
  return { subsOn: s.subsOn !== true };
}

/** The patch for a click on Nothing: on (Subtitles off too), or back to what was on before (Subtitles stay off). */
function _stPicNothingPatch(s) {
  const st = _stPicState(s);
  if (!st.nothing) return st.subs ? { pictureNothing: true, subsOn: false } : { pictureNothing: true };
  const hidden = s.pictureNothing === true;
  const kept = hidden && (s.pictureName !== false || s.pictureTime !== false || s.pictureLine !== false || s.warnOn === true || s.countdownOn === true);
  if (kept) return { pictureNothing: false };
  // Nothing was on before either (each pill turned off by hand): the name, the time and the line.
  return { pictureNothing: false, pictureName: true, pictureTime: true, pictureLine: true };
}

/** The patch for a click on an Appear or Stay pill; null for a Stay pill whose item is off (it keeps its value). */
function _stPicWhenPatch(s, key) {
  const st = _stPicState(s);
  if (key in st.appear) return { [key]: !st.appear[key] };
  if (key in st.stay) return st.stayLive[key] ? { [key]: !st.stay[key] } : null;
  return null;
}

/** Why a Stay pill does nothing now: its item is off in Show. */
function _stStayWhy(x) { return `Turn on ${x.label} in Show first`; }

/** The short line under the rows, or '' when there is nothing to say. */
function _stPicHint(st) {
  if (st.never) return 'Neither moment is picked and nothing stays on, so the name, time and line never show.';
  return '';
}

/** Privacy mode hides file names (stage-control.js sends Stage no names then). */
function _stNamesHidden() {
  return typeof document !== 'undefined' && !!document.body && !!document.body.classList && document.body.classList.contains('pm-names');
}

/** The picture time in the preview: a file 15:12 long, at 6:22. */
const STAGE_PREVIEW_T = 382;
const STAGE_PREVIEW_D = 912;
let _stagePreviewMoment = 'start';

/**
 * The drawn Stage picture under the pills: what the engine draws with these
 * settings at the moment picked, decided by the same function
 * (TrackProgress.stagePicture and stageMoment), in the same order (the time
 * first when it stays on). The countdown is one state Stage can really show:
 * the clock a second under its minutes when the clock is on, else the
 * shortest warning, at the size picked. Privacy mode hiding file names: no
 * name, as Stage draws it then.
 */
function _stagePreviewHtml(s) {
  if (typeof TrackProgress === 'undefined' || typeof TrackProgress.stageMoment !== 'function') return '';
  const p = TrackProgress.stagePicture(s);
  const show = TrackProgress.stageMoment(p, _stagePreviewMoment);
  const time = show.time ? TrackProgress.timeText(STAGE_PREVIEW_T, STAGE_PREVIEW_D, p.format) : '';
  const frac = STAGE_PREVIEW_T / STAGE_PREVIEW_D;
  const C = typeof StageCountdown !== 'undefined' ? StageCountdown : null;
  const clockMin = Math.max(1, Number(s.countdownMinutes) || 5);
  const warnMin = Array.isArray(s.warnMinutes) && s.warnMinutes.length ? Math.min(...s.warnMinutes) : 10;
  const clock = show.countdown && s.countdownOn === true ? (C ? C.clock(clockMin * 60 - 1) : `${clockMin - 1}:59`) : '';
  const warn = show.countdown && !clock && s.warnOn === true ? (C ? C.warningText(warnMin) : `${warnMin} minutes left`) : '';
  const corner = ['top-left', 'top-right', 'bottom-left', 'bottom-right'].includes(s.countdownCorner) ? s.countdownCorner : 'top-right';
  const size = ['small', 'medium', 'large'].includes(s.countdownSize) ? s.countdownSize : 'medium';
  const named = show.name && !_stNamesHidden();
  const o = s.subsOn === true ? _stSubs(s) : null;
  const any = named || time || show.line || clock || warn || !!o;
  const name = named ? '<span class="stage-pv-n">File name</span>' : '';
  const t = time ? `<span class="stage-pv-t">${_stEsc(time)}</span>` : '';
  const timeFirst = !!(t && p.time && p.stayTime);
  const label = name || t ? `<div class="stage-pv-name">${timeFirst ? t + name : name + t}</div>` : '';
  const line = show.line ? `<div class="stage-pv-line"><i style="width:${(frac * 100).toFixed(1)}%"></i></div>` : '';
  const cd = clock || warn ? `<div class="stage-pv-cd stage-pv-${corner} stage-pv-cd-${size}"><span class="stage-pv-c">${_stEsc(clock || warn)}</span></div>` : '';
  // Subtitles: two lines in the size, place and look picked (the second in the
  // second speaker's color), lifted above the name and time at the bottom, as Stage does.
  const sv = o ? `<span class="stage-sv stage-sv-${o.subsPlace} stage-sv-${o.subsSize} stage-sv-${o.subsLook}${o.subsPlace === 'bottom' && label ? ' stage-sv-lift' : ''}">`
    + '<span class="stage-sv-l">The train leaves at nine.</span>'
    + `<span class="stage-sv-l${o.subsSpeakers ? ' stage-sv-2' : ''}">Then we have time for coffee.</span></span>` : '';
  const words = !any ? 'Nothing on the picture'
    : `What Stage draws at this moment${o ? `, with two subtitle lines at the ${o.subsPlace}, ${o.subsSpeakers ? 'one white and one yellow' : 'both white'}` : ''}`;
  return `<div class="stage-pv-pic" role="img" aria-label="${_stEsc(words)}">${line}${label}${sv}${cd}</div>`
    + `<span class="stage-pv-note"${any ? ' hidden' : ''}>Nothing on the picture</span>`;
}

/** The pill rows, the countdown rows (Set up) under Show, and the preview. */
function _stagePictureRows(s) {
  const st = _stPicState(s);
  const press = (on) => `aria-pressed="${on ? 'true' : 'false'}"`;
  const dim = (on) => (on ? ' dim' : '');
  const item = (i) => `<button type="button" class="stage-pic-chip" data-stage-pic="${i.id}" ${press(st.items[i.id])}>${i.label}</button>`;
  const fmt = `<span class="stage-pic-fmt${dim(st.quiet)}" role="group" aria-label="How the time shows" data-stage-pic-fmts${st.stored.time ? '' : ' hidden'}>${STAGE_PIC_FORMATS.map(f => `<button type="button" data-stage-pic-fmt="${f.value}" title="${_stEsc(f.title)}" ${press(st.format === f.value)}>${_stEsc(f.label)}</button>`).join('')}</span>`;
  // The rows may be open with the pill off (Settings search opens them): Done shows whenever they do.
  const open = _stageCdOpen;
  const setup = `<button type="button" class="stage-pic-link" data-stage-cd-toggle aria-controls="stageCdMore" aria-expanded="${open}"${st.stored.countdown || open ? '' : ' hidden'}>${open ? 'Done' : 'Set up'}</button>`;
  const row = (label, id, group, body) => `<div class="stage-pic-line"><span class="stage-pic-label" id="${id}">${label}</span>`
    + `<span class="stage-pic-chips" role="group" aria-label="${_stEsc(group)}">${body}</span></div>`;
  const showRow = row('Show', 'stagePicShow', 'What Stage draws on the picture',
    item(STAGE_PIC_ITEMS[0]) + item(STAGE_PIC_ITEMS[1]) + fmt + item(STAGE_PIC_ITEMS[2])
    + `<span class="stage-pic-pair">${item(STAGE_PIC_ITEMS[3])}${setup}</span>`
    // Subtitles: its options show under this line only while it is on. Settings search lands here.
    + `<button type="button" class="stage-pic-chip" data-stage-pic="subs" data-sfind="stageSubtitles" aria-controls="stageSubsOpts" ${press(st.subs)}>Subtitles</button>`
    + '<span class="stage-pic-sep" aria-hidden="true"></span>'
    + `<button type="button" class="stage-pic-chip stage-pic-nothing" data-stage-pic="nothing" ${press(st.nothing)}>Nothing</button>`);
  const appearDim = !st.appearLive;
  const startOn = st.appear.pictureStart;
  const appearRow = row('Appear', 'stagePicAppear', 'When the name, time and line appear',
    `<span class="stage-pic-chip stage-pic-with${startOn ? ' on' : ''}${dim(appearDim)}" data-stage-pic-wrap="pictureStart">`
    + `<button type="button" class="stage-pic-in" data-stage-pic-when="pictureStart" ${press(startOn)}>${STAGE_PIC_APPEAR[0].label}</button>`
    + _stNum('pictureSeconds', s.pictureSeconds, 1, 30, 'Seconds they show') + '</span>'
    + `<button type="button" class="stage-pic-chip${dim(appearDim)}" data-stage-pic-when="pictureMouse" ${press(st.appear.pictureMouse)}>${STAGE_PIC_APPEAR[1].label}</button>`);
  // A Stay pill whose item is off says why to a screen reader too (aria-describedby), not only in its tooltip.
  const stayRow = row('Stay on after', 'stagePicStay', 'What stays on after the moment ends',
    STAGE_PIC_STAY.map(x => {
      const live = st.stayLive[x.key];
      const why = `${x.key}Why`;
      return `<button type="button" class="stage-pic-chip${dim(!live)}" data-stage-pic-when="${x.key}" ${press(st.stay[x.key])}${live ? '' : ` aria-disabled="true" aria-describedby="${why}"`}`
        + ` title="${_stEsc(live ? `Keep the ${x.item} on while the file plays` : _stStayWhy(x))}">${x.label}</button>`
        + `<span class="stage-pic-why" id="${why}" hidden>${_stEsc(_stStayWhy(x))}</span>`;
    }).join(''));
  const hint = _stPicHint(st);
  const moments = `<span class="stage-pv-moments" role="group" aria-label="Moment to preview">${STAGE_PIC_MOMENTS.map(m => `<button type="button" data-stage-pv-moment="${m.id}" ${press(_stagePreviewMoment === m.id)}>${m.label}</button>`).join('')}</span>`;
  return settingsRowHtml({ cls: 'stage-pic-row', sfind: 'stagePicture', title: 'On the Stage picture', extra: showRow + _stageSubsOptsHtml(s) })
    + `<div class="stage-cd-more" id="stageCdMore" data-stage-cd-more${open ? '' : ' hidden'}>`
    // Only while the Nothing pill is pressed (with Subtitles on it is not, and a click on it turns them off).
    + `<p class="settings-note stage-cd-nothing" data-stage-cd-nothing${st.nothing ? '' : ' hidden'}>${_stEsc(STAGE_CD_NOTHING)}</p>`
    + `${_stageCountdownRows(s)}</div>`
    + settingsRowHtml({
      cls: 'stage-pic-row stage-pic-row-when', sfind: 'stagePictureWhen', title: '',
      // Appear and Stay on after share one line when there is room.
      extra: `<div class="stage-pic-when">${appearRow}${stayRow}</div>`
        + `<span class="stage-pic-hint" data-stage-pic-hint${hint ? '' : ' hidden'}>${_stEsc(hint)}</span>`
        // The note sits beside the preview, in the room it leaves, not on lines of its own.
        + `<div class="stage-pv">${moments}<div class="stage-pv-box" data-stage-pv>${_stagePreviewHtml(s)}</div>`
        + `<p class="settings-note stage-pic-note">${_stEsc(STAGE_PIC_NOTE)}</p></div>`,
    });
}

/** Put the pills and the preview back as the settings say (after a click, a save, or the first load). */
function _stagePicPaint(root, s) {
  const st = _stPicState(s);
  const press = (el, on) => el.setAttribute('aria-pressed', on ? 'true' : 'false');
  root.querySelectorAll('[data-stage-pic]').forEach((b) => {
    const id = b.dataset.stagePic;
    press(b, id === 'nothing' ? st.nothing : id === 'subs' ? st.subs : st.items[id]);
  });
  root.querySelectorAll('[data-stage-pic-fmts]').forEach((el) => { el.hidden = !st.stored.time; el.classList.toggle('dim', st.quiet); });
  root.querySelectorAll('[data-stage-pic-fmt]').forEach((b) => press(b, b.dataset.stagePicFmt === st.format));
  root.querySelectorAll('[data-stage-pic-when]').forEach((b) => {
    const k = b.dataset.stagePicWhen;
    if (k in st.appear) {
      press(b, st.appear[k]);
      if (k === 'pictureMouse') b.classList.toggle('dim', !st.appearLive);
    } else if (k in st.stay) {
      press(b, st.stay[k]);
      const live = st.stayLive[k];
      b.classList.toggle('dim', !live);
      const x = STAGE_PIC_STAY.find(y => y.key === k);
      if (live) { b.removeAttribute('aria-disabled'); b.removeAttribute('aria-describedby'); } else { b.setAttribute('aria-disabled', 'true'); b.setAttribute('aria-describedby', `${k}Why`); }
      b.title = live ? `Keep the ${x.item} on while the file plays` : _stStayWhy(x);
    }
  });
  root.querySelectorAll('[data-stage-pic-wrap]').forEach((w) => {
    w.classList.toggle('on', st.appear.pictureStart);
    w.classList.toggle('dim', !st.appearLive);
  });
  root.querySelectorAll('[data-stage-pic-hint]').forEach((el) => { const h = _stPicHint(st); el.textContent = h; el.hidden = !h; });
  root.querySelectorAll('[data-stage-pv-moment]').forEach((b) => press(b, b.dataset.stagePvMoment === _stagePreviewMoment));
  root.querySelectorAll('[data-stage-pv]').forEach((el) => { el.innerHTML = _stagePreviewHtml(s); });
  root.querySelectorAll('[data-stage-cd-toggle]').forEach((b) => { b.hidden = !st.stored.countdown && !_stageCdOpen; });
  root.querySelectorAll('[data-stage-cd-nothing]').forEach((el) => { el.hidden = !st.nothing; });
}

/* ── Subtitles, in "On the Stage picture": mpv Stage draws a file's subtitles ──
   The Subtitles pill on the Show line is subsOn. While it is on, its options
   show in a block under the Show line; while it is off the block is empty and
   hidden. One click per pill, one save (lib/stage/settings.js subs* keys; the
   engine picks the track with player-lib/stage-subs.js). Take them from
   never ends with both off: the last one on stays on. */

const STAGE_SUBS_LINES = [
  { label: 'Show for', key: 'subsFor', group: 'Which files show subtitles', options: [['all', 'Every file'], ['other', 'Other languages only']] },
  { label: 'Take them from', group: 'Where the subtitles come from', toggles: [['subsVault', 'Vault\'s subtitles'], ['subsFile', 'The file\'s own']] },
  { label: 'Size', key: 'subsSize', group: 'Subtitle size', options: [['small', 'Small'], ['medium', 'Medium'], ['large', 'Large']] },
  { label: 'Place', key: 'subsPlace', group: 'Where the subtitles sit', options: [['bottom', 'Bottom'], ['top', 'Top']] },
  { label: 'Look', key: 'subsLook', group: 'How the subtitles look', options: [['box', 'Dark box'], ['outline', 'Outline']], after: [['subsSpeakers', 'Speaker colors']] },
];
const STAGE_SUBS_NOTE = 'Other languages only: English subtitles, for files in another language. The file\'s own are subtitles built into the video, such as in an MKV.';
const STAGE_SUBS_LAST = 'Subtitles come from at least one of these';

/** The settings as the block shows them: a value it does not know reads as the default. */
function _stSubs(s) {
  const d = STAGE_SETTINGS_DEFAULTS;
  const pick = (k, ok) => (ok.includes(s[k]) ? s[k] : d[k]);
  const o = {
    subsOn: s.subsOn === true,
    subsFor: pick('subsFor', ['all', 'other']),
    subsSize: pick('subsSize', ['small', 'medium', 'large']),
    subsPlace: pick('subsPlace', ['bottom', 'top']),
    subsLook: pick('subsLook', ['box', 'outline']),
    subsVault: s.subsVault !== false,
    subsFile: s.subsFile !== false,
    subsSpeakers: s.subsSpeakers !== false,
  };
  if (!o.subsVault && !o.subsFile) o.subsVault = true;
  return o;
}

/** Is k the last source of subtitles still on (it cannot be turned off)? */
function _stSubsLast(o, k) {
  return (k === 'subsVault' || k === 'subsFile') && o[k] && !o[k === 'subsVault' ? 'subsFile' : 'subsVault'];
}

/** The block's lines of pills and its note: '' while Subtitles is off. */
function _stageSubsLinesHtml(s) {
  const o = _stSubs(s);
  if (!o.subsOn) return '';
  const press = (on) => `aria-pressed="${on ? 'true' : 'false'}"`;
  // The last source on says why it cannot be turned off to a screen reader
  // too (aria-describedby), as the Stay pills do; its name stays its label.
  const toggle = ([k, label]) => {
    const last = _stSubsLast(o, k);
    return `<button type="button" class="stage-pic-chip" data-stage-subs-toggle="${k}" ${press(o[k])}`
      + `${last ? ` aria-disabled="true" aria-describedby="${k}Why" title="${_stEsc(STAGE_SUBS_LAST)}"` : ''}>${_stEsc(label)}</button>`
      + (k === 'subsVault' || k === 'subsFile' ? `<span class="stage-pic-why" id="${k}Why" hidden>${_stEsc(STAGE_SUBS_LAST)}</span>` : '');
  };
  const lines = STAGE_SUBS_LINES.map((l) => {
    const body = l.options
      ? l.options.map(([v, label]) => `<button type="button" class="stage-pic-chip" data-stage-subs="${l.key}" data-value="${v}" ${press(o[l.key] === v)}>${_stEsc(label)}</button>`).join('')
      : l.toggles.map(toggle).join('');
    const after = l.after ? '<span class="stage-pic-sep" aria-hidden="true"></span>' + l.after.map(toggle).join('') : '';
    return `<div class="stage-pic-line"><span class="stage-pic-label">${_stEsc(l.label)}</span>`
      + `<span class="stage-pic-chips" role="group" aria-label="${_stEsc(l.group)}">${body}${after}</span></div>`;
  }).join('');
  return '<span class="stage-subs-h" id="stageSubsH">Subtitles</span>'
    + lines + `<p class="settings-note stage-subs-note">${_stEsc(STAGE_SUBS_NOTE)}</p>`;
}

/** The block under the Show line: always there to point at (the pill's aria-controls), empty and hidden while off. */
function _stageSubsOptsHtml(s) {
  const inner = _stageSubsLinesHtml(s);
  return `<div class="stage-subs-opts" id="stageSubsOpts" role="group" aria-labelledby="stageSubsH" data-stage-subs-opts${inner ? '' : ' hidden'}>${inner}</div>`;
}

/** Put the block and its pills back as the settings say (the preview is _stagePicPaint's). */
function _stageSubsPaint(root, s) {
  const o = _stSubs(s);
  root.querySelectorAll('[data-stage-subs-opts]').forEach((el) => {
    // Turned on or off: drawn anew or emptied. Otherwise the pills change in place, so focus stays put.
    if (!o.subsOn) { if (el.innerHTML) el.innerHTML = ''; el.hidden = true; return; }
    if (!el.innerHTML) el.innerHTML = _stageSubsLinesHtml(s);
    el.hidden = false;
  });
  const press = (el, on) => el.setAttribute('aria-pressed', on ? 'true' : 'false');
  root.querySelectorAll('[data-stage-subs]').forEach((b) => press(b, o[b.dataset.stageSubs] === b.dataset.value));
  root.querySelectorAll('[data-stage-subs-toggle]').forEach((b) => {
    const k = b.dataset.stageSubsToggle;
    press(b, o[k]);
    // The last source on cannot be turned off: say so rather than do nothing silently.
    if (_stSubsLast(o, k)) {
      b.setAttribute('aria-disabled', 'true');
      b.setAttribute('aria-describedby', `${k}Why`);
      b.title = STAGE_SUBS_LAST;
    } else {
      b.removeAttribute('aria-disabled');
      b.removeAttribute('aria-describedby');
      b.removeAttribute('title');
    }
  });
}

/** The save for a click on a subtitle pill in the block, or null when it changes nothing. */
function _stSubsPatch(s, el) {
  const o = _stSubs(s);
  if (el.dataset.stageSubs) {
    const k = el.dataset.stageSubs;
    if (!(k in o) || k === 'subsOn') return null;
    return o[k] === el.dataset.value ? null : { [k]: el.dataset.value };
  }
  const k = el.dataset.stageSubsToggle;
  if (!(k in o) || k === 'subsOn') return null;
  if ((k === 'subsVault' || k === 'subsFile') && o[k] && !o[k === 'subsVault' ? 'subsFile' : 'subsVault']) return null;
  return { [k]: !o[k] };
}

const STAGE_BASIC_WORDS = 'Basic (picture-in-picture): no extra program. It shows the address and controls when your mouse is over it, plays videos only, and stays on top.';
let _stageSettings = { ...STAGE_SETTINGS_DEFAULTS };
let _stageMpv = null;          // { found, path, version, source, chosen, chosenProblem, canChoose, choice, sandboxed, platform, display }

/** How to get mpv, in this system's words (the server says which system). */
function _stageMpvHowTo(m) {
  const full = 'For the full Stage (its own window, pictures, a black Hold, sizes), install mpv, a free video player';
  if (m.platform === 'darwin') {
    return `${full}, with Homebrew: brew install mpv. Vault looks in /opt/homebrew/bin, /usr/local/bin, /Applications/mpv.app and on PATH.`;
  }
  if (m.platform && m.platform !== 'win32') {
    return `${full}, from your distribution: sudo apt install mpv (Ubuntu, Debian, Mint), sudo dnf install mpv (Fedora, with RPM Fusion turned on) or sudo pacman -S mpv (Arch). Vault looks in /usr/bin, /usr/local/bin and on PATH. The Flatpak and Snap versions of mpv run in a sandbox that Vault cannot use, so install your distribution’s package instead.`;
  }
  return `${full}, from mpv.io. Vault looks in Program Files and on PATH. If it is somewhere else, choose mpv.exe here.`;
}

/** An mpv that is there but in a sandbox (Linux). */
const STAGE_SANDBOXED_WORDS = {
  flatpak: 'Found mpv as a Flatpak (io.mpv.Mpv). Vault cannot start a Flatpak app itself, and its sandbox keeps it away from your files, so Stage cannot use it.',
  snap: 'Found mpv as a Snap. A Snap app only reaches files in your home folder and keeps its own temporary folder, so Stage cannot use it.',
};

/** What the Player row says about mpv. */
function _stageMpvHtml() {
  const m = _stageMpv;
  if (!m) return '<span class="stage-mpv-line">Looking for mpv…</span>';
  const basic = m.choice === 'basic';
  const placeWarn = !basic && m.display && m.display.wayland && !m.display.placement;
  // All is well: one short line, the path on a quiet second line.
  if (m.found && !m.chosenProblem && !basic && !placeWarn) {
    const ver = m.version ? ` ${_stEsc(m.version)}` : '';
    const where = m.source === 'chosen' ? ', the one you chose' : '';
    return `<span class="stage-mpv-line stage-mpv-ok">mpv${ver} found${where}. Stage uses mpv, its own window (the full Stage).</span>`
      + `<span class="stage-mpv-line stage-mpv-where" title="${_stEsc(m.path)}"><code class="stage-mpv-path">${_stEsc(m.path)}</code></span>`;
  }
  const lines = [];
  if (m.found) {
    const where = m.source === 'chosen' ? ', the one you chose' : '';
    lines.push(`<span class="stage-mpv-line">mpv found: <code class="stage-mpv-path">${_stEsc(m.path)}</code>${m.version ? ` <span class="stage-mpv-ver">(${_stEsc(m.version)}${where})</span>` : (where ? ` <span class="stage-mpv-ver">(${where.slice(2)})</span>` : '')}</span>`);
  } else {
    const sandboxed = STAGE_SANDBOXED_WORDS[m.sandboxed];
    lines.push(`<span class="stage-mpv-line stage-mpv-missing">${sandboxed ? _stEsc(sandboxed) : 'mpv was not found.'}</span>`);
  }
  if (m.chosenProblem) lines.push(`<span class="stage-mpv-line stage-mpv-missing">The mpv you chose can’t be used: ${_stEsc(m.chosenProblem)}</span>`);
  // Which Stage opens now.
  // Linux: a Wayland desktop (GNOME) may not keep the browser's picture-in-picture window on top.
  const basicWords = m.platform && m.platform !== 'win32' && m.platform !== 'darwin'
    ? STAGE_BASIC_WORDS.replace('and stays on top.', 'and stays on top where the desktop allows it.')
    : STAGE_BASIC_WORDS;
  lines.push(`<span class="stage-mpv-line stage-mpv-use">Stage uses: ${basic ? _stEsc(basicWords) : 'mpv, its own window (the full Stage).'}</span>`);
  if (!m.found) {
    lines.push(`<span class="stage-mpv-line stage-mpv-how">${_stEsc(_stageMpvHowTo(m))}</span>`);
  } else if (placeWarn) {
    // A Wayland desktop without XWayland (or with it turned off below): the desktop places the window.
    lines.push('<span class="stage-mpv-line stage-mpv-how">On this desktop, Stage may not open where you last left it, and bringing Stage to the front may do nothing. That is up to the desktop, not Vault.</span>');
  }
  return lines.join('');
}

function _stageMpvButtons() {
  const m = _stageMpv || {};
  const can = m.canChoose !== false;
  const off = can ? '' : ` disabled title="${m.platform && m.platform !== 'win32' ? 'This copy of Vault cannot open a file picker.' : 'This copy of Vault cannot open the Windows file picker.'}"`;
  const p = _stageSettings.player === 'basic' ? 'basic' : 'auto';
  return `<span class="stage-mpv-acts">
          <select class="settings-sel" data-stage-player aria-label="Which Stage">
            <option value="auto"${p === 'auto' ? ' selected' : ''}>Auto: mpv when found, else Basic</option>
            <option value="basic"${p === 'basic' ? ' selected' : ''}>Basic only</option>
          </select>
          <button type="button" class="settings-btn settings-btn-quiet" data-stage-mpv="choose"${off}>Choose mpv…</button>
          ${m.chosen ? '<button type="button" class="settings-btn settings-btn-quiet" data-stage-mpv="forget" title="Forget the mpv you chose and find it again">Find it again</button>' : ''}
        </span>`;
}

const STAGE_XWAYLAND_DESC = 'On a Wayland desktop (GNOME, KDE Plasma and most others), Stage opens through XWayland, so Vault can place it and bring it to the front. Turn this off if the Stage window does not show up. Takes effect the next time Stage opens.';
// The default on such a desktop: Free size uses mpv's own Wayland window whatever this switch says (mpv-args.js windowPlan).
const STAGE_XWAYLAND_DESC_FREE = 'On a Wayland desktop (GNOME, KDE Plasma and most others), Stage at a fixed size (720p, 1080p, 1440p) opens through XWayland, so Vault can place it and bring it to the front. When Stage opens at Free size it uses its own window instead: it has no title bar and you resize it by dragging its edges, but it may not open where you left it or come to the front. Turn this off if the Stage window does not show up at a fixed size. Takes effect the next time Stage opens.';

/** Use XWayland for the Stage window: only on a Wayland desktop that has XWayland. */
function _stageXwaylandRowHtml() {
  const d = _stageMpv && _stageMpv.display;
  if (!d || !d.wayland || !d.xwayland || typeof settingsRowHtml !== 'function') return '';
  const fixed = d.forced ? ' Set by VAULT_STAGE_XWAYLAND for now.' : '';
  return settingsRowHtml({
    tag: 'label', sfind: 'stageXwayland', title: 'Use XWayland for the Stage window',
    desc: (d.freeOwnWindow ? STAGE_XWAYLAND_DESC_FREE : STAGE_XWAYLAND_DESC) + fixed,
    control: `<input type="checkbox" data-stage-xw ${_stageSettings.xwayland !== false ? 'checked' : ''}${d.forced ? ' disabled' : ''}>
        <span class="settings-switch" aria-hidden="true"></span>`,
  });
}

function _stageMpvPaint(root) {
  if (!root) return;
  const box = root.querySelector('[data-stage-mpv-box]');
  if (box) box.innerHTML = _stageMpvHtml();
  const acts = root.querySelector('[data-stage-mpv-acts]');
  if (acts) acts.innerHTML = _stageMpvButtons();
  const xw = root.querySelector('[data-stage-xwayland-row]');
  if (xw) xw.innerHTML = _stageXwaylandRowHtml();
}

async function _stageMpvLoad(root) {
  try {
    const r = await fetch('/api/stage/mpv');
    if (r.ok) _stageMpv = await r.json();
  } catch {}
  _stageMpvPaint(root);
}

async function _stageMpvAct(act, root) {
  try {
    const url = `/api/stage/mpv/${act === 'forget' ? 'forget' : 'choose'}`;
    let r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    let data = await r.json().catch(() => ({}));
    // Off Windows with no desktop dialog: pick mpv in Vault's own folder browser (fs-picker.js).
    if (r.ok && data.fallback && window.vaultFsPicker) {
      const p = await window.vaultFsPicker.fromReply(data, { kind: 'mpv' });
      if (p == null) { _stageMpvPaint(root); return; }
      r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: p }) });
      data = await r.json().catch(() => ({}));
    }
    if (!r.ok) throw Object.assign(new Error(data.error || `Server returned ${r.status}`), { status: r.status });
    if (data.mpv) _stageMpv = data.mpv;
    if (!data.canceled && typeof showToast === 'function') showToast(act === 'forget' ? 'Vault finds mpv by itself again' : 'Stage will use this mpv');
  } catch (err) {
    if (typeof showErrorToast === 'function') showErrorToast(err, act === 'forget' ? 'forgetting the chosen mpv' : 'choosing mpv');
  }
  _stageMpvPaint(root);
}

const STAGE_SIZE_OPTIONS = [
  { value: 'free', label: 'Free size' },
  { value: '720p', label: '720p (1280 × 720)' },
  { value: '1080p', label: '1080p (1920 × 1080)' },
  { value: '1440p', label: '1440p (2560 × 1440)' },
];

function _stEsc(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function _stSwitch(key, on) {
  return `<input type="checkbox" data-stage-setting="${key}" ${on ? 'checked' : ''}>
        <span class="settings-switch" aria-hidden="true"></span>`;
}

function _stNum(key, value, min, max, label, unit = 's') {
  return `<span class="settings-num-wrap">
          <input class="settings-num" type="number" min="${min}" max="${max}" step="1" data-stage-num="${key}" value="${value}" aria-label="${_stEsc(label)}">
          <span class="settings-num-unit">${unit}</span>
        </span>`;
}

/** A number box's value as a whole number in range, or null when it is empty or not a number. */
function _stNumValue(raw, min, max) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return null;
  const n = Math.round(Number(s));
  if (!Number.isFinite(n)) return null;
  return Math.max(min, Math.min(max, n));
}

function _stSel(key, options, value, label) {
  return `<select class="settings-sel" data-stage-sel="${key}" aria-label="${_stEsc(label)}">
          ${options.map(o => `<option value="${o.value}"${value === o.value ? ' selected' : ''}>${_stEsc(o.label)}</option>`).join('')}
        </select>`;
}

/** The warning minutes as typed: "30, 15, 10". */
function _stWarnText(list) {
  return typeof StageCountdown !== 'undefined' ? StageCountdown.minutesText(list) : (Array.isArray(list) ? list.join(', ') : '');
}

/** A row's title attribute: the full help when the row shows a shorter line. */
function _stTip(full) {
  return full ? ` title="${_stEsc(full)}"` : '';
}

/** The countdown rows: warnings, the clock, where it shows. */
function _stageCountdownRows(s) {
  const warnField = `<span class="settings-num-wrap stage-warn-wrap">
          <input class="settings-text stage-warn-text" type="text" inputmode="numeric" maxlength="60" spellcheck="false" autocomplete="off"
            data-stage-warn placeholder="30, 15, 10" value="${_stEsc(_stWarnText(s.warnMinutes))}" aria-label="Minutes before the end, for example 30, 15, 10">
          <span class="settings-num-unit">min</span>
        </span>`;
  const warnErr = '<span class="stage-warn-err" data-stage-warn-err role="alert" hidden></span>';
  const warnFull = 'A short message on Stage, like “10 minutes left”, at these minutes before the list ends. Separate them with commas.';
  const warnDesc = 'Like “10 minutes left”. Separate the minutes with commas.';
  const clockFull = 'A clock on Stage that counts down to the end of the list, from this many minutes before it.';
  const clockDesc = 'A clock for the last minutes of the list.';
  const lookFull = 'Where the countdown and warnings show on Stage. Only times show, never a name. mpv Stage only: Basic shows the time left on the Stage bar only.';
  const lookDesc = 'Only times show, never a name. mpv Stage only: Basic shows the time left on its bar.';
  const where = `<span class="stage-set-pair">${_stSel('countdownCorner', STAGE_CORNER_OPTIONS, s.countdownCorner, 'Countdown corner')}${_stSel('countdownSize', STAGE_COUNTDOWN_SIZE_OPTIONS, s.countdownSize, 'Countdown size')}</span>`;
  return settingsRowHtml({
    sfind: 'stageWarnings', title: 'Warnings before the end', desc: warnDesc, extra: warnErr, attrs: _stTip(warnFull),
    control: `<span class="stage-set-pair">${warnField}<label class="stage-set-sw" title="Show warnings">${_stSwitch('warnOn', s.warnOn)}</label></span>`,
  })
    + settingsRowHtml({
      sfind: 'stageCountdown', title: 'Countdown to the end', desc: clockDesc, attrs: _stTip(clockFull),
      control: `<span class="stage-set-pair">${_stNum('countdownMinutes', s.countdownMinutes, 1, 60, 'Minutes before the end the countdown starts', 'min')}
        <label class="stage-set-sw" title="Show the countdown">${_stSwitch('countdownOn', s.countdownOn)}</label></span>`,
    })
    + settingsRowHtml({ sfind: 'stageCountdownLook', title: 'Countdown corner and size', desc: lookDesc, attrs: _stTip(lookFull), control: where });
}

// The countdown's rows (Set up beside the Countdown pill) stay open while Settings is redrawn.
let _stageCdOpen = false;

/** Open or close the countdown rows. */
function _stageCdSet(root, open) {
  _stageCdOpen = !!open;
  if (!root) return;
  const more = root.querySelector('[data-stage-cd-more]');
  if (more) more.hidden = !open;
  const btn = root.querySelector('[data-stage-cd-toggle]');
  if (btn) {
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    btn.textContent = open ? 'Done' : 'Set up';
    // Done shows whenever the rows do; Set up only with the Countdown pill on.
    btn.hidden = !open && !_stPicState(_stageSettings).items.countdown;
  }
}

/* ── Tabs: Window, On screen, Sound, Flow order ──────────────────────────
   Every row is drawn every time; the tabs not picked are [hidden], so every
   control, repaint and Settings search anchor stays in the page (search
   picks the tab a row is on: settings-search.js reveal). The last tab is
   remembered per browser (a Toy tab stored by an earlier build opens Window:
   the toy moved to Settings › Toys). */

const STAGE_TABS = [
  { id: 'window', label: 'Window' },
  { id: 'screen', label: 'On screen' },
  { id: 'sound', label: 'Sound' },
  { id: 'flow', label: 'Flow order' },
];

const STAGE_TAB_KEY = 'vault_stage_settings_tab';

function _stageTabNow() {
  let t = null;
  try { t = localStorage.getItem(STAGE_TAB_KEY); } catch {}
  return STAGE_TABS.some(x => x.id === t) ? t : 'window';
}

function _stageTabsHtml(cur) {
  return `<div class="settings-seg stage-tabs" role="tablist" aria-label="Stage settings">${STAGE_TABS.map(t => `
          <button type="button" class="settings-seg-btn stage-tab" role="tab" id="stageTab-${t.id}" data-stage-tab="${t.id}"
            aria-controls="stageTabPanel-${t.id}" aria-selected="${t.id === cur}" tabindex="${t.id === cur ? 0 : -1}">${t.label}</button>`).join('')}
        </div>`;
}

function _stageTabPanelHtml(id, cur, body) {
  return `<div class="stage-tab-panel" role="tabpanel" id="stageTabPanel-${id}" data-stage-panel="${id}" aria-labelledby="stageTab-${id}"${id === cur ? '' : ' hidden'}>${body}</div>`;
}

/** Show one tab (and remember it). focus: move the keyboard focus to its tab. */
function _stageTabSelect(root, id, focus) {
  if (!root || !STAGE_TABS.some(x => x.id === id)) return;
  root.querySelectorAll('[data-stage-tab]').forEach((b) => {
    const on = b.dataset.stageTab === id;
    b.setAttribute('aria-selected', on ? 'true' : 'false');
    b.tabIndex = on ? 0 : -1;
    if (on && focus) b.focus();
  });
  root.querySelectorAll('[data-stage-panel]').forEach((p) => { p.hidden = p.dataset.stagePanel !== id; });
  try { localStorage.setItem(STAGE_TAB_KEY, id); } catch {}
}

/** The Stage page. */
function stageSettingsHtml() {
  const s = _stageSettings;
  const tab = _stageTabNow();
  const sizeSel = `<select class="settings-sel" data-stage-sel="openSize" aria-label="Size when Stage opens">
          ${STAGE_SIZE_OPTIONS.map(o => `<option value="${o.value}"${s.openSize === o.value ? ' selected' : ''}>${_stEsc(o.label)}</option>`).join('')}
        </select>`;
  const measureSel = `<select class="settings-sel" data-stage-sel="flowMeasure" aria-label="Measure for Flow">
          ${STAGE_FLOW_MEASURE_OPTIONS.map(o => `<option value="${o.value}"${s.flowMeasure === o.value ? ' selected' : ''}>${_stEsc(o.label)}</option>`).join('')}
        </select>`;
  const edgesSel = `<select class="settings-sel" data-stage-sel="flowEdges" aria-label="Ignore calm intros and credits">
          ${STAGE_FLOW_EDGES_OPTIONS.map(o => `<option value="${o.value}"${s.flowEdges === o.value ? ' selected' : ''}>${_stEsc(o.label)}</option>`).join('')}
        </select>`;
  // Short help on each row; where it is shorter than before, the full sentence is the row's tooltip.
  const edgesDesc = 'When Flow orders files, look past a quiet start or end. Playback is not changed.';
  const loudFull = 'Quiet files are turned up and loud ones down, so viewers don’t reach for the volume. mpv Stage only: Basic can’t.';
  const loudDesc = 'Quiet files up, loud files down. mpv Stage only.';
  const hwFull = 'The graphics card decodes videos, so the processor stays free. Turn it off if Stage shows a green line along an edge or the picture looks wrong. mpv Stage only. Takes effect the next time Stage opens.';
  const hwDesc = 'Turn it off if the picture looks wrong. mpv Stage only. Takes effect the next time Stage opens.';
  const measureFull = 'Vault listens to each file’s music for Flow order on a collection, on this PC at low priority, and waits while Stage plays. Only when I use Flow measures a collection when you open Flow on it.';
  const measureDesc = 'When Vault listens to files for Flow order, on this PC at low priority.';
  const shuffleFull = 'A collection’s Shuffle lines files up so each one tends to flow into the next, instead of pure random. It still mixes things up.';
  const shuffleDesc = 'Shuffle that flows from file to file. It still mixes things up.';
  const setLogFull = 'What Stage played, with the times, for when someone asks what a video was. The last 20 sets are kept. Never shown on Stage.';
  const nameDesc = 'With the time left and the line, top left in the player.';
  const progressDesc = 'The pink line along the top stays on in the player and on the Wall.';
  // The player and the Wall keep their own two rows, under Stage's.
  const playerHead = '<div class="stage-sub-h" role="heading" aria-level="4">In the player and on the Wall</div>';
  const sizeFull = 'Free size keeps the size and spot you last left it at.';
  const nameField = `<input class="settings-text" type="text" maxlength="60" spellcheck="false" autocomplete="off"
          data-stage-text="windowName" placeholder="Vault Stage" value="${_stEsc(s.windowName)}" aria-label="Window name">`;

  // Lanes and stream tags (player-lib/stream-tags-settings.js), after the Stage rows, on every tab.
  const lanes = typeof streamLanesSettingsHtml === 'function' ? streamLanesSettingsHtml() : '';

  // The set log (player-lib/stage-setlog.js): old sets, Stage open or not.
  const setLogRow = settingsRowHtml({
    sfind: 'stageSetLog', title: 'Set log', attrs: _stTip(setLogFull),
    desc: 'What Stage played, with the times. The last 20 sets are kept.',
    control: '<button type="button" class="settings-btn settings-btn-quiet" data-stage-setlog>Open set log</button>',
  });

  // Linux on a Wayland desktop only; filled in once the server has said so (_stageMpvPaint).
  const xwRow = `<div data-stage-xwayland-row style="display:contents">${_stageXwaylandRowHtml()}</div>`;

  const playerRow = settingsRowHtml({
    sfind: 'stagePlayer', title: 'Player', cls: 'stage-mpv-row',
    extra: `<span class="settings-toggle-desc stage-mpv-box" data-stage-mpv-box>${_stageMpvHtml()}</span>`,
    control: `<span data-stage-mpv-acts>${_stageMpvButtons()}</span>`,
  });

  const panels = (rows) => STAGE_TABS.map(t => _stageTabPanelHtml(t.id, tab, rows[t.id])).join('');

  const rows = {
    window: playerRow
      + settingsRowHtml({ sfind: 'stageOpenSize', title: 'Size when Stage opens', desc: (typeof vaultServerPlatform === 'function' && vaultServerPlatform() === 'linux')
        ? 'Free size opens at the size you last left it at. Where it opens is up to the desktop.'
        : sizeFull, control: sizeSel })
      + settingsRowHtml({ sfind: 'stageWindowName', title: 'Window name', desc: 'What Discord lists, and may show on the stream.', control: nameField })
      + settingsRowHtml({ tag: 'label', sfind: 'stageHwDecoding', title: 'Hardware decoding', desc: hwDesc, attrs: _stTip(hwFull), control: _stSwitch('hwDecoding', s.hwDecoding) })
      + xwRow
      + setLogRow
      + settingsRowHtml({ tag: 'label', sfind: 'stageTips', title: 'Show the Stage tips again', desc: 'How to share it in Discord. They show once, the next time Stage opens.', control: _stSwitch('tips', s.tips) }),
    screen: _stagePictureRows(s)
      + settingsRowHtml({ sfind: 'stageImageSeconds', title: 'Show pictures for', desc: 'GIFs play at least one full loop.', control: _stNum('imageSeconds', s.imageSeconds, 1, 600, 'Seconds a picture shows') })
      + settingsRowHtml({ sfind: 'stageCursor', title: 'Hide the cursor', desc: 'After it stops moving over Stage.', control: _stNum('cursorSeconds', s.cursorSeconds, 1, 60, 'Seconds before the cursor hides') })
      + playerHead
      + settingsRowHtml({
        sfind: 'stageShowName', title: 'Show the name as a file opens', desc: nameDesc, attrs: _stTip(STAGE_NAME_DESC),
        control: `<span class="stage-set-pair">${_stNum('nameSeconds', s.nameSeconds, 1, 30, 'Seconds the name shows')}
      <label class="stage-set-sw" title="Show the name">${_stSwitch('showName', s.showName)}</label></span>`,
      })
      + settingsRowHtml({ tag: 'label', sfind: 'stageProgressAlways', title: 'Always show the progress line', desc: progressDesc, attrs: _stTip(STAGE_PROGRESS_DESC), control: _stSwitch('progressAlways', s.progressAlways) }),
    sound: settingsRowHtml({ tag: 'label', sfind: 'stageMuteVault', title: 'Mute Vault while Stage is open', desc: 'So viewers don’t hear the file twice.', control: _stSwitch('muteVault', s.muteVault) })
      + settingsRowHtml({ tag: 'label', sfind: 'stageEvenLoudness', title: 'Even out loudness on Stage', desc: loudDesc, attrs: _stTip(loudFull), control: _stSwitch('evenLoudness', s.evenLoudness) }),
    flow: settingsRowHtml({ sfind: 'stageFlowMeasure', title: 'Measure for Flow', desc: measureDesc, attrs: _stTip(measureFull), control: measureSel })
      + settingsRowHtml({ sfind: 'stageFlowEdges', title: 'Ignore calm intros and credits', desc: edgesDesc, control: edgesSel })
      + settingsRowHtml({ tag: 'label', sfind: 'stageFlowShuffle', title: 'Flow shuffle', desc: shuffleDesc, attrs: _stTip(shuffleFull), control: _stSwitch('flowShuffle', s.flowShuffle) }),
  };
  return `<p class="settings-note stage-set-lead">Stage is the window you share in Discord. Open it from the mini player, the full player, or Play on Stage on a collection.</p>`
    + _stageTabsHtml(tab)
    + settingsCardHtml({ sfind: 'stage', cls: 'stage-set-card', body: panels(rows) }) + lanes;
}

/*
 * Saves in flight. A pill click changes the page at once (optimistic), so a
 * second quick click works from the first one's result; the server's answer
 * then settles it: what the server last said, with the clicks it has not
 * answered yet on top. A save that fails is taken back out.
 */
let _stageConfirmed = null;    // the server's settings as last answered (null: none since the load)
const _stagePending = [];      // patches sent and not yet answered, oldest first
let _stageSaveSeq = 0;
let _stageAnsweredSeq = 0;
let _stageHeardSeq = 0;         // changes heard from elsewhere on this page (stageSettingsHeard)

/**
 * A patch over settings as the page shows them before the server answers.
 * toyKnown merges by toy (null forgets one), as the server does; the toy in
 * use takes its own values when it is switched to (lib/stage/settings.js).
 */
function _stageApplyPatch(s, patch) {
  const out = { ...s, ...patch };
  if (patch && patch.toyKnown && typeof patch.toyKnown === 'object') {
    const known = { ...(s.toyKnown || {}) };
    for (const id of Object.keys(patch.toyKnown)) {
      const v = patch.toyKnown[id];
      if (v === null) delete known[id];
      else if (v && typeof v === 'object') known[id] = { ...(known[id] || {}), ...v };
    }
    out.toyKnown = known;
  }
  const e = out.toyKnown && out.toyDevice && Object.prototype.hasOwnProperty.call(out.toyKnown, out.toyDevice) ? out.toyKnown[out.toyDevice] : null;
  if (e && patch && 'toyDevice' in patch && patch.toyDevice !== s.toyDevice) {
    if (Number.isInteger(e.min) && !('toyMin' in patch)) out.toyMin = e.min;
    if (Number.isInteger(e.max) && !('toyMax' in patch)) out.toyMax = e.max;
    if (Array.isArray(e.motors) && !('toyMotors' in patch)) out.toyMotors = e.motors.slice();
  }
  return out;
}

function _stageSettle() {
  _stageSettings = _stagePending.reduce((s, e) => _stageApplyPatch(s, e.patch), { ..._stageConfirmed });
}

/** The toy link (player-lib/toy-link.js) hears what the server now has, so the player's toy panel follows. */
function _stageTellToyLink(s) {
  if (typeof ToyLink !== 'undefined' && ToyLink && typeof ToyLink.heard === 'function') { try { ToyLink.heard(s); } catch {} }
}

async function _stageSettingsSave(patch, root) {
  if (!_stageConfirmed) _stageConfirmed = { ..._stageSettings };
  const entry = { patch, seq: ++_stageSaveSeq };
  _stagePending.push(entry);
  _stageSettle();
  _stageSettingsPaint(root);
  const done = () => { const i = _stagePending.indexOf(entry); if (i >= 0) _stagePending.splice(i, 1); };
  try {
    const r = await fetch('/api/stage/settings', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(data.error || `Server returned ${r.status}`), { status: r.status });
    done();
    // An answer older than one already taken is not the server's latest word.
    if (entry.seq > _stageAnsweredSeq) { _stageAnsweredSeq = entry.seq; _stageConfirmed = { ..._stageConfirmed, ...data }; }
    _stageSettle();
    _stageTellToyLink(data);
    if (typeof TrackProgress !== 'undefined') TrackProgress.update(_stageSettings);
    if (typeof showToast === 'function') showToast('Saved');
    // An open Flow panel works its order out again (no measuring: player-lib/flow.js).
    if ('flowEdges' in patch && typeof flowSettingsChanged === 'function') flowSettingsChanged();
  } catch (err) {
    // Not saved: back to what the server has, with any other clicks still on their way.
    done();
    _stageSettle();
    if (typeof showErrorToast === 'function') showErrorToast(err, 'saving the Stage settings');
  }
  _stageSettingsPaint(root);
}

/**
 * A change saved elsewhere on this page (the Stage tips turning themselves
 * off as they show, the Stage bar's toy menu, the toy panel at the top
 * right through player-lib/toy-link.js): the Stage settings follow, on
 * screen too if open (Settings › Stage or Settings › Toys). The toy link
 * hears it too, unless it said it (fromLink), so it is never told its own news.
 */
function stageSettingsHeard(patch, { fromLink = false } = {}) {
  _stageHeardSeq++;             // newer than any read of the settings still on its way
  _stageConfirmed = { ...(_stageConfirmed || _stageSettings), ...patch };
  _stageSettle();
  if (!fromLink) _stageTellToyLink(patch);
  const root = typeof document !== 'undefined' ? document.getElementById('settingsBody') : null;
  if (root && (root.querySelector('[data-stage-setting]') || root.querySelector('[data-toys-page]'))) _stageSettingsPaint(root);
}

/**
 * Read the settings again (each time Settings › Stage or Settings › Toys
 * shows: a setting can change elsewhere), then paint. A save answered, or a
 * change heard, while the read was on its way is newer than it.
 */
function _stageSettingsRead(root) {
  const at = _stageAnsweredSeq;
  const heard = _stageHeardSeq;
  return fetch('/api/stage/settings').then(r => (r.ok ? r.json() : null)).then((s) => {
    if (!s) return;
    if (_stageAnsweredSeq === at && _stageHeardSeq === heard) _stageConfirmed = { ...STAGE_SETTINGS_DEFAULTS, ...s };
    _stageSettle();
    if (typeof TrackProgress !== 'undefined') TrackProgress.update(_stageSettings);
    _stageTellToyLink(s);
    _stageSettingsPaint(root);
  }).catch(() => {});
}

/** Put the stored values back into the controls (after a save, or the first load). */
function _stageSettingsPaint(root) {
  const s = _stageSettings;
  if (!root) return;
  root.querySelectorAll('[data-stage-setting]').forEach((el) => { el.checked = !!s[el.dataset.stageSetting]; });
  root.querySelectorAll('[data-stage-num]').forEach((el) => { if (document.activeElement !== el) el.value = String(s[el.dataset.stageNum]); });
  root.querySelectorAll('[data-stage-text]').forEach((el) => { if (document.activeElement !== el) el.value = s[el.dataset.stageText]; });
  root.querySelectorAll('[data-stage-sel]').forEach((el) => { el.value = s[el.dataset.stageSel]; });
  root.querySelectorAll('[data-stage-xw]').forEach((el) => { el.checked = s.xwayland !== false; });
  root.querySelectorAll('[data-stage-warn]').forEach((el) => { if (document.activeElement !== el) el.value = _stWarnText(s.warnMinutes); });
  _stagePicPaint(root, s);
  _stageSubsPaint(root, s);
  if (typeof toysSettingsPaint === 'function') toysSettingsPaint(root);
}

/**
 * The warning minutes field: checked as typed (whole minutes, 1 to 600, up
 * to 8), saved sorted and without repeats when it is left or Enter is
 * pressed. A mistake is said under the row and nothing is saved.
 */
function _stageWarnWire(root) {
  root.querySelectorAll('[data-stage-warn]').forEach((el) => {
    const row = el.closest('.settings-toggle');
    const err = row ? row.querySelector('[data-stage-warn-err]') : null;
    const check = () => {
      const r = typeof StageCountdown !== 'undefined' ? StageCountdown.parseMinutes(el.value) : { ok: true, minutes: [] };
      if (err) { err.textContent = r.ok ? '' : r.error; err.hidden = r.ok; }
      // A mistake is never left behind closed countdown details.
      if (!r.ok && !_stageCdOpen) _stageCdSet(root, true);
      el.setAttribute('aria-invalid', r.ok ? 'false' : 'true');
      return r;
    };
    const save = () => {
      const r = check();
      if (!r.ok) return;
      const same = r.minutes.join(',') === (_stageSettings.warnMinutes || []).join(',');
      el.value = _stWarnText(r.minutes);
      if (!same) _stageSettingsSave({ warnMinutes: r.minutes }, root);
    };
    el.addEventListener('input', check);
    el.addEventListener('change', save);       // left, or Enter
  });
}

/** Wire the page drawn into root (settings.js calls this after drawing it). */
function stageSettingsWire(root) {
  if (!root) return;
  _stageMpvLoad(root);
  if (typeof streamLanesSettingsWire === 'function') streamLanesSettingsWire(root);
  // The Settings body is one element for every page: one listener on it, ever.
  if (!root._stageMpvWired) {
    root._stageMpvWired = true;
    root.addEventListener('click', (e) => {
      const tab = e.target.closest('[data-stage-tab]');
      if (tab) { _stageTabSelect(root, tab.dataset.stageTab, false); return; }
      if (e.target.closest('[data-stage-cd-toggle]')) { _stageCdSet(root, !_stageCdOpen); return; }
      // "On the Stage picture": one click, one save.
      const pic = e.target.closest('[data-stage-pic]');
      if (pic) {
        const id = pic.dataset.stagePic;
        // The Countdown pill (or Nothing) turned off: its rows close with it.
        const st = _stPicState(_stageSettings);
        if (_stageCdOpen && st.items.countdown && (id === 'countdown' || id === 'nothing')) _stageCdSet(root, false);
        const patch = id === 'nothing' ? _stPicNothingPatch(_stageSettings)
          : id === 'subs' ? _stPicSubsPatch(_stageSettings) : _stPicItemPatch(_stageSettings, id);
        _stageSettingsSave(patch, root);
        return;
      }
      const fmt = e.target.closest('[data-stage-pic-fmt]');
      if (fmt) {
        if (fmt.dataset.stagePicFmt !== _stageSettings.pictureTimeFormat) _stageSettingsSave({ pictureTimeFormat: fmt.dataset.stagePicFmt }, root);
        return;
      }
      const when = e.target.closest('[data-stage-pic-when]');
      if (when) {
        const patch = _stPicWhenPatch(_stageSettings, when.dataset.stagePicWhen);
        if (patch) _stageSettingsSave(patch, root);
        return;
      }
      // "Subtitles on Stage": one click, one save.
      const subs = e.target.closest('[data-stage-subs], [data-stage-subs-toggle]');
      if (subs) {
        const patch = _stSubsPatch(_stageSettings, subs);
        if (patch) _stageSettingsSave(patch, root);
        return;
      }
      const moment = e.target.closest('[data-stage-pv-moment]');
      if (moment) {
        // The preview's moment: this page only, nothing saved.
        _stagePreviewMoment = moment.dataset.stagePvMoment;
        _stagePicPaint(root, _stageSettings);
        return;
      }
      if (e.target.closest('[data-stage-setlog]')) {
        if (typeof SetLog !== 'undefined' && SetLog) SetLog.show();
        return;
      }
      const b = e.target.closest('[data-stage-mpv]');
      if (!b || b.disabled) return;
      _stageMpvAct(b.dataset.stageMpv, root);
    });
    // The tabs: arrow keys, Home and End move between them (and show each one).
    root.addEventListener('keydown', (e) => {
      const tab = e.target.closest('[data-stage-tab]');
      if (!tab) return;
      const ids = STAGE_TABS.map(t => t.id);
      const i = ids.indexOf(tab.dataset.stageTab);
      const to = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: ids.length - 1 }[e.key];
      if (to == null) return;
      e.preventDefault();
      _stageTabSelect(root, ids[(to + ids.length) % ids.length], true);
    });
    // Auto or Basic only: saved, then the row says which Stage opens now.
    root.addEventListener('change', async (e) => {
      // Drawn after the page (once the server says it is a Wayland desktop), so wired here.
      const xw = e.target.closest('[data-stage-xw]');
      if (xw) { await _stageSettingsSave({ xwayland: xw.checked }, root); _stageMpvLoad(root); return; }
      const sel = e.target.closest('[data-stage-player]');
      if (!sel) return;
      await _stageSettingsSave({ player: sel.value === 'basic' ? 'basic' : 'auto' }, root);
      _stageMpvLoad(root);
    });
  }
  // Drawn from what this page last had, then read again each time the page
  // shows: a setting can change elsewhere (the Stage tips turn themselves off).
  _stageSettingsRead(root);
  root.querySelectorAll('[data-stage-setting]').forEach((el) => {
    el.addEventListener('change', () => _stageSettingsSave({ [el.dataset.stageSetting]: el.checked }, root));
  });
  root.querySelectorAll('[data-stage-num]').forEach((el) => {
    el.addEventListener('change', () => {
      const v = _stNumValue(el.value, Number(el.min), Number(el.max));
      // Cleared or not a number: the value it had comes back, nothing saved.
      if (v === null) { el.value = String(_stageSettings[el.dataset.stageNum]); return; }
      el.value = String(v);
      _stageSettingsSave({ [el.dataset.stageNum]: v }, root);
    });
  });
  root.querySelectorAll('[data-stage-sel]').forEach((el) => {
    el.addEventListener('change', () => _stageSettingsSave({ [el.dataset.stageSel]: el.value }, root));
  });
  _stageWarnWire(root);
  root.querySelectorAll('[data-stage-text]').forEach((el) => {
    let timer = null;
    let last = el.value;
    const save = () => {
      clearTimeout(timer);
      const v = el.value.replace(/\s+/g, ' ').trim();
      if (!v) { el.value = _stageSettings.windowName; last = el.value; return; }
      if (v === last) return;
      last = v;
      _stageSettingsSave({ windowName: v }, root);
    };
    el.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(save, 600); });
    el.addEventListener('blur', save);
    el.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); save(); } });
  });
}
