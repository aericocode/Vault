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
  // The toy on Stage (lib/toys/stage-driver.js): Vault itself keeps a toy in
  // the Lovense Remote app in step with the beats while mpv Stage plays. Off
  // and not set up by default: a settings file from before has none of these
  // keys, and nothing is sent anywhere for it.
  toyOn: false,           // "Follow the beats on Stage"
  toyAddress: '',         // the Lovense Remote app's IP address ('' = not set up); stored canonical (lib/device-address.js)
  toyPort: 20010,         // its port (the app's http port)
  toyDevice: '',          // the toy's id as the app lists it ('' = the first toy found)
  toyMotors: Object.freeze(['Vibrate']),   // which motors move (lib/toys/lovense-remote.js ACTIONS)
  toyMin: 2,              // weakest strength while the music plays (0 to 20)
  toyMax: 20,             // strongest (0 to 20, never below toyMin)
  toyLeadMs: 120,         // sent this much ahead of the sound (0 to 1000 ms)
  toyFeel: 'energy',      // 'energy' (keeps humming between beats) | 'pulse' (one short hit per beat)
  beatSensitivity: 2,     // how many beats are found (1 to 10; the toy, and later the beat bar)
  // Every toy the Lovense Remote app has listed while connected from the
  // toy button at the top right (player-lib/toy-link.js), each with its own
  // motors and strength: { [id]: { name, model, motors, min, max } }, at
  // most TOY_KNOWN_MAX. The toy named by toyDevice is the one in use: its
  // entry and toyMotors / toyMin / toyMax always say the same (normalize).
  // A POST merges by id (null forgets one), so two open tabs never wipe each other's toys.
  toyKnown: Object.freeze({}),
});

const WINDOW_NAME_MAX = 60;
const PLAYERS = ['auto', 'basic'];
const FLOW_MEASURE = ['use', 'new', 'all'];
const FLOW_EDGES = ['auto', 'off', '15', '30'];
const TIME_FORMATS = ['left', 'both'];
const COUNTDOWN_WAS = ['both', 'warn', 'clock'];
const BOOLS = ['showName', 'progressAlways', 'muteVault', 'tips', 'evenLoudness', 'flowShuffle', 'hwDecoding', 'xwayland', 'warnOn', 'countdownOn',
  'pictureNothing', 'pictureName', 'pictureTime', 'pictureLine', 'pictureStart', 'pictureMouse', 'pictureStayTime', 'pictureStayLine',
  'subsOn', 'subsVault', 'subsFile', 'subsSpeakers', 'toyOn'];
const StageSubs = require('../../player-lib/stage-subs.js');
const ToyFeel = require('../../player-lib/toy-feel.js');
const { parseDeviceAddress, portOk } = require('../device-address');
const Lovense = require('../toys/lovense-remote');

// The toy on Stage: whole numbers in a range (toyMin <= toyMax is checked on its own).
const TOY_INTS = Object.freeze({ toyPort: [1, 65535], toyMin: [0, 20], toyMax: [0, 20], toyLeadMs: [0, 1000] });
const SENS_RANGE = Object.freeze([1, 10]);
const toyDeviceOk = (v) => v === '' || !!Lovense.cleanId(v);
const toyMotorsOk = (v) => Array.isArray(v) && v.length >= 1 && v.length <= Lovense.MAX_MOTORS
  && v.every(m => Lovense.ACTIONS.includes(m)) && new Set(v).size === v.length;
const sensOk = (v) => typeof v === 'number' && Number.isFinite(v) && v >= SENS_RANGE[0] && v <= SENS_RANGE[1];
/** The address as stored: '' or the canonical form; null when it is not one Vault may use. */
function toyAddressOf(v) {
  if (v === '') return '';
  const a = parseDeviceAddress(v);
  return a.ok ? a.address : null;
}

/* ── The toys Vault knows (toyKnown) ─────────────────────────────────────
   Names come from a device on the network: cut to one short plain line
   (lovense-remote.js cleanName: no control, direction or zero-width marks,
   no < > & " ' `, at most 40 characters) before they are stored, and
   escaped again wherever a page shows them. Ids pass the same check as
   toyDevice (lovense-remote.js cleanId, which refuses __proto__,
   constructor and prototype), and the map is always built fresh from its
   own entries, so nothing sent can reach a prototype. */
