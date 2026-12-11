// Phase 3: the Live call's own four-state life cycle and the sidecar/panel wiring around it.
// The state machine runs against a tiny fake brain (no network); the wiring contracts are read as source
// (sidekick.mjs runs at import). Run: node test/phase3-callstate-ui.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CALL_STATES, createLiveCall } from '../livecall.mjs';
import { createLive } from '../live.mjs';

const read = (p) => fs.readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8');
const side = read('../sidekick.mjs'), panel = read('../../../panel/panel.js'), css = read('../../../panel/panel.css');
const states = Object.values(CALL_STATES);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function rig({ softSleepMs = 30 } = {}) {
  const uis = [], sends = [], seen = [];
  let emit = null;
  const brain = {
    start() { emit({ type: 'state', state: 'listening' }); },
    stop() { seen.push('stop'); },
    quiet: () => true,
    pushAudio() { seen.push('audio'); },
    pushImage() { seen.push('image'); },
    news(text) { seen.push(`news:${text}`); },
  };
  const call = createLiveCall({
    makeBrain: async (e) => { emit = e; return brain; },
    ui: (m) => uis.push(m), send: (m) => sends.push(m), ask: async () => null, toClassic: () => {},
    softSleepMs, onCallState: (next, prev) => seen.push(`${prev}->${next}`),
  });
  return { call, uis, sends, seen, event: (e) => emit(e) };
}

// 1. standby → active_call → soft_sleep → active_call → acting → active_call → standby.
{
  assert.deepEqual(states, ['standby', 'active_call', 'soft_sleep', 'acting'], 'four distinct states exported');
  const r = rig();
  assert.equal(r.call.callState, CALL_STATES.STANDBY, 'standby before a call opens');
  assert.equal(r.call.setActing(true), CALL_STATES.STANDBY, 'external acting never starts a standby call');
  await r.call.toggle();
  assert.equal(r.call.callState, CALL_STATES.ACTIVE, 'listening makes the call active');
  assert.deepEqual(r.uis.find((m) => m.kind === 'live' && m.state === 'listening' && m.hint), {
    kind: 'live', state: 'listening', hint: 'Live · Listening…',
  }, 'the existing live UI shape is untouched');
  assert.ok(r.uis.some((m) => m.kind === 'live' && m.callState === 'active_call'), 'a transition carries callState');
  await wait(60);
  assert.equal(r.call.callState, CALL_STATES.SOFT_SLEEP, 'inactivity falls asleep automatically');
  assert.ok(r.uis.some((m) => m.kind === 'live' && m.callState === 'soft_sleep' && m.state === 'listening'),
    'Soft Sleep emits callState while keeping state:listening');
  assert.equal(r.call.open, true, 'the socket is still open in Soft Sleep');
  assert.equal(r.call.wakeCall(), true);
  assert.equal(r.call.callState, CALL_STATES.ACTIVE, 'wakeCall wakes it without hanging up');

  r.event({ type: 'tool', id: 't1', name: 'read_file', args: {} });
  assert.equal(r.call.callState, CALL_STATES.ACTING, 'a running tool puts the call in Acting');
  await wait(60);
  assert.equal(r.call.callState, CALL_STATES.ACTING, 'the idle timer is paused while acting');
  r.event({ type: 'toolEnd', id: 't1', output: 'ok', ok: true });
  assert.equal(r.call.callState, CALL_STATES.ACTIVE, 'the last tool ending returns to Active Call');

  assert.equal(r.call.setActing(true), CALL_STATES.ACTING);
  assert.equal(r.call.setActing(false), CALL_STATES.ACTIVE);
  assert.equal(r.call.enterSoftSleep(), true);
  r.call.vadEvent(true, 0.9);
  assert.equal(r.call.callState, CALL_STATES.ACTIVE, 'voice activity wakes Soft Sleep');
  r.call.hangUp('tap');
  assert.equal(r.call.callState, CALL_STATES.STANDBY, 'hang-up returns to Standby');
  assert.deepEqual(r.uis.filter((m) => m.kind === 'live').at(-1), { kind: 'live', state: 'closed' },
    'the last live message keeps its original closed shape');
}

