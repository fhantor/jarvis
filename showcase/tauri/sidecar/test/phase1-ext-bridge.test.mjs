// Phase 1: the local Chromium extension bridge, extension-first browser fallback, and safe internal pages.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createAgents } from '../agents.mjs';
import { createBrowserBridge } from '../browser-bridge.mjs';
import { createExtBridge } from '../ext-bridge.mjs';
import { createTools } from '../tools.mjs';
import { BLOCK, SAFE, checkBrowserAction, checkLink, checkOpen, checkRead, checkWrite } from '../safety.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-ext-bridge-'));

function upgradeStatus(port, token) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path: `/?token=${encodeURIComponent(token)}`,
      headers: {
        Connection: 'Upgrade', Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
      },
    });
    req.once('upgrade', (_response, socket) => { socket.destroy(); resolve(101); });
    req.once('response', (response) => { response.resume(); response.once('end', () => resolve(response.statusCode)); });
    req.once('error', reject);
    req.end();
  });
}

function plainHttpStatus(port) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/' }, (response) => {
      response.resume();
      response.once('end', () => resolve(response.statusCode));
    });
    req.once('error', reject);
  });
}

function nextJson(ws, predicate, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { ws.removeEventListener('message', onMessage); reject(new Error('WebSocket message timed out')); }, timeoutMs);
    const onMessage = (event) => {
      let message;
      try { message = JSON.parse(event.data); } catch { return; }
      if (!predicate(message)) return;
      clearTimeout(timer);
      ws.removeEventListener('message', onMessage);
      resolve(message);
    };
    ws.addEventListener('message', onMessage);
  });
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

{
  const changes = [];
  const bridge = createExtBridge({ port: 0, tokenPath: path.join(tmp, 'bridge-token.json'), onChange: (change) => changes.push(change.connected) });
  const { port } = await bridge.ready;
  assert.ok(port > 0, 'ephemeral port is assigned');
  assert.equal(await plainHttpStatus(port), 426, 'plain HTTP asks for a WebSocket upgrade');
  assert.equal(await upgradeStatus(port, 'wrong-token'), 401, 'wrong token is refused during the WebSocket upgrade');

  assert.ok(fs.existsSync(path.join(tmp, 'bridge-token.json')));
  assert.equal(bridge.status, 'LISTENING', 'a listening hub with no extension yet is LISTENING');

  const ws = new WebSocket(`ws://127.0.0.1:${port}/?token=${encodeURIComponent(bridge.getToken())}`);
  const welcomePromise = nextJson(ws, (m) => m.type === 'welcome');
  await once(ws, 'open');
  const welcome = await welcomePromise;
  assert.equal(welcome.hubId, bridge.hubId);
  assert.equal(welcome.pid, process.pid);
  assert.equal(welcome.version, '0.2.12');
  assert.equal(welcome.tokenValidated, true);
  const helloAckPromise = nextJson(ws, (m) => m.type === 'hello_ack');
  ws.send(JSON.stringify({ type: 'hello', browser: 'Brave', profileId: 'default' }));
  const helloAck = await helloAckPromise;
  assert.equal(helloAck.hubId, bridge.hubId, 'hello_ack carries the same hub id as welcome');
  assert.equal(helloAck.pid, process.pid);
  assert.equal(helloAck.version, '0.2.12');
  assert.equal(helloAck.tokenValidated, true);
  assert.equal(bridge.connected, true);
  assert.equal(bridge.status, 'CONNECTED');
  const currentStatus = bridge.getStatus();
  assert.equal(currentStatus.status, 'CONNECTED');
  assert.equal(currentStatus.hubId, bridge.hubId);
  assert.equal(currentStatus.pid, process.pid);
  assert.equal(currentStatus.port, port);
  assert.equal(currentStatus.listening, true);
  assert.equal(currentStatus.connected, true);
  assert.equal(currentStatus.clients, 1);
  assert.equal(currentStatus.bindError, null);

  ws.send(JSON.stringify({ type: 'ping', ts: 123456 }));
  const pong = await nextJson(ws, (m) => m.type === 'pong');
  assert.equal(pong.ts, 123456, 'pong echoes the extension timestamp back');
  assert.equal(pong.hubId, bridge.hubId);
  assert.equal(pong.pid, process.pid);
  ws.send(JSON.stringify({ type: 'ping' }));
  const pongNoTs = await nextJson(ws, (m) => m.type === 'pong' && m.ts !== 123456);
  assert.equal(Number.isFinite(pongNoTs.ts), true, 'a ping without ts still gets a server clock');

  const metadata = JSON.parse(fs.readFileSync(path.join(tmp, 'bridge-hub.json'), 'utf8'));
  assert.deepEqual(metadata, { hubId: bridge.hubId, pid: process.pid, port, version: '0.2.12', startedAt: welcome.startedAt });
  assert.equal(Object.hasOwn(metadata, 'token'), false, 'hub metadata never contains the token');

  const tabsPromise = bridge.listTabs({ frontTitle: 'Cards' });
  const tabsRequest = await nextJson(ws, (m) => m.method === 'listTabs');
  assert.equal(tabsRequest.params.frontTitle, 'Cards');
  ws.send(JSON.stringify({ id: tabsRequest.id, ok: true, result: [{ id: 7, title: 'Cards', url: 'https://example.test/', active: true }] }));
  assert.deepEqual(await tabsPromise, [{ id: 7, title: 'Cards', url: 'https://example.test/', active: true }]);

  const pagePromise = bridge.readPage({ target: 'Cards', maxChars: 1200 });
  const pageRequest = await nextJson(ws, (m) => m.method === 'readPage');
  ws.send(JSON.stringify({ id: pageRequest.id, ok: true, result: { title: 'Cards', url: 'https://example.test/', text: 'hello' } }));
  assert.equal((await pagePromise).text, 'hello');

  ws.close();
  await once(ws, 'close');
  assert.equal(bridge.connected, false);
  await bridge.close();
  assert.equal(bridge.listening, false, 'close stops reporting the hub as live immediately');
  assert.equal(bridge.port, null, 'close clears the active port');
  assert.equal(bridge.bindError, null, 'a healthy hub closes without a bogus ECLOSED error');
  assert.equal(bridge.status, 'STOPPED', 'a closed hub reports STOPPED');
  assert.equal(bridge.getStatus().status, 'STOPPED');
  assert.ok(changes.includes(true) && changes.includes(false), 'connection changes are announced');
  assert.equal(fs.existsSync(path.join(tmp, 'bridge-hub.json')), false, 'owned hub metadata is removed');
}
console.log('extension WebSocket hub tests: passed');

