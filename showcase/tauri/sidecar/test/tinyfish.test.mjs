import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  TINYFISH_SEARCH_URL,
  buildTinyfishSearchUrl,
  filterAndFormatTinyfishResults,
  isValidTinyfishKey,
  probeTinyfishKey,
  searchTinyfish,
} from '../tinyfish.mjs';
import { createTools } from '../tools.mjs';

const FAKE_KEY = 'sk-tinyfish-test-0123456789abcdef';

// 1. Key validation & URL building
assert.equal(isValidTinyfishKey(''), false);
assert.equal(isValidTinyfishKey('short'), false);
assert.equal(isValidTinyfishKey('bad key with spaces'), false);
assert.equal(isValidTinyfishKey(`  ${FAKE_KEY}  `), true);

const built = new URL(buildTinyfishSearchUrl({
  query: '  OpenAI news ',
  maxResults: 30,
  includeDomains: ['https://www.openai.com/blog', '*.Example.org'],
  excludeDomains: ['spam.test'],
  timeRange: 'week',
}));
assert.equal(built.origin, new URL(TINYFISH_SEARCH_URL).origin);
assert.equal(built.searchParams.get('query'), 'OpenAI news');
assert.equal(built.searchParams.get('max_results'), '20');
assert.equal(built.searchParams.get('include_domains'), 'openai.com,example.org');
assert.equal(built.searchParams.get('exclude_domains'), 'spam.test');
assert.equal(built.searchParams.get('recency_minutes'), '10080');

// 2. Filtering, deduplication, date formatting, and limit slicing
const formatted = filterAndFormatTinyfishResults({
  query: 'AI',
  maxResults: 2,
  includeDomains: ['openai.com', 'docs.python.org'],
  excludeDomains: ['docs.python.org'],
  timeRange: 'day',
  rawResults: [
    { title: 'Blocked Domain', url: 'https://other.example/a', snippet: 'skip' },
    { title: 'Excluded Subdomain', url: 'https://docs.python.org/3/', snippet: 'skip' },
    { title: 'Javascript URI', url: 'javascript:alert(1)', snippet: 'skip' },
    { title: 'OpenAI Post', url: 'https://openai.com/news', date: '2026-12-01', snippet: 'First\n\nline  update' },
    { title: 'Duplicate OpenAI', url: 'https://openai.com/news', snippet: 'dup' },
    { title: 'OpenAI Research', url: 'https://research.openai.com/paper', snippet: 'Second item' },
    { title: 'OpenAI Third', url: 'https://openai.com/third', snippet: 'Over limit' },
  ],
});
assert.equal(formatted.count, 2);
assert.match(formatted.text, /^Web search results for: "AI"/);
assert.match(formatted.text, /1\. \[OpenAI Post\]\(https:\/\/openai\.com\/news\)/);
assert.match(formatted.text, /\[2026-12-01\] First line update/);
assert.match(formatted.text, /2\. \[OpenAI Research\]\(https:\/\/research\.openai\.com\/paper\)/);
assert.doesNotMatch(formatted.text, /Blocked Domain|Excluded Subdomain|Duplicate OpenAI|OpenAI Third/);
assert.match(formatted.text, /\(2 results from TinyFish · site:openai\.com,docs\.python\.org · -site:docs\.python\.org · past day\)/);

