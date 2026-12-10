'use strict';
const http = require('node:http');
const https = require('node:https');
const { equalToken, pathLogger } = require('./config');
const { driver, protocol, options, bridge, sessionFor } = require('./websocket');
const { allowedPath, fail, forwardPublic } = require('./forward');
const { startRouteListeners } = require('./raw');

function startRelay(c, log) {
  const server = c.tls ? https.createServer({ ...c.tls, minVersion: 'TLSv1.2' }) : http.createServer();
  const pathForLog = pathLogger(c.paths);
  const authorityOK = req => c.acceptsHost(req.headers.host);
  let current;
  // Raw TCP/UDP listeners share the HTTP concurrency budget. When the
  // tunnel drops, listeners stay bound but new connections are refused
  // immediately and live raw sessions are torn down; reconnect restores
  // forwarding without restarting the relay.
  const routes = startRouteListeners(c, log,
    () => {
      if (!current?.ready || current.session.destroyed || current.session.closed) return null;
      const limit = Math.min(c.streams, current.session.remoteSettings.maxConcurrentStreams);
      if (current.count >= limit) return null;
      current.count++;
      return current;
    },
    owner => { owner.count--; });
  server.headersTimeout = c.handshake;
  server.requestTimeout = 0; // Bodies can stream, subject to the per-stream idle/header deadlines.
  server.setTimeout(c.idle, socket => socket.destroy());
  server.on('clientError', (_err, socket) => socket.destroy());
  server.on('request', (req, res) => {
    const start = performance.now();
    res.once('close', () => log('info', 'request', {
      method: http.METHODS.includes(req.method) ? req.method : 'OTHER', path: pathForLog(req.url),
      status: res.headersSent ? res.statusCode : 499, complete: res.writableFinished,
      duration_ms: Math.round(performance.now() - start),
    }));
    if (!authorityOK(req)) return fail(res, 421, 'Unknown public host');
    if (req.url.split('?',1)[0] === '/tunnel') {
      if (!equalToken(req.headers.authorization, c.token)) {
        log('warn', 'tunnel_auth_rejected'); return fail(res, 401, 'Unauthorized');
      }
      return fail(res, 400, 'WebSocket upgrade required');
    }
    if (!allowedPath(req.method, req.url) || equalToken(req.headers.authorization, c.token))
      return fail(res, 403, 'Request disallowed');
    if (!current?.ready || current.session.destroyed || current.session.closed)
      return fail(res, 503, 'Tunnel offline');
    const limit = Math.min(c.streams, current.session.remoteSettings.maxConcurrentStreams);
    if (current.count >= limit) return fail(res, 503, 'Tunnel busy');
    const owner = current;
    owner.count++;
    res.once('close', () => owner.count--);
    forwardPublic(req, res, owner.session, c);
  });
  function reject(socket, code) {
    if (socket.destroyed) return;
    socket.end('HTTP/1.1 ' + code + ' ' + http.STATUS_CODES[code] +
      '\r\nConnection: close\r\nContent-Length: 0\r\nCache-Control: no-store\r\n\r\n');
    socket.setTimeout(1000, () => socket.destroy());
  }
  server.on('connect', (_req, socket) => reject(socket, 405));
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    if (!authorityOK(req)) return reject(socket, 421);
    if (req.url !== '/tunnel') return reject(socket, 404);
    if (!equalToken(req.headers.authorization, c.token)) {
      log('warn', 'tunnel_auth_rejected'); return reject(socket, 401);
    }
    if (req.headers.origin || !driver.isWebSocket(req) || req.headers['sec-websocket-version'] !== '13' ||
        req.headers['sec-websocket-protocol'] !== protocol ||
        !/^[A-Za-z0-9+/]{22}==$/.test(req.headers['sec-websocket-key'] || '')) return reject(socket, 400);
    if (current) return reject(socket, 409);
    const ws = driver.http(req, options);
    const channel = bridge(ws, socket);
    if (!ws.start()) return channel.destroy();
    const session = sessionFor('relay', channel, c);
    const owner = { session, ready: false, count: 0, rawCleanups: new Set() };
    current = owner;
    session.once('remoteSettings', () => { owner.ready = true; log('info', 'tunnel_online'); });
    session.once('close', () => {
      if (current === owner) current = undefined;
      for (const cleanup of [...owner.rawCleanups]) cleanup();
      log('warn', 'tunnel_offline');
    });
    if (head.length) ws.parse(head);
  });
  return {
    server, routes, online: () => !!current?.ready,
    listen: async () => {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(c.listen.port, c.listen.host, () => {
          server.off('error', reject); log('info', 'relay_listening'); resolve();
        });
      });
      try { await routes.listen(); }
      catch (err) {
        await routes.close().catch(() => {});
        await new Promise(done => { server.close(done); server.closeAllConnections(); });
        throw err;
      }
    },
    close: async () => {
      current?.session.destroy();
      await routes.close();
      await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    },
  };
}
module.exports = { startRelay };
