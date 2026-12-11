import assert from 'node:assert/strict';
import { MINIMAL_VAD_CONFIG, createLive } from '../live.mjs';

// A fake Gemini Live transport: connect() records what it was asked for and hands back a session the test drives.
// Its shape is the SDK's: connect({model, config, callbacks}) → {sendRealtimeInput, sendClientContent, sendToolResponse, close}.
const fakeTransport = ({ fail = null } = {}) => {
  const calls = [];
  const connect = async (params) => {
    if (fail) throw fail;
    const sent = [];
    const s = {
      params, sent, closed: false,
      sendRealtimeInput: (m) => sent.push({ realtime: m }),
      sendClientContent: (m) => sent.push({ content: m }),
      sendToolResponse: (m) => sent.push({ tool: m }),
      close: () => { s.closed = true; },
      // The server's side, for the test.
      server: (msg) => params.callbacks.onmessage(msg),
      drop: (code = 1011, reason = '') => params.callbacks.onclose?.({ code, reason }),
    };
    calls.push(s);
    return s;
  };
  return { connect, calls };
};
const setup = (opts = {}) => {
  const t = fakeTransport(opts);
  const out = [];
  const live = createLive({ connect: t.connect, emit: (e) => out.push(e), key: 'k', model: 'gemini-3.8-live', voice: 'Charon', systemInstruction: 'You are Jarvis.', ...opts.live });
  return { t, out, live };
};
const tick = () => new Promise((r) => setTimeout(r, 0));
const audio = (data) => ({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data } }] } } });

{ // Start opens one call with audio replies, both transcriptions, compression, resumption and automatic VAD.
  const { t, out, live } = setup();
  await live.start();
  assert.equal(t.calls.length, 1);
  const { model, config } = t.calls[0].params;
  assert.equal(model, 'gemini-3.8-live');
  assert.deepEqual(config.responseModalities, ['AUDIO']);
  assert.equal(config.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, 'Charon');
  assert.equal(config.systemInstruction, 'You are Jarvis.');
  assert.deepEqual(config.inputAudioTranscription, {});
  assert.deepEqual(config.outputAudioTranscription, {});
  assert.ok(config.contextWindowCompression.slidingWindow);
  assert.deepEqual(config.sessionResumption, {}, 'a new call has no handle yet');
  assert.notEqual(config.realtimeInputConfig?.automaticActivityDetection?.disabled, true);
  assert.deepEqual(out.map((e) => e.state).filter(Boolean), ['connecting', 'listening']);
  assert.equal(live.state, 'listening');
}

{ // Thinking settings follow the model family: Gemini 3+/4 Live takes a level (the budget is rejected with 1007).
  for (const [model, level, want] of [
    ['gemini-4-live', 'low', { thinkingLevel: 'LOW' }],
    ['gemini-4-live', 'medium', { thinkingLevel: 'MEDIUM' }],
    ['gemini-4-live', 'high', { thinkingLevel: 'HIGH' }],
    ['gemini-4-live', 'max', { thinkingLevel: 'HIGH' }],
    ['gemini-3.8-live', 'low', { thinkingLevel: 'LOW' }],
    ['gemini-3.8-live', 'medium', { thinkingLevel: 'MEDIUM' }],
    ['gemini-3.8-live', 'high', { thinkingLevel: 'HIGH' }],
    ['gemini-3.8-live', 'max', { thinkingLevel: 'HIGH' }],
  ]) {
    const { t, live } = setup({ live: { model, effort: level } });
    await live.start();
    const thinking = t.calls[0].params.config.thinkingConfig;
    assert.deepEqual(thinking, want, `${model} ${level}`);
    assert.equal('thinkingBudget' in thinking, false, `${model} ${level}: never the rejected budget`);
    assert.equal('includeThoughts' in thinking, false, `${model} ${level}: never includeThoughts`);
    live.stop();
  }
  { // A legacy Live model still takes the old budget.
    const { t, live } = setup({ live: { model: 'gemini-2.5-flash-native-audio-preview', effort: 'high' } });
    await live.start();
    assert.deepEqual(t.calls[0].params.config.thinkingConfig, { thinkingBudget: 8192 });
    live.stop();
  }
  // No effort (or off) sends no thinkingConfig at all.
  for (const effort of [null, 'off']) {
    const { t, live } = setup({ live: { model: 'gemini-4-live', effort } });
    await live.start();
    assert.equal(t.calls[0].params.config.thinkingConfig, undefined, `effort ${effort}`);
    live.stop();
  }
}

