'use strict';
const net = require('node:net');
const dgram = require('node:dgram');
const { constants: H2 } = require('node:http2');

// Raw TCP/UDP streams share the HTTP/2 session with HTTP streams. They are
// distinguished by x-tunnel-protocol / x-tunnel-public-port request headers,
// which the public HTTP ingress strips, so visitors cannot forge them.
// The client only dials 127.0.0.1:<local> from its own route table allowlist.
const MAX_DATAGRAM = 65507;
const MAX_QUEUED_BYTES = 4 * 1024 * 1024;

function encodeFrame(payload) {
  const frame = Buffer.allocUnsafe(2 + payload.length);
  frame.writeUInt16BE(payload.length, 0);
  payload.copy(frame, 2);
  return frame;
}

// Incremental parser preserving UDP datagram boundaries over the byte stream.
class FrameParser {
  constructor(onFrame) { this.onFrame = onFrame; this.buf = Buffer.alloc(0); }
  push(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    while (this.buf.length >= 2) {
      const len = this.buf.readUInt16BE(0);
      if (len > MAX_DATAGRAM) throw new Error('datagram too large');
      if (this.buf.length < 2 + len) break;
      const payload = Buffer.from(this.buf.subarray(2, 2 + len));
      this.buf = this.buf.subarray(2 + len);
      this.onFrame(payload);
    }
  }
}

// Writes framed datagrams respecting stream backpressure; drops (UDP
// semantics) once the queued bytes exceed the cap instead of growing forever.
class FrameSender {
  constructor(stream) {
    this.stream = stream; this.queue = []; this.queued = 0; this.waiting = false;
    stream.once('close', () => { this.queue = []; this.queued = 0; });
  }
  send(payload) {
    if (this.stream.destroyed || this.stream.closed || this.stream.writableEnded) return false;
    const frame = encodeFrame(payload);
    if (this.waiting || this.queue.length) {
      if (this.queued + frame.length > MAX_QUEUED_BYTES) return false;
      this.queue.push(frame); this.queued += frame.length;
      if (!this.waiting) this.flush();
      return true;
    }
    if (!this.stream.write(frame)) this.armDrain();
    return true;
  }
  armDrain() {
    this.waiting = true;
    this.stream.once('drain', () => { this.waiting = false; this.flush(); });
  }
  flush() {
    while (this.queue.length && !this.waiting) {
      const next = this.queue.shift(); this.queued -= next.length;
      if (!this.stream.write(next)) this.armDrain();
    }
  }
}

function stopStream(s) {
  if (s && !s.closed && !s.destroyed) s.close(H2.NGHTTP2_CANCEL);
}

// ---- client side -----------------------------------------------------------

function handleRawStream(stream, h, c, log) {
  stream.on('error', () => {});
  const protocol = h['x-tunnel-protocol'];
  const publicPort = Number(h['x-tunnel-public-port']);
  const local = (protocol === 'tcp' || protocol === 'udp') && Number.isInteger(publicPort)
    ? c.routes.localPortFor(protocol, publicPort) : undefined;
  if (local === undefined || h[':method'] !== 'POST' || h[':path'] !== '/tunnel-stream' ||
      !c.acceptsHost(h[':authority'])) {
    log('warn', 'raw_rejected', { protocol: protocol === 'udp' ? 'udp' : 'tcp' });
    try { stream.respond({ ':status': 403 }); } catch {}
    stream.end();
    return;
  }
  if (protocol === 'tcp') clientTcp(stream, publicPort, local, c, log);
  else clientUdp(stream, publicPort, local, c, log);
}

function clientTcp(stream, publicPort, local, c, log) {
  const start = performance.now();
  let bytesIn = 0, bytesOut = 0, connected = false, logged = false;
  const socket = net.connect({ port: local, host: '127.0.0.1', allowHalfOpen: true });
  socket.setNoDelay(true);
  const idle = setTimeout(() => { socket.destroy(); stopStream(stream); }, c.idle);
  const touch = () => idle.refresh();
  const finish = reason => {
    clearTimeout(idle);
    if (!logged) {
      logged = true;
      log('info', 'tcp_close', { side: 'client', public_port: publicPort, local_port: local,
        bytes_in: bytesIn, bytes_out: bytesOut, reason,
        duration_ms: Math.round(performance.now() - start) });
    }
  };
  const dialTimer = setTimeout(() => socket.destroy(new Error('dial timeout')), c.headers);
  socket.once('connect', () => {
    clearTimeout(dialTimer); connected = true;
    try { stream.respond({ ':status': 200 }); } catch { socket.destroy(); return; }
    log('info', 'tcp_open', { side: 'client', public_port: publicPort, local_port: local });
    socket.on('data', b => { bytesOut += b.length; touch(); });
    stream.on('data', b => { bytesIn += b.length; touch(); });
    // pipe() propagates FIN in each direction independently (half-close)
    // and pauses the source when the destination applies backpressure.
    socket.pipe(stream);
    stream.pipe(socket);
  });
  socket.on('error', () => {
    clearTimeout(dialTimer);
    if (!connected) {
      log('warn', 'tcp_dial_failed', { public_port: publicPort, local_port: local });
      try { stream.respond({ ':status': 502 }); } catch {}
      stream.end();
      finish('dial_failed');
    } else { stopStream(stream); finish('socket_error'); }
  });
  socket.once('close', () => { finish(connected ? 'closed' : 'dial_failed'); if (!stream.writableEnded) stream.end(); });
  stream.once('close', () => { socket.destroy(); finish('stream_closed'); });
}

