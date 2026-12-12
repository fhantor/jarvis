// A Live call as Jarvis runs it: the glue between the Live brain (livebrain.mjs) and the rest of the app. A tap of the
// talk chord opens or hangs up the call (toggle), the helper's mic frames go in (pcm), her voice goes to the overlay's
// player as speech chunks, cutting in stops it at once, captions become bubbles (yours in the listening bubble, hers
// as a reply in the agent stream, the same one Classic uses), and the tool tags show as in Classic. A failure hangs up
// and shows one card offering Classic. Overlay messages (through ui):
//   {kind:'live', state, hint}  connecting | listening | thinking | closed; hint: the listening bubble's words
//   {kind:'live', heard}        what they're saying, so far
//   {kind:'live', turn:true}    she's answering: the listening bubble makes way for her reply
// The helper hears {type:'live_capture', on} (through send) to start and stop the call's mic.
import { toolLog } from './safety.mjs';
import { statusLabelForTool } from './hud.mjs';
import { createSoftSleep } from './soft-sleep.mjs';

const ERRORS = {
  key: 'Live mode needs a Gemini key. Add one on the Speaking page in Settings, or switch to Classic.',
  quota: 'Gemini Live is out of quota for now. Switch to Classic to keep talking?',
  config: 'Live mode hit a setting Gemini rejected. Start a new Live call; if it keeps happening, pick another Live model in Settings or switch to Classic.',
  network: "I couldn't reach Gemini Live. Check the internet, or switch to Classic.",
  dropped: 'The Live call dropped. Switch to Classic to keep talking?',
  mic: "I can't use the microphone for the Live call. Switch to Classic?",
  mic_permission: "macOS isn't letting me use the microphone for the Live call. Turn on Jarvis in the Privacy settings I just opened, or switch to Classic.",
};
export const liveErrorText = (reason) => ERRORS[reason] ?? ERRORS.dropped;
export const SWITCH_TO_CLASSIC = 'Switch to Classic';
// ponytail: how long held draw marks wait for her voice before drawing anyway (a walkthrough step waiting for a click
// gets no voice until after it). A guess: needs a calibration pass on a real call, with a real mic and speakers.
export const DRAW_HOLD_MS = 5000;
// ponytail: cutting in on her locally (story 10). Mic loudness (RMS, fraction of full scale) held this long while her
// reply plays stops it before Gemini's `interrupted` arrives. A guess: needs a real-mic calibration pass by Eric (echo
// cancellation leaves some of her own voice in; too low and she cuts herself off, too high and she talks over him).
export const CUT_IN = { rms: 0.04, holdMs: 150 };
// After a hang-up the wake word waits until her voice sent so far has had time to play, plus this long, so her goodbye
// ("Very good, Jarvis signing off") can't open a new call.
export const WAKE_SETTLE_MS = 1000;
// A hung-up call gets a memory pass only when he said at least this many characters in it.
export const MIN_LEARN_CHARS = 20;
// The call's own life cycle, separate from the Gemini state in the overlay's `state` field. A Live call stays open
// through Soft Sleep (silent standby) and Acting (a tool is running); only Standby has no call at all.
export const CALL_STATES = Object.freeze({ STANDBY: 'standby', ACTIVE: 'active_call', SOFT_SLEEP: 'soft_sleep', ACTING: 'acting' });

// RMS of a base64 16 kHz s16le mono frame, as a fraction of full scale, and its length in ms.
const frameLevel = (data) => {
  const b = Buffer.from(data, 'base64'), n = b.length >> 1;
  let sum = 0;
  for (let i = 0; i < n; i++) { const v = b.readInt16LE(i * 2) / 32768; sum += v * v; }
  return { rms: n ? Math.sqrt(sum / n) : 0, ms: n / 16 };
};
// The helper now computes rms in Rust and sends 60 ms chunks: the common path must not decode PCM at all. Only the
// byte length (and so ms) is needed, and base64 length gives it exactly (4 chars = 3 bytes, minus padding).
const b64Bytes = (data) => {
  const s = String(data ?? '');
  const len = s.length;
  if (!len) return 0;
  const pad = s.charCodeAt(len - 1) === 61 ? (s.charCodeAt(len - 2) === 61 ? 2 : 1) : 0;
  return Math.max(0, Math.floor((len * 3) / 4) - pad);
};
const frameMs = (data) => b64Bytes(data) / 2 / 16; // s16le mono at 16 kHz: bytes / 2 samples / 16 samples per ms

