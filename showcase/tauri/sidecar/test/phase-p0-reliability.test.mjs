import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { parseHTML } from 'linkedom';
import { z } from 'zod';
import { createLive } from '../live.mjs';
import { createLiveBrain } from '../livebrain.mjs';
import { decideRoute, dispatchRoute } from '../route.mjs';

const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));

function fakeTransport() {
  const calls = [];
  const connect = async (params) => {
    const sent = [];
    const sock = {
      params,
      sent,
      closed: false,
      sendClientContent: (c) => sent.push({ content: c }),
      sendRealtimeInput: (r) => sent.push({ realtime: r }),
      sendToolResponse: (r) => sent.push({ toolResponse: r }),
      close: () => { sock.closed = true; },
      server: (m) => params.callbacks?.onmessage?.(m),
      drop: (code = 1006, reason = '') => params.callbacks?.onclose?.({ code, reason }),
    };
    calls.push(sock);
    return sock;
  };
  return { calls, connect };
}

// 1. WO-01: reconnectOnEffort: false keeps the same WebSocket alive across effort changes
{
  const t = fakeTransport();
  const events = [];
  const live = createLive({
    connect: t.connect,
    emit: (e) => events.push(e),
    key: 'k',
    model: 'gemini-4-live',
    effort: 'medium',
    reconnectDelayMs: 0,
    retryNoHandle: true,
    reconnectOnEffort: false,
  });
  await live.start();
  assert.equal(t.calls.length, 1);
  assert.deepEqual(t.calls[0].params.config.thinkingConfig, { thinkingLevel: 'MEDIUM' });
  t.calls[0].server({ sessionResumptionUpdate: { resumable: true, newHandle: 'keep-me' } });

  live.setEffort('high');
  live.setEffort('low');
  await tick();

  assert.equal(t.calls.length, 1, 'setEffort must not tear down the live WebSocket when reconnectOnEffort is false');
  assert.equal(events.some((e) => e.type === 'reconnected'), false);
  const ctxNotes = t.calls[0].sent.filter((m) => m.content).map((m) => m.content.turns[0].parts[0].text);
  assert.ok(ctxNotes.some((n) => /thinking effort: high/.test(n)));
  assert.ok(ctxNotes.some((n) => /thinking effort: low/.test(n)));
  live.stop();
}

// 2. WO-03: decideRoute keeps simple lookups on live_direct and only delegates deep/multi-step research; dispatchRoute announces via announceLive
{
  const forceSubagentDecision = {
    async decide() {
      return {
        usedFallback: false,
        answers: {
          route: { type: 'choice', value: 'subagent_researcher', confidence: 0.92 },
          effort: { type: 'choice', value: 'high', confidence: 0.9 },
        },
      };
    },
  };

  const simpleEn = await decideRoute({ text: 'When was GPT-2 released? search and tell me', inCall: true, decision: forceSubagentDecision });
  assert.equal(simpleEn.route, 'live_direct', 'simple single lookup stays direct instead of spawning a slow subagent');
  assert.equal(simpleEn.multiStep, false);

  const simpleBn = await decideRoute({ text: 'আচ্ছা জার্ভিস, জিবিটি টু কবে রিলিজ হয়েছিল এটা একটু সার্চ করে বলতো?', inCall: true, decision: forceSubagentDecision });
  assert.equal(simpleBn.route, 'live_direct', 'Bengali single lookup stays direct');

  const deep = await decideRoute({ text: 'Do deep research comparing TinyFish and Firecrawl for dynamic scraping', inCall: true, decision: forceSubagentDecision });
  assert.equal(deep.route, 'subagent_researcher', 'deep multi-source comparison still delegates to subagent_researcher');

  const notes = [];
  const announcements = [];
  const d = await dispatchRoute({
    routeInfo: { route: 'subagent_researcher', effort: 'high', usedDecision: true },
    text: 'Research comparison',
    inCall: true,
    allowActions: true,
    subagentsEnabled: true,
    startAgent: async () => ({ id: 'ag1' }),
    notifyLive: (n) => notes.push(n),
    announceLive: (n) => announcements.push(n),
  });
  assert.equal(d.action, 'subagent');
  assert.equal(notes.length, 0);
  assert.equal(announcements.length, 1);
  assert.match(announcements[0], /Started background researcher agent ag1/);
}

