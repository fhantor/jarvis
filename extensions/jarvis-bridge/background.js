let socket = null;
let token = '';
let bridgePort = 17373;
let retryTimer = null;
let pingTimer = null;
let pongTimer = null;
let backoff = 500;
let connected = false;
let browser = 'Chromium';
let activeHubId = null;
let activeHubPid = null;
let lastPongAt = 0;
const PING_INTERVAL_MS = 10_000;
const PONG_TIMEOUT_MS = 5_000;

const internal = (url = '') => /^(?:chrome|brave|edge):\/\//i.test(String(url));
const allowedInternal = /^(?:brave|chrome|edge):\/\/(?:settings|extensions|downloads|history|bookmarks|version|apps|newtab)(?:[/?#]|$)/i;
const blockedInternal = /(passwords?|password[-_]?manager|autofill|payments?|creditcards?|cookies?|flags|internals|signin|sync-internals)\b/i;
const safeInternal = (url = '') => {
  const value = String(url);
  let decoded = value;
  for (let i = 0; i < 3; i++) {
    try {
      const next = decodeURIComponent(decoded);
      if (next === decoded) break;
      decoded = next;
    } catch { break; }
  }
  return allowedInternal.test(value) && !blockedInternal.test(value) && !blockedInternal.test(decoded);
};
const browserName = () => browser;
const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const stripBrowserSuffix = (s) => String(s ?? '')
  .replace(/\s[-–—]\s*(?:Brave|Google Chrome|Microsoft Edge|Chromium)\s*$/i, '')
  .trim();

async function detectBrowser() {
  try { if (await navigator.brave?.isBrave?.()) { browser = 'Brave'; return; } } catch {}
  browser = /Edg\//i.test(navigator.userAgent) ? 'Edge' : /Brave/i.test(navigator.userAgent) ? 'Brave' : /Chrome\//i.test(navigator.userAgent) ? 'Chrome' : 'Chromium';
}

async function settings() {
  const s = await chrome.storage.local.get({ token: '', port: 17373 });
  token = String(s.token || '').trim();
  bridgePort = Number(s.port) || 17373;
}

function scheduleConnect() {
  clearTimeout(retryTimer);
  retryTimer = setTimeout(() => { retryTimer = null; connect(); }, backoff);
  backoff = Math.min(5000, Math.max(500, backoff * 2));
}

function clearHeartbeat() {
  if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
  if (pongTimer) { clearTimeout(pongTimer); pongTimer = null; }
}

function resetHub() {
  connected = false;
  activeHubId = null;
  activeHubPid = null;
}

// One heartbeat per socket: a ping every PING_INTERVAL_MS, and its pong must come back inside PONG_TIMEOUT_MS or the
// socket is dead (the sidecar was killed or restarted) and we force a reconnect instead of showing a stale Connected.
function startHeartbeat(ws) {
  clearHeartbeat();
  pingTimer = setInterval(() => {
    if (socket !== ws || !ws || ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
      if (pongTimer) clearTimeout(pongTimer);
      pongTimer = setTimeout(() => {
        pongTimer = null;
        console.warn('[jarvis-bridge] PONG_TIMEOUT_MS exceeded; forcing reconnect');
        clearHeartbeat();
        resetHub();
        try { ws.close(4001, 'pong_timeout'); } catch {}
      }, PONG_TIMEOUT_MS);
    } catch {
      clearHeartbeat();
      resetHub();
      try { ws.close(); } catch {}
    }
  }, PING_INTERVAL_MS);
}

// welcome (older sidecars) and hello_ack (current handshake) carry the same hub identity; either one starts the call.
function acceptHub(ws, message) {
  if (socket !== ws) return;
  connected = true;
  activeHubId = message.hubId ? String(message.hubId) : activeHubId;
  activeHubPid = message.pid ?? activeHubPid;
  lastPongAt = Date.now();
  startHeartbeat(ws);
}

async function connect() {
  await settings();
  await detectBrowser();
  connected = false;
  activeHubId = null;
  activeHubPid = null;
  lastPongAt = 0;
  clearHeartbeat();
  if (!token) return;
  try { socket?.close(); } catch {}
  let ws;
  try {
    ws = new WebSocket(`ws://127.0.0.1:${bridgePort}/?token=${encodeURIComponent(token)}`);
    socket = ws;
  } catch { return scheduleConnect(); }
  ws.addEventListener('open', () => {
    if (socket !== ws) return;
    backoff = 500;
    ws.send(JSON.stringify({ type: 'hello', browser: browserName(), profileId: 'chromium-default', ua: navigator.userAgent }));
  });
  ws.addEventListener('message', async (ev) => {
    if (socket !== ws) return;
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    if ((m.type === 'welcome' || m.type === 'hello_ack') && m.hubId) {
      acceptHub(ws, m);
      return;
    }
    if (m.type === 'pong') {
      if (pongTimer) { clearTimeout(pongTimer); pongTimer = null; }
      // A pong from another hub means the sidecar restarted under us: drop this socket and reconnect cleanly.
      if (m.hubId && activeHubId && String(m.hubId) !== activeHubId) {
        clearHeartbeat();
        resetHub();
        try { ws.close(4001, 'hub_mismatch'); } catch {}
        return;
      }
      lastPongAt = Date.now();
      if (m.hubId) activeHubId = String(m.hubId);
      if (m.pid != null) activeHubPid = m.pid;
      connected = true;
      return;
    }
    if (m.id == null || !m.method) return;
    try {
      const result = await rpc(m.method, m.params ?? {});
      ws.send(JSON.stringify({ id: m.id, ok: true, result }));
    } catch (err) {
      ws.send(JSON.stringify({ id: m.id, ok: false, error: String(err?.message ?? err), code: err?.code ?? null }));
    }
  });
  ws.addEventListener('close', () => {
    if (socket !== ws) return;
    clearHeartbeat();
    resetHub();
    lastPongAt = 0;
    scheduleConnect();
  });
  ws.addEventListener('error', () => {
    if (socket !== ws) return;
    clearHeartbeat();
    resetHub();
    lastPongAt = 0;
  });
}

async function tabByTarget(target, preferActive = true) {
  const tabs = await chrome.tabs.query({});
  if (target != null && target !== '' && !['front', 'browser', 'current'].includes(String(target))) {
    const q = String(target).toLowerCase();
    const id = Number(target);
    return tabs.find((t) => t.id === id) || tabs.find((t) => `${t.title ?? ''} ${t.url ?? ''}`.toLowerCase().includes(q)) || null;
  }
  if (preferActive) {
    try {
      const win = await chrome.windows.getLastFocused({ populate: true });
      return win.tabs?.find((t) => t.active) || null;
    } catch {}
  }
  return tabs.find((t) => t.active) || tabs[0] || null;
}

async function listTabs(params = {}) {
  const [tabs, wins] = await Promise.all([chrome.tabs.query({}), chrome.windows.getAll({})]);
  const focusedWinId = wins.find((w) => w.focused)?.id ?? wins[0]?.id ?? null;
  const cleanFront = clean(stripBrowserSuffix(params.frontTitle)).toLowerCase();
  const frontMatchedTab = cleanFront
    ? tabs.find((t) => clean(stripBrowserSuffix(t.title)).toLowerCase() === cleanFront)
      ?? tabs.find((t) => cleanFront.length >= 4 && clean(stripBrowserSuffix(t.title)).toLowerCase().includes(cleanFront))
    : null;
  return tabs.filter((t) => !internal(t.url) || safeInternal(t.url)).map((t) => ({
    id: t.id,
    title: t.title ?? '',
    url: t.url ?? '',
    windowId: t.windowId,
    browser: browserName(),
    active: frontMatchedTab
      ? t.id === frontMatchedTab.id
      : Boolean(t.active && (focusedWinId == null || t.windowId === focusedWinId)),
  }));
}

async function execute(tab, func, args = []) {
  if (!tab?.id) throw new Error('No matching browser tab');
  if (internal(tab.url)) throw Object.assign(new Error('Internal browser page — DOM scripting restricted by browser'), { code: 'internal_page' });
  const out = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func, args });
  return out[0]?.result;
}