/**
 * makeBrain(emit): a Live brain for one call (async: the key is looked up first). ask: the app's yes/no card.
 * toClassic: switches the voice mode to Classic. anim(name): a tool's tag, as Classic shows it. hangUpHint: how to hang
 * up, for the listening bubble (a value or a function). newTurn: each of their turns in the call starts a new request,
 * the way Classic starts one per message (per-turn Allows, freshness and the hold after send_agent). onEnd(messages,
 * why): at hang-up, what was said in the call as conversation messages (brain.mjs transcript's shape: his words, hers,
 * the tools and what they returned), for the memory pass Classic runs when a conversation ends; only when he said
 * enough (MIN_LEARN_CHARS), and never when the app quits.
 */
export function createLiveCall({ makeBrain, ui, send, ask, toClassic, anim = () => null, hangUpHint = '', newTurn = () => {}, log = () => {}, inkStarted = () => {}, onEnd = () => {}, onCheckpoint = null, checkpointTurns = 10, onUserTurn = () => {}, onTurnStart = () => {}, onStateChange = () => {}, holdMs = DRAW_HOLD_MS, cutIn = CUT_IN, echoGate = false, vad = null, now = Date.now, softSleepMs = 45_000, onCallState = () => {} }) {
  let brain = null, call = 0, capturing = false, opening = false;
  let ready = false, pending = []; // ready: the call is up; pending: crops waiting for it
  let turn = null; // her reply on screen: { shown, speech }
  let turnStartAt = 0, firstAudioAt = 0, turnAudioChunks = 0, turnTools = 0;
  let request; // the request their turn started (newTurn's), for the log
  let userTurnFired = false; // this turn's words have already been handed to onUserTurn (live.mjs fires them early)
  let speechId = null; // the reply audio playing now
  let playEnd = 0, wakeAfter = 0; // when her voice received so far ends playing; no wake opens a call before wakeAfter
  let cutId = null, loudMs = 0; // cutId: the reply he cut in on (its late audio is dropped); loudMs: how long he's been loud
  // echoGate: true = cancel her echo locally by zero-filling while she speaks; false = AEC handles it, so the real
  // mic frames go in (full duplex, barge-in works). A function is evaluated per frame (a live AEC/QoS decision).
  const echoGateOn = () => (typeof echoGate === 'function' ? !!echoGate() : !!echoGate);
  const cutInCfg = () => (typeof cutIn === 'function' ? cutIn() : cutIn);
  let micMuted = false; // Quick Mute: keep the call up but stop sending mic frames
  let currentEffort = null;
  let vadInfo = { speech: null, prob: 0 }; // optional VAD metadata from the helper (vadEvent / vad gate)
  let lastStreamEndAt = -Infinity; // when sendAudioStreamEnd last went out, so hybrid-VAD turn ends are debounced
  const vadAllows = () => {
    if (typeof vad === 'function') return !!vad(vadInfo);
    if (vad && typeof vad.enabled === 'function') return !!vad.enabled(vadInfo);
    if (vadInfo.speech != null) return !!vadInfo.speech;
    return true; // no VAD in play: pcm behaves exactly as it always did
  };
  // ---- call state: Standby → Active Call → Soft Sleep → Acting ----
  // `state` on the overlay stays connecting/listening/thinking/closed. `callState` is the call's own life cycle.
  let callState = CALL_STATES.STANDBY, uiState = 'connecting';
  let externalActing = false;
  const activeTools = new Set();
  // Last ~400 ms of mic PCM while the call is asleep (or waking): replayed on wake, so the first syllable is never
  // lost. Base64 16 kHz mono s16le: seconds = bytes / 2 / 16000, so 400 ms is 12,800 bytes.
  const PREROLL_BYTES = Math.round(0.4 * 16000 * 2);
  let preRoll = [], preRollBytes = 0;
  const bufferPreRoll = (data) => {
    const bytes = b64Bytes(data); // length only: a sleeping call must not base64-decode a frame it will replay later
    if (!bytes) return;
    preRoll.push({ data, bytes });
    preRollBytes += bytes;
    while (preRollBytes > PREROLL_BYTES && preRoll.length > 1) preRollBytes -= preRoll.shift().bytes;
  };
  function flushPreRoll() {
    const frames = preRoll;
    preRoll = []; preRollBytes = 0;
    if (!brain || !ready || !frames.length) return;
    for (const frame of frames) brain.pushAudio(frame.data);
  }
  // Soft Sleep pauses the upstream PCM stream (0 audio tokens while idle) but keeps the socket open. The state machine
  // lives in soft-sleep.mjs; this is only its wiring to the call's life cycle and its incremental memory checkpoint.
  // The sleep timer is unref'd there (the same intent as the old idleTimer.unref?.()), so a sleeping call never keeps
  // a Node test or the sidecar process alive.
  // The Rust helper gets the same signal as a low-power switch: while asleep it skips AEC3/DeepFilterNet3 and the
  // JSON PCM IPC. Tracked so it is only sent on a real change, and forced off when the call ends (a dropped call must
  // never leave the helper muted).
  let helperSleepMode = false;
  const setHelperSleepMode = (on) => {
    const next = !!on;
    if (next === helperSleepMode) return;
    helperSleepMode = next;
    try { send({ type: 'voice_cmd', cmd: 'sleep_mode', on: next }); } catch (err) { log('sleep_mode', { error: String(err?.message ?? err).slice(0, 120) }); }
  };
  const softSleep = createSoftSleep({
    idleMs: Math.max(0, Number(softSleepMs) || 0),
    now,
    canSleep: () => !!brain && !activeTools.size && !externalActing,
    onSleep: () => {
      const slept = setState(CALL_STATES.SOFT_SLEEP); // the socket stays open: a silent standby, not a hang-up
      if (slept) checkpoint('sleep');
      setHelperSleepMode(true); // after the state transition: the helper goes quiet only with a sleeping call
    },
    onWake: () => {
      setState(CALL_STATES.ACTIVE);
      setHelperSleepMode(false); // before the next frames: the helper resumes full duplex and flushes its pre-roll
    },
  });
  softSleep.setEnabled(false); // no call yet: start the timer when the call becomes Active
  function noteActivity() {
    if (!brain) return;
    // An open call that is ready, listening, or gets any user activity is Active Call (even before its first state
    // event). Only a still-running tool or external acting keeps it in Acting.
    softSleep.touch();
    if (callState === CALL_STATES.STANDBY || callState === CALL_STATES.SOFT_SLEEP
      || (callState === CALL_STATES.ACTING && !activeTools.size && !externalActing)) setState(CALL_STATES.ACTIVE);
  }
  function enterSoftSleep() {
    if (!brain || callState === CALL_STATES.STANDBY || activeTools.size || externalActing) return false;
    return softSleep.sleep('manual');
  }
  function setState(next) {
    if (next === callState) return false;
    const prev = callState;
    callState = next;
    if (next === CALL_STATES.STANDBY) { softSleep.setEnabled(false); softSleep.stop(); }
    else if (next === CALL_STATES.ACTIVE) {
      // A transition to Active is also a wake if the state machine was asleep; onWake calls setState(ACTIVE) again,
      // which is a no-op by then, and the pre-roll is sent before any new live frame.
      if (softSleep.isSleeping) void softSleep.wake('call_state').catch((err) => log('soft_sleep_wake', { error: String(err?.message ?? err).slice(0, 120) }));
      softSleep.setEnabled(true);
      softSleep.touch();
      flushPreRoll();
    } else if (next === CALL_STATES.ACTING) softSleep.setEnabled(false); // armed again by the transition back to Active
    // Existing UI messages keep their exact shape; a transition adds callState on its own message.
    ui({ kind: 'live', callState: next, state: uiState });
    try { onCallState(next, prev); } catch (err) { log('call_state', { error: String(err?.message ?? err).slice(0, 120) }); }
    try { onStateChange(next, prev); } catch (err) { log('state_change', { error: String(err?.message ?? err).slice(0, 120) }); }
    return true;
  }
  function wake(reason = 'wake') {
    if (!brain) return false;
    if (softSleep.state !== 'ACTIVE') {
      // onWake (setState ACTIVE) runs synchronously first, so this keeps returning a boolean and the call is awake
      // before the caller's next line; the shared wake promise keeps two frames in one tick from waking twice.
      void softSleep.wake(reason).catch((err) => log('soft_sleep_wake', { error: String(err?.message ?? err).slice(0, 120) }));
      return true;
    }
    noteActivity();
    return false;
  }

  // draw in the call: its lines are said by her after the tool answers, so its overlay segments are held here (by
  // tool call id) and released when her voice after that answer starts. answered: the answer went out.
  const held = new Map(); // id → { segs: [ui message], answered, timer }
  // The call's words, for the memory pass at hang-up. A caption is the whole turn so far; kept: how much of it is in
  // messages already (a tool call keeps his words up to it, so his turn comes before the tool it led to).
  let messages = [], words = { user: { text: '', kept: 0 }, jarvis: { text: '', kept: 0 } };
  let learnedCursor = 0, turnsSinceLearn = 0;
  const keep = (who) => {
    const w = words[who], t = w.text.slice(w.kept).trim();
    w.kept = w.text.length;
    if (t) messages.push(who === 'user' ? { role: 'user', content: t } : { role: 'assistant', content: [{ type: 'text', text: t }] });
  };
  const keepAll = () => { keep('user'); keep('jarvis'); };
  const checkpoint = (why) => {
    if (typeof onCheckpoint !== 'function') return false;
    keepAll();
    const slice = messages.slice(learnedCursor);
    const heard = slice.filter((m) => m.role === 'user').reduce((n, m) => n + String(m.content ?? '').length, 0);
    if (heard < MIN_LEARN_CHARS) return false;
    learnedCursor = messages.length;
    turnsSinceLearn = 0;
    try { Promise.resolve(onCheckpoint(slice, why)).catch((err) => log('live_checkpoint', { why, error: String(err?.message ?? err).slice(0, 120) })); } catch {}
    return true;
  };
  const turnDone = (who) => { keep(who); words[who] = { text: '', kept: 0 }; };
  const release = (id, voiced) => {
    const h = held.get(id);
    if (!h) return;
    held.delete(id); clearTimeout(h.timer);
    for (const m of h.segs) ui(voiced ? m : { ...m, e: { ...m.e, beats: m.e.beats.map((b) => ({ ...b, voiced: false })) } });
  };
  const flushDraws = () => { for (const id of [...held.keys()]) release(id, false); };
  const holdTimer = (id) => { const h = held.get(id); clearTimeout(h.timer); h.timer = setTimeout(() => release(id, false), holdMs); };

  const capture = (on) => { if (capturing !== on) { capturing = on; send({ type: 'live_capture', on }); } };
  const startTurn = () => {
    if (turn) return;
    turn = { shown: '', speech: speechId };
    ui({ kind: 'live', turn: true });
    ui({ kind: 'agent', e: { type: 'start' } });
  };
  const endTurn = (extra = {}) => {
    if (turnStartAt) {
      log('live_turn_summary', {
        turn: stats.turns,
        ...(firstAudioAt ? { firstAudioMs: firstAudioAt - turnStartAt } : {}),
        audioChunks: turnAudioChunks,
        tools: turnTools,
        ...(extra.interrupted ? { interrupted: true } : {}),
        ms: now() - turnStartAt,
      });
      turnStartAt = 0; firstAudioAt = 0; turnAudioChunks = 0; turnTools = 0;
    }
    if (!turn) return;
    ui({ kind: 'agent', e: { type: 'done', speech: turn.speech ?? undefined } });
    turn = null;
    if (brain && checkpointTurns > 0) {
      turnsSinceLearn++;
      if (turnsSinceLearn >= checkpointTurns) checkpoint('interval');
    }
  };
  const closed = () => {
    flushDraws();
    ready = false; pending = [];
    capture(false);
    softSleep.setEnabled(false); softSleep.stop();
    preRoll = []; preRollBytes = 0; lastStreamEndAt = -Infinity;
    activeTools.clear(); externalActing = false; userTurnFired = false; turnsSinceLearn = 0;
    ui({ kind: 'speech', stop: true });
    endTurn();
    speechId = null;
    playEnd = 0;
    uiState = 'closed';
    setState(CALL_STATES.STANDBY); // before the closed message: the overlay's last live message is still 'closed'
    ui({ kind: 'live', state: 'closed' });
  };

  function onEvent(me, e) {
    if (me !== call) return; // a call already hung up
    switch (e.type) {
      case 'turn':
        stats.turns++;
        turnStartAt = now(); firstAudioAt = 0; turnAudioChunks = 0; turnTools = 0;
        request = newTurn();
        userTurnFired = false; // their next words belong to this new turn
        noteActivity();
        try { onTurnStart(stats.turns); } catch {}
        return;
      case 'userTurn':
        // Live.mjs sends the words as soon as they are known, before her answer or a tool call arrives.
        if (!userTurnFired && e.text?.trim()) {
          userTurnFired = true;
          if (!turnStartAt) turnStartAt = now();
          log('live_user_turn', { turn: stats.turns, chars: e.text.trim().length });
          try { Promise.resolve(onUserTurn(e.text.trim())).catch(() => {}); } catch {}
        }
        return;
      case 'state':
        if (e.state === 'closed') return; // closed() runs once, from hangUp or the error
        if (e.state !== 'connecting') { ready = true; for (const [d, m] of pending.splice(0)) brain?.pushImage(d, m); }
        if (e.state === 'listening') { capture(true); flushDraws(); if (turn && !speechId) endTurn(); }
        if (e.state !== 'speaking') ui({ kind: 'live', state: e.state, hint: e.state === 'listening' ? `Live · Listening… ${typeof hangUpHint === 'function' ? hangUpHint() : hangUpHint}`.trim() : undefined });
        uiState = e.state;
        if (e.state !== 'connecting') noteActivity(); // a reconnect stays asleep; ready/listening wakes it
        return;
      case 'audio':
        stats.voice++;
        if (!firstAudioAt && turnStartAt) firstAudioAt = now();
        turnAudioChunks++;
        if (e.id === cutId) return;
        for (const [id, h] of [...held]) if (h.answered) release(id, true);
        speechId = e.id;
        playEnd = Math.max(playEnd, now()) + (Buffer.byteLength(e.pcm ?? '', 'base64') / 2 / (e.rate || 24000)) * 1000;
        if (turn) turn.speech ??= e.id;
        ui({ kind: 'speech', id: e.id, rate: e.rate, pcm: e.pcm });
        noteActivity();
        return;
      case 'audioEnd':
        flushDraws();
        ui({ kind: 'speech', id: e.id, end: true });
        if (speechId === e.id) speechId = null;
        return;
      case 'interrupted':
        turnDone('user'); // anything half heard is closed with the cut-in, not carried into the next turn
        turnDone('jarvis'); // her half-said reply
        userTurnFired = false;
        flushDraws();
        log('live_interrupted', { turn: stats.turns, audioChunks: turnAudioChunks });
        ui({ kind: 'speech', stop: true });
        speechId = null;
        playEnd = 0;
        endTurn({ interrupted: true });
        return;
      case 'reconnected':
        log('live_reconnected', { attempt: e.attempt, resumed: !!e.resumed, fresh: !!e.fresh });
        return;
      // The server announced the session is about to expire; live.mjs already reconnects with the handle silently.
      case 'goAway':
        log('live_go_away', { timeLeft: e.timeLeft ?? null, handle: !!e.resumeHandle });
        return;
      // Informational only: live.mjs uses it to defer a premature turnComplete; nothing for the UI to do.
      case 'interactionStatus':
        return;
      case 'vadFallback':
        log('live_vad_fallback', { reason: String(e.reason ?? '').slice(0, 180) });
        return;
      case 'caption':
        noteActivity();
        words[e.who === 'user' ? 'user' : 'jarvis'].text = e.text;
        if (e.done) turnDone(e.who === 'user' ? 'user' : 'jarvis');
        if (e.who === 'user') stats.heard = Math.max(stats.heard, e.text.length);
        if (e.who === 'user') {
          // Fallback for transports that never send userTurn: a finished raw caption starts the turn.
          if (e.done && !userTurnFired && e.text?.trim()) {
            userTurnFired = true;
            try { Promise.resolve(onUserTurn(e.text.trim())).catch(() => {}); } catch {}
          }
          if (e.done) userTurnFired = false;
          if (!e.done) ui({ kind: 'live', heard: e.text });
          return;
        }
        startTurn();
        if (e.text.length > turn.shown.length && e.text.startsWith(turn.shown)) {
          ui({ kind: 'agent', e: { type: 'text', text: e.text.slice(turn.shown.length) } });
          turn.shown = e.text;
        }
        if (e.done) endTurn();
        return;
      case 'tool':
        turnTools++;
        log('tool', toolLog({ turn: request, id: e.id, name: e.name, args: e.args }));
        keepAll();
        messages.push({ role: 'assistant', content: [{ type: 'tool_call', name: e.name, args: e.args }] });
        startTurn();
        ui({ kind: 'agent', e: { type: 'tool', id: e.id, anim: anim(e.name, e.args) } });
        ui({ kind: 'earcon', cue: 'tool_start', label: statusLabelForTool(e.name) });
        activeTools.add(e.id);
        if (brain) setState(CALL_STATES.ACTING); // a running tool is activity; the idle timer is paused
        return;
      case 'toolEnd':
        messages.push({ role: 'tool', content: [{ content: String(e.output ?? ''), isError: !e.ok }] });
        // Cancelled or failed: what it held never draws (a cancelled drawing is taken off the overlay).
        if (held.has(e.id)) { if (e.ok) { held.get(e.id).answered = true; holdTimer(e.id); } else { clearTimeout(held.get(e.id).timer); held.delete(e.id); } }
        ui({ kind: 'agent', e: { type: 'tool_end', id: e.id, isError: !e.ok } });
        ui({ kind: 'earcon', cue: e.ok ? 'tool_done' : 'tool_err', label: '' });
        activeTools.delete(e.id);
        if (callState === CALL_STATES.ACTING && !activeTools.size && !externalActing) setState(CALL_STATES.ACTIVE);
        return;
      case 'stall':
        log('live_stall', { why: e.why ?? 'silent' });
        return;
      case 'error':
        fail(e.reason, e.message);
    }
  }

  // A call still being made: dropped before it opens (whatever it makes is stopped), and its crops with it.
  const dropOpening = () => { opening = false; call++; pending = []; preRoll = []; preRollBytes = 0; lastStreamEndAt = -Infinity; setHelperSleepMode(false); activeTools.clear(); externalActing = false; uiState = 'closed'; setState(CALL_STATES.STANDBY); ui({ kind: 'live', state: 'closed' }); };

  // What each call heard, for the log (no words, only counts and levels): mic seconds and level, Gemini's turns,
  // how many characters it transcribed from him, and how many chunks of her voice came back.
  const newStats = () => ({ ms: 0, sq: 0, peak: 0, turns: 0, heard: 0, voice: 0 });
  let stats = newStats();
  const callStats = () => ({ micSecs: +(stats.ms / 1000).toFixed(1), micRms: +(stats.ms ? Math.sqrt(stats.sq / stats.ms) : 0).toFixed(4),
    micPeak: +stats.peak.toFixed(4), turns: stats.turns, heardChars: stats.heard, voiceChunks: stats.voice });

  function hangUp(why = 'tap') {
    if (opening) { dropOpening(); return true; }
    if (!brain) return false;
    setHelperSleepMode(false); // a call that ends while asleep must never leave the helper's heavy DSP muted
    const b = brain;
    brain = null; call++;
    b.stop();
    wakeAfter = Math.max(now(), playEnd) + WAKE_SETTLE_MS;
    closed();
    log('live_end', { why, ...callStats() });
    keepAll();
    const said = messages.slice(learnedCursor); messages = []; learnedCursor = 0; turnsSinceLearn = 0;
    // Quitting cuts a pass off at exit (maybe after forgetting a fact, before adding its replacement); a call where he
    // said under ~20 characters ("Hey", "Stop") has nothing to learn.
    const heard = said.filter((m) => m.role === 'user').reduce((n, m) => n + String(m.content ?? '').length, 0);
    if (why !== 'quit' && heard >= MIN_LEARN_CHARS) {
      try { Promise.resolve(onEnd(said, why)).catch((err) => console.error('[live] memory pass', err?.message)); } catch (err) { console.error('[live] memory pass', err?.message); }
    }
    return true;
  }

  async function fail(reason, message) {
    if (brain) { hangUp(reason); log('live_error', { reason, message: String(message ?? '').slice(0, 200) }); }
    const yes = await ask({ placeholder: liveErrorText(reason), choices: [SWITCH_TO_CLASSIC, 'Not now'] });
    if (yes) toClassic();
  }

  return {
    get open() { return !!brain || opening; },
    /** The 4-state call life cycle (independent of the overlay's Gemini `state`). */
    get callState() { return callState; },
    /** Whether a wake word may open a call now: none is open, and her last voice has had time to play out. */
    wakeOk() { return !brain && !opening && now() >= wakeAfter; },
    /** Opens the call, or hangs up the open one. */
    async toggle() {
      if (brain) return hangUp('tap');
      if (opening) return hangUp('tap');
      const me = ++call;
      opening = true;
      uiState = 'connecting';
      ui({ kind: 'live', state: 'connecting', hint: 'Live · Connecting…' });
      let b;
      try { b = await makeBrain((e) => onEvent(me, e)); } catch (err) {
        if (me !== call) return;
        dropOpening();
        return fail('network', err?.message);
      }
      if (me !== call) return b.stop(); // hung up (a mode switch, sleep) while it was being made
      opening = false;
      brain = b;
      micMuted = false; vadInfo = { speech: null, prob: 0 };
      preRoll = []; preRollBytes = 0; lastStreamEndAt = -Infinity;
      stats = newStats();
      messages = []; words = { user: { text: '', kept: 0 }, jarvis: { text: '', kept: 0 } };
      userTurnFired = false;
      log('live_start', {});
      if (currentEffort) b.setEffort?.(currentEffort);
      await b.start();
    },
    hangUp,
    /** Quick Mute: silence the mic without ending the call. Returns the new state. */
    setMuted(on) { micMuted = !!on; loudMs = 0; ui({ kind: 'live', muted: micMuted }); return micMuted; },
    isMuted: () => micMuted,
    /** External work in an app: the call is Acting until it ends (and cannot fall asleep meanwhile). */
    setActing(on) {
      if (!brain) { externalActing = false; return callState; } // no call: acting is not a state to remember
      externalActing = !!on;
      if (externalActing) setState(CALL_STATES.ACTING);
      else if (callState === CALL_STATES.ACTING && !activeTools.size) setState(CALL_STATES.ACTIVE);
      return callState;
    },
    /** Go quietly to sleep with the socket still open. A no-op during Standby or while a tool is running. */
    enterSoftSleep: () => enterSoftSleep(),
    /** Wake a sleeping call (or open one when none is open) without toggling/hanging it up. */
    wakeCall() {
      if (!brain && !opening) {
        return Promise.resolve(this.toggle()).then(() => {
          if (!brain) return false;
          setState(CALL_STATES.ACTIVE);
          return true;
        });
      }
      return wake();
    },
    /** Wake a Soft Sleep call in place (true when it was asleep); never hangs up. */
    wake() { return wake(); },
    /**
     * Their turn ended (local VAD / Smart Turn): ask Gemini to start answering now. Guarded so only a user actually
     * speaking in an ACTIVE call can end its audio stream — a muted call, a tool turn (Acting), Jarvis speaking
     * (`speechId`), or a Soft Sleep call must never be woken by room noise. Debounced to one frame per ~300 ms.
     * Returns the brain's Boolean answer (`false` while the brain has no stream-end support).
     */
    turnEnd({ source = 'silero_vad', score = null, silenceMs = 0 } = {}) {
      if (!brain || micMuted || callState !== CALL_STATES.ACTIVE || speechId) return false;
      if (softSleep.isSleeping) return false;
      if (now() - lastStreamEndAt < 300) return false;
      lastStreamEndAt = now();
      try { return Boolean(brain.sendAudioStreamEnd?.({ source, score, silenceMs })); } catch (err) {
        log('live_stream_end', { error: String(err?.message ?? err).slice(0, 120) });
        return false;
      }
    },
    /** External activity around the call (a Cortex turn, acting in an app): keep it awake, like any other activity. */
    noteActivity: () => noteActivity(),
    /** The Soft Sleep state machine's own state: 'ACTIVE' | 'SOFT_SLEEP' | 'WAKING'. */
    softSleepState: () => softSleep.state,
    isSoftSleeping: () => softSleep.isSleeping,
    get effort() { return brain?.effort ?? currentEffort; },
    setEffort(level) { currentEffort = level || null; brain?.setEffort?.(currentEffort); return currentEffort; },
    /** Refresh dynamic Live tools/instructions or VAD through the brain's fresh-session path. */
    reconfigure(vad = null, options = {}) { return brain?.reconfigure?.(vad, options) ?? null; },
    /** Optional VAD metadata from the helper; never required for pcm(data) to keep working. */
    vadEvent(speech, prob = 0) {
      vadInfo = { speech: !!speech, prob: Number(prob) || 0 };
      if (speech) wake('vad_speech'); // silence is inactivity: it must not keep resetting the sleep timer
      return { ...vadInfo };
    },
    vadState: () => ({ ...vadInfo }),
    /** A problem outside the call itself (the helper's mic): hang up and show the card. */
    fail,
    pcm(data, rmsFromHelper) {
      if (!brain || micMuted) return;
      // The Rust helper computes rms on its own frame (f32 0..1) and sends it with each 60 ms chunk: use it directly
      // and keep frameLevel (base64 decode + sample loop) as the fallback for older helpers and tests.
      const helperRms = typeof rmsFromHelper === 'number' && Number.isFinite(rmsFromHelper) ? Math.min(1, Math.max(0, rmsFromHelper)) : null;
      // Soft Sleep (and the short Waking window): never send mic audio upstream — 0 audio tokens while idle. Keep the
      // last ~400 ms instead, so a wake can replay it and their first syllable is not lost. A voiced frame wakes the
      // call locally (unless the helper's VAD says this is silence/noise).
      if (!softSleep.shouldStreamAudio()) {
        bufferPreRoll(data);
        const rms = helperRms ?? frameLevel(data).rms;
        if (softSleep.isSleeping && rms > 0.02 && vadInfo.speech !== false) wake('local_speech');
        return;
      }
      // Anything buffered while Waking (a frame between the wake flush and the state machine settling) goes out
      // before this live frame, so the audio order is exactly what the microphone captured.
      if (preRoll.length) flushPreRoll();
      const gate = echoGateOn(); // dynamic: a function follows AEC state change to change mid-call
      if (gate && (speechId || now() < playEnd + 450)) {
        const bytes = b64Bytes(data); // cheap: no PCM decode just to zero-fill the mic
        if (bytes > 0) brain.pushAudio(Buffer.alloc(bytes).toString('base64'));
        loudMs = 0;
        return;
      }
      // AEC is active (or she isn't talking): send the real mic frames, so a barge-in can be heard by Gemini. The
      // call stats count only frames really sent (Sleeping/Waking and echo-gated frames are not audio we pay for).
      brain.pushAudio(data);
      const ms = frameMs(data);
      const rms = helperRms ?? frameLevel(data).rms;
      stats.ms += ms; stats.sq += rms * rms * ms; stats.peak = Math.max(stats.peak, rms);
      if (rms > 0.02 && vadInfo.speech !== false) noteActivity(); // a voiced frame keeps the call awake
      const ci = cutInCfg();
      if (!ci || !speechId || !vadAllows()) { loudMs = 0; return; }
      loudMs = rms >= ci.rms ? loudMs + ms : 0;
      if (loudMs < ci.holdMs) return;
      // He's talking over her: fade her out smoothly now; Gemini's `interrupted` follows and ends the turn.
      loudMs = 0; cutId = speechId; speechId = null; playEnd = 0;
      ui({ kind: 'speech', stop: true, fadeMs: 45 });
    },
    /** Pushes a picture into an open or connecting call, queueing until listening if still connecting (never opens a closed call). */
    pushImage(data, mimeType, opts = {}) {
      const passive = !!opts?.passive;
      if (brain && ready) {
        if (!passive) noteActivity();
        return brain.pushImage(data, mimeType);
      }
      if (!passive && (brain || opening)) pending.push([data, mimeType]);
    },
    /** A crop for the call: straight in when it is up, held until it is listening while it connects, and it opens a call when there is none. */
    async look(data, mimeType) {
      if (brain) noteActivity();
      pending.push([data, mimeType]);
      if (!brain && !opening) await this.toggle();
      if (brain && ready) for (const [d, m] of pending.splice(0)) brain.pushImage(d, m);
    },
    /** draw's speak() while the call is open: the line is said by her after the tool answers ('later'). */
    say: () => (brain ? 'later' : false),
    /**
     * draw's overlay messages while the call is open: a segment is held until her voice for it (true: held). The tool
     * is told it started, so it answers and she can say the lines.
     */
    holdDraw(m) {
      if (!brain || m?.kind !== 'agent' || m.e?.type !== 'draw') return false;
      const { id, seg } = m.e;
      if (!held.has(id)) held.set(id, { segs: [], answered: false, timer: null });
      held.get(id).segs.push(m);
      holdTimer(id);
      setImmediate(() => inkStarted(id, seg)); // after draw starts waiting for it
      return true;
    },
    /** Busy: a call is open and something is going on in it (she's talking or thinking, or a tool runs). */
    busy: () => !!brain && !brain.quiet(),
    /** Silent context for the open call (memory, routing): never starts a reply. False when there's no call. */
    note(text) { if (!brain) return false; brain.context(text); return true; },
    /** A background agent's news for the open call: spoken, so she tells them; false when there's no call. */
    news(text) { if (!brain) return false; brain.news(text); return true; },
  };
}

