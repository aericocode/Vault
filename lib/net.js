/**
 * Network chokepoint — the single, auditable egress point for the app.
 *
 * This app's privacy posture is: NO network egress without user consent, no
 * telemetry, no automatic update pings. To make that reviewable rather than a
 * promise, EVERY Node-side network request routes through this file: netFetch()
 * for everything, and devicePost() (below) for a toy app on this computer or
 * the home network. Grep the codebase for `fetch(` and `http.request`: the only
 * non-loopback hits should be in this file. New egress that skips this module
 * is a bug.
 *
 * Policy:
 *  - Loopback (localhost / 127.0.0.0/8 / [::1]) is ALWAYS allowed and never
 *    gated: the local LLM and Python sidecars are IPC over HTTP, not egress.
 *    Loopback is decided by strict, fail-closed validation of the hostname —
 *    NOT a prefix match — so DNS names like `127.0.0.1.evil.com` are treated
 *    as egress and gated, never smuggled through as "loopback".
 *  - VAULT_OFFLINE=1 (config.net.offline) is the hard kill switch: any
 *    non-loopback request through netFetch throws a typed error (code NET_OFF).
 *    One exception, and only inside devicePost: a toy app on this computer or
 *    the home network still gets its commands offline ('device' below), since
 *    nothing it sends leaves the home network.
 *  - Redirects are followed MANUALLY (max 5 hops) and EVERY hop re-passes this
 *    exact gate: a loopback response that 3xx-redirects off-box is re-checked
 *    against the redirect target and blocked offline just like a direct request,
 *    so the "no non-loopback egress" guarantee holds on hop two, not just hop
 *    one. Over the cap throws code TOO_MANY_REDIRECTS. A hop to a different
 *    origin (scheme+host+port) drops Authorization / Proxy-Authorization /
 *    Cookie first, so a redirect can never carry the caller's credentials to
 *    another host (WHATWG fetch behaviour; same-origin hops keep them).
 *  - opts.purpose is REQUIRED and must be exactly one of 'model' | 'update' |
 *    'llm' | 'tool' | 'share'. It classifies the request:
 *      'model'  — AI model downloads (whisper / OPUS-MT / diarizer). Also
 *                 requires config.subtitles.allowModelDownload; else code
 *                 DOWNLOADS_OFF.
 *      'update' — the manual "check for updates" click. Only ever user-clicked,
 *                 never automatic; blocked only by VAULT_OFFLINE.
 *      'llm'    — user-configured LLM/vision/embedding endpoints (localhost by
 *                 default). Non-loopback is blocked only by VAULT_OFFLINE.
 *      'tool'   — the setup banner's "download ffmpeg" click. Like 'update':
 *                 only ever user-clicked, never automatic; blocked only by
 *                 VAULT_OFFLINE. Not 'model' on purpose — SUB_ALLOW_DOWNLOADS
 *                 governs AI models fetched as a side effect of a scan, and an
 *                 explicit button press shouldn't be silenced by that flag.
 *      'share'  — Share privately (lib/share/gofile.js), the one feature that
 *                 sends the user's own data out. Stricter than the rest: ONLY
 *                 https://api.gofile.io and https://upload.gofile.io, no other
 *                 host, no port, no user:pass, and NOT even loopback; every
 *                 redirect hop is held to the same list (code SHARE_HOST).
 *                 Then blocked by VAULT_OFFLINE like everything else. The
 *                 feature's on/off switch is checked by lib/share/gofile.js
 *                 before every request.
 *    A missing or unrecognized purpose throws a plain Error — that's a
 *    programmer mistake, and failing loudly keeps the discipline that every
 *    call declares its intent (and closes the "typo skips model consent" hole).
 *  - Purpose 'device': a toy app on this computer or the home network (the
 *    Lovense Remote app, lib/toys/). It does NOT go through netFetch (which
 *    refuses it): devicePost() below is its one way out, and lib/toys/ uses
 *    nothing else (test/toys-gate.test.js checks the source). Its rule is
 *    narrower than every other purpose's and is checked on EVERY request:
 *      · the address is an IP literal on this computer or the home network
 *        (lib/device-address.js: 127/8, 10/8, 172.16/12, 192.168/16,
 *        169.254/16, ::1, fc00::/7, fe80::/10), never a name, so never DNS;
 *      · plain http, the port a whole number 1..65535, the path exactly
 *        /command, POST, a JSON body Vault built, no cookies, no credentials;
 *      · never a proxy (its own agent, so NODE_USE_ENV_PROXY / HTTP_PROXY
 *        cannot reroute it) and never a redirect (a 3xx is a failure);
 *      · one hard time limit over the whole exchange, body included, and an
 *        answer over 64 KiB is cut off and refused.
 *    VAULT_OFFLINE and 'device': the owner's pick (.notes/STAGE_BEATS_TOY_PLAN.md
 *    section 5) is that the toy keeps working offline, because nothing it
 *    sends leaves the home network. So offline does not refuse a 'device'
 *    request: the address rule above already keeps it on this computer or
 *    the home network, offline or not. That exception lives only inside
 *    devicePost; gate() and every other purpose are unchanged (offline still
 *    means loopback only for them, private addresses included).
 *
 * NOTE: the Python sidecars (faster-whisper, OPUS-MT/transformers, pyannote)
 * make their own HTTP calls to HuggingFace and can't route through this module.
 * They are gated BEFORE spawn via the same flags (SUB_ALLOW_DOWNLOADS /
 * VAULT_OFFLINE), and when offline we additionally set HF_HUB_OFFLINE=1 /
 * TRANSFORMERS_OFFLINE=1 in their spawn env so the libraries themselves refuse
 * to reach the network at model-load time.
 */

