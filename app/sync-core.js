// The SAME sync engine runs on the PC page and inside the Android WebView.
import * as P from '../shared/protocol.js';
import { SyncStore } from '../shared/store.js';

const LS = 'lansync.v1';
const TIMER_ID = 'timer:v1';

function lsGet(k, fallback = null) { try { const v = localStorage.getItem(LS + '.' + k); return v === null ? fallback : JSON.parse(v); } catch { return fallback; } }
function lsSet(k, v) { try { localStorage.setItem(LS + '.' + k, JSON.stringify(v)); } catch {} }

export class LanSyncClient {
  constructor() {
    this.deviceId = lsGet('deviceId') || P.uid();
    lsSet('deviceId', this.deviceId);
    this.store = new SyncStore().load(lsGet('db'));
    this.store.onPersist = async raw => lsSet('db', JSON.parse(raw));
    this.session = lsGet('session');
    this.host = lsGet('host', '');
    this.key = null;
    this.ws = null;
    this.manualClose = false;
    this.retry = 0;
    this.retryTimer = null;
    this.cursor = this.store.seq;
    this.conflicts = [];
    this.lastError = '';
    this.status = this.session ? 'offline' : 'unpaired';
    this.listeners = new Set();
    this.deviceName = lsGet('deviceName', '');
  }

  onChange(fn) { this.listeners.add(fn); fn(this.snapshotState()); return () => this.listeners.delete(fn); }
  snapshotState() {
    return {
      status: this.status, host: this.host, deviceName: this.deviceName,
      paired: !!this.session, conflicts: this.conflicts, error: this.lastError,
      cursor: this.cursor, retryIn: this.retryTimer ? this.retry : 0,
      stats: this.store.localStats(),
      tasks: this.store.list('task'), history: this.store.list('history'),
      timer: this.store.get(TIMER_ID)
    };
  }
  notify() { const s = this.snapshotState(); for (const fn of this.listeners) fn(s); }
  setStatus(status, error = '') { this.status = status; this.lastError = error; this.notify(); }
  base() { return String(this.host || '').replace(/\/+$/, ''); }

  async discover() {
    try {
      if (globalThis.LanSyncBridge?.discover) {
        const raw = await globalThis.LanSyncBridge.discover();
        return typeof raw === 'string' ? JSON.parse(raw) : raw;
      }
    } catch (e) { this.lastError = 'Discovery failed: ' + e.message; }
    return [];
  }

