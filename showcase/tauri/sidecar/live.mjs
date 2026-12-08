// One Gemini Live call (speech to speech over one open socket, with the user's own AI Studio key). Mic audio goes in
// as 16 kHz PCM, her voice comes back as 24 kHz PCM, and Gemini's own voice activity detection decides when you've
// stopped and when you cut in. Calls outlive Google's session limit: the server hands out resumption handles, and a
// goAway or a drop reconnects with the last good one. The socket is injected (connect has the SDK's shape,
// ai.live.connect), so tests drive a fake one. Everything Jarvis-specific (prompt, tools, playback, the panel) stays
// with the caller; this only reports what happened through emit():
//   {type:'state', state}          connecting | listening | thinking | speaking | closed
//   {type:'turn'}                  their new turn: the first words heard after her last turn ended (before its caption)
//   {type:'audio', id, rate, pcm}  a chunk of her voice (base64 PCM16 mono); one id per reply
//   {type:'audioEnd', id}          that reply's audio is all here
//   {type:'caption', who, text, done}  who: user | jarvis; text is the whole turn so far; done at the turn's end
//   {type:'interrupted'}           you cut in: stop playback now
//   {type:'toolCall', calls}       [{id, name, args}]; answer with respond()
//   {type:'toolCancel', ids}       Gemini dropped those calls (you cut in): abort them
//   {type:'error', reason, message}  reason: key | quota | network | dropped; the call is over
import { DEFAULT_LIVE_MODEL } from './voicemode.mjs';

export const LIVE_IN_RATE = 16000;
export const LIVE_OUT_RATE = 24000;
const RETRIES = 3; // reconnects in a row with nothing heard back before giving up

// The real socket, loaded only when a call is made.
export const geminiConnect = (key, load = () => import('@google/genai')) => async (params) => {
  const { GoogleGenAI } = await load();
  // v1alpha on purpose: @google/genai 3.0.0 defaults to v1, which has no Live endpoint (websocket handshake 404s).
  return new GoogleGenAI({ apiKey: key, httpOptions: { apiVersion: 'v1alpha' } }).live.connect(params);
};

export function reasonFor(text) {
  const s = String(text ?? '');
  if (/api[ _-]?key|permission[ _-]?denied|unauthori[sz]ed|response: 40[13]\b/i.test(s)) return 'key';
  if (/quota|resource[ _-]?exhausted|rate[ -]?limit/i.test(s)) return 'quota';
  return null;
}

const b64 = (x) => (typeof x === 'string' ? x : Buffer.from(x.buffer ?? x, x.byteOffset ?? 0, x.byteLength ?? x.length).toString('base64'));
/** A value, or a function returning it (read each time). */
export const val = (x) => (typeof x === 'function' ? x() : x);

/**
 * key, systemInstruction and tools may be values or functions (read again on every connect, so a reconnect gets
 * fresh context). connect defaults to the real Gemini socket for the key.
 */
