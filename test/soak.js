'use strict';
// Real elapsed time. Run explicitly with "make soak", independently of the quick tests.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: sleep } = require('node:timers/promises');
const { fixture, until, relayName } = require('./support');

test('31 minutes on one WSS via delayed CONNECT, then cut and reconnect', { timeout: 34 * 60000 }, async t => {
  const f = await fixture(t, (req,res) => res.end(req.url), {
    env: { RELAY_PORT:1234, HANDSHAKE_MS:45000, PING_MS:15000, PONG_MS:10000,
      RETRY_MIN_MS:2000, RETRY_MAX_MS:60000, STREAM_IDLE_MS:90000, RESPONSE_HEADERS_MS:60000 },
    proxyDelay:7000,
  });
  await until(f.relay.online, 50000);
  const start = performance.now();
  const duration = 31 * 60 * 1000;
  let sequence = 0;
  do {
    const route = '/probe?seq=' + sequence++;
    const r = await f.call(route, { headers: { host: relayName + ':1234' } });
    assert.equal(r.status, 200); assert.equal(r.body.toString(), route);
    assert.equal(f.trace.length, 1, 'tunnel was replaced during soak');
    if (sequence === 1 || sequence % 10 === 1)
      console.log('soak: checks=%d elapsed_s=%d CONNECTs=%d', sequence, Math.round((performance.now()-start)/1000), f.trace.length);
    const remaining = duration - (performance.now()-start);
    if (remaining > 0) await sleep(Math.min(30000, remaining));
  } while (performance.now()-start < duration);
  assert.equal((await f.call('/final')).body.toString(), '/final');
  assert.deepEqual(f.trace, [{ target:relayName + ':1234', authOK:true, relayAuthAbsent:true }]);
  const elapsed = performance.now()-start;
  f.cut(); await until(() => !f.relay.online());
  assert.equal((await f.call('/')).status,503);
  f.restore(); await until(f.relay.online, 52000);
  assert.equal((await f.call('/restored')).body.toString(),'/restored');
  console.log('soak passed: duration_s=%d successful_checks=%d pre_cut_CONNECTs=1 offline_status=503 recovered_status=200',
    Math.floor(elapsed/1000), sequence+1);
});
