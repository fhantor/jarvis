// Phase 7: bounded, redacted X-Ray packet for the Cortex brain.
import { environmentSecrets, redactText } from '@kenkaiiii/gg-ai';

const TOTAL_BUDGET_MS = 450;
const FRONT_BUDGET_MS = 120;
const LEDGER_BUDGET_MS = 120;
const MARKS_BUDGET_MS = 250;
const SCREEN_BUDGET_MS = 350;
// A front lookup that resolves without leaving the microtask queue names the window for the marks cache; any
// real (native helper) lookup counts as "not resolved yet" and the last known window keys the cache instead.
const FRONT_HINT_GRACE_MS = 0;
const SENSITIVE_WINDOW = /1password|bitwarden|keepass|lastpass|dashlane|windows security|credential manager|auth\.json/i;
// Long-lived tokens and card-like numbers are redacted where they appear. Ordinary prose that merely mentions
// "password" or "api key" stays readable: only the token itself is secret.
const TOKEN_SECRET_PATTERNS = [
  /\b(sk-[a-zA-Z0-9_-]{16,})\b/g,
  /\b(AIza[0-9A-Za-z_-]{20,})\b/g,
  /\b(ghp_[A-Za-z0-9]{20,})\b/g,
  /\b(Bearer\s+[A-Za-z0-9._-]{16,})\b/gi,
  /\b(?:\d[ -]*?){13,19}\b/g,
];
const SENSITIVE_URL = /(?:brave|chrome|edge):\/\/(?:password-manager|settings\/passwords)/i;
const PRIORITY = { dom: 3, uia: 2, ocr: 1 };

const clip = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const jsonText = (value) => {
  try { return JSON.stringify(value ?? {}); } catch { return String(value ?? ''); }
};
function withTimeout(promise, ms, fallback) {
  let timer;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((resolve) => { timer = setTimeout(() => resolve(fallback), ms); }),
  ]).catch(() => fallback).finally(() => clearTimeout(timer));
}