const TOY_KNOWN_MAX = Lovense.MAX_TOYS;                // 16
const TOY_KNOWN_TEXT_MAX = 4 * Lovense.NAME_MAX;       // a longer name or model is refused, not cut
const TOY_KNOWN_FIELDS = Object.freeze(['name', 'model', 'motors', 'min', 'max']);
const TOY_KNOWN_FIELDS_MAX = 8;                        // an entry with more fields than this is refused
const own = (o, k) => !!o && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, k);
const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const strengthOk = (v) => Number.isInteger(v) && v >= TOY_INTS.toyMin[0] && v <= TOY_INTS.toyMin[1];
const knownTextOk = (v) => typeof v === 'string' && v.length <= TOY_KNOWN_TEXT_MAX;

/**
 * One known toy, clean: { name, model, motors, min, max } (a new object).
 * raw: what was sent or stored (fields not right are left out); prev: the
 * entry it changes, or what a new one starts from. Unknown fields are dropped.
 */
function knownEntryOf(raw, prev) {
  const p = prev || { name: 'Toy', model: '', motors: DEFAULTS.toyMotors, min: DEFAULTS.toyMin, max: DEFAULTS.toyMax };
  const r = isPlainObject(raw) ? raw : {};
  const name = own(r, 'name') && knownTextOk(r.name) ? Lovense.cleanName(r.name) : '';
  const model = own(r, 'model') && knownTextOk(r.model) ? Lovense.cleanName(r.model) : null;
  const e = {
    name: name || p.name || 'Toy',
    model: model !== null ? model : (p.model || ''),
    motors: (own(r, 'motors') && toyMotorsOk(r.motors) ? r.motors : p.motors).slice(),
    min: own(r, 'min') && strengthOk(r.min) ? r.min : p.min,
    max: own(r, 'max') && strengthOk(r.max) ? r.max : p.max,
  };
  if (e.min > e.max) e.min = e.max;
  return e;
}

/**
 * A toyKnown patch over the map: by id, an object changes (or adds) that
 * toy's fields, null forgets it. A new toy that is the one in use (device)
 * starts from the values in use (active); any other new one from the defaults.
 * New toys past TOY_KNOWN_MAX are left out (validatePatch refuses them first).
 * A stored map is read the same way, over an empty one.
 */
