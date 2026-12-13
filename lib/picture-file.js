/**
 * Picture files that ffmpeg writes for Vault.
 *
 * In a plain (not password-locked) library, Vault's own process never creates
 * or overwrites a picture file that ffmpeg can write for it (the one exception:
 * a computer with no ffmpeg at all, writeWithoutFfmpeg). Antivirus
 * ransomware shields (ESET's Win32/Beh.A4 among them) watch for a process that
 * writes many picture files in a burst, and Vault adding a folder of files did
 * exactly that with its thumbnails. ffmpeg writes the JPEG straight to its
 * final name instead, and Vault only reads it.
 *
 * Because the final name is written in place, a file can be seen half written
 * (while ffmpeg runs, or after a hard kill). Nothing counts as a picture until
 * isCompleteJpeg says so: there, non-empty, starting FF D8 and ending FF D9.
 *
 *   JPEG_FILE_OUT        ffmpeg output args for one JPEG at a final path
 *   isCompleteJpeg(p)    reads the first and last two bytes, never more
 *   isJpegBuffer(buf)    the same check on bytes in memory
 *   removeIfBroken(p)    unlink p when it is there and not a complete JPEG
 *   writeJpeg(buf, dest) ffmpeg copies JPEG bytes Vault made to dest (never
 *                        raw bytes from a file Vault did not encode: the copy
 *                        does not re-encode)
 *
 * One ffmpeg start costs about 30 to 70 ms on Windows, against about 1 ms for
 * Vault writing the file itself: fine per picture, which is why face crops
 * (written in bursts during a face scan, lib/faces/store.js) are not moved here yet.
 */

const fs = require('fs');
const path = require('path');
const proc = require('./proc');

// image2 with -update 1 writes the one frame to the literal file name (no
// %d pattern, so a % in a folder name is safe). Accepted by ffmpeg 4.x too.
const JPEG_FILE_OUT = ['-f', 'image2', '-update', '1'];
// JPEG bytes on stdin, copied unchanged (no decode, no re-encode) to the file named last.
const COPY_ARGS = ['-hide_banner', '-loglevel', 'error', '-y',
  '-f', 'jpeg_pipe', '-i', 'pipe:0', '-frames:v', '1', '-c:v', 'copy', ...JPEG_FILE_OUT];

function isJpegBuffer(buf) {
  return !!buf && buf.length >= 4
    && buf[0] === 0xFF && buf[1] === 0xD8
    && buf[buf.length - 2] === 0xFF && buf[buf.length - 1] === 0xD9;
}

/** @returns {boolean} the file is there and is a whole JPEG (not one being written) */
function isCompleteJpeg(p) {
  let fd;
  try {
    fd = fs.openSync(p, 'r');
    const size = fs.fstatSync(fd).size;
    if (size < 4) return false;
    const head = Buffer.alloc(2);
    const tail = Buffer.alloc(2);
    if (fs.readSync(fd, head, 0, 2, 0) !== 2) return false;
    if (fs.readSync(fd, tail, 0, 2, size - 2) !== 2) return false;
    return head[0] === 0xFF && head[1] === 0xD8 && tail[0] === 0xFF && tail[1] === 0xD9;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
  }
}

/** A half-written or broken picture at p goes; a whole one stays. */
function removeIfBroken(p) {
  try {
    if (fs.existsSync(p) && !isCompleteJpeg(p)) fs.unlinkSync(p);
  } catch { /* gone already, or not ours to remove */ }
}

/**
 * Have ffmpeg write JPEG bytes Vault made (its own encoder) to dest, unchanged
 * (stream copy). On any failure nothing broken is left at dest.
 * @param {Buffer} buf a whole JPEG
 * @param {string} dest final path
 * @param {{timeout?: number}} [opts]
 * @returns {Promise<void>} rejects when the file could not be written whole
 */
async function writeJpeg(buf, dest, { timeout = 60000 } = {}) {
  if (!isJpegBuffer(buf)) throw new Error('not a JPEG');
  // Absolute, so a relative thumbnails folder setting that starts with "-"
  // can never be read by ffmpeg as an option.
  dest = path.resolve(dest);
  try {
    await proc.runWithInput('ffmpeg', [...COPY_ARGS, dest], buf, { timeout });
  } catch (err) {
    if (ffmpegMissing(err)) {
      // No ffmpeg on this computer: see writeWithoutFfmpeg.
      writeWithoutFfmpeg(buf, dest);
      return;
    }
    removeIfBroken(dest);
    throw err;
  }
  if (!isCompleteJpeg(dest)) {
    removeIfBroken(dest);
    throw new Error('ffmpeg did not write the picture');
  }
}

/**
 * "No ffmpeg on this computer", decided the way every spawn in Vault finds it:
 * the ffmpeg lib/ffmpeg-locate.js resolves (beside Vault, then PATH) could not
 * be started at all. No extra probe process; a copy the download banner drops
 * beside Vault is used from the next picture on (misses are never cached).
 * An ffmpeg that starts and then fails or times out is NOT missing: that
 * picture fails, and Vault does not write it instead.
 */
function ffmpegMissing(err) {
  return !!err && err.code === 'ENOENT' && typeof err.syscall === 'string' && err.syscall.startsWith('spawn');
}

let partSeq = 0;
/**
 * The one exception to "Vault never writes a picture file itself" (security
 * review pass 6): a computer with no ffmpeg. Such a computer makes no
 * thumbnails either, so there is no burst of picture files for an antivirus
 * shield to react to, and pictures Vault encoded itself (people pack pictures,
 * a studio cover moved by a merge) are written as Vault wrote them before
 * ffmpeg took these writes over (commit 7862edf3): the whole
 * file under a new name, then renamed over the final name, so a crash leaves
 * only a .part- file (never read, removed by the sweeps), never a cut-off
 * picture under the final name. Only reached from writeJpeg, with bytes that
 * passed isJpegBuffer.
 */
function writeWithoutFfmpeg(buf, dest) {
  const part = `${dest}.part-${process.pid}-${++partSeq}`;
  try {
    fs.writeFileSync(part, buf, { flag: 'wx' });   // wx: a new file, never through something already there
    fs.renameSync(part, dest);
  } catch (err) {
    try { fs.unlinkSync(part); } catch { /* not made */ }
    throw err;
  }
}

// No synchronous variant: a spawnSync inside a database transaction would hold
// the server for as long as ffmpeg takes (security review pass 6, finding 37).

module.exports = { JPEG_FILE_OUT, isJpegBuffer, isCompleteJpeg, removeIfBroken, writeJpeg, ffmpegMissing };
