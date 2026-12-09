// Models served on this computer or the user's own servers: Ollama, LM Studio, and any OpenAI-compatible server they
// add (llama.cpp, vLLM, oMLX…). gg-core finds the models and talks to them; this picks the ones Jarvis can use and
// keeps their context window honest.
import {
  DEFAULT_LOCAL_ENDPOINTS, LOCAL_API_KEY_PLACEHOLDER, clearRuntimeModels, localAuthStorageKey, parseLocalModelId, probeEndpoint,
  registerRuntimeModels, toModelInfo,
} from '@kenkaiiii/gg-core';

export const OLLAMA = DEFAULT_LOCAL_ENDPOINTS.find((e) => e.id === 'ollama');
export const OLLAMA_KEY = localAuthStorageKey(OLLAMA.id);
export const LMSTUDIO = { id: 'lmstudio', label: 'LM Studio', baseUrl: 'http://127.0.0.1:1234/v1', kind: 'lmstudio' };
export const BUILT_IN = [OLLAMA, LMSTUDIO];
export const PROVIDER_PRESETS = [
  { id: 'commandcode', label: 'Command Code', baseUrl: 'https://api.commandcode.ai/provider/v1', defaultModels: ['deepseek/deepseek-v4.1-flash'], images: true, allowTextOnly: true },
  { id: 'opencode-zen', label: 'OpenCode Zen', baseUrl: 'https://opencode.ai/zen/v1', defaultModels: ['deepseek-v4.1-flash-free'], images: true, allowTextOnly: true },
  { id: 'opencode-go-custom', label: 'OpenCode Go', baseUrl: 'https://opencode.ai/zen/go/v1', defaultModels: [], images: true, allowTextOnly: true },
];
export const MAX_SERVERS = 8;
// Requests are fitted to half the window, and the system prompt and tools alone are about 12.6k tokens.
export const MIN_CONTEXT = 32_768;

// The window gg-core gives a model of this size (room for the prompt on small windows).
export const withWindow = (info, contextWindow) => ({ ...info, contextWindow, maxOutputTokens: Math.max(512, Math.min(4096, Math.floor(contextWindow / 4))) });

export function parseCustomModels(input) {
  const items = Array.isArray(input) ? input : typeof input === 'string' ? input.split(/[,\n]/) : [];
  const seen = new Set();
  const out = [];
  for (const raw of items) {
    const id = String(raw ?? '').trim();
    if (!id || id.length > 160 || !/^[a-zA-Z0-9._:/-]+$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= 30) break;
  }
  return out;
}

// o1/o3/o4 with real word boundaries: `o1-mini` matches, `01`, `03`, `04` (a different model) never do.
const THINKING_MODEL_RE = /(?:deepseek|reasoner|thinking|\br1\b|\bo[134]\b|qwq|qwen3|claude|gemini|kimi|glm|minimax)/i;
export const supportsCustomThinking = (rawId) => THINKING_MODEL_RE.test(String(rawId ?? ''));

// ---------- reasoning parameters on OpenAI-compatible gateways ----------
// gg-ai sends `reasoning_effort` to local/OpenAI-style endpoints and `thinking` to DeepSeek/GLM/Kimi ones. Command
// Code, OpenCode Go/Zen and hand-rolled servers often accept the model but reject one of those parameters with a
// 400. Map the level per gateway, then retry once without the rejected parameter and remember that capability for
// the endpoint+model so later turns (and agents) never keep hitting the same 400.
export const THINKING_PARAMS = ['reasoning_effort', 'thinking', 'reasoning'];
const THINKING_PARAM_BY_PROVIDER = {
  deepseek: 'thinking', glm: 'thinking', moonshot: 'thinking', xiaomi: 'thinking',
  openai: 'reasoning_effort', local: 'reasoning_effort', opencode: 'reasoning_effort', 'opencode-go': 'reasoning_effort',
  commandcode: 'reasoning_effort', 'opencode-zen': 'reasoning_effort', 'opencode-go-custom': 'reasoning_effort',
};
const THINKING_NAME_RE = /(?:deepseek|glm|zhipu|kimi|moonshot|xiaomi|qwen)/i;
const GATEWAY_URL_RE = /opencode|commandcode|command-code|zen/i;

/** Which wire parameter a gateway/model expects: an OpenAI-style `reasoning_effort` or a `thinking` block. */
export function thinkingParamFor({ provider = '', model = '', baseUrl = '' } = {}) {
  const p = String(provider || '').toLowerCase();
  if (THINKING_PARAM_BY_PROVIDER[p]) return THINKING_PARAM_BY_PROVIDER[p];
  // A gateway speaks OpenAI-style effort even when its model id is a DeepSeek/GLM one.
  if (GATEWAY_URL_RE.test(String(baseUrl))) return 'reasoning_effort';
  if (THINKING_NAME_RE.test(String(model))) return 'thinking';
  return 'reasoning_effort';
}