// 2. A sleeping call also wakes on a voiced frame, and softSleepMs:0 disables the timer.
{
  const r = rig({ softSleepMs: 0 });
  await r.call.toggle();
  await wait(50);
  assert.equal(r.call.callState, CALL_STATES.ACTIVE, 'softSleepMs:0 never falls asleep');
  r.call.enterSoftSleep();
  r.call.pcm(Buffer.from([0xff, 0x7f]).toString('base64'));
  assert.equal(r.call.callState, CALL_STATES.ACTIVE, 'a non-silent frame wakes it');
}
{
  const src = read('../livecall.mjs');
  assert.ok(src.includes('idleTimer.unref?.()'), 'the sleep timer never keeps a process alive');
  assert.ok(src.includes('onCallState = () => {}'), 'onCallState is optional');
  // Real end-to-end Live turn -> onUserTurn -> decideRoute -> dispatchRoute -> setEffort + runGui operator + Acting + news.
  const { decideRoute, dispatchRoute } = await import('../route.mjs');
  const turns = [], effs = [], guiStarted = [], liveNotes = [];
  let eCb = null;
  const lc = createLiveCall({
    makeBrain: async (cb) => {
      eCb = cb;
      let eff = null;
      return {
        get effort() { return eff; },
        setEffort(v) { eff = v; effs.push(v); },
        start() { cb({ type: 'state', state: 'listening' }); },
        stop() {}, pushAudio() {}, pushImage() {}, quiet: () => true,
        news: (t) => liveNotes.push(t),
      };
    },
    ui() {}, send() {}, ask: async () => null, toClassic() {},
    softSleepMs: 0,
    onUserTurn: async (t) => {
      turns.push(t);
      const r = await decideRoute({
        text: t, inCall: true, hasScreen: true,
        decision: { decide: async () => ({ usedFallback: false, answers: { route: { value: 'gui_executor', confidence: 0.9 }, effort: { value: 'high', confidence: 0.9 } } }) },
      });
      await dispatchRoute({
        routeInfo: r, text: t, inCall: true, allowActions: true, supported: ['low', 'medium', 'high'],
        setEffort: (lvl) => lc.setEffort(lvl),
        setActing: (on) => lc.setActing(on),
        notifyLive: (n) => lc.news(n),
        runGui: async (g) => { guiStarted.push(g); return { type: 'operator', started: 'op9' }; },
      });
    },
  });
  await lc.toggle();
  eCb({ type: 'caption', who: 'user', text: 'working', done: false });
  assert.deepEqual(turns, []);
  eCb({ type: 'caption', who: 'user', text: 'click save in the window', done: true });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(turns, ['click save in the window']);
  assert.equal(lc.effort, 'high');
  assert.deepEqual(effs, ['high']);
  assert.equal(guiStarted[0].effort, 'high');
  assert.equal(lc.callState, CALL_STATES.ACTING);
  assert.match(liveNotes[0], /op9/);
  lc.setActing(false);
  assert.equal(lc.callState, CALL_STATES.ACTIVE);
  lc.hangUp('tap');
  // livebrain getter exposes reactive effort across createLive
  const { createLiveBrain } = await import('../livebrain.mjs');
  let brainCfg = null;
  const lb = createLiveBrain({
    emit() {}, tools: [], system: () => 'Sys', key: 'k', model: 'm',
    connect: async (p) => { brainCfg = p.config; return { sendRealtimeInput() {}, sendClientContent() {}, sendToolResponse() {}, close() {} }; },
  });
  await lb.start();
  assert.equal(lb.effort, null);
  lb.setEffort('medium');
  assert.equal(lb.effort, 'medium', 'livebrain effort getter reflects post-start setEffort');
  assert.equal(brainCfg.thinkingConfig, undefined);
  lb.stop();
}

