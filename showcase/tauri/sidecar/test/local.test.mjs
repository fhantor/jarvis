// Models served by Ollama, LM Studio and the user's own servers. Run: npm test
import assert from 'node:assert/strict';
import { LOCAL_API_KEY_PLACEHOLDER, getAuthStorageKeys, getModel, getModelsForProvider, getSupportedThinkingLevels } from '@kenkaiiii/gg-core';
import {
  LMSTUDIO, MAX_SERVERS, MIN_CONTEXT, OLLAMA, OLLAMA_KEY, PROVIDER_PRESETS, clearGatewayFetchCache, connectLocal, contextNote, createGatewayFetch, downNote, forgetLocal, gatewayCacheKey,
  localModels, newServer, noModelsNote, parseCustomModels, serverFor, serverList, serverUrl, supportsCustomThinking, syncLocal, thinkingParamFor, thinkingParamRejected, thinkingValueFor,
} from '../local.mjs';

const model = (rawId, o = {}) => ({ rawId, endpointId: 'ollama', contextWindow: 4096, contextWindowKnown: false, supportsTools: true, supportsImages: true, supportsThinking: true, ...o });
const probe = { endpoint: OLLAMA, reachable: true, models: [
  model('qwen3.5:4b'),
  model('llama3:8b', { supportsImages: false }), // can't see screenshots
  model('moondream:2b', { supportsTools: false }), // can't use tools
  model('gemma4:12b', { contextWindow: 32768, contextWindowKnown: true }),
] };

const found = localModels([probe, { endpoint: { ...OLLAMA, id: 'other' }, reachable: false, models: [model('x')] }]);
assert.deepEqual(found.map((m) => m.id), ['local/ollama/qwen3.5:4b', 'local/ollama/gemma4:12b'], 'only models that see images and use tools, from servers that answered');
for (const m of found) {
  assert.equal(m.provider, 'local');
  assert.deepEqual(m.authStorageKeys, ['local:ollama']);
  assert.equal(m.supportsImages, true);
}
assert.equal(OLLAMA_KEY, 'local:ollama');
assert.equal(OLLAMA.baseUrl, 'http://127.0.0.1:11434/v1');

// A measured window replaces gg-core's 4k guess, but not a window the server reported.
const measured = new Map([['local/ollama/qwen3.5:4b', 32768], ['local/ollama/gemma4:12b', 8192]]);
const fitted = Object.fromEntries(localModels([probe], measured).map((m) => [m.id, m]));
assert.equal(fitted['local/ollama/qwen3.5:4b'].contextWindow, 32768);
assert.equal(fitted['local/ollama/qwen3.5:4b'].maxOutputTokens, 4096);
assert.equal(fitted['local/ollama/gemma4:12b'].contextWindow, 32768);

// Connecting registers the models; the credential is saved only when Ollama answered.
const saved = [];
const auth = { setLocalEndpoint: async (id, baseUrl) => saved.push([id, baseUrl]), getCredentials: async () => undefined };
const down = await connectLocal(auth, OLLAMA, { save: true, probe: async (e) => ({ endpoint: e, reachable: false, reason: 'Not running', models: [] }) });
assert.equal(down.ok, false);
assert.deepEqual(saved, [], "nothing saved when Ollama isn't running");
const up = await connectLocal(auth, OLLAMA, { save: true, windows: measured, probe: async () => probe });
assert.equal(up.ok, true);
assert.equal(up.all, 4);
assert.deepEqual(saved, [['ollama', 'http://127.0.0.1:11434/v1']]);
assert.deepEqual(getModelsForProvider('local').map((m) => m.id), ['local/ollama/qwen3.5:4b', 'local/ollama/gemma4:12b']);
assert.equal(getModel('local/ollama/qwen3.5:4b').contextWindow, 32768);
assert.deepEqual(getAuthStorageKeys('local', 'local/ollama/qwen3.5:4b'), ['local:ollama'], 'the model runs on the saved Ollama credential');
await connectLocal(auth, OLLAMA, { probe: async () => ({ ...probe, models: probe.models.slice(1) }) });
assert.deepEqual(getModelsForProvider('local').map((m) => m.id), ['local/ollama/gemma4:12b'], 'a removed model leaves the menu');
assert.equal(saved.length, 1, 'a rescan saves nothing');

