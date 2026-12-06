/**
 * The 'device' outbound rule (lib/net.js devicePost, lib/device-address.js):
 * the only way lib/toys/ reaches the network.
 *
 *  - the address rule, table-driven, against the parser, the Stage settings
 *    validator and devicePost itself (every bypass refused before anything is
 *    sent; allowed ones connect to exactly the canonical address);
 *  - the request: plain http, POST /command, JSON, no redirect followed, a
 *    size cap that cuts a streamed answer, one time limit that also covers a
 *    stalled body, malformed answers refused;
 *  - offline: allowed for this computer and the home network, refused
 *    elsewhere; every other purpose unchanged;
 *  - never a proxy (NODE_USE_ENV_PROXY + HTTP_PROXY, in a child process);
 *  - lib/toys/ has no other way out (source check).
 *
 * Nothing here contacts anything but 127.0.0.1 listeners this test starts:
 * requests to home-network addresses are caught at http.request and never sent.
 */
'use strict';

require('./helpers/no-real-lm');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');

const config = require('../config');
const net = require('../lib/net');
const { parseDeviceAddress } = require('../lib/device-address');
const stageSettings = require('../lib/stage/settings');
const { startFakeLovense } = require('./helpers/fake-lovense');

const ROOT = path.join(__dirname, '..');

/* ── The table: [input, canonical | 'BAD' | 'NOT_ALLOWED'] ─────────────── */

const ADDRESSES = [
  // Allowed, and how they are stored.
  ['127.0.0.1', '127.0.0.1'], ['127.255.255.254', '127.255.255.254'], ['10.0.0.127', '10.0.0.127'],
  ['172.16.0.1', '172.16.0.1'], ['172.31.255.255', '172.31.255.255'], ['192.168.1.20', '192.168.1.20'],
  ['169.254.10.20', '169.254.10.20'], ['::1', '::1'], ['[::1]', '::1'], ['0:0:0:0:0:0:0:1', '::1'],
  ['fd12:3456:789a:1::1', 'fd12:3456:789a:1::1'], ['FD00:0:0:0:0:0:0:1', 'fd00::1'], ['fc00::', 'fc00::'],
  ['fe80::1', 'fe80::1'], ['[fe80::abcd:1]', 'fe80::abcd:1'], ['febf::1', 'febf::1'],
  // IPv4-mapped: judged by, and turned into, the IPv4 inside.
  ['::ffff:192.168.1.5', '192.168.1.5'], ['::ffff:c0a8:105', '192.168.1.5'], ['[::ffff:7f00:1]', '127.0.0.1'],
  ['0:0:0:0:0:ffff:10.1.2.3', '10.1.2.3'],
  ['::ffff:8.8.8.8', 'NOT_ALLOWED'], ['::ffff:0808:0808', 'NOT_ALLOWED'], ['::ffff:100.64.0.1', 'NOT_ALLOWED'],
  // Other IPv4 forms: one way to write each address, nothing else.
  ['2130706433', 'BAD'], ['0x7f.1', 'BAD'], ['0x7f000001', 'BAD'], ['127.1', 'BAD'], ['127.0.1', 'BAD'],
  ['010.0.0.1', 'BAD'], ['0177.0.0.1', 'BAD'], ['192.168.01.1', 'BAD'], ['192.168.1.256', 'BAD'],
  ['192.168.1.5.', 'BAD'], ['.192.168.1.5', 'BAD'], ['192.168..5', 'BAD'], ['1.2.3.4.5', 'BAD'],
  // Spaces, controls, names, user info, ports, paths, zones, brackets.
  [' 10.0.0.1', 'BAD'], ['10.0.0.1 ', 'BAD'], ['10.0.0.1\n', 'BAD'], ['10.0.0.1\t', 'BAD'], ['10.0.0.1\u0000', 'BAD'],
  ['\u00a010.0.0.1', 'BAD'], ['10.0.0.1\u200b', 'BAD'], ['localhost', 'BAD'], ['lovense.local', 'BAD'],
  ['192-168-1-20.lovense.club', 'BAD'], ['127.0.0.1.nip.io', 'BAD'], ['user@10.0.0.1', 'BAD'], ['u:p@10.0.0.1', 'BAD'],
  ['10.0.0.1:20010', 'BAD'], ['10.0.0.1/command', 'BAD'], ['http://10.0.0.1', 'BAD'], ['fe80::1%eth0', 'BAD'],
  ['fe80::1%25eth0', 'BAD'], ['[fe80::1%25eth0]', 'BAD'], ['[10.0.0.1]', 'BAD'], ['[::1', 'BAD'], ['::1]', 'BAD'],
  ['[[::1]]', 'BAD'], ['1:2:3:4:5:6:7:8:9', 'BAD'], ['1::2::3', 'BAD'], [':::1', 'BAD'], ['12345::1', 'BAD'],
  ['', 'EMPTY'], ['x'.repeat(65), 'BAD'],
  // Addresses, but not this computer or the home network.
  ['0.0.0.0', 'NOT_ALLOWED'], ['0.1.2.3', 'NOT_ALLOWED'], ['100.64.0.1', 'NOT_ALLOWED'], ['100.127.255.254', 'NOT_ALLOWED'],
  ['224.0.0.251', 'NOT_ALLOWED'], ['239.255.255.250', 'NOT_ALLOWED'], ['240.0.0.1', 'NOT_ALLOWED'], ['255.255.255.255', 'NOT_ALLOWED'],
  ['172.15.255.255', 'NOT_ALLOWED'], ['172.32.0.1', 'NOT_ALLOWED'], ['192.169.0.1', 'NOT_ALLOWED'], ['169.255.0.1', 'NOT_ALLOWED'],
  ['8.8.8.8', 'NOT_ALLOWED'], ['1.1.1.1', 'NOT_ALLOWED'], ['::', 'NOT_ALLOWED'], ['::7f00:1', 'NOT_ALLOWED'],
  ['::127.0.0.1', 'NOT_ALLOWED'], ['64:ff9b::808:808', 'NOT_ALLOWED'], ['64:ff9b::10.0.0.1', 'NOT_ALLOWED'],
  ['2002:c0a8:105::1', 'NOT_ALLOWED'], ['fec0::1', 'NOT_ALLOWED'], ['ff02::1', 'NOT_ALLOWED'], ['2001:4860:4860::8888', 'NOT_ALLOWED'],
  ['::ffff:0:7f00:1', 'NOT_ALLOWED'], ['fe00::1', 'NOT_ALLOWED'], ['fec0::', 'NOT_ALLOWED'],
];

