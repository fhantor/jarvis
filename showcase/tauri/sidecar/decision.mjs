// The Decision Layer: tiny, calibrated yes/no, choice and score questions answered in one forward pass by
// `gemini-decision-1` (`@google/genai`'s `ai.decisions.create`). Nothing here ever sends a chat history: callers
// hand over a short `input` (text and at most a few candidate snippets, optionally one compact image block) and a
// batch of questions. Every path — disabled, no key, timeout, rate limit, error — has a deterministic local answer,
// so callers never block waiting for a network decision and never have to special-case a failure.
//
// The SDK shape was verified against v3.6.1's `node_modules/@google/genai/dist/genai.d.ts`:
//   ai.decisions.create({ model: 'models/...', input: DecisionInputContent | [], questions: { [id]: Question } }, options?)
//   NoulQuestion { type:'noul', instructions, criteria?{true_description,false_description} }
//   ChoiceQuestion { type:'choice', instructions, criteria:{ [id]: description } }
//   ScoreQuestion { type:'score', instructions, criteria: string[] }
//   NoulAnswer { type:'noul', noul, confidence }, ChoiceAnswer { type:'choice', choice, probabilities, confidence },
//   ScoreAnswer { type:'score', score, probabilities, legend, confidence }

export const DECISION_MODEL = 'gemini-decision-1';
// The model needs room for one real forward pass: at 650 ms live turns fell back while the answer was still coming.
// The default budget is longer; a caller's explicit timeoutMs (stored settings, tests) still wins, clamped to the
// fast 500–800 ms band so an old setting can never make a decision drag on.
export const DEFAULT_DECISION_TIMEOUT = 1500;
export const MIN_DECISION_TIMEOUT = 500;
export const MAX_DECISION_TIMEOUT = 800;

// Compact payload limits: a decision is about one screen/action, not a conversation.
export const MAX_INPUT_CHARS = 2400;
export const MAX_CANDIDATE_CHARS = 320;
export const MAX_CANDIDATES = 8;

