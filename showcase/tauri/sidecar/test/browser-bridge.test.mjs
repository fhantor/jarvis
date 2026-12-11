// Layer A: CDP browser bridge, fully mocked (no browser, no network). Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { allowedPageUrl, allowedWsUrl, cdpBase, createBrowserBridge, DEFAULT_CDP_PORT } from '../browser-bridge.mjs';

const TARGETS = [
  { id: 'p1', type: 'page', title: 'Cards', url: 'https://example.org/cards', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/p1' },
  { id: 'w1', type: 'worker', url: 'x', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/worker/w1' },
];
const PAGE = {
  url: 'https://example.org/cards', title: 'Cards', dpr: 1.5, offset: [100, -40], viewport: [1200, 800],
  elements: [
    { id: 1, tag: 'button', role: 'button', label: 'Delete card', bounds: [200, 100, 120, 40], selector: '#delete', disabled: false },
    { id: 2, tag: 'input', role: 'textbox', label: 'Search', bounds: [20, 20, 300, 30], selector: 'input[name=q]', disabled: false },
  ],
};
const sockets = [];
class FakeWS {
  constructor(url) { this.url = url; this.sent = []; this.readyState = 1; this.fieldValue = ''; this.selected = false; sockets.push(this); }
  send(json) {
    const m = JSON.parse(json); this.sent.push(m);
    const reply = (result) => queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ id: m.id, result }) }));
    if (m.method === 'Runtime.evaluate') {
      const expr = String(m.params.expression);
      if (expr.includes('querySelectorAll')) reply({ result: { value: PAGE } });
      else if (expr.includes('return String(e.value')) reply({ result: { value: this.fieldValue } });
      else {
        // A select-all placement makes the next insertText replace the mock field; elsewhere text is appended.
        if (expr.includes('setSelectionRange(0') || (expr.includes('selectNodeContents') && !expr.includes('collapse'))) this.selected = true;
        reply({ result: { value: true } });
      }
    } else if (m.method === 'Input.insertText') {
      const text = String(m.params.text ?? '');
      // Editors strip leading blank lines from typed/appended text; the mock read-back mirrors that normalization.
      this.fieldValue = this.selected ? text : `${this.fieldValue}${text.replace(/^\n+/, '')}`;
      this.selected = false;
      reply({});
    } else if (m.method === 'DOM.getDocument') reply({ root: { nodeId: 1 } });
    else if (m.method === 'DOM.querySelector') reply({ nodeId: 7 });
    else if (m.method === 'DOM.getBoxModel') reply({ model: { content: [100, 200, 300, 200, 300, 260, 100, 260] } });
    else reply({});
  }
  addEventListener() {}
  close() { this.readyState = 3; }
}
const mockFetch = (list = TARGETS) => async (url) => {
  const u = String(url);
  if (u.endsWith('/json/version')) return Array.isArray(list) && list.length ? { ok: true, json: async () => ({ Browser: 'Chrome/test' }) } : { ok: false, json: async () => null };
  if (!u.endsWith('/json/list')) throw new Error('unexpected URL');
  return list ? { ok: true, json: async () => list } : { ok: false, json: async () => null };
};
const bridge = (fetchImpl = mockFetch()) => createBrowserBridge({ port: 9222, fetchImpl, WebSocketImpl: FakeWS });

assert.equal(DEFAULT_CDP_PORT, 9222);
assert.equal(cdpBase(9333), 'http://127.0.0.1:9333');
{
  const b = bridge();
  assert.equal(await b.available(), true, 'a page is listening');
  assert.deepEqual((await b.targets()).map((t) => t.id), ['p1'], 'workers are ignored');
  b.close();
}
{
  const b = bridge(mockFetch(null));
  assert.equal(await b.available(), false, 'no browser: unavailable, not an error');
  assert.equal(await b.interactive(), null);
  assert.equal(await b.click(1), null);
  b.close();
}
{
  const b = bridge(mockFetch([]));
  assert.equal(await b.available(), false, 'no pages');
  b.close();
}
console.log('CDP discovery tests: passed');

