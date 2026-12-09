// Step 3: embed.mjs tests — Gemini 256-dim embeddings, LRU caching, and local 64-dim FNV-1a fallback.
import assert from 'node:assert/strict';
import { createEmbedder } from '../embed.mjs';

// ---------- Gemini 256-dim vector + LRU cache ----------
{
  let sdkCalls = 0;
  const fakeVec = Array.from({ length: 256 }, (_, i) => (i === 0 ? 3 : i === 1 ? 4 : 0));
  const embedder = createEmbedder({
    getApiKey: () => 'AIzaFakeKeyForUnitTestOnly123456789',
    dims: 256,
    loadSdk: async () => ({
      GoogleGenAI: class {
        constructor() {
          this.models = {
            embedContent: async () => {
              sdkCalls++;
              return { embeddings: [{ values: fakeVec }] };
            },
          };
        }
      },
    }),
  });

  const r1 = await embedder.embed('আমার প্রোজেক্টের পোর্ট কনফ্লিক্ট');
  assert.equal(r1.kind, 'gemini');
  assert.equal(r1.cached, false);
  assert.equal(r1.vec.length, 256);
  const norm = Math.sqrt(r1.vec.reduce((s, x) => s + x * x, 0));
  assert.ok(Math.abs(norm - 1) < 1e-5, 'returned vector is L2 normalized');
  assert.equal(sdkCalls, 1);

  const r2 = await embedder.embed('আমার প্রোজেক্টের পোর্ট কনফ্লিক্ট');
  assert.equal(r2.kind, 'gemini');
  assert.equal(r2.cached, true);
  assert.equal(sdkCalls, 1, 'repeat query served from LRU cache');
  assert.deepEqual(r2.vec, r1.vec);
}

// ---------- Fallback to local 64-dim FNV-1a on timeout or missing API key ----------
{
  const missingKey = createEmbedder({ getApiKey: () => '' });
  const rNoKey = await missingKey.embed('fallback without key');
  assert.equal(rNoKey.kind, 'local');
  assert.equal(rNoKey.vec.length, 64);

  const timedOut = createEmbedder({
    getApiKey: () => 'AIzaFakeKey',
    timeoutMs: 120,
    loadSdk: async () => ({
      GoogleGenAI: class {
        constructor() {
          this.models = {
            embedContent: () => new Promise(() => {}), // hangs intentionally
          };
        }
      },
    }),
  });
  const rTimeout = await timedOut.embed('slow request falls back');
  assert.equal(rTimeout.kind, 'local');
  assert.equal(rTimeout.vec.length, 64);

  const bounded = createEmbedder({
    getApiKey: () => 'AIzaFakeKey',
    timeoutMs: 4000,
    loadSdk: async () => ({
      GoogleGenAI: class {
        constructor() {
          this.models = {
            embedContent: () => new Promise((resolve) => setTimeout(() => resolve({ embeddings: [{ values: [1] }] }), 200)),
          };
        }
      },
    }),
  });
  const started = Date.now();
  const rBounded = await bounded.embed('query-time bound', { timeoutMs: 50 });
  assert.equal(rBounded.kind, 'local');
  assert.equal(rBounded.vec.length, 64);
  assert.ok(Date.now() - started < 180, 'per-call timeout is shorter than the embedder default');
}
console.log('embedder tests: passed');
