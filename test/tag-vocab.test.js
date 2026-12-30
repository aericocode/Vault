/**
 * The scan's vocabulary on its way to the model: the prompt text
 * (config/prompts.js), the processor that hands it on, the three places a
 * scan starts from (the import queue, the one-file rescan, the command
 * line), and the room it takes in the request (lib/token-budget.js).
 */

require('./helpers/no-real-lm');   // never the user's own LM Studio
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const prompts = require('../config/prompts');
const budget = require('../lib/token-budget');
const tidy = require('../lib/tag-tidy');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const VOCAB = Array.from({ length: 60 }, (_, i) => `library tag ${i}`);

test('the prompt asks for 15 short tags and to reuse the list, for a video, a picture and a gif', () => {
  assert.strictEqual(prompts.LIMITS.tags, 15);
  for (const type of ['video', 'image', 'gif']) {
    for (const structured of [true, false]) {
      const p = prompts.getPrompt(type, 'f.bin', { tagVocab: ['outdoor', 'beach', 'long hair'], themeVocab: ['summer'], structured });
      const line = p.split('\n').find(l => l.startsWith('- tags:'));
      assert.match(line, /up to 15 short tags/);
      assert.match(line, /singular, lowercase/);
      assert.match(line, /Reuse a tag from this list when it clearly fits: outdoor, beach, long hair\./);
      assert.match(line, /Add a new tag only when none of them fits/);
      assert.match(line, /Do not copy the list/);
      assert.match(p, /Prefer reusing an existing theme from this list when it fits: summer\./);
    }
    assert.strictEqual(prompts.responseFormat(type, {}).json_schema.schema.properties.tags.maxItems, 15);
  }
});

test('no list, or an empty library: the prompt still works', () => {
  for (const opts of [{}, { tagVocab: [] }, { tagVocab: null }, { tagVocab: 'outdoor' }]) {
    const line = prompts.getPrompt('video', 'v.mp4', opts).split('\n').find(l => l.startsWith('- tags:'));
    assert.match(line, /up to 15 short tags/);
    assert.doesNotMatch(line, /Reuse a tag/);
  }
  const starter = prompts.getPrompt('image', 'i.jpg', { tagVocab: tidy.STARTER });
  assert.ok(starter.includes(tidy.STARTER.slice(0, 3).join(', ')));
});

test('the list in the prompt is bounded whatever it is handed', () => {
  const huge = Array.from({ length: 5000 }, (_, i) => `tag number ${i}`);
  const odd = ['ok', 5, null, 'x'.repeat(500), 'line\nbreak', 'quo"te', '  ', 'ok'];
  const line = prompts.getPrompt('video', 'v.mp4', { tagVocab: huge }).split('\n').find(l => l.startsWith('- tags:'));
  assert.ok(line.includes('tag number 59') && !line.includes('tag number 60,') && !line.includes('tag number 61'));
  const line2 = prompts.getPrompt('video', 'v.mp4', { tagVocab: odd }).split('\n').find(l => l.startsWith('- tags:'));
  assert.match(line2, /fits: ok, line break, quo te\. Add/);
  assert.strictEqual(prompts.getPrompt('video', 'v.mp4', { tagVocab: odd }).split('\n').filter(l => l.startsWith('- tags:')).length, 1);
});

test('the budget sees the longer text: fewer tokens are left, and the prompt stays small', () => {
  const bare = prompts.getPrompt('video', 'v.mp4', { structured: true });
  const full = prompts.getPrompt('video', 'v.mp4', { structured: true, tagVocab: VOCAB, themeVocab: VOCAB });
  assert.ok(full.length > bare.length + 1000);
  assert.ok(full.length - bare.length < 3000, `the two lists add ${full.length - bare.length} characters`);
  assert.ok(budget.textTokens(full.length) > budget.textTokens(bare.length));
  const plan = (text) => budget.plan({ key: 'test-model', context: 4096, textChars: text.length, available: 40, minFrames: 1, frameWidth: 448, frameHeight: 448 });
  const a = plan(bare);
  const b = plan(full);
  assert.ok(b.frames <= a.frames, 'a longer prompt never gets more pictures');
  assert.ok(b.frames >= 1, 'and a small context still fits the request');
});

test('the processor hands both lists on, for every kind it reads', async () => {
  const visionApi = require('../lib/vision-api');
  const VideoProcessor = require('../lib/processors/video-processor');
  const real = visionApi.analyze;
  const seen = [];
  visionApi.analyze = async (frames, filename, mediaType, options) => { seen.push([mediaType, options]); return {}; };
  try {
    const p = new VideoProcessor();
    for (const name of ['a.mp4', 'b.jpg', 'c.gif']) {
      await p.analyze({ frames: ['x.jpg'] }, name, { tagVocab: ['outdoor'], themeVocab: ['summer'] });
    }
    await p.analyze({ frames: ['x.jpg'] }, 'd.mp4', {});
  } finally {
    visionApi.analyze = real;
  }
  assert.deepStrictEqual(seen.map(s => s[0]), ['video', 'image', 'gif', 'video']);
  for (const s of seen.slice(0, 3)) assert.deepStrictEqual(s[1], { themeVocab: ['summer'], tagVocab: ['outdoor'] });
  assert.deepStrictEqual(seen[3][1], {});
});

test('the queue, the one-file rescan and the command line all pass the vocabulary', () => {
  const lf = (s) => s.replace(/\r\n/g, '\n');
  assert.match(lf(read('lib/import-queue.js')), /\{ reprocess: true, retryErrors: true, \.\.\.require\('\.\/tag-tidy'\)\.scanVocab\(database\.get\(\)\) \}/);
  assert.match(lf(read('server/index.js')), /\{ reprocess: true, retryErrors: true, \.\.\.require\('\.\.\/lib\/tag-tidy'\)\.scanVocab\(db\.get\(\)\) \}/);
  const cli = lf(read('commands/scan.js'));
  assert.match(cli, /require\('\.\.\/lib\/tag-tidy'\)\.vocabNow\(db\.get\(\)\)/);
  assert.match(cli, /processFile\(file, \{ reprocess, retryErrors, transcribeVideo, themeVocab, tagVocab \}\)/);
  // No scan is started with the two options alone any more.
  for (const f of ['lib/import-queue.js', 'server/index.js']) {
    assert.doesNotMatch(lf(read(f)), /\{ reprocess: true, retryErrors: true \}/, f);
  }
  const v = tidy.scanVocab({ prepare() { throw new Error('closed'); } });
  assert.deepStrictEqual(v, { tagVocab: tidy.STARTER, themeVocab: [] });
});