const http = require('http');
const config = require('../config');
const { parseDeviceAddress, portOk } = require('./device-address');

function _err(code, message) {
  return Object.assign(new Error(message), { code });
}

/**
 * True iff `host` is a syntactically complete IPv4 address in 127.0.0.0/8:
 * exactly four dot-separated decimal octets, each 0-255, first octet 127.
 * No shorthand (`127.1`), no leading zeros / junk, no trailing junk — anything
 * that isn't a full, well-formed dotted-quad fails closed (returns false).
 */
function is127Ipv4(host) {
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  for (const p of parts) {
    // Reject empty, non-digit, or leading-zero forms so parsing is unambiguous
    // and there's no room for octal/leading-junk tricks.
    if (!/^(0|[1-9][0-9]{0,2})$/.test(p)) return false;
    if (Number(p) > 255) return false;
  }
  return parts[0] === '127';
}

/**
 * Loopback = localhost, ::1/[::1], or a well-formed 127.0.0.0/8 IPv4 literal.
 * Sidecars and the local LLM live here, so these are always allowed regardless
 * of the offline switch. This is a strict, fail-closed hostname check — never a
 * prefix match — so `127.0.0.1.evil.com` / `127.attacker.net` are NOT loopback
 * and get gated. No DNS resolution here (that would itself leak a query).
 */
function isLoopback(url) {
  let host;
  try {
    host = new URL(url).hostname;
  } catch {
    return false;   // unparseable → treat as non-loopback (gets gated)
  }
  return host === 'localhost' || host === '::1' || host === '[::1]' || is127Ipv4(host);
}

const VALID_PURPOSES = ['model', 'update', 'llm', 'tool', 'share'];

// The only hosts a 'share' request may reach (SHARE_PRIVATELY spec 6.3).
const SHARE_HOSTS = new Set(['api.gofile.io', 'upload.gofile.io']);

/** https, one of SHARE_HOSTS, default port, no credentials in the URL. */
function isShareUrl(url) {
  let u;
  try { u = new URL(url); } catch { return false; }
  return u.protocol === 'https:' && SHARE_HOSTS.has(u.hostname) && u.port === ''
    && u.username === '' && u.password === '';
}
const REDIRECT_STATUS = [301, 302, 303, 307, 308];
const MAX_REDIRECTS = 5;

