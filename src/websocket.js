'use strict';
const { Duplex } = require('node:stream');
const h2 = require('node:http2');
const driver = require('../vendor/node_modules/websocket-driver');

// v2 adds raw TCP/UDP streams beside HTTP streams. Both ends must run v2:
// a v1 peer fails the subprotocol check explicitly instead of half-working.
const protocol = 'loopback-mux.v2';
const options = { protocols: [protocol], maxLength: 256 * 1024 };

// A binary WebSocket message is a segment of the HTTP/2 byte stream.
// The socket's drain event limits pending writes, and push(false) pauses reads.
function bridge(ws, socket) {
  let pendingDrain;
  const channel = new Duplex({
    read() { socket.resume(); },
    write(bytes, encoding, done) {
      let offset = 0;
      function pump() {
        pendingDrain = undefined;
        if (socket.destroyed) return done(new Error('closed'));
        while (offset < bytes.length) {
          const end = Math.min(offset + 32768, bytes.length);
          ws.binary(bytes.subarray(offset, end));
          offset = end;
          if (socket.writableNeedDrain) {
            pendingDrain = { pump, done };
            socket.once('drain', pump);
            return;
          }
        }
        done();
      }
      pump();
    },
    destroy(err, done) {
      if (pendingDrain) {
        socket.off('drain', pendingDrain.pump);
        pendingDrain.done(new Error('closed'));
        pendingDrain = undefined;
      }
      socket.destroy();
      done(err);
    },
  });
  channel.on('error', () => {}); // Protocol errors are logged by category at the session owner.
  ws.on('error', () => channel.destroy(new Error('websocket error')));
  ws.on('close', () => channel.destroy());
  ws.on('message', ({ data }) => {
    if (!Buffer.isBuffer(data)) return channel.destroy(new Error('binary messages required'));
    if (!channel.push(data)) socket.pause();
  });
  ws.io.on('data', bytes => socket.write(bytes));
  socket.on('data', bytes => ws.parse(bytes));
  socket.once('end', () => channel.destroy());
  socket.once('close', () => channel.destroy());
  socket.once('error', () => channel.destroy(new Error('socket error')));
  socket.setTimeout(0);
  return channel;
}

function sessionFor(side, channel, c) {
  const settings = { maxConcurrentStreams: c.streams, maxHeaderListSize: 32768, enablePush: false };
  const opts = { settings, maxSessionMemory: 16, maxHeaderListPairs: 128 };
  const session = side === 'relay'
    ? h2.connect('http://tunnel.invalid', { ...opts, createConnection: () => channel })
    : h2.performServerHandshake(channel, opts);
  // PING/ACK tests the entire mux path in both directions, even with no HTTP requests.
  let timer;
  let ackTimer;
  const handshake = setTimeout(() => session.destroy(), c.handshake);
  const beat = () => {
    if (session.destroyed || session.closed) return;
    ackTimer = setTimeout(() => session.destroy(), c.pong);
    try {
      if (!session.ping(err => {
        clearTimeout(ackTimer);
        if (err) session.destroy();
        else if (!session.destroyed && !session.closed) timer = setTimeout(beat, c.heartbeat);
      })) session.destroy();
    } catch { session.destroy(); }
  };
  session.once('remoteSettings', () => {
    clearTimeout(handshake);
    timer = setTimeout(beat, c.heartbeat);
  });
  session.on('error', () => session.destroy());
  session.on('goaway', () => session.destroy());
  session.once('close', () => {
    clearTimeout(handshake); clearTimeout(timer); clearTimeout(ackTimer);
    channel.destroy();
  });
  channel.once('close', () => session.destroy());
  return session;
}
module.exports = { driver, protocol, options, bridge, sessionFor };
