import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHost } from '../host/server.js';
import * as P from '../shared/protocol.js';
import dgram from 'node:dgram';

test('UDP discovery answers private peers with the LAN address', async () => {
  const { host, dataDir } = await makeHost();
  try {
    const answer = await new Promise((resolve, reject) => {
      const socket = dgram.createSocket('udp4');
      const timer = setTimeout(() => { socket.close(); reject(new Error('no discovery reply')); }, 2000);
      socket.on('message', msg => { clearTimeout(timer); socket.close(); resolve(JSON.parse(msg.toString())); });
      socket.send(Buffer.from(P.DISCOVERY_MAGIC), host.status().discoveryPort, '127.0.0.1');
    });
    assert.equal(answer.ip, '127.0.0.1');
    assert.equal(answer.port, host.status().port);
  } finally { await host.close(); await rm(dataDir, { recursive: true, force: true }); }
});

async function makeHost() {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'lansync-test-'));
  const host = createHost({ adminPort: 0, lanPort: 0, discoveryPort: 0, dataDir, lanIp: '127.0.0.1' });
  await host.start();
  await host.enable();
  const s = host.status();
  return { host, base: 'http://127.0.0.1:' + s.port, pin: s.pin, dataDir };
}

async function pair(base, pin, deviceName = 'Test phone') {
  const res = await fetch(base + '/api/pair', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pin, deviceId: P.uid(), deviceName })
  });
  return { status: res.status, body: await res.json() };
}

async function authed(base, session, route, body) {
  const res = await fetch(base + route, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'x-lan-session': session.token, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(await P.encryptEnvelope(await P.importSessionKey(session.key), body))
  });
  const raw = await res.json();
  return { status: res.status, data: res.ok ? await P.decryptEnvelope(await P.importSessionKey(session.key), raw) : raw };
}

function mutation(recordId, baseRev, data, id = P.uid(), extra = {}) {
  return { id, kind: 'task', recordId, op: 'upsert', baseRev, data, deviceId: 'test-device', ts: Date.now(), ...extra };
}

function wsReady(base, token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(base.replace(/^http/, 'ws') + '/ws');
    const t = setTimeout(() => reject(new Error('WS auth timeout')), 5000);
    ws.onopen = () => ws.send(JSON.stringify({ type: 'auth', token }));
    ws.onerror = () => { clearTimeout(t); reject(new Error('WS error')); };
    ws.onmessage = ev => {
      let m; try { m = JSON.parse(ev.data); } catch { return; }
      if (m.iv) { clearTimeout(t); resolve(ws); }
      else if (m.type === 'host_shutdown') { clearTimeout(t); reject(new Error('early shutdown')); }
    };
  });
}

function nextEncrypted(ws, key, type) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('no ' + type + ' message')), 4000);
    ws.onmessage = async ev => {
      const m = JSON.parse(ev.data);
      if (!m.iv) return;
      const inner = await P.decryptEnvelope(key, m);
      if (inner.type === type) { clearTimeout(t); resolve(inner); }
    };
  });
}

test('pairing, encrypted API, real-time WS change and graceful host shutdown', async () => {
  const { host, base, pin, dataDir } = await makeHost();
  try {
    assert.equal((await fetch(base + '/api/hello')).status, 200);
    assert.equal((await pair(base, '000000')).status, 401);
    assert.equal((await fetch(base + '/api/snapshot')).status, 401);
    const paired = await pair(base, pin);
    assert.equal(paired.status, 200);
    assert.equal(paired.body.key.length, 43);
    assert.notEqual(paired.body.token, pin);

    const snap = await authed(base, paired.body, '/api/snapshot');
    assert.equal(snap.status, 200);
    assert.equal(snap.data.records.length, 0);

    const ws = await wsReady(base, paired.body.token);
    const key = await P.importSessionKey(paired.body.key);
    const changeWait = nextEncrypted(ws, key, 'change');
    const m = mutation(P.uid(), 0, { title: 'Live from test' });
    const applied = await authed(base, paired.body, '/api/mutations', { mutations: [m] });
    assert.equal(applied.data.results[0].status, 'applied');
    const change = await changeWait;
    assert.equal(change.change.record.data.title, 'Live from test');

    const shutdownWait = new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('no shutdown notice')), 4000);
      ws.onmessage = ev => { const msg = JSON.parse(ev.data); if (msg.type === 'host_shutdown') { clearTimeout(t); resolve(msg); } };
    });
    await host.disable();
    const notice = await shutdownWait;
    assert.match(notice.reason, /disabled/);
    assert.equal(host.status().enabled, false);
    ws.close();
  } finally { await host.close(); await rm(dataDir, { recursive: true, force: true }); }
});

test('five bad PIN attempts lock the IP for fifteen minutes', async () => {
  const { host, base, dataDir } = await makeHost();
  try {
    assert.equal((await pair(base, '111111', 'attacker')).status, 401);
    assert.equal((await pair(base, '111111', 'attacker')).status, 401);
    assert.equal((await pair(base, '111111', 'attacker')).status, 401);
    assert.equal((await pair(base, '111111', 'attacker')).status, 401);
    assert.equal((await pair(base, '111111', 'attacker')).status, 401);
    const locked = await pair(base, host.status().pin, 'attacker');
    assert.equal(locked.status, 429);
    assert.ok(locked.body.retryAfterMs > 0);
  } finally { await host.close(); await rm(dataDir, { recursive: true, force: true }); }
});

test('conflicts, duplicates, session expiry after disable and initial snapshot on re-pair', async () => {
  const { host, base, dataDir } = await makeHost();
  try {
    const first = (await pair(base, host.status().pin, 'phone-one')).body;
    const id = P.uid();
    const created = mutation(id, 0, { title: 'persisted' });
    assert.equal((await authed(base, first, '/api/mutations', { mutations: [created] })).data.results[0].status, 'applied');

    const stale = mutation(id, 0, { title: 'stale phone write' });
    const conflicted = await authed(base, first, '/api/mutations', { mutations: [stale] });
    assert.equal(conflicted.data.results[0].status, 'conflict');
    assert.equal((await authed(base, first, '/api/snapshot')).data.records.find(r => r.id === id).data.title, 'persisted');

    const forced = mutation(id, 1, { title: 'resolved by owner' }, P.uid(), { force: true });
    assert.equal((await authed(base, first, '/api/mutations', { mutations: [forced] })).data.results[0].status, 'applied');
    const dup = await authed(base, first, '/api/mutations', { mutations: [created] });
    assert.equal(dup.data.results[0].status, 'duplicate');

    await host.disable();
    await host.enable();
    const newUrl = 'http://127.0.0.1:' + host.status().port;
    assert.equal((await authed(newUrl, first, '/api/snapshot')).status, 401);
    const rePaired = (await pair(newUrl, host.status().pin, 'phone-two')).body;
    const restored = await authed(newUrl, rePaired, '/api/snapshot');
    const record = restored.data.records.find(r => r.id === id);
    assert.equal(record.data.title, 'resolved by owner');
    assert.ok(restored.data.cursor >= 2);
    assert.ok(restored.data.stats.totalTasks === 1);
  } finally { await host.close(); await rm(dataDir, { recursive: true, force: true }); }
});
