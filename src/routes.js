'use strict';

// A route manifest is local configuration. Never include arbitrary input, including
// unexpected key names, in diagnostics; it may contain deployment credentials.
function validPort(value) {
  return Number.isInteger(value) && value >= 1 && value <= 65535;
}

function readRouteTable(manifest, relayPortOverride) {
  const keys = ['RELAY_PORT', 'TCP_ROUTES', 'UDP_ROUTES'];
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) ||
      Object.keys(manifest).some(key => !keys.includes(key))) {
    throw new Error('invalid route manifest: expected only RELAY_PORT, TCP_ROUTES or UDP_ROUTES');
  }
  if (!Object.hasOwn(manifest, 'TCP_ROUTES') && !Object.hasOwn(manifest, 'UDP_ROUTES')) {
    throw new Error('invalid route manifest: include at least one route list (an empty list is valid)');
  }

  const configured = Object.hasOwn(manifest, 'RELAY_PORT') ? manifest.RELAY_PORT : 443;
  if (!validPort(configured)) throw new Error('invalid RELAY_PORT in route manifest');
  let relayPort = configured;
  if (relayPortOverride !== undefined) {
    if (!/^\d+$/.test(relayPortOverride) || !validPort(Number(relayPortOverride))) {
      throw new Error('invalid RELAY_PORT in environment');
    }
    relayPort = Number(relayPortOverride);
  }

  const ports = new Map();
  const list = [];
  const counts = { tcp: 0, udp: 0 };
  for (const [protocol, key] of [['tcp', 'TCP_ROUTES'], ['udp', 'UDP_ROUTES']]) {
    if (!Object.hasOwn(manifest, key)) continue;
    const entries = manifest[key];
    if (!Array.isArray(entries)) throw new Error('invalid ' + key + ': expected an array');
    for (const [index, route] of entries.entries()) {
      const label = key + '[' + index + ']';
      if (!route || typeof route !== 'object' || Array.isArray(route) ||
          Object.keys(route).length !== 2 || !Object.hasOwn(route, 'public') || !Object.hasOwn(route, 'local')) {
        throw new Error('invalid ' + label + ': expected exactly public and local');
      }
      if (!validPort(route.public) || !validPort(route.local)) {
        throw new Error('invalid ' + label + ': ports must be integers from 1 to 65535');
      }
      if (route.public === relayPort) throw new Error('invalid ' + label + ': public port conflicts with RELAY_PORT');
      if (ports.has(route.public)) throw new Error('invalid ' + label + ': duplicate public port');
      ports.set(route.public, { protocol, local: route.local });
      list.push({ protocol, public: route.public, local: route.local });
      counts[protocol]++;
    }
  }

  return {
    relayPort,
    counts,
    entries: list,
    localPortFor(protocol, publicPort) {
      const route = ports.get(publicPort);
      return route && route.protocol === protocol ? route.local : undefined;
    },
  };
}

module.exports = { readRouteTable };
