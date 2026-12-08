// Phase 3: decision-driven routing, effort selection, silent Live reconnect and rolling-memory restoration.
// Everything is mocked — no network, no Gemini key. Run: npm test
import assert from 'node:assert/strict';
import {
  EFFORT_LEVELS, ROUTE_MODES, classifyRoute, decideRoute, selectEffort,
} from '../route.mjs';
import { createLive } from '../live.mjs';
import { createLiveBrain } from '../livebrain.mjs';
import { CALL_STATES, createLiveCall } from '../livecall.mjs';

const tick = () => new Promise((r) => setTimeout(r, 5));
const fakeTransport = ({ fail = null } = {}) => {
  const calls = [];
  const connect = async (params) => {
    if (fail) throw fail;
    const sent = [], s = {
      params, sent, closed: false,
      sendRealtimeInput: (m) => sent.push({ realtime: m }),
      sendClientContent: (m) => sent.push({ content: m }),
      sendToolResponse: (m) => sent.push({ tool: m }),
      close() { s.closed = true; },
      server: (m) => params.callbacks.onmessage(m),
      drop: (code = 1006, reason = '') => params.callbacks.onclose?.({ code, reason }),
    };
    calls.push(s);
    return s;
  };
  return { connect, calls };
};
const layer = (route, effort, confidence = 0.8, usedFallback = false) => {
  const calls = [];
  return { calls, decide: async (opts) => {
    calls.push(opts);
    return { answers: {
      route: { type: 'choice', value: route, confidence },
      effort: { type: 'choice', value: effort, confidence },
    }, usedFallback, fallbackReason: usedFallback ? 'no_api_key' : null };
  } };
};

