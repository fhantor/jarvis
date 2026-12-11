// Tests for Live screen vision, passive frames & incremental checkpoints, Bengali routing,
// focus_app + read_browser_page tools, persistent dock host/Esc behavior, and Live-first panel UI.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { parseHTML } from 'linkedom';

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

// 1. livevision.mjs: change dedup, throttle, turn/window triggers, stop cleanup
{
  const { createLiveVision } = await import('../livevision.mjs');
  const pushed = [];
  let frameBytes = Buffer.from('frame-a');
  let ready = true;
  let clock = 10_000;

  const lv = createLiveVision({
    captureFrame: async () => ({ data: frameBytes, mimeType: 'image/jpeg' }),
    pushImage: (data, mimeType, opts) => pushed.push({ text: data.toString(), mimeType, opts }),
    isReady: () => ready,
    intervalMs: 60_000,
    minGapMs: 2500,
    now: () => clock,
  });

  assert.equal(lv.start(), true);
  await tick(15);
  assert.equal(pushed.length, 1, 'initial frame pushed on start');
  assert.equal(pushed[0].opts.passive, true);

  // Identical frame within or outside interval is deduplicated.
  clock += 3000;
  assert.equal(await lv.captureNow('interval'), false, 'identical frame skipped');
  assert.equal(pushed.length, 1);

  // Changed frame after reset pushes on interval; immediate follow-up within minGapMs is throttled for ticks,
  // while turn_start still fires immediately.
  frameBytes = Buffer.from('frame-b');
  assert.equal(await lv.captureNow('interval'), true, 'changed frame outside minGapMs pushed');
  assert.equal(pushed.length, 2);

  frameBytes = Buffer.from('frame-b2');
  clock += 500;
  assert.equal(await lv.captureNow('interval'), false, 'throttled within minGapMs');
  assert.equal(await lv.onTurnStart(), true, 'turn_start captures changed frame right away');
  assert.equal(pushed.length, 3);
  assert.equal(pushed[2].opts.reason, 'turn_start');

  // Window switch sends new frame when changed.
  frameBytes = Buffer.from('frame-c');
  assert.equal(await lv.onWindowChange({ app: 'brave' }), true);
  assert.equal(pushed[3].opts.reason, 'window_switch:brave');

  // Pausing (not ready) or stopping skips capture.
  ready = false;
  frameBytes = Buffer.from('frame-d');
  assert.equal(await lv.onTurnStart(), false);
  ready = true;
  lv.stop();
  assert.equal(lv.active, false);
  assert.equal(await lv.captureNow('interval', { force: true }), false);
  console.log('livevision tests: passed');
}

// 2. livecall.mjs: passive pushImage does not reset soft_sleep; incremental checkpoints fire cleanly
{
  const { createLiveCall, CALL_STATES } = await import('../livecall.mjs');
  let emit = null;
  const pushedImages = [];
  const checkpoints = [];
  const ends = [];
  const brain = {
    start() { emit({ type: 'state', state: 'listening' }); },
    stop() {},
    quiet: () => true,
    pushAudio() {},
    pushImage: (d, m) => pushedImages.push({ d: Buffer.from(d).toString(), m }),
    news() {},
  };

  const call = createLiveCall({
    makeBrain: async (e) => { emit = e; return brain; },
    ui() {},
    send() {},
    ask: async () => null,
    toClassic() {},
    softSleepMs: 65,
    checkpointTurns: 3,
    onCheckpoint: (messages, why) => checkpoints.push({ why, messages }),
    onEnd: (messages, why) => ends.push({ why, messages }),
  });

  await call.toggle();
  assert.equal(call.callState, CALL_STATES.ACTIVE);

  // Turn 1-3 -> should trigger interval checkpoint once on turn 3
  for (let i = 1; i <= 3; i++) {
    emit({ type: 'turn' });
    emit({ type: 'caption', who: 'user', text: `User turn number ${i} asking a detailed question here`, done: true });
    emit({ type: 'caption', who: 'jarvis', text: `Reply ${i}`, done: true });
    emit({ type: 'state', state: 'listening' });
  }
  await tick(15);
  assert.equal(checkpoints.length, 1, 'interval checkpoint fired after 3 turns');
  assert.equal(checkpoints[0].why, 'interval');
  assert.ok(checkpoints[0].messages.length >= 2);

  // Add new conversation content after checkpoint, then wait for soft_sleep while passive images arrive
  emit({ type: 'turn' });
  emit({ type: 'caption', who: 'user', text: 'Another long turn after the interval checkpoint happened', done: true });
  emit({ type: 'caption', who: 'jarvis', text: 'Got it.', done: true });
  emit({ type: 'state', state: 'listening' });

  const tPassive = setInterval(() => call.pushImage(Buffer.from('px'), 'image/jpeg', { passive: true }), 18);
  await tick(110);
  clearInterval(tPassive);

  assert.equal(call.callState, CALL_STATES.SOFT_SLEEP, 'passive images never keep soft_sleep from engaging');
  assert.ok(pushedImages.some((p) => p.d === 'px'), 'passive frame reached brain while active');
  assert.equal(checkpoints.length, 2, 'soft_sleep triggers incremental memory checkpoint');
  assert.equal(checkpoints[1].why, 'sleep');

  // Hang up with nothing meaningful said since sleep checkpoint -> no duplicate memory pass
  call.hangUp('tap');
  await tick(10);
  assert.equal(ends.length, 0, 'no duplicate onEnd pass when all turns already checkpointed');
  console.log('livecall passive & checkpoint tests: passed');
}

