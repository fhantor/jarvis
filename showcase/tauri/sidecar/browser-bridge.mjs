// Layer A — Browser Bridge (CDP). Uses Node 24's built-in fetch and WebSocket: no new npm dependencies.
// Reads interactive DOM elements (viewport and screen bounds, role, label, tag, selector) from a local Chrome/Edge
// debugging port and clicks/types/focuses them directly over CDP. When no browser is listening, every call returns
// null / unavailable instead of throwing, so the agent quietly falls back to UIA/OCR and the hands helper.
//
// Protocol: GET http://127.0.0.1:<port>/json/list → [{id,type,url,title,webSocketDebuggerUrl}, …].
// Each page's WebSocket speaks CDP JSON: {id, method, params} → {id, result|error}. All reads use Runtime.evaluate;
// clicks resolve a selector through DOM.getDocument/DOM.querySelector and dispatch real mouse events at the box centre.

export const DEFAULT_CDP_PORT = 9222;
export const CDP_HOST = '127.0.0.1';
export const cdpBase = (port = DEFAULT_CDP_PORT) => `http://${CDP_HOST}:${Number(port) || DEFAULT_CDP_PORT}`;

// Browser-internal and script/data URLs are never agent-controlled. Only real web pages may be read or acted on.
const BAD_PAGE_SCHEME = /^(?:chrome|edge|about|file|devtools|chrome-extension|chrome-search|javascript|data|view-source|blob):/i;

export function allowedPageUrl(url) {
  try {
    const u = new URL(String(url));
    return !BAD_PAGE_SCHEME.test(u.protocol) && (u.protocol === 'http:' || u.protocol === 'https:');
  } catch { return false; }
}

/** CDP sockets must stay on this machine and on the configured debugging port. */
export function allowedWsUrl(ws, port = DEFAULT_CDP_PORT) {
  try {
    const u = new URL(String(ws));
    const p = Number(port) || DEFAULT_CDP_PORT;
    return u.protocol === 'ws:' && ['127.0.0.1', 'localhost'].includes(u.hostname.toLowerCase()) && Number(u.port) === p;
  } catch { return false; }
}

// Editors normalize line breaks in their read-back: compare whitespace-normalized text when verifying a write.
const normText = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

const INTERACTIVE = 'a,button,input,select,textarea,summary,[role],[contenteditable="true"],[contenteditable=""],[contenteditable="plaintext-only"],.cm-content,.monaco-editor textarea.inputarea,[tabindex]:not([tabindex="-1"])';

// The page-side function, kept as source so Runtime.evaluate can return by value (no CDP object handles).
const EXTRACT = `(() => {
  const monacoBox = (e) => (e.matches && e.matches('.monaco-editor textarea.inputarea') ? e.closest('.monaco-editor') : null);
  const visible = (e) => { const box = monacoBox(e) || e; const r = box.getBoundingClientRect(), s = getComputedStyle(box);
    return r.width > 1 && r.height > 1 && s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0; };
  const label = (e) => (e.getAttribute('aria-label') || e.getAttribute('title') || e.getAttribute('placeholder') || e.value || e.innerText || e.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 120);
  const role = (e) => e.getAttribute('role') || ({ A: 'link', BUTTON: 'button', INPUT: e.type === 'checkbox' ? 'checkbox' : 'textbox', SELECT: 'combobox', TEXTAREA: 'textbox', SUMMARY: 'button' }[e.tagName] || e.tagName.toLowerCase());
  const unique = (s) => { try { return document.querySelectorAll(s).length === 1; } catch { return false; } };
  const esc = (v) => String(v).replace(/\\\\/g, '\\\\\\\\').replace(/"/g, '\\\\"');
  const selector = (e, idx) => {
    if (e.id && /^[A-Za-z][\\w-]*$/.test(e.id) && unique('#' + e.id)) return '#' + e.id;
    const tid = e.getAttribute('data-testid');
    if (tid && unique('[data-testid="' + esc(tid) + '"]')) return '[data-testid="' + esc(tid) + '"]';
    const nm = e.getAttribute('name');
    if (nm && unique(e.tagName.toLowerCase() + '[name="' + esc(nm) + '"]')) return e.tagName.toLowerCase() + '[name="' + esc(nm) + '"]';
    const al = e.getAttribute('aria-label');
    if (al && unique('[aria-label="' + esc(al) + '"]')) return '[aria-label="' + esc(al) + '"]';
    const parts = []; let n = e;
    while (n && n.nodeType === 1 && parts.length < 12) {
      let p = n.tagName.toLowerCase();
      if (n.id && /^[A-Za-z][\\w-]*$/.test(n.id) && unique('#' + n.id)) {
        parts.unshift('#' + n.id);
        const cand = parts.join(' > ');
        if (unique(cand)) return cand;
        break;
      }
      const same = n.parentElement ? [...n.parentElement.children].filter((x) => x.tagName === n.tagName) : [];
      if (same.length > 1) p += ':nth-of-type(' + (same.indexOf(n) + 1) + ')';
      parts.unshift(p);
      const cand = parts.join(' > ');
      if (unique(cand)) return cand;
      n = n.parentElement;
    }
    const full = parts.join(' > ');
    if (full && unique(full)) return full;
    e.setAttribute('data-jarvis-cdp', String(idx));
    return '[data-jarvis-cdp="' + idx + '"]';
  };
  const els = [...document.querySelectorAll(${JSON.stringify(INTERACTIVE)})].filter(visible).slice(0, 200);
  const sx = window.screenX || 0, sy = window.screenY || 0;
  const al = window.screen?.availLeft || 0, at = window.screen?.availTop || 0;
  const sw = window.screen?.width || 0, sh = window.screen?.height || 0;
  // Some browsers/platforms report screenX/Y relative to the current screen instead of the virtual desktop.
  // When screen.availLeft/Top places this screen off the primary origin and screenX/Y lies inside [0, sw/sh)
  // outside [availLeft, availLeft + sw), add the screen's virtual-desktop origin without double-adding global coords.
  const gx = al && sx >= 0 && (!sw || (sx < sw && !(sx >= al && sx < al + sw))) ? al + sx : sx;
  const gy = at && sy >= 0 && (!sh || (sy < sh && !(sy >= at && sy < at + sh))) ? at + sy : sy;
  return {
    url: location.href, title: document.title, dpr: window.devicePixelRatio || 1,
    offset: [gx, gy],
    screenOrigin: [al, at],
    viewport: [innerWidth, innerHeight],
    elements: els.map((e, i) => {
      const r = (monacoBox(e) || e).getBoundingClientRect();
      return { id: i + 1, tag: e.tagName.toLowerCase(), role: role(e), label: label(e),
        bounds: [r.left, r.top, r.width, r.height], selector: selector(e, i + 1),
        disabled: !!e.disabled || e.getAttribute('aria-disabled') === 'true' };
    }),
  };
})()`;

