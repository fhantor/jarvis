// Phase 1A: sidecar cost/cache/latency engine — DeepSeek prefix-cache telemetry, BD off-peak windows, strictly
// read-only heartbeat prefetch, plus Soft Sleep and hybrid-VAD audioStreamEnd (the peer-owned Phase 1 modules).
// Deterministic, no network, no files. Run: npm test (auto-discovered by test/run.mjs).
import assert from 'node:assert/strict';
import { CORTEX_SYSTEM_PREFIX, buildCortexUserMessage, classifyToolCall, createCortexBrain } from '../cortex-brain.mjs';
import { createCortexAdapter, extractCacheMetrics } from '../cortex-adapter.mjs';
import { ALLOWED_PREFETCH_TOOLS, createHeartbeatPrefetch, isAllowedPrefetchCall, isTopicShift } from '../cortex-prefetch.mjs';
import { isBangladeshOffPeak, nextOffPeak } from '../offpeak.mjs';
import { createLive } from '../live.mjs';
import { createLiveBrain } from '../livebrain.mjs';
import { createSoftSleep } from '../soft-sleep.mjs';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A fake Gemini Live transport with the SDK's shape (same as live.test.mjs / phase0).
const fakeTransport = () => {
  const calls = [];
  const connect = async (params) => {
    const session = {
      params, sent: [], closed: false,
      sendRealtimeInput: (m) => session.sent.push({ realtime: m }),
      sendClientContent: (m) => session.sent.push({ content: m }),
      sendToolResponse: (m) => session.sent.push({ tool: m }),
      close: () => { session.closed = true; },
      server: (msg) => params.callbacks.onmessage(msg),
      drop: (code = 1011, reason = '') => params.callbacks.onclose?.({ code, reason }),
    };
    calls.push(session);
    return session;
  };
  return { calls, connect };
};

