// Change-driven, throttled Live screen vision stream (pushImage with passive: true).
// Runs only while the Live call is in active_call with Watch enabled; pauses automatically in Soft Sleep / Standby.
// In dual_brain mode Gemini Live delegates screen reading to Cortex, so the frame is still captured and kept as the
// local lastFrame cache for Cortex perception but never pushed over the Live WebSocket (no video tokens) unless the
// caller asks for an explicit send or isStreaming() turns true (direct_live).
import { createHash } from 'node:crypto';

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

export function createLiveVision({
  captureFrame,
  pushImage,
  isReady = () => true,
  isStreaming = null, // optional callback: false keeps capturing/caching for Cortex but sends no Live frames
  roiMode = 'full',
  getActiveWindowBounds = null,
  getScreenBounds = null,
  intervalMs = 2500,
  minGapMs = 2500,
  windowGapMs = 1500,
  turnGapMs = 4000,
  hash = sha256,
  now = Date.now,
  log = () => {},
  onActiveWindow = null,
} = {}) {
  let running = false;
  let timer = null;
  let inFlight = false;
  let lastHash = '';
  let lastSentAt = 0;
  let lastWinAt = 0;
  let lastTurnAt = 0;
  let pendingReason = null;
  let lastStampedWindow = '';
  let lastFrame = null;
  const streaming = () => (typeof isStreaming === 'function' ? !!isStreaming() : true); // no callback: old behaviour
  const reasonPriority = (reason) => reason === 'window_switch' || String(reason).startsWith('window_switch:') ? 3
    : reason === 'turn_start' ? 2
      : reason === 'start' ? 1 : 0;

  async function resolveTarget() {
    if (roiMode === 'active_window') return 'front';
    if (roiMode === 'full' && typeof getActiveWindowBounds === 'function' && typeof getScreenBounds === 'function') {
      try {
        const [wb, sb] = await Promise.all([getActiveWindowBounds(), getScreenBounds()]);
        const ww = Number(wb?.[2]) || 0, wh = Number(wb?.[3]) || 0;
        const sw = Number(sb?.[2]) || 0, sh = Number(sb?.[3]) || 0;
        if (ww > 0 && wh > 0 && sw > 0 && sh > 0 && (ww * wh) / (sw * sh) < 0.75) {
          return 'front';
        }
      } catch { /* fall back to full screen */ }
    }
    return 'screen';
  }

  async function captureNow(reason = 'tick', opts = {}) {
    const { force = false, bypassGap = false } = opts;
    if (!running || !isReady()) return false;
    if (inFlight) {
      if (reasonPriority(reason) >= reasonPriority(pendingReason)) pendingReason = reason;
      return false;
    }
    const elapsed = now() - lastSentAt;
    if (!force && !bypassGap && lastSentAt > 0 && elapsed < minGapMs) return false;

    inFlight = true;
    try {
      const target = await resolveTarget();
      const frame = await captureFrame(reason, { target });
      if (!running || !isReady() || !frame?.data?.length) return false;
      lastFrame = { buffer: frame.data, capturedAt: now(), activeWindow: frame.activeWindow ?? null, mimeType: frame.mimeType || 'image/jpeg' };
      const stamp = frame.activeWindow;
      const stampKey = stamp?.app || stamp?.title ? `${stamp.app ?? ''}|${stamp.title ?? ''}` : '';
      if (stampKey && stampKey !== lastStampedWindow) {
        lastStampedWindow = stampKey;
        try { onActiveWindow?.(stamp); } catch {}
      }
      const digest = hash(frame.data);
      // Capture always refreshes lastFrame (Cortex perception reads it); only an allowed stream or an explicit request
      // pays for a Live video frame.
      if (opts.explicit !== true && !streaming()) return false;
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
      const nextReason = pendingReason;
      if (nextReason && running && isReady()) {
        pendingReason = null;
        Promise.resolve().then(() => captureNow(nextReason, { bypassGap: true })).catch(() => {});
      }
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
    pendingReason = null;
    lastStampedWindow = '';
    lastFrame = null;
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
    lastFrame: () => lastFrame,
  };
}