function mergeKnown(map, patch, device, active) {
  const out = new Map(Object.entries(map));
  if (!isPlainObject(patch)) return Object.fromEntries(out);
  for (const id of Object.keys(patch)) {
    if (!Lovense.cleanId(id)) continue;
    const v = patch[id];
    if (v === null) { out.delete(id); continue; }
    if (!isPlainObject(v)) continue;
    const prev = out.get(id) || (id === device ? { name: 'Toy', model: '', motors: active.motors, min: active.min, max: active.max } : null);
    if (!out.has(id) && out.size >= TOY_KNOWN_MAX) continue;
    out.set(id, knownEntryOf(v, prev));
  }
  return Object.fromEntries(out);
}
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
    // The toy on Stage: a value that is not right is left out (the one before stays).
    if ('toyAddress' in src) { const a = toyAddressOf(src.toyAddress); if (a !== null) out.toyAddress = a; }
    for (const [k, [lo, hi]] of Object.entries(TOY_INTS)) {
      if (Number.isInteger(src[k]) && src[k] >= lo && src[k] <= hi) out[k] = src[k];
    }
    if (typeof src.toyDevice === 'string' && toyDeviceOk(src.toyDevice)) out.toyDevice = src.toyDevice;
    if (toyMotorsOk(src.toyMotors)) out.toyMotors = src.toyMotors.slice();
    if (ToyFeel.MODES.includes(src.toyFeel)) out.toyFeel = src.toyFeel;
    if (sensOk(src.beatSensitivity)) out.beatSensitivity = Math.round(src.beatSensitivity * 10) / 10;
  });
  // The toys Vault knows, and the one in use. ONE truth: toyMotors, toyMin
  // and toyMax are the values of the toy toyDevice names (the Stage driver
  // reads only those). Switching to a known toy makes its stored values the
  // ones in use; a change to the values in use (the Stage bar's Strength)
  // is written into its entry; a change to its entry (Settings › Toys) is in
  // use at once. Values sent for the keys in use win over its entry's.
  const b = isPlainObject(base) ? base : null;
  const p = isPlainObject(patch) ? patch : null;
  const was = b ? normalize(b) : null;
  let known = was ? { ...was.toyKnown } : {};
  if (p && own(p, 'toyKnown')) {
    known = mergeKnown(known, p.toyKnown, was ? was.toyDevice : '',
      was ? { motors: was.toyMotors, min: was.toyMin, max: was.toyMax } : { motors: DEFAULTS.toyMotors, min: DEFAULTS.toyMin, max: DEFAULTS.toyMax });
  }
  const dev = out.toyDevice;
  if (dev && own(known, dev)) {
    const e = known[dev];
    const sent = (k, ok) => !!p && own(p, k) && ok(p[k]);
    const touched = !!p && isPlainObject(p.toyKnown) && own(p.toyKnown, dev) && isPlainObject(p.toyKnown[dev])
      && ['motors', 'min', 'max'].some(k => own(p.toyKnown[dev], k));
    if (dev !== (was ? was.toyDevice : '') || touched) {
      if (!sent('toyMin', strengthOk)) out.toyMin = e.min;
      if (!sent('toyMax', strengthOk)) out.toyMax = e.max;
      if (!sent('toyMotors', toyMotorsOk)) out.toyMotors = e.motors.slice();
    }
  }
  // The weakest never above the strongest (a stored file that says so: the weakest comes down).
  if (out.toyMin > out.toyMax) out.toyMin = out.toyMax;
  if (out.toyMotors === DEFAULTS.toyMotors) out.toyMotors = DEFAULTS.toyMotors.slice();
  if (dev && own(known, dev)) known[dev] = { ...known[dev], motors: out.toyMotors.slice(), min: out.toyMin, max: out.toyMax };
  out.toyKnown = known;
  if (!portOk(out.toyPort)) out.toyPort = DEFAULTS.toyPort;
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
  const toy = validateToy(body, base);
  if (toy) return { ok: false, error: toy };
  return { ok: true, settings: normalize(body, base) };
}

/** The toy keys of a POST body, strictly: an error message, or null when they are fine. */
function validateToy(body, base) {
  if ('toyAddress' in body) {
    const v = body.toyAddress;
    if (typeof v !== 'string') return 'toyAddress must be text: an IP address like 192.168.1.20, or empty';
    if (v !== '') {
      const a = parseDeviceAddress(v);
      if (!a.ok && a.code === 'NOT_ALLOWED') return 'That address is outside this computer and your home network. Vault only talks to a toy app on this computer or your home network.';
      if (!a.ok) return 'Enter the address as numbers, like 192.168.1.20, as the Lovense Remote app shows it.';
    }
  }
  for (const [k, [lo, hi]] of Object.entries(TOY_INTS)) {
    if (k in body && !(Number.isInteger(body[k]) && body[k] >= lo && body[k] <= hi)) return `${k} must be a whole number from ${lo} to ${hi}`;
  }
  if ('toyDevice' in body && !(typeof body.toyDevice === 'string' && toyDeviceOk(body.toyDevice))) return 'toyDevice must be a toy id as the Lovense Remote app lists it, or empty';
  if ('toyMotors' in body && !toyMotorsOk(body.toyMotors)) return `toyMotors must be a list of 1 to ${Lovense.MAX_MOTORS} different motors from ${Lovense.ACTIONS.join(', ')}`;
  if ('toyFeel' in body && !ToyFeel.MODES.includes(body.toyFeel)) return `toyFeel must be one of ${ToyFeel.MODES.join(', ')}`;
  if ('beatSensitivity' in body && !sensOk(body.beatSensitivity)) return `beatSensitivity must be a number from ${SENS_RANGE[0]} to ${SENS_RANGE[1]}`;
  if ('toyKnown' in body) {
    const k = validateKnown(body.toyKnown, base);
    if (k) return k;
  }
  // The weakest never above the strongest (with the stored one where only one
  // is sent; after a switch to a known toy, that toy's).
  if ('toyMin' in body || 'toyMax' in body) {
    const rest = {};
    for (const key of Object.keys(body)) if (key !== 'toyMin' && key !== 'toyMax') rest[key] = body[key];
    const was = normalize(rest, base);
    const min = 'toyMin' in body ? body.toyMin : was.toyMin;
    const max = 'toyMax' in body ? body.toyMax : was.toyMax;
    if (min > max) return 'The weakest strength cannot be above the strongest.';
  }
  return null;
}

