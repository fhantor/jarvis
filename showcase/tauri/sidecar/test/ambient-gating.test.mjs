// Ambient gating: only words addressed to Jarvis wake a response, and idle screen frames don't burn vision tokens.
// The decision layer is mocked; the offline fallback is exercised with decision: null. Run: npm test
import assert from 'node:assert/strict';
import { createAmbientGate, shouldInspectVision, AMBIENT_QUESTIONS } from '../ambient.mjs';

let seq = 0;
const layer = (value, confidence, usedFallback = false) => {
  const calls = [];
  const l = { calls, noul: async (input, question, opts) => {
    calls.push({ input, question, opts });
    return { id: `q${++seq}`, type: 'noul', value, noul: value ? confidence : 1 - confidence, confidence,
      meta: { usedFallback, fallbackReason: usedFallback ? 'no_api_key' : null, latencyMs: 12 } };
  } };
  return l;
};

{ // A wake word (or a disabled gate) bypasses the model entirely.
  let calls = 0;
  const d = { noul: async () => { calls++; return { value: false, confidence: 0.9 }; } };
  const g = createAmbientGate({ decision: d });
  assert.deepEqual(await g.shouldRespond({ transcript: 'anything', wakeWordUsed: true }),
    { respond: true, confidence: 1, reason: 'wake_or_unfiltered', usedFallback: false });
  const off = createAmbientGate({ decision: d, enabled: false });
  assert.equal((await off.shouldRespond({ transcript: 'the TV is on' })).respond, true);
  assert.equal(calls, 0, 'no decision call on a bypass');
}
console.log('ambient bypass tests: passed');

{ // Directed speech (English, Bangla, Banglish) responds; background speech doesn't.
  for (const text of ['Jarvis, what time is it?', 'জার্ভিস, সময় কত?', 'jarvis kotha bolun', 'Hey Jarvis, open the notes']) {
    const d = layer(true, 0.92);
    const r = await createAmbientGate({ decision: d }).shouldRespond({ transcript: text, app: 'Chrome' });
    assert.equal(r.respond, true, text);
    assert.equal(r.confidence, 0.92);
    assert.equal(r.usedFallback, false);
    assert.equal(d.calls.length, 1);
    assert.match(d.calls[0].input.text, /Chrome/);
    assert.ok(d.calls[0].input.text.length <= 700, 'compact input');
    assert.equal(d.calls[0].question, AMBIENT_QUESTIONS.speech);
  }
  for (const text of ['The TV is playing a drama', 'someone in the kitchen is talking', 'আমি নিজের সাথে কথা বলছি']) {
    const r = await createAmbientGate({ decision: layer(false, 0.95) }).shouldRespond({ transcript: text });
    assert.equal(r.respond, false, text);
    assert.equal(r.reason, 'ambient');
  }
}
{
  // Threshold boundaries are inclusive: 0.65 passes at the default 0.65, 0.64 does not.
  assert.equal((await createAmbientGate({ decision: layer(true, 0.65) }).shouldRespond({ transcript: 'Jarvis?' })).respond, true);
  assert.equal((await createAmbientGate({ decision: layer(true, 0.64) }).shouldRespond({ transcript: 'Jarvis?' })).respond, false);
  assert.equal((await createAmbientGate({ decision: layer(true, 0.7), speechThreshold: 0.8 }).shouldRespond({ transcript: 'Jarvis?' })).respond, false);
  assert.equal((await createAmbientGate({ decision: layer(true, 0.85), speechThreshold: 0.8 }).shouldRespond({ transcript: 'Jarvis?' })).respond, true);
  assert.equal((await createAmbientGate().shouldRespond({ transcript: '' })).respond, false, 'empty transcript is not a request');
}
console.log('ambient speech gating tests: passed');

