/**
 * Stage settings (PLAYLISTS_SPEC 5, "Settings › Stage"): what the Settings
 * page shows and the Stage window acts on.
 *
 * They live on the server (vault-settings.json, key "stage"), not in the
 * viewer's localStorage, because the server runs Stage (mpv) and acts on
 * them: the window name is mpv's title, the size preset sets the window size,
 * the name and picture times drive what mpv shows.
 *
 * Where mpv is lives under its own key ("stageMpv"), set only by the native
 * file picker (server/stage-routes.js): nothing here, and no POST, can set it.
 *
 * normalize() is pure: it takes anything (a stored object, a POST body) and
 * gives back a complete, valid settings object. Unknown keys are dropped and a
 * bad value falls back to what was there before (or the default).
 */

const SIZE_PRESETS = Object.freeze({
  '720p': Object.freeze({ w: 1280, h: 720 }),
  '1080p': Object.freeze({ w: 1920, h: 1080 }),
  '1440p': Object.freeze({ w: 2560, h: 1440 }),
});
const OPEN_SIZES = ['free', ...Object.keys(SIZE_PRESETS)];

const DEFAULTS = Object.freeze({
  showName: true,         // the file's name, lower left, as a file starts
  nameSeconds: 3,
  // The pink progress line along the top of the picture stays on at rest, on
  // mpv Stage, in the player and on the Wall (player-lib/track-progress.js).
  // The name and the time left beside it still fade. Off: the line shows
  // with them (as a file starts, the mouse moves, the controls are up).
  progressAlways: false,
  // What mpv Stage draws on its picture (Settings › Stage, On screen, "On the
  // Stage picture"; player-lib/track-progress.js stagePicture). Stage only:
  // the three keys above keep driving the player and the Wall. Missing from a
  // stored file (from before 3.12.1), they start from those three so Stage
  // looks as it did (normalize, PICTURE_FROM_OLD). The countdown pill is
  // warnOn and countdownOn.
  pictureNothing: false,  // nothing drawn at all, the four kept for when it is turned off
  pictureName: true,
  pictureTime: true,
  pictureLine: true,
  pictureTimeFormat: 'left', // 'left': "8:50" (time left) | 'both': "6:22 / 15:12" (played / length)
  pictureStart: true,     // appear: for pictureSeconds as a file starts
  pictureSeconds: 3,
  pictureMouse: true,     // appear: for pictureSeconds after the mouse moves over Stage
  // Stay on after: the time, the line, still there at rest once the moment
  // above is over (the name never stays). They replace pictureAlways, which only a
  // test build had (normalize maps it to both).
  pictureStayTime: false,
  pictureStayLine: false,
  // Which of the countdown's two the Countdown pill turns back on: the ones on
  // when it was turned off ('warn', 'clock' or 'both'). The page sets it.
  pictureCountdownWas: 'both',
  windowName: 'Vault Stage',
  imageSeconds: 8,        // pictures; GIFs play at least one full loop
  cursorSeconds: 1,       // the cursor hides after this long without moving
  openSize: 'free',       // 'free' (last size and spot) | a preset
  muteVault: true,        // Vault's own sound is off while Stage is open
  tips: true,             // the "Stage is open" tips next to the remote
  player: 'auto',         // 'auto': mpv when found, else Basic (picture-in-picture); 'basic': always Basic
  evenLoudness: true,     // mpv Stage plays each measured file at about -16 LUFS (lib/flow/loudness.js)
  flowMeasure: 'use',     // Measure for Flow: 'use' only when Flow is open on a collection, 'new' new files too, 'all' the whole library
  flowShuffle: false,     // Shuffle leans toward files that flow on from the one before (player-lib/flow-order.js)
  hwDecoding: true,       // mpv decodes on the graphics card, copied back (mpv-args.js hwdecArg); off: on the processor. From the next open
  flowEdges: 'auto',      // Ignore calm intros and credits: 'auto' | 'off' | '15' | '30' s (player-lib/flow-order.js, Calm edges)
  xwayland: true,         // Linux, Wayland desktop: mpv's window on XWayland, so it can be placed and brought to the front (mpv-args.js displayPlan). From the next open
  // The countdown to the end of the list, drawn on mpv Stage's picture
  // (player-lib/stage-countdown.js). Off by default: it lands in the stream.
  warnOn: false,          // "30 minutes left" for a few seconds at each of warnMinutes
  warnMinutes: Object.freeze([30, 15, 10]),
  countdownOn: false,     // a running clock from countdownMinutes before the end
  countdownMinutes: 5,
  countdownCorner: 'top-right',
  countdownSize: 'medium',
  // The progress line's color on mpv Stage: the theme's Second color as the
  // page draws it (player-lib/settings.js syncStageLine). Not on the Settings page.
  lineColor: '#ff4fa3',
  // Subtitles on Stage (Settings › Stage, On screen; the Stage bar's
  // subtitles button; player-lib/stage-subs.js). Off by default: a settings
  // file from before has none of these keys, and nothing changes for it.
  // (subsShow, 'off' | 'on' | 'auto', was never released: dropped like any unknown key.)
  subsOn: false,          // the Subtitles pill on the Stage picture's Show line
  subsFor: 'all',         // kept while off: 'all' (every file) | 'other' (English, only for files in another language)
  subsVault: true,        // Take them from: Vault's subtitles
  subsFile: true,         // Take them from: the file's own (never both off)
  subsSize: 'medium',     // 'small' | 'medium' | 'large'
  subsPlace: 'bottom',    // 'bottom' | 'top'
  subsLook: 'box',        // 'box' (a dark box behind each line) | 'outline'
  subsSpeakers: true,     // Speaker colors, for Vault's subtitles that know who speaks
});

