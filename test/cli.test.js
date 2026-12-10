'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs'), path = require('node:path');
const http = require('node:http'), https = require('node:https'), net = require('node:net');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { relayName, token, getDir, getCert, getKey, listen, close, until, exchange } = require('./support');

function child(role, cfg, env) {
  const configPath = path.join(getDir(), role + '.json');
  fs.writeFileSync(configPath, JSON.stringify(cfg), { mode:0o600 });
  const program = process.env.TUNNEL_BIN_DIR ? path.resolve(process.env.TUNNEL_BIN_DIR, role) : process.execPath;
  const args = process.env.TUNNEL_BIN_DIR ? [] : [path.join(__dirname,'..',role + '.js')];
  const proc = spawn(program, [...args,'--config',configPath], {
    env, stdio:['ignore','pipe','pipe'],
  });
  const logs = [];
  let pending = '', stderr = '', exited = false;
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', text => {
    const lines = (pending + text).split('\n'); pending = lines.pop();
    for (const line of lines) logs.push(JSON.parse(line));
  });
  proc.stderr.on('data', b => { stderr += b; });
  const done = once(proc,'exit').then(() => { exited = true; });
  return { logs, stop:async () => { if (!exited) proc.kill('SIGTERM'); await done; },
    allOutput:() => JSON.stringify(logs) + stderr };
}

// Same operations as a single TLS-terminating reverse proxy. This checks the relay's
// plaintext loopback contract and forwarded headers without requiring a Caddy installation.
function edgeServer(port) {
  const sockets = new Set();
  const edge = https.createServer({ cert:getCert(), key:getKey() }, (req,res) => {
    const up = http.request({host:'127.0.0.1', port, method:req.method, path:req.url, agent:false,
      headers:{...req.headers, 'x-forwarded-for':'192.0.2.42', 'x-forwarded-proto':'https'} },
      reply => { res.writeHead(reply.statusCode, reply.headers); reply.pipe(res); });
    up.on('error', () => { res.writeHead(502); res.end(); }); req.pipe(up);
  });
  edge.on('upgrade', (req,socket,head) => {
    const up = net.connect(port, '127.0.0.1');
    for (const [a,b] of [[up,socket],[socket,up]]) {
      sockets.add(a); a.on('error', () => a.destroy()); a.on('close', () => { sockets.delete(a); b.destroy(); });
    }
    up.on('connect', () => {
      const headers = [];
      for (let i=0; i<req.rawHeaders.length; i+=2) headers.push(req.rawHeaders[i] + ': ' + req.rawHeaders[i+1]);
      up.write('GET /tunnel HTTP/1.1\r\n' + headers.join('\r\n') + '\r\n\r\n');
      if (head.length) up.write(head);
      socket.pipe(up).pipe(socket);
    });
  });
  return { edge, stop:async () => { for (const s of sockets) s.destroy(); await close(edge); } };
}
for (const behindEdge of [false,true]) {
  test('foreground CLI via CONNECT on port 1234, ' + (behindEdge ? 'loopback backend behind TLS edge' : 'relay TLS'), async t => {
    const publicHost = relayName + ':1234';
    const application = http.createServer((q,s) => s.end(JSON.stringify({
      target:q.url, host:q.headers.host, ip:q.headers['x-forwarded-for'], proto:q.headers['x-forwarded-proto'],
    })));
    const appPort = await listen(application);
    const reservation = http.createServer(), relayPort = await listen(reservation);
    await close(reservation);
    const edge = behindEdge ? edgeServer(relayPort) : null;
    const publicPort = behindEdge ? await listen(edge.edge) : relayPort;
    const credential = randomBytes(16).toString('hex');
    const auth = 'Basic ' + Buffer.from('fixture:' + credential).toString('base64');
    const proxy = http.createServer(), sockets = new Set(), connects = [];
    proxy.on('connect', (q,s,head) => {
      connects.push(q.url);
      if (q.url !== publicHost || q.headers['proxy-authorization'] !== auth) return s.destroy();
      const dest = net.connect(publicPort,'127.0.0.1');
      for (const [a,b] of [[dest,s],[s,dest]]) {
        sockets.add(a); a.on('error',() => a.destroy()); a.on('close',() => { sockets.delete(a); b.destroy(); });
      }
      dest.on('connect',() => {
        s.write('HTTP/1.1 200 OK\r\n\r\n');
        if (head.length) dest.write(head);
        s.pipe(dest).pipe(s);
      });
    });
    const proxyPort = await listen(proxy);
    const tokenFile = path.join(getDir(),'token');
    fs.writeFileSync(tokenFile,token + '\n',{mode:0o600});
    const base = {RELAY_DOMAIN:relayName,RELAY_PORT:1234,TOKEN_FILE:tokenFile,RETRY_MIN_MS:200,RETRY_MAX_MS:400};
    const caFile = path.join(getDir(),'cert.pem');
    const env = { PATH:process.env.PATH, NODE_EXTRA_CA_CERTS:caFile,
      HTTPS_PROXY:'http://fixture:' + credential + '@127.0.0.1:' + proxyPort, NO_PROXY:'*' };
    const relay = child('relay',{...base,LISTEN_ADDR:'127.0.0.1:' + relayPort,
      ...(behindEdge ? {} : { TLS_CERT_FILE:caFile, TLS_KEY_FILE:path.join(getDir(),'key.pem') })},env);
    let client;
    t.after(async () => {
      if (client) await client.stop(); await relay.stop();
      for (const s of sockets) s.destroy();
      await Promise.all([close(proxy),close(application),edge?.stop()]);
      for (const secret of [token,credential,auth]) assert.ok(!(relay.allOutput() + (client?.allOutput() || '')).includes(secret));
    });
    await until(() => relay.logs.some(l => l.event === 'relay_listening'));
    client = child('client',{...base,LOCAL_TARGET:'127.0.0.1:' + appPort},env);
    await until(() => relay.logs.some(l => l.event === 'tunnel_online'));
    const forward = () => exchange(publicPort,'/test?a=%2F', {headers:{host:publicHost, 'x-forwarded-for':'198.51.100.77'}});
    const r = await forward();
    assert.equal(r.status,200); assert.deepEqual(JSON.parse(r.body),{
      target:'/test?a=%2F', host:publicHost, ip:behindEdge?'192.0.2.42':'127.0.0.1', proto:'https',
    });
    assert.deepEqual(connects,[publicHost]);
    for (const s of sockets) s.destroy();
    await until(() => relay.logs.some(l => l.event === 'tunnel_offline'));
    await until(() => relay.logs.filter(l => l.event === 'tunnel_online').length === 2);
    assert.equal((await forward()).status,200);
    await client.stop(); await until(() => relay.logs.filter(l => l.event === 'tunnel_offline').length === 2);
    assert.equal((await forward()).status,503);
  });
}
