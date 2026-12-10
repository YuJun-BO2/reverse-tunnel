'use strict';
const http = require('node:http');
const https = require('node:https');
const tls = require('node:tls');
const net = require('node:net');
const { setTimeout: delay } = require('node:timers/promises');
const { driver, protocol, options, bridge, sessionFor } = require('./websocket');
const { forwardLocal } = require('./forward');
const { handleRawStream } = require('./raw');

function attempt(c, log, signal) {
  return new Promise(resolve => {
    const p = c.proxy;
    let stage = 'proxy_connect', status, raw, secure, session, channel, onlineAt, ended = false;
    const timer = setTimeout(() => finish(stage + '_timeout'), c.handshake);
    const agent = new http.Agent({ keepAlive: true, maxSockets: c.streams, maxFreeSockets: 8, proxyEnv: {} });
    const stop = () => finish('stopped');
    let connect;
    function finish(reason) {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      session?.destroy(); channel?.destroy(); secure?.destroy(); raw?.destroy();
      connect?.destroy(); agent.destroy();
      log(reason === 'stopped' ? 'info' : 'warn', 'tunnel_down', { reason, ...(status ? { status } : {}) });
      resolve(onlineAt ? Date.now() - onlineAt : 0);
    }
    if (signal.aborted) return stop();
    signal.addEventListener('abort', stop, { once: true });
    const destination = c.domain + ':' + c.port;
    const headers = { host: destination };
    if (p.auth) headers['proxy-authorization'] = p.auth;
    // Only the proxy endpoint is eligible for local DNS lookup.
    // In particular, never pass the relay hostname to net.connect().
    const ProxyAgent = p.secure ? https.Agent : http.Agent;
    const proxyAgent = new ProxyAgent({ keepAlive: false, proxyEnv: {} });
    connect = (p.secure ? https : http).request({
      hostname: p.host, port: p.port, method: 'CONNECT', path: destination,
      headers, agent: proxyAgent, maxHeaderSize: 16384,
      ...(p.secure ? { rejectUnauthorized: true, minVersion: 'TLSv1.2',
        servername: net.isIP(p.host) ? undefined : p.host, ca: c.ca } : {}),
    });
    connect.once('error', () => finish(stage + '_failed'));
    connect.on('connect', (res, socket, head) => {
      raw = socket;
      socket.on('error', () => finish(stage + '_failed'));
      if (ended) return socket.destroy();
      if (res.statusCode !== 200) { status = res.statusCode; return finish('proxy_denied'); }
      if (head.length) { return finish('unexpected_connect_payload'); }
      stage = 'relay_tls';
      secure = tls.connect({ socket, servername: c.domain, rejectUnauthorized: true,
        minVersion: 'TLSv1.2', ALPNProtocols: ['http/1.1'], ca: c.ca });
      secure.once('error', () => finish(stage + '_failed'));
      secure.once('close', () => finish(stage + '_closed'));
      secure.once('secureConnect', () => {
        stage = 'websocket';
        const ws = driver.client('wss://' + c.authority + '/tunnel', options);
        ws.setHeader('Authorization', 'Bearer ' + c.token);
        ws.once('error', () => {
          if (ws.statusCode && ws.statusCode !== 101) status = ws.statusCode;
          finish(stage + '_failed');
        });
        channel = bridge(ws, secure);
        ws.once('open', () => {
          if (ws.protocol !== protocol) return finish('protocol_mismatch');
          stage = 'mux';
          session = sessionFor('client', channel, c);
          session.on('stream', (stream, h) => {
            if (h['x-tunnel-protocol']) handleRawStream(stream, h, c, log);
            else forwardLocal(stream, h, c, agent);
          });
          session.once('remoteSettings', () => {
            clearTimeout(timer); stage = 'session'; onlineAt = Date.now(); log('info', 'tunnel_online');
          });
          session.once('close', () => finish('session_closed'));
        });
        ws.start();
      });
    });
    connect.end();
  });
}
async function runClient(c, log, signal) {
  let ceiling = c.retryMin;
  while (!signal.aborted) {
    const uptime = await attempt(c, log, signal);
    if (signal.aborted) break;
    if (uptime >= 2 * (c.heartbeat + c.pong)) ceiling = c.retryMin;
    const ms = Math.floor(ceiling * (0.5 + Math.random() * 0.5));
    log('info', 'retry_scheduled', { delay_ms: ms });
    try { await delay(ms, undefined, { signal }); } catch { break; }
    ceiling = Math.min(c.retryMax, ceiling * 2);
  }
}
module.exports = { runClient };
