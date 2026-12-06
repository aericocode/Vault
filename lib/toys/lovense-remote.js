/**
 * The Lovense Remote app on this computer or the home network, spoken to
 * the way the player's toy panel speaks to it (player-lib/lovense/lovense-api.js),
 * from the server. Plain http to http://<address>:<port>/command, only
 * through lib/net.js devicePost (the 'device' outbound rule): never a name,
 * never DNS, never the lovense.club https route.
 *
 *   find(target)                 GetToys: the toys the app lists, made safe
 *   setLevel(target, o)          Function <motor>:<1..20>[,...] for timeSec 2,
 *                                or Stop for 0 (as the panel does)
 *   stop(target, toy)            Stop, sent twice 80 ms apart (the second
 *                                catches a command still on its way)
 *
 * target: { address, port }. The dead-man: every level command holds for
 * timeSec 2 and no longer (SAFETY_SEC, fixed here, never a parameter, never
 * 0, which Lovense takes as "until told otherwise"). If Vault or the network
 * dies, the toy stops by itself within two seconds.
 *
 * Nothing the app answers is trusted. A toy's id must be a short token, its
 * names are cut to printable plain text, its battery is a number 0..100 or
 * left out, and at most MAX_TOYS are listed. All of it may reach a page.
 */

'use strict';

// lib/net.js devicePost, the one way out (loaded when first used, so the
// Stage settings can read this file's rules without loading the network).
const devicePost = (...a) => require('../net').devicePost(...a);

const CONNECT_MS = 2500;     // GetToys (the panel's connect)
const COMMAND_MS = 1500;     // Function / Stop
const STOP_GAP_MS = 80;      // the second Stop
const SAFETY_SEC = 2;        // Function timeSec: the dead-man
const MAX_TOYS = 16;
const NAME_MAX = 40;
const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const RESERVED_IDS = new Set(['__proto__', 'constructor', 'prototype']);
/** Motor names a command may carry (player-lib/lovense/lovense-api.js DEVICE_ACTUATORS). */
const ACTIONS = Object.freeze(['Vibrate', 'Vibrate1', 'Vibrate2', 'Rotate', 'Pump', 'Thrusting', 'Oscillate', 'Fingering']);
const MAX_MOTORS = 4;
const DEFAULT_MOTORS = Object.freeze(['Vibrate']);

const err = (code, message) => Object.assign(new Error(message), { code });

// What never stays in a name from the app: C0 and C1 controls, zero-width
// marks and direction marks, line and paragraph separators, direction
// embeddings and overrides, word joiner and isolates, the byte order mark,
// and < > & " ' ` (built from code points: no invisible character in this file).
const UNSAFE_RANGES = [[0x00, 0x1f], [0x7f, 0x9f], [0x200b, 0x200f], [0x2028, 0x202e], [0x2060, 0x2069], [0xfeff, 0xfeff]];
const hex4 = (n) => `\\u${n.toString(16).padStart(4, '0')}`;
const UNSAFE_TEXT = new RegExp(`[${UNSAFE_RANGES.map(([a, b]) => `${hex4(a)}-${hex4(b)}`).join('')}<>&"'\`]+`, 'g');

/** A toy id the app gave, if it is a short plain token. */
function cleanId(v) {
  return typeof v === 'string' && ID_RE.test(v) && !RESERVED_IDS.has(v) ? v : null;
}

/**
 * Text from the app as one short printable line: control characters, line
 * and paragraph separators, direction overrides, zero-width marks and the
 * characters that mean something in HTML (< > & " ' `) removed, spaces
 * collapsed, at most NAME_MAX characters. '' when nothing is left.
 */
function cleanName(v) {
  if (typeof v !== 'string') return '';
  const s = v.slice(0, 4 * NAME_MAX).replace(UNSAFE_TEXT, ' ')
    .replace(/\s+/g, ' ').trim();
  return Array.from(s).slice(0, NAME_MAX).join('').trim();
}

/** The motors to drive: those of the allowlist, each once, never empty. */
function cleanMotors(list) {
  const out = [];
  if (Array.isArray(list)) for (const m of list) if (ACTIONS.includes(m) && !out.includes(m) && out.length < MAX_MOTORS) out.push(m);
  return out.length ? out : DEFAULT_MOTORS.slice();
}

