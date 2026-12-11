// Local-only WebSocket hub for the Jarvis browser extension. Node built-ins only.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME = 8 << 20;

function readOrCreateToken(tokenPath) {
  try {
    const data = JSON.parse(fs.readFileSync(tokenPath, 'utf8'));
    if (typeof data?.token === 'string' && data.token.length >= 32) return data.token;
  } catch {}
  const token = randomBytes(32).toString('hex');
  fs.mkdirSync(path.dirname(tokenPath), { recursive: true });
  fs.writeFileSync(tokenPath, JSON.stringify({ token }, null, 2), { mode: 0o600 });
  try { fs.chmodSync(tokenPath, 0o600); } catch {}
  return token;
}

function sameToken(a, b) {
  const aa = Buffer.from(String(a ?? '')), bb = Buffer.from(String(b ?? ''));
  return aa.length === bb.length && aa.length > 0 && timingSafeEqual(aa, bb);
}

function frame(opcode, payload = Buffer.alloc(0)) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload));
  let head;
  if (body.length < 126) head = Buffer.from([0x80 | opcode, body.length]);
  else if (body.length < 65536) {
    head = Buffer.alloc(4); head[0] = 0x80 | opcode; head[1] = 126; head.writeUInt16BE(body.length, 2);
  } else {
    head = Buffer.alloc(10); head[0] = 0x80 | opcode; head[1] = 127; head.writeBigUInt64BE(BigInt(body.length), 2);
  }
  return Buffer.concat([head, body]);
}

function takeFrames(state, chunk) {
  state.buffer = Buffer.concat([state.buffer, chunk]);
  const frames = [];
  for (;;) {
    const b = state.buffer;
    if (b.length < 2) break;
    const fin = (b[0] & 0x80) !== 0, opcode = b[0] & 0x0f, masked = (b[1] & 0x80) !== 0;
    let len = b[1] & 0x7f, offset = 2;
    if (len === 126) {
      if (b.length < 4) break;
      len = b.readUInt16BE(2); offset = 4;
    } else if (len === 127) {
      if (b.length < 10) break;
      const wide = b.readBigUInt64BE(2);
      if (wide > BigInt(MAX_FRAME)) throw new Error('WebSocket frame too large');
      len = Number(wide); offset = 10;
    }
    if (len > MAX_FRAME) throw new Error('WebSocket frame too large');
    if (masked) offset += 4;
    if (b.length < offset + len) break;
    const mask = masked ? b.subarray(offset - 4, offset) : null;
    const data = Buffer.from(b.subarray(offset, offset + len));
    if (mask) for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
    state.buffer = b.subarray(offset + len);
    frames.push({ fin, opcode, data });
  }
  return frames;
}

const browserFrom = (ua = '') => /Edg\//i.test(ua) ? 'Edge' : /Brave/i.test(ua) ? 'Brave' : /Chrome\//i.test(ua) ? 'Chrome' : 'Chromium';
const norm = (s) => String(s ?? '').toLowerCase().replace(/\s+/g, ' ').trim();

