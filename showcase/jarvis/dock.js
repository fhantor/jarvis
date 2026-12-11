// Sleek bottom-right status dot: rests as a single glowing indicator, expands 3+1 controls on click,
// and shows brief non-blocking activity micro-alerts near the dot (e.g. "Searching the web").
// Everything outside the dot and expanded menu stays click-through via Jarvis.dockHit / Jarvis.dockRect.
(() => {
  const R = window.Jarvis;
  if (!R) return;

  let sendFn = () => {};
  let sendReady = false;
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
    R.dockRects = () => [];
    R.dock = {
      get enabled() { return enabled; },
      get expanded() { return expanded; },
      get boardOpen() { return false; },
      get boardPinned() { return false; },
      set send(fn) { sendReady = typeof fn === 'function'; sendFn = sendReady ? fn : () => {}; },
      update(next = {}) { state = { ...state, ...next }; enabled = !!state.on; if (!enabled) expanded = false; },
      place() {},
      collapse() { expanded = false; },
      toast() {},
      flashCard() {},
      ghostCursor() {},
      highlightTarget() {},
      visualBoard() {},
      closeBoard() { return true; },
      updateCodingTask() {},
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
.jct-stack { display: flex; flex-direction: column; align-items: flex-end; gap: 7px; pointer-events: none; }
.jct-card { width: min(370px, calc(100vw - 32px)); display: grid; grid-template-columns: 42px minmax(0,1fr) auto; gap: 9px; align-items: start;
  padding: 10px 11px; border-radius: 12px; pointer-events: auto; color: #e8fffa; background: linear-gradient(145deg, rgba(9,30,33,.98), rgba(5,17,21,.98));
  border: 1px solid rgba(120,255,226,.35); box-shadow: 0 10px 30px rgba(0,0,0,.52), 0 0 16px rgba(120,255,226,.1); }
.jct-badge { display: grid; place-items: center; min-height: 26px; border-radius: 7px; color: #78ffe2; background: rgba(120,255,226,.08); border: 1px solid rgba(120,255,226,.2); font: 800 8px/1.15 "Martian Mono", ui-monospace, monospace; letter-spacing: .04em; text-align: center; }
.jct-main { min-width: 0; }
.jct-title { display: flex; align-items: center; gap: 6px; color: #f3fffc; font: 700 10.5px/1.25 "Martian Mono", ui-monospace, monospace; }
.jct-dot { width: 7px; height: 7px; border-radius: 50%; flex: none; background: #8ab8b0; }
.jct-card.running .jct-dot { background: #ffd86b; box-shadow: 0 0 9px rgba(255,216,107,.85); animation: jct-pulse 1s ease-in-out infinite; }
.jct-card.completed .jct-dot { background: #78ffe2; box-shadow: 0 0 8px rgba(120,255,226,.7); }
.jct-card.failed .jct-dot { background: #ff8a7a; box-shadow: 0 0 8px rgba(255,138,122,.7); }
.jct-card.cancelled .jct-dot { background: #fbbf24; }
@keyframes jct-pulse { 0%,100% { opacity: .55; transform: scale(.86); } 50% { opacity: 1; transform: scale(1.18); } }
.jct-title-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.jct-status { color: #8ab8b0; font-size: 8.5px; text-transform: uppercase; letter-spacing: .05em; }
.jct-line { margin-top: 4px; color: #9cc2ba; font: 500 9px/1.35 "Martian Mono", ui-monospace, monospace; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.jct-action { appearance: none; border: 1px solid rgba(120,255,226,.22); border-radius: 7px; background: rgba(255,255,255,.035); color: #a8d5cc; cursor: pointer; min-width: 25px; height: 25px; padding: 0 6px; font: 700 9px/1 "Martian Mono", ui-monospace, monospace; }
.jct-action:hover { color: #78ffe2; border-color: rgba(120,255,226,.7); }
.jct-action.cancel { color: #ffbaaf; border-color: rgba(255,138,122,.26); }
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
.jdk-flash-stack { display: flex; flex-direction: column; align-items: flex-end; gap: 7px; pointer-events: none; }
.jdk-flash {
  width: min(310px, calc(100vw - 32px)); display: grid; grid-template-columns: 24px minmax(0, 1fr); gap: 8px;
  padding: 9px 12px; border-radius: 12px; color: #e4fff8; pointer-events: none;
  background: linear-gradient(145deg, rgba(10, 34, 36, .97), rgba(5, 18, 20, .96));
  border: 1px solid rgba(120, 255, 226, .5); box-shadow: 0 8px 24px rgba(0,0,0,.5), 0 0 14px rgba(120,255,226,.14);
  opacity: 0; transform: translateY(7px) scale(.97); transition: opacity 150ms ease, transform 180ms cubic-bezier(.2,.8,.2,1);
}
.jdk-flash.show { opacity: 1; transform: none; }
.jdk-flash-icon { display: grid; place-items: center; font-size: 15px; line-height: 1; align-self: start; padding-top: 2px; }
.jdk-flash-copy { min-width: 0; }
.jdk-flash-title { font: 700 11px/1.25 "Martian Mono", "Jarvis Arabic", ui-monospace, monospace; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.jdk-flash-subtitle { margin-top: 3px; color: #8ab8b0; font-size: 10px; line-height: 1.35; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.jdk-ghost { position: fixed; left: 0; top: 0; z-index: 30; pointer-events: none; opacity: 0; transform: translate3d(-100px,-100px,0);
  transition: transform 180ms cubic-bezier(.22,1,.36,1), opacity 150ms ease; will-change: transform, opacity; }
.jdk-ghost.on { opacity: 1; }
.jdk-ghost-dot { position: absolute; left: -6px; top: -6px; width: 12px; height: 12px; border-radius: 50%; background: #78ffe2; border: 2px solid rgba(5,18,20,.9); box-shadow: 0 0 0 3px rgba(120,255,226,.22),0 0 14px #78ffe2; }
.jdk-ghost-pill { position: absolute; left: 0; top: 0; white-space: nowrap; padding: 4px 8px; border-radius: 999px; color: #e4fff8; pointer-events: none;
  background: rgba(5,18,20,.94); border: 1px solid rgba(120,255,226,.5); box-shadow: 0 5px 16px rgba(0,0,0,.38); font: 600 9.5px/1.2 "Martian Mono", ui-monospace, monospace; }
.jdk-ghost:not(.has-label) .jdk-ghost-pill { display: none; }
.jdk-ghost-ring { position: absolute; left: -14px; top: -14px; width: 28px; height: 28px; border: 2px solid #78ffe2; border-radius: 50%; opacity: 0;
  box-shadow: 0 0 0 4px rgba(120,255,226,.12), 0 0 22px rgba(120,255,226,.68); transition: opacity 140ms ease; }
.jdk-ghost.on .jdk-ghost-ring { opacity: 1; }
.jdk-ghost.click .jdk-ghost-ring { animation: jdk-ghost-pulse 460ms ease-out; }
@keyframes jdk-ghost-pulse { 0% { box-shadow: 0 0 0 2px rgba(120,255,226,.5), 0 0 10px rgba(120,255,226,.8); } 100% { box-shadow: 0 0 0 12px rgba(120,255,226,0), 0 0 30px rgba(120,255,226,0); } }
.jvb { position: fixed; z-index: 28; right: 18px; top: 72px; width: min(680px, calc(100vw - 32px)); max-height: 78vh;
  display: none; flex-direction: column; overflow: hidden; pointer-events: none; user-select: text; color: #e8fffa;
  background: linear-gradient(155deg, rgba(8,28,31,.985), rgba(5,16,20,.985)); border: 1px solid rgba(120,255,226,.42);
  border-radius: 18px; box-shadow: 0 24px 70px rgba(0,0,0,.62), 0 0 28px rgba(120,255,226,.12);
  font: 500 13px/1.5 "Martian Mono", "Jarvis Arabic", ui-monospace, Menlo, monospace; }
.jvb.open { display: flex; pointer-events: auto; }
.jvb-head { display: grid; grid-template-columns: minmax(0,1fr) auto; gap: 14px; align-items: start; padding: 16px 18px 13px; border-bottom: 1px solid rgba(120,255,226,.16); background: rgba(12,38,41,.62); }
.jvb-title { margin: 0; font-size: 18px; line-height: 1.25; color: #f2fffc; letter-spacing: -.02em; }
.jvb-subtitle { margin-top: 4px; color: #8ab8b0; font-size: 11.5px; line-height: 1.4; }
.jvb-tools { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 5px; }
.jvb-btn { appearance: none; border: 1px solid rgba(120,255,226,.26); border-radius: 8px; background: rgba(13,42,45,.86); color: #bce9df; cursor: pointer; min-height: 28px; padding: 4px 8px; font: 700 10px/1 "Martian Mono", ui-monospace, monospace; }
.jvb-btn:hover, .jvb-btn.active { border-color: rgba(120,255,226,.78); color: #78ffe2; background: rgba(20,62,61,.95); }
.jvb-btn:disabled { opacity: .38; cursor: default; }
.jvb-close { width: 30px; padding: 0; font-size: 18px; }
.jvb-zoom { min-width: 44px; cursor: default; }
.jvb-body { overflow: auto; overscroll-behavior: contain; padding: 16px 18px 20px; scrollbar-color: rgba(120,255,226,.36) transparent; }
.jvb-block { margin: 0 0 16px; padding: 14px; border-radius: 13px; border: 1px solid rgba(120,255,226,.15); background: rgba(255,255,255,.025); }
.jvb-block:last-child { margin-bottom: 0; }
.jvb-heading { margin: 0 0 11px; color: #dffff8; font-size: 12px; line-height: 1.35; text-transform: uppercase; letter-spacing: .055em; }
.jvb-diagram { overflow: auto; max-width: 100%; border-radius: 10px; background: #0d131b; border: 1px solid rgba(100,116,139,.34); }
.jvb-diagram-stage { position: relative; display: block; min-width: 100%; }
.jvb-diagram svg { display: block; max-width: none; transform-origin: top left; transition: width 130ms ease, height 130ms ease; }
.jvb-steps { display: grid; gap: 9px; }
.jvb-step { display: grid; grid-template-columns: 30px minmax(0,1fr) auto; gap: 9px; align-items: start; padding: 10px; border-radius: 10px; background: rgba(5,19,23,.68); border: 1px solid rgba(120,255,226,.11); }
.jvb-step-no { display: grid; place-items: center; width: 27px; height: 27px; border-radius: 50%; color: #051214; background: #78ffe2; font-weight: 800; font-size: 11px; }
.jvb-step-title { color: #f3fffc; font-weight: 700; }
.jvb-step-body { margin-top: 3px; color: #9ec4bc; font-size: 11.5px; }
.jvb-badge { align-self: start; padding: 3px 6px; border-radius: 999px; color: #ffd86b; background: rgba(255,216,107,.1); border: 1px solid rgba(255,216,107,.28); font-size: 9px; }
.jvb-table-wrap { overflow: auto; border-radius: 10px; border: 1px solid rgba(120,255,226,.12); }
.jvb-table { width: 100%; border-collapse: collapse; min-width: 420px; }
.jvb-table th, .jvb-table td { padding: 9px 10px; border-bottom: 1px solid rgba(120,255,226,.1); text-align: left; vertical-align: top; }
.jvb-table th { color: #78ffe2; background: rgba(120,255,226,.055); font-size: 10px; text-transform: uppercase; letter-spacing: .04em; }
.jvb-table td { color: #c5e4dd; font-size: 11.5px; }
.jvb-table tr:last-child td { border-bottom: 0; }
.jvb-checks { display: grid; gap: 7px; }
.jvb-check { display: grid; grid-template-columns: 20px minmax(0,1fr); gap: 8px; align-items: start; padding: 8px 9px; border-radius: 9px; background: rgba(5,19,23,.55); cursor: pointer; }
.jvb-check input { width: 16px; height: 16px; accent-color: #78ffe2; margin: 1px 0 0; }
.jvb-check-label { color: #dffbf5; }
.jvb-check.done .jvb-check-label { color: #789a93; text-decoration: line-through; }
.jvb-check-detail { margin-top: 2px; color: #8ab8b0; font-size: 11px; }
.jvb-callout { padding: 12px 13px; border-left: 3px solid #38bdf8; border-radius: 9px; background: rgba(56,189,248,.08); color: #d9f4ff; }
.jvb-callout.tip { border-left-color: #34d399; background: rgba(52,211,153,.08); }
.jvb-callout.warn { border-left-color: #fbbf24; background: rgba(251,191,36,.08); }
.jvb-code-wrap { position: relative; }
.jvb-code-copy { position: absolute; right: 8px; top: 8px; z-index: 1; }
.jvb-code { margin: 0; overflow: auto; padding: 13px; border-radius: 10px; background: #071015; border: 1px solid rgba(120,255,226,.12); color: #d8fff7; font: 11px/1.55 "Martian Mono", ui-monospace, monospace; white-space: pre; }
.jvb-empty { color: #8ab8b0; padding: 20px; text-align: center; }
@media (max-width: 760px) { .jvb { top: 54px; right: 10px; width: calc(100vw - 20px); max-height: 82vh; } .jvb-head { grid-template-columns: 1fr; } .jvb-tools { justify-content: flex-start; } }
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
  const flashStack = document.createElement('div');
  flashStack.className = 'jdk-flash-stack';
  flashStack.setAttribute('aria-live', 'polite');
  const codingStack = document.createElement('div');
  codingStack.className = 'jct-stack';
  codingStack.setAttribute('aria-live', 'polite');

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
  root.append(codingStack, flashStack, toastEl, row);
  document.body.appendChild(root);
  const codingTasks = new Map();
  const codingCards = new Map();
  let codingTicker = 0;
  const ghost = document.createElement('div'); ghost.className = 'jdk-ghost';
  const ghostDot = document.createElement('span'); ghostDot.className = 'jdk-ghost-dot';
  const ghostRing = document.createElement('span'); ghostRing.className = 'jdk-ghost-ring';
  const ghostPill = document.createElement('span'); ghostPill.className = 'jdk-ghost-pill';
  ghost.append(ghostRing, ghostDot, ghostPill);
  document.body.appendChild(ghost);

  const board = document.createElement('section');
  board.className = 'jvb';
  board.setAttribute('role', 'dialog');
  board.setAttribute('aria-label', 'Jarvis Visual Board');
  board.setAttribute('aria-hidden', 'true');
  const boardHead = document.createElement('header'); boardHead.className = 'jvb-head';
  const boardCopy = document.createElement('div');
  const boardTitle = document.createElement('h2'); boardTitle.className = 'jvb-title';
  const boardSubtitle = document.createElement('div'); boardSubtitle.className = 'jvb-subtitle';
  boardCopy.append(boardTitle, boardSubtitle);
  const boardTools = document.createElement('div'); boardTools.className = 'jvb-tools';
  const boardButton = (label, title, className = '') => {
    const button = document.createElement('button');
    button.type = 'button'; button.className = `jvb-btn ${className}`.trim();
    button.textContent = label; button.title = title; button.setAttribute('aria-label', title);
    return button;
  };
  const zoomOut = boardButton('−', 'Zoom out');
  const zoomValue = boardButton('100%', 'Current diagram zoom', 'jvb-zoom');
  const zoomIn = boardButton('+', 'Zoom in');
  const pinBoard = boardButton('Pin', 'Keep this board open', 'jvb-pin');
  const copyBoard = boardButton('Copy Markdown', 'Copy this board as Markdown');
  const closeBoard = boardButton('×', 'Close visual board', 'jvb-close');
  boardTools.append(zoomOut, zoomValue, zoomIn, pinBoard, copyBoard, closeBoard);
  boardHead.append(boardCopy, boardTools);
  const boardBody = document.createElement('div'); boardBody.className = 'jvb-body';
  board.append(boardHead, boardBody);
  document.body.appendChild(board);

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
  const flashes = [];
  const removeFlash = (entry) => {
    clearTimeout(entry.timer);
    const i = flashes.indexOf(entry);
    if (i >= 0) flashes.splice(i, 1);
    entry.el.remove();
  };
  const flashCard = ({ icon = '✦', title = '', subtitle = '', durationMs = 2800 } = {}) => {
    while (flashes.length >= 2) removeFlash(flashes[0]);
    const card = document.createElement('div');
    card.className = 'jdk-flash';
    const iconEl = document.createElement('span'); iconEl.className = 'jdk-flash-icon'; iconEl.textContent = String(icon).slice(0, 8);
    const copy = document.createElement('div'); copy.className = 'jdk-flash-copy';
    const titleEl = document.createElement('div'); titleEl.className = 'jdk-flash-title'; titleEl.textContent = String(title).trim().slice(0, 80);
    const subtitleEl = document.createElement('div'); subtitleEl.className = 'jdk-flash-subtitle'; subtitleEl.textContent = String(subtitle).trim().slice(0, 120);
    copy.append(titleEl, subtitleEl);
    card.append(iconEl, copy);
    flashStack.append(card);
    const entry = { el: card, timer: 0 };
    flashes.push(entry);
    requestAnimationFrame(() => card.classList.add('show'));
    entry.timer = setTimeout(() => {
      card.classList.remove('show');
      entry.timer = setTimeout(() => removeFlash(entry), 190);
    }, Math.max(900, Number(durationMs) || 2800));
  };
  const codingStatus = (status) => ({ running: 'Running', completed: 'Completed', failed: 'Failed', cancelled: 'Cancelled' }[status] ?? String(status ?? ''));
  const renderCodingTasks = () => {
    for (const [id, entry] of codingCards) {
      if (!codingTasks.has(id)) { entry.card.remove(); codingCards.delete(id); }
    }
    const ordered = [...codingTasks.values()].sort((a, b) => Number(a.startedAt) - Number(b.startedAt));
    for (const task of ordered) {
      let entry = codingCards.get(task.id);
      if (!entry) {
        const card = document.createElement('div'); card.className = 'jct-card';
        const badge = document.createElement('span'); badge.className = 'jct-badge';
        const main = document.createElement('div'); main.className = 'jct-main';
        const title = document.createElement('div'); title.className = 'jct-title';
        const dot = document.createElement('span'); dot.className = 'jct-dot';
        const titleText = document.createElement('span'); titleText.className = 'jct-title-text';
        title.append(dot, titleText);
        const status = document.createElement('div'); status.className = 'jct-status';
        const line = document.createElement('div'); line.className = 'jct-line';
        main.append(title, status, line);
        const action = document.createElement('button'); action.type = 'button'; action.className = 'jct-action';
        card.append(badge, main, action);
        entry = { card, badge, titleText, status, line, action };
        codingCards.set(task.id, entry);
        codingStack.appendChild(card);
      }
      const { card, badge, titleText, status, line, action } = entry;
      card.className = `jct-card ${task.status ?? 'running'}`;
      badge.textContent = String(task.agent || 'agent').toUpperCase().slice(0, 10);
      titleText.textContent = String(task.title || task.id || 'Coding task').slice(0, 80);
      const elapsedSeconds = task.status === 'running'
        ? Math.max(0, Math.floor((Date.now() - (Number(task.startedAt) || Date.now())) / 1000))
        : Math.max(0, Number(task.elapsedSeconds) || 0);
      status.textContent = `${codingStatus(task.status)}${task.elapsedSeconds != null || task.status === 'running' ? ` · ${elapsedSeconds}s` : ''}`;
      line.textContent = String(task.status === 'running' ? task.lastLine || 'Waiting for output…' : task.error || task.summary || task.lastLine || 'Finished').replace(/\s+/g, ' ').slice(0, 150);
      action.className = `jct-action ${task.status === 'running' ? 'cancel' : ''}`.trim();
      action.disabled = false;
      action.textContent = task.status === 'running' ? 'Cancel' : '×';
      action.title = task.status === 'running' ? `Cancel coding task ${task.id}` : `Dismiss coding task ${task.id}`;
      action.setAttribute('aria-label', action.title);
      action.onclick = (event) => {
        event.preventDefault(); event.stopPropagation();
        if (task.status === 'running') {
          action.disabled = true; action.textContent = '…';
          try { sendFn({ type: 'cancel_coding_task', taskId: task.id }); } catch { action.disabled = false; action.textContent = 'Cancel'; }
        } else {
          codingTasks.delete(task.id); renderCodingTasks(); syncCodingTicker();
        }
      };
      codingStack.appendChild(card);
    }
  };
  const updateCodingTask = (task = {}) => {
    const id = String(task.id ?? '').trim();
    if (!id) return;
    const previous = codingTasks.get(id) ?? {};
    codingTasks.set(id, { ...previous, ...task, id });
    const values = [...codingTasks.values()];
    while (values.length > 4) {
      const finished = values.filter((item) => item.status !== 'running').sort((a, b) => Number(a.finishedAt) - Number(b.finishedAt))[0];
      if (!finished) break;
      codingTasks.delete(finished.id); values.splice(values.indexOf(finished), 1);
    }
    codingStack.style.display = codingTasks.size ? '' : 'none';
    renderCodingTasks();
    syncCodingTicker();
  };
  const syncCodingTicker = () => {
    const hasRunning = [...codingTasks.values()].some((task) => task.status === 'running');
    if (hasRunning && !codingTicker) codingTicker = setInterval(() => renderCodingTasks(), 1000);
    else if (!hasRunning && codingTicker) { clearInterval(codingTicker); codingTicker = 0; }
  };
  let ghostTimer = 0;
  const hideGhost = () => { clearTimeout(ghostTimer); ghost.classList.remove('on'); };
  const highlightTarget = ({ x = 0, y = 0, w = 0, h = 0, bounds = null, label = '', mode = 'point', ttlMs = 1800 } = {}) => {
    if (mode === 'hide') return hideGhost();
    const box = Array.isArray(bounds) && bounds.length >= 4 ? bounds : [x, y, w, h];
    const bx = Number(box[0]), by = Number(box[1]), bw = Math.max(0, Number(box[2]) || 0), bh = Math.max(0, Number(box[3]) || 0);
    const boxed = bw > 1 && bh > 1;
    const tx = boxed ? bx + bw / 2 : bx;
    const ty = boxed ? by + bh / 2 : by;
    const o = R.origin ?? { x: 0, y: 0 };
    const gx = tx - Number(o.x || 0), gy = ty - Number(o.y || 0);
    if (!Number.isFinite(gx) || !Number.isFinite(gy)) return hideGhost();
    ghost.style.transform = `translate3d(${Math.round(gx)}px,${Math.round(gy)}px,0)`;
    ghostRing.style.left = `${boxed ? -bw / 2 : -14}px`;
    ghostRing.style.top = `${boxed ? -bh / 2 : -14}px`;
    ghostRing.style.width = `${boxed ? bw : 28}px`;
    ghostRing.style.height = `${boxed ? bh : 28}px`;
    ghostRing.style.borderRadius = boxed ? `${Math.max(6, Math.min(14, bh / 2))}px` : '50%';
    const text = String(label ?? '').trim();
    ghostPill.textContent = text;
    ghost.classList.toggle('has-label', !!text);
    ghost.classList.toggle('click', mode === 'click');
    ghost.classList.add('on');
    const pillW = ghostPill.offsetWidth || 0, pillH = ghostPill.offsetHeight || 0;
    const top = boxed ? gy - bh / 2 : gy;
    const bottom = boxed ? gy + bh / 2 : gy;
    const pillTop = top - pillH - 10 >= 8 ? top - pillH - 10 : bottom + 10;
    const minCenter = 8 + pillW / 2, maxCenter = innerWidth - 8 - pillW / 2;
    const pillCenter = maxCenter >= minCenter ? Math.max(minCenter, Math.min(maxCenter, gx)) : gx;
    ghostPill.style.left = `${Math.round(pillCenter - gx - pillW / 2)}px`;
    ghostPill.style.top = `${Math.round(pillTop - gy)}px`;
    clearTimeout(ghostTimer);
    ghostTimer = setTimeout(hideGhost, Math.max(300, Math.min(10_000, Number(ttlMs) || 1800)));
  };
  const ghostCursor = ({ x = 0, y = 0, label = '', state = 'move' } = {}) => {
    highlightTarget({ x, y, w: 0, h: 0, label, mode: state === 'hide' ? 'hide' : state === 'click' ? 'click' : 'point', ttlMs: 1800 });
  };

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const svgTags = new Set(['svg', 'g', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'path', 'text', 'tspan', 'defs', 'marker', 'lineargradient', 'stop', 'title', 'desc']);
  const svgAttrs = new Set(['viewbox', 'width', 'height', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'cx', 'cy', 'r', 'rx', 'ry', 'd', 'points', 'fill', 'stroke', 'stroke-width', 'stroke-dasharray', 'stroke-linecap', 'stroke-linejoin', 'opacity', 'fill-opacity', 'stroke-opacity', 'transform', 'font-size', 'font-weight', 'font-family', 'text-anchor', 'dominant-baseline', 'id', 'marker-end', 'marker-start', 'markerwidth', 'markerheight', 'refx', 'refy', 'orient', 'offset', 'stop-color', 'stop-opacity', 'class']);
  const svgTagCase = new Map([['lineargradient', 'linearGradient']]);
  const svgAttrCase = new Map([['viewbox', 'viewBox'], ['markerwidth', 'markerWidth'], ['markerheight', 'markerHeight'], ['refx', 'refX'], ['refy', 'refY']]);
  const localSvgUrl = /^url\(\s*#[A-Za-z_][\w:-]*\s*\)$/;
  const safeSvgAttribute = (name, value) => {
    const key = name.toLowerCase(), raw = String(value ?? '').trim();
    if (key.startsWith('on') || !svgAttrs.has(key)) return null;
    if (/(?:javascript|vbscript|data|file|blob|mailto|tel):|(?:^|\s)https?:|^\s*\/\//i.test(raw)) return null;
    if (key === 'marker-end' || key === 'marker-start') return localSvgUrl.test(raw) ? raw : null;
    if ((key === 'fill' || key === 'stroke') && /url\(/i.test(raw) && !localSvgUrl.test(raw)) return null;
    if (key === 'id') return /^[A-Za-z_][\w:.-]{0,80}$/.test(raw) ? raw : null;
    if (key === 'class') return raw.replace(/[^A-Za-z0-9_\-\s]/g, '').slice(0, 120);
    return raw.slice(0, 600);
  };
  const safeSvgElement = (raw) => {
    try {
      const parsed = new DOMParser().parseFromString(String(raw ?? ''), 'image/svg+xml');
      if (!parsed || parsed.querySelector('parsererror')) return null;
      const source = parsed.documentElement;
      if (!source || source.localName?.toLowerCase() !== 'svg') return null;
      let count = 0;
      const clone = (node) => {
        if (count++ > 700) return null;
        if (node.nodeType === Node.TEXT_NODE) return document.createTextNode(String(node.data ?? '').slice(0, 10000));
        if (node.nodeType !== Node.ELEMENT_NODE) return null;
        const name = node.localName?.toLowerCase() ?? '';
        if (!svgTags.has(name)) return null;
        const el = document.createElementNS(SVG_NS, svgTagCase.get(name) ?? name);
        for (const attr of [...node.attributes]) {
          const value = safeSvgAttribute(attr.name, attr.value);
          if (value != null) el.setAttribute(svgAttrCase.get(attr.name.toLowerCase()) ?? attr.name, value);
        }
        for (const child of [...node.childNodes]) {
          const safe = clone(child);
          if (safe) el.appendChild(safe);
        }
        return el;
      };
      const out = clone(source);
      out?.setAttribute('aria-hidden', 'true');
      out?.setAttribute('focusable', 'false');
      return out;
    } catch { return null; }
  };
  const svgIntrinsicSize = (svgEl) => {
    let width = parseFloat(svgEl.getAttribute('width') || '');
    let height = parseFloat(svgEl.getAttribute('height') || '');
    const viewBox = svgEl.getAttribute('viewBox');
    if ((!width || !height) && viewBox) {
      const parts = viewBox.trim().split(/[\s,]+/).map(Number);
      if (parts.length === 4 && parts[2] > 0 && parts[3] > 0) {
        width = width || parts[2];
        height = height || parts[3];
      }
    }
    return { width: width || 520, height: height || 240 };
  };

  let boardOpen = false, boardPinned = false, boardZoom = 1, boardMarkdown = '', boardData = null;
  const diagrams = [];
  const copyToClipboard = async (text) => {
    try { await navigator.clipboard.writeText(String(text ?? '')); return true; }
    catch {
      if (sendReady) {
        try { await sendFn({ type: 'copy_text', text: String(text ?? '') }); return true; } catch {}
      }
      try {
        const area = document.createElement('textarea');
        area.value = String(text ?? ''); area.style.position = 'fixed'; area.style.opacity = '0';
        document.body.appendChild(area); area.select(); const ok = document.execCommand?.('copy'); area.remove(); return !!ok;
      } catch { return false; }
    }
  };
  const flashButton = (button, text) => {
    const old = button.textContent;
    button.textContent = text; button.disabled = true;
    setTimeout(() => { button.textContent = old; button.disabled = false; }, 1200);
  };
  const setBoardZoom = (next) => {
    boardZoom = Math.max(0.8, Math.min(1.5, Math.round(next * 10) / 10));
    zoomValue.textContent = `${Math.round(boardZoom * 100)}%`;
    zoomOut.disabled = !diagrams.length || boardZoom <= 0.8;
    zoomIn.disabled = !diagrams.length || boardZoom >= 1.5;
    for (const item of diagrams) {
      const scaledWidth = Math.ceil(item.width * boardZoom);
      const scaledHeight = Math.ceil(item.height * boardZoom);
      item.stage.style.width = `${scaledWidth}px`;
      item.stage.style.height = `${scaledHeight}px`;
      item.svg.style.width = `${scaledWidth}px`;
      item.svg.style.height = `${scaledHeight}px`;
    }
  };
  const boardHeading = (text) => {
    if (!text) return null;
    const heading = document.createElement('h3'); heading.className = 'jvb-heading'; heading.textContent = String(text);
    return heading;
  };
  const renderBoardBlock = (block) => {
    const card = document.createElement('section'); card.className = 'jvb-block';
    const heading = boardHeading(block?.heading); if (heading) card.appendChild(heading);
    if (block?.type === 'svg') {
      const wrap = document.createElement('div'); wrap.className = 'jvb-diagram';
      const svg = safeSvgElement(block.svg);
      if (svg) {
        const stage = document.createElement('div'); stage.className = 'jvb-diagram-stage';
        stage.appendChild(svg); wrap.appendChild(stage);
        diagrams.push({ svg, wrap, stage, ...svgIntrinsicSize(svg) });
      }
      else { const empty = document.createElement('div'); empty.className = 'jvb-empty'; empty.textContent = 'Diagram could not be rendered safely.'; wrap.appendChild(empty); }
      card.appendChild(wrap);
    } else if (block?.type === 'steps') {
      const list = document.createElement('div'); list.className = 'jvb-steps';
      for (const item of block.items ?? []) {
        const row = document.createElement('div'); row.className = 'jvb-step';
        const no = document.createElement('span'); no.className = 'jvb-step-no'; no.textContent = String(item.step ?? '');
        const copy = document.createElement('div');
        const title = document.createElement('div'); title.className = 'jvb-step-title'; title.textContent = String(item.title ?? '');
        const body = document.createElement('div'); body.className = 'jvb-step-body'; body.textContent = String(item.body ?? '');
        copy.append(title, body); row.append(no, copy);
        if (item.badge) { const badge = document.createElement('span'); badge.className = 'jvb-badge'; badge.textContent = String(item.badge); row.appendChild(badge); }
        list.appendChild(row);
      }
      card.appendChild(list);
    } else if (block?.type === 'comparison') {
      const wrap = document.createElement('div'); wrap.className = 'jvb-table-wrap';
      const table = document.createElement('table'); table.className = 'jvb-table';
      const head = document.createElement('thead'), headRow = document.createElement('tr');
      for (const value of block.headers ?? []) { const th = document.createElement('th'); th.textContent = String(value); headRow.appendChild(th); }
      head.appendChild(headRow);
      const body = document.createElement('tbody');
      for (const row of block.rows ?? []) {
        const tr = document.createElement('tr');
        for (const value of row) { const td = document.createElement('td'); td.textContent = String(value); tr.appendChild(td); }
        body.appendChild(tr);
      }
      table.append(head, body); wrap.appendChild(table); card.appendChild(wrap);
    } else if (block?.type === 'checklist') {
      const list = document.createElement('div'); list.className = 'jvb-checks';
      for (const item of block.items ?? []) {
        const label = document.createElement('label'); label.className = `jvb-check${item.checked ? ' done' : ''}`;
        const input = document.createElement('input'); input.type = 'checkbox'; input.checked = !!item.checked;
        const copy = document.createElement('span');
        const title = document.createElement('span'); title.className = 'jvb-check-label'; title.textContent = String(item.label ?? '');
        copy.appendChild(title);
        if (item.detail) { const detail = document.createElement('span'); detail.className = 'jvb-check-detail'; detail.textContent = String(item.detail); copy.appendChild(detail); }
        input.addEventListener('change', () => { item.checked = input.checked; label.classList.toggle('done', input.checked); });
        label.append(input, copy); list.appendChild(label);
      }
      card.appendChild(list);
    } else if (block?.type === 'callout') {
      const callout = document.createElement('div'); callout.className = `jvb-callout ${block.tone ?? 'info'}`; callout.textContent = String(block.body ?? ''); card.appendChild(callout);
    } else if (block?.type === 'code') {
      const wrap = document.createElement('div'); wrap.className = 'jvb-code-wrap';
      const copy = boardButton('Copy', 'Copy code', 'jvb-code-copy');
      const pre = document.createElement('pre'); pre.className = 'jvb-code'; const code = document.createElement('code'); code.textContent = String(block.code ?? '');
      copy.addEventListener('click', async () => flashButton(copy, await copyToClipboard(block.code) ? 'Copied!' : 'Failed'));
      pre.appendChild(code); wrap.append(copy, pre); card.appendChild(wrap);
    }
    return card;
  };
  const renderBoard = () => {
    diagrams.length = 0;
    boardBody.replaceChildren();
    boardTitle.textContent = String(boardData?.title ?? 'Visual Board');
    boardSubtitle.textContent = String(boardData?.subtitle ?? '');
    boardSubtitle.style.display = boardData?.subtitle ? '' : 'none';
    for (const block of boardData?.blocks ?? []) boardBody.appendChild(renderBoardBlock(block));
    if (!boardBody.childElementCount) { const empty = document.createElement('div'); empty.className = 'jvb-empty'; empty.textContent = 'This visual board has no renderable blocks.'; boardBody.appendChild(empty); }
    setBoardZoom(1);
  };
  const closeVisualBoard = ({ force = false } = {}) => {
    if (!force && boardPinned) return false;
    boardOpen = false; boardPinned = false;
    board.classList.remove('open'); board.setAttribute('aria-hidden', 'true');
    pinBoard.classList.remove('active'); pinBoard.textContent = 'Pin'; pinBoard.setAttribute('aria-pressed', 'false');
    return true;
  };
  const visualBoard = (payload = {}) => {
    if (payload.action === 'close') return closeVisualBoard({ force: true });
    if (payload.action !== 'show' || !payload.board || !Array.isArray(payload.board.blocks)) return;
    boardData = payload.board; boardMarkdown = String(payload.markdown ?? ''); boardOpen = true;
    renderBoard(); board.classList.add('open'); board.setAttribute('aria-hidden', 'false');
  };
  const placeBoard = () => {
    const safe = R.safe ?? {};
    board.style.right = `${Math.max(0, safe.right | 0) + 18}px`;
    board.style.top = `${Math.max(0, safe.top | 0) + 72}px`;
  };
  zoomOut.addEventListener('click', () => setBoardZoom(boardZoom - 0.1));
  zoomIn.addEventListener('click', () => setBoardZoom(boardZoom + 0.1));
  pinBoard.addEventListener('click', () => {
    boardPinned = !boardPinned; pinBoard.classList.toggle('active', boardPinned);
    pinBoard.textContent = boardPinned ? 'Unpin' : 'Pin'; pinBoard.setAttribute('aria-pressed', boardPinned ? 'true' : 'false');
  });
  copyBoard.addEventListener('click', async () => flashButton(copyBoard, await copyToClipboard(boardMarkdown) ? 'Copied!' : 'Copy failed'));
  closeBoard.addEventListener('click', () => closeVisualBoard({ force: true }));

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
    placeBoard();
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
    renderCodingTasks();
  };

  const hitRects = () => {
    const rects = [];
    if (enabled) {
      const target = expanded ? row : dotBtn;
      const r = target.getBoundingClientRect();
      if (r.width && r.height) rects.push([r.left, r.top, r.width, r.height]);
      for (const entry of codingCards.values()) {
        const card = entry.card.getBoundingClientRect();
        if (card.width && card.height) rects.push([card.left, card.top, card.width, card.height]);
      }
    }
    if (boardOpen) {
      const r = board.getBoundingClientRect();
      if (r.width && r.height) rects.push([r.left, r.top, r.width, r.height]);
    }
    return rects;
  };

  R.dockRect = () => hitRects()[0] ?? null;
  R.dockRects = () => hitRects();
  R.dockHit = (x, y) => hitRects().some((r) => x >= r[0] && x <= r[0] + r[2] && y >= r[1] && y <= r[1] + r[3]);
  R.dock = {
    get enabled() { return enabled; },
    get expanded() { return enabled && expanded; },
    get boardOpen() { return boardOpen; },
    get boardPinned() { return boardPinned; },
    set send(fn) { sendReady = typeof fn === 'function'; sendFn = sendReady ? fn : () => {}; },
    update(next = {}) { state = { ...state, ...next }; render(); },
    place,
    collapse() { if (expanded) { expanded = false; render(); } },
    toast,
    clearToast,
    flashCard,
    ghostCursor,
    highlightTarget,
    visualBoard,
    closeBoard(options = {}) { return closeVisualBoard(options); },
    updateCodingTask,
    close() { state.on = false; expanded = false; clearToast(); closeVisualBoard({ force: true }); codingTasks.clear(); if (codingTicker) { clearInterval(codingTicker); codingTicker = 0; } renderCodingTasks(); while (flashes.length) removeFlash(flashes[0]); render(); },
  };

  addEventListener('resize', place);
  render();
})();