{
  const dir = path.join(tmp, 'bind-conflict');
  const first = createExtBridge({ port: 0, tokenPath: path.join(dir, 'bridge-token.json') });
  const { port } = await first.ready;
  const errors = [];
  const second = createExtBridge({
    port, tokenPath: path.join(dir, 'bridge-token.json'), retryAttempts: 0,
    onError: (error) => errors.push(error),
  });
  await assert.rejects(second.ready, /EADDRINUSE|address already in use|already occupied/i);
  assert.equal(second.listening, false);
  assert.equal(second.port, null);
  assert.equal(second.status, 'PORT_OCCUPIED', 'an occupied port is reported explicitly, not swallowed');
  assert.equal(second.getStatus().status, 'PORT_OCCUPIED');
  assert.equal(second.bindError?.code, 'EADDRINUSE');
  assert.match(second.bindError?.message ?? '', new RegExp(`Port ${port} is already occupied by another process`), 'the error names the occupied port');
  assert.equal(errors[0]?.code, 'EADDRINUSE');
  assert.equal(first.listening, true);
  const browser = createBrowserBridge({ port: 1, extBridge: second, fetchImpl: async () => { throw new Error('offline'); } });
  assert.equal(browser.bindError?.code, 'EADDRINUSE');
  assert.equal(browser.hubId, second.hubId);
  assert.equal(browser.mode, 'offline');
  browser.close();
  await second.close();
  await first.close();
}
console.log('explicit EADDRINUSE tests: passed');

