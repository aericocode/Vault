/**
 * Subtitles on mpv Stage (Settings › Stage, On screen, "Subtitles on Stage";
 * player-lib/stage-subs.js decides which track shows). Pure.
 *
 *   assTrack   Vault's own subtitles (VTT, lib/subtitles) as an ASS file
 *              that mpv is handed in memory (sub-add memory://...), never
 *              written to disk: an encrypted library keeps its subtitles
 *              sealed. Its one style is the Size, Place and Look picked;
 *              speakers get the player's colors.
 *   fileStyle  the same look for a track built into the file (mpv's own
 *              sub-* options; they shape plain text tracks such as SRT, and
 *              leave a styled ASS track as its maker drew it).
 *   liftPos    sub-pos while the name and time show in the lower left, so
 *              subtitles at the bottom sit above them.
 *   tracksOf   mpv's track-list as Stage needs it (subtitle and sound tracks
 *              built into the file; the ones Vault added are left out).
 *   menuRows   what the Stage bar's menu lists, in plain words.
 *
 * Cue text is untrusted: it is made inert (no override blocks, no \N or \h
 * of its own, no line breaks but the cue's) before it goes into the file,
 * the way mpv-overlay.js assEscape treats a file name. Track titles and
 * languages from a file are cleaned and cut here, and escaped again where
 * the page draws them.
 */

const StageSubs = require('../../player-lib/stage-subs.js');
const { langName } = require('../lang');

const RES_Y = 720;
const RES_X = 1280;
const FONT = 'Segoe UI';
// Text height on the 720-high picture (Medium about 4.6 % of it, as the mockup draws it).
const FONT_SIZE = Object.freeze({ small: 27, medium: 33, large: 42 });
const MARGIN_V = 36;                 // 5 % of the height from the bottom (or the top)
const MARGIN_H = 64;
// While the name shows lower left (mpv-overlay.js nameEvent: 4.5 % up, 31 px
// high) subtitles at the bottom move up about 7.6 % of the picture: mpv's
// sub-pos counts in percent of the height, 100 being where they rest.
const LIFT_POS = 92;
const REST_POS = 100;
const BOX_ALPHA = 0x59;              // the dark box: black at 65 %
const WORD_JOINER = '⁠';
const TITLE_MAX = 60;
// How much of Vault's own subtitles goes to mpv. A track over these is not
// sent at all (the Stage bar's menu says it is too long for Stage): a huge
// track down the pipe makes mpv crawl, and the text is never cut short.
const CUE_TEXT_MAX = 2000;           // one cue's text, cut before anything reads it
const MAX_CUES = 10000;              // cues in one track
const MAX_ASS_BYTES = 1024 * 1024;   // the ASS file handed to mpv
const MAX_VTT_CHARS = 4 * 1024 * 1024; // the VTT read, before it is even parsed
const MAX_ON_SCREEN = 6;             // cues on screen at once; more at the same moment are left out
// A title or language read from mpv is cut to this many characters as it
// arrives (the hub's TRACK_TEXT_MAX): a file may carry a title of megabytes.
const TRACK_TEXT_MAX = 80;

/** s cut to at most max UTF-16 units, never between the two halves of a surrogate pair. */
function cutText(s, max) {
  if (typeof s !== 'string' || s.length <= max) return s;
  let end = max;
  const c = s.charCodeAt(end - 1);
  if (c >= 0xd800 && c <= 0xdbff) end -= 1;
  return s.slice(0, end);
}

/** A #rrggbb color as an ASS colour with alpha (&HAABBGGRR). */
function assColour(hex, alpha = 0) {
  const h = /^#[0-9a-f]{6}$/i.test(hex) ? hex.slice(1).toUpperCase() : 'FFFFFF';
  return `&H${alpha.toString(16).toUpperCase().padStart(2, '0')}${h.slice(4, 6)}${h.slice(2, 4)}${h.slice(0, 2)}`;
}

const ENTITIES = { '&lt;': '<', '&gt;': '>', '&amp;': '&', '&quot;': '"', '&#39;': "'", '&apos;': "'", '&nbsp;': ' ' };

