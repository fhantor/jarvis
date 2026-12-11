// Phase 7: bounded, redacted X-Ray packet for the Cortex brain.
import { REDACTION_MARKER, environmentSecrets, redactText } from '@kenkaiiii/gg-ai';

const TOTAL_BUDGET_MS = 450;
const SECRETISH = /\b(?:\d[ -]?){12,19}\b|\b(?:password|passcode|passphrase|pin code|api key|secret key|access token|2fa code|one-time code)\b/i;
const SENSITIVE_WINDOW = /1password|bitwarden|keepass|lastpass|dashlane|windows security|credential manager|auth\.json/i;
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
  getConfig = () => ({}),
  seesImages = () => false,
  log = () => {},
} = {}) {
  const secrets = environmentSecrets(process.env);
  let marksCache = null;

  const redact = (text) => {
    let out = String(text ?? '');
    try { out = redactText(out, { secrets }); } catch {}
    if (out.includes(REDACTION_MARKER) || SECRETISH.test(out)) return '[sensitive text omitted]';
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

  async function collectMarks(activeWindow) {
    if (marksCache && Date.now() - marksCache.at < 2000 && marksCache.window === activeWindow) return marksCache.marks;
    const browser = /(?:brave|chrome|chromium|edge|firefox)/i.test(activeWindow);
    let refreshed = [];
    if (browser && typeof browserBridge?.interactive === 'function') {
      const page = await browserBridge.interactive();
      refreshed = Array.isArray(page?.elements) ? page.elements : [];
    }
    if (!refreshed.length && typeof guiMarks?.refresh === 'function') {
      refreshed = await guiMarks.refresh({ turn: 0, controls: [], ocr: [], domMon: null, timeoutMs: 250 });
    }
    if (!refreshed.length && !browser && typeof browserBridge?.interactive === 'function') {
      const page = await browserBridge.interactive();
      refreshed = Array.isArray(page?.elements) ? page.elements : [];
    }
    if (!refreshed.length && typeof guiMarks?.list === 'function') refreshed = guiMarks.list();
    const marks = Array.isArray(refreshed) ? refreshed : [];
    marksCache = { at: Date.now(), window: activeWindow, marks };
    return marks;
  }

  async function capturePerception({ needScreen = true, signal = null } = {}) {
    const started = Date.now();
    const cfg = getConfig() ?? {};
    const frontPromise = withTimeout(Promise.resolve().then(() => frontData?.()), 120, null);
    const ledgerPromise = withTimeout(Promise.resolve().then(() => liveLedger?.snapshot?.() ?? null).then((value) => clip(jsonText(value), 800)), 120, '');
    const screenConfigured = needScreen !== false
      && cfg.liveVision !== false
      && cfg.cortexVision !== 'off'
      && (cfg.cortexVision === 'on' || seesImages(cfg.provider, cfg.model));
    const screenshotPromise = screenConfigured ? withTimeout(Promise.resolve().then(async () => {
      const cached = getLiveVision?.()?.lastFrame?.();
      if (cached && Date.now() - Number(cached.capturedAt || 0) < 3000) return { frame: cached, cached: true };
      if (typeof captureLiveFrame !== 'function') return null;
      return { frame: await captureLiveFrame('cortex', { target: 'front' }), cached: false };
    }), 350, null) : Promise.resolve(null);
    const [front, ledger, screenshot] = await Promise.all([frontPromise, ledgerPromise, screenshotPromise]);
    if (signal?.aborted) return { text: '', image: null, activeWindow: '', elapsedMs: Date.now() - started };
    const activeWindow = activeWindowOf(front);
    const marks = await withTimeout(Promise.resolve().then(() => collectMarks(activeWindow)), 250, []);
    if (signal?.aborted) return { text: '', image: null, activeWindow: '', elapsedMs: Date.now() - started };
    const selected = (Array.isArray(marks) ? marks : []).slice().sort((a, b) => (PRIORITY[b.source] ?? 0) - (PRIORITY[a.source] ?? 0)).slice(0, 35);
    const markLines = selected.map((mark) => {
      const bounds = Array.isArray(mark.bounds) ? mark.bounds.map((n) => Math.round(Number(n) || 0)).join(',') : '';
      const state = clip(jsonText(mark.state ?? {}), 60);
      return `- [#${mark.id ?? '?'}] ${mark.role ?? 'el'} "${clip(mark.label ?? '', 60)}" bounds=${bounds} state=${state}`;
    });
    const sensitiveMark = selected.some((mark) => mark.sensitive === true && mark.state?.focused === true);
    const sensitiveWindow = SENSITIVE_WINDOW.test(activeWindow) || SENSITIVE_URL.test(String(front?.url ?? ''));
    const screenshotAllowed = screenConfigured && !sensitiveWindow && !sensitiveMark;

    let image = null, screenshotNote = '';
    if (needScreen !== false && (sensitiveWindow || sensitiveMark)) screenshotNote = '[screenshot omitted: sensitive credential screen]';
    if (screenshotAllowed && screenshot) {
      const frame = screenshot.frame;
      const matches = sameWindow(front, frame?.activeWindow);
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
    log('cortex_perception', { ms: result.elapsedMs, marks: selected.length, image: !!image, redacted: perception.includes('[sensitive') });
    return result;
  }

  return { capturePerception };
}

export default createCortexPerception;