{
  const seed = createExtBridge({ port: 0, tokenPath: path.join(tmp, 'retry-seed', 'bridge-token.json') });
  const { port } = await seed.ready;
  await seed.close();
  const first = createExtBridge({ port, tokenPath: path.join(tmp, 'retry-a', 'bridge-token.json') });
  await first.ready;
  const second = createExtBridge({
    port, tokenPath: path.join(tmp, 'retry-b', 'bridge-token.json'), retryAttempts: 4, retryDelayMs: 40,
  });
  setTimeout(() => { first.close().catch(() => {}); }, 60);
  const result = await second.ready;
  assert.equal(result.port, port);
  assert.equal(second.listening, true);
  await second.close();
}
console.log('bounded bind retry tests: passed');

{
  const a = createExtBridge({ port: 0, tokenPath: path.join(tmp, 'split-a', 'bridge-token.json') });
  const b = createExtBridge({ port: 0, tokenPath: path.join(tmp, 'split-b', 'bridge-token.json') });
  const [{ port: portA }, { port: portB }] = await Promise.all([a.ready, b.ready]);
  assert.notEqual(a.hubId, b.hubId, 'each sidecar has a distinct hub identity');
  const ws = new WebSocket(`ws://127.0.0.1:${portA}/?token=${encodeURIComponent(a.getToken())}`);
  const welcomePromise = nextJson(ws, (m) => m.type === 'welcome');
  await once(ws, 'open');
  const welcome = await welcomePromise;
  assert.equal(welcome.hubId, a.hubId);
  assert.equal(b.connected, false);
  const browser = createBrowserBridge({ port: portB, extBridge: a, fetchImpl: async () => { throw new Error('offline'); } });
  assert.equal(browser.mode, 'extension');
  ws.close();
  await once(ws, 'close');
  await delay(20);
  assert.equal(browser.mode, 'offline', 'disconnect is visible without the 500 ms cache');
  browser.close();
  await a.close();
  await b.close();
}
console.log('split-brain and mode truthfulness tests: passed');

{
  let fetchCalls = 0, extCalls = 0, lastAct = null;
  const ext = {
    connected: true,
    available: async () => true,
    interactive: async () => {
      extCalls++;
      return { id: '7', title: 'Cards', url: 'https://example.test/', dpr: 2, offset: [20, 30], viewport: [800, 600], elements: [{ id: 'j1', role: 'button', name: 'Save', bounds: [5, 10, 80, 30], selector: '[data-jarvis-id="j1"]' }] };
    },
    act: async (params) => { extCalls++; lastAct = params; return { ok: true, params }; },
    readPage: async () => { extCalls++; return { title: 'Cards', url: 'https://example.test/', text: 'extension first' }; },
    listTabs: async () => [], switchTab: async () => ({ ok: true }), closeTab: async () => ({ ok: true }), openUrl: async () => ({ ok: true }),
  };
  const fetchImpl = async () => { fetchCalls++; return { ok: true, json: async () => [] }; };
  const bridge = createBrowserBridge({ port: 9222, fetchImpl, extBridge: ext });
  const page = await bridge.interactive();
  assert.equal(page.elements[0].id, 1);
  assert.equal(page.elements[0].label, 'Save');
  assert.deepEqual(page.elements[0].screen, [25, 40, 80, 30]);
  await bridge.click(1);
  assert.equal(lastAct.selector, '[data-jarvis-id="j1"]', 'numeric marks map back to the extension selector');
  assert.equal((await bridge.readPage()).text, 'extension first');
  assert.equal(fetchCalls, 0, 'CDP is never probed while the extension is connected');
  assert.ok(extCalls >= 3);
  assert.equal(bridge.mode, 'extension');
  bridge.close();
}
console.log('extension-first browser bridge tests: passed');

{
  const opened = [];
  const browserBridge = {
    connected: true,
    mode: 'extension',
    available: async () => true,
    openUrl: async (params) => { opened.push(params); return { ok: true }; },
  };
  const noop = async () => {};
  const { tools } = createTools({
    allowActions: () => true, ui: () => {}, ask: async () => 'yes', openUrl: noop, onCommitments: noop,
    showList: noop, fmtWhen: String, commitmentsText: () => '', userName: 'Tester', workdir: tmp, browserBridge,
  });
  const out = await tools.find((tool) => tool.name === 'open').execute({ target: 'brave://settings' });
  assert.equal(opened.length, 1, 'safe internal URL uses browserBridge.openUrl');
  assert.deepEqual(opened[0], { url: 'brave://settings', active: true, browserHint: '' });
  assert.match(out, /Opened brave:\/\/settings in browser \(extension\)/);
}
console.log('open tool browser routing tests: passed');

