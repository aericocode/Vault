/**
 * Catch this process writing a picture file under a folder.
 *
 * In a plain library Vault's own process must never create, overwrite or
 * rename into a picture file that ffmpeg can write for it (lib/picture-file.js:
 * antivirus ransomware shields flag a process writing many pictures). This
 * wraps every fs call that can put bytes or a name on disk and records each
 * one whose path is under `dir` and ends in a picture extension.
 *
 *   const spy = watchPictureWrites(thumbsDir);
 *   ... work ...
 *   spy.stop();
 *   assert.deepStrictEqual(spy.hits, []);
 */

const fs = require('node:fs');
const path = require('node:path');

const PICTURE = /\.(jpe?g|png|webp|gif|bmp)$/i;

function watchPictureWrites(dir) {
  const root = path.resolve(dir).toLowerCase();
  const hits = [];
  const restore = [];
  const check = (name, p) => {
    if (typeof p !== 'string' && !(p instanceof URL) && !Buffer.isBuffer(p)) return;
    const abs = path.resolve(String(p instanceof URL ? p.pathname : p));
    if (abs.toLowerCase().startsWith(root) && PICTURE.test(abs)) hits.push(`${name} ${abs}`);
  };
  const wrap = (obj, name, pick) => {
    const orig = obj[name];
    if (typeof orig !== 'function') return;
    obj[name] = function (...args) {
      for (const p of pick(args)) check(name, p);
      return orig.apply(this, args);
    };
    restore.push(() => { obj[name] = orig; });
  };
  const first = (a) => [a[0]];
  const second = (a) => [a[1]];
  const writeFlag = (f) => typeof f === 'string' ? /[wa+]/.test(f) : typeof f === 'number' && (f & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT)) !== 0;
  for (const n of ['writeFileSync', 'writeFile', 'appendFileSync', 'appendFile', 'createWriteStream', 'truncateSync', 'truncate']) wrap(fs, n, first);
  for (const n of ['copyFileSync', 'copyFile', 'cpSync', 'renameSync', 'rename', 'linkSync', 'symlinkSync']) wrap(fs, n, second);
  wrap(fs, 'openSync', (a) => (writeFlag(a[1]) ? [a[0]] : []));
  wrap(fs, 'open', (a) => (writeFlag(a[1]) ? [a[0]] : []));
  for (const n of ['writeFile', 'appendFile', 'truncate']) wrap(fs.promises, n, first);
  for (const n of ['copyFile', 'rename', 'cp', 'link']) wrap(fs.promises, n, second);
  wrap(fs.promises, 'open', (a) => (writeFlag(a[1]) ? [a[0]] : []));
  return {
    hits,
    stop() { while (restore.length) restore.pop()(); },
  };
}

module.exports = { watchPictureWrites, PICTURE };
