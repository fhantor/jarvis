// Phase 7: explicit correction-to-rule learning with bounded, redacted and atomic persistence.
import fs from 'node:fs';
import path from 'node:path';
import { REDACTION_MARKER, environmentSecrets, redactText } from '@kenkaiiii/gg-ai';

const MAX_LESSONS = 40;
const MAX_RULE_LEN = 220;
const MAX_FILE_BYTES = 32 * 1024;
const MAX_PROMPT_LESSONS = 12;
const SCOPES = new Set(['global', 'browser', 'coding', 'voice']);
const SECRETISH = /\b(?:\d[ -]?){12,19}\b|\b(?:password|passcode|passphrase|pin code|api key|secret key|access token|2fa code|one-time code)\b/i;
const CORRECTION_CUE = /(?:পরেরবার|মনে রাখিস|মনে রেখো|এভাবে করিস না|আগে জিজ্ঞেস|remember to|next time|from now on|never do|always ask|don't do that again|stop doing)/i;

const clone = (value) => JSON.parse(JSON.stringify(value));
const cleanRule = (rule) => String(rule ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_RULE_LEN);
const normalize = (rule) => cleanRule(rule).toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
const tokens = (rule) => new Set(normalize(rule).split(' ').filter(Boolean));
function jaccard(a, b) {
  const left = tokens(a), right = tokens(b);
  if (!left.size || !right.size) return 0;
  let intersection = 0;
  for (const token of left) if (right.has(token)) intersection++;
  return intersection / (left.size + right.size - intersection);
}

export function createPlaybook({ file, log = () => {} } = {}) {
  if (!file) throw new Error('Playbook file path is required.');
  const target = path.resolve(String(file));
  const secrets = environmentSecrets(process.env);
  let state = { version: 1, lessons: [] };
  let degraded = false;
  let loggedDegraded = false;
  let seq = 0;

  const warn = (message, extra = {}) => { try { log(message, extra); } catch {} };
  const reportDegraded = (message, extra = {}) => {
    degraded = true;
    if (!loggedDegraded) { loggedDegraded = true; warn(message, extra); }
  };

  function validateLesson(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const rule = cleanRule(raw.rule);
    if (rule.length < 8 || rule.length > MAX_RULE_LEN) return null;
    return {
      id: String(raw.id || `lsn_${Date.now().toString(36)}_${++seq}`).slice(0, 80),
      rule,
      scope: SCOPES.has(raw.scope) ? raw.scope : 'global',
      source: String(raw.source || 'explicit_correction').slice(0, 40),
      hits: Math.max(1, Math.min(9999, Number(raw.hits) || 1)),
      createdAt: String(raw.createdAt || new Date().toISOString()),
      updatedAt: String(raw.updatedAt || raw.createdAt || new Date().toISOString()),
    };
  }

  function load() {
    if (!fs.existsSync(target)) return;
    try {
      if (fs.statSync(target).size > MAX_FILE_BYTES) throw new Error('playbook exceeds size cap');
      const raw = JSON.parse(fs.readFileSync(target, 'utf8'));
      const source = Array.isArray(raw) ? raw : raw?.lessons;
      if (!Array.isArray(source)) throw new Error('invalid playbook schema');
      state = { version: 1, lessons: source.map(validateLesson).filter(Boolean).slice(-MAX_LESSONS) };
    } catch (error) {
      try { fs.renameSync(target, `${target}.corrupt.${Date.now()}`); } catch {}
      state = { version: 1, lessons: [] };
      warn('playbook corrupt; starting clean', { error: String(error?.message ?? error).slice(0, 160) });
    }
  }

  function capLessons() {
    state.lessons.sort((a, b) => b.hits - a.hits || Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    if (state.lessons.length > MAX_LESSONS) state.lessons = state.lessons.slice(0, MAX_LESSONS);
  }

  function serialized() { capLessons(); return JSON.stringify(state, null, 2); }

  function save() {
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      let text = serialized();
      while (Buffer.byteLength(text) > MAX_FILE_BYTES && state.lessons.length) {
        state.lessons.pop();
        text = serialized();
      }
      if (Buffer.byteLength(text) > MAX_FILE_BYTES) throw Object.assign(new Error('playbook exceeds size cap'), { code: 'ENOSPC' });
      const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
      const fd = fs.openSync(tmp, 'w', 0o600);
      try { fs.writeFileSync(fd, text, 'utf8'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      try { fs.renameSync(tmp, target); }
      catch {
        try { fs.rmSync(target, { force: true }); } catch {}
        fs.renameSync(tmp, target);
      }
      if (process.platform !== 'win32') fs.chmodSync(target, 0o600);
      degraded = false;
      return { ok: true };
    } catch (error) {
      reportDegraded('playbook storage unavailable', { code: error?.code ?? null });
      return { ok: false, degraded: true, error: String(error?.message ?? error) };
    }
  }

  function safeRule(rule) {
    const clean = cleanRule(rule);
    if (clean.length < 8) return { ok: false, reason: 'too_short' };
    let redacted;
    try { redacted = redactText(clean, { secrets }); } catch { redacted = clean; }
    if (redacted !== clean || redacted.includes(REDACTION_MARKER) || SECRETISH.test(clean)) return { ok: false, reason: 'secret_rejected' };
    return { ok: true, rule: clean };
  }

  function addLesson({ rule, scope = 'global', source = 'explicit_correction' } = {}) {
    const safe = safeRule(rule);
    if (!safe.ok) return { saved: false, ok: false, reason: safe.reason };
    const existing = state.lessons.find((lesson) => normalize(lesson.rule) === normalize(safe.rule) || jaccard(lesson.rule, safe.rule) >= 0.85);
    if (existing) {
      existing.hits++;
      existing.updatedAt = new Date().toISOString();
      const stored = save();
      return { saved: stored.ok, ok: stored.ok, lesson: clone(existing), deduplicated: true, ...(stored.ok ? {} : { degraded: true }) };
    }
    const now = new Date().toISOString();
    const lesson = validateLesson({ id: `lsn_${Date.now().toString(36)}_${++seq}`, rule: safe.rule, scope, source, hits: 1, createdAt: now, updatedAt: now });
    if (!lesson) return { saved: false, ok: false, reason: 'invalid_lesson' };
    state.lessons.push(lesson);
    capLessons();
    const stored = save();
    return { saved: stored.ok, ok: stored.ok, lesson: clone(lesson), ...(stored.ok ? {} : { degraded: true }) };
  }

  function removeLesson(id) {
    const before = state.lessons.length;
    state.lessons = state.lessons.filter((lesson) => lesson.id !== String(id));
    if (state.lessons.length === before) return { ok: false, removed: false };
    const stored = save();
    return { ok: stored.ok, removed: true, ...(stored.ok ? {} : { degraded: true }) };
  }

  function listLessons() { return clone(state.lessons); }

  function formatForPrompt(limit = MAX_PROMPT_LESSONS) {
    const recent = [...state.lessons].sort((a, b) => b.hits - a.hits || Date.parse(b.updatedAt) - Date.parse(a.updatedAt)).slice(0, Math.max(1, Math.min(MAX_PROMPT_LESSONS, Number(limit) || MAX_PROMPT_LESSONS)));
    if (!recent.length) return 'None yet.';
    return recent.map((lesson, index) => `${index + 1}. [${lesson.scope}] ${lesson.rule}`).join('\n');
  }

  function maybeLearnFromTurn({ userUtterance = '', modelLearnTags = [] } = {}) {
    if (!CORRECTION_CUE.test(String(userUtterance))) return { saved: [], ignored: Array.isArray(modelLearnTags) ? modelLearnTags.length : 0, reason: 'no_user_correction_cue' };
    const saved = [], rejected = [];
    for (const tag of Array.isArray(modelLearnTags) ? modelLearnTags : []) {
      const lesson = typeof tag === 'string' ? { rule: tag } : tag;
      const result = addLesson({ rule: lesson?.rule, scope: lesson?.scope ?? lesson?.category ?? 'global', source: 'explicit_correction' });
      if (result.saved) saved.push(result.lesson); else rejected.push(result.reason ?? 'rejected');
    }
    return { saved, rejected };
  }

  load();
  return { addLesson, removeLesson, listLessons, formatForPrompt, maybeLearnFromTurn, isDegraded: () => degraded };
}

export default createPlaybook;
