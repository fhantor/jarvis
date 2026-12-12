// Phase 1.5: performance, multi-step telemetry and memory hygiene regressions.
// Deterministic, no network, temp-free. Run: npm test (auto-discovered by test/run.mjs).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createCortexAdapter } from '../cortex-adapter.mjs';
import { createLiveVision } from '../livevision.mjs';
import { CALL_STATES, createLiveCall } from '../livecall.mjs';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const streamOf = (make) => {
  const events = make();
  const result = Promise.resolve({});
  return { [Symbol.asyncIterator]: () => events, then: (resolve, reject) => result.then(resolve, reject) };
};
const setupCall = () => {
  const sent = [], uis = [], logs = [], pushed = [];
  let emit = null;
  const brain = {
    start: async () => { emit?.({ type: 'state', state: 'listening' }); },
    stop() {}, quiet: () => true,
    pushAudio: (data) => pushed.push(data), pushImage: () => {}, sendAudioStreamEnd: () => true,
    context: () => {}, news: () => true,
  };
  const call = createLiveCall({
    makeBrain: async (onEvent) => { emit = onEvent; return brain; },
    ui: (m) => uis.push(m), send: (m) => sent.push(m), ask: async () => null, toClassic: () => {},
    log: (kind, data) => logs.push({ kind, ...data }),
  });
  return { call, sent, logs, pushed };
};

// 1. Multi-step Cortex turns: every turn_end adds up (old code kept only the last step). The three steps mix
// DeepSeek's inclusive prompt_tokens with gg-agent's exclusive input/cacheRead/output keys.
{
  const events = [
    { type: 'text_delta', text: '[MODE: ADVISE] ' },
    { type: 'turn_end', usage: { prompt_cache_hit_tokens: 800, prompt_cache_miss_tokens: 200, prompt_tokens: 1000, completion_tokens: 20 } },
    { type: 'tool_call_start', toolCallId: 't1', name: 'read_file', args: {} },
    { type: 'tool_call_end', toolCallId: 't1', result: 'ok', isError: false },
    { type: 'turn_end', usage: { inputTokens: 400, cacheRead: 100, cacheWrite: 50, outputTokens: 30 } },
    { type: 'text_delta', text: 'done' },
    { type: 'turn_end', usage: { prompt_cache_hit_tokens: 400, prompt_cache_miss_tokens: 600, prompt_tokens: 1000, completion_tokens: 50 } },
  ];
  const measured = [];
  const adapter = createCortexAdapter({
    getModelConfig: () => ({ provider: 'test', model: 'test-model' }),
    credsFor: async () => ({ accessToken: 'test-token' }),
    onCacheMetrics: (metrics) => measured.push(metrics),
    makeAgent: async () => ({ prompt: () => streamOf(async function* promptEvents() { for (const event of events) yield event; }) }),
  });
  const result = await adapter.completeTurn({ system: '', history: [], userContent: 'do it', tools: [] });
  assert.equal(result.text, '[MODE: ADVISE] done');
  assert.equal(result.aborted, false);
  // Step 1: 1000 in / 20 out / 800 read / 200 write. Step 2: 400 / 30 / 100 / 50. Step 3: 1000 / 50 / 400 / 600.
  assert.deepEqual(result.usage, { inputTokens: 2400, outputTokens: 100, cacheReadTokens: 1300, cacheWriteTokens: 850 }, 'usage sums every step instead of overwriting');
  // Inclusive prompt totals: 1000 + 1000; exclusive step: 400 input + 100 hit + 50 miss = 550 -> 2550 total prompt.
  assert.deepEqual(result.cacheMetrics, { hit: 1300, miss: 850, uncachedIn: 400, totalPrompt: 2550, outputTokens: 100, hitRate: Number((1300 / 2550).toFixed(3)) }, 'cache metrics sum every step');
  assert.deepEqual(measured, [result.cacheMetrics], 'one consolidated telemetry measurement per completed turn');
  assert.deepEqual(adapter.cacheStats(), { hits: 1300, total: 2550, hitRate: Number((1300 / 2550).toFixed(3)) });
}
console.log('Phase 1.5 item 1 (multi-step usage/cache accumulation): passed');

// 2. liveBlocks is bounded: run the real sidekick trim helper in a vm against an oversized Map (oldest evicted first).
{
  const source = fs.readFileSync(new URL('../sidekick.mjs', import.meta.url), 'utf8');
  const start = source.indexOf('const trimLiveBlocks =');
  assert.ok(start > 0, 'sidekick has the liveBlocks cap helper');
  const sandbox = { map: new Map() };
  const ctx = vm.createContext(sandbox);
  vm.runInContext(source.slice(start, source.indexOf('\n', start) + 1), ctx);
  for (let i = 0; i < 55; i++) sandbox.map.set(`k${i}`, i);
  vm.runInContext('trimLiveBlocks(map)', ctx);
  assert.equal(sandbox.map.size, 40, 'never more than 40 live blocks');
  assert.deepEqual([...sandbox.map.keys()].slice(0, 3), ['k15', 'k16', 'k17'], 'the oldest entries are evicted first');
  assert.equal([...sandbox.map.keys()].at(-1), 'k54', 'the newest key is kept');
  assert.match(source, /liveBlocks\.set\([^;]*\);[\s\S]{0,40}trimLiveBlocks\(liveBlocks\)/, 'every new block runs the cap');
}
console.log('Phase 1.5 item 2 (liveBlocks LRU cap 40): passed');