// Too small a window gets a plain warning with the fix.
assert.match(contextNote(4096), /only 4k tokens.*Context length.*OLLAMA_CONTEXT_LENGTH/s);
assert.equal(contextNote(MIN_CONTEXT), '');
assert.match(contextNote(16384), /only 16k/, 'half of 16k is less than the system prompt and tools');
assert.equal(contextNote(65536), '');
assert.equal(contextNote(undefined), '');

// The server list: Ollama and LM Studio always, then the user's own (bad entries in the config are skipped).
const mine = [
  { id: 'gpu-box', label: 'GPU box', baseUrl: 'http://10.0.0.5:8000/v1', images: true },
  { id: 'llama', label: 'llama.cpp', baseUrl: 'http://127.0.0.1:8080/v1', images: false },
  { id: 'ollama', label: 'Fake', baseUrl: 'http://x/v1' }, { id: 'Bad/Id', label: 'x', baseUrl: 'http://x/v1' }, null, 'junk',
];
const servers = serverList(mine);
assert.deepEqual(servers.map((s) => s.id), ['ollama', 'lmstudio', 'gpu-box', 'llama']);
assert.equal(LMSTUDIO.baseUrl, 'http://127.0.0.1:1234/v1');
assert.deepEqual(servers[2], { id: 'gpu-box', label: 'GPU box', baseUrl: 'http://10.0.0.5:8000/v1', kind: 'custom', custom: true, supportsImages: true });
assert.equal('supportsImages' in servers[3], false, "images off lets the server say (llama.cpp reports it), it doesn't force no");
assert.deepEqual(serverList(undefined).map((s) => s.id), ['ollama', 'lmstudio']);
assert.equal(serverFor(servers, 'local/gpu-box/Qwen/Qwen3-VL-32B').label, 'GPU box');
assert.equal(serverFor(servers, 'claude-opus-5-5'), undefined);

// Addresses: http(s) only, no key inside it, /v1 added when only the host is given.
assert.equal(serverUrl('http://127.0.0.1:8080'), 'http://127.0.0.1:8080/v1');
assert.equal(serverUrl(' http://127.0.0.1:8080/v1/ '), 'http://127.0.0.1:8080/v1');
assert.equal(serverUrl('https://llm.example.com/api/v1?x=1#y'), 'https://llm.example.com/api/v1');
assert.equal(serverUrl('ftp://host/v1'), null);
assert.equal(serverUrl('http://user:secret@host/v1'), null, 'a password in the address would be saved in plain text');
assert.equal(serverUrl('localhost:8080'), null);
assert.equal(serverUrl(''), null);

