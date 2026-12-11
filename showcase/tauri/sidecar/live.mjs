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
//   {type:'vadFallback', reason}   the server rejected the extended VAD config; a minimal config is being retried
//   {type:'error', reason, message}  reason: key | quota | config | network | dropped; the call is over
import { DEFAULT_LIVE_MODEL } from './voicemode.mjs';

export const LIVE_IN_RATE = 16000;
export const LIVE_OUT_RATE = 24000;
const RETRIES = 3; // reconnects in a row with nothing heard back before giving up

// @google/genai 3.6.1 supports these exact strings. A low end sensitivity plus a
// longer silence window keeps Bengali/Banglish pauses from cutting a sentence short;
// a low start sensitivity keeps brief room noise and breaths from cancelling a long
// reasoning/tool turn, while deliberate user speech still interrupts.
export const EXTENDED_VAD_CONFIG = Object.freeze({
  automaticActivityDetection: Object.freeze({
    disabled: false,
    startOfSpeechSensitivity: 'START_SENSITIVITY_LOW',
    endOfSpeechSensitivity: 'END_SENSITIVITY_LOW',
    prefixPaddingMs: 250,
    silenceDurationMs: 1200,
  }),
  activityHandling: 'START_OF_ACTIVITY_INTERRUPTS',
});
// Some Live models reject the newer sensitivity knobs with WebSocket close 1007.
// Keep automatic VAD enabled so the call still works, with no extended fields.
export const MINIMAL_VAD_CONFIG = Object.freeze({
  automaticActivityDetection: Object.freeze({ disabled: false }),
});

// The real socket, loaded only when a call is made.
export const geminiConnect = (key, load = () => import('@google/genai')) => async (params) => {
  const { GoogleGenAI } = await load();
  // v1alpha on purpose: @google/genai 3.0.0 defaults to v1, which has no Live endpoint (websocket handshake 404s).
  return new GoogleGenAI({ apiKey: key, httpOptions: { apiVersion: 'v1alpha' } }).live.connect(params);
};

// Gemini 3 and later Live models reject thinkingBudget (WebSocket close 1007) and take a thinking level instead;
// legacy models (2.5 and the generic test model) still take a budget. Off, unknown or missing sends no thinking config.
const usesThinkingLevel = (m) => /^(?:models\/)?gemini-(?:[3-9]|[1-9]\d)(?:\.|-|$)/i.test(String(m ?? '').trim());
export function thinkingConfigFor(model, level) {
  const lvl = String(level ?? '').trim().toLowerCase();
  if (usesThinkingLevel(model)) {
    if (lvl === 'low') return { thinkingLevel: 'LOW' };
    if (lvl === 'medium') return { thinkingLevel: 'MEDIUM' };
    if (lvl === 'high' || lvl === 'xhigh' || lvl === 'max' || lvl === 'ultra') return { thinkingLevel: 'HIGH' };
    return null;
  }
  if (lvl === 'low') return { thinkingBudget: 512 };
  if (lvl === 'medium') return { thinkingBudget: 2048 };
  if (lvl === 'high' || lvl === 'xhigh' || lvl === 'max' || lvl === 'ultra') return { thinkingBudget: 8192 };
  return null;
}

export function reasonFor(text, code = null) {
  const s = String(text ?? '');
  if (/api[ _-]?key|permission[ _-]?denied|unauthori[sz]ed|response: 40[13]\b/i.test(s)) return 'key';
  if (/quota|resource[ _-]?exhausted|rate[ -]?limit/i.test(s)) return 'quota';
  if (Number(code) === 1007
    || /\bcode 1007\b|invalid[ _-]?argument|not supported for this model|thinking[ _-]?budget|thinking[ _-]?level|unsupported.*(?:config|field|parameter|model)|model.{0,40}(?:not found|not supported|invalid)/i.test(s)) return 'config';
  return null;
}

const b64 = (x) => (typeof x === 'string' ? x : Buffer.from(x.buffer ?? x, x.byteOffset ?? 0, x.byteLength ?? x.length).toString('base64'));
/** A value, or a function returning it (read each time). */
export const val = (x) => (typeof x === 'function' ? x() : x);