/** A toyKnown patch, strictly: an error message, or null when it is fine. */
function validateKnown(k, base) {
  if (!isPlainObject(k)) return 'toyKnown must be an object of toys by their id';
  const ids = Object.keys(k);
  if (ids.length > TOY_KNOWN_MAX) return `toyKnown takes up to ${TOY_KNOWN_MAX} toys`;
  const was = normalize({}, base);
  for (const id of ids) {
    if (!Lovense.cleanId(id)) return 'toyKnown: each toy must be named by its id as the Lovense Remote app lists it';
    const e = k[id];
    if (e === null) continue;
    if (!isPlainObject(e)) return 'toyKnown: each toy must be an object, or null to forget it';
    if (Object.keys(e).length > TOY_KNOWN_FIELDS_MAX) return 'toyKnown: a toy has too many fields';
    for (const f of ['name', 'model']) {
      if (own(e, f) && !knownTextOk(e[f])) return `toyKnown: ${f} must be text of at most ${TOY_KNOWN_TEXT_MAX} characters`;
    }
    if (own(e, 'motors') && !toyMotorsOk(e.motors)) return `toyKnown: motors must be a list of 1 to ${Lovense.MAX_MOTORS} different motors from ${Lovense.ACTIONS.join(', ')}`;
    for (const f of ['min', 'max']) {
      if (own(e, f) && !strengthOk(e[f])) return `toyKnown: ${f} must be a whole number from ${TOY_INTS.toyMin[0]} to ${TOY_INTS.toyMin[1]}`;
    }
    // Something to store: at least one known field (an entry of unknown fields only is refused, not kept as a blank toy).
    if (!TOY_KNOWN_FIELDS.some(f => own(e, f))) return `toyKnown: a toy must carry at least one of ${TOY_KNOWN_FIELDS.join(', ')}`;
    // A toy Vault does not know yet comes with its name (one that is still there once cleaned).
    if (!own(was.toyKnown, id) && !(own(e, 'name') && knownTextOk(e.name) && Lovense.cleanName(e.name))) return 'toyKnown: a new toy must come with its name';
    const prev = own(was.toyKnown, id) ? was.toyKnown[id] : (id === was.toyDevice ? { min: was.toyMin, max: was.toyMax } : { min: DEFAULTS.toyMin, max: DEFAULTS.toyMax });
    const min = own(e, 'min') ? e.min : prev.min;
    const max = own(e, 'max') ? e.max : prev.max;
    if (min > max) return 'The weakest strength cannot be above the strongest.';
  }
  const after = new Set(Object.keys(was.toyKnown));
  for (const id of ids) { if (k[id] === null) after.delete(id); else after.add(id); }
  if (after.size > TOY_KNOWN_MAX) return `Vault remembers up to ${TOY_KNOWN_MAX} toys. Forget one first.`;
  return null;
}

module.exports = { DEFAULTS, SIZE_PRESETS, OPEN_SIZES, PLAYERS, FLOW_MEASURE, FLOW_EDGES, TIME_FORMATS, COUNTDOWN_WAS, SUBS_CHOICES, LIMITS, WINDOW_NAME_MAX, TOY_INTS, SENS_RANGE, TOY_KNOWN_MAX, TOY_KNOWN_FIELDS, normalize, validatePatch, cleanWindowName };
