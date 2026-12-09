// Cached multilingual semantic embedder (Gemini Embeddings + seamless 64-dim FNV-1a offline fallback).
import { embedText } from './memdb.mjs';

const normalizeL2 = (vals) => {
  const out = new Array(vals.length);
  let norm = 0;
  for (let i = 0; i < vals.length; i++) {
    const x = Number(vals[i]) || 0;
    out[i] = x;
    norm += x * x;
  }
  norm = Math.sqrt(norm);
  if (norm > 0) for (let i = 0; i < out.length; i++) out[i] /= norm;
  return out;
};

/**
 * Create a crash-safe embedder with in-memory LRU caching and automatic local FNV-1a fallback.
 */
export function createEmbedder({
  getApiKey,
  model = 'gemini-embedding-001',
  dims = 256,
  timeoutMs = 4000,
  loadSdk = null,
  maxCache = 64,
} = {}) {
  const cache = new Map();
  let cachedKey = '';
  let cachedClient = null;
  const targetDims = Math.max(16, Math.min(3072, Math.floor(Number(dims) || 256)));
  const cap = Math.max(1, Math.floor(Number(maxCache) || 64));

  const getClient = async (apiKey) => {
    if (cachedClient && cachedKey === apiKey) return cachedClient;
    const mod = await (typeof loadSdk === 'function' ? loadSdk() : import('@google/genai'));
    const GoogleGenAI = mod?.GoogleGenAI ?? mod?.default?.GoogleGenAI ?? mod?.default;
    if (typeof GoogleGenAI !== 'function') throw new Error('GoogleGenAI SDK unavailable');
    cachedClient = new GoogleGenAI({ apiKey });
    cachedKey = apiKey;
    return cachedClient;
  };

  const cacheGet = (key) => {
    if (!cache.has(key)) return null;
    const val = cache.get(key);
    cache.delete(key);
    cache.set(key, val);
    return val;
  };

  const cacheSet = (key, val) => {
    if (cache.has(key)) cache.delete(key);
    cache.set(key, val);
    while (cache.size > cap) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  };

  async function embed(text, opts = {}) {
    const q = String(text ?? '').trim();
    if (!q) return { vec: embedText(''), kind: 'local' };
    const effectiveTimeout = Number(opts?.timeoutMs) > 0 ? Number(opts.timeoutMs) : timeoutMs;

    const cacheKey = `${model}|${targetDims}|${q}`;
    const hit = cacheGet(cacheKey);
    if (hit) return { vec: hit.vec, kind: hit.kind, cached: true };

    let apiKey = '';
    try {
      apiKey = String((await Promise.resolve(getApiKey?.())) ?? '').trim();
    } catch {
      apiKey = '';
    }
    if (!apiKey) return { vec: embedText(q), kind: 'local' };

    let timer = null;
    try {
      const ai = await getClient(apiKey);
      const req = ai.models.embedContent({
        model,
        contents: q,
        config: { outputDimensionality: targetDims },
      });
      const timed = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Embedding timeout')), Math.max(50, Number(effectiveTimeout) || 4000));
      });
      const res = await Promise.race([req, timed]);
      const raw = res?.embeddings?.[0]?.values ?? res?.embedding?.values;
      if (!Array.isArray(raw) || !raw.length) throw new Error('Empty embedding vector');
      const vec = normalizeL2(raw);
      cacheSet(cacheKey, { vec, kind: 'gemini' });
      return { vec, kind: 'gemini', cached: false };
    } catch {
      return { vec: embedText(q), kind: 'local' };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  return {
    embed,
    dims: targetDims,
    model,
    clearCache: () => cache.clear(),
  };
}