export function createLive({ emit, key, model = DEFAULT_LIVE_MODEL, voice, systemInstruction = '', tools, connect, reconnectDelayMs = null, retryNoHandle = false, effort = null }) {
  // Legacy callers keep the one-drop-without-a-handle error. Supplying reconnectDelayMs (0, a number or a function
  // of the attempt) opts into silent reconnect even before a resumption handle arrives.
  const delayOf = reconnectDelayMs == null
    ? ({ tries }) => Math.min(2000, 150 * 2 ** (tries - 1))
    : (typeof reconnectDelayMs === 'function' ? reconnectDelayMs : () => Math.max(0, Number(reconnectDelayMs) || 0));
  const silentReconnect = reconnectDelayMs != null || !!retryNoHandle;
  let currentEffort = val(effort) ?? null, appliedEffort = null, pendingReconfig = false;
  const effortBudget = (lvl) => (lvl === 'high' ? 8192 : lvl === 'medium' ? 2048 : lvl === 'low' ? 512 : null);
  let session = null, gen = 0, handle = null, stopped = true, tries = 0;
  let turn = 0, audioOut = false, heard = '', said = '';
  let userTurn = true; // the next words heard start a new turn of theirs
  let userTurnDispatched = false; // the current words have already been sent to the caller as a userTurn
  const pendingNotes = []; // notes from a moment without a socket: held until the silent reconnect opens one
  const live = { state: 'closed' };
  // Send the user's words as soon as they are known, before her answer or a tool makes the turn end.
  const dispatchUserTurn = () => {
    if (!userTurnDispatched && heard.trim()) {
      userTurnDispatched = true;
      emit({ type: 'userTurn', text: heard.trim() });
    }
  };
  const setState = (s) => {
    if (live.state !== s) { live.state = s; emit({ type: 'state', state: s }); }
    if (s === 'listening' && pendingReconfig && session && !stopped && handle && !audioOut) {
      pendingReconfig = false;
      open(true, { hadHandle: true });
    }
  };
  // Hangs up: the session is closed and anything still arriving from it is ignored.
  const hangUp = () => {
    stopped = true; gen++;
    try { session?.close(); } catch {}
    session = null;
    pendingNotes.length = 0;
    userTurnDispatched = false;
  };
  const fail = (reason, message) => {
    hangUp();
    emit({ type: 'error', reason, message: String(message || reason) });
    setState('closed');
  };
  const endTurn = () => {
    dispatchUserTurn(); // routing starts on the words, not after their caption
    if (heard) emit({ type: 'caption', who: 'user', text: heard, done: true });
    if (said) emit({ type: 'caption', who: 'jarvis', text: said, done: true });
    if (audioOut) emit({ type: 'audioEnd', id: `live-${turn}` });
    heard = said = ''; audioOut = false; turn++; userTurn = true; userTurnDispatched = false;
  };

  const config = () => {
    const eff = val(effort) ?? currentEffort;
    const budget = effortBudget(eff);
    return {
      responseModalities: ['AUDIO'],
      ...(voice ? { speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } } } : {}),
      systemInstruction: val(systemInstruction),
      ...(val(tools) ? { tools: val(tools) } : {}),
      ...(budget != null ? { thinkingConfig: { thinkingBudget: budget } } : {}),
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      contextWindowCompression: { slidingWindow: {} },
      sessionResumption: handle ? { handle } : {},
      realtimeInputConfig: { automaticActivityDetection: { disabled: false } },
    };
  };

  function onMessage(m) {
    tries = 0;
    if (m.sessionResumptionUpdate?.resumable && m.sessionResumptionUpdate.newHandle) handle = m.sessionResumptionUpdate.newHandle;
    if (m.goAway) { if (handle || silentReconnect) open(true, { hadHandle: !!handle }); return; }
    const c = m.serverContent;
    // A cut-in wipes what was half heard: those words must never become the next turn's request.
    if (c?.interrupted) {
      emit({ type: 'interrupted' });
      audioOut = false; heard = ''; said = ''; turn++; userTurn = true; userTurnDispatched = false;
      setState('listening');
    }
    if (userTurn && c?.inputTranscription?.text) { userTurn = false; emit({ type: 'turn' }); }
    if (c?.inputTranscription?.text) {
      heard += c.inputTranscription.text;
      emit({ type: 'caption', who: 'user', text: heard, done: false });
      if (c.inputTranscription.finished) dispatchUserTurn();
    }
    if (m.toolCall) {
      dispatchUserTurn();
      setState('thinking');
      emit({ type: 'toolCall', calls: (m.toolCall.functionCalls ?? []).map(({ id, name, args }) => ({ id, name, args: args ?? {} })) });
    }
    if (m.toolCallCancellation) emit({ type: 'toolCancel', ids: m.toolCallCancellation.ids ?? [] });
    if (!c) return;
    // Streaming inputTranscription chunks arrive before the utterance ends: only her answer (or the finished
    // transcript above) may hand the words over, or the first partial chunk would send one word as the request.
    if (c.modelTurn?.parts?.length || c.outputTranscription?.text) dispatchUserTurn();
    for (const p of c.modelTurn?.parts ?? []) {
      const d = p.inlineData;
      if (!d?.data || !/^audio\//.test(d.mimeType ?? '')) continue;
      audioOut = true;
      setState('speaking');
      emit({ type: 'audio', id: `live-${turn}`, rate: Number(d.mimeType.match(/rate=(\d+)/)?.[1]) || LIVE_OUT_RATE, pcm: d.data });
    }
    // Thinking starts with her first output that isn't already her voice (or a tool call), never while they still talk.
    if (live.state === 'listening' && (c.modelTurn?.parts?.length || c.outputTranscription?.text)) setState('thinking');
    if (c.outputTranscription?.text) {
      said += c.outputTranscription.text;
      emit({ type: 'caption', who: 'jarvis', text: said, done: false });
    }
    if (c.turnComplete) { endTurn(); setState('listening'); }
  }

  async function onClose(e, closedGen = gen) {
    const why = reasonFor(e?.reason);
    if (why) return fail(why, e.reason);
    const had = !!handle;
    // No handle on a plain close is still the legacy error unless silent retry was explicitly enabled.
    if (!had && !silentReconnect) return fail('dropped', e?.reason || `The Live call closed (code ${e?.code ?? '?'})`);
    if (tries >= RETRIES) return fail('dropped', 'The Live call kept dropping');
    session = null; // the socket is gone: notes wait here until the silent reconnect opens a new one
    const ms = silentReconnect ? delayOf({ tries: tries + 1 }) : 0; // legacy handle-reconnects were immediate
    if (ms > 0) await new Promise((r) => setTimeout(r, ms));
    else await Promise.resolve(); // 0 keeps tests synchronous enough to observe with one tick
    if (stopped || closedGen !== gen) return; // a newer call or hang-up replaced the closing one during backoff
    open(true, { hadHandle: had }); // no 'connecting' or 'closed' state: the reconnect is silent
  }

  // Opens a connection (a resumption when resuming); the one before it, if any, is hung up and ignored from then on.
  async function open(resuming, info = {}) {
    if (resuming && ++tries > RETRIES) return fail('dropped', 'The Live call kept dropping');
    const hadHandle = info.hadHandle ?? !!handle;
    const g = ++gen, old = session;
    let ready = false; // until connect() returns, a failure comes back as its error, not as a close
    session = null;
    try { old?.close(); } catch {}
    if (!resuming) setState('connecting');
    const k = val(key);
    if (!k) return fail('key', 'No Gemini key: add one on the keys card');
    const reqEffort = val(effort) ?? currentEffort;
    try {
      const s = await (connect ?? geminiConnect(k))({
        model,
        config: config(),
        callbacks: {
          onmessage: (m) => { if (g === gen && !stopped) onMessage(m); },
          onerror: () => {}, // a close always follows; that's where it's handled
          onclose: (e) => { if (ready && g === gen && !stopped) onClose(e, g); },
        },
      });
      if (g !== gen || stopped) { try { s.close(); } catch {} return; }
      session = s; ready = true;
      appliedEffort = reqEffort;
      pendingReconfig = false;
      if (!resuming) tries = 0; // a clean new call starts its retry budget over
      // Notes held through the drop go into the new session before its reconnected event (silent: no state flash).
      while (pendingNotes.length && session && !stopped) {
        send('sendRealtimeInput', { text: pendingNotes.shift() });
      }
      if (resuming) emit({ type: 'reconnected', attempt: tries, resumed: !!hadHandle, hadHandle: !!hadHandle });
      setState('listening');
    } catch (err) {
      if (g !== gen || stopped) return;
      fail(reasonFor(err?.message) ?? 'network', err?.message);
    }
  }

  const send = (fn, m) => { if (session && !stopped) session[fn](m); };
  Object.assign(live, {
    async start() {
      if (!stopped) return;
      stopped = false; handle = null; tries = 0; userTurn = true; userTurnDispatched = false;
      pendingNotes.length = 0;
      await open(false);
    },
    stop() {
      if (stopped) return;
      hangUp();
      setState('closed');
    },
    /** Mic audio: 16 kHz 16-bit mono PCM, as bytes or base64. */
    pushAudio(pcm) { send('sendRealtimeInput', { audio: { data: b64(pcm), mimeType: `audio/pcm;rate=${LIVE_IN_RATE}` } }); },
    /** One picture (a screenshot or a crop) into the call. */
    pushImage(data, mimeType = 'image/png') { send('sendRealtimeInput', { video: { data: b64(data), mimeType } }); },
    /** A line of text for her to take in and answer (e.g. a background agent's news). */
    pushNote(text) {
      if (stopped) return;
      const line = String(text);
      if (session) send('sendRealtimeInput', { text: line });
      else pendingNotes.push(line);
    },
    setEffort(level) {
      const next = level || null;
      const changed = currentEffort !== next;
      currentEffort = next;
      if (changed) emit({ type: 'effort', effort: currentEffort });
      if (session && !stopped && currentEffort && currentEffort !== appliedEffort) {
        send('sendRealtimeInput', { text: `[Session directive — thinking effort: ${currentEffort}]` });
        appliedEffort = currentEffort;
        if (handle) {
          if (live.state === 'listening' && !audioOut) open(true, { hadHandle: true });
          else pendingReconfig = true;
        }
      }
      return currentEffort;
    },
    /** Tool results: [{id, name, response}] with the ids from toolCall. */
    respond(functionResponses) { send('sendToolResponse', { functionResponses }); },
  });
  Object.defineProperty(live, 'effort', { get: () => currentEffort, enumerable: true });
  Object.defineProperty(live, 'ready', { get: () => !!session && !stopped, enumerable: true });
  return live;
}
