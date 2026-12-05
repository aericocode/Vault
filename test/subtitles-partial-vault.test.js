/**
 * Vault on: a subtitle run that never finishes gives back exactly what was
 * there before. A run that detected another language re-registers "en" as its
 * translation while it streams; if it then fails, the earlier finished English
 * track must keep its encrypted copy AND its "original" kind, or "Fix here"
 * loses the original track. Same after a restart mid-job (failStaleJobs).
 * Throwaway DBs and folders only; transcription and diarization are stubs.
 */

require('./helpers/no-real-lm');   // never the user's own LM Studio
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-subsvault-'));
process.env.VAULT_DB = path.join(tmp, 'library.db');
process.env.VAULT_SETTINGS_FILE = path.join(tmp, 'settings.json');
process.env.VAULT_THUMBS = path.join(tmp, 'thumbs');
process.env.VAULT_TEMP = path.join(tmp, 'temp');
process.env.VAULT_TEMP_AUDIO = path.join(tmp, 'temp_audio');
process.env.VAULT_SECURE_ASSETS = path.join(tmp, 'secure_assets.db');
process.env.VAULT_OFFLINE = '1';
delete process.env.VAULT_DB_PASSWORD;
delete process.env.VAULT_SUBS;

const config = require('../config');
config.subtitles = { ...(config.subtitles || {}), idleUnloadMinutes: 0 };
const db = require('../lib/database');
const secureAssets = require('../lib/secure-assets');
const transcriber = require('../lib/video-transcriber');
const diarizer = require('../lib/subtitles/diarizer');
const subsRepo = require('../lib/subtitles/repo');
const subs = require('../lib/subtitles/service');

const PASS = 'subs-vault-test-pass';
const EN = 'WEBVTT\n\n00:00.000 --> 00:01.000\nthe finished english line';
let mediaId;

test.before(() => {
  db.init();
  mediaId = Number(db.get().prepare("INSERT INTO media (filepath, filename, media_type, duration_seconds) VALUES (?, 'j.mp4', 'video', 60)")
    .run(path.join(tmp, 'j.mp4')).lastInsertRowid);
  fs.writeFileSync(path.join(tmp, 'j.mp4'), 'x');
  secureAssets.init(PASS);
});

