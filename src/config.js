'use strict';
const fs = require('node:fs');
const net = require('node:net');
const { createHash, createHmac, randomBytes, timingSafeEqual } = require('node:crypto');

function port(value) {
  return /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 65535;
}
function endpoint(value, loopback) {
  const match = /^(?:\[([^\]]+)\]|([^:]+)):(\d+)$/.exec(value);
  const host = match && (match[1] || match[2]);
  if (!host || !net.isIP(host) || !port(match[3]) ||
      (loopback && host !== '127.0.0.1' && host !== '::1')) {
    throw new Error(loopback ? 'expected 127.0.0.1:port or [::1]:port' : 'expected literal IP:port');
  }
  return { host, port: Number(match[3]) };
}
function domain(value) {
  const name = String(value || '').toLowerCase();
  if (net.isIP(name) || !name.includes('.') || name.length > 253 ||
      !name.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    throw new Error('RELAY_DOMAIN must be an ASCII DNS name without a port');
  }
  // WHATWG URLs also interpret decimal, octal and shortened IPv4 forms.
  if (new URL('https://' + name).hostname !== name) throw new Error('invalid RELAY_DOMAIN');
  return name;
}
function number(value, fallback, min, max, key) {
  const n = Number(value ?? fallback);
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error('invalid ' + key);
  return n;
}
function proxySettings(env) {
  const value = ['HTTPS_PROXY','https_proxy','HTTP_PROXY','http_proxy','ALL_PROXY','all_proxy']
    .map(k => env[k]).find(Boolean);
  if (!value) throw new Error('an HTTP CONNECT proxy is required');
  try {
    const u = new URL(value);
    if (!['http:', 'https:'].includes(u.protocol) || !u.hostname || u.pathname !== '/' ||
        u.search || u.hash) throw new Error();
    const username = decodeURIComponent(u.username);
    const password = decodeURIComponent(u.password);
    if (username.includes(':') || (!username && password)) throw new Error();
    return { secure: u.protocol === 'https:', host: u.hostname.replace(/^\[|\]$/g, ''),
      port: Number(u.port || (u.protocol === 'https:' ? 443 : 80)),
      auth: username ? 'Basic ' + Buffer.from(username + ':' + password).toString('base64') : undefined };
  } catch { throw new Error('invalid HTTP CONNECT proxy configuration'); }
}
function config(role, settings, env = process.env) {
  const e = { ...settings, ...env };
  let token = e.TUNNEL_TOKEN;
  if (!token && e.TOKEN_FILE) {
    try { token = fs.readFileSync(e.TOKEN_FILE, 'utf8').replace(/\r?\n$/, ''); }
    catch { throw new Error('cannot read TOKEN_FILE'); }
  }
  if (typeof token !== 'string' || !/^[A-Za-z0-9._~+/=-]{32,512}$/.test(token)) {
    throw new Error('set a random TUNNEL_TOKEN or TOKEN_FILE (32–512 token characters)');
  }
  const time = (k, def) => number(e[k], def, 100, 3600000, k);
  const c = {
    domain: domain(e.RELAY_DOMAIN), token,
    port: number(e.RELAY_PORT, 443, 1, 65535, 'RELAY_PORT'),
    handshake: time('HANDSHAKE_MS', 45000), heartbeat: time('PING_MS', 15000),
    pong: time('PONG_MS', 10000), idle: time('STREAM_IDLE_MS', 90000),
    headers: time('RESPONSE_HEADERS_MS', 60000),
    streams: number(e.MAX_STREAMS, 64, 1, 512, 'MAX_STREAMS'),
    paths: new Set(String(e.LOG_PATHS || '/').split(',').filter(p => /^\/[A-Za-z0-9_./-]*$/.test(p))),
  };
  c.authority = c.port === 443 ? c.domain : c.domain + ':' + c.port;
  c.acceptsHost = host => [c.domain, c.domain + ':443', c.authority].includes(String(host).toLowerCase());
  if (role === 'client') {
    c.target = endpoint(e.LOCAL_TARGET || '127.0.0.1:8080', true);
    c.proxy = proxySettings(env);
    c.retryMin = time('RETRY_MIN_MS', 2000);
    c.retryMax = time('RETRY_MAX_MS', 60000);
    if (c.retryMin > c.retryMax) throw new Error('RETRY_MIN_MS exceeds RETRY_MAX_MS');
  } else {
    if (!!e.TLS_CERT_FILE !== !!e.TLS_KEY_FILE) throw new Error('set both TLS_CERT_FILE and TLS_KEY_FILE');
    c.listen = endpoint(e.LISTEN_ADDR || (e.TLS_CERT_FILE ? '0.0.0.0:' + c.port : '127.0.0.1:9000'), !e.TLS_CERT_FILE);
    if (e.TLS_CERT_FILE) {
      try { c.tls = { cert: fs.readFileSync(e.TLS_CERT_FILE), key: fs.readFileSync(e.TLS_KEY_FILE) }; }
      catch { throw new Error('cannot read TLS certificate or key file'); }
    }
  }
  return c;
}
function equalToken(header, token) {
  if (typeof header !== 'string') return false;
  const digest = v => createHash('sha256').update(v).digest();
  return timingSafeEqual(digest(header), digest('Bearer ' + token));
}
function logger(write = line => process.stdout.write(line + '\n')) {
  return (level, event, fields = {}) => write(JSON.stringify({ time: new Date().toISOString(), level, event, ...fields }));
}
function pathLogger(paths) {
  const key = randomBytes(32);
  return target => {
    const path = target.split('?', 1)[0];
    return paths.has(path) ? path : '#' + createHmac('sha256', key).update(path).digest('hex').slice(0, 16);
  };
}
module.exports = { config, endpoint, equalToken, logger, pathLogger };
