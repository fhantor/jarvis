let socket = null;
let token = '';
let bridgePort = 17373;
let retryTimer = null;
let pingTimer = null;
let backoff = 1000;
let connected = false;
let browser = 'Chromium';
let hubId = null;
let sidecarPid = null;
let lastPongAt = 0;
const PONG_TIMEOUT_MS = 45_000;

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
  backoff = Math.min(15_000, Math.max(1000, backoff * 2));
}

async function connect() {
  await settings();
  await detectBrowser();
  connected = false;
  hubId = null;
  sidecarPid = null;
  lastPongAt = 0;
  if (!token) return;
  try { socket?.close(); } catch {}
  let ws;
  try {
    ws = new WebSocket(`ws://127.0.0.1:${bridgePort}/?token=${encodeURIComponent(token)}`);
    socket = ws;
  } catch { return scheduleConnect(); }
  ws.addEventListener('open', () => {
    if (socket !== ws) return;
    backoff = 1000;
    ws.send(JSON.stringify({ type: 'hello', browser: browserName(), profileId: 'chromium-default', ua: navigator.userAgent }));
    clearInterval(pingTimer);
    lastPongAt = Date.now();
    pingTimer = setInterval(() => {
      if (socket !== ws) return;
      if (lastPongAt && Date.now() - lastPongAt > PONG_TIMEOUT_MS) {
        connected = false;
        hubId = null;
        sidecarPid = null;
        try { ws.close(); } catch {}
        return;
      }
      try { ws.send(JSON.stringify({ type: 'ping' })); }
      catch { try { ws.close(); } catch {} }
    }, 15_000);
  });
  ws.addEventListener('message', async (ev) => {
    if (socket !== ws) return;
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    if (m.type === 'welcome' && m.hubId) {
      connected = true;
      hubId = String(m.hubId);
      sidecarPid = m.pid ?? null;
      lastPongAt = Date.now();
      return;
    }
    if (m.type === 'pong') {
      if (hubId && m.hubId && String(m.hubId) !== hubId) {
        connected = false;
        hubId = null;
        sidecarPid = null;
        try { ws.close(); } catch {}
        return;
      }
      lastPongAt = Date.now();
      if (m.hubId) hubId = String(m.hubId);
      if (m.pid) sidecarPid = m.pid;
      if (hubId || m.hubId) connected = true;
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
    connected = false;
    hubId = null;
    sidecarPid = null;
    lastPongAt = 0;
    clearInterval(pingTimer); pingTimer = null;
    scheduleConnect();
  });
  ws.addEventListener('error', () => {
    if (socket !== ws) return;
    connected = false;
    hubId = null;
    sidecarPid = null;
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
      '[contenteditable="true"]', '[tabindex]:not([tabindex="-1"])',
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
        if (seen.has(el) || !visible(el, doc)) continue;
        seen.add(el);
        const rect = el.getBoundingClientRect();
        if (!topmostAtPoint(el, doc, rect.left + rect.width / 2, rect.top + rect.height / 2)) continue;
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
    const setElementText = (element, value) => {
      element.focus();
      const text = String(value ?? '');
      const doc = element.ownerDocument || document;
      const view = doc.defaultView || window;
      if (element.isContentEditable) {
        const selection = view.getSelection();
        const range = doc.createRange();
        range.selectNodeContents(element);
        if (selection) {
          selection.removeAllRanges();
          selection.addRange(range);
        }
        if (!selection || !doc.execCommand?.('insertText', false, text)) element.textContent = text;
        element.dispatchEvent(new (view.InputEvent || InputEvent)('input', { bubbles: true, data: text, inputType: 'insertText' }));
        return;
      }
      const proto = element.tagName === 'TEXTAREA' ? view.HTMLTextAreaElement.prototype : view.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(element, text);
      else element.value = text;
      element.dispatchEvent(new Event('input', { bubbles: true }));
      element.dispatchEvent(new Event('change', { bubbles: true }));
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
    let manualMutation = false;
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
    const finishDiff = async () => {
      const started = performance.now();
      await sleep(250);
      while (performance.now() - started < 400 && mutationCount > 0 && performance.now() - lastMutationAt < 80) await sleep(25);
      observer.disconnect();
      const active = el?.ownerDocument?.activeElement ?? document.activeElement;
      const scrollY = Math.round(window.scrollY || 0);
      const dialogsAfter = visibleDialogs(dialogDoc);
      if (manualMutation) mutationCount = Math.max(1, mutationCount);
      const urlChanged = location.href !== beforeUrl;
      const titleChanged = document.title !== beforeTitle;
      const focusChanged = active !== beforeActive;
      const scrollChanged = scrollY !== beforeScroll;
      const addedDialogs = Math.max(0, dialogsAfter - dialogsBefore);
      return {
        ok: true,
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
      manualMutation = true;
      return finishDiff();
    }
    if (p.action === 'press') {
      el.focus?.();
      const key = String(p.text || 'Enter');
      const view = el.ownerDocument?.defaultView || window;
      for (const type of ['keydown', 'keypress', 'keyup']) el.dispatchEvent(new view.KeyboardEvent(type, { key, bubbles: true, cancelable: true, composed: true }));
      return finishDiff();
    }
    if (p.action === 'type') {
      setElementText(el, `${el.isContentEditable ? el.textContent ?? '' : el.value ?? ''}${String(p.text ?? '')}`);
      manualMutation = true;
    } else if (p.action === 'fill' || p.action === 'set') {
      setElementText(el, p.text ?? '');
      manualMutation = true;
    } else if (p.action === 'choose') {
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
      manualMutation = true;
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
  const stale = connected && lastPongAt && Date.now() - lastPongAt > PONG_TIMEOUT_MS;
  if (!connected || stale) connect();
});
chrome.storage.onChanged.addListener((changes, area) => { if (area === 'local' && (changes.token || changes.port)) { backoff = 1000; connect(); } });
chrome.runtime.onMessage.addListener((m, _sender, respond) => { if (m?.type === 'jarvis-status') respond({ connected, browser: browserName(), port: bridgePort, hubId, pid: sidecarPid, lastPongAt }); });
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
connect();