// ---------- routing ----------
assert.deepEqual(ROUTE_MODES, ['live_direct', 'gui_executor', 'subagent_maker', 'subagent_researcher', 'subagent_organizer', 'subagent_operator']);
assert.deepEqual(EFFORT_LEVELS, ['low', 'medium', 'high']);
{
  assert.equal(classifyRoute('').route, 'live_direct');
  assert.equal(classifyRoute('thanks!').route, 'live_direct');
  assert.equal(classifyRoute('(Reminder: call mom)').route, 'live_direct');
  assert.equal(classifyRoute('Draw a flow chart of the plan').route, 'live_direct', 'draw stays direct');
  assert.equal(classifyRoute('what time is it?').effort, 'low');
  assert.equal(classifyRoute('why did the server crash and how would you compare the two fixes?').effort, 'medium');
  assert.equal(classifyRoute('click the Save button in Chrome').route, 'gui_executor');
  assert.equal(classifyRoute('fill in this long form, then submit, then upload the receipt').effort, 'high');
  const noAgent = () => false, yes = () => true;
  assert.equal(classifyRoute('write a script to parse the logs', { agentCheck: yes }).route, 'subagent_maker');
  assert.equal(classifyRoute('research the best prices online', { agentCheck: yes }).route, 'subagent_researcher');
  assert.equal(classifyRoute('organize and tidy these files', { agentCheck: yes }).route, 'subagent_organizer');
  assert.equal(classifyRoute('start an operator to click through the app', { agentCheck: yes }).route, 'subagent_operator');
  assert.equal(classifyRoute('write a script to parse the logs', { agentCheck: noAgent }).route, 'live_direct');
}
{
  const d = layer('gui_executor', 'medium', 0.8);
  const r = await decideRoute({ text: 'click Save in the browser', app: 'Chrome', decision: d });
  assert.equal(r.route, 'gui_executor');
  assert.equal(r.effort, 'medium');
  assert.equal(r.reason, 'decision');
  assert.equal(r.usedDecision, true);
  assert.equal(r.confidence, 0.8);
  assert.equal(d.calls.length, 1);
  assert.match(d.calls[0].input.text, /In Chrome\. click Save/);
  assert.deepEqual(Object.keys(d.calls[0].questions), ['route', 'effort'], 'one compact batch');
  assert.equal(Object.keys(d.calls[0].questions.route.criteria).length, 6, 'all routes offered');
  assert.equal(Object.keys(d.calls[0].questions.effort.criteria).length, 3, 'all efforts offered');
  const baseline = classifyRoute('click Save in the browser');
  assert.equal((await decideRoute({ text: 'click Save in the browser', decision: layer('gui_executor', 'medium', 0.4) })).route, baseline.route, 'low confidence falls back');
  assert.equal((await decideRoute({ text: 'click Save in the browser', decision: layer('nonsense', 'medium', 0.9) })).usedDecision, false, 'invalid choice falls back');
  assert.equal((await decideRoute({ text: 'click Save in the browser', decision: layer('gui_executor', 'medium', 0.9, true) })).usedDecision, false, 'decision fallback falls back to local');
  assert.equal((await decideRoute({ text: 'thanks!', decision: layer('gui_executor', 'medium') })).usedDecision, false, 'chit-chat never asks');
  assert.equal((await decideRoute({ text: '(system note)', decision: layer('gui_executor', 'medium') })).usedDecision, false);
  assert.equal((await decideRoute({ text: 'open the app', decision: null })).usedDecision, false);
  assert.equal((await decideRoute({ text: 'open the app', decision: { decide: async () => { throw new Error('offline'); } } })).usedDecision, false, 'errors never throw');
}
{
  const all = ['low', 'medium', 'high'];
  assert.equal(selectEffort({ route: 'live_direct', supported: all }), 'low');
  assert.equal(selectEffort({ route: 'gui_executor', supported: all }), 'medium');
  assert.equal(selectEffort({ route: 'subagent_maker', supported: all }), 'high');
  assert.equal(selectEffort({ route: 'subagent_organizer', supported: all }), 'medium');
  assert.equal(selectEffort({ route: 'live_direct', supported: ['medium', 'high'] }), 'medium', 'clamped to supported');
  assert.equal(selectEffort({ route: 'subagent_maker', supported: ['low', 'medium'] }), 'medium');
  assert.equal(selectEffort({ route: 'live_direct', setting: 'high', supported: ['low', 'medium', 'high'] }), 'high', 'explicit override wins');
  assert.equal(selectEffort({ route: 'live_direct', setting: 'ultra', supported: ['low', 'medium', 'high'] }), 'high', 'explicit override clamped');
  assert.equal(selectEffort({ route: 'live_direct', setting: 'off', supported: ['low'] }), null);
}
console.log('route and effort tests: passed');

