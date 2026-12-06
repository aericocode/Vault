/**
 * Which addresses a device on the home network may have (a toy app such as
 * Lovense Remote): the one rule behind the `device` outbound route in
 * lib/net.js (devicePost) and the Stage setting toyAddress
 * (lib/stage/settings.js). Pure: no network, no DNS, no state.
 *
 * Only an IP address written as numbers is taken, never a name, so nothing is
 * ever looked up in DNS. It must be on this computer or the home network:
 *
 *   IPv4  127.0.0.0/8 (this computer), 10.0.0.0/8, 172.16.0.0/12,
 *         192.168.0.0/16 (home networks), 169.254.0.0/16 (link-local)
 *   IPv6  ::1 (this computer), fc00::/7 (unique local), fe80::/10 (link-local)
 *
 * Everything else is refused, among them: 0.0.0.0/8, 100.64.0.0/10 (carrier
 * shared space, also used by VPN overlays that leave the home), multicast,
 * 240.0.0.0/4 and 255.255.255.255, ::, IPv4-compatible ::a.b.c.d, NAT64
 * 64:ff9b::/96, 6to4 2002::/16, the old site-local fec0::/10, and every public
 * address.
 *
 * Strict by design, so there is exactly one way to write each address and no
 * parser can read it differently: IPv4 is four decimal parts 0..255 with no
 * leading zeros (so no octal "010.0.0.1", hex "0x7f.1", short "127.1" or one
 * number "2130706433"); no spaces, control characters, trailing dots, user
 * names, ports, paths or zone ids ("%eth0") anywhere; IPv6 may come in
 * [brackets]. An IPv4-mapped IPv6 address (::ffff:a.b.c.d, in any spelling) is
 * judged by, and turned into, the IPv4 address inside it. The answer's
 * `address` is the canonical form (IPv4 dotted decimal, IPv6 RFC 5952: lower
 * case, longest run of zeros shortened), which is what is stored and what is
 * connected to.
 */

'use strict';

const MAX_INPUT = 64;
const DEFAULT_PORT = 20010;

const ERR = Object.freeze({
  EMPTY: 'EMPTY',             // nothing given
  BAD: 'BAD_ADDRESS',         // not an address written as numbers
  NOT_ALLOWED: 'NOT_ALLOWED', // an address, but not on this computer or the home network
});

const DEC_OCTET = /^(0|[1-9][0-9]{0,2})$/;
const HEX_GROUP = /^[0-9a-f]{1,4}$/;

