'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

const db = require('./db');
const { generateQrSvg } = require('./qr');
const pkg = require('./package.json');

const APP_VERSION = pkg.version || '1.1.0';

const PORT = Number(process.env.PORT || 3456);
const HOST = '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024; // 100 MB

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

// Connected SSE peers (local Wi-Fi / Bluetooth channel)
const clients = new Map();
// Active Master session tokens (cleared on server restart or Lock)
const masterSessions = new Set();
// Two-way device pairing state (short-lived in-memory)
const pendingMasterCodes = new Map(); // code -> { createdAt, expiresAt }
const pendingPairRequests = new Map(); // requestId -> { id, deviceId, deviceName, confirmCode, ip, status, token, createdAt }

function hashSecret(secret, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.pbkdf2Sync(String(secret), salt, 100000, 32, 'sha256').toString('hex');
  return { hash, salt };
}

function verifySecret(secret, expectedHash, salt) {
  if (!secret || !expectedHash || !salt) return false;
  const actual = crypto.pbkdf2Sync(String(secret), salt, 100000, 32, 'sha256');
  const expected = Buffer.from(expectedHash, 'hex');
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

function generateRecoveryKey() {
  const hex = crypto.randomBytes(8).toString('hex').toUpperCase();
  return `BST-${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}`;
}

function getClientIp(req) {
  return (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
}

function isLocalhostReq(req) {
  const ip = getClientIp(req);
  return ip === '127.0.0.1' || ip === '::1' || ip === 'localhost';
}

function getAuthDevice(req, urlObj) {
  const token = req.headers['x-device-token'] || urlObj.searchParams.get('token') || '';
  if (token) {
    if (masterSessions.has(token) && isLocalhostReq(req)) {
      return { id: 'master-localhost', name: 'Master Laptop', is_master: true };
    }
    return db.getDeviceByToken(token);
  }
  return null;
}

function getLanAddresses() {
  const nets = os.networkInterfaces();
  const list = [];
  for (const [iface, addrs] of Object.entries(nets)) {
    for (const addr of addrs || []) {
      if (addr.family === 'IPv4' && !addr.internal) {
        const isWifi = /wi-?fi|wlan|wireless/i.test(iface);
        const isBluetooth = /bluetooth/i.test(iface);
        const isPrivate =
          addr.address.startsWith('192.168.') ||
          addr.address.startsWith('10.') ||
          /^172\.(1[6-9]|2\d|3[0-1])\./.test(addr.address);
        list.push({
          iface,
          kind: isBluetooth ? 'Bluetooth' : isWifi ? 'Wi-Fi' : 'Network',
          address: addr.address,
          url: `http://${addr.address}:${PORT}`,
          score: (isWifi ? 10 : 0) + (isBluetooth ? 6 : 0) + (isPrivate ? 5 : 0),
        });
      }
    }
  }
  list.sort((a, b) => b.score - a.score);
  return list;
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req, maxBytes = 10 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function parseMultipart(buffer, contentType) {
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || '');
  if (!match) throw new Error('Missing multipart boundary');
  const boundary = '--' + (match[1] || match[2]).trim();
  const boundaryBuf = Buffer.from(boundary, 'latin1');

  const parts = [];
  let pos = buffer.indexOf(boundaryBuf);
  while (pos !== -1) {
    const start = pos + boundaryBuf.length;
    if (buffer.slice(start, start + 2).toString('latin1') === '--') break;
    const headerStart = start + 2; // skip \r\n
    const headerEnd = buffer.indexOf(Buffer.from('\r\n\r\n'), headerStart);
    if (headerEnd === -1) break;

    const headerStr = buffer.slice(headerStart, headerEnd).toString('utf8');
    const nextBoundary = buffer.indexOf(boundaryBuf, headerEnd + 4);
    if (nextBoundary === -1) break;

    // Strip trailing \r\n before next boundary
    const dataEnd = nextBoundary - 2;
    const data = buffer.slice(headerEnd + 4, dataEnd);

    const nameMatch = /name="([^"]+)"/.exec(headerStr);
    const fileMatch = /filename="([^"]*)"/.exec(headerStr);
    const typeMatch = /Content-Type:\s*([^\r\n]+)/i.exec(headerStr);

    parts.push({
      name: nameMatch ? nameMatch[1] : '',
      filename: fileMatch ? path.basename(fileMatch[1]) : null,
      contentType: typeMatch ? typeMatch[1].trim() : 'application/octet-stream',
      data,
    });

    pos = nextBoundary;
  }
  return parts;
}