/**
 * A CDP bridge. `fetchImpl`, `WebSocketImpl`, `port` and `timeoutMs` are injectable so tests run offline.
 */
export function createBrowserBridge({ port = null, fetchImpl = null, WebSocketImpl = null, timeoutMs = 3000, now = () => Date.now(), urlGuard = null, onTargetChange = null, extBridge = null } = {}) {
  const get = fetchImpl || ((...a) => fetch(...a));
  const WS = WebSocketImpl || (() => WebSocket);
  const portOf = () => Number(typeof port === 'function' ? port() : port ?? process.env.JARVIS_CDP_PORT ?? DEFAULT_CDP_PORT) || DEFAULT_CDP_PORT;
  const MAX_DEVTOOLS_EVENTS = 80;
  let socket = null, pending = new Map(), seq = 0, closed = false, disposed = false, selectorsById = new Map(), elementIdsById = new Map(), connectedTarget = null;
  let devtoolsEvents = [], devtoolsEnabled = false;
  let availableCache = false, availableAt = -Infinity;
  let extensionCache = false, extensionAt = -Infinity;
  function pushDevtoolsEvent(ev) {
    devtoolsEvents.push({ ts: now(), ...ev });
    if (devtoolsEvents.length > MAX_DEVTOOLS_EVENTS) {
      devtoolsEvents.splice(0, devtoolsEvents.length - MAX_DEVTOOLS_EVENTS);
    }
  }
  function handleDevtoolsEvent(m) {
    const p = m.params ?? {};
    if (m.method === 'Runtime.consoleAPICalled') {
      if (p.type === 'error' || p.type === 'warning') {
        pushDevtoolsEvent({
          kind: 'console',
          level: p.type,
          text: (p.args ?? []).map((a) => a?.value ?? a?.description ?? '').join(' ').slice(0, 400),
          url: p.stackTrace?.callFrames?.[0]?.url,
          line: p.stackTrace?.callFrames?.[0]?.lineNumber,
        });
      }
    } else if (m.method === 'Runtime.exceptionThrown') {
      const d = p.exceptionDetails ?? {};
      pushDevtoolsEvent({
        kind: 'exception',
        level: 'error',
        text: String(d.exception?.description || d.text || '').slice(0, 500),
        url: d.url,
        line: d.lineNumber,
      });
    } else if (m.method === 'Log.entryAdded') {
      const e = p.entry ?? {};
      if (e.level === 'error' || e.level === 'warning') {
        pushDevtoolsEvent({ kind: 'log', level: e.level, text: String(e.text ?? '').slice(0, 400), url: e.url });
      }
    } else if (m.method === 'Network.responseReceived') {
      const r = p.response ?? {};
      if (Number(r.status) >= 400) {
        pushDevtoolsEvent({
          kind: 'network',
          level: 'error',
          status: Number(r.status),
          url: r.url,
          method: r.requestHeaders?.[':method'] || '',
        });
      }
    } else if (m.method === 'Network.loadingFailed') {
      if (!p.canceled) {
        pushDevtoolsEvent({ kind: 'network_fail', level: 'error', errorText: p.errorText, type: p.type });
      }
    }
  }

  const targetsUrl = () => `${cdpBase(portOf())}/json/list`;
  const versionUrl = () => `${cdpBase(portOf())}/json/version`;
  const drop = () => {
    const old = socket; socket = null; connectedTarget = null;
    devtoolsEvents = []; devtoolsEnabled = false;
    for (const p of pending.values()) p.reject(Object.assign(new Error('CDP bridge closed'), { name: 'AbortError' }));
    pending = new Map();
    try { old?.close?.(); } catch { /* already gone */ }
  };
  /** Terminal shutdown: a closed bridge never silently reconnects behind the caller's back. */
  const close = () => { disposed = true; drop(); };

  /** Extension first, a short cache because the same page may ask for several controls in one action. */
  async function extensionReady() {
    const inProcessHub = !!extBridge && 'listening' in extBridge;
    if (inProcessHub) {
      extensionCache = !!extBridge.connected;
      extensionAt = now();
      return extensionCache;
    }
    if (extBridge?.connected) {
      extensionCache = true;
      extensionAt = now();
      return true;
    }
    if (!extBridge || typeof extBridge.available !== 'function') return false;
    const at = now();
    if (extensionCache && at - extensionAt < 500) return true;
    try { extensionCache = !!(await extBridge.available()); }
    catch { extensionCache = false; }
    extensionAt = at;
    return extensionCache;
  }

  async function available({ timeoutMs: probeMs = 200 } = {}) {
    if (await extensionReady()) return true;
    if (disposed) return false;
    const at = now();
    if (at - availableAt < 3000) return availableCache;
    try {
      const r = await get(versionUrl(), { signal: AbortSignal.timeout(Math.max(25, Number(probeMs) || 200)) });
      availableCache = !!r?.ok;
    } catch { availableCache = false; }
    availableAt = at;
    return availableCache;
  }

  async function targets({ allowLocal = false } = {}) {
    if (disposed) return null;
    try {
      const r = await get(targetsUrl(), { signal: AbortSignal.timeout(timeoutMs) });
      if (!r?.ok) return null;
      const list = await r.json();
      if (!Array.isArray(list)) return null;
      const pages = list.filter((t) => t?.type === 'page' && allowedPageUrl(t.url) && allowedWsUrl(t.webSocketDebuggerUrl, portOf()))
        .map((t) => ({ id: t.id, title: t.title ?? '', url: t.url ?? '', ws: t.webSocketDebuggerUrl }));
      if (!pages.length || typeof urlGuard !== 'function') return pages;
      const allowed = [];
      for (const p of pages) {
        try {
          if (!(await urlGuard(p.url)) || (allowLocal && isLocalDevUrl(p.url))) allowed.push(p);
        } catch {
          // inspectErrors explicitly opts local development pages in, even when the general URL guard rejects them.
          if (allowLocal && isLocalDevUrl(p.url)) allowed.push(p);
        }
      }
      return allowed;
    } catch { return null; }
  }

  async function connect(target) {
    if (disposed) return null;
    if (socket && target && socket.__jarvisTarget === target.id) return socket;
    drop(); closed = false;
    // Never attach to a browser-internal page or a socket outside the configured local debugging port.
    if (!target?.ws || !allowedPageUrl(target.url) || !allowedWsUrl(target.ws, portOf())) return null;
    let ws = null;
    try {
      ws = new (typeof WS === 'function' ? WS : WebSocket)(target.ws);
      ws.__jarvisTarget = target.id;
      const failPending = (why) => {
        if (ws !== socket) return; // a replaced/dropped socket closing later must never clear the new connection
        for (const p of pending.values()) { clearTimeout(p.t); p.reject(new Error(why)); }
        pending.clear(); socket = null; connectedTarget = null;
      };
      ws.onmessage = (ev) => {
        if (ws !== socket) return;
        let m; try { m = JSON.parse(ev.data); } catch { return; }
        if (m.id == null) {
          if (m.method) handleDevtoolsEvent(m);
          return; // events are not replies
        }
        const p = pending.get(m.id);
        if (!p) return;
        pending.delete(m.id);
        clearTimeout(p.t);
        if (m.error) p.reject(Object.assign(new Error(m.error.message || 'CDP error'), { cdp: m.error }));
        else p.resolve(m.result ?? {});
      };
      const onError = (e) => failPending(String(e?.message ?? 'CDP socket error'));
      ws.onerror = onError;
      ws.onclose = () => failPending('CDP socket closed'); // a command in flight must not hang on a dead socket
      socket = ws; connectedTarget = target;
      if (ws.readyState === 1 && ws.send) { try { onTargetChange?.({ title: target.title, url: target.url }); } catch {} return ws; }
      // Bound the open handshake: a browser that accepts the TCP socket but never opens must not stall a turn.
      await new Promise((resolve, reject) => {
        let done = false;
        const finish = (err) => {
          if (done) return; done = true;
          clearTimeout(timer);
          try { ws.removeEventListener?.('open', opened); ws.removeEventListener?.('error', errored); } catch { /* no listeners */ }
          if (ws.onopen === opened) ws.onopen = null;
          if (ws.onerror === errored) ws.onerror = onError;
          if (err) { failPending(String(err?.message ?? 'CDP open failed')); reject(err); }
          else resolve();
        };
        const opened = () => finish(null);
        const errored = (e) => finish(e);
        const timer = setTimeout(() => { try { ws.close?.(); } catch {} finish(Object.assign(new Error('CDP open timed out'), { name: 'TimeoutError' })); }, timeoutMs);
        if (typeof ws.addEventListener === 'function') { ws.addEventListener('open', opened, { once: true }); ws.addEventListener('error', errored, { once: true }); }
        else { ws.onopen = opened; ws.onerror = errored; }
      });
      if (ws !== socket) { try { ws.close?.(); } catch {} return null; }
      try { onTargetChange?.({ title: target.title, url: target.url }); } catch {}
      return ws;
    } catch { if (ws === socket) drop(); return null; }
  }

  const sameOriginPath = (a, b) => {
    try {
      const ua = new URL(String(a)), ub = new URL(String(b));
      return ua.origin === ub.origin && ua.pathname === ub.pathname;
    } catch { return String(a ?? '') === String(b ?? ''); }
  };

  const cleanFrontTitle = (title) => String(title ?? '').trim()
    .replace(/\s+[-–—]\s+(?:Brave|Google Chrome|Microsoft Edge|Mozilla Firefox)\s*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  const titleKey = (title) => cleanFrontTitle(title).toLocaleLowerCase();

  function probeTabVisible(target) {
    return new Promise((resolve) => {
      let settled = false, ws = null;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { ws?.close?.(); } catch {}
        resolve(!!value);
      };
      const timer = setTimeout(() => finish(false), 250);
      const ask = () => {
        try {
          ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: {
            expression: "document.visibilityState === 'visible' && document.hasFocus()", returnByValue: true,
          } }));
        } catch { finish(false); }
      };
      try { ws = new (typeof WS === 'function' ? WS : WebSocket)(target.ws); }
      catch { finish(false); return; }
      ws.onmessage = (ev) => {
        try {
          const m = JSON.parse(ev.data);
          if (m.id === 1) finish(m.result?.result?.value === true);
        } catch {}
      };
      ws.onerror = () => finish(false);
      ws.onclose = () => finish(false);
      if (ws.readyState === 1 && ws.send) ask();
      else if (typeof ws.addEventListener === 'function') ws.addEventListener('open', ask, { once: true });
      else ws.onopen = ask;
    });
  }

  const isLocalDevUrl = (raw) => {
    try {
      const u = new URL(raw);
      return (u.protocol === 'http:' || u.protocol === 'https:')
        && (u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '::1' || u.hostname === '[::1]');
    } catch {
      return false;
    }
  };

  /** Before any action, make sure the connected page is still an allowed target and the socket is live. */
  async function safe() {
    if (disposed || !socket || !connectedTarget) return false;
    const list = await targets();
    if (!list?.some((t) => t.id === connectedTarget.id && t.ws === connectedTarget.ws && sameOriginPath(t.url, connectedTarget.url))) {
      drop();
      return false;
    }
    return true;
  }

  async function send(method, params = {}) {
    if (!socket || closed) return null;
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { pending.delete(id); reject(Object.assign(new Error(`CDP ${method} timed out`), { name: 'TimeoutError' })); }, timeoutMs);
      pending.set(id, { resolve, reject, t });
      try { socket.send(JSON.stringify({ id, method, params })); }
      catch (e) { clearTimeout(t); pending.delete(id); reject(e); }
    });
  }

  /** Connect on first use, so click/focus/type work without an explicit interactive() call. */
  async function ensure(target = null, opts = {}) {
    if (disposed) return null;
    if (socket && !closed && (!target || socket.__jarvisTarget === target.id)) return socket;
    const list = await targets({ allowLocal: !!opts.allowLocal });
    if (!list?.length) return null;
    return connect(target && typeof target === 'object' ? target : list[0]);
  }

  async function evaluate(expression) {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
    if (r?.exceptionDetails) return null;
    return r?.result?.value ?? null;
  }

  const pickTarget = (list, target = null, { fallbackFirst = true } = {}) => {
    if (!Array.isArray(list) || !list.length) return null;
    if (target && typeof target === 'object') return target;
    if (target == null || target === '' || target === 'browser' || target === 'front' || target === 'current') {
      return list.find((t) => t.active === true) ?? (fallbackFirst ? list[0] : null);
    }
    const needle = String(target).toLowerCase();
    return list.find((t) => t.id === String(target))
      ?? list.find((t) => String(t.url ?? '').toLowerCase().includes(needle) || String(t.title ?? '').toLowerCase().includes(needle))
      ?? (fallbackFirst ? list[0] : null);
  };

  async function interactive(target = null, { frontTitle = '', browserHint = '' } = {}) {
    if (await extensionReady()) {
      const data = await extBridge.interactive({ target, frontTitle, browserHint });
      const controls = Array.isArray(data?.controls) ? data.controls : Array.isArray(data?.elements) ? data.elements : null;
      if (!data || !controls) return data;
      const [ox, oy] = data.offset ?? [0, 0], dpr = data.dpr || 1;
      selectorsById = new Map(controls.map((e, i) => [i + 1, e.selector]).filter(([, selector]) => !!selector));
      elementIdsById = new Map(controls.map((e, i) => [i + 1, e.id]).filter(([, id]) => id != null));
      const elements = controls.map((e, i) => {
        const box = e.bounds;
        const objectBox = box && !Array.isArray(box) && typeof box === 'object' ? box : null;
        const absolute = Array.isArray(e.screen)
          ? [...e.screen]
          : objectBox
            ? [Number(objectBox.x) || 0, Number(objectBox.y) || 0, Number(objectBox.w ?? objectBox.width) || 0, Number(objectBox.h ?? objectBox.height) || 0]
            : [(Number(box?.[0]) || 0) + ox, (Number(box?.[1]) || 0) + oy, Number(box?.[2]) || 0, Number(box?.[3]) || 0];
        const viewport = Array.isArray(e.cssBounds)
          ? [...e.cssBounds]
          : objectBox
            ? [Number(objectBox.vpX ?? objectBox.x) || 0, Number(objectBox.vpY ?? objectBox.y) || 0, Number(objectBox.w ?? objectBox.width) || 0, Number(objectBox.h ?? objectBox.height) || 0]
            : [Number(box?.[0]) || 0, Number(box?.[1]) || 0, Number(box?.[2]) || 0, Number(box?.[3]) || 0];
        const elementDpr = Number(objectBox?.dpr) || dpr;
        return {
          ...e,
          id: i + 1,
          label: e.label ?? e.name ?? '',
          state: e.state ?? {},
          dpr: elementDpr,
          cssBounds: viewport,
          screen: absolute,
          screenPx: absolute.map((value) => value * elementDpr),
        };
      });
      return {
        ...data,
        dpr,
        viewport: data.viewport ?? [0, 0],
        offset: data.offset ?? [0, 0],
        elements,
        controls: elements,
      };
    }
    let list = await targets();
    if (!list?.length) return null;
    if (target == null || ['', 'front', 'browser', 'current'].includes(target)) {
      const tabs = await listTabs({ frontTitle });
      const byId = new Map((tabs ?? []).map((t) => [t.id, t]));
      list = list.map((t) => ({ ...t, ...(byId.get(t.id) ?? {}) }));
    }
    const page = pickTarget(list, target);
    const conn = await connect(page);
    if (!conn) return null;
    const data = await evaluate(EXTRACT);
    if (conn !== socket) return null;
    if (!data || !Array.isArray(data.elements)) return null;
    selectorsById = new Map(data.elements.map((e) => [e.id, e.selector]));
    const [ox, oy] = data.offset ?? [0, 0], dpr = data.dpr || 1;
    return {
      id: page.id, title: page.title, url: page.url, dpr,
      viewport: data.viewport ?? [0, 0], offset: data.offset ?? [0, 0],
      elements: data.elements.map((e) => ({
        ...e,
        // Both getBoundingClientRect() and window.screenX/Y are CSS/DIP coordinates (= global screen points used by
        // UIA, OCR and pen.js). Keep physical pixels in screenPx and viewport CSS in cssBounds for CDP actions.
        cssBounds: [...e.bounds],
        screen: [e.bounds[0] + ox, e.bounds[1] + oy, e.bounds[2], e.bounds[3]],
        screenPx: [(e.bounds[0] + ox) * dpr, (e.bounds[1] + oy) * dpr, e.bounds[2] * dpr, e.bounds[3] * dpr],
      })),
    };
  }

  async function nodeFor(selector) {
    const doc = await send('DOM.getDocument', { depth: 0, pierce: true });
    const root = doc?.root?.nodeId;
    if (!root) return null;
    const found = await send('DOM.querySelector', { nodeId: root, selector });
    return found?.nodeId ?? null;
  }

  async function boxFor(idOrSelector) {
    if (!(await ensure())) return null;
    const sel = typeof idOrSelector === 'number'
      ? (selectorsById.get(idOrSelector) ?? `[data-jarvis-cdp="${idOrSelector}"]`) : idOrSelector;
    let node = await nodeFor(sel);
    if (!node && typeof idOrSelector === 'number') node = await nodeFor(`[data-jarvis-cdp="${idOrSelector}"]`);
    if (!node) return null;
    const model = await send('DOM.getBoxModel', { nodeId: node });
    const q = model?.model?.content ?? model?.model?.border;
    if (!Array.isArray(q) || q.length < 8) return null;
    const xs = [q[0], q[2], q[4], q[6]], ys = [q[1], q[3], q[5], q[7]];
    const x = Math.min(...xs), y = Math.min(...ys);
    return [x, y, Math.max(...xs) - x, Math.max(...ys) - y];
  }

  const mouse = (type, x, y) => send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });

  const selOf = (idOrSelector) => typeof idOrSelector === 'number'
    ? (selectorsById.get(idOrSelector) ?? `[data-jarvis-cdp="${idOrSelector}"]`) : idOrSelector;
  const extensionSelOf = (idOrSelector) => typeof idOrSelector === 'string'
    ? idOrSelector
    : (selectorsById.get(Number(idOrSelector)) ?? (Number.isFinite(Number(idOrSelector)) && Number(idOrSelector) > 0 ? `[data-jarvis-id="j${Number(idOrSelector)}"]` : null));
  const extensionIdOf = (idOrSelector) => typeof idOrSelector === 'number' ? elementIdsById.get(idOrSelector) ?? null : null;

  const fmtKey = (raw) => String(raw ?? '').trim();
  // Named keys must be real key events, not text: Enter/Tab/Escape etc. otherwise never trigger the page's handler.
  const KEY_EVENTS = {
    enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 },
    return: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 },
    tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
    escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
    esc: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
    backspace: { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 },
    delete: { key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 },
    arrowup: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 },
    up: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 },
    arrowdown: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 },
    down: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 },
    arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
    left: { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
    arrowright: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 },
    right: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 },
    home: { key: 'Home', code: 'Home', windowsVirtualKeyCode: 36 },
    end: { key: 'End', code: 'End', windowsVirtualKeyCode: 35 },
    pageup: { key: 'PageUp', code: 'PageUp', windowsVirtualKeyCode: 33 },
    pagedown: { key: 'PageDown', code: 'PageDown', windowsVirtualKeyCode: 34 },
    space: { key: ' ', code: 'Space', windowsVirtualKeyCode: 32 },
    ' ': { key: ' ', code: 'Space', windowsVirtualKeyCode: 32 },
  };
  const keyEventFor = (raw) => {
    const key = fmtKey(raw);
    const mapped = KEY_EVENTS[key.toLowerCase()];
    if (mapped) return mapped;
    if (key.length !== 1) return null; // multi-character text goes through Input.insertText instead
    const upper = key.toUpperCase();
    return { key, code: /^[A-Z]$/.test(upper) ? `Key${upper}` : (/^[0-9]$/.test(key) ? `Digit${key}` : key), windowsVirtualKeyCode: upper.charCodeAt(0) };
  };

  // Read what a selector currently shows, using the same truth the extension uses (value for controls, text for DOM).
  async function readbackOf(selector) {
    const value = await evaluate(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return null;
      if (e.matches && e.matches('.monaco-editor textarea.inputarea')) {
        const lines = e.closest('.monaco-editor') && e.closest('.monaco-editor').querySelector('.view-lines');
        const rendered = lines ? String(lines.innerText || '') : '';
        if (rendered.trim()) return rendered;
      }
      return String(e.value ?? e.innerText ?? e.textContent ?? ''); })()`);
    return value == null ? '' : String(value);
  }

  /** Select a field's contents ('select' for fill) or place the caret at the end ('end'), keeping an existing one ('caret'). */
  const placeCaret = (selector, mode) => evaluate(`(() => {
    const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return false;
    const doc = e.ownerDocument || document, view = doc.defaultView || window;
    e.focus();
    if (e.isContentEditable) {
      const s = view.getSelection && view.getSelection();
      if (${mode === 'caret'} && s && s.rangeCount && (e.contains(s.anchorNode) || s.anchorNode === e)) return true;
      const r = doc.createRange(); r.selectNodeContents(e);
      ${mode === 'select' ? '' : 'r.collapse(false);'}
      if (s) { s.removeAllRanges(); s.addRange(r); }
      return true;
    }
    if (typeof e.setSelectionRange === 'function') {
      const n = String(e.value ?? '').length;
      e.setSelectionRange(${mode === 'select' ? '0' : 'n'}, n);
      return true;
    }
    if (e.select) e.select();
    return true;
  })()`);

  /** Type/append through CDP: focus, place the caret, insert real text, then verify the field's own read-back. */
  async function insertTextVerified(idOrSelector, text, caretMode) {
    const selector = selOf(idOrSelector);
    const value = String(text ?? '');
    const beforeText = await readbackOf(selector);
    if ((await placeCaret(selector, caretMode)) !== true) return null;
    const sent = await send('Input.insertText', { text: value });
    if (!sent) return null;
    const readback = await readbackOf(selector);
    const changed = readback !== beforeText;
    // type/append must land the dictated text; an empty type may still count when it changed something. Editors
    // normalize leading/double newlines in their read-back, so the expected text is whitespace-normalized too.
    const normReadback = normText(readback);
    const normExpected = normText(value).slice(0, 40);
    const verified = value ? (changed && (!normExpected || normReadback.includes(normExpected))) : changed;
    return { ok: verified, verified, noChange: !verified, mutationCount: verified ? 1 : 0, readback: readback.slice(-160) };
  }

  async function click(idOrSelector) {
    if (await extensionReady()) return extBridge.act({ action: 'click', selector: extensionSelOf(idOrSelector), id: extensionIdOf(idOrSelector), target: 'current' });
    if (!(await ensure()) || !(await safe())) return null;
    const box = await boxFor(idOrSelector);
    if (!box) return null;
    const x = box[0] + box[2] / 2, y = box[1] + box[3] / 2;
    const down = await mouse('mousePressed', x, y);
    if (!down) return null;
    await mouse('mouseReleased', x, y);
    return { ok: true, x, y, bounds: box };
  }

  async function focusRaw(idOrSelector) {
    const sel = selOf(idOrSelector);
    const r = await evaluate(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return false; e.focus(); return true; })()`);
    return r === true ? { ok: true } : null;
  }

  async function focus(idOrSelector) {
    if (await extensionReady()) return extBridge.act({ action: 'focus', selector: extensionSelOf(idOrSelector), id: extensionIdOf(idOrSelector), target: 'current' });
    if (!(await ensure()) || !(await safe())) return null;
    return focusRaw(idOrSelector);
  }

  async function type(idOrSelector, text) {
    if (await extensionReady()) return extBridge.act({ action: 'type', selector: extensionSelOf(idOrSelector), id: extensionIdOf(idOrSelector), text: String(text ?? ''), target: 'current' });
    if (!(await ensure()) || !(await safe()) || !(await focusRaw(idOrSelector))) return null;
    return insertTextVerified(idOrSelector, text, 'caret');
  }

  /** Append at the end of a field/editor (never at the caret), then verify the read-back like type does. */
  async function append(idOrSelector, text) {
    if (await extensionReady()) return extBridge.act({ action: 'append', selector: extensionSelOf(idOrSelector), id: extensionIdOf(idOrSelector), text: String(text ?? ''), target: 'current' });
    if (!(await ensure()) || !(await safe()) || !(await focusRaw(idOrSelector))) return null;
    return insertTextVerified(idOrSelector, text, 'end');
  }

  /** Replace a field's existing value (select-all first), fire input/change, then verify the read-back. */
  async function fill(idOrSelector, text) {
    if (await extensionReady()) return extBridge.act({ action: 'fill', selector: extensionSelOf(idOrSelector), id: extensionIdOf(idOrSelector), text: String(text ?? ''), target: 'current' });
    if (!(await ensure()) || !(await safe()) || !(await focusRaw(idOrSelector))) return null;
    const selector = selOf(idOrSelector);
    const value = String(text ?? '');
    const beforeText = await readbackOf(selector);
    if ((await placeCaret(selector, 'select')) !== true) return null;
    const sent = await send('Input.insertText', { text: value });
    if (!sent) return null;
    await evaluate(`(() => { const e=document.querySelector(${JSON.stringify(selector)}); if(!e) return false;
      e.dispatchEvent(new Event('input',{bubbles:true})); e.dispatchEvent(new Event('change',{bubbles:true})); return true; })()`);
    const readback = await readbackOf(selector);
    const changed = readback !== beforeText;
    // fill may legitimately be empty (clearing a field) or already hold exactly the wanted text; otherwise the new
    // text must be there (normalized, so editor line-break normalization cannot fail it).
    const normReadback = normText(readback);
    const normValue = normText(value);
    const verified = value
      ? (normReadback === normValue || (changed && normReadback.includes(normValue.slice(0, 40))))
      : (changed || (beforeText === '' && readback === ''));
    return { ok: verified, verified, noChange: !verified, mutationCount: verified ? 1 : 0, readback: readback.slice(-160) };
  }

  /** Press a named key as real CDP keyDown/keyUp events; free text falls back to Input.insertText. */
  async function press(idOrSelector, key) {
    if (await extensionReady()) return extBridge.act({ action: 'press', selector: extensionSelOf(idOrSelector), id: extensionIdOf(idOrSelector), text: String(key ?? 'Enter'), target: 'current' });
    if (!(await ensure()) || !(await safe())) return null;
    if (idOrSelector != null) await focusRaw(idOrSelector);
    const raw = fmtKey(key) || 'Enter';
    const mapped = keyEventFor(raw);
    if (mapped) {
      const down = await send('Input.dispatchKeyEvent', { type: 'keyDown', ...mapped });
      if (!down) return null;
      const up = await send('Input.dispatchKeyEvent', { type: 'keyUp', ...mapped });
      return up ? { ok: true } : null;
    }
    // Multi-character text (not a named key) is typed, not dispatched as a key.
    const sent = await send('Input.insertText', { text: raw });
    return sent ? { ok: true } : null;
  }

  /** Pick an option in a <select> or an ARIA listbox and fire input/change so the page sees a real choice. */
  async function choose(idOrSelector, option) {
    if (await extensionReady()) return extBridge.act({ action: 'choose', selector: extensionSelOf(idOrSelector), id: extensionIdOf(idOrSelector), text: String(option ?? ''), target: 'current' });
    if (!(await ensure()) || !(await safe())) return null;
    const sel = JSON.stringify(selOf(idOrSelector)), want = JSON.stringify(String(option ?? ''));
    const r = await evaluate(`(() => { const e=document.querySelector(${sel}); if(!e) return false; const want=${want};
      if (e.tagName === 'SELECT') { const o=[...e.options].find(o=>o.text.trim()===want||o.value===want); if(!o) return false; e.value=o.value; }
      else { const o=[...e.querySelectorAll('[role=option],option')].find(o=>(o.textContent||'').trim()===want); if(!o) return false; o.click?.(); }
      e.dispatchEvent(new Event('input',{bubbles:true})); e.dispatchEvent(new Event('change',{bubbles:true})); return true; })()`);
    return r === true ? { ok: true, option: String(option ?? '') } : null;
  }

  const PAGE_EXPR = (maxChars = 16000) => `(() => {
    const norm = (s) => String(s ?? '').replace(/[ \\t]+/g, ' ').replace(/\\n{3,}/g, '\\n\\n').trim();
    const isVis = (el) => {
      if (!el || el.nodeType !== 1) return false;
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden') return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const root = document.querySelector('main, [role="main"], article, #contents') || document.body;
    const itemEls = [...document.querySelectorAll('article, [role="article"], ytd-video-renderer, ytd-comment-thread-renderer, [data-testid="tweet"]')].filter(isVis);
    const articles = [];
    const seenArt = new Set();
    for (const el of itemEls) {
      const txt = norm(el.innerText);
      if (txt.length < 12 || seenArt.has(txt)) continue;
      seenArt.add(txt);
      articles.push(txt.slice(0, 700));
      if (articles.length >= 30) break;
    }
    const links = [];
    const seenHref = new Set();
    for (const a of document.querySelectorAll('a[href]')) {
      if (!isVis(a)) continue;
      const href = a.href;
      if (!href || !/^https?:/i.test(href) || seenHref.has(href)) continue;
      const label = norm(a.innerText || a.getAttribute('aria-label') || '');
      if (label.length < 2) continue;
      seenHref.add(href);
      links.push({ text: label.slice(0, 100), href });
      if (links.length >= 40) break;
    }
    const raw = norm((root && root.innerText) || document.body?.innerText || '');
    return {
      title: document.title || '',
      url: location.href || '',
      text: raw.slice(0, ${Math.max(1000, Math.min(32000, Number(maxChars) || 16000))}),
      articles,
      links,
      scrollY: Math.round(window.scrollY || 0),
      scrollHeight: Math.round(document.documentElement?.scrollHeight || document.body?.scrollHeight || 0),
      innerHeight: Math.round(window.innerHeight || 0),
    };
  })()`;

  async function scroll(direction = 'down', amount = 800) {
    if (await extensionReady()) return extBridge.act({ action: 'scroll', direction, amount, target: 'current' });
    if (!(await ensure()) || !(await safe())) return null;
    const mag = Math.max(100, Math.min(4000, Number(amount) || 800));
    const dir = String(direction || 'down').toLowerCase();
    const dy = dir === 'up' ? -mag : dir === 'down' ? mag : 0;
    const dx = dir === 'left' ? -mag : dir === 'right' ? mag : 0;
    const r = await evaluate(`(() => { window.scrollBy(${dx}, ${dy}); return { scrollY: Math.round(window.scrollY || 0), scrollHeight: Math.round(document.documentElement?.scrollHeight || 0), innerHeight: Math.round(window.innerHeight || 0) }; })()`);
    return r && typeof r.scrollY === 'number' ? { ok: true, ...r } : null;
  }

  async function readPage({ target = null, frontTitle = '', browserHint = '', scrollToLoad = false, maxScrolls = 4, scrollDelayMs = 600, maxChars = 16000 } = {}) {
    if (await extensionReady()) return extBridge.readPage({ target, frontTitle, browserHint, scrollToLoad, maxScrolls, maxChars });
    let list = await targets();
    if (!list?.length) return null;
    if (target == null || ['', 'front', 'browser', 'current'].includes(target)) {
      const tabs = await listTabs({ frontTitle });
      const byId = new Map((tabs ?? []).map((t) => [t.id, t]));
      list = list.map((t) => ({ ...t, ...(byId.get(t.id) ?? {}) }));
    }
    const page = pickTarget(list, target);
    const conn = await connect(page);
    if (!conn) return null;
    const cap = Math.max(1000, Math.min(32000, Number(maxChars) || 16000));
    const first = await evaluate(PAGE_EXPR(cap));
    if (!first || conn !== socket || !allowedPageUrl(first.url || page.url)) return null;

    const mergedArticles = [...(first.articles ?? [])];
    const seenArticles = new Set(mergedArticles);
    const mergedLinks = [...(first.links ?? [])];
    const seenLinks = new Set(mergedLinks.map((l) => l.href));
    const chunks = first.text ? [first.text] : [];
    const seenLines = new Set(String(first.text ?? '').split('\n').map((l) => l.trim()).filter(Boolean));
    let scrolledSteps = 0;

    if (scrollToLoad && maxScrolls > 0) {
      const steps = Math.min(8, Math.max(1, maxScrolls | 0));
      let cur = first;
      let stale = 0;
      for (let i = 0; i < steps; i++) {
        if (cur.innerHeight && cur.scrollHeight && cur.scrollY + cur.innerHeight >= cur.scrollHeight - 24) break;
        const stepPx = Math.max(450, Math.round((cur.innerHeight || 800) * 0.85));
        const moved = await evaluate(`(() => { const before = window.scrollY; window.scrollBy(0, ${stepPx}); return window.scrollY !== before; })()`);
        if (!moved) break;
        scrolledSteps++;
        if (scrollDelayMs > 0) await new Promise((r) => setTimeout(r, scrollDelayMs));
        if (!(await safe())) break;
        const next = await evaluate(PAGE_EXPR(cap));
        if (!next) break;
        let added = 0;
        for (const a of next.articles ?? []) {
          if (!seenArticles.has(a)) { seenArticles.add(a); mergedArticles.push(a); added++; }
        }
        for (const l of next.links ?? []) {
          if (!seenLinks.has(l.href)) { seenLinks.add(l.href); mergedLinks.push(l); }
        }
        const extra = String(next.text ?? '').split('\n').map((l) => l.trim()).filter((l) => l && !seenLines.has(l));
        if (extra.length) {
          for (const l of extra) seenLines.add(l);
          chunks.push(extra.join('\n'));
          added += extra.length;
        }
        cur = next;
        stale = added === 0 ? stale + 1 : 0;
        if (stale >= 2) break;
        if (chunks.join('\n\n').length >= cap) break;
      }
    }

    const fullText = chunks.join('\n\n');
    return {
      id: page.id,
      title: first.title || page.title || '',
      url: first.url || page.url,
      text: fullText.slice(0, cap),
      articles: mergedArticles.slice(0, 40),
      links: mergedLinks.slice(0, 40),
      scrolledSteps,
      truncated: fullText.length > cap,
    };
  }

  async function listTabs({ frontTitle = '', browserHint = '' } = {}) {
    if (await extensionReady()) return extBridge.listTabs({ frontTitle, browserHint });
    const list = await targets();
    if (!list) return null;
    const front = titleKey(frontTitle);
    let matches = [];
    if (front) {
      matches = list.filter((t) => titleKey(t.title) === front);
      if (!matches.length) matches = list.filter((t) => {
        const key = titleKey(t.title);
        return key.includes(front) || front.includes(key);
      });
    }
    let active = matches.length === 1 ? matches[0] : null;
    if (!active) {
      const candidates = (matches.length ? matches : list).slice(0, 6);
      const seen = await Promise.all(candidates.map(probeTabVisible));
      active = candidates[seen.findIndex(Boolean)] ?? null;
    }
    return list.map(({ id, title, url }) => ({ id, title, url, active: active?.id === id }));
  }

  async function switchTab(idOrQuery, { frontTitle = '', browserHint = '' } = {}) {
    if (await extensionReady()) return extBridge.switchTab({ tabId: /^\d+$/.test(String(idOrQuery ?? '')) ? Number(idOrQuery) : undefined, query: idOrQuery, browserHint });
    const list = await targets();
    if (!list?.length) return null;
    const active = idOrQuery == null || ['', 'browser', 'front', 'current'].includes(idOrQuery) ? await listTabs({ frontTitle }) : null;
    const byId = new Map((active ?? []).map((t) => [t.id, t]));
    const tab = pickTarget(list.map((t) => ({ ...t, ...(byId.get(t.id) ?? {}) })), idOrQuery, { fallbackFirst: false });
    if (!tab) return null;
    const conn = await connect(tab);
    if (!conn) return null;
    await send('Page.bringToFront').catch(() => null);
    await send('Target.activateTarget', { targetId: tab.id }).catch(() => null);
    return { ok: true, id: tab.id, title: tab.title, url: tab.url };
  }

  async function closeTab(idOrMatch, { frontTitle = '', browserHint = '' } = {}) {
    if (await extensionReady()) return extBridge.closeTab({ tabId: /^\d+$/.test(String(idOrMatch ?? '')) ? Number(idOrMatch) : idOrMatch, browserHint });
    if (!idOrMatch) return { ok: false };
    const list = await targets();
    if (!list?.length) return { ok: false };
    const active = idOrMatch == null || ['', 'browser', 'front', 'current'].includes(idOrMatch) ? await listTabs({ frontTitle }) : null;
    const byId = new Map((active ?? []).map((t) => [t.id, t]));
    const tab = pickTarget(list.map((t) => ({ ...t, ...(byId.get(t.id) ?? {}) })), idOrMatch, { fallbackFirst: false });
    if (!tab) return { ok: false };
    const res = await get(`${cdpBase(portOf())}/json/close/${encodeURIComponent(tab.id)}`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res?.ok) return { ok: false };
    if (connectedTarget?.id === tab.id) drop();
    return { ok: true, id: tab.id, title: tab.title, url: tab.url };
  }

  async function enableDevtools() {
    if (devtoolsEnabled) return true;
    await Promise.all([
      send('Runtime.enable').catch(() => null),
      send('Log.enable').catch(() => null),
      send('Network.enable').catch(() => null),
    ]);
    devtoolsEnabled = true;
    return true;
  }

  async function inspectErrors({ limit = 25, includeWarnings = false, clear = false } = {}) {
    if (!(await ensure(null, { allowLocal: true }))) return null;
    await enableDevtools();
    const tab = { title: connectedTarget?.title ?? '', url: connectedTarget?.url ?? '' };
    const cap = Math.min(Math.max(1, Number(limit) || 25), MAX_DEVTOOLS_EVENTS);
    const filtered = includeWarnings ? devtoolsEvents : devtoolsEvents.filter((e) => e.level !== 'warning');
    const errors = filtered.slice(-cap);
    if (clear === true) devtoolsEvents = [];
    return { ok: true, tab, count: errors.length, errors };
  }

  async function act(params = {}) {
    if (await extensionReady()) {
      const next = { ...params };
      if (typeof next.id === 'number') {
        next.selector = next.selector ?? extensionSelOf(next.id);
        next.id = extensionIdOf(next.id);
      }
      return extBridge.act(next);
    }
    if (params.action === 'click') return click(params.selector ?? params.id);
    if (params.action === 'focus') return focus(params.selector ?? params.id);
    if (params.action === 'type') return type(params.selector ?? params.id, params.text ?? '');
    if (params.action === 'append') return append(params.selector ?? params.id, params.text ?? '');
    if (params.action === 'fill' || params.action === 'set') return fill(params.selector ?? params.id, params.text ?? '');
    if (params.action === 'choose') return choose(params.selector ?? params.id, params.text ?? '');
    if (params.action === 'press') return press(params.selector ?? params.id, params.key ?? params.text ?? 'Enter');
    if (params.action === 'scroll') return scroll(params.direction ?? 'down', params.amount ?? 640);
    return null;
  }

  async function openUrl({ url, active = true, browserHint = '' } = {}) {
    if (await extensionReady()) return extBridge.openUrl({ url, active, browserHint });
    return null;
  }

  // A stalled/closed socket rejects in-flight CDP calls; public methods stay null-returning so list_marks and
  // act_on_mark can fall back to UIA/OCR without special-casing a transport error.
  const guarded = (fn) => async (...args) => { try { return await fn(...args); } catch { return null; } };
  return {
    port: portOf, targets, interactive: guarded(interactive), click: guarded(click), focus: guarded(focus),
    type: guarded(type), append: guarded(append), fill: guarded(fill), choose: guarded(choose), press: guarded(press),
    readPage: guarded(readPage), scroll: guarded(scroll), listTabs: guarded(listTabs), switchTab: guarded(switchTab), closeTab: guarded(closeTab),
    inspectErrors: guarded(inspectErrors),
    close,
    /** Drop the socket and use the (possibly changed) port again, without retiring the bridge. */
    reset: () => { drop(); closed = false; disposed = false; selectorsById = new Map(); elementIdsById = new Map(); availableAt = -Infinity; },
    available,
    get mode() {
      const extension = !!extBridge && 'listening' in extBridge ? !!extBridge.connected : !!(extBridge?.connected || extensionCache);
      return extension ? 'extension' : (availableCache || socket ? 'cdp' : 'offline');
    },
    get bindError() { return extBridge?.bindError ?? null; },
    get hubId() { return extBridge?.hubId ?? null; },
    act, openUrl,
    get connected() { return !!socket; },
  };
}

export default createBrowserBridge;
