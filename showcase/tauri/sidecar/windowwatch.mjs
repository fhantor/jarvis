// Event-driven active-window context. Preferred source is a `jarvis-hands watch-front` line stream; polling
// `getFront()` and explicit `notifyFront()` pushes use the same signature/debounce path, so switching between
// them never duplicates a change. Nothing here starts a tool call or talks to the model.
export function createWindowWatcher({ getFront = null, onChange = () => {}, shouldRun = () => true, intervalMs = 1500, debounceMs = 400, spawnWatch = null } = {}) {
  let running = false, child = null, timer = null, pollTimer = null, restart = null, generation = 0;
  let last = null, fired = null, info = null;

  const signature = (f) => `${f?.app ?? ''}\0${f?.title ?? ''}\0${f?.url ?? ''}`;
  const normalized = (f) => ({ app: String(f?.app ?? ''), title: String(f?.title ?? ''), url: f?.url == null ? '' : String(f.url), pid: f?.pid ?? null, hwnd: f?.hwnd ?? null });

  function arm() {
    if (timer) clearTimeout(timer);
    timer = null;
    if (!running || !shouldRun() || last === null || last === fired) return;
    timer = setTimeout(() => {
      timer = null;
      if (!running || !shouldRun() || last === null || last === fired) return;
      fired = last;
      onChange({ ...info, changed: true, reason: 'window_switch' });
    }, debounceMs);
    timer.unref?.();
  }

  function notifyFront(f) {
    if (!f || (!f.app && !f.title)) return; // no real foreground window yet
    const next = signature(f);
    last = next;
    info = normalized(f);
    if (last === fired) {
      if (timer) { clearTimeout(timer); timer = null; }
      return;
    }
    arm();
  }

  function killChild() {
    const c = child;
    child = null;
    try { c?.kill?.(); } catch { /* already gone */ }
  }

  function attach(c) {
    if (!c?.stdout) return false;
    let buf = '';
    c.stdout.on('data', (d) => {
      buf += String(d);
      for (let k; (k = buf.indexOf('\n')) >= 0; buf = buf.slice(k + 1)) {
        try {
          const m = JSON.parse(buf.slice(0, k));
          if (m?.type === 'front_changed') notifyFront(m);
        } catch { /* ignore a half line or a stray message */ }
      }
    });
    c.on?.('error', () => {});
    c.on?.('exit', () => {
      if (child !== c || !running) return;
      child = null;
      // A crashed watcher must not take context away: poll in the meantime and try to relaunch once.
      const g = generation;
      if (restart) clearTimeout(restart);
      restart = setTimeout(() => { restart = null; if (running && g === generation && !child) launch(); }, Math.max(2000, intervalMs));
      restart.unref?.();
    });
    return true;
  }

  function launch() {
    if (typeof spawnWatch !== 'function') return;
    try {
      const c = spawnWatch();
      child = attach(c) ? c : null;
    } catch { child = null; }
  }

  async function poll() {
    if (!running || typeof getFront !== 'function') return;
    try { const f = await getFront(); if (f && running) notifyFront(f); } catch { /* a slow helper is not an event */ }
  }

  return {
    start() {
      if (running) return;
      running = true;
      generation++;
      launch();
      if (typeof getFront === 'function') {
        poll();
        pollTimer = setInterval(poll, Math.max(100, intervalMs));
        pollTimer.unref?.();
      }
    },
    stop() {
      running = false;
      generation++;
      if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
      if (timer) { clearTimeout(timer); timer = null; }
      if (restart) { clearTimeout(restart); restart = null; }
      killChild();
    },
    current: () => info,
    notifyFront: (f) => { if (running) notifyFront(f); },
    get running() { return running; },
  };
}
