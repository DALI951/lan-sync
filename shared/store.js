// One record store, used by the host (authoritative) and the paired device (replica).
import { uid, now, computeStats, conflictRecord, KINDS } from './protocol.js';

const STATS_ID = 'stats:v1';
const MAX_CHANGES = 2000;
const MAX_SEEN = 6000;

export class SyncStore {
  constructor() {
    this.records = new Map();
    this.changes = [];
    this.seq = 0;
    this.seen = new Map();
    this.conflicts = [];
    this.onPersist = null;
  }

  load(raw) {
    if (!raw) return this;
    try {
      const s = JSON.parse(raw);
      this.records = new Map((s.records || []).map(r => [r.id, r]));
      this.changes = s.changes || [];
      this.seq = s.seq || 0;
      this.seen = new Map(s.seen || []);
      this.conflicts = s.conflicts || [];
    } catch { /* corrupt local cache: start clean rather than crash */ }
    return this;
  }

  serialize() {
    return JSON.stringify({
      records: [...this.records.values()], changes: this.changes,
      seq: this.seq, seen: [...this.seen.entries()], conflicts: this.conflicts
    });
  }

  async save() { if (this.onPersist) await this.onPersist(this.serialize()); }

  statsRecord() {
    const data = computeStats([...this.records.values()]);
    const prev = this.records.get(STATS_ID);
    if (prev && JSON.stringify(prev.data) === JSON.stringify(data)) return null;
    return { id: STATS_ID, kind: 'stats', data, rev: (prev?.rev || 0) + 1, updatedAt: now(), deviceId: 'host', deleted: false };
  }

  snapshot() {
    const stats = this.records.get(STATS_ID) || { data: computeStats([...this.records.values()]), rev: 0 };
    return {
      cursor: this.seq,
      records: [...this.records.values()],
      stats: stats.data,
      conflicts: this.conflicts.filter(c => !c.resolved),
      serverTime: now()
    };
  }

  getChanges(since) {
    const from = Number.isInteger(since) && since >= 0 ? since : 0;
    const stats = this.records.get(STATS_ID) || { data: computeStats([...this.records.values()]), rev: 0 };
    return {
      cursor: this.seq,
      changes: this.changes.filter(c => c.seq > from).slice(0, 1000),
      stats: stats.data,
      conflicts: this.conflicts.filter(c => !c.resolved),
      serverTime: now()
    };
  }

  // Authoritative host apply. Returns per-mutation outcomes, never throws on bad input.
  async applyBatch(mutations) {
    const results = [];
    const emitted = [];
    for (const m of mutations) {
      if (!KINDS.includes(m.kind)) { results.push({ id: m.id, status: 'rejected', reason: 'kind is server-managed' }); continue; }
      if (this.seen.has(m.id)) {
        results.push({ id: m.id, status: 'duplicate', record: this.records.get(m.recordId) || null });
        continue;
      }
      const current = this.records.get(m.recordId) || null;
      if (current && current.kind !== m.kind) { results.push({ id: m.id, status: 'rejected', reason: 'kind mismatch' }); continue; }
      if (m.kind === 'history' && current) {
        const c = conflictRecord(current, m); this.conflicts.push(c);
        results.push({ id: m.id, status: 'conflict', conflict: c, record: current }); continue;
      }
      const expectedRev = current ? current.rev : 0;
      if (current && expectedRev !== m.baseRev && m.force !== true) {
        const c = conflictRecord(current, m); this.conflicts.push(c);
        results.push({ id: m.id, status: 'conflict', conflict: c, record: current }); continue;
      }
      if (m.op === 'delete' && !current) { results.push({ id: m.id, status: 'duplicate', record: null }); continue; }

      const record = {
        id: m.recordId, kind: m.kind, data: m.data || {},
        rev: expectedRev + 1, updatedAt: m.ts,
        deviceId: m.deviceId, deleted: m.op === 'delete'
      };
      this.records.set(record.id, record);
      const change = { seq: ++this.seq, record };
      this.changes.push(change); emitted.push(change);
      this.seen.set(m.id, this.seq);
      results.push({ id: m.id, status: 'applied', record });
    }

    const stats = this.statsRecord();
    if (stats) {
      this.records.set(stats.id, stats);
      const change = { seq: ++this.seq, record: stats };
      this.changes.push(change); emitted.push(change);
    }
    if (this.changes.length > MAX_CHANGES) this.changes.splice(0, this.changes.length - MAX_CHANGES);
    if (this.seen.size > MAX_SEEN) this.seen.delete(this.seen.keys().next().value);
    if (this.conflicts.length > 200) this.conflicts.splice(0, this.conflicts.length - 200);
    await this.save();
    return { results, changes: emitted, cursor: this.seq };
  }

  // Replica apply: server order wins. Never invents a revision locally.
  async applyRemote(changes) {
    let last = 0;
    for (const c of changes || []) {
      if (!c || !c.record || !Number.isInteger(c.seq)) continue;
      this.records.set(c.record.id, c.record);
      last = Math.max(last, c.seq);
    }
    if (last > this.seq) this.seq = last;
    await this.save();
  }

  get(id) { return this.records.get(id) || null; }
  list(kind) {
    return [...this.records.values()].filter(r => r.kind === kind && !r.deleted)
      .sort((a, b) => (b.data?.createdAt || b.updatedAt) - (a.data?.createdAt || a.updatedAt));
  }
  localStats() { return computeStats([...this.records.values()]); }
}
