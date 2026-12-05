/**
 * Subtitles on Stage: the rules (player-lib/stage-subs.js), the ASS track and
 * mpv options (lib/stage/mpv-subs.js), the settings (lib/stage/settings.js),
 * the commands and the tracks report (lib/stage/hub.js), the engine with a
 * fake mpv (lib/stage/engine.js), the Settings row and the Stage bar menu.
 *
 * The 3.12.1 check runs the engine from the v3.12.1 tag (git show, into a
 * temporary folder) beside this one over the same script: with Subtitles on
 * Stage Off, mpv gets the same commands, apart from reading the track list.
 * Skipped when git or the tag is not there.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');

const StageSubs = require('../player-lib/stage-subs.js');
const Subs = require('../lib/stage/mpv-subs');
const Settings = require('../lib/stage/settings');
const { validateCommand, validateReport } = require('../lib/stage/hub');
const { createEngine } = require('../lib/stage/engine');
const { parseVTT } = require('../lib/subtitles/generator');
const StageBarRules = require('../player-lib/stage-bar.js');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const plainJson = (o) => JSON.parse(JSON.stringify(o));

/* ── The rules ───────────────────────────────────────────────────────── */

const VAULT_JA = { sourceLang: 'ja', tracks: [{ lang: 'ja', kind: 'original' }, { lang: 'en', kind: 'translated' }] };
const VAULT_EN = { sourceLang: 'en', tracks: [{ lang: 'en', kind: 'original' }] };
const VAULT_FR_ONLY = { sourceLang: 'fr', tracks: [{ lang: 'fr', kind: 'original' }] };
const FILE = {
  subs: [{ id: 1, lang: 'jpn', title: 'Signs' }, { id: 2, lang: 'eng', title: 'English' }, { id: 3, lang: '', title: '', default: true }],
  audio: [{ id: 1, lang: 'jpn', selected: true }, { id: 2, lang: 'eng' }],
};
const choose = (settings, vault, file, pick = null) => StageSubs.choose({ settings, vault, file, pick });

test('rules: Off shows nothing, whatever was picked; a pick wins while on; None shows nothing', () => {
  assert.strictEqual(choose({}, VAULT_JA, FILE), null, 'a settings file without the keys is Off');
  assert.strictEqual(choose({ subsOn: false }, VAULT_JA, FILE), null);
  // Off beats a pick, in both Show for choices.
  for (const subsFor of ['all', 'other']) {
    for (const pick of ['v:ja', 'v:en', 'f:1', 'f:2', 'none']) {
      assert.strictEqual(choose({ subsOn: false, subsFor }, VAULT_JA, FILE, pick), null, `${subsFor} ${pick}`);
    }
  }
  // On: the pick wins over the rules.
  assert.strictEqual(choose({ subsOn: true }, VAULT_JA, FILE, 'v:ja'), 'v:ja');
  assert.strictEqual(choose({ subsOn: true }, VAULT_JA, FILE, 'f:1'), 'f:1', 'the pick wins over On');
  assert.strictEqual(choose({ subsOn: true, subsFor: 'other' }, VAULT_EN, FILE, 'f:1'), 'f:1', 'and over Auto saying nothing');
  // A pick the file does not have, or from a source turned off, is no pick: the rules choose.
  assert.strictEqual(choose({ subsOn: true }, VAULT_JA, FILE, 'v:de'), 'v:en');
  assert.strictEqual(choose({ subsOn: true }, VAULT_JA, FILE, 'f:9'), 'v:en');
  assert.strictEqual(choose({ subsOn: true, subsFile: false }, VAULT_JA, FILE, 'f:1'), 'v:en');
  assert.strictEqual(choose({ subsOn: true, subsVault: false }, VAULT_JA, FILE, 'v:en'), 'f:2');
  // None: nothing, in both Show for choices, even where the rules would show a track.
  assert.strictEqual(choose({ subsOn: true }, VAULT_JA, FILE, 'none'), null);
  assert.strictEqual(choose({ subsOn: true, subsFor: 'other' }, VAULT_JA, FILE, 'none'), null);
  // Only the exact word is None; anything else is no pick (the rules choose).
  for (const near of ['None', 'NONE', 'none ', ' none', 'none\n', 'v:none', 'f:none']) {
    assert.strictEqual(choose({ subsOn: true }, VAULT_JA, FILE, near), 'v:en', JSON.stringify(near));
  }
  // The pick that holds, for the report.
  const holds = (settings, pick) => StageSubs.pickHolds({ settings, vault: VAULT_JA, file: FILE, pick });
  assert.strictEqual(holds({ subsOn: true }, 'none'), 'none');
  assert.strictEqual(holds({ subsOn: true }, 'f:2'), 'f:2');
  assert.strictEqual(holds({ subsOn: true }, 'f:9'), null, 'a track the file does not have');
  assert.strictEqual(holds({ subsOn: true, subsFile: false }, 'f:2'), null, 'a source turned off');
  assert.strictEqual(holds({ subsOn: true }, null), null);
  assert.strictEqual(holds({ subsOn: true }, 'None'), null);
  assert.strictEqual(StageSubs.NONE, 'none');
  assert.deepStrictEqual(['none', 'v:en', 'f:2', 'None', 'none\n', 'v:none', '', null].map(StageSubs.isPick), [true, true, true, false, false, false, false, false]);
});

test('rules: On takes Vault English, else Vault original, else a built-in track (English, default, first)', () => {
  assert.strictEqual(choose({ subsOn: true }, VAULT_JA, FILE), 'v:en');
  assert.strictEqual(choose({ subsOn: true }, VAULT_FR_ONLY, FILE), 'v:fr');
  assert.strictEqual(choose({ subsOn: true }, null, FILE), 'f:2', 'English built in');
  assert.strictEqual(choose({ subsOn: true, subsVault: false }, VAULT_JA, FILE), 'f:2', 'Vault turned off');
  const noEn = { subs: [{ id: 4, lang: 'fre' }, { id: 5, lang: 'ger', default: true }], audio: [] };
  assert.strictEqual(choose({ subsOn: true }, null, noEn), 'f:5', 'the default');
  assert.strictEqual(choose({ subsOn: true }, null, { subs: [{ id: 6, lang: 'fre' }, { id: 7, lang: 'ger' }] }), 'f:6', 'the first');
  assert.strictEqual(choose({ subsOn: true, subsFile: false }, null, FILE), null, 'the file turned off');
  assert.strictEqual(choose({ subsOn: true }, null, { subs: [], audio: [] }), null);
  // Both turned off reads as Vault's on: never nothing to take from.
  assert.strictEqual(choose({ subsOn: true, subsVault: false, subsFile: false }, VAULT_JA, FILE), 'v:en');
});

test('rules: Auto shows English only for a file in another language', () => {
  assert.strictEqual(choose({ subsOn: true, subsFor: 'other' }, VAULT_JA, FILE), 'v:en', 'Japanese file, Vault English');
  assert.strictEqual(choose({ subsOn: true, subsFor: 'other' }, VAULT_EN, { subs: [], audio: [] }), null, 'English file: nothing');
  assert.strictEqual(choose({ subsOn: true, subsFor: 'other' }, VAULT_FR_ONLY, { subs: [], audio: [] }), null, 'no English track anywhere');
  // Built in: the sound playing says the language.
  assert.strictEqual(choose({ subsOn: true, subsFor: 'other' }, null, FILE), 'f:2', 'Japanese sound, English track built in');
  const enSound = { ...FILE, audio: [{ id: 1, lang: 'jpn' }, { id: 2, lang: 'eng', selected: true }] };
  assert.strictEqual(choose({ subsOn: true, subsFor: 'other' }, null, enSound), null, 'English sound: nothing');
  // A sound track with no mark goes by what Vault found; nothing known: nothing.
  const unmarked = { ...FILE, audio: [{ id: 1, lang: '', selected: true }] };
  assert.strictEqual(choose({ subsOn: true, subsFor: 'other' }, null, unmarked), null);
  assert.strictEqual(choose({ subsOn: true, subsFor: 'other', subsVault: false }, VAULT_JA, unmarked), 'f:2', 'Vault says Japanese');
  assert.strictEqual(choose({ subsOn: true, subsFor: 'other', subsVault: false }, VAULT_EN, unmarked), null);
  assert.strictEqual(choose({ subsOn: true, subsFor: 'other', subsFile: false }, null, FILE), null);
});

test('rules: settings defaults fill in, never both sources off; languages read as Vault codes', () => {
  assert.deepStrictEqual(plainJson(StageSubs.settingsOf({})), { show: 'off', on: false, for: 'all', vault: true, file: true, size: 'medium', place: 'bottom', look: 'box', speakers: true });
  assert.deepStrictEqual(plainJson(StageSubs.settingsOf({ subsShow: 'x', subsSize: 'huge', subsVault: false, subsFile: false })).vault, true);
  // show from the two: off whenever subsOn is off, Show for kept all the same.
  const show = (s) => { const o = StageSubs.settingsOf(s); return [o.show, o.on, o.for]; };
  assert.deepStrictEqual(show({ subsOn: true }), ['on', true, 'all']);
  assert.deepStrictEqual(show({ subsOn: true, subsFor: 'other' }), ['auto', true, 'other']);
  assert.deepStrictEqual(show({ subsOn: false, subsFor: 'other' }), ['off', false, 'other']);
  assert.deepStrictEqual(show({ subsOn: 'true', subsFor: 'Other' }), ['off', false, 'all'], 'wrong types and values: the defaults');
  // The never-released subsShow means nothing now.
  assert.deepStrictEqual(show({ subsShow: 'on' }), ['off', false, 'all']);
  assert.deepStrictEqual(show({ subsShow: 'auto', subsOn: true }), ['on', true, 'all']);
  assert.strictEqual(StageSubs.langCode('eng'), 'en');
  assert.strictEqual(StageSubs.langCode('en-US'), 'en');
  assert.strictEqual(StageSubs.langCode('English'), 'en');
  assert.strictEqual(StageSubs.langCode('jpn'), 'ja');
  assert.strictEqual(StageSubs.langCode('und'), '');
  for (const bad of ['v:', 'f:0', 'f:-1', 'f:1x', 'v:<b>', 'x:1', 'f:123456', '', null]) assert.strictEqual(StageSubs.parseRef(bad), null, String(bad));
  assert.deepStrictEqual(plainJson(StageSubs.parseRef('f:3')), { source: 'file', id: 3 });
  assert.deepStrictEqual(plainJson(StageSubs.parseRef('v:pt-br')), { source: 'vault', lang: 'pt-br' });
});

test('rules: Stage never reads or changes the player\'s subtitle_mode', () => {
  for (const f of ['player-lib/stage-subs.js', 'lib/stage/mpv-subs.js', 'lib/stage/engine.js', 'player-lib/stage-control.js', 'player-lib/stage-bar.js']) {
    assert.ok(!read(f).includes('subtitle_mode'), f);
  }
});

/* ── The ASS track ───────────────────────────────────────────────────── */

const events = (ass) => ass.split('\n').filter(l => l.startsWith('Dialogue:'));
const textOf = (line) => line.split(',').slice(9).join(',');

test('ASS: one style in the look picked; Medium about 4.6 % of the height, white; the box is black at about 65 %', () => {
  const box = Subs.assTrack([{ start: 1, end: 2, text: 'Hello' }], {});
  assert.match(box, /PlayResY: 720/);
  const style = box.split('\n').find(l => l.startsWith('Style:')).split(',');
  assert.strictEqual(Number(style[2]), 33);
  assert.ok(Math.abs(33 / 720 - 0.046) < 0.001);
  assert.strictEqual(style[3], '&H00FFFFFF', 'white text');
  assert.strictEqual(style[15], '4', 'BorderStyle 4: one box behind the whole cue');
  assert.strictEqual(style[6], '&H59000000', 'the box (BackColour): black, alpha 0x59 (65 % opaque)');
  assert.ok(Math.abs((255 - 0x59) / 255 - 0.65) < 0.01);
  assert.strictEqual(style[18], '2', 'bottom');
  const out = Subs.assTrack([{ start: 1, end: 2, text: 'Hello' }], { size: 'large', place: 'top', look: 'outline' }).split('\n').find(l => l.startsWith('Style:')).split(',');
  assert.deepStrictEqual([out[2], out[15], out[18]], ['42', '1', '8'], 'large, outline and shadow, top');
  assert.ok(Number(out[16]) > 0 && Number(out[17]) > 0, 'a dark edge and a shadow');
  assert.strictEqual(Subs.styleLine({ size: 'small' }).split(',')[2], '27');
  assert.deepStrictEqual(events(box), ['Dialogue: 0,0:00:01.00,0:00:02.00,Vault,,0,0,0,,Hello']);
});

test('ASS: the Dark box is one uniform box per moment: BorderStyle 4 in BackColour padded by Shadow, no outline; cues on screen together are one event', () => {
  // BorderStyle 3 drew a box per line, sized by Outline: the boxes of neighbouring lines overlapped into a darker band.
  for (const size of ['small', 'medium', 'large']) {
    const st = Subs.styleLine({ size }).split(',');
    const fs = Number(st[2]);
    assert.strictEqual(st[15], '4', 'BorderStyle 4: one box per event, however many lines (libass 0.12+)');
    assert.strictEqual(st[6], '&H59000000', 'the box is drawn in BackColour');
    assert.strictEqual(st[16], '0', 'no outline: it would draw a darker edge over the box');
    assert.strictEqual(Number(st[17]), Math.round(fs * 0.22), 'Shadow is the padding, as Outline was for BorderStyle 3');
  }
  const ol = Subs.styleLine({ look: 'outline' }).split(',');
  assert.deepStrictEqual([ol[15], ol[5], ol[6], ol[16], ol[17]], ['1', '&H30000000', '&H80000000', '1.8', '1.4'], 'the Outline look as it was');
  // Built-in tracks: mpv's background-box is BorderStyle 4 too (box in sub-back-color, padded by sub-shadow-offset).
  const fb = Object.fromEntries(Subs.fileStyle({ size: 'large', look: 'box' }));
  assert.deepStrictEqual([fb['sub-border-style'], fb['sub-back-color'], fb['sub-outline-size'], fb['sub-shadow-offset']], ['background-box', '#A6000000', 0, Math.round(42 * 0.22)]);
  // Two speakers overlapping in time: never two box events on screen at once.
  const cues = [
    { start: 1, end: 4, text: 'first', voice: 'A' },
    { start: 2, end: 5, text: 'second\nline', voice: 'B' },
    { start: 6, end: 7, text: 'alone' },
  ];
  const ev = events(Subs.assTrack(cues, {}));
  assert.deepStrictEqual(ev, [
    'Dialogue: 0,0:00:01.00,0:00:02.00,Vault,,0,0,0,,first',
    'Dialogue: 0,0:00:02.00,0:00:04.00,Vault,,0,0,0,,{\\c&H1AE2FC&}second\\Nline\\N{\\c&HFFFFFF&}first',
    'Dialogue: 0,0:00:04.00,0:00:05.00,Vault,,0,0,0,,{\\c&H1AE2FC&}second\\Nline',
    'Dialogue: 0,0:00:06.00,0:00:07.00,Vault,,0,0,0,,alone',
  ], 'at the bottom the later cue sits above, where libass stacked separate events');
  const span = (l) => l.split(',').slice(1, 3);
  for (let i = 1; i < ev.length; i++) assert.ok(span(ev[i])[0] >= span(ev[i - 1])[1], 'events never overlap in time');
  assert.strictEqual(textOf(events(Subs.assTrack(cues, { place: 'top', speakers: false }))[1]), 'first\\Nsecond\\Nline', 'at the top the later cue sits below');
  assert.strictEqual(events(Subs.assTrack(cues, { look: 'outline' })).length, 3, 'Outline: one event per cue, as before');
});

/** At most how many events of an ASS file are on screen at one moment. */
function mostAtOnce(ass) {
  const toCs = (s) => { const [h, m, x] = s.split(':'); return Math.round((Number(h) * 3600 + Number(m) * 60 + Number(x)) * 100); };
  const marks = [];
  for (const l of events(ass)) { const [, a, b] = l.split(','); marks.push([toCs(a), 1], [toCs(b), -1]); }
  marks.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  let on = 0, most = 0;
  for (const [, d] of marks) { on += d; most = Math.max(most, on); }
  return most;
}

test('ASS: too long for Stage is the same in both looks; a Dark box that merging would make too long is one event per cue', () => {
  // 4,000 cues of 80 characters, each overlapping the next by 0.2 s.
  const chain = Array.from({ length: 4000 }, (_, i) => ({ start: i * 2, end: i * 2 + 2.2, text: `c${i} `.padEnd(80, 'y') }));
  // One cue over the whole video above 10,000 short ones (the cue-count cap).
  const under = [{ start: 0, end: 40000, text: 'the whole way' }, ...Array.from({ length: Subs.MAX_CUES - 1 }, (_, i) => ({ start: i * 3, end: i * 3 + 1, text: `short ${i}` }))];
  for (const cues of [chain, under]) {
    const outline = Subs.assTrack(cues, { look: 'outline' });
    const box = Subs.assTrack(cues, {});
    assert.ok(outline && box, 'a track in both looks');
    // The box fell back: exactly the Outline look's events under the box's style.
    assert.deepStrictEqual(events(box), events(outline), 'one event per cue, as the Outline look');
    assert.strictEqual(box.split('\n').find(l => l.startsWith('Style:')), Subs.styleLine({}));
    assert.strictEqual(box.replace(/^Style:.*$/m, ''), outline.replace(/^Style:.*$/m, ''), 'nothing else differs');
    assert.ok(mostAtOnce(box) <= Subs.MAX_ON_SCREEN);
    assert.ok(Buffer.byteLength(box) <= Subs.MAX_ASS_BYTES);
  }
  assert.strictEqual(Subs.assTrack([...under, { start: 1, end: 2, text: 'one more' }], {}), null, 'the cue-count cap in both looks');
  assert.strictEqual(Subs.assTrack([...under, { start: 1, end: 2, text: 'one more' }], { look: 'outline' }), null);
  // Sizes around the cap: too long in both looks or in neither, the boundary found to the cue.
  const sized = (n, len, step) => Array.from({ length: n }, (_, i) => ({ start: i * step, end: i * step + 3, text: `${i} `.padEnd(len, 'k'), voice: `v${i % 3}` }));
  for (const [len, step] of [[200, 2], [200, 1], [1500, 0.5], [60, 5]]) {
    let lo = 1, hi = Math.min(Subs.MAX_CUES, Math.ceil((2 * Subs.MAX_ASS_BYTES) / len));
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (Subs.assTrack(sized(mid, len, step), { look: 'outline' })) lo = mid; else hi = mid - 1; }
    for (const n of [lo - 2, lo - 1, lo, lo + 1, lo + 2].filter(x => x > 0)) {
      const cues = sized(n, len, step);
      for (const o of [{}, { place: 'top', size: 'large' }, { size: 'small', speakers: false }]) {
        const a = Subs.assTrack(cues, { ...o, look: 'outline' });
        const b = Subs.assTrack(cues, o);
        assert.strictEqual(a === null, b === null, `${n} cues of ${len} every ${step} s ${JSON.stringify(o)}`);
        if (b) { assert.ok(mostAtOnce(b) <= Subs.MAX_ON_SCREEN); assert.ok(Buffer.byteLength(b) <= Subs.MAX_ASS_BYTES); }
      }
    }
  }
  // The box's style line is never longer than the Outline's (the cap is decided under the longer one).
  for (const size of ['small', 'medium', 'large']) assert.ok(Subs.styleLine({ size }).length <= Subs.styleLine({ size, look: 'outline' }).length);
});

test('ASS: 10,000 long cues heavily overlapping are built quickly in both looks', () => {
  const heavy = Array.from({ length: Subs.MAX_CUES }, (_, i) => ({ start: i * 0.5, end: i * 0.5 + 3, text: `${'w'.repeat(40)}${i}`, voice: `v${i % 4}` }));
  const long = Array.from({ length: Subs.MAX_CUES }, (_, i) => ({ start: i * 0.1, end: i * 0.1 + 5, text: `${'z'.repeat(1990)}${i}` }));
  for (const cues of [heavy, long]) {
    for (const look of ['box', 'outline']) {
      const t0 = process.hrtime.bigint();
      const ass = Subs.assTrack(cues, { look });
      const ms = Number(process.hrtime.bigint() - t0) / 1e6;
      assert.ok(ms < 500, `${look}: ${ms.toFixed(1)} ms`);
      if (ass) assert.ok(mostAtOnce(ass) <= Subs.MAX_ON_SCREEN);
    }
  }
  assert.ok(Subs.assTrack(heavy, {}), 'a track that merging would make too long still shows, one event per cue');
  assert.strictEqual(Subs.assTrack(long, {}), null, 'too long in both looks');
  assert.strictEqual(Subs.assTrack(long, { look: 'outline' }), null);
});

test('ASS: the Dark box needs libass 0.13.7 or newer; a version not read is no', () => {
  assert.strictEqual(Subs.BOX_LIBASS_MIN, 0x01307000);
  assert.strictEqual(Subs.libassBox(0x01703000), true, 'libass 0.17.3 (mpv 0.41 here reads 24133632)');
  assert.strictEqual(Subs.libassBox(24133632), true);
  assert.strictEqual(Subs.libassBox(0x01307000), true, '0.13.7');
  for (const no of [0x01306000, 0x01200000, 0x01100000, null, undefined, '24133632', 2.4e7 + 0.5, NaN, {}]) assert.strictEqual(Subs.libassBox(no), false, String(no));
});