{
  const source = fs.readFileSync(new URL('../../../../extensions/jarvis-bridge/background.js', import.meta.url), 'utf8');
  assert.match(source, /chrome\.windows\.getAll\(\{\}\)/, 'active tabs survive another app taking focus');
  assert.match(source, /scrollToLoad, maxScrolls/, 'readPage implements scroll-to-load');
  assert.match(source, /setElementText/, 'React controlled inputs and contenteditable use native setters');
  assert.match(source, /scrollHeight: Math\.round\(document\.documentElement\?\.scrollHeight/, 'scroll actions return page metadata');
  assert.match(source, /const info = await chrome\.tabs\.get\(t\.id\)/, 'closeTab reports metadata before removal');
  assert.match(source, /type === 'welcome'/, 'the extension waits for a validated hub welcome');
  assert.match(source, /type === 'hello_ack'/, 'the extension accepts the deterministic hello_ack handshake');
  assert.match(source, /const PING_INTERVAL_MS = 10_000/, 'the extension pings every 10 s');
  assert.match(source, /const PONG_TIMEOUT_MS = 5_000/, 'the extension enforces a 5 s pong timeout');
  assert.match(source, /let activeHubId = null/, 'the extension tracks hub identity');
  assert.match(source, /startHeartbeat\(ws\)/, 'a validated handshake starts the heartbeat');
  assert.match(source, /String\(m\.hubId\) !== activeHubId/, 'a pong from another hub forces a reconnect');
  assert.match(source, /close\(4001, 'pong_timeout'\)/, 'a dead socket closes with the timeout code');
  const sidekickSource = fs.readFileSync(new URL('../sidekick.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(sidekickSource, /\bbridgeToken\s*:/, 'the bridge token is never serialized into panel state');
  assert.match(sidekickSource, /bridgeHubId: extBridge\.hubId/);
  assert.match(sidekickSource, /bridgeError: extBridge\.bindError\?\.code \?\? null/);
  assert.match(sidekickSource, /process\.stdout\.on\('error',[\s\S]{0,120}error\?\.code === 'EPIPE'/);
  assert.match(sidekickSource, /\{ id: 'restart', label: 'Restart Jarvis' \}/);
  const panelSource = fs.readFileSync(new URL('../../../panel/panel.js', import.meta.url), 'utf8');
  assert.match(panelSource, /Browser bridge: PORT_OCCUPIED/, 'the panel names an occupied bridge port explicitly');
  assert.match(panelSource, /Browser bridge: Connected · hub/, 'the panel shows the connected hub id');
  assert.match(panelSource, /Browser bridge: Listening · hub/, 'the panel shows a listening hub waiting for the extension');
  assert.match(panelSource, /link\('Copy Bridge Token'/);
}
console.log('extension runtime fix source tests: passed');

{
  let fetchUrls = [], extCalls = 0;
  const ext = { connected: false, available: async () => false, readPage: async () => { extCalls++; throw new Error('must not use extension'); } };
  const bridge = createBrowserBridge({
    port: () => 9333,
    extBridge: ext,
    fetchImpl: async (url) => { fetchUrls.push(String(url)); return { ok: true, json: async () => [] }; },
  });
  assert.equal(await bridge.available(), true);
  assert.equal(bridge.mode, 'cdp');
  assert.equal(extCalls, 0, 'CDP fallback does not call the unavailable extension');
  assert.equal(fetchUrls.at(-1), 'http://127.0.0.1:9333/json/version', 'function-valued port is resolved');
  bridge.close();

  const offline = createBrowserBridge({ port: 9333, extBridge: ext, fetchImpl: async () => { throw new Error('offline'); } });
  assert.equal(await offline.available(), false);
  assert.equal(await offline.readPage(), null);
  assert.equal(offline.mode, 'offline');
  offline.close();
}
console.log('CDP fallback and offline tests: passed');

{
  for (const url of ['brave://settings', 'chrome://extensions', 'edge://downloads']) {
    assert.equal(checkOpen(url, os.homedir(), { skipAllow: true }).level, SAFE, `${url} is safe to open`);
    assert.equal(checkLink(url).level, SAFE, `${url} is safe from a reply`);
    assert.equal((await checkBrowserAction({ action: 'switch_tab', url, skipAllow: true })).level, SAFE, `${url} can be selected`);
  }
  for (const url of ['brave://settings/passwords', 'chrome://flags', 'edge://settings/autofill', 'chrome://signin', 'chrome://settings/%70asswords', 'chrome://settings/%2570asswords']) {
    assert.equal(checkOpen(url, os.homedir(), { skipAllow: true }).level, BLOCK, `${url} stays blocked with Skip Allow`);
    assert.equal(checkLink(url).level, BLOCK, `${url} cannot open from a reply`);
    assert.equal((await checkBrowserAction({ action: 'switch_tab', url, skipAllow: true })).level, BLOCK, `${url} cannot be selected`);
  }
}
console.log('safe internal browser page tests: passed');

{
  const bridge = createExtBridge({ port: 0, tokenPath: path.join(tmp, 'operator-token.json') });
  const { port } = await bridge.ready;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/?token=${encodeURIComponent(bridge.getToken())}`);
  await once(ws, 'open');
  ws.send(JSON.stringify({ type: 'hello', browser: 'Chrome', profileId: 'test' }));
  ws.addEventListener('message', (event) => {
    let message;
    try { message = JSON.parse(event.data); } catch { return; }
    if (message.id == null || !message.method) return;
    const result = message.method === 'readPage'
      ? { id: '7', title: 'Cards', url: 'https://example.test/', text: 'Reached through Jarvis Bridge.', links: [], truncated: false }
      : { ok: true };
    ws.send(JSON.stringify({ id: message.id, ok: true, result }));
  });

  const fakeLog = path.join(tmp, 'operator-bridge.log');
  process.env.JARVIS_FAKE_AGENT = fileURLToPath(new URL('./fakeagent.mjs', import.meta.url));
  process.env.JARVIS_FAKE_BRIDGE = '1';
  process.env.FAKE_LOG = fakeLog;
  const events = [];
  let finished;
  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('operator bridge test timed out')), 15_000);
    finished = (event) => { clearTimeout(timer); resolve(event); };
  });
  const manager = createAgents({
    fork, root: path.join(tmp, 'Jarvis'), userName: 'Tester', home: tmp,
    runner: fileURLToPath(new URL('../agentrun.mjs', import.meta.url)), safety: { checkRead, checkWrite, checkOpen },
    config: {
      model: async () => ({ provider: 'anthropic', model: 'fake', route: 'api' }), creds: async () => ({}),
      allowActions: () => true, image: () => null, open: async () => {}, reveal: async () => {}, extBridge: bridge,
    },
    ui: (message) => {
      const event = message.e;
      events.push(event);
      if (event.type === 'done' || event.type === 'fail' || event.type === 'gone') finished?.(event);
    },
  });
  await manager.start({ type: 'operator', title: 'Bridge integration', brief: 'Read the Cards tab.' });
  const result = await done;
  assert.equal(result.type, 'done', result.agent?.reason ?? '');
  const rows = fs.readFileSync(fakeLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const read = rows.find((row) => row.name === 'read_browser_page');
  assert.equal(read?.isError, false);
  assert.match(String(read?.result ?? ''), /Reached through Jarvis Bridge/);
  manager.stopAll('test complete', { shutdown: true });
  ws.close();
  await once(ws, 'close');
  await bridge.close();
  delete process.env.JARVIS_FAKE_AGENT;
  delete process.env.JARVIS_FAKE_BRIDGE;
  delete process.env.FAKE_LOG;
}
console.log('background operator extension IPC test: passed');

{
  const callMethods = [];
  let availableCalls = 0;
  const offlineExtBridge = {
    available: async () => { availableCalls++; return false; },
    call: async (method) => { callMethods.push(method); throw Object.assign(new Error('offline'), { code: 'offline' }); },
  };
  const fakeLog = path.join(tmp, 'operator-offline-bridge.log');
  process.env.JARVIS_FAKE_AGENT = fileURLToPath(new URL('./fakeagent.mjs', import.meta.url));
  process.env.JARVIS_FAKE_BRIDGE_OFFLINE = '1';
  process.env.FAKE_LOG = fakeLog;
  let finished;
  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('offline bridge test timed out')), 15_000);
    finished = (event) => { clearTimeout(timer); resolve(event); };
  });
  const manager = createAgents({
    fork, root: path.join(tmp, 'OfflineJarvis'), userName: 'Tester', home: tmp,
    runner: fileURLToPath(new URL('../agentrun.mjs', import.meta.url)), safety: { checkRead, checkWrite, checkOpen },
    config: {
      model: async () => ({ provider: 'anthropic', model: 'fake', route: 'api' }), creds: async () => ({}),
      allowActions: () => true, image: () => null, open: async () => {}, reveal: async () => {}, extBridge: offlineExtBridge, cdpPort: () => 1,
    },
    ui: (message) => {
      const event = message.e;
      if (event.type === 'done' || event.type === 'fail' || event.type === 'gone') finished?.(event);
    },
  });
  await manager.start({ type: 'operator', title: 'Offline bridge integration', brief: 'Read the Cards tab twice.' });
  const result = await done;
  assert.equal(result.type, 'done', result.agent?.reason ?? '');
  assert.ok(availableCalls >= 2, 'each read checks extension availability again');
  assert.deepEqual(callMethods, [], 'available:false never leaves extAvailable stuck true');
  manager.stopAll('test complete', { shutdown: true });
  delete process.env.JARVIS_FAKE_AGENT;
  delete process.env.JARVIS_FAKE_BRIDGE_OFFLINE;
  delete process.env.FAKE_LOG;
}
console.log('background operator offline bridge test: passed');

{
  const callMethods = [];
  let availableCalls = 0;
  const timeoutExtBridge = {
    available: () => { availableCalls++; return new Promise(() => {}); },
    call: async (method) => { callMethods.push(method); throw Object.assign(new Error('offline'), { code: 'offline' }); },
  };
  process.env.JARVIS_FAKE_AGENT = fileURLToPath(new URL('./fakeagent.mjs', import.meta.url));
  process.env.JARVIS_FAKE_BRIDGE_TIMEOUT = '1';
  process.env.JARVIS_EXT_BRIDGE_TIMEOUT_MS = '80';
  process.env.FAKE_LOG = path.join(tmp, 'operator-timeout-bridge.log');
  let finished;
  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout bridge test timed out')), 15_000);
    finished = (event) => { clearTimeout(timer); resolve(event); };
  });
  const manager = createAgents({
    fork, root: path.join(tmp, 'TimeoutJarvis'), userName: 'Tester', home: tmp,
    runner: fileURLToPath(new URL('../agentrun.mjs', import.meta.url)), safety: { checkRead, checkWrite, checkOpen },
    config: {
      model: async () => ({ provider: 'anthropic', model: 'fake', route: 'api' }), creds: async () => ({}),
      allowActions: () => true, image: () => null, open: async () => {}, reveal: async () => {}, extBridge: timeoutExtBridge, cdpPort: () => 1,
    },
    ui: (message) => {
      const event = message.e;
      if (event.type === 'done' || event.type === 'fail' || event.type === 'gone') finished?.(event);
    },
  });
  await manager.start({ type: 'operator', title: 'Timeout bridge integration', brief: 'Read the Cards tab twice.' });
  const result = await done;
  assert.equal(result.type, 'done', result.agent?.reason ?? '');
  assert.ok(availableCalls >= 2, 'each read waits for availability again after timeout');
  assert.deepEqual(callMethods, [], 'a timed-out availability check does not leave extAvailable true');
  manager.stopAll('test complete', { shutdown: true });
  delete process.env.JARVIS_FAKE_AGENT;
  delete process.env.JARVIS_FAKE_BRIDGE_TIMEOUT;
  delete process.env.JARVIS_EXT_BRIDGE_TIMEOUT_MS;
  delete process.env.FAKE_LOG;
}
console.log('background operator timeout bridge test: passed');

fs.rmSync(tmp, { recursive: true, force: true });
