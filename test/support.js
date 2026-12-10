'use strict';
const { before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http'), https = require('node:https'), net = require('node:net');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { randomBytes } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const tls = require('node:tls');
const { setTimeout: sleep } = require('node:timers/promises');
const { once } = require('node:events');
const { config, logger } = require('../src/config');
const { startRelay } = require('../src/relay');
const { runClient } = require('../src/client');

const relayName = 'relay-does-not-resolve.invalid';
const token = randomBytes(32).toString('hex');
const user = randomBytes(8).toString('hex'), password = randomBytes(16).toString('hex') + '@:';
const basic = 'Basic ' + Buffer.from(user + ':' + password).toString('base64');
let dir, cert, key;
before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunnel-test-'));
  const certFile = path.join(dir, 'cert.pem'), keyFile = path.join(dir, 'key.pem');
  execFileSync('openssl', ['req','-x509','-newkey','rsa:2048','-nodes','-days','1',
    '-subj','/CN=' + relayName,'-addext','subjectAltName=DNS:' + relayName + ',IP:127.0.0.1',
    '-keyout',keyFile,'-out',certFile], { stdio: 'ignore' });
  cert = fs.readFileSync(certFile); key = fs.readFileSync(keyFile);
});
after(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); });

async function until(predicate, timeout = 4000) {
  const end = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() >= end) throw new Error('condition timed out');
    await sleep(10);
  }
}
async function listen(server) {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return server.address().port;
}
function close(server) {
  return new Promise(done => { server.close(done); server.closeAllConnections(); });
}
function exchange(port, route = '/', opts = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request({ hostname: '127.0.0.1', servername: relayName, port, ca: cert,
      agent: false, path: route, method: opts.method || 'GET',
      headers: { host: relayName, ...opts.headers } }, res => {
      const chunks = [];
      res.on('error', reject);
      res.on('data', b => chunks.push(b));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject); req.setTimeout(4000, () => req.destroy(new Error('request timeout')));
    req.end(opts.body);
  });
}
async function fixture(t, backend, changes = {}) {
  const logs = [], log = logger(s => logs.push(s)), extra = changes.env || {};
  const base = { RELAY_DOMAIN: relayName, TUNNEL_TOKEN: token,
    PING_MS: 150, PONG_MS: 350, HANDSHAKE_MS: 800,
    RETRY_MIN_MS: 100, RETRY_MAX_MS: 160, STREAM_IDLE_MS: 2500, RESPONSE_HEADERS_MS: 2200, ...extra };
  const origin = http.createServer(backend), originPort = await listen(origin);
  const rc = config('relay', { ...base, ...(changes.routesRelay || changes.routes || {}) }, {});
  const sni = [], context = tls.createSecureContext({cert,key});
  rc.tls = { cert, key, SNICallback: (name, done) => { sni.push(name); done(null,context); } };
  rc.listen.port = 0; rc.routesHost = '127.0.0.1';
  const relay = startRelay(rc, log); await relay.listen();
  const relayPort = relay.server.address().port;
  const links = new Set(), trace = [];
  let reachable = true;
  const proxy = changes.httpsProxy ? https.createServer({key,cert}) : http.createServer();
  proxy.on('connect', (req, incoming, head) => {
    trace.push({ target: req.url, authOK: req.headers['proxy-authorization'] === basic,
      relayAuthAbsent: req.headers.authorization === undefined });
    if (req.url !== rc.domain + ':' + rc.port || req.headers['proxy-authorization'] !== basic || !reachable) {
      incoming.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n'); return;
    }
    const outgoing = net.connect(relayPort, '127.0.0.1');
    links.add(incoming); links.add(outgoing);
    if (changes.proxyIdle) incoming.setTimeout(changes.proxyIdle, () => incoming.destroy());
    for (const [a,b] of [[incoming,outgoing],[outgoing,incoming]]) {
      a.on('error', () => a.destroy()); a.on('close', () => { links.delete(a); b.destroy(); });
    }
    outgoing.on('connect', async () => {
      if (changes.proxyDelay) await sleep(changes.proxyDelay);
      if (outgoing.destroyed || incoming.destroyed) return;
      incoming.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) outgoing.write(head);
      incoming.pipe(outgoing).pipe(incoming);
    });
  });
  const pp = await listen(proxy);
  const env = { HTTPS_PROXY: (changes.httpsProxy ? 'https://' : 'http://') + user + ':' + encodeURIComponent(password) + '@127.0.0.1:' + pp,
    NO_PROXY: '*', HTTP_PROXY: 'http://127.0.0.1:1' };
  const cc = config('client', { ...base, ...(changes.routesClient || changes.routes || {}), LOCAL_TARGET: '127.0.0.1:' + originPort }, env);
  cc.ca = cert;
  Object.assign(cc, changes.client);
  const controller = new AbortController();
  const running = runClient(cc, log, controller.signal);
  t.after(async () => {
    controller.abort(); await running;
    for (const s of links) s.destroy();
    await Promise.all([relay.close(), close(proxy), close(origin)]);
    const output = logs.join('\n');
    for (const secret of [token, user, password, encodeURIComponent(password), basic, cc.token]) {
      assert.ok(!output.includes(secret), 'credential appeared in a log');
    }
  });
  return { relay, relayPort, trace, logs, origin, sni,
    call: (route, opts) => exchange(relayPort, route, opts),
    ready: () => until(relay.online),
    cut: () => { reachable = false; for (const s of links) s.destroy(); },
    blackhole: () => { reachable = false; for (const s of links) s.pause(); },
    restore: () => { reachable = true; } };
}

module.exports = { fixture, until, relayName, token, getCert: () => cert, getKey: () => key, getDir: () => dir, listen, close, exchange };