// 3. Helper-computed rms: livecall.pcm(data, rms) meters from the helper value without decoding PCM; the fallback
// (no rms: old helper/tests) still computes it from the samples.
{
  const { call, logs } = setupCall();
  await call.toggle();
  assert.equal(call.callState, CALL_STATES.ACTIVE);
  // 960 base64 chars = 720 bytes = 22.5 ms of 16 kHz s16le. A decode would report 0 rms ('A' is silent); the helper says 0.9.
  for (let i = 0; i < 100; i++) call.pcm('A'.repeat(960), 0.9);
  call.hangUp('tap');
  const helperEnd = logs.find((l) => l.kind === 'live_end');
  assert.equal(helperEnd.micRms, 0.9, 'the helper-supplied rms feeds the level meter');
  assert.equal(helperEnd.micSecs, 2.3, 'frame ms comes from the base64 length, not a decode loop');
  assert.equal(helperEnd.micPeak, 0.9);

  // Fallback: int16 full-scale samples, no rms from the helper -> frameLevel still works (rms ~1).
  const pcm = Buffer.alloc(320);
  for (let i = 0; i < 160; i++) pcm.writeInt16LE(32767, i * 2);
  const b64 = pcm.toString('base64');
  const fallback = setupCall();
  await fallback.call.toggle();
  fallback.call.pcm(b64);
  fallback.call.hangUp('tap');
  const fallbackEnd = fallback.logs.find((l) => l.kind === 'live_end');
  assert.equal(fallbackEnd.micRms, 1, 'the no-rms fallback still decodes and measures PCM');
  assert.equal(fallbackEnd.micPeak, 1);
  assert.equal(fallbackEnd.micSecs, 0.0, '160 samples = 10 ms');

  // The Soft-Sleep pre-roll branch also uses the helper rms: a loud frame wakes the sleeping call without decoding.
  const slept = setupCall();
  await slept.call.toggle();
  assert.equal(slept.call.enterSoftSleep(), true);
  assert.equal(slept.call.callState, CALL_STATES.SOFT_SLEEP);
  slept.call.pcm('!!!!not-pcm!!!!', 0.9);
  await wait(20);
  assert.equal(slept.call.callState, CALL_STATES.ACTIVE, 'a voiced helper-rms frame wakes Soft Sleep before any decode');
}
console.log('Phase 1.5 item 3 (helper rms hot path + fallback): passed');

// 4. sleep_mode is forwarded to the Rust helper: on at Soft Sleep, off on wake, and forced off when a sleeping call
// ends so a dropped call can never leave the helper's heavy DSP muted.
{
  const { call, sent } = setupCall();
  await call.toggle();
  assert.equal(call.enterSoftSleep(), true);
  assert.deepEqual(sent.filter((m) => m.type === 'voice_cmd'), [{ type: 'voice_cmd', cmd: 'sleep_mode', on: true }], 'Soft Sleep mutes the helper DSP');
  await call.wake();
  assert.deepEqual(sent.filter((m) => m.type === 'voice_cmd').at(-1), { type: 'voice_cmd', cmd: 'sleep_mode', on: false }, 'waking restores the helper');
  assert.equal(call.enterSoftSleep(), true);
  call.hangUp('tap');
  assert.deepEqual(sent.filter((m) => m.type === 'voice_cmd').map((m) => m.on), [true, false, true, false], 'hang-up while asleep forces sleep_mode off');
  call.hangUp('tap'); // no call left: nothing more is sent
  assert.equal(sent.filter((m) => m.type === 'voice_cmd').length, 4);
}
console.log('Phase 1.5 item 4 (sleep_mode command shape/idempotence): passed');

// 5. Live vision keeps capturing for Cortex in dual_brain but streams no periodic video frames; an explicit capture
// still sends, and the default (direct_live, no callback) keeps streaming.
{
  const captureBuffers = [];
  const pushed = [];
  let n = 0;
  const vision = createLiveVision({
    captureFrame: async () => ({ data: Buffer.from(`frame-${++n}`), mimeType: 'image/jpeg' }),
    pushImage: (data) => pushed.push(String(data)),
    isStreaming: () => false,
    intervalMs: 0,
    hash: (buf) => String(buf),
  });
  vision.start();
  await wait(10);
  assert.equal(pushed.length, 0, 'dual_brain streams no periodic JPEG over the Live socket');
  assert.ok(vision.lastFrame()?.buffer?.length, 'the frame is still cached for Cortex perception');
  await vision.captureNow('explicit', { explicit: true, force: true });
  assert.equal(pushed.length, 1, 'an explicit request path still sends a frame');
  vision.stop();

  const direct = [];
  const streaming = createLiveVision({
    captureFrame: async () => ({ data: Buffer.from('direct-frame'), mimeType: 'image/jpeg' }),
    pushImage: (data) => direct.push(String(data)),
    intervalMs: 0,
    hash: (buf) => String(buf),
  });
  streaming.start();
  await wait(10);
  assert.equal(direct.length, 1, 'without the callback the old streaming behaviour is unchanged');
  streaming.stop();
}
console.log('Phase 1.5 item 5 (dual_brain vision streaming gate): passed');

console.log('Phase 1.5 performance tests: passed');