{ // Offline fallback: keep clear direct commands, drop obvious background chatter, stay conservative when unsure.
  const g = createAmbientGate();
  for (const text of ['Jarvis, what time is it?', 'জার্ভিস, বলুন সময় কত', 'jarvis, please open the notes', 'Can you remind me at 5?', 'Hey Jarvis, stop']) {
    const r = await g.shouldRespond({ transcript: text });
    assert.equal(r.respond, true, `direct: ${text}`);
    assert.equal(r.usedFallback, true);
    assert.equal(r.reason, 'fallback_direct');
  }
  for (const text of ['The TV is playing the news', 'another person is talking in the background', 'radio music is on', 'hmm, I wonder about that']) {
    const r = await g.shouldRespond({ transcript: text });
    assert.equal(r.respond, false, `ambient: ${text}`);
    assert.equal(r.reason, 'fallback_ambient');
  }
  // A timed-out/offline model answer with a directly addressed line is still worth hearing.
  const g2 = createAmbientGate({ decision: layer(true, 0.55, true) });
  assert.equal((await g2.shouldRespond({ transcript: 'Jarvis, what is on my list?' })).respond, true, 'fallback direct line kept');
  const g3 = createAmbientGate({ decision: layer(false, 0.9, true) });
  assert.equal((await g3.shouldRespond({ transcript: 'the TV says the election results are in' })).respond, false);
}
console.log('ambient offline fallback tests: passed');

{ // Vision: only explicit captures and active tasks bypass; ambient frames are decided and throttled.
  const d = layer(false, 0.9);
  const g = createAmbientGate({ decision: d, cooldownMs: 10_000 });
  const t = 1000;
  assert.deepEqual(await g.shouldInspectVision({ reason: 'idle_frame', hasActiveTask: true, now: t }),
    { inspect: true, respond: true, confidence: 1, reason: 'active_task', usedFallback: false });
  assert.equal((await g.shouldInspectVision({ reason: 'idle_frame', userInitiated: true, now: t })).reason, 'user_initiated',
    'a user-circled area bypasses the ambient gate');
  assert.equal(d.calls.length, 0, 'neither bypass asks the model');
  const changed = await g.shouldInspectVision({ reason: 'idle_frame', changed: true, app: 'Chrome', now: t });
  assert.equal(changed.inspect, false, 'a changed frame still consults the model');
  assert.equal(d.calls.length, 1, 'changed frames are decided, not blindly captured');
  assert.match(d.calls[0].input.text, /idle_frame in Chrome; screen changed since the last look/);
  assert.equal(d.calls[0].question, AMBIENT_QUESTIONS.vision);
  assert.deepEqual(await g.shouldInspectVision({ reason: 'periodic', now: t + 1000 }),
    { inspect: false, respond: false, confidence: 1, reason: 'unchanged_idle', usedFallback: true });
  assert.equal(d.calls.length, 1, 'within cooldown: no second model call');
  await g.shouldInspectVision({ reason: 'periodic', now: t + 11_000 });
  assert.equal(d.calls.length, 2, 'due after the cooldown: asked again');
  assert.equal((await g.pollVision({ changed: false, now: t + 12_000 })).reason, 'unchanged_idle', 'pollVision shares the gate state');
}
{
  const yes = layer(true, 0.9);
  const g = createAmbientGate({ decision: yes });
  assert.equal((await g.shouldInspectVision({ reason: 'user_request', now: 1 })).inspect, true);
  assert.equal((await g.shouldInspectVision({ reason: 'user_request', now: 2 })).inspect, true, 'explicit reasons are not throttled');
  assert.equal((await createAmbientGate({ decision: layer(true, 0.64) }).shouldInspectVision()).inspect, false, 'threshold boundary');
  assert.equal((await createAmbientGate({ decision: layer(true, 0.65) }).shouldInspectVision()).inspect, true);
  const offline = createAmbientGate({ cooldownMs: 0 });
  assert.equal((await offline.shouldInspectVision()).inspect, false, 'idle offline frame is skipped');
  assert.equal((await offline.shouldInspectVision({ reason: 'explicit look' })).inspect, true, 'an explicit request is kept offline');
  assert.equal((await offline.shouldInspectVision({ changed: true })).inspect, true, 'a changed offline frame is kept');
  assert.equal((await createAmbientGate({ enabled: false }).shouldInspectVision()).inspect, true, 'unfiltered when off');
  assert.equal((await shouldInspectVision({ reason: 'user_request' }, { decision: yes })).inspect, true, 'standalone export');
}
console.log('ambient vision gating tests: passed');
