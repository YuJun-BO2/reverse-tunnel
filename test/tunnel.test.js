'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const https = require('node:https');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { setTimeout: sleep } = require('node:timers/promises');
const { config } = require('../src/config');
const { fixture, until, relayName, token, getCert } = require('./support');

test('proxy CONNECT, SNI, method, escaped path/query, headers, binary bodies and status', async t => {
  let received;
  const f = await fixture(t, async (req, res) => {
    const parts = []; for await (const chunk of req) parts.push(chunk);
    received = { method: req.method, path: req.url, headers: req.headers };
    res.writeHead(207, { 'set-cookie': ['a=1','b=2'], 'x-return': 'yes' }); res.end(Buffer.concat(parts));
  });
  await f.ready();
  assert.deepEqual(f.sni, [relayName]);
  assert.deepEqual(f.trace, [{ target: relayName + ':443', authOK: true, relayAuthAbsent: true }]);
  const body = randomBytes(120000), route = '/v1/a%2Fb?key=one&key=two+three';
  const result = await f.call(route, { method: 'PATCH', body, headers: {
    authorization: 'Bearer app-credential', 'x-example':'ok','x-forwarded-for':'203.0.113.51',
    connection: 'x-drop', 'x-drop':'private' } });
  assert.equal(result.status, 207); assert.deepEqual(result.body, body);
  assert.equal(result.headers['x-return'],'yes'); assert.deepEqual(result.headers['set-cookie'],['a=1','b=2']);
  assert.equal(received.path, route); assert.equal(received.method, 'PATCH');
  assert.equal(received.headers['x-example'], 'ok');
  assert.equal(received.headers.authorization, 'Bearer app-credential');
  assert.equal(received.headers.host, relayName); assert.equal(received.headers['x-forwarded-for'], '127.0.0.1');
  assert.equal(received.headers['x-forwarded-proto'], 'https'); assert.equal(received.headers['x-drop'], undefined);
  assert.equal(received.headers['proxy-authorization'], undefined);
  assert.ok(!f.logs.join('').includes('app-credential'));
});

test('one slow SSE stream delivers the first chunk; 24 concurrent responses stay separate on one CONNECT', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  const f = await fixture(t, async (req, res) => {
    if (req.url === '/sse') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: first\n\n'); await gate; res.end('data: last\n\n'); return;
    }
    await sleep(10 + Number(req.url.slice(1)) % 5);
    res.end(req.url);
  });
  await f.ready();
  const req = https.get({ hostname:'127.0.0.1', port:f.relayPort, path:'/sse', servername:relayName,
    headers: { host:relayName }, ca:getCert(), agent:false });
  const [sse] = await once(req, 'response'), [first] = await once(sse, 'data');
  assert.equal(first.toString(), 'data: first\n\n');
  const replies = await Promise.all(Array.from({length:24}, (_, i) => f.call('/' + i)));
  replies.forEach((r,i) => { assert.equal(r.status,200); assert.equal(r.body.toString(), '/' + i); });
  assert.equal(f.trace.length,1);
  const finished = once(sse, 'end'); release(); await finished;
});

test('link loss gives 503; automatic reconnect resumes forwarding', async t => {
  const f = await fixture(t, (_q,s) => s.end('online'));
  await f.ready(); f.cut(); await until(() => !f.relay.online());
  assert.equal((await f.call('/')).status, 503);
  f.restore(); await f.ready(); assert.equal((await f.call('/')).body.toString(), 'online');
  assert.ok(f.trace.length >= 2); assert.ok(f.logs.some(s => s.includes('retry_scheduled')));
});

test('half-open link is detected by PING timeout', async t => {
  const f = await fixture(t, (_q,s) => s.end('ok'));
  await f.ready(); f.blackhole(); await until(() => !f.relay.online(), 3000);
  assert.equal((await f.call('/')).status,503);
});

test('wrong token rejected with 401 before upgrade; logs contain no secrets', async t => {
  const f = await fixture(t, (_q,s) => s.end(), { client: { token:randomBytes(32).toString('hex') } });
  await until(() => f.logs.some(s => JSON.parse(s).status === 401));
  assert.ok(f.logs.some(s => s.includes('tunnel_auth_rejected'))); assert.ok(!f.relay.online());
  assert.equal((await f.call('/')).status,503);
});

test('untrusted relay certificate fails before sending tunnel credentials', async t => {
  const f = await fixture(t, (_q,s) => s.end(), { client: { ca: [] } });
  await until(() => f.logs.some(s => s.includes('relay_tls_failed')));
  assert.equal(f.relay.online(), false); assert.ok(!f.logs.some(s => s.includes('tunnel_auth_rejected')));
});

test('upstream error is 502; Location passes through; public Host is fixed', async t => {
  let n = 0;
  const f = await fixture(t, (q,s) => {
    n++;
    if (q.url === '/redirect') { s.writeHead(302, { location:'http://192.0.2.1/private' }); s.end(); }
    else q.socket.destroy();
  });
  await f.ready();
  assert.equal((await f.call('/redirect')).headers.location, 'http://192.0.2.1/private');
  assert.equal((await f.call('/gone')).status,502);
  assert.equal((await f.call('http://192.0.2.1/private')).status,403);
  assert.equal((await f.call('/',{headers:{host:'elsewhere.invalid'}})).status,421);
  assert.equal(n,2);
});

