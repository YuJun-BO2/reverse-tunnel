'use strict';
const fs = require('node:fs');
const { config, logger } = require('./config');

async function main(role) {
  const args = process.argv.slice(2);
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
    console.log('Usage: ' + role + ' [--config FILE]\n' +
      '       ' + role + ' --check-routes FILE  (offline route manifest validation)\n' +
      'JSON keys can also be environment variables. Environment wins.\n' +
      'Both: RELAY_DOMAIN, RELAY_PORT (443), TUNNEL_TOKEN or TOKEN_FILE, HANDSHAKE_MS, PING_MS, PONG_MS,\n' +
      '      STREAM_IDLE_MS, RESPONSE_HEADERS_MS, MAX_STREAMS, ROUTES_FILE or TCP_ROUTES/UDP_ROUTES,\n' +
      '      UDP_IDLE_MS, MAX_UDP_SESSIONS\n' +
      (role === 'relay' ? 'Relay: LISTEN_ADDR, TLS_CERT_FILE, TLS_KEY_FILE, LOG_PATHS, ROUTES_LISTEN_HOST' :
        'Client: LOCAL_TARGET, RETRY_MIN_MS, RETRY_MAX_MS, HTTPS_PROXY / HTTP_PROXY / ALL_PROXY (env only)'));
    return;
  }
  let settings = {};
  if (args.length) {
    if (args.length !== 2 || !['--config', '--check-routes'].includes(args[0])) {
      throw new Error('expected --config FILE, --check-routes FILE or --help');
    }
    try {
      settings = JSON.parse(fs.readFileSync(args[1], 'utf8'));
      if (!settings || Array.isArray(settings) || typeof settings !== 'object') throw new Error();
    } catch { throw new Error('invalid or unreadable configuration file'); }
  }
  if (args[0] === '--check-routes') {
    const { readRouteTable } = require('./routes');
    const table = readRouteTable(settings, process.env.RELAY_PORT);
    console.log(JSON.stringify({ event: 'route_manifest_valid', relay_port: table.relayPort, ...table.counts }));
    return;
  }
  const c = config(role, settings);
  const log = logger();
  const stop = new AbortController();
  process.once('SIGTERM', () => stop.abort());
  process.once('SIGINT', () => stop.abort());
  if (role === 'client') return require('./client').runClient(c, log, stop.signal);
  let relay;
  try { relay = require('./relay').startRelay(c, log); await relay.listen(); }
  catch { throw new Error('cannot start listener: check address, permissions, certificate and key'); }
  if (stop.signal.aborted) return relay.close();
  stop.signal.addEventListener('abort', () => relay.close(), { once: true });
}
module.exports = function run(role) {
  main(role).catch(err => {
    // Configuration failures may mention variable names, but never interpolate the input.
    const safe = /^(expected |RELAY_DOMAIN |invalid |set |cannot |RETRY_MIN_MS exceeds |an HTTP CONNECT proxy is required)/;
    const message = safe.test(err.message) && err.constructor === Error ? err.message : 'startup failed';
    logger(line => process.stderr.write(line + '\n'))('error', 'startup', { message });
    process.exitCode = 1;
  });
};