const WINDOW_NAME_MAX = 60;
const PLAYERS = ['auto', 'basic'];
const FLOW_MEASURE = ['use', 'new', 'all'];
const FLOW_EDGES = ['auto', 'off', '15', '30'];
const TIME_FORMATS = ['left', 'both'];
const COUNTDOWN_WAS = ['both', 'warn', 'clock'];
const BOOLS = ['showName', 'progressAlways', 'muteVault', 'tips', 'evenLoudness', 'flowShuffle', 'hwDecoding', 'xwayland', 'warnOn', 'countdownOn',
  'pictureNothing', 'pictureName', 'pictureTime', 'pictureLine', 'pictureStart', 'pictureMouse', 'pictureStayTime', 'pictureStayLine',
  'subsOn', 'subsVault', 'subsFile', 'subsSpeakers'];
const StageSubs = require('../../player-lib/stage-subs.js');
const SUBS_CHOICES = Object.freeze({ subsFor: StageSubs.FOR, subsSize: StageSubs.SIZES, subsPlace: StageSubs.PLACES, subsLook: StageSubs.LOOKS });
const Countdown = require('../../player-lib/stage-countdown.js');

/**
 * The Stage picture keys a stored file from before 3.12.1 does not have,
 * from the settings it does have, so Stage shows what it showed: the name
 * (and the start moment) as "Show the name as a file starts" said, the
 * time and the line on (they came with the name and with a mouse move),
 * the line kept on at rest as "Always show the progress line" said, the
 * time never kept on (it faded with the name in 3.12.0).
 */
const PICTURE_FROM_OLD = Object.freeze({
  pictureName: (o) => o.showName,
  pictureStart: (o) => o.showName,
  pictureSeconds: (o) => o.nameSeconds,
  pictureStayLine: (o) => o.progressAlways,
  pictureStayTime: () => false,
});

const LIMITS = Object.freeze({
  nameSeconds: [1, 30],
  pictureSeconds: [1, 30],
  imageSeconds: [1, 600],
  cursorSeconds: [1, 60],
});

const isLineColor = (v) => typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v);

function intIn(v, [min, max]) {
  const n = typeof v === 'number' ? v : (typeof v === 'string' && /^\s*\d+\s*$/.test(v) ? Number(v) : NaN);
  if (!Number.isFinite(n)) return null;
  return Math.max(min, Math.min(max, Math.round(n)));
}