function clientUdp(stream, publicPort, local, c, log) {
  const start = performance.now();
  let bytesIn = 0, bytesOut = 0, logged = false;
  const socket = dgram.createSocket('udp4');
  const sender = new FrameSender(stream);
  const idle = setTimeout(() => cleanup('idle'), c.udpIdle);
  const touch = () => idle.refresh();
  function cleanup(reason) {
    clearTimeout(idle);
    try { socket.close(); } catch {}
    if (!stream.writableEnded && !stream.destroyed) stream.end();
    if (!logged) {
      logged = true;
      log('info', 'udp_close', { side: 'client', public_port: publicPort, local_port: local,
        bytes_in: bytesIn, bytes_out: bytesOut, reason,
        duration_ms: Math.round(performance.now() - start) });
    }
  }
  const parser = new FrameParser(payload => {
    bytesIn += payload.length; touch();
    socket.send(payload, err => { if (err) cleanup('send_failed'); });
  });
  socket.on('message', payload => { bytesOut += payload.length; touch(); sender.send(payload); });
  socket.on('error', () => cleanup('socket_error'));
  stream.on('data', chunk => { try { parser.push(chunk); } catch { cleanup('bad_frame'); stopStream(stream); } });
  stream.once('end', () => cleanup('stream_end'));
  stream.once('close', () => cleanup('stream_closed'));
  socket.connect(local, '127.0.0.1', () => {
    try { stream.respond({ ':status': 200 }); } catch { cleanup('respond_failed'); return; }
    log('info', 'udp_open', { side: 'client', public_port: publicPort, local_port: local });
  });
}

// ---- relay side ------------------------------------------------------------
// acquire() returns the current tunnel owner (counting one stream against
// the concurrency limit) or null when offline/busy; release(owner) frees it.
// owner.rawCleanups is a Set of teardown callbacks run when the tunnel drops.

function openRawStream(owner, c, protocol, publicPort) {
  return owner.session.request({
    ':method': 'POST', ':path': '/tunnel-stream', ':scheme': 'https',
    ':authority': c.authority,
    'x-tunnel-protocol': protocol, 'x-tunnel-public-port': String(publicPort),
  }, { endStream: false });
}