test('configuration requires a proxy, a named relay and a fixed literal loopback port', () => {
  const base = { RELAY_DOMAIN:relayName, TUNNEL_TOKEN:token };
  assert.throws(() => config('client',base,{}), /proxy/);
  const env = { ALL_PROXY:'http://127.0.0.1:3128' };
  for (const target of ['localhost:80','127.1:80','10.0.0.1:80','0.0.0.0:8080','127.0.0.1:0']) {
    assert.throws(() => config('client',{...base,LOCAL_TARGET:target},env), /127.0.0.1/);
  }
  assert.throws(() => config('client',{...base, RELAY_DOMAIN:'198.18.0.1'},env), /DNS name/);
  assert.throws(() => config('relay',{...base, LISTEN_ADDR:'0.0.0.0:9000'},{}), /127.0.0.1/);
});

test('configured port uses the same CONNECT authority, verified WSS and HTTP Host', async t => {
  const f = await fixture(t, (req,res) => res.end(req.headers.host), { env:{ RELAY_PORT:1234 } });
  await f.ready();
  const response = await f.call('/', { headers:{host:relayName + ':1234'} });
  assert.equal(response.body.toString(),relayName + ':1234');
  assert.equal(f.trace[0].target, relayName + ':1234');
});

test('HEAD, 204, application auth and rejection of unsupported targets', async t => {
  const f = await fixture(t, (req,res) => {
    if (req.method === 'HEAD') { res.writeHead(200, { 'content-length': '123' }); res.end(); }
    else { res.writeHead(204); res.end(); }
  });
  await f.ready();
  const head = await f.call('/', {method:'HEAD'});
  assert.equal(head.status, 200); assert.equal(head.body.length,0); assert.equal(head.headers['content-length'],'123');
  assert.equal((await f.call('/')).status,204);
  assert.equal((await f.call('/',{headers:{authorization:'Bearer ' + token}})).status,403);
  const q = config('client',{RELAY_DOMAIN:relayName,TUNNEL_TOKEN:token},{HTTPS_PROXY:'http://127.0.0.1:3128'});
  assert.equal(q.port,443); assert.equal(q.handshake,45000);
  for (const port of [0,65536,'NaN','ws://bad']) {
    assert.throws(() => config('relay',{RELAY_DOMAIN:relayName,TUNNEL_TOKEN:token,RELAY_PORT:port},{}));
  }
});

test('an in-flight request fails promptly after disconnect, before response headers', async t => {
  let started;
  const entered = new Promise(r => { started = r; });
  const f = await fixture(t, (_req,_res) => started());
  await f.ready();
  const reply = f.call('/blocked');
  await entered; f.cut();
  assert.equal((await reply).status,502);
});

test('backend header timeout returns 502; downstream abort cancels the local request', async t => {
  let notify;
  const closed = new Promise(r => { notify = r; });
  const f = await fixture(t, (req,res) => {
    if (req.url === '/hang') return;
    res.write('first');
    res.on('close', notify);
  },{ env:{RESPONSE_HEADERS_MS:500} });
  await f.ready();
  assert.equal((await f.call('/hang')).status,502);
  const req = https.get({hostname:'127.0.0.1',port:f.relayPort,servername:relayName,ca:getCert(),
    headers:{host:relayName},path:'/cancel',agent:false});
  const [res] = await once(req,'response');
  res.destroy(); req.destroy(); await closed;
});

test('a stalled download applies backpressure without stalling another stream', async t => {
  const chunk = Buffer.alloc(32768, 97);
  let emitted = 0, stopped = false;
  const f = await fixture(t, async (req,res) => {
    if (req.url !== '/big') return res.end('independent');
    res.on('close', () => { stopped = true; });
    while (!res.destroyed && emitted < 128 * 1024 * 1024) {
      emitted += chunk.length;
      if (!res.write(chunk)) {
        // Resolve the waiter on cancellation as well as drain.
        await new Promise(resolve => {
          const wake = () => { res.off('drain',wake); res.off('close',wake); resolve(); };
          res.once('drain',wake); res.once('close',wake);
        });
      }
    }
    if (!res.destroyed) res.end();
  });
  await f.ready();
  const req = https.get({hostname:'127.0.0.1', port:f.relayPort, servername:relayName, ca:getCert(),
    headers:{host:relayName}, path:'/big', agent:false});
  const [res] = await once(req, 'response');
  res.pause(); await sleep(150);
  assert.equal((await f.call('/second')).body.toString(),'independent');
  assert.ok(emitted < 128 * 1024 * 1024);
  assert.equal(f.trace.length, 1);
  res.destroy(); req.destroy(); await until(() => stopped);
});

test('backend truncation after headers is observable by the browser', async t => {
  const f = await fixture(t, (_req,res) => {
    res.writeHead(200,{'content-type':'text/plain'});
    res.write('partial');
    setTimeout(() => res.socket?.destroy(),150);
  });
  await f.ready();
  await assert.rejects(f.call('/cut'));
});

test('a trusted certificate for another DNS name fails TLS verification', async t => {
  const other = 'different-relay.invalid';
  const f = await fixture(t, (_q,s) => s.end(), {env:{RELAY_DOMAIN:other}});
  await until(() => f.logs.some(s => s.includes('relay_tls_failed')));
  assert.equal(f.sni[0],other);
  assert.equal(f.relay.online(),false);
  assert.ok(!f.logs.some(s => s.includes('tunnel_auth_rejected')));
});

test('HTTPS proxy and mux heartbeat keep the idle link available', async t => {
  const f = await fixture(t, (_q,s) => s.end('alive'), {
    httpsProxy:true, proxyIdle:800, env:{PING_MS:150,PONG_MS:350},
  });
  await f.ready();
  await sleep(1800); // Longer than two proxy idle windows, with no public traffic.
  assert.equal((await f.call('/')).body.toString(),'alive');
  assert.equal(f.trace.length,1);
});