test('the address rule: every entry of the table', () => {
  for (const [input, want] of ADDRESSES) {
    const a = parseDeviceAddress(input);
    if (want === 'BAD' || want === 'NOT_ALLOWED' || want === 'EMPTY') {
      assert.strictEqual(a.ok, false, JSON.stringify(input));
      assert.strictEqual(a.code, want === 'BAD' ? 'BAD_ADDRESS' : want, JSON.stringify(input));
    } else {
      assert.strictEqual(a.ok, true, JSON.stringify(input));
      assert.strictEqual(a.address, want, JSON.stringify(input));
      // The canonical form agrees with the WHATWG URL parser's.
      const u = new URL(`http://${a.urlHost}:20010/command`);
      assert.strictEqual(u.hostname, a.urlHost, `URL agrees for ${input}`);
      // And is stable: the stored form reads back as itself.
      assert.strictEqual(parseDeviceAddress(a.address).address, a.address);
    }
  }
  for (const v of [null, undefined, 2130706433, ['10.0.0.1'], { a: 1 }, true]) assert.strictEqual(parseDeviceAddress(v).ok, false);
});

test('the address rule in the Stage settings: refused when saved, stored canonical, a bad stored one ignored', () => {
  for (const [input, want] of ADDRESSES) {
    const v = stageSettings.validatePatch({ toyAddress: input }, {});
    if (want === 'EMPTY') { assert.strictEqual(v.ok, true); assert.strictEqual(v.settings.toyAddress, ''); continue; }
    if (want === 'BAD' || want === 'NOT_ALLOWED') {
      assert.strictEqual(v.ok, false, JSON.stringify(input));
      assert.match(v.error, want === 'NOT_ALLOWED' ? /outside this computer and your home network/ : /as numbers/, JSON.stringify(input));
      // A settings file that has it anyway: left out.
      assert.strictEqual(stageSettings.normalize({ toyAddress: input }, { toyAddress: '10.0.0.9' }).toyAddress, '10.0.0.9');
    } else {
      assert.strictEqual(v.ok, true, JSON.stringify(input));
      assert.strictEqual(v.settings.toyAddress, want);
    }
  }
  for (const bad of [null, 5, ['10.0.0.1'], {}]) assert.strictEqual(stageSettings.validatePatch({ toyAddress: bad }, {}).ok, false);
});