/** A window name Discord can list: one line, printable, trimmed, capped. Empty: null. */
function cleanWindowName(v) {
  if (typeof v !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const s = v.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, WINDOW_NAME_MAX).trim();
  return s || null;
}

/**
 * A complete settings object: `patch` over `base` over the defaults.
 * @param {object} patch  values to apply (any shape)
 * @param {object} [base] the current settings (any shape)
 */
function normalize(patch, base) {
  const out = { ...DEFAULTS };
  const srcs = [base, patch].filter(src => src && typeof src === 'object');
  srcs.forEach((src) => {
    // A test build's one switch for both (never released): both stay keys, then dropped.
    if (typeof src.pictureAlways === 'boolean') { out.pictureStayTime = src.pictureAlways; out.pictureStayLine = src.pictureAlways; }
    for (const k of BOOLS) {
      if (typeof src[k] === 'boolean') out[k] = src[k];
    }
    for (const k of Object.keys(LIMITS)) {
      if (k in src) {
        const n = intIn(src[k], LIMITS[k]);
        if (n !== null) out[k] = n;
      }
    }
    if ('windowName' in src) {
      const name = cleanWindowName(src.windowName);
      if (name) out.windowName = name;
    }
    if (OPEN_SIZES.includes(src.openSize)) out.openSize = src.openSize;
    if (PLAYERS.includes(src.player)) out.player = src.player;
    if (FLOW_MEASURE.includes(src.flowMeasure)) out.flowMeasure = src.flowMeasure;
    if (FLOW_EDGES.includes(src.flowEdges)) out.flowEdges = src.flowEdges;
    const mins = Countdown.cleanMinutes(src.warnMinutes);
    if (mins) out.warnMinutes = mins;
    if ('countdownMinutes' in src) {
      const n = intIn(src.countdownMinutes, [Countdown.COUNTDOWN_MIN, Countdown.COUNTDOWN_MAX]);
      if (n !== null) out.countdownMinutes = n;
    }
    if (Countdown.CORNERS.includes(src.countdownCorner)) out.countdownCorner = src.countdownCorner;
    if (Countdown.SIZES.includes(src.countdownSize)) out.countdownSize = src.countdownSize;
    if (isLineColor(src.lineColor)) out.lineColor = src.lineColor.toLowerCase();
    if (TIME_FORMATS.includes(src.pictureTimeFormat)) out.pictureTimeFormat = src.pictureTimeFormat;
    if (COUNTDOWN_WAS.includes(src.pictureCountdownWas)) out.pictureCountdownWas = src.pictureCountdownWas;
    for (const [k, list] of Object.entries(SUBS_CHOICES)) if (list.includes(src[k])) out[k] = src[k];
  });
  // Take them from: never both off (a stored file that says so takes Vault's).
  if (!out.subsVault && !out.subsFile) out.subsVault = true;
  // Stage picture keys that nothing here has (a file from before 3.12.1)
  // start from the old ones. The route reads the stored settings through
  // normalize() first, so from then on they are there and a later change
  // for the player and the Wall never moves Stage.
  for (const [k, from] of Object.entries(PICTURE_FROM_OLD)) {
    const gave = (src) => (k in LIMITS ? k in src && intIn(src[k], LIMITS[k]) !== null
      : typeof src[k] === 'boolean' || (k.startsWith('pictureStay') && typeof src.pictureAlways === 'boolean'));
    if (!srcs.some(gave)) out[k] = from(out);
  }
  if (out.warnMinutes === DEFAULTS.warnMinutes) out.warnMinutes = DEFAULTS.warnMinutes.slice();
  return out;
}

/**
 * Check a POST body strictly, for the route: { ok, settings } or { ok:false, error }.
 * Unlike normalize(), a value that is there but wrong is refused, so the page
 * never thinks it saved something the server threw away.
 */