/** GetToys' answer -> [{ id, name, model, battery? }] (safe), or a thrown typed error. */
function readToys(data) {
  if (!data || typeof data !== 'object' || data.code !== 200 || !data.data || typeof data.data !== 'object') {
    throw err('NOT_LOVENSE', 'Something answered there, but not the Lovense Remote app.');
  }
  let toys = data.data.toys;
  if (typeof toys === 'string') {
    if (toys.length > 64 * 1024) throw err('NOT_LOVENSE', 'Something answered there, but not the Lovense Remote app.');
    try { toys = JSON.parse(toys); } catch { throw err('NOT_LOVENSE', 'Something answered there, but not the Lovense Remote app.'); }
  }
  if (!toys || typeof toys !== 'object') throw err('NOT_LOVENSE', 'Something answered there, but not the Lovense Remote app.');
  const entries = Array.isArray(toys)
    ? toys.map(t => [t && t.id, t])
    : Object.keys(toys).map(k => [k, toys[k]]);
  const out = [];
  for (const [rawId, t] of entries) {
    if (out.length >= MAX_TOYS) break;
    const id = cleanId(rawId);
    if (!id || !t || typeof t !== 'object' || out.some(x => x.id === id)) continue;
    const model = cleanName(t.name);
    const name = cleanName(t.nickName) || model || 'Toy';
    const toy = { id, name, model };
    const b = typeof t.battery === 'number' ? t.battery : (typeof t.battery === 'string' && /^\d{1,3}$/.test(t.battery) ? Number(t.battery) : NaN);
    if (Number.isInteger(b) && b >= 0 && b <= 100) toy.battery = b;
    out.push(toy);
  }
  return out;
}

/** devicePost's errors as find's codes. */
function findCode(e) {
  switch (e && e.code) {
    case 'DEVICE_ADDRESS': return 'BAD_ADDRESS';
    case 'DEVICE_NOT_ALLOWED': return 'NOT_ALLOWED';
    case 'DEVICE_TIMEOUT': case 'DEVICE_UNREACHABLE': return 'UNREACHABLE';
    case 'NOT_LOVENSE': case 'DEVICE_REDIRECT': case 'DEVICE_STATUS': case 'DEVICE_TOO_BIG': case 'DEVICE_BAD_JSON': return 'NOT_LOVENSE';
    default: return 'UNREACHABLE';
  }
}

/**
 * @param {object} [o]
 * @param {Function} [o.post]    devicePost (tests may count calls; it must be lib/net.js's)
 * @param {object} [o.timers]    { setTimeout } for the second Stop
 */
function createLovenseRemote({ post = devicePost, timers = { setTimeout } } = {}) {
  const send = (target, body, timeoutMs) => post(target.address, target.port, body, { timeoutMs });

  /** The toys the app lists. Throws { code: BAD_ADDRESS | NOT_ALLOWED | UNREACHABLE | NOT_LOVENSE | NO_TOYS }. */
  async function find(target) {
    let data;
    try { data = await send(target, { command: 'GetToys' }, CONNECT_MS); } catch (e) { throw err(findCode(e), 'find'); }
    let toys;
    try { toys = readToys(data); } catch (e) { throw err(findCode(e), 'find'); }
    if (!toys.length) throw err('NO_TOYS', 'find');
    return toys;
  }

  /** Is this answer the app saying yes? */
  const acked = (d) => !!d && typeof d === 'object' && d.code === 200;

  /**
   * Hold a strength (0..20) on these motors for SAFETY_SEC. 0 is a Stop.
   * Resolves true when the app said yes; throws on no answer (code as devicePost).
   */
  async function setLevel(target, { toy, motors, level }) {
    const id = cleanId(toy);
    if (!id) throw err('BAD_TOY', 'No toy.');
    const s = Math.max(0, Math.min(20, Math.round(Number(level) || 0)));
    const body = s === 0
      ? { command: 'Function', action: 'Stop', timeSec: 0, toy: id, apiVer: 1 }
      : { command: 'Function', action: cleanMotors(motors).map(m => `${m}:${s}`).join(','), timeSec: SAFETY_SEC, toy: id, apiVer: 1 };
    return acked(await send(target, body, COMMAND_MS));
  }

  /**
   * Stop, twice, 80 ms apart. Resolves once both have been answered or given
   * up on (or the second was called off); never throws.
   * @param {object} [o]  for the Stage driver, which must know what is on the wire:
   * @param {() => boolean} [o.second]   asked just before the second Stop goes;
   *   false calls it off (a newer level already supersedes it). Without it both always go.
   * @param {() => void} [o.answered]    after each Stop sent has been answered or given up on
   */
  function stop(target, toy, { second = null, answered = null } = {}) {
    const id = cleanId(toy);
    if (!id) return Promise.resolve();
    const body = { command: 'Function', action: 'Stop', timeSec: 0, toy: id, apiVer: 1 };
    const said = () => { if (typeof answered === 'function') { try { answered(); } catch {} } };
    const one = () => send(target, body, COMMAND_MS).then(() => {}, () => {}).then(said);
    const first = one();
    // Not unref'd: 80 ms is worth waiting for, even with Vault on its way out.
    const secondDone = new Promise((resolve) => {
      timers.setTimeout(() => {
        let go = true;
        if (typeof second === 'function') { try { go = second() !== false; } catch { go = true; } }
        if (go) one().then(resolve); else resolve();
      }, STOP_GAP_MS);
    });
    return Promise.all([first, secondDone]).then(() => {});
  }

  return { find, setLevel, stop };
}

module.exports = {
  createLovenseRemote, readToys, cleanName, cleanId, cleanMotors,
  ACTIONS, DEFAULT_MOTORS, MAX_MOTORS, MAX_TOYS, NAME_MAX, ID_RE, SAFETY_SEC, STOP_GAP_MS, CONNECT_MS, COMMAND_MS,
};