{ // Her audio goes out as 24 kHz chunks under one id per turn; the turn's end ends it, and the next turn gets a new id.
  const { t, out, live } = setup();
  await live.start();
  const s = t.calls[0];
  s.server(audio('AQID'));
  s.server(audio('BAUG'));
  const chunks = out.filter((e) => e.type === 'audio');
  assert.equal(chunks.length, 2);
  assert.deepEqual(chunks[0], { type: 'audio', id: chunks[0].id, rate: 24000, pcm: 'AQID' });
  assert.equal(chunks[1].id, chunks[0].id);
  assert.equal(live.state, 'speaking');
  s.server({ serverContent: { turnComplete: true } });
  assert.deepEqual(out.at(-2), { type: 'audioEnd', id: chunks[0].id });
  assert.equal(live.state, 'listening');
  s.server(audio('BwgJ'));
  assert.notEqual(out.at(-1).id, chunks[0].id);
}

{ // Mic audio goes in as 16 kHz PCM (bytes or base64); an image goes in as a frame; a note goes in as text.
  const { t, live } = setup();
  await live.start();
  const s = t.calls[0];
  live.pushAudio(Buffer.from([1, 2, 3]));
  live.pushAudio('BAUG');
  live.pushImage(Buffer.from([9]), 'image/png');
  live.pushNote('Agent "docs" finished: 3 files updated.');
  assert.deepEqual(s.sent, [
    { realtime: { audio: { data: 'AQID', mimeType: 'audio/pcm;rate=16000' } } },
    { realtime: { audio: { data: 'BAUG', mimeType: 'audio/pcm;rate=16000' } } },
    { realtime: { video: { data: 'CQ==', mimeType: 'image/png' } } },
    { realtime: { text: 'Agent "docs" finished: 3 files updated.' } },
  ]);
}

{ // Silent context goes out with sendClientContent(turnComplete:false); a note still starts a spoken turn.
  const { t, out, live } = setup();
  await live.start();
  const s = t.calls[0];
  live.pushContext('Memory: likes tea.');
  live.pushNote('Agent "docs" finished.');
  assert.deepEqual(s.sent, [
    { content: { turns: [{ role: 'user', parts: [{ text: 'Memory: likes tea.' }] }], turnComplete: false } },
    { realtime: { text: 'Agent "docs" finished.' } },
  ]);
  assert.ok(!out.some((e) => e.type === 'turn'), 'silent context starts no model turn');
  live.stop();
}

{ // Context pushed during a reconnect gap waits and goes out silently on the new session; notes stay spoken.
  const { t, live } = setup({ live: { reconnectDelayMs: 0, retryNoHandle: true } });
  await live.start();
  t.calls[0].drop(1006, '');
  live.pushContext('context during the gap');
  live.pushNote('news during the gap');
  assert.deepEqual(t.calls[0].sent, [], 'nothing goes into the dead socket');
  await tick(); await tick();
  assert.equal(t.calls.length, 2);
  assert.deepEqual(t.calls[1].sent, [
    { content: { turns: [{ role: 'user', parts: [{ text: 'context during the gap' }] }], turnComplete: false } },
    { realtime: { text: 'news during the gap' } },
  ]);
  live.stop();
}

