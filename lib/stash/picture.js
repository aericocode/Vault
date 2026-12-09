/**
 * Pictures from a Stash library, looked at before ffmpeg sees them.
 *
 * A picture in a Stash library (or a backup someone handed over) is bytes
 * anyone could have written. ffmpeg is already pinned to the format the
 * bytes start like (frames.decodeImageBuffer: jpeg_pipe, png_pipe or
 * webp_pipe, pipe protocol only), but it decodes the whole frame before it
 * scales it down: a 50 MB PNG of one colour can say 40,000 x 40,000 pixels
 * and need gigabytes of memory to decode. So the size the picture says it
 * is, read from its own header, must be one a person or studio picture can
 * be (MAX_SIDE a side, MAX_PIXELS in all), or the picture is not used.
 *
 * Only the header is read here, never the picture: JPEG frame headers (every
 * one, also after the first scan), PNG IHDR, WebP VP8 / VP8L frames.
 */

'use strict';

const MAX_SIDE = 16384;
const MAX_PIXELS = 40 * 1000 * 1000;
// ffmpeg is stopped after this long on one picture from Stash, which then
// counts as unreadable (a picture of the sizes above decodes in well under a second).
const DECODE = { timeoutMs: 20000 };

const isJpeg = (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
const isPng = (b) => b.length >= 24 && b.readUInt32BE(0) === 0x89504e47 && b.readUInt32BE(4) === 0x0d0a1a0a;
const isWebp = (b) => b.length >= 16 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP';

// Start of frame markers (C4 DHT, C8 JPG and CC DAC are not frames).
const SOF = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

/**
 * Every frame size a JPEG may declare. ffmpeg's JPEG decoder finds markers
 * by looking for the next FF byte after each segment it reads, not always
 * by the segment's declared length, so a frame header can hide where a
 * length walk would skip it. So every FF + start-of-frame pair in the file
 * counts, except inside APPn and COM segments before the first scan (EXIF,
 * ICC, XMP, an embedded thumbnail: ffmpeg skips those whole, and their
 * bytes would look like frame headers by chance). In the coded data an FF is
 * always followed by 00, a restart or a real marker, so nothing there is
 * taken by mistake. A frame header cut off by the end of the file: unusable.
 */
function jpegSizes(b) {
  const skip = [];
  let i = 2;
  while (i + 4 <= b.length && b[i] === 0xff) {
    let m = b[i + 1];
    while (m === 0xff && i + 2 < b.length) { i++; m = b[i + 1]; }   // fill bytes
    if (m === 0xda || m === 0xd9) break;                 // first scan, end of image
    if (m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
    if (i + 4 > b.length) break;
    const len = b.readUInt16BE(i + 2);
    if (len < 2) break;
    if ((m >= 0xe0 && m <= 0xef) || m === 0xfe) skip.push([i + 4, i + 2 + len]);
    i += 2 + len;
  }
  const out = [];
  let s = 0;
  for (let k = 0; k + 1 < b.length; k++) {
    while (s < skip.length && k >= skip[s][1]) s++;
    if (s < skip.length && k >= skip[s][0]) { k = skip[s][1] - 1; continue; }
    if (b[k] !== 0xff || !SOF.has(b[k + 1])) continue;
    if (k + 9 > b.length) return null;
    out.push({ height: b.readUInt16BE(k + 5), width: b.readUInt16BE(k + 7) });
  }
  return out;
}

function pngSizes(b) {
  if (b.toString('latin1', 12, 16) !== 'IHDR') return null;
  return [{ width: b.readUInt32BE(16), height: b.readUInt32BE(20) }];
}

/** The VP8 / VP8L frames of a WebP (top-level chunks; ffmpeg reads no animation). */
function webpSizes(b) {
  const out = [];
  let i = 12;
  while (i + 8 <= b.length) {
    const id = b.toString('latin1', i, i + 4);
    const size = b.readUInt32LE(i + 4);
    const d = i + 8;
    if (id === 'VP8 ' && d + 10 <= b.length) {
      out.push({ width: b.readUInt16LE(d + 6) & 0x3fff, height: b.readUInt16LE(d + 8) & 0x3fff });
    } else if (id === 'VP8L' && d + 5 <= b.length) {
      const bits = b.readUInt32LE(d + 1);
      out.push({ width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 });
    } else if (id === 'VP8X' && d + 10 <= b.length) {
      out.push({ width: b.readUIntLE(d + 4, 3) + 1, height: b.readUIntLE(d + 7, 3) + 1 });
    }
    i = d + size + (size & 1);
  }
  return out;
}

/**
 * Every size the picture says it has, or null when its header cannot be read.
 * @returns {{ format: 'jpeg'|'png'|'webp', sizes: Array<{ width, height }> } | null}
 */
function pictureSizes(buf) {
  if (!Buffer.isBuffer(buf)) return null;
  let format = null;
  let sizes = null;
  try {
    if (isJpeg(buf)) { format = 'jpeg'; sizes = jpegSizes(buf); } else if (isPng(buf)) { format = 'png'; sizes = pngSizes(buf); } else if (isWebp(buf)) { format = 'webp'; sizes = webpSizes(buf); }
  } catch {
    return null;
  }
  return format && sizes && sizes.length ? { format, sizes } : null;
}

/**
 * The format to pin ffmpeg to, when the picture is one Vault decodes: JPEG,
 * PNG or WebP whose every declared size is at most MAX_SIDE a side and
 * MAX_PIXELS in all, and at least 1 x 1. null: not used.
 */
function usableFormat(buf) {
  const got = pictureSizes(buf);
  if (!got) return null;
  for (const { width, height } of got.sizes) {
    if (!(width >= 1 && height >= 1) || width > MAX_SIDE || height > MAX_SIDE || width * height > MAX_PIXELS) return null;
  }
  return got.format;
}

module.exports = { usableFormat, pictureSizes, MAX_SIDE, MAX_PIXELS, DECODE };
