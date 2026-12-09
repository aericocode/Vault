/**
 * Paths that come from a Stash library, before Vault looks at them on disk.
 *
 * A Stash database (or a backup someone handed over) names its folders and
 * files itself. Looking one up (fs.stat) is not harmless:
 *   - \\server\share\... makes Windows connect to that server and offer the
 *     user's sign-in to it (an NTLM hash anyone can take away and crack or
 *     relay), and a stat on a server that does not answer holds the calling
 *     thread for tens of seconds;
 *   - \\.\ and \\?\ paths and names like CON or NUL reach devices and named
 *     pipes, not files; on Linux so do /proc, /sys and /dev;
 *   - "..", trailing dots or spaces and "name:stream" let a path that looks
 *     like it is under one folder point somewhere else.
 *
 * lookablePath(p, { hosts }) says whether Vault may look such a path up:
 * absolute, plain, and on a network share only when that server is one
 * Vault already uses (hosts: the servers of the folders Vault's own files are
 * in, or of a folder the user placed by hand).
 */

'use strict';

const path = require('path');

const MAX_PATH = 32767;
const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$|clock\$)$/i;

/** The server of a \\server\share (or //server/share) path, lower case; '.' or '?' for device paths. null: not one. */
function uncHost(p) {
  const m = /^[\\/]{2}([^\\/]+)/.exec(String(p == null ? '' : p));
  return m ? m[1].toLowerCase() : null;
}

function windowsOk(p, hosts) {
  let rest;
  const host = uncHost(p);
  if (host != null) {
    if (host === '.' || host === '?' || !hosts.has(host)) return false;
    const m = /^[\\/]{2}[^\\/]+[\\/]([^\\/]+)(.*)$/.exec(p);
    if (!m || !m[1]) return false;
    rest = m[2];
  } else if (/^[A-Za-z]:[\\/]/.test(p)) {
    rest = p.slice(2);
  } else {
    return false;
  }
  if (rest.includes(':')) return false;   // name:stream
  for (const seg of rest.split(/[\\/]+/)) {
    if (seg === '') continue;
    if (seg === '.' || seg === '..' || /[. ]$/.test(seg)) return false;
    if (RESERVED.test(seg.split('.')[0].trim())) return false;
  }
  return true;
}

function posixOk(p) {
  if (!p.startsWith('/') || path.posix.normalize(p) !== p) return false;
  return !/^\/(proc|sys|dev)(\/|$)/.test(p);
}

/**
 * @param {string} p a path from Stash (after any folder mapping)
 * @param {{ hosts?: Set<string>, platform?: string }} [o]
 *   hosts: lower-case server names Vault may reach (uncHost of the folders
 *   Vault's files are in, or of a folder placed by hand)
 * @returns {boolean} Vault may look this path up on disk
 */
function lookablePath(p, { hosts = new Set(), platform = process.platform } = {}) {
  if (typeof p !== 'string' || !p || p.length > MAX_PATH || /[\u0000-\u001f]/.test(p)) return false;
  return platform === 'win32' ? windowsOk(p, hosts) : posixOk(p);
}

module.exports = { lookablePath, uncHost };