{
  const b = bridge();
  const page = await b.interactive('example.org');
  assert.equal(page.id, 'p1');
  assert.equal(page.dpr, 1.5);
  assert.deepEqual(page.offset, [100, -40]);
  // Both CSS getBoundingClientRect() and window.screenX/Y are global screen points (= UIA/OCR units); physical pixels are in screenPx.
  assert.deepEqual(page.elements[0].screen, [300, 60, 120, 40], 'screen points match UIA/OCR coordinates');
  assert.deepEqual(page.elements[0].screenPx, [450, 90, 180, 60], 'physical pixels preserved in screenPx');
  assert.deepEqual(page.elements[0].cssBounds, [200, 100, 120, 40], 'CSS box kept for CDP actions');
  assert.equal(page.elements[1].role, 'textbox');
  const ws = sockets.at(-1);
  const extract = ws.sent.find((m) => m.method === 'Runtime.evaluate');
  assert.equal(extract.params.returnByValue, true, 'DOM data comes back as JSON, not handles');
  assert.match(extract.params.expression, /querySelectorAll/, 'only interactive elements are extracted');
  b.close();
}
console.log('CDP DOM extraction tests: passed');

{
  const b = bridge();
  await b.interactive(); // resolves mark id 1 → the page's real selector
  const r = await b.click(1);
  assert.deepEqual(r.bounds, [100, 200, 200, 60]);
  assert.equal(r.x, 200, 'clicks the box centre');
  assert.equal(r.y, 230);
  const ws = sockets.at(-1);
  const methods = ws.sent.map((m) => m.method);
  assert.deepEqual(methods.filter((m) => m !== 'Runtime.evaluate').slice(0, 3), ['DOM.getDocument', 'DOM.querySelector', 'DOM.getBoxModel']);
  assert.deepEqual(methods.slice(-2), ['Input.dispatchMouseEvent', 'Input.dispatchMouseEvent'], 'press and release');
  assert.deepEqual(ws.sent.find((m) => m.method === 'DOM.querySelector').params.selector, '#delete');
  b.close();
}
{
  const b = bridge();
  assert.deepEqual(await b.focus('#q'), { ok: true });
  const typed = await b.type('#q', 'hello');
  assert.equal(typed.ok, true);
  assert.equal(typed.verified, true);
  assert.equal(typed.noChange, false);
  assert.equal(typed.readback, 'hello');
  const ws = sockets.at(-1);
  assert.deepEqual(ws.sent.find((m) => m.method === 'Input.insertText').params, { text: 'hello' });
  const expressions = ws.sent.filter((m) => m.method === 'Runtime.evaluate').map((m) => String(m.params.expression));
  assert.equal(expressions.some((e) => e.includes('e.focus()')), true, 'type focuses the field first');
  assert.equal(expressions.some((e) => e.includes('return String(e.value')), true, 'type verifies from its own read-back');
  b.close();
}
{
  const b = bridge();
  assert.deepEqual(await b.act({ action: 'focus', selector: '#q' }), { ok: true });
  const ws = sockets.at(-1);
  assert.equal(ws.sent.some((m) => m.method === 'Runtime.evaluate' && String(m.params.expression).includes('e.focus()')), true, 'act focus focuses the selector');
  const typed = await b.act({ action: 'type', selector: '#q', text: 'notes' });
  assert.equal(typed.verified, true);
  assert.equal(typed.noChange, false);
  assert.equal(typed.readback, 'notes');
  const appended = await b.act({ action: 'append', selector: '#q', text: '-more' });
  assert.equal(appended.verified, true);
  assert.equal(appended.readback, 'notes-more');
  const filled = await b.act({ action: 'fill', selector: '#q', text: 'clean' });
  assert.equal(filled.verified, true);
  assert.equal(filled.readback, 'clean');
  assert.deepEqual(ws.sent.filter((m) => m.method === 'Input.insertText').map((m) => m.params.text), ['notes', '-more', 'clean']);
  const pressed = await b.act({ action: 'press', selector: '#q', text: 'Enter' });
  assert.deepEqual(pressed, { ok: true });
  const keys = ws.sent.filter((m) => m.method === 'Input.dispatchKeyEvent');
  assert.equal(keys.length, 2, 'press sends keyDown and keyUp');
  assert.deepEqual(keys.map((m) => m.params.type), ['keyDown', 'keyUp']);
  assert.equal(keys[0].params.key, 'Enter');
  assert.equal(keys[0].params.code, 'Enter');
  assert.equal(keys[0].params.windowsVirtualKeyCode, 13);
  assert.equal(ws.sent.filter((m) => m.method === 'Input.insertText').length, 3, 'press is never routed to typing');
  b.close();
}
// Editor-normalized read-backs still verify: leading newlines are collapsed by Monaco/CodeMirror, and filling an
// already-identical value must not read as a failed write.
{
  const b = bridge();
  const typed = await b.act({ action: 'type', selector: '#q', text: '\n\nP9 | test line' });
  assert.equal(typed.verified, true, 'a leading-newline collapse still verifies');
  assert.equal(typed.readback, 'P9 | test line');
  const appended = await b.act({ action: 'append', selector: '#q', text: '\n\nP10 | more' });
  assert.equal(appended.verified, true);
  assert.match(appended.readback, /P10 \| more/);
  const firstFill = await b.act({ action: 'fill', selector: '#q', text: 'same value' });
  assert.equal(firstFill.verified, true);
  const identicalFill = await b.act({ action: 'fill', selector: '#q', text: 'same value' });
  assert.equal(identicalFill.verified, true, 'filling the identical existing value verifies');
  assert.equal(identicalFill.noChange, false);
  b.close();
}
// Source: the CDP extractor targets the same editors as the extension and normalizes read-backs.
{
  const source = fs.readFileSync(new URL('../browser-bridge.mjs', import.meta.url), 'utf8');
  for (const selector of ['[contenteditable=""]', '[contenteditable="plaintext-only"]', '.cm-content', '.monaco-editor textarea.inputarea']) {
    assert.equal(source.includes(selector), true, `CDP selector includes ${selector}`);
  }
  assert.match(source, /monacoBox/, 'the CDP extractor measures a monaco hidden textarea through its editor container');
  assert.equal(source.includes("const normText = (s) => String(s ?? '').replace(/\\s+/g, ' ').trim();"), true, 'CDP verification normalizes read-back whitespace');
}
{
  class ChooseWS extends FakeWS {
    send(json) {
      const m = JSON.parse(json); this.sent.push(m);
      const reply = (result) => queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ id: m.id, result }) }));
      if (m.method === 'Runtime.evaluate') reply({ result: { value: String(m.params.expression).includes("e.tagName === 'SELECT'") } });
      else if (m.method === 'DOM.getDocument') reply({ root: { nodeId: 1 } });
      else if (m.method === 'DOM.querySelector') reply({ nodeId: 7 });
      else if (m.method === 'DOM.getBoxModel') reply({ model: { content: [100, 200, 300, 200, 300, 260, 100, 260] } });
      else reply({});
    }
  }
  const b = createBrowserBridge({ port: 9222, fetchImpl: mockFetch(), WebSocketImpl: ChooseWS });
  assert.deepEqual(await b.act({ action: 'choose', selector: '#choice', text: 'Blue' }), { ok: true, option: 'Blue' });
  const expression = sockets.at(-1).sent.find((m) => m.method === 'Runtime.evaluate').params.expression;
  assert.match(expression, /e\.value=o\.value/, 'CDP choose selects the matching option value');
  b.close();
}
{
  const b = bridge();
  assert.equal(await b.available(), true);
  await b.interactive();
  assert.equal(b.connected, true);
  b.close();
  assert.equal(b.connected, false);
  assert.equal(await b.interactive(), null, 'a closed bridge never throws');
}
console.log('CDP click/type/focus tests: passed');

