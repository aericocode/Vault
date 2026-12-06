/**
 * A stand-in for the Lovense Remote app: an HTTP server on 127.0.0.1 with a
 * random port. Answers GetToys with the toys it is given and records every
 * command (Function, Stop, anything) with the moment it arrived (monotonic
 * ms, the same clock as lib/stage/clock.js monotonicNow).
 *
 * mode (changeable at any time):
 *   'ok'         answers { code: 200, ... }
 *   'stall'      reads the request and never answers
 *   'close'      destroys the socket at once
 *   'redirect'   302 to another address
 *   'huge'       a 200 with a body over 64 KiB (no Content-Length, streamed)
 *   'bigheader'  a 200 that declares a Content-Length over 64 KiB
 *   'malformed'  a 200 that is not JSON
 *   'notlovense' a 200 with JSON that is not the app's
 *   'refuse'     { code: 402 } (the app saying no)
 *   'slowbody'   headers at once, then the body never ends
 * delayMs: every answer waits this long first.
 */
'use strict';

const http = require('node:http');
const { performance } = require('node:perf_hooks');

const DEFAULT_TOYS = { a1b2c3d4e5f6: { id: 'a1b2c3d4e5f6', name: 'lush', nickName: 'Lush 3', status: '1', battery: 80, version: '3' } };

async function startFakeLovense({ toys = DEFAULT_TOYS, toysAsString = true, mode = 'ok', delayMs = 0 } = {}) {
  const fake = {
    mode, delayMs, toys, toysAsString,
    log: [],          // { at, body, path, method, headers }
    sockets: new Set(),
    port: 0,
    functions() { return this.log.filter(e => e.body && e.body.command === 'Function'); },
    levels() { return this.functions().filter(e => e.body.action !== 'Stop'); },
    stops() { return this.functions().filter(e => e.body.action === 'Stop'); },
    getToys() { return this.log.filter(e => e.body && e.body.command === 'GetToys'); },
    clear() { this.log.length = 0; },
    target() { return { address: '127.0.0.1', port: this.port }; },
  };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      let body = null;
      try { body = JSON.parse(raw); } catch { body = null; }
      fake.log.push({ at: performance.now(), body, path: req.url, method: req.method, headers: { ...req.headers } });
      const answer = () => {
        switch (fake.mode) {
          case 'stall': return;
          case 'close': req.socket.destroy(); return;
          case 'redirect': res.writeHead(302, { Location: 'http://127.0.0.1:1/command' }); res.end(); return;
          case 'huge': {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            const chunk = 'x'.repeat(16 * 1024);
            for (let i = 0; i < 8; i++) res.write(chunk);
            res.end();
            return;
          }
          case 'bigheader': res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': String(100 * 1024) }); res.write('{'); return;
          case 'malformed': res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"code":200,'); return;
          case 'notlovense': res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"hello":"world"}'); return;
          case 'refuse': res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"code":402,"type":"ERROR"}'); return;
          case 'slowbody': res.writeHead(200, { 'Content-Type': 'application/json' }); res.write('{"code":'); return;
          default: break;
        }
        let out = { code: 200, type: 'OK' };
        if (body && body.command === 'GetToys') {
          out = { code: 200, data: { toys: fake.toysAsString ? JSON.stringify(fake.toys) : fake.toys, platform: 'android', appType: 'remote' }, type: 'OK' };
        }
        const text = JSON.stringify(out);
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) });
        res.end(text);
      };
      if (fake.delayMs > 0) setTimeout(answer, fake.delayMs); else answer();
    });
  });
  server.on('connection', (s) => { fake.sockets.add(s); s.on('close', () => fake.sockets.delete(s)); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  fake.port = server.address().port;
  fake.close = () => new Promise((r) => { for (const s of fake.sockets) s.destroy(); server.close(() => r()); });
  fake.server = server;
  return fake;
}

module.exports = { startFakeLovense, DEFAULT_TOYS };