// 3. route.mjs: Bengali & Banglish patterns and multiStep distinction
{
  const { classifyRoute, decideRoute } = await import('../route.mjs');
  const rSingleBn = classifyRoute('ব্রেভ ব্রাউজার ফোকাস করো', { inCall: true, hasScreen: true });
  assert.equal(rSingleBn.route, 'gui_executor');
  assert.equal(rSingleBn.multiStep, false, 'single-step Bengali focus/browser request stays direct');

  const rMultiBn = classifyRoute('প্রথমে ব্রেভ খোলো তারপর কমেন্টগুলো পড়ে সারসংক্ষেপ দাও', { inCall: true, hasScreen: true });
  assert.equal(rMultiBn.route, 'gui_executor');
  assert.equal(rMultiBn.multiStep, true, 'chained Bengali request sets multiStep: true');

  const rBanglish = classifyRoute('chrome er tab switch koro please', { inCall: true });
  assert.equal(rBanglish.route, 'gui_executor');

  const rDecidedSingle = await decideRoute({
    text: 'ব্রেভ ব্রাউজারের এই পেজটা পড়ো',
    inCall: true,
    hasScreen: true,
    decision: { decide: async () => ({ usedFallback: false, answers: { route: { value: 'gui_executor', confidence: 0.9 }, effort: { value: 'medium', confidence: 0.9 } } }) },
  });
  assert.equal(rDecidedSingle.route, 'gui_executor');
  assert.equal(rDecidedSingle.multiStep, false);

  const rPostCue = classifyRoute('তুমি কি এই পোস্টটা দেখতে পাচ্ছো?', { inCall: true, hasScreen: true });
  assert.ok(['medium', 'high'].includes(rPostCue.effort), 'implied screen post cue avoids low effort');
  const rInfoCue = classifyRoute('এ ব্যাপারে তোমার কী মনে হয়?', { inCall: true });
  assert.equal(rInfoCue.route, 'live_direct');
  assert.equal(rInfoCue.effort, 'medium', 'info cue elevates live_direct to medium');
  assert.equal(classifyRoute('আপডেটটা সম্পর্কে একটু বিস্তারিত জানাও', { inCall: true }).effort, 'high');
  assert.equal(classifyRoute('কয়টা বাজে?', { inCall: true }).effort, 'low', 'quick time question stays crisp low');
  assert.equal(classifyRoute('what time is it?', { inCall: true }).effort, 'low');
  console.log('Bengali & hybrid route tests: passed');
}