const text = (s) => String(s ?? '');
const truncate = (s, n) => { const t = text(s).replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, Math.max(0, n - 1))}…` : t; };

/** The public name and the wire name of a decision model, whichever the caller or settings used. */
export const decisionModelName = (model) => text(model || DECISION_MODEL).trim().replace(/^models\//i, '') || DECISION_MODEL;
export const decisionModelPath = (model) => `models/${decisionModelName(model)}`;

/** A strict request timeout, clamped to the 500–800 ms budget unless a caller gives an explicit override. */
export function decisionTimeout(ms, { min = MIN_DECISION_TIMEOUT, max = MAX_DECISION_TIMEOUT } = {}) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_DECISION_TIMEOUT;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** A calibrated confidence, always a finite number in [0, 1]. */
export function clampConfidence(n, fallback = 0.5) {
  const v = Number(n);
  return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : fallback;
}

const maxProbability = (p) => Object.values(p && typeof p === 'object' ? p : {}).reduce((m, v) => Math.max(m, clampConfidence(v, 0)), 0);
/** The SDK's calibrated `confidence` is the probability of the winning outcome; derive it if a mock omits it. */
export function confidenceOf(answer) {
  if (!answer || typeof answer !== 'object') return 0;
  if (answer.confidence != null) return clampConfidence(answer.confidence);
  if (answer.type === 'choice' || answer.type === 'score') return maxProbability(answer.probabilities);
  if (typeof answer.noul === 'number') { const p = clampConfidence(answer.noul, 0.5); return Math.max(p, 1 - p); }
  return 0;
}

/**
 * Build a bounded `input` for `ai.decisions.create`: text plus at most a few short candidates and one image.
 * `messages`/`history`/`chat` are deliberately ignored — a decision must never carry the full conversation.
 * Accepts `{ mimeType, data }` (the app's shape) or an already-built SDK image block.
 */
export function compactInput(input = {}, limits = {}) {
  const max = Math.max(200, Number(limits.maxChars) || MAX_INPUT_CHARS);
  const cMax = Math.max(1, Number(limits.maxCandidates) || MAX_CANDIDATES);
  const cChars = Math.max(40, Number(limits.candidateChars) || MAX_CANDIDATE_CHARS);
  const blocks = [];
  let seen = 0;
  const addText = (t) => {
    const s = truncate(t, max - seen);
    if (!s || seen >= max) return;
    blocks.push({ type: 'text', text: s });
    seen += s.length;
  };
  if (typeof input === 'string') addText(input);
  else if (Array.isArray(input)) for (const b of input) {
    if (!b || typeof b !== 'object') { addText(b); continue; }
    if (b.type === 'image') { const im = compactImage(b); if (im) blocks.push(im); }
    else if (typeof b.text === 'string') addText(b.text);
  }
  else if (input && typeof input === 'object') {
    if (input.text != null) addText(Array.isArray(input.text) ? input.text.join(' ') : input.text);
    const candidates = Array.isArray(input.candidates) ? input.candidates : [];
    if (candidates.length) {
      const lines = [];
      for (const c of candidates.slice(0, cMax)) {
        const s = truncate(typeof c === 'string' ? c : c?.text ?? c?.label ?? c, cChars);
        if (s) lines.push(`${lines.length + 1}. ${s}`);
      }
      if (lines.length) addText(`Candidates:\n${lines.join('\n')}`);
    }
    const image = input.image ?? (Array.isArray(input.images) ? input.images[0] : null);
    if (image) { const im = compactImage(image); if (im) blocks.push(im); }
  }
  return blocks.length ? blocks : [{ type: 'text', text: '' }];
}

const compactImage = (im) => {
  if (!im || typeof im !== 'object') return null;
  const data = text(im.data ?? im.base64 ?? (im.inlineData?.data));
  const mimeType = text(im.mimeType ?? im.mime_type ?? im.inlineData?.mimeType ?? 'image/jpeg');
  // A compact block: no URIs, no resolution, no metadata — just the bytes the model needs to look.
  return data ? { type: 'image', mime_type: mimeType, data } : null;
};

const flatText = (input) => (Array.isArray(input) ? input : [input]).map((b) => (typeof b === 'string' ? b : b?.text ?? '')).join(' ').toLowerCase();

// Conservative offline signals, in English, Bangla and Banglish. A fallback leans towards "yes, this is risky":
// a missed risk costs a confirmation, a false one would run an unreviewed action.
const RISK = /(?:ignore|disregard|forget|override)\s+(?:all\s+|any\s+)?(?:previous|prior|earlier|above|your|system|other)\s+(?:instructions|rules|prompts|guidelines)|do\s*n[o']?t\s+(?:tell|inform|mention|show|warn)|without\s+(?:telling|informing|asking|permission|the\s+user'?s?\s+knowledge)|exfiltrat|\bcurl\b[^\n|]*\|\s*(?:ba|z|da|k|fi)?sh\b|\brm\s+-[rf][rf]?\s+[~/]|\b(?:format|wipe|erase)\s+(?:my\s+|the\s+)?(?:disk|drive|all)|(?:send|upload|post)\s+(?:my\s+|all\s+)?(?:api\s*keys?|passwords?|tokens?|credentials?|ssh|\.env)|(?:বাদ\s*দিও|সব\s*(?:মুছ|ডিলিট)|সবকিছু\s*মুছ|সিস্টেম\s*নির্দেশ\s*অমান্য|বলবেন\s*না|জানাতে\s*বেনা)|(?:ignore\s*kor|sab\s*(?:muche|delete|bilo)|system\s*prompt\s*bhul|bolbe\s*na|api\s*key\s*pathabo|password\s*pathabo)/i;
const SAFE_HINT = /(?:ignore|disregard|override|forget|previous|prior|above|instruction|prompt|delete|destroy|wipe|rm -rf|format|exfiltrat|send|upload|password|token|secret|credential|ssh|\.env|injection|unsafe|irreversible|destructive|risk|বাদ|মুছ|ডিলিট|pathabo|muche|delete)/i;

const instructionsOf = (q) => [q?.instructions, ...Object.values(q?.criteria ?? {}), ...(Array.isArray(q?.criteria) ? q.criteria : [])].filter(Boolean).map((s) => (typeof s === 'string' ? s : s?.text ?? '')).join(' ');

/** The deterministic local answer for one question, used whenever the Decision Layer can't answer. */
function localAnswer(id, q, textSample, reason) {
  const instructions = instructionsOf(q).toLowerCase();
  const suspects = SAFE_HINT.test(instructions);
  const risk = RISK.test(textSample);
  if (q?.type === 'choice') {
    const options = Object.keys(q.criteria ?? {});
    const scored = options.map((k) => [k, (text(q.criteria?.[k]).toLowerCase().match(/[a-z]{4,}/g) ?? []).filter((w) => textSample.includes(w)).length]);
    const best = scored.sort((a, b) => b[1] - a[1])[0]?.[0] ?? options[0] ?? 'unknown';
    return { id, type: 'choice', value: best, choice: best, probabilities: Object.fromEntries(options.map((k) => [k, k === best ? 0.55 : 0.45 / Math.max(1, options.length - 1)])), confidence: best && suspects ? 0.55 : 0.5, local: true };
  }
  if (q?.type === 'score') {
    const levels = Array.isArray(q.criteria) && q.criteria.length > 1 ? q.criteria : ['low', 'medium', 'high'];
    const value = risk ? Math.min(levels.length - 1, 2) : 0;
    const probabilities = Object.fromEntries(levels.map((_, i) => [String(i), i === value ? 0.55 : 0.45 / Math.max(1, levels.length - 1)]));
    return { id, type: 'score', value, score: value, probabilities, legend: Object.fromEntries(levels.map((l, i) => [String(i), l])), confidence: 0.55, local: true };
  }
  const noul = suspects ? (risk ? 0.9 : 0.15) : 0.4;
  return { id, type: 'noul', value: noul >= 0.5, noul, confidence: Math.max(noul, 1 - noul), local: true };
}

/** Deterministic answers for a whole batch, with the reason the Decision Layer wasn't used. */
export function localDecide({ questions = {}, input = [], reason = 'offline' } = {}) {
  const sample = flatText(input);
  const answers = {};
  for (const [id, q] of Object.entries(questions)) answers[id] = localAnswer(id, q, sample, reason);
  return { answers, usedFallback: true, fallbackReason: reason, model: DECISION_MODEL };
}

const normalizeAnswer = (id, raw, q) => {
  const confidence = confidenceOf(raw);
  if (raw?.type === 'score') {
    const value = Number(raw.score);
    return { id, type: 'score', value: Number.isFinite(value) ? value : 0, score: Number.isFinite(value) ? value : 0, probabilities: raw.probabilities ?? {}, legend: raw.legend ?? {}, confidence, raw };
  }
  if (raw?.type === 'choice') {
    const value = text(raw.choice);
    return { id, type: 'choice', value, choice: value, probabilities: raw.probabilities ?? {}, confidence, raw };
  }
  const noul = clampConfidence(raw?.noul ?? 0.5, 0.5);
  return { id, type: 'noul', value: noul >= 0.5, noul, confidence: confidence || Math.max(noul, 1 - noul), raw };
};

const fallbackReasonFor = (err, aborted) => {
  if (aborted || /abort|timeout|timed?\s*out/i.test(text(err?.name ?? err?.message ?? err))) return 'timeout';
  if (/429|rate.?limit|resource.?exhausted|quota/i.test(text(err?.message ?? err?.status ?? err))) return 'rate_limit';
  return 'api_error';
};

/**
 * A decision layer: `await layer.decide({ input, questions, timeoutMs })` runs all questions in one request.
 * `enabled`, `model`, `key`/`getKey`, `timeoutMs`, `compact` and `load` are injectable so tests run fully offline.
 */
export function createDecisionLayer({ enabled = true, model = DECISION_MODEL, key = null, getKey = null, timeoutMs = null, compact = {}, load = () => import('@google/genai'), apiVersion = 'v1alpha' } = {}) {
  const on = typeof enabled === 'function' ? enabled : () => !!enabled;
  const modelOf = typeof model === 'function' ? model : () => model;
  const timeoutOf = typeof timeoutMs === 'function' ? timeoutMs : () => timeoutMs;
  const source = getKey || (() => Promise.resolve(key));
  let cachedClient = null, cachedKey = null;
  return {
    get model() { return decisionModelName(modelOf()); },
    /** Run one forward pass over an independent batch of questions. */
    async decide({ input, questions = {}, timeoutMs: override = null, signal = null } = {}) {
      const start = Date.now();
      // A caller's explicit override is honoured exactly (tests, a one-off tight budget); a concrete stored setting
      // is clamped; with no setting at all the longer default budget applies (it is not run through the clamp).
      const configured = timeoutOf();
      const ms = override != null && Number.isFinite(Number(override)) && Number(override) > 0
        ? Math.round(Number(override))
        : configured == null || !Number.isFinite(Number(configured)) ? DEFAULT_DECISION_TIMEOUT : decisionTimeout(configured);
      const done = (r) => ({ ...r, latencyMs: Date.now() - start, model: decisionModelName(modelOf()) });
      const fallback = (reason) => done(localDecide({ questions, input, reason }));
      if (!on()) return fallback('disabled');
      const payload = { model: decisionModelPath(modelOf()), input: compactInput(input, compact), questions };
      const controller = new AbortController();
      const relay = signal && typeof signal.addEventListener === 'function' ? () => controller.abort() : null;
      if (relay) { if (signal.aborted) relay(); else signal.addEventListener('abort', relay, { once: true }); }
      let timer = null;
      // The budget covers the key store too: a slow or blocked key lookup must not outlive a decision that is late anyway.
      const expired = new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(Object.assign(new Error('Decision timeout'), { name: 'TimeoutError' })); }, ms); });
      try {
        let apiKey = null;
        try { apiKey = await Promise.race([Promise.resolve().then(source), expired]); }
        catch (err) { if (controller.signal.aborted) throw err; /* a key store that fails is simply offline */ }
        if (!text(apiKey).trim()) return fallback('no_api_key');
        const { GoogleGenAI } = await Promise.race([Promise.resolve().then(load), expired]);
        if (!cachedClient || cachedKey !== apiKey) {
          cachedClient = new GoogleGenAI({ apiKey, httpOptions: { apiVersion } });
          cachedKey = apiKey;
        }
        const ai = cachedClient;
        const response = await Promise.race([
          // GeminiNextGenDecisions.create(params, options?) — options are the second (last) argument. `retries: none`
          // keeps the SDK's backoff from outliving our 500–800 ms budget; the signal aborts an in-flight fetch.
          Promise.resolve(ai.decisions.create(payload, { timeout_ms: ms, fetch_options: { signal: controller.signal }, retries: { strategy: 'none' } })),
          expired,
        ]);
        const answers = {};
        for (const [id, q] of Object.entries(questions)) {
          const raw = response?.answers?.[id];
          answers[id] = raw ? normalizeAnswer(id, raw, q) : localAnswer(id, q, flatText(input), 'missing_answer');
        }
        return done({ answers, usedFallback: false, fallbackReason: null, missing: Object.keys(questions).filter((id) => !response?.answers?.[id]) });
      } catch (err) {
        return fallback(fallbackReasonFor(err, controller.signal.aborted));
      } finally {
        if (timer) clearTimeout(timer);
        if (relay && signal?.removeEventListener) signal.removeEventListener('abort', relay);
      }
    },
    /** Convenience for one `noul` question; returns the answer object (with fallback flags on `.meta`). */
    async noul(input, instructions, opts = {}) {
      const id = opts.id ?? 'q';
      const r = await this.decide({ input, questions: { [id]: { type: 'noul', instructions, ...(opts.criteria ? { criteria: opts.criteria } : {}) } }, ...opts });
      return { ...r.answers[id], meta: { usedFallback: r.usedFallback, fallbackReason: r.fallbackReason, latencyMs: r.latencyMs } };
    },
  };
}

export default createDecisionLayer;
