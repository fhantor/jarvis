// Full-duplex Live calls: a dynamic echoGate, real mic PCM while AEC is active, smooth fade-out barge-in,
// Quick Mute and optional VAD metadata. All mocked — no browser, no network, no mic. Run: npm test
import assert from 'node:assert/strict';
import { createLiveCall } from '../livecall.mjs';

const until = async (fn, ms = 1000) => {
  const t0 = Date.now();
  while (!fn()) { if (Date.now() - t0 > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 5)); }
};
/** s16le mono 16 kHz frame; amp 0 gives silence, amp 0.5 gives loud speech (rms 0.5). */
const frame = (amp = 0, samples = 256) => {
  const b = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) b.writeInt16LE(Math.round(amp * 32767), i * 2);
  return b.toString('base64');
};
const silent = (bytes = 512) => Buffer.alloc(bytes).toString('base64');

function setup({ echoGate = false, cutIn, vad = null } = {}) {
  const pushed = [], uis = [], sends = [];
  let emit = null;
  const brain = { start() { queueMicrotask(() => emit?.({ type: 'state', state: 'listening' })); }, stop() {},
    pushAudio: (d) => pushed.push(d), pushImage() {}, quiet: () => true, news() {} };
  const call = createLiveCall({
    makeBrain: async (e) => { emit = e; return brain; },
    ui: (m) => uis.push(m), send: (m) => sends.push(m),
    ask: async () => null, toClassic() {}, echoGate, cutIn, vad,
  });
  return { call, pushed, uis, sends, emit: (e) => emit?.(e), open: async () => { await call.toggle(); await until(() => !!emit && sends.some((m) => m.type === 'live_capture' && m.on)); }, speech: () => emit({ type: 'audio', id: 's1', pcm: frame(0, 1200), rate: 24000 }) };
}

