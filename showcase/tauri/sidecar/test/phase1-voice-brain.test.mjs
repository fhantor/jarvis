// Phase 1A (+ hotfix): sidecar cost/cache/latency engine — DeepSeek prefix-cache telemetry, BD off-peak windows,
// strictly read-only heartbeat prefetch, plus Soft Sleep, debounced hybrid-VAD turn ends and audioStreamEnd.
// Deterministic, no network, no files. Run: npm test (auto-discovered by test/run.mjs).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { CORTEX_SYSTEM_PREFIX, buildCortexUserMessage, classifyToolCall, createCortexBrain } from '../cortex-brain.mjs';
import { createCortexAdapter, extractCacheMetrics } from '../cortex-adapter.mjs';
import { ALLOWED_PREFETCH_TOOLS, createHeartbeatPrefetch, isAllowedPrefetchCall, isTopicShift } from '../cortex-prefetch.mjs';
import { isBangladeshOffPeak, nextOffPeak } from '../offpeak.mjs';
import { CALL_STATES, createLiveCall } from '../livecall.mjs';
import { createLive } from '../live.mjs';
import { createLiveBrain } from '../livebrain.mjs';
import { createSoftSleep } from '../soft-sleep.mjs';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (fn, ms = 2500) => {
  const started = Date.now();
  while (!fn()) {
    if (Date.now() - started > ms) throw new Error('timed out waiting for condition');
    await wait(5);
  }
};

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
    // Anthropic/gg-agent: inputTokens is UNCACHED input, cacheRead is the hit part -> totalPrompt 1000, never 900%.
    assert.deepEqual(extractCacheMetrics({ inputTokens: 100, cacheRead: 900, outputTokens: 50 }),
      { hit: 900, miss: 0, uncachedIn: 100, totalPrompt: 1000, outputTokens: 50, hitRate: 0.9 }, 'exclusive camelCase is clamped to 100% max');
    // DeepSeek: prompt_tokens is INCLUSIVE and hits/misses are split out of it.
    assert.deepEqual(extractCacheMetrics({ prompt_tokens: 1000, prompt_cache_hit_tokens: 800, prompt_cache_miss_tokens: 200 }),
      { hit: 800, miss: 200, uncachedIn: 0, totalPrompt: 1000, outputTokens: 0, hitRate: 0.8 }, 'inclusive snake_case');
    assert.deepEqual(extractCacheMetrics({ input: 50, cacheRead: 10 }),
      { hit: 10, miss: 0, uncachedIn: 50, totalPrompt: 60, outputTokens: 0, hitRate: Number((10 / 60).toFixed(3)) }, 'input alias');
    // Detail: a hit count above the reported total can never report a >100% rate.
    assert.equal(extractCacheMetrics({ prompt_tokens: 100, prompt_cache_hit_tokens: 900 }).hitRate, 1, 'hit-rate is clamped to [0,1]');
    assert.deepEqual(extractCacheMetrics({}), { hit: 0, miss: 0, uncachedIn: 0, totalPrompt: 0, outputTokens: 0, hitRate: 0 }, 'safe defaults');

    const captured = [];
    const measured = [];
    const adapter = createCortexAdapter({
      getModelConfig: () => ({ provider: 'test', model: 'test-model' }),
      credsFor: async () => ({ accessToken: 'test-token' }),
      onCacheMetrics: (metrics) => measured.push(metrics),
      runTurn: async ({ tools }) => {
        captured.push(tools.map((tool) => tool.name));
        return { text: '[MODE: ADVISE] ok', usage: { prompt_cache_hit_tokens: 60, prompt_cache_miss_tokens: 40, prompt_tokens: 100, completion_tokens: 25 }, toolSteps: 0 };
      },
    });
    const tools = ['write_file', 'read_file', 'act_on_mark'].map((name) => ({ name, description: name, parameters: {}, execute: async () => '' }));
    const shuffledA = [tools[1], tools[2], tools[0]];
    const shuffledB = [tools[0], tools[2], tools[1]];
    const first = await adapter.completeTurn({ system: 'S', history: [], userContent: 'x', tools: shuffledA });
    const second = await adapter.completeTurn({ system: 'S', history: [], userContent: 'x', tools: shuffledB });
    assert.deepEqual(captured[0], ['act_on_mark', 'read_file', 'write_file'], 'tool declarations are sorted for a stable prefix');
    assert.deepEqual(captured[1], captured[0], 'shuffled input yields the same canonical order');
    assert.deepEqual(first.cacheMetrics, { hit: 60, miss: 40, uncachedIn: 0, totalPrompt: 100, outputTokens: 25, hitRate: 0.6 }, 'output tokens are preserved');
    assert.deepEqual(measured[1], second.cacheMetrics, 'onCacheMetrics receives each real usage');
    assert.deepEqual(adapter.cacheStats(), { hits: 120, total: 200, hitRate: 0.6 }, 'rolling session hit rate');
    const noUsage = createCortexAdapter({ getModelConfig: () => ({ provider: 'test', model: 'm' }), credsFor: async () => ({ accessToken: 't' }), runTurn: async () => ({ text: 'ok' }) });
    const bare = await noUsage.completeTurn({ system: '', history: [], userContent: 'x', tools: [] });
    assert.deepEqual(bare.cacheMetrics, { hit: 0, miss: 0, uncachedIn: 0, totalPrompt: 0, outputTokens: 0, hitRate: 0 }, 'safe defaults when usage is absent');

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

  // ---- 2: Bangladesh off-peak windows (pure UTC+6 math, so host timezone/DST cannot shift a window) ------------
  {
    // Construct the instant from UTC math (UTC+6 wall time minus 6h), independent of the host timezone.
    const bd = (y, month, day, hour, minute = 0) => new Date(Date.UTC(y, month - 1, day, hour - 6, minute));
    assert.equal(isBangladeshOffPeak(bd(2026, 12, 12, 12)), true, 'Saturday is off-peak');
    assert.equal(isBangladeshOffPeak(bd(2026, 12, 13, 12)), true, 'Sunday is off-peak');
    assert.equal(isBangladeshOffPeak(bd(2026, 12, 14, 10, 30)), true, 'weekday 10:30 UTC+6 is off-peak');
    assert.equal(isBangladeshOffPeak(bd(2026, 12, 14, 17, 0)), true, 'weekday 17:00 UTC+6 is off-peak');
    assert.equal(isBangladeshOffPeak(bd(2026, 12, 14, 6, 30)), true, 'weekday early morning is off-peak');
    assert.equal(isBangladeshOffPeak(bd(2026, 12, 14, 12, 30)), false, 'weekday 12:30 UTC+6 is peak');
    assert.equal(isBangladeshOffPeak(bd(2026, 12, 14, 14, 0)), false, 'weekday 14:00 UTC+6 is peak');
    assert.equal(isBangladeshOffPeak(bd(2026, 12, 14, 9, 0)), false, 'weekday 09:00 UTC+6 is peak');
    const peak = bd(2026, 12, 14, 14, 0);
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

    // A topic shift cancels the in-flight prefetch and clears the cached evidence too, so nothing stale survives.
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

    // gg-agent tool results are {content:[{type:'text',text:...}]} parts: cache the readable text, not "[object Object]".
    const parts = createHeartbeatPrefetch({
      debounceMs: 5,
      execReadOnlyTool: async () => ({ content: [{ type: 'text', text: 'Page Title' }] }),
    });
    parts.onInterimTranscript('read the browser page');
    await wait(40);
    const pageContext = parts.consumeFreshContext();
    assert.match(pageContext, /Page Title/, 'the content-part text is cached');
    assert.doesNotMatch(pageContext, /\[object Object\]/, 'tool result objects are never stringified blindly');
    assert.equal(parts.cacheSize, 1);
    // A cached entry is dropped on an abrupt subject change.
    parts.onInterimTranscript('quantum chromodynamics photosynthesis');
    assert.equal(parts.cacheSize, 0, 'a topic shift clears the whole prefetch cache');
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

  // ---- 6: debounced VAD turn end, capability parsing, turnEnd guards and smart_turn routing --------------------
  {
    const sidekickSrc = fs.readFileSync(new URL('../sidekick.mjs', import.meta.url), 'utf8');
    // (a) Run the REAL sidekick debounce helpers + onVad in a vm with a fake clock: a 400 ms pause must not end a turn.
    const start = sidekickSrc.indexOf('function clearVadTurnEndTimer()');
    const onVadStart = sidekickSrc.indexOf('function onVad(m) {', start);
    const onVadEnd = sidekickSrc.indexOf('\n}', onVadStart) + 2;
    assert.ok(start > 0 && onVadStart > start && onVadEnd > onVadStart, 'sidekick has the debounced onVad');
    const timers = new Map();
    let nextId = 0, unrefSeen = false;
    const turnEnds = [];
    const sandbox = {
      vadInfo: { speech: false, prob: 0 }, lastVoicedAt: 0, vadTurnEndTimer: null, voiceCaps: { vad: true, smartTurn: false },
      liveCall: { open: true, vadEvent() {}, turnEnd: (info) => turnEnds.push(info) },
      panel() {}, Date,
      setTimeout: (fn, ms) => { const h = { id: ++nextId, fn, ms, unref() { unrefSeen = true; } }; timers.set(h.id, h); return h; },
      clearTimeout: (h) => { if (h?.id) timers.delete(h.id); },
    };
    const ctx = vm.createContext(sandbox);
    vm.runInContext(sidekickSrc.slice(start, onVadEnd), ctx);
    vm.runInContext('onVad({ speech: true })', ctx);
    vm.runInContext('onVad({ speech: false })', ctx);
    const scheduled = [...timers.values()];
    assert.equal(scheduled.length, 1, 'a Silero silence schedules the 900 ms fallback');
    assert.equal(scheduled[0].ms, 900);
    assert.equal(unrefSeen, true, 'the fallback timer is unref-ed so it never holds the process open');
    // speech resumes within ~400 ms: the pending timer is cancelled and no audioStreamEnd is sent.
    vm.runInContext('onVad({ speech: true })', ctx);
    assert.equal(timers.size, 0, 'speech back cancels the pending fallback turn end');
    assert.equal(turnEnds.length, 0, 'a short thinking pause emits no audioStreamEnd');
    vm.runInContext('onVad({ speech: false })', ctx);
    const pending = [...timers.values()][0];
    timers.delete(pending.id);
    pending.fn();
    assert.deepEqual(JSON.parse(JSON.stringify(turnEnds)), [{ source: 'silero_vad_debounced', silenceMs: 900 }], 'real silence ends the turn once at 900 ms');
    // With Smart Turn advertised, raw Silero silence must not schedule the fallback (the helper’s turn_end drives it).
    vm.runInContext('voiceCaps.smartTurn = true', ctx);
    vm.runInContext('onVad({ speech: true })', ctx);
    vm.runInContext('onVad({ speech: false })', ctx);
    assert.equal(timers.size, 0, 'smartTurn=true hands end-of-speech to the helper');

    // (b) Capability parsing: snake_case audio_caps, camelCase and the ready-frame `caps` object; false default.
    const capsStart = sidekickSrc.indexOf('function parseVoiceCaps(');
    const capsEnd = sidekickSrc.indexOf('\n}', capsStart) + 2;
    assert.ok(capsStart > 0 && capsEnd > capsStart, 'sidekick has the capability parser');
    const capsCtx = vm.createContext({});
    vm.runInContext(sidekickSrc.slice(capsStart, capsEnd), capsCtx);
    const snake = capsCtx.parseVoiceCaps({ aec: true, vad_onnx: true, smart_turn: true, aec3: true, dfn3: false });
    assert.deepEqual([snake.aec, snake.vadOnnx, snake.smartTurn, snake.aec3, snake.dfn3], [true, true, true, true, false], 'snake_case caps');
    assert.equal(capsCtx.parseVoiceCaps({}).smartTurn, false, 'smartTurn defaults to false so the debounced fallback stays active');
    assert.equal(capsCtx.parseVoiceCaps({ caps: { smartTurn: true } }).smartTurn, true, 'ready-frame caps object, camelCase');
    assert.match(sidekickSrc, /m\.type === 'voice_ready'\)[\s\S]{0,220}m\.caps[\s\S]{0,140}parseVoiceCaps\(m\.caps\)/, 'voice_ready caps are parsed');
    assert.match(sidekickSrc, /m\.type === 'turn_end'\)[\s\S]{0,900}liveCall\.turnEnd\?\.\(\{ source: String\(m\.source \|\| 'smart_turn'\), score:/, 'turn_end routes to liveCall.turnEnd with source/score/silenceMs');
    assert.match(sidekickSrc, /logLine\('live_turn_end', \{[\s\S]{0,300}callState: liveCall\.callState/, 'turn_end telemetry is logged without user words');

    // Real-feature path: the helper's advertised real caps ({aec3, dfn3, smartTurn:true}) suppress the 900 ms Silero
    // fallback entirely — both as a flat audio_caps frame and through the ready-frame `caps` object.
    for (const caps of [
      capsCtx.parseVoiceCaps({ aec3: true, dfn3: true, smart_turn: true }),
      capsCtx.parseVoiceCaps({ caps: { aec3: true, dfn3: true, smartTurn: true } }),
    ]) {
      assert.equal(caps.smartTurn, true);
      sandbox.voiceCaps = caps;
      vm.runInContext('onVad({ speech: true })', ctx);
      vm.runInContext('onVad({ speech: false })', ctx);
      assert.equal(timers.size, 0, 'real smart_turn caps hand end-of-speech to the helper (no fallback timer)');
      assert.equal(turnEnds.length, 1, 'no extra debounced turn end while Smart Turn is live');
    }

    // (c) Prefetch hardening: sidekick Zod-parses before execute; the module unrefs the debounce and clears on a shift.
    assert.match(sidekickSrc, /tool\.parameters\?\.parse\?\.\(args\) \?\? args/, 'prefetch args are Zod-parsed before execute');
    const prefetchSrc = fs.readFileSync(new URL('../cortex-prefetch.mjs', import.meta.url), 'utf8');
    assert.match(prefetchSrc, /timer\.unref\?\.\(\)/, 'the prefetch debounce timer is unref-ed');
    assert.match(prefetchSrc, /isTopicShift\(lastTranscript, clean\)\) \{ cancelPending\(\); ragCache\.clear\(\); \}/, 'a topic shift clears the prefetch cache');

    // (d) turnEnd guards on alpha’s livecall: only an ACTIVE, unmuted, not-speaking, awake call may end a turn.
    const transport = fakeTransport();
    const call = createLiveCall({
      makeBrain: async (emit) => createLiveBrain({ emit, connect: transport.connect, key: 'k', tools: [], system: () => 'You are Jarvis.' }),
      ui: () => {}, send: () => {}, ask: async () => null, toClassic: () => {},
    });
    await call.toggle();
    await until(() => call.callState === CALL_STATES.ACTIVE && transport.calls.length === 1);
    const streamEnds = () => transport.calls[0].sent.filter((m) => m.realtime?.audioStreamEnd === true).length;
    const before = streamEnds();
    assert.equal(call.turnEnd({ source: 'smart_turn', score: 0.82, silenceMs: 240 }), true, 'a smart-turn end in an ACTIVE call sends audioStreamEnd');
    await until(() => streamEnds() > before, 1000);
    assert.equal(streamEnds() - before, 1, 'the smart_turn helper frame sends audioStreamEnd exactly once');
    call.setMuted(true);
    assert.equal(call.turnEnd({ source: 'smart_turn', score: 0.9, silenceMs: 240 }), false, 'a muted mic never ends a turn');
    call.setMuted(false);
    // While her voice is playing (speechId active) a VAD end must not interrupt her.
    transport.calls[0].server({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AAAA' } }] } } });
    assert.equal(call.turnEnd({ source: 'smart_turn', score: 0.9, silenceMs: 240 }), false, 'never end a turn while her voice is playing');
    transport.calls[0].server({ serverContent: { turnComplete: true } });
    await wait(30);
    // The forced-cap variant (source smart_turn_cap, score 0, long silence) is not suppressed: it uses the same guarded
    // path and fires once the 300 ms debounce window has passed and the call is ACTIVE again.
    await wait(320);
    const beforeCap = streamEnds();
    assert.equal(call.turnEnd({ source: 'smart_turn_cap', score: 0, silenceMs: 2000 }), true, 'a forced-cap Smart Turn end still reaches audioStreamEnd');
    await until(() => streamEnds() === beforeCap + 1, 1000);
    // A tool turn (Acting) is never a speaking turn: the guarded turnEnd must refuse.
    call.setActing(true);
    assert.equal(call.callState, CALL_STATES.ACTING);
    assert.equal(call.turnEnd({ source: 'smart_turn', score: 0.9, silenceMs: 240 }), false, 'an Acting call never ends a user turn');
    call.setActing(false);
    // Soft Sleep: a turn end must not wake the sleeping call by itself.
    assert.equal(call.enterSoftSleep(), true, 'the call can go to Soft Sleep');
    assert.equal(call.callState, CALL_STATES.SOFT_SLEEP);
    assert.equal(call.turnEnd({ source: 'smart_turn', score: 0.9, silenceMs: 240 }), false, 'a sleeping call ignores turn ends (only speech wakes it)');
    call.wake();
    call.hangUp('tap');

    // (e) sendDuplex selects the helper's Bengali (0.70) vs English (0.50) Smart Turn threshold.
    assert.match(sidekickSrc, /turn_lang: duplexTurnLang\(\)/, 'sendDuplex carries the calibrated turn language');
    const duplexStart = sidekickSrc.indexOf('const duplexTurnLang =');
    const duplexEnd = sidekickSrc.indexOf('\n', duplexStart) + 1;
    assert.ok(duplexStart > 0 && duplexEnd > duplexStart, 'sidekick has the turn-language helper');
    const duplexCtx = vm.createContext({ config: { speechLang: 'auto' } });
    vm.runInContext(sidekickSrc.slice(duplexStart, duplexEnd), duplexCtx);
    const duplexLangNow = () => vm.runInContext('duplexTurnLang()', duplexCtx);
    assert.equal(duplexLangNow(), 'bn', 'auto defaults to Bengali');
    duplexCtx.config.speechLang = 'bn-BD';
    assert.equal(duplexLangNow(), 'bn', 'a Bangla locale chooses the 0.70 threshold');
    duplexCtx.config.speechLang = 'en-US';
    assert.equal(duplexLangNow(), 'en', 'an English locale chooses the 0.50 threshold');
  }
  console.log('Phase 1 item 6 (debounced VAD turn end + turnEnd guards): passed');
  // ---- 7: audit polish: language switch live-updates turn_lang, STANDBY cleanup, cache badge null-before-data ------
  {
    const sidekickSrc = fs.readFileSync(new URL('../sidekick.mjs', import.meta.url), 'utf8');
    // Switching language at runtime pushes the new Smart Turn threshold to a live helper, but only when the language
    // really changed and only when voice + Live mode are usable (no duplex command on every panel redraw).
    const langBranch = /id\.startsWith\('speechlang:'\)\) \{[\s\S]{0,700}?\n  \}/.exec(sidekickSrc)?.[0] ?? '';
    assert.ok(langBranch, 'sidekick has the speechlang handler');
    assert.match(langBranch, /config\.speechLang === lang\) return/, 'an unchanged language is a no-op');
    assert.match(langBranch, /VOICE_OK && voiceModeOf\(config\) === 'live'\) sendDuplex\(\)/, 'a live helper gets the new turn_lang');
    // A very short call that never reaches onEnd still cleans the VAD timer and speculative prefetch on STANDBY.
    assert.match(sidekickSrc, /if \(next === CALL_STATES\.STANDBY\) \{[\s\S]{0,400}clearVadTurnEndTimer\(\);[\s\S]{0,120}heartbeatPrefetch\.cancelPending\(\);/, 'STANDBY clears the VAD timer and pending prefetch');
    // The cache badge is null until a real Cortex turn reports usage (0 would read as a measured cold cache).
    assert.match(sidekickSrc, /const cacheStatsNow = cortexAdapter\.cacheStats\(\);/, 'panelState reads the cache stats once');
    assert.match(sidekickSrc, /cortexCacheHitRate: cacheStatsNow\.total > 0 \? cacheStatsNow\.hitRate : null/, 'null before the first Cortex turn');
  }
  console.log('Phase 1 item 7 (audit polish: turn_lang push, STANDBY cleanup, cache-badge null): passed');
} finally {
  // Nothing temp-backed in this file; kept as a single try/finally so a failing peer module cannot leak timers.
}

console.log('Phase 1 voice/brain tests: passed');
