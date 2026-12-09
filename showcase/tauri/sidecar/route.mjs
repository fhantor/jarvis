// Hybrid models: a fast default model for chatting, and other models, picked by the user, for heavier jobs.
// This file decides what kind of job a request is (jobKinds, by words, like wantsAgent in agents.mjs: no extra model
// call, so it costs nothing and adds no delay) and which model that kind should run on (pickHeavy). The turn itself
// switches in sidekick.mjs. A wrong guess is cheap either way: a heavy job on the default model is how it always
// worked, and a light one on a strong model only costs a little more.
import { wantsAgent } from './agents.mjs';
import { resolveEffort } from './effort.mjs';

// The kinds of job, in the order they're checked: the first with a model set (and runnable) wins. Computer use first
// (clicking needs the strongest model), then code, background agents, drawing and web research.
export const JOB_KINDS = [
  { kind: 'computer', label: 'Computer use' },
  { kind: 'code', label: 'Coding and commands' },
  { kind: 'agents', label: 'Background agents' },
  { kind: 'draw', label: 'Drawing' },
  { kind: 'web', label: 'Web research' },
];
export const KINDS = JOB_KINDS.map((j) => j.kind);

// Phase 3: where a turn runs and how hard the model thinks. Both are plain words so a decision batch can pick one.
export const ROUTE_MODES = ['live_direct', 'gui_executor', 'subagent_maker', 'subagent_researcher', 'subagent_organizer', 'subagent_operator'];
export const EFFORT_LEVELS = ['low', 'medium', 'high'];