async function readPage(params = {}) {
  const t = await tabByTarget(params.target);
  if (!t) throw new Error('No matching browser tab');
  if (internal(t.url)) {
    if (!safeInternal(t.url)) throw Object.assign(new Error('Sensitive browser settings page is blocked'), { code: 'internal_blocked' });
    return { title: t.title ?? '', url: t.url ?? '', text: '(Internal browser page — DOM scripting restricted by browser)', links: [], truncated: false };
  }
  return execute(t, async (cap, scrollToLoad, maxScrolls) => {
    const cleanText = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
    const steps = scrollToLoad ? Math.min(Math.max(1, Number(maxScrolls) || 3), 8) : 0;
    for (let i = 0; i < steps; i++) {
      const previousY = window.scrollY;
      window.scrollBy(0, Math.round(window.innerHeight * 0.85));
      await new Promise((resolve) => setTimeout(resolve, 350));
      if (window.scrollY === previousY) break;
    }
    const text = String(document.body?.innerText ?? '');
    return {
      title: document.title, url: location.href,
      text: text.slice(0, cap),
      links: [...document.links].slice(0, 80).map((a) => ({ text: cleanText(a.innerText || a.getAttribute('aria-label') || ''), href: a.href })).filter((a) => a.text || a.href),
      truncated: text.length > cap,
      scrollY: Math.round(window.scrollY || 0),
      scrollHeight: Math.round(document.documentElement?.scrollHeight || document.body?.scrollHeight || 0),
    };
  }, [Math.max(1000, Math.min(18000, Number(params.maxChars) || 18000)), !!params.scrollToLoad, params.maxScrolls]);
}

