// Change-driven, throttled Live screen vision stream (pushImage with passive: true).
// Runs only while the Live call is in active_call with Watch enabled; pauses automatically in Soft Sleep / Standby.
import { createHash } from 'node:crypto';

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

export function createLiveVision({
  captureFrame,
  pushImage,
  isReady = () => true,
  intervalMs = 2500,
  minGapMs = 2500,
  windowGapMs = 1500,
  turnGapMs = 4000,
  hash = sha256,
  now = Date.now,
  log = () => {},
} = {}) {
  let running = false;
  let timer = null;
  let inFlight = false;
  let lastHash = '';
  let lastSentAt = 0;
  let lastWinAt = 0;
  let lastTurnAt = 0;

  async function captureNow(reason = 'tick', { force = false, bypassGap = false } = {}) {
    if (!running || inFlight || !isReady()) return false;
    const elapsed = now() - lastSentAt;
    if (!force && !bypassGap && lastSentAt > 0 && elapsed < minGapMs) return false;

    inFlight = true;
    try {
      const frame = await captureFrame(reason);
      if (!running || !isReady() || !frame?.data?.length) return false;
      const digest = hash(frame.data);
      if (!force && digest && digest === lastHash) return false;
      lastHash = digest || '';
      lastSentAt = now();
      pushImage(frame.data, frame.mimeType || 'image/jpeg', { passive: true, reason });
      log('live_vision', { reason, bytes: frame.data.length });
      return true;
    } catch (err) {
      log('live_vision_error', { reason, error: String(err?.message ?? err).slice(0, 120) });
      return false;
    } finally {
      inFlight = false;
    }
  }

  function start() {
    if (running) return false;
    running = true;
    if (timer) clearInterval(timer);
    timer = null;
    if (intervalMs > 0) {
      timer = setInterval(() => {
        captureNow('interval').catch(() => {});
      }, intervalMs);
      timer.unref?.();
    }
    captureNow('start', { force: true, bypassGap: true }).catch(() => {});
    return true;
  }

  function stop() {
    const was = running;
    running = false;
    if (timer) { clearInterval(timer); timer = null; }
    lastHash = '';
    lastWinAt = 0;
    lastTurnAt = 0;
    return was;
  }

  function onWindowChange(w) {
    if (!running || !isReady()) return Promise.resolve(false);
    const t = now();
    if (lastWinAt > 0 && t - lastWinAt < windowGapMs) return Promise.resolve(false);
    const app = String(w?.app ?? '').trim();
    return captureNow(app ? `window_switch:${app}` : 'window_switch', { force: false, bypassGap: true }).then((ok) => {
      if (ok) lastWinAt = now();
      return ok;
    });
  }

  function onTurnStart() {
    if (!running || !isReady()) return Promise.resolve(false);
    const t = now();
    if (lastTurnAt > 0 && t - lastTurnAt < turnGapMs) return Promise.resolve(false);
    return captureNow('turn_start', { force: false, bypassGap: true }).then((ok) => {
      if (ok) lastTurnAt = now();
      return ok;
    });
  }

  return {
    get active() { return running; },
    start,
    stop,
    captureNow,
    onWindowChange,
    onTurnStart,
  };
}