function broadcastEvent(event, payload, excludeClientId = null) {
  const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const [id, client] of clients.entries()) {
    if (id === excludeClientId) continue;
    try {
      client.res.write(frame);
    } catch {
      clients.delete(id);
    }
  }
}

function getConnectedPeers() {
  const seen = new Map();
  for (const c of clients.values()) {
    seen.set(c.deviceId || c.id, {
      deviceId: c.deviceId || c.id,
      deviceName: c.deviceName || 'Device',
      ip: c.ip,
      connectedAt: c.connectedAt,
    });
  }
  return Array.from(seen.values());
}

function broadcastPeers() {
  broadcastEvent('peers', { peers: getConnectedPeers() });
}

function notifyMasterDeletionRequest(reqRow) {
  for (const client of clients.values()) {
    if (client.isMaster) {
      try {
        client.res.write(`event: deletion_request\ndata: ${JSON.stringify(reqRow)}\n\n`);
      } catch {}
    }
  }
}

// Keep SSE connections alive
setInterval(() => {
  for (const [id, client] of clients.entries()) {
    try {
      client.res.write(': ping\n\n');
    } catch {
      clients.delete(id);
    }
  }
}, 20000);

function serveStatic(reqPath, res) {
  const safePath = path.normalize(reqPath === '/' ? '/index.html' : reqPath).replace(/^(\.\.[/\\])+/, '');
  const filePath = path.join(PUBLIC_DIR, safePath);
  if (!filePath.startsWith(PUBLIC_DIR) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    return false;
  }
  const ext = path.extname(filePath).toLowerCase();
  const mime = MIME_TYPES[ext] || 'application/octet-stream';
  const headers = { 'Content-Type': mime };
  if (safePath.endsWith('sw.js') || safePath.endsWith('index.html')) {
    headers['Cache-Control'] = 'no-cache';
  }
  if (safePath.endsWith('sw.js')) {
    headers['Service-Worker-Allowed'] = '/';
  }
  res.writeHead(200, headers);
  fs.createReadStream(filePath).pipe(res);
  return true;
}