// 3. Sidekick wiring: routing, reconnect context, window watcher, agent progress and global abort.
{
  assert.ok(side.includes('smartRouting: true') && side.includes('windowWatch: true'), 'new settings keep their defaults');
  assert.ok(side.includes("import * as routeMod from './route.mjs'"), 'route.mjs is guarded while its exports land');
  for (const name of ['decideRoute', 'classifyRoute', 'selectEffort', 'dispatchRoute']) {
    assert.ok(side.includes(`routeMod.${name}`), `${name} is wired`);
  }
  assert.ok(side.includes('onUserTurn: async (text) =>'), 'Live turns run routing & dispatch');
  assert.ok(side.includes('runGui: async ({') && side.includes("type: 'operator'"), 'gui_executor runs real operator/screen dispatch');
  assert.ok(side.includes('setEffort: (lvl) => liveCall.setEffort?.(lvl)'), 'Live turn effort is applied to liveCall');
  assert.ok(side.includes('explicitKinds.length ? explicitKinds'), 'explicit job kinds outrank smartKind');
  assert.ok(side.includes("smartKind ? ['agents', smartKind]"), 'explicit heavy.agents outranks smartKind');
  assert.ok(side.includes('liveCall.setActing?.(agents.running() > 0)'), 'background agent state drives Acting');
  assert.ok(side.includes('await preClassifyRoute(turnWords'), 'classification runs before routeForTurn');
  assert.ok(side.includes('!turnNamed') && side.includes('!/^backup/.test(slot)') && side.includes('!setting'),
    'an explicit model, effort or backup chain is never overridden');
  assert.ok(side.includes('restoreContext') && side.includes('liveState: `${lp.turn}\\n${lp.memory}`'), 'Live reconnects restore turn and memory');
  assert.ok(side.includes("await import('./windowwatch.mjs')") && side.includes('createWindowWatcher({'), 'the watcher is imported defensively');
  assert.ok(side.includes("liveCall.callState === 'active_call'") && side.includes("reason: 'window_switch'"),
    'window switches only act on an awake call');
  assert.ok(side.includes('onProgress: (ev) =>') && side.includes('liveCall.news(`Agent update'), 'agent milestones reach the panel and call');
  assert.ok(side.includes('routeMod.ROUTE_JOB_KIND?.[smartRoute.route]'), 'routeForTurn routes from smartRoute.route');
  assert.ok(side.includes('effort: autoEffort') && side.includes('smartRoute?.effort'), 'thinkingFor forwards decision-selected or overridden effort');
  assert.ok(side.includes('retryNoHandle: true') && side.includes('reconnectDelayMs:'), 'production Live brain enables silent reconnect');
  assert.ok(side.includes('startWatchFront({ getFront, onChange, shouldRun'), 'ensureWindowWatch wires startWatchFront stream');
  assert.ok(side.includes("kind === 'plan' || kind === 'ledger_finding' || ev.state === 'waiting'"), 'agent plan milestones reach liveCall.news');
  assert.ok(side.includes("agents.stopAll?.('Emergency abort')"), 'abort stops background agents');
  assert.ok(side.includes('callState: liveCall.callState') && side.includes('smartRouting: config.smartRouting !== false')
    && side.includes('windowWatch: config.windowWatch !== false') && side.includes('routing: smartRoute'), 'the panel gets all four');
  assert.ok(side.includes("id === 'smartrouting'") && side.includes("id === 'windowwatch'"), 'both toggles have actions');
  assert.ok(side.includes('stopWindowWatch();') && side.includes('ensureWindowWatch();'), 'the watcher starts and stops with the app');
  assert.ok(side.includes("m.type === 'front_changed'") && side.includes('windowWatcher?.notifyFront?.(m)'), 'shell front events feed the watcher');
  assert.ok(side.includes('onCallState: () => panel()'), 'call-state changes refresh the panel pill');
  assert.ok(side.includes("levelsOf('gemini', liveModelOf(config))"), 'Live effort levels follow the Gemini model');
  assert.ok(side.includes("else if (slot === 'highlight') areaSnap()"), 'the highlight hotkey grabs the area');
  assert.ok(side.includes("session.messages.push({ role: 'user', content: text })") && side.includes("saveSession(session); activity.asked(text)"),
    'the Classic dispatch ack is saved as a real turn');
  const agentHome = read('../../../jarvis/agent-home.js');
  assert.ok(agentHome.includes("e.type === 'progress' || e.type === 'steered'") && agentHome.includes('Updated: ${e.preview}'),
    'agent rows show milestone progress and mid-task steers');
}

