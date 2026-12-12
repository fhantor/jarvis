// Phase 7: adapter from the Cortex loop to gg-agent/gg-ai without a bespoke wire protocol.
import { Agent } from '@kenkaiiii/gg-agent';
import { environmentSecrets, redactText } from '@kenkaiiii/gg-ai';
import { ClaudeCodeAgent } from './claudecode.mjs';
import { agentEvents, stallWatch } from './agentstream.mjs';
import { createGatewayFetch } from './local.mjs';

const VISION_REJECT = /image|vision|multimodal|content.*type/i;
const usageOf = (usage = {}) => ({
  inputTokens: Number(usage.inputTokens ?? usage.input ?? usage.prompt_tokens) || 0,
  outputTokens: Number(usage.outputTokens ?? usage.output ?? usage.completion_tokens) || 0,
  cacheReadTokens: Number(usage.cacheRead ?? usage.cacheReadTokens ?? usage.prompt_cache_hit_tokens) || 0,
  cacheWriteTokens: Number(usage.cacheWrite ?? usage.cacheWriteTokens ?? usage.prompt_cache_miss_tokens) || 0,
});
// DeepSeek reports prompt-cache numbers in snake_case with prompt_tokens INCLUSIVE of cached tokens; Anthropic and
// gg-agent report camelCase with inputTokens EXCLUSIVE of cacheRead/cacheWrite. Normalise both, clamp the hit rate to
// [0,1] (the exclusive form used to divide hit by uncached input and report 900%), and carry output tokens through.
export function extractCacheMetrics(usage = {}) {
  const hit = Math.max(0, Number(usage.prompt_cache_hit_tokens ?? usage.cacheRead ?? 0) || 0);
  const miss = Math.max(0, Number(usage.prompt_cache_miss_tokens ?? usage.cacheWrite ?? 0) || 0);
  const out = Math.max(0, Number(usage.completion_tokens ?? usage.output ?? usage.outputTokens ?? 0) || 0);

  let totalPrompt;
  if (usage.prompt_tokens != null) {
    totalPrompt = Math.max(0, Number(usage.prompt_tokens) || 0);
  } else {
    const rawIn = Math.max(0, Number(usage.input ?? usage.inputTokens ?? 0) || 0);
    totalPrompt = Math.max(rawIn + hit + miss, hit + miss);
  }

  const uncachedIn = Math.max(0, totalPrompt - hit - miss);
  const rawRate = totalPrompt > 0 ? hit / totalPrompt : 0;
  const hitRate = Number(Math.min(1, Math.max(0, rawRate)).toFixed(3));
  return { hit, miss, uncachedIn, totalPrompt, outputTokens: out, hitRate };
}
const EMPTY_CACHE_METRICS = Object.freeze({ hit: 0, miss: 0, uncachedIn: 0, totalPrompt: 0, outputTokens: 0, hitRate: 0 });
// Deterministic tool order is part of the cacheable prefix: a reordered tools array would bust the provider prompt
// cache even with an identical system message. Sorted defensively here so no caller can drift.
const canonicalTools = (tools) => (Array.isArray(tools) ? [...tools] : [])
  .sort((a, b) => String(a?.name ?? '').localeCompare(String(b?.name ?? '')));
const textOnly = (content) => Array.isArray(content)
  ? content.filter((part) => part?.type === 'text').map((part) => part.text).join('\n')
  : String(content ?? '');