// Headers that carry the caller's credentials. Dropped before following a
// redirect to a different origin (WHATWG fetch strips Authorization; we also
// drop Proxy-Authorization and Cookie since there is no cookie jar here to
// re-scope them). Once dropped they stay dropped for the rest of the chain,
// even if a later hop comes back to the original origin — same as fetch.
const CREDENTIAL_HEADERS = ['authorization', 'proxy-authorization', 'cookie'];
// Headers that describe a request body. Dropped when a redirect turns the
// request into a body-less GET (WHATWG "request-body-header name").
const BODY_HEADERS = ['content-type', 'content-encoding', 'content-language', 'content-location'];

/**
 * Same origin = same scheme + host + port, per URL.origin. Opaque origins
 * (non-special schemes report "null") are never treated as same-origin, so
 * an unparseable or odd-scheme hop fails closed and loses credentials.
 */
function sameOrigin(a, b) {
  try {
    const oa = new URL(a).origin;
    const ob = new URL(b).origin;
    return oa !== 'null' && oa === ob;
  } catch {
    return false;
  }
}

/**
 * The policy gate for a single URL. Loopback is IPC, never egress — always
 * allowed. Otherwise the offline kill switch and (for 'model') the download
 * consent flag apply. Throws the typed error on a blocked request; returns
 * nothing when the request may proceed. Called for the initial URL AND for
 * every redirect target, so hop two is gated exactly like hop one.
 */
function gate(url, purpose) {
  // 'share' has its own host list and no loopback exception: it is checked
  // before anything else, on every hop.
  if (purpose === 'share' && !isShareUrl(url)) {
    throw _err('SHARE_HOST', 'Share privately may only contact gofile.io. Request refused.');
  }
  if (isLoopback(url)) return;
  // Hard offline switch trumps everything for non-loopback requests.
  if (config.net?.offline) {
    throw _err('NET_OFF', `Network is off (VAULT_OFFLINE=1). Blocked ${purpose} request to ${url}`);
  }
  // Model downloads additionally respect the download-consent flag.
  if (purpose === 'model' && config.subtitles?.allowModelDownload === false) {
    throw _err('DOWNLOADS_OFF', `Model downloads are off (SUB_ALLOW_DOWNLOADS=0). Blocked request to ${url}`);
  }
  // 'update', 'llm' and 'tool' are only gated by VAULT_OFFLINE (handled above).
}

/**
 * The one function every Node-side network request must go through.
 * Redirects are followed manually so each hop re-passes gate() — fetch's own
 * redirect follower would escape the chokepoint on a loopback→external 3xx.
 * @param {string} url
 * @param {object} opts - standard fetch opts PLUS a required `purpose`
 *   ('model' | 'update' | 'llm'). `purpose` is stripped before the real fetch.
 */
