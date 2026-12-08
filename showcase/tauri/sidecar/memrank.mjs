// Decision-Layer (`score`) re-ranking of hybrid memory candidates, plus a stable signature of the selected set so
// an unchanged top set never busts the prompt cache. Pure/offline fallbacks always produce a usable result.
import { createHash } from 'node:crypto';

const SCORE_LEVELS = ['low', 'medium', 'high'];
const SCORE_BATCH = 8; // decision.mjs's MAX_CANDIDATES: a score question batch never exceeds this.
const scoreInstructions = (f, idx) => `Rate how relevant Candidate [${idx + 1}] ("${textOf(f).slice(0, 120)}") is to the user's request: low = unrelated, medium = related, high = essential.`;

const textOf = (f) => String(typeof f === 'string' ? f : f?.text ?? f?.content ?? '').replace(/\s+/g, ' ').trim();
const idOf = (f) => String(typeof f === 'string' ? '' : f?.id ?? '');
const clamp = (n) => Math.min(1, Math.max(0, n));
const words = (s) => (String(s ?? '').toLowerCase().normalize('NFC').match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu) ?? [])
  .filter((w) => w.length >= 3 || /[^\x00-\x7f]/.test(w));

/** Deterministic digest of the *set* of selected memories, independent of their order or scores. */
export function sigOfMemory(items = []) {
  const canon = (Array.isArray(items) ? items : [])
    .map((f) => ({ id: idOf(f), text: textOf(f) }))
    .filter((x) => x.id || x.text)
    .sort((a, b) => (a.id === b.id ? a.text.localeCompare(b.text) : a.id.localeCompare(b.id)));
  return createHash('sha256').update(JSON.stringify(canon)).digest('hex').slice(0, 12);
}

/** Local prior: query word overlap blended with any score the retriever already supplied. */
function priorScore(query, f) {
  const raw = typeof f === 'object' && f !== null ? (f.score ?? f.relevance ?? f.prior) : undefined;
  const p = raw == null ? NaN : Number(raw);
  const supplied = Number.isFinite(p) ? clamp(p) : 0;
  const q = new Set(words(query)), t = new Set(words(textOf(f)));
  if (!q.size || !t.size) return supplied;
  let hit = 0;
  for (const w of q) if (t.has(w)) hit++;
  const overlap = hit / q.size;
  return clamp(0.7 * overlap + 0.3 * supplied);
}

/** decision.mjs's `score` is the probability-weighted expected level in [0, max] (max = 2), usually fractional. */
function decisionScore(a) {
  const raw = Number(a?.score ?? a?.value);
  if (!Number.isFinite(raw)) return null;
  return clamp(raw / Math.max(1, SCORE_LEVELS.length - 1));
}

export async function rerankMemories({ query = '', candidates = [], topK = 8, minK = 5, candidateCap = 20, decision = null, prevSig = null, scoreThreshold = 0.25 } = {}) {
  const list = Array.isArray(candidates) ? candidates : [];
  const capped = list.slice(0, Math.min(20, Math.max(15, Number(candidateCap) || 20)));
  const k = Math.min(capped.length, Math.max(1, Math.min(8, Number(topK) || 8)));
  const floor = Math.min(k, Math.max(1, Math.min(8, Number(minK) || 5)));
  const priors = capped.map((f) => priorScore(query, f));
  let scores = priors.slice();
  let usedDecision = false;

  try {
    if (decision && typeof decision.decide === 'function' && capped.length > 1 && String(query).trim()) {
      const batches = [];
      for (let offset = 0; offset < capped.length; offset += SCORE_BATCH) batches.push({ offset, batch: capped.slice(offset, offset + SCORE_BATCH) });
      // All batches run concurrently: one Decision timeout budget, never 3 sequential ones. A failed/fallback batch
      // keeps its priors without discarding the batches that did answer.
      const results = await Promise.all(batches.map(async ({ offset, batch }) => {
        try {
          const questions = {};
          batch.forEach((f, idx) => { questions[`c${idx}`] = { type: 'score', instructions: scoreInstructions(f, idx), criteria: SCORE_LEVELS }; });
          const r = await decision.decide({
            input: { text: String(query).slice(0, 900), candidates: batch.map((f, idx) => `[${idx + 1}] ${textOf(f).slice(0, 160)}`) },
            questions,
          });
          if (!r || r.usedFallback || !r.answers) return null;
          const mapped = new Map();
          batch.forEach((_, idx) => {
            const v = decisionScore(r.answers[`c${idx}`]);
            if (v !== null) mapped.set(offset + idx, v);
          });
          return mapped.size ? mapped : null;
        } catch {
          return null; // one bad batch never loses the others or the offline priors
        }
      }));
      const decScores = new Map();
      for (const m of results) if (m) for (const [i, v] of m) decScores.set(i, v);
      if (decScores.size) {
        scores = capped.map((_, i) => decScores.has(i) ? clamp(0.7 * decScores.get(i) + 0.3 * priors[i]) : priors[i]);
        usedDecision = true;
      }
    }
  } catch {
    scores = priors.slice(); // never let a decision failure lose the memory set
    usedDecision = false;
  }

  try {
    const ranked = capped
      .map((f, i) => ({ f, score: Number.isFinite(scores[i]) ? scores[i] : 0, i }))
      .sort((a, b) => b.score - a.score || a.i - b.i);
    const threshold = Number.isFinite(Number(scoreThreshold)) ? Number(scoreThreshold) : 0.25;
    const selected = ranked.filter((x) => x.score >= threshold).slice(0, k);
    for (const x of ranked) {
      if (selected.length >= floor || selected.length >= k) break;
      if (!selected.includes(x)) selected.push(x);
    }
    const facts = selected.map((x) => x.f);
    const sig = sigOfMemory(facts);
    return { facts, sig, prevSig, changed: sig !== prevSig, usedDecision, candidateCount: capped.length };
  } catch {
    const facts = capped.slice(0, floor);
    const sig = sigOfMemory(facts);
    return { facts, sig, prevSig, changed: sig !== prevSig, usedDecision: false, candidateCount: capped.length };
  }
}
