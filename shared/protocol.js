// Shared, isomorphic protocol + crypto. Runs unchanged in Node 24 and in the WebView.
export const VERSION = 1;
export const ADMIN_PORT = 47610;
export const LAN_PORT = 47611;
export const DISCOVERY_PORT = 47620;
export const DISCOVERY_MAGIC = 'LANSYNC_DISCOVER_v1';
export const PIN_TTL_MS = 5 * 60 * 1000;
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_PIN_ATTEMPTS = 5;
export const RATE_WINDOW_MS = 5 * 60 * 1000;
export const RATE_LOCK_MS = 15 * 60 * 1000;
export const KINDS = ['task', 'timer', 'history'];
export const MAX_BODY = 2 * 1024 * 1024;

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

export function now() { return Date.now(); }
export function uid() { return crypto.randomUUID(); }

export function b64url(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i], b = i + 1 < bytes.length ? bytes[i + 1] : 0, c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += B64[a >> 2] + B64[((a & 3) << 4) | (b >> 4)];
    if (i + 1 < bytes.length) out += B64[((b & 15) << 2) | (c >> 6)];
    if (i + 2 < bytes.length) out += B64[c & 63];
  }
  return out;
}

export function fromB64url(str) {
  if (typeof str !== 'string' || str.length > 4096) throw new Error('bad base64url');
  const out = [];
  let bits = 0, acc = 0;
  for (const ch of str) {
    const v = B64.indexOf(ch);
    if (v < 0) throw new Error('bad base64url char');
    acc = (acc << 6) | v; bits += 6;
    if (bits >= 8) { bits -= 8; out.push((acc >> bits) & 255); }
  }
  return new Uint8Array(out);
}

export function randomBytes(n) { return crypto.getRandomValues(new Uint8Array(n)); }
export function randomToken(bytes = 32) { return b64url(randomBytes(bytes)); }

export function randomPin() {
  let out = '';
  while (out.length < 6) {
    const n = crypto.getRandomValues(new Uint32Array(1))[0];
    if (n >= 0xFFFFFFFC) continue; // rejection sampling: no modulo bias
    out += String(n % 1000000).padStart(6, '0');
  }
  return out;
}

export async function importSessionKey(b64) {
  const raw = fromB64url(b64);
  if (raw.length !== 32) throw new Error('session key must be 256-bit');
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export async function encryptEnvelope(key, obj) {
  const iv = randomBytes(12);
  const data = new TextEncoder().encode(JSON.stringify(obj));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, data);
  return { v: 1, iv: b64url(iv), ct: b64url(new Uint8Array(ct)) };
}

export async function decryptEnvelope(key, env) {
  if (!env || env.v !== 1 || typeof env.iv !== 'string' || typeof env.ct !== 'string') throw new Error('bad envelope');
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64url(env.iv) }, key, fromB64url(env.ct));
  return JSON.parse(new TextDecoder().decode(plain));
}

export function isPrivateIPv4(ip) {
  if (typeof ip !== 'string' || !/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return false;
  const p = ip.split('.').map(Number);
  if (p.some(n => n > 255)) return false;
  if (p[0] === 127 || p[0] === 10) return true;
  if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
  if (p[0] === 192 && p[1] === 168) return true;
  if (p[0] === 169 && p[1] === 254) return true;
  return false;
}

export function sanitizeText(value, max = 400) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);
}

export function validateMutation(m) {
  if (!m || typeof m !== 'object') return 'mutation must be an object';
  if (typeof m.id !== 'string' || m.id.length < 8 || m.id.length > 80) return 'bad mutation id';
  if (!KINDS.includes(m.kind)) return 'bad kind';
  if (typeof m.recordId !== 'string' || m.recordId.length < 8 || m.recordId.length > 80) return 'bad record id';
  if (!['upsert', 'delete'].includes(m.op)) return 'bad op';
  if (!Number.isInteger(m.baseRev) || m.baseRev < 0 || m.baseRev > 1e9) return 'bad baseRev';
  if (typeof m.deviceId !== 'string' || m.deviceId.length > 80) return 'bad device id';
  if (typeof m.ts !== 'number' || !Number.isFinite(m.ts) || m.ts < 1) return 'bad timestamp';
  if (m.data !== undefined && (typeof m.data !== 'object' || m.data === null || Array.isArray(m.data))) return 'bad data';
  if (m.data && JSON.stringify(m.data).length > 100000) return 'data too large';
  return null;
}

export function computeStats(records) {
  const tasks = records.filter(r => r.kind === 'task' && !r.deleted);
  const done = tasks.filter(r => r.data.completed);
  const history = records.filter(r => r.kind === 'history' && !r.deleted);
  const durations = history.map(r => Number(r.data.durationMs) || 0);
  const byDay = {};
  for (const r of history) {
    const d = new Date(r.data.completedAt || r.updatedAt).toISOString().slice(0, 10);
    byDay[d] = (byDay[d] || 0) + 1;
  }
  let streak = 0;
  const day = new Date(); day.setHours(12, 0, 0, 0);
  for (;;) {
    const key = day.toISOString().slice(0, 10);
    if (!byDay[key]) break;
    streak++; day.setDate(day.getDate() - 1);
  }
  return {
    totalTasks: tasks.length,
    completed: done.length,
    open: tasks.length - done.length,
    sessions: history.length,
    focusMs: durations.reduce((a, b) => a + b, 0),
    bestFocusMs: durations.length ? Math.max(...durations) : 0,
    streakDays: streak,
    byDay,
    computedAt: now()
  };
}

export function conflictRecord(record, mutation, at = now()) {
  return {
    id: uid(), recordId: mutation.recordId, kind: mutation.kind,
    serverRev: record ? record.rev : 0,
    incoming: mutation.data || null,
    server: record ? record.data : null,
    deviceId: mutation.deviceId, detectedAt: at, resolved: false
  };
}