// 4. tools.mjs + agents.mjs: focus_app & read_browser_page (CDP + UIA fallback)
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-tools4-'));
  const prevHands = process.env.JARVIS_HANDS;
  const callsLog = path.join(dir, 'hands-calls.jsonl');
  const fakeHands = path.join(dir, 'hands.mjs');
  fs.writeFileSync(fakeHands, `import fs from 'node:fs';
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify(args) + '\\n');
const win = { id: 42, app: 'Brave', title: 'X / Home', bounds: [0, 0, 1280, 800] };
if (args[0] === 'focus') console.log(JSON.stringify({ ok: true, hwnd: 42, app: 'Brave', title: 'X / Home', state: 'restore', restored: true, maximized: false }));
else if (args[0] === 'ui') console.log(JSON.stringify({ ok: true, window: win, controls: [{ id: 1, role: 'heading', label: 'Post 1' }], texts: ['Hello from UIA fallback'], elsewhere: [] }));
else if (args[0] === 'act') console.log(JSON.stringify({ ok: true, window: win, done: ['scroll'] }));
else if (args[0] === 'windows') console.log(JSON.stringify({ ok: true, windows: [win] }));
else console.log(JSON.stringify({ ok: true, window: win }));
`);
  process.env.JARVIS_HANDS = fakeHands;
  try {
    const { createTools } = await import('../tools.mjs');
    const { OPERATOR_TOOLS } = await import('../agents.mjs');
    assert.ok(OPERATOR_TOOLS.includes('focus_app') && OPERATOR_TOOLS.includes('read_browser_page'), 'OPERATOR_TOOLS includes new tools');

    const mockBridge = {
      async readPage({ target, scrollToLoad }) {
        return {
          id: 't1', title: 'X Feed', url: 'https://x.com/home',
          text: 'Main thread body',
          articles: ['Post 1: Gemini 4 is live', 'Comment 1: Great latency'],
          links: [{ text: 'Details', href: 'https://x.com/home/status/1' }],
          scrolledSteps: scrollToLoad ? 2 : 0,
        };
      },
      async listTabs() { return [{ id: 't1', title: 'X Feed', url: 'https://x.com/home' }]; },
      async switchTab() { return { ok: true, id: 't1', title: 'X Feed', url: 'https://x.com/home' }; },
      async scroll() { return { ok: true, scrollY: 800, scrollHeight: 2400 }; },
    };

    const made = createTools({
      allowActions: () => true, ui: () => {}, ask: async () => true, openUrl: async () => {},
      onCommitments: async () => {}, showList: async () => {}, fmtWhen: String, commitmentsText: () => '',
      userName: 'Fahim', browserBridge: mockBridge,
    });
    const byName = (n) => made.tools.find((t) => t.name === n);

    if (['darwin', 'win32'].includes(process.platform)) {
      const f = await byName('focus_app').execute({ target: 'Brave' });
      assert.match(f, /Focused Brave/);
      await assert.rejects(byName('focus_app').execute({ target: '../bad/path' }), /isn't an app or window name/);
    }

    const pageOut = await byName('read_browser_page').execute({ scroll_to_load: true });
    assert.match(pageOut, /Post 1: Gemini 4 is live/);
    assert.match(pageOut, /Comment 1: Great latency/);
    assert.match(pageOut, /scrolled 2x/);

    await assert.rejects(byName('read_browser_page').execute({ target: 'http://127.0.0.1:8080/secret' }), /your own computer/);
    await assert.rejects(byName('read_browser_page').execute({ target: 'javascript:alert(1)' }), /only fetch http/);

    if (['darwin', 'win32'].includes(process.platform)) {
      // Null CDP bridge triggers UIA/OCR fallback + scroll
      const madeNoCdp = createTools({
        allowActions: () => true, ui: () => {}, ask: async () => true, openUrl: async () => {},
        onCommitments: async () => {}, showList: async () => {}, fmtWhen: String, commitmentsText: () => '',
        userName: 'Fahim', browserBridge: null,
      });
      const fb = await madeNoCdp.tools.find((t) => t.name === 'read_browser_page').execute({ target: 'brave', scroll_to_load: false });
      assert.match(fb, /UIA fallback/);
      assert.match(fb, /UIA\/OCR fallback/);
    }
    console.log('focus_app & read_browser_page tests: passed');
  } finally {
    if (prevHands === undefined) delete process.env.JARVIS_HANDS; else process.env.JARVIS_HANDS = prevHands;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// 5. dock.js + host.js: persistent dock anchors agent, skips idle Esc capture, handles live/panel pill clicks
{
  const ROOT = new URL('../../../jarvis/', import.meta.url);
  const w = parseHTML('<!doctype html><html><head></head><body></body></html>');
  const sentToApp = [];
  const invokes = [];
  const agentCalls = [];
  let visible = false, hasBubble = false, dockOn = false;

  const agentMock = {
    get visible() { return visible; },
    get hasBubble() { return hasBubble; },
    get pos() { return { x: 1200, y: 700, r: 22 }; },
    setAuto(on) { agentCalls.push(['setAuto', on]); },
    setDock(on) { dockOn = !!on; agentCalls.push(['setDock', on]); },
    show() { visible = true; agentCalls.push(['show']); return true; },
    hide(o) { visible = false; hasBubble = false; agentCalls.push(['hide', o]); },
    clearBubble() { hasBubble = false; agentCalls.push(['clearBubble']); },
    listen(opts) { hasBubble = true; return { opts, set() {}, processing() {}, close() { hasBubble = false; } }; },
    say() { visible = true; hasBubble = true; },
    think() { visible = true; hasBubble = true; },
    typing: () => false,
    prompt: async () => null,
    hand: { begin() {}, at() {}, end() {} },
  };
  const ctx = {
    window: w.window,
    document: w.document,
    navigator: { platform: 'Win32' },
    location: { search: '' },
    performance: globalThis.performance,
    innerWidth: 1280, innerHeight: 800,
    setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    addEventListener: w.window.addEventListener.bind(w.window),
    dispatchEvent: w.window.dispatchEvent.bind(w.window),
    Event: w.Event,
    Node: w.Node,
    Jarvis: {
      safe: { left: 0, top: 0, right: 0, bottom: 48 },
      ptr: () => false,
      wake() {},
      tiles: [{ creature: { agent: agentMock } }],
    },
    __TAURI__: {
      core: {
        invoke: async (cmd, args) => {
          invokes.push([cmd, args]);
          if (cmd === 'sidecar_send') sentToApp.push(args.msg);
          return null;
        },
      },
    },
  };
  w.window.Jarvis = ctx.Jarvis;
  w.window.__TAURI__ = ctx.__TAURI__;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(new URL('dock.js', ROOT), 'utf8'), ctx);
  vm.runInContext(fs.readFileSync(new URL('host.js', ROOT), 'utf8'), ctx);

  const host = w.window.__jarvisHost;
  host({ kind: 'dock', on: true, mode: 'live', callState: 'standby', liveOpen: false, muted: false, vision: true });
  assert.equal(dockOn, true, 'dock message enables agent dock mode');
  assert.equal(visible, false, 'docked idle rests as sleek dot without large floating orb');
  assert.equal(ctx.Jarvis.dock.enabled, true);
  assert.equal(ctx.Jarvis.dock.expanded, false, 'dock menu starts collapsed');

  // Dot starts collapsed; clicking dot expands 3-option menu; clicking Call sends live_toggle & collapses
  const pill = w.document.querySelector('.jdk');
  assert.ok(pill && pill.classList.contains('on') && !pill.classList.contains('open'), 'dock dot is visible and collapsed');
  const dotBtn = w.document.querySelector('.jdk-dot-btn');
  assert.ok(dotBtn, 'dock circular dot button exists');
  dotBtn.dispatchEvent(new w.Event('click', { bubbles: true }));
  assert.equal(ctx.Jarvis.dock.expanded, true, 'clicking dot expands menu');
  assert.ok(pill.classList.contains('open'));

  const btns = [...w.document.querySelectorAll('.jdk-btn')];
  btns.find((b) => b.textContent.trim() === 'Call').dispatchEvent(new w.Event('click', { bubbles: true }));
  await tick(10);
  assert.ok(sentToApp.some((m) => m.type === 'menu' && m.id === 'live_toggle'), 'Call button dispatches live_toggle');
  assert.equal(ctx.Jarvis.dock.expanded, false, 'menu collapses after picking an option');

  // Tool / agent events render brief non-blocking activity micro-toast near the dot
  host({ kind: 'agent', e: { type: 'start' } });
  const toastEl = w.document.querySelector('.jdk-toast');
  const toastTextEl = w.document.querySelector('.jdk-toast-text');
  assert.ok(toastEl.classList.contains('show'), 'toast shows on turn start');
  assert.equal(toastTextEl.textContent, 'Thinking…');
  host({ kind: 'agent', e: { type: 'tool', id: 't1', anim: { tool: 'web', variant: 'search', label: 'searching', detail: 'the web' } } });
  assert.equal(toastTextEl.textContent, 'Searching the web');
  host({ kind: 'agent', e: { type: 'done' } });
  assert.ok(!toastEl.classList.contains('show'), 'toast clears on done');

  // Esc collapses expanded dot menu, and never hides docked mode
  dotBtn.dispatchEvent(new w.Event('click', { bubbles: true }));
  assert.equal(ctx.Jarvis.dock.expanded, true);
  host({ kind: 'esc' });
  assert.equal(ctx.Jarvis.dock.expanded, false, 'Esc collapses expanded dock menu');

  // With an open speech bubble on docked agent, Esc clears only the bubble without stealing idle Esc
  agentMock.say('hello');
  assert.equal(hasBubble, true);
  host({ kind: 'esc' });
  assert.equal(hasBubble, false, 'Esc dismisses active bubble on docked agent');
  console.log('dock & host tests: passed');
}

// 6. panel.js (linkedom): Live mode hides Flash Lite / Flash / Classic auto-listen and surfaces Live home controls
{
  const ROOT = new URL('../../../panel/', import.meta.url);
  const html = fs.readFileSync(new URL('index.html', ROOT), 'utf8').replace(/<script[\s\S]*?<\/script>/g, '');
  const w = parseHTML(html);
  const noop = new Proxy(function () {}, { get: (t, k) => (k === Symbol.toPrimitive ? () => 0 : k === 'then' ? undefined : noop), apply: () => noop, construct: () => noop });
  const page = {
    window: w.window, document: w.document, location: { search: '' }, navigator: { platform: 'Win32' },
    Element: w.Element, HTMLElement: w.HTMLElement, Node: w.Node, Event: w.Event, KeyboardEvent: w.Event,
    URLSearchParams, DOMParser: w.DOMParser, localStorage: { getItem: () => null, setItem() {} },
    addEventListener: w.window.addEventListener.bind(w.window), dispatchEvent: w.window.dispatchEvent.bind(w.window),
    getComputedStyle: () => ({ getPropertyValue: () => '' }), matchMedia: () => ({ matches: false, addEventListener() {} }),
    setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}, requestAnimationFrame: () => 0,
    cancelAnimationFrame() {}, fetch: async () => ({ ok: true, json: async () => ({ updates: [] }) }), ResizeObserver: class { observe() {} disconnect() {} },
  };
  vm.runInContext(fs.readFileSync(new URL('panel.js', ROOT), 'utf8'), vm.createContext(page));

  const sampleState = {
    name: 'Jarvis', os: 'win', look: 'jarvis', looks: [{ id: 'jarvis', label: 'JARVIS' }],
    status: { state: 'ready', text: 'Ready' }, askKeys: '',
    secondBrain: { saved: null, using: null, missing: false, found: [], home: 'C:\\Users\\Fahim' },
    voiceMode: 'live', liveModel: 'gemini-4-live', liveModels: [{ id: 'gemini-4-live', name: 'Gemini 4 Live' }],
    liveVoice: 'Charon', geminiVoice: 'Charon', geminiVoices: [{ id: 'Charon', style: 'Informative' }],
    geminiKey: true, geminiShared: true, tts: 'gemini',
    geminiModel: 'gemini-3.8-flash-tts', geminiModels: [{ id: 'gemini-3.8-flash-lite-tts', name: 'Flash Lite' }, { id: 'gemini-3.8-flash-tts', name: 'Flash' }],
    fishKey: false, fishModels: [{ id: 's1', name: 'S1' }], fishModel: 's1', replies: 'voice',
    presenceMode: 'dock', notch: 'off', notchReal: false, liveVision: true, liveOpen: false, liveMuted: false, callState: 'standby',
    decision: { on: true, model: 'gemini-decision-1', safety: 'balanced', click: 'balanced', clickValue: 0.75, ambient: 'balanced', pointAndSpeak: false, postClickVerify: false, cdpPort: 9222, browser: false },
    hybridMemory: { rerank: true, consolidation: true }, smartRouting: true, windowWatch: true,
    voice: { on: true, keys: 'Ctrl+Win', ready: true, mac: false, lang: 'bn-BD', autoListen: false, listenEvery: false, listenSecs: 8, mics: [], mic: '', micAuto: 'Default', wake: false, wakeWord: false, wakeName: 'Jarvis', download: null },
    providers: [], recent: [], facts: [], commitments: [], jobs: [], skills: [], connections: [], canNew: true, busy: false, actions: true, skipAllow: false,
    update: { available: null, checking: false, installing: false, result: null }, shortcuts: { keys: [], voiceSlots: [] },
    audioCaps: { aec: true, loopback: true, vad: true }, vad: { speech: false, prob: 0 },
  };

  (w.window.__panel ?? page.__panel)({ kind: 'state', state: sampleState });
  await tick(15);
  assert.match(w.document.body.textContent, /Start Live Call/, 'Home shows Start Live Call in Live mode');
  assert.match(w.document.body.textContent, /Live screen watch/, 'Home shows Live screen watch toggle');

  const clickNav = async (pageId) => {
    const btn = w.document.querySelector(`#nav-${pageId}`);
    assert.ok(btn, `nav button #nav-${pageId} exists`);
    btn.dispatchEvent(new w.Event('click', { bubbles: true }));
    await tick(15);
    return w.document.querySelector(`#pane-${pageId}`);
  };

  // Switch to Speaking tab -> verify Flash Lite / Flash / Spoken replies are hidden
  const spPane = await clickNav('speaking');
  const spText = spPane.textContent;
  assert.match(spText, /Gemini 4 Live/);
  assert.match(spText, /Live voice & key/);
  assert.ok(!/Flash Lite/.test(spText) && !/Spoken replies/.test(spText) && !/Voice provider/.test(spText), 'Classic TTS clutter hidden in Live mode');

  // Switch to Listening tab -> verify Classic Auto-listen / Talking+Hands-free sub-tabs hidden
  const liPane = await clickNav('listening');
  const liText = liPane.textContent;
  assert.match(liText, /Voice & screen/);
  assert.match(liText, /Live screen watch/);
  assert.ok(!/Auto-listen/.test(liText) && !liPane.querySelector('[role="tablist"]'), 'Classic Auto-listen tabs hidden in Live mode');

  // Switch to General tab -> verify Bottom-right dock option & collapsed Advanced tuning
  const genPane = await clickNav('general');
  assert.match(genPane.textContent, /Bottom-right dock/);
  const adv = genPane.querySelector('details.adv-group');
  assert.ok(adv && !adv.hasAttribute('open'), 'Decision thresholds folded in collapsed <details>');
  console.log('panel Live UI declutter tests: passed');
}