// 4. Panel controls, pill and preview scenarios.
{
  assert.ok(panel.includes("toggle('Smart routing'"), 'the Model/Decision section has the routing switch');
  assert.ok(panel.includes('state.routing?.route'), 'the active route is shown when there is one');
  assert.ok(panel.includes("toggle('Active-window awareness'"), 'the Full duplex group has the window switch');
  assert.ok(panel.includes('CALL_STATE_LABEL = { standby:') && panel.includes('Soft Sleep') && panel.includes('Acting'),
    'all four call states have labels');
  assert.ok(panel.includes("'data-k': 'call-state'") && panel.includes('state-${callState}'), 'a live call-state pill is rendered');
  assert.ok(panel.includes("q.get('call')") && panel.includes("id === 'smartrouting'") && panel.includes("id === 'windowwatch'"),
    'the browser preview can show and flip every new control');
  assert.ok(css.includes('.call-state .pill.state-active_call') && css.includes('.call-state .pill.state-soft_sleep'),
    'the pill has state styling');
}
// 5. Medium #10: the words arrive before the turn ends, and a cut-in wipes stale heard text.
{
  const turns = [];
  let emit = null;
  const brain = { start() { emit({ type: 'state', state: 'listening' }); }, stop() {}, quiet: () => true,
    pushAudio() {}, pushImage() {}, news() {}, setEffort() {} };
  const call = createLiveCall({
    makeBrain: async (e) => { emit = e; return brain; },
    ui() {}, send() {}, ask: async () => null, toClassic() {}, softSleepMs: 0,
    onUserTurn: (t) => { turns.push(t); },
  });
  await call.toggle();
  // live.mjs's userTurn comes first; the raw caption fallback must not start the same turn twice.
  emit({ type: 'userTurn', text: 'click save' });
  emit({ type: 'caption', who: 'user', text: 'click save', done: false });
  emit({ type: 'caption', who: 'user', text: 'click save', done: true });
  await wait(5);
  assert.deepEqual(turns, ['click save'], 'one turn, fired before turnComplete');
  // A cut-in clears whatever was half heard, so the next turn is a fresh request.
  emit({ type: 'caption', who: 'user', text: 'half heard', done: false });
  emit({ type: 'interrupted' });
  emit({ type: 'userTurn', text: 'fresh words' });
  await wait(5);
  assert.deepEqual(turns, ['click save', 'fresh words'], 'a cut-in does not leak old words into the next turn');
  call.hangUp('tap');
}
// 6. A streaming inputTranscription is one utterance: no userTurn on its first partial chunk, only its finished
// transcript (or her first answer) hands over every word heard so far.
{
  const turns = [];
  let callbacks = null;
  const session = { sendRealtimeInput() {}, sendClientContent() {}, sendToolResponse() {}, close() {} };
  const live = createLive({
    connect: async (params) => { callbacks = params.callbacks; return session; },
    emit: (e) => { if (e.type === 'userTurn') turns.push(e.text); },
    key: 'k', model: 'm', voice: 'v', systemInstruction: '',
  });
  await live.start();
  const server = (m) => callbacks.onmessage(m);
  server({ serverContent: { inputTranscription: { text: 'Open ', finished: false } } });
  assert.deepEqual(turns, [], 'a partial transcription chunk does not dispatch one word as the turn');
  server({ serverContent: { inputTranscription: { text: 'my notes', finished: true } } });
  assert.deepEqual(turns, ['Open my notes'], 'the finished utterance delivers all of its words');
  server({ serverContent: { turnComplete: true } });
  // Her answer arrives before `finished` does: it still hands over all the words, not the first chunk.
  server({ serverContent: { inputTranscription: { text: 'Check ', finished: false } } });
  server({ serverContent: { inputTranscription: { text: 'the build', finished: false } } });
  assert.deepEqual(turns, ['Open my notes'], 'partial chunks keep waiting while the utterance continues');
  server({ serverContent: { outputTranscription: { text: 'Sure.' } } });
  assert.deepEqual(turns, ['Open my notes', 'Check the build'], 'her answer dispatches the whole utterance, never a partial chunk');
  live.stop();
}
console.log('phase3 call-state/UI tests: passed');