{ // Nothing is sent before start or after stop; stop hangs up and says so.
  const { t, out, live } = setup();
  live.pushAudio('AQID');
  await live.start();
  live.stop();
  assert.ok(t.calls[0].closed);
  live.pushAudio('AQID');
  assert.deepEqual(t.calls[0].sent, []);
  assert.equal(live.state, 'closed');
  assert.equal(out.at(-1).state, 'closed');
  t.calls[0].drop(1000, '');
  await tick();
  assert.equal(t.calls.length, 1, 'a hang-up is not a drop: no reconnect');
  assert.ok(!out.some((e) => e.type === 'error'));
}

{ // Transcriptions become captions: each side's text so far, then done at the end of the turn.
  const { t, out, live } = setup();
  await live.start();
  const s = t.calls[0];
  s.server({ serverContent: { inputTranscription: { text: 'Open the ' } } });
  s.server({ serverContent: { inputTranscription: { text: 'repo.' } } });
  assert.equal(live.state, 'listening', 'still listening while you talk: your words are not her answer');
  s.server({ serverContent: { outputTranscription: { text: 'On it.' } } });
  assert.equal(live.state, 'thinking', 'her first output (before any audio) is when she is thinking');
  s.server({ serverContent: { turnComplete: true } });
  const caps = out.filter((e) => e.type === 'caption');
  assert.deepEqual(caps, [
    { type: 'caption', who: 'user', text: 'Open the ', done: false },
    { type: 'caption', who: 'user', text: 'Open the repo.', done: false },
    { type: 'caption', who: 'jarvis', text: 'On it.', done: false },
    { type: 'caption', who: 'user', text: 'Open the repo.', done: true },
    { type: 'caption', who: 'jarvis', text: 'On it.', done: true },
  ]);
}

{ // Each user turn starts once, at the first words heard after her last turn ended; her reply never starts one.
  const { t, out, live } = setup();
  await live.start();
  const s = t.calls[0];
  const turns = () => out.filter((e) => e.type === 'turn').length;
  s.server({ serverContent: { inputTranscription: { text: 'Send an ' } } });
  s.server({ serverContent: { inputTranscription: { text: 'agent.' } } });
  assert.equal(turns(), 1);
  assert.ok(out.findIndex((e) => e.type === 'turn') < out.findIndex((e) => e.type === 'caption'), 'the turn starts before its words are passed on');
  s.server({ toolCall: { functionCalls: [{ id: 'c1', name: 'send_agent', args: {} }] } });
  s.server({ serverContent: { outputTranscription: { text: 'Sent.' } } });
  assert.equal(turns(), 1);
  s.server({ serverContent: { turnComplete: true } });
  s.server({ serverContent: { inputTranscription: { text: 'Now open it.' } } });
  s.server({ serverContent: { inputTranscription: { text: ' Please.' } } });
  assert.equal(turns(), 2);
}

{ // Cutting in: interrupted is passed on at once, her audio for that turn ends, and the next reply is a new id.
  const { t, out, live } = setup();
  await live.start();
  const s = t.calls[0];
  s.server(audio('AQID'));
  const first = out.at(-1).id;
  assert.deepEqual(out.map((e) => e.state).filter(Boolean), ['connecting', 'listening', 'speaking'], 'her voice first: straight to speaking');
  s.server({ serverContent: { interrupted: true } });
  assert.ok(out.some((e) => e.type === 'interrupted'));
  assert.equal(live.state, 'listening');
  s.server(audio('BAUG'));
  assert.notEqual(out.at(-1).id, first);
}

{ // Tool calls and cancellations are passed on; responses go back on the open session.
  const { t, out, live } = setup();
  await live.start();
  const s = t.calls[0];
  s.server({ toolCall: { functionCalls: [{ id: 'c1', name: 'open', args: { target: 'repo' } }] } });
  assert.deepEqual(out.at(-1), { type: 'toolCall', calls: [{ id: 'c1', name: 'open', args: { target: 'repo' } }] });
  assert.equal(live.state, 'thinking');
  s.server({ toolCallCancellation: { ids: ['c1'] } });
  assert.deepEqual(out.at(-1), { type: 'toolCancel', ids: ['c1'] });
  live.respond([{ id: 'c1', name: 'open', response: { output: 'opened' } }]);
  assert.deepEqual(s.sent.at(-1), { tool: { functionResponses: [{ id: 'c1', name: 'open', response: { output: 'opened' } }] } });
}

