// PC host: localhost-only admin + LAN-only sync API/WS + UDP discovery. Zero dependencies.
import http from 'node:http';
import crypto from 'node:crypto';
import os from 'node:os';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import dgram from 'node:dgram';
import { fileURLToPath } from 'node:url';
import { SyncStore } from '../shared/store.js';
import * as P from '../shared/protocol.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function detectLanIp() {
  for (const family of ['IPv4']) {
    const found = [];
    for (const list of Object.values(os.networkInterfaces())) {
      for (const ni of list || []) {
        if (ni.family === family && !ni.internal && P.isPrivateIPv4(ni.address)) found.push(ni.address);
      }
    }
    found.sort((a, b) => (a.startsWith('192.168.') ? 0 : a.startsWith('10.') ? 1 : 2) - (b.startsWith('192.168.') ? 0 : b.startsWith('10.') ? 1 : 2));
    if (found.length) return found[0];
  }
  return null;
}

function readBody(req, max = P.MAX_BODY) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > max) { reject(new Error('body too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'x-lan-session, content-type',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-max-age': '600'
};

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(body), ...CORS });
  res.end(body);
}

function cleanData(data, depth = 0) {
  if (depth > 6) return null;
  if (typeof data === 'string') return P.sanitizeText(data, 1000);
  if (typeof data === 'number') return Number.isFinite(data) ? data : 0;
  if (typeof data === 'boolean' || data === null) return data;
  if (Array.isArray(data)) return data.slice(0, 200).map(v => cleanData(v, depth + 1));
  if (typeof data === 'object') {
    const out = {};
    for (const k of Object.keys(data).slice(0, 60)) out[k.slice(0, 40)] = cleanData(data[k], depth + 1);
    return out;
  }
  return null;
}

function wsFrame(payload, opcode = 1) {
  const len = payload.length;
  let header;
  if (len < 126) { header = Buffer.from([0x80 | opcode, len]); }
  else if (len < 65536) { header = Buffer.alloc(4); header[0] = 0x80 | opcode; header[1] = 126; header.writeUInt16BE(len, 2); }
  else { header = Buffer.alloc(10); header[0] = 0x80 | opcode; header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2); }
  return Buffer.concat([header, payload]);
}

class WsConn {
  constructor(socket, host) {
    this.socket = socket; this.host = host; this.session = null; this.buf = Buffer.alloc(0);
    this.authTimer = setTimeout(() => this.close(1008, 'auth timeout'), 5000);
    socket.on('data', c => this.onData(c));
    socket.on('error', () => this.destroy());
    socket.on('close', () => this.destroy());
  }
  send(obj) {
    if (this.socket.destroyed) return;
    try { this.socket.write(wsFrame(Buffer.from(JSON.stringify(obj)))); } catch { this.destroy(); }
  }
  async sendEncrypted(obj) {
    if (!this.session) return;
    try { this.send(await P.encryptEnvelope(this.session.key, obj)); } catch { this.destroy(); }
  }
  close(code, reason) {
    try { this.socket.end(wsFrame(Buffer.from(reason || ''), 8)); } catch { /* gone */ }
    setTimeout(() => this.destroy(), 150);
  }
  destroy() {
    clearTimeout(this.authTimer);
    this.host.sockets.delete(this);
    this.socket.destroy();
  }
  onData(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    if (this.buf.length > P.MAX_BODY) { this.destroy(); return; }
    for (;;) {
      if (this.buf.length < 2) return;
      const b0 = this.buf[0], b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0, opcode = b0 & 0x0f, masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f, off = 2;
      if (len === 126) { if (this.buf.length < 4) return; len = this.buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (this.buf.length < 10) return; len = Number(this.buf.readBigUInt64BE(2)); off = 10; }
      if (len > P.MAX_BODY) { this.destroy(); return; }
      if (masked) off += 4;
      if (this.buf.length < off + len) return;
      let payload = Buffer.from(this.buf.subarray(off, off + len));
      if (masked) {
        const mask = this.buf.subarray(off - 4, off);
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      }
      this.buf = this.buf.subarray(off + len);
      if (!fin || ![1, 8, 9, 10].includes(opcode)) continue;
      if (opcode === 8) { this.destroy(); return; }
      if (opcode === 9) { try { this.socket.write(wsFrame(payload, 10)); } catch {} continue; }
      if (opcode === 10) continue;
      this.onMessage(payload.toString('utf8'));
    }
  }
  async onMessage(text) {
    let msg;
    try { msg = JSON.parse(text); } catch { this.close(1003, 'bad json'); return; }
    if (!this.session) {
      if (msg.type !== 'auth' || typeof msg.token !== 'string') { this.close(1008, 'auth required'); return; }
      const session = this.host.findSession(msg.token);
      if (!session) { this.close(1008, 'bad token'); return; }
      try { session.key = await P.importSessionKey(session.keyB64); } catch { this.close(1008, 'bad session key'); return; }
      this.session = session; clearTimeout(this.authTimer);
      this.host.touchSession(session);
      this.sendEncrypted({ type: 'ready', cursor: this.host.store.seq, serverTime: Date.now() }).catch(() => {});
      return;
    }
    this.host.handleWsMessage(this, msg).catch(() => this.close(1011, 'handler error'));
  }
}