// ---------- silent Live reconnect ----------
{
  const t = fakeTransport(), out = [];
  const live = createLive({ connect: t.connect, emit: (e) => out.push(e), key: 'k', model: 'm',
    reconnectDelayMs: 0, retryNoHandle: true });
  await live.start();
  const before = out.length;
  t.calls[0].drop(1006, ''); // no resumption handle yet
  await tick();
  assert.equal(t.calls.length, 2, 'a transient drop reconnects even without a handle');
  assert.deepEqual(t.calls[1].params.config.sessionResumption, {}, 'resumption without a handle');
  assert.ok(!out.slice(before).some((e) => e.type === 'state' && (e.state === 'connecting' || e.state === 'closed')), 'reconnect is silent');
  assert.deepEqual(out.find((e) => e.type === 'reconnected'), { type: 'reconnected', attempt: 1, resumed: false, hadHandle: false });
  assert.equal(live.state, 'listening');
  live.pushAudio('AQID');
  assert.equal(t.calls[1].sent.length, 1, 'audio flows on the new session');
  live.stop();
}
{
  const t = fakeTransport(), out = [], delays = [];
  const live = createLive({ connect: t.connect, emit: (e) => out.push(e), key: 'k', model: 'm',
    reconnectDelayMs: ({ tries }) => { delays.push(tries); return 0; } });
  await live.start();
  t.calls[0].server({ sessionResumptionUpdate: { newHandle: 'h1', resumable: true } });
  t.calls[0].drop(1006, '');
  await tick();
  assert.equal(t.calls.length, 2);
  assert.deepEqual(t.calls[1].params.config.sessionResumption, { handle: 'h1' });
  assert.deepEqual(out.find((e) => e.type === 'reconnected'), { type: 'reconnected', attempt: 1, resumed: true, hadHandle: true });
  assert.deepEqual(delays, [1], 'backoff is asked for the attempt');
  assert.ok(!out.some((e) => e.type === 'error'));
  live.stop();
}
{
  let n = 0;
  const t = fakeTransport(), out = [];
  const connect = async (p) => { if (n++ > 0) throw new Error('socket hang up'); return t.connect(p); };
  const live = createLive({ connect, emit: (e) => out.push(e), key: 'k', model: 'm', reconnectDelayMs: 0, retryNoHandle: true });
  await live.start();
  t.calls[0].drop(1006, '');
  await tick(); await tick();
  assert.equal(out.find((e) => e.type === 'error').reason, 'network', 'a failed reconnect is a permanent error');
  assert.equal(live.state, 'closed');
}
{
  const t = fakeTransport(), out = [];
  const live = createLive({ connect: t.connect, emit: (e) => out.push(e), key: 'k', model: 'm', reconnectDelayMs: 0, retryNoHandle: true });
  await live.start();
  t.calls[0].drop(1008, 'API key not valid'); // reasonFor() → permanent key error
  await tick();
  assert.equal(out.find((e) => e.type === 'error').reason, 'key');
  assert.equal(live.state, 'closed');
  assert.equal(t.calls.length, 1, 'a permanent error is never retried');
}
console.log('silent reconnect tests: passed');