export function createExtBridge({
  port = 17373,
  tokenPath = path.join(os.homedir(), 'Jarvis', 'Data', 'bridge-token.json'),
  host = '127.0.0.1',
  now = Date.now,
  onChange = () => {},
  onError = () => {},
  version = '0.2.12',
  retryAttempts = 5,
  retryDelayMs = 250,
} = {}) {
  const tokenFile = path.resolve(tokenPath);
  const hubMetadataPath = path.join(path.dirname(tokenFile), 'bridge-hub.json');
  const token = readOrCreateToken(tokenFile);
  const hubId = randomBytes(6).toString('hex');
  const sidecarPid = process.pid;
  const startedAt = now();
  const clients = new Map();
  const pending = new Map();
  const requestedPort = Number(port) === 0 ? 0 : Number(port) || 17373;
  let seq = 0, listeningPort = requestedPort, listening = false, bindError = null, closed = false, retryTimer = null;

  const server = http.createServer((req, res) => {
    res.writeHead(426, { 'Content-Type': 'text/plain', Connection: 'close' });
    res.end('WebSocket upgrade required\n');
  });
  const writeHubMetadata = () => {
    try {
      fs.mkdirSync(path.dirname(hubMetadataPath), { recursive: true });
      fs.writeFileSync(hubMetadataPath, JSON.stringify({ hubId, pid: sidecarPid, port: listeningPort, version, startedAt }, null, 2), { mode: 0o600 });
    } catch (error) {
      console.error(`[ext-bridge] failed to write hub metadata: ${error?.message ?? error}`);
    }
  };
  const removeOwnHubMetadata = () => {
    try {
      const current = JSON.parse(fs.readFileSync(hubMetadataPath, 'utf8'));
      if (current?.hubId === hubId) fs.unlinkSync(hubMetadataPath);
    } catch {}
  };
  let rejectReady = null;
  const ready = new Promise((resolve, reject) => {
    rejectReady = reject;
    let attempt = 0;
    const listen = () => {
      if (closed) {
        reject(Object.assign(new Error('Bridge closed before listening'), { code: 'ECLOSED' }));
        return;
      }
      const cleanup = () => {
        server.removeListener('error', onErrorOnce);
        server.removeListener('listening', onListening);
      };
      const onListening = () => {
        cleanup();
        const addr = server.address();
        listeningPort = typeof addr === 'object' && addr ? addr.port : listeningPort;
        listening = true;
        bindError = null;
        writeHubMetadata();
        announce();
        resolve({ port: listeningPort, hubId, pid: sidecarPid, version });
      };
      const onErrorOnce = (error) => {
        cleanup();
        if (error?.code === 'EADDRINUSE' && attempt < Math.max(0, Number(retryAttempts) || 0)) {
          attempt++;
          const delay = Math.max(0, Number(retryDelayMs) || 0) * attempt;
          retryTimer = setTimeout(() => { retryTimer = null; listen(); }, delay);
          return;
        }
        listening = false;
        // A conflicted port needs a message a human can act on; the code stays EADDRINUSE for callers/tests.
        const code = String(error?.code ?? 'EBIND');
        bindError = {
          code,
          message: code === 'EADDRINUSE'
            ? `Port ${listeningPort} is already occupied by another process`
            : String(error?.message ?? error),
        };
        console.error(`[ext-bridge] failed to bind ${host}:${listeningPort} (${bindError.code}): ${bindError.message}`);
        try { onError(bindError); } catch {}
        announce();
        reject(error);
      };
      server.once('error', onErrorOnce);
      server.once('listening', onListening);
      server.listen(requestedPort, host);
    };
    listen();
  });

  const sendJson = (client, value) => {
    if (!client?.socket?.writable) return false;
    try { client.socket.write(frame(0x1, Buffer.from(JSON.stringify(value)))); client.lastSeen = now(); return true; }
    catch { return false; }
  };
  const announce = () => queueMicrotask(() => {
    try {
      const connected = listening && [...clients.values()].some((c) => c.socket?.writable && !c.socket.destroyed);
      onChange({ connected, listening, bindError, hubId, pid: sidecarPid, clients: [...clients.values()].map((c) => ({ id: c.id, browser: c.browser, activeTab: c.activeTab })) });
    } catch {}
  });
  const remove = (id) => {
    const c = clients.get(id);
    const existed = clients.delete(id);
    for (const [rid, p] of pending) if (p.clientId === id) { clearTimeout(p.timer); pending.delete(rid); p.reject(new Error('Bridge client disconnected')); }
    try { c?.socket?.destroy(); } catch {}
    if (existed) announce();
  };

  server.on('upgrade', (req, socket) => {
    socket.on('error', () => {});
    const reject = (code, text) => {
      try { socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); } catch {}
      socket.destroy();
    };
    if (norm(req.headers.upgrade) !== 'websocket') return reject(426, 'Upgrade Required');
    let url;
    try { url = new URL(String(req.url ?? '/'), 'http://127.0.0.1'); } catch { return reject(400, 'Bad Request'); }
    const supplied = String(req.headers['x-jarvis-token'] ?? url.searchParams.get('token') ?? '');
    if (!sameToken(token, supplied)) return reject(401, 'Unauthorized');
    const key = String(req.headers['sec-websocket-key'] ?? '');
    if (!key) return reject(400, 'Bad WebSocket Key');
    const accept = createHash('sha1').update(key + WS_GUID).digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.setNoDelay?.(true);
    const id = randomUUID();
    const client = { id, socket, browser: 'Chromium', profileId: '', lastSeen: now(), activeTab: null, frameState: { buffer: Buffer.alloc(0) } };
    clients.set(id, client);
    sendJson(client, {
      type: 'welcome', hubId, pid: sidecarPid, version, tokenValidated: true, startedAt, port: listeningPort,
    });
    announce();
    socket.on('data', (chunk) => {
      let frames;
      try { frames = takeFrames(client.frameState, chunk); }
      catch { return remove(id); }
      for (const f of frames) {
        client.lastSeen = now();
        if (f.opcode === 0x8) { try { socket.write(frame(0x8, f.data.slice(0, 125))); } catch {} remove(id); return; }
        if (f.opcode === 0x9) { try { socket.write(frame(0xa, f.data)); } catch {} continue; }
        if (f.opcode !== 0x1) continue;
        let m; try { m = JSON.parse(f.data.toString('utf8')); } catch { continue; }
        if (m?.type === 'hello') {
          client.browser = String(m.browser || browserFrom(m.ua));
          client.profileId = String(m.profileId ?? '');
          // The deterministic handshake: answer the extension's hello with the hub identity it must track. The
          // initial welcome frame stays for older installed extensions that wait for it instead.
          sendJson(client, { type: 'hello_ack', hubId, pid: sidecarPid, version, tokenValidated: true });
        } else if (m?.type === 'ping') {
          // Echo the extension's timestamp so it can measure the real round trip; fall back to our clock if absent.
          const ts = Number.isFinite(Number(m.ts)) ? Number(m.ts) : now();
          sendJson(client, { type: 'pong', ts, hubId, pid: sidecarPid });
        } else if (m?.id != null && ('ok' in m || 'result' in m || 'error' in m)) {
          const p = pending.get(String(m.id));
          if (!p) continue;
          pending.delete(String(m.id)); clearTimeout(p.timer);
          if (m.ok === false || m.error) p.reject(Object.assign(new Error(String(m.error ?? 'Bridge RPC failed')), { code: m.code ?? null }));
          else p.resolve(m.result ?? null);
        }
      }
    });
    socket.on('close', () => remove(id));
    socket.on('end', () => remove(id));
  });

  function pick({ browserHint = '' } = {}) {
    const live = [...clients.values()].filter((c) => c.socket?.writable && !c.socket.destroyed).sort((a, b) => b.lastSeen - a.lastSeen);
    const hint = norm(browserHint);
    return (hint && live.find((c) => norm(c.browser).includes(hint))) || live[0] || null;
  }

  async function call(method, params = {}, { browserHint = '', timeoutMs = 4500 } = {}) {
    const client = pick({ browserHint });
    if (!client) throw Object.assign(new Error('Jarvis Bridge browser extension is not connected.'), { code: 'offline' });
    const id = `r${++seq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(Object.assign(new Error(`Bridge ${method} timed out`), { name: 'TimeoutError' })); }, Math.max(250, Number(timeoutMs) || 4500));
      timer.unref?.();
      pending.set(id, { clientId: client.id, resolve: (r) => { if (method === 'listTabs' && Array.isArray(r)) client.activeTab = r.find((t) => t.active) ?? null; resolve(r); }, reject, timer });
      if (!sendJson(client, { id, method, params })) { clearTimeout(timer); pending.delete(id); reject(new Error('Bridge client is not writable')); }
    });
  }

  const api = {
    ready,
    get port() { return listening ? listeningPort : null; },
    get hubId() { return hubId; },
    get pid() { return sidecarPid; },
    get listening() { return listening; },
    get bindError() { return bindError; },
    get hubMetadataPath() { return hubMetadataPath; },
    getToken: () => token,
    get connected() { return listening && [...clients.values()].some((c) => c.socket?.writable && !c.socket.destroyed); },
    /** One of STOPPED | PORT_OCCUPIED | CONNECTED | LISTENING, for the panel's bridge indicator. */
    get status() {
      if (closed) return 'STOPPED';
      if (bindError?.code === 'EADDRINUSE') return 'PORT_OCCUPIED';
      if (api.connected) return 'CONNECTED';
      return 'LISTENING';
    },
    getStatus: () => ({
      status: api.status,
      hubId,
      pid: sidecarPid,
      port: listeningPort,
      listening,
      connected: api.connected,
      bindError,
      clients: clients.size,
    }),
    available: async () => api.connected,
    clients: () => [...clients.values()].map((c) => ({ id: c.id, browser: c.browser, activeTab: c.activeTab })),
    call,
    listTabs: (o = {}) => call('listTabs', { frontTitle: o.frontTitle ?? '' }, o),
    readPage: (o = {}) => call('readPage', o, o),
    interactive: (o = {}) => call('interactive', o, o),
    act: (o = {}) => call('act', o, o),
    switchTab: (o = {}) => call('switchTab', o, o),
    closeTab: (o = {}) => call('closeTab', o, o),
    openUrl: (o = {}) => call('openUrl', o, o),
    close() {
      const alreadyClosed = closed;
      const wasListening = listening;
      closed = true;
      listening = false;
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
      if (!alreadyClosed && !wasListening) {
        bindError = bindError ?? { code: 'ECLOSED', message: 'Bridge closed before listening' };
        try { rejectReady?.(Object.assign(new Error(bindError.message), { code: bindError.code })); } catch {}
      }
      removeOwnHubMetadata();
      for (const id of [...clients.keys()]) remove(id);
      for (const p of pending.values()) { clearTimeout(p.timer); p.reject(new Error('Bridge closed')); }
      pending.clear();
      if (!server.listening) return Promise.resolve();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
  ready.catch((error) => {
    // Not silent on purpose: a stale sidecar holding the port used to look "Offline" with no explanation, while the
    // extension said Connected. The failure is also surfaced via onError/bindError/panel; this is the local trace.
    console.error(`[ext-bridge] not listening: ${error?.code ?? 'EBIND'} ${error?.message ?? error}`);
  });
  // Avoid an unused-state lint for the terminal flag while keeping close idempotent.
  Object.defineProperty(api, 'closed', { get: () => closed });
  return api;
}

export default createExtBridge;