async function netFetch(url, opts = {}) {
  const { purpose, ...fetchOpts } = opts;
  if (purpose === 'device') {
    // Programmer error: a device on the home network has its own, narrower route.
    throw new Error('netFetch: purpose device goes through devicePost(), never netFetch');
  }
  if (!VALID_PURPOSES.includes(purpose)) {
    // Programmer error, not a runtime condition — a call reached the chokepoint
    // without declaring a valid intent. Throw plainly so it's caught in dev, not
    // swallowed, and so an unknown purpose can never silently skip model consent.
    throw new Error('netFetch: opts.purpose is required and must be one of model | update | llm | tool | share');
  }

  let current = url;
  let method = (fetchOpts.method || 'GET').toUpperCase();
  let body = fetchOpts.body;
  // Normalize once (plain object, [k, v][] or Headers all work) so per-hop
  // deletions are case-insensitive and never mutate the caller's object.
  const headers = new Headers(fetchOpts.headers);
  let redirects = 0;

  // We drive redirects ourselves (redirect: 'manual') so the gate runs on every
  // hop. Letting fetch follow redirects would leak the target past the gate.
  while (true) {
    gate(current, purpose);
    const res = await fetch(current, { ...fetchOpts, method, body, headers, redirect: 'manual' });

    const loc = REDIRECT_STATUS.includes(res.status) ? res.headers.get('location') : null;
    if (loc === null) return res;   // not a redirect (or no Location) — done

    if (++redirects > MAX_REDIRECTS) {
      throw _err('TOO_MANY_REDIRECTS', `Exceeded ${MAX_REDIRECTS} redirects for ${purpose} request (last: ${current} → ${loc})`);
    }

    // Standard fetch redirect method/body semantics:
    //  - 303 (except GET/HEAD, which stay as-is), or 301/302 on POST → switch
    //    to GET, drop the body and its Content-* headers
    //  - 307/308 preserve method and body verbatim
    if ((res.status === 303 && method !== 'GET' && method !== 'HEAD') ||
        ((res.status === 301 || res.status === 302) && method === 'POST')) {
      method = 'GET';
      body = undefined;
      for (const h of BODY_HEADERS) headers.delete(h);
    }
    const next = new URL(loc, current).toString();   // resolve relative Location
    // Never hand the caller's credentials to a different origin. Without this
    // a server (even a loopback one) could 3xx a Bearer token off-box.
    if (!sameOrigin(current, next)) {
      for (const h of CREDENTIAL_HEADERS) headers.delete(h);
    }
    current = next;
  }
}

/* ── 'device': a toy app on this computer or the home network ──────────── */

const DEVICE_PATH = '/command';
const DEVICE_MAX_BYTES = 64 * 1024;      // the answer, at most
const DEVICE_MAX_BODY = 4 * 1024;        // what Vault sends, at most
const DEVICE_MAX_MS = 10000;             // no caller may ask for a longer limit
const DEVICE_MAX_HEADER = 16 * 1024;

/**
 * Where a device request goes, checked: { host, port, urlHost } or a thrown
 * typed error. The address is checked by lib/device-address.js and then once
 * more through the WHATWG URL parser: the canonical host Vault connects to
 * must be exactly what a URL made from it says, so no two parsers can
 * disagree about where the request goes.
 */
function deviceTarget(address, port) {
  const a = parseDeviceAddress(address);
  if (!a.ok) {
    throw a.code === 'NOT_ALLOWED'
      ? _err('DEVICE_NOT_ALLOWED', 'That address is not on this computer or the home network.')
      : _err('DEVICE_ADDRESS', 'That is not an IP address.');
  }
  if (!portOk(port)) throw _err('DEVICE_ADDRESS', 'The port must be a whole number from 1 to 65535.');
  let u;
  try { u = new URL(`http://${a.urlHost}:${port}${DEVICE_PATH}`); } catch { u = null; }
  const wantPort = port === 80 ? '' : String(port);
  if (!u || u.protocol !== 'http:' || u.hostname !== a.urlHost || u.port !== wantPort || u.pathname !== DEVICE_PATH
    || u.username !== '' || u.password !== '' || u.search !== '' || u.hash !== '') {
    throw _err('DEVICE_ADDRESS', 'That is not an IP address.');
  }
  return { host: a.address, family: a.family, port, urlHost: a.urlHost };
}

/** The one DNS lookup a device request could ever ask for: refused (the host is always an IP literal). */
function noLookup(hostname, options, cb) {
  const done = typeof options === 'function' ? options : cb;
  process.nextTick(() => done(_err('DEVICE_ADDRESS', 'Names are never looked up for a device.')));
}