// Words that say what a request is about. Specific on purpose: a miss falls back to the default model, as before.
export const JOB_PATTERNS = {
  computer: [
    /\b(click|double.?click|right.?click|scroll|drag|focus|switch\s+to)\b/i,
    /\b(type|enter|paste|fill)\b[^.?!]{0,30}\b(into|in the|on the|in this|on this)\b/i,
    /\b(open|launch|switch to|quit|close|focus)\s+(?:the\s+|my\s+)?[\w .]{0,25}\b(app|application|window|tab|browser|finder|safari|chrome|brave|edge|msedge|firefox|excel|word|powerpoint|photoshop|figma|slack|mail|messages|notes|xcode|terminal|spotify|zoom|obsidian|notion|calendar|vscode|vs\s*code|explorer|system settings|preferences)\b/i,
    /\b(on|in|at) my (screen|desktop|mac|computer)\b|\bscreenshot\b|\blook at (this|my|the) (window|screen|page|tab)\b|\b(control|use|take over) my (mac|computer|screen)\b/i,
    /\b(brave|chrome|edge|youtube|twitter|x\.com|reddit|comments?|replies|posts?)\b[^.?!]{0,40}\b(read|scroll|open|check|look|switch|tab)\b/i,
    /(?:ক্লিক|স্ক্রল|টাইপ|পেস্ট|ফোকাস|খোল|খুল|দেখ[াও]?|পড়[ো]?|ব্রাউজার|ক্রোম|ব্রেভ|এজ|ট্যাব|উইন্ডো|অ্যাপ|স্ক্রিন|পোস্ট|কমেন্ট|রিপ্লাই|ভিডিও|সার্চ রেজাল্ট)/u,
    /\b(kholo|khulo|dekho|poro|scroll\s*kor|click\s*kor|app\s*khul|tab\s*switch|browser\s*dekho)\b/i,
  ],
  code: [
    /\b(write|create|make|build|edit|fix|debug|refactor|rewrite|implement|add|change|update)\b[^.?!]{0,50}\b(code|script|function|program|app|website|web ?page|file|bug|class|component|tests?|endpoint|api|feature|repo|module|query|css|html|sql|regex|config)\b/i,
    /\b(run|execute)\s+(?:the\s+|my\s+|this\s+|a\s+)?(?:\w+\s+)?(?:command|script|tests?|build|code|program)\b/i,
    /\b(stack ?trace|traceback|syntax error|compile error|segfault|npm|pnpm|yarn|pip|brew install|cargo|git|docker|kubectl|python|typescript|javascript|swift|rust|golang|json|yaml|dockerfile|makefile|bash|zsh|ssh|curl|sudo|chmod)\b/i,
    /\b(rename|move|delete|organi[sz]e|sort|tidy|clean up|zip|unzip|copy)\b[^.?!]{0,40}\b(files?|folders?|downloads|directory|directories)\b/i,
    /(?:কোড|স্ক্রিপ্ট|বাগ|ফাইল|ফোল্ডার|কমান্ড|টার্মিনাল|রিফ্যাক্টর|টেস্ট|ডাটাবেস|বিল্ড|ফাংশন)/u,
    /\b(code\s*likho|fix\s*koro|bug\s*fix|file\s*banao|command\s*chalao)\b/i,
  ],
  draw: [
    /\b(draw|diagram|sketch|flow ?chart|mind ?map|infographic|timeline|bar chart|pie chart|line graph|illustrate|visuali[sz]e|plot)\b/i,
    /(?:ডায়াগ্রাম|ফ্লোচার্ট|মাইন্ডম্যাপ|গ্রাফ|চার্ট|এঁকে|আঁক[ো]?|ভিজ্যুয়ালাইজ)/u,
    /\b(diagram\s*ako|flowchart\s*banao|eke\s*dekhao)\b/i,
  ],
  web: [
    /\b(search the (web|internet)|search online|look (it|this|that) up|google (it|this|that|for)|browse the web|find out online)\b/i,
    /\b(latest|current|today'?s|recent|newest)\b[^.?!]{0,30}\b(news|price|prices|version|release|score|scores|update|updates)\b/i,
    /\b(research|compare)\b[^.?!]{0,60}\b(online|web|prices?|reviews?|options|sources|articles?|products?)\b/i,
    /(?:সার্চ|অনলাইনে|রিসার্চ|তুলনা|খুঁজে বের কর|নিউজ|আপডেট)/u,
    /\b(google\s*koro|search\s*koro|khuje\s*ber\s*koro)\b/i,
  ],
};

// Thanks, yes, ok…: never a reason to stay on (or switch to) a heavy model.
const CHITCHAT = /^\s*(thanks?( you)?|thx|ok(ay)?|cool|nice|great|got it|perfect|awesome|yes|yep|yeah|no|nope|sure|stop|never ?mind|good|hi|hello|hey)\b[\s.!?]*$/i;
export const isChitchat = (text) => CHITCHAT.test(String(text ?? ''));

/** The kinds of job a request looks like, in JOB_KINDS order. System lines ("(Reminder…)") and chit-chat are none. */
export function jobKinds(text, { agentCheck = wantsAgent } = {}) {
  const t = String(text ?? '').trim();
  if (!t || t.startsWith('(') || isChitchat(t)) return [];
  const out = [];
  for (const { kind } of JOB_KINDS) {
    if (kind === 'agents' ? agentCheck(t) : JOB_PATTERNS[kind].some((re) => re.test(t))) out.push(kind);
  }
  return out;
}

// The tools that mean a job of that kind is under way (so a follow-up shortly after stays on the same model).
const TOOL_KIND = {
  act_in_app: 'computer', read_window: 'computer', list_windows: 'computer', take_screenshot: 'computer', read_browser_page: 'computer', focus_app: 'computer',
  write_file: 'code', run_command: 'code',
  send_agent: 'agents', draw: 'draw', web_search: 'web', web_fetch: 'web',
};
export const kindOfTool = (name) => TOOL_KIND[name] ?? null;

/** 'anthropic:claude-opus-5-5' → { provider, model, spec }; '' or junk → null. Model ids may contain colons. */
export function parseSpec(spec) {
  const s = String(spec ?? '').trim(), i = s.indexOf(':');
  if (i <= 0 || i === s.length - 1) return null;
  return { provider: s.slice(0, i), model: s.slice(i + 1), spec: s };
}

/** The first of `kinds` that has a model set in `heavy` ({ kind: 'provider:model' }) which canRun(provider, model). */
export function pickHeavy(kinds, heavy, canRun) {
  for (const kind of kinds) {
    const h = parseSpec(heavy?.[kind]);
    if (h && canRun(h.provider, h.model)) return { kind, ...h };
  }
  return null;
}

/** Is any job set to its own model? */
export const hybridOn = (heavy) => KINDS.some((k) => !!parseSpec(heavy?.[k]));

// ---------- naming a model in their own words ----------
// "use Opus for this", "hand it off to Gemini", "ask Luna": the user picks the model for a job that isn't in the list
// (or overrides the list). Models come in as candidates ({ provider, id, name }: the ones that can run now), so only a
// model they can actually use is ever picked. Each model is known by the words in its name ("haiku", "luna"), each
// platform by its own ("claude", "chatgpt", "gemini"); a platform alone means its default model.
const PROVIDER_WORDS = {
  anthropic: ['claude', 'anthropic'], openai: ['openai', 'chatgpt', 'gpt'], gemini: ['gemini', 'google'], 'gemini-api': ['gemini'],
  xai: ['grok', 'xai'], moonshot: ['kimi', 'moonshot'], 'kimi-code': ['kimi'], glm: ['glm', 'zhipu'], minimax: ['minimax'],
  xiaomi: ['mimo', 'xiaomi'], 'xiaomi-credits': ['mimo'], deepseek: ['deepseek'], sakana: ['fugu', 'sakana'], openrouter: ['openrouter'],
};
// Words in model names that say nothing about which model it is.
const GENERIC = new Set(['claude', 'gpt', 'model', 'models', 'fast', 'preview', 'code', 'the', 'and', 'pro', 'max', 'ultra', 'plus', 'mini', 'lite', 'flash', 'high', 'speed', 'highspeed', 'ultraspeed', 'latest', 'new', 'turbo', 'free', 'instruct', 'chat']);
// Before the name: they're handing something over. After it: they mean the product, not the model.
const HANDOVER = /\b(use|using|with|via|ask|have|let|hand|handoff|hand-off|pass|give|send|switch|route|delegate|go with|try|run it on|do it on)\b/i;
const NOT_THE_MODEL = /^\W{0,3}(api|apis|sdk|key|keys|library|package|docs?|documentation|endpoint|client|credits?|pricing|price|plan|cli|account|code|app|website)\b/i;
const esc = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const wordsOf = (s) => String(s ?? '').toLowerCase().split(/[^a-z0-9.]+/).filter((w) => w.length >= 3 && !/^[\d.]+$/.test(w) && !GENERIC.has(w));

function resolve(word, text, cands, defaults, byWord) {
  const provs = Object.entries(PROVIDER_WORDS).filter(([, ws]) => ws.includes(word)).map(([p]) => p);
  let set = provs.length ? cands.filter((c) => provs.includes(c.provider)) : (byWord.get(word) ?? []);
  if (!set.length) return null;
  const low = text.toLowerCase();
  const exact = set.find((c) => low.includes(String(c.name ?? '').toLowerCase()) || low.includes(String(c.id).toLowerCase()));
  if (exact) return exact;
  if (set.length === 1) return set[0];
  return set.find((c) => c.id === defaults?.[c.provider]) ?? [...set].sort((a, b) => a.id.length - b.id.length)[0];
}

function index(cands) {
  const byWord = new Map();
  for (const c of cands) for (const w of new Set([...wordsOf(c.name), ...wordsOf(c.id)])) byWord.set(w, [...(byWord.get(w) ?? []), c]);
  const words = new Set([...byWord.keys(), ...Object.values(PROVIDER_WORDS).flat().filter((w) => cands.some((c) => (PROVIDER_WORDS[c.provider] ?? []).includes(w)))]);
  return { byWord, words };
}

/** The model they asked for in this request, or null: { provider, model, spec, name }. A word must follow a hand-over
 *  verb ("use", "ask", "hand it to"…) closely, and not be the product ("the Gemini API"). */
export function findModelMention(text, candidates, defaults = {}) {
  const t = String(text ?? '');
  if (!t || t.startsWith('(') || !candidates?.length) return null;
  const { byWord, words } = index(candidates);
  if (!words.size) return null;
  const re = new RegExp(`\\b(${[...words].map(esc).join('|')})\\b`, 'gi');
  for (const m of t.matchAll(re)) {
    const before = t.slice(Math.max(0, m.index - 36), m.index), after = t.slice(m.index + m[0].length, m.index + m[0].length + 24);
    if (!HANDOVER.test(before) || NOT_THE_MODEL.test(after)) continue;
    const c = resolve(m[0].toLowerCase(), t, candidates, defaults, byWord);
    if (c) return { provider: c.provider, model: c.id, spec: `${c.provider}:${c.id}`, name: c.name ?? c.id };
  }
  return null;
}

/** A model by what they called it ("gemini", "Claude Opus 5.5", or 'provider:model'): for send_agent's model argument. */
export function findModelByName(name, candidates, defaults = {}) {
  const n = String(name ?? '').trim();
  if (!n || !candidates?.length) return null;
  const spec = parseSpec(n);
  const direct = spec && candidates.find((c) => c.provider === spec.provider && c.id === spec.model);
  if (direct) return { provider: direct.provider, model: direct.id, spec: spec.spec, name: direct.name ?? direct.id };
  const { byWord, words } = index(candidates);
  const low = n.toLowerCase();
  for (const w of low.split(/[^a-z0-9.]+/)) {
    if (!words.has(w)) continue;
    const c = resolve(w, n, candidates, defaults, byWord);
    if (c) return { provider: c.provider, model: c.id, spec: `${c.provider}:${c.id}`, name: c.name ?? c.id };
  }
  return null;
}

// ---------- decision-driven routing (Phase 3) ----------
// Everything here is local and synchronous unless a decision layer is explicitly supplied: a wrong guess is cheap,
// and a decision call is only made for a real request (never chit-chat or a system note).
const clipText = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n)}…` : t; };
const clamp = (n) => { const v = Number(n); return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0; };
const COMPLEX = /\b(explain|compare|analy[sz]e|reason|derive|calculate|work out|step by step|pros and cons|difference|trade.?offs?|strategy|plan|design|architect|debug|refactor)\b|\?[^?]*\?|\bwhy\b|(?:ব্যাখ্যা|বিশ্লেষণ|তুলনা|ধাপে ধাপে|পরিকল্পনা|ডিবাগ|কেন)/iu;
const DEEP_RESEARCH_CUE = /\b(deep research|compare|comparison|report|multiple sources?|thoroughly|in detail|investigate|in-depth|background)\b|(?:তুলনা|রিপোর্ট|গভীরভাবে|বিস্তারিত\s*রিসার্চ|ব্যাকগ্রাউন্ডে|একাধিক)/iu;
const INFO_CUE = /\b(tell me (about|more)|can you see (this|that|the)|do you see (this|that|the)|what do you think|what(?:'s| is) (this|happening|going on)|summarize|overview|details? on)\b|(?:দেখতে\s*পাচ্ছ[ো]?|পোস্টটা|বিস্তারিত|সম্পর্কে\s*বল|কী\s*বলছে|কী\s*হচ্ছে|কী\s*মনে\s*হয়|জানাও|বলো\s*তো|kemon\s*lage|ki\s*bolche|ki\s*hoise|bistarito)/iu;
const MULTISTEP = /\b(then|after that|next|several|multiple|all the|a few|each|every|form|sequence|workflow|series of)\b|\band then\b|(?:তারপর|এরপর|ধাপে ধাপে|একে একে|সবগুলো|একাধিক)/iu;
const ORGANIZE = /\b(organi[sz]e|sort|tidy|clean up|rename|move|delete|file away|files?|folders?|downloads?)\b|(?:গুছিয়ে|সাজিয়ে|রিনেম|ডিলিট|ফাইল|ফোল্ডার)/iu;
const SYSTEM_NOTE = /^\s*\(/;

/** Deterministic, free local route: no model call, no delay. 100% independent of the decision layer. */
export function classifyRoute(text, { inCall = false, hasScreen = false, agentCheck = wantsAgent } = {}) {
  const t = String(text ?? '').trim();
  const kinds = jobKinds(t, { agentCheck });
  const jobKind = kinds[0] ?? null;
  const multiStep = MULTISTEP.test(t) || agentCheck(t);
  const base = (route, effort, reason, confidence, multi = false) => ({ route, effort, jobKind, reason, usedDecision: false, confidence, multiStep: multi });
  if (!t || SYSTEM_NOTE.test(t) || isChitchat(t)) return base('live_direct', 'low', 'empty_or_chitchat', 1, false);
  if (agentCheck(t)) {
    let route = 'subagent_maker';
    if (kinds.includes('web') && !kinds.includes('code')) route = 'subagent_researcher';
    else if (ORGANIZE.test(t) && !/\b(write|create|build|code|script|function|program|api|app|website)\b/i.test(t)) route = 'subagent_organizer';
    else if (kinds.includes('computer') || (!kinds.length && /background|operator|in the apps?|on screen/i.test(t))) route = 'subagent_operator';
    const effort = route === 'subagent_organizer' ? 'medium' : 'high';
    return base(route, effort, 'background_work', 0.85, true);
  }
  if (kinds.includes('computer')) {
    return base('gui_executor', multiStep || hasScreen || COMPLEX.test(t) ? 'high' : 'medium', 'computer_use', 0.85, multiStep);
  }
  if (kinds.includes('code') || kinds.includes('web')) {
    return base('live_direct', COMPLEX.test(t) || INFO_CUE.test(t) || multiStep ? 'high' : 'medium', 'knowledge_work', 0.75, multiStep);
  }
  if (INFO_CUE.test(t)) return base('live_direct', 'medium', 'info_cue', 0.8, multiStep);
  if (inCall && !COMPLEX.test(t) && !multiStep) return base('live_direct', 'low', 'call_followup', 0.8, false);
  return base('live_direct', COMPLEX.test(t) ? 'medium' : 'low', COMPLEX.test(t) ? 'reasoning' : 'quick_answer', 0.8, multiStep);
}

/**
 * One compact decision batch picks route + effort for a real request. Any fallback, invalid answer, API error or
 * low confidence falls straight back to the local classifier, so this never stalls or throws.
 */
export async function decideRoute({ text, inCall = false, app = '', hasScreen = false, decision = null } = {}) {
  const baseline = classifyRoute(text, { inCall, hasScreen });
  const t = String(text ?? '');
  if (!decision || typeof decision.decide !== 'function' || SYSTEM_NOTE.test(t) || isChitchat(t)) return baseline;
  try {
    const r = await decision.decide({
      input: { text: clipText(`${app ? `In ${app}. ` : ''}${t.trim()}`, 600) },
      questions: {
        route: { type: 'choice', instructions: 'Where should this request be handled?', criteria: Object.fromEntries(ROUTE_MODES.map((m) => [m, m.replace(/_/g, ' ')])) },
        effort: { type: 'choice', instructions: 'How much thinking effort does it need?', criteria: Object.fromEntries(EFFORT_LEVELS.map((l) => [l, l])) },
      },
    });
    if (r?.usedFallback) return baseline;
    const answers = r?.answers ?? {};
    const confidence = Math.min(clamp(answers.route?.confidence), clamp(answers.effort?.confidence));
    let route = String(answers.route?.value ?? ''), effort = String(answers.effort?.value ?? '');
    if (confidence < 0.55 || !ROUTE_MODES.includes(route) || !EFFORT_LEVELS.includes(effort)) return baseline;
    // Simple single-query lookups run faster and more smoothly directly via live_direct web_search instead of spinning a subagent.
    let multiStep = !!baseline.multiStep || route.startsWith('subagent_');
    if (route === 'subagent_researcher' && !baseline.multiStep && !DEEP_RESEARCH_CUE.test(t) && !wantsAgent(t)) {
      route = 'live_direct';
      effort = COMPLEX.test(t) || INFO_CUE.test(t) ? 'high' : 'medium';
      multiStep = false;
    }
    return { route, effort, jobKind: baseline.jobKind, reason: 'decision', usedDecision: true, confidence, multiStep };
  } catch { return baseline; }
}

export const ROUTE_JOB_KIND = {
  gui_executor: 'computer',
  subagent_maker: 'code',
  subagent_researcher: 'web',
  subagent_organizer: 'agents',
  subagent_operator: 'computer',
};

const ROUTE_EFFORT = { live_direct: 'low', gui_executor: 'medium', subagent_organizer: 'medium', subagent_maker: 'high', subagent_researcher: 'high', subagent_operator: 'high' };

/** The effort actually sent: an explicit user setting wins; otherwise the decision's effort or route's optimum, clamped to what the model supports. */
export function selectEffort({ route = 'live_direct', effort = null, slot = 'default', setting = '', supported = [], fallback = 'low' } = {}) {
  void slot; // accepted for callers that read a slot's setting; routing decides only when the setting is automatic
  if (setting !== '') return resolveEffort(setting, supported, fallback);
  const routeDefault = EFFORT_LEVELS.includes(effort) ? effort : (ROUTE_EFFORT[route] ?? (String(route).startsWith('subagent_') ? 'high' : fallback));
  return resolveEffort('', supported, routeDefault);
}

/**
 * Execute a classified route (`live_direct`, `gui_executor`, `subagent_*`):
 * - Applies the selected thinking effort via `setEffort(effort)`.
 * - `subagent_*` with a decision verdict & allowed actions starts the matching background subagent (passing `effort`).
 * - `gui_executor` runs the dedicated GUI executor path (`runGui`, or `operator` agent when `allowActions`) instead
 *   of dropping into an unrouted chat turn.
 * - `live_direct` stays direct with the optimal effort.
 */
export async function dispatchRoute({
  routeInfo, text, image = null, inCall = false, allowActions = false, subagentsEnabled = true,
  supported = [], slot = 'default', setting = '', fallback = 'low',
  startAgent = null, runGui = null, setActing = null, setEffort = null, notifyLive = null, announceLive = null,
} = {}) {
  const announce = announceLive ?? notifyLive;
  const route = routeInfo?.route && ROUTE_MODES.includes(routeInfo.route) ? routeInfo.route : 'live_direct';
  const effort = selectEffort({ route, effort: routeInfo?.effort ?? null, slot, setting, supported, fallback });
  setEffort?.(effort);
  if (route.startsWith('subagent_')) {
    const type = route.slice('subagent_'.length);
    if (routeInfo?.usedDecision && allowActions && subagentsEnabled && typeof startAgent === 'function') {
      const title = String(text ?? '').trim().replace(/\s+/g, ' ').slice(0, 48) || `Smart ${type}`;
      try {
        const agent = await startAgent({ type, title, brief: String(text ?? ''), effort, ...(image ? { inputs: ['snap'] } : {}) });
        if (agent?.id ?? agent) setActing?.(true);
        if (inCall) announce?.(`[Route ${route}, effort ${effort}] Started background ${type} agent ${agent?.id ?? ''}. Tell the user briefly and report updates.`);
        return { action: 'subagent', route, type, effort, agent, started: agent?.id ?? null };
      } catch (err) {
        setActing?.(false);
        return { action: 'direct_fallback', route, type, effort, started: null, error: String(err?.message ?? err) };
      }
    }
    if (inCall) notifyLive?.(`[Route ${route}, effort ${effort}] Heavy ${type} task: delegate with send_agent if multi-step.`);
    return { action: 'delegate_hint', route, type, effort, started: null };
  }
  if (route === 'gui_executor') {
    if (allowActions && typeof runGui === 'function') {
      try {
        const guiResult = await runGui({ text, effort, image, inCall, routeInfo });
        setActing?.(!!guiResult?.started);
        if (inCall && guiResult?.started) {
          announce?.(`[Route gui_executor, effort ${effort}] Started GUI operator ${guiResult.started}. Tell the user briefly and report completion.`);
        } else if (inCall) {
          notifyLive?.(`[Route gui_executor, effort ${effort}] Active GUI context refreshed: address what is on screen directly (or use read_browser_page if reading a post/feed) with genuinely helpful insight.`);
        }
        return { action: 'gui_executor', route, type: guiResult?.type ?? null, effort, executed: true, agent: guiResult?.agent ?? null, started: guiResult?.started ?? null, context: guiResult?.context ?? null };
      } catch (err) {
        setActing?.(false);
        return { action: 'direct_fallback', route, type: 'operator', effort, started: null, error: String(err?.message ?? err) };
      }
    }
    if (allowActions && subagentsEnabled && routeInfo?.usedDecision && typeof startAgent === 'function') {
      const title = String(text ?? '').trim().replace(/\s+/g, ' ').slice(0, 48) || 'GUI task';
      try {
        const agent = await startAgent({ type: 'operator', title, brief: String(text ?? ''), effort, ...(image ? { inputs: ['snap'] } : {}) });
        setActing?.(!!(agent?.id ?? agent));
        if (inCall) announce?.(`[Route gui_executor, effort ${effort}] Started GUI operator ${agent?.id ?? ''}. Tell the user briefly.`);
        return { action: 'gui_executor', route, type: 'operator', effort, executed: true, agent, started: agent?.id ?? null };
      } catch (err) {
        setActing?.(false);
        return { action: 'direct_fallback', route, type: 'operator', effort, started: null, error: String(err?.message ?? err) };
      }
    }
    if (inCall) notifyLive?.(`[Route gui_executor, effort ${effort}] GUI task: read_window / act_in_app / read_browser_page on the active window and explain what matters concisely.`);
    setActing?.(false);
    return { action: 'gui_executor', route, type: null, effort, executed: false, started: null };
  }
  if (inCall && !isChitchat(text)) {
    notifyLive?.(effort === 'low'
      ? `[Route live_direct, effort ${effort}] Match the user's cue: keep quick remarks brief and natural, or add useful context if they are hinting for info.`
      : `[Route live_direct, effort ${effort}] Read implied intent and respond cohesively with rich, non-repetitive insight (use read_browser_page or web_search if needed).`);
  }
  return { action: 'direct', route: 'live_direct', type: null, effort, started: null };
}
