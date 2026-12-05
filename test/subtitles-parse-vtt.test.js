/**
 * parseVTT (lib/subtitles/generator.js): real subtitles parse exactly as
 * before, and a hostile block cannot hold the server. The parser runs on
 * text from outside Vault's own writer: Stage's subtitles (lib/stage/
 * engine.js), an edit saved from the editor (server/subtitle-routes.js),
 * the SRT download and the translation pipeline (lib/subtitles/service.js).
 */

const test = require('node:test');
const assert = require('node:assert');
const { parseVTT, toVTT } = require('../lib/subtitles/generator');

/** parseVTT as it was before its patterns were made linear: the reference for "unchanged". */
function parseVTTBefore(vtt) {
  const cues = [];
  const blocks = String(vtt).replace(/\r/g, '').split(/\n\n+/);
  for (const block of blocks) {
    const lines = block.split('\n').filter(Boolean);
    const timeIdx = lines.findIndex(l => l.includes('-->'));
    if (timeIdx === -1) continue;
    const m = lines[timeIdx].match(/([\d:.]+)\s*-->\s*([\d:.]+)/);
    if (!m) continue;
    let text = lines.slice(timeIdx + 1).join('\n');
    let voice = null;
    const vm = text.match(/^<v\s+([^>]+)>([\s\S]*?)(<\/v>)?$/);
    if (vm) { voice = vm[1].trim(); text = vm[2]; }
    const t = (x) => { const p = x.split(':').map(Number); return p.some(Number.isNaN) ? 0 : p.reduce((a, q) => a * 60 + q, 0); };
    cues.push({ start: t(m[1]), end: t(m[2]), text: text.replace(/<\/v>\s*$/, '').trim(), voice });
  }
  return cues;
}

const SAMPLE = [
  'WEBVTT',
  '',
  '1',
  '00:00:01.000 --> 00:00:04.500',
  '<v Speaker 1>Hello there.</v>',
  '',
  '2',
  '00:04.500 --> 00:06.000 align:start position:10% line:85%',
  '<v   Dr. Ana María  >Two lines,',
  'one cue.</v>',
  '',
  '3',
  '01:02:03.250-->01:02:05.000',
  'No voice tag, no number before it',
  '',
  '00:00:07.000 --> 00:00:08.000',
  '<v\tTab Name>tabbed</v>   ',
  '',
  '',
  '00:00:09.000   -->   00:00:10.000',
  '<v Speaker 2>unclosed tag',
  'and a <i>styled</i> line',
  '',
  'NOTE a comment block, no timing',
  '',
  '00:00:11.000 --> 00:00:12.000',
  '<v >empty name</v>',
  '',
  '00:00:13.000 --> 00:00:14.000',
  '<v  >spaces only</v>',
  '',
].join('\r\n');

test('parseVTT: real subtitles parse as before (voices with spaces, hour and no-hour times, cue settings, several lines)', () => {
  const cues = parseVTT(SAMPLE);
  assert.deepStrictEqual(cues, [
    { start: 1, end: 4.5, text: 'Hello there.', voice: 'Speaker 1' },
    { start: 4.5, end: 6, text: 'Two lines,\none cue.', voice: 'Dr. Ana María' },
    { start: 3723.25, end: 3725, text: 'No voice tag, no number before it', voice: null },
    { start: 7, end: 8, text: 'tabbed', voice: 'Tab Name' },
    { start: 9, end: 10, text: 'unclosed tag\nand a <i>styled</i> line', voice: 'Speaker 2' },
    { start: 11, end: 12, text: '<v >empty name', voice: null },
    { start: 13, end: 14, text: 'spaces only', voice: '' },
  ]);
  assert.deepStrictEqual(cues, parseVTTBefore(SAMPLE));
  // What Vault writes comes back the same way.
  const written = [{ start: 0.5, end: 2, text: 'one', voice: 'Speaker 1' }, { start: 3661, end: 3662.25, text: 'two\nlines' }];
  assert.deepStrictEqual(parseVTT(toVTT(written)), parseVTTBefore(toVTT(written)));
});

test('parseVTT: the same cues as before for thousands of small odd blocks (a fuzz over the characters the patterns care about)', () => {
  let seed = 12345;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) >>> 0; return seed % n; };
  const alphabet = ['<', 'v', ' ', '\t', '>', '/', '1', '0', ':', '.', '-', '-->', ' --> ', 'x', '\n', ' ', '</v>', '<v '];
  for (let i = 0; i < 20000; i++) {
    let block = '';
    const n = 1 + rnd(16);
    for (let k = 0; k < n; k++) block += alphabet[rnd(alphabet.length)];
    const vtt = rnd(2) ? `WEBVTT\n\n${block}` : `WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n${block}`;
    assert.deepStrictEqual(parseVTT(vtt), parseVTTBefore(vtt), JSON.stringify(vtt));
  }
});

const msOf = (fn) => { const t0 = process.hrtime.bigint(); fn(); return Number(process.hrtime.bigint() - t0) / 1e6; };

test('parseVTT: a voice tag opening on 400,000 spaces parses in well under a second', () => {
  const vtt = `WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n<v${' '.repeat(400000)}\n`;
  let cues;
  const ms = msOf(() => { cues = parseVTT(vtt); });
  assert.ok(ms < 500, `${ms} ms`);
  assert.strictEqual(cues.length, 1);
  assert.strictEqual(cues[0].voice, null, 'no closing >: not a voice tag');
  const named = `WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n<v${' '.repeat(400000)}Name>hi</v>\n`;
  assert.ok(msOf(() => { cues = parseVTT(named); }) < 500);
  assert.deepStrictEqual(cues.map(c => [c.voice, c.text]), [['Name', 'hi']]);
});

test('parseVTT: a 400,000-digit run where a timestamp belongs parses in well under a second', () => {
  for (const line of [`${'1'.repeat(400000)}x--> 00:00:02.000`, `${'1'.repeat(400000)} -->`, `${'1:'.repeat(200000)} --> x`, `${'1'.repeat(400000)}${' '.repeat(1000)}x-->`]) {
    let cues;
    const ms = msOf(() => { cues = parseVTT(`WEBVTT\n\n${line}\nhello\n`); });
    assert.ok(ms < 500, `${line.slice(0, 6)}... ${line.slice(-12)}: ${ms} ms`);
    assert.deepStrictEqual(cues, [], 'no timing read: the block is dropped');
  }
  // A long run that is a timing still reads as one (as before).
  const long = parseVTT(`WEBVTT\n\n${'0'.repeat(400000)}1.5 --> 00:00:02.000\nhi\n`);
  assert.deepStrictEqual(long.map(c => [c.start, c.end, c.text]), [[1.5, 2, 'hi']]);
});