/** The value for that parameter, within what gateways actually accept (no `xhigh`/`max` on most of them). */
export function thinkingValueFor(level, param = 'reasoning_effort') {
  const l = String(level ?? 'medium');
  if (param === 'thinking') return { type: l === 'off' || l === 'none' ? 'disabled' : 'enabled' };
  if (l === 'off' || l === 'none') return undefined;
  return ['low', 'medium', 'high'].includes(l) ? l : l === 'max' || l === 'ultra' || l === 'xhigh' ? 'high' : 'medium';
}

const REJECTION_RE = /(?:unsupported|unknown|unrecognized|not\s+(?:a\s+)?valid|invalid|unexpected|does\s+not\s+support|not\s+supported)[^\n]{0,80}(?:reasoning_effort|thinking|reasoning)|(?:reasoning_effort|thinking|reasoning)[^\n]{0,80}(?:not\s+supported|unsupported|unknown|unrecognized|invalid|unexpected)/i;
export const thinkingParamRejected = (detail) => REJECTION_RE.test(String(detail ?? ''));

const gatewayRejections = new Map(); // endpoint+model → Set of parameter names that endpoint refuses
export const gatewayCacheKey = (url, model = '') => `${String(url ?? '').split(/[?#]/)[0].replace(/\/+$/, '')}|${String(model ?? '')}`;
export const clearGatewayFetchCache = (cache = gatewayRejections) => cache.clear();

const bodyOf = (init) => {
  const b = init?.body;
  if (typeof b !== 'string' || !b.trimStart().startsWith('{')) return null;
  try { const v = JSON.parse(b); return v && typeof v === 'object' ? v : null; } catch { return null; }
};
const paramsIn = (body) => THINKING_PARAMS.filter((p) => body && Object.prototype.hasOwnProperty.call(body, p));

/**
 * A fetch wrapper for the agent's provider transport. Leaves every request alone except a 400 whose error text
 * rejects a reasoning parameter: it retries once without it and caches that fact for the endpoint+model.
 */
export function createGatewayFetch(fetchImpl = fetch, cache = gatewayRejections) {
  return async function gatewayFetch(url, init = {}) {
    const body = bodyOf(init);
    const key = gatewayCacheKey(url, body?.model);
    const rejected = cache.get(key) ?? new Set();
    let request = init, parsed = body;
    if (body && rejected.size) {
      parsed = Object.fromEntries(Object.entries(body).filter(([k]) => !rejected.has(k)));
      request = { ...init, body: JSON.stringify(parsed) };
    }
    // Gateways accept only bounded effort levels and a single wire parameter. Direct OpenAI-style URLs are left
    // completely alone: only known gateway hosts get rewritten here.
    if (parsed && GATEWAY_URL_RE.test(String(url ?? ''))) {
      parsed = Object.fromEntries(Object.entries(parsed).filter(([k]) => !rejected.has(k)));
      if (Object.prototype.hasOwnProperty.call(parsed, 'reasoning_effort')) {
        const v = thinkingValueFor(parsed.reasoning_effort, 'reasoning_effort');
        if (v === undefined) delete parsed.reasoning_effort; else parsed.reasoning_effort = v;
      }
      if (Object.prototype.hasOwnProperty.call(parsed, 'thinking')
        && thinkingParamFor({ model: parsed.model, baseUrl: url }) === 'reasoning_effort'
        && !rejected.has('reasoning_effort')) {
        const t = parsed.thinking;
        const level = t && typeof t === 'object' ? (t.type === 'disabled' ? 'off' : (t.level ?? t.budget ?? t.effort ?? 'medium')) : t;
        const v = thinkingValueFor(level, 'reasoning_effort');
        delete parsed.thinking;
        if (v !== undefined) parsed.reasoning_effort = v;
      }
      request = { ...init, body: JSON.stringify(parsed) };
    }
    const response = await fetchImpl(url, request);
    if ((response?.status !== 400 && response?.status !== 422) || !parsed) return response;
    const present = paramsIn(parsed);
    if (!present.length) return response;
    let detail = '';
    try { detail = await response.clone().text(); } catch { return response; }
    if (!thinkingParamRejected(detail)) return response;
    const known = cache.get(key) ?? new Set();
    for (const p of present) known.add(p);
    cache.set(key, known);
    const retry = Object.fromEntries(Object.entries(parsed).filter(([k]) => !present.includes(k)));
    return fetchImpl(url, { ...init, body: JSON.stringify(retry) }).catch(() => response);
  };
}

const withCustomThinking = (info, rawId, custom) => (custom && supportsCustomThinking(rawId)
  ? { ...info, supportsThinking: true, thinkingLevels: info.thinkingLevels ?? ['low', 'medium', 'high'], maxThinkingLevel: info.maxThinkingLevel ?? 'high' }
  : info);

