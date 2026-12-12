// Phase 1: strictly read-only speculative prefetch + tiny in-memory VoiceAgentRAG cache. While the user is still
// talking, the heartbeat guesses which read-only evidence the next turn will need (active browser page, window list,
// problem log) and fetches it, so Cortex starts its turn with fresh context instead of paying 600–1500 ms of latency.
// Safety is enforced twice: plan inference only ever emits the allow-listed read-only tools, and every execution is
// re-checked against the allow-list immediately before the injected executor runs. Nothing here can mutate state.
// FIDES: the cached evidence keeps its taint metadata, and consumeFreshContext re-applies it to the new turn's session
// (startRequest resets the session; without this the untrusted page text would be laundered into a TRUSTED turn).
import { classifyPathConfidentiality } from './fides.mjs';
const ALLOWED_PREFETCH_TOOLS = new Set([
  'read_browser_page',
  'list_windows',
  'read_file',
  'search_files',
  'list_commitments',
  'problem_log', // only ever with {action:'read'} (see isAllowedPrefetchCall)
]);

/** A call is prefetchable only when it is one of the real read-only tools and problem_log is a read. */
export function isAllowedPrefetchCall(tool, args = {}) {
  const name = String(tool ?? '');
  if (!ALLOWED_PREFETCH_TOOLS.has(name)) return false;
  if (name === 'problem_log') return String(args?.action ?? '') === 'read';
  return true;
}

function inferReadOnlyPlan(interimText) {
  const t = String(interimText || '').trim();
  if (t.length < 12) return [];
  const plan = [];
  if (/\b(?:page|tab|browser|site|article|notepad|screen)\b|(?:পেজ|ট্যাব|ব্রাউজার|নোটপ্যাড|স্ক্রিন)/i.test(t)) {
    plan.push({ tool: 'read_browser_page', args: {} });
  }
  if (/\b(?:problem log|issue log|logged)\b|(?:প্রবলেম লগ)/i.test(t)) {
    plan.push({ tool: 'problem_log', args: { action: 'read' } });
  }
  if (/\b(?:window|app|open apps)\b|(?:উইন্ডো|অ্যাপ)/i.test(t)) {
    plan.push({ tool: 'list_windows', args: {} });
  }
  return plan.filter((step) => isAllowedPrefetchCall(step.tool, step.args));
}

function isTopicShift(prev, next) {
  if (!prev) return false;
  const pWords = new Set(prev.toLowerCase().split(/\s+/).filter((w) => w.length > 3));
  const nWords = String(next ?? '').toLowerCase().split(/\s+/).filter((w) => w.length > 3);
  if (!pWords.size || !nWords.length) return false;
  const overlap = nWords.filter((w) => pWords.has(w)).length;
  return overlap === 0 && nWords.length >= 3;
}

// Tool results come in several shapes (plain string, gg-agent {content:[...]} parts, {text}, or arbitrary objects).
// String(data) turned the parts form into "[object Object]", so extract the readable text before caching it.
function extractToolText(data) {
  if (data == null) return '';
  if (typeof data === 'string') return data;
  if (Array.isArray(data?.content)) {
    return data.content
      .map((p) => (typeof p === 'string' ? p : p?.text ?? ''))
      .filter(Boolean)
      .join('\n');
  }
  if (typeof data?.text === 'string') return data.text;
  try { return JSON.stringify(data); } catch { return String(data); }
}

export function createHeartbeatPrefetch({
  execReadOnlyTool,
  debounceMs = 350,
  ttlMs = 15_000,
  maxCacheEntries = 24,
} = {}) {
  if (typeof execReadOnlyTool !== 'function') throw new Error('createHeartbeatPrefetch needs execReadOnlyTool.');
  let timer = null;
  let activeAbort = null;
  let lastTranscript = '';
  const ragCache = new Map(); // key -> { data, at }

  function cancelPending() {
    if (timer) { clearTimeout(timer); timer = null; }
    if (activeAbort) { try { activeAbort.abort(); } catch {} activeAbort = null; }
  }

  function onInterimTranscript(text) {
    const clean = String(text || '').trim();
    if (!clean || clean === lastTranscript) return;
    // A subject change makes the cached evidence stale, not just the in-flight read: drop the whole cache too.
    if (isTopicShift(lastTranscript, clean)) { cancelPending(); ragCache.clear(); }
    lastTranscript = clean;

    const plan = inferReadOnlyPlan(clean);
    if (!plan.length) return;

    cancelPending();
    timer = setTimeout(async () => {
      timer = null;
      const ac = new AbortController();
      activeAbort = ac;
      for (const step of plan) {
        if (ac.signal.aborted) break;
        // Defence in depth: never execute a call that is not provably read-only, even if a plan was tampered with.
        if (!isAllowedPrefetchCall(step.tool, step.args)) continue;
        const key = `${step.tool}:${JSON.stringify(step.args)}`;
        const existing = ragCache.get(key);
        if (existing && Date.now() - existing.at < ttlMs) continue;
        try {
          const data = await execReadOnlyTool(step.tool, step.args, { signal: ac.signal });
          const text = extractToolText(data);
          if (!ac.signal.aborted && text) {
            ragCache.set(key, {
              data: text.slice(0, 2500),
              at: Date.now(),
              tool: step.tool,
              origin: `${step.tool}:${step.args?.path || step.args?.url || 'prefetched'}`,
              // The frame the next turn gets must carry its taint: a page is UNTRUSTED, a file can be private/secret.
              isUntrusted: step.tool === 'read_browser_page',
              confidentialityLevel: step.tool === 'read_file' ? classifyPathConfidentiality(step.args?.path) : 0,
            });
            if (ragCache.size > maxCacheEntries) {
              const oldestKey = ragCache.keys().next().value;
              ragCache.delete(oldestKey);
            }
          }
        } catch {}
      }
      if (activeAbort === ac) activeAbort = null;
    }, Math.max(0, Number(debounceMs) || 0));
    timer.unref?.();
  }

  function consumeFreshContext(fidesSession = null) {
    cancelPending();
    const now = Date.now();
    const out = [];
    for (const [key, entry] of ragCache.entries()) {
      if (now - entry.at <= ttlMs) {
        out.push(`[prefetched ${key}]: ${entry.data}`);
        // Re-apply the evidence's taint to this turn's FIDES session: resetTurn ran at the turn's start, so without
        // this the fresh <prefetched-context> would enter a TRUSTED turn with untrusted words (taint laundering).
        if (fidesSession && (entry.isUntrusted || entry.confidentialityLevel > 0)) {
          try {
            fidesSession.taintFromTool(entry.tool, {
              isUntrustedSource: entry.isUntrusted,
              confidentialityLevel: entry.confidentialityLevel,
              origin: entry.origin,
            });
          } catch {}
        }
      } else {
        ragCache.delete(key);
      }
    }
    return out.join('\n');
  }

  return {
    onInterimTranscript,
    consumeFreshContext,
    cancelPending,
    get cacheSize() { return ragCache.size; },
    ALLOWED_PREFETCH_TOOLS,
  };
}

export { ALLOWED_PREFETCH_TOOLS, isTopicShift, inferReadOnlyPlan };

export default createHeartbeatPrefetch;
