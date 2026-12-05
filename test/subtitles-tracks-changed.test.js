/**
 * Vault's subtitles say when a file's tracks change (repo.onTracksChanged), so
 * the file on mpv Stage picks them up without playing again (lib/stage/engine.js
 * subsChanged). Said once a track is whole: a run that finished, no speech, a
 * run undone, an edit, a removal, a fix, a restart mid-job, a file taken out of
 * the library. Never while a run is still writing a track. Vault off here; the
 * vault-on order (stored, plaintext gone, then said) is in
 * subtitles-partial-vault.test.js. Throwaway DBs and folders only; whisper, the
 * translator and diarization are stubs.
 */

require('./helpers/no-real-lm');   // never the user's own LM Studio
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-subschanged-'));
process.env.VAULT_DB = path.join(tmp, 'library.db');
process.env.VAULT_SETTINGS_FILE = path.join(tmp, 'settings.json');
process.env.VAULT_THUMBS = path.join(tmp, 'thumbs');
process.env.VAULT_TEMP = path.join(tmp, 'temp');
process.env.VAULT_TEMP_AUDIO = path.join(tmp, 'temp_audio');
process.env.VAULT_SUBS = path.join(tmp, 'subs');
process.env.VAULT_SECURE_ASSETS = path.join(tmp, 'secure_assets.db');
process.env.VAULT_OFFLINE = '1';
delete process.env.VAULT_DB_PASSWORD;

const config = require('../config');
config.subtitles = { ...(config.subtitles || {}), idleUnloadMinutes: 0, diarize: false };
const db = require('../lib/database');
const transcriber = require('../lib/video-transcriber');
const translator = require('../lib/subtitles/translator');
const subsRepo = require('../lib/subtitles/repo');
const subs = require('../lib/subtitles/service');

const EN = 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nan edited line\n';

test.before(() => { db.init(); });
test.after(() => {
  try { db.close(); } catch {}
  fs.rmSync(tmp, { recursive: true, force: true });
});

let n = 0;
function newMedia() {
  n += 1;
  const fp = path.join(tmp, `clip${n}.mp4`);
  fs.writeFileSync(fp, 'x');
  return Number(db.get().prepare("INSERT INTO media (filepath, filename, media_type, duration_seconds) VALUES (?, ?, 'video', 60)")
    .run(fp, `clip${n}.mp4`).lastInsertRowid);
}

/** What the listeners hear, with each track's text as a reader gets it at that moment. */
function listen() {
  const got = [];
  const stop = subsRepo.onTracksChanged((id, langs) => {
    const text = {};
    for (const l of langs || []) text[l] = subsRepo.readTrackText(id, l);
    got.push({ id, langs, text });
  });
  return { got, stop };
}

function stubPipeline({ stream, transcribe = null }) {
  const real = {
    hasAudioStream: transcriber.hasAudioStream, extractAudio: transcriber.extractAudio,
    stream: transcriber.transcribeSubtitlesStream, transcribe: transcriber.transcribeSubtitles, translate: translator.translateLines,
  };
  transcriber.hasAudioStream = async () => true;
  transcriber.extractAudio = async (_fp, dir) => { const a = path.join(dir, 'a.wav'); fs.writeFileSync(a, 'wav'); return a; };
  if (stream) transcriber.transcribeSubtitlesStream = stream;
  if (transcribe) transcriber.transcribeSubtitles = transcribe;
  translator.translateLines = async (texts) => texts.map(t => `EN ${t}`);
  return () => {
    Object.assign(transcriber, { hasAudioStream: real.hasAudioStream, extractAudio: real.extractAudio, transcribeSubtitlesStream: real.stream, transcribeSubtitles: real.transcribe });
    translator.translateLines = real.translate;
  };
}

test('a run that finishes says so once, after both tracks are whole; nothing while they are written', async () => {
  const id = newMedia();
  const { got, stop } = listen();
  const restore = stubPipeline({
    stream: async (_a, cb) => {
      cb.onStart({ language: 'ja', duration: 60 });
      cb.onSegment({ start: 0, end: 2, text: 'こんにちは', words: [] });
      await new Promise(r => setImmediate(r));
      cb.onSegment({ start: 3, end: 5, text: 'さようなら', words: [] });
      assert.deepStrictEqual(got, [], 'nothing said while the tracks are written');
    },
  });
  try {
    const res = await subs.generateForMedia(db.getById(id), {});
    assert.deepStrictEqual(res.tracks, ['ja', 'en']);
  } finally { restore(); stop(); }
  assert.deepStrictEqual(got.map(g => [g.id, g.langs]), [[id, ['ja', 'en']]]);
  assert.match(got[0].text.ja, /こんにちは[\s\S]*さようなら/, 'the original whole when said');
  assert.match(got[0].text.en, /EN こんにちは[\s\S]*EN さようなら/, 'the translation whole when said');
});

test('no speech: the tracks it opened go, and that is said', async () => {
  const id = newMedia();
  const { got, stop } = listen();
  const restore = stubPipeline({ stream: async (_a, cb) => { cb.onStart({ language: 'ja', duration: 60 }); } });
  try {
    const res = await subs.generateForMedia(db.getById(id), {});
    assert.strictEqual(res.noSpeech, true);
  } finally { restore(); stop(); }
  assert.deepStrictEqual(got.map(g => [g.id, g.langs]), [[id, ['ja']], [id, ['en']]]);
  assert.deepStrictEqual(subsRepo.listTracks(id), []);
});

