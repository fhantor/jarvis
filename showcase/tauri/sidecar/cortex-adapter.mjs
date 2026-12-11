// Phase 7: adapter from the Cortex loop to gg-agent/gg-ai without a bespoke wire protocol.
import { Agent } from '@kenkaiiii/gg-agent';
import { environmentSecrets, redactText } from '@kenkaiiii/gg-ai';
import { ClaudeCodeAgent } from './claudecode.mjs';
import { agentEvents, stallWatch } from './agentstream.mjs';
import { createGatewayFetch } from './local.mjs';

const VISION_REJECT = /image|vision|multimodal|content.*type/i;
const usageOf = (usage = {}) => ({
  inputTokens: Number(usage.inputTokens) || 0,
  outputTokens: Number(usage.outputTokens) || 0,
  cacheReadTokens: Number(usage.cacheRead ?? usage.cacheReadTokens) || 0,
  cacheWriteTokens: Number(usage.cacheWrite ?? usage.cacheWriteTokens) || 0,
});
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
} = {}) {
  if (typeof getModelConfig !== 'function') throw new Error('getModelConfig is required.');
  if (typeof credsFor !== 'function') throw new Error('credsFor is required.');
  const secrets = environmentSecrets(process.env);

  async function completeOnce({ system, history, userContent, tools, maxSteps, timeoutMs, stepStallMs, signal, onToolStart, onToolEnd, disableImage = false }) {
    if (runTurn) {
      const out = await runTurn({ system, history, userContent, tools, signal, timeoutMs, maxSteps, disableImage });
      return {
        text: String(out?.text ?? ''),
        usage: usageOf(out?.usage),
        toolSteps: Math.max(0, Number(out?.toolSteps) || 0),
        imageFallbackUsed: !!out?.imageFallbackUsed || !!disableImage,
      };
    }
    const cfg = getModelConfig();
    const provider = String(cfg?.provider ?? '');
    const model = String(cfg?.model ?? '');
    if (!provider || !model) throw new Error('A Cortex provider and model are required.');
    const controller = new AbortController();
    const timeout = AbortSignal.timeout(Math.max(1000, Number(timeoutMs) || 35_000));
    const turnSignal = AbortSignal.any([timeout, controller.signal, ...(signal ? [signal] : [])]);
    const cc = typeof claudeCodeRoute === 'function' ? await claudeCodeRoute(provider).catch(() => null) : null;
    const credentials = cc ? null : await credsFor(provider, model);
    if (!cc && provider !== 'local' && !credentials?.accessToken) throw new Error(`No credentials for ${provider}.`);
    const common = {
      provider, model, system, priorMessages: history,
      tools: Array.isArray(tools) ? tools : [], maxTurns: Math.max(1, Number(maxSteps) || 5),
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
    let text = '', toolSteps = 0, usage = usageOf();
    const watchdog = stallWatch(Math.max(1000, Number(stepStallMs) || 15_000), () => controller.abort(new Error('Cortex LLM step stalled')));
    try {
      for await (const event of agentEvents(agent.prompt(userContent))) {
        watchdog.event(event);
        if (event.type === 'text_delta') text += String(event.text ?? '');
        else if (event.type === 'tool_call_start') {
          toolSteps++;
          try { onToolStart?.(event.name, event.args); } catch {}
        } else if (event.type === 'tool_call_end') {
          try { onToolEnd?.(event.result, event.isError); } catch {}
        } else if (event.type === 'turn_end') usage = usageOf(event.usage);
        else if (event.type === 'error') throw event.error;
      }
    } finally { watchdog.stop(); }
    return { text, usage, toolSteps, imageFallbackUsed: disableImage };
  }

  async function completeTurn(opts = {}) {
    if (opts.signal?.aborted) return { text: '', usage: usageOf(), toolSteps: 0, aborted: true, imageFallbackUsed: false };
    const hadImage = Array.isArray(opts.userContent) && opts.userContent.some((part) => part?.type === 'image');
    try {
      return { ...(await completeOnce({ ...opts, disableImage: false })), aborted: false };
    } catch (error) {
      const aborted = !!opts.signal?.aborted || error?.name === 'AbortError' || /abort/i.test(String(error?.message ?? error));
      if (aborted) return { text: '', usage: usageOf(), toolSteps: 0, aborted: true, imageFallbackUsed: false };
      if (hadImage && VISION_REJECT.test(String(error?.message ?? error))) {
        const textContent = textOnly(opts.userContent);
        log('cortex_image_fallback', { reason: String(error?.message ?? error).slice(0, 160) });
        try {
          return { ...(await completeOnce({ ...opts, userContent: textContent, disableImage: true })), aborted: false };
        } catch (retryError) {
          error = retryError;
        }
      }
      const message = redactText(String(error?.message ?? error), { secrets }).slice(0, 500);
      return { text: `I couldn't finish that Cortex turn: ${message || 'provider error'}`, usage: usageOf(), toolSteps: 0, aborted: false, imageFallbackUsed: hadImage, error: message };
    }
  }

  return { completeTurn };
}

export default createCortexAdapter;