function startRouteListeners(c, log, acquire, release) {
  const tcpServers = [], udpSockets = [], sessions = new Map();
  let udpCount = 0;

  for (const route of c.routes.entries.filter(r => r.protocol === 'tcp')) {
    const server = net.createServer({ allowHalfOpen: true }, socket => relayTcp(socket, route));
    server.on('error', () => log('error', 'tcp_listener_error', { public_port: route.public }));
    tcpServers.push({ server, route });
  }
  for (const route of c.routes.entries.filter(r => r.protocol === 'udp')) {
    const socket = dgram.createSocket('udp4');
    socket.on('message', (payload, rinfo) => relayUdp(socket, route, payload, rinfo));
    socket.on('error', () => log('error', 'udp_listener_error', { public_port: route.public }));
    udpSockets.push({ socket, route });
  }

  function relayTcp(socket, route) {
    const start = performance.now();
    socket.setNoDelay(true);
    socket.pause();
    const owner = acquire();
    if (!owner) {
      log('warn', 'tcp_rejected', { public_port: route.public, reason: 'offline_or_busy' });
      socket.destroy(); return;
    }
    let stream, bytesIn = 0, bytesOut = 0, released = false, logged = false;
    const cleanup = () => { socket.destroy(); stopStream(stream); };
    owner.rawCleanups.add(cleanup);
    const done = reason => {
      owner.rawCleanups.delete(cleanup);
      if (!released) { released = true; release(owner); }
      if (!logged) {
        logged = true;
        log('info', 'tcp_close', { side: 'relay', public_port: route.public, local_port: route.local,
          bytes_in: bytesIn, bytes_out: bytesOut, reason,
          duration_ms: Math.round(performance.now() - start) });
      }
    };
    try { stream = openRawStream(owner, c, 'tcp', route.public); }
    catch { socket.destroy(); return done('stream_failed'); }
    stream.on('error', () => { socket.destroy(); done('stream_error'); });
    const timer = setTimeout(() => { socket.destroy(); stopStream(stream); done('dial_timeout'); }, c.headers);
    stream.once('response', headers => {
      clearTimeout(timer);
      if (headers[':status'] !== 200) { socket.destroy(); stopStream(stream); return done('dial_failed'); }
      log('info', 'tcp_open', { side: 'relay', public_port: route.public, local_port: route.local });
      const idle = setTimeout(() => { socket.destroy(); stopStream(stream); done('idle'); }, c.idle);
      const touch = () => idle.refresh();
      socket.on('data', b => { bytesIn += b.length; touch(); });
      stream.on('data', b => { bytesOut += b.length; touch(); });
      socket.pipe(stream);
      stream.pipe(socket);
      socket.resume();
      socket.once('close', () => { clearTimeout(idle); done('closed'); });
      stream.once('close', () => { clearTimeout(idle); socket.destroy(); done('stream_closed'); });
    });
    socket.on('error', () => { stopStream(stream); done('socket_error'); });
    socket.once('close', () => { clearTimeout(timer); done('closed'); });
  }

  function relayUdp(socket, route, payload, rinfo) {
    const key = route.public + '|' + rinfo.address + '|' + rinfo.port;
    let session = sessions.get(key);
    if (!session) {
      if (udpCount >= c.maxUdpSessions) {
        log('warn', 'udp_rejected', { public_port: route.public, reason: 'session_limit' });
        return;
      }
      const owner = acquire();
      if (!owner) {
        log('warn', 'udp_rejected', { public_port: route.public, reason: 'offline_or_busy' });
        return;
      }
      let stream;
      try { stream = openRawStream(owner, c, 'udp', route.public); }
      catch { release(owner); return; }
      udpCount++;
      const start = performance.now();
      session = { stream, owner, ready: false, pending: [], bytesIn: 0, bytesOut: 0, done: false };
      session.sender = new FrameSender(stream);
      session.parser = new FrameParser(reply => {
        session.bytesOut += reply.length; session.touch();
        socket.send(reply, rinfo.port, rinfo.address, () => {});
      });
      session.touch = () => session.idle.refresh();
      session.idle = setTimeout(() => endSession('idle'), c.udpIdle);
      const cleanup = () => endSession('tunnel_offline');
      session.cleanup = cleanup;
      owner.rawCleanups.add(cleanup);
      function endSession(reason) {
        if (session.done) return;
        session.done = true;
        clearTimeout(session.idle);
        sessions.delete(key); udpCount--;
        owner.rawCleanups.delete(cleanup);
        stopStream(stream);
        release(owner);
        log('info', 'udp_close', { side: 'relay', public_port: route.public, local_port: route.local,
          bytes_in: session.bytesIn, bytes_out: session.bytesOut, reason,
          duration_ms: Math.round(performance.now() - start) });
      }
      session.end = endSession;
      stream.on('error', () => endSession('stream_error'));
      stream.on('data', chunk => { try { session.parser.push(chunk); } catch { endSession('bad_frame'); } });
      stream.once('close', () => endSession('stream_closed'));
      stream.once('response', headers => {
        if (headers[':status'] !== 200) return endSession('dial_failed');
        session.ready = true;
        log('info', 'udp_open', { side: 'relay', public_port: route.public, local_port: route.local });
        for (const queued of session.pending) session.sender.send(queued);
        session.pending = [];
      });
      sessions.set(key, session);
    }
    session.bytesIn += payload.length;
    session.touch();
    if (session.ready) session.sender.send(payload);
    else if (session.pending.length < 64) session.pending.push(Buffer.from(payload));
  }

  return {
    tcpServers, udpSockets,
    listen: async () => {
      for (const { server, route } of tcpServers) {
        await new Promise((resolve, reject) => {
          server.once('error', reject);
          server.listen(route.public, c.routesHost, () => {
            server.off('error', reject);
            log('info', 'tcp_listening', { public_port: route.public, local_port: route.local });
            resolve();
          });
        });
      }
      for (const { socket, route } of udpSockets) {
        await new Promise((resolve, reject) => {
          socket.once('error', reject);
          socket.bind(route.public, c.routesHost, () => {
            socket.off('error', reject);
            log('info', 'udp_listening', { public_port: route.public, local_port: route.local });
            resolve();
          });
        });
      }
    },
    close: async () => {
      for (const session of [...sessions.values()]) session.end('shutdown');
      await Promise.all([
        ...tcpServers.map(({ server }) => new Promise(done => {
          server.close(done); server.closeAllConnections?.();
        })),
        ...udpSockets.map(({ socket }) => new Promise(done => {
          try { socket.close(done); } catch { done(); }
        })),
      ]);
    },
  };
}

module.exports = { handleRawStream, startRouteListeners, FrameParser, encodeFrame, MAX_DATAGRAM };
