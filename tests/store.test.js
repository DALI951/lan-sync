import test from 'node:test';
import assert from 'node:assert/strict';
import { SyncStore } from '../shared/store.js';
import { uid } from '../shared/protocol.js';

function mutation(recordId, baseRev = 0, data = { title: 'first' }, id = uid()) {
  return { id, kind: 'task', recordId, op: 'upsert', baseRev, data, deviceId: 'device-A', ts: Date.now() };
}

test('apply creates, versions and emits a change with derived stats', async () => {
  const store = new SyncStore();
  const m = mutation(uid());
  const out = await store.applyBatch([m]);
  assert.equal(out.results[0].status, 'applied');
  assert.equal(store.get(m.recordId).rev, 1);
  assert.equal(out.changes.length, 2); // task + stats
  assert.equal(store.snapshot().stats.totalTasks, 1);
  assert.equal(store.snapshot().cursor, 2);
});

test('stale writes become conflicts, never silent overwrites', async () => {
  const store = new SyncStore();
  const id = uid();
  await store.applyBatch([mutation(id, 0, { title: 'v1' })]);
  const stale = mutation(id, 0, { title: 'v2 from phone' });
  const out = await store.applyBatch([stale]);
  assert.equal(out.results[0].status, 'conflict');
  assert.equal(store.get(id).data.title, 'v1');
  assert.equal(out.results[0].conflict.serverRev, 1);
  const forced = { ...mutation(id, 1, { title: 'v2 forced' }), force: true };
  const forcedOut = await store.applyBatch([forced]);
  assert.equal(forcedOut.results[0].status, 'applied');
  assert.equal(store.get(id).data.title, 'v2 forced');
});

test('duplicate mutation ids and duplicate history records are ignored', async () => {
  const store = new SyncStore();
  const id = uid();
  const m = mutation(id);
  await store.applyBatch([m]);
  const again = await store.applyBatch([m]);
  assert.equal(again.results[0].status, 'duplicate');
  assert.equal(store.list('task').length, 1);

  const h = { ...mutation(uid()), kind: 'history', data: { title: 'done' } };
  await store.applyBatch([h]);
  const h2 = { ...mutation(uid()), kind: 'history', recordId: h.recordId, data: { title: 'done again' } };
  const out = await store.applyBatch([h2]);
  assert.equal(out.results[0].status, 'conflict');
  assert.equal(store.list('history').length, 1);
});

test('incremental sync sends only changes after the cursor', async () => {
  const store = new SyncStore();
  const a = await store.applyBatch([mutation(uid())]);
  const firstCursor = a.cursor;
  const b = await store.applyBatch([mutation(uid(), 0, { title: 'second' })]);
  const delta = store.getChanges(firstCursor);
  assert.equal(delta.cursor, b.cursor);
  assert.ok(delta.changes.every(c => c.seq > firstCursor));
  assert.equal(store.getChanges(delta.cursor).changes.length, 0);
});

test('replica applies host changes without inventing revisions', async () => {
  const host = new SyncStore();
  const device = new SyncStore();
  const out = await host.applyBatch([mutation(uid(), 0, { title: 'from host' })]);
  await device.applyRemote(out.changes);
  assert.deepEqual(device.get(out.changes[0].record.id), host.get(out.changes[0].record.id));
  assert.equal(device.seq, host.seq);
  assert.equal(device.localStats().totalTasks, 1);
});

test('server-managed stats cannot be written by a device', async () => {
  const store = new SyncStore();
  const out = await store.applyBatch([{ ...mutation(uid()), kind: 'stats' }]);
  assert.equal(out.results[0].status, 'rejected');
});