export function createCortexPerception({
  frontData,
  guiMarks,
  browserBridge,
  getLiveVision,
  captureLiveFrame,
  liveLedger,
  getTurn = () => 0,
  getConfig = () => ({}),
  seesImages = () => false,
  log = () => {},
} = {}) {
  const secrets = environmentSecrets(process.env);
  let marksCache = null;
  let lastKnownWindow = null;
  // Every collection bumps this; only the newest collection may write marksCache, so a slow refresh whose
  // withTimeout already expired can never poison the 2s cache with stale turn/window marks.
  let marksGen = 0;

  // Inline, token-level redaction. Wiping a whole ledger line or window title because its prose happened to
  // contain "password" hid far more than it protected; an actual secret token still becomes [REDACTED].
  const redact = (text) => {
    let out = String(text ?? '');
    try { out = redactText(out, { secrets }); } catch {}
    for (const pattern of TOKEN_SECRET_PATTERNS) out = out.replace(pattern, '[REDACTED]');
    return out;
  };
  const activeWindowOf = (front) => [front?.app, front?.title, front?.url].filter(Boolean).join(' | ').slice(0, 240);
  const sameWindow = (left, right) => {
    const a = left?.activeWindow ?? left, b = right?.activeWindow ?? right;
    if (!a?.app && !a?.title) return true;
    return String(a?.app ?? '') === String(b?.app ?? '') && String(a?.title ?? '') === String(b?.title ?? '');
  };
  const frameBase64 = (frame) => {
    const data = frame?.buffer ?? frame?.data;
    if (!data) return null;
    return Buffer.isBuffer(data) ? data.toString('base64') : String(data);
  };

  async function collectMarks(activeWindow, budgetMs = MARKS_BUDGET_MS) {
    // The request number is part of the identity: reusing another request's marks makes tools reject them as
    // "from an earlier request", and a stale turn 0 made act_on_mark reject every fresh mark.
    const turn = Math.max(0, Math.floor(Number(typeof getTurn === 'function' ? getTurn() : 0) || 0));
    const gen = ++marksGen;
    if (marksCache && Date.now() - marksCache.at < 2000 && marksCache.window === activeWindow && marksCache.turn === turn) return marksCache.marks;
    let refreshed = [];
    if (typeof guiMarks?.refresh === 'function') {
      refreshed = await guiMarks.refresh({ turn, controls: [], ocr: [], domMon: null, timeoutMs: budgetMs });
    }
    if (!refreshed.length && typeof browserBridge?.interactive === 'function') {
      const page = await browserBridge.interactive();
      refreshed = Array.isArray(page?.elements) ? page.elements : [];
    }
    if (!refreshed.length && typeof guiMarks?.list === 'function') refreshed = guiMarks.list();
    const marks = Array.isArray(refreshed) ? refreshed : [];
    if (gen === marksGen) marksCache = { at: Date.now(), window: activeWindow, turn, marks };
    return marks;
  }

  async function capturePerception({ needScreen = true, signal = null } = {}) {
    const started = Date.now();
    const cfg = getConfig() ?? {};
    let front = null;
    const frontPromise = withTimeout(Promise.resolve().then(() => frontData?.()), FRONT_BUDGET_MS, null)
      .then((value) => { front = value; return value; });
    const ledgerPromise = withTimeout(Promise.resolve().then(() => liveLedger?.snapshot?.() ?? null).then((value) => clip(jsonText(value), 800)), LEDGER_BUDGET_MS, '');
    const screenConfigured = needScreen !== false
      && cfg.liveVision !== false
      && cfg.cortexVision !== 'off'
      && (cfg.cortexVision === 'on' || seesImages(cfg.provider, cfg.model));
    const screenshotPromise = screenConfigured ? withTimeout(Promise.resolve().then(async () => {
      const cached = getLiveVision?.()?.lastFrame?.();
      if (cached && Date.now() - Number(cached.capturedAt || 0) < 3000) return { frame: cached, cached: true };
      if (typeof captureLiveFrame !== 'function') return null;
      return { frame: await captureLiveFrame('cortex', { target: 'front' }), cached: false };
    }), SCREEN_BUDGET_MS, null) : Promise.resolve(null);
    // Marks run beside the other three probes, so the whole packet stays inside TOTAL_BUDGET_MS instead of
    // paying for a serial collection after the screenshot. They never require the resolved active window: a fast
    // front lookup names the window for the 2s cache, otherwise the last known window keys it; if the window that
    // really resolves differs, the marks are refetched once instead of being relabelled onto another window.
    let marksKey = null;
    const marksPromise = withTimeout(Promise.resolve().then(async () => {
      await Promise.race([frontPromise, new Promise((resolve) => { const timer = setTimeout(resolve, FRONT_HINT_GRACE_MS); timer.unref?.(); })]);
      marksKey = front ? activeWindowOf(front) : lastKnownWindow;
      return collectMarks(marksKey);
    }), MARKS_BUDGET_MS, []);
    let [frontResult, ledger, screenshot, marks] = await Promise.all([frontPromise, ledgerPromise, screenshotPromise, marksPromise]);
    if (signal?.aborted) return { text: '', image: null, activeWindow: '', elapsedMs: Date.now() - started };
    const activeWindow = activeWindowOf(frontResult);
    // A cache entry fetched for the last known window may belong to a different window than the one now in front:
    // never relabel it, refetch once for the real window inside what is left of the packet budget (first marks win
    // on timeout).
    if (activeWindow && marksKey && activeWindow !== marksKey) {
      const remaining = Math.max(80, TOTAL_BUDGET_MS - (Date.now() - started) - 20);
      const refetched = await withTimeout(collectMarks(activeWindow, remaining), remaining, null);
      if (Array.isArray(refetched) && refetched.length) marks = refetched;
    }
    if (activeWindow) lastKnownWindow = activeWindow;
    const selected = (Array.isArray(marks) ? marks : []).slice().sort((a, b) => (PRIORITY[b.source] ?? 0) - (PRIORITY[a.source] ?? 0)).slice(0, 35);
    const markLines = selected.map((mark) => {
      const bounds = Array.isArray(mark.bounds) ? mark.bounds.map((n) => Math.round(Number(n) || 0)).join(',') : '';
      const state = clip(jsonText(mark.state ?? {}), 60);
      return `- [#${mark.id ?? '?'}] ${mark.role ?? 'el'} "${clip(mark.label ?? '', 60)}" bounds=${bounds} state=${state}`;
    });
    const sensitiveMark = selected.some((mark) => mark.sensitive === true && mark.state?.focused === true);
    const sensitiveWindow = SENSITIVE_WINDOW.test(activeWindow) || SENSITIVE_URL.test(String(frontResult?.url ?? ''));
    const screenshotAllowed = screenConfigured && !sensitiveWindow && !sensitiveMark;

    let image = null, screenshotNote = '';
    if (needScreen !== false && (sensitiveWindow || sensitiveMark)) screenshotNote = '[screenshot omitted: sensitive credential screen]';
    if (screenshotAllowed && screenshot) {
      const frame = screenshot.frame;
      const matches = sameWindow(frontResult, frame?.activeWindow);
      const data = matches ? frameBase64(frame) : null;
      if (data) image = { type: 'image', data, mediaType: frame?.mimeType || 'image/jpeg' };
      else screenshotNote = '[screenshot unavailable or stale]';
    } else if (screenConfigured && !screenshot) {
      screenshotNote = '[screenshot unavailable]';
    }

    const perception = [
      activeWindow ? `Active window: ${redact(activeWindow)}` : 'Active window: unavailable',
      markLines.length ? `X-Ray marks (${markLines.length}):\n${markLines.map(redact).join('\n')}` : 'X-Ray marks: none available',
      ledger ? `Recent ledger:\n${redact(ledger)}` : '',
      screenshotNote,
    ].filter(Boolean).join('\n\n');
    const prefix = '<perception>\n', suffix = '\n</perception>';
    const bounded = perception.slice(0, Math.max(0, 3500 - prefix.length - suffix.length));
    const result = { text: `${prefix}${bounded}${suffix}`, image, activeWindow, elapsedMs: Date.now() - started };
    log('cortex_perception', { ms: result.elapsedMs, marks: selected.length, image: !!image, redacted: perception.includes('[REDACTED]') || perception.includes('[sensitive') });
    return result;
  }

  return { capturePerception };
}

export default createCortexPerception;
