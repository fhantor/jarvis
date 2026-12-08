// Ambient gating: decide whether overheard words are a request to Jarvis, and whether an idle screen is worth a
// vision capture. Both use the Phase 0 decision layer's compact `noul` question (500–800 ms budget) and fall back to
// conservative local rules when the layer is disabled, offline or timed out. No chat history is ever sent.

const clip = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n)}…` : t; };
const confidenceOf = (a) => { const v = Number(a?.confidence); return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0; };
const thresholdOf = (n, fallback) => { const v = Number(n); return Number.isFinite(v) && v >= 0 && v <= 1 ? v : fallback; };

// Clear direct address in English, Bangla and Banglish: the offline fallback must not drop these.
const DIRECT = /(?:^|\b)(?:hey\s+)?jarvis\b|\byou\b|please|can you|could you|would you|tell me|give me|what(?:'s| is| are)?|why|how|when|where|who|open|close|set|play|find|search|remind|remember|note|stop|cancel|start|show me|take a|write|send|call|check|make|add|delete|read|go to|hello|hi\b|(?:বলুন|বলো|বল|জার্ভিস|দাও|দিন|করুন|করো|দেখাও|খুলুন|খুল|বন্ধ|যাও|কেমন|কী|কি|কেন|কখন|কোথায়|চাই|দরকার|eor|korun|koro|dao|din|bolun|bolo|could you)/i;
// Obvious background chatter: television, a different person, music/lyrics, self-muttering.
const AMBIENT = /(?:\b(?:tv|television|background|someone else|another person|the news|podcast|music|lyrics|radio|conversation next door|crowd|traffic)\b|\bhe said\b|\bshe said\b|\bthey are talking\b|(?:টিভি|রেডিও|গান|আন্য|অন্য\s*জন|পেছনে\s*কথা|বাইরে\s*কথা)|(?:tv|radio|gan|onno|pechone) kotha)/i;

export const AMBIENT_QUESTIONS = {
  speech: 'Is this line addressed to Jarvis as a request, rather than ambient speech from a TV, another person, music or someone talking to themselves?',
  vision: 'Would a vision capture of this screen right now help Jarvis answer something, or is this an idle background frame with nothing new or relevant?',
};

/**
 * createAmbientGate: one decision-backed check per overheard line or periodic screen frame.
 * `decision` is a Phase 0 layer with `.noul(input, instructions, opts)`; null means local rules only.
 */
export function createAmbientGate({ decision = null, speechThreshold = 0.65, visionThreshold = 0.65, enabled = true, cooldownMs = 20_000 } = {}) {
  const speakMin = thresholdOf(speechThreshold, 0.65), lookMin = thresholdOf(visionThreshold, 0.65);
  const coolMs = Number.isFinite(Number(cooldownMs)) && Number(cooldownMs) >= 0 ? Number(cooldownMs) : 20_000;
  let lastVisionCheck = -Infinity; // timestamp of the last ambient vision decision (state lives for the sidecar's life)
  const AMBIENT_REASON = /idle_frame|periodic|screen_poll|idle|background/i;

  async function ask(input, question, criteria) {
    if (!decision || typeof decision.noul !== 'function') return null;
    try { return await decision.noul(input, question, { criteria }); }
    catch { return null; }
  }

  async function shouldRespond({ transcript = '', source = 'voice', wakeWordUsed = false, inCall = false, app = '' } = {}) {
    if (wakeWordUsed || !enabled) return { respond: true, confidence: 1, reason: 'wake_or_unfiltered', usedFallback: false };
    const text = String(transcript ?? '').trim();
    if (!text) return { respond: false, confidence: 1, reason: 'empty', usedFallback: true };

    const a = await ask(
      { text: clip(`${source}${app ? ` in ${app}` : ''}${inCall ? ' (already in a call)' : ''}: ${text}`, 700) },
      AMBIENT_QUESTIONS.speech,
      { true_description: 'yes, directed at Jarvis', false_description: 'no, background speech' },
    );
    if (!a) {
      // Offline: keep clear direct commands, filter obvious background chatter; when unsure, keep it.
      const direct = DIRECT.test(text), ambient = AMBIENT.test(text);
      const respond = direct && !ambient;
      return { respond, confidence: respond ? 0.9 : 0.2, reason: respond ? 'fallback_direct' : 'fallback_ambient', usedFallback: true };
    }
    const conf = confidenceOf(a), usedFallback = !!a.meta?.usedFallback;
    let respond = !!a.value && conf >= speakMin;
    // A conservative offline answer to a directly addressed line is still worth hearing.
    if (!respond && usedFallback && DIRECT.test(text) && !AMBIENT.test(text) && conf >= 0.5) respond = true;
    return { respond, confidence: conf, reason: respond ? 'directed' : (a.value ? 'low_confidence' : 'ambient'), usedFallback };
  }

  /**
   * Ambient/idle frames are gated, not captured blindly. An explicit user capture (a circled area) and a running
   * task bypass the gate; an unchanged idle frame inside the cooldown is skipped without a model call; every due or
   * changed frame is put to one compact decision.noul question.
   */
  async function shouldInspectVision({ reason = 'periodic', changed = false, app = '', hasActiveTask = false, userInitiated = false, now = Date.now() } = {}) {
    const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
    if (userInitiated) return { inspect: true, respond: true, confidence: 1, reason: 'user_initiated', usedFallback: false };
    if (hasActiveTask) return { inspect: true, respond: true, confidence: 1, reason: 'active_task', usedFallback: false };
    if (!enabled) return { inspect: true, respond: true, confidence: 1, reason: 'unfiltered', usedFallback: false };
    const ambient = AMBIENT_REASON.test(String(reason));
    if (ambient && !changed && at - lastVisionCheck < coolMs) {
      return { inspect: false, respond: false, confidence: 1, reason: 'unchanged_idle', usedFallback: true };
    }
    lastVisionCheck = at; // one decision per due frame, then throttle unchanged frames
    if (!decision || typeof decision.noul !== 'function') {
      const inspect = changed || /user|request|explicit|after_action|look/i.test(String(reason));
      return { inspect, respond: inspect, confidence: inspect ? 0.9 : 0.2, reason: inspect ? 'fallback_changed' : 'fallback_idle', usedFallback: true };
    }
    const a = await ask(
      { text: clip(`${reason}${app ? ` in ${app}` : ''}; screen ${changed ? 'changed' : 'unchanged'} since the last look`, 400) },
      AMBIENT_QUESTIONS.vision,
      { true_description: 'yes, capture it', false_description: 'no, idle frame' },
    );
    if (!a) return { inspect: false, respond: false, confidence: 1, reason: 'decision_unavailable', usedFallback: true };
    const conf = confidenceOf(a);
    const inspect = !!a.value && conf >= lookMin;
    return { inspect, respond: inspect, confidence: conf, reason: inspect ? 'relevant' : (a.value ? 'low_confidence' : 'idle'), usedFallback: !!a.meta?.usedFallback };
  }

  /** Stateful idle-frame poll for sidekick.mjs: same gate, fixed idle_frame reason, injectable clock. */
  const pollVision = ({ changed = false, app = '', hasActiveTask = false, now = Date.now() } = {}) =>
    shouldInspectVision({ reason: 'idle_frame', changed, app, hasActiveTask, userInitiated: false, now });

  return {
    shouldRespond,
    shouldInspectVision,
    pollVision,
    get enabled() { return !!enabled; },
    get speechThreshold() { return speakMin; },
    get visionThreshold() { return lookMin; },
    get cooldownMs() { return coolMs; },
  };
}

/** Convenience for callers that want one decision without holding a gate instance. */
export const shouldInspectVision = (args = {}, opts = {}) => createAmbientGate(opts).shouldInspectVision(args);

export default createAmbientGate;
