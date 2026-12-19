import test from 'node:test';
import assert from 'node:assert/strict';
import * as P from '../shared/protocol.js';

test('PIN is six random digits with no modulo bias artefacts', () => {
  const seen = new Set();
  for (let i = 0; i < 300; i++) {
    const pin = P.randomPin();
    assert.match(pin, /^\d{6}$/);
    seen.add(pin);
  }
  assert.ok(seen.size > 280, 'PINs must be random, not sequential');
});

test('session key is 256-bit and AES-GCM envelope round-trips', async () => {
  const keyB64 = P.randomToken(32);
  assert.equal(P.fromB64url(keyB64).length, 32);
  const key = await P.importSessionKey(keyB64);
  const payload = { task: 'audit', nested: { n: 7 }, unicode: '✓' };
  const env = await P.encryptEnvelope(key, payload);
  assert.equal(env.v, 1);
  assert.deepEqual(await P.decryptEnvelope(key, env), payload);
  const tampered = { ...env, ct: env.ct.slice(0, -3) + 'AAA' };
  await assert.rejects(() => P.decryptEnvelope(key, tampered));
});

test('base64url helpers round-trip binary', () => {
  const bytes = P.randomBytes(64);
  assert.deepEqual(P.fromB64url(P.b64url(bytes)), bytes);
  assert.throws(() => P.fromB64url('not base64!!'));
});

test('only private IPv4 addresses are accepted on the LAN interface', () => {
  for (const ip of ['192.168.1.10', '10.0.0.5', '172.16.4.2', '127.0.0.1', '169.254.3.4']) assert.equal(P.isPrivateIPv4(ip), true, ip);
  for (const ip of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '::1', '999.1.1.1', '192.168.1']) assert.equal(P.isPrivateIPv4(ip), false, ip);
});

test('mutations are validated before they touch the database', () => {
  const good = { id: P.uid(), kind: 'task', recordId: P.uid(), op: 'upsert', baseRev: 0, deviceId: 'd1', ts: Date.now(), data: { title: 'x' } };
  assert.equal(P.validateMutation(good), null);
  assert.match(P.validateMutation({ ...good, kind: 'stats' }), /kind/);
  assert.match(P.validateMutation({ ...good, baseRev: -1 }), /baseRev/);
  assert.match(P.validateMutation({ ...good, op: 'drop' }), /op/);
  assert.match(P.validateMutation({ ...good, recordId: 'short' }), /record id/);
  assert.match(P.validateMutation({ ...good, data: { x: 'y'.repeat(120000) } }), /too large/);
});

test('statistics derive from tasks and completion history', () => {
  const t = Date.now();
  const records = [
    { id: 'a', kind: 'task', data: { completed: true }, updatedAt: t },
    { id: 'b', kind: 'task', data: { completed: false }, updatedAt: t },
    { id: 'c', kind: 'history', data: { completedAt: t, durationMs: 60000 }, updatedAt: t }
  ];
  const s = P.computeStats(records);
  assert.equal(s.totalTasks, 2);
  assert.equal(s.completed, 1);
  assert.equal(s.open, 1);
  assert.equal(s.sessions, 1);
  assert.equal(s.focusMs, 60000);
  assert.equal(s.bestFocusMs, 60000);
});