/**
 * key, systemInstruction and tools may be values or functions (read again on every connect, so a reconnect gets
 * fresh context). connect defaults to the real Gemini socket for the key.
 */
export function createLive({ emit, key, model = DEFAULT_LIVE_MODEL, voice, systemInstruction = '', tools, connect, reconnectDelayMs = null, retryNoHandle = false, effort = null, reconnectOnEffort = true, suppressMidCallContext = false, vadConfig = EXTENDED_VAD_CONFIG, onSessionHandle = null, onGoAway = null }) {
  // Legacy callers keep the one-drop-without-a-handle error. Supplying reconnectDelayMs (0, a number or a function
  // of the attempt) opts into silent reconnect even before a resumption handle arrives.
  const delayOf = reconnectDelayMs == null
    ? ({ tries }) => Math.min(2000, 150 * 2 ** (tries - 1))
    : (typeof reconnectDelayMs === 'function' ? reconnectDelayMs : () => Math.max(0, Number(reconnectDelayMs) || 0));
  const silentReconnect = reconnectDelayMs != null || !!retryNoHandle;
  let currentEffort = val(effort) ?? null, appliedEffort = null, pendingReconfig = false;
  let currentVad = val(vadConfig) ?? EXTENDED_VAD_CONFIG, appliedVad = null, vadFallbackUsed = false;
  let sessionThinking = null; // the thinkingConfig the current socket was opened with; a resume must reuse it
  let sessionVad = null; // the realtimeInputConfig the current socket was opened with
  let session = null, gen = 0, handle = null, stopped = true, tries = 0;
  // Consecutive resumptions in a row without hearing anything back; after two, one fresh session is allowed.
  let resumeAttempts = 0, freshFallbackUsed = false;
  // interactionStatus tells us when the server is still working; a turnComplete while IN_PROGRESS must be deferred.
  let interactionStatus = null, deferredTurnComplete = false, endedOnStatus = false;
  let turn = 0, audioOut = false, heard = '', said = '';
  let userTurn = true; // the next words heard start a new turn of theirs
  let userTurnDispatched = false; // the current words have already been sent to the caller as a userTurn
  const pendingNotes = []; // spoken notes from a moment without a socket: held until the silent reconnect opens one
  const pendingContexts = []; // silent context from a gap: added to the next session without starting a reply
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
    // A config change is a new session, not a resume: the old handle was cleared when it was queued.
    if (s === 'listening' && pendingReconfig && session && !stopped && !audioOut) {
      pendingReconfig = false;
      open(true, { hadHandle: false, fresh: true });
    }
  };
  // Hangs up: the session is closed and anything still arriving from it is ignored.
  const hangUp = () => {
    stopped = true; gen++;
    try { session?.close(); } catch {}
    session = null;
    pendingNotes.length = 0;
    pendingContexts.length = 0;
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

  const sameThinking = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  const sameVad = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  const isVadConfigRejection = (error) => {
    const message = String(error?.message ?? error?.reason ?? error ?? '');
    const reason = reasonFor(message, error?.code);
    if (reason === 'key' || reason === 'quota') return false;
    return (Number(error?.code) === 1007 && reason === 'config')
      || /(?:realtimeInputConfig|automaticActivityDetection|activityHandling|prefixPaddingMs|silenceDurationMs|speechSensitivity)/i.test(message);
  };
  const useMinimalVadFallback = (error) => {
    if (vadFallbackUsed || sameVad(currentVad, MINIMAL_VAD_CONFIG) || !isVadConfigRejection(error)) return false;
    vadFallbackUsed = true;
    currentVad = MINIMAL_VAD_CONFIG;
    appliedVad = null;
    emit({ type: 'vadFallback', reason: String(error?.message ?? error ?? 'config rejected').slice(0, 180) });
    return true;
  };
  // resume: reuse the thinkingConfig this session was opened with (Gemini refuses a resume that changes it).
  const config = (resume = false) => {
    const thinking = resume ? sessionThinking : thinkingConfigFor(model, val(effort) ?? currentEffort);
    const realtimeInputConfig = resume && sessionVad ? sessionVad : currentVad;
    return {
      responseModalities: ['AUDIO'],
      ...(voice ? { speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } } } : {}),
      systemInstruction: val(systemInstruction),
      ...(val(tools) ? { tools: val(tools) } : {}),
      ...(thinking != null ? { thinkingConfig: thinking } : {}),
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      contextWindowCompression: { slidingWindow: {} },
      sessionResumption: handle ? { handle } : {},
      realtimeInputConfig,
    };
  };

  function onMessage(m) {
    tries = 0;
    // Real conversation content proves the session is healthy again; control frames alone do not reset the resume
    // budget (a server that keeps dropping right after a handle update must still hit the fresh fallback).
    if (m.serverContent || m.toolCall || m.toolCallCancellation) { resumeAttempts = 0; freshFallbackUsed = false; }
    if (m.sessionResumptionUpdate?.resumable && m.sessionResumptionUpdate.newHandle) {
      handle = m.sessionResumptionUpdate.newHandle;
      try { onSessionHandle?.(handle); } catch {}
    }
    if (m.goAway) {
      try { onGoAway?.({ timeLeft: m.goAway?.timeLeft ?? null, resumeHandle: handle }); } catch {}
      if (handle || silentReconnect) { open(true, { hadHandle: !!handle, fresh: pendingReconfig }); return; }
      return;
    }
    const c = m.serverContent;
    const status = c?.interactionStatus ? String(c.interactionStatus).toUpperCase() : null;
    if (status) {
      interactionStatus = status;
      emit({ type: 'interactionStatus', status });
      // An IDLE/other final status without a turnComplete in the same frame closes a deferred turn.
      if (deferredTurnComplete && status !== 'IN_PROGRESS' && !c.turnComplete) {
        deferredTurnComplete = false;
        endTurn(); setState('listening'); endedOnStatus = true;
      }
    }
    // New model activity means a new turn is being produced: a deferred end from a previous IDLE frame must not
    // swallow that turn's real turnComplete. This sits AFTER the interactionStatus branch so an IDLE frame that
    // itself closes a deferred turn still sets endedOnStatus; model output in the new turn clears it again.
    if (m.toolCall || c?.modelTurn?.parts?.length || c?.outputTranscription?.text) endedOnStatus = false;
    // A cut-in wipes what was half heard: those words must never become the next turn's request.
    if (c?.interrupted) {
      emit({ type: 'interrupted' });
      audioOut = false; heard = ''; said = ''; turn++; userTurn = true; userTurnDispatched = false;
      interactionStatus = null; deferredTurnComplete = false; endedOnStatus = false;
      setState('listening');
    }
    if (userTurn && c?.inputTranscription?.text) {
      userTurn = false;
      interactionStatus = null; deferredTurnComplete = false; endedOnStatus = false;
      emit({ type: 'turn' });
    }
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
    if (c.turnComplete) {
      if (endedOnStatus) { endedOnStatus = false; }
      else if (interactionStatus === 'IN_PROGRESS') deferredTurnComplete = true;
      else { deferredTurnComplete = false; endTurn(); setState('listening'); }
    }
  }

  async function onClose(e, closedGen = gen) {
    if (stopped || closedGen !== gen) return;
    if (useMinimalVadFallback(e)) {
      return open(true, { hadHandle: false, fresh: true });
    }
    const why = reasonFor(e?.reason, e?.code);
    if (why) return fail(why, e.reason);
    const had = !!handle;
    // No handle on a plain close is still the legacy error unless silent retry was explicitly enabled.
    if (!had && !silentReconnect) return fail('dropped', e?.reason || `The Live call closed (code ${e?.code ?? '?'})`);
    session = null; // the socket is gone: notes wait here until the silent reconnect opens a new one
    // Two resumptions in a row without hearing anything back is enough: try one fresh session, then give up rather
    // than loop forever on an expired handle.
    let freshFallback = false;
    if (had && resumeAttempts >= 2) {
      if (freshFallbackUsed) return fail('dropped', 'The Live call kept dropping');
      freshFallbackUsed = true;
      freshFallback = true;
    } else if (tries >= RETRIES) {
      return fail('dropped', 'The Live call kept dropping');
    } else if (had) {
      resumeAttempts += 1;
    }
    const ms = silentReconnect ? delayOf({ tries: tries + 1 }) : 0; // legacy handle-reconnects were immediate
    if (ms > 0) await new Promise((r) => setTimeout(r, ms));
    else await Promise.resolve(); // 0 keeps tests synchronous enough to observe with one tick
    if (stopped || closedGen !== gen) return; // a newer call or hang-up replaced the closing one during backoff
    // A fresh fallback is still a silent reconnect: no state flash, pending context/notes go into the new session.
    open(true, freshFallback ? { hadHandle: false, fresh: true, fallback: true } : { hadHandle: had });
  }

  // Opens a connection (a resumption when resuming, unless info.fresh asks for a new session instead); the one
  // before it, if any, is hung up and ignored from then on.
  async function open(resuming, info = {}) {
    const fresh = !!info.fresh;
    // A fresh session is not a retry of the old one: it gets its own budget (reset on success).
    if (fresh) tries = 1; else if (resuming) ++tries;
    if (resuming && tries > RETRIES) return fail('dropped', 'The Live call kept dropping');
    const attempt = tries;
    const hadHandle = fresh ? false : (info.hadHandle ?? !!handle);
    const g = ++gen, old = session;
    let ready = false; // until connect() returns, a failure comes back as its error, not as a close
    session = null;
    if (fresh) handle = null; // a fresh session must never resume the old mode
    try { old?.close(); } catch {}
    if (!resuming) setState('connecting');
    const k = val(key);
    if (!k) return fail('key', 'No Gemini key: add one on the keys card');
    try {
      // A fresh reconfigure closes the old socket now; its connect starts just after the caller returns, so a
      // synchronous stop() or news() sees the gap instead of a socket that is already being replaced.
      if (fresh) await Promise.resolve();
      if (stopped || g !== gen) return;
      const reqEffort = val(effort) ?? currentEffort;
      const cfg = config(resuming && !info.fresh && hadHandle);
      const s = await (connect ?? geminiConnect(k))({
        model,
        config: cfg,
        callbacks: {
          onmessage: (m) => { if (g === gen && !stopped) onMessage(m); },
          onerror: () => {}, // a close always follows; that's where it's handled
          onclose: (e) => { if (ready && g === gen && !stopped) onClose(e, g); },
        },
      });
      if (g !== gen || stopped) { try { s.close(); } catch {} return; }
      session = s; ready = true;
      // A new socket never inherits the old one's turn-status state: a goAway rotation or failover can happen while
      // the server is IN_PROGRESS, and the stale flag would defer the new session's first turn forever.
      interactionStatus = null; deferredTurnComplete = false; endedOnStatus = false;
      sessionThinking = cfg.thinkingConfig ?? null; // exactly what this socket was opened with
      sessionVad = cfg.realtimeInputConfig ?? null;
      appliedEffort = reqEffort;
      appliedVad = sessionVad;
      pendingReconfig = false;
      if (!resuming || fresh) tries = 0; // a clean call or a fresh session starts its retry budget over
      // Context and notes held through the drop go into the new session before its reconnected event (no state flash).
      while (pendingContexts.length && session && !stopped) {
        send('sendClientContent', { turns: [{ role: 'user', parts: [{ text: pendingContexts.shift() }] }], turnComplete: false });
      }
      while (pendingNotes.length && session && !stopped) {
        send('sendRealtimeInput', { text: pendingNotes.shift() });
      }
      if (resuming) emit({ type: 'reconnected', attempt, resumed: !!hadHandle, hadHandle: !!hadHandle, ...(fresh ? { fresh: true } : {}) });
      setState('listening');
    } catch (err) {
      if (g !== gen || stopped) return;
      if (useMinimalVadFallback(err)) return open(!!resuming, { hadHandle: false, fresh: true });
      if (info.fallback) return fail('dropped', err?.message || 'The Live call could not be restored');
      fail(reasonFor(err?.message, err?.code) ?? 'network', err?.message);
    }
  }

  const send = (fn, m) => { if (session && !stopped) session[fn](m); };
  Object.assign(live, {
    async start() {
      if (!stopped) return;
      stopped = false; handle = null; sessionThinking = null; sessionVad = null; appliedEffort = null; appliedVad = null; pendingReconfig = false;
      tries = 0; resumeAttempts = 0; freshFallbackUsed = false;
      interactionStatus = null; deferredTurnComplete = false; endedOnStatus = false;
      userTurn = true; userTurnDispatched = false;
      pendingNotes.length = 0; pendingContexts.length = 0;
      await open(false);
    },
    stop() {
      if (stopped) return;
      hangUp();
      setState('closed');
    },
    /** Mic audio: 16 kHz 16-bit mono PCM, as bytes or base64. */
    pushAudio(pcm) { send('sendRealtimeInput', { audio: { data: b64(pcm), mimeType: `audio/pcm;rate=${LIVE_IN_RATE}` } }); },
    /**
     * Hybrid VAD end of speech (the local Smart Turn / silence detector says they finished): ask Gemini Live to start
     * answering now instead of waiting for its own end-of-speech timer. One realtimeInput control frame; returns false
     * when no session is open.
     */
    sendAudioStreamEnd() {
      if (!session || stopped) return false;
      send('sendRealtimeInput', { audioStreamEnd: true });
      return true;
    },
    /** One picture (a screenshot or a crop) into the call. */
    pushImage(data, mimeType = 'image/png') { send('sendRealtimeInput', { video: { data: b64(data), mimeType } }); },
    /**
     * Silent context for the model: sendClientContent with turnComplete:false adds it to the conversation without
     * starting a reply. Suppressed mid-call when suppressMidCallContext is true (unless force: true for reconnect
     * restoration), because sending turnComplete:false around user audio/turns tells Gemini Live to keep waiting.
     */
    pushContext(text, { force = false } = {}) {
      if (stopped) return;
      if (suppressMidCallContext && !force) return;
      const line = String(text);
      if (session) send('sendClientContent', { turns: [{ role: 'user', parts: [{ text: line }] }], turnComplete: false });
      else pendingContexts.push(line);
    },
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
      if (!session || stopped) return currentEffort;
      const want = thinkingConfigFor(model, currentEffort);
      if (!suppressMidCallContext && currentEffort !== appliedEffort) {
        live.pushContext(`[Session directive — thinking effort: ${currentEffort ?? 'off'}]`);
      }
      appliedEffort = currentEffort;
      // The same thinking mode (high -> max) or reconnectOnEffort=false only sends the directive, keeping the live socket open.
      if (!reconnectOnEffort || sameThinking(want, sessionThinking)) return currentEffort;
      handle = null;
      if (live.state === 'listening' && !audioOut) open(true, { hadHandle: false, fresh: true });
      else pendingReconfig = true;
      return currentEffort;
    },
    /**
     * Apply new Live controls (VAD by default) or refresh dynamic system/tool values through
     * a fresh session. Waiting for a quiet listening boundary avoids cutting off an answer.
     */
    reconfigure(nextVad = null, { force = true } = {}) {
      const wanted = nextVad == null ? currentVad : (val(nextVad) ?? EXTENDED_VAD_CONFIG);
      const changed = !sameVad(wanted, currentVad);
      currentVad = wanted;
      if (!changed && !force) return currentVad;
      if (changed) emit({ type: 'vad', config: currentVad });
      if (!session || stopped) return currentVad;
      handle = null;
      if (live.state === 'listening' && !audioOut) open(true, { hadHandle: false, fresh: true });
      else pendingReconfig = true;
      return currentVad;
    },
    /** Tool results: [{id, name, response}] with the ids from toolCall. */
    respond(functionResponses) { send('sendToolResponse', { functionResponses }); },
  });
  Object.defineProperty(live, 'effort', { get: () => currentEffort, enumerable: true });
  Object.defineProperty(live, 'ready', { get: () => !!session && !stopped, enumerable: true });
  return live;
}