/** http.request caught: nothing leaves the machine; what devicePost asked for is kept. */
function catchRequests(t) {
  const asked = [];
  const real = http.request;
  http.request = (opts) => {
    asked.push(opts);
    const req = new EventEmitter();
    req.end = () => process.nextTick(() => req.emit('error', Object.assign(new Error('caught by the test'), { code: 'ECONNREFUSED' })));
    req.destroy = () => {};
    return req;
  };
  t.after(() => { http.request = real; });
  return asked;
}

test('devicePost: every refused address is refused before anything is sent; allowed ones go to exactly the canonical address', async (t) => {
  const asked = catchRequests(t);
  for (const [input, want] of ADDRESSES) {
    const before = asked.length;
    const err = await net.devicePost(input, 20010, { command: 'GetToys' }).then(() => null, (e) => e);
    assert.ok(err, JSON.stringify(input));
    if (want === 'BAD' || want === 'EMPTY') {
      assert.strictEqual(err.code, 'DEVICE_ADDRESS', JSON.stringify(input));
      assert.strictEqual(asked.length, before, `nothing sent for ${JSON.stringify(input)}`);
    } else if (want === 'NOT_ALLOWED') {
      assert.strictEqual(err.code, 'DEVICE_NOT_ALLOWED', JSON.stringify(input));
      assert.strictEqual(asked.length, before, `nothing sent for ${JSON.stringify(input)}`);
    } else {
      assert.strictEqual(err.code, 'DEVICE_UNREACHABLE', JSON.stringify(input));
      const o = asked[asked.length - 1];
      assert.strictEqual(o.host, want, `connects to the canonical ${want}`);
      assert.strictEqual(o.port, 20010);
      assert.strictEqual(o.path, '/command');
      assert.strictEqual(o.method, 'POST');
      assert.strictEqual(o.agent, false, 'its own agent, never the global (proxy) one');
      assert.strictEqual(typeof o.lookup, 'function');
      assert.deepStrictEqual(Object.keys(o.headers).sort(), ['Connection', 'Content-Length', 'Content-Type']);
      assert.ok(!('auth' in o) && !('socketPath' in o) && !('protocol' in o && o.protocol !== 'http:'));
      // The lookup it is given never resolves anything.
      const lk = await new Promise((r) => o.lookup('example.com', {}, (e) => r(e)));
      assert.ok(lk instanceof Error);
    }
  }
  // Ports.
  for (const p of [0, 65536, -1, 1.5, '20010', null, undefined, NaN]) {
    const e = await net.devicePost('127.0.0.1', p, { command: 'GetToys' }).then(() => null, (x) => x);
    assert.strictEqual(e && e.code, 'DEVICE_ADDRESS', `port ${p}`);
  }
  // The body: a plain object Vault built, never text or an array.
  for (const b of ['{"command":"GetToys"}', ['GetToys'], null, Object.create(null)]) {
    await assert.rejects(net.devicePost('127.0.0.1', 20010, b));
  }
});