{ // echoGate as a boolean still zero-fills while she speaks (100% backwards compatible).
  const { call, pushed, open, speech } = setup({ echoGate: true });
  await open(); speech();
  call.pcm(frame(0.5));
  assert.equal(pushed.at(-1), silent(), 'the old gate cancels her echo with silence');
  call.hangUp('tap');
}
{ // A function is evaluated per frame: flipping AEC state mid-call flips the gate without reopening the call.
  let aecActive = false;
  const { call, pushed, open, speech } = setup({ echoGate: () => !aecActive });
  await open(); speech();
  call.pcm(frame(0.5));
  assert.equal(pushed.at(-1), silent(), 'no AEC yet: echo-gated');
  aecActive = true;
  call.pcm(frame(0.5));
  assert.equal(pushed.at(-1), frame(0.5), 'AEC on: raw mic frames go through (full duplex)');
  aecActive = false;
  call.pcm(frame(0.4));
  assert.equal(pushed.at(-1), silent(), 'AEC off again: gated once more');
  call.hangUp('tap');
}
{ // Full duplex: with AEC active, a loud user frame reaches Gemini and a barge-in fades her out smoothly.
  const { call, pushed, uis, open, speech } = setup({ echoGate: () => false });
  await open(); speech();
  for (let i = 0; i < 10; i++) call.pcm(frame(0.5)); // 10 × 16 ms = 160 ms > 150 ms hold
  assert.equal(pushed.at(-1), frame(0.5), 'every frame was streamed raw');
  assert.ok(uis.some((m) => m.kind === 'speech' && m.stop === true && m.fadeMs === 45), 'barge-in fades over 45 ms');
  assert.equal(call.open, true, 'barge-in does not hang up');
  call.hangUp('tap');
}
{ // A local `interrupted` from Gemini keeps its old exact shape: no fade key added to that event.
  const { call, uis, open, emit } = setup();
  await open();
  const before = uis.length;
  emit({ type: 'interrupted' });
  assert.deepEqual(uis.slice(before).find((m) => m.kind === 'speech' && m.stop), { kind: 'speech', stop: true });
  call.hangUp('tap');
}
{ // Quick Mute: no mic frames go out, isMuted reflects it, and unmuting resumes; a new call starts unmuted.
  const { call, pushed, open, speech } = setup({ echoGate: false });
  await open(); speech();
  const n = pushed.length;
  assert.equal(call.setMuted(true), true);
  assert.equal(call.isMuted(), true);
  call.pcm(frame(0.5));
  assert.equal(pushed.length, n, 'muted frames are dropped');
  call.setMuted(false);
  assert.equal(call.isMuted(), false);
  call.pcm(frame(0.5));
  assert.equal(pushed.length, n + 1, 'unmuted frames resume');
  call.setMuted(true);
  call.hangUp('tap');
  await call.toggle();
  assert.equal(call.isMuted(), false, 'a new call is not muted');
  call.hangUp('tap');
}
{ // Optional VAD metadata: recorded and usable as a gate, with pcm(data) still working unchanged.
  const { call, pushed, open, speech } = setup({ echoGate: false, vad: (m) => m.speech });
  await open(); speech();
  assert.deepEqual(call.vadEvent(true, 0.82), { speech: true, prob: 0.82 });
  assert.deepEqual(call.vadState(), { speech: true, prob: 0.82 });
  call.pcm(frame(0.5));
  assert.equal(pushed.at(-1), frame(0.5), 'VAD on: frames pass');
  call.vadEvent(false, 0.1);
  call.pcm(frame(0.5));
  assert.equal(pushed.at(-1), frame(0.5), 'VAD metadata never blocks audio passthrough');
  call.hangUp('tap');
}
{ // pushImage queues while connecting, flushes once listening, and never opens a closed call.
  const images = [];
  let releaseBrain, emit = null;
  const gate = new Promise((r) => { releaseBrain = r; });
  const brain = { start() { queueMicrotask(() => emit?.({ type: 'state', state: 'listening' })); }, stop() {},
    pushAudio() {}, pushImage: (d, m) => images.push({ d, m }), quiet: () => true, news() {} };
  const call = createLiveCall({
    makeBrain: async (e) => { emit = e; await gate; return brain; },
    ui() {}, send() {}, ask: async () => null, toClassic() {},
  });
  call.pushImage(Buffer.from('closed'), 'image/png');
  assert.equal(call.open, false, 'pushImage never opens a closed call');
  const toggling = call.toggle();
  assert.equal(call.open, true, 'call is now connecting');
  call.pushImage(Buffer.from('while-connecting'), 'image/png');
  assert.equal(images.length, 0, 'queued until listening');
  releaseBrain();
  await toggling;
  await until(() => images.length === 1);
  assert.equal(images[0].d.toString(), 'while-connecting');
  call.hangUp('tap');
}
{ // Source contract checked alongside the behavior above.
  const src = (await import('node:fs')).readFileSync(new URL('../livecall.mjs', import.meta.url), 'utf8');
  assert.match(src, /typeof echoGate === 'function' \? !!echoGate\(\) : !!echoGate/);
  assert.match(src, /kind: 'speech', stop: true, fadeMs: 45/);
  assert.match(src, /setMuted\(on\)/);
}
{ // Dynamic cutIn function toggles barge-in cleanly; wakeCall() keeps state standby if toggle() fails to open brain.
  let allowCut = false;
  const { call, uis, open, speech } = setup({ echoGate: () => false, cutIn: () => (allowCut ? { rms: 0.04, holdMs: 150 } : null) });
  await open(); speech();
  for (let i = 0; i < 10; i++) call.pcm(frame(0.5));
  assert.equal(uis.some((m) => m.kind === 'speech' && m.stop), false, 'dynamic cutIn returning null disables barge-in');
  allowCut = true;
  speech();
  for (let i = 0; i < 10; i++) call.pcm(frame(0.5));
  assert.ok(uis.some((m) => m.kind === 'speech' && m.stop && m.fadeMs === 45), 'dynamic cutIn returning CUT_IN enables barge-in');
  call.hangUp('tap');

  const failingCall = createLiveCall({
    makeBrain: async () => { throw new Error('network down'); },
    ui: () => {}, send: () => {}, ask: async () => null, toClassic: () => {},
  });
  const ok = await failingCall.wakeCall();
  assert.equal(ok, false);
  assert.equal(failingCall.callState, 'standby', 'failed open in wakeCall keeps callState at standby');
}
console.log('duplex barge-in tests: passed');