test('ASS: cue text cannot inject override tags, new events or styles', () => {
  const hostile = [
    { start: 1, end: 2, text: '{\\pos(0,0)\\fs400\\c&H0000FF&}big red' },
    { start: 2, end: 3, text: 'a { half \\N open \\h' },
    { start: 2.5, end: 3, text: 'close } brace' },
    { start: 3, end: 4, text: 'line one\nDialogue: 0,0:00:00.00,9:00:00.00,Vault,,0,0,0,,{\\fs999}owned' },
    { start: 4, end: 5, text: 'tabs\tand\u0000nul\u2028sep and \\{\\b1} escapes' },
    { start: 5, end: 6, text: '&lt;i&gt;kept&lt;/i&gt; &amp; <b>bold</b> <font color="red">x</font>' },
    { start: 6, end: 6, text: 'zero length' },
    { start: 7, end: 8, text: '   ' },
  ];
  const ass = Subs.assTrack(hostile, { speakers: false });
  const ev = events(ass);
  assert.strictEqual(ev.length, 6, 'one event per real cue, none added by the text, empty ones dropped');
  assert.strictEqual(ass.split('\n').filter(l => l.startsWith('Style:')).length, 1);
  for (const line of ev) {
    const t = textOf(line);
    assert.ok(!/(^|[^\\])\{/.test(t), `no override block opens: ${t}`);
    assert.ok(!/\\(?![{}N\u2060])/.test(t), `every backslash is inert: ${t}`);
    assert.ok(!/\\[Nh](?!\b)/.test(t.replace(/\\N/g, '')), t);
  }
  assert.strictEqual(textOf(ev[0]), 'big red', 'a whole {...} block is dropped, as the player drops it');
  assert.match(textOf(ev[1]), /^a \\\{ half \\\u2060N open \\\u2060h$/);
  assert.strictEqual(textOf(ev[2]), 'close \\} brace\\Na \\{ half \\⁠N open \\⁠h', 'two cues at once: one event, the later above');
  ev.splice(1, 1);
  assert.strictEqual(textOf(ev[2]).split('\\N').length, 2, 'the cue\'s own line break, nothing else');
  assert.match(textOf(ev[2]), /^line one\\NDialogue: 0,0:00:00\.00,9:00:00\.00,Vault,,0,0,0,,owned$/);
  assert.ok(!/[\u0000-\u001f\u2028\u2029]/.test(textOf(ev[3])));
  assert.strictEqual(textOf(ev[4]), 'kept & bold x');
  assert.strictEqual(Subs.cueText('a\r\nb\rc'), 'a\\Nb\\Nc');
});

test('ASS: speaker colors in the player\'s order (first white, second yellow ...), only with voice tags and Speaker colors on', () => {
  const vtt = 'WEBVTT\n\n1\n00:00:01.000 --> 00:00:02.000\n<v Speaker 1>Hi there</v>\n\n2\n00:00:02.000 --> 00:00:03.000\n<v Speaker 2>Hello</v>\n\n'
    + '3\n00:00:03.000 --> 00:00:04.000\n<v Speaker 3>Third</v>\n\n4\n00:00:04.000 --> 00:00:05.000\n<v Speaker 1>Me again</v>\n\n5\n00:00:05.000 --> 00:00:06.000\nNo tag\n';
  const cues = parseVTT(vtt);
  assert.deepStrictEqual(cues.map(c => c.voice), ['Speaker 1', 'Speaker 2', 'Speaker 3', 'Speaker 1', null]);
  const ev = events(Subs.assTrack(cues, {})).map(textOf);
  assert.deepStrictEqual(ev, ['Hi there', '{\\c&H1AE2FC&}Hello', '{\\c&HEED322&}Third', 'Me again', 'No tag']);
  // #fce21a is yellow: ASS colours read blue, green, red.
  assert.strictEqual(Subs.assColour('#fce21a'), '&H001AE2FC');
  assert.deepStrictEqual(events(Subs.assTrack(cues, { speakers: false })).map(textOf), ['Hi there', 'Hello', 'Third', 'Me again', 'No tag']);
  // Six speakers and then round again.
  assert.strictEqual(StageSubs.voiceColor(6), '#ffffff');
  assert.strictEqual(StageSubs.voiceColor(7), '#fce21a');
});

test('ASS: the speaker palette is the player\'s (player-subtitles.js SUB_VOICE_COLORS), in the same order', () => {
  const src = read('player-lib/player/player-subtitles.js');
  const m = src.match(/const SUB_VOICE_COLORS = \[([^\]]+)\]/);
  assert.ok(m, 'the player still has its palette');
  const player = [...m[1].matchAll(/'(#[0-9a-f]{6})'/gi)].map(x => x[1].toLowerCase());
  assert.deepStrictEqual([...StageSubs.VOICE_COLORS], player);
  assert.deepStrictEqual([...StageSubs.VOICE_COLORS], ['#ffffff', '#fce21a', '#22d3ee', '#4ade80', '#f472b6', '#fb923c']);
  // The player numbers speakers from 0 as it first meets them: so does Stage.
  assert.match(src, /if \(!_voiceIdxMap\.has\(voice\)\) _voiceIdxMap\.set\(voice, _voiceIdxMap\.size\);/);
  const idx = StageSubs.voiceIndexer();
  assert.deepStrictEqual(['b', 'a', 'b', 'c'].map(idx), [0, 1, 0, 2]);
});

test('mpv options for a built-in track: the box, or the outline when the box is not there; the lift only at the bottom', () => {
  const box = Object.fromEntries(Subs.fileStyle({ size: 'medium', place: 'bottom', look: 'box' }));
  assert.strictEqual(box['sub-border-style'], 'background-box');
  assert.strictEqual(box['sub-back-color'], '#A6000000', 'black at 65 %');
  assert.strictEqual(box['sub-font-size'], 33);
  assert.strictEqual(box['sub-align-y'], 'bottom');
  const noBox = Object.fromEntries(Subs.fileStyle({ look: 'box' }, { box: false }));
  assert.ok(!('sub-border-style' in noBox), 'an mpv without the box: the outline values');
  assert.ok(noBox['sub-outline-size'] > 0 && noBox['sub-shadow-offset'] > 0);
  assert.strictEqual(Object.fromEntries(Subs.fileStyle({ place: 'top', look: 'outline' }))['sub-align-y'], 'top');
  assert.strictEqual(Subs.liftPos(true, 'bottom'), Subs.LIFT_POS);
  assert.strictEqual(Subs.liftPos(false, 'bottom'), Subs.REST_POS);
  assert.strictEqual(Subs.liftPos(true, 'top'), Subs.REST_POS);
  assert.ok(Subs.LIFT_POS < Subs.REST_POS);
});

test('tracks: the file\'s own from mpv\'s list (Vault\'s added ones left out); the menu rows in plain words', () => {
  const t = Subs.tracksOf([
    { id: 1, type: 'video' }, { id: 1, type: 'audio', lang: 'jpn', title: 'Japanese', selected: true }, { id: 2, type: 'audio', lang: 'eng' },
    { id: 1, type: 'sub', lang: 'eng' }, { id: 2, type: 'sub', lang: 'eng', title: 'Signs\nand songs' }, { id: 3, type: 'sub', external: true, title: 'Vault' },
    { id: 'x', type: 'sub' }, null,
  ]);
  assert.deepStrictEqual(t.subs.map(s => s.id), [1, 2]);
  assert.deepStrictEqual(t.vaultIds, [3]);
  assert.strictEqual(t.subs[1].title, 'Signs and songs');
  const rows = Subs.menuRows({ vault: VAULT_JA, file: t, settings: {}, showing: 'v:en' });
  assert.deepStrictEqual(plainJson(rows.subs), [
    { ref: 'v:ja', label: 'Japanese', sub: 'original, by Vault', on: false },
    { ref: 'v:en', label: 'English', sub: 'translated by Vault', on: true },
    { ref: 'f:1', label: 'English', sub: 'in the file', on: false },
    { ref: 'f:2', label: 'Signs and songs', sub: 'in the file', on: false },
  ]);
  assert.deepStrictEqual(plainJson(rows.audio), [{ id: 1, label: 'Japanese', on: true }, { id: 2, label: 'English', on: false }]);
  // Take them from filters the menu too; one sound track: no sound part.
  assert.deepStrictEqual(Subs.menuRows({ vault: VAULT_JA, file: t, settings: { subsFile: false } }).subs.map(r => r.ref), ['v:ja', 'v:en']);
  assert.deepStrictEqual(Subs.menuRows({ vault: VAULT_JA, file: t, settings: { subsVault: false } }).subs.map(r => r.ref), ['f:1', 'f:2']);
  assert.deepStrictEqual(Subs.menuRows({ file: { subs: [], audio: [{ id: 1 }] } }).audio, []);
});

/* ── Settings ────────────────────────────────────────────────────────── */

test('settings: a 3.12.1 file (no subtitle keys) is Off with the defaults; bad stored values fall back', () => {
  // What 3.12.1 saved: its own keys, none of the subtitle ones.
  const file3121 = { showName: true, nameSeconds: 3, pictureName: true, pictureTime: true, windowName: 'Vault Stage' };
  const s = Settings.normalize(file3121);
  assert.deepStrictEqual([s.subsOn, s.subsFor, s.subsVault, s.subsFile, s.subsSize, s.subsPlace, s.subsLook, s.subsSpeakers],
    [false, 'all', true, true, 'medium', 'bottom', 'box', true]);
  assert.deepStrictEqual([Settings.DEFAULTS.subsOn, Settings.DEFAULTS.subsFor], [false, 'all'], 'off, and every file when turned on');
  const bad = Settings.normalize({ subsOn: 'yes', subsFor: 'auto', subsSize: 3, subsVault: false, subsFile: false, subsSpeakers: 'yes' });
  assert.deepStrictEqual([bad.subsOn, bad.subsFor, bad.subsSize, bad.subsVault, bad.subsFile, bad.subsSpeakers], [false, 'all', 'medium', true, false, true]);
});

test('settings: a file saved with the never-released subsShow loads clean: the key is dropped, nothing turns on', () => {
  for (const old of ['on', 'auto', 'off', 'always']) {
    const stored = { showName: true, windowName: 'Vault Stage', subsShow: old, subsLook: 'outline' };
    const s = Settings.normalize(stored);
    assert.ok(!('subsShow' in s), `${old}: not kept`);
    assert.deepStrictEqual([s.subsOn, s.subsFor, s.subsLook], [false, 'all', 'outline'], `${old}: off, the other keys kept`);
    // The route saves what validatePatch gives (normalize of the patch over the stored file): no subsShow either.
    const v = Settings.validatePatch({ subsSize: 'large' }, stored);
    assert.strictEqual(v.ok, true);
    assert.ok(!('subsShow' in v.settings));
    assert.deepStrictEqual(Object.keys(v.settings).sort(), Object.keys(Settings.DEFAULTS).sort());
  }
  // Sent by a page that still has it: refused like any unknown key.
  for (const v of ['on', 'auto', 'off']) {
    const r = Settings.validatePatch({ subsShow: v });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.error, 'Unknown Stage setting: subsShow');
    assert.strictEqual(Settings.validatePatch({ subsOn: true, subsShow: v }).ok, false, 'the whole save is refused');
  }
});

test('settings: every value from the browser is checked; the last source on stays on', () => {
  const ok = (b, base) => Settings.validatePatch(b, base);
  const on = ok({ subsOn: true, subsFor: 'other' });
  assert.deepStrictEqual([on.ok, on.settings.subsOn, on.settings.subsFor], [true, true, 'other']);
  // Show for is kept while the switch is off, and the switch alone leaves it alone.
  const off = ok({ subsOn: false }, on.settings);
  assert.deepStrictEqual([off.settings.subsOn, off.settings.subsFor], [false, 'other']);
  assert.deepStrictEqual([ok({ subsFor: 'all' }, off.settings).settings.subsOn, ok({ subsFor: 'all' }, off.settings).settings.subsFor], [false, 'all']);
  assert.strictEqual(ok({ subsOn: true }, off.settings).settings.subsFor, 'other');
  assert.strictEqual(ok({ subsLook: 'outline', subsPlace: 'top', subsSize: 'large' }).ok, true);
  for (const [k, v] of [
    ['subsOn', 'true'], ['subsOn', 1], ['subsOn', null], ['subsOn', 'on'], ['subsOn', {}],
    ['subsFor', 'All'], ['subsFor', 'auto'], ['subsFor', 'on'], ['subsFor', 'other '], ['subsFor', ''], ['subsFor', 1], ['subsFor', null], ['subsFor', ['all']], ['subsFor', true],
    ['subsSize', 'huge'], ['subsPlace', 'left'], ['subsLook', '<b>'], ['subsVault', 'false'], ['subsFile', 0], ['subsSpeakers', null],
  ]) {
    const r = ok({ [k]: v });
    assert.strictEqual(r.ok, false, `${k}=${JSON.stringify(v)}`);
    assert.ok(r.error.includes(k), r.error);
  }
  assert.strictEqual(ok({ subsVault: false, subsFile: false }).ok, false);
  assert.match(ok({ subsVault: false }, { subsFile: false }).error, /Subtitles must come from Vault, the file, or both\./);
  assert.strictEqual(ok({ subsVault: false }, { subsFile: true }).ok, true);
  assert.strictEqual(ok({ subsFile: true, subsVault: false }, { subsFile: false }).ok, true, 'swapping in one save is fine');
  assert.deepStrictEqual(Object.keys(Settings.SUBS_CHOICES), ['subsFor', 'subsSize', 'subsPlace', 'subsLook']);
  assert.deepStrictEqual(Settings.SUBS_CHOICES.subsFor, ['all', 'other']);
});

function execFileSafe(args) {
  try { return execFileSync('git', args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return null; }
}

/* ── Commands and reports ────────────────────────────────────────────── */

test('commands: subs takes a track reference, audio a track id; anything else is refused', () => {
  assert.deepStrictEqual(plainJson(validateCommand({ type: 'subs', ref: 'v:en', key: 'k1' })), { ok: true, cmd: { type: 'subs', ref: 'v:en', key: 'k1' } });
  assert.deepStrictEqual(plainJson(validateCommand({ type: 'subs', ref: 'f:12', key: 'k1' })), { ok: true, cmd: { type: 'subs', ref: 'f:12', key: 'k1' } });
  for (const ref of ['', 'f:0', 'v:', 'v:en;rm', 'f:1 ', 'memory://x', 'v:<img>', 7, null, undefined]) {
    assert.strictEqual(validateCommand({ type: 'subs', ref, key: 'k1' }).ok, false, String(ref));
  }
  assert.deepStrictEqual(plainJson(validateCommand({ type: 'audio', id: 2, key: 'k1', extra: 'x' })), { ok: true, cmd: { type: 'audio', id: 2, key: 'k1' } });
  for (const id of [0, -1, 1.5, '2', 100000, null]) assert.strictEqual(validateCommand({ type: 'audio', id, key: 'k1' }).ok, false, String(id));
});

test('commands: subs and audio carry the key of the file the menu was drawn for, checked like every item key', () => {
  for (const key of [undefined, null, '', 7, 'a b', 'x'.repeat(65), '<k>', 'k1\n']) {
    assert.strictEqual(validateCommand({ type: 'subs', ref: 'f:1', key }).ok, false, `subs ${JSON.stringify(key)}`);
    assert.strictEqual(validateCommand({ type: 'audio', id: 1, key }).ok, false, `audio ${JSON.stringify(key)}`);
  }
  assert.match(validateCommand({ type: 'subs', ref: 'f:1' }).error, /subs needs key/);
});

test('commands: subs takes none (None, hide them for this file) only as that exact word, with a key like any pick', () => {
  assert.deepStrictEqual(plainJson(validateCommand({ type: 'subs', ref: 'none', key: 'k1', extra: 1 })), { ok: true, cmd: { type: 'subs', ref: 'none', key: 'k1' } });
  // Near misses: case, spaces, line ends, a prefix, a NUL, look-alike letters.
  for (const ref of ['None', 'NONE', 'nOne', 'none ', ' none', 'none\n', '\nnone', 'none\r\n', 'none\u0000', 'v:none', 'f:none', 'none:', 'nonee', 'non', 'no', 'off', 'nоne', ['none'], { toString: () => 'none' }]) {
    assert.strictEqual(validateCommand({ type: 'subs', ref, key: 'k1' }).ok, false, JSON.stringify(ref));
  }
  for (const key of [undefined, null, '', 'a b', '<k>', 'k1\n']) {
    assert.strictEqual(validateCommand({ type: 'subs', ref: 'none', key }).ok, false, `none with key ${JSON.stringify(key)}`);
  }
  assert.match(validateCommand({ type: 'subs', ref: 'none' }).error, /subs needs key/);
});

test('reports: the tracks report keeps its fixed shape; titles from the file are cut and made plain', () => {
  const r = validateReport({
    type: 'tracks', key: 'k1', showing: true, extra: 1,
    subs: [{ ref: 'f:1', label: 'A\u0000b\nc', sub: 'in the file', on: true, x: 1 }, { ref: 'bad', label: 'x' }, { ref: 'v:en', label: 'x'.repeat(500), sub: 7 }],
    audio: [{ id: 1, label: 'J', on: 'yes' }, { id: 0, label: 'bad' }],
  });
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(plainJson(r.rep), {
    type: 'tracks', key: 'k1', showing: true, subsOn: false, pick: null,
    subs: [{ ref: 'f:1', label: 'A b c', sub: 'in the file', on: true }, { ref: 'v:en', label: 'x'.repeat(80), sub: '', on: false }],
    audio: [{ id: 1, label: 'J', on: false }],
  });
  assert.strictEqual(validateReport({ type: 'tracks', key: 'k1', subs: 'x', audio: [] }).ok, false);
  assert.strictEqual(validateReport({ type: 'tracks', subs: [], audio: [] }).ok, false);
});

test('reports: the tracks report says whether subtitles are on and which pick holds: none, a row it lists, or nothing else', () => {
  const rows = [{ ref: 'f:1', label: 'English', sub: 'in the file', on: false }, { ref: 'v:ja', label: 'Japanese', sub: 'too long for Stage', on: false, disabled: true }];
  const rep = (extra) => validateReport({ type: 'tracks', key: 'k1', subs: rows, audio: [], ...extra }).rep;
  assert.deepStrictEqual([rep({ subsOn: true, pick: 'none' }).subsOn, rep({ subsOn: true, pick: 'none' }).pick], [true, 'none']);
  assert.strictEqual(rep({ subsOn: true, pick: 'f:1' }).pick, 'f:1');
  // Not a row it lists, a row that cannot be picked, near misses of none, other types: no pick.
  for (const pick of ['f:2', 'v:ja', 'v:en', 'None', 'none ', 'none\n', 'v:none', '<b>', 7, true, ['none'], {}, undefined]) {
    assert.strictEqual(rep({ subsOn: true, pick }).pick, null, JSON.stringify(pick));
  }
  for (const subsOn of ['true', 1, null, undefined, {}]) assert.strictEqual(rep({ subsOn }).subsOn, false, JSON.stringify(subsOn));
  // Off: no pick is in effect, whatever the report says.
  for (const pick of ['none', 'f:1']) assert.strictEqual(rep({ subsOn: false, pick }).pick, null, pick);
  // Its keys stay fixed.
  assert.deepStrictEqual(Object.keys(rep({ subsOn: true, pick: 'none', title: 'x' })).sort(), ['audio', 'key', 'pick', 'showing', 'subs', 'subsOn', 'type']);
});

/* ── The engine ──────────────────────────────────────────────────────── */

function fakeClock() {
  let t = 1e6;
  let id = 0;
  const q = new Map();
  return {
    now: () => t,
    timers: {
      setTimeout: (fn, ms) => { const k = ++id; q.set(k, { fn, at: t + (ms || 0) }); return k; },
      clearTimeout: (k) => { q.delete(k); },
      setInterval: () => 0,
      clearInterval: () => {},
    },
    async tick(ms) {
      const end = t + ms;
      for (;;) {
        let next = null;
        for (const [k, v] of q) if (v.at <= end && (!next || v.at < next[1].at)) next = [k, v];
        if (!next) break;
        q.delete(next[0]);
        t = next[1].at;
        next[1].fn();
        for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r));
      }
      t = end;
      for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r));
    },
  };
}

const TRACK_LIST = [
  { id: 1, type: 'video' }, { id: 1, type: 'audio', lang: 'jpn', selected: true }, { id: 2, type: 'audio', lang: 'eng' },
  { id: 1, type: 'sub', lang: 'eng', title: 'English' }, { id: 2, type: 'sub', lang: 'jpn', title: '<img src=x onerror=alert(1)>' },
];

/**
 * A fake mpv. refuse: names of properties or commands it answers with an
 * error ('get_property:track-list' refuses every track-list read). late:
 * commands or properties it carries out and then answers with an error, as
 * mpv does when its answer comes after the timeout. Track lists are answered
 * a field at a time (track-list/count, track-list/N/<field>), each read after
 * a moment, so reads sent together are in flight together (inflight,
 * maxInflight); m.gate (a promise) holds every track-list answer until it
 * settles, m.holdAppend every 'loadfile append' answer.
 */
function fakeMpv({ refuse = [], late = [], trackList = TRACK_LIST, count = null, libass = 0x01703000 } = {}) {
  let entry = 0;
  let nextSid = 10;
  const isRefused = (key, word) => refuse.includes(word) || refuse.includes(key) || refuse.some(r => key.startsWith(`${r}/`));
  const m = {
    log: [], playlist: [], props: { sid: false }, tracks: trackList.map(t => ({ ...t })),
    inflight: 0, maxInflight: 0, gate: null, holdAppend: null,
    alive: () => true,
    async set(name, value) {
      m.log.push(['set', name, value]);
      if (refuse.includes(name)) throw new Error(`property unavailable: ${name}`);
      m.props[name] = value;
      if (late.includes(name)) throw new Error('mpv did not answer in time');
      return null;
    },
    async get(name) { return m.props[name]; },
    trackProp(name) {
      if (name === 'track-list') return m.tracks;
      if (name === 'track-list/count') return count === null ? m.tracks.length : count;
      const f = /^track-list\/(\d+)\/([a-z-]+)$/.exec(name);
      const t = f ? m.tracks[Number(f[1])] : null;
      if (!t || !Object.prototype.hasOwnProperty.call(t, f[2])) throw new Error('property unavailable');
      return t[f[2]];
    },
    async command(cmd) {
      m.log.push(Array.isArray(cmd) ? cmd : ['named', cmd.name, cmd.id, cmd.data ? 'data' : 'none']);
      const key = Array.isArray(cmd) ? `${cmd[0]}:${cmd[1]}` : '';
      if (Array.isArray(cmd) && isRefused(key, cmd[0])) throw new Error(`refused: ${cmd[0]}`);
      if (Array.isArray(cmd) && cmd[0] === 'get_property' && /^track-list(\/|$)/.test(cmd[1])) {
        m.inflight++;
        m.maxInflight = Math.max(m.maxInflight, m.inflight);
        await Promise.resolve();
        if (m.gate) await m.gate;
        m.inflight--;
        return m.trackProp(cmd[1]);
      }
      if (Array.isArray(cmd) && cmd[0] === 'get_property' && cmd[1] === 'playlist') return m.playlist.map(e => ({ id: e.id, filename: e.file }));
      if (Array.isArray(cmd) && cmd[0] === 'get_property' && cmd[1] === 'sid') return m.props.sid;
      if (Array.isArray(cmd) && cmd[0] === 'get_property' && cmd[1] === 'libass-version') {
        if (libass === 'missing') throw new Error('property not found');
        return libass;
      }
      if (Array.isArray(cmd) && cmd[0] === 'sub-add') {
        const id = ++nextSid;
        m.tracks.push({ id, type: 'sub', external: true, title: cmd[3], lang: cmd[4], 'external-filename': cmd[1] });
        if (cmd[2] === 'select') m.props.sid = id;
      }
      if (Array.isArray(cmd) && cmd[0] === 'sub-remove') {
        m.tracks = m.tracks.filter(t => !(t.external && t.id === cmd[1]));
        if (m.props.sid === cmd[1]) m.props.sid = false;
      }
      if (Array.isArray(cmd) && cmd[0] === 'playlist-remove') m.playlist.splice(cmd[1], 1);
      if (Array.isArray(cmd) && cmd[0] === 'stop') m.playlist = [];
      if (Array.isArray(cmd) && (late.includes(cmd[0]) || late.includes(key))) throw new Error('mpv did not answer in time');
      return null;
    },
    async loadfile(file, mode, opts) {
      entry += 1;
      const id = entry;
      if (mode === 'replace') m.playlist = [];
      m.playlist.push({ id, file, opts });
      m.log.push(['loadfile', file, mode, opts]);
      if (mode === 'append' && m.holdAppend) await m.holdAppend;
      return { playlist_entry_id: id };
    },
  };
  return m;
}

// Subtitles on, yet the rules show nothing for the files (Only other languages, English
// sound, an English file): a pick is the first thing to write sid on this mpv.
const EN_SOUND = TRACK_LIST.map(t => (t.type === 'audio' ? { ...t, selected: t.lang === 'eng' } : t));
const QUIET = { settings: { subsOn: true, subsFor: 'other' }, info: VAULT_EN, mpvOpts: { trackList: EN_SOUND } };

const VTT = 'WEBVTT\n\n1\n00:00:01.000 --> 00:00:09.000\n<v Speaker 1>Hello</v>\n\n2\n00:00:09.000 --> 00:00:12.000\n<v Speaker 2>Hi</v>\n';
const it = (key, id) => ({ key, id, media_type: 'video', filename: `${key}.mp4`, duration: 30, startAt: 0, via: 'list', index: id });
const PATHS = { 1: 'D:\\m\\one.mkv', 2: 'D:\\m\\two.mkv', 3: 'D:\\m\\three.mkv' };

function rig({ settings = {}, mpvOpts = {}, info = VAULT_JA, text = () => VTT, createEngine: make = createEngine, subtitles = true, onReport = null, isLocked = () => false } = {}) {
  const mpv = fakeMpv(mpvOpts);
  const clock = fakeClock();
  const reports = [];
  const texts = [];
  const infos = [];      // every read of Vault's track list (info), by id
  let s = { showName: true, nameSeconds: 3, imageSeconds: 8, windowName: 'Vault Stage', ...settings };
  const engine = make({
    mpv, report: (r) => { reports.push(r); if (onReport) onReport(r); }, now: clock.now, timers: clock.timers,
    settings: () => s,
    readFile: async () => Buffer.alloc(0),
    lib: {
      pathFor: (id) => ({ ok: true, path: PATHS[id] }), recordView() {}, savePosition() {}, mergeHeatmap() {}, touch() {}, isLocked: () => isLocked(),
      ...(subtitles ? { subtitles: {
        info: (id) => { infos.push(id); return typeof info === 'function' ? info(id) : info; },
        text: (id, lang) => { texts.push([id, lang]); return text(id, lang); },
      } } : {}),
    },
  });
  engine.started({ volume: 1 });
  const settle = async () => { for (let i = 0; i < 30; i++) await new Promise(r => setImmediate(r)); };
  const ev = async (e) => { engine.onEvent(e); await settle(); };
  // mpv moving on to file n (its entry as lined up now: a re-appended entry has a new id).
  const start = async (n) => {
    const e = mpv.playlist.find(x => x.file === PATHS[n]);
    await ev({ event: 'start-file', playlist_entry_id: e ? e.id : n });
    await ev({ event: 'file-loaded' });
    await ev({ event: 'property-change', name: 'duration', data: 30 });
    await ev({ event: 'property-change', name: 'time-pos', data: 1 });
  };
  const set = (patch) => { s = { ...s, ...patch }; engine.settingsChanged(s); return settle(); };
  const subsState = () => (engine._state && engine._state().subs) || null;
  const tracks = () => reports.filter(r => r.type === 'tracks');
  return { mpv, clock, reports, texts, infos, engine, settle, ev, start, set, subsState, tracks };
}

/** The script both engines run: two files, the name coming and going, Hold, a settings change, a third file, a lock. */
async function script(r) {
  r.engine.command({ type: 'load', item: it('a', 1), upcoming: [it('b', 2)], repeat: 'off', paused: false });
  await r.settle();
  await r.start(1);
  await r.clock.tick(5000);
  r.engine.command({ type: 'hold', on: true }); await r.settle();
  r.engine.command({ type: 'hold', on: false }); await r.settle();
  await r.start(2);
  await r.clock.tick(5000);
  await r.set({ cursorSeconds: 2 });
  r.engine.command({ type: 'load', item: it('c', 3), upcoming: [], repeat: 'off', paused: false });
  await r.settle();
  await r.start(3);
  await r.clock.tick(1000);
  r.engine.lock(); await r.settle();
}