// 3. WO-05: livebrain watchdog fires once after toolEnd silence and stays quiet when audio arrives
{
  const t1 = fakeTransport();
  const events1 = [];
  const searchTool = {
    name: 'web_search',
    description: 'Search web',
    parameters: z.object({ query: z.string() }),
    execute: async () => 'Result: 2019',
  };
  const b1 = createLiveBrain({
    emit: (e) => events1.push(e),
    tools: [searchTool],
    system: () => 'sys',
    key: 'k',
    model: 'm',
    connect: t1.connect,
    watchdogMs: 50,
  });
  await b1.start();
  t1.calls[0].server({ toolCall: { functionCalls: [{ id: 'tc1', name: 'web_search', args: { query: 'GPT-2' } }] } });
  await tick(90);
  assert.equal(events1.filter((e) => e.type === 'stall').length, 1, 'watchdog fires once when Live stays silent after tool result');
  assert.ok(t1.calls[0].sent.some((m) => m.realtime?.text && /The user is waiting\. Answer concisely out loud/.test(m.realtime.text)));
  await tick(90);
  assert.equal(events1.filter((e) => e.type === 'stall').length, 1, 'watchdog never loops within the same turn');
  b1.stop();

  const t2 = fakeTransport();
  const events2 = [];
  const b2 = createLiveBrain({
    emit: (e) => events2.push(e),
    tools: [searchTool],
    system: () => 'sys',
    key: 'k',
    model: 'm',
    connect: t2.connect,
    watchdogMs: 60,
  });
  await b2.start();
  t2.calls[0].server({ serverContent: { inputTranscription: { text: 'hello', finished: true } } });
  await tick(15);
  t2.calls[0].server({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AAAA' } }] } } });
  await tick(80);
  assert.equal(events2.filter((e) => e.type === 'stall').length, 0, 'watchdog stays quiet once audio reply arrives');
  b2.stop();
}

// 4. WO-04: host.js pins Dot toast while Live tool or background agent runs
{
  const ROOT = new URL('../../../jarvis/', import.meta.url);
  const w = parseHTML('<!doctype html><html><head></head><body></body></html>');
  const agentMock = {
    visible: false, hasBubble: false, pos: { x: 1200, y: 700, r: 22 },
    setAuto() {}, setDock() {}, show() {}, hide() {}, clearBubble() {},
    listen() { return { set() {}, processing() {}, close() {} }; },
    say() { return { append() {}, end() {} }; }, think() { return { append() {}, end() {} }; }, typing: () => false, prompt: async () => null,
    hand: { begin() {}, at() {}, end() {} },
  };
  const ctx = {
    window: w.window, document: w.document, navigator: { platform: 'Win32' }, location: { search: '' },
    performance: globalThis.performance, innerWidth: 1280, innerHeight: 800,
    setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    addEventListener: w.window.addEventListener.bind(w.window),
    dispatchEvent: w.window.dispatchEvent.bind(w.window),
    Event: w.Event, CSS: w.CSS, HTMLElement: w.HTMLElement, Node: w.Node,
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    __TAURI__: { core: { invoke: async () => null } },
    Jarvis: { safe: { left: 0, top: 0, right: 0, bottom: 48 }, wake() {}, tiles: [{ creature: { agent: agentMock } }], ptr: () => false, hitTest: () => false, hitBox: () => null },
  };
  ctx.window.Jarvis = ctx.Jarvis;
  ctx.window.__TAURI__ = ctx.__TAURI__;
  vm.runInNewContext(fs.readFileSync(new URL('dock.js', ROOT), 'utf8'), ctx);
  vm.runInNewContext(fs.readFileSync(new URL('host.js', ROOT), 'utf8'), ctx);

  ctx.window.__jarvisHost({ kind: 'dock', on: true, mode: 'live', callState: 'active_call', liveOpen: true, vision: true });
  ctx.window.__jarvisHost({ kind: 'live', state: 'listening', callState: 'active_call' });
  ctx.window.__jarvisHost({ kind: 'agent', e: { type: 'start', agentish: false } });
  ctx.window.__jarvisHost({ kind: 'agent', e: { type: 'tool', id: 't1', anim: { tool: 'web', variant: 'search', label: 'searching', detail: 'GPT-2 release' } } });
  const toastEl = w.document.querySelector('.jdk-toast');
  const toastText = w.document.querySelector('.jdk-toast-text');
  assert.equal(toastText.textContent, 'Searching: GPT-2 release');
  assert.equal(toastEl.classList.contains('show'), true);

  // Spoken beat text or listening state change must not clear the pinned tool toast while t1 is still running
  ctx.window.__jarvisHost({ kind: 'live', state: 'listening', callState: 'active_call' });
  ctx.window.__jarvisHost({ kind: 'agent', e: { type: 'text', text: 'এক সেকেন্ড…' } });
  ctx.window.__jarvisHost({ kind: 'agent', e: { type: 'done' } });
  assert.equal(toastText.textContent, 'Searching: GPT-2 release');
  assert.equal(toastEl.classList.contains('show'), true);

  ctx.window.__jarvisHost({ kind: 'agent', e: { type: 'tool_end', id: 't1', isError: false } });
  assert.equal(toastEl.classList.contains('show'), false);

  // Background agent launch & progress keep Dot toast pinned until done
  ctx.window.__jarvisHost({ kind: 'agents', e: { type: 'launch', agent: { id: 'a1', title: 'GPT-2 lookup', state: 'working', step: 'Checking Brave' } } });
  assert.equal(toastText.textContent, 'Checking Brave');
  assert.equal(toastEl.classList.contains('show'), true);

  ctx.window.__jarvisHost({ kind: 'live', state: 'listening', callState: 'active_call' });
  assert.equal(toastText.textContent, 'Checking Brave');
  assert.equal(toastEl.classList.contains('show'), true);

  ctx.window.__jarvisHost({ kind: 'agents', e: { type: 'done', agent: { id: 'a1', title: 'GPT-2 lookup', state: 'done' } } });
  assert.equal(toastText.textContent, 'Done: GPT-2 lookup');
  assert.equal(toastEl.classList.contains('show'), true);
}

// 5. Mid-call context suppression keeps turnComplete:false from stalling Gemini Live while preserving forced reconnect restore
{
  const t = fakeTransport();
  const live = createLive({
    connect: t.connect,
    emit: () => {},
    key: 'k',
    model: 'gemini-4-live',
    effort: null,
    reconnectOnEffort: false,
    suppressMidCallContext: true,
  });
  await live.start();
  assert.equal('thinkingConfig' in t.calls[0].params.config, false, 'effort: null omits thinkingConfig for instant Live audio and full model compatibility');
  live.setEffort('high');
  live.pushContext('[Route live_direct]');
  assert.equal(t.calls[0].sent.filter((m) => m.content).length, 0, 'mid-call pushContext/setEffort must not send turnComplete:false');
  live.pushContext('[Silent reconnect context restoration]', { force: true });
  assert.equal(t.calls[0].sent.filter((m) => m.content).length, 1, 'forced reconnect restore still sends sendClientContent');
  live.stop();
}

// 6. Event-driven liveVision with intervalMs: 0 never polls on a timer, while still capturing on start/turn/window
{
  const { createLiveVision } = await import('../livevision.mjs');
  const frames = [];
  let n = 0;
  let clock = 1000;
  const lv = createLiveVision({
    captureFrame: async (reason) => ({ data: Buffer.from(`f-${++n}-${reason}`), mimeType: 'image/jpeg' }),
    pushImage: (_d, _m, opts) => frames.push(opts.reason),
    isReady: () => true,
    intervalMs: 0,
    minGapMs: 3000,
    windowGapMs: 3000,
    turnGapMs: 4000,
    now: () => clock,
  });
  lv.start();
  await tick(30);
  assert.deepEqual(frames, ['start']);
  await tick(40);
  assert.deepEqual(frames, ['start'], 'no periodic interval poll runs when intervalMs is 0');
  assert.equal(await lv.onTurnStart(), true);
  assert.equal(await lv.onTurnStart(), false, 'consecutive turn_start within turnGapMs is throttled');
  clock += 4500;
  assert.equal(await lv.onWindowChange({ app: 'Brave' }), true);
  assert.deepEqual(frames, ['start', 'turn_start', 'window_switch:Brave']);
  lv.stop();
}

// 7. Wiring assertions in sidekick.mjs and main.rs
{
  const read = (rel) => fs.readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
  const side = read('../sidekick.mjs');
  const mainRs = read('../../src-tauri/src/main.rs');
  assert.match(side, /effort:\s*null,\s*reconnectOnEffort:\s*false,\s*suppressMidCallContext:\s*true/);
  assert.match(side, /LIVE_CORE_TOOLS\s*=\s*new Set/);
  assert.match(side, /toolFilter:\s*\(t\)\s*=>\s*cortexModeOf\(config\)\s*===\s*'dual_brain'\s*\?\s*t\.name\s*===\s*'consult_cortex'\s*:\s*LIVE_CORE_TOOLS\.has\(t\.name\)/);
  assert.match(side, /hands\('capture',\s*file,\s*'screen',\s*'1024'\)/);
  assert.match(side, /intervalMs:\s*4500/);
  assert.match(side, /announceLive:\s*\(note\)\s*=>\s*liveCall\.news\(note\)/);
  assert.match(side, /syncFrontContext\(\)/);
  assert.match(side, /anim:\s*\(name,\s*args\)\s*=>\s*anim\(name,\s*args\)/);
  assert.match(side, /process\.stdout\.writable\s*&&\s*!process\.stdout\.destroyed/);
  assert.match(mainRs, /PANEL_OPENED/);
}

// 8. Regression checks: NON_BLOCKING WHEN_IDLE, Live AAD sensitivity, and livecall interruption/reconnect logs
{
  const t = fakeTransport();
  const fastTool = {
    name: 'get_time',
    description: 'Get time',
    parameters: z.object({}),
    execute: async () => '12:00',
  };
  const slowTool = {
    name: 'web_search',
    description: 'Search web',
    parameters: z.object({ query: z.string() }),
    execute: async () => 'Found result',
  };
  const brain = createLiveBrain({
    emit: () => {},
    tools: [fastTool, slowTool],
    system: () => 'sys',
    key: 'k',
    model: 'gemini-4-live',
    connect: t.connect,
  });
  await brain.start();
  const aad = t.calls[0].params.config.realtimeInputConfig?.automaticActivityDetection;
  assert.equal(aad?.disabled, false);
  assert.equal(aad?.startOfSpeechSensitivity, 'START_SENSITIVITY_HIGH');
  assert.equal(aad?.endOfSpeechSensitivity, 'END_SENSITIVITY_LOW');
  assert.equal(aad?.prefixPaddingMs, 250);
  assert.equal(aad?.silenceDurationMs, 1200);
  assert.equal(t.calls[0].params.config.realtimeInputConfig?.activityHandling, 'START_OF_ACTIVITY_INTERRUPTS');

  t.calls[0].server({ toolCall: { functionCalls: [{ id: 'c1', name: 'get_time', args: {} }, { id: 'c2', name: 'web_search', args: { query: 'test' } }] } });
  await tick(30);
  const allResponses = t.calls[0].sent.filter((m) => m.toolResponse).flatMap((m) => m.toolResponse.functionResponses);
  const fastResp = allResponses.find((r) => r.id === 'c1');
  const slowResp = allResponses.find((r) => r.id === 'c2');
  assert.equal('scheduling' in fastResp, false, 'blocking tool response must omit scheduling');
  assert.equal(slowResp?.scheduling, 'WHEN_IDLE', 'NON_BLOCKING tool response must send scheduling: WHEN_IDLE');
  brain.stop();
}
{
  const { createLiveCall } = await import('../livecall.mjs');
  const logs = [];
  const t = fakeTransport();
  const call = createLiveCall({
    makeBrain: async (emit) => createLiveBrain({ emit, connect: t.connect, key: 'k', tools: [], system: '' }),
    ui: () => {},
    send: () => {},
    ask: async () => null,
    toClassic: () => {},
    log: (kind, data) => logs.push([kind, data]),
  });
  await call.toggle();
  t.calls[0].server({ serverContent: { inputTranscription: { text: 'hello' } } });
  t.calls[0].server({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AAAA' } }] } } });
  t.calls[0].server({ serverContent: { interrupted: true } });
  t.calls[0].drop(1006, 'drop');
  await tick(30);
  const intLog = logs.find(([k]) => k === 'live_interrupted');
  assert.ok(intLog, 'live_interrupted is logged');
  assert.equal(intLog[1].audioChunks, 1);
  const sumLog = logs.find(([k]) => k === 'live_turn_summary');
  assert.equal(sumLog?.[1]?.interrupted, true);
  call.hangUp('test');
}

// 9. Post-tool watchdog must survive tool completion during speaking and arm on turnComplete (listening)
{
  const t = fakeTransport();
  const events = [];
  let finishTool;
  const slowSearch = {
    name: 'web_search',
    description: 'Search web',
    parameters: z.object({ query: z.string() }),
    execute: () => new Promise((res) => { finishTool = res; }),
  };
  const brain = createLiveBrain({
    emit: (e) => events.push(e),
    tools: [slowSearch],
    system: () => 'sys',
    key: 'k',
    model: 'gemini-4-live',
    connect: t.connect,
    watchdogMs: 50,
  });
  await brain.start();
  // Model emits toolCall, then speaks a beat ("এক সেকেন্ড...") while the slow tool is still running
  t.calls[0].server({ toolCall: { functionCalls: [{ id: 'tc-speak', name: 'web_search', args: { query: 'hello' } }] } });
  t.calls[0].server({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AAAA' } }] } } });
  await tick(10);
  // Tool completes BEFORE turnComplete (while still speaking)
  finishTool('Result ok');
  await tick(70);
  assert.equal(events.filter((e) => e.type === 'stall').length, 0, 'watchdog must wait while initial beat is still speaking');
  // Initial beat finishes (turnComplete -> listening), but model stays silent -> watchdog must arm and fire
  t.calls[0].server({ serverContent: { turnComplete: true } });
  await tick(80);
  assert.equal(events.filter((e) => e.type === 'stall').length, 1, 'watchdog fires after turnComplete when tool finished during speaking');
  brain.stop();
}

// 10. read_browser_page tab_action: 'close_tab' (CDP + UIA keyboard shortcut fallback)
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-closetab-'));
  const prevHands = process.env.JARVIS_HANDS;
  const callsLog = path.join(dir, 'hands-calls.jsonl');
  const fakeHands = path.join(dir, 'hands.mjs');
  fs.writeFileSync(fakeHands, `import fs from 'node:fs';
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify(args) + '\\n');
if (args[0] === 'windows') console.log(JSON.stringify({ ok: true, windows: [{ id: 42, app: 'Brave', title: 'YouTube - Brave' }] }));
else if (args[0] === 'focus') console.log(JSON.stringify({ ok: true, window: { id: 42, app: 'Brave', title: 'YouTube - Brave' } }));
else if (args[0] === 'act') console.log(JSON.stringify({ ok: true, done: ['key'] }));
else console.log(JSON.stringify({ ok: true }));
`);
  process.env.JARVIS_HANDS = fakeHands;
  try {
    const { createTools } = await import(`../tools.mjs?closetab=${Date.now()}`);
    const madeNoCdp = createTools({
      allowActions: () => true, ui: () => {}, ask: async () => true, openUrl: async () => {},
      onCommitments: async () => {}, showList: async () => {}, fmtWhen: String, commitmentsText: () => '',
      userName: 'Fahim', browserBridge: null,
    });
    const readTool = madeNoCdp.tools.find((t) => t.name === 'read_browser_page');
    const uiaOut = await readTool.execute({ target: 'browser', tab_action: 'close_tab', position: 'left', count: 3 });
    assert.match(uiaOut, /Closed 3 browser tab\(s\) \(left\) in Brave/);
    const logged = fs.readFileSync(callsLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(logged.map((c) => c[0]), ['windows', 'focus', 'act']);
    assert.equal(logged[1][1], 'window:42');
    const plan = JSON.parse(logged[2][1]);
    assert.equal(plan.window, 42);
    const mod = process.platform === 'darwin' ? 'cmd' : 'ctrl';
    const keySteps = plan.steps.filter((s) => s.do === 'key').map((s) => s.key);
    assert.deepEqual(keySteps, [`${mod}+1`, `${mod}+w`, `${mod}+1`, `${mod}+w`, `${mod}+1`, `${mod}+w`]);

    const closedIds = [];
    const mockBridge = {
      async listTabs() {
        return [
          { id: 't1', title: 'One', url: 'https://one.test' },
          { id: 't2', title: 'Two', url: 'https://two.test' },
          { id: 't3', title: 'Three', url: 'https://three.test' },
          { id: 't4', title: 'Four', url: 'https://four.test' },
        ];
      },
      async closeTab(id) { closedIds.push(id); return { ok: true, id, title: id, url: `https://${id}.test` }; },
    };
    const madeCdp = createTools({
      allowActions: () => true, ui: () => {}, ask: async () => true, openUrl: async () => {},
      onCommitments: async () => {}, showList: async () => {}, fmtWhen: String, commitmentsText: () => '',
      userName: 'Fahim', browserBridge: mockBridge,
    });
    const cdpOut = await madeCdp.tools.find((t) => t.name === 'read_browser_page').execute({ tab_action: 'close_tab', position: 'left', count: 3 });
    assert.match(cdpOut, /Closed 3 browser tab\(s\)/);
    assert.deepEqual(closedIds, ['t1', 't2', 't3']);
  } finally {
    if (prevHands === undefined) delete process.env.JARVIS_HANDS; else process.env.JARVIS_HANDS = prevHands;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

console.log('phase-p0 reliability tests: passed');
