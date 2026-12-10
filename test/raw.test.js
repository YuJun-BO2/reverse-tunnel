'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const dgram = require('node:dgram');
const { randomBytes, createHash } = require('node:crypto');
const { once } = require('node:events');
const { setTimeout: sleep } = require('node:timers/promises');
const { fixture, until, listen } = require('./support');
const close = server => new Promise(done => server.close(done));

async function freePort() {
  const s = net.createServer();
  const port = await listen(s);
  await close(s);
  return port;
}
function tcpConnect(port) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    socket.once('connect', () => resolve(socket));
    socket.once('error', reject);
  });
}
function collect(socket) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    socket.on('data', b => chunks.push(b));
    socket.once('end', () => resolve(Buffer.concat(chunks)));
    socket.once('error', reject);
    setTimeout(() => reject(new Error('collect timeout')), 8000).unref();
  });
}
async function udpEchoServer(t) {
  const socket = dgram.createSocket('udp4');
  socket.on('message', (msg, rinfo) => socket.send(msg, rinfo.port, rinfo.address));
  await new Promise(done => socket.bind(0, '127.0.0.1', done));
  t.after(() => { try { socket.close(); } catch {} });
  return socket.address().port;
}
// Some sandboxes (including the Muse VM) refuse UDP sendto with EPERM even
// on loopback. Probe once and skip the live UDP tests there; framing is
// covered by unit tests below and the stream path is shared with TCP.
let udpUsable;
async function requireUdp(t) {
  if (udpUsable === undefined) {
    udpUsable = await new Promise(resolve => {
      const s = dgram.createSocket('udp4');
      s.on('error', () => resolve(false));
      s.bind(0, '127.0.0.1', () => {
        const a = dgram.createSocket('udp4');
        a.send('probe', s.address().port, '127.0.0.1', err => {
          a.close(); s.close(); resolve(!err);
        });
      });
    });
  }
  if (!udpUsable) t.skip('UDP loopback send is not permitted in this environment');
  return udpUsable;
}
function udpExchange(socket, port, payload, timeout = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('udp timeout')), timeout);
    const onMessage = msg => { clearTimeout(timer); socket.off('message', onMessage); resolve(msg); };
    socket.on('message', onMessage);
    socket.send(payload, port, '127.0.0.1');
  });
}

test('TCP different-number mapping echoes, sends banner and half-closes', async t => {
  const backend = net.createServer(socket => {
    socket.write('SSH-2.0-test\r\n');
    socket.on('data', b => socket.write(b));
    socket.once('end', () => socket.end('bye'));
  });
  const local = await listen(backend);
  t.after(() => close(backend));
  const pub = await freePort();
  const f = await fixture(t, (_req, res) => res.end('http'), {
    routes: { TCP_ROUTES: [{ public: pub, local }] },
  });
  await f.ready();
  const socket = await tcpConnect(pub);
  const received = collect(socket);
  socket.write('hello');
  await sleep(100);
  socket.end(); // FIN one way; banner, echo and bye must still arrive
  const body = (await received).toString();
  assert.equal(body, 'SSH-2.0-test\r\nhellobye');
  assert.equal((await f.call('/')).body.toString(), 'http');
});

test('TCP large transfer survives backpressure intact', async t => {
  const backend = net.createServer(socket => socket.pipe(socket));
  const local = await listen(backend);
  t.after(() => close(backend));
  const pub = await freePort();
  const f = await fixture(t, (_req, res) => res.end('http'), {
    routes: { TCP_ROUTES: [{ public: pub, local }] },
  });
  await f.ready();
  const payload = randomBytes(2 * 1024 * 1024);
  const socket = await tcpConnect(pub);
  const received = collect(socket);
  socket.end(payload);
  const body = await received;
  assert.equal(body.length, payload.length);
  assert.equal(createHash('sha256').update(body).digest('hex'),
    createHash('sha256').update(payload).digest('hex'));
});

test('TCP to a local port with no service fails fast', async t => {
  const local = await freePort(); // nothing listens here
  const pub = await freePort();
  const f = await fixture(t, (_req, res) => res.end('http'), {
    routes: { TCP_ROUTES: [{ public: pub, local }] },
  });
  await f.ready();
  const started = Date.now();
  const socket = net.connect(pub, '127.0.0.1');
  await once(socket, 'close');
  assert.ok(Date.now() - started < 3000, 'connection hung instead of failing fast');
});