export function createCortexAdapter({
  getModelConfig,
  credsFor,
  claudeCodeRoute,
  fetchImpl = fetch,
  log = () => {},
  runTurn = null,
  makeAgent = null,
  toolCeilingMs = 180_000,
  onCacheMetrics = null,
} = {}) {
  if (typeof getModelConfig !== 'function') throw new Error('getModelConfig is required.');
  if (typeof credsFor !== 'function') throw new Error('credsFor is required.');
  const secrets = environmentSecrets(process.env);
  let sessionCacheHits = 0, sessionCacheTotal = 0;
  const cacheStats = () => ({
    hits: sessionCacheHits,
    total: sessionCacheTotal,
    hitRate: sessionCacheTotal > 0 ? Number((sessionCacheHits / sessionCacheTotal).toFixed(3)) : 0,
  });
  // Every real usage updates the rolling session rate; the metric object is also logged and handed to the caller
  // (sidekick appends it to usage.jsonl).
  const recordCacheUsage = (usage) => {
    const metrics = extractCacheMetrics(usage);
    const prompt = metrics.totalPrompt > 0 ? metrics.totalPrompt : metrics.hit + metrics.miss;
    if (prompt > 0) { sessionCacheHits += metrics.hit; sessionCacheTotal += prompt; }
    try { onCacheMetrics?.(metrics); } catch {}
    return metrics;
  };
  const logCacheTurn = (metrics) => {
    log('cortex_cache', { hit: metrics.hit, miss: metrics.miss, uncachedIn: metrics.uncachedIn, totalPrompt: metrics.totalPrompt, outputTokens: metrics.outputTokens, hitRate: metrics.hitRate, sessionHitRate: cacheStats().hitRate });
    return metrics;
  };

  async function completeOnce({ system, history, userContent, tools, maxSteps, timeoutMs, stepStallMs, toolCeilingMs: turnToolCeilingMs, signal, onToolStart, onToolEnd, disableImage = false }) {
    const sortedTools = canonicalTools(tools);
    if (runTurn) {
      const out = await runTurn({ system, history, userContent, tools: sortedTools, signal, timeoutMs, maxSteps, disableImage });
      const cacheMetrics = logCacheTurn(recordCacheUsage(out?.usage));
      return {
        text: String(out?.text ?? ''),
        usage: usageOf(out?.usage),
        toolSteps: Math.max(0, Number(out?.toolSteps) || 0),
        imageFallbackUsed: !!out?.imageFallbackUsed || !!disableImage,
        cacheMetrics,
      };
    }
    const cfg = getModelConfig();
    const provider = String(cfg?.provider ?? '');
    const model = String(cfg?.model ?? '');
    if (!provider || !model) throw new Error('A Cortex provider and model are required.');
    const controller = new AbortController();
    // A manual timeout instead of AbortSignal.timeout: a running tool (an Allow prompt, a slow action) is not the
    // turn going stale, so the budget pauses while tools run and re-arms with the full budget when they finish.
    const timeoutBudgetMs = Math.max(1000, Number(timeoutMs) || 90_000);
    const timeoutController = new AbortController();
    // A legitimate tool may wait on the user's Allow, so the turn timer pauses while tools run; this separate hard
    // ceiling bounds the whole tool-running window so one hung tool cannot stall the turn forever.
    const toolCeilingBudgetMs = Math.max(1000, Number(turnToolCeilingMs ?? toolCeilingMs) || 180_000);
    let timeoutTimer = null;
    let toolCeilingTimer = null;
    let internalAbortReason = '';
    const armTimeout = () => {
      clearTimeout(timeoutTimer);
      timeoutTimer = setTimeout(() => {
        timeoutTimer = null;
        internalAbortReason ||= `Cortex turn timed out after ${Math.round(timeoutBudgetMs / 1000)}s.`;
        timeoutController.abort();
      }, timeoutBudgetMs);
    };
    const turnSignal = AbortSignal.any([timeoutController.signal, controller.signal, ...(signal ? [signal] : [])]);
    const cc = typeof claudeCodeRoute === 'function' ? await claudeCodeRoute(provider).catch(() => null) : null;
    const credentials = cc ? null : await credsFor(provider, model);
    if (!cc && provider !== 'local' && !credentials?.accessToken) throw new Error(`No credentials for ${provider}.`);
    const common = {
      provider, model, system, priorMessages: history,
      tools: sortedTools, maxTurns: Math.max(1, Number(maxSteps) || 12),
      thinking: cfg.thinking, signal: turnSignal,
      ...(cfg.modelInfo ? { modelInfo: cfg.modelInfo } : {}),
      ...(disableImage ? { supportsImages: false } : {}),
    };
    const kind = cc ? 'claude-code' : 'agent';
    const options = cc
      ? { ...common, executable: cc.executable, env: cc.env, cwd: cfg.cwd }
      : {
        ...common,
        fetch: createGatewayFetch(fetchImpl),
        resolveCredentials: async () => ({ apiKey: credentials?.accessToken ?? '', ...(credentials?.accountId !== undefined ? { accountId: credentials.accountId } : {}) }),
        baseUrl: credentials?.baseUrl,
        cacheRetention: 'long',
        promptCacheKey: 'jarvis-cortex',
        transportSessionId: 'jarvis-cortex',
        onContextPrepared: undefined,
      };
    const agent = typeof makeAgent === 'function'
      ? await makeAgent({ kind, options, config: cfg })
      : cc ? new ClaudeCodeAgent(options) : new Agent(options);
    if (!agent?.prompt) throw new Error('Cortex agent construction returned no prompt stream.');
    let text = '', toolSteps = 0, toolDepth = 0;
    // A multi-step turn emits one turn_end per LLM step: accumulate them instead of overwriting, so a tool-heavy
    // turn's usage and provider prompt-cache telemetry cover every step (the old code kept only the last one).
    const acc = {
      in: 0, out: 0, cacheRead: 0, cacheWrite: 0, // normalized usageOf sums
      hit: 0, miss: 0, output: 0, // per-step cache split sums (from extractCacheMetrics)
      inclusivePrompt: 0, inclusiveSeen: false, exclusivePrompt: 0, // DeepSeek inclusive vs gg-agent exclusive totals
    };
    let usage = usageOf();
    // The accumulated buckets are also what an abort must report: steps that completed before the abort really did
    // cost tokens, so their usage/cache metrics must not vanish into EMPTY_CACHE_METRICS.
    const accumulatedUsage = () => ({ inputTokens: acc.in, outputTokens: acc.out, cacheReadTokens: acc.cacheRead, cacheWriteTokens: acc.cacheWrite });
    const accumulatedMetricsRaw = () => {
      // Sum the per-step prompt totals: DeepSeek's inclusive prompt_tokens and gg-agent's exclusive input can both show
      // up across steps, and either way no step may be lost. prompt_tokens is only passed when a provider sent it.
      const raw = {
        prompt_cache_hit_tokens: acc.hit, prompt_cache_miss_tokens: acc.miss,
        cacheRead: acc.hit, cacheWrite: acc.miss,
        completion_tokens: acc.output,
      };
      const totalPrompt = acc.inclusivePrompt + acc.exclusivePrompt;
      if (acc.inclusiveSeen) raw.prompt_tokens = totalPrompt;
      else raw.input = Math.max(0, totalPrompt - acc.hit - acc.miss);
      return raw;
    };
    // Internal aborts are honest failures, not a user barge-in: the caller must never go silent for them.
    const internalAbort = () => {
      log('cortex_turn_aborted', { reason: internalAbortReason.slice(0, 160), steps: Math.max(0, Number(toolSteps) || 0) });
      return {
        text: '', usage: accumulatedUsage(), toolSteps, timedOut: true, error: internalAbortReason, imageFallbackUsed: false,
        cacheMetrics: logCacheTurn(recordCacheUsage(accumulatedMetricsRaw())),
      };
    };
    const watchdog = stallWatch(Math.max(1000, Number(stepStallMs) || 35_000), () => {
      internalAbortReason ||= 'Cortex LLM step stalled';
      controller.abort();
    });
    armTimeout();
    try {
      for await (const event of agentEvents(agent.prompt(userContent))) {
        watchdog.event(event);
        if (event.type === 'text_delta') text += String(event.text ?? '');
        else if (event.type === 'tool_call_start') {
          // A tool may wait on the user's Allow, so it pauses the turn timeout (stallWatch pauses itself too).
          toolDepth++;
          clearTimeout(timeoutTimer); timeoutTimer = null;
          // One ceiling covers the whole stretch with tools running: it fires only if back-to-back tools together
          // exceed the ceiling, and is cleared as soon as the last tool ends.
          if (!toolCeilingTimer) {
            toolCeilingTimer = setTimeout(() => {
              toolCeilingTimer = null;
              if (toolDepth <= 0) return;
              internalAbortReason ||= 'Cortex tool did not finish in time';
              log('cortex_tool_ceiling', { ms: toolCeilingBudgetMs, tools: toolDepth });
              controller.abort();
            }, toolCeilingBudgetMs);
          }
          toolSteps++;
          try { onToolStart?.(event.name, event.args); } catch {}
        } else if (event.type === 'tool_call_end') {
          if (toolDepth > 0) toolDepth--;
          if (toolDepth === 0) {
            clearTimeout(toolCeilingTimer); toolCeilingTimer = null;
            armTimeout(); // the full budget again once the last tool finished
          }
          try { onToolEnd?.(event.result, event.isError); } catch {}
        } else if (event.type === 'turn_end') {
          const stepUsage = event.usage || {};
          const u = usageOf(stepUsage);
          acc.in += u.inputTokens || 0;
          acc.out += u.outputTokens || 0;
          acc.cacheRead += u.cacheReadTokens || 0;
          acc.cacheWrite += u.cacheWriteTokens || 0;
          const step = extractCacheMetrics(stepUsage);
          acc.hit += step.hit;
          acc.miss += step.miss;
          acc.output += step.outputTokens;
          if (stepUsage.prompt_tokens != null) {
            acc.inclusiveSeen = true;
            acc.inclusivePrompt += Number(stepUsage.prompt_tokens) || 0; // inclusive: already holds hit + miss
          } else {
            acc.exclusivePrompt += step.totalPrompt; // exclusive: input + hit + miss
          }
        }
        else if (event.type === 'error') throw event.error;
      }
      if (internalAbortReason) return internalAbort();
    } catch (error) {
      if (internalAbortReason) return internalAbort();
      throw error;
    } finally {
      watchdog.stop();
      clearTimeout(timeoutTimer);
      clearTimeout(toolCeilingTimer);
      toolCeilingTimer = null;
    }
    usage = accumulatedUsage();
    const cacheMetrics = logCacheTurn(recordCacheUsage(accumulatedMetricsRaw()));
    return { text, usage, toolSteps, imageFallbackUsed: disableImage, cacheMetrics };
  }

  async function completeTurn(opts = {}) {
    if (opts.signal?.aborted) return { text: '', usage: usageOf(), toolSteps: 0, aborted: true, reason: 'user_abort', imageFallbackUsed: false, cacheMetrics: EMPTY_CACHE_METRICS };
    const hadImage = Array.isArray(opts.userContent) && opts.userContent.some((part) => part?.type === 'image');
    try {
      return { ...(await completeOnce({ ...opts, disableImage: false })), aborted: false };
    } catch (error) {
      // Only the caller's own signal means the user cut in (barge-in / emergency abort). Internal timeouts and
      // stalls come back from completeOnce as timedOut with honest error text, never as aborted, so the caller
      // always has something to say instead of going silent.
      if (opts.signal?.aborted) return { text: '', usage: usageOf(), toolSteps: 0, aborted: true, reason: 'user_abort', imageFallbackUsed: false, cacheMetrics: EMPTY_CACHE_METRICS };
      if (hadImage && VISION_REJECT.test(String(error?.message ?? error))) {
        const textContent = textOnly(opts.userContent);
        log('cortex_image_fallback', { reason: String(error?.message ?? error).slice(0, 160) });
        try {
          return { ...(await completeOnce({ ...opts, userContent: textContent, disableImage: true })), aborted: false };
        } catch (retryError) {
          error = retryError;
        }
      }
      // A barge-in that landed during the image-fallback retry is still a barge-in, not a fiction to speak.
      if (opts.signal?.aborted) return { text: '', usage: usageOf(), toolSteps: 0, aborted: true, reason: 'user_abort', imageFallbackUsed: hadImage, cacheMetrics: EMPTY_CACHE_METRICS };
      const message = redactText(String(error?.message ?? error), { secrets }).slice(0, 500);
      return { text: `I couldn't finish that Cortex turn: ${message || 'provider error'}`, usage: usageOf(), toolSteps: 0, aborted: false, imageFallbackUsed: hadImage, error: message, cacheMetrics: EMPTY_CACHE_METRICS };
    }
  }

  return { completeTurn, cacheStats, extractCacheMetrics };
}

export default createCortexAdapter;