{ // No key: an error with reason "key" and no call is opened.
  const { t, out, live } = setup({ live: { key: '' } });
  await live.start();
  assert.equal(t.calls.length, 0);
  assert.equal(out.find((e) => e.type === 'error')?.reason, 'key');
  assert.equal(live.state, 'closed');
}

{ // A bad key: Google closes the socket saying so. Reason "key", and no retry.
  const { t, out, live } = setup();
  await live.start();
  t.calls[0].drop(1007, 'API key not valid. Please pass a valid API key.');
  await tick();
  assert.equal(t.calls.length, 1);
  const err = out.find((e) => e.type === 'error');
  assert.equal(err.reason, 'key');
  assert.match(err.message, /API key not valid/);
  assert.equal(live.state, 'closed');
}

{ // Quota used up: reason "quota", no retry.
  const { t, out, live } = setup();
  await live.start();
  t.calls[0].drop(1011, 'You exceeded your current quota, please check your plan and billing details.');
  await tick();
  assert.equal(t.calls.length, 1);
  assert.equal(out.find((e) => e.type === 'error').reason, 'quota');
}

{ // A model/session setting rejected at connect (1007, thinking budget): reason "config", not "network".
  const { out, live } = setup({ fail: new Error('Live connection closed before setup completed (code 1007): Thinking budget is not supported for this model. Use thinking level instead.') });
  await live.start();
  const err = out.find((e) => e.type === 'error');
  assert.equal(err.reason, 'config');
  assert.match(err.message, /1007/);
  assert.equal(live.state, 'closed');
}

{ // A 1007 config close gets exactly one minimal-VAD fallback instead of an endless reconnect.
  const { t, out, live } = setup({ live: { retryNoHandle: true } });
  await live.start();
  t.calls[0].drop(1007, 'Invalid argument');
  await tick();
  assert.equal(t.calls.length, 2, 'the extended VAD config is retried once');
  assert.deepEqual(t.calls[1].params.config.realtimeInputConfig, MINIMAL_VAD_CONFIG);
  assert.equal(out.some((e) => e.type === 'vadFallback'), true);
  assert.equal(live.state, 'listening');
}

{ // Can't connect at all (no network): reason "network".
  const { out, live } = setup({ fail: new Error('getaddrinfo ENOTFOUND generativelanguage.googleapis.com') });
  await live.start();
  const err = out.find((e) => e.type === 'error');
  assert.equal(err.reason, 'network');
  assert.match(err.message, /ENOTFOUND/);
  assert.equal(live.state, 'closed');
}

{ // A drop with no resumption handle yet can't be resumed: reason "dropped".
  const { t, out, live } = setup();
  await live.start();
  t.calls[0].drop(1011, 'Internal error');
  await tick();
  assert.equal(t.calls.length, 1);
  assert.equal(out.find((e) => e.type === 'error').reason, 'dropped');
  assert.equal(live.state, 'closed');
}

{ // Session limit: a drop after a resumable handle reconnects with that handle, and the call carries on.
  const { t, out, live } = setup();
  await live.start();
  t.calls[0].server({ sessionResumptionUpdate: { newHandle: 'h1', resumable: true } });
  t.calls[0].server({ sessionResumptionUpdate: { newHandle: '', resumable: false } }); // mid-turn: keep the last good one
  t.calls[0].drop(1000, '');
  await tick();
  assert.equal(t.calls.length, 2);
  assert.deepEqual(t.calls[1].params.config.sessionResumption, { handle: 'h1' });
  assert.ok(!out.some((e) => e.type === 'error'));
  assert.equal(live.state, 'listening');
  live.pushAudio('AQID');
  assert.equal(t.calls[1].sent.length, 1, 'audio goes to the new connection');
}

