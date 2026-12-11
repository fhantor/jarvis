// Phase 0: foundational lifecycle, deterministic bridge handshake, and Gemini Live durability.
// Real glue only (no network beyond 127.0.0.1): a real WebSocket hub, the real extension background.js in a vm with
// compressed timers, the real createLive transport, and the real tools with a fake hands helper. Temp files under
// os.tmpdir() are removed at the end. Run: npm test (auto-discovered by test/run.mjs).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-phase0-'));
process.env.HOME = process.env.USERPROFILE = TMP;

// A tiny fake hands helper: it makes tools.mjs declare the screen tools, records the order of calls, and answers
// `front`/`ui`/`focus`/`act` like a real browser window so the focus-restore ordering is observable.
const handsFile = path.join(TMP, 'hands.mjs');
const handsSeq = path.join(TMP, 'hands-seq.log');
process.env.PHASE0_SEQ = handsSeq;
fs.writeFileSync(handsSeq, '');
fs.writeFileSync(handsFile, `import fs from 'node:fs';
const a = process.argv.slice(2);
if (process.env.PHASE0_SEQ) fs.appendFileSync(process.env.PHASE0_SEQ, 'hands:' + a[0] + (a[1] != null ? ':' + a[1] : '') + '\\n');
const win = { id: 7, app: 'Chrome', title: 'Cards', bounds: [0, 0, 1000, 700] };
let o = { ok: true, window: win, controls: [], texts: [], done: [] };
if (a[0] === 'front') o = { ok: true, app: 'Chrome', title: 'Cards', url: 'https://example.org/' };
if (a[0] === 'focus') o = { ok: true, app: 'Chrome', title: 'Cards' };
console.log(JSON.stringify(o));
`);
process.env.JARVIS_HANDS = handsFile;

const SIDECAR = path.dirname(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')));
const imp = (file) => import(pathToFileURL(path.join(SIDECAR, file)).href);
const { createExtBridge } = await imp('ext-bridge.mjs');
const { createLive } = await imp('live.mjs');
const { createLiveBrain } = await imp('livebrain.mjs');
const { createTools } = await imp('tools.mjs');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const waitFor = async (fn, ms = 3000, label = 'condition') => {
  const started = Date.now();
  while (!fn()) {
    if (Date.now() - started > ms) throw new Error(`timed out waiting for ${label}`);
    await wait(5);
  }
};

function nextJson(ws, predicate, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { ws.removeEventListener?.('message', onMessage); reject(new Error('WebSocket message timed out')); }, timeoutMs);
    const onMessage = (event) => {
      let message;
      try { message = JSON.parse(event.data); } catch { return; }
      if (!predicate(message)) return;
      clearTimeout(timer);
      ws.removeEventListener?.('message', onMessage);
      resolve(message);
    };
    ws.addEventListener('message', onMessage);
  });
}