export function createHost(opts = {}) {
  const adminPort = opts.adminPort ?? P.ADMIN_PORT;
  const lanPort = opts.lanPort ?? P.LAN_PORT;
  const discoveryPort = opts.discoveryPort ?? P.DISCOVERY_PORT;
  const dataDir = opts.dataDir ?? path.join(ROOT, 'data');
  const appDir = opts.appDir ?? path.join(ROOT, 'app');
  const name = opts.name ?? 'DALI951 LAN Sync';
  const store = new SyncStore();
  const sockets = new Set();
  const attempts = new Map();
  let sessions = new Map();
  let adminServer = null, lanServer = null, udp = null, pin = null, pinTimer = null, enabled = false, lanIp = null;
  let actualLanPort = lanPort;
  let actualDiscoveryPort = discoveryPort;

  const persist = async () => {
    await fsp.mkdir(dataDir, { recursive: true });
    await fsp.writeFile(path.join(dataDir, 'db.tmp'), store.serialize());
    await fsp.rename(path.join(dataDir, 'db.tmp'), path.join(dataDir, 'db.json'));
  };
  store.onPersist = persist;

  const saveSessions = async () => {
    await fsp.mkdir(dataDir, { recursive: true });
    await fsp.writeFile(path.join(dataDir, 'sessions.tmp'), JSON.stringify([...sessions.values()].map(s => ({ token: s.token, keyB64: s.keyB64, deviceId: s.deviceId, name: s.name, created: s.created, lastSeen: s.lastSeen, expires: s.expires }))));
    await fsp.rename(path.join(dataDir, 'sessions.tmp'), path.join(dataDir, 'sessions.json'));
  };

  function status() {
    return {
      name, version: P.VERSION, enabled, ip: lanIp, port: enabled ? actualLanPort : null, discoveryPort: enabled ? actualDiscoveryPort : null,
      pin: pin && pin.expires > Date.now() ? pin.code : null,
      pinExpiresAt: pin ? pin.expires : null,
      pairedDevices: [...sessions.values()].filter(s => s.expires > Date.now()).map(s => ({ id: s.deviceId, name: s.name, lastSeen: s.lastSeen })),
      liveSockets: sockets.size, records: store.records.size, cursor: store.seq,
      serverTime: Date.now()
    };
  }

  function rotatePin() {
    pin = { code: P.randomPin(), expires: Date.now() + P.PIN_TTL_MS };
  }

  function rateWait(ip) {
    const a = attempts.get(ip);
    if (!a) return 0;
    if (a.lockUntil > Date.now()) return a.lockUntil - Date.now();
    if (Date.now() - a.first > P.RATE_WINDOW_MS) { attempts.delete(ip); return 0; }
    return 0;
  }
  function noteAttempt(ip) {
    let a = attempts.get(ip);
    if (!a || Date.now() - a.first > P.RATE_WINDOW_MS) a = { count: 0, first: Date.now(), lockUntil: 0 };
    a.count++;
    if (a.count >= P.MAX_PIN_ATTEMPTS) a.lockUntil = Date.now() + P.RATE_LOCK_MS;
    attempts.set(ip, a);
    if (attempts.size > 1000) for (const [k, v] of attempts) if (Date.now() - v.first > P.RATE_LOCK_MS + P.RATE_WINDOW_MS) attempts.delete(k);
  }

  function findSession(token) {
    if (typeof token !== 'string' || token.length !== 43) return null;
    const s = sessions.get(token);
    if (!s || s.expires <= Date.now()) return null;
    return s;
  }
  function touchSession(s) { s.lastSeen = Date.now(); saveSessions().catch(() => {}); }

  async function authenticate(req) {
    const token = req.headers['x-lan-session'];
    const s = findSession(token);
    if (!s) return null;
    touchSession(s);
    s.key = await P.importSessionKey(s.keyB64);
    return s;
  }

  async function bodyObject(req) {
    const text = await readBody(req);
    const obj = JSON.parse(text || '{}');
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('bad body');
    return obj;
  }

  async function applyMutations(session, mutations) {
    if (!Array.isArray(mutations) || mutations.length > 200) throw new Error('bad mutations');
    const clean = [];
    for (const m of mutations) {
      const err = P.validateMutation(m);
      if (err) throw new Error(err);
      clean.push({ ...m, data: cleanData(m.data || {}) });
    }
    const out = await store.applyBatch(clean);
    for (const c of out.changes) broadcast(c, null);
    return out;
  }

  function broadcast(change, except) {
    for (const ws of sockets) {
      if (ws === except || !ws.session) continue;
      ws.sendEncrypted({ type: 'change', change }).catch(() => {});
    }
  }

  async function handleWsMessage(ws, msg) {
    if (msg.type === 'ping') { await ws.sendEncrypted({ type: 'pong', serverTime: Date.now() }); return; }
    if (msg.type === 'mutations') {
      const inner = await P.decryptEnvelope(ws.session.key, msg);
      const out = await applyMutations(ws.session, inner.mutations);
      await ws.sendEncrypted({ type: 'result', ...out });
      return;
    }
    ws.sendEncrypted({ type: 'error', message: 'unknown message' });
  }

  function lanHandler(req, res) {
    const ip = req.socket.remoteAddress?.replace(/^::ffff:/, '') || '';
    if (!P.isPrivateIPv4(ip)) { sendJson(res, 403, { error: 'LAN only' }); return; }
    if (req.method === 'OPTIONS') { res.writeHead(204, CORS); res.end(); return; }
    const url = new URL(req.url, 'http://lan.local');
    const route = url.pathname;

    if (route === '/api/hello' && req.method === 'GET') { sendJson(res, 200, { name, version: P.VERSION, port: actualLanPort }); return; }

    if (route === '/api/pair' && req.method === 'POST') {
      (async () => {
        const wait = rateWait(ip);
        if (wait) { sendJson(res, 429, { error: 'Too many attempts', retryAfterMs: wait }); return; }
        let body;
        try { body = await bodyObject(req); } catch { noteAttempt(ip); sendJson(res, 400, { error: 'bad body' }); return; }
        const supplied = String(body.pin || '');
        const valid = !!pin && pin.expires > Date.now() && /^\d{6}$/.test(supplied) && supplied === pin.code;
        if (!valid) { noteAttempt(ip); sendJson(res, 401, { error: 'Invalid or expired PIN' }); return; }
        attempts.delete(ip);
        const deviceId = P.sanitizeText(body.deviceId, 80) || P.uid();
        const session = {
          token: P.randomToken(32), keyB64: P.randomToken(32), deviceId,
          name: P.sanitizeText(body.deviceName, 60) || 'Unnamed device',
          created: Date.now(), lastSeen: Date.now(), expires: Date.now() + P.SESSION_TTL_MS
        };
        sessions.set(session.token, session);
        await saveSessions();
        sendJson(res, 200, { token: session.token, key: session.keyB64, cursor: store.seq, deviceId: session.deviceId });
      })().catch(() => sendJson(res, 500, { error: 'pairing failed' }));
      return;
    }

    let session;
    authenticate(req).then(async s => {
      session = s;
      if (!s) { sendJson(res, 401, { error: 'pair required' }); return; }
      if (route === '/api/snapshot' && req.method === 'GET') { sendJson(res, 200, await P.encryptEnvelope(session.key, store.snapshot())); return; }
      if (route === '/api/changes' && req.method === 'GET') {
        const since = Number(url.searchParams.get('since'));
        sendJson(res, 200, await P.encryptEnvelope(session.key, store.getChanges(since))); return;
      }
      if (route === '/api/mutations' && req.method === 'POST') {
        const env = await bodyObject(req);
        const inner = await P.decryptEnvelope(session.key, env);
        const out = await applyMutations(session, inner.mutations);
        sendJson(res, 200, await P.encryptEnvelope(session.key, out)); return;
      }
      if (route === '/api/conflicts/resolve' && req.method === 'POST') {
        const env = await bodyObject(req);
        const inner = await P.decryptEnvelope(session.key, env);
        const conflict = store.conflicts.find(c => c.id === inner.id);
        if (conflict) conflict.resolved = true;
        await store.save();
        sendJson(res, 200, await P.encryptEnvelope(session.key, { ok: true })); return;
      }
      if (route === '/api/ping' && req.method === 'POST') { sendJson(res, 200, await P.encryptEnvelope(session.key, { ok: true, serverTime: Date.now() })); return; }
      sendJson(res, 404, { error: 'not found' });
    }).catch(e => sendJson(res, 400, { error: String(e.message || e) }));
  }

  function staticHandler(req, res) {
    let p;
    try { p = decodeURIComponent(new URL(req.url, 'http://localhost').pathname); } catch { sendJson(res, 400, { error: 'bad url' }); return; }
    if (p === '/' || p === '/index.html') p = '/index.html';
    const base = p.startsWith('/shared/') ? path.join(ROOT, 'shared') : appDir;
    const rel = p.startsWith('/shared/') ? p.slice('/shared/'.length) : p.slice(1);
    const file = path.resolve(base, rel || 'index.html');
    if (!file.startsWith(path.resolve(base) + path.sep) && file !== path.resolve(base)) { sendJson(res, 403, { error: 'forbidden' }); return; }
    fs.stat(file, (err, st) => {
      if (err || !st.isFile()) { sendJson(res, 404, { error: 'not found' }); return; }
      const ext = path.extname(file);
      const type = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml' }[ext] || 'application/octet-stream';
      res.writeHead(200, { 'content-type': type, 'cache-control': 'no-cache' });
      fs.createReadStream(file).pipe(res);
    });
  }

  function adminHandler(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/api/admin/status' && req.method === 'GET') { sendJson(res, 200, status()); return; }
    if (url.pathname === '/api/admin/enable' && req.method === 'POST') {
      enable().then(() => sendJson(res, 200, status())).catch(e => sendJson(res, 500, { error: String(e.message || e) })); return;
    }
    if (url.pathname === '/api/admin/disable' && req.method === 'POST') {
      disable().then(() => sendJson(res, 200, status())).catch(e => sendJson(res, 500, { error: String(e.message || e) })); return;
    }
    staticHandler(req, res);
  }

  async function enable() {
    if (enabled) return status();
    lanIp = opts.lanIp || detectLanIp();
    if (!lanIp || !P.isPrivateIPv4(lanIp)) throw new Error('No private LAN interface found');
    rotatePin();
    lanServer = http.createServer(lanHandler);
    lanServer.on('upgrade', (req, socket) => {
      const ip = req.socket.remoteAddress?.replace(/^::ffff:/, '') || '';
      const pathname = new URL(req.url, 'http://lan.local').pathname;
      if (!P.isPrivateIPv4(ip) || pathname !== '/ws') { socket.destroy(); return; }
      const accept = crypto.createHash('sha1').update(String(req.headers['sec-websocket-key'] || '') + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
      const ws = new WsConn(socket, { findSession, touchSession, sockets, handleWsMessage, store });
      sockets.add(ws);
    });
    await new Promise((resolve, reject) => { lanServer.once('error', reject); lanServer.listen(lanPort, lanIp, () => { actualLanPort = lanServer.address().port; resolve(); }); });
    udp = dgram.createSocket('udp4');
    udp.on('message', (msg, rinfo) => {
      if (!P.isPrivateIPv4(rinfo.address) || msg.toString() !== P.DISCOVERY_MAGIC) return;
      const reply = Buffer.from(JSON.stringify({ name, version: P.VERSION, ip: lanIp, port: actualLanPort, via: 'udp' }));
      udp.send(reply, rinfo.port, rinfo.address, () => {});
    });
    await new Promise((resolve, reject) => { udp.once('error', reject); udp.bind(discoveryPort, () => { actualDiscoveryPort = udp.address().port; resolve(); }); }); // broadcast needs INADDR_ANY; replies still restricted to private peers
    pinTimer = setInterval(rotatePin, P.PIN_TTL_MS);
    enabled = true;
    return status();
  }

  async function disable() {
    if (!enabled) return status();
    const payload = { type: 'host_shutdown', reason: 'LAN Sync disabled on host' };
    for (const ws of sockets) { try { ws.send(payload); } catch {} ws.close(1001, 'host shutdown'); }
    await new Promise(r => setTimeout(r, 200));
    for (const ws of [...sockets]) ws.destroy();
    if (pinTimer) clearInterval(pinTimer); pinTimer = null; pin = null;
    if (udp) { try { udp.close(); } catch {} udp = null; }
    if (lanServer) await new Promise(r => lanServer.close(r)); lanServer = null;
    sessions = new Map(); await saveSessions().catch(() => {});
    enabled = false; lanIp = null;
    return status();
  }

  async function start() {
    await fsp.mkdir(dataDir, { recursive: true });
    try { store.load(await fsp.readFile(path.join(dataDir, 'db.json'), 'utf8')); } catch {}
    try {
      const saved = JSON.parse(await fsp.readFile(path.join(dataDir, 'sessions.json'), 'utf8'));
      sessions = new Map((Array.isArray(saved) ? saved : []).filter(s => s && s.expires > Date.now()).map(s => [s.token, s]));
    } catch {}
    adminServer = http.createServer(adminHandler);
    await new Promise((resolve, reject) => { adminServer.once('error', reject); adminServer.listen(adminPort, '127.0.0.1', resolve); });
    return { adminPort: adminServer.address().port };
  }

  async function close() {
    await disable();
    if (adminServer) await new Promise(r => adminServer.close(r));
    adminServer = null;
    await persist().catch(() => {});
  }

  return { start, enable, disable, close, status, store, findSession, detectLanIp };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const host = createHost();
  host.start().then(({ adminPort }) => {
    console.log(`LAN Sync host UI: http://127.0.0.1:${adminPort}`);
    console.log('LAN Sync stays OFF until you click Enable LAN Sync in that page.');
  }).catch(e => { console.error(e); process.exit(1); });
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, async () => { console.log('\nShutting down host…'); await host.close(); process.exit(0); });
}