// Only real web pages on the configured local debugging port may be read or acted on.
{
  for (const u of ['chrome://settings', 'edge://flags', 'about:blank', 'file:///C:/x.html', 'devtools://x', 'chrome-extension://x/a.html', 'javascript:alert(1)', 'data:text/html,x']) {
    assert.equal(allowedPageUrl(u), false, `rejected: ${u}`);
  }
  assert.equal(allowedPageUrl('https://example.org/a'), true);
  assert.equal(allowedPageUrl('http://localhost:3000/a'), true);
  assert.equal(allowedWsUrl('ws://127.0.0.1:9222/devtools/page/p1', 9222), true);
  assert.equal(allowedWsUrl('ws://localhost:9222/devtools/page/p1', 9222), true);
  assert.equal(allowedWsUrl('ws://evil.example:9222/x', 9222), false, 'remote socket rejected');
  assert.equal(allowedWsUrl('ws://127.0.0.1:9333/x', 9222), false, 'wrong port rejected');
  assert.equal(allowedWsUrl('wss://127.0.0.1:9222/x', 9222), false);
  const bad = [{ ...TARGETS[0], url: 'chrome://settings' }, { ...TARGETS[0], webSocketDebuggerUrl: 'ws://evil.example:9222/x' }, TARGETS[1]];
  const b = createBrowserBridge({ port: 9222, fetchImpl: mockFetch(bad), WebSocketImpl: FakeWS, urlGuard: async (u) => (u.includes('blocked') ? 'Blocked' : null) });
  assert.deepEqual(await b.targets(), [], 'no allowed targets remain');
  assert.equal(await b.interactive(), null);
  b.close();
  const guarded = createBrowserBridge({ port: 9222, fetchImpl: mockFetch([{ ...TARGETS[0], url: 'https://blocked.example/a' }]), WebSocketImpl: FakeWS, urlGuard: async () => 'Blocked for safety' });
  assert.deepEqual(await guarded.targets(), [], 'the safety guard can veto a page');
  guarded.close();
}
console.log('CDP target/URL safety tests: passed');