const server = http.createServer(async (req, res) => {
  // Allow installed phone app to sync even if laptop IP changes across Wi-Fi / Bluetooth networks
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Device-Token');
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = urlObj.pathname;

  try {
    const authDevice = getAuthDevice(req, urlObj);

    // Public version endpoint for automatic update checks across all devices
    if (req.method === 'GET' && pathname === '/api/version') {
      return sendJson(res, 200, { version: APP_VERSION, serverTime: Date.now() });
    }

    // 0. Auth, Master Verification & Two-Way Device Pairing Endpoints
    if (req.method === 'GET' && pathname === '/api/auth/status') {
      const masterConfigured = Boolean(db.getMasterAuth());
      return sendJson(res, 200, {
        authorized: Boolean(authDevice),
        isMaster: Boolean(authDevice && authDevice.is_master),
        isLocalhost: isLocalhostReq(req),
        masterConfigured,
        device: authDevice ? { id: authDevice.id, name: authDevice.name, is_master: authDevice.is_master } : null,
      });
    }

    if (req.method === 'POST' && pathname === '/api/master/setup') {
      if (!isLocalhostReq(req)) return sendJson(res, 403, { error: 'Master setup must be done on the Master Laptop' });
      if (db.getMasterAuth()) return sendJson(res, 400, { error: 'Master already configured' });
      const raw = await readBody(req);
      const body = JSON.parse(raw.toString('utf8') || '{}');
      const password = String(body.password || '');
      if (password.length < 4) return sendJson(res, 400, { error: 'Passkey must be at least 4 characters' });

      const recoveryKey = generateRecoveryKey();
      const pass = hashSecret(password);
      const rec = hashSecret(recoveryKey);
      db.setMasterAuth({
        pass_hash: pass.hash,
        pass_salt: pass.salt,
        recovery_hash: rec.hash,
        recovery_salt: rec.salt,
      });
      const masterToken = crypto.randomBytes(24).toString('hex');
      masterSessions.add(masterToken);
      return sendJson(res, 200, { token: masterToken, recoveryKey });
    }

    if (req.method === 'POST' && pathname === '/api/master/login') {
      if (!isLocalhostReq(req)) return sendJson(res, 403, { error: 'Master login is only allowed on the Master Laptop' });
      const authRow = db.getMasterAuth();
      if (!authRow) return sendJson(res, 400, { error: 'Master not configured yet' });
      const raw = await readBody(req);
      const body = JSON.parse(raw.toString('utf8') || '{}');
      const secret = String(body.secret || '').trim();

      const ok =
        verifySecret(secret, authRow.pass_hash, authRow.pass_salt) ||
        verifySecret(secret.toUpperCase(), authRow.recovery_hash, authRow.recovery_salt);
      if (!ok) {
        return sendJson(res, 401, { error: 'Invalid Master Passkey or Recovery Key' });
      }
      const masterToken = crypto.randomBytes(24).toString('hex');
      masterSessions.add(masterToken);
      return sendJson(res, 200, { token: masterToken });
    }

    if (req.method === 'POST' && pathname === '/api/master/lock') {
      const token = req.headers['x-device-token'] || '';
      masterSessions.delete(token);
      return sendJson(res, 200, { locked: true });
    }

    if (req.method === 'POST' && pathname === '/api/pair/create') {
      if (!authDevice || !authDevice.is_master) {
        return sendJson(res, 403, { error: 'Only Master Device can generate pairing codes' });
      }
      const code = String(crypto.randomInt(100000, 999999));
      const now = Date.now();
      pendingMasterCodes.set(code, { createdAt: now, expiresAt: now + 5 * 60 * 1000 });
      return sendJson(res, 200, { code, expiresInSec: 300 });
    }

    if (req.method === 'POST' && pathname === '/api/pair/request') {
      const raw = await readBody(req);
      const body = JSON.parse(raw.toString('utf8') || '{}');
      const masterCode = String(body.masterCode || '').trim();
      const entry = pendingMasterCodes.get(masterCode);
      if (!entry || Date.now() > entry.expiresAt) {
        pendingMasterCodes.delete(masterCode);
        return sendJson(res, 400, { error: 'Invalid or expired Master pairing code' });
      }
      const requestId = crypto.randomUUID();
      const reqInfo = {
        id: requestId,
        deviceId: String(body.deviceId || crypto.randomUUID()),
        deviceName: String(body.deviceName || 'Phone').slice(0, 40),
        confirmCode: String(body.confirmCode || crypto.randomInt(1000, 9999)),
        ip: getClientIp(req),
        status: 'pending',
        token: null,
        createdAt: Date.now(),
      };
      pendingPairRequests.set(requestId, reqInfo);
      // Notify Master device via SSE for two-way confirmation
      for (const client of clients.values()) {
        if (client.isMaster) {
          try {
            client.res.write(`event: pair_request\ndata: ${JSON.stringify({
              requestId: reqInfo.id,
              deviceName: reqInfo.deviceName,
              confirmCode: reqInfo.confirmCode,
              ip: reqInfo.ip,
            })}\n\n`);
          } catch {}
        }
      }
      return sendJson(res, 200, { requestId, status: 'pending' });
    }

    if (req.method === 'GET' && pathname === '/api/pair/status') {
      const requestId = urlObj.searchParams.get('requestId') || '';
      const reqInfo = pendingPairRequests.get(requestId);
      if (!reqInfo) {
        return sendJson(res, 404, { status: 'not_found' });
      }
      if (reqInfo.status === 'approved') {
        const token = reqInfo.token;
        pendingPairRequests.delete(requestId);
        return sendJson(res, 200, { status: 'approved', token });
      }
      if (reqInfo.status === 'rejected') {
        pendingPairRequests.delete(requestId);
        return sendJson(res, 200, { status: 'rejected' });
      }
      return sendJson(res, 200, { status: 'pending' });
    }

    if (req.method === 'POST' && pathname === '/api/pair/approve') {
      if (!authDevice || !authDevice.is_master) {
        return sendJson(res, 403, { error: 'Only Master Device can approve devices' });
      }
      const raw = await readBody(req);
      const body = JSON.parse(raw.toString('utf8') || '{}');
      const reqInfo = pendingPairRequests.get(body.requestId);
      if (!reqInfo) {
        return sendJson(res, 404, { error: 'Pairing request not found or expired' });
      }
      if (body.approve) {
        const token = crypto.randomBytes(24).toString('hex');
        db.addAuthorizedDevice({
          id: reqInfo.deviceId,
          name: reqInfo.deviceName,
          token,
          is_master: false,
          ip: reqInfo.ip,
        });
        reqInfo.status = 'approved';
        reqInfo.token = token;
        broadcastEvent('devices_updated', { devices: db.listDevices() });
        return sendJson(res, 200, { ok: true, status: 'approved', devices: db.listDevices() });
      } else {
        reqInfo.status = 'rejected';
        return sendJson(res, 200, { ok: true, status: 'rejected' });
      }
    }

    // 1. Server Info & LAN URLs (requires auth for device list/info)
    if (req.method === 'GET' && pathname === '/api/info') {
      if (!authDevice) return sendJson(res, 401, { error: 'Device not paired' });
      const lan = getLanAddresses();
      const primaryUrl = lan[0]?.url || `http://localhost:${PORT}`;
      return sendJson(res, 200, {
        app: 'Booster',
        port: PORT,
        hostname: os.hostname(),
        localUrl: `http://localhost:${PORT}`,
        primaryLanUrl: primaryUrl,
        lanAddresses: lan,
        peers: getConnectedPeers(),
        devices: authDevice.is_master ? db.listDevices() : [],
        serverTime: Date.now(),
      });
    }

    if (req.method === 'GET' && pathname === '/api/devices') {
      if (!authDevice || !authDevice.is_master) return sendJson(res, 403, { error: 'Master only' });
      return sendJson(res, 200, { devices: db.listDevices() });
    }

    if (req.method === 'POST' && pathname === '/api/devices/revoke') {
      if (!authDevice || !authDevice.is_master) return sendJson(res, 403, { error: 'Master only' });
      const raw = await readBody(req);
      const body = JSON.parse(raw.toString('utf8') || '{}');
      const devices = db.revokeDevice(body.id);
      for (const [cid, c] of clients.entries()) {
        if (c.deviceId === body.id) {
          try {
            c.res.write('event: revoked\ndata: {}\n\n');
            c.res.end();
          } catch {}
          clients.delete(cid);
        }
      }
      broadcastPeers();
      return sendJson(res, 200, { devices });
    }

    // 2. QR Code SVG (allowed for Master / authorized)
    if (req.method === 'GET' && pathname === '/api/qr') {
      if (!authDevice) return sendJson(res, 401, { error: 'Device not paired' });
      const lan = getLanAddresses();
      const target = urlObj.searchParams.get('text') || lan[0]?.url || `http://localhost:${PORT}`;
      const svg = generateQrSvg(target);
      res.writeHead(200, {
        'Content-Type': 'image/svg+xml; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      return res.end(svg);
    }

    // 3. Real-time Local Channel (SSE) - requires paired device
    if (req.method === 'GET' && pathname === '/api/events') {
      if (!authDevice) return sendJson(res, 401, { error: 'Device not paired' });
      const clientId = crypto.randomUUID();
      const deviceId = authDevice.id;
      const deviceName = urlObj.searchParams.get('deviceName') || authDevice.name || 'Device';
      const ip = getClientIp(req);

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      res.write(`event: connected\ndata: ${JSON.stringify({ clientId, isMaster: authDevice.is_master, appVersion: APP_VERSION, serverTime: Date.now() })}\n\n`);

      clients.set(clientId, {
        id: clientId,
        deviceId,
        deviceName,
        isMaster: Boolean(authDevice.is_master),
        ip,
        connectedAt: Date.now(),
        res,
      });
      broadcastPeers();

      req.on('close', () => {
        clients.delete(clientId);
        broadcastPeers();
      });
      return;
    }

    // 4. Sync State (GET & POST) - requires paired device
    if (req.method === 'GET' && pathname === '/api/sync') {
      if (!authDevice) return sendJson(res, 401, { error: 'Device not paired' });
      const since = Number(urlObj.searchParams.get('since') || 0);
      return sendJson(res, 200, db.getAllState(since));
    }

    if (req.method === 'POST' && pathname === '/api/sync') {
      if (!authDevice) return sendJson(res, 401, { error: 'Device not paired' });
      const raw = await readBody(req);
      const payload = JSON.parse(raw.toString('utf8') || '{}');
      // Child devices cannot directly delete notes/files without Master approval
      if (!authDevice.is_master && Array.isArray(payload.notes)) {
        const filtered = [];
        for (const n of payload.notes) {
          if (n && n.deleted_at) {
            const existing = db.getNoteById(n.id);
            if (existing && !existing.deleted_at) {
              const delReq = db.createDeletionRequest({
                id: crypto.randomUUID(),
                kind: 'note',
                target_id: existing.id,
                label: existing.title || existing.file_name || existing.content.slice(0, 40) || 'Vault Item',
                requested_by_id: authDevice.id,
                requested_by_name: authDevice.name,
              });
              notifyMasterDeletionRequest(delReq);
            }
          } else {
            filtered.push(n);
          }
        }
        payload.notes = filtered;
      }
      const result = db.mergeSyncPayload(payload);
      const hasChanges =
        result.merged.notes.length > 0 ||
        result.merged.todos.length > 0 ||
        result.merged.focus_sessions.length > 0;
      if (hasChanges) {
        broadcastEvent('sync_update', {
          notes: result.merged.notes,
          todos: result.merged.todos,
          focus_sessions: result.merged.focus_sessions,
          serverTime: Date.now(),
        });
      }
      return sendJson(res, 200, result.state);
    }

    // 5. Direct Upsert Endpoints (Notes, Todos, Focus)
    if (req.method === 'POST' && pathname === '/api/notes') {
      if (!authDevice) return sendJson(res, 401, { error: 'Device not paired' });
      const raw = await readBody(req);
      const note = JSON.parse(raw.toString('utf8') || '{}');
      if (!note.id) note.id = crypto.randomUUID();
      if (!authDevice.is_master && note.deleted_at) {
        const existing = db.getNoteById(note.id);
        const delReq = db.createDeletionRequest({
          id: crypto.randomUUID(),
          kind: 'note',
          target_id: note.id,
          label: (existing && (existing.title || existing.file_name)) || 'Vault Item',
          requested_by_id: authDevice.id,
          requested_by_name: authDevice.name,
        });
        notifyMasterDeletionRequest(delReq);
        return sendJson(res, 202, { pendingApproval: true, request: delReq });
      }
      const saved = db.upsertNote(note);
      broadcastEvent('sync_update', { notes: [saved], todos: [], focus_sessions: [], serverTime: Date.now() });
      return sendJson(res, 200, saved);
    }

    if (req.method === 'POST' && pathname === '/api/todos') {
      if (!authDevice) return sendJson(res, 401, { error: 'Device not paired' });
      const raw = await readBody(req);
      const todo = JSON.parse(raw.toString('utf8') || '{}');
      if (!todo.id) todo.id = crypto.randomUUID();
      const saved = db.upsertTodo(todo);
      broadcastEvent('sync_update', { notes: [], todos: [saved], focus_sessions: [], serverTime: Date.now() });
      return sendJson(res, 200, saved);
    }

    if (req.method === 'POST' && pathname === '/api/focus') {
      if (!authDevice) return sendJson(res, 401, { error: 'Device not paired' });
      const raw = await readBody(req);
      const session = JSON.parse(raw.toString('utf8') || '{}');
      if (!session.id) session.id = crypto.randomUUID();
      const saved = db.upsertFocus(session);
      broadcastEvent('sync_update', { notes: [], todos: [], focus_sessions: [saved], serverTime: Date.now() });
      return sendJson(res, 200, saved);
    }

    // 6. File / Document Upload
    if (req.method === 'POST' && pathname === '/api/upload') {
      if (!authDevice) return sendJson(res, 401, { error: 'Device not paired' });
      const body = await readBody(req, MAX_UPLOAD_BYTES);
      const parts = parseMultipart(body, req.headers['content-type']);
      const filePart = parts.find((p) => p.filename);
      if (!filePart) {
        return sendJson(res, 400, { error: 'No file provided' });
      }
      const field = (name, fallback = '') => {
        const p = parts.find((x) => !x.filename && x.name === name);
        return p ? p.data.toString('utf8').trim() : fallback;
      };

      const id = field('id') || crypto.randomUUID();
      const ext = path.extname(filePart.filename).replace(/[^a-zA-Z0-9.]/g, '');
      const storedName = `${id}${ext}`;
      fs.writeFileSync(path.join(db.UPLOADS_DIR, storedName), filePart.data);

      const now = Date.now();
      const note = db.upsertNote({
        id,
        type: 'file',
        title: field('title') || filePart.filename,
        content: field('content') || '',
        tags: field('tags') ? JSON.parse(field('tags')) : ['document'],
        pinned: field('pinned') === 'true',
        file_name: filePart.filename,
        file_path: storedName,
        file_mime: filePart.contentType,
        file_size: filePart.data.length,
        device_name: field('device_name', 'Device'),
        created_at: now,
        updated_at: now,
      });

      broadcastEvent('sync_update', { notes: [note], todos: [], focus_sessions: [], serverTime: now });
      return sendJson(res, 200, note);
    }

    // 6b. Temporary Access Guest Shares
    if (req.method === 'GET' && pathname === '/api/shares') {
      if (!authDevice || !authDevice.is_master) return sendJson(res, 403, { error: 'Master only' });
      return sendJson(res, 200, { shares: db.listTempShares() });
    }

    if (req.method === 'POST' && pathname === '/api/shares') {
      if (!authDevice || !authDevice.is_master) return sendJson(res, 403, { error: 'Master only' });
      const raw = await readBody(req);
      const body = JSON.parse(raw.toString('utf8') || '{}');
      const scope = ['file', 'all_files', 'all'].includes(body.scope) ? body.scope : 'file';
      const mins = Math.max(1, Math.min(10080, Number(body.durationMins || 60)));
      const token = crypto.randomBytes(12).toString('hex');
      const share = db.createTempShare({
        id: crypto.randomUUID(),
        token,
        scope,
        note_id: scope === 'file' ? body.noteId || null : null,
        label: String(body.label || (scope === 'file' ? 'Single File Share' : scope === 'all_files' ? 'All Files & Notes' : 'All Files & Chats')),
        expires_at: Date.now() + mins * 60 * 1000,
      });
      const lan = getLanAddresses();
      const base = lan[0]?.url || `http://localhost:${PORT}`;
      return sendJson(res, 200, { share, url: `${base}/?share=${token}` });
    }

    if (req.method === 'POST' && pathname === '/api/shares/revoke') {
      if (!authDevice || !authDevice.is_master) return sendJson(res, 403, { error: 'Master only' });
      const raw = await readBody(req);
      const body = JSON.parse(raw.toString('utf8') || '{}');
      return sendJson(res, 200, { shares: db.revokeTempShare(body.id) });
    }

    if (req.method === 'GET' && pathname.startsWith('/api/guest/')) {
      const shareToken = decodeURIComponent(pathname.slice('/api/guest/'.length));
      const share = db.getTempShareByToken(shareToken);
      if (!share) return sendJson(res, 404, { error: 'Temporary access link expired or revoked' });
      const all = db.getAllState(0);
      let notes = all.notes.filter((n) => !n.deleted_at);
      if (share.scope === 'file') {
        notes = notes.filter((n) => n.id === share.note_id);
      }
      const chats = share.scope === 'all' ? db.getAllActiveChatMessages() : [];
      return sendJson(res, 200, {
        share: { scope: share.scope, label: share.label, expires_at: share.expires_at },
        notes,
        chats,
      });
    }

    // 6c. Code-Gated Chat Between Paired Devices
    if (req.method === 'POST' && pathname === '/api/chat/create') {
      if (!authDevice) return sendJson(res, 401, { error: 'Device not paired' });
      const raw = await readBody(req);
      const body = JSON.parse(raw.toString('utf8') || '{}');
      const code = String(crypto.randomInt(100000, 999999));
      const session = db.createChatSession({
        id: crypto.randomUUID(),
        code,
        title: String(body.title || 'Private Chat').slice(0, 50),
        created_by: authDevice.name || 'Device',
      });
      return sendJson(res, 200, { session, messages: [] });
    }

    if (req.method === 'POST' && pathname === '/api/chat/join') {
      if (!authDevice) return sendJson(res, 401, { error: 'Device not paired' });
      const raw = await readBody(req);
      const body = JSON.parse(raw.toString('utf8') || '{}');
      const session = db.getChatSessionByCode(body.code);
      if (!session) return sendJson(res, 404, { error: 'Invalid or closed chat code' });
      const messages = db.getChatMessages(session.id);
      return sendJson(res, 200, { session, messages });
    }

    if (req.method === 'POST' && pathname === '/api/chat/message') {
      if (!authDevice) return sendJson(res, 401, { error: 'Device not paired' });
      const raw = await readBody(req);
      const body = JSON.parse(raw.toString('utf8') || '{}');
      const session = db.getChatSessionById(body.sessionId);
      if (!session) return sendJson(res, 404, { error: 'Chat session not found or closed' });
      const msg = db.addChatMessage({
        id: crypto.randomUUID(),
        session_id: session.id,
        sender_id: authDevice.id,
        sender_name: String(body.senderName || authDevice.name || 'Device'),
        text: String(body.text || '').trim(),
        file_note_id: body.fileNoteId || null,
        file_name: String(body.fileName || ''),
      });
      broadcastEvent('chat_message', { sessionId: session.id, message: msg });
      return sendJson(res, 200, { message: msg });
    }

    if (req.method === 'POST' && pathname === '/api/chat/close') {
      if (!authDevice) return sendJson(res, 401, { error: 'Device not paired' });
      const raw = await readBody(req);
      const body = JSON.parse(raw.toString('utf8') || '{}');
      if (!authDevice.is_master) {
        const sess = db.getChatSessionById(body.sessionId);
        const delReq = db.createDeletionRequest({
          id: crypto.randomUUID(),
          kind: 'chat_session',
          target_id: body.sessionId,
          label: `End Chat: ${(sess && sess.title) || body.sessionId}`,
          requested_by_id: authDevice.id,
          requested_by_name: authDevice.name,
        });
        notifyMasterDeletionRequest(delReq);
        return sendJson(res, 202, { pendingApproval: true, request: delReq });
      }
      db.closeChatSession(body.sessionId);
      broadcastEvent('chat_closed', { sessionId: body.sessionId });
      return sendJson(res, 200, { closed: true });
    }

    if (req.method === 'POST' && pathname === '/api/chat/delete-message') {
      if (!authDevice) return sendJson(res, 401, { error: 'Device not paired' });
      const raw = await readBody(req);
      const body = JSON.parse(raw.toString('utf8') || '{}');
      const msg = db.getChatMessageById(body.messageId);
      if (!msg) return sendJson(res, 404, { error: 'Message not found' });
      if (!authDevice.is_master) {
        const delReq = db.createDeletionRequest({
          id: crypto.randomUUID(),
          kind: 'chat_message',
          target_id: msg.id,
          label: `Chat msg: ${msg.text ? msg.text.slice(0, 40) : msg.file_name || 'Attachment'}`,
          requested_by_id: authDevice.id,
          requested_by_name: authDevice.name,
        });
        notifyMasterDeletionRequest(delReq);
        return sendJson(res, 202, { pendingApproval: true, request: delReq });
      }
      db.deleteChatMessage(msg.id);
      broadcastEvent('chat_message_deleted', { sessionId: msg.session_id, messageId: msg.id });
      return sendJson(res, 200, { deleted: true });
    }

    // 6d. Master Deletion Approvals
    if (req.method === 'GET' && pathname === '/api/deletions') {
      if (!authDevice || !authDevice.is_master) return sendJson(res, 403, { error: 'Master only' });
      return sendJson(res, 200, { deletions: db.listPendingDeletions() });
    }

    if (req.method === 'POST' && pathname === '/api/deletions/approve') {
      if (!authDevice || !authDevice.is_master) return sendJson(res, 403, { error: 'Master only' });
      const raw = await readBody(req);
      const body = JSON.parse(raw.toString('utf8') || '{}');
      const reqRow = db.resolveDeletionRequest(body.id, body.approve ? 'approved' : 'rejected');
      if (!reqRow) return sendJson(res, 404, { error: 'Deletion request not found' });

      if (body.approve) {
        if (reqRow.kind === 'note') {
          const existing = db.getNoteById(reqRow.target_id);
          if (existing) {
            const now = Date.now();
            const deletedNote = db.upsertNote({ ...existing, deleted_at: now, updated_at: now });
            broadcastEvent('sync_update', { notes: [deletedNote], todos: [], focus_sessions: [], serverTime: now });
          }
        } else if (reqRow.kind === 'chat_message') {
          const deletedMsg = db.deleteChatMessage(reqRow.target_id);
          if (deletedMsg) {
            broadcastEvent('chat_message_deleted', { sessionId: deletedMsg.session_id, messageId: deletedMsg.id });
          }
        } else if (reqRow.kind === 'chat_session') {
          db.closeChatSession(reqRow.target_id);
          broadcastEvent('chat_closed', { sessionId: reqRow.target_id });
        }
      }
      return sendJson(res, 200, { ok: true, approved: Boolean(body.approve), deletions: db.listPendingDeletions() });
    }

    // 7. File Download / Preview (supports paired device token OR valid temp share token)
    if (req.method === 'GET' && pathname.startsWith('/api/files/')) {
      const shareToken = urlObj.searchParams.get('share') || '';
      const id = decodeURIComponent(pathname.slice('/api/files/'.length));
      let allowed = Boolean(authDevice);
      if (!allowed && shareToken) {
        const share = db.getTempShareByToken(shareToken);
        if (share && (share.scope === 'all_files' || share.scope === 'all' || (share.scope === 'file' && share.note_id === id))) {
          allowed = true;
        }
      }
      if (!allowed) return sendJson(res, 401, { error: 'Device not paired or share expired' });
      const note = db.getNoteById(id);
      if (!note || !note.file_path) {
        res.writeHead(404);
        return res.end('File not found');
      }
      const fullPath = path.join(db.UPLOADS_DIR, path.basename(note.file_path));
      if (!fs.existsSync(fullPath)) {
        res.writeHead(404);
        return res.end('File missing on disk');
      }
      const download = urlObj.searchParams.get('download') === '1';
      const safeName = (note.file_name || 'file').replace(/"/g, '');
      res.writeHead(200, {
        'Content-Type': note.file_mime || 'application/octet-stream',
        'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename="${safeName}"`,
        'Content-Length': fs.statSync(fullPath).size,
      });
      return fs.createReadStream(fullPath).pipe(res);
    }

    // 8. Full JSON Backup Export
    if (req.method === 'GET' && pathname === '/api/export') {
      if (!authDevice) return sendJson(res, 401, { error: 'Device not paired' });
      const state = db.getAllState(0);
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="booster-backup-${new Date().toISOString().slice(0, 10)}.json"`,
      });
      return res.end(JSON.stringify(state, null, 2));
    }

    // 9. Static PWA Files
    if (req.method === 'GET' && serveStatic(pathname, res)) {
      return;
    }

    // SPA fallback
    if (req.method === 'GET' && serveStatic('/index.html', res)) {
      return;
    }

    res.writeHead(404);
    res.end('Not Found');
  } catch (err) {
    console.error('[Booster Error]', err);
    if (!res.headersSent) {
      sendJson(res, 500, { error: err.message || 'Internal Server Error' });
    }
  }
});

server.listen(PORT, HOST, () => {
  const lan = getLanAddresses();
  console.log('\n==================================================');
  console.log('  BOOSTER — Local Personal Hub Running');
  console.log('==================================================');
  console.log(`  Laptop URL : http://localhost:${PORT}`);
  if (lan.length > 0) {
    lan.forEach((l, i) => {
      console.log(`  Phone Wi-Fi${i === 0 ? ' (Primary)' : ''}: ${l.url}  [${l.iface}]`);
    });
  } else {
    console.log('  Phone Wi-Fi: Connect to a Wi-Fi network and refresh /api/info');
  }
  console.log('  Data Folder: ' + db.DATA_DIR);
  console.log('==================================================\n');
});