/**
 * The markup the player strips, stripped the same way (player-subtitles.js
 * _subsClean), entities read. Every pattern here runs in time linear in the
 * text: none can scan past the next opening mark (a '{', '<' or '&'), so
 * text full of openings that never close cannot make the server spin. What
 * is left is still untrusted: cueText makes it inert.
 */
function stripMarkup(s) {
  return s.replace(/&lt;\/?(?:i|b|u|font[^&]*?)&gt;/gi, '').replace(/<\/?(?:i|b|u|font[^<>]*?)>/gi, '')
    .replace(/\{\\?[^{}]*\}/g, '')
    .replace(/&(?:lt|gt|amp|quot|apos|nbsp|#39);/gi, m => ENTITIES[m.toLowerCase()] || m);
}

/**
 * One cue's text as ASS event text: cut to CUE_TEXT_MAX first, the markup
 * stripped (stripMarkup), then every line made inert (braces and
 * backslashes can start nothing) and the lines joined with \N.
 */
function cueText(text) {
  const s = stripMarkup(cutText(String(text == null ? '' : text), CUE_TEXT_MAX));
  const lines = s.replace(/\r\n?/g, '\n').split('\n').map(line => line
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ')
    .replace(/\\/g, `\\${WORD_JOINER}`)
    .replace(/\{/g, '\\{')
    .replace(/\}/g, '\\}')
    .replace(/[ \t]+/g, ' ')
    .trim()).filter(Boolean);
  return lines.join('\\N');
}

/** Seconds as ASS time, h:mm:ss.cc. */
function assTime(sec) {
  const cs = Math.max(0, Math.round((Number(sec) || 0) * 100));
  const h = Math.floor(cs / 360000);
  const m = Math.floor((cs % 360000) / 6000);
  const s = Math.floor((cs % 6000) / 100);
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs % 100).padStart(2, '0')}`;
}

/** The dark box's padding around the text, for a font size. */
function boxPad(fs) { return Math.round(fs * 0.22); }

/** The style line for the look picked (Size, Place, Look). */
function styleLine({ size = 'medium', place = 'bottom', look = 'box' } = {}) {
  const fs = FONT_SIZE[size] || FONT_SIZE.medium;
  const align = place === 'top' ? 8 : 2;
  const white = assColour('#ffffff');
  // Dark box: BorderStyle 4 draws ONE box behind the whole cue, however many
  // lines, in BackColour, padded by Shadow (libass 0.12+, Shadow as padding
  // 0.13.7+: the engine reads mpv's libass-version and asks for the Outline
  // look on an older or unknown libass, libassBox). Not BorderStyle 3: that draws a box per
  // line, sized by Outline, and the boxes of neighbouring lines overlap into a
  // darker band. No outline (it would draw a darker edge on the box).
  // Outline: a dark edge and a soft shadow, like the name (mpv-overlay.js).
  const box = look !== 'outline';
  const outlineCol = box ? assColour('#000000', BOX_ALPHA) : assColour('#000000', 0x30);
  const backCol = box ? assColour('#000000', BOX_ALPHA) : assColour('#000000', 0x80);
  const border = box ? 4 : 1;
  const outline = box ? 0 : (fs / 18).toFixed(1);
  const shadow = box ? boxPad(fs) : (fs / 24).toFixed(1);
  return `Style: Vault,${FONT},${fs},${white},${white},${outlineCol},${backCol},0,0,0,0,100,100,0,0,${border},${outline},${shadow},${align},${MARGIN_H},${MARGIN_H},${MARGIN_V},1`;
}

/**
 * The cues kept (in the order they start) as Dialogue lines for the Dark box,
 * one at any moment: where cues share the screen, each stretch of time in which the same
 * cues show is one event with their lines, so the dark box is one box (libass
 * keeps separate events apart by their text, not their box, and the padded
 * boxes would overlap into a darker band). A cue alone is its own event, as
 * before. The lines sit where libass stacked separate events: at the bottom a
 * later cue above the earlier ones, at the top below them.
 */
function* mergedEvents(kept, top) {
  const marks = [...new Set(kept.flatMap(c => [c.start, c.end]))].sort((a, b) => a - b);
  let next = 0;
  let on = [];
  const WHITE = `{\\c${assColour('#ffffff').replace(/^&H00/, '&H')}&}`;
  for (let m = 0; m < marks.length - 1; m++) {
    const a = marks[m];
    const b = marks[m + 1];
    on = on.filter(c => c.end > a);
    while (next < kept.length && kept[next].start <= a) on.push(kept[next++]);
    if (!on.length || assTime(a) === assTime(b)) continue;
    const lines = top ? on : [...on].reverse();
    const coloured = lines.some(c => c.colour);
    const text = lines.map(c => (c.colour || (coloured ? WHITE : '')) + c.text).join('\\N');
    yield `Dialogue: 0,${assTime(a)},${assTime(b)},Vault,,0,0,0,,${text}`;
  }
}

/**
 * Vault's cues (generator.parseVTT: { start, end, text, voice }) as an ASS
 * file in the look picked. speakers: cues with a speaker get the player's
 * color for that speaker, in the order speakers first speak.
 *
 * null when the track is too long for Stage: more than MAX_CUES cues, or an
 * ASS file of one event per cue over MAX_ASS_BYTES, the same in every look.
 * At most MAX_ON_SCREEN cues show at any one moment; a cue that would be one
 * more is left out.
 * @param {object[]} cues
 * @param {{size?: string, place?: string, look?: string, speakers?: boolean}} [o]
 * @returns {string|null}
 */
function assTrack(cues, o = {}) {
  const list = Array.isArray(cues) ? cues : [];
  if (list.length > MAX_CUES) return null;
  const idx = StageSubs.voiceIndexer();
  const kept = [];         // { start, end, colour, text } in the order they start
  const showing = [];      // end times of the cues kept that may still be on screen
  // In the order they start (a stable sort: cues starting together keep their order).
  const timed = list.filter(c => c && Number(c.end) > Number(c.start)).sort((a, b) => Number(a.start) - Number(b.start));
  for (const c of timed) {
    const start = Number(c.start);
    for (let i = showing.length - 1; i >= 0; i--) if (showing[i] <= start) showing.splice(i, 1);
    if (showing.length >= MAX_ON_SCREEN) continue;
    const text = cueText(c.text);
    if (!text) continue;
    showing.push(Number(c.end));
    let colour = '';
    if (o.speakers !== false && typeof c.voice === 'string' && c.voice) {
      const i = idx(c.voice);
      if (i > 0) colour = `{\\c${assColour(StageSubs.voiceColor(i)).replace(/^&H00/, '&H')}&}`;
    }
    kept.push({ start, end: Number(c.end), colour, text });
  }
  // Too long for Stage or not is the same in every look: it is decided on one
  // event per cue (the Outline look's events) under the longer of the two
  // headers. The Outline look's own output is exactly that.
  const head = (look) => assHead({ ...o, look });
  const headBytes = Math.max(Buffer.byteLength(head('outline'), 'utf8'), Buffer.byteLength(head('box'), 'utf8'));
  const perCue = [];
  let bytes = headBytes;
  for (const c of kept) {
    const ev = `Dialogue: 0,${assTime(c.start)},${assTime(c.end)},Vault,,0,0,0,,${c.colour}${c.text}`;
    bytes += Buffer.byteLength(ev, 'utf8') + 1;
    if (bytes > MAX_ASS_BYTES) return null;
    perCue.push(ev);
  }
  // The Outline look has no box to overlap: one event per cue, as libass spaces them.
  if (o.look === 'outline') return head('outline') + perCue.join('\n') + '\n';
  // The Dark box: cues on screen together merged into one event (one box),
  // unless that repeats so much text the file would be too long for Stage;
  // then one event per cue, where boxes may overlap at the rare moments cues
  // do. Merging stops as soon as it passes the cap.
  const box = head('box');
  const merged = [];
  bytes = Buffer.byteLength(box, 'utf8');
  for (const ev of mergedEvents(kept, o.place === 'top')) {
    bytes += Buffer.byteLength(ev, 'utf8') + 1;
    if (bytes > MAX_ASS_BYTES) return box + perCue.join('\n') + '\n';
    merged.push(ev);
  }
  return box + merged.join('\n') + '\n';
}

/** The ASS file up to its events, in the look picked. */
function assHead(o) {
  return '[Script Info]\nScriptType: v4.00+\n'
    + `PlayResX: ${RES_X}\nPlayResY: ${RES_Y}\nWrapStyle: 0\nScaledBorderAndShadow: yes\n\n`
    + '[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, '
    + 'ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n'
    + `${styleLine(o)}\n\n`
    + '[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n';
}

/**
 * mpv's sub-* options for a track built into the file, in the look picked:
 * [name, value] pairs, the box first. background-box is newer than the
 * oldest mpv Vault runs on: the engine falls back to boxless (outline)
 * when mpv refuses it.
 */
function fileStyle({ size = 'medium', place = 'bottom', look = 'box' } = {}, { box = true } = {}) {
  const fs = FONT_SIZE[size] || FONT_SIZE.medium;
  const withBox = look !== 'outline' && box;
  return [
    ['sub-font-size', fs],
    ['sub-color', '#FFFFFFFF'],
    ['sub-align-y', place === 'top' ? 'top' : 'bottom'],
    ['sub-margin-y', MARGIN_V],
    ...(withBox
      // background-box is BorderStyle 4: one box per cue in sub-back-color,
      // padded by sub-shadow-offset; the outline is drawn as usual, so none.
      ? [['sub-border-style', 'background-box'], ['sub-back-color', '#A6000000'], ['sub-outline-size', 0], ['sub-shadow-offset', boxPad(fs)]]
      : [['sub-border-color', '#CF000000'], ['sub-back-color', '#80000000'], ['sub-outline-size', Number((fs / 18).toFixed(1))], ['sub-shadow-offset', Number((fs / 24).toFixed(1))]]),
  ];
}

/**
 * The oldest libass that draws the Dark box of Vault's own tracks as built:
 * 0.13.7, the first to pad the BorderStyle 4 box by Shadow (0.12.0 added
 * BorderStyle 4; libass Changelog). mpv's libass-version property is
 * ass_library_version(), LIBASS_VERSION as libass was built: 0x01307000 for
 * 0.13.7, 0x01703000 for 0.17.3 (libass/ass.h at those tags).
 */
const BOX_LIBASS_MIN = 0x01307000;

/** Whether an mpv whose libass-version read v draws the Dark box; anything not a known version means no. */
function libassBox(v) {
  return Number.isInteger(v) && v >= BOX_LIBASS_MIN;
}

/** The plain look's border style, set first when falling back from the box. */
const OUTLINE_BORDER = ['sub-border-style', 'outline-and-shadow'];

/** sub-pos: lifted above the name (bottom only) or at rest. */
function liftPos(lifted, place = 'bottom') {
  return lifted && place !== 'top' ? LIFT_POS : REST_POS;
}

/** Text from a file, one short plain line ('' for none). */
function plain(v, max = TITLE_MAX) {
  // eslint-disable-next-line no-control-regex
  const s = String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();
  const a = Array.from(s);
  return a.length <= max ? s : `${a.slice(0, max - 1).join('').trimEnd()}…`;
}

/**
 * What the engine reads of each track in mpv's track-list (track-list/N/<field>,
 * one field at a time: never the whole list, and never external-filename,
 * which holds the whole text of a track Vault added). Video tracks: their
 * type only.
 */
const TRACK_FIELDS = Object.freeze({
  sub: Object.freeze(['id', 'lang', 'title', 'default', 'external']),
  audio: Object.freeze(['id', 'lang', 'title', 'selected', 'external']),
});
const TRACKS_MAX = 64;               // tracks of one file looked at

/**
 * The tracks built into the file, from what was read of mpv's track-list:
 * { subs, audio }, each { id, lang, title, default, selected }. Tracks Vault
 * added (external) are left out of subs; their ids are in vaultIds.
 */
function tracksOf(list) {
  const subs = [], audio = [], vaultIds = [];
  for (const t of Array.isArray(list) ? list.slice(0, TRACKS_MAX) : []) {
    if (!t || typeof t !== 'object' || !Number.isInteger(t.id) || t.id <= 0) continue;
    const row = {
      id: t.id, lang: plain(cutText(t.lang, TRACK_TEXT_MAX), 16), title: plain(cutText(t.title, TRACK_TEXT_MAX)),
      default: t.default === true, selected: t.selected === true,
    };
    if (t.type === 'sub') {
      if (t.external === true) vaultIds.push(t.id);
      else subs.push(row);
    } else if (t.type === 'audio' && t.external !== true) {
      audio.push(row);
    }
  }
  return { subs, audio, vaultIds };
}

/** A language mark in words: 'English', or the mark itself when Vault has no name for it. */
function langWordsAny(raw) {
  const code = StageSubs.langCode(raw);
  if (!code) return '';
  const name = langName(code);
  return name === 'Unknown' || name === 'None' ? plain(raw, 16) : name;
}

/**
 * A language mark in words only when Vault knows the language ('English'),
 * otherwise ''. In privacy mode a row is never named by the file's own text,
 * and a language mark is the file's text too (a file can say its language is
 * "MyHomeVideo").
 */
function knownLangWords(raw) {
  const code = StageSubs.langCode(raw);
  if (!code) return '';
  const name = langName(code);
  return name === 'Unknown' || name === 'None' ? '' : name;
}

/**
 * What the Stage bar's menu lists for the file on Stage.
 * subs:  [{ ref, label, sub, on, disabled? }]  Vault's tracks (translated by
 *        Vault / original, by Vault), then the file's own (in the file). A
 *        track of Vault's that is too long for Stage (tooLong) is a row that
 *        cannot be picked (disabled: true).
 * audio: [{ id, label, on }]        only when the file has more than one
 * @param {object} o
 * @param {{tracks: object[]}} [o.vault]
 * @param {{subs: object[], audio: object[]}} [o.file]
 * @param {object} [o.settings]  Stage settings (Take them from)
 * @param {string|null} [o.showing]  the ref showing now
 * @param {boolean} [o.hideTitles]  privacy mode hides file names: the titles
 *   of tracks built into the file (which may name the release or the file)
 *   are left out, and a row is called by a language Vault knows, or else
 *   Track N / Sound N; a language mark Vault does not know is never shown
 */
function menuRows({ vault = null, file = null, settings = null, showing = null, hideTitles = false } = {}) {
  const st = StageSubs.settingsOf(settings);
  const subs = [];
  const title = (t) => (hideTitles ? '' : plain(t.title));
  const langWords = hideTitles ? knownLangWords : langWordsAny;
  if (st.vault) {
    for (const t of (vault && Array.isArray(vault.tracks) ? vault.tracks : [])) {
      if (!t || typeof t.lang !== 'string') continue;
      const ref = StageSubs.vaultRef(t.lang);
      if (!StageSubs.parseRef(ref)) continue;
      const label = langWords(t.lang) || 'Unknown language';
      if (t.tooLong === true) subs.push({ ref, label, sub: 'too long for Stage', on: false, disabled: true });
      else subs.push({ ref, label, sub: t.kind === 'original' ? 'original, by Vault' : 'translated by Vault', on: ref === showing });
    }
  }
  if (st.file) {
    for (const t of (file && Array.isArray(file.subs) ? file.subs : [])) {
      const ref = StageSubs.fileRef(t.id);
      subs.push({ ref, label: title(t) || langWords(t.lang) || `Track ${t.id}`, sub: 'in the file', on: ref === showing });
    }
  }
  const tracks = file && Array.isArray(file.audio) ? file.audio : [];
  const audio = tracks.length > 1
    ? tracks.map((t, i) => ({ id: t.id, label: title(t) || langWords(t.lang) || `Sound ${i + 1}`, on: t.selected === true }))
    : [];
  return { subs, audio };
}

module.exports = {
  RES_X, RES_Y, FONT_SIZE, MARGIN_V, LIFT_POS, REST_POS, BOX_ALPHA, OUTLINE_BORDER,
  CUE_TEXT_MAX, MAX_CUES, MAX_ASS_BYTES, MAX_VTT_CHARS, MAX_ON_SCREEN, TRACK_TEXT_MAX, TRACK_FIELDS, TRACKS_MAX, BOX_LIBASS_MIN,
  cutText, stripMarkup, cueText, assTime, assColour, styleLine, assTrack, fileStyle, libassBox, liftPos, tracksOf, menuRows, langWords: langWordsAny, knownLangWords, plain,
};