{ // goAway: reconnect ahead of the cut-off with the handle, hang up the old line, and ignore anything it still says.
  const { t, out, live } = setup();
  await live.start();
  const old = t.calls[0];
  old.server({ sessionResumptionUpdate: { newHandle: 'h2', resumable: true } });
  old.server({ goAway: { timeLeft: '10s' } });
  await tick();
  assert.equal(t.calls.length, 2);
  assert.deepEqual(t.calls[1].params.config.sessionResumption, { handle: 'h2' });
  assert.ok(old.closed);
  const before = out.length;
  old.drop(1000, '');
  old.server(audio('AQID'));
  await tick();
  assert.equal(out.length, before, 'the old line is ignored');
  assert.equal(t.calls.length, 2);
}

{ // A reconnect that fails gives up with an error instead of looping.
  const t = fakeTransport();
  let n = 0;
  const out = [];
  const connect = async (p) => { if (n++ > 0) throw new Error('socket hang up'); return t.connect(p); };
  const live = createLive({ connect, emit: (e) => out.push(e), key: 'k', model: 'm', voice: 'v', systemInstruction: '' });
  await live.start();
  t.calls[0].server({ sessionResumptionUpdate: { newHandle: 'h', resumable: true } });
  t.calls[0].drop(1011, '');
  await tick(); await tick();
  assert.equal(out.find((e) => e.type === 'error').reason, 'network');
  assert.equal(live.state, 'closed');
}

{ // The SDK closes the socket and then throws when the handshake fails: one error, with the SDK's message.
  const out = [];
  const connect = async (p) => {
    p.callbacks.onerror?.({ message: 'Unexpected server response: 403' });
    p.callbacks.onclose?.({ code: 1006, reason: '' });
    throw new Error('Live connection failed before setup completed: Unexpected server response: 403');
  };
  const live = createLive({ connect, emit: (e) => out.push(e), key: 'k', model: 'm', voice: 'v', systemInstruction: '' });
  await live.start();
  const errs = out.filter((e) => e.type === 'error');
  assert.equal(errs.length, 1);
  assert.equal(errs[0].reason, 'key');
  assert.match(errs[0].message, /403/);
}

// Session resumption handles and goAway are reported; goAway reconnects ahead of the cut-off with the latest handle.
{
  const handles = [], goAways = [];
  const { t, live } = setup({ live: { onSessionHandle: (h) => handles.push(h), onGoAway: (info) => goAways.push(info) } });
  await live.start();
  t.calls[0].server({ sessionResumptionUpdate: { resumable: true, newHandle: 'h_123' } });
  assert.deepEqual(handles, ['h_123'], 'onSessionHandle gets the new resume handle');
  t.calls[0].server({ goAway: { timeLeft: '10s' } });
  await tick();
  assert.deepEqual(goAways, [{ timeLeft: '10s', resumeHandle: 'h_123' }], 'onGoAway reports the time left and handle');
  assert.equal(t.calls.length, 2);
  assert.deepEqual(t.calls[1].params.config.sessionResumption, { handle: 'h_123' });
  live.stop();
}