test('a run that fails: what it opened is undone, and that is said once it is', async () => {
  const id = newMedia();
  const { got, stop } = listen();
  const restore = stubPipeline({
    stream: async (_a, cb) => {
      cb.onStart({ language: 'ja', duration: 60 });
      cb.onSegment({ start: 0, end: 2, text: 'こんにちは', words: [] });
      assert.deepStrictEqual(got, []);
      throw new Error('Whisper server closed');
    },
  });
  try {
    await assert.rejects(subs.generateForMedia(db.getById(id), {}), /Whisper server closed/);
  } finally { restore(); stop(); }
  assert.ok(got.length >= 1);
  assert.deepStrictEqual(got.at(-1).langs, ['ja', 'en'], 'the undo as a whole');
  assert.ok(got.every(g => g.id === id && Object.values(g.text).every(t => t === null)), 'the half-written tracks were gone when said');
  assert.deepStrictEqual(subsRepo.listTracks(id), []);
});

test('an edit, a removal, a fix, a restart mid-job and a file taken out of the library are each said; a listener that throws stops none of them', async () => {
  const id = newMedia();
  const { got, stop } = listen();
  const bad = subsRepo.onTracksChanged(() => { throw new Error('a listener that breaks'); });
  try {
    // The sidebar editor's save (PUT /api/media/:id/subtitles) and a new track.
    assert.ok(subsRepo.putTrack(id, 'en', 'original', EN), 'saved all the same');
    assert.deepStrictEqual(got.map(g => [g.id, g.langs]), [[id, ['en']]]);
    assert.strictEqual(got[0].text.en, EN);
    // A removal (DELETE /api/media/:id/subtitles, and Rescan all's fresh start): said; one that removes nothing is not.
    got.length = 0;
    assert.ok(subsRepo.deleteTrack(id, 'en'));
    assert.strictEqual(subsRepo.deleteTrack(id, 'en'), null);
    assert.deepStrictEqual(got.map(g => [g.id, g.langs, g.text.en]), [[id, ['en'], null]]);
    // Fix here (patchWindow): said once both tracks are merged.
    subsRepo.putTrack(id, 'ja', 'original', 'WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nまえ\n\n00:00:30.000 --> 00:00:32.000\nあと\n');
    subsRepo.putTrack(id, 'en', 'translated', 'WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nbefore\n\n00:00:30.000 --> 00:00:32.000\nafter\n');
    got.length = 0;
    const restore = stubPipeline({ transcribe: async () => ({ segments: [{ start: 0, end: 2, text: 'なおした', words: [] }] }) });
    try {
      const out = await subs.patchWindow(db.getById(id), 30, 10);
      assert.ok(out.patched >= 1);
    } finally { restore(); }
    assert.deepStrictEqual(got.map(g => [g.id, g.langs]), [[id, ['ja', 'en']]]);
    assert.match(got[0].text.ja, /なおした/);
    assert.match(got[0].text.en, /EN なおした/);
    // A restart mid-job (failStaleJobs): the track the run opened goes, and that is said.
    subsRepo.registerTrack(id, 'fr', 'original');
    fs.writeFileSync(subsRepo.trackPath(id, 'fr'), 'WEBVTT\n\n00:00.000 --> 00:01.000\nhalf');
    const job = subsRepo.createJob(id);
    subsRepo.updateJob(job.id, { status: 'transcribing', opened_tracks: JSON.stringify([{ lang: 'fr', prev: null }]) });
    got.length = 0;
    subsRepo.failStaleJobs();
    assert.deepStrictEqual(got.at(-1) && [got.at(-1).id, got.at(-1).langs], [id, ['fr']]);
    assert.strictEqual(subsRepo.getTrack(id, 'fr'), undefined);
    // The file taken out of the library (database.deleteRecords -> cleanupForMedia): every track, said as any.
    got.length = 0;
    subsRepo.cleanupForMedia(db.get(), id);
    assert.deepStrictEqual(got.map(g => [g.id, g.langs]), [[id, null]]);
    // Nothing to clean: nothing said.
    got.length = 0;
    subsRepo.cleanupForMedia(db.get(), id);
    assert.deepStrictEqual(got, []);
  } finally { stop(); bad(); }
  // Stopped listening: nothing more heard.
  subsRepo.putTrack(id, 'en', 'original', EN);
  assert.deepStrictEqual(got, []);
});

test('what is said is only ever a media id and track keys a file name can hold', () => {
  const heard = [];
  const stop = subsRepo.onTracksChanged((id, langs) => heard.push([id, langs]));
  try {
    subsRepo.tracksChanged(0, null);
    subsRepo.tracksChanged(-3, ['en']);
    subsRepo.tracksChanged('5', ['en']);
    subsRepo.tracksChanged(5, ['../../x', 'en/..', '']);
    subsRepo.tracksChanged(5, ['en', 'en', '../x', 'pt-br']);
    subsRepo.tracksChanged(5, 'en');
  } finally { stop(); }
  assert.deepStrictEqual(heard, [[5, ['en', 'pt-br']], [5, null]]);
  assert.strictEqual(typeof subsRepo.onTracksChanged('not a function'), 'function', 'nothing to stop, no throw');
});