test.after(() => {
  try { secureAssets.close(); } catch {}
  secureAssets.init(null);
  try { db.close(); } catch {}
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('a failed run that found Japanese leaves the finished English track as it was (copy and kind)', async () => {
  subsRepo.putTrack(mediaId, 'en', 'original', EN);
  const real = {
    hasAudioStream: transcriber.hasAudioStream, extractAudio: transcriber.extractAudio,
    stream: transcriber.transcribeSubtitlesStream, diarize: diarizer.diarize,
  };
  transcriber.hasAudioStream = async () => true;
  transcriber.extractAudio = async (_fp, dir) => { const a = path.join(dir, 'a.wav'); fs.writeFileSync(a, 'wav'); return a; };
  transcriber.transcribeSubtitlesStream = async (_a, cb) => {
    cb.onStart({ language: 'ja', duration: 60 });
    assert.strictEqual(subsRepo.getTrack(mediaId, 'en').kind, 'translated', 'the run re-registered en as its translation');
    cb.onSegment({ start: 0, end: 2, text: 'こんにちは', words: [] });
    throw new Error('Whisper server closed');
  };
  diarizer.diarize = async () => null;
  let opened;
  // Said once undone (repo.onTracksChanged, the file on Stage): what a reader gets then.
  const heard = [];
  const stop = subsRepo.onTracksChanged((id, langs) => heard.push({
    id, langs, en: subsRepo.readTrackText(id, 'en'), ja: subsRepo.getTrack(id, 'ja'), jaCopy: fs.existsSync(subsRepo.trackPath(id, 'ja')),
  }));
  try {
    await assert.rejects(subs.generateForMedia(db.getById(mediaId), { onTracksOpened: (o) => { opened = o; } }), /Whisper server closed/);
  } finally {
    stop();
    Object.assign(transcriber, { hasAudioStream: real.hasAudioStream, extractAudio: real.extractAudio, transcribeSubtitlesStream: real.stream });
    diarizer.diarize = real.diarize;
  }
  assert.deepStrictEqual(heard.map(h => [h.id, h.langs]), [[mediaId, ['ja', 'en']]], 'said once, as a whole');
  assert.deepStrictEqual([heard[0].en, heard[0].ja, heard[0].jaCopy], [EN, undefined, false], 'the finished English and no half-written Japanese when said');
  assert.deepStrictEqual(opened.map(o => o.lang), ['ja', 'en']);
  const en = subsRepo.getTrack(mediaId, 'en');
  assert.strictEqual(en.kind, 'original', 'kind restored');
  assert.strictEqual(subsRepo.readTrackText(mediaId, 'en'), EN, 'finished text intact');
  assert.strictEqual(subsRepo.getTrack(mediaId, 'ja'), undefined, 'the unfinished ja track is gone');
  assert.ok(!fs.existsSync(subsRepo.trackPath(mediaId, 'ja')), 'no plaintext working copy left');
  subsRepo.dropWorkingCopy(mediaId, 'en');
});

test('a run that finishes (vault on) is said once both tracks are stored and no plaintext copy is left', async () => {
  const id = Number(db.get().prepare("INSERT INTO media (filepath, filename, media_type, duration_seconds) VALUES (?, 'k.mp4', 'video', 60)")
    .run(path.join(tmp, 'k.mp4')).lastInsertRowid);
  fs.writeFileSync(path.join(tmp, 'k.mp4'), 'x');
  const translator = require('../lib/subtitles/translator');
  const real = {
    hasAudioStream: transcriber.hasAudioStream, extractAudio: transcriber.extractAudio,
    stream: transcriber.transcribeSubtitlesStream, diarize: diarizer.diarize, translate: translator.translateLines,
  };
  transcriber.hasAudioStream = async () => true;
  transcriber.extractAudio = async (_fp, dir) => { const a = path.join(dir, 'a.wav'); fs.writeFileSync(a, 'wav'); return a; };
  const heard = [];
  transcriber.transcribeSubtitlesStream = async (_a, cb) => {
    cb.onStart({ language: 'ja', duration: 60 });
    cb.onSegment({ start: 0, end: 2, text: 'こんにちは', words: [] });
    assert.deepStrictEqual(heard, [], 'nothing said while the tracks are written');
  };
  diarizer.diarize = async () => null;
  translator.translateLines = async (texts) => texts.map(t => `EN ${t}`);
  const stop = subsRepo.onTracksChanged((mid, langs) => heard.push({
    mid, langs,
    copies: ['ja', 'en'].map(l => fs.existsSync(subsRepo.trackPath(mid, l))),
    stored: ['ja', 'en'].map(l => secureAssets.has(mid, 'subtitle', l)),
    text: ['ja', 'en'].map(l => subsRepo.readTrackText(mid, l)),
  }));
  try {
    await subs.generateForMedia(db.getById(id), {});
  } finally {
    stop();
    Object.assign(transcriber, { hasAudioStream: real.hasAudioStream, extractAudio: real.extractAudio, transcribeSubtitlesStream: real.stream });
    diarizer.diarize = real.diarize;
    translator.translateLines = real.translate;
  }
  assert.deepStrictEqual(heard.map(h => [h.mid, h.langs, h.copies, h.stored]), [[id, ['ja', 'en'], [false, false], [true, true]]]);
  assert.match(heard[0].text[0], /こんにちは/);
  assert.match(heard[0].text[1], /EN こんにちは/);
});

test('restart mid-job (vault on): the finished English track gets its kind back, the unfinished one goes', () => {
  const prev = subsRepo.getTrack(mediaId, 'en');
  assert.strictEqual(prev.kind, 'original');
  subsRepo.registerTrack(mediaId, 'ja', 'original');
  fs.writeFileSync(subsRepo.trackPath(mediaId, 'ja'), 'WEBVTT\n\n00:00.000 --> 00:01.000\nhalf');
  subsRepo.registerTrack(mediaId, 'en', 'translated');
  const job = subsRepo.createJob(mediaId);
  subsRepo.updateJob(job.id, { status: 'translating', opened_tracks: JSON.stringify([{ lang: 'ja', prev: null }, { lang: 'en', prev }]) });

  subsRepo.failStaleJobs();

  assert.strictEqual(subsRepo.getJob(job.id).status, 'error');
  assert.strictEqual(subsRepo.getTrack(mediaId, 'en').kind, 'original');
  assert.strictEqual(subsRepo.readTrackText(mediaId, 'en'), EN);
  assert.strictEqual(subsRepo.getTrack(mediaId, 'ja'), undefined);
  assert.ok(!fs.existsSync(subsRepo.trackPath(mediaId, 'ja')));
});