// ---------- livebrain restoration ----------
{
  const t = fakeTransport(), out = [];
  const brain = createLiveBrain({
    emit: (e) => out.push(e), tools: [], system: () => 'You are Jarvis.', key: 'k', model: 'm',
    connect: t.connect, reconnectDelayMs: 0, retryNoHandle: true,
    restoreContext: () => ({ liveState: '- In Chrome, the cart is open', rollingMemory: '- Wants a receipt' }),
  });
  await brain.start();
  let c = t.calls[0];
  c.server({ serverContent: { inputTranscription: { text: 'hello there' }, turnComplete: true } });
  c.server({ serverContent: { outputTranscription: { text: 'Hi, what do you need?' }, turnComplete: true } });
  c.drop(1006, '');
  await tick();
  assert.equal(t.calls.length, 2);
  const contexts = t.calls[1].sent.filter((m) => m.content).map((m) => m.content);
  assert.equal(contexts.length, 1, 'exactly one silent restoration context');
  assert.equal(contexts[0].turnComplete, false, 'silent context never starts a reply');
  const note = contexts[0].turns[0].parts[0].text;
  assert.match(note, /^\[Silent reconnect context restoration — do not mention reconnecting; continue seamlessly\]/);
  assert.match(note, /<live-state>\n- In Chrome, the cart is open\n<\/live-state>/);
  assert.match(note, /\[Rolling memory\]\n- Wants a receipt/);
  assert.match(note, /user: hello there/);
  assert.match(note, /jarvis: Hi, what do you need\?/);
  assert.equal(t.calls[1].sent.filter((m) => m.realtime?.text).length, 0, 'no spoken restoration note');
  assert.ok(out.some((e) => e.type === 'reconnected'), 'the event is forwarded to the caller too');
  brain.stop();
}
{
  // Rolling turns are bounded; an empty restoration context pushes nothing.
  const t = fakeTransport(), out = [];
  const brain = createLiveBrain({
    emit: (e) => out.push(e), tools: [], system: () => '', key: 'k', model: 'm',
    connect: t.connect, reconnectDelayMs: 0, maxRollingTurns: 2, restoreContext: () => ({}),
  });
  await brain.start();
  const c = t.calls[0];
  for (const text of ['one', 'two', 'three', 'four']) c.server({ serverContent: { inputTranscription: { text }, turnComplete: true } });
  c.drop(1006, '');
  await tick();
  const notes = t.calls[1].sent.filter((m) => m.content).map((m) => m.content.turns[0].parts[0].text);
  assert.equal(notes.length, 1, 'internal rolling turns alone make a silent note');
  assert.match(notes[0], /user: three[\s\S]*user: four/, 'only the last two turns are kept');
  assert.doesNotMatch(notes[0], /user: one|user: two/);
  assert.equal(t.calls[1].sent.filter((m) => m.realtime?.text).length, 0);
  brain.stop();

  const t2 = fakeTransport(), out2 = [];
  const empty = createLiveBrain({ emit: (e) => out2.push(e), tools: [], system: () => '', key: 'k', model: 'm',
    connect: t2.connect, reconnectDelayMs: 0, restoreContext: () => ({}) });
  await empty.start();
  t2.calls[0].drop(1006, '');
  await tick();
  assert.equal(t2.calls[1].sent.filter((m) => m.content).length, 0, 'nothing to restore: no context');
  assert.equal(t2.calls[1].sent.filter((m) => m.realtime?.text).length, 0, 'and no spoken note');
  empty.stop();
}
{ // Decision-selected effort overrides route default on automatic slots, dispatchRoute executes subagent/gui/direct routes, and reconnect backoff never resurrects an older generation.
  const { selectEffort, dispatchRoute } = await import('../route.mjs');
  assert.equal(selectEffort({ route: 'live_direct', effort: 'high', setting: '', supported: ['low', 'medium', 'high'] }), 'high');

  const effs = [];
  const launched = [], acted = [], notes = [];
  const dSub = await dispatchRoute({
    routeInfo: { route: 'subagent_maker', effort: 'high', usedDecision: true, confidence: 0.9 },
    text: 'Build a dashboard page', inCall: true, allowActions: true, subagentsEnabled: true,
    supported: ['low', 'medium', 'high'],
    startAgent: async (args) => { launched.push(args); return { id: 'a123', title: args.title }; },
    setEffort: (lvl) => effs.push(lvl),
    setActing: (on) => acted.push(on), notifyLive: (n) => notes.push(n),
  });
  assert.equal(dSub.action, 'subagent');
  assert.equal(dSub.started, 'a123');
  assert.equal(launched[0].type, 'maker');
  assert.equal(launched[0].effort, 'high');
  assert.equal(effs[0], 'high');
  assert.deepEqual(acted, [true]);
  assert.match(notes[0], /subagent_maker/);

  const guiCalls = [];
  const dGui = await dispatchRoute({
    routeInfo: { route: 'gui_executor', effort: 'medium', usedDecision: true, confidence: 0.85 },
    text: 'Click save', inCall: true, allowActions: true, supported: ['low', 'medium', 'high'],
    runGui: async (arg) => { guiCalls.push(arg); return { type: 'operator', started: 'op1' }; },
    setEffort: (lvl) => effs.push(lvl),
    setActing: (on) => acted.push(on), notifyLive: (n) => notes.push(n),
  });
  assert.equal(dGui.action, 'gui_executor');
  assert.equal(dGui.executed, true);
  assert.equal(dGui.started, 'op1');
  assert.equal(guiCalls[0].effort, 'medium');
  assert.equal(effs.at(-1), 'medium');
  assert.equal(acted.at(-1), true);
  assert.match(notes.at(-1), /gui_executor/);

  // gui_executor without custom runGui falls back to operator startAgent cleanly
  const dGuiOp = await dispatchRoute({
    routeInfo: { route: 'gui_executor', effort: 'high', usedDecision: true, confidence: 0.9 },
    text: 'Fill form', inCall: false, allowActions: true, subagentsEnabled: true,
    supported: ['low', 'medium', 'high'],
    startAgent: async (args) => { launched.push(args); return { id: 'op2', title: args.title }; },
  });
  assert.equal(dGuiOp.executed, true);
  assert.equal(dGuiOp.started, 'op2');
  assert.equal(launched.at(-1).type, 'operator');
  assert.equal(launched.at(-1).effort, 'high');

  const directNotes = [];
  const dDirect = await dispatchRoute({
    routeInfo: { route: 'live_direct', effort: 'low', usedDecision: true, confidence: 0.95 },
    text: 'What is 2+2?', inCall: true, supported: ['low', 'medium', 'high'],
    setEffort: (lvl) => effs.push(lvl), notifyLive: (n) => directNotes.push(n),
  });
  assert.equal(dDirect.action, 'direct');
  assert.equal(dDirect.effort, 'low');
  assert.equal(effs.at(-1), 'low');
  assert.match(directNotes[0], /Route live_direct, effort low/);

  // createLive setEffort: a changed thinking mode opens a FRESH session (a handle cannot carry a different mode),
  // while the old session still gets the directive first.
  const tEff = fakeTransport(), effEvents = [];
  const lEff = createLive({ connect: tEff.connect, emit: (e) => effEvents.push(e), key: 'k', model: 'm', reconnectDelayMs: 0, retryNoHandle: true });
  await lEff.start();
  assert.equal(lEff.effort, null);
  tEff.calls[0].server({ sessionResumptionUpdate: { resumable: true, newHandle: 'h-eff' } });
  lEff.setEffort('high');
  assert.equal(lEff.effort, 'high', 'effort getter reflects setEffort dynamically');
  assert.deepEqual(effEvents.find((e) => e.type === 'effort'), { type: 'effort', effort: 'high' });
  assert.ok(tEff.calls[0].sent.some((m) => /thinking effort: high/.test(m.content?.turns?.[0]?.parts?.[0]?.text ?? '') && m.content?.turnComplete === false), 'active session receives the directive as silent context');
  await tick();
  assert.equal(tEff.calls.length, 2, 'a changed thinking mode opens a fresh session');
  assert.deepEqual(tEff.calls[1].params.config.thinkingConfig, { thinkingBudget: 8192 });
  assert.deepEqual(tEff.calls[1].params.config.sessionResumption, {}, 'the old handle is not resumed with a new mode');
  assert.deepEqual(effEvents.find((e) => e.type === 'reconnected'),
    { type: 'reconnected', attempt: 1, resumed: false, hadHandle: false, fresh: true }, 'callers can restore context into the fresh session');
  lEff.stop();

  // The same fresh reconfigure on a Gemini 3+/4 Live model sends a thinking level, never the budget it rejects.
  const tLvl = fakeTransport(), lvlEvents = [];
  const lLvl = createLive({ connect: tLvl.connect, emit: (e) => lvlEvents.push(e), key: 'k', model: 'gemini-4-live', reconnectDelayMs: 0, retryNoHandle: true });
  await lLvl.start();
  tLvl.calls[0].server({ sessionResumptionUpdate: { resumable: true, newHandle: 'h-lvl' } });
  lLvl.setEffort('high');
  await tick();
  assert.equal(tLvl.calls.length, 2, 'a changed thinking mode opens a fresh session');
  assert.deepEqual(tLvl.calls[1].params.config.thinkingConfig, { thinkingLevel: 'HIGH' });
  assert.equal('thinkingBudget' in tLvl.calls[1].params.config.thinkingConfig, false);
  assert.deepEqual(tLvl.calls[1].params.config.sessionResumption, {}, 'a fresh session never resumes the old handle');
  assert.deepEqual(lvlEvents.find((e) => e.type === 'reconnected'),
    { type: 'reconnected', attempt: 1, resumed: false, hadHandle: false, fresh: true });
  lLvl.stop();

  // high -> max are the same thinking level: only the directive, never a new session.
  const tSame = fakeTransport(), sameEvents = [];
  const lSame = createLive({ connect: tSame.connect, emit: (e) => sameEvents.push(e), key: 'k', model: 'gemini-4-live', effort: 'high' });
  await lSame.start();
  tSame.calls[0].server({ sessionResumptionUpdate: { resumable: true, newHandle: 'h-same' } });
  lSame.setEffort('max');
  await tick();
  assert.equal(tSame.calls.length, 1, 'high -> max stays thinkingLevel HIGH: no new session');
  assert.ok(tSame.calls[0].sent.some((m) => /thinking effort: max/.test(m.content?.turns?.[0]?.parts?.[0]?.text ?? '') && m.content?.turnComplete === false), 'the silent directive still goes out');
  assert.equal(sameEvents.some((e) => e.type === 'reconnected'), false);
  lSame.stop();

  // A fresh effort session can still resume after a drop: its new handle carries the same thinking level.
  const tResume = fakeTransport(), resumeEvents = [];
  const lResume = createLive({ connect: tResume.connect, emit: (e) => resumeEvents.push(e), key: 'k', model: 'gemini-4-live', reconnectDelayMs: 0, retryNoHandle: true });
  await lResume.start();
  tResume.calls[0].server({ sessionResumptionUpdate: { resumable: true, newHandle: 'h-old' } });
  lResume.setEffort('high');
  await tick();
  assert.equal(tResume.calls.length, 2);
  tResume.calls[1].server({ sessionResumptionUpdate: { resumable: true, newHandle: 'h-new' } });
  tResume.calls[1].drop(1006, '');
  await tick();
  assert.equal(tResume.calls.length, 3, 'a drop after the fresh session resumes normally');
  assert.deepEqual(tResume.calls[2].params.config.sessionResumption, { handle: 'h-new' });
  assert.deepEqual(tResume.calls[2].params.config.thinkingConfig, { thinkingLevel: 'HIGH' }, 'the resume keeps the mode it was opened with');
  assert.deepEqual(resumeEvents.filter((e) => e.type === 'reconnected').at(-1),
    { type: 'reconnected', attempt: 1, resumed: true, hadHandle: true });
  lResume.stop();

  // A thinking change while she is speaking waits for listening, then opens a fresh session (no handle to resume).
  const tPend = fakeTransport(), pendEvents = [];
  const lPend = createLive({ connect: tPend.connect, emit: (e) => pendEvents.push(e), key: 'k', model: 'gemini-4-live', reconnectDelayMs: 0, retryNoHandle: true });
  await lPend.start();
  tPend.calls[0].server({ sessionResumptionUpdate: { resumable: true, newHandle: 'h-pend' } });
  tPend.calls[0].server({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AAAA' } }] } } });
  assert.equal(lPend.state, 'speaking');
  lPend.setEffort('high');
  await tick();
  assert.equal(tPend.calls.length, 1, 'no reconnect while her voice is playing');
  tPend.calls[0].server({ serverContent: { turnComplete: true } });
  await tick();
  assert.equal(tPend.calls.length, 2, 'the fresh session opens once she is listening again');
  assert.deepEqual(tPend.calls[1].params.config.sessionResumption, {});
  assert.deepEqual(tPend.calls[1].params.config.thinkingConfig, { thinkingLevel: 'HIGH' });
  assert.deepEqual(pendEvents.find((e) => e.type === 'reconnected'),
    { type: 'reconnected', attempt: 1, resumed: false, hadHandle: false, fresh: true });
  lPend.stop();

  const t3 = fakeTransport(), out3 = [];
  const live = createLive({ connect: t3.connect, emit: (e) => out3.push(e), key: 'k', model: 'm', reconnectDelayMs: () => 40, retryNoHandle: true });
  await live.start();
  t3.calls[0].drop(1006, '');
  live.stop();
  await live.start(); // new generation during backoff window
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(t3.calls.length, 2, 'older close backoff does not fire a third connection onto the new call');
  live.stop();
}
console.log('livebrain restoration tests: passed');

// ---------- High #3: a routed call never stays in Acting after the work ends (or never started) ----------
{
  const { dispatchRoute } = await import('../route.mjs');
  const acted = [];
  const base = { routeInfo: { route: 'gui_executor', effort: 'low', usedDecision: true }, text: 'click Save',
    supported: ['low', 'medium', 'high'], setActing: (on) => acted.push(on), notifyLive: () => {} };
  const noActions = await dispatchRoute({ ...base, allowActions: false, inCall: true });
  assert.equal(noActions.executed, false);
  assert.deepEqual(acted, [false], 'actions off: Acting is cleared, not stranded');

  const guiContext = await dispatchRoute({ ...base, allowActions: true, inCall: true,
    runGui: async () => ({ type: 'gui_context', context: 'the front window' }) });
  assert.equal(guiContext.type, 'gui_context');
  assert.equal(acted.at(-1), false, 'a plain gui_context does not leave the call Acting');

  const guiThrow = await dispatchRoute({ ...base, allowActions: true,
    runGui: async () => { throw new Error('runGui broke'); } });
  assert.equal(guiThrow.action, 'direct_fallback');
  assert.equal(acted.at(-1), false, 'a throwing runGui clears Acting');

  const agentThrow = await dispatchRoute({ ...base, allowActions: true, subagentsEnabled: true,
    startAgent: async () => { throw new Error('startAgent broke'); } });
  assert.equal(agentThrow.action, 'direct_fallback');
  assert.equal(acted.at(-1), false, 'a throwing startAgent clears Acting');

  const started = await dispatchRoute({ ...base, allowActions: true,
    runGui: async () => ({ type: 'operator', started: 'op9' }) });
  assert.equal(started.started, 'op9');
  assert.equal(acted.at(-1), true, 'a real operator really does put the call in Acting');

  // The same contract against the real state machine: Acting from a tool always returns to Active Call on its end.
  const states = [];
  let emit = null;
  const brain = { start() { emit({ type: 'state', state: 'listening' }); }, stop() {}, quiet: () => true,
    pushAudio() {}, pushImage() {}, news() {} };
  const call = createLiveCall({ makeBrain: async (e) => { emit = e; return brain; },
    ui() {}, send() {}, ask: async () => null, toClassic() {}, softSleepMs: 0,
    onCallState: (next) => states.push(next) });
  await call.toggle();
  assert.equal(call.callState, CALL_STATES.ACTIVE);
  emit({ type: 'tool', id: 't1', name: 'read_window', args: {} });
  assert.equal(call.callState, CALL_STATES.ACTING);
  call.setActing(false);
  emit({ type: 'toolEnd', id: 't1', output: 'ok', ok: true });
  assert.equal(call.callState, CALL_STATES.ACTIVE, 'the last tool ending leaves Active Call');
  assert.ok(states.includes(CALL_STATES.ACTING) && states.at(-1) === CALL_STATES.ACTIVE);
  call.hangUp('tap');
}

// ---------- High #4: news held across a setEffort reconnect and a socket drop, with no state flash ----------
{
  const t = fakeTransport(), out = [];
  const brain = createLiveBrain({ emit: (e) => out.push(e), tools: [], system: () => 'S', key: 'k', model: 'm',
    connect: t.connect, reconnectDelayMs: 20, retryNoHandle: true, restoreContext: () => ({}) });
  await brain.start();
  t.calls[0].server({ sessionResumptionUpdate: { resumable: true, newHandle: 'hold-news' } });
  const before = out.length;
  brain.setEffort('high'); // a silent reconnect starts here
  brain.news('agent finished while we reconnect');
  assert.equal(brain.quiet(), false, 'a pending reconnect is not a quiet moment');
  t.calls[0].drop(1006, '');
  await new Promise((r) => setTimeout(r, 60));
  assert.ok(!out.slice(before).some((e) => e.type === 'state' && ['connecting', 'closed'].includes(e.state)),
    'neither a reconfig nor a drop flashes connecting/closed');
  const notes = t.calls.at(-1).sent.filter((m) => m.realtime?.text).map((m) => m.realtime.text);
  assert.ok(notes.some((n) => /agent finished while we reconnect/.test(n)), 'held news reaches the new session');
  brain.stop();
}
console.log('routing/reconnect regressions: passed');