test('UDP echo keeps sources separate and carries a large datagram', async t => {
  if (!await requireUdp(t)) return;
  const local = await udpEchoServer(t);
  const pub = await freePort();
  const f = await fixture(t, (_req, res) => res.end('http'), {
    routes: { UDP_ROUTES: [{ public: pub, local }] },
  });
  await f.ready();
  const a = dgram.createSocket('udp4'), b = dgram.createSocket('udp4');
  t.after(() => { a.close(); b.close(); });
  const [ra, rb] = await Promise.all([
    udpExchange(a, pub, Buffer.from('from-a')),
    udpExchange(b, pub, Buffer.from('from-b')),
  ]);
  assert.equal(ra.toString(), 'from-a');
  assert.equal(rb.toString(), 'from-b');
  const big = randomBytes(60000);
  const reply = await udpExchange(a, pub, big);
  assert.deepEqual(reply, big);
});

test('UDP session idles out and a later datagram opens a new one', async t => {
  if (!await requireUdp(t)) return;
  const local = await udpEchoServer(t);
  const pub = await freePort();
  const f = await fixture(t, (_req, res) => res.end('http'), {
    routes: { UDP_ROUTES: [{ public: pub, local }] },
    env: { UDP_IDLE_MS: 300 },
  });
  await f.ready();
  const a = dgram.createSocket('udp4');
  t.after(() => a.close());
  assert.equal((await udpExchange(a, pub, Buffer.from('one'))).toString(), 'one');
  await until(() => f.logs.some(line => line.includes('"udp_close"') && line.includes('"idle"')));
  assert.equal((await udpExchange(a, pub, Buffer.from('two'))).toString(), 'two');
});

test('client allowlist rejects a route it was not configured with', async t => {
  let hits = 0;
  const backend = net.createServer(socket => { hits++; socket.end('nope'); });
  const local = await listen(backend);
  t.after(() => close(backend));
  const pub = await freePort();
  const f = await fixture(t, (_req, res) => res.end('http'), {
    routesRelay: { TCP_ROUTES: [{ public: pub, local }] },
    routesClient: { TCP_ROUTES: [] },
  });
  await f.ready();
  const socket = net.connect(pub, '127.0.0.1');
  const chunks = [];
  socket.on('data', b => chunks.push(b));
  await once(socket, 'close');
  assert.equal(Buffer.concat(chunks).length, 0);
  assert.equal(hits, 0);
});

test('raw TCP refuses while offline and recovers after reconnect', async t => {
  const backend = net.createServer(socket => socket.pipe(socket));
  const local = await listen(backend);
  t.after(() => close(backend));
  const pub = await freePort();
  const f = await fixture(t, (_req, res) => res.end('http'), {
    routes: { TCP_ROUTES: [{ public: pub, local }] },
  });
  await f.ready();
  f.cut();
  await until(() => !f.relay.online());
  const refused = net.connect(pub, '127.0.0.1');
  await once(refused, 'close');
  f.restore();
  await f.ready();
  const socket = await tcpConnect(pub);
  const received = collect(socket);
  socket.end('back');
  assert.equal((await received).toString(), 'back');
});

test('UDP framing preserves boundaries across split and coalesced chunks', () => {
  const { FrameParser, encodeFrame } = require('../src/raw');
  const frames = [];
  const parser = new FrameParser(p => frames.push(p));
  const wire = Buffer.concat([encodeFrame(Buffer.from('one')), encodeFrame(randomBytes(60000)),
    encodeFrame(Buffer.alloc(0)), encodeFrame(Buffer.from('two'))]);
  for (let i = 0; i < wire.length; i += 997) parser.push(wire.subarray(i, i + 997));
  assert.equal(frames.length, 4);
  assert.equal(frames[0].toString(), 'one');
  assert.equal(frames[1].length, 60000);
  assert.equal(frames[2].length, 0);
  assert.equal(frames[3].toString(), 'two');
});