async function interactive(params = {}) {
  const t = await tabByTarget(params.target);
  if (!t) throw new Error('No matching browser tab');
  if (internal(t.url)) {
    if (!safeInternal(t.url)) throw Object.assign(new Error('Sensitive browser settings page is blocked'), { code: 'internal_blocked' });
    return { id: String(t.id), title: t.title ?? '', url: t.url ?? '', dpr: 1, offset: [0, 0], viewport: [0, 0], elements: [] };
  }
  const data = await execute(t, () => {
    const MAX_CONTROLS = 160;
    const INTERACTIVE_SELECTOR = [
      'a[href]', 'button', 'input:not([type="hidden"])', 'textarea', 'select', 'summary',
      '[role="button"]', '[role="link"]', '[role="tab"]', '[role="menuitem"]', '[role="switch"]',
      '[role="checkbox"]', '[role="radio"]', '[role="option"]', '[role="combobox"]',
      '[contenteditable="true"]', '[contenteditable=""]', '[contenteditable="plaintext-only"]',
      '[role="textbox"]', '.cm-content', '.monaco-editor textarea.inputarea',
      '[tabindex]:not([tabindex="-1"])',
    ].join(',');
    const registry = (window.__jarvisElemRegistry = new Map());
    let seq = 0;
    const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
    const isSensitiveInput = (el) => {
      if (el.tagName !== 'INPUT') return false;
      const type = String(el.getAttribute('type') || el.type || '').toLowerCase();
      const autocomplete = String(el.getAttribute('autocomplete') || '').toLowerCase();
      return type === 'password' || /(?:^|\s)(?:current-password|new-password|one-time-code|cc-[a-z-]+)(?:\s|$)/.test(autocomplete);
    };
    const accessibleName = (el) => {
      const aria = clean(el.getAttribute('aria-label'));
      if (aria) return aria.slice(0, 120);
      const labelledBy = clean(el.getAttribute('aria-labelledby'));
      if (labelledBy) {
        const root = el.getRootNode?.() || document;
        const text = labelledBy.split(/\s+/).map((id) => clean(root.getElementById?.(id)?.innerText || document.getElementById(id)?.innerText || '')).filter(Boolean).join(' ');
        if (text) return text.slice(0, 120);
      }
      const own = clean(el.innerText || el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('alt'));
      if (own) return own.slice(0, 120);
      return isSensitiveInput(el) ? '' : clean(el.value).slice(0, 120);
    };
    const roleOf = (el) => {
      const explicit = clean(el.getAttribute('role'));
      if (explicit) return explicit;
      if (el.tagName === 'A') return 'link';
      if (el.tagName === 'BUTTON' || el.tagName === 'SUMMARY') return 'button';
      if (el.tagName === 'SELECT') return 'combobox';
      if (el.tagName === 'TEXTAREA') return 'textbox';
      if (el.tagName === 'INPUT') {
        const type = String(el.type || 'text').toLowerCase();
        if (type === 'checkbox' || type === 'radio') return type;
        if (type === 'submit' || type === 'button' || type === 'reset') return 'button';
        return 'textbox';
      }
      return el.tagName.toLowerCase();
    };
    const stateOf = (el) => {
      const state = {};
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') state.disabled = true;
      if (typeof el.checked === 'boolean' && (el.type === 'checkbox' || el.type === 'radio')) state.checked = el.checked;
      for (const [attr, key] of [['aria-checked', 'checked'], ['aria-expanded', 'expanded'], ['aria-selected', 'selected'], ['aria-pressed', 'pressed']]) {
        const value = el.getAttribute(attr);
        if (value === 'true' || value === 'false') state[key] = value === 'true';
      }
      if (!isSensitiveInput(el) && ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName)) {
        const value = clean(el.value);
        if (value) state.value = value.slice(0, 60);
      }
      return state;
    };
    const visible = (el, doc) => {
      const style = doc.defaultView?.getComputedStyle(el);
      if (!style || style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
      const rect = el.getBoundingClientRect();
      const width = doc.documentElement?.clientWidth || doc.defaultView?.innerWidth || 0;
      const height = doc.documentElement?.clientHeight || doc.defaultView?.innerHeight || 0;
      return rect.width >= 4 && rect.height >= 4 && rect.right > 0 && rect.bottom > 0 && rect.left < width && rect.top < height;
    };
    const topmostAtPoint = (el, doc, x, y) => {
      const hits = doc.elementsFromPoint ? doc.elementsFromPoint(x, y) : [doc.elementFromPoint(x, y)];
      const top = hits?.find(Boolean);
      if (!top) return false;
      if (top === el || el.contains(top) || top.contains(el)) return true;
      let root = el.getRootNode?.();
      while (root?.host) {
        if (top === root.host || top.contains(root.host)) return true;
        root = root.host.getRootNode?.();
      }
      return false;
    };
    const dpr = window.devicePixelRatio || 1;
    const chromeTop = Math.max(0, Math.round(window.outerHeight - window.innerHeight));
    const chromeLeft = Math.max(0, Math.round((window.outerWidth - window.innerWidth) / 2));
    const rawX = window.screenX || window.screenLeft || 0;
    const rawY = window.screenY || window.screenTop || 0;
    const availLeft = window.screen?.availLeft || 0;
    const availTop = window.screen?.availTop || 0;
    const screenWidth = window.screen?.width || 0;
    const screenHeight = window.screen?.height || 0;
    const screenX = availLeft && rawX >= 0 && (!screenWidth || (rawX < screenWidth && !(rawX >= availLeft && rawX < availLeft + screenWidth))) ? availLeft + rawX : rawX;
    const screenY = availTop && rawY >= 0 && (!screenHeight || (rawY < screenHeight && !(rawY >= availTop && rawY < availTop + screenHeight))) ? availTop + rawY : rawY;
    const results = [];
    const seen = new WeakSet();
    const walkedRoots = new WeakSet();
    const walk = (root, doc, offsetX = 0, offsetY = 0, depth = 0) => {
      if (!root || depth > 6 || results.length >= MAX_CONTROLS || walkedRoots.has(root)) return;
      walkedRoots.add(root);
      for (const el of root.querySelectorAll?.(INTERACTIVE_SELECTOR) || []) {
        if (results.length >= MAX_CONTROLS) break;
        if (seen.has(el)) continue;
        // Monaco's real textarea is a 1x1, opacity-0 input under the rendered .view-lines: judge and measure its
        // editor container instead (the textarea stays the registry/typing target) and relax the topmost test to it.
        const monacoInput = el.matches?.('.monaco-editor textarea.inputarea');
        const box = monacoInput ? el.closest('.monaco-editor') : el;
        if (!box || !visible(box, doc)) continue;
        seen.add(el);
        const rect = box.getBoundingClientRect();
        if (!topmostAtPoint(box, doc, rect.left + rect.width / 2, rect.top + rect.height / 2)) continue;
        const id = `j${++seq}`;
        registry.set(id, el);
        try { el.setAttribute('data-jarvis-id', id); } catch {}
        const vpX = Math.round(offsetX + rect.left);
        const vpY = Math.round(offsetY + rect.top);
        const w = Math.round(rect.width);
        const h = Math.round(rect.height);
        const name = accessibleName(el);
        results.push({
          id, tag: el.tagName.toLowerCase(), role: roleOf(el), name, label: name,
          state: stateOf(el), sensitive: isSensitiveInput(el),
          bounds: {
            x: Math.round(screenX + chromeLeft + vpX), y: Math.round(screenY + chromeTop + vpY), w, h,
            vpX, vpY, dpr,
          },
          cssBounds: [vpX, vpY, w, h], selector: `[data-jarvis-id="${id}"]`,
        });
      }
      for (const el of root.querySelectorAll?.('*') || []) {
        if (results.length >= MAX_CONTROLS) break;
        if (el.shadowRoot) walk(el.shadowRoot, doc, offsetX, offsetY, depth + 1);
        if (el.tagName === 'IFRAME') {
          try {
            const frameDoc = el.contentDocument;
            if (frameDoc?.body) {
              const frameRect = el.getBoundingClientRect();
              walk(frameDoc, frameDoc, offsetX + frameRect.left, offsetY + frameRect.top, depth + 1);
            }
          } catch { /* cross-origin iframe */ }
        }
      }
    };
    walk(document, document);
    return {
      ok: true, title: document.title, url: location.href, dpr, chromeTop, chromeLeft,
      offset: [screenX, screenY], screenOrigin: [availLeft, availTop],
      viewport: [innerWidth, innerHeight], controls: results,
    };
  });
  const controls = Array.isArray(data?.controls) ? data.controls : Array.isArray(data?.elements) ? data.elements : [];
  return { ...(data ?? {}), id: String(t.id), title: data?.title || t.title || '', url: data?.url || t.url || '', controls, elements: controls };
}