test('offline (VAULT_OFFLINE): device requests to this computer and the home network still go; public ones never; other purposes unchanged', async (t) => {
  const was = config.net.offline;
  config.net.offline = true;
  t.after(() => { config.net.offline = was; });
  const asked = catchRequests(t);
  for (const a of ['10.0.0.5', '192.168.1.20', '172.20.0.9', '169.254.1.1', 'fd00::5', 'fe80::5', '127.0.0.1']) {
    const e = await net.devicePost(a, 20010, { command: 'GetToys' }).then(() => null, (x) => x);
    assert.strictEqual(e.code, 'DEVICE_UNREACHABLE', `${a}: let through (caught by the test, not sent)`);
  }
  assert.strictEqual(asked.length, 7);
  for (const a of ['8.8.8.8', '100.64.1.1', '2001:db8::1']) {
    const e = await net.devicePost(a, 20010, { command: 'GetToys' }).then(() => null, (x) => x);
    assert.strictEqual(e.code, 'DEVICE_NOT_ALLOWED', a);
  }
  assert.strictEqual(asked.length, 7, 'nothing more sent');
  // Every other purpose: offline is still loopback only, home network included.
  for (const purpose of ['model', 'update', 'llm', 'tool']) {
    await assert.rejects(net.netFetch('http://192.168.1.20:20010/command', { purpose }), (e) => e.code === 'NET_OFF', purpose);
    await assert.rejects(net.netFetch('http://10.0.0.5/', { purpose }), (e) => e.code === 'NET_OFF', purpose);
  }
  await assert.rejects(net.netFetch('http://192.168.1.20/', { purpose: 'share' }), (e) => e.code === 'SHARE_HOST');
  // 'device' is never a netFetch purpose.
  await assert.rejects(net.netFetch('http://127.0.0.1:1/command', { purpose: 'device' }), /devicePost/);
});

/* ── Against a fake Lovense Remote on 127.0.0.1 ──────────────────────── */

test('devicePost against a fake app: the request as sent; redirects refused; size cap; time limits; bad answers', async (t) => {
  const fake = await startFakeLovense();
  t.after(() => fake.close());
  const go = (o = {}) => net.devicePost('127.0.0.1', fake.port, { command: 'GetToys' }, o);

  const ok = await go();
  assert.strictEqual(ok.code, 200);
  const sent = fake.log[0];
  assert.strictEqual(sent.method, 'POST');
  assert.strictEqual(sent.path, '/command');
  assert.deepStrictEqual(sent.body, { command: 'GetToys' });
  assert.strictEqual(sent.headers['content-type'], 'application/json');
  assert.strictEqual(sent.headers.host, `127.0.0.1:${fake.port}`);
  assert.ok(!sent.headers.cookie && !sent.headers.authorization && !sent.headers['proxy-authorization']);

  const codeOf = (p) => p.then(() => 'answered', (e) => e.code);
  fake.mode = 'redirect';
  fake.clear();
  assert.strictEqual(await codeOf(go()), 'DEVICE_REDIRECT');
  assert.strictEqual(fake.log.length, 1, 'the redirect is never followed');

  fake.mode = 'huge';
  assert.strictEqual(await codeOf(go()), 'DEVICE_TOO_BIG');
  fake.mode = 'bigheader';
  assert.strictEqual(await codeOf(go()), 'DEVICE_TOO_BIG');
  fake.mode = 'malformed';
  assert.strictEqual(await codeOf(go()), 'DEVICE_BAD_JSON');
  fake.mode = 'close';
  assert.strictEqual(await codeOf(go()), 'DEVICE_UNREACHABLE');

  fake.mode = 'stall';
  let t0 = performance.now();
  assert.strictEqual(await codeOf(go({ timeoutMs: 300 })), 'DEVICE_TIMEOUT');
  let took = performance.now() - t0;
  assert.ok(took >= 280 && took < 1500, `stalled: ${took} ms`);

  fake.mode = 'slowbody';
  t0 = performance.now();
  assert.strictEqual(await codeOf(go({ timeoutMs: 300 })), 'DEVICE_TIMEOUT', 'a body that never ends is cut by the same limit');
  took = performance.now() - t0;
  assert.ok(took >= 280 && took < 1500, `slow body: ${took} ms`);

  fake.mode = 'ok';
  fake.delayMs = 500;
  assert.strictEqual(await codeOf(go({ timeoutMs: 200 })), 'DEVICE_TIMEOUT');
  fake.delayMs = 0;
  // A limit nobody may raise past 10 s.
  assert.strictEqual(await codeOf(go({ timeoutMs: 1e9 })), 'answered');

  // Nothing listening: refused, quickly, as unreachable.
  const closed = http.createServer();
  await new Promise(r => closed.listen(0, '127.0.0.1', r));
  const deadPort = closed.address().port;
  await new Promise(r => closed.close(r));
  assert.strictEqual(await codeOf(net.devicePost('127.0.0.1', deadPort, { command: 'GetToys' })), 'DEVICE_UNREACHABLE');
  // Errors never carry the address or what the device said.
  const e = await net.devicePost('127.0.0.1', deadPort, { command: 'GetToys' }).catch(x => x);
  assert.ok(!e.message.includes('127.0.0.1') && !e.message.includes(String(deadPort)));
});

