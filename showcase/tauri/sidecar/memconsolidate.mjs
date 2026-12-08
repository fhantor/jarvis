// Decision-Layer (`noul`) gated fact consolidation and the rolling/episodic memory builders. All paths are bounded,
// redacted and deterministic offline; a decision layer only ever *refines* a local decision, never gates a crash.
import { createHash } from 'node:crypto';
import path from 'node:path';
import { REDACTION_MARKER, environmentSecrets, redactText } from '@kenkaiiii/gg-ai';

let secretList;
const redact = (s) => redactText(String(s ?? ''), { secrets: (secretList ??= environmentSecrets(process.env)) });
const SECRETISH = /\b(?:\d[ -]?){12,19}\b|\b(?:password|passcode|passphrase|pin code|api key|secret key|access token|2fa code|one-time code)\b/i;
// English word boundaries for the Latin cues; Bengali cues match directly (\b doesn't apply to non-Latin scripts).
const TEMPORAL = /\b(?:moved to|switched to|no longer|updated|now uses|changed to|started using|is now)\b|এখন|থাকি না|বদলে|পরিবর্তন|শুরু করেছি|ছেড়ে দিয়েছি|আগে\s*.*?\s*ছিলাম/i;
const KEEP_INSTRUCTIONS = 'Is this a genuinely new lasting user fact worth storing (not redundant or trivial)?';
const SUPERSEDES_INSTRUCTIONS = 'Does the new fact update, correct, or temporally supersede this existing fact?';
const CRITERIA = { true_description: 'a durable, non-redundant fact about the user', false_description: 'redundant, trivial, secret, or already known' };
const SUPERSEDE_CRITERIA = { true_description: 'the new fact updates, corrects, or temporally replaces the existing fact', false_description: 'both facts can remain true together or are unrelated' };

const textOf = (f) => String(typeof f === 'string' ? f : f?.text ?? f?.content ?? '');
const idOf = (f) => String(typeof f === 'string' ? '' : f?.id ?? '');
const redactBounded = (s, n) => redact(s).replace(/\s+/g, ' ').trim().slice(0, n);
// Preserve every script's letters/numbers and combining marks (Bengali vowel signs, hasanta, etc.) so two
// distinct non-Latin facts never collapse to the same empty signature and get dropped as duplicates.
const norm = (s) => textOf(s).toLowerCase().normalize('NFC').replace(/[^\p{L}\p{N}\p{M}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
const tokens = (s) => new Set(norm(s).split(/\s+/).filter(Boolean));
function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const w of a) if (b.has(w)) shared++;
  return shared / (a.size + b.size - shared);
}
const confidenceOf = (a) => {
  const c = Number(a?.confidence);
  if (Number.isFinite(c)) return Math.min(1, Math.max(0, c));
  const n = Number(a?.noul);
  if (!Number.isFinite(n)) return 0.5;
  return Math.max(n, 1 - n);
};

/**
 * Consolidate newly extracted facts against what's already known.
 * Returns { adds, supersedes, skipped, actions, usedDecision } and never throws.
 */