async function act(params = {}) {
  const t = await tabByTarget(params.target);
  if (!t) throw new Error('No matching browser tab');
  return execute(t, async (p) => {
    const cleanText = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const registry = window.__jarvisElemRegistry instanceof Map ? window.__jarvisElemRegistry : (window.__jarvisElemRegistry = new Map());
    const deepQuery = (selector) => {
      const roots = [document], seenRoots = new WeakSet();
      while (roots.length) {
        const root = roots.shift();
        if (!root || seenRoots.has(root)) continue;
        seenRoots.add(root);
        try {
          const found = root.querySelector?.(selector);
          if (found) return found;
        } catch {}
        for (const el of root.querySelectorAll?.('*') || []) {
          if (el.shadowRoot) roots.push(el.shadowRoot);
          if (el.tagName === 'IFRAME') {
            try { if (el.contentDocument?.body) roots.push(el.contentDocument); } catch {}
          }
        }
      }
      return null;
    };
    // Read what a field or editor currently shows: value is the only truth for input/textarea controls, while
    // innerText keeps the line breaks that contenteditable and rich editors (CodeMirror, ProseMirror) render.
    const readElementText = (element) => {
      if (!element) return '';
      if (element.tagName === 'INPUT' || element.tagName === 'TEXTAREA') {
        // Monaco's real textarea is cleared as soon as it consumes the input: read the rendered editor lines instead
        // so a write can be verified (falls back to the textarea when there is no rendered text yet).
        if (element.matches?.('.monaco-editor textarea.inputarea')) {
          const rendered = String(element.closest('.monaco-editor')?.querySelector('.view-lines')?.innerText ?? '').trim();
          if (rendered) return rendered;
        }
        return String(element.value ?? '');
      }
      return String(element.innerText ?? element.textContent ?? '');
    };
    // Editors normalize line breaks (Monaco strips leading blank lines, browsers collapse doubles): compare on a
    // whitespace-normalized read-back so a correctly typed write is not reported as unverified.
    const normText = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
    // The write guardrail: only a real text target may be clicked/focused for typing. Links, buttons and other
    // non-editable controls are never blind-clicked here.
    const isEditableTarget = (element) => {
      if (!element) return false;
      if (element.tagName === 'INPUT') {
        const type = String(element.getAttribute('type') || element.type || 'text').toLowerCase();
        return !['checkbox', 'radio', 'submit', 'button', 'reset', 'file', 'range', 'color'].includes(type);
      }
      if (element.tagName === 'TEXTAREA') return true;
      if (element.isContentEditable) return true;
      return element.getAttribute?.('role') === 'textbox';
    };
    const clickCenter = (element) => {
      const doc = element.ownerDocument || document;
      const view = doc.defaultView || window;
      const rect = element.getBoundingClientRect();
      const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
      const common = { bubbles: true, cancelable: true, composed: true, view, button: 0, clientX: x, clientY: y };
      if (typeof view.PointerEvent === 'function') {
        element.dispatchEvent(new view.PointerEvent('pointerdown', { ...common, buttons: 1, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
      }
      element.dispatchEvent(new view.MouseEvent('mousedown', { ...common, buttons: 1 }));
      if (typeof view.PointerEvent === 'function') {
        element.dispatchEvent(new view.PointerEvent('pointerup', { ...common, buttons: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
      }
      element.dispatchEvent(new view.MouseEvent('mouseup', { ...common, buttons: 0 }));
      element.dispatchEvent(new view.MouseEvent('click', { ...common, detail: 1 }));
    };
    const prepareWriteTarget = (element) => {
      try { element.scrollIntoView?.({ block: 'center', inline: 'nearest', behavior: 'instant' }); } catch { try { element.scrollIntoView?.(); } catch {} }
      element.focus?.({ preventScroll: true });
      // Some custom text widgets only start accepting input after a real click; a plain focus() works for inputs,
      // textareas and contenteditable, so the click is skipped there by the activeElement check.
      const doc = element.ownerDocument || document;
      if (doc.activeElement !== element && isEditableTarget(element)) {
        clickCenter(element);
        element.focus?.({ preventScroll: true });
      }
    };
    const fireWriteEvents = (element, text) => {
      const view = element.ownerDocument?.defaultView || window;
      const fire = (event) => { try { element.dispatchEvent(event); } catch {} };
      try { fire(new (view.InputEvent || InputEvent)('input', { bubbles: true, inputType: 'insertText', data: text })); }
      catch { fire(new Event('input', { bubbles: true })); }
      fire(new Event('change', { bubbles: true }));
    };
    // Input/textarea writes go through the native prototype setter so React/Vue controlled fields see a user-like
    // change: type replaces the current selection, append inserts at the end, fill/set replaces the whole value.
    const setControlText = (element, action, text) => {
      const view = element.ownerDocument?.defaultView || window;
      const current = String(element.value ?? '');
      const start = Number.isInteger(element.selectionStart) ? element.selectionStart : current.length;
      const end = Number.isInteger(element.selectionEnd) ? element.selectionEnd : current.length;
      const next = action === 'append' ? `${current}${text}`
        : action === 'type' ? `${current.slice(0, start)}${text}${current.slice(end)}`
          : text;
      const caret = action === 'type' ? start + text.length : next.length;
      const proto = element.tagName === 'TEXTAREA' ? view.HTMLTextAreaElement?.prototype : view.HTMLInputElement?.prototype;
      const setter = proto ? Object.getOwnPropertyDescriptor(proto, 'value')?.set : null;
      if (setter) setter.call(element, next); else element.value = next;
      try { element.setSelectionRange?.(caret, caret); } catch {}
      fireWriteEvents(element, text);
    };
    // Rich editors keep their state in the DOM and in a framework model. execCommand('insertText') is the path
    // Chrome routes through beforeinput/input, so newlines survive and CodeMirror/ProseMirror/Monaco update; a
    // Range/TextNode insert (never textContent flattening) is only the fallback when that reports no change.
    const setRichText = (element, action, text, beforeText) => {
      const value = String(text ?? '');
      const doc = element.ownerDocument || document;
      const view = doc.defaultView || window;
      const selection = view.getSelection?.();
      const placeSelection = () => {
        const range = doc.createRange();
        if (action === 'append') { range.selectNodeContents(element); range.collapse(false); }
        else if (action === 'type') {
          const existing = selection?.rangeCount ? selection.getRangeAt(0) : null;
          if (existing && (element.contains(existing.commonAncestorContainer) || existing.commonAncestorContainer === element)) {
            range.setStart(existing.startContainer, existing.startOffset);
            range.setEnd(existing.endContainer, existing.endOffset);
          } else { range.selectNodeContents(element); range.collapse(false); }
        } else range.selectNodeContents(element);
        if (selection) { selection.removeAllRanges(); selection.addRange(range); }
        return range;
      };
      let range = placeSelection();
      let inserted = false;
      if (value) { try { inserted = doc.execCommand('insertText', false, value) === true; } catch { inserted = false; } }
      else { try { range.deleteContents(); } catch {} }
      if (value && (!inserted || readElementText(element) === beforeText)) {
        // Re-derive the insertion point: a rejected execCommand can leave the old selection in place.
        range = placeSelection();
        try { range.deleteContents(); } catch {}
        const nodes = [];
        for (const [index, line] of value.split(/\r?\n/).entries()) {
          if (index > 0) nodes.push(doc.createElement('br'));
          if (line) nodes.push(doc.createTextNode(line));
        }
        if (nodes.length) {
          const fragment = doc.createDocumentFragment();
          for (const node of nodes) fragment.appendChild(node);
          const last = fragment.lastChild;
          range.insertNode(fragment);
          try {
            const after = doc.createRange();
            after.setStartAfter(last); after.collapse(true);
            selection?.removeAllRanges(); selection?.addRange(after);
          } catch {}
        }
      }
      fireWriteEvents(element, value);
    };
    const setElementText = (element, action, text, beforeText) => {
      const write = action === 'set' ? 'fill' : action;
      if (element.tagName === 'INPUT' || element.tagName === 'TEXTAREA') setControlText(element, write, text);
      else setRichText(element, write, text, beforeText);
    };
    const selectorId = String(p.selector ?? '').match(/data-jarvis-id=["']([^"']+)["']/)?.[1];
    const registryId = p.id ?? p.elementId ?? selectorId;
    let el = registryId != null ? registry.get(String(registryId)) : null;
    if (!el && p.selector) el = deepQuery(p.selector);
    if (!el && Number.isFinite(p.x) && Number.isFinite(p.y)) el = document.elementFromPoint(p.x, p.y);
    const beforeUrl = location.href;
    const beforeTitle = document.title;
    const beforeActive = el?.ownerDocument?.activeElement ?? document.activeElement;
    const beforeScroll = Math.round(window.scrollY || 0);
    let mutationCount = 0;
    let lastMutationAt = 0;
    const Observer = el?.ownerDocument?.defaultView?.MutationObserver || MutationObserver;
    const observer = new Observer((records) => {
      mutationCount += records.length;
      lastMutationAt = performance.now();
    });
    const observed = new WeakSet();
    const observeRoot = (node) => {
      const target = node?.nodeType === 9 ? node.documentElement : node;
      if (!target || observed.has(target)) return;
      observed.add(target);
      observer.observe(target, {
        childList: true, subtree: true, attributes: true,
        attributeFilter: ['aria-expanded', 'aria-selected', 'aria-checked', 'open', 'class', 'hidden'],
      });
    };
    observeRoot(document.documentElement);
    if (el) observeRoot(el.getRootNode?.());
    const visibleDialogs = (doc) => [...(doc.querySelectorAll?.('[role="dialog"],[role="menu"],[role="listbox"],dialog[open]') || [])].filter((node) => {
      const style = doc.defaultView?.getComputedStyle(node);
      const rect = node.getBoundingClientRect?.();
      return style && style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) > 0 && rect?.width > 1 && rect?.height > 1;
    }).length;
    const dialogDoc = el?.ownerDocument ?? document;
    const dialogsBefore = visibleDialogs(dialogDoc);
    // `write` marks a type/append/fill turn: it is verified from the field's own read-back, never from a synthetic
    // mutation count, so a write that inserted nothing reports noChange instead of a fake DOM update.
    const finishDiff = async (write = null) => {
      const started = performance.now();
      await sleep(250);
      while (performance.now() - started < 400 && mutationCount > 0 && performance.now() - lastMutationAt < 80) await sleep(25);
      observer.disconnect();
      const active = el?.ownerDocument?.activeElement ?? document.activeElement;
      const scrollY = Math.round(window.scrollY || 0);
      const dialogsAfter = visibleDialogs(dialogDoc);
      const urlChanged = location.href !== beforeUrl;
      const titleChanged = document.title !== beforeTitle;
      const focusChanged = active !== beforeActive;
      const scrollChanged = scrollY !== beforeScroll;
      const addedDialogs = Math.max(0, dialogsAfter - dialogsBefore);
      let readback = '';
      let verified = true;
      if (write) {
        const afterText = readElementText(el);
        const desiredText = String(write.desiredText ?? '');
        const expectedSnippet = String(write.expectedSnippet ?? '');
        const normAfter = normText(afterText);
        const normExpected = normText(expectedSnippet).slice(0, 40);
        const fillLike = write.action === 'fill' || write.action === 'set';
        // fill may legitimately be empty (clearing a field) or already hold exactly the wanted text; type/append must
        // actually add the dictated text, compared normalized so editor line-break normalization cannot fail it.
        verified = fillLike
          ? (normAfter === normText(desiredText) || (afterText !== write.beforeText && (!normExpected || normAfter.includes(normExpected))))
          : (afterText !== write.beforeText && (!normExpected || normAfter.includes(normExpected)));
        readback = afterText.slice(-160);
      }
      return {
        ok: verified,
        ...(write ? { verified, mutationCount: verified ? Math.max(1, mutationCount) : mutationCount, noChange: !verified, readback } : {}),
        scrollY, scrollHeight: Math.round(document.documentElement?.scrollHeight || 0), scrollChanged,
        diff: {
          urlChanged, url: location.href, titleChanged, title: document.title,
          focusChanged, focusedTag: active?.tagName?.toLowerCase() ?? null,
          addedDialogs, mutationCount,
          noChange: !urlChanged && !titleChanged && mutationCount === 0 && !focusChanged && addedDialogs === 0 && !scrollChanged,
        },
      };
    };
    if (p.action === 'scroll') {
      const mag = Math.max(100, Math.min(4000, Number(p.amount) || 640));
      const dir = String(p.direction || 'down').toLowerCase();
      window.scrollBy(dir === 'left' ? -mag : dir === 'right' ? mag : 0, dir === 'up' ? -mag : dir === 'down' ? mag : 0);
      return finishDiff();
    }
    if (!el) {
      observer.disconnect();
      return { ok: false, error: 'Target control is gone; refresh marks.', diff: { noChange: true, urlChanged: false, titleChanged: false, focusChanged: false, addedDialogs: 0, mutationCount: 0 } };
    }
    try { el.scrollIntoView?.({ block: 'center', inline: 'nearest', behavior: 'instant' }); } catch { try { el.scrollIntoView?.(); } catch {} }
    await sleep(50);
    if (p.action === 'focus') {
      el.focus?.();
      return finishDiff();
    }
    if (p.action === 'press') {
      el.focus?.();
      const key = String(p.text || 'Enter');
      const view = el.ownerDocument?.defaultView || window;
      for (const type of ['keydown', 'keypress', 'keyup']) el.dispatchEvent(new view.KeyboardEvent(type, { key, bubbles: true, cancelable: true, composed: true }));
      return finishDiff();
    }
    const WRITE_ACTIONS = ['type', 'append', 'fill', 'set'];
    if (WRITE_ACTIONS.includes(p.action)) {
      // Never type into a link or a button: a non-text target fails honestly instead of mutating its DOM.
      if (!isEditableTarget(el)) {
        observer.disconnect();
        return { ok: false, verified: false, noChange: true, error: 'Target is not an editable text field; refresh marks.', diff: { noChange: true, urlChanged: false, titleChanged: false, focusChanged: false, addedDialogs: 0, mutationCount: 0 } };
      }
      prepareWriteTarget(el);
      const beforeText = readElementText(el);
      const desiredText = String(p.text ?? '');
      const expectedSnippet = p.action === 'fill' || p.action === 'set' ? '' : desiredText;
      setElementText(el, p.action, desiredText, beforeText);
      return finishDiff({ action: p.action, beforeText, expectedSnippet, desiredText });
    }
    if (p.action === 'choose') {
      const wanted = String(p.text ?? '');
      if (el.tagName === 'SELECT') {
        const option = [...el.options].find((x) => cleanText(x.textContent) === wanted || x.value === wanted);
        if (!option) { observer.disconnect(); return { ok: false, error: 'Option not found', diff: { noChange: true } }; }
        el.value = option.value;
      } else {
        const optionRoot = el.getRootNode?.() || document;
        const option = [...(optionRoot.querySelectorAll?.('[role="option"],option') || [])].find((x) => cleanText(x.textContent) === wanted);
        if (!option) { observer.disconnect(); return { ok: false, error: 'Option not found', diff: { noChange: true } }; }
        option.click?.();
      }
      el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      const rect = el.getBoundingClientRect();
      const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
      const view = el.ownerDocument?.defaultView || window;
      const common = { bubbles: true, cancelable: true, composed: true, view, button: 0, clientX: x, clientY: y };
      el.focus?.({ preventScroll: true });
      if (typeof view.PointerEvent === 'function') {
        el.dispatchEvent(new view.PointerEvent('pointerdown', { ...common, buttons: 1, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
      }
      el.dispatchEvent(new view.MouseEvent('mousedown', { ...common, buttons: 1 }));
      if (typeof view.PointerEvent === 'function') {
        el.dispatchEvent(new view.PointerEvent('pointerup', { ...common, buttons: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
      }
      el.dispatchEvent(new view.MouseEvent('mouseup', { ...common, buttons: 0 }));
      el.dispatchEvent(new view.MouseEvent('click', { ...common, detail: 1 }));
    }
    return finishDiff();
  }, [params]);
}

async function rpc(method, params) {
  switch (method) {
    case 'listTabs': return listTabs(params);
    case 'readPage': return readPage(params);
    case 'interactive': return interactive(params);
    case 'act': return act(params);
    case 'switchTab': {
      const t = await tabByTarget(params.tabId ?? params.query, false);
      if (!t) throw new Error('No matching tab');
      if (internal(t.url) && !safeInternal(t.url)) throw Object.assign(new Error('Sensitive browser settings page is blocked'), { code: 'internal_blocked' });
      await chrome.tabs.update(t.id, { active: true }); await chrome.windows.update(t.windowId, { focused: true });
      return { ok: true, id: t.id, title: t.title ?? '', url: t.url ?? '' };
    }
    case 'closeTab': {
      const t = await tabByTarget(params.tabId, false); if (!t) throw new Error('No matching tab');
      if (internal(t.url) && !safeInternal(t.url)) throw Object.assign(new Error('Sensitive browser settings page is blocked'), { code: 'internal_blocked' });
      const info = await chrome.tabs.get(t.id).catch(() => null);
      await chrome.tabs.remove(t.id);
      return { ok: true, id: t.id, title: info?.title ?? t.title ?? '', url: info?.url ?? t.url ?? '' };
    }
    case 'openUrl': {
      const url = String(params.url ?? '');
      let protocol = '';
      try { protocol = new URL(url).protocol; } catch {}
      if (!['http:', 'https:', 'mailto:'].includes(protocol) && !safeInternal(url)) throw new Error('That URL is blocked');
      const t = await chrome.tabs.create({ url, active: params.active !== false }); return { ok: true, id: t.id, url: t.url ?? '' };
    }
    default: throw new Error(`Unknown bridge method ${method}`);
  }
}

chrome.alarms.create('jarvis-keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name !== 'jarvis-keepalive') return;
  const stale = connected && lastPongAt && Date.now() - lastPongAt > PING_INTERVAL_MS + PONG_TIMEOUT_MS * 2;
  if (!connected || stale) connect();
});
chrome.storage.onChanged.addListener((changes, area) => { if (area === 'local' && (changes.token || changes.port)) { backoff = 500; connect(); } });
chrome.runtime.onMessage.addListener((m, _sender, respond) => { if (m?.type === 'jarvis-status') respond({ connected, browser: browserName(), port: bridgePort, hubId: activeHubId, pid: activeHubPid, lastPongAt }); });
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
connect();