/** Models Jarvis can run: tools are required; images are required unless the endpoint allows text-only models. */
export const localModels = (probes, windows = new Map()) => probes.filter((p) => p.reachable).flatMap((p) => {
  const allowText = p.endpoint?.allowTextOnly === true;
  const custom = p.endpoint?.custom === true;
  const fromProbe = p.models
    .filter((m) => (m.supportsImages || allowText) && m.supportsTools)
    .map((m) => {
      const base = toModelInfo(m, p.endpoint);
      const sized = !m.contextWindowKnown && windows.has(base.id) ? withWindow(base, windows.get(base.id)) : base;
      return withCustomThinking(sized, m.rawId, custom);
    });
  const seen = new Set(fromProbe.map((m) => m.id));
  const manual = (Array.isArray(p.endpoint?.models) ? p.endpoint.models : [])
    .map((rawId) => withCustomThinking(toModelInfo({
      rawId,
      endpointId: p.endpoint.id,
      contextWindow: 128_000,
      contextWindowKnown: true,
      supportsTools: true,
      supportsImages: p.endpoint.supportsImages === true,
      supportsThinking: false,
    }, p.endpoint), rawId, custom))
    .filter((info) => !seen.has(info.id) && (seen.add(info.id), true));
  return [...fromProbe, ...manual];
});

const okServer = (s) => s && typeof s === 'object' && typeof s.id === 'string' && /^[a-z0-9][a-z0-9-]{0,39}$/.test(s.id)
  && !BUILT_IN.some((b) => b.id === s.id) && typeof s.label === 'string' && typeof s.baseUrl === 'string';

/** Ollama, LM Studio, then the servers the user added (`config.localServers`: { id, label, baseUrl, images, models?, allowTextOnly? }). */
export const serverList = (saved) => [...BUILT_IN, ...(Array.isArray(saved) ? saved : []).filter(okServer).slice(0, MAX_SERVERS).map((s) => ({
  id: s.id, label: s.label, baseUrl: s.baseUrl, kind: 'custom', custom: true,
  // Off means "let the server say" (llama.cpp reports it), not "never".
  ...(s.images === true ? { supportsImages: true } : {}),
  ...(s.allowTextOnly === true ? { allowTextOnly: true } : {}),
  ...(Array.isArray(s.models) && s.models.length ? { models: parseCustomModels(s.models) } : {}),
}))];

/** The server a local model id runs on, from the list. */
export const serverFor = (servers, modelId) => servers.find((s) => s.id === parseLocalModelId(modelId ?? '')?.endpointId);

/** The address as Jarvis stores it: http(s), no key or query in it, and `/v1` when only the host was given. Else null. */
export function serverUrl(text) {
  let u;
  try { u = new URL(String(text ?? '').trim()); } catch { return null; }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password) return null;
  const path = u.pathname.replace(/\/+$/, '');
  return `${u.origin}${path || '/v1'}`;
}

/** A new server for `config.localServers`, from the Add a server form. → { server } or { error } in the user's words. */
export function newServer(saved, { label, baseUrl, images, models, allowTextOnly } = {}) {
  const list = Array.isArray(saved) ? saved.filter(okServer) : [];
  const name = String(label ?? '').trim().replace(/\s+/g, ' ').slice(0, 40);
  if (!name) return { error: 'Give the server a name.' };
  const url = serverUrl(baseUrl);
  if (!url) return { error: 'That address doesn\'t look right. It should start with http:// or https://, like http://127.0.0.1:8080/v1' };
  if (list.length >= MAX_SERVERS) return { error: `You can add up to ${MAX_SERVERS} servers. Remove one first.` };
  if (list.some((s) => s.baseUrl === url)) return { error: 'That server is already on the list.' };
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'server';
  const taken = new Set([...BUILT_IN, ...list].map((s) => s.id));
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
  const customModels = parseCustomModels(models);
  return {
    server: {
      id,
      label: name,
      baseUrl: url,
      images: images === true,
      ...(allowTextOnly === true ? { allowTextOnly: true } : {}),
      ...(customModels.length ? { models: customModels } : {}),
    },
  };
}

/** The key saved for a server, if it has a real one. */
export async function storedKey(auth, id) {
  const token = (await auth.getCredentials(localAuthStorageKey(id)).catch(() => null))?.accessToken;
  return token && token !== LOCAL_API_KEY_PLACEHOLDER ? token : undefined;
}

const onServer = (id) => (m) => m.provider === 'local' && parseLocalModelId(m.id)?.endpointId === id;

/** Takes a server's models out of the Model menu (after it's removed). */
export const forgetLocal = (id) => clearRuntimeModels(onServer(id));

