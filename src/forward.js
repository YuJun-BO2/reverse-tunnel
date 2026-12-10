'use strict';
const http = require('node:http');
const net = require('node:net');
const { constants: H2 } = require('node:http2');

const hop = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'http2-settings']);
function fields(input) {
  const result = Object.create(null);
  const drop = new Set(String(input.connection || '').toLowerCase().split(',').map(s => s.trim()));
  for (const [name, value] of Object.entries(input)) {
    if (name[0] === ':' || name === 'host' || hop.has(name) || drop.has(name) ||
        name.startsWith('x-tunnel-')) continue;
    result[name] = value;
  }
  return result;
}
function requestFields(input) {
  const headers = fields(input);
  for (const key of Object.keys(headers)) {
    if (key === 'forwarded' || key === 'x-real-ip' || key.startsWith('x-forwarded-')) delete headers[key];
  }
  delete headers.expect; // HTTP/1.1 Continue is handled at the ingress.
  return headers;
}
function allowedPath(method, path) {
  return typeof path === 'string' && path.startsWith('/') && !/[\r\n#]/.test(path) &&
    method !== 'CONNECT' && method !== 'TRACE';
}
function stopStream(s) {
  if (!s.closed && !s.destroyed) s.close(H2.NGHTTP2_CANCEL);
}
function fail(res, status, message) {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) return res.destroy();
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
  res.end(message + '\n');
}
// Mark clean HTTP message completion inside the mux. A transport reset can otherwise
// look like a normal 'end' on the Node readable side of a chunked response.
const completionTrailer = 'x-tunnel-body-complete';
function bodyless(method, status) {
  return method === 'HEAD' || status === 204 || status === 304;
}
function respond(stream, method, headers) {
  const trailers = !bodyless(method, headers[':status']);
  if (trailers) stream.once('wantTrailers', () => {
    if (!stream.destroyed && !stream.closed) stream.sendTrailers({ [completionTrailer]: '1' });
  });
  stream.respond(headers, { waitForTrailers: trailers });
}
function forwardPublic(req, res, session, config) {
  const headers = requestFields(req.headers);
  const viaCaddy = !config.tls;
  const ip = viaCaddy && net.isIP(req.headers['x-forwarded-for'] || '')
    ? req.headers['x-forwarded-for'] : req.socket.remoteAddress;
  const proto = viaCaddy && req.headers['x-forwarded-proto'] === 'http' ? 'http' : 'https';
  Object.assign(headers, {
    ':method': req.method, ':path': req.url, ':scheme': proto, ':authority': req.headers.host,
    'x-forwarded-for': ip, 'x-forwarded-proto': proto, 'x-forwarded-host': req.headers.host,
  });
  let stream;
  try { stream = session.request(headers, { endStream: false }); }
  catch { return fail(res, 503, 'Tunnel unavailable'); }
  let answered = false, complete = false;
  stream.once('trailers', trailers => { complete = trailers[completionTrailer] === '1'; });
  const timeout = () => { fail(res, 502, 'Upstream timeout'); stopStream(stream); };
  const headerTimer = setTimeout(timeout, config.headers);
  stream.setTimeout(config.idle, timeout);
  stream.on('response', reply => {
    clearTimeout(headerTimer);
    if (res.destroyed) return stopStream(stream);
    answered = true;
    try {
      res.writeHead(reply[':status'], fields(reply));
      res.flushHeaders();
      const empty = bodyless(req.method, reply[':status']);
      stream.pipe(res, { end: false });
      stream.once('end', () => {
        if (empty || complete) res.end();
        else res.destroy();
      });
    } catch { fail(res, 502, 'Invalid upstream response'); stopStream(stream); }
  });
  stream.on('error', () => fail(res, 502, 'Tunnel interrupted'));
  stream.once('close', () => {
    clearTimeout(headerTimer);
    req.unpipe(stream);
    if (!answered || stream.rstCode || !stream.readableEnded) fail(res, 502, 'Tunnel interrupted');
  });
  res.once('close', () => { if (!res.writableFinished) stopStream(stream); });
  req.once('aborted', () => stopStream(stream));
  req.on('error', () => stopStream(stream));
  req.pipe(stream);
}

function forwardLocal(stream, h, config, agent) {
  stream.on('error', () => {});
  if (!allowedPath(h[':method'], h[':path']) || !config.acceptsHost(h[':authority']) ||
      h.upgrade || h[':protocol'] || !['https','http'].includes(h[':scheme'])) {
    respond(stream,h[':method'],{ ':status': 403 }); stream.end(); return;
  }
  const headers = requestFields(h);
  headers.host = h[':authority'];
  headers['x-forwarded-host'] = h[':authority'];
  headers['x-forwarded-proto'] = h[':scheme'];
  if (net.isIP(h['x-forwarded-for'] || '')) headers['x-forwarded-for'] = h['x-forwarded-for'];
  let upstream, response, headerTimer;
  const bad = () => {
    clearTimeout(headerTimer);
    if (stream.closed || stream.destroyed || stream.writableEnded) return;
    if (stream.headersSent) return stopStream(stream);
    respond(stream,h[':method'],{ ':status': 502, 'cache-control': 'no-store', 'content-type': 'text/plain' });
    stream.end('Local HTTP service unavailable\n');
  };
  try {
    // The destination is always a literal from the process configuration.
    // node:http performs one origin request and never follows redirects.
    upstream = http.request({ hostname: config.target.host, port: config.target.port,
      method: h[':method'], path: h[':path'], headers, agent, maxHeaderSize: 32768 });
  } catch { return bad(); }
  const expire = () => { bad(); upstream.destroy(); response?.destroy(); };
  headerTimer = setTimeout(expire, config.headers);
  upstream.setTimeout(config.idle, expire);
  upstream.on('error', bad);
  upstream.on('upgrade', (_res, socket) => { socket.destroy(); bad(); });
  upstream.on('response', r => {
    response = r;
    clearTimeout(headerTimer);
    r.on('error', bad);
    if (stream.closed || stream.destroyed) return r.destroy();
    try {
      respond(stream,h[':method'],{ ...fields(r.headers), ':status': r.statusCode });
      r.pipe(stream);
    } catch { bad(); r.destroy(); }
  });
  stream.setTimeout(config.idle, expire);
  stream.once('close', () => {
    clearTimeout(headerTimer);
    stream.unpipe(upstream);
    if (!response?.complete || !upstream.writableFinished) upstream.destroy();
    if (response && !response.complete) response.destroy();
  });
  stream.pipe(upstream);
}
module.exports = { allowedPath, fail, forwardPublic, forwardLocal };
