// Sleek bottom-right status dot: rests as a single glowing indicator, expands 3+1 controls on click,
// and shows brief non-blocking activity micro-alerts near the dot (e.g. "Searching the web").
// Everything outside the dot and expanded menu stays click-through via Jarvis.dockHit / Jarvis.dockRect.
(() => {
  const R = window.Jarvis;
  if (!R) return;

  let sendFn = () => {};
  let enabled = false;
  let expanded = false;
  let state = {
    on: false,
    mode: 'live',
    callState: 'standby',
    liveOpen: false,
    muted: false,
    vision: true,
    busy: false,
  };

  if (typeof document === 'undefined') {
    R.dockHit = () => false;
    R.dockRect = () => null;
    R.dock = {
      get enabled() { return enabled; },
      get expanded() { return expanded; },
      set send(fn) { sendFn = typeof fn === 'function' ? fn : () => {}; },
      update(next = {}) { state = { ...state, ...next }; enabled = !!state.on; if (!enabled) expanded = false; },
      place() {},
      collapse() { expanded = false; },
      toast() {},
      clearToast() {},
      close() { enabled = false; expanded = false; state.on = false; },
    };
    return;
  }

  const css = `
.jdk {
  position: fixed; z-index: 20; display: flex; flex-direction: column; align-items: flex-end; gap: 8px;
  pointer-events: none; user-select: none; opacity: 0; visibility: hidden;
  transition: opacity 150ms ease;
  font: 500 11px/1.25 "Martian Mono", "Jarvis Arabic", ui-monospace, Menlo, monospace;
}
.jdk.on { opacity: 1; visibility: visible; }
.jdk-toast {
  display: inline-flex; align-items: center; gap: 7px; max-width: 300px; padding: 6px 12px;
  border-radius: 999px; background: rgba(6, 22, 24, 0.96); border: 1.5px solid rgba(120, 255, 226, 0.72);
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.55), 0 0 12px rgba(120, 255, 226, 0.22); color: #e4fff8; pointer-events: none;
  font: 600 12px/1.3 "Martian Mono", "Jarvis Arabic", ui-monospace, Menlo, monospace;
  opacity: 0; transform: translateY(4px); transition: opacity 140ms ease, transform 140ms ease;
}
.jdk-toast.show { opacity: 1; transform: translateY(0); }
.jdk-toast-dot { width: 6px; height: 6px; border-radius: 50%; flex: none; background: #78ffe2; box-shadow: 0 0 8px #78ffe2; }
.jdk-toast.show .jdk-toast-dot { animation: jdk-halo 1.1s ease-in-out infinite; }
.jdk-toast-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.jdk-row { display: flex; align-items: center; gap: 8px; pointer-events: none; }
.jdk-menu {
  display: inline-flex; align-items: center; gap: 4px; padding: 4px 6px; border-radius: 999px;
  background: rgba(6, 22, 24, 0.95); border: 1px solid rgba(79, 191, 169, 0.72);
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.5); pointer-events: none;
  opacity: 0; transform: translateX(8px) scale(0.95); transform-origin: right center;
  transition: opacity 130ms ease, transform 140ms cubic-bezier(.2,.8,.2,1);
}
.jdk.open .jdk-menu { opacity: 1; transform: translateX(0) scale(1); pointer-events: auto; }
.jdk-btn {
  appearance: none; display: inline-flex; align-items: center; gap: 5px;
  border: 1px solid rgba(47, 124, 116, 0.6); border-radius: 999px;
  background: rgba(10, 34, 36, 0.9); color: #b4d8d1; cursor: pointer;
  padding: 4px 9px; font: 600 10.5px/1.2 "Martian Mono", ui-monospace, Menlo, monospace;
  transition: background 110ms ease, color 110ms ease, border-color 110ms ease;
}
.jdk-btn:hover { background: rgba(24, 72, 70, 0.95); color: #dcfff6; border-color: #78ffe2; }
.jdk-btn.active { border-color: rgba(120, 255, 226, 0.85); color: #78ffe2; background: rgba(16, 56, 54, 0.95); }
.jdk-btn.warn { border-color: rgba(255, 138, 122, 0.85); color: #ff8a7a; }
.jdk-dot-btn {
  appearance: none; width: 22px; height: 22px; padding: 0; border-radius: 50%; cursor: pointer;
  display: grid; place-items: center; position: relative; pointer-events: none;
  background: radial-gradient(circle at 35% 35%, #2b6862, #092120 72%);
  border: 1.5px solid rgba(120, 255, 226, 0.48);
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.45), 0 0 8px rgba(120, 255, 226, 0.2);
  transition: transform 130ms ease, border-color 150ms ease, box-shadow 150ms ease, background 150ms ease, opacity 150ms ease;
}
.jdk.on .jdk-dot-btn { pointer-events: auto; }
.jdk-dot-btn:hover { transform: scale(1.12); border-color: rgba(120, 255, 226, 0.9); }
.jdk.open .jdk-dot-btn { transform: scale(1.08); border-color: #78ffe2; }
.jdk-core { width: 8px; height: 8px; border-radius: 50%; background: #8ab8b0; transition: background 140ms ease, box-shadow 140ms ease; }
.jdk.state-active_call .jdk-dot-btn { border-color: rgba(120, 255, 226, 0.9); box-shadow: 0 2px 10px rgba(0,0,0,.45), 0 0 12px rgba(120,255,226,.5); animation: jdk-halo 2s ease-in-out infinite; }
.jdk.state-active_call .jdk-core { background: #78ffe2; box-shadow: 0 0 6px #78ffe2; }
.jdk.state-active_call.is-watching .jdk-core { box-shadow: 0 0 0 2px rgba(120,255,226,.28), 0 0 8px #78ffe2; }
.jdk.state-acting .jdk-dot-btn { border-color: rgba(255, 216, 107, 0.95); box-shadow: 0 2px 10px rgba(0,0,0,.45), 0 0 14px rgba(255,216,107,.55); animation: jdk-halo 0.95s ease-in-out infinite; }
.jdk.state-acting .jdk-core { background: #ffd86b; box-shadow: 0 0 7px #ffd86b; }
.jdk.state-soft_sleep .jdk-dot-btn { opacity: 0.72; border-color: rgba(77, 122, 116, 0.6); box-shadow: 0 2px 8px rgba(0,0,0,.4); }
.jdk.state-soft_sleep .jdk-core { background: #4d7a74; }
.jdk.is-muted .jdk-dot-btn { border-color: rgba(255, 138, 122, 0.92); box-shadow: 0 2px 10px rgba(0,0,0,.45), 0 0 10px rgba(255,138,122,.4); animation: none; }
.jdk.is-muted .jdk-core { background: #ff8a7a; box-shadow: none; }
@keyframes jdk-halo { 0%, 100% { transform: scale(1); } 50% { transform: scale(1.09); } }
`;
  const style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);

  const root = document.createElement('div');
  root.className = 'jdk';
  root.setAttribute('role', 'region');
  root.setAttribute('aria-label', 'Jarvis status dock');

  const toastEl = document.createElement('div');
  toastEl.className = 'jdk-toast';
  toastEl.setAttribute('aria-live', 'polite');
  const toastDot = document.createElement('span');
  toastDot.className = 'jdk-toast-dot';
  const toastText = document.createElement('span');
  toastText.className = 'jdk-toast-text';
  toastEl.append(toastDot, toastText);

  const row = document.createElement('div');
  row.className = 'jdk-row';
  const menu = document.createElement('div');
  menu.className = 'jdk-menu';
  menu.setAttribute('role', 'menu');

  const iconSvg = (pathD) => `<svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${pathD}</svg>`;
  const ICONS = {
    call: iconSvg('<path d="M3.5 2.5h3l1.3 3.2-1.8 1.2a9 9 0 0 0 3.1 3.1l1.2-1.8 3.2 1.3v3a1.5 1.5 0 0 1-1.6 1.5C6.4 13.5 2.5 9.6 2.5 4.1A1.5 1.5 0 0 1 3.5 2.5z"/>'),
    mute: iconSvg('<rect x="5.5" y="2" width="5" height="8" rx="2.5"/><path d="M3 8a5 5 0 0 0 10 0M8 13v2"/>'),
    watch: iconSvg('<path d="M1.5 8s2.5-4.5 6.5-4.5S14.5 8 14.5 8s-2.5 4.5-6.5 4.5S1.5 8 1.5 8z"/><circle cx="8" cy="8" r="2"/>'),
    panel: iconSvg('<rect x="2.5" y="3" width="11" height="10" rx="1.5"/><path d="M6 3v10"/>'),
  };

  const makeBtn = (iconHtml, label, title, onClick) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.tabIndex = -1;
    b.className = 'jdk-btn';
    b.innerHTML = `${iconHtml}<span>${label}</span>`;
    b.title = title;
    b.setAttribute('aria-label', title);
    b.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      expanded = false;
      render();
      onClick();
    });
    return b;
  };

  const callBtn = makeBtn(ICONS.call, 'Call', 'Start or end Live call', () => sendFn({ type: 'menu', id: 'live_toggle' }));
  const muteBtn = makeBtn(ICONS.mute, 'Mute', 'Mute or unmute Live mic', () => sendFn({ type: 'menu', id: 'live_mute' }));
  const watchBtn = makeBtn(ICONS.watch, 'Watch', 'Toggle Live screen watch', () => sendFn({ type: 'menu', id: 'livevision' }));
  const panelBtn = makeBtn(ICONS.panel, 'Panel', 'Open Jarvis panel', () => sendFn({ type: 'menu', id: 'panel' }));
  menu.append(callBtn, muteBtn, watchBtn, panelBtn);

  const dotBtn = document.createElement('button');
  dotBtn.type = 'button';
  dotBtn.tabIndex = -1;
  dotBtn.className = 'jdk-dot-btn';
  dotBtn.setAttribute('aria-label', 'Jarvis controls');
  dotBtn.setAttribute('aria-expanded', 'false');
  const core = document.createElement('span');
  core.className = 'jdk-core';
  dotBtn.appendChild(core);

  dotBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    expanded = !expanded;
    render();
  });

  row.append(menu, dotBtn);
  root.append(toastEl, row);
  document.body.appendChild(root);

  document.addEventListener('pointerdown', (e) => {
    if (expanded && !root.contains(e.target)) {
      expanded = false;
      render();
    }
  }, true);

  let toastTimer = 0;
  const clearToast = () => {
    clearTimeout(toastTimer);
    toastTimer = 0;
    toastEl.classList.remove('show');
  };
  const toast = (text, { sticky = false, ms = 3200 } = {}) => {
    const clean = String(text ?? '').trim();
    if (!clean) return clearToast();
    clearTimeout(toastTimer);
    toastText.textContent = clean;
    toastEl.classList.add('show');
    const hold = sticky ? 25_000 : Math.max(800, ms | 0);
    toastTimer = setTimeout(clearToast, hold);
  };

  const statusLabel = () => {
    const cs = state.callState || 'standby';
    if (state.mode !== 'live') return state.busy ? 'Working…' : 'Standby';
    if (!state.liveOpen && cs === 'standby') return 'Live · Standby';
    if (cs === 'acting' || state.busy) return 'Live · Working';
    if (cs === 'soft_sleep') return 'Live · Sleeping';
    if (state.muted) return 'Live · Muted';
    return state.vision ? 'Live · Watching' : 'Live · Listening';
  };

  const place = () => {
    const safe = R.safe ?? { right: 0, bottom: 0 };
    root.style.right = `${Math.max(0, safe.right | 0) + 16}px`;
    root.style.bottom = `${Math.max(0, safe.bottom | 0) + 14}px`;
  };

  const render = () => {
    enabled = !!state.on;
    if (!enabled) expanded = false;
    place();
    root.classList.toggle('on', enabled);
    root.classList.toggle('open', enabled && expanded);
    dotBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    dotBtn.title = `Jarvis · ${statusLabel()}`;

    const cs = state.busy ? 'acting' : (state.callState || 'standby');
    root.classList.toggle('state-active_call', cs === 'active_call' && (!!state.liveOpen || state.mode !== 'live'));
    root.classList.toggle('state-acting', cs === 'acting');
    root.classList.toggle('state-soft_sleep', cs === 'soft_sleep');
    root.classList.toggle('is-muted', !!state.muted && !!state.liveOpen);
    root.classList.toggle('is-watching', state.vision !== false);

    const isLive = state.mode === 'live';
    callBtn.style.display = isLive ? '' : 'none';
    callBtn.lastChild.textContent = state.liveOpen ? 'End' : 'Call';
    callBtn.classList.toggle('active', !!state.liveOpen);

    muteBtn.style.display = isLive && state.liveOpen ? '' : 'none';
    muteBtn.lastChild.textContent = state.muted ? 'Unmute' : 'Mute';
    muteBtn.classList.toggle('warn', !!state.muted);

    watchBtn.style.display = isLive ? '' : 'none';
    watchBtn.classList.toggle('active', state.vision !== false);
  };

  const hitRects = () => {
    if (!enabled) return [];
    const target = expanded ? row : dotBtn;
    const r = target.getBoundingClientRect();
    return r.width && r.height ? [[r.left, r.top, r.width, r.height]] : [];
  };

  R.dockRect = () => hitRects()[0] ?? null;
  R.dockHit = (x, y) => hitRects().some((r) => x >= r[0] && x <= r[0] + r[2] && y >= r[1] && y <= r[1] + r[3]);
  R.dock = {
    get enabled() { return enabled; },
    get expanded() { return enabled && expanded; },
    set send(fn) { sendFn = typeof fn === 'function' ? fn : () => {}; },
    update(next = {}) { state = { ...state, ...next }; render(); },
    place,
    collapse() { if (expanded) { expanded = false; render(); } },
    toast,
    clearToast,
    close() { state.on = false; expanded = false; clearToast(); render(); },
  };

  addEventListener('resize', place);
  render();
})();