/**
 * Asks one server what it serves and registers its usable models, leaving other servers' alone. `save`: also store
 * its `local:<id>` credential, with `apiKey` (only when it answered). → { ok, reason, models, all } where `all`
 * counts every chat model, usable or not.
 */
export async function connectLocal(auth, server, { save = false, apiKey, windows, probe = probeEndpoint } = {}) {
  const key = apiKey || await storedKey(auth, server.id);
  const timeoutMs = server.custom ? 8000 : 1500;
  let p = await probe(key ? { ...server, apiKey: key } : server, { timeoutMs });
  if (!p.reachable) {
    const rejected = /rejected the API key|HTTP 40[13]/i.test(p.reason ?? '');
    if (server.custom && Array.isArray(server.models) && server.models.length && !rejected) {
      p = { endpoint: server, reachable: true, models: [] };
    } else {
      return { ok: false, reason: p.reason ?? 'not running', models: [], all: 0 };
    }
  }
  const models = localModels([p], windows);
  clearRuntimeModels(onServer(server.id));
  registerRuntimeModels(models);
  if (save) await auth.setLocalEndpoint(server.id, server.baseUrl, key);
  return { ok: true, models, all: p.models.length + (Array.isArray(server.models) ? server.models.length : 0) };
}

/** Refreshes every connected server at once; the models of servers not connected leave the menu. → Map id → result. */
export async function syncLocal(auth, servers, { windows, probe } = {}) {
  const on = [];
  for (const s of servers) if (await auth.hasCredentials(localAuthStorageKey(s.id)).catch(() => false)) on.push(s);
  clearRuntimeModels((m) => m.provider === 'local' && !on.some((s) => onServer(s.id)(m)));
  const results = await Promise.all(on.map((s) => connectLocal(auth, s, { windows, probe }).catch(() => ({ ok: false, models: [], all: 0 }))));
  return new Map(on.map((s, i) => [s.id, results[i]]));
}

/** What to say when a server is connected but none of its models can be used. `short`: one line, for its row. */
export function noModelsNote(server, all, short = false) {
  if (short) return server.id === 'ollama' ? 'None can see images. Try: ollama pull qwen3-vl:8b'
    : server.id === 'lmstudio' ? 'None can see images. Get Qwen3-VL 8B in LM Studio.'
    : all ? 'None marked as seeing images. Re-add to change.' : 'No models served.';
  if (server.id === 'ollama') return "None of Ollama's models can see images. Get one with: ollama pull qwen3-vl:8b";
  if (server.id === 'lmstudio') return all ? 'None of the models in LM Studio can see images. Download a vision model in LM Studio (Qwen3-VL 8B is a good start).' : 'LM Studio has no models yet. Download a vision model in LM Studio (Qwen3-VL 8B is a good start).';
  return all ? `${server.label} didn't say its models can see images. If they can, remove it and add it again with "Its models can see images" on.` : `${server.label} isn't serving any models.`;
}

/** Why a server that's connected isn't answering, in plain words. */
export const downNote = (server, reason) => (/rejected the API key/.test(reason ?? '')
  ? `${server.label} rejected the key. Remove it and add it again with the right key.`
  : `${server.label} isn't running${server.custom ? ` at ${server.baseUrl}` : ''}.`);

/** What to tell the user when a server serves too small a context, else ''. */
// Lite mode (#73) sends far less each time, so half the memory is enough.
export const LITE_MIN_CONTEXT = 16_384;
export const contextNote = (window, server = OLLAMA, lite = false) => {
  const min = lite ? LITE_MIN_CONTEXT : MIN_CONTEXT, need = `${min / 1024}k`;
  if (!window || window >= min) return '';
  const k = Math.round(window / 1024);
  if (server.id === 'ollama') return `Ollama gives this model only ${k}k tokens of memory, too little for me to work well. In Ollama's settings, set Context length to ${need} or more (or start it with OLLAMA_CONTEXT_LENGTH=${min}), then pick the model again.`;
  if (server.id === 'lmstudio') return `LM Studio gives this model only ${k}k tokens of memory (or hasn't loaded it yet), too little for me to work well. In LM Studio, load it with Context Length set to ${need} or more, then pick the model again.`;
  return `${server.label} says this model has only ${k}k tokens of memory (or didn't say), too little for me to work well. Start it with a context of ${need} or more, then pick the model again.`;
};
// A model's size from its name ("qwen3.5:9b", "gemma-4-e4b-it", "llama-3.2-3B-instruct"), in billions; null when the
// name doesn't say. Small (9B or less) is when Lite mode is suggested.
export const modelBillions = (id) => {
  const m = /(?:^|[^a-z0-9.])e?(\d+(?:\.\d+)?)b(?![a-z0-9])/i.exec(String(id ?? ''));
  return m ? Number(m[1]) : null;
};
export const isSmallModel = (id) => { const b = modelBillions(id); return b != null && b <= 9; };