// A socket that never opens, or closes mid-command, must not hang a turn.
{
  class NeverOpens {
    constructor(url) { this.url = url; this.readyState = 0; }
    addEventListener() {}
    send() {}
    close() { this.readyState = 3; }
  }
  const b = createBrowserBridge({ port: 9222, timeoutMs: 40, fetchImpl: mockFetch(), WebSocketImpl: NeverOpens });
  const t0 = Date.now();
  assert.equal(await b.interactive(), null, 'open handshake times out cleanly');
  assert.ok(Date.now() - t0 < 500, `returned in the active-tab probe plus handshake budget (${Date.now() - t0} ms)`);
  b.close();
}
{
  class DiesMidCommand {
    constructor(url) { this.url = url; this.readyState = 1; this.sent = []; }
    send(json) {
      const m = JSON.parse(json); this.sent.push(m);
      queueMicrotask(() => { if (m.method === 'DOM.getDocument') this.onclose?.(); });
    }
    addEventListener() {}
    close() { this.readyState = 3; }
  }
  const b = createBrowserBridge({ port: 9222, timeoutMs: 200, fetchImpl: mockFetch(), WebSocketImpl: DiesMidCommand });
  const t0 = Date.now();
  assert.equal(await b.click(1), null, 'a close rejects the pending command instead of hanging');
  assert.ok(Date.now() - t0 < 300, `returned promptly (${Date.now() - t0} ms)`);
  b.close();
}
{
  // Switching targets when the replaced socket's onclose arrives late must not tear down the new connection.
  const two = [
    TARGETS[0],
    { id: 'p2', type: 'page', title: 'Docs', url: 'https://example.org/docs', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/p2' },
  ];
  const created = [];
  class DelayedCloseWS extends FakeWS {
    constructor(url) { super(url); created.push(this); }
    close() {
      this.readyState = 3;
      queueMicrotask(() => this.onclose?.());
    }
  }
  const b = createBrowserBridge({ port: 9222, fetchImpl: mockFetch(two), WebSocketImpl: DelayedCloseWS });
  await b.interactive('cards');
  assert.equal(created.length, 1);
  const page2 = await b.interactive('docs');
  assert.equal(page2.id, 'p2');
  assert.equal(b.connected, true, 'late close of old socket does not drop new target');
  assert.deepEqual(await b.focus('#q'), { ok: true }, 'in-flight/subsequent command on new target succeeds');
  b.close();
}
{
  // Late handshake failure on an old socket must not drop a replacement connection.
  const two = [
    TARGETS[0],
    { id: 'p2', type: 'page', title: 'Docs', url: 'https://example.org/docs', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/p2' },
  ];
  const created = [];
  class StallingThenFailingFirstWS extends FakeWS {
    constructor(url) {
      super(url);
      created.push(this);
      if (created.length === 1) this.readyState = 0;
    }
  }
  const b = createBrowserBridge({ port: 9222, timeoutMs: 200, fetchImpl: mockFetch(two), WebSocketImpl: StallingThenFailingFirstWS });
  const first = b.interactive('cards');
  await new Promise((r) => setTimeout(r, 10));
  const second = await b.interactive('docs');
  assert.equal(second.id, 'p2');
  assert.equal(b.connected, true);
  // Trigger the old handshake error now that the new socket is active.
  created[0].onerror?.(new Error('late handshake failure'));
  assert.equal(await first, null, 'the abandoned first connect returns null');
  assert.equal(b.connected, true, 'late failure on old handshake does not drop replacement socket');
  assert.deepEqual(await b.focus('#q'), { ok: true });
  b.close();
}
{
  // Late handshake SUCCESS on an abandoned socket must return null and not borrow the replacement socket.
  const two = [
    TARGETS[0],
    { id: 'p2', type: 'page', title: 'Docs', url: 'https://example.org/docs', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/p2' },
  ];
  const created = [];
  class LateOpenFirstWS extends FakeWS {
    constructor(url) {
      super(url);
      this._listeners = {};
      created.push(this);
      if (created.length === 1) this.readyState = 0;
    }
    addEventListener(type, fn) { (this._listeners[type] ??= []).push(fn); }
    removeEventListener(type, fn) { if (this._listeners[type]) this._listeners[type] = this._listeners[type].filter((f) => f !== fn); }
    fireOpen() { this.readyState = 1; this.onopen?.(); for (const fn of [...(this._listeners.open ?? [])]) fn(); }
  }
  const b = createBrowserBridge({ port: 9222, timeoutMs: 200, fetchImpl: mockFetch(two), WebSocketImpl: LateOpenFirstWS });
  const first = b.interactive('cards');
  await new Promise((r) => setTimeout(r, 10));
  const second = await b.interactive('docs');
  assert.equal(second.id, 'p2');
  // Now the abandoned first handshake succeeds late via the registered open listener.
  created[0].fireOpen();
  assert.equal(await first, null, 'abandoned handshake opening late returns null instead of using p2 socket');
  assert.equal(created[0].readyState, 3, 'abandoned socket is closed');
  assert.equal(b.connected, true, 'replacement p2 socket remains active');
  assert.deepEqual(await b.focus('#q'), { ok: true });
  b.close();
}
{
  // Secondary-monitor browser window: screen-local screenX/Y adds screen.availLeft/Top without double-adding global coords.
  const b = createBrowserBridge({ port: 9222, fetchImpl: mockFetch(), WebSocketImpl: FakeWS });
  await b.interactive();
  const ws = sockets.at(-1);
  const expr = ws.sent.find((m) => m.method === 'Runtime.evaluate').params.expression;
  const evalOffset = (screenX, screenY, availLeft, availTop, width, height) => {
    const fn = new Function('window', 'screen', 'location', 'document', 'innerWidth', 'innerHeight',
      `const window_screenX = ${screenX}; return (${expr.replace('window.screenX', String(screenX)).replace('window.screenY', String(screenY))});`);
    return fn(
      { devicePixelRatio: 1.5, screenX, screenY, screen: { availLeft, availTop, width, height } },
      { availLeft, availTop, width, height },
      { href: 'https://example.org', pathname: '/' },
      { title: 'T', querySelectorAll: () => [] },
      1200, 800,
    ).offset;
  };
  assert.deepEqual(evalOffset(100, 40, 1280, 0, 1280, 720), [1380, 40], 'screen-local secondary coords gain availLeft');
  assert.deepEqual(evalOffset(1380, 40, 1280, 0, 1280, 720), [1380, 40], 'already-global coords are not double-offset');
  assert.deepEqual(evalOffset(100, 40, -1280, 0, 1280, 720), [-1180, 40], 'left-of-primary monitor coords gain negative availLeft');
  b.close();
}
{
  // Full-page DOM read with scroll-to-load, tab listing/switching, and manual scroll.
  const twoTabs = [
    TARGETS[0],
    { id: 'p2', type: 'page', title: 'X / Feed', url: 'https://x.com/home', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/p2' },
  ];
  let pass = 0;
  class PageWS extends FakeWS {
    send(json) {
      const m = JSON.parse(json); this.sent.push(m);
      const reply = (result) => queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ id: m.id, result }) }));
      if (m.method === 'Runtime.evaluate') {
        const expr = String(m.params.expression);
        if (expr.includes('window.scrollBy(') && expr.includes('before = window.scrollY')) {
          reply({ result: { value: pass < 2 } });
        } else if (expr.includes('window.scrollBy(')) {
          reply({ result: { value: { scrollY: 800, scrollHeight: 2400, innerHeight: 800 } } });
        } else if (expr.includes('ytd-video-renderer')) {
          pass++;
          const base = {
            title: 'X / Feed', url: 'https://x.com/home',
            scrollY: (pass - 1) * 800, scrollHeight: 2400, innerHeight: 800,
            links: [{ text: 'Post Link', href: 'https://x.com/i/status/1' }],
          };
          if (pass === 1) reply({ result: { value: { ...base, text: 'Post 1 header\nFirst tweet', articles: ['Tweet 1'] } } });
          else reply({ result: { value: { ...base, text: 'Post 1 header\nReply 1 comment', articles: ['Tweet 1', 'Comment 1'] } } });
        } else super.send(json);
      } else super.send(json);
    }
  }
  const b = createBrowserBridge({ port: 9222, fetchImpl: mockFetch(twoTabs), WebSocketImpl: PageWS });
  const tabs = await b.listTabs();
  assert.deepEqual(tabs.map((t) => t.id), ['p1', 'p2']);
  const sw = await b.switchTab('x.com');
  assert.equal(sw.id, 'p2');
  const pg = await b.readPage({ target: 'x.com', scrollToLoad: true, maxScrolls: 3, scrollDelayMs: 0 });
  assert.equal(pg.url, 'https://x.com/home');
  assert.deepEqual(pg.articles, ['Tweet 1', 'Comment 1']);
  assert.match(pg.text, /Reply 1 comment/);
  assert.equal(pg.scrolledSteps, 1);
  const sc = await b.scroll('down', 600);
  assert.equal(sc.scrollY, 800);
  b.close();

  const closedUrls = [];
  const fetchWithClose = async (url) => {
    const s = String(url);
    if (s.includes('/json/close/')) { closedUrls.push(s); return { ok: true, json: async () => ({}) }; }
    return mockFetch(twoTabs)(url);
  };
  const bc = createBrowserBridge({ port: 9222, fetchImpl: fetchWithClose, WebSocketImpl: PageWS });
  assert.equal(await b.switchTab('front'), null, 'switchTab default target never falls back when fallbackFirst is false');
  const cActive = await bc.closeTab('browser');
  assert.equal(cActive.id, 'p1', 'closeTab default target uses the active tab');
  const cRes = await bc.closeTab('x.com');
  assert.equal(cRes.ok, true);
  assert.equal(cRes.id, 'p2');
  assert.ok(closedUrls.some((u) => u.endsWith('/json/close/p2')), 'closeTab hits /json/close/<id>');
  const cMiss = await bc.closeTab('non-existent-tab-xyz');
  assert.equal(cMiss.ok, false, 'non-matching query does not close list[0]');
  assert.equal(closedUrls.length, 2);

  let boxModelCalls = 0;
  class NoNodeWS extends FakeWS {
    send(json) {
      const m = JSON.parse(json);
      if (m.method === 'DOM.querySelector') return queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ id: m.id, result: { nodeId: 0 } }) }));
      if (m.method === 'DOM.getBoxModel') { boxModelCalls++; }
      super.send(json);
    }
  }
  const bn = createBrowserBridge({ port: 9222, fetchImpl: mockFetch(twoTabs), WebSocketImpl: NoNodeWS });
  assert.equal(await bn.click(999), null, 'boxFor(999) returns null when node is missing');
  assert.equal(boxModelCalls, 0, 'boxFor(999) does not call DOM.getBoxModel');
  bn.close();
  bc.close();
}
console.log('CDP timeout/close tests: passed');