// 3. searchTinyfish sends X-API-Key header, checks guardUrl, and never leaks key in errors
{
  let seenUrl = '';
  let seenKey = '';
  const res = await searchTinyfish({
    query: 'Jarvis',
    maxResults: 3,
    apiKey: FAKE_KEY,
    guardUrl: async () => null,
    fetchImpl: async (url, opts) => {
      seenUrl = url;
      seenKey = opts?.headers?.['X-API-Key'] ?? '';
      return new Response(JSON.stringify({
        results: [{ title: 'Jarvis Result', url: 'https://example.org/jarvis', snippet: 'Desktop AI assistant' }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  assert.match(seenUrl, /^https:\/\/api\.search\.tinyfish\.ai\/\?query=Jarvis/);
  assert.equal(seenKey, FAKE_KEY);
  assert.equal(res.engine, 'tinyfish');
  assert.equal(res.count, 1);

  await assert.rejects(
    () => searchTinyfish({
      query: 'Jarvis',
      apiKey: FAKE_KEY,
      guardUrl: async () => 'Blocked for safety: private',
      fetchImpl: async () => { throw new Error('should not fetch when blocked'); },
    }),
    /Blocked for safety: private/,
  );

  for (const [status, rx] of [
    [401, /rejected the API key/],
    [402, /insufficient credits/],
    [429, /rate limit/],
    [502, /HTTP 502/],
  ]) {
    let msg = '';
    try {
      await searchTinyfish({
        query: 'Jarvis',
        apiKey: FAKE_KEY,
        fetchImpl: async () => new Response('fail ' + FAKE_KEY, { status }),
      });
    } catch (e) {
      msg = String(e?.message ?? e);
    }
    assert.match(msg, rx);
    assert.ok(!msg.includes(FAKE_KEY), 'API key never leaks into thrown error');
  }
}

// 4. probeTinyfishKey handles format, ok, auth rejection, credits, and network failures
{
  assert.deepEqual(await probeTinyfishKey('bad key'), { ok: false, reason: 'format' });
  const okRes = await probeTinyfishKey(FAKE_KEY, {
    guardUrl: async () => null,
    fetchImpl: async () => new Response(JSON.stringify({ results: [] }), { status: 200 }),
  });
  assert.deepEqual(okRes, { ok: true });
  assert.deepEqual(
    await probeTinyfishKey(FAKE_KEY, { fetchImpl: async () => new Response('{}', { status: 401 }) }),
    { ok: false, reason: 'key' },
  );
  assert.deepEqual(
    await probeTinyfishKey(FAKE_KEY, { fetchImpl: async () => new Response('{}', { status: 402 }) }),
    { ok: false, reason: 'credits' },
  );
  assert.deepEqual(
    await probeTinyfishKey(FAKE_KEY, { fetchImpl: async () => { throw new Error('offline'); } }),
    { ok: false, reason: 'reach' },
  );
}

// 5. createTools web_search routes to TinyFish / fallback / built-in properly
{
  const realFetch = globalThis.fetch;
  const ctx = { signal: new AbortController().signal };
  const makeTools = (opts = {}) => createTools({
    allowActions: () => false,
    ui: () => {},
    ask: async () => null,
    openUrl: () => {},
    onCommitments: () => {},
    showList: () => {},
    fmtWhen: () => '',
    commitmentsText: () => '',
    userName: 'Test',
    ...opts,
  }).tools.find((t) => t.name === 'web_search');

  try {
    // 5a. Auto mode uses TinyFish when tinyfishKey returns a key
    globalThis.fetch = async (url, opts) => {
      assert.match(String(url), /^https:\/\/api\.search\.tinyfish\.ai/);
      assert.equal(opts?.headers?.['X-API-Key'], FAKE_KEY);
      return new Response(JSON.stringify({
        results: [{ title: 'TinyFish Hit', url: 'https://example.com/tf', snippet: 'Via TinyFish API' }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const tAuto = makeTools({ tinyfishKey: () => FAKE_KEY, searchProvider: () => 'auto' });
    const rAuto = await tAuto.execute({ query: 'hello' }, ctx);
    assert.equal(rAuto.details?.engine, 'tinyfish');
    assert.match(rAuto.content, /TinyFish Hit/);

    // 5b. Falls back to built-in DuckDuckGo HTML search when TinyFish errors
    const seenUrls = [];
    globalThis.fetch = async (url) => {
      const u = String(url);
      seenUrls.push(u);
      if (u.startsWith('https://api.search.tinyfish.ai')) return new Response('err', { status: 500 });
      return new Response('<html><body><div class="result"><h2><a class="result__a" href="https://example.org/ddg">DDG Fallback</a></h2><a class="result__snippet">Fallback snippet</a></div></body></html>', { status: 200, headers: { 'content-type': 'text/html' } });
    };
    const tFallback = makeTools({ tinyfishKey: () => FAKE_KEY, searchProvider: () => 'tinyfish' });
    const rFallback = await tFallback.execute({ query: 'fallback test' }, ctx);
    assert.ok(seenUrls.some((u) => u.startsWith('https://api.search.tinyfish.ai')));
    assert.ok(seenUrls.some((u) => u.includes('duckduckgo.com')));
    assert.match(String(rFallback), /DDG Fallback/);

    // 5c. Built-in mode skips TinyFish even when a key is available
    const builtinUrls = [];
    globalThis.fetch = async (url) => {
      const u = String(url);
      builtinUrls.push(u);
      return new Response('<html><body><div class="result"><h2><a class="result__a" href="https://example.org/builtin">Builtin Only</a></h2><a class="result__snippet">No TinyFish call</a></div></body></html>', { status: 200, headers: { 'content-type': 'text/html' } });
    };
    const tBuiltin = makeTools({ tinyfishKey: () => FAKE_KEY, searchProvider: () => 'builtin' });
    const rBuiltin = await tBuiltin.execute({ query: 'builtin test' }, ctx);
    assert.ok(!builtinUrls.some((u) => u.startsWith('https://api.search.tinyfish.ai')));
    assert.match(String(rBuiltin), /Builtin Only/);

    // 5d. Default createTools without tinyfishKey uses built-in path even if env var exists
    const origEnv = process.env.TINYFISH_API_KEY;
    process.env.TINYFISH_API_KEY = FAKE_KEY;
    try {
      const defaultUrls = [];
      globalThis.fetch = async (url) => {
        const u = String(url);
        defaultUrls.push(u);
        return new Response('<html><body><div class="result"><h2><a class="result__a" href="https://example.org/default">Default Engine</a></h2><a class="result__snippet">Env ignored when uninjected</a></div></body></html>', { status: 200, headers: { 'content-type': 'text/html' } });
      };
      const tDefault = makeTools();
      const rDefault = await tDefault.execute({ query: 'default path' }, ctx);
      assert.ok(!defaultUrls.some((u) => u.startsWith('https://api.search.tinyfish.ai')));
      assert.match(String(rDefault), /Default Engine/);
    } finally {
      if (origEnv === undefined) delete process.env.TINYFISH_API_KEY;
      else process.env.TINYFISH_API_KEY = origEnv;
    }
  } finally {
    globalThis.fetch = realFetch;
  }
}

// 6. Sidecar, agent IPC, and panel Settings wiring assertions
{
  const read = (rel) => fs.readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
  const side = read('../sidekick.mjs');
  const agents = read('../agents.mjs');
  const agentrun = read('../agentrun.mjs');
  const panel = read('../../../panel/panel.js');

  assert.match(side, /tinyfishKey:\s*resolveTinyfishKey/);
  assert.match(side, /searchProvider:\s*\(\)\s*=>\s*searchProviderOf\(config\)/);
  assert.match(side, /panel_tinyfishkey/);
  assert.match(side, /searchprovider:/);
  assert.match(side, /tinyfishkey_remove/);
  assert.match(agents, /m\.t === 'search_key'/);
  assert.match(agentrun, /tinyfishKey:\s*async\s*\(\)\s*=>\s*\(await request\(\{\s*t:\s*'search_key'\s*\}\)\)\?\.key/);
  assert.match(panel, /searchprovider:/);
  assert.match(panel, /panel_tinyfishkey/);
  assert.match(panel, /tinyfishkey_remove/);
}

console.log('tinyfish tests: passed');