try {
  // ---- 1: an occupied bridge port is reported as PORT_OCCUPIED, never swallowed -------------------------------
  {
    const squatter = net.createServer();
    await new Promise((resolve, reject) => { squatter.once('error', reject); squatter.listen(0, '127.0.0.1', resolve); });
    const occupiedPort = squatter.address().port;
    const bridge = createExtBridge({ port: occupiedPort, tokenPath: path.join(TMP, 'occupied-token.json'), retryAttempts: 0 });
    await assert.rejects(bridge.ready, /EADDRINUSE|already occupied/i, 'the bridge ready promise rejects');
    assert.equal(bridge.status, 'PORT_OCCUPIED');
    assert.equal(bridge.listening, false);
    const status = bridge.getStatus();
    assert.equal(status.status, 'PORT_OCCUPIED');
    assert.equal(status.listening, false);
    assert.equal(status.bindError?.code, 'EADDRINUSE');
    assert.match(status.bindError?.message ?? '', new RegExp(`Port ${occupiedPort} is already occupied by another process`), 'the message names the occupied port');
    assert.equal(status.hubId, bridge.hubId);
    await bridge.close();
    assert.equal(bridge.status, 'STOPPED');
    await new Promise((resolve) => squatter.close(resolve));
  }
  console.log('Phase 0 item 1 (bridge PORT_OCCUPIED): passed');

  // ---- 2: real handshake: hello -> hello_ack, ping -> pong echoing ts and hubId -------------------------------
  {
    const bridge = createExtBridge({ port: 0, tokenPath: path.join(TMP, 'handshake-token.json') });
    const { port } = await bridge.ready;
    assert.equal(bridge.status, 'LISTENING');
    const ws = new WebSocket(`ws://127.0.0.1:${port}/?token=${encodeURIComponent(bridge.getToken())}`);
    const welcomePromise = nextJson(ws, (m) => m.type === 'welcome');
    await once(ws, 'open');
    await welcomePromise;
    const ackPromise = nextJson(ws, (m) => m.type === 'hello_ack');
    ws.send(JSON.stringify({ type: 'hello', browser: 'Chrome', profileId: 'default', ua: 'Chrome/120' }));
    const ack = await ackPromise;
    assert.equal(ack.hubId, bridge.hubId, 'hello_ack carries the hub identity');
    assert.equal(ack.pid, process.pid);
    assert.equal(ack.tokenValidated, true);
    assert.equal(typeof ack.version, 'string');
    assert.equal(bridge.status, 'CONNECTED');
    const pongPromise = nextJson(ws, (m) => m.type === 'pong');
    ws.send(JSON.stringify({ type: 'ping', ts: 123456 }));
    const pong = await pongPromise;
    assert.equal(pong.ts, 123456, 'pong echoes the extension timestamp');
    assert.equal(pong.hubId, bridge.hubId);
    assert.equal(pong.pid, process.pid);
    ws.close();
    await once(ws, 'close');
    await bridge.close();
  }
  console.log('Phase 0 item 2 (bridge handshake hubId/hello_ack/pong ts): passed');

  // ---- 3: extension heartbeat: an unanswered ping closes the dead socket (4001 pong_timeout) and clears the hub ---
  {
    const source = fs.readFileSync(new URL('../../../../extensions/jarvis-bridge/background.js', import.meta.url), 'utf8');
    const SCALE = 200; // compress the real 10 s / 5 s constants so the test runs in well under a second
    const timers = new Set(), intervals = new Set();
    const scaledTimeout = (fn, ms, ...args) => { const h = setTimeout(fn, Math.max(1, Math.ceil(Number(ms) / SCALE)), ...args); timers.add(h); return h; };
    const scaledInterval = (fn, ms, ...args) => { const h = setInterval(fn, Math.max(1, Math.ceil(Number(ms) / SCALE)), ...args); intervals.add(h); return h; };
    const clearScaledTimeout = (h) => { clearTimeout(h); timers.delete(h); };
    const clearScaledInterval = (h) => { clearInterval(h); intervals.delete(h); };
    class FakeWebSocket {
      static OPEN = 1;
      static instances = [];
      constructor(url) {
        this.url = url; this.readyState = 1; this.sent = []; this.closed = null;
        this.listeners = { open: [], message: [], close: [], error: [] };
        FakeWebSocket.instances.push(this);
      }
      addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
      removeEventListener(type, fn) { this.listeners[type] = (this.listeners[type] ?? []).filter((x) => x !== fn); }
      send(data) { this.sent.push(JSON.parse(String(data))); }
      close(code, reason) {
        this.readyState = 3;
        if (!this.closed) this.closed = { code: code ?? 1000, reason: reason ?? '' };
        for (const fn of [...(this.listeners.close ?? [])]) fn({ code: code ?? 1000, reason: reason ?? '' });
      }
      emit(type, event = {}) { for (const fn of [...(this.listeners[type] ?? [])]) fn({ data: event.data, code: event.code, reason: event.reason }); }
    }
    const runtimeListeners = [];
    const chromeFake = {
      storage: { local: { get: async () => ({ token: 'test-token', port: 17399 }) }, onChanged: { addListener() {} } },
      runtime: {
        onMessage: { addListener: (fn) => runtimeListeners.push(fn) },
        onStartup: { addListener() {} }, onInstalled: { addListener() {} },
      },
      alarms: { create() {}, onAlarm: { addListener() {} } },
      tabs: { query: async () => [], get: async () => ({}), update: async () => ({}), remove: async () => {}, create: async () => ({ id: 1, url: '' }) },
      windows: { getLastFocused: async () => ({ tabs: [] }), getAll: async () => [] },
      scripting: { executeScript: async () => [{ result: null }] },
    };
    const sandbox = {
      chrome: chromeFake, WebSocket: FakeWebSocket,
      navigator: { userAgent: 'Chrome/120' },
      console: { log() {}, warn() {}, error() {} },
      setTimeout: scaledTimeout, clearTimeout: clearScaledTimeout, setInterval: scaledInterval, clearInterval: clearScaledInterval,
      JSON, Math, Date, Number, String, Boolean, Array, Object, Promise, Error, RegExp, URL, URLSearchParams,
      decodeURIComponent, encodeURIComponent, performance: { now: () => Date.now() },
    };
    vm.createContext(sandbox);
    try {
      vm.runInContext(source, sandbox, { filename: 'background.js' });
      await waitFor(() => FakeWebSocket.instances.length > 0, 3000, 'first extension socket');
      const ws = FakeWebSocket.instances[0];
      ws.emit('open');
      assert.equal(ws.sent[0]?.type, 'hello', 'the extension announces itself on open');
      ws.emit('message', { data: JSON.stringify({ type: 'hello_ack', hubId: 'hub-phase0', pid: 4321, tokenValidated: true }) });
      const statusOf = () => new Promise((resolve) => runtimeListeners[0]({ type: 'jarvis-status' }, {}, resolve));
      await waitFor(() => ws.sent.some((m) => m.type === 'ping' && Number.isFinite(m.ts)), 3000, 'heartbeat ping');
      const connectedStatus = await statusOf();
      assert.equal(connectedStatus.connected, true);
      assert.equal(connectedStatus.hubId, 'hub-phase0');
      assert.equal(connectedStatus.pid, 4321);
      // Never answer the ping: the pong timeout must close the socket with 4001 and clear the hub identity.
      await waitFor(() => !!ws.closed, 3000, 'pong timeout close');
      assert.deepEqual(ws.closed, { code: 4001, reason: 'pong_timeout' });
      const droppedStatus = await statusOf();
      assert.equal(droppedStatus.connected, false, 'a dead socket is no longer Connected');
      assert.equal(droppedStatus.hubId, null, 'the hub identity is cleared on a heartbeat timeout');
      assert.equal(droppedStatus.pid, null);
    } finally {
      for (const handle of timers) clearTimeout(handle);
      for (const handle of intervals) clearInterval(handle);
    }
  }
  console.log('Phase 0 item 3 (extension PONG_TIMEOUT_MS heartbeat): passed');

  // ---- 4: Live session resumption + goAway callbacks, and the silent reconnect uses the captured handle ----------
  const fakeTransport = () => {
    const calls = [];
    const connect = async (params) => {
      const session = {
        params, sent: [], closed: false,
        sendRealtimeInput: (m) => session.sent.push({ realtime: m }),
        sendClientContent: (m) => session.sent.push({ content: m }),
        sendToolResponse: (m) => session.sent.push({ tool: m }),
        close: () => { session.closed = true; },
        server: (msg) => params.callbacks.onmessage(msg),
        drop: (code = 1011, reason = '') => params.callbacks.onclose?.({ code, reason }),
      };
      calls.push(session);
      return session;
    };
    return { calls, connect };
  };
  {
    const transport = fakeTransport();
    const handles = [], goAways = [], out = [];
    const live = createLive({
      connect: transport.connect, emit: (e) => out.push(e), key: 'k', model: 'gemini-3.8-live', voice: 'v', systemInstruction: '',
      onSessionHandle: (h) => handles.push(h), onGoAway: (info) => goAways.push(info),
    });
    await live.start();
    transport.calls[0].server({ sessionResumptionUpdate: { resumable: true, newHandle: 'h_123' } });
    assert.deepEqual(handles, ['h_123'], 'onSessionHandle receives the new resumption handle');
    transport.calls[0].server({ goAway: { timeLeft: '10s' } });
    await wait(0);
    assert.deepEqual(goAways, [{ timeLeft: '10s', resumeHandle: 'h_123' }], 'onGoAway reports the time left and handle');
    assert.equal(transport.calls.length, 2, 'goAway reconnects ahead of the cut-off');
    assert.deepEqual(transport.calls[1].params.config.sessionResumption, { handle: 'h_123' }, 'the next connect resumes with the handle');
    live.stop();

    // livebrain forwards the same hooks and emits a goAway event for the caller/UI.
    const brainTransport = fakeTransport();
    const brainEvents = [];
    const brain = createLiveBrain({ emit: (e) => brainEvents.push(e), tools: () => [], system: () => 'sys', connect: brainTransport.connect, key: 'k', model: 'm', voice: 'v', suppressMidCallContext: true });
    await brain.start();
    brainTransport.calls[0].server({ sessionResumptionUpdate: { resumable: true, newHandle: 'h_brain' } });
    brainTransport.calls[0].server({ goAway: { timeLeft: '7s' } });
    await wait(0);
    assert.ok(brainEvents.some((e) => e.type === 'goAway' && e.timeLeft === '7s' && e.resumeHandle === 'h_brain'), 'livebrain emits goAway');
    brain.stop();
  }
  console.log('Phase 0 item 4 (Live session resumption + goAway): passed');

  // ---- 5: interactionStatus IN_PROGRESS defers turnComplete; IDLE completes the turn once ------------------------
  {
    const transport = fakeTransport();
    const out = [];
    const live = createLive({ connect: transport.connect, emit: (e) => out.push(e), key: 'k', model: 'gemini-3.8-live', voice: 'v', systemInstruction: '' });
    await live.start();
    const s = transport.calls[0];
    s.server({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AQID' } }] } } });
    assert.equal(live.state, 'speaking');
    s.server({ serverContent: { interactionStatus: 'IN_PROGRESS', turnComplete: true } });
    await wait(0);
    assert.ok(out.some((e) => e.type === 'interactionStatus' && e.status === 'IN_PROGRESS'), 'interactionStatus is emitted');
    assert.equal(live.state, 'speaking', 'IN_PROGRESS keeps the turn open');
    assert.ok(!out.some((e) => e.type === 'audioEnd'), 'no premature turn end');
    assert.ok(!out.some((e) => e.type === 'caption' && e.done), 'no premature done captions');
    s.server({ serverContent: { outputTranscription: { text: 'Still working.' } } });
    assert.equal(live.state, 'speaking', 'her text does not end a deferred turn either');
    s.server({ serverContent: { interactionStatus: 'IDLE', turnComplete: true } });
    await wait(0);
    assert.ok(out.some((e) => e.type === 'audioEnd'), 'IDLE finishes the deferred turn');
    assert.ok(out.some((e) => e.type === 'caption' && e.who === 'jarvis' && e.done), 'the done caption arrives with the deferred end');
    assert.equal(live.state, 'listening');
    live.stop();
  }
  console.log('Phase 0 item 5 (Live interactionStatus turn deferral): passed');

  // ---- 6: act_on_mark post-popup restore never uses a stale window id from an older turn ------------------------
  {
    const mark = { id: 1, role: 'textbox', label: 'Note', bounds: [10, 10, 120, 24], source: 'uia', uiaId: 5, turn: null };
    const som = { turn: 0, list: () => [mark], find: (id) => (Number(id) === mark.id ? mark : null), dom: () => ({ title: 'Online Notepad', url: 'https://example.org/' }), refresh: async () => [mark] };
    const layer = { decide: async () => ({ answers: { injection: { value: false, confidence: 0.9 }, destructive: { value: true, confidence: 0.9 }, exfiltration: { value: false, confidence: 0.9 } }, usedFallback: false }) };
    const { tools, nextTurn } = createTools({
      allowActions: () => true, ui: () => {}, ask: async () => { fs.appendFileSync(handsSeq, 'ask\n'); return 'yes'; },
      openUrl: async () => {}, onCommitments: async () => {}, showList: () => {}, fmtWhen: String, commitmentsText: () => '',
      userName: 'Test', workdir: TMP, som, skipAllow: () => false,
      decision: { enabled: () => true, layer: () => layer, threshold: () => 0.7 },
    });
    const readWindow = tools.find((tool) => tool.name === 'read_window');
    const act = tools.find((tool) => tool.name === 'act_on_mark');
    const sequence = () => fs.readFileSync(handsSeq, 'utf8').trim().split('\n').filter(Boolean);

    // Stale case: read_window in the previous turn set lastRead.win=7; a later turn must restore priorFront.app.
    fs.writeFileSync(handsSeq, '');
    nextTurn();
    await readWindow.execute({ target: 'front' });
    nextTurn();
    await act.execute({ id: 1, do: 'fill', text: 'hello' });
    let seq = sequence();
    let focusAt = seq.findIndex((line) => line.startsWith('hands:focus:'));
    assert.ok(focusAt >= 0, `the post-popup focus restore happened: ${JSON.stringify(seq)}`);
    assert.equal(seq[focusAt], 'hands:focus:app:Chrome', 'a stale window id is never refocused after an Allow popup');
    assert.equal(seq.some((line) => line === 'hands:focus:window:7'), false, 'never window:<oldWin> from an older turn');

    // Same-turn case: the read window is still valid and remains the preferred focus target.
    fs.writeFileSync(handsSeq, '');
    nextTurn();
    await readWindow.execute({ target: 'front' });
    await act.execute({ id: 1, do: 'fill', text: 'hello' });
    seq = sequence();
    focusAt = seq.findIndex((line) => line.startsWith('hands:focus:'));
    assert.ok(focusAt >= 0, `the post-popup focus restore happened: ${JSON.stringify(seq)}`);
    assert.equal(seq[focusAt], 'hands:focus:window:7', 'the same turn still uses its read window');
  }
  console.log('Phase 0 item 6 (act_on_mark stale window guard): passed');

  // ---- 7: a turn closed by IDLE-only must not swallow the NEXT turn's turnComplete (model audio, no transcript) ---
  {
    const transport = fakeTransport();
    const out = [];
    const live = createLive({ connect: transport.connect, emit: (e) => out.push(e), key: 'k', model: 'gemini-3.8-live', voice: 'v', systemInstruction: '' });
    await live.start();
    const s = transport.calls[0];
    // Turn 1: audio, an IN_PROGRESS turnComplete (deferred), then closed by an IDLE frame with no turnComplete.
    s.server({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AQID' } }] } } });
    assert.equal(live.state, 'speaking');
    s.server({ serverContent: { interactionStatus: 'IN_PROGRESS', turnComplete: true } });
    await wait(0);
    assert.ok(!out.some((e) => e.type === 'audioEnd'), 'turn 1 stays deferred while IN_PROGRESS');
    s.server({ serverContent: { interactionStatus: 'IDLE' } });
    await wait(0);
    assert.equal(out.filter((e) => e.type === 'audioEnd').length, 1, 'IDLE alone ends turn 1');
    assert.equal(live.state, 'listening');
    // Turn 2 starts directly with model output (no inputTranscription) and ends with a real turnComplete.
    s.server({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'BAUG' } }] } } });
    assert.equal(live.state, 'speaking', 'turn 2 is speaking with no transcript turn');
    s.server({ serverContent: { turnComplete: true } });
    await wait(0);
    assert.equal(out.filter((e) => e.type === 'audioEnd').length, 2, 'turn 2 gets its own audioEnd');
    assert.equal(live.state, 'listening', 'turn 2 is not left stuck in speaking by the previous IDLE end');
    live.stop();
  }
  console.log('Phase 0 item 7 (IDLE-ended turn does not swallow the next turnComplete): passed');

  // ---- 8: a goAway rotation while IN_PROGRESS must not carry the stale status onto the new socket ----------------
  {
    const transport = fakeTransport();
    const out = [];
    const live = createLive({ connect: transport.connect, emit: (e) => out.push(e), key: 'k', model: 'gemini-3.8-live', voice: 'v', systemInstruction: '' });
    await live.start();
    const first = transport.calls[0];
    first.server({ sessionResumptionUpdate: { resumable: true, newHandle: 'h_go' } });
    first.server({ serverContent: { interactionStatus: 'IN_PROGRESS' } });
    first.server({ goAway: { timeLeft: '10s' } });
    await wait(0);
    await wait(0);
    assert.equal(transport.calls.length, 2, 'goAway rotated to a new socket');
    const s2 = transport.calls[1];
    s2.server({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'BAUG' } }] } } });
    s2.server({ serverContent: { turnComplete: true } });
    await wait(0);
    assert.ok(out.some((e) => e.type === 'audioEnd'), 'the rotated socket is allowed to complete its turn');
    assert.equal(live.state, 'listening', 'stale IN_PROGRESS is cleared on reconnect');
    live.stop();
  }
  console.log('Phase 0 item 8 (goAway reconnect clears stale interactionStatus): passed');
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log('Phase 0 lifecycle/durability tests: passed');