  async pair(host, pin, deviceName) {
    const base = String(host).trim().replace(/\/+$/, '');
    if (!/^https?:\/\/\d{1,3}(\.\d{1,3}){3}:\d{2,5}$/.test(base)) throw new Error('Enter host IP and port, e.g. http://192.168.1.10:47611');
    this.manualClose = true; this.ws?.close(); this.manualClose = false;
    this.setStatus('pairing');
    const hello = await fetch(base + '/api/hello');
    if (!hello.ok) throw new Error('Host unreachable on LAN');
    const res = await fetch(base + '/api/pair', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pin: String(pin).trim(), deviceId: this.deviceId, deviceName: P.sanitizeText(deviceName, 60) || 'Android' })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Pairing failed');
    this.host = base; lsSet('host', base);
    this.deviceName = P.sanitizeText(deviceName, 60) || 'Android'; lsSet('deviceName', this.deviceName);
    this.session = data; lsSet('session', data);
    this.key = await P.importSessionKey(data.key);
    // Fresh pairing = fresh replica. Host is authoritative for existing data.
    this.store.records.clear(); this.store.changes = []; this.store.seq = 0;
    await this.store.save();
    await this.fullSync();
    await this.connect();
  }

  async api(path, body) {
    const res = await fetch(this.base() + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'x-lan-session': this.session.token, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(await P.encryptEnvelope(this.key, body))
    });
    const raw = await res.json();
    if (!res.ok) throw new Error(raw.error || 'Request failed (' + res.status + ')');
    if (raw.tokenExpired) { this.unpair(); throw new Error('Session expired on host'); }
    return P.decryptEnvelope(this.key, raw);
  }

  async fullSync() {
    const snap = await this.api('/api/snapshot');
    this.store.records = new Map(snap.records.map(r => [r.id, r]));
    this.store.seq = snap.cursor; this.store.conflicts = snap.conflicts || [];
    this.cursor = snap.cursor; this.conflicts = this.store.conflicts;
    await this.store.save(); this.notify();
  }

  async syncNow() {
    const data = await this.api('/api/changes?since=' + encodeURIComponent(this.cursor));
    if (data.cursor < this.cursor) { await this.fullSync(); return; }
    await this.store.applyRemote(data.changes);
    this.cursor = data.cursor;
    this.conflicts = data.conflicts || [];
    this.notify();
  }

  scheduleReconnect() {
    if (this.manualClose || !this.session) return;
    clearTimeout(this.retryTimer);
    const delay = Math.min(30000, 1000 * Math.pow(1.7, this.retry++));
    this.setStatus(this.status === 'host_offline' ? 'host_offline' : 'reconnecting', this.lastError || 'Link lost');
    this.retryTimer = setTimeout(() => this.connect().catch(e => { this.lastError = e.message; this.scheduleReconnect(); }), delay);
    this.notify();
  }

  async connect() {
    if (!this.session || !this.host) throw new Error('Not paired');
    if (!this.key) this.key = await P.importSessionKey(this.session.key);
    clearTimeout(this.retryTimer); this.retryTimer = null;
    this.manualClose = false;
    this.setStatus('connecting');
    const url = this.base().replace(/^http/, 'ws') + '/ws';
    const ws = new WebSocket(url);
    this.ws = ws;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WebSocket timeout')), 8000);
      ws.onopen = () => { clearTimeout(timer); ws.send(JSON.stringify({ type: 'auth', token: this.session.token })); resolve(); };
      ws.onerror = () => { clearTimeout(timer); reject(new Error('WebSocket blocked')); };
      ws.onclose = () => {
        clearTimeout(timer);
        if (this.ws !== ws) return;
        this.ws = null;
        if (!this.manualClose) this.scheduleReconnect();
      };
      ws.onmessage = async ev => {
        let msg; try { msg = JSON.parse(ev.data); } catch { return; }
        if (msg.iv) {
          try {
            const inner = await P.decryptEnvelope(this.key, msg);
            if (inner.type === 'ready') { this.retry = 0; await this.syncNow(); this.setStatus('connected'); }
            else if (inner.type === 'change') { await this.store.applyRemote([inner.change]); this.cursor = Math.max(this.cursor, inner.change.seq); this.notify(); }
            else if (inner.type === 'pong') { /* keepalive */ }
            else if (inner.type === 'error') { this.lastError = inner.message; this.notify(); }
          } catch { this.lastError = 'Could not read host message'; this.notify(); }
          return;
        }
        if (msg.type === 'host_shutdown') {
          this.setStatus('host_offline', msg.reason || 'Host went offline');
          try { ws.close(); } catch {}
          this.scheduleReconnect();
        }
      };
    });
    await this.syncNow().catch(e => { this.lastError = e.message; });
    if (this.status === 'connecting') this.setStatus('connected');
  }

  disconnect() {
    this.manualClose = true;
    clearTimeout(this.retryTimer); this.retryTimer = null;
    try { this.ws?.close(); } catch {}
    this.ws = null;
    this.setStatus('offline');
  }

  unpair() {
    this.disconnect();
    this.session = null; lsSet('session', null);
    this.store.records.clear(); this.store.changes = []; this.store.seq = 0; this.cursor = 0;
    this.store.save(); this.setStatus('unpaired');
  }

  mutation(kind, recordId, data, op = 'upsert', baseRev = null) {
    return { id: P.uid(), kind, recordId, data, op, baseRev: baseRev ?? 0, deviceId: this.deviceId, ts: Date.now() };
  }

  async send(mutation, force = false) {
    if (!this.session) throw new Error('Pair first');
    const m = { ...mutation, force };
    const out = await this.api('/api/mutations', { mutations: [m] });
    await this.store.applyRemote(out.changes || []);
    this.cursor = Math.max(this.cursor, out.cursor || 0);
    for (const r of out.results || []) if (r.status === 'conflict') this.conflicts.push(r.conflict);
    this.notify();
    return out.results?.[0] || { status: 'unknown' };
  }

  async addTask(title, notes = '') {
    const id = P.uid();
    return this.send(this.mutation('task', id, { title: P.sanitizeText(title, 200), notes: P.sanitizeText(notes, 500), completed: false, createdAt: Date.now(), completedAt: 0 }));
  }
  async editTask(id, title, notes) {
    const cur = this.store.get(id); if (!cur) return { status: 'missing' };
    return this.send(this.mutation('task', id, { ...cur.data, title: P.sanitizeText(title, 200), notes: P.sanitizeText(notes, 500) }, 'upsert', cur.rev));
  }
  async setTaskDone(id, done) {
    const cur = this.store.get(id); if (!cur) return { status: 'missing' };
    const timer = this.store.get(TIMER_ID);
    const durationMs = timer && timer.data.running && timer.data.taskId === id
      ? (timer.data.accumulatedMs || 0) + (Date.now() - timer.data.startedAt) : (timer?.data.accumulatedMs || 0);
    const data = { ...cur.data, completed: !!done, completedAt: done ? Date.now() : 0 };
    const result = await this.send(this.mutation('task', id, data, 'upsert', cur.rev));
    if (done && result.status === 'applied') {
      await this.send(this.mutation('history', P.uid(), { taskId: id, title: cur.data.title, completedAt: Date.now(), durationMs, deviceId: this.deviceId }));
    }
    if (done && timer && timer.data.taskId === id) {
      await this.send(this.mutation('timer', TIMER_ID, { ...timer.data, running: false, accumulatedMs: durationMs, stoppedAt: Date.now() }, 'upsert', timer.rev));
    }
    return result;
  }
  async deleteTask(id) {
    const cur = this.store.get(id); if (!cur) return { status: 'missing' };
    return this.send(this.mutation('task', id, cur.data, 'delete', cur.rev));
  }
  async setTimer(data) {
    const cur = this.store.get(TIMER_ID);
    return this.send(this.mutation('timer', TIMER_ID, data, 'upsert', cur ? cur.rev : 0));
  }
  async startTimer(taskId) {
    const cur = this.store.get(TIMER_ID);
    const d = cur?.data;
    return this.setTimer({ taskId, running: true, startedAt: Date.now(), accumulatedMs: d && d.taskId === taskId && !d.running ? (d.accumulatedMs || 0) : 0, label: taskId || '' });
  }
  async pauseTimer() {
    const cur = this.store.get(TIMER_ID); if (!cur || !cur.data.running) return { status: 'noop' };
    const elapsed = (cur.data.accumulatedMs || 0) + (Date.now() - cur.data.startedAt);
    return this.setTimer({ ...cur.data, running: false, accumulatedMs: elapsed, stoppedAt: Date.now() });
  }
  async resetTimer() {
    const cur = this.store.get(TIMER_ID);
    return this.setTimer({ taskId: cur?.data.taskId || '', running: false, startedAt: 0, accumulatedMs: 0, stoppedAt: Date.now(), label: '' });
  }
  async overwrite(conflict) {
    const result = await this.send({ id: P.uid(), kind: conflict.kind, recordId: conflict.recordId, data: conflict.incoming, op: 'upsert', baseRev: conflict.serverRev, deviceId: this.deviceId, ts: Date.now() }, true);
    await this.dismissConflict(conflict.id);
    return result;
  }
  async dismissConflict(id) {
    try { await this.api('/api/conflicts/resolve', { id }); } catch {}
    this.conflicts = this.conflicts.filter(c => c.id !== id); this.notify();
  }
}

export { P, TIMER_ID };
