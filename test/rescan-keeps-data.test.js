/**
 * An AI rescan of a file that already has an analysis (commands/scan.js):
 * a failed one records the error and leaves the tags and description alone,
 * a good one replaces them and keeps a transcript it did not make itself.
 */

require('./helpers/no-real-lm');   // never the user's own LM Studio
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-rescan-keeps-'));
process.env.VAULT_DB = path.join(tmp, 'library.db');
process.env.VAULT_SETTINGS_FILE = path.join(tmp, 'settings.json');
process.env.VAULT_OFFLINE = '1';
delete process.env.VAULT_DB_PASSWORD;

const config = require('../config');
config.embeddings.enabled = false;
const db = require('../lib/database');
const processors = require('../lib/processors');
const { processFile } = require('../commands/scan');

let answer;
const real = processors.getProcessor;
test.before(() => {
  db.init();
  processors.getProcessor = () => ({ constructor: { type: 'fake' }, process: async () => answer, cleanup: async () => {} });
});
test.after(() => {
  processors.getProcessor = real;
  db.close();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
});

let n = 0;
function row(fields = {}) {
  const fp = path.join(tmp, `f${++n}.mp4`);
  fs.writeFileSync(fp, 'x');
  db.saveMedia({ filepath: fp, filename: path.basename(fp), mediaType: 'video', ...fields });
  return fp;
}
const get = (fp) => db.get().prepare('SELECT * FROM media WHERE filepath = ?').get(fp);
const scan = (fp) => processFile({ path: fp, name: path.basename(fp), mediaType: 'video' }, { reprocess: true, retryErrors: true });

test('a failed rescan keeps the tags and description, also when it fails twice', async () => {
  const fp = row({ tags: ['beach'], description: 'By the sea', themes: ['summer'], audioTranscription: 'hello' });
  answer = { success: false, error: 'Vision API error' };
  for (let i = 0; i < 2; i++) {
    const r = await scan(fp);
    assert.strictEqual(r.kept, true);
    const m = get(fp);
    assert.deepStrictEqual([m.tags, m.description, m.themes, m.audio_transcription, m.processing_error],
      ['["beach"]', 'By the sea', '["summer"]', 'hello', 'Vision API error']);
  }
});

test('a file with nothing to keep fails as before', async () => {
  const fp = row();
  answer = { success: false, error: 'Vision API error' };
  const r = await scan(fp);
  assert.ok(!r.kept);
  assert.strictEqual(get(fp).processing_error, 'Vision API error');
});

test('a good rescan replaces the tags and keeps the transcript made by Subtitles', async () => {
  const fp = row({ tags: ['beach'], description: 'By the sea', audioTranscription: 'hello' });
  answer = { success: true, metadata: { mediaType: 'video' }, content: {}, analysis: { tags: ['forest'], description: 'Among trees', themes: [], locations: [] } };
  assert.strictEqual((await scan(fp)).success, true);
  const m = get(fp);
  assert.deepStrictEqual([m.tags, m.description, m.audio_transcription, m.processing_error], ['["forest"]', 'Among trees', 'hello', null]);
});

test('a failed scan keeps a transcript that is all the row has', async () => {
  const fp = row({ audioTranscription: 'made by Subtitles', error: 'unscanned' });
  answer = { success: false, error: 'Vision API error' };
  assert.strictEqual((await scan(fp)).kept, true);
  assert.strictEqual(get(fp).audio_transcription, 'made by Subtitles');
});

test('whisper arriving clears the placeholder description, never a real one', async () => {
  const perr = require('../lib/processing-errors');
  const error = `${perr.WHISPER_MISSING_PREFIXES[0]} x`;
  const real = row({ tags: ['talk'], description: 'A podcast about cats', error, model: 'lm-studio' });
  const fake = row({ description: `Audio ${perr.AUDIO_PLACEHOLDER_SUFFIX}`, error, model: 'lm-studio' });
  const vt = require('../lib/video-transcriber');
  const was = vt.isFasterWhisperAvailable;
  vt.isFasterWhisperAvailable = () => true;
  try { await require('../lib/self-heal').run(); } finally { vt.isFasterWhisperAvailable = was; }
  assert.deepStrictEqual([get(real).description, get(real).model_used, get(real).processing_error], ['A podcast about cats', 'lm-studio', 'unscanned']);
  assert.deepStrictEqual([get(fake).description, get(fake).model_used, get(fake).processing_error], ['', null, 'unscanned']);
});

test('a row put back to unscanned with its analysis is scanned, not overwritten by a lookalike file', async () => {
  const fp = row({ tags: ['beach'], description: 'By the sea', error: 'unscanned' });
  assert.strictEqual(db.hasAnalysis(fp), true);
  assert.strictEqual(db.hasAnalysis(row()), false);
  const was = db.findDupeCandidate;
  const min = config.dupes.minSizeBytes;
  config.dupes.minSizeBytes = 0;
  db.findDupeCandidate = () => { throw new Error('looked for a lookalike'); };
  answer = { success: true, metadata: { mediaType: 'video' }, content: {}, analysis: { tags: ['forest'], description: 'Among trees', themes: [], locations: [] } };
  try { assert.strictEqual((await scan(fp)).success, true); } finally { db.findDupeCandidate = was; config.dupes.minSizeBytes = min; }
  assert.strictEqual(get(fp).description, 'Among trees');
});