// interactionStatus IN_PROGRESS defers a turnComplete; a later IDLE finishes the turn exactly once.
{
  const { t, out, live } = setup();
  await live.start();
  const s = t.calls[0];
  s.server(audio('AQID'));
  assert.equal(live.state, 'speaking');
  s.server({ serverContent: { interactionStatus: 'IN_PROGRESS', turnComplete: true } });
  assert.ok(out.some((e) => e.type === 'interactionStatus' && e.status === 'IN_PROGRESS'), 'the status is emitted');
  assert.equal(live.state, 'speaking', 'a turnComplete while IN_PROGRESS does not end the turn');
  assert.ok(!out.some((e) => e.type === 'audioEnd'), 'no premature turn end');
  assert.ok(!out.some((e) => e.type === 'caption' && e.done), 'no premature done captions');
  s.server({ serverContent: { outputTranscription: { text: 'Still thinking.' } } });
  assert.equal(live.state, 'speaking', 'her text does not end a deferred turn either');
  s.server({ serverContent: { interactionStatus: 'IDLE', turnComplete: true } });
  assert.ok(out.some((e) => e.type === 'audioEnd'), 'IDLE completes the deferred turn');
  assert.ok(out.some((e) => e.type === 'caption' && e.who === 'jarvis' && e.done), 'the done caption arrives with the deferred end');
  assert.equal(live.state, 'listening');
  live.stop();
}
{
  // An IDLE status without turnComplete also closes a deferred turn (the server may split the frames).
  const { t, out, live } = setup();
  await live.start();
  t.calls[0].server(audio('AQID'));
  t.calls[0].server({ serverContent: { interactionStatus: 'IN_PROGRESS', turnComplete: true } });
  assert.ok(!out.some((e) => e.type === 'audioEnd'));
  t.calls[0].server({ serverContent: { interactionStatus: 'IDLE' } });
  assert.ok(out.some((e) => e.type === 'audioEnd'), 'IDLE alone ends the deferred turn');
  assert.equal(live.state, 'listening');
  live.stop();
}

// After two resumptions a third drop falls back to ONE fresh session; another drop then gives up instead of looping.
{
  const { t, out, live } = setup();
  await live.start();
  t.calls[0].server({ sessionResumptionUpdate: { newHandle: 'h1', resumable: true } });
  t.calls[0].drop(1011, '');
  await tick();
  assert.equal(t.calls.length, 2);
  t.calls[1].server({ sessionResumptionUpdate: { newHandle: 'h2', resumable: true } });
  t.calls[1].drop(1011, '');
  await tick();
  assert.equal(t.calls.length, 3);
  t.calls[2].server({ sessionResumptionUpdate: { newHandle: 'h3', resumable: true } });
  t.calls[2].drop(1011, '');
  await tick(); await tick();
  assert.equal(t.calls.length, 4, 'the third drop uses one fresh session');
  assert.deepEqual(t.calls[3].params.config.sessionResumption, {}, 'the fresh session starts without a handle');
  assert.ok(out.some((e) => e.type === 'reconnected' && e.fresh), 'the fallback is a silent fresh reconnect');
  t.calls[3].drop(1011, '');
  await tick(); await tick();
  assert.equal(t.calls.length, 4, 'after the fresh fallback it gives up instead of looping');
  assert.equal(out.find((e) => e.type === 'error')?.reason, 'dropped');
  assert.equal(live.state, 'closed');
}

// A fresh fallback that cannot connect fails with the existing honest dropped reason.
{
  const t = fakeTransport();
  let n = 0;
  const out = [];
  const connect = async (p) => {
    n += 1;
    if (n === 4) throw new Error('socket hang up'); // the fresh fallback attempt fails
    return t.connect(p);
  };
  const live = createLive({ connect, emit: (e) => out.push(e), key: 'k', model: 'm', voice: 'v', systemInstruction: '' });
  await live.start();
  t.calls[0].server({ sessionResumptionUpdate: { newHandle: 'h1', resumable: true } });
  t.calls[0].drop(1011, '');
  await tick();
  t.calls[1].server({ sessionResumptionUpdate: { newHandle: 'h2', resumable: true } });
  t.calls[1].drop(1011, '');
  await tick();
  t.calls[2].server({ sessionResumptionUpdate: { newHandle: 'h3', resumable: true } });
  t.calls[2].drop(1011, '');
  await tick(); await tick();
  assert.equal(t.calls.length, 3, 'the failed fresh attempt never produced a session');
  assert.equal(out.find((e) => e.type === 'error')?.reason, 'dropped');
  assert.equal(live.state, 'closed');
}

console.log('live ok');