// Step 2: DevTools error inspector ring buffer (console errors/warnings, exceptions, 5xx network failures).
{
  class DevtoolsWS extends FakeWS {
    emitEvent(method, params) {
      this.onmessage?.({ data: JSON.stringify({ method, params }) });
    }
  }
  const bd = createBrowserBridge({ port: 9222, fetchImpl: mockFetch(TARGETS), WebSocketImpl: DevtoolsWS });
  const initial = await bd.inspectErrors();
  assert.equal(initial.ok, true);
  assert.equal(initial.tab.url, 'https://example.org/cards');
  assert.equal(initial.count, 0);

  const ws = sockets.at(-1);
  const enabled = ws.sent.map((m) => m.method);
  assert.ok(enabled.includes('Runtime.enable') && enabled.includes('Log.enable') && enabled.includes('Network.enable'), 'inspectErrors enables Runtime/Log/Network');

  ws.emitEvent('Runtime.consoleAPICalled', {
    type: 'warning',
    args: [{ value: 'Deprecated API' }],
    stackTrace: { callFrames: [{ url: 'https://example.org/app.js', lineNumber: 12 }] },
  });
  ws.emitEvent('Runtime.consoleAPICalled', {
    type: 'error',
    args: [{ value: 'Uncaught' }, { description: 'TypeError: boom' }],
    stackTrace: { callFrames: [{ url: 'https://example.org/app.js', lineNumber: 42 }] },
  });
  ws.emitEvent('Runtime.exceptionThrown', {
    exceptionDetails: { text: 'ReferenceError', exception: { description: 'ReferenceError: x is not defined' }, url: 'https://example.org/app.js', lineNumber: 99 },
  });
  ws.emitEvent('Network.responseReceived', {
    response: { status: 500, url: 'https://example.org/api/save', requestHeaders: { ':method': 'POST' } },
  });

  const errorsOnly = await bd.inspectErrors();
  assert.equal(errorsOnly.count, 3, 'warnings excluded by default');
  assert.deepEqual(errorsOnly.errors.map((e) => e.kind), ['console', 'exception', 'network']);
  assert.equal(errorsOnly.errors[2].status, 500);
  assert.equal(errorsOnly.errors[2].method, 'POST');

  const withWarnings = await bd.inspectErrors({ includeWarnings: true, clear: true });
  assert.equal(withWarnings.count, 4, 'warnings included when includeWarnings: true');
  assert.equal(withWarnings.errors[0].level, 'warning');

  const afterClear = await bd.inspectErrors({ includeWarnings: true });
  assert.equal(afterClear.count, 0, 'clear: true empties the ring buffer');
  bd.close();
}
console.log('CDP DevTools error inspector tests: passed');

// Step 4: local development pages are explicitly allowed for DevTools inspection while the general URL guard stays strict.
{
  const localTargets = [{
    id: 'local1', type: 'page', title: 'Local app', url: 'http://localhost:3000/',
    webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/local1',
  }];
  const lb = createBrowserBridge({
    port: 9222,
    fetchImpl: mockFetch(localTargets),
    WebSocketImpl: FakeWS,
    urlGuard: (url) => (/localhost/.test(String(url)) ? 'private address blocked' : ''),
  });
  assert.deepEqual(await lb.targets(), [], 'the general URL guard still blocks localhost');
  const inspected = await lb.inspectErrors();
  assert.equal(inspected.ok, true);
  assert.equal(inspected.tab.url, 'http://localhost:3000/');
  lb.close();
}
console.log('CDP localhost inspection tests: passed');