export async function consolidateFacts({ incoming = [], existing = [], decision = null, threshold = 0.55, now = Date.now() } = {}) {
  const out = { adds: [], supersedes: [], skipped: [], actions: [], usedDecision: false };
  try {
    const incomingList = Array.isArray(incoming) ? incoming : [];
    const existingList = Array.isArray(existing) ? existing : [];
    const cut = Number.isFinite(Number(threshold)) ? Number(threshold) : 0.55;
    for (const raw of incomingList) {
      const text = redact(typeof raw === 'string' ? raw : raw?.text ?? '').replace(/\s+/g, ' ').trim();
      const project = typeof raw === 'object' ? raw?.project : null;
      const kind = typeof raw === 'object' ? raw?.kind : null;
      if (text.length < 8 || text.includes(REDACTION_MARKER) || SECRETISH.test(text)) {
        out.skipped.push({ text, reason: 'redacted_or_trivial' });
        out.actions.push({ action: 'skip_redacted', text });
        continue;
      }
      const nt = tokens(text);
      let best = null, bestJ = 0;
      for (const e of existingList) {
        const j = jaccard(nt, tokens(textOf(e)));
        if (j > bestJ) { bestJ = j; best = e; }
      }
      const exact = existingList.find((e) => norm(e) === norm(text));
      const temporal = TEMPORAL.test(text);
      // An explicit replacement takes priority over the duplicate shortcut: the caller knows which fact this corrects.
      const explicit = typeof raw === 'object' && raw?.replaces ? String(raw.replaces) : null;
      if ((exact || bestJ >= 0.85) && !temporal && !explicit) {
        const existingId = idOf(exact ?? best);
        out.skipped.push({ text, reason: 'skip_duplicate', existingId });
        out.actions.push({ action: 'skip_duplicate', text, existingId });
        continue;
      }

      let keep = true, conf = 1, sup = false, used = false;
      if (decision && typeof decision.decide === 'function') {
        try {
          const questions = { keep: { type: 'noul', instructions: KEEP_INSTRUCTIONS, criteria: CRITERIA } };
          if (best && bestJ >= 0.2) questions.supersedes = { type: 'noul', instructions: SUPERSEDES_INSTRUCTIONS, criteria: SUPERSEDE_CRITERIA };
          const r = await decision.decide({
            input: { text: text.slice(0, 600), candidates: best ? [textOf(best).slice(0, 200)] : [] },
            questions,
          });
          if (r && !r.usedFallback && r.answers?.keep) {
            used = true;
            const k = r.answers.keep;
            keep = k.value === true || Number(k.noul) >= 0.5;
            conf = confidenceOf(k);
            const s = r.answers.supersedes;
            sup = !!s && (s.value === true || Number(s.noul) >= 0.5);
          }
        } catch { /* a decision failure is an offline local decision */ }
      }
      out.usedDecision ||= used;

      if (!keep || (used && conf < cut)) {
        out.skipped.push({ text, reason: 'skip_rejected' });
        out.actions.push({ action: 'skip_rejected', text });
        continue;
      }
      if (explicit || sup || (temporal && best && bestJ >= 0.25)) {
        const replaces = explicit || idOf(best) || textOf(best);
        out.supersedes.push({ text, replaces });
        out.actions.push({ action: 'supersede', text, replaces });
      } else {
        const add = { text, ...(project ? { project: String(project).slice(0, 120) } : {}), ...(kind ? { kind: String(kind).slice(0, 40) } : {}) };
        out.adds.push(add);
        out.actions.push({ action: 'add', text });
      }
    }
  } catch {
    return { adds: [], supersedes: [], skipped: [], actions: [], usedDecision: false };
  }
  return out;
}

const contentText = (m) => {
  const c = m?.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.filter((p) => p?.type === 'text').map((p) => p.text ?? '').join(' ');
  return '';
};
const lastIntentOf = (messages) => {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i]?.role === 'user' || list[i]?.role === 'User') return redactBounded(contentText(list[i]), 140);
  }
  return '';
};

/** Bounded rolling handoff for a resumed session: id, session, summary, open threads, workspace, createdAt. */
export function buildWorkingHandoff({ sessionId = '', summary = '', messages = [], activeAgents = [], commitments = [], workspace = '', now = Date.now() } = {}) {
  const threads = [];
  for (const a of (Array.isArray(activeAgents) ? activeAgents : []).slice(0, 4)) {
    threads.push(`agent ${idOf(a)} ${redactBounded(a?.title ?? '', 60)}: ${redactBounded(a?.state ?? 'working', 30)}`.replace(/\s+/g, ' ').trim());
  }
  for (const c of (Array.isArray(commitments) ? commitments : []).slice(0, 4)) {
    if (c?.done === true && !c?.due) continue;
    threads.push(`commitment: ${redactBounded(c?.text ?? c?.title ?? '', 80)}${c?.due ? ` due ${redactBounded(c.due, 30)}` : ''}`);
  }
  const intent = lastIntentOf(messages);
  if (intent) threads.push(`last intent: ${intent}`);
  const out = {
    id: '', sessionId: String(sessionId ?? '').slice(0, 80),
    summary: redactBounded(summary, 400),
    openThreads: threads.filter(Boolean).slice(0, 6).map((t) => t.slice(0, 140)),
    workspace: redactBounded(workspace, 160),
    createdAt: now,
  };
  out.id = `wh-${createHash('sha256').update([out.sessionId, out.summary, out.openThreads.join('|')].join('\0')).digest('hex').slice(0, 12)}`;
  // Hard bound: never hand a giant blob to the next session.
  while (JSON.stringify(out).length > 1200 && (out.summary.length > 20 || out.openThreads.length > 0)) {
    if (out.openThreads.length) out.openThreads.pop();
    else out.summary = out.summary.slice(0, Math.max(20, out.summary.length - 80));
  }
  out.summary = out.summary.slice(0, 400);
  return out;
}

/** Canonical episodic project state from the active workspace/window and the latest turn. */
export function extractEpisodeUpdate({ app = '', title = '', cwd = '', summary = '', messages = [], now = Date.now() } = {}) {
  const ws = redactBounded(cwd, 200);
  const parts = ws.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean);
  const project = parts.at(-1) || 'workspace';
  return {
    workspace: ws,
    project: redactBounded(project, 80),
    summary: redactBounded(summary, 240),
    state: { app: redactBounded(app, 80), title: redactBounded(title, 140), lastIntent: lastIntentOf(messages) },
    updatedAt: now,
  };
}

export const episodeProjectOf = (cwd) => path.basename(String(cwd ?? '').replace(/[\\/]+$/, '')) || 'workspace';