// Adding a server: a name, a good address, no duplicates, and an id that's safe in model ids.
assert.deepEqual(newServer([], { label: '  My  vLLM ', baseUrl: 'http://10.0.0.9:8000', images: true }), { server: { id: 'my-vllm', label: 'My vLLM', baseUrl: 'http://10.0.0.9:8000/v1', images: true } });
assert.equal(newServer([], { label: 'Ollama', baseUrl: 'http://10.0.0.9:11434' }).server.id, 'ollama-2', "a built-in's id isn't reused");
assert.equal(newServer(mine, { label: 'GPU box', baseUrl: 'http://10.0.0.6:8000' }).server.id, 'gpu-box-2');
assert.equal(newServer([], { label: '量子', baseUrl: 'http://h:1' }).server.id, 'server');
assert.equal(newServer([], { label: 'x', baseUrl: 'http://h:1' }).server.images, false);
assert.match(newServer([], { label: ' ', baseUrl: 'http://h:1' }).error, /name/);
assert.match(newServer([], { label: 'x', baseUrl: 'nope' }).error, /http:\/\//);
assert.match(newServer(mine, { label: 'again', baseUrl: 'http://10.0.0.5:8000/v1/' }).error, /already/);
const full = Array.from({ length: MAX_SERVERS }, (_, i) => ({ id: `s${i}`, label: `S${i}`, baseUrl: `http://h:${i + 1}/v1` }));
assert.match(newServer(full, { label: 'x', baseUrl: 'http://h:99' }).error, new RegExp(`up to ${MAX_SERVERS}`));

// A server's saved key is sent when probing, and saved again with its credential; the placeholder isn't a key.
const creds = new Map([['local:gpu-box', { accessToken: 'sk-box' }], ['local:ollama', { accessToken: LOCAL_API_KEY_PLACEHOLDER }]]);
const seen = [], stored = [];
const auth2 = {
  getCredentials: async (k) => creds.get(k),
  hasCredentials: async (k) => creds.has(k),
  setLocalEndpoint: async (...a) => stored.push(a),
};
const gpu = servers[2];
const fake = (models) => async (e) => { seen.push([e.id, e.apiKey]); return { endpoint: e, reachable: true, models: models(e) }; };
const vl = (id, o) => model(id, o);
await connectLocal(auth2, gpu, { save: true, probe: fake(() => [vl('Qwen/Qwen3-VL-32B', { endpointId: 'gpu-box' })]) });
assert.deepEqual(seen.at(-1), ['gpu-box', 'sk-box']);
assert.deepEqual(stored.at(-1), ['gpu-box', 'http://10.0.0.5:8000/v1', 'sk-box']);
await connectLocal(auth2, gpu, { save: true, apiKey: 'sk-new', probe: fake(() => []) });
assert.deepEqual(seen.at(-1), ['gpu-box', 'sk-new'], 'a key typed in the form wins');
assert.deepEqual(stored.at(-1), ['gpu-box', 'http://10.0.0.5:8000/v1', 'sk-new']);

// Syncing refreshes only connected servers, each replacing its own models; a server no longer connected loses its models.
creds.set('local:ollama', { accessToken: LOCAL_API_KEY_PLACEHOLDER });
const byServer = { ollama: [model('qwen3-vl:8b')], 'gpu-box': [vl('Qwen/Qwen3-VL-32B', { endpointId: 'gpu-box' })], lmstudio: [vl('qwen3-vl-8b', { endpointId: 'lmstudio' })] };
seen.length = 0;
const synced = await syncLocal(auth2, servers, { probe: fake((e) => byServer[e.id]) });
assert.deepEqual([...synced.keys()], ['ollama', 'gpu-box'], "LM Studio isn't connected, so it isn't asked");
assert.deepEqual(seen.find(([id]) => id === 'ollama'), ['ollama', undefined], 'no key is sent for the placeholder');
assert.deepEqual(getModelsForProvider('local').map((m) => m.id).sort(), ['local/gpu-box/Qwen/Qwen3-VL-32B', 'local/ollama/qwen3-vl:8b']);
assert.deepEqual(getAuthStorageKeys('local', 'local/gpu-box/Qwen/Qwen3-VL-32B'), ['local:gpu-box']);
creds.delete('local:gpu-box');
await syncLocal(auth2, servers, { probe: fake((e) => byServer[e.id]) });
assert.deepEqual(getModelsForProvider('local').map((m) => m.id), ['local/ollama/qwen3-vl:8b'], 'a removed server leaves the menu');
const dead = await syncLocal(auth2, servers, { probe: async (e) => ({ endpoint: e, reachable: false, reason: 'Not running', models: [] }) });
assert.equal(dead.get('ollama').ok, false);
assert.deepEqual(getModelsForProvider('local').map((m) => m.id), ['local/ollama/qwen3-vl:8b'], 'a closed server keeps its models, so asking says to open it');
forgetLocal('ollama');
assert.deepEqual(getModelsForProvider('local'), []);

// What each server's row says.
assert.match(noModelsNote(OLLAMA, 3), /ollama pull qwen3-vl:8b/);
assert.match(noModelsNote(LMSTUDIO, 2), /None of the models in LM Studio can see images/);
assert.match(noModelsNote(LMSTUDIO, 0), /no models yet/);
assert.match(noModelsNote(gpu, 2), /GPU box.*Its models can see images/);
for (const x of [OLLAMA, LMSTUDIO, gpu]) for (const n of [0, 2]) assert.ok(noModelsNote(x, n, true).length <= 50, "a row's note fits on one line");
assert.match(downNote(gpu, 'Not running at http://10.0.0.5:8000/v1'), /GPU box isn't running at http:\/\/10\.0\.0\.5:8000\/v1/);
assert.equal(downNote(LMSTUDIO, 'Not running'), "LM Studio isn't running.");
assert.match(downNote(gpu, 'http://10.0.0.5:8000/v1 rejected the API key (HTTP 401)'), /rejected the key/);
assert.match(contextNote(4096, LMSTUDIO), /LM Studio gives this model only 4k.*Context Length/);
assert.match(contextNote(8192, gpu), /GPU box says this model has only 8k/);
assert.equal(contextNote(MIN_CONTEXT, gpu), '');

// Command Code & OpenCode Zen presets, custom model IDs, and allowTextOnly support.
assert.ok(PROVIDER_PRESETS.some((p) => p.id === 'commandcode' && p.baseUrl === 'https://api.commandcode.ai/provider/v1' && p.images === true && p.defaultModels.includes('deepseek/deepseek-v4.1-flash')));
assert.ok(PROVIDER_PRESETS.some((p) => p.id === 'opencode-zen' && p.baseUrl === 'https://opencode.ai/zen/v1' && p.images === true));
assert.deepEqual(parseCustomModels('deepseek/deepseek-v4-flash, deepseek-v4.1-flash-free, bad id'), ['deepseek/deepseek-v4-flash', 'deepseek-v4.1-flash-free']);
const ccMade = newServer([], { label: 'Command Code', baseUrl: 'https://api.commandcode.ai/provider/v1', models: 'deepseek/deepseek-v4-flash', allowTextOnly: true });
assert.equal(ccMade.server.allowTextOnly, true);
assert.deepEqual(ccMade.server.models, ['deepseek/deepseek-v4-flash']);
const ccEndpoint = serverList([ccMade.server]).at(-1);
// Probed text-only model + manual model both register when allowTextOnly is true.
const ccConnected = await connectLocal(auth2, ccEndpoint, {
  save: true,
  apiKey: 'cc-key',
  probe: async (e) => ({ endpoint: e, reachable: true, models: [model('deepseek-v4.1-flash', { endpointId: ccEndpoint.id, supportsImages: false, supportsThinking: false })] }),
});
assert.equal(ccConnected.ok, true);
assert.deepEqual(ccConnected.models.map((m) => m.id), [`local/${ccEndpoint.id}/deepseek-v4.1-flash`, `local/${ccEndpoint.id}/deepseek/deepseek-v4-flash`]);
assert.equal(ccConnected.models[0].supportsThinking, true, 'DeepSeek custom model enables thinking');
assert.deepEqual(getSupportedThinkingLevels('local', ccConnected.models[0].id), ['low', 'medium', 'high']);
assert.equal(ccConnected.models[1].supportsThinking, true, 'manual DeepSeek model enables thinking');
assert.deepEqual(getSupportedThinkingLevels('local', ccConnected.models[1].id), ['low', 'medium', 'high']);
// Manual models still connect if /models returns 404, but 401 rejected key still fails.
const cc404 = await connectLocal(auth2, ccEndpoint, {
  apiKey: 'cc-key',
  probe: async (e) => ({ endpoint: e, reachable: false, reason: 'HTTP 404', models: [] }),
});
assert.equal(cc404.ok, true);
assert.deepEqual(cc404.models.map((m) => m.id), [`local/${ccEndpoint.id}/deepseek/deepseek-v4-flash`]);
const cc401 = await connectLocal(auth2, ccEndpoint, {
  apiKey: 'bad-key',
  probe: async (e) => ({ endpoint: e, reachable: false, reason: 'rejected the API key (HTTP 401)', models: [] }),
});
assert.equal(cc401.ok, false);
forgetLocal(ccEndpoint.id);

// Custom reasoning models: o1/o3/o4 (not the unrelated 01/03/04), and thinking-effort mapping per gateway.
assert.equal(supportsCustomThinking('o1'), true);
assert.equal(supportsCustomThinking('o3-mini'), true);
assert.equal(supportsCustomThinking('o4-mini'), true);
assert.equal(supportsCustomThinking('01'), false, 'digits are not the OpenAI o-series');
assert.equal(supportsCustomThinking('03'), false);
assert.equal(supportsCustomThinking('04'), false);
assert.equal(supportsCustomThinking('openai/o1-preview'), true);
assert.equal(supportsCustomThinking('plain-llama:8b'), false);
assert.equal(supportsCustomThinking('deepseek/deepseek-v4.1-flash'), true);
assert.equal(thinkingParamFor({ provider: 'local' }), 'reasoning_effort');
assert.equal(thinkingParamFor({ provider: 'commandcode', model: 'deepseek/deepseek-v4.1-flash' }), 'reasoning_effort', 'Command Code takes OpenAI-style effort even for DeepSeek model ids');
assert.equal(thinkingParamFor({ provider: 'opencode-go', model: 'deepseek-v4.1-flash-free' }), 'reasoning_effort');
assert.equal(thinkingParamFor({ provider: 'opencode-zen' }), 'reasoning_effort');
assert.equal(thinkingParamFor({ provider: 'deepseek', model: 'deepseek-reasoner' }), 'thinking');
assert.equal(thinkingParamFor({ provider: 'glm', model: 'glm-5' }), 'thinking');
assert.equal(thinkingValueFor('high', 'reasoning_effort'), 'high');
assert.equal(thinkingValueFor('max', 'reasoning_effort'), 'high', 'most gateways reject xhigh/max');
assert.equal(thinkingValueFor('ultra', 'reasoning_effort'), 'high');
assert.equal(thinkingValueFor('off', 'reasoning_effort'), undefined);
assert.deepEqual(thinkingValueFor('medium', 'thinking'), { type: 'enabled' });
assert.deepEqual(thinkingValueFor('off', 'thinking'), { type: 'disabled' });
assert.equal(thinkingParamRejected('400 Bad Request: Unknown parameter: `reasoning_effort`'), true);
assert.equal(thinkingParamRejected('400 Bad Request: `thinking` is not supported'), true);
assert.equal(thinkingParamRejected('400 Bad Request: invalid api key'), false);

// A gateway that 400s on reasoning_effort: one retry without it, then cached for that endpoint+model.
{
  const cache = new Map();
  clearGatewayFetchCache(cache);
  const calls = [];
  const response = (status, detail = '') => ({ status, clone: () => ({ text: async () => detail }) });
  const impl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push([url, body]);
    return 'reasoning_effort' in body ? response(400, 'Unknown parameter: reasoning_effort') : response(200);
  };
  const fetch = createGatewayFetch(impl, cache);
  const url = 'https://api.commandcode.ai/provider/v1/chat/completions';
  const init = { method: 'POST', body: JSON.stringify({ model: 'deepseek/deepseek-v4.1-flash', reasoning_effort: 'low', messages: [] }) };
  const r = await fetch(url, init);
  assert.equal(r.status, 200, 'the retry succeeds');
  assert.equal(calls.length, 2);
  assert.equal('reasoning_effort' in calls[1][1], false, 'retry dropped the rejected parameter');
  assert.deepEqual([...cache.get(gatewayCacheKey(url, 'deepseek/deepseek-v4.1-flash'))], ['reasoning_effort']);
  calls.length = 0;
  await fetch(url, init);
  assert.equal(calls.length, 1, 'later turns never send it again to this endpoint+model');
  assert.equal('reasoning_effort' in calls[0][1], false);
  calls.length = 0;
  await fetch(url, { method: 'POST', body: JSON.stringify({ model: 'another-model', reasoning_effort: 'low' }) });
  assert.ok('reasoning_effort' in calls[0][1], 'a different model is still tried normally first');
  assert.equal(calls.length, 2, 'and only that new endpoint+model is probed');
}
// A 400 that isn't about a reasoning parameter is left alone; so is a non-JSON body.
{
  const cache = new Map();
  const calls = [];
  const impl = async (url, init) => { calls.push(init.body); return { status: 400, clone: () => ({ text: async () => 'invalid api key' }) }; };
  const fetch = createGatewayFetch(impl, cache);
  const init = { body: JSON.stringify({ model: 'x', reasoning_effort: 'high' }) };
  assert.equal((await fetch('https://x/v1/chat/completions', init)).status, 400);
  assert.equal(calls.length, 1, 'no pointless retry for an auth error');
  assert.equal(cache.size, 0);
  await fetch('https://x/v1/chat/completions', { body: 'not json' });
  assert.equal(calls.length, 2);
}
// Gateway URLs win over a DeepSeek-looking model id, and gateway bodies are normalised before the request.
assert.equal(thinkingParamFor({ model: 'deepseek/deepseek-v4.1-flash', baseUrl: 'https://api.commandcode.ai/provider/v1' }), 'reasoning_effort', 'a gateway speaks OpenAI-style effort even for a DeepSeek model id');
assert.equal(thinkingParamFor({ model: 'glm-5', baseUrl: 'https://opencode.ai/zen/v1' }), 'reasoning_effort');
{
  const cache = new Map(), calls = [];
  const impl = async (url, init) => { calls.push(JSON.parse(init.body)); return { status: 200 }; };
  const fetch = createGatewayFetch(impl, cache);
  await fetch('https://api.commandcode.ai/provider/v1/chat/completions', {
    body: JSON.stringify({ model: 'deepseek/deepseek-v4.1-flash', reasoning_effort: 'xhigh', thinking: { type: 'enabled', level: 'max' }, messages: [] }),
  });
  const sent = calls[0];
  assert.equal(sent.reasoning_effort, 'high', 'xhigh/max are clamped to high on a gateway');
  assert.equal(Object.prototype.hasOwnProperty.call(sent, 'thinking'), false, 'thinking is converted to reasoning_effort on a gateway');
  calls.length = 0;
  await fetch('https://api.openai.com/v1/chat/completions', {
    body: JSON.stringify({ model: 'gpt-5', reasoning_effort: 'xhigh', thinking: { type: 'enabled' } }),
  });
  assert.deepEqual(calls[0], { model: 'gpt-5', reasoning_effort: 'xhigh', thinking: { type: 'enabled' } }, 'direct OpenAI-style URLs are never rewritten');
  calls.length = 0;
  await fetch('https://opencode.ai/zen/v1/chat/completions', {
    body: JSON.stringify({ model: 'deepseek-v4.1-flash-free', thinking: { type: 'disabled' } }),
  });
  assert.equal(Object.prototype.hasOwnProperty.call(calls[0], 'reasoning_effort'), false, 'disabled thinking is omitted, not sent as off');
}
console.log('local: ok');