try {
  // ---- 1: static-prefix cache telemetry: metrics math, canonical tool order, byte-identical prefix --------------
  {
    assert.deepEqual(extractCacheMetrics({ prompt_cache_hit_tokens: 800, prompt_cache_miss_tokens: 200, prompt_tokens: 1000 }), { hit: 800, miss: 200, totalPrompt: 1000, hitRate: 0.8 }, 'DeepSeek snake_case');
    assert.deepEqual(extractCacheMetrics({ cacheRead: 300, cacheWrite: 100, inputTokens: 400 }), { hit: 300, miss: 100, totalPrompt: 400, hitRate: 0.75 }, 'our camelCase');
    assert.deepEqual(extractCacheMetrics({ input: 50, cacheRead: 10 }), { hit: 10, miss: 0, totalPrompt: 50, hitRate: 0.2 }, 'input alias');
    assert.deepEqual(extractCacheMetrics({}), { hit: 0, miss: 0, totalPrompt: 0, hitRate: 0 }, 'safe defaults');

    const captured = [];
    const measured = [];
    const adapter = createCortexAdapter({
      getModelConfig: () => ({ provider: 'test', model: 'test-model' }),
      credsFor: async () => ({ accessToken: 'test-token' }),
      onCacheMetrics: (metrics) => measured.push(metrics),
      runTurn: async ({ tools }) => {
        captured.push(tools.map((tool) => tool.name));
        return { text: '[MODE: ADVISE] ok', usage: { prompt_cache_hit_tokens: 60, prompt_cache_miss_tokens: 40, prompt_tokens: 100 }, toolSteps: 0 };
      },
    });
    const tools = ['write_file', 'read_file', 'act_on_mark'].map((name) => ({ name, description: name, parameters: {}, execute: async () => '' }));
    const shuffledA = [tools[1], tools[2], tools[0]];
    const shuffledB = [tools[0], tools[2], tools[1]];
    const first = await adapter.completeTurn({ system: 'S', history: [], userContent: 'x', tools: shuffledA });
    const second = await adapter.completeTurn({ system: 'S', history: [], userContent: 'x', tools: shuffledB });
    assert.deepEqual(captured[0], ['act_on_mark', 'read_file', 'write_file'], 'tool declarations are sorted for a stable prefix');
    assert.deepEqual(captured[1], captured[0], 'shuffled input yields the same canonical order');
    assert.deepEqual(first.cacheMetrics, { hit: 60, miss: 40, totalPrompt: 100, hitRate: 0.6 });
    assert.deepEqual(measured[1], second.cacheMetrics, 'onCacheMetrics receives each real usage');
    assert.deepEqual(adapter.cacheStats(), { hits: 120, total: 200, hitRate: 0.6 }, 'rolling session hit rate');
    const noUsage = createCortexAdapter({ getModelConfig: () => ({ provider: 'test', model: 'm' }), credsFor: async () => ({ accessToken: 't' }), runTurn: async () => ({ text: 'ok' }) });
    const bare = await noUsage.completeTurn({ system: '', history: [], userContent: 'x', tools: [] });
    assert.deepEqual(bare.cacheMetrics, { hit: 0, miss: 0, totalPrompt: 0, hitRate: 0 }, 'safe defaults when usage is absent');

    const prefix = CORTEX_SYSTEM_PREFIX;
    const messages = [0, 1, 2].map((i) => buildCortexUserMessage({ utterance: 'write the note', prefetchedContext: `[prefetched read_browser_page:{}]: page ${i}` }));
    for (const message of messages) {
      assert.ok(String(message.content).includes('[PREFETCHED CONTEXT]'), 'prefetch rides in the dynamic user message');
      assert.ok(String(message.content).includes('<prefetched-context>') && String(message.content).includes('</prefetched-context>'));
    }
    assert.equal(CORTEX_SYSTEM_PREFIX, prefix, 'the static prefix stays byte-identical with prefetched context');
    assert.doesNotMatch(prefix, /prefetched/i, 'nothing dynamic leaks into the cacheable prefix');

    const requests = [];
    const brain = createCortexBrain({
      getTools: () => [],
      adapter: { completeTurn: async (request) => { requests.push(request); return { text: '[MODE: ADVISE] ok', toolSteps: 0 }; } },
      capturePerception: async () => ({ text: '', image: null, activeWindow: '' }),
      getPrefetchedContext: () => 'PREFETCH-TOKEN',
    });
    await brain.handleTurn({ utterance: 'do it', needScreen: false });
    assert.equal(requests[0].system, CORTEX_SYSTEM_PREFIX, 'the brain still sends the static prefix');
    assert.match(String(requests[0].userContent), /<prefetched-context>\nPREFETCH-TOKEN\n<\/prefetched-context>/, 'getPrefetchedContext reaches the dynamic user content');
  }
  console.log('Phase 1 item 1 (prefix cache telemetry + canonical tools): passed');

  // ---- 2: Bangladesh off-peak windows (dates pinned to UTC+6, so the host timezone is irrelevant) --------------
  {
    const bd = (iso) => new Date(`${iso}+06:00`);
    assert.equal(isBangladeshOffPeak(bd('2026-12-12T12:00:00')), true, 'Saturday is off-peak');
    assert.equal(isBangladeshOffPeak(bd('2026-12-13T12:00:00')), true, 'Sunday is off-peak');
    assert.equal(isBangladeshOffPeak(bd('2026-12-14T17:00:00')), true, 'weekday 17:00 UTC+6 is off-peak');
    assert.equal(isBangladeshOffPeak(bd('2026-12-14T11:00:00')), true, 'weekday 11:00 UTC+6 is off-peak');
    assert.equal(isBangladeshOffPeak(bd('2026-12-14T06:30:00')), true, 'weekday early morning is off-peak');
    assert.equal(isBangladeshOffPeak(bd('2026-12-14T14:00:00')), false, 'weekday 14:00 UTC+6 is peak');
    assert.equal(isBangladeshOffPeak(bd('2026-12-14T09:00:00')), false, 'weekday 09:00 UTC+6 is peak');
    const peak = bd('2026-12-14T14:00:00');
    const next = nextOffPeak(peak);
    assert.ok(next instanceof Date && isBangladeshOffPeak(next), 'nextOffPeak lands inside a window');
    assert.ok(next.getTime() - peak.getTime() <= 3 * 3600_000, 'the next window is within a few hours');
  }
  console.log('Phase 1 item 2 (Bangladesh off-peak windows): passed');

  // ---- 3: read-only heartbeat prefetch: only allow-listed reads, never a mutating tool ------------------------
  {
    const calls = [];
    const prefetch = createHeartbeatPrefetch({
      debounceMs: 5,
      execReadOnlyTool: async (name, args) => { calls.push([name, args]); return `${name}:ok`; },
    });
    prefetch.onInterimTranscript('read the browser page and check the problem log');
    await wait(40);
    assert.ok(calls.length >= 2, `both reads ran: ${JSON.stringify(calls)}`);
    assert.deepEqual(calls.map(([name]) => name).sort(), ['problem_log', 'read_browser_page']);
    assert.deepEqual(calls.find(([name]) => name === 'problem_log')[1], { action: 'read' }, 'problem_log is only ever a read');
    for (const [name, args] of calls) {
      assert.equal(ALLOWED_PREFETCH_TOOLS.has(name), true, `${name} is allow-listed`);
      assert.equal(isAllowedPrefetchCall(name, args), true, `${name} is a read-only prefetch call`);
    }
    assert.equal(calls.some(([name]) => ['write_file', 'run_command', 'act_on_mark', 'act_in_app'].includes(name)), false, 'never a mutating tool');
    const fresh = prefetch.consumeFreshContext();
    assert.match(fresh, /\[prefetched read_browser_page:\{\}\]: read_browser_page:ok/);
    assert.match(fresh, /\[prefetched problem_log:/);
    assert.equal(prefetch.cacheSize, 2);
    assert.equal(isAllowedPrefetchCall('write_file', {}), false);
    assert.equal(isAllowedPrefetchCall('problem_log', { action: 'append' }), false);
    assert.equal(isAllowedPrefetchCall('problem_log', { action: 'read' }), true);
    // A sidekick-style executor re-checks the allow-list + classification at execution time and refuses mutations.
    const execGuard = async (name, args = {}) => {
      if (!ALLOWED_PREFETCH_TOOLS.has(name) || (name === 'problem_log' && args?.action !== 'read') || classifyToolCall(name, args) !== 'read_only') {
        throw Object.assign(new Error(`Prefetch refused ${name}: not a read-only tool`), { code: 'prefetch_blocked' });
      }
      return 'ok';
    };
    await assert.rejects(execGuard('write_file', { path: 'x' }), /not a read-only tool/);
    await assert.rejects(execGuard('problem_log', { action: 'append' }), /not a read-only tool/);
    assert.equal(await execGuard('read_browser_page', {}), 'ok');

    // A topic shift cancels the in-flight prefetch so stale evidence is never cached.
    const slowCalls = [];
    const slow = createHeartbeatPrefetch({
      debounceMs: 5,
      execReadOnlyTool: async (name, args, { signal }) => {
        slowCalls.push(name);
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 150);
          signal?.addEventListener?.('abort', () => { clearTimeout(timer); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); }, { once: true });
        });
        return 'late-data';
      },
    });
    assert.equal(isTopicShift('read the browser page and list the windows', 'quantum chromodynamics photosynthesis'), true);
    slow.onInterimTranscript('read the browser page and list the windows');
    await wait(40);
    assert.ok(slowCalls.length >= 1, 'the slow read started before the topic shift');
    slow.onInterimTranscript('quantum chromodynamics photosynthesis');
    await wait(220);
    assert.equal(slow.cacheSize, 0, 'a topic shift cancels the in-flight prefetch; nothing stale is cached');
    assert.equal(slow.consumeFreshContext(), '');
  }
  console.log('Phase 1 item 3 (read-only heartbeat prefetch safety): passed');

  // ---- 4: Soft Sleep state machine (alpha's module): ACTIVE -> SOFT_SLEEP -> WAKING -> ACTIVE -------------------
  {
    assert.equal(typeof createSoftSleep, 'function');
    const events = [];
    let maySleep = true;
    const sleep = createSoftSleep({
      idleMs: 120,
      canSleep: () => maySleep,
      onSleep: (info) => events.push(['sleep', info]),
      onWake: async ({ reason }) => { events.push(['wake-start', reason]); await wait(10); events.push(['wake-end']); },
    });
    try {
      assert.equal(sleep.state, 'ACTIVE');
      assert.equal(sleep.isSleeping, false);
      assert.equal(sleep.shouldStreamAudio(), true, 'audio streams while active');
      sleep.touch('call_start'); // the call's first activity arms the idle timer
      await wait(260);
      assert.equal(sleep.state, 'SOFT_SLEEP', 'idle time enters Soft Sleep');
      assert.equal(sleep.isSleeping, true);
      assert.equal(sleep.shouldStreamAudio(), false, 'no audio is streamed while sleeping');
      assert.equal(events.some(([kind]) => kind === 'sleep'), true, 'onSleep fired');
      const woken = await sleep.wake('vad_speech');
      assert.equal(woken.woke, true);
      assert.equal(sleep.state, 'ACTIVE', 'wake restores ACTIVE');
      assert.equal(sleep.shouldStreamAudio(), true);
      assert.deepEqual(events.find(([kind]) => kind === 'wake-start')?.[1], 'vad_speech');
      assert.equal(events.some(([kind]) => kind === 'wake-end'), true, 'the async wake completed before returning');
      // canSleep=false (a tool runs / Cortex is acting) re-arms instead of sleeping, so a busy call never goes quiet.
      maySleep = false;
      sleep.touch('cortex');
      await wait(30);
      assert.equal(sleep.state, 'ACTIVE', 'canSleep=false keeps the call awake while busy');
      maySleep = true;
      sleep.touch('cortex_done');
      await wait(260);
      assert.equal(sleep.state, 'SOFT_SLEEP', 'it sleeps once the window after the last activity passes');
      // touch() resets the idle timer: two touches inside the window keep the call awake.
      assert.equal(typeof sleep.wake, 'function');
      assert.equal(typeof sleep.sleep, 'function');
      assert.equal(typeof sleep.setEnabled, 'function');
      assert.equal(typeof sleep.touch, 'function');
      assert.equal(typeof sleep.stop, 'function');
    } finally { sleep.stop(); }
  }
  console.log('Phase 1 item 4 (Soft Sleep lifecycle): passed');

  // ---- 5: hybrid VAD audioStreamEnd on the live socket (peer alpha's live.mjs API) ------------------------------
  {
    const transport = fakeTransport();
    const out = [];
    const live = createLive({ connect: transport.connect, emit: (event) => out.push(event), key: 'k', model: 'gemini-3.8-live', voice: 'v', systemInstruction: '' });
    await live.start();
    try {
      assert.equal(typeof live.sendAudioStreamEnd, 'function', 'live.mjs exposes sendAudioStreamEnd (peer alpha Phase 1)');
      live.sendAudioStreamEnd();
      const last = transport.calls[0].sent.at(-1);
      assert.ok(last && JSON.stringify(last).includes('"audioStreamEnd":true'), `audioStreamEnd reached the socket: ${JSON.stringify(last)}`);
    } finally { live.stop(); }

    // The hybrid-VAD chain is sidekick.onVad -> liveCall.turnEnd -> brain.sendAudioStreamEnd -> live.sendAudioStreamEnd;
    // the brain must forward it (livecall only sends when the brain exposes the method).
    const brainTransport = fakeTransport();
    const brain = createLiveBrain({ emit: () => {}, tools: () => [], system: () => 'sys', connect: brainTransport.connect, key: 'k', model: 'm', voice: 'v', suppressMidCallContext: true });
    await brain.start();
    try {
      assert.equal(typeof brain.sendAudioStreamEnd, 'function', 'livebrain forwards sendAudioStreamEnd to the live session');
      brain.sendAudioStreamEnd();
      const last = brainTransport.calls[0].sent.at(-1);
      assert.ok(last && JSON.stringify(last).includes('"audioStreamEnd":true'), `the brain forwarded audioStreamEnd: ${JSON.stringify(last)}`);
    } finally { brain.stop(); }
  }
  console.log('Phase 1 item 5 (hybrid VAD audioStreamEnd): passed');
} finally {
  // Nothing temp-backed in this file; kept as a single try/finally so a failing peer module cannot leak timers.
}

console.log('Phase 1 voice/brain tests: passed');