// 7. agent-home.js: finished summary shelf auto-dismisses after timeout (and pauses while hovered)
{
  const ROOT = new URL('../../../jarvis/', import.meta.url);
  const w = parseHTML('<!doctype html><html><head></head><body></body></html>');
  const sent = [];
  const ctx = {
    window: w.window,
    document: w.document,
    performance: globalThis.performance,
    innerWidth: 1280, innerHeight: 800,
    setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
    requestAnimationFrame: () => 0,
    addEventListener: w.window.addEventListener.bind(w.window),
    HTMLCanvasElement: w.HTMLCanvasElement,
    Math, Map, Set, Array,
    Jarvis: {
      safe: { top: 0, right: 0, bottom: 48, left: 0 },
      agentHomeShelfMs: 45,
      wake() {},
    },
  };
  w.window.Jarvis = ctx.Jarvis;
  // Minimal 2D canvas stub for minis inside shelves
  for (const el of []) void el;
  const origCreate = w.document.createElement.bind(w.document);
  w.document.createElement = (tag) => {
    const el = origCreate(tag);
    if (String(tag).toLowerCase() === 'canvas') {
      el.getContext = () => ({ scale() {}, clearRect() {}, save() {}, restore() {}, fillRect() {}, beginPath() {}, arc() {}, fill() {} });
    }
    return el;
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(new URL('minis.js', ROOT), 'utf8'), ctx);
  vm.runInContext(fs.readFileSync(new URL('agent-home.js', ROOT), 'utf8'), ctx);
  ctx.Jarvis.agentHome.send = (m) => sent.push(m);

  ctx.Jarvis.agentHome.event({
    type: 'done',
    agent: { id: 'a1', title: 'Research job', state: 'done', result: { outcome: 'Summary ready', files: [] } },
  });
  await tick(15);
  const shelf = w.document.querySelector('.ahs');
  assert.ok(shelf, 'done event creates summary shelf');

  // Hover pauses auto-dismiss past the 45ms timer
  shelf.dispatchEvent(new w.Event('pointerenter'));
  await tick(80);
  assert.ok(sent.every((m) => m.type !== 'agent_dismiss'), 'hover keeps summary card open');

  // Leaving re-arms and dismisses cleanly
  shelf.dispatchEvent(new w.Event('pointerleave'));
  await tick(120);
  assert.ok(sent.some((m) => m.type === 'agent_dismiss' && m.id === 'a1'), 'summary shelf auto-dismisses after idle timeout');
  console.log('agent-home shelf auto-dismiss tests: passed');
}
