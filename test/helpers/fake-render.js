/**
 * A stand-in for ffmpeg in thumbnail tests (thumbnails._setRenderer).
 *
 * lib/thumbnails.js asks for a picture in one of two ways: over the pipe (the
 * renderer answers the bytes; memory and the encrypted store) or written to a
 * final path (spec.out; a plain library, where ffmpeg writes the file itself
 * and Vault never does). fakeRenderer(make) answers both from one function
 * that returns the picture's text: over the pipe the text's bytes as they are
 * (what the tests have always compared), and for spec.out the text wrapped as
 * a JPEG (FF D8 ... FF D9, which is what lib/picture-file.js checks), written
 * to that path as ffmpeg would.
 */

const fs = require('node:fs');

const SOI = Buffer.from([0xFF, 0xD8]);
const EOI = Buffer.from([0xFF, 0xD9]);

/** Text wrapped so it passes as a whole JPEG. */
function fakeJpeg(text) {
  return Buffer.concat([SOI, Buffer.isBuffer(text) ? text : Buffer.from(String(text)), EOI]);
}

/** The text back out of fakeJpeg bytes (or of anything else, as is). */
function textOf(buf) {
  const b = Buffer.from(buf);
  return b.length >= 4 && b[0] === 0xFF && b[1] === 0xD8 ? b.subarray(2, b.length - 2).toString() : b.toString();
}

/**
 * @param {(spec) => Promise<string|Buffer|null>|string|Buffer|null} make the
 *   picture for spec (null: the render failed)
 */
function fakeRenderer(make) {
  return async (spec) => {
    const r = await make(spec);
    if (r == null) return spec.out ? false : null;
    if (!spec.out) return Buffer.isBuffer(r) ? r : Buffer.from(String(r));
    const b = Buffer.isBuffer(r) ? r : Buffer.from(String(r));
    const isJpeg = b.length >= 4 && b[0] === 0xFF && b[1] === 0xD8 && b[b.length - 2] === 0xFF && b[b.length - 1] === 0xD9;
    fs.writeFileSync(spec.out, isJpeg ? b : fakeJpeg(b));   // ffmpeg's job, done here by the fake
    return true;
  };
}

module.exports = { fakeJpeg, textOf, fakeRenderer };
