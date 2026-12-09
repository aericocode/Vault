/**
 * lib/faces/frames.js decodeImageBuffer is pinned (PEOPLE_PACK_SECURITY
 * section 3, as built 2026-12-05): ffmpeg is told the demuxer (jpeg_pipe by
 * default, png_pipe / webp_pipe when a caller names them) and may open no
 * protocol but the pipe. Bytes that do not start like the named format are
 * refused before ffmpeg starts; bytes that do but are something else (a
 * playlist behind a JPEG start) are refused by ffmpeg, never followed.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const frames = require('../lib/faces/frames');
const { encodeJpeg } = require('../lib/faces/jpeg');
const locate = require('../lib/ffmpeg-locate');

const FF = locate.resolve('ffmpeg');
const noFfmpeg = spawnSync(FF, ['-version'], { windowsHide: true }).status !== 0;

function solid(w, h, rgb) {
  const data = new Uint8Array(w * h * 3);
  for (let i = 0; i < w * h; i++) data.set(rgb, i * 3);
  return { width: w, height: h, data };
}
function ffImage(codec, extra = []) {
  const r = spawnSync(FF, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=0x20C040:s=24x12', '-frames:v', '1',
    ...extra, '-f', 'image2pipe', '-c:v', codec, 'pipe:1'], { windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  assert.strictEqual(r.status, 0, String(r.stderr));
  return r.stdout;
}
const refused = (p) => assert.rejects(p, (e) => e.code === 'FRAME_DECODE_FAILED');

test('the decoder arguments name the demuxer and allow only the pipe protocol', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'faces', 'frames.js'), 'utf8');
  const body = src.slice(src.indexOf('function decodeImageBuffer'), src.indexOf('/** One video frame at timeS'));
  assert.match(body, /'-protocol_whitelist', 'pipe', '-f', pin\.demuxer,\s*'-i', 'pipe:0'/);
  assert.deepStrictEqual(Object.fromEntries(Object.entries(frames.PIPE_FORMATS).map(([k, v]) => [k, v.demuxer])),
    { jpeg: 'jpeg_pipe', png: 'png_pipe', webp: 'webp_pipe' });
  // Studio covers pass the format their bytes start like; nothing else calls it with another format.
  const studios = fs.readFileSync(path.join(__dirname, '..', 'lib', 'studios.js'), 'utf8');
  assert.match(studios, /sniffBufferFormat\(buf\)/);
  // timeoutMs is 0 (no limit) unless Import from Stash names one (lib/stash/apply.js).
  assert.match(studios, /decodeImageBuffer\(buf, \{ maxSide: COVER_SIDE, format, timeoutMs \}\)/);
});

test('sniffing: JPEG, PNG and WebP by their first bytes, anything else none', () => {
  assert.strictEqual(frames.sniffBufferFormat(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'jpeg');
  assert.strictEqual(frames.sniffBufferFormat(Buffer.from('89504e470d0a1a0a0000', 'hex')), 'png');
  assert.strictEqual(frames.sniffBufferFormat(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 ')])), 'webp');
  assert.strictEqual(frames.sniffBufferFormat(Buffer.from('#EXTM3U\n')), null);
  assert.strictEqual(frames.sniffBufferFormat(Buffer.from('GIF89a')), null);
  assert.strictEqual(frames.sniffBufferFormat(Buffer.alloc(0)), null);
});

test('refused before ffmpeg runs: not the named format, an unknown format, not a buffer', async () => {
  const jpeg = encodeJpeg(solid(16, 16, [10, 20, 30]));
  await refused(frames.decodeImageBuffer(Buffer.from('#EXTM3U\n#EXTINF:1,\nfile:///etc/passwd\n#EXT-X-ENDLIST\n')));
  await refused(frames.decodeImageBuffer(jpeg, { format: 'png' }));
  await refused(frames.decodeImageBuffer(jpeg, { format: 'hls' }));
  await refused(frames.decodeImageBuffer(jpeg, { format: '__proto__' }));
  await refused(frames.decodeImageBuffer(new Uint8Array(jpeg)));   // only a Buffer
});

test('JPEG by default, PNG and WebP only when named; a PNG is not read as a JPEG', { skip: noFfmpeg }, async () => {
  const f = await frames.decodeImageBuffer(encodeJpeg(solid(40, 20, [200, 40, 40])));
  assert.deepStrictEqual([f.width, f.height], [40, 20]);
  assert.ok(f.data[0] > 180 && f.data[1] < 70);
  const png = ffImage('png');
  const p = await frames.decodeImageBuffer(png, { format: 'png' });
  assert.deepStrictEqual([p.width, p.height], [24, 12]);
  await refused(frames.decodeImageBuffer(png));
  const webp = spawnSync(FF, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=24x12', '-frames:v', '1', '-c:v', 'libwebp', '-f', 'webp', 'pipe:1'], { windowsHide: true });
  if (webp.status === 0 && webp.stdout.length) {
    const w = await frames.decodeImageBuffer(webp.stdout, { format: 'webp' });
    assert.deepStrictEqual([w.width, w.height], [24, 12]);
  }
});

test('a playlist behind a JPEG start is refused by ffmpeg and opens nothing', { skip: noFfmpeg }, async () => {
  const marker = path.join(require('node:os').tmpdir(), `vault-pin-${process.pid}-never-read.txt`);
  const playlist = Buffer.from(`#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\nfile:${marker}\nhttp://127.0.0.1:9/x.ts\n#EXT-X-ENDLIST\n`);
  await refused(frames.decodeImageBuffer(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), playlist])));
  // An ffconcat list too.
  await refused(frames.decodeImageBuffer(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from(`ffconcat version 1.0\nfile '${marker}'\n`)])));
  assert.ok(!fs.existsSync(marker));
});