/** [a, b, c, d] for a strict dotted quad, or null. */
function parseIPv4(s) {
  const parts = s.split('.');
  if (parts.length !== 4) return null;
  const out = [];
  for (const p of parts) {
    if (!DEC_OCTET.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    out.push(n);
  }
  return out;
}

/** Eight 16-bit groups for an IPv6 address (no zone, no brackets), or null. */
function parseIPv6(s) {
  if (s.length < 2 || s.length > 45) return null;
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const side = (txt) => (txt === '' ? [] : txt.split(':'));
  const head = side(halves[0]);
  const tail = halves.length === 2 ? side(halves[1]) : [];
  const groups = [];
  const take = (list, last) => {
    for (let i = 0; i < list.length; i++) {
      const g = list[i];
      if (last && i === list.length - 1 && g.includes('.')) {
        const v4 = parseIPv4(g);
        if (!v4) return false;
        groups.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
        continue;
      }
      if (!HEX_GROUP.test(g)) return false;
      groups.push(parseInt(g, 16));
    }
    return true;
  };
  if (halves.length === 1) {
    if (!take(head, true) || groups.length !== 8) return null;
    return groups;
  }
  if (!take(head, false)) return null;
  const front = groups.splice(0);
  if (!take(tail, true)) return null;
  const back = groups.splice(0);
  const zeros = 8 - front.length - back.length;
  if (zeros < 1) return null;
  return [...front, ...new Array(zeros).fill(0), ...back];
}

/** RFC 5952 text for eight groups: lower case, the longest run (2+) of zero groups as "::" (the first on a tie). */
function formatIPv6(g) {
  let best = -1, bestLen = 0;
  for (let i = 0; i < 8;) {
    if (g[i] !== 0) { i++; continue; }
    let j = i;
    while (j < 8 && g[j] === 0) j++;
    if (j - i > bestLen) { best = i; bestLen = j - i; }
    i = j;
  }
  const hex = g.map(x => x.toString(16));
  if (bestLen < 2) return hex.join(':');
  return `${hex.slice(0, best).join(':')}::${hex.slice(best + bestLen).join(':')}`;
}

/** 'loopback' | 'private' | 'linklocal' for an allowed IPv4, else null. */
function kindIPv4([a, b]) {
  if (a === 127) return 'loopback';
  if (a === 10) return 'private';
  if (a === 172 && b >= 16 && b <= 31) return 'private';
  if (a === 192 && b === 168) return 'private';
  if (a === 169 && b === 254) return 'linklocal';
  return null;
}

/** The same for IPv6 groups (IPv4-mapped is handled before this). */
function kindIPv6(g) {
  if (g.slice(0, 7).every(x => x === 0) && g[7] === 1) return 'loopback';
  if ((g[0] & 0xfe00) === 0xfc00) return 'private';
  if ((g[0] & 0xffc0) === 0xfe80) return 'linklocal';
  return null;
}

/**
 * Check one address as typed or stored.
 * @returns {{ok: true, address: string, family: 4|6, kind: string, urlHost: string}
 *   | {ok: false, code: 'EMPTY'|'BAD_ADDRESS'|'NOT_ALLOWED'}}
 *   address: canonical, without brackets; urlHost: as it goes in a URL ([v6]).
 */
function parseDeviceAddress(input) {
  if (typeof input !== 'string') return { ok: false, code: ERR.BAD };
  if (input === '') return { ok: false, code: ERR.EMPTY };
  if (input.length > MAX_INPUT) return { ok: false, code: ERR.BAD };
  // Digits, hex letters, dots, colons and one pair of outer brackets: nothing else at all.
  if (!/^[0-9A-Fa-f.:[\]]+$/.test(input)) return { ok: false, code: ERR.BAD };
  let s = input;
  const bracketed = s.startsWith('[');
  if (bracketed) {
    if (!s.endsWith(']')) return { ok: false, code: ERR.BAD };
    s = s.slice(1, -1);
  }
  if (/[[\]]/.test(s)) return { ok: false, code: ERR.BAD };
  if (!s.includes(':')) {
    if (bracketed) return { ok: false, code: ERR.BAD };
    const v4 = parseIPv4(s);
    if (!v4) return { ok: false, code: ERR.BAD };
    const kind = kindIPv4(v4);
    if (!kind) return { ok: false, code: ERR.NOT_ALLOWED };
    const address = v4.join('.');
    return { ok: true, address, family: 4, kind, urlHost: address };
  }
  const g = parseIPv6(s.toLowerCase());
  if (!g) return { ok: false, code: ERR.BAD };
  // IPv4-mapped (::ffff:a.b.c.d): judged by the IPv4 inside, and used as that IPv4.
  if (g.slice(0, 5).every(x => x === 0) && g[5] === 0xffff) {
    const v4 = [g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff];
    const kind = kindIPv4(v4);
    if (!kind) return { ok: false, code: ERR.NOT_ALLOWED };
    const address = v4.join('.');
    return { ok: true, address, family: 4, kind, urlHost: address };
  }
  const kind = kindIPv6(g);
  if (!kind) return { ok: false, code: ERR.NOT_ALLOWED };
  const address = formatIPv6(g);
  return { ok: true, address, family: 6, kind, urlHost: `[${address}]` };
}

/** A port a device may listen on: a whole number 1..65535. */
const portOk = (p) => Number.isInteger(p) && p >= 1 && p <= 65535;

module.exports = { parseDeviceAddress, portOk, formatIPv6, parseIPv6, parseIPv4, DEFAULT_PORT, ERR, MAX_INPUT };