/** The v3.12.1 engine in a temporary folder, or null. */
function engine3121() {
  const FILES = [
    'lib/stage/engine.js', 'lib/stage/mpv-overlay.js', 'lib/stage/mpv-args.js',
    'player-lib/stage-rules.js', 'player-lib/playlist-time.js', 'player-lib/stage-countdown.js', 'player-lib/track-progress.js',
  ];
  const bodies = FILES.map(f => execFileSafe(['show', `v3.12.1:${f}`]));
  if (bodies.some(b => !b)) return null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-stage-3121-'));
  FILES.forEach((f, i) => {
    fs.mkdirSync(path.join(dir, path.dirname(f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), bodies[i]);
  });
  return { dir, createEngine: require(path.join(dir, 'lib/stage/engine.js')).createEngine };
}

// Reading the file's tracks (track-list/count, track-list/N/<field>): the one thing Off adds.
const notTrackList = (c) => !(c[0] === 'get_property' && /^track-list(\/|$)/.test(c[1]));

test('engine: Off sends mpv exactly what 3.12.1 sent (apart from reading the track list), whatever the look settings say', async (t) => {
  const old = engine3121();
  if (!old) { t.skip('git or the v3.12.1 tag is not here'); return; }
  try {
    for (const settings of [{}, { subsOn: false, subsLook: 'outline', subsPlace: 'top', subsSize: 'large', subsSpeakers: false, subsFile: false }]) {
      const was = rig({ createEngine: old.createEngine, subtitles: false });
      await script(was);
      const now = rig({ settings });
      await script(now);
      const got = now.mpv.log.filter(notTrackList);
      assert.ok(got.length > 20, 'the script did something');
      assert.deepStrictEqual(got, was.mpv.log, JSON.stringify(settings));
      assert.ok(now.mpv.log.some(c => !notTrackList(c)), 'the track list was read (for the menu)');
      assert.ok(!now.mpv.log.some(c => c[0] === 'get_property' && (c[1] === 'track-list' || /external-filename/.test(c[1]))), 'never the whole list, never a track\'s text');
      assert.deepStrictEqual(now.texts, [], 'no subtitle text read while Off');
      // The bar still learns the tracks, with nothing showing.
      const tr = now.tracks();
      assert.ok(tr.length >= 1 && tr.every(x => x.showing === false));
    }
  } finally {
    fs.rmSync(old.dir, { recursive: true, force: true });
  }
});

test('engine: On hands Vault\'s English to mpv in memory, in the look picked, and tells the bar it shows', async () => {
  const r = rig({ settings: { subsOn: true } });
  r.engine.command({ type: 'load', item: it('a', 1), upcoming: [it('b', 2)], repeat: 'off', paused: false });
  await r.settle();
  await r.start(1);
  await r.settle();
  const add = r.mpv.log.find(c => c[0] === 'sub-add');
  assert.ok(add, 'a track was added');
  assert.ok(add[1].startsWith('memory://[Script Info]'), 'in memory, never a file path');
  assert.deepStrictEqual(add.slice(2), ['select', 'Vault', 'en']);
  assert.match(add[1], /\{\\c&H1AE2FC&\}Hi/, 'the second speaker yellow');
  assert.deepStrictEqual(r.texts, [[1, 'en']]);
  assert.strictEqual(r.subsState().showing, 'v:en');
  const last = r.tracks().at(-1);
  assert.strictEqual(last.showing, true);
  assert.strictEqual(last.key, 'a');
  assert.deepStrictEqual(last.subs.find(x => x.on).ref, 'v:en');
  // The next file was lined up again with its own sid=no, so the track never carries on.
  const loads = r.mpv.log.filter(c => c[0] === 'loadfile');
  assert.strictEqual(loads.at(-1)[1], PATHS[2]);
  assert.strictEqual(loads.at(-1)[3].sid, 'no');
  // A look change: the track made again in the new look; Off: none.
  await r.set({ subsLook: 'outline' });
  const adds = r.mpv.log.filter(c => c[0] === 'sub-add');
  assert.strictEqual(adds.length, 2);
  assert.ok(r.mpv.log.some(c => c[0] === 'sub-remove'));
  await r.set({ subsOn: false });
  assert.deepStrictEqual(r.mpv.log.filter(c => c[0] === 'set' && c[1] === 'sid').at(-1), ['set', 'sid', 'no']);
  assert.strictEqual(r.tracks().at(-1).showing, false);
});

test('engine: Vault\'s track gets the Dark box only from a libass that draws it (read once per mpv); otherwise the Outline look', async () => {
  const styleOf = (add) => add[1].split('\n').find(l => l.startsWith('Style:'));
  for (const [libass, look] of [[0x01703000, 'box'], [0x01307000, 'box'], [0x01306000, 'outline'], ['missing', 'outline'], [null, 'outline'], ['0.17.3', 'outline']]) {
    const r = rig({ settings: { subsOn: true }, mpvOpts: { libass } });
    r.engine.command({ type: 'load', item: it('a', 1), upcoming: [it('b', 2)], repeat: 'off', paused: false });
    await r.settle();
    await r.start(1);
    await r.start(2);
    const adds = r.mpv.log.filter(c => c[0] === 'sub-add');
    assert.strictEqual(adds.length, 2, String(libass));
    for (const add of adds) assert.strictEqual(styleOf(add), Subs.styleLine({ look }), `${libass}: ${look}`);
    const probes = r.mpv.log.filter(c => c[0] === 'get_property' && c[1] === 'libass-version');
    assert.strictEqual(probes.length, 1, 'read once for this mpv, not per file');
    assert.strictEqual(r.subsState().assBox, look === 'box');
    // The Outline look picked is the Outline look on every mpv.
    await r.set({ subsLook: 'outline' });
    assert.strictEqual(styleOf(r.mpv.log.filter(c => c[0] === 'sub-add').at(-1)), Subs.styleLine({ look: 'outline' }));
    // A new mpv reads it again.
    r.engine.stopped();
    r.engine.started({ volume: 1 });
    assert.strictEqual(r.subsState().assBox, null);
  }
  // Built-in tracks are not held back by it: they keep their own fallback (mpv refusing the box).
  const f = rig({ ...QUIET, mpvOpts: { ...QUIET.mpvOpts, libass: 'missing' } });
  f.engine.command({ type: 'load', item: it('a', 1), upcoming: [], repeat: 'off', paused: false });
  await f.settle();
  await f.start(1);
  f.engine.command({ type: 'subs', ref: 'f:1', key: 'a' }); await f.settle();
  assert.ok(f.mpv.log.some(c => c[0] === 'set' && c[1] === 'sub-border-style' && c[2] === 'background-box'));
  assert.ok(!f.mpv.log.some(c => c[0] === 'get_property' && c[1] === 'libass-version'), 'read only for Vault\'s own tracks');
});

test('engine: a row picked in the menu shows for this file only; a sound track picked switches for this file', async () => {
  const r = rig(QUIET);
  r.engine.command({ type: 'load', item: it('a', 1), upcoming: [it('b', 2)], repeat: 'off', paused: false });
  await r.settle();
  await r.start(1);
  assert.strictEqual(r.subsState().showing, null, 'the rules show nothing here');
  r.engine.command({ type: 'subs', ref: 'f:2', key: 'a' }); await r.settle();
  assert.deepStrictEqual(r.mpv.log.filter(c => c[0] === 'set' && c[1] === 'sid').at(-1), ['set', 'sid', 2]);
  assert.strictEqual(r.subsState().showing, 'f:2');
  assert.ok(r.mpv.log.some(c => c[0] === 'set' && c[1] === 'sub-border-style' && c[2] === 'background-box'), 'the file\'s track in the look picked');
  // A track it does not have is ignored.
  const n = r.mpv.log.length;
  r.engine.command({ type: 'subs', ref: 'f:9', key: 'a' }); await r.settle();
  assert.strictEqual(r.mpv.log.slice(n).filter(c => c[0] === 'set' && c[1] === 'sid').length, 0);
  r.engine.command({ type: 'audio', id: 2, key: 'a' }); await r.settle();
  assert.deepStrictEqual(r.mpv.log.filter(c => c[0] === 'set' && c[1] === 'aid').at(-1), ['set', 'aid', 2]);
  const lined = r.mpv.log.filter(c => c[0] === 'loadfile').at(-1);
  assert.deepStrictEqual([lined[3].sid, lined[3].aid], ['no', 'auto'], 'the next file starts with its own tracks');
  // The next file: the pick is gone, the rules show nothing.
  await r.start(2);
  assert.strictEqual(r.subsState().pick, null);
  assert.strictEqual(r.subsState().showing, null);
  assert.strictEqual(r.tracks().at(-1).key, 'b');
  assert.strictEqual(r.tracks().at(-1).pick, null);
});

const sidWrites = (r, from) => r.mpv.log.slice(from).filter(c => c[0] === 'set' && c[1] === 'sid');

test('engine: Off beats a pick; turned off mid-file hides at once, turned on again brings the pick back; a pick while off is dropped; sound still switches', async () => {
  const r = rig({ settings: { subsOn: true } });
  r.engine.command({ type: 'load', item: it('a', 1), upcoming: [it('b', 2)], repeat: 'off', paused: false });
  await r.settle();
  await r.start(1);
  assert.strictEqual(r.subsState().showing, 'v:en', 'the rules');
  assert.deepStrictEqual([r.tracks().at(-1).subsOn, r.tracks().at(-1).pick], [true, null], 'the rules chose');
  r.engine.command({ type: 'subs', ref: 'f:2', key: 'a' }); await r.settle();
  assert.deepStrictEqual(lastSid(r), ['set', 'sid', 2]);
  assert.deepStrictEqual([r.tracks().at(-1).pick, r.tracks().at(-1).subs.find(x => x.on).ref], ['f:2', 'f:2']);
  // Off in the middle of the file: hidden at once, though f:2 was picked.
  await r.set({ subsOn: false });
  assert.deepStrictEqual(lastSid(r), ['set', 'sid', 'no']);
  assert.strictEqual(r.subsState().showing, null);
  assert.strictEqual(r.subsState().pick, 'f:2', 'kept on the file');
  const offRep = r.tracks().at(-1);
  assert.deepStrictEqual([offRep.subsOn, offRep.pick, offRep.showing, offRep.subs.some(x => x.on)], [false, null, false, false], 'off: nothing in effect');
  // Picks while off: dropped, nothing written to mpv, nothing shows.
  const n = r.mpv.log.length;
  for (const ref of ['f:1', 'v:ja', 'none']) { r.engine.command({ type: 'subs', ref, key: 'a' }); await r.settle(); }
  assert.deepStrictEqual(sidWrites(r, n), []);
  assert.ok(!r.mpv.log.slice(n).some(c => c[0] === 'sub-add'));
  assert.strictEqual(r.subsState().pick, 'f:2');
  assert.strictEqual(r.subsState().showing, null);
  // The sound track still switches while subtitles are off, and still shows none.
  r.engine.command({ type: 'audio', id: 2, key: 'a' }); await r.settle();
  assert.deepStrictEqual(r.mpv.log.filter(c => c[0] === 'set' && c[1] === 'aid').at(-1), ['set', 'aid', 2]);
  assert.ok(!sidWrites(r, n).some(c => c[2] !== 'no'), 'no track selected by it');
  assert.strictEqual(r.subsState().showing, null);
  // On again in the same file: the pick is back.
  await r.set({ subsOn: true });
  assert.deepStrictEqual(lastSid(r), ['set', 'sid', 2]);
  assert.strictEqual(r.subsState().showing, 'f:2');
  assert.deepStrictEqual([r.tracks().at(-1).subsOn, r.tracks().at(-1).pick], [true, 'f:2']);
  // Off, the file's own turned off, on again: the pick no longer holds, the rules choose.
  await r.set({ subsOn: false });
  await r.set({ subsFile: false });
  assert.strictEqual(r.subsState().showing, null);
  await r.set({ subsOn: true });
  assert.strictEqual(r.subsState().showing, 'v:en');
  assert.strictEqual(r.tracks().at(-1).pick, null);
  // Show for changed while off does not show anything.
  await r.set({ subsOn: false });
  const m = r.mpv.log.length;
  await r.set({ subsFor: 'other' });
  await r.set({ subsFor: 'all' });
  assert.ok(!sidWrites(r, m).some(c => c[2] !== 'no') && !r.mpv.log.slice(m).some(c => c[0] === 'sub-add'));
  assert.strictEqual(r.subsState().showing, null);
});

test('engine: None hides them for this file: sid=no like Off, a later track pick replaces it, never carried to the next file', async () => {
  const r = rig({ settings: { subsOn: true } });
  r.engine.command({ type: 'load', item: it('a', 1), upcoming: [it('b', 2)], repeat: 'off', paused: false });
  await r.settle();
  await r.start(1);
  assert.strictEqual(r.subsState().showing, 'v:en');
  // A None for another file: dropped.
  let n = r.mpv.log.length;
  r.engine.command({ type: 'subs', ref: 'none', key: 'zz' }); await r.settle();
  assert.deepStrictEqual(sidWrites(r, n), []);
  assert.strictEqual(r.subsState().pick, null);
  // None for this file.
  r.engine.command({ type: 'subs', ref: 'none', key: 'a' }); await r.settle();
  assert.deepStrictEqual(lastSid(r), ['set', 'sid', 'no']);
  assert.strictEqual(r.mpv.props.sid, 'no');
  assert.deepStrictEqual([r.subsState().pick, r.subsState().showing, r.subsState().sidOff], ['none', null, true]);
  let rep = r.tracks().at(-1);
  assert.deepStrictEqual([rep.subsOn, rep.pick, rep.showing, rep.subs.some(x => x.on)], [true, 'none', false, false]);
  // It holds through a look change and through Show for.
  n = r.mpv.log.length;
  await r.set({ subsLook: 'outline' });
  await r.set({ subsFor: 'other' });
  await r.set({ subsFor: 'all' });
  assert.ok(!r.mpv.log.slice(n).some(c => c[0] === 'sub-add' || (c[0] === 'set' && c[1] === 'sid' && c[2] !== 'no')));
  assert.strictEqual(r.subsState().showing, null);
  // Off and on again: None is back with it.
  await r.set({ subsOn: false });
  await r.set({ subsOn: true });
  assert.deepStrictEqual([r.subsState().pick, r.subsState().showing, r.tracks().at(-1).pick], ['none', null, 'none']);
  // A track picked after it replaces it; None again hides it.
  r.engine.command({ type: 'subs', ref: 'f:2', key: 'a' }); await r.settle();
  assert.deepStrictEqual(lastSid(r), ['set', 'sid', 2]);
  assert.deepStrictEqual([r.subsState().pick, r.subsState().showing, r.tracks().at(-1).pick], ['f:2', 'f:2', 'f:2']);
  r.engine.command({ type: 'subs', ref: 'none', key: 'a' }); await r.settle();
  assert.deepStrictEqual(lastSid(r), ['set', 'sid', 'no']);
  assert.strictEqual(r.subsState().pick, 'none');
  // The next file: no pick, the rules choose (Vault's English again).
  const lined = r.mpv.log.filter(c => c[0] === 'loadfile').at(-1);
  assert.strictEqual(lined[3].sid, 'no', 'b lined up with its own sid=no');
  await r.start(2);
  assert.deepStrictEqual([r.subsState().pick, r.subsState().showing], [null, 'v:en']);
  rep = r.tracks().at(-1);
  assert.deepStrictEqual([rep.key, rep.pick, rep.showing], ['b', null, true]);
  // A late None for a: dropped, b keeps showing.
  n = r.mpv.log.length;
  r.engine.command({ type: 'subs', ref: 'none', key: 'a' }); await r.settle();
  assert.deepStrictEqual(sidWrites(r, n), []);
  assert.strictEqual(r.subsState().showing, 'v:en');
});

test('engine: None where nothing ever showed writes nothing to mpv; nothing but the exact word reaches the engine as None', async () => {
  const r = rig(QUIET);
  r.engine.command({ type: 'load', item: it('a', 1), upcoming: [], repeat: 'off', paused: false });
  await r.settle();
  await r.start(1);
  const n = r.mpv.log.length;
  r.engine.command({ type: 'subs', ref: 'none', key: 'a' }); await r.settle();
  assert.deepStrictEqual(r.mpv.log.slice(n).filter(c => c[0] !== 'get_property'), [], 'sid never touched: nothing to send');
  assert.strictEqual(r.subsState().pick, 'none');
  assert.strictEqual(r.tracks().at(-1).pick, 'none');
  // The engine itself only treats the exact word as None (the hub refuses the rest before it).
  const q = rig({ settings: { subsOn: true } });
  q.engine.command({ type: 'load', item: it('a', 1), upcoming: [], repeat: 'off', paused: false });
  await q.settle();
  await q.start(1);
  for (const ref of ['None', 'none ', 'none\n', 'v:none']) {
    q.engine.command({ type: 'subs', ref, key: 'a' }); await q.settle();
    assert.deepStrictEqual([q.subsState().pick, q.subsState().showing], [null, 'v:en'], JSON.stringify(ref));
  }
});

test('engine: a None landing while the next file\'s append is on its way: that file starts with sid=no of its own and with no pick', async () => {
  const r = rig({ settings: { subsOn: true } });
  r.engine.command({ type: 'load', item: it('a', 1), upcoming: [], repeat: 'off', paused: false });
  await r.settle();
  await r.start(1);
  assert.strictEqual(r.subsState().showing, 'v:en');
  let release;
  r.mpv.holdAppend = new Promise((res) => { release = res; });
  r.engine.command({ type: 'upcoming', upcoming: [it('b', 2)] }); await r.settle();
  r.engine.command({ type: 'subs', ref: 'none', key: 'a' }); await r.settle();
  assert.deepStrictEqual(lastSid(r), ['set', 'sid', 'no']);
  assert.strictEqual(r.subsState().pick, 'none');
  r.mpv.holdAppend = null;
  release();
  await r.settle();
  const b = r.mpv.playlist.filter(e => e.file === PATHS[2]);
  assert.strictEqual(b.length, 1, 'b is lined up once');
  assert.strictEqual(b[0].opts.sid, 'no', 'with its own sid=no');
  // mpv moves on by itself: b has no pick; the rules show Vault's English for it.
  await r.start(2);
  assert.deepStrictEqual([r.subsState().pick, r.subsState().showing], [null, 'v:en']);
  assert.deepStrictEqual([r.tracks().at(-1).key, r.tracks().at(-1).pick], ['b', null]);
  // And with the next file lined up long before: the same.
  const s = rig({ settings: { subsOn: true } });
  s.engine.command({ type: 'load', item: it('a', 1), upcoming: [it('b', 2)], repeat: 'off', paused: false });
  await s.settle();
  await s.start(1);
  s.engine.command({ type: 'subs', ref: 'none', key: 'a' }); await s.settle();
  await s.start(2);
  assert.deepStrictEqual([s.subsState().pick, s.subsState().showing], [null, 'v:en']);
});

test('privacy mode: the report\'s pick is a ref or none, never a title; with names hidden it names nothing new', async () => {
  const list = [
    { id: 1, type: 'video' }, { id: 1, type: 'audio', lang: 'eng', selected: true },
    { id: 1, type: 'sub', lang: 'eng', title: 'Secret.File.Name.eng' }, { id: 2, type: 'sub', lang: 'MyHomeVideo', title: 'Bob' },
  ];
  let hub = null;
  const r = rig({ settings: { subsOn: true }, mpvOpts: { trackList: list }, onReport: (rep) => { if (hub) hub.report(rep); } });
  hub = createHub({ stage: { alive: () => true, command: (c) => r.engine.command(c) }, settings: { get: () => ({}) }, heartbeatMs: 0 });
  hub.opened('mpv');
  hub.command({ type: 'privacy', hideNames: true });
  hub.command({ type: 'load', item: it('a', 1), upcoming: [], repeat: 'off', paused: false });
  await r.settle();
  await r.start(1);
  assert.strictEqual(hub.command({ type: 'subs', ref: 'f:2', key: 'a' }).status, 200);
  await r.settle();
  assert.strictEqual(hub.state().tracks.pick, 'f:2');
  assert.strictEqual(hub.command({ type: 'subs', ref: 'none', key: 'a' }).status, 200);
  await r.settle();
  assert.strictEqual(hub.state().tracks.pick, 'none');
  assert.strictEqual(hub.command({ type: 'subs', ref: 'None', key: 'a' }).status, 400);
  const leak = /secret|myhomevideo|bob/i;
  for (const rep of r.tracks()) assert.ok(!leak.test(JSON.stringify(rep)), JSON.stringify(rep));
  assert.ok(!leak.test(JSON.stringify(hub.state())), JSON.stringify(hub.state().tracks));
  hub.close();
});

test('engine: subtitles at the bottom lift above the name while it shows and come back down when it goes; not at the top', async () => {
  const r = rig({ settings: { subsOn: true } });
  r.engine.command({ type: 'load', item: it('a', 1), upcoming: [], repeat: 'off', paused: false });
  await r.settle();
  await r.start(1);
  await r.clock.tick(400);
  assert.strictEqual(r.subsState().pos, Subs.LIFT_POS, 'the name is up as the file starts');
  assert.deepStrictEqual(r.mpv.log.filter(c => c[0] === 'set' && c[1] === 'sub-pos').map(c => c[2]), [Subs.LIFT_POS]);
  await r.clock.tick(6000);
  assert.strictEqual(r.subsState().pos, Subs.REST_POS, 'down again once the name has gone');
  assert.deepStrictEqual(r.mpv.log.filter(c => c[0] === 'set' && c[1] === 'sub-pos').map(c => c[2]), [Subs.LIFT_POS, Subs.REST_POS]);
  // The mouse brings the name back: up again.
  await r.ev({ event: 'property-change', name: 'mouse-pos', data: { x: 5, y: 5, hover: true } });
  await r.ev({ event: 'property-change', name: 'mouse-pos', data: { x: 50, y: 50, hover: true } });
  await r.clock.tick(100);
  assert.strictEqual(r.subsState().pos, Subs.LIFT_POS);
  await r.set({ subsPlace: 'top' });
  assert.strictEqual(r.subsState().pos, Subs.REST_POS, 'at the top nothing moves');
});

test('engine: no subtitle shows under Hold or after a lock', async () => {
  const r = rig({ settings: { subsOn: true } });
  r.engine.command({ type: 'load', item: it('a', 1), upcoming: [], repeat: 'off', paused: false });
  await r.settle();
  await r.start(1);
  const vis = () => r.mpv.log.filter(c => c[0] === 'set' && c[1] === 'sub-visibility').map(c => c[2]);
  r.engine.command({ type: 'hold', on: true }); await r.settle();
  assert.deepStrictEqual(vis(), [false]);
  r.engine.command({ type: 'hold', on: false }); await r.settle();
  assert.deepStrictEqual(vis(), [false, true]);
  // Hold first, then a track picked: hidden before it shows.
  const h = rig(QUIET);
  h.engine.command({ type: 'load', item: it('a', 1), upcoming: [], repeat: 'off', paused: false });
  await h.settle();
  await h.start(1);
  h.engine.command({ type: 'hold', on: true }); await h.settle();
  h.engine.command({ type: 'subs', ref: 'v:en', key: 'a' }); await h.settle();
  const hv = h.mpv.log.findIndex(c => c[0] === 'set' && c[1] === 'sub-visibility' && c[2] === false);
  const ha = h.mpv.log.findIndex(c => c[0] === 'sub-add');
  assert.ok(hv >= 0 && ha > hv, 'sub-visibility off before the track is added');
  // A lock: hidden, nothing read or added after it, no report.
  r.engine.lock(); await r.settle();
  assert.strictEqual(vis().at(-1), false);
  const after = r.mpv.log.length;
  const reportsAfter = r.tracks().length;
  const textsAfter = r.texts.length;
  await r.set({ subsLook: 'outline' });
  r.engine.command({ type: 'subs', ref: 'v:ja', key: 'a' }); await r.settle();
  assert.ok(!r.mpv.log.slice(after).some(c => c[0] === 'sub-add' || (c[0] === 'set' && (c[1] === 'sid' || c[2] === true))));
  assert.strictEqual(r.texts.length, textsAfter);
  assert.strictEqual(r.tracks().length, reportsAfter);
});

test('engine: mpv refusing a subtitle command never stops playback', async () => {
  for (const refuse of [['sub-add'], ['sid'], ['get_property:track-list'], ['get_property:track-list/count'], ['get_property:sid'], ['sub-remove'], ['aid'], ['sub-pos', 'sub-visibility'], ['sub-border-style', 'sub-font-size', 'sub-color']]) {
    const r = rig({ settings: { subsOn: true }, mpvOpts: { refuse } });
    r.engine.command({ type: 'load', item: it('a', 1), upcoming: [it('b', 2)], repeat: 'off', paused: false });
    await r.settle();
    await r.start(1);
    await r.set({ subsLook: 'outline' });
    r.engine.command({ type: 'subs', ref: 'f:1', key: 'a' }); await r.settle();
    r.engine.command({ type: 'audio', id: 2, key: 'a' }); await r.settle();
    r.engine.command({ type: 'hold', on: true }); await r.settle();
    r.engine.command({ type: 'hold', on: false }); await r.settle();
    // Playback carries on: the next file starts and is reported.
    await r.start(2);
    const started = r.reports.filter(x => x.type === 'started').map(x => x.key);
    assert.ok(started.includes('b'), `${refuse}: the next file started (${JSON.stringify(started)})`);
    assert.deepStrictEqual(r.mpv.log.filter(c => c[0] === 'set' && c[1] === 'pause').map(c => c[2]).slice(-2), [true, false], `${refuse}: Hold still works`);
  }
});

test('engine: an old mpv without the background box gets the outline look for a built-in track', async () => {
  const r = rig({ settings: { subsOn: true, subsVault: false }, mpvOpts: { refuse: ['sub-border-style'] } });
  r.engine.command({ type: 'load', item: it('a', 1), upcoming: [], repeat: 'off', paused: false });
  await r.settle();
  await r.start(1);
  assert.strictEqual(r.subsState().fileBox, false);
  assert.strictEqual(r.subsState().showing, 'f:1');
  const sets = r.mpv.log.filter(c => c[0] === 'set').map(c => c[1]);
  assert.ok(sets.includes('sub-border-color') && sets.includes('sub-shadow-offset'), 'the outline values');
  assert.ok(!r.mpv.log.some(c => c[0] === 'set' && c[1] === 'sub-back-color' && c[2] === '#A6000000'), 'no box color left behind');
});

/* ── The page ────────────────────────────────────────────────────────── */

function loadSettingsUi() {
  const ctx = { console, Math, JSON, Array, Object, String, Number, Boolean, Map, Set, RegExp, Promise, Error, document: { activeElement: null }, localStorage: { getItem: () => null, setItem() {} } };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(`${read('player-lib/settings-kit.js')}\n${read('player-lib/stage-countdown.js')}\n${read('player-lib/track-progress.js')}\n${read('player-lib/stage-settings-ui.js')}
    ;globalThis.__t = {
      rows: (s) => _stagePictureRows({ ...STAGE_SETTINGS_DEFAULTS, ...s }),
      opts: (s) => _stageSubsOptsHtml({ ...STAGE_SETTINGS_DEFAULTS, ...s }),
      preview: (s) => _stagePreviewHtml({ ...STAGE_SETTINGS_DEFAULTS, ...s }),
      patch: (s, ds) => _stSubsPatch({ ...STAGE_SETTINGS_DEFAULTS, ...s }, { dataset: ds }),
      subsPill: (s) => _stPicSubsPatch({ ...STAGE_SETTINGS_DEFAULTS, ...s }),
      nothing: (s) => _stPicNothingPatch({ ...STAGE_SETTINGS_DEFAULTS, ...s }),
      state: (s) => _stPicState({ ...STAGE_SETTINGS_DEFAULTS, ...s }),
      defaults: STAGE_SETTINGS_DEFAULTS,
      paint: (root, s) => _stageSubsPaint(root, { ...STAGE_SETTINGS_DEFAULTS, ...s }),
      picPaint: (root, s) => _stagePicPaint(root, { ...STAGE_SETTINGS_DEFAULTS, ...s }),
      saves: [],
      save: (patch) => { globalThis.__t.saves.push(patch); },
    };`, ctx);
  return ctx.__t;
}

/** The subtitle options block (the Subtitles pill's aria-controls) in a Settings row's markup. */
const optsBlock = (html) => /<div class="stage-subs-opts" id="stageSubsOpts" role="group" aria-labelledby="stageSubsH" data-stage-subs-opts( hidden)?>([\s\S]*?)<\/div>\s*<\/span>/.exec(html);

test('Settings row: Subtitles is a pill on the Show line, after Countdown and before Nothing; it saves subsOn and nothing else', () => {
  const t = loadSettingsUi();
  const html = t.rows({});
  // No separate row any more.
  assert.ok(!html.includes('Subtitles on Stage</span>'), 'no row of its own');
  assert.ok(!/stage-subs-row|data-stage-subs-pv|Two people talking/.test(html));
  const show = html.slice(html.indexOf('id="stagePicShow"'), html.indexOf('data-stage-pic="nothing"') + 200);
  const pills = [...show.matchAll(/data-stage-pic="(\w+)"[^>]*aria-pressed="(true|false)">([^<]+)</g)].map(m => [m[1], m[2], m[3]]);
  assert.deepStrictEqual(pills, [['name', 'true', 'Name'], ['time', 'true', 'Time'], ['line', 'true', 'Line'], ['countdown', 'false', 'Countdown'], ['subs', 'false', 'Subtitles'], ['nothing', 'false', 'Nothing']]);
  // A button with its pressed state, the block it opens, and the anchor Settings search lands on.
  assert.match(html, /<button type="button" class="stage-pic-chip" data-stage-pic="subs" data-sfind="stageSubtitles" aria-controls="stageSubsOpts" aria-pressed="false">Subtitles<\/button><span class="stage-pic-sep" aria-hidden="true"><\/span><button type="button" class="stage-pic-chip stage-pic-nothing" data-stage-pic="nothing"/);
  assert.match(t.rows({ subsOn: true }), /data-stage-pic="subs" data-sfind="stageSubtitles" aria-controls="stageSubsOpts" aria-pressed="true">Subtitles</);
  // The click: subsOn, and nothing else (Show for and the look are kept while off).
  assert.deepStrictEqual(plainJson(t.subsPill({})), { subsOn: true });
  assert.deepStrictEqual(plainJson(t.subsPill({ subsOn: true, subsFor: 'other', subsLook: 'outline' })), { subsOn: false });
  assert.deepStrictEqual(plainJson(t.subsPill({ pictureNothing: true })), { subsOn: true }, 'leaves Nothing as it is stored');
  // The page wires it to that patch.
  assert.match(read('player-lib/stage-settings-ui.js'), /id === 'subs' \? _stPicSubsPatch\(_stageSettings\)/);
  // Defaults on the page are the server's.
  for (const [k, v] of Object.entries(StageSubs.DEFAULTS)) assert.strictEqual(t.defaults[k], v, k);
  for (const [k, v] of Object.entries(StageSubs.DEFAULTS)) assert.strictEqual(Settings.DEFAULTS[k], v, k);
});

test('Settings row: the subtitle options show under the Show line only while Subtitles is on', () => {
  const t = loadSettingsUi();
  // Off: the block is there to point at, empty and hidden; none of its pills or words.
  const off = t.rows({ subsFor: 'other', subsLook: 'outline' });
  const b0 = optsBlock(off);
  assert.ok(b0, 'the block');
  assert.strictEqual(b0[1], ' hidden');
  assert.strictEqual(b0[2], '');
  assert.ok(!/data-stage-subs(-toggle)?=|Show for|Take them from|Speaker colors/.test(off), 'no subtitle options at all');
  // On: under the Show line, before the countdown rows and Appear.
  const html = t.rows({ subsOn: true });
  const b = optsBlock(html);
  assert.strictEqual(b[1], undefined, 'shown');
  assert.ok(html.indexOf('data-stage-subs-opts') > html.indexOf('data-stage-pic="nothing"'));
  assert.ok(html.indexOf('data-stage-subs-opts') < html.indexOf('id="stageCdMore"'));
  assert.ok(html.indexOf('data-stage-subs-opts') < html.indexOf('data-stage-pic-when="pictureStart"'));
  assert.match(b[2], /^<span class="stage-subs-h" id="stageSubsH">Subtitles<\/span>/);
  const lines = [...b[2].matchAll(/<span class="stage-pic-label">([^<]+)<\/span><span class="stage-pic-chips" role="group" aria-label="([^"]+)">/g)].map(m => [m[1], m[2]]);
  assert.deepStrictEqual(lines, [['Show for', 'Which files show subtitles'], ['Take them from', 'Where the subtitles come from'], ['Size', 'Subtitle size'], ['Place', 'Where the subtitles sit'], ['Look', 'How the subtitles look']]);
  const pills = [...b[2].matchAll(/data-stage-subs(?:-toggle)?="(\w+)"(?: data-value="(\w+)")? aria-pressed="(true|false)">([^<]+)</g)].map(m => [m[1], m[2] || '', m[3], m[4]]);
  assert.deepStrictEqual(pills, [
    ['subsFor', 'all', 'true', 'Every file'], ['subsFor', 'other', 'false', 'Other languages only'],
    ['subsVault', '', 'true', 'Vault\'s subtitles'], ['subsFile', '', 'true', 'The file\'s own'],
    ['subsSize', 'small', 'false', 'Small'], ['subsSize', 'medium', 'true', 'Medium'], ['subsSize', 'large', 'false', 'Large'],
    ['subsPlace', 'bottom', 'true', 'Bottom'], ['subsPlace', 'top', 'false', 'Top'],
    ['subsLook', 'box', 'true', 'Dark box'], ['subsLook', 'outline', 'false', 'Outline'], ['subsSpeakers', '', 'true', 'Speaker colors'],
  ]);
  assert.match(b[2], /Outline<\/button><span class="stage-pic-sep" aria-hidden="true"><\/span><button type="button" class="stage-pic-chip" data-stage-subs-toggle="subsSpeakers"/, 'a separator before Speaker colors');
  assert.ok(b[2].includes('Other languages only: English subtitles, for files in another language. The file\'s own are subtitles built into the video, such as in an MKV.'));
  // Show for remembered while off: back as it was.
  assert.match(optsBlock(t.rows({ subsOn: true, subsFor: 'other' }))[2], /data-stage-subs="subsFor" data-value="other" aria-pressed="true">Other languages only/);
  assert.ok(!/—/.test(html) && !/—/.test(off), 'no em dashes');
  assert.ok(!/NEW/.test(html), 'no NEW tag');
});

test('Settings row: painted again, the block fills in when Subtitles turns on and empties when it turns off', () => {
  const t = loadSettingsUi();
  const block = { innerHTML: '', hidden: true };
  const root = { querySelectorAll: (sel) => (sel === '[data-stage-subs-opts]' ? [block] : []) };
  t.paint(root, { subsOn: true });
  assert.strictEqual(block.hidden, false);
  assert.match(block.innerHTML, /data-stage-subs="subsFor" data-value="all" aria-pressed="true">Every file/);
  // Still on: the pills change in place (the block is not drawn again, so focus stays on the pill clicked).
  block.innerHTML = 'kept';
  t.paint(root, { subsOn: true, subsSize: 'large' });
  assert.strictEqual(block.innerHTML, 'kept');
  t.paint(root, { subsOn: false });
  assert.strictEqual(block.hidden, true);
  assert.strictEqual(block.innerHTML, '');
  // The Subtitles pill is pressed from subsOn.
  const pill = { dataset: { stagePic: 'subs' }, a: {}, setAttribute(n, v) { this.a[n] = v; } };
  const proot = { querySelectorAll: (sel) => (sel === '[data-stage-pic]' ? [pill] : []) };
  t.picPaint(proot, { subsOn: true });
  assert.strictEqual(pill.a['aria-pressed'], 'true');
  t.picPaint(proot, {});
  assert.strictEqual(pill.a['aria-pressed'], 'false');
});

test('Settings row: a click in the block saves one value; Show for saves subsFor; the last source on stays on', () => {
  const t = loadSettingsUi();
  assert.deepStrictEqual(plainJson(t.patch({ subsOn: true }, { stageSubs: 'subsFor', value: 'other' })), { subsFor: 'other' });
  assert.strictEqual(t.patch({ subsOn: true }, { stageSubs: 'subsFor', value: 'all' }), null, 'already so');
  assert.deepStrictEqual(plainJson(t.patch({ subsOn: true, subsFor: 'other' }, { stageSubs: 'subsFor', value: 'all' })), { subsFor: 'all' });
  assert.deepStrictEqual(plainJson(t.patch({}, { stageSubs: 'subsSize', value: 'large' })), { subsSize: 'large' });
  assert.deepStrictEqual(plainJson(t.patch({}, { stageSubsToggle: 'subsVault' })), { subsVault: false });
  assert.strictEqual(t.patch({ subsVault: false }, { stageSubsToggle: 'subsFile' }), null, 'the last one on');
  assert.deepStrictEqual(plainJson(t.patch({ subsVault: false }, { stageSubsToggle: 'subsVault' })), { subsVault: true });
  assert.deepStrictEqual(plainJson(t.patch({}, { stageSubsToggle: 'subsSpeakers' })), { subsSpeakers: false });
  assert.strictEqual(t.patch({}, { stageSubsToggle: 'nope' }), null);
  assert.strictEqual(t.patch({}, { stageSubsToggle: 'subsOn' }), null, 'subsOn is the pill\'s, not the block\'s');
  assert.strictEqual(t.patch({}, { stageSubs: 'subsShow', value: 'on' }), null, 'subsShow is gone');
});

test('Settings row: Nothing turns Subtitles off too; Subtitles on means Nothing is not pressed', () => {
  const t = loadSettingsUi();
  // All four off by hand and Subtitles on: something is drawn, so Nothing is not pressed.
  const quiet = { pictureName: false, pictureTime: false, pictureLine: false, subsOn: true };
  assert.strictEqual(t.state(quiet).nothing, false);
  assert.strictEqual(t.state(quiet).subs, true);
  assert.deepStrictEqual(plainJson(t.nothing({ subsOn: true })), { pictureNothing: true, subsOn: false });
  assert.deepStrictEqual(plainJson(t.nothing(quiet)), { pictureNothing: true, subsOn: false });
  assert.strictEqual(t.state({ ...quiet, pictureNothing: true, subsOn: false }).nothing, true);
  // Subtitles off: exactly the old patch.
  assert.deepStrictEqual(plainJson(t.nothing({})), { pictureNothing: true });
  // Nothing again brings back the four, not Subtitles (turn that on with its own pill).
  assert.deepStrictEqual(plainJson(t.nothing({ pictureNothing: true })), { pictureNothing: false });
  // Subtitles turned on while Nothing is stored: Nothing shows off, the four stay hidden.
  const st = t.state({ pictureNothing: true, subsOn: true });
  assert.strictEqual(st.nothing, false);
  assert.deepStrictEqual(plainJson(st.items), { name: false, time: false, line: false, countdown: false });
  assert.match(t.rows({ pictureNothing: true, subsOn: true }), /data-stage-pic="nothing" aria-pressed="false">Nothing/);
});

test('Settings row: one preview; with Subtitles on it draws two lines in the size, place, look and speaker colors picked', () => {
  const t = loadSettingsUi();
  assert.ok(!t.preview({}).includes('stage-sv'), 'off: no subtitles drawn');
  const on = t.preview({ subsOn: true });
  assert.match(on, /<span class="stage-sv stage-sv-bottom stage-sv-medium stage-sv-box stage-sv-lift"><span class="stage-sv-l">The train leaves at nine\.<\/span><span class="stage-sv-l stage-sv-2">Then we have time for coffee\.<\/span><\/span>/, 'above the name at the bottom');
  assert.match(on, /aria-label="What Stage draws at this moment, with two subtitle lines at the bottom, one white and one yellow"/);
  const pv = t.preview({ subsOn: true, subsSize: 'large', subsPlace: 'top', subsLook: 'outline', subsSpeakers: false });
  assert.match(pv, /stage-sv stage-sv-top stage-sv-large stage-sv-outline"/);
  assert.ok(!pv.includes('stage-sv-2'), 'both lines white');
  // Nothing else on: the subtitles alone, and the picture is not "Nothing on the picture".
  const alone = t.preview({ pictureNothing: true, subsOn: true });
  assert.match(alone, /stage-sv stage-sv-bottom stage-sv-medium stage-sv-box">/, 'no name to lift above');
  assert.match(alone, /<span class="stage-pv-note" hidden>Nothing on the picture<\/span>/);
  // Exactly one preview in the row, with or without subtitles.
  for (const s of [{}, { subsOn: true }]) assert.strictEqual(t.rows(s).split('class="stage-pv-pic').length - 1, 1);
});

test('Stage bar: the CC button sits between Repeat and Hold, hidden until mpv Stage, lit while a track shows, dim while off in Settings', () => {
  const html = read('db-viewer.html');
  const rep = html.indexOf('id="stageBarRepeat"');
  const cc = html.indexOf('id="stageBarSubs"');
  const hold = html.indexOf('id="stageBarHold"');
  assert.ok(rep > 0 && cc > rep && hold > cc);
  assert.match(html, /<button type="button" class="sb-btn sb-subs" id="stageBarSubs" data-sb-act="subs" title="Subtitles on Stage" aria-label="Subtitles on Stage" aria-haspopup="menu" aria-expanded="false" hidden>/);
  assert.ok(html.indexOf('player-lib/stage-subs.js') > 0 && html.indexOf('player-lib/stage-subs.js') < html.indexOf('player-lib/stage-control.js'));
  const base = { hasFile: true, id: 1, filename: 'a.mkv', d: 30, t: 1 };
  const ON = 'Subtitles on Stage';
  const OFF = 'Subtitles on Stage are off in Settings';
  const v = (s) => plainJson(StageBarRules.view({ ...base, ...s }).subs);
  assert.deepStrictEqual(v({ basic: false, subsSetting: true, subsOn: true }), { show: true, off: false, on: true, menu: true, label: ON });
  assert.deepStrictEqual(v({ basic: false, subsSetting: true }), { show: true, off: false, on: false, menu: true, label: ON });
  // Off in Settings: dim, named so, and a toast behind it unless the file has more than one sound track.
  assert.deepStrictEqual(v({ basic: false, subsSetting: false, subsOn: true }), { show: true, off: true, on: false, menu: false, label: OFF });
  assert.deepStrictEqual(v({ basic: false }), { show: true, off: true, on: false, menu: false, label: OFF }, 'not known yet reads as off (the default)');
  assert.deepStrictEqual(v({ basic: false, subsSetting: false, subsSound: true }), { show: true, off: true, on: false, menu: true, label: OFF });
  assert.deepStrictEqual(v({ basic: true, subsSetting: true, subsOn: true }), { show: false, off: false, on: false, menu: false, label: ON }, 'hidden on Basic Stage');
  assert.strictEqual(StageBarRules.view({ ...base, basic: false, subsSetting: true, subsOn: true, locked: true }).subs.on, false);
  // The bar paints the name, the tooltip, the dim class and whether a menu is behind it.
  const bar = read('player-lib/stage-bar.js');
  assert.match(bar, /subs\.classList\.toggle\('off', v\.subs\.off\);/);
  assert.match(bar, /subs\.setAttribute\('aria-label', v\.subs\.label\); subs\.title = v\.subs\.label;/);
  assert.match(bar, /if \(v\.subs\.menu\) subs\.setAttribute\('aria-haspopup', 'menu'\); else subs\.removeAttribute\('aria-haspopup'\);/);
  // Dim with a dashed edge, in both looks.
  const css = read('css/stage-remote.css');
  assert.match(css, /\.sb-btn\.sb-subs\.off \{ border-style: dashed;/);
  assert.match(css, /body\.layout-modern \.sb-btn\.sb-subs\.off \{/);
});

test('Stage bar menu while on: which files, this file\'s tracks (escaped) with None, and its sound when it has more than one', () => {
  const tracks = {
    key: 'a', showing: true, subsOn: true, pick: null,
    subs: [
      { ref: 'v:en', label: 'English', sub: 'translated by Vault', on: true },
      { ref: 'v:ja', label: 'Japanese', sub: 'original, by Vault', on: false },
      { ref: 'f:2', label: '<img src=x onerror=alert(1)>', sub: 'in the file', on: false },
      { ref: 'bad"ref', label: 'dropped', sub: '', on: false },
    ],
    audio: [{ id: 1, label: 'Japanese', on: true }, { id: 2, label: 'Eng"lish\'', on: false }],
  };
  const html = StageSubs.menuHtml({ on: true, for: 'other', tracks });
  assert.deepStrictEqual([...html.matchAll(/<div class="sm-h">([^<]+)<\/div>/g)].map(m => m[1]), ['Subtitles on Stage', 'This file', 'Sound in this file']);
  const rows = [...html.matchAll(/role="menuitemradio" aria-checked="(true|false)" aria-label="[^"]*" data-subs-(for|ref|audio)="([^"]+)"><span class="sm-check" aria-hidden="true">(✓?)<\/span><span class="sm-l">([^<]*)<\/span>(?:<span class="sm-s">([^<]*)<\/span>)?/g)]
    .map(m => [m[2], m[3], m[1], m[4], m[5], m[6] || '']);
  assert.deepStrictEqual(rows, [
    ['for', 'all', 'false', '', 'Every file', ''], ['for', 'other', 'true', '✓', 'Other languages only', ''],
    ['ref', 'v:en', 'true', '✓', 'English', 'translated by Vault'], ['ref', 'v:ja', 'false', '', 'Japanese', 'original, by Vault'],
    ['ref', 'f:2', 'false', '', '&lt;img src=x onerror=alert(1)&gt;', 'in the file'],
    ['ref', 'none', 'false', '', 'None', 'hide them for this file'],
    ['audio', '1', 'true', '✓', 'Japanese', ''], ['audio', '2', 'false', '', 'Eng&quot;lish&#39;', ''],
  ]);
  assert.ok(!/data-subs-show|>Off<|>Auto</.test(html), 'no Off row, no Show rows');
  assert.ok(!html.includes('<img'), 'nothing from the file becomes markup');
  assert.ok(!html.includes('dropped'), 'a malformed reference is left out');
  assert.match(html, /aria-label="None, hide them for this file" data-subs-ref="none"/);
  // No tracks: one quiet row and no None; one sound track: no sound part.
  const none = StageSubs.menuHtml({ on: true, tracks: null });
  assert.match(none, /<div class="sm-h">This file<\/div><button type="button" role="menuitem" aria-disabled="true" aria-label="No subtitles for this file" data-subs-none><span class="sm-check" aria-hidden="true"><\/span><span class="sm-l">No subtitles for this file<\/span><\/button>$/);
  assert.ok(!none.includes('data-subs-ref'));
  assert.ok(!StageSubs.menuHtml({ on: true, tracks: { subs: [], audio: [{ id: 1, label: 'x', on: true }] } }).includes('Sound in this file'));
  assert.match(StageSubs.menuHtml({ on: true, for: 'bogus' }), /aria-checked="true" aria-label="Every file" data-subs-for="all"/);
  // The remote sends picks through the checked commands, each with the key of the file the menu was drawn for.
  const sc = read('player-lib/stage-control.js');
  assert.match(sc, /cmd\(\{ type: 'subs', ref: b\.dataset\.subsRef, key \}\)/);
  assert.match(sc, /cmd\(\{ type: 'audio', id: Number\(b\.dataset\.subsAudio\), key \}\)/);
  assert.match(sc, /subsMenuKey = tr \? tr\.key : null;/);
  assert.match(sc, /api\('\/api\/stage\/settings', \{ subsFor: v \}\)/);
});

test('Stage bar menu: the row in effect, for each case of the report (off, None, a pick, the rules\' choice)', () => {
  const subs = [
    { ref: 'v:en', label: 'English', sub: 'translated by Vault', on: false },
    { ref: 'f:3', label: 'English', sub: 'in the file', on: true },
    { ref: 'v:ja', label: 'Japanese', sub: 'too long for Stage', on: false, disabled: true },
  ];
  const checked = (tr) => [...StageSubs.menuHtml({ on: true, tracks: { key: 'a', audio: [], subs, ...tr } }).matchAll(/aria-checked="true"[^>]*data-subs-ref="([^"]+)"/g)].map(m => m[1]);
  assert.deepStrictEqual(checked({ subsOn: false, pick: 'v:en' }), [], 'off: nothing');
  assert.deepStrictEqual(checked({ subsOn: true, pick: 'none' }), ['none'], 'None');
  assert.deepStrictEqual(checked({ subsOn: true, pick: 'v:en' }), ['v:en'], 'a pick: that row, even while another shows');
  assert.deepStrictEqual(checked({ subsOn: true, pick: null }), ['f:3'], 'no pick: what the rules chose');
  assert.deepStrictEqual(checked({ subsOn: true, pick: null, subs: subs.map(t => ({ ...t, on: false })) }), [], 'no pick and nothing showing: nothing marked');
  assert.deepStrictEqual(checked({ subsOn: true, pick: 'f:9' }), [], 'a pick the menu does not list: nothing marked');
  assert.strictEqual(StageSubs.markedRef(null), null);
  assert.strictEqual(StageSubs.markedRef({ subsOn: true, pick: StageSubs.NONE, subs }), 'none');
});

test('Stage bar menu while off: the sound tracks only, and a quiet line saying where to turn subtitles on', () => {
  const tracks = { key: 'a', subsOn: false, pick: 'v:en', showing: false, subs: [{ ref: 'v:en', label: '<i>English</i>', sub: 'translated by Vault', on: false }], audio: [{ id: 1, label: 'Japanese', on: true }, { id: 2, label: '<b>English</b>', on: false }] };
  const html = StageSubs.menuHtml({ on: false, for: 'other', tracks });
  assert.strictEqual(html, '<div class="sm-h">Sound in this file</div>'
    + '<button type="button" role="menuitemradio" aria-checked="true" aria-label="Japanese" data-subs-audio="1"><span class="sm-check" aria-hidden="true">✓</span><span class="sm-l">Japanese</span></button>'
    + '<button type="button" role="menuitemradio" aria-checked="false" aria-label="&lt;b&gt;English&lt;/b&gt;" data-subs-audio="2"><span class="sm-check" aria-hidden="true"></span><span class="sm-l">&lt;b&gt;English&lt;/b&gt;</span></button>'
    + '<div class="sm-sep"></div><div class="sm-note" data-subs-off-note>Subtitles on Stage are off. Turn them on in Settings › Stage › On screen.</div>');
  assert.strictEqual(StageSubs.OFF_WORDS, 'Subtitles on Stage are off. Turn them on in Settings › Stage › On screen.');
});

/* ── Review fixes: fonts, cue text, track reads, failed adds, size caps, late picks, carried picks, privacy ── */

const { createHub } = require('../lib/stage/hub');
const { FIXED: MPV_FIXED, buildArgs } = require('../lib/stage/mpv-args');
const lastSid = (r) => r.mpv.log.filter(c => c[0] === 'set' && c[1] === 'sid').at(-1);

test('mpv: a file\'s own fonts are never loaded (--embeddedfonts=no is a fixed argument)', () => {
  assert.ok(MPV_FIXED.includes('--embeddedfonts=no'));
  const args = buildArgs({ ipcPath: 'x', title: 'Vault Stage', bounds: { w: 960, h: 540, x: 0, y: 0 } });
  assert.strictEqual(args.filter(a => a.startsWith('--embeddedfonts')).join(), '--embeddedfonts=no');
});

// The security review's hostile cues (stage-subs-sec/inject.js), as Vault's own subtitles.
const HOSTILE_CUES = [
  '${pid} ${path} ${filename} $>${pid}',
  '{\\an8\\fs120\\c&H0000FF&}STRIPPED',
  '{\\fs120 UNCLOSED',
  '\\{\\fs120\\}ESC',
  'a\\Nb\\hc\\n',
  'L1 Dialogue: 0,0:00:00.00,0:00:30.00,Vault,,0,0,0,,INJ2028',
  'L1\rDialogue: 0,0:00:00.00,0:00:30.00,Vault,,0,0,0,,INJCR',
  'L1\u0000Dialogue: 0,0:00:00.00,0:00:30.00,Vault,,0,0,0,,INJNUL',
  'L1\u0085Dialogue: 0,0:00:00.00,0:00:30.00,Vault,,0,0,0,,INJNEL',
  '&lt;b&gt;{\\fs120&#123;x&#125; &lbrace; &amp;lt;',
  '}{\\pos(0,0)}{ BRACES',
  '[Fonts]\nfontname: x.ttf\n[Graphics]',
];

test('ASS: each of the review\'s hostile cues stays in one Dialogue line with no override tag of its own', () => {
  const t = (x) => `00:00:${String(Math.floor(x)).padStart(2, '0')}.${String(Math.round((x % 1) * 1000)).padStart(3, '0')}`;
  let vtt = 'WEBVTT\n\n';
  HOSTILE_CUES.forEach((p, i) => { vtt += `${i + 1}\n${t(i * 1.5)} --> ${t(i * 1.5 + 1.2)}\n${p}\n\n`; });
  const ass = Subs.assTrack(parseVTT(vtt), { speakers: false });
  const ev = events(ass);
  assert.strictEqual(ev.length, HOSTILE_CUES.length, 'one Dialogue line per cue');
  assert.deepStrictEqual(ass.split('\n').filter(l => l.startsWith('[')), ['[Script Info]', '[V4+ Styles]', '[Events]'], 'no section of its own');
  ev.forEach((line, i) => {
    const text = textOf(line);
    assert.ok(line.startsWith(`Dialogue: 0,${Subs.assTime(i * 1.5)},`), `cue ${i} where it belongs`);
    assert.ok(!/(^|[^\\])\{/.test(text), `cue ${i}: no override block opens: ${text}`);
    assert.ok(!/\\(?![{}N⁠])/.test(text), `cue ${i}: every backslash is inert: ${text}`);
  });
});

test('ASS: cue text is cut to 2,000 characters (never between a surrogate pair) and its patterns run in linear time', () => {
  const ms = (fn) => { const t0 = process.hrtime.bigint(); fn(); return Number(process.hrtime.bigint() - t0) / 1e6; };
  for (const s of ['{'.repeat(200000), '<font'.repeat(200000), '{\\'.repeat(200000), '&lt;font'.repeat(100000), '<i'.repeat(200000)]) {
    assert.ok(ms(() => Subs.cueText(s)) < 500, `cueText: ${s.slice(0, 8)}...`);
    // The patterns themselves, on the whole text (no cut to help them).
    assert.ok(ms(() => Subs.stripMarkup(s)) < 500, `stripMarkup: ${s.slice(0, 8)}...`);
  }
  assert.strictEqual(Subs.cueText('x'.repeat(5000)).length, Subs.CUE_TEXT_MAX);
  assert.strictEqual(Subs.CUE_TEXT_MAX, 2000);
  const pair = Subs.cueText(`${'a'.repeat(1999)}\u{1F600}b`);
  assert.strictEqual(pair, 'a'.repeat(1999), 'the pair is left out whole, not split');
  assert.strictEqual(Subs.cutText(`ab\u{1F600}`, 4), `ab\u{1F600}`);
  // The player's markup is still taken out the same way.
  assert.strictEqual(Subs.cueText('<font color="red">x</font> {\\b1}y{\\b0} &lt;i&gt;z&lt;/i&gt;'), 'x y z');
});

test('ASS: a track over 10,000 cues or 1 MB is too long for Stage (null); at most six cues show at once', () => {
  const many = Array.from({ length: 10001 }, (_, i) => ({ start: i, end: i + 0.5, text: 'x' }));
  assert.strictEqual(Subs.assTrack(many, {}), null, 'over 10,000 cues');
  assert.strictEqual(typeof Subs.assTrack(many.slice(0, 10000), {}), 'string', '10,000 is fine');
  const big = Array.from({ length: 1000 }, (_, i) => ({ start: i, end: i + 0.5, text: 'y'.repeat(1500) }));
  assert.strictEqual(Subs.assTrack(big, {}), null, 'over 1 MB');
  assert.ok(Buffer.byteLength(Subs.assTrack(big.slice(0, 600), {})) < Subs.MAX_ASS_BYTES);
  const dense = Array.from({ length: 50 }, (_, i) => ({ start: 0, end: 19, text: `Line ${i}` }));
  assert.deepStrictEqual(events(Subs.assTrack(dense, {})).map(textOf), ['Line 5\\NLine 4\\NLine 3\\NLine 2\\NLine 1\\NLine 0'], 'the box: one event');
  assert.deepStrictEqual(events(Subs.assTrack(dense, { look: 'outline' })).map(textOf), ['Line 0', 'Line 1', 'Line 2', 'Line 3', 'Line 4', 'Line 5']);
  const after = events(Subs.assTrack([...dense, { start: 19, end: 20, text: 'after' }, { start: 3, end: 4, text: 'crowded' }], {})).map(textOf);
  assert.ok(after.includes('after') && !after.includes('crowded'), 'more show once those end');
});

test('engine: the track list is read a field at a time, sent together: never whole, never a track\'s text, at most 64 tracks, titles cut', async () => {
  const huge = 'T'.repeat(300000);
  const list = [{ id: 1, type: 'video', title: huge }];
  for (let i = 1; i <= 100; i++) list.push({ id: i, type: 'sub', lang: 'eng', title: i === 1 ? huge : `S${i}` });
  const r = rig({ settings: { subsOn: true }, mpvOpts: { trackList: list } });
  r.engine.command({ type: 'load', item: it('a', 1), upcoming: [], repeat: 'off', paused: false });
  await r.settle();
  await r.start(1);
  await r.settle();
  assert.ok(r.mpv.log.some(c => c[0] === 'sub-add'), 'Vault\'s track went in (its text is now in mpv\'s list)');
  const reads = r.mpv.log.filter(c => c[0] === 'get_property' && /^track-list/.test(c[1])).map(c => c[1]);
  assert.ok(reads.includes('track-list/count'));
  assert.ok(!reads.includes('track-list'), 'never the whole list');
  assert.ok(!reads.some(n => /external-filename/.test(n)), 'never a track\'s text');
  assert.strictEqual(Math.max(...reads.filter(n => n !== 'track-list/count').map(n => Number(n.split('/')[1]))), 63, 'the first 64 tracks');
  assert.deepStrictEqual(reads.filter(n => n.startsWith('track-list/0/')), ['track-list/0/type'], 'a video track: its type only');
  assert.deepStrictEqual(reads.filter(n => n.startsWith('track-list/5/')), ['track-list/5/type', 'track-list/5/id', 'track-list/5/lang', 'track-list/5/title', 'track-list/5/default', 'track-list/5/external']);
  assert.ok(r.mpv.maxInflight >= 64, `the reads go out together (${r.mpv.maxInflight} at once)`);
  const rows = r.tracks().at(-1).subs.filter(x => x.sub === 'in the file');
  assert.strictEqual(rows.length, 63);
  assert.ok(rows[0].label.length <= 60 && rows[0].label.startsWith('TTT'), 'a megabyte title is a short label');
  // A file with no tracks mpv can list: no reads past the count, nothing breaks.
  const none = rig({ mpvOpts: { refuse: ['get_property:track-list/count'] } });
  none.engine.command({ type: 'load', item: it('a', 1), upcoming: [], repeat: 'off', paused: false });
  await none.settle();
  await none.start(1);
  assert.deepStrictEqual(none.mpv.log.filter(c => c[0] === 'get_property' && /^track-list/.test(c[1])).map(c => c[1]), ['track-list/count']);
  assert.deepStrictEqual(none.tracks().at(-1).subs.map(x => x.ref), ['v:ja', 'v:en']);
});

test('engine: answers about a file\'s tracks that come after the next file started are dropped', async () => {
  const r = rig({ settings: { subsOn: true } });
  r.engine.command({ type: 'load', item: it('a', 1), upcoming: [it('b', 2)], repeat: 'off', paused: false });
  await r.settle();
  let open;
  r.mpv.gate = new Promise((res) => { open = res; });
  await r.ev({ event: 'start-file', playlist_entry_id: 1 });
  await r.ev({ event: 'file-loaded' });
  r.mpv.gate = null;
  await r.start(2);
  open();
  await r.settle();
  assert.deepStrictEqual(r.tracks().map(x => x.key), ['b'], 'nothing reported for a');
  assert.deepStrictEqual(r.texts, [[2, 'en']], 'only b\'s subtitles read');
});

test('engine: an add mpv carries out but answers with an error (or too late): read back; Off still sends sid=no; never a second Vault track', async () => {
  const r = rig({ settings: { subsOn: true }, mpvOpts: { late: ['sub-add'] } });
  r.engine.command({ type: 'load', item: it('a', 1), upcoming: [], repeat: 'off', paused: false });
  await r.settle();
  await r.start(1);
  assert.strictEqual(r.subsState().showing, 'v:en', 'mpv shows it: read back, not taken to be nothing');
  await r.set({ subsOn: false });
  assert.deepStrictEqual(lastSid(r), ['set', 'sid', 'no']);
  assert.strictEqual(r.mpv.props.sid, 'no');
  // No answer at all, and sid cannot be read back either.
  const q = rig({ settings: { subsOn: true }, mpvOpts: { late: ['sub-add'], refuse: ['get_property:sid'] } });
  q.engine.command({ type: 'load', item: it('a', 1), upcoming: [], repeat: 'off', paused: false });
  await q.settle();
  await q.start(1);
  assert.strictEqual(q.subsState().showing, null);
  assert.strictEqual(q.subsState().stray, true);
  await q.set({ subsOn: false });
  assert.deepStrictEqual(lastSid(q), ['set', 'sid', 'no'], 'Off: sid=no all the same');
  assert.strictEqual(q.mpv.props.sid, 'no');
  // On again: the track that went in is taken out before another is added.
  await q.set({ subsOn: true });
  assert.strictEqual(q.mpv.log.filter(c => c[0] === 'sub-add').length, 2);
  assert.strictEqual(q.mpv.tracks.filter(t => t.external).length, 1, 'one Vault track in mpv, not two');
  // A pick of a built-in track that mpv makes but answers late: Off sends sid=no too.
  const f = rig({ ...QUIET, mpvOpts: { ...QUIET.mpvOpts, late: ['sid'] } });
  f.engine.command({ type: 'load', item: it('a', 1), upcoming: [], repeat: 'off', paused: false });
  await f.settle();
  await f.start(1);
  f.engine.command({ type: 'subs', ref: 'f:2', key: 'a' }); await f.settle();
  assert.strictEqual(f.subsState().showing, 'f:2', 'read back');
  await f.set({ subsFile: false });
  assert.deepStrictEqual(lastSid(f), ['set', 'sid', 'no']);
});

test('engine: a track of Vault\'s too long for Stage is never sent; the menu lists it as a row that cannot be picked; the choice skips it', async () => {
  const parts = ['WEBVTT\n'];
  for (let i = 0; i < 20000; i++) parts.push(`\n00:00:00.000 --> 00:00:19.000\nLine ${i} with padding text to make it longer than usual.\n`);
  const huge = parts.join('');
  const r = rig({ settings: { subsOn: true }, text: (id, lang) => (lang === 'en' ? huge : VTT) });
  r.engine.command({ type: 'load', item: it('a', 1), upcoming: [], repeat: 'off', paused: false });
  await r.settle();
  await r.start(1);
  assert.deepStrictEqual(r.mpv.log.filter(c => c[0] === 'sub-add').map(c => c[4]), ['ja'], 'English never sent; On takes the original instead');
  assert.strictEqual(r.subsState().showing, 'v:ja');
  assert.deepStrictEqual(r.subsState().tooLong, ['en']);
  const row = r.tracks().at(-1).subs.find(x => x.ref === 'v:en');
  assert.deepStrictEqual(plainJson(row), { ref: 'v:en', label: 'English', sub: 'too long for Stage', on: false, disabled: true });
  // Picking it does nothing.
  const n = r.mpv.log.length;
  r.engine.command({ type: 'subs', ref: 'v:en', key: 'a' }); await r.settle();
  assert.ok(!r.mpv.log.slice(n).some(c => c[0] === 'sub-add' || (c[0] === 'set' && c[1] === 'sid')));
  // The hub keeps the mark; the page draws it like the quiet No subtitles row, escaped, with no ref to send.
  const rep = validateReport({ type: 'tracks', key: 'a', subs: [row, { ref: 'v:ja', label: 'J', sub: '', on: true, disabled: 'yes' }], audio: [] }).rep;
  assert.deepStrictEqual(plainJson(rep.subs), [{ ...row }, { ref: 'v:ja', label: 'J', sub: '', on: true }]);
  const html = StageSubs.menuHtml({ on: true, tracks: { key: 'a', subs: [{ ...row, label: '<b>x</b>' }], audio: [] } });
  assert.ok(html.endsWith('<div class="sm-h">This file</div><button type="button" role="menuitem" aria-disabled="true" aria-label="&lt;b&gt;x&lt;/b&gt;, too long for Stage" data-subs-off><span class="sm-check" aria-hidden="true"></span><span class="sm-l">&lt;b&gt;x&lt;/b&gt;</span><span class="sm-s">too long for Stage</span></button>'), html);
  assert.ok(!html.includes('data-subs-ref'), 'it cannot be picked');
});

test('engine: a pick for a file no longer on Stage is dropped, never applied to the file after it', async () => {
  const r = rig(QUIET);
  r.engine.command({ type: 'load', item: it('a', 1), upcoming: [it('b', 2)], repeat: 'off', paused: false });
  await r.settle();
  await r.start(1);
  await r.start(2);
  const n = r.mpv.log.length;
  r.engine.command({ type: 'subs', ref: 'f:2', key: 'a' }); await r.settle();
  r.engine.command({ type: 'audio', id: 2, key: 'a' }); await r.settle();
  assert.ok(!r.mpv.log.slice(n).some(c => c[0] === 'set' && (c[1] === 'sid' || c[1] === 'aid')), 'a\'s picks do not touch b');
  assert.strictEqual(r.subsState().pick, null);
  r.engine.command({ type: 'subs', ref: 'f:2', key: 'b' }); await r.settle();
  assert.deepStrictEqual(lastSid(r), ['set', 'sid', 2]);
});

test('engine: a first pick while the next file\'s append is on its way: that file still starts with sid=no of its own', async () => {
  const r = rig(QUIET);
  r.engine.command({ type: 'load', item: it('a', 1), upcoming: [], repeat: 'off', paused: false });
  await r.settle();
  await r.start(1);
  let release;
  r.mpv.holdAppend = new Promise((res) => { release = res; });
  r.engine.command({ type: 'upcoming', upcoming: [it('b', 2)] }); await r.settle();
  r.engine.command({ type: 'subs', ref: 'f:2', key: 'a' }); await r.settle();
  assert.deepStrictEqual(lastSid(r), ['set', 'sid', 2]);
  r.mpv.holdAppend = null;
  release();
  await r.settle();
  const b = r.mpv.playlist.filter(e => e.file === PATHS[2]);
  assert.strictEqual(b.length, 1, 'b is lined up once');
  assert.strictEqual(b[0].opts.sid, 'no', 'with its own sid=no');
  assert.strictEqual(r.engine._state().next.entry, b[0].id);
  // mpv moves on by itself: b was given sid=no and nothing was written since, so nothing to set back.
  const n = r.mpv.log.length;
  await r.start(2);
  assert.ok(!r.mpv.log.slice(n).some(c => c[0] === 'set' && c[1] === 'sid'));
  assert.strictEqual(r.subsState().sidOff, true);
});

test('engine: a file that loads after a later pick gets sid and aid set back as it loads (no selection from the file before)', async () => {
  const r = rig(QUIET);
  r.engine.command({ type: 'load', item: it('a', 1), upcoming: [it('b', 2)], repeat: 'off', paused: false });
  await r.settle();
  await r.start(1);
  r.engine.command({ type: 'subs', ref: 'f:2', key: 'a' }); await r.settle();
  r.engine.command({ type: 'audio', id: 2, key: 'a' }); await r.settle();
  // Written after b's options were made: they may land on b if mpv has moved on.
  r.engine.command({ type: 'subs', ref: 'f:1', key: 'a' }); await r.settle();
  r.engine.command({ type: 'audio', id: 1, key: 'a' }); await r.settle();
  const n = r.mpv.log.length;
  await r.start(2);
  const after = r.mpv.log.slice(n).filter(c => c[0] === 'set' && (c[1] === 'sid' || c[1] === 'aid'));
  assert.deepStrictEqual(after, [['set', 'sid', 'no'], ['set', 'aid', 'auto']]);
  assert.strictEqual(r.subsState().showing, null);
});

test('engine: privacy mode: titles of tracks built into the file are left out of the menu; rows go by language', async () => {
  const list = [
    { id: 1, type: 'video' },
    { id: 1, type: 'audio', lang: 'jpn', title: 'Release.Name.2024.JPN', selected: true }, { id: 2, type: 'audio', title: 'Commentary on secret.mkv' },
    { id: 1, type: 'sub', lang: 'eng', title: 'Secret.File.Name.eng' }, { id: 2, type: 'sub', title: 'Another secret title' },
  ];
  const r = rig({ mpvOpts: { trackList: list } });
  r.engine.command({ type: 'load', item: it('a', 1), upcoming: [], repeat: 'off', paused: false });
  await r.settle();
  await r.start(1);
  assert.ok(JSON.stringify(r.tracks().at(-1)).includes('Secret.File.Name.eng'), 'names shown: titles too');
  r.engine.command({ type: 'privacy', hideNames: true }); await r.settle();
  const hidden = r.tracks().at(-1);
  assert.deepStrictEqual(hidden.subs.filter(x => x.sub === 'in the file').map(x => x.label), ['English', 'Track 2']);
  assert.deepStrictEqual(hidden.audio.map(x => x.label), ['Japanese', 'Sound 2']);
  assert.ok(!/secret|release/i.test(JSON.stringify(hidden)), JSON.stringify(hidden));
  r.engine.command({ type: 'privacy', hideNames: false }); await r.settle();
  assert.ok(JSON.stringify(r.tracks().at(-1)).includes('Secret.File.Name.eng'), 'names back: titles back');
  // A Stage that opens with names hidden never reports a title.
  const s = rig({ mpvOpts: { trackList: list } });
  s.engine.started({ volume: 1, hideNames: true });
  s.engine.command({ type: 'load', item: it('a', 1), upcoming: [], repeat: 'off', paused: false });
  await s.settle();
  await s.start(1);
  assert.ok(s.tracks().length >= 1 && s.tracks().every(x => !/secret|release/i.test(JSON.stringify(x))));
});

test('hub: privacy mode drops the track titles it keeps; the engine reports the tracks again without them', async () => {
  let hub = null;
  const list = [{ id: 1, type: 'video' }, { id: 1, type: 'sub', lang: 'eng', title: 'Secret.File.Name.eng' }];
  const r = rig({ mpvOpts: { trackList: list }, onReport: (rep) => { if (hub) hub.report(rep); } });
  hub = createHub({ stage: { alive: () => true, command: (c) => r.engine.command(c) }, settings: { get: () => ({}) }, heartbeatMs: 0 });
  hub.opened('mpv');
  hub.command({ type: 'load', item: it('a', 1), upcoming: [], repeat: 'off', paused: false });
  await r.settle();
  await r.start(1);
  assert.match(JSON.stringify(hub.state().tracks), /Secret\.File\.Name/);
  hub.command({ type: 'privacy', hideNames: true });
  await r.settle();
  const kept = hub.state().tracks;
  assert.ok(kept && kept.key === 'a', 'reported again');
  assert.ok(!/Secret/.test(JSON.stringify(kept)), JSON.stringify(kept));
  // Without an engine to report again: nothing kept at all.
  const lone = createHub({ stage: { alive: () => true, command() {} }, settings: { get: () => ({}) }, heartbeatMs: 0 });
  lone.opened('mpv');
  lone.command({ type: 'load', item: { key: 'k1', id: 1, media_type: 'video', filename: 'a.mkv' }, upcoming: [] });
  lone.report({ type: 'tracks', key: 'k1', subs: [{ ref: 'f:1', label: 'Secret title', sub: 'in the file', on: false }], audio: [] });
  assert.strictEqual(lone.state().tracks.subs[0].label, 'Secret title');
  lone.command({ type: 'privacy', hideNames: true });
  assert.strictEqual(lone.state().tracks, null);
  hub.close();
  lone.close();
});

test('privacy mode: a row is named only by a language Vault knows; a language mark it does not know is never shown, not in the engine\'s reports nor in the hub', async () => {
  const list = [
    { id: 1, type: 'video' },
    { id: 1, type: 'audio', lang: 'MyHomeVideo', selected: true }, { id: 2, type: 'audio', lang: 'Bob.Smith' }, { id: 3, type: 'audio', lang: 'fre' },
    { id: 1, type: 'sub', lang: 'MyHomeVideo' }, { id: 2, type: 'sub', lang: 'Bob.Smith', title: 'Bob' }, { id: 3, type: 'sub', lang: 'eng' },
  ];
  const leak = /myhomevideo|bob/i;
  // The rows alone.
  const file = Subs.tracksOf(list);
  const shown = Subs.menuRows({ file, hideTitles: false });
  assert.match(JSON.stringify(shown), /MyHomeVideo/, 'names shown: the mark is shown as it is');
  const hidden = Subs.menuRows({ file, hideTitles: true });
  assert.deepStrictEqual(hidden.subs.map(x => x.label), ['Track 1', 'Track 2', 'English']);
  assert.deepStrictEqual(hidden.audio.map(x => x.label), ['Sound 1', 'Sound 2', 'French']);
  // A track of Vault's with a mark Vault has no name for.
  const vault = Subs.menuRows({ vault: { tracks: [{ lang: 'qqq', kind: 'translated' }] }, hideTitles: true });
  assert.deepStrictEqual(vault.subs.map(x => x.label), ['Unknown language']);
  // Through the engine and the hub, with names hidden from the start and turned on later.
  let hub = null;
  const r = rig({ mpvOpts: { trackList: list }, onReport: (rep) => { if (hub) hub.report(rep); } });
  hub = createHub({ stage: { alive: () => true, command: (c) => r.engine.command(c) }, settings: { get: () => ({}) }, heartbeatMs: 0 });
  hub.opened('mpv');
  hub.command({ type: 'privacy', hideNames: true });
  hub.command({ type: 'load', item: it('a', 1), upcoming: [], repeat: 'off', paused: false });
  await r.settle();
  await r.start(1);
  assert.ok(r.tracks().length >= 1);
  for (const rep of r.tracks()) assert.ok(!leak.test(JSON.stringify(rep)), JSON.stringify(rep));
  assert.ok(hub.state().tracks && hub.state().tracks.key === 'a');
  assert.ok(!leak.test(JSON.stringify(hub.state())), JSON.stringify(hub.state().tracks));
  hub.command({ type: 'privacy', hideNames: false });
  await r.settle();
  assert.match(JSON.stringify(hub.state().tracks), /MyHomeVideo/, 'names back');
  hub.command({ type: 'privacy', hideNames: true });
  await r.settle();
  assert.ok(!leak.test(JSON.stringify(hub.state())), JSON.stringify(hub.state().tracks));
  hub.close();
});

test('engine: the look for a built-in track stops between its sets once Vault locks or the file is gone; it is given whole next time', async () => {
  const NO_VAULT = { sourceLang: null, tracks: [] };
  const STYLE = Subs.fileStyle(StageSubs.settingsOf({}), { box: true }).map(([n]) => n);
  const holdOn = (r, name) => {
    const orig = r.mpv.set.bind(r.mpv);
    let release = null;
    let held = false;
    r.mpv.set = async (n, v) => {
      if (n === name && !held) { held = true; r.mpv.log.push(['set', n, v]); await new Promise((res) => { release = res; }); return null; }
      return orig(n, v);
    };
    return () => release && release();
  };
  const setsAfter = (r, i) => r.mpv.log.slice(i).filter(c => c[0] === 'set' && (/^sub-/.test(c[1]) || c[1] === 'sid')).map(c => c[1]);

  // Locked while a set is on its way.
  const r = rig({ ...QUIET, info: NO_VAULT });
  r.engine.command({ type: 'load', item: it('a', 1), upcoming: [], repeat: 'off', paused: false });
  await r.settle();
  await r.start(1);
  const release = holdOn(r, STYLE[1]);
  r.engine.command({ type: 'subs', ref: 'f:1', key: 'a' });
  await r.settle();
  const mark = r.mpv.log.length;
  r.engine.lock();
  await r.settle();
  release();
  await r.settle();
  assert.deepStrictEqual(setsAfter(r, mark), [], 'nothing more after the lock');

  // The file gone while a set is on its way: the next file's track gets the whole look.
  const s = rig({ ...QUIET, info: NO_VAULT });
  s.engine.command({ type: 'load', item: it('a', 1), upcoming: [], repeat: 'off', paused: false });
  await s.settle();
  await s.start(1);
  const free = holdOn(s, STYLE[1]);
  s.engine.command({ type: 'subs', ref: 'f:1', key: 'a' });
  await s.settle();
  s.engine.command({ type: 'load', item: it('b', 2), upcoming: [], repeat: 'off', paused: false });
  await s.settle();
  const at = s.mpv.log.length;
  free();
  await s.settle();
  assert.deepStrictEqual(setsAfter(s, at).filter(n => n !== 'sid'), [], 'no more of the look for a file that is gone');
  await s.start(2);
  const before = s.mpv.log.length;
  s.engine.command({ type: 'subs', ref: 'f:1', key: 'b' });
  await s.settle();
  const after = setsAfter(s, before);
  assert.deepStrictEqual(after.filter(n => n !== 'sid' && n !== 'sub-visibility' && n !== 'sub-pos'), STYLE, 'the whole look again');
  assert.ok(after.includes('sid'));
});

test('names for a screen reader: a menu row is its label and sub-text; the last source pill is its label, with why it is held as its description', () => {
  const unesc = (x) => x.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, '\'').replace(/&amp;/g, '&');
  const tracks = {
    key: 'a', showing: false, subsOn: true, pick: 'none',
    subs: [
      { ref: 'v:en', label: 'English', sub: 'translated by Vault', on: false },
      { ref: 'v:ja', label: 'Japanese', sub: 'too long for Stage', on: false, disabled: true },
      { ref: 'f:2', label: 'Eng"lish <b>', sub: 'in the file', on: false },
    ],
    audio: [{ id: 1, label: 'Japanese', on: true }, { id: 2, label: 'English', on: false }],
  };
  for (const html of [StageSubs.menuHtml({ on: true, for: 'other', tracks }), StageSubs.menuHtml({ on: true, tracks: null }), StageSubs.menuHtml({ on: false, tracks })]) {
    const buttons = [...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)];
    assert.ok(buttons.length >= 2);
    for (const [, attrs, body] of buttons) {
      const label = /<span class="sm-l">([^<]*)<\/span>/.exec(body)[1];
      const sub = (/<span class="sm-s">([^<]*)<\/span>/.exec(body) || [])[1];
      const name = /aria-label="([^"]*)"/.exec(attrs);
      assert.ok(name, `a name for ${label}`);
      assert.strictEqual(unesc(name[1]), unesc(sub ? `${label}, ${sub}` : label));
    }
  }
  // The Settings pills: the last source on is held; its name is still its label.
  const t = loadSettingsUi();
  const pill = (html, k) => new RegExp(`<button [^>]*data-stage-subs-toggle="${k}"[^>]*>([^<]*)</button>`).exec(html);
  const both = t.rows({ subsOn: true });
  for (const k of ['subsVault', 'subsFile']) {
    assert.ok(!/aria-disabled|aria-describedby|title=/.test(pill(both, k)[0]), `${k}: free while both are on`);
    assert.match(both, new RegExp(`<span class="stage-pic-why" id="${k}Why" hidden>Subtitles come from at least one of these</span>`));
  }
  const held = pill(t.rows({ subsOn: true, subsVault: false }), 'subsFile');
  assert.strictEqual(held[1], 'The file\'s own', 'the name is the label');
  assert.match(held[0], /aria-disabled="true" aria-describedby="subsFileWhy" title="Subtitles come from at least one of these"/);
  // And when the pills are painted again after a click.
  const el = (k) => {
    const a = {};
    return { dataset: { stageSubsToggle: k }, a, setAttribute: (n, v) => { a[n] = v; }, removeAttribute: (n) => { delete a[n]; if (n === 'title') delete a.title; }, set title(v) { a.title = v; }, get title() { return a.title; } };
  };
  const pills = { subsVault: el('subsVault'), subsFile: el('subsFile') };
  const root = { querySelectorAll: (sel) => (sel === '[data-stage-subs-toggle]' ? Object.values(pills) : []) };
  t.paint(root, { subsOn: true, subsFile: false });
  assert.deepStrictEqual(plainJson(pills.subsVault.a), { 'aria-pressed': 'true', 'aria-disabled': 'true', 'aria-describedby': 'subsVaultWhy', title: 'Subtitles come from at least one of these' });
  assert.deepStrictEqual(plainJson(pills.subsFile.a), { 'aria-pressed': 'false' });
  t.paint(root, { subsOn: true });
  assert.deepStrictEqual(plainJson(pills.subsVault.a), { 'aria-pressed': 'true' });
  // The Subtitles pill and the block it opens are named for a screen reader too.
  const on = t.rows({ subsOn: true });
  assert.match(on, /aria-controls="stageSubsOpts" aria-pressed="true">Subtitles<\/button>/);
  assert.match(on, /id="stageSubsOpts" role="group" aria-labelledby="stageSubsH"[^>]*><span class="stage-subs-h" id="stageSubsH">Subtitles<\/span>/);
});

/**
 * stage-control.js in a VM with mpv Stage open on file k1; every view the bar
 * is painted with is kept, and so are the requests it sends (posts), the
 * toasts it shows and the elements it adds to the page (els, by id).
 */
function controlPage({ settings = { tips: false }, basic = false, failSettings = false, openAtBoot = false, routes = null, extra = {}, fastPoll = false } = {}) {
  const views = [];
  const posts = [];
  const gets = [];
  const toasts = [];
  const streams = [];
  class FakeEventSource {
    constructor() { this.on = {}; this.readyState = 1; streams.push(this); }
    addEventListener(name, fn) { this.on[name] = fn; }
    close() { this.readyState = 2; }
    emit(name, data) { if (this.on[name]) this.on[name]({ data: JSON.stringify(data) }); }
  }
  FakeEventSource.CLOSED = 2;
  const cls = () => { const s = new Set(); return { contains: (c) => s.has(c), add: (c) => s.add(c), remove: (c) => s.delete(c), toggle() {} }; };
  const els = { miniPlayer: { classList: cls(), getBoundingClientRect: () => ({ left: 0, top: 400, right: 300, bottom: 600, width: 300, height: 200 }) }, miniPlayerMedia: { innerHTML: '' } };
  // An element the page makes (a menu): its click listener is kept, so a test can click a row.
  const makeEl = () => {
    const attrs = {};
    const el = {
      listeners: {}, hidden: true, style: {}, innerHTML: '', offsetWidth: 300, offsetHeight: 200,
      addEventListener(n, fn) { el.listeners[n] = fn; }, setAttribute(n, v) { attrs[n] = String(v); }, getAttribute: (n) => (n in attrs ? attrs[n] : null),
      querySelector: () => null, contains: () => false, focus() {}, attrs,
    };
    return el;
  };
  const StageBar = new Proxy({ paint: (v) => views.push(v) }, { get: (o, k) => (k in o ? o[k] : () => {}) });
  const lib = { length: () => 1, idAt: () => 101, indexOf: () => 0, row: (id) => ({ id, filename: `${id}.mp4`, media_type: 'video' }), rowAt: () => ({ id: 101, filename: '101.mp4', media_type: 'video' }), rowsForRange: async () => [], fetchRows: async () => [], ids: Uint32Array.from([101]) };
  const ctx = {
    document: {
      body: { classList: cls(), appendChild: (el) => { if (el.id) els[el.id] = el; } }, addEventListener() {}, removeEventListener() {},
      documentElement: { clientWidth: 1200, clientHeight: 800 }, activeElement: null,
      getElementById: (id) => els[id] || null, querySelector: () => null, querySelectorAll: () => [],
      createElement: makeEl,
    },
    // The page's timers never keep the test process alive.
    window: { addEventListener() {} }, console: { ...console, warn() {} }, setTimeout: (fn, ms) => { const h = setTimeout(fn, fastPoll && ms === 1500 ? 15 : ms); h.unref(); return h; }, clearTimeout, setInterval: () => 0, clearInterval() {},
    Promise, JSON, Math, Date, Error, TypeError, Event, EventTarget, Map, Set, Uint32Array, Uint8Array, Array,
    MutationObserver: class { observe() {} }, EventSource: FakeEventSource,
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    showToast: (text) => toasts.push(text), currentMediaState: { type: 'video', currentIndex: 0 }, Library: lib,
    UpNext: { items: () => [], count: () => 0, ids: () => [], take: async () => {}, add() {}, playerChanged() {}, closePopover() {} },
    listAnchorIndex: () => 0, repeatMode: () => 'off', noteFileOpened() {}, queueNav: (fn) => fn(), miniPlayerOpen() {},
    StageBar, StageBarRules, requestAnimationFrame: () => 0,
    ...extra,
    fetch: async (url, o = {}) => {
      if (o.body) posts.push({ url, body: JSON.parse(o.body) });
      else gets.push(url);
      // A test's own answers (the subtitles routes): { status, body }, or undefined for the usual.
      const own = routes ? await routes(url, o) : undefined;
      if (own) return { ok: own.status >= 200 && own.status < 300, status: own.status, json: async () => own.body };
      // A Stage settings save that fails: the network (throw) or the server (500).
      if (url === '/api/stage/settings' && o.body && failSettings === 'throw') throw new TypeError('Failed to fetch');
      if (url === '/api/stage/settings' && o.body && failSettings) return { ok: false, status: 500, json: async () => ({ error: 'disk full' }) };
      // The server keeps what is saved: the next look at the state has it.
      if (url === '/api/stage/settings' && o.body) settings = { ...settings, ...JSON.parse(o.body) };
      const answer = url === '/api/stage/state' ? { open: openAtBoot, mpv: basic ? { found: false, choice: 'basic' } : { found: true, choice: 'mpv' }, settings }
        : url === '/api/stage/open' ? { ok: true, mode: 'mpv' }
          : url === '/api/stage/settings' ? JSON.parse(o.body) : { ok: true };
      return { ok: true, status: 200, json: async () => answer };
    },
  };
  vm.createContext(ctx);
  vm.runInContext(`${read('player-lib/stage-rules.js')}\n${read('player-lib/stage-subs.js')}\n${read('player-lib/stage-control.js')}\nglobalThis.__sc = StageControl;`, ctx);
  const stream = () => streams[streams.length - 1];
  return {
    SC: ctx.__sc, views, stream, posts, gets, toasts, els, ctx,
    server: () => settings,
    async open() {
      await new Promise(r => setTimeout(r, 10));
      await ctx.__sc.openStage();
      stream().emit('sync', { open: true, volume: 1, current: { key: 'k1', id: 101, filename: '101.mp4', media_type: 'video' }, status: { key: 'k1', t: 3, d: 30, paused: false, state: 'playing' } });
      await new Promise(r => setTimeout(r, 150));
    },
  };
}

test('the end of the play list: the hub keeps no tracks, and the subtitles button goes out on the page', async () => {
  // The hub: no file on Stage, no tracks for a Control tab that connects then.
  const hub = createHub({ stage: { alive: () => true, command() {} }, settings: { get: () => ({}) }, heartbeatMs: 0 });
  hub.opened('mpv');
  hub.command({ type: 'load', item: { key: 'k1', id: 1, media_type: 'video', filename: 'a.mkv' }, upcoming: [] });
  hub.report({ type: 'tracks', key: 'k1', subs: [{ ref: 'f:1', label: 'English', sub: 'in the file', on: true }], audio: [], showing: true });
  assert.strictEqual(hub.state().tracks.key, 'k1');
  hub.report({ type: 'finished' });
  assert.strictEqual(hub.state().tracks, null);
  hub.close();
  // The page: lit while a track shows, out once Stage reports the end.
  const p = controlPage();
  await p.open();
  p.stream().emit('tracks', { key: 'k1', subs: [{ ref: 'f:1', label: 'English', sub: 'in the file', on: true }], audio: [], showing: true, subsOn: true, pick: null });
  assert.strictEqual(p.views.at(-1).subs.on, true, 'lit while a track shows');
  p.stream().emit('finished', { current: { key: 'k1', id: 101 } });
  assert.strictEqual(p.SC._state().finished, true);
  assert.strictEqual(p.views.at(-1).subs.on, false, 'out after the end');
});

const OFF_TOAST = 'Subtitles on Stage are off. Turn them on in Settings › Stage › On screen.';
const press = { preventDefault() {} };
/** A click on a row of the open subtitles menu, as the menu's listener sees it. */
function clickRow(p, dataset) {
  const b = { dataset, getAttribute: () => null };
  p.els.stageSubsMenu.listeners.click({ target: { closest: () => b } });
}
const tick = () => new Promise(r => setTimeout(r, 20));

test('the page: off in Settings, the button is dim and named so, and a click says where to turn subtitles on', async () => {
  const p = controlPage({ settings: { tips: false, subsOn: false, subsFor: 'all' } });
  await p.open();
  p.stream().emit('tracks', { key: 'k1', subs: [{ ref: 'f:1', label: 'English', sub: 'in the file', on: false }], audio: [], showing: false, subsOn: false, pick: null });
  assert.deepStrictEqual(plainJson(p.views.at(-1).subs), { show: true, off: true, on: false, menu: false, label: 'Subtitles on Stage are off in Settings' });
  p.SC.subsMenu(press);
  assert.deepStrictEqual(p.toasts, [OFF_TOAST]);
  assert.ok(!p.els.stageSubsMenu, 'no menu');
  // More than one sound track: the click opens the menu, with the sound only and the quiet line.
  p.stream().emit('tracks', { key: 'k1', subs: [{ ref: 'f:1', label: 'English', sub: 'in the file', on: false }], audio: [{ id: 1, label: 'Japanese', on: true }, { id: 2, label: 'English', on: false }], showing: false, subsOn: false, pick: null });
  assert.strictEqual(p.views.at(-1).subs.menu, true);
  p.SC.subsMenu(press);
  assert.strictEqual(p.toasts.length, 1, 'no toast then');
  const m = p.els.stageSubsMenu;
  assert.strictEqual(m.hidden, false);
  assert.ok(m.innerHTML.startsWith('<div class="sm-h">Sound in this file</div>'));
  assert.ok(m.innerHTML.endsWith(`<div class="sm-note" data-subs-off-note>${OFF_TOAST}</div>`));
  assert.ok(!/data-subs-(ref|for)|This file/.test(m.innerHTML), 'no subtitle rows');
  clickRow(p, { subsAudio: '2' });
  await tick();
  assert.deepStrictEqual(plainJson(p.posts.at(-1)), { url: '/api/stage/cmd', body: { type: 'audio', id: 2, key: 'k1' } });
});

test('the page: the button follows the Stage settings this page has (a change in another tab too), the report until they are known', async () => {
  // Settings not known yet (an older answer): the report's subsOn says.
  const p = controlPage({ settings: { tips: false } });
  await p.open();
  assert.strictEqual(p.views.at(-1).subs.off, true, 'before any report: off, the default');
  p.stream().emit('tracks', { key: 'k1', subs: [], audio: [], showing: false, subsOn: true, pick: null });
  assert.strictEqual(p.views.at(-1).subs.off, false, 'the report says on');
  // Turned off in another tab: the settings event lands before Stage reports again.
  p.stream().emit('settings', { subsOn: false });
  assert.strictEqual(p.views.at(-1).subs.off, true, 'off at once');
  p.stream().emit('settings', { subsOn: true });
  assert.strictEqual(p.views.at(-1).subs.off, false, 'and on again');
  // Known from the start: right before the first report.
  const q = controlPage({ settings: { tips: false, subsOn: true } });
  await q.open();
  assert.strictEqual(q.views.at(-1).subs.off, false);
});

test('the page: on, the menu saves Every file / Other languages only as subsFor, and None sends ref none with the file\'s key', async () => {
  const p = controlPage({ settings: { tips: false, subsOn: true, subsFor: 'all' } });
  await p.open();
  p.stream().emit('tracks', { key: 'k1', subs: [{ ref: 'f:1', label: 'English', sub: 'in the file', on: true }], audio: [], showing: true, subsOn: true, pick: null });
  p.SC.subsMenu(press);
  const m = p.els.stageSubsMenu;
  assert.strictEqual(m.hidden, false);
  assert.match(m.innerHTML, /aria-checked="true" aria-label="Every file" data-subs-for="all"/);
  assert.match(m.innerHTML, /aria-checked="true" aria-label="English, in the file" data-subs-ref="f:1"/);
  clickRow(p, { subsFor: 'other' });
  await tick();
  assert.deepStrictEqual(plainJson(p.posts.at(-1)), { url: '/api/stage/settings', body: { subsFor: 'other' } });
  assert.strictEqual(m.hidden, false, 'the menu stays open to show it took');
  assert.match(m.innerHTML, /aria-checked="true" aria-label="Other languages only" data-subs-for="other"/);
  clickRow(p, { subsRef: 'none' });
  await tick();
  assert.deepStrictEqual(plainJson(p.posts.at(-1)), { url: '/api/stage/cmd', body: { type: 'subs', ref: 'none', key: 'k1' } });
  assert.strictEqual(m.hidden, true, 'a track pick closes the menu');
  assert.ok(!JSON.stringify(p.posts).includes('subsShow'), 'never subsShow');
});

test('subsShow is gone from the page: no file under player-lib, css or db-viewer.html says it', () => {
  const files = ['db-viewer.html', ...fs.readdirSync(path.join(ROOT, 'player-lib'), { recursive: true }).filter(n => n.endsWith('.js')).map(n => `player-lib/${n}`),
    ...fs.readdirSync(path.join(ROOT, 'css')).filter(n => n.endsWith('.css')).map(n => `css/${n}`)];
  assert.ok(files.length > 20);
  // The setting's name as a word (the player's own _subsShowProgress is something else).
  for (const f of files) assert.ok(!/\bsubsShow\b/.test(read(f)), f);
});

test('no em dash in the subtitle words the page shows', () => {
  const t = loadSettingsUi();
  const tracks = { key: 'a', subsOn: true, pick: null, subs: [{ ref: 'v:en', label: 'English', sub: 'translated by Vault', on: true }], audio: [{ id: 1, label: 'a', on: true }, { id: 2, label: 'b', on: false }] };
  const texts = [t.rows({ subsOn: true }), t.rows({}), t.preview({ subsOn: true }), StageSubs.menuHtml({ on: true, tracks }), StageSubs.menuHtml({ on: false, tracks }),
    JSON.stringify(StageBarRules.view({ hasFile: true, subsSetting: false }).subs), read('player-lib/settings-search.js').split('\n').filter(l => /stageSubtitles|subtitles/i.test(l)).join('\n')];
  for (const x of texts) assert.ok(!/—/.test(x), x.slice(0, 80));
});

/**
 * The display a Stage bar button ends up with, from the app's own style
 * sheets: a small cascade over the rules whose selector is one compound
 * (.a.b, #id, [hidden]), or one under body.layout-modern (the only look).
 * Rules with pseudo-classes are left out. The browser's own [hidden] rule
 * comes first, so any author display beats it, as in a browser.
 */
function barButtonDisplay(el) {
  const rules = [{ sel: '[hidden]', spec: [0, 1, 0], order: -1, display: 'none' }];
  let order = 0;
  for (const f of fs.readdirSync(path.join(__dirname, '..', 'css')).filter(n => n.endsWith('.css'))) {
    const css = read(`css/${f}`).replace(/\/\*[\s\S]*?\*\//g, '');
    for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const d = /(?:^|;)\s*display\s*:\s*([^;!]+)/.exec(m[2]);
      if (!d) continue;
      for (let sel of m[1].split(',').map(s => s.trim())) {
        let spec = [0, 0, 0];
        if (sel.startsWith('body.layout-modern ')) { sel = sel.slice('body.layout-modern '.length); spec = [0, 1, 1]; }
        if (!/^(?:[.#][\w-]+|\[hidden\])+$/.test(sel)) continue;
        const parts = sel.match(/[.#][\w-]+|\[hidden\]/g);
        const ok = parts.every(p => (p === '[hidden]' ? el.hidden : p[0] === '#' ? p.slice(1) === el.id : el.classes.includes(p.slice(1))));
        if (!ok) continue;
        const s = [spec[0] + parts.filter(p => p[0] === '#').length, spec[1] + parts.filter(p => p[0] !== '#').length, spec[2]];
        rules.push({ sel, spec: s, order: order++, display: d[1].trim() });
      }
    }
  }
  const matching = rules.filter(r => r.sel !== '[hidden]' || el.hidden);
  matching.sort((a, b) => a.spec[0] - b.spec[0] || a.spec[1] - b.spec[1] || a.spec[2] - b.spec[2] || a.order - b.order);
  return matching.length ? matching.at(-1).display : 'inline-block';
}

test('Stage bar: a bar button the bar hides is hidden on screen (the subtitles button on Basic Stage), every kind of bar button', () => {
  const html = read('db-viewer.html');
  const buttons = [...html.matchAll(/<button\b[^>]*\bclass="(sb-btn[^"]*)"[^>]*>/g)].map(m => ({
    classes: m[1].split(/\s+/), id: (/\bid="([^"]+)"/.exec(m[0]) || [])[1] || '', starts: /\shidden[\s>]/.test(m[0]),
  }));
  const subs = buttons.find(b => b.id === 'stageBarSubs');
  assert.ok(subs && subs.starts, 'the subtitles button starts hidden');
  assert.ok(buttons.length >= 10);
  for (const b of buttons) {
    assert.strictEqual(barButtonDisplay({ ...b, hidden: true }), 'none', `${b.id} with hidden`);
    assert.notStrictEqual(barButtonDisplay({ ...b, hidden: false }), 'none', `${b.id} shown`);
  }
});

test('spacing: the two slips the review found are fixed', () => {
  assert.ok(read('player-lib/stage-settings-ui.js').includes('const STAGE_BASIC_WORDS = \'Basic'));
  assert.ok(!read('test/stage-subs.test.js').includes(['ev.length, 6', '\'one event'].join(',')));
});

/* ── The "Stage is open" tips show once ───────────────────────────────── */

const settingsPosts = (p) => p.posts.filter(x => x.url === '/api/stage/settings');

test('tips: the first open with tips on shows them and saves tips off once; a second open in the page and a reload show nothing and save nothing', async () => {
  const p = controlPage({ settings: { tips: true } });
  await p.open();
  const el = p.els.stageTips;
  assert.ok(el, 'the tips are on the page');
  assert.strictEqual(el.hidden, false);
  assert.match(el.innerHTML, /<b>Stage is open<\/b>/);
  assert.deepStrictEqual(plainJson(settingsPosts(p)), [{ url: '/api/stage/settings', body: { tips: false } }], 'saved off at once, never dismissed');
  assert.strictEqual(p.server().tips, false, 'the server has it off');
  // Got it closes them and saves nothing more.
  el.listeners.click({ target: { closest: () => ({ dataset: { tips: 'ok' } }) } });
  assert.strictEqual(el.hidden, true);
  // Opened again in the same page (Stage already open): brought to the front, no tips.
  await p.SC.openStage();
  await tick();
  assert.strictEqual(el.hidden, true, 'not shown again');
  assert.strictEqual(settingsPosts(p).length, 1, 'nothing saved again');
  // The page reloads while Stage plays: the sync does not pop them, even if the server still says on.
  const r = controlPage({ settings: { tips: true }, openAtBoot: true });
  await tick();
  assert.ok(r.stream(), 'the page found Stage open and connected');
  r.stream().emit('sync', { open: true, settings: { tips: true }, volume: 1, current: { key: 'k1', id: 101, filename: '101.mp4', media_type: 'video' }, status: { key: 'k1', t: 3, d: 30, paused: false, state: 'playing' } });
  await tick();
  assert.strictEqual(r.SC._state().open, true);
  assert.ok(!r.els.stageTips, 'no tips from a sync');
  assert.strictEqual(settingsPosts(r).length, 0);
});

test('tips: an open with tips off (another tab, or a later visit) shows nothing and saves nothing', async () => {
  const p = controlPage({ settings: { tips: false } });
  await p.open();
  assert.ok(!p.els.stageTips);
  assert.strictEqual(settingsPosts(p).length, 0);
});

test('tips: no "Don\'t show again" button, in either Stage; Got it and the X are there', async () => {
  const p = controlPage({ settings: { tips: true } });
  await p.open();
  const full = p.els.stageTips.innerHTML;
  const b = controlPage({ settings: { tips: true }, basic: true });
  await tick();
  await b.SC.openStage();
  await tick();
  assert.ok(b.els.stageTips, 'Basic shows them too');
  const basic = b.els.stageTips.innerHTML;
  assert.match(basic, /<b>Stage is open \(Basic\)<\/b>/);
  assert.deepStrictEqual(plainJson(settingsPosts(b)), [{ url: '/api/stage/settings', body: { tips: false } }], 'Basic saves them off too');
  assert.deepStrictEqual(b.toasts, [], 'the tips say Basic is open, no toast as well');
  for (const html of [full, basic]) {
    assert.ok(!/Don't show again|data-tips="never"/.test(html), 'no Don\'t show again');
    assert.deepStrictEqual([...html.matchAll(/data-tips="(\w+)"/g)].map(m => m[1]), ['close', 'ok']);
    assert.match(html, />Got it<\/button>/);
  }
  assert.ok(!read('player-lib/stage-control.js').includes("'never'"), 'the never branch is gone');
  assert.ok(!/st-btn:not\(\.st-pri\)/.test(read('css/stage-remote.css')), 'its style is gone');
  // Basic with tips off: the toast says it is open, as before.
  const q = controlPage({ settings: { tips: false }, basic: true });
  await tick();
  await q.SC.openStage();
  assert.deepStrictEqual(q.toasts, ['Stage is open (Basic). Play a video to show it there.']);
  assert.strictEqual(settingsPosts(q).length, 0);
});

test('tips: a save that fails still shows them, opens Stage and throws nothing', async () => {
  for (const failSettings of ['throw', true]) {
    const p = controlPage({ settings: { tips: true }, failSettings });
    await p.open();
    assert.strictEqual(p.els.stageTips.hidden, false, `${failSettings}: shown`);
    assert.strictEqual(p.SC._state().open, true, `${failSettings}: Stage is open`);
    assert.strictEqual(settingsPosts(p).length, 1);
    assert.strictEqual(p.server().tips, true, 'not saved: they show once more next time');
  }
});

test('the Nothing note in the countdown rows shows only while the Nothing pill is pressed (not with Subtitles on), drawn and repainted', () => {
  const t = loadSettingsUi();
  const note = (html) => /data-stage-cd-nothing( hidden)?>/.exec(html);
  const subsOn = { pictureNothing: true, subsOn: true, warnOn: true };
  const subsOff = { pictureNothing: true, subsOn: false, warnOn: true };
  assert.strictEqual(t.state(subsOn).nothing, false, 'the pill is not pressed with Subtitles on');
  assert.strictEqual(note(t.rows(subsOn))[1], ' hidden', 'first render, Subtitles on: hidden');
  assert.strictEqual(note(t.rows(subsOff))[1], undefined, 'first render, Subtitles off: shown');
  assert.match(t.rows(subsOn), /data-stage-pic="nothing" aria-pressed="false">Nothing</);
  // Painted in place after a save.
  const el = { hidden: false };
  const root = { querySelectorAll: (sel) => (sel === '[data-stage-cd-nothing]' ? [el] : []) };
  t.picPaint(root, subsOn);
  assert.strictEqual(el.hidden, true, 'repaint, Subtitles on: hidden');
  t.picPaint(root, subsOff);
  assert.strictEqual(el.hidden, false, 'repaint, Subtitles off: shown');
  t.picPaint(root, {});
  assert.strictEqual(el.hidden, true, 'Nothing off: hidden');
  // Nothing else in the row says Nothing is on: the preview counts the subtitles, the hint never says it.
  assert.ok(!/Nothing on the picture<\/span>/.test(t.preview(subsOn).replace(/ hidden>Nothing on the picture/, '')), 'the preview shows the subtitles, not "Nothing on the picture"');
  assert.ok(!/Nothing is on/.test(t.rows(subsOn).replace(/data-stage-cd-nothing hidden>[^<]*/, '')));
});

/* ── Subtitles made, edited or removed while the file is on Stage (engine subsChanged) ── */

const NO_SUBS = { sourceLang: null, tracks: [] };
const VTT_NEW = 'WEBVTT\n\n1\n00:00:01.000 --> 00:00:09.000\nGoodbye\n';
const subCmds = (r, from) => r.mpv.log.slice(from).filter(c => c[0] === 'sub-add' || c[0] === 'sub-remove' || (c[0] === 'set' && c[1] === 'sid'));
const externals = (r) => r.mpv.tracks.filter(t => t.external).length;
const counts = (r) => ({ log: r.mpv.log.length, infos: r.infos.length, texts: r.texts.length, reports: r.reports.length });
/** Holds mpv's answers to sub-add (each is carried out at once) until release(). */
function holdAdds(r) {
  let release;
  const held = new Promise((res) => { release = res; });
  const orig = r.mpv.command;
  r.mpv.command = (cmd) => { const p = orig(cmd); return Array.isArray(cmd) && cmd[0] === 'sub-add' ? p.then(v => held.then(() => v)) : p; };
  return () => { r.mpv.command = orig; release(); };
}

test('made for the file on Stage: shown without playing the file again, and the report lists them; another file reads and sends nothing', async () => {
  let vault = NO_SUBS;
  const r = rig({ settings: { subsOn: true, subsFile: false }, info: () => vault });
  r.engine.command({ type: 'load', item: it('a', 1), upcoming: [it('b', 2)], repeat: 'off', paused: false });
  await r.settle();
  await r.start(1);
  assert.ok(!r.mpv.log.some(c => c[0] === 'sub-add'), 'nothing of Vault\'s yet');
  assert.deepStrictEqual(r.tracks().at(-1).subs, []);
  const plays = () => r.mpv.log.filter(c => c[0] === 'loadfile' && c[2] === 'replace').length;
  const loads = plays();
  vault = VAULT_JA;
  r.engine.subsChanged(1, ['ja', 'en']);
  await r.settle();
  const adds = r.mpv.log.filter(c => c[0] === 'sub-add');
  assert.deepStrictEqual(adds.map(c => c.slice(2)), [['select', 'Vault', 'en']], 'Vault\'s English, in memory');
  assert.ok(adds[0][1].startsWith('memory://'));
  assert.strictEqual(r.subsState().showing, 'v:en');
  assert.deepStrictEqual(r.texts, [[1, 'en']], 'only the track shown is read');
  assert.deepStrictEqual(r.infos, [1, 1], 'read as the file loaded, and once for the change');
  const rep = r.tracks().at(-1);
  assert.deepStrictEqual([rep.key, rep.showing, rep.subs.map(x => [x.ref, x.on])], ['a', true, [['v:ja', false], ['v:en', true]]]);
  assert.strictEqual(plays(), loads, 'the file was not played again (only the next one lined up again with sid=no of its own)');
  assert.ok(!r.mpv.log.some(c => c[0] === 'seek'));
  // Any other file (or not an id): nothing read, nothing sent, nothing reported.
  const n = counts(r);
  for (const id of [2, 3, 99]) { r.engine.subsChanged(id, null); r.engine.subsChanged(id, ['en']); }
  for (const bad of ['1', 1.5, null, undefined, -1, 0, NaN, {}]) r.engine.subsChanged(bad, null);
  await r.settle();
  assert.deepStrictEqual(counts(r), n);
});

test('a change during a file change: nothing read for the file that went, nothing of it applied to the one that came', async () => {
  const lists = { 1: VAULT_JA, 2: NO_SUBS, 3: NO_SUBS };
  const r = rig({ settings: { subsOn: true, subsFile: false }, info: (id) => lists[id] });
  r.engine.command({ type: 'load', item: it('a', 1), upcoming: [it('b', 2)], repeat: 'off', paused: false });
  await r.settle();
  await r.start(1);
  assert.strictEqual(r.subsState().showing, 'v:en');
  // a's English removed, and mpv moves on to b before the change is read.
  let n = counts(r);
  lists[1] = { sourceLang: 'ja', tracks: [{ lang: 'ja', kind: 'original' }] };
  r.engine.subsChanged(1, ['en']);
  await r.start(2);
  assert.deepStrictEqual(r.infos.slice(n.infos), [2], 'only b\'s list read');
  assert.deepStrictEqual(r.texts.slice(n.texts), [], 'b has none of Vault\'s; a\'s never read');
  assert.ok(!r.mpv.log.slice(n.log).some(c => c[0] === 'sub-add' || c[0] === 'sub-remove'), 'nothing added or taken out for a on b');
  assert.deepStrictEqual(r.tracks().slice(-1).map(x => x.key), ['b']);
  assert.ok(r.reports.slice(n.reports).filter(x => x.type === 'tracks').every(x => x.key === 'b'));
  // A change for a file still loading: read as it loads (once), not before.
  r.engine.command({ type: 'load', item: it('c', 3), upcoming: [], repeat: 'off', paused: false });
  await r.settle();
  n = counts(r);
  lists[3] = VAULT_JA;
  r.engine.subsChanged(3, null);
  await r.settle();
  assert.deepStrictEqual(r.infos.slice(n.infos), [], 'not read before it has loaded');
  await r.start(3);
  assert.deepStrictEqual(r.infos.slice(n.infos), [3]);
  assert.strictEqual(r.subsState().showing, 'v:en', 'c\'s new track shows as it loads');
  // A change being applied (its add not answered yet) when the file changes: its answer is dropped.
  const q = rig({ settings: { subsOn: true }, text: (id, lang) => (id === 1 && lang === 'en' ? VTT_NEW : VTT) });
  q.engine.command({ type: 'load', item: it('a', 1), upcoming: [it('b', 2)], repeat: 'off', paused: false });
  await q.settle();
  await q.start(1);
  const release = holdAdds(q);
  q.engine.subsChanged(1, ['en']);
  await q.settle();
  const m = counts(q);
  await q.start(2);
  release();
  await q.settle();
  const startedAt = q.reports.findIndex(x => x.type === 'started' && x.key === 'b');
  assert.ok(q.reports.slice(startedAt).filter(x => x.type === 'tracks').every(x => x.key === 'b'), 'nothing reported for a after b started');
  assert.deepStrictEqual(q.texts.slice(m.texts), [[2, 'en']], 'only b\'s text read after');
  const vt = q.subsState().vaultTrack;
  assert.strictEqual(q.subsState().showing, 'v:en');
  assert.strictEqual(vt.id, q.mpv.log.filter(c => c[0] === 'sub-add').length + 10, 'b shows the track added for b');
  assert.ok(!q.mpv.log.filter(c => c[0] === 'sub-add').at(-1)[1].includes('Goodbye'), 'not a\'s new text');
});

test('a pick made in the menu survives a change while it holds, None too; Off stays off and sends mpv nothing more', async () => {
  let enText = VTT;
  const r = rig({ settings: { subsOn: true }, text: (id, lang) => (lang === 'en' ? enText : VTT) });
  r.engine.command({ type: 'load', item: it('a', 1), upcoming: [], repeat: 'off', paused: false });
  await r.settle();
  await r.start(1);
  r.engine.command({ type: 'subs', ref: 'v:ja', key: 'a' }); await r.settle();
  assert.strictEqual(r.subsState().showing, 'v:ja');
  // English replaced while Japanese is picked: the pick holds, Japanese is not sent again.
  let n = counts(r);
  enText = VTT_NEW;
  r.engine.subsChanged(1, ['en']);
  await r.settle();
  assert.deepStrictEqual(subCmds(r, n.log), []);
  assert.deepStrictEqual(r.texts.slice(n.texts), []);
  assert.deepStrictEqual([r.subsState().pick, r.subsState().showing, r.tracks().at(-1).pick], ['v:ja', 'v:ja', 'v:ja']);
  assert.strictEqual(r.reports.length, n.reports + 1, 'a fresh report all the same');
  // None, then any change: nothing shows, the pick stays None.
  r.engine.command({ type: 'subs', ref: 'none', key: 'a' }); await r.settle();
  n = counts(r);
  r.engine.subsChanged(1, null);
  await r.settle();
  assert.ok(!subCmds(r, n.log).some(c => c[0] === 'sub-add' || (c[0] === 'set' && c[2] !== 'no')), 'nothing shown');
  assert.deepStrictEqual([r.subsState().pick, r.subsState().showing, r.tracks().at(-1).pick], ['none', null, 'none']);
  assert.strictEqual(externals(r), 0, 'the hidden copy of the old Japanese is taken out (subtitles are on)');
  // Off from the start: nothing at all goes to mpv, no text is read; the bar still hears of the tracks.
  const o = rig({ settings: { subsOn: false } });
  o.engine.command({ type: 'load', item: it('a', 1), upcoming: [], repeat: 'off', paused: false });
  await o.settle();
  await o.start(1);
  n = counts(o);
  o.engine.subsChanged(1, null);
  await o.settle();
  assert.deepStrictEqual(o.mpv.log.slice(n.log), []);
  assert.deepStrictEqual(o.texts, []);
  const rep = o.tracks().at(-1);
  assert.deepStrictEqual([rep.subsOn, rep.showing, rep.pick, rep.subs.filter(x => x.ref.startsWith('v:')).length], [false, false, null, 2]);
  // On, then Off, then a change: nothing more sent while off; on again, the old copy goes and the new one shows.
  let t2 = VTT;
  const p = rig({ settings: { subsOn: true }, text: () => t2 });
  p.engine.command({ type: 'load', item: it('a', 1), upcoming: [], repeat: 'off', paused: false });
  await p.settle();
  await p.start(1);
  const oldId = p.subsState().vaultTrack.id;
  await p.set({ subsOn: false });
  n = counts(p);
  t2 = VTT_NEW;
  p.engine.subsChanged(1, ['en']);
  await p.settle();
  assert.deepStrictEqual(p.mpv.log.slice(n.log), [], 'Off: nothing sent');
  assert.deepStrictEqual(p.texts.slice(n.texts), [], 'Off: nothing read');
  assert.strictEqual(p.subsState().vaultTrack.stale, true);
  n = counts(p);
  await p.set({ subsOn: true });
  const cmds = subCmds(p, n.log).filter(c => c[0] !== 'set');
  assert.deepStrictEqual(cmds.map(c => c[0]), ['sub-remove', 'sub-add']);
  assert.strictEqual(cmds[0][1], oldId);
  assert.match(cmds[1][1], /Goodbye/);
  assert.strictEqual(externals(p), 1);
  assert.strictEqual(p.subsState().showing, 'v:en');
});

test('the track showing replaced in Vault: mpv\'s copy is swapped for the new one, never two, none left behind', async () => {
  let enText = VTT;
  const r = rig({ settings: { subsOn: true }, text: (id, lang) => (lang === 'en' ? enText : VTT) });
  r.engine.command({ type: 'load', item: it('a', 1), upcoming: [], repeat: 'off', paused: false });
  await r.settle();
  await r.start(1);
  const firstId = r.subsState().vaultTrack.id;
  let n = counts(r);
  enText = VTT_NEW;
  r.engine.subsChanged(1, ['en']);
  await r.settle();
  const cmds = subCmds(r, n.log).filter(c => c[0] !== 'set');
  assert.deepStrictEqual(cmds.map(c => c[0]), ['sub-remove', 'sub-add']);
  assert.strictEqual(cmds[0][1], firstId, 'the old copy out first');
  assert.match(cmds[1][1], /Goodbye/, 'the new text in');
  assert.deepStrictEqual(r.texts.slice(n.texts), [[1, 'en']]);
  assert.strictEqual(externals(r), 1);
  assert.notStrictEqual(r.subsState().vaultTrack.id, firstId);
  assert.deepStrictEqual([r.subsState().showing, r.subsState().stray, r.mpv.props.sid], ['v:en', false, r.subsState().vaultTrack.id]);
  assert.strictEqual(r.tracks().at(-1).showing, true);
  // A change to a track not showing leaves the one showing as it is.
  n = counts(r);
  r.engine.subsChanged(1, ['ja']);
  await r.settle();
  assert.deepStrictEqual(subCmds(r, n.log), []);
  assert.deepStrictEqual(r.texts.slice(n.texts), []);
  // mpv takes the old copy out but answers late: it is looked for before the add, still one track.
  let t3 = VTT;
  const q = rig({ settings: { subsOn: true }, text: () => t3, mpvOpts: { late: ['sub-remove'] } });
  q.engine.command({ type: 'load', item: it('a', 1), upcoming: [], repeat: 'off', paused: false });
  await q.settle();
  await q.start(1);
  t3 = VTT_NEW;
  q.engine.subsChanged(1, ['en']);
  await q.settle();
  assert.strictEqual(externals(q), 1, 'one Vault track in mpv, not two');
  assert.match(q.mpv.tracks.find(t => t.external)['external-filename'], /Goodbye/);
  assert.strictEqual(q.subsState().showing, 'v:en');
});

test('the track showing removed in Vault: it stops showing and the choice is made again', async () => {
  let vault = VAULT_JA;
  const r = rig({ settings: { subsOn: true }, info: () => vault });
  r.engine.command({ type: 'load', item: it('a', 1), upcoming: [], repeat: 'off', paused: false });
  await r.settle();
  await r.start(1);
  const enId = r.subsState().vaultTrack.id;
  let n = counts(r);
  vault = { sourceLang: 'ja', tracks: [{ lang: 'ja', kind: 'original' }] };
  r.engine.subsChanged(1, ['en']);
  await r.settle();
  const cmds = subCmds(r, n.log).filter(c => c[0] !== 'set');
  assert.deepStrictEqual(cmds.map(c => [c[0], c[0] === 'sub-add' ? c[4] : c[1]]), [['sub-remove', enId], ['sub-add', 'ja']]);
  assert.strictEqual(r.subsState().showing, 'v:ja', 'the original instead');
  assert.ok(!r.tracks().at(-1).subs.some(x => x.ref === 'v:en'), 'no English row any more');
  assert.strictEqual(externals(r), 1);
  // Every track of Vault's gone and built-in ones not taken: nothing shows, sid=no.
  let v2 = VAULT_JA;
  const q = rig({ settings: { subsOn: true, subsFile: false }, info: () => v2 });
  q.engine.command({ type: 'load', item: it('a', 1), upcoming: [], repeat: 'off', paused: false });
  await q.settle();
  await q.start(1);
  n = counts(q);
  v2 = NO_SUBS;
  q.engine.subsChanged(1, null);
  await q.settle();
  assert.deepStrictEqual(subCmds(q, n.log).map(c => c[0] === 'set' ? `sid=${c[2]}` : c[0]), ['sub-remove', 'sid=no']);
  assert.deepStrictEqual(q.texts.slice(n.texts), []);
  assert.strictEqual(externals(q), 0);
  assert.deepStrictEqual([q.subsState().showing, q.tracks().at(-1).showing, q.tracks().at(-1).subs], [null, false, []]);
  // The library not answering is never taken for "every track removed": what shows stays.
  let broken = false;
  const b = rig({ settings: { subsOn: true }, info: () => { if (broken) throw new Error('database is closed'); return VAULT_JA; } });
  b.engine.command({ type: 'load', item: it('a', 1), upcoming: [], repeat: 'off', paused: false });
  await b.settle();
  await b.start(1);
  n = counts(b);
  broken = true;
  b.engine.subsChanged(1, null);
  await b.settle();
  assert.deepStrictEqual(subCmds(b, n.log), []);
  assert.deepStrictEqual([b.subsState().showing, externals(b), b.texts.length], ['v:en', 1, n.texts]);
});

test('locked: a change reads nothing, sends nothing and reports nothing', async () => {
  const r = rig({ settings: { subsOn: true } });
  r.engine.command({ type: 'load', item: it('a', 1), upcoming: [], repeat: 'off', paused: false });
  await r.settle();
  await r.start(1);
  r.engine.lock();
  await r.settle();
  let n = counts(r);
  r.engine.subsChanged(1, null);
  await r.settle();
  assert.deepStrictEqual(counts(r), n);
  // The library locked before Stage heard of it (lib.isLocked): the same.
  let lockedLib = false;
  const q = rig({ settings: { subsOn: true }, isLocked: () => lockedLib });
  q.engine.command({ type: 'load', item: it('a', 1), upcoming: [], repeat: 'off', paused: false });
  await q.settle();
  await q.start(1);
  lockedLib = true;
  n = counts(q);
  q.engine.subsChanged(1, null);
  await q.settle();
  assert.deepStrictEqual(counts(q), n);
  // A lock between the change and its turn: nothing read either.
  const w = rig({ settings: { subsOn: true } });
  w.engine.command({ type: 'load', item: it('a', 1), upcoming: [], repeat: 'off', paused: false });
  await w.settle();
  await w.start(1);
  n = counts(w);
  w.engine.subsChanged(1, null);
  w.engine.lock();
  await w.settle();
  assert.deepStrictEqual([w.infos.length, w.texts.length], [n.infos, n.texts]);
  assert.ok(!w.mpv.log.slice(n.log).some(c => c[0] === 'sub-add' || c[0] === 'sub-remove' || (c[0] === 'set' && c[1] === 'sid')));
  assert.strictEqual(w.tracks().length, w.reports.slice(0, n.reports).filter(x => x.type === 'tracks').length, 'no report');
});

test('a burst of changes comes to one read (and at most one more while that one is going on)', async () => {
  const r = rig({ settings: { subsOn: true } });
  r.engine.command({ type: 'load', item: it('a', 1), upcoming: [], repeat: 'off', paused: false });
  await r.settle();
  await r.start(1);
  let n = counts(r);
  for (let i = 0; i < 50; i++) {
    r.engine.subsChanged(1, i % 2 ? ['en'] : ['ja']);
    r.engine.subsChanged(2, null);
    r.engine.subsChanged(3 + i, ['en']);
  }
  await r.settle();
  assert.deepStrictEqual(r.infos.slice(n.infos), [1], 'one read of the list');
  assert.deepStrictEqual(r.texts.slice(n.texts), [[1, 'en']], 'the track showing read once');
  assert.strictEqual(r.mpv.log.slice(n.log).filter(c => c[0] === 'sub-add').length, 1);
  assert.strictEqual(r.tracks().length - r.reports.slice(0, n.reports).filter(x => x.type === 'tracks').length, 1, 'one report');
  // Changes while that read is being applied (its add not answered yet) join one more.
  n = counts(r);
  const release = holdAdds(r);
  r.engine.subsChanged(1, ['en']);
  await r.settle();
  for (let i = 0; i < 20; i++) r.engine.subsChanged(1, ['en']);
  release();
  await r.settle();
  assert.deepStrictEqual(r.infos.slice(n.infos), [1, 1]);
  assert.strictEqual(externals(r), 1);
});

test('a new track over the caps is marked too long and never sent; the mark goes when it is made again short enough', async () => {
  const parts = ['WEBVTT\n'];
  for (let i = 0; i < 20000; i++) parts.push(`\n00:00:00.000 --> 00:00:19.000\nLine ${i} with padding text to make it longer than usual.\n`);
  const huge = parts.join('');
  let vault = NO_SUBS;
  let enText = huge;
  const r = rig({ settings: { subsOn: true, subsFile: false }, info: () => vault, text: (id, lang) => (lang === 'en' ? enText : VTT) });
  r.engine.command({ type: 'load', item: it('a', 1), upcoming: [], repeat: 'off', paused: false });
  await r.settle();
  await r.start(1);
  vault = VAULT_JA;
  r.engine.subsChanged(1, ['ja', 'en']);
  await r.settle();
  assert.deepStrictEqual(r.mpv.log.filter(c => c[0] === 'sub-add').map(c => c[4]), ['ja'], 'English never sent');
  assert.deepStrictEqual(r.subsState().tooLong, ['en']);
  assert.deepStrictEqual(plainJson(r.tracks().at(-1).subs.find(x => x.ref === 'v:en')), { ref: 'v:en', label: 'English', sub: 'too long for Stage', on: false, disabled: true });
  // Japanese changed: the English mark stays, English is not read again.
  let n = counts(r);
  r.engine.subsChanged(1, ['ja']);
  await r.settle();
  assert.deepStrictEqual(r.texts.slice(n.texts), [[1, 'ja']]);
  assert.deepStrictEqual(r.subsState().tooLong, ['en']);
  assert.strictEqual(externals(r), 1);
  // English made again, short enough: measured again, and it shows.
  n = counts(r);
  enText = VTT_NEW;
  r.engine.subsChanged(1, ['en']);
  await r.settle();
  assert.deepStrictEqual(r.subsState().tooLong, []);
  assert.strictEqual(r.subsState().showing, 'v:en');
  assert.deepStrictEqual(r.texts.slice(n.texts), [[1, 'en']]);
  assert.strictEqual(externals(r), 1);
  // And over the caps once more (a change to the track showing): taken out, never sent, the choice made again.
  n = counts(r);
  enText = huge;
  r.engine.subsChanged(1, ['en']);
  await r.settle();
  assert.ok(!r.mpv.log.slice(n.log).some(c => c[0] === 'sub-add' && c[4] === 'en'));
  assert.deepStrictEqual([r.subsState().showing, r.subsState().tooLong], ['v:ja', ['en']]);
  assert.strictEqual(externals(r), 1);
  assert.ok(!r.mpv.tracks.some(t => t.external && /Goodbye/.test(t['external-filename'])), 'the old English copy is gone');
});

test('privacy mode: a change reports rows named only by language, as before', async () => {
  let vault = NO_SUBS;
  const r = rig({ settings: { subsOn: true }, info: () => vault });
  r.engine.command({ type: 'load', item: it('a', 1), upcoming: [], repeat: 'off', paused: false });
  await r.settle();
  await r.start(1);
  r.engine.command({ type: 'privacy', hideNames: true }); await r.settle();
  vault = VAULT_JA;
  r.engine.subsChanged(1, ['ja', 'en']);
  await r.settle();
  const rep = r.tracks().at(-1);
  const json = JSON.stringify(rep);
  assert.ok(!/onerror|a\.mp4/.test(json), json);
  assert.deepStrictEqual(rep.subs.map(x => [x.ref, x.label]), [['v:ja', 'Japanese'], ['v:en', 'English'], ['f:1', 'English'], ['f:2', 'Japanese']]);
  assert.ok(validateReport(rep).ok);
});

/* ── Make subtitles now: the menu's row for a file Vault has no subtitles for ── */

const MAKE_ON = { on: true, vault: true };
const FILE_ROWS = [{ ref: 'f:1', label: 'English', sub: 'in the file', on: true }, { ref: 'f:2', label: 'Signs and songs', sub: 'in the file', on: false }];
const thisFile = (html) => html.slice(html.indexOf('<div class="sm-h">This file</div>'));

test('Make subtitles now: menuHtml draws the four states, and no row while off, without Vault\'s source, with Vault tracks, or before the info is known', () => {
  // 1. No subtitles yet.
  const one = thisFile(StageSubs.menuHtml({ ...MAKE_ON, tracks: { key: 'a', subs: [], audio: [] }, gen: { status: 'none', progress: 0 } }));
  assert.strictEqual(one, '<div class="sm-h">This file</div>'
    + '<button type="button" role="menuitem" aria-disabled="true" aria-label="No subtitles for this file yet" data-subs-none><span class="sm-check" aria-hidden="true"></span><span class="sm-l">No subtitles for this file yet</span></button>'
    + `<button type="button" role="menuitem" aria-label="Make subtitles now, takes a few minutes" data-subs-make><span class="sm-check sm-plus" aria-hidden="true">${/<svg[^]*?<\/svg>/.exec(one)[0]}</span><span class="sm-l">Make subtitles now</span><span class="sm-s">takes a few minutes</span></button>`);
  // A failed job before: offered again. No report yet: the same.
  assert.match(StageSubs.menuHtml({ ...MAKE_ON, tracks: null, gen: { status: 'error' } }), /data-subs-make><span class="sm-check sm-plus"[^]*takes a few minutes/);
  // 2. The file's own tracks, none from Vault: rows, None, a line, the row saying Vault's own.
  const two = thisFile(StageSubs.menuHtml({ ...MAKE_ON, tracks: { key: 'a', subs: FILE_ROWS, audio: [], subsOn: true }, gen: { status: 'none' } }));
  assert.deepStrictEqual([...two.matchAll(/<span class="sm-l">([^<]+)<\/span>/g)].map(m => m[1]), ['English', 'Signs and songs', 'None', 'Make subtitles now']);
  assert.match(two, /data-subs-ref="none">[^]*<\/button><div class="sm-sep"><\/div><button type="button" role="menuitem" aria-label="Make subtitles now, Vault&#39;s own" data-subs-make>[^]*<span class="sm-s">Vault&#39;s own<\/span><\/button>$/);
  assert.ok(!two.includes('No subtitles for this file'));
  // 3. Being made: busy, not clickable, the percent, a progress line, the note; started elsewhere is the same.
  for (const status of StageSubs.MAKING) {
    const three = thisFile(StageSubs.menuHtml({ ...MAKE_ON, tracks: { key: 'a', subs: [], audio: [] }, gen: { status, progress: 41.6, stage: 'Transcribing 1:23 / 5:00' } }));
    assert.match(three, /aria-label="No subtitles for this file yet" data-subs-none/);
    assert.match(three, /<button type="button" role="menuitem" class="sm-busy" aria-disabled="true" aria-busy="true" aria-label="Making subtitles, 42 percent" title="Transcribing 1:23 \/ 5:00" data-subs-making>/);
    assert.match(three, /<span class="sm-l">Making subtitles<\/span><span class="sm-s sm-pct">42%<\/span>/);
    assert.match(three, /<span class="sm-bar" role="progressbar" aria-label="Making subtitles" aria-valuemin="0" aria-valuemax="100" aria-valuenow="42"><span class="sm-bar-fill" style="width: 42%"><\/span><\/span><\/button>/);
    assert.ok(three.endsWith('<div class="sm-note sm-make-note">They show on Stage as soon as they are ready. You can close this menu.</div>'));
    assert.ok(!three.includes('data-subs-make'), 'nothing to click');
  }
  // 3 with partial tracks of Vault's already listed (a file that started mid-job): the rows, then the busy row.
  const partial = thisFile(StageSubs.menuHtml({ ...MAKE_ON, tracks: { key: 'a', subs: [{ ref: 'v:ja', label: 'Japanese', sub: 'Vault, original', on: true }], audio: [] }, gen: { status: 'transcribing', progress: 10 } }));
  assert.match(partial, /data-subs-ref="v:ja"[^]*data-subs-ref="none"[^]*<div class="sm-sep"><\/div><button[^>]*data-subs-making>/);
  // Percent: whole, from 0 to 100; no stage, no title.
  const pct = (progress) => /aria-valuenow="(\d+)"/.exec(StageSubs.menuHtml({ ...MAKE_ON, gen: { status: 'queued', progress } }))[1];
  assert.deepStrictEqual([pct(-5), pct(250), pct('x'), pct(undefined), pct(99.4)], ['0', '100', '0', '0', '99']);
  assert.ok(!/title=/.test(StageSubs.menuHtml({ ...MAKE_ON, gen: { status: 'queued', progress: 0 } })));
  // 4. Ready: Vault's rows as usual, no row.
  const four = StageSubs.menuHtml({ ...MAKE_ON, tracks: { key: 'a', subsOn: true, subs: [{ ref: 'v:en', label: 'English', sub: 'Vault', on: true }, { ref: 'v:ja', label: 'Japanese', sub: 'Vault, original', on: false }], audio: [] }, gen: { status: 'ready', progress: 100 } });
  assert.ok(!/data-subs-mak|Make subtitles|Making/.test(four));
  // Never: off, Vault's source off, Vault tracks there (whatever the status says), info not known.
  const never = [
    { on: false, vault: true, gen: { status: 'none' } },
    { on: true, vault: false, gen: { status: 'none' } },
    { on: true, vault: false, gen: { status: 'transcribing', progress: 5 } },
    { on: true, vault: true, gen: { status: 'none' }, tracks: { subs: [{ ref: 'v:en', label: 'English', sub: 'Vault', on: true }] } },
    { on: true, vault: true, gen: { status: 'error' }, tracks: { subs: [{ ref: 'v:en', label: 'English', sub: 'too long for Stage', on: false, disabled: true }] } },
    { on: true, vault: true, gen: { status: 'ready' } },
    { on: true, vault: true, gen: null },
    { on: true, vault: true, gen: 'none' },
    { on: true, vault: true },
  ];
  for (const o of never) {
    const html = StageSubs.menuHtml(o);
    assert.ok(!/data-subs-mak|Make subtitles|Making/.test(html), JSON.stringify(o));
    assert.ok(!html.includes('for this file yet'), JSON.stringify(o));
  }
  // Before the info is known the menu is exactly what it was.
  const tr = { key: 'a', subs: FILE_ROWS, audio: [], subsOn: true };
  assert.strictEqual(StageSubs.menuHtml({ on: true, tracks: tr, gen: null }), StageSubs.menuHtml({ on: true, tracks: tr }));
});

test('Make subtitles now: hostile stage text and labels stay escaped', () => {
  const evil = '"><img src=x onerror=alert(1)><span title=\'';
  const html = StageSubs.menuHtml({ ...MAKE_ON, tracks: { key: 'a', subs: [{ ref: 'f:1', label: evil, sub: evil, on: false }], audio: [] }, gen: { status: 'translating', progress: '<b>', stage: evil } });
  assert.ok(!html.includes('<img'), html);
  assert.ok(!/title="[^"]*"[^ >]/.test(html.replace(/title="[^"]*" data-subs-making/, '')), 'the title attribute is closed where it should be');
  assert.match(html, /title="&quot;&gt;&lt;img src=x onerror=alert\(1\)&gt;&lt;span title=&#39;" data-subs-making>/);
  assert.match(html, /aria-label="Making subtitles, 0 percent"/);
});

test('Make subtitles now: no em or en dash in its words', () => {
  const texts = [...Object.values(StageSubs.MAKE_WORDS),
    StageSubs.menuHtml({ ...MAKE_ON, gen: { status: 'none' } }), StageSubs.menuHtml({ ...MAKE_ON, tracks: { subs: FILE_ROWS }, gen: { status: 'none' } }),
    StageSubs.menuHtml({ ...MAKE_ON, gen: { status: 'queued', progress: 3 } }), read('player-lib/stage-control.js').split('\n').filter(l => /make|Make/.test(l)).join('\n')];
  for (const x of texts) assert.ok(!/[\u2013\u2014]/.test(x), x.slice(0, 80));
});

/**
 * A page with mpv Stage open on k1 (id 101, a video), subtitles on, and a
 * server whose subtitles info for each id is info[id] (changed by the test);
 * the generate route answers gen(id) ({ status, body }).
 */
function makePage({ info = {}, gen = () => ({ status: 200, body: { jobId: 'j1', status: 'queued' } }), settings = { tips: false, subsOn: true, subsFor: 'all' }, handler = null, current = null } = {}) {
  const handled = [];
  const routes = async (url, o) => {
    const m = /^\/api\/media\/(\d+)\/subtitles\/(info|generate)$/.exec(url);
    if (!m) return undefined;
    if (m[2] === 'info') return info[m[1]] ? { status: 200, body: { ...info[m[1]] } } : { status: 500, body: { error: 'nope' } };
    if (o.method !== 'POST') return { status: 405, body: {} };
    return gen(Number(m[1]));
  };
  const extra = {};
  if (handler !== false) {
    extra.subtitlesHandleGenerateError = (resp, data, retry) => {
      handled.push({ status: resp.status, code: data.code, retry });
      return handler ? handler(resp, data, retry) : ['WHISPER_MISSING', 'MODEL_DOWNLOAD_CONSENT', 'DOWNLOADS_OFF_BY_ENV'].includes(data.code);
    };
  }
  const p = controlPage({ settings, routes, extra, fastPoll: true });
  p.handled = handled;
  p.infoGets = () => p.gets.filter(u => /\/subtitles\/info$/.test(u)).length;
  p.genPosts = () => p.posts.filter(x => /\/subtitles\/generate$/.test(x.url));
  const open = p.open;
  p.open = async () => {
    await open();
    if (current) { p.stream().emit('sync', { open: true, volume: 1, current, status: { key: current.key, t: 1, d: 30, paused: false, state: 'playing' } }); await tick(); }
  };
  p.menu = () => p.els.stageSubsMenu ? p.els.stageSubsMenu.innerHTML : '';
  p.tracks = (subs, key = 'k1') => p.stream().emit('tracks', { key, subs, audio: [], showing: subs.length > 0, subsOn: true, pick: null });
  return p;
}
const wait = (ms) => new Promise(r => setTimeout(r, ms));

test('the page: the menu asks the server about the file on Stage; the row comes only with its answer (none, or the ask failed: no row)', async () => {
  const p = makePage({ info: { 101: { status: 'none', progress: 0, tracks: [] } } });
  await p.open();
  p.tracks([]);
  assert.strictEqual(p.infoGets(), 0, 'nothing asked before the menu opens');
  p.SC.subsMenu(press);
  assert.ok(!p.menu().includes('data-subs-make'), 'not before the answer');
  assert.match(p.menu(), /No subtitles for this file<\/span>/, 'the menu as it was');
  await tick();
  assert.deepStrictEqual(p.gets.filter(u => u.includes('/subtitles/')), ['/api/media/101/subtitles/info']);
  assert.match(p.menu(), /data-subs-make>[^]*takes a few minutes/);
  // Closed and opened again: asked again (made elsewhere in the meantime: no row).
  p.SC.subsMenu(press);
  p.SC.subsMenu(press);
  assert.ok(!p.menu().includes('data-subs-make'));
  // A failed ask: no row.
  const q = makePage({ info: {} });
  await q.open();
  q.SC.subsMenu(press);
  await tick();
  assert.strictEqual(q.infoGets(), 1);
  assert.ok(!q.menu().includes('data-subs-make'));
  // Off in Settings, or Vault's source off: nothing asked, no row.
  const r = makePage({ info: { 101: { status: 'none' } }, settings: { tips: false, subsOn: true, subsVault: false, subsFile: true } });
  await r.open();
  r.SC.subsMenu(press);
  await tick();
  assert.strictEqual(r.infoGets(), 0);
  assert.ok(!r.menu().includes('data-subs-make'));
});

test('the page: a click posts exactly {} to the file\'s generate route once (a double click too), then the busy row and the poll', async () => {
  const info = { 101: { status: 'none', progress: 0, tracks: [] } };
  const p = makePage({ info, gen: () => { info[101] = { status: 'queued', progress: 0, stage: null, tracks: [] }; return { status: 200, body: { jobId: 'j1', status: 'queued' } }; } });
  await p.open();
  p.tracks([]);
  p.SC.subsMenu(press);
  await tick();
  clickRow(p, { subsMake: '' });
  clickRow(p, { subsMake: '' });
  await tick();
  assert.deepStrictEqual(plainJson(p.genPosts()), [{ url: '/api/media/101/subtitles/generate', body: {} }]);
  assert.match(p.menu(), /aria-busy="true" aria-label="Making subtitles, 0 percent"/);
  // Busy: a click on it does nothing.
  const busy = { dataset: { subsMaking: '' }, getAttribute: (n) => (n === 'aria-disabled' ? 'true' : null) };
  p.els.stageSubsMenu.listeners.click({ target: { closest: () => busy } });
  clickRow(p, { subsMake: '' });
  await tick();
  assert.strictEqual(p.genPosts().length, 1);
  // The poll shows the progress.
  const before = p.infoGets();
  info[101] = { status: 'transcribing', progress: 37.2, stage: 'Transcribing', tracks: [] };
  await wait(60);
  assert.ok(p.infoGets() > before);
  assert.match(p.menu(), /aria-label="Making subtitles, 37 percent" title="Transcribing"/);
  assert.match(p.menu(), /37%/);
});

test('the page: 412 goes to the player\'s handler with a retry that starts it again; other errors toast the server\'s words', async () => {
  let answer = { status: 412, body: { error: 'Download the model?', code: 'MODEL_DOWNLOAD_CONSENT', key: 'whisper:large-v3-turbo' } };
  const info = { 101: { status: 'none', tracks: [] } };
  const p = makePage({ info, gen: () => answer });
  await p.open();
  p.SC.subsMenu(press);
  await tick();
  clickRow(p, { subsMake: '' });
  await tick();
  assert.strictEqual(p.handled.length, 1);
  assert.strictEqual(p.handled[0].status, 412);
  assert.strictEqual(p.handled[0].code, 'MODEL_DOWNLOAD_CONSENT');
  assert.deepStrictEqual(p.toasts, [], 'the handler said it, nothing more');
  assert.match(p.menu(), /data-subs-make/, 'still offered');
  // Yes in the window: the retry starts the same request.
  answer = { status: 200, body: { jobId: 'j1', status: 'queued' } };
  info[101] = { status: 'queued', progress: 0, tracks: [] };
  p.handled[0].retry();
  await tick();
  assert.deepStrictEqual(plainJson(p.genPosts()), [{ url: '/api/media/101/subtitles/generate', body: {} }, { url: '/api/media/101/subtitles/generate', body: {} }]);
  assert.match(p.menu(), /data-subs-making/);
  // Python missing and downloads off: handled there too.
  for (const code of ['WHISPER_MISSING', 'DOWNLOADS_OFF_BY_ENV']) {
    const q = makePage({ info: { 101: { status: 'none', tracks: [] } }, gen: () => ({ status: 412, body: { error: 'x', code } }) });
    await q.open();
    q.SC.subsMenu(press);
    await tick();
    clickRow(q, { subsMake: '' });
    await tick();
    assert.deepStrictEqual(q.handled.map(h => h.code), [code]);
    assert.deepStrictEqual(q.toasts, []);
  }
  // The rest: the server's own words, plain.
  for (const [status, body] of [[423, { error: 'Vault is locked.', code: 'VAULT_LOCKED' }], [409, { error: 'The file is missing on disk.' }], [400, { error: 'Subtitles need a video or audio file.' }], [404, { error: 'Not found' }]]) {
    const q = makePage({ info: { 101: { status: 'none', tracks: [] } }, gen: () => ({ status, body }) });
    await q.open();
    q.SC.subsMenu(press);
    await tick();
    clickRow(q, { subsMake: '' });
    await tick();
    assert.deepStrictEqual(q.toasts, [body.error], String(status));
    assert.deepStrictEqual(q.handled, []);
    assert.match(q.menu(), /data-subs-make/, 'offered again');
  }
  // Without the player's script loaded: a 412 toasts its words.
  const q = makePage({ info: { 101: { status: 'none', tracks: [] } }, gen: () => ({ status: 412, body: { error: 'Subtitles need Python, which was not found.', code: 'WHISPER_MISSING' } }), handler: false });
  await q.open();
  q.SC.subsMenu(press);
  await tick();
  clickRow(q, { subsMake: '' });
  await tick();
  assert.deepStrictEqual(q.toasts, ['Subtitles need Python, which was not found.']);
});

test('the page: a job already running when the menu opens is polled, one loop only, also with the menu closed; it stops on a new file and when Stage closes', async () => {
  const info = { 101: { status: 'transcribing', progress: 20, tracks: [] }, 102: { status: 'none', tracks: [] } };
  const p = makePage({ info });
  await p.open();
  p.SC.subsMenu(press);
  await tick();
  assert.match(p.menu(), /Making subtitles, 20 percent/);
  // Closed and opened many times: still one loop (about one ask per 15 ms here).
  for (let i = 0; i < 5; i++) { p.SC.subsMenu(press); p.SC.subsMenu(press); }
  const a = p.infoGets();
  await wait(160);
  const n = p.infoGets() - a;
  assert.ok(n >= 3 && n <= 12, `one loop: ${n} asks in 160 ms`);
  p.SC.subsMenu(press);   // closed now
  const b = p.infoGets();
  await wait(60);
  assert.ok(p.infoGets() > b, 'asks on with the menu closed');
  // Another file on Stage: the wait goes, silently.
  p.stream().emit('sync', { open: true, volume: 1, current: { key: 'k2', id: 102, filename: '102.mp4', media_type: 'video' }, status: { key: 'k2', t: 1, d: 30, paused: false, state: 'playing' } });
  await tick();
  const c = p.gets.filter(u => u === '/api/media/101/subtitles/info').length;
  info[101] = { status: 'ready', progress: 100, tracks: [{ lang: 'en', kind: 'original' }] };
  await wait(80);
  assert.strictEqual(p.gets.filter(u => u === '/api/media/101/subtitles/info').length, c, 'no more asks for the file that went');
  assert.deepStrictEqual(p.toasts.filter(x => /Subtitles|speech/.test(x)), []);
  // Stage closes while a job for the new file runs: the poll stops.
  info[102] = { status: 'queued', progress: 0, tracks: [] };
  p.SC.subsMenu(press);
  await tick();
  assert.match(p.menu(), /data-subs-making/);
  p.stream().emit('closed', { t: 1, paused: true });
  const d = p.infoGets();
  await wait(80);
  assert.strictEqual(p.infoGets(), d, 'nothing asked after Stage closed');
  // Locked: the same.
  const q = makePage({ info: { 101: { status: 'queued', progress: 0, tracks: [] } } });
  await q.open();
  q.SC.subsMenu(press);
  await tick();
  q.stream().emit('locked', {});
  const e = q.infoGets();
  await wait(80);
  assert.strictEqual(q.infoGets(), e, 'nothing asked after the lock');
});

test('the page: "Subtitles are ready." once, only when the job is over and Stage lists every track, in either order', async () => {
  const done = { status: 'ready', progress: 100, tracks: [{ lang: 'ja', kind: 'original' }, { lang: 'en', kind: 'translated' }] };
  const VJA = { ref: 'v:ja', label: 'Japanese', sub: 'Vault, original', on: false };
  const VEN = { ref: 'v:en', label: 'English', sub: 'Vault', on: true };
  const READY = 'Subtitles are ready.';
  // The report first (partial, then whole), the info after.
  {
    const info = { 101: { status: 'translating', progress: 80, tracks: [{ lang: 'ja', kind: 'original' }] } };
    const p = makePage({ info });
    await p.open();
    p.SC.subsMenu(press);
    await tick();
    p.tracks([VJA, VEN]);
    await wait(40);
    assert.deepStrictEqual(p.toasts, [], 'the job is still going');
    info[101] = done;
    await wait(60);
    assert.deepStrictEqual(p.toasts, [READY]);
    p.tracks([VJA, VEN]);
    await wait(60);
    assert.deepStrictEqual(p.toasts, [READY], 'once');
    assert.ok(!/data-subs-mak/.test(p.menu()), 'state 4: the tracks, no row');
    assert.match(p.menu(), /data-subs-ref="v:en"/);
  }
  // The info first, the report after (one track, then both).
  {
    const info = { 101: { status: 'translating', progress: 90, tracks: [] } };
    const p = makePage({ info });
    await p.open();
    p.SC.subsMenu(press);
    await tick();
    p.SC.subsMenu(press);   // closed: the toast still comes
    info[101] = done;
    await wait(60);
    assert.deepStrictEqual(p.toasts, [], 'Stage has not got them yet');
    p.tracks([VJA]);
    assert.deepStrictEqual(p.toasts, [], 'not every track yet');
    p.tracks([VJA, VEN], 'k0');
    assert.deepStrictEqual(p.toasts, [], 'a report for another file does not count');
    p.tracks([VJA, VEN]);
    assert.deepStrictEqual(p.toasts, [READY]);
    p.tracks([VEN, VJA]);
    await wait(40);
    assert.deepStrictEqual(p.toasts, [READY], 'once');
  }
});

test('the page: a job that finds no speech, or fails, says so (never the raw error) and offers the row again', async () => {
  for (const [end, words] of [[{ status: 'none', progress: 0, tracks: [] }, 'No speech found, so there are no subtitles for this file.'],
    [{ status: 'error', error: 'C:\\Temp\\vault-123\\a.wav: decoder failed', progress: 0, tracks: [] }, 'Subtitles could not be made for this file.']]) {
    const info = { 101: { status: 'transcribing', progress: 50, tracks: [] } };
    const p = makePage({ info });
    await p.open();
    p.tracks([]);
    p.SC.subsMenu(press);
    await tick();
    info[101] = end;
    await wait(60);
    assert.deepStrictEqual(p.toasts, [words]);
    assert.match(p.menu(), /data-subs-make>[^]*takes a few minutes/, 'back to state 1');
    await wait(60);
    assert.deepStrictEqual(p.toasts, [words], 'once');
    assert.ok(!p.toasts.join().includes('Temp'));
  }
});

test('the page: an id that is not a positive whole number is never put in a URL; a picture gets no row', async () => {
  for (const current of [{ key: 'k9', id: '101/../../x', filename: 'a.mp4', media_type: 'video' }, { key: 'k9', id: 1.5, filename: 'a.mp4', media_type: 'video' }, { key: 'k9', id: -3, filename: 'a.mp4', media_type: 'video' },
    { key: 'k9', id: 105, filename: 'a.jpg', media_type: 'image' }]) {
    const p = makePage({ info: { 101: { status: 'none', tracks: [] }, 105: { status: 'none', tracks: [] } }, current });
    await p.open();
    p.SC.subsMenu(press);
    await tick();
    clickRow(p, { subsMake: '' });
    await tick();
    assert.ok(!p.gets.some(u => u.includes('/subtitles/')), JSON.stringify(current));
    assert.deepStrictEqual(p.genPosts(), []);
    assert.ok(!p.menu().includes('data-subs-make'));
  }
});
