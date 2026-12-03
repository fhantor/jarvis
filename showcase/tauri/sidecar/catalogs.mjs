// OpenRouter's and OpenCode's model lists. gg-core ships only a few rows for each, so the Model menu showed just
// those; this reads the live lists and caches them so they survive restarts and offline starts.
import path from 'node:path';
import {
  OPENCODE_CATALOG_URLS, OPENROUTER_DEFAULT_BASE_URL, getProviderCatalog, parseOpenCodeCatalog, parseOpenRouterCatalog, setProviderCatalog,
} from '@kenkaiiii/gg-core';
import { readJson, writeJson } from './store.mjs';

export const CATALOG_PROVIDERS = ['openrouter', 'opencode', 'opencode-go'];
export const REFRESH_MS = 6 * 3600_000;
export const RETRY_MS = 10 * 60_000;

const OPENROUTER_FIELDS = ['id', 'name', 'context_length', 'supported_parameters', 'architecture', 'reasoning', 'top_provider', 'pricing'];
const EFFORT_LADDER = ['low', 'medium', 'high', 'xhigh', 'max'];

function freeOpenCodeModels(body, existing) {
  const data = body?.data;
  if (!Array.isArray(data)) return [];
  const seen = new Set(existing.map((m) => m.id));
  const out = [];
  for (const raw of data) {
    const rawId = typeof raw?.id === 'string' ? raw.id.trim() : '';
    const contextWindow = typeof raw?.limit?.context === 'number' && Number.isSafeInteger(raw.limit.context) && raw.limit.context > 0 ? raw.limit.context : 0;
    const price = raw?.cost?.text?.input?.price;
    const id = `opencode/${rawId}`;
    if (!rawId || !/^[\w.:-]+$/.test(rawId) || seen.has(id) || raw.type !== 'chat' || !raw.api?.['chat-completions'] || raw.capabilities?.tools?.supported !== true || !contextWindow || price !== 0) continue;
    seen.add(id);
    const efforts = Array.isArray(raw.capabilities?.reasoning?.effort) ? raw.capabilities.reasoning.effort.filter((v) => typeof v === 'string') : [];
    const ladder = EFFORT_LADDER.filter((r) => efforts.includes(r));
    const defaultEffort = raw.capabilities?.reasoning?.default?.type === 'effort' ? raw.capabilities.reasoning.default.value : null;
    const limitOut = typeof raw?.limit?.output === 'number' && Number.isSafeInteger(raw.limit.output) && raw.limit.output > 0 ? raw.limit.output : 16384;
    out.push({
      id,
      name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : rawId,
      provider: 'opencode',
      contextWindow,
      maxOutputTokens: Math.max(1, Math.min(limitOut, Math.floor(contextWindow / 2))),
      supportsThinking: ladder.length > 0,
      supportsImages: Array.isArray(raw.modalities?.input) && raw.modalities.input.some((m) => typeof m === 'string' && m.startsWith('image')),
      supportsVideo: false,
      costTier: 'low',
      maxThinkingLevel: ladder[ladder.length - 1] ?? 'low',
      ...(ladder.length > 0 ? { thinkingLevels: ladder } : {}),
      ...(typeof defaultEffort === 'string' && ladder.includes(defaultEffort) ? { defaultThinkingLevel: defaultEffort } : {}),
    });
  }
  return out;
}

const parse = (p, body) => {
  const models = (p === 'openrouter' ? parseOpenRouterCatalog(body) : parseOpenCodeCatalog(p, body)).models;
  return p === 'opencode' ? [...models, ...freeOpenCodeModels(body, models)] : models;
};

/** → { load, refresh(provider), refreshStale(connected) }; the last two resolve true when the menu's list changed. */
export function createCatalogs({ auth, dir, fetch: doFetch = (...a) => fetch(...a), now = Date.now, timeoutMs = 15_000 }) {
  const nextRead = new Map(), inFlight = new Map();
  const file = (p) => path.join(dir, `${p}-models.json`);

  // Where the list comes from: OpenRouter's is the key's own endpoint (a custom base URL lists its own models).
  async function source(p) {
    if (p !== 'openrouter') return { url: OPENCODE_CATALOG_URLS[p], headers: {} };
    const creds = await auth.getCredentials('openrouter').catch(() => null);
    const base = (creds?.baseUrl ?? OPENROUTER_DEFAULT_BASE_URL).replace(/\/+$/, '');
    return { url: `${base}/models`, headers: creds?.accessToken ? { Authorization: `Bearer ${creds.accessToken}` } : {} };
  }

  function install(p, body) {
    const models = parse(p, body);
    // An empty answer never wipes a working list.
    if (!models.length) return false;
    const before = JSON.stringify(getProviderCatalog(p) ?? null);
    return JSON.stringify(setProviderCatalog(p, models)) !== before;
  }

  async function load() {
    for (const p of CATALOG_PROVIDERS) {
      const cached = readJson(file(p));
      if (!cached?.body || cached.url !== (await source(p)).url) continue;
      install(p, cached.body);
      nextRead.set(p, (Number(cached.syncedAt) || 0) + REFRESH_MS);
    }
  }

  async function read(p) {
    nextRead.set(p, now() + RETRY_MS);
    try {
      const { url, headers } = await source(p);
      const res = await doFetch(url, { headers: { Accept: 'application/json', ...headers }, signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) return false;
      let body = await res.json();
      if (!parse(p, body).length) return false;
      // OpenRouter's answer is ~1 MB: keep only the rows that can call tools, and only the fields gg-core reads.
      if (p === 'openrouter') {
        const keep = new Set(parse(p, body).map((m) => m.id));
        body = { data: body.data.filter((r) => keep.has(r?.id?.trim?.())).map((r) => Object.fromEntries(OPENROUTER_FIELDS.filter((k) => k in r).map((k) => [k, r[k]]))) };
      }
      await writeJson(file(p), { url, syncedAt: now(), body });
      nextRead.set(p, now() + REFRESH_MS);
      return install(p, body);
    } catch {
      return false;
    }
  }

  const refresh = (p) => {
    let running = inFlight.get(p);
    if (!running) { running = read(p).finally(() => inFlight.delete(p)); inFlight.set(p, running); }
    return running;
  };

  const refreshStale = async (connected) => (await Promise.all(CATALOG_PROVIDERS
    .filter((p) => connected.includes(p) && (inFlight.has(p) || now() >= (nextRead.get(p) ?? 0)))
    .map(refresh))).some(Boolean);

  return { load, refresh, refreshStale };
}