test('never through a proxy: NODE_USE_ENV_PROXY=1 with HTTP_PROXY set, the request still goes straight to the app', { timeout: 30000 }, async (t) => {
  const fake = await startFakeLovense();
  t.after(() => fake.close());
  const proxyHits = [];
  const proxy = http.createServer((req, res) => { proxyHits.push(req.url); res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"code":200,"via":"proxy"}'); });
  proxy.on('connect', (req, sock) => { proxyHits.push(`CONNECT ${req.url}`); sock.destroy(); });
  await new Promise(r => proxy.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => proxy.close(r)));
  const purl = `http://127.0.0.1:${proxy.address().port}`;
  const script = `
    const net = require(${JSON.stringify(path.join(ROOT, 'lib', 'net.js'))});
    const http = require('http');
    (async () => {
      const viaDevice = await net.devicePost('127.0.0.1', ${fake.port}, { command: 'GetToys' }).then(r => r.via || 'direct', e => 'error ' + e.code);
      // The control: the global agent does go through the proxy here.
      const viaGlobal = await new Promise((res) => { const q = http.request({ host: '127.0.0.1', port: ${fake.port}, path: '/command', method: 'POST' }, (r) => { let b = ''; r.on('data', d => b += d); r.on('end', () => { try { res(JSON.parse(b).via || 'direct'); } catch { res('bad'); } }); }); q.on('error', (e) => res('error ' + e.message)); q.end('{}'); });
      process.stdout.write(JSON.stringify({ viaDevice, viaGlobal }));
    })();`;
  const child = spawn(process.execPath, ['-e', script], {
    env: { ...process.env, NODE_USE_ENV_PROXY: '1', HTTP_PROXY: purl, http_proxy: purl, NO_PROXY: '', no_proxy: '', VAULT_OFFLINE: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let errOut = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { errOut += d; });
  await new Promise(r => child.on('exit', r));
  const res = JSON.parse(out || '{}');
  assert.strictEqual(res.viaDevice, 'direct', errOut);
  assert.strictEqual(res.viaGlobal, 'proxy', 'the control: this Node does honour the proxy for the global agent');
  assert.strictEqual(proxyHits.length, 1, 'only the control went through the proxy');
  assert.strictEqual(fake.getToys().length, 1, 'the device request reached the app directly');
});

/* ── lib/toys/ has no other way out ──────────────────────────────────── */

test('lib/toys/ reaches the network only through lib/net.js devicePost (source check)', () => {
  const dir = path.join(ROOT, 'lib', 'toys');
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.js'));
  assert.ok(files.includes('lovense-remote.js') && files.includes('stage-driver.js'));
  const allowed = new Set(['../net', '../device-address', '../../player-lib/toy-feel.js', './lovense-remote']);
  for (const f of files) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    const requires = [...code.matchAll(/require\(\s*(['"`])([^'"`]+)\1\s*\)/g)].map(m => m[2]);
    for (const r of requires) assert.ok(allowed.has(r), `${f} requires ${r}`);
    assert.ok(!/\bimport\s*\(/.test(code) && !/\bimport\s+[\w{*]/.test(code), `${f}: no import`);
    for (const word of [/\bfetch\s*\(/, /XMLHttpRequest/, /WebSocket/, /\bundici\b/, /\bprocess\.binding\b/, /\bmodule\.constructor\b/, /\bchild_process\b/, /\bdgram\b/, /\btls\b/, /\bnetFetch\b/]) {
      assert.ok(!word.test(code), `${f} mentions ${word}`);
    }
    // require only with a fixed string.
    assert.ok(!/require\(\s*[^'"`\s]/.test(code), `${f}: require with a computed name`);
  }
  // And the one way out is the 'device' route.
  const remote = fs.readFileSync(path.join(dir, 'lovense-remote.js'), 'utf8');
  assert.match(remote, /require\('\.\.\/net'\)\.devicePost/);
});
