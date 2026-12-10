'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { readRouteTable } = require('../src/routes');
const sample = require('../examples/routes.json');

test('manifest maps only the exact protocol and public port', () => {
  const table = readRouteTable(sample);
  assert.equal(table.localPortFor('tcp', 3000), 4000);
  assert.equal(table.localPortFor('tcp', 25565), 25565);
  assert.equal(table.localPortFor('udp', 19132), 19132);
  for (const [protocol, port] of [['tcp', 19132], ['udp', 3000], ['tcp', 4000],
    ['tcp', '3000'], ['other', 3000], ['tcp', 8443]]) {
    assert.equal(table.localPortFor(protocol, port), undefined);
  }
});

test('port bounds, individual integer entries, and shared local ports', () => {
  const rows = [{public:1,local:65535},{public:65535,local:65535}];
  const table = readRouteTable({TCP_ROUTES:rows});
  assert.equal(table.localPortFor('tcp', 1), 65535);
  assert.equal(table.localPortFor('tcp', 65535), 65535);
  for (const field of ['public','local']) {
    for (const bad of [0, 65536, -1, 1.5, '3000', '3000-3010', false, null]) {
      assert.throws(() => readRouteTable({UDP_ROUTES:[{public:9,local:9,[field]:bad}]}), /integers/);
    }
  }
});

test('duplicate public ports collide within and across protocols', () => {
  const row = {public:3456,local:7};
  for (const cfg of [{TCP_ROUTES:[row,row]}, {UDP_ROUTES:[row,row]}, {TCP_ROUTES:[row],UDP_ROUTES:[row]}]) {
    assert.throws(() => readRouteTable(cfg), /duplicate public port/);
  }
});

test('WSS port defaults, manifest settings and deployment overrides', () => {
  for (const key of ['TCP_ROUTES','UDP_ROUTES']) {
    assert.throws(() => readRouteTable({[key]:[{public:443,local:80}]}), /conflicts/);
    assert.throws(() => readRouteTable({RELAY_PORT:8443,[key]:[{public:8443,local:80}]}), /conflicts/);
  }
  assert.throws(() => readRouteTable(sample, '3000'), /conflicts/);
  assert.equal(readRouteTable(sample, '443').relayPort, 443);
  for (const bad of ['', '-1', '8443oops', '65536']) assert.throws(() => readRouteTable(sample,bad), /environment/);
});

test('unknown fields, explicit destinations and malformed records are denied', () => {
  for (const manifest of [null, [], {}, {TCP_ROTES:[]}, {TCP_ROUTES:null}, {UDP_ROUTES:{}},
    {TCP_ROUTES:[null]}, {TCP_ROUTES:[{public:1}]}, {TCP_ROUTES:[{public:1,local:2,host:'127.0.0.1'}]},
    {UDP_ROUTES:[{public:2,local:'10.0.0.1:12'}]}, {TCP_ROUTES:[],RELAY_PORT:null}]) {
    assert.throws(() => readRouteTable(manifest));
  }
  assert.deepEqual(readRouteTable({TCP_ROUTES:[]}).counts, {tcp:0,udp:0});
});

test('both CLI roles check the same manifest offline and redact invalid input', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'route-review-'));
  t.after(() => rmSync(dir, {recursive:true,force:true}));
  const invalidFile = path.join(dir, 'bad.json');
  const marker = 'private-value-must-never-be-echoed';
  writeFileSync(invalidFile, JSON.stringify({TCP_ROUTES:[{public:3000,local:4000,[marker]:marker}]}));
  const invoke = (role,file) => spawnSync(process.execPath, [
    path.join(__dirname,'..',role+'.js'),'--check-routes',file
  ], {env:{},encoding:'utf8',timeout:5000});
  for (const role of ['relay','client']) {
    const good = invoke(role,path.join(__dirname,'..','examples','routes.json'));
    assert.equal(good.status,0,good.stderr);
    assert.deepEqual(JSON.parse(good.stdout), {event:'route_manifest_valid',relay_port:8443,tcp:2,udp:1});
    const bad = invoke(role,invalidFile);
    assert.equal(bad.status,1);
    assert.match(bad.stderr,/TCP_ROUTES\[0\]/);
    assert.ok(!(bad.stdout+bad.stderr).includes(marker));
  }
});