/**
 * POST one JSON command to a device on the home network and read its JSON
 * answer. The only way lib/toys/ reaches the network.
 *
 * @param {string} address   an IP literal (lib/device-address.js rule), checked here every time
 * @param {number} port      1..65535
 * @param {object} body      a plain object Vault built; sent as JSON
 * @param {object} [o]
 * @param {number} [o.timeoutMs=1500]  for the whole exchange, body included (at most 10 s)
 * @returns {Promise<any>}   the parsed JSON answer
 * @throws typed errors: DEVICE_ADDRESS, DEVICE_NOT_ALLOWED (refused before
 *   anything is sent), DEVICE_TIMEOUT, DEVICE_UNREACHABLE, DEVICE_REDIRECT,
 *   DEVICE_STATUS, DEVICE_TOO_BIG, DEVICE_BAD_JSON. Messages never carry the
 *   address or anything the device sent.
 */
function devicePost(address, port, body, { timeoutMs = 1500 } = {}) {
  return new Promise((resolve, reject) => {
    let target;
    try { target = deviceTarget(address, port); } catch (e) { reject(e); return; }
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.getPrototypeOf(body) !== Object.prototype) {
      reject(new Error('devicePost: body must be a plain object'));
      return;
    }
    const text = JSON.stringify(body);
    if (Buffer.byteLength(text) > DEVICE_MAX_BODY) { reject(new Error('devicePost: body too large')); return; }
    const limit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, DEVICE_MAX_MS) : 1500;

    let settled = false;
    let req = null;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        try { if (req) req.destroy(); } catch {}
        reject(err);
      } else resolve(value);
    };
    // One limit for everything: connecting, the headers, and the whole body.
    const timer = setTimeout(() => finish(_err('DEVICE_TIMEOUT', 'The device did not answer in time.')), limit);
    if (timer.unref) timer.unref();

    try {
      req = http.request({
        host: target.host,
        family: target.family,
        port: target.port,
        path: DEVICE_PATH,
        method: 'POST',
        // A fresh agent of its own: no keep-alive pool shared with anything,
        // and never the global agent, which NODE_USE_ENV_PROXY can point at a proxy.
        agent: false,
        lookup: noLookup,
        maxHeaderSize: DEVICE_MAX_HEADER,
        insecureHTTPParser: false,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(text),
          Connection: 'close',
        },
      }, (res) => {
        const status = res.statusCode;
        if (status >= 300 && status < 400) { res.resume(); finish(_err('DEVICE_REDIRECT', 'The device answered with a redirect; it is not followed.')); return; }
        if (status !== 200) { res.resume(); finish(_err('DEVICE_STATUS', 'The device answered with an error.')); return; }
        const declared = Number(res.headers['content-length']);
        if (Number.isFinite(declared) && declared > DEVICE_MAX_BYTES) { finish(_err('DEVICE_TOO_BIG', 'The device answered with too much.')); return; }
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          size += c.length;
          if (size > DEVICE_MAX_BYTES) { finish(_err('DEVICE_TOO_BIG', 'The device answered with too much.')); return; }
          chunks.push(c);
        });
        res.on('end', () => {
          if (settled) return;
          let parsed;
          try { parsed = JSON.parse(Buffer.concat(chunks, size).toString('utf8')); }
          catch { finish(_err('DEVICE_BAD_JSON', 'The device did not answer as expected.')); return; }
          finish(null, parsed);
        });
        res.on('error', () => finish(_err('DEVICE_UNREACHABLE', 'The device could not be reached.')));
        res.on('close', () => { if (!res.complete) finish(_err('DEVICE_UNREACHABLE', 'The device could not be reached.')); });
      });
      req.on('error', (e) => finish(e && e.code === 'DEVICE_ADDRESS' ? e : _err('DEVICE_UNREACHABLE', 'The device could not be reached.')));
      req.end(text);
    } catch {
      finish(_err('DEVICE_UNREACHABLE', 'The device could not be reached.'));
    }
  });
}

module.exports = { netFetch, isLoopback, isShareUrl, SHARE_HOSTS, devicePost, deviceTarget, DEVICE_MAX_BYTES, DEVICE_PATH };