/**
 * Holding the highlight keys (⌃⌘) in Live (the voice helper's live_open): open the call right away, so she listens
 * while the circle is drawn. quiet runs first, to stop a Classic reply. An open call is left as it is (a hold never
 * hangs up). True: a call was opened.
 */
export async function openForHighlight(call, { quiet = () => {} } = {}) {
  if (call.open) { heldOpen.delete(call); return false; }
  heldOpen.add(call);
  quiet();
  await call.toggle();
  return true;
}

// The calls the latest highlight hold opened (openForHighlight), so a shortcut caught later hangs up only those.
const heldOpen = new WeakSet();

/**
 * The highlight hold was a shortcut after all (a slow ⌃⌘Q, a ⌃⌘-click; the voice helper's live_cancel): hang up the
 * call that hold opened, even while it's still connecting. A call that was already open is left alone. True: hung up.
 */
export function cancelHighlightOpen(call) {
  if (!heldOpen.has(call)) return false;
  heldOpen.delete(call);
  return call.hangUp('shortcut');
}

/**
 * A circle drawn with the highlight keys in a call (the voice helper's live_look): the circled shot goes in as a look, the
 * same as ⌃⌥A's crop, so it opens a call when there is none. prepare/read/remove: the file steps (sidekick passes
 * fitImage and node:fs); the file is the helper's temp shot and is removed either way. quiet: run before a call opens,
 * to stop a Classic reply still streaming or speaking. False: no area to look at.
 */
export async function lookAtArea(call, area, { prepare = async () => {}, read, remove = () => {}, quiet = () => {} }) {
  const file = area?.file;
  if (typeof file !== 'string' || !file) return false;
  try {
    if (!call.open) quiet(); // opening a call: stop a Classic reply first, the same as a tap of the talk chord
    await prepare(file);
    await call.look(await read(file), 'image/png');
    return true;
  } finally { remove(file); }
}