function validatePatch(body, base) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: 'Send the settings as an object.' };
  const known = new Set(Object.keys(DEFAULTS));
  for (const k of Object.keys(body)) {
    if (!known.has(k)) return { ok: false, error: `Unknown Stage setting: ${k}` };
  }
  for (const k of BOOLS) {
    if (k in body && typeof body[k] !== 'boolean') return { ok: false, error: `${k} must be true or false` };
  }
  for (const [k, [min, max]] of Object.entries(LIMITS)) {
    if (!(k in body)) continue;
    // In range or refused: the page keeps its fields in range, so a value outside is a mistake to say.
    const n = intIn(body[k], [-Infinity, Infinity]);
    if (n === null || !Number.isInteger(Number(body[k])) || n < min || n > max) return { ok: false, error: `${k} must be a whole number of seconds (${min} to ${max})` };
  }
  if ('windowName' in body && !cleanWindowName(body.windowName)) return { ok: false, error: 'The window name cannot be empty.' };
  if ('openSize' in body && !OPEN_SIZES.includes(body.openSize)) return { ok: false, error: `openSize must be one of ${OPEN_SIZES.join(', ')}` };
  if ('player' in body && !PLAYERS.includes(body.player)) return { ok: false, error: 'player must be auto or basic' };
  if ('flowMeasure' in body && !FLOW_MEASURE.includes(body.flowMeasure)) return { ok: false, error: 'flowMeasure must be use, new or all' };
  if ('flowEdges' in body && !FLOW_EDGES.includes(body.flowEdges)) return { ok: false, error: 'flowEdges must be auto, off, 15 or 30' };
  if ('warnMinutes' in body) {
    const w = body.warnMinutes;
    const { MINUTES_MIN: lo, MINUTES_MAX: hi, MAX_WARNINGS: cap } = Countdown;
    if (!Array.isArray(w) || !w.every(m => Number.isInteger(m) && m >= lo && m <= hi)) {
      return { ok: false, error: `warnMinutes must be a list of whole minutes (${lo} to ${hi})` };
    }
    if (new Set(w).size > cap) return { ok: false, error: `warnMinutes takes up to ${cap} warnings` };
  }
  if ('countdownMinutes' in body) {
    const n = body.countdownMinutes;
    const { COUNTDOWN_MIN: lo, COUNTDOWN_MAX: hi } = Countdown;
    if (!Number.isInteger(n) || n < lo || n > hi) return { ok: false, error: `countdownMinutes must be a whole number of minutes (${lo} to ${hi})` };
  }
  if ('countdownCorner' in body && !Countdown.CORNERS.includes(body.countdownCorner)) return { ok: false, error: `countdownCorner must be one of ${Countdown.CORNERS.join(', ')}` };
  if ('countdownSize' in body && !Countdown.SIZES.includes(body.countdownSize)) return { ok: false, error: `countdownSize must be one of ${Countdown.SIZES.join(', ')}` };
  if ('lineColor' in body && !isLineColor(body.lineColor)) return { ok: false, error: 'lineColor must be a color like #ff4fa3' };
  if ('pictureTimeFormat' in body && !TIME_FORMATS.includes(body.pictureTimeFormat)) return { ok: false, error: 'pictureTimeFormat must be left or both' };
  if ('pictureCountdownWas' in body && !COUNTDOWN_WAS.includes(body.pictureCountdownWas)) return { ok: false, error: 'pictureCountdownWas must be both, warn or clock' };
  for (const [k, list] of Object.entries(SUBS_CHOICES)) {
    if (k in body && !list.includes(body[k])) return { ok: false, error: `${k} must be one of ${list.join(', ')}` };
  }
  // Take them from: the last one on stays on.
  if ('subsVault' in body || 'subsFile' in body) {
    const was = normalize({}, base);
    const vault = 'subsVault' in body ? body.subsVault : was.subsVault;
    const file = 'subsFile' in body ? body.subsFile : was.subsFile;
    if (vault === false && file === false) return { ok: false, error: 'Subtitles must come from Vault, the file, or both.' };
  }
  return { ok: true, settings: normalize(body, base) };
}

module.exports = { DEFAULTS, SIZE_PRESETS, OPEN_SIZES, PLAYERS, FLOW_MEASURE, FLOW_EDGES, TIME_FORMATS, COUNTDOWN_WAS, SUBS_CHOICES, LIMITS, WINDOW_NAME_MAX, normalize, validatePatch, cleanWindowName };
