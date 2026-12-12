// One background agent, in its own process (forked by agents.mjs): a crash or a heavy task here never slows the chat.
// It talks to the sidecar over Node's IPC channel and exits when the sidecar goes away.
//
// in:  {t:'start', agent, model, content} {t:'reply', id, value} {t:'steer', text} {t:'allow', on} {t:'abort', reason?}
// out: {t:'beat'} {t:'tick'} {t:'tool', name} {t:'ui', m} (an operator's {kind:'hands'} overlay message) {t:'turn', usage} {t:'plan', text} {t:'ask', id, question} {t:'ask_cancel', id}
//      {t:'creds', id} {t:'finish', result} {t:'progress', kind, ...} {t:'steered', immediate, preview} {t:'cancelled', reason} {t:'end', ok, error?}
import { Agent } from '@kenkaiiii/gg-agent';
import { pointScale, registerRuntimeModels } from '@kenkaiiii/gg-core';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { ClaudeCodeAgent } from './claudecode.mjs';
import { CodexAgent } from './codex.mjs';
import { agentEvents } from './agentstream.mjs';
import { createTools, guardFetch } from './tools.mjs';
import { CONFIDENTIALITY, createFidesSession } from './fides.mjs';
import { createDecisionLayer, DECISION_MODEL } from './decision.mjs';
import { createBrowserBridge } from './browser-bridge.mjs';
import { createSom } from './som.mjs';
import { createGatewayFetch } from './local.mjs';
import { guardTools } from './loopguard.mjs';
import { agentSystem, checkFinish, steersAfterTurn, toolsFor } from './agents.mjs';

// stdout isn't the app's protocol here, but the sidecar only reads stderr from this process.
console.log = console.info = (...a) => console.error(...a);
const send = (m, done) => { try { if (process.connected) process.send(m, done); else done?.(); } catch { done?.(); } };

let seq = 0;
const waiting = new Map();
let extSeq = 0, extAvailable = false;
const extWaiting = new Map();
const EXT_BRIDGE_TIMEOUT_MS = Math.max(50, Number(process.env.JARVIS_EXT_BRIDGE_TIMEOUT_MS) || 6500);
// A question for the sidecar (a yes, credentials); null when the call is cut off.
function request(msg, signal) {
  return new Promise((resolve) => {
    const id = ++seq;
    waiting.set(id, resolve);
    send({ ...msg, id });
    signal?.addEventListener('abort', () => { if (waiting.delete(id)) { send({ t: 'ask_cancel', id }); resolve(null); } }, { once: true });
  });
}

// The browser extension's WebSocket server lives once in the sidecar. Operators in this process reach it through the
// parent over IPC, so opening two operators never races to bind the same bridge port.
function extRequest(method, params = {}, { timeoutMs = EXT_BRIDGE_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    if (!process.connected) return reject(Object.assign(new Error('Jarvis Bridge parent is not connected'), { code: 'offline' }));
    const reqId = `e${++extSeq}`;
    const timer = setTimeout(() => {
      extAvailable = false;
      extWaiting.delete(reqId);
      reject(Object.assign(new Error(`Jarvis Bridge ${method} timed out`), { name: 'TimeoutError', code: 'timeout' }));
    }, Math.max(50, Number(timeoutMs) || EXT_BRIDGE_TIMEOUT_MS));
    timer.unref?.();
    extWaiting.set(reqId, {
      resolve: (value) => { extAvailable = method === 'available' ? Boolean(value) : true; resolve(value); },
      reject: (error) => { if (error?.code === 'offline' || error?.code === 'timeout') extAvailable = false; reject(error); },
      timer,
    });
    send({ type: 'ext_bridge_rpc', reqId, method, params });
  });
}

const extBridge = {
  get connected() { return extAvailable; },
  available: () => extRequest('available'),
  call: (method, params = {}, options = {}) => extRequest(method, params, options),
  listTabs: (params = {}) => extRequest('listTabs', params),
  readPage: (params = {}) => extRequest('readPage', params),
  interactive: (params = {}) => extRequest('interactive', params),
  act: (params = {}) => extRequest('act', params),
  switchTab: (params = {}) => extRequest('switchTab', params),
  closeTab: (params = {}) => extRequest('closeTab', params),
  openUrl: (params = {}) => extRequest('openUrl', params),
};
process.on('disconnect', () => {
  for (const r of extWaiting.values()) { clearTimeout(r.timer); r.reject(Object.assign(new Error('Jarvis Bridge parent disconnected'), { code: 'offline' })); }
  extWaiting.clear();
  process.exit(0);
});

let allow = true, agent = null, route = 'api', started = false, ctl = null, aborted = false;
const queued = [];
function steer(text) {
  const t = `(Message from the user while you work: ${text})`;
  // The API route takes it mid-run; Claude Code and Codex get it as the next turn.
  const immediate = route === 'api' && !!agent?.running;
  if (immediate) agent.steer({ role: 'user', content: t });
  else queued.push(t);
  return immediate;
}

/** One abort path for IPC and signals: stop the model, cut off every pending question, drop follow-ups. */
function abort(reason = 'Stopped by user') {
  if (aborted) return;
  aborted = true;
  try { ctl?.abort(); } catch { /* already aborted */ }
  for (const [id, resolve] of waiting) { waiting.delete(id); resolve(null); }
  queued.length = 0;
  send({ t: 'cancelled', reason });
  end(false, reason);
}

process.on('message', (m) => {
  if (m?.t === 'start' && !started) { started = true; run(m).catch((e) => { if (!aborted) end(false, String(e?.message ?? e).slice(0, 300)); }); }
  else if (m?.t === 'reply') { const r = waiting.get(m.id); waiting.delete(m.id); r?.(m.value ?? null); }
  else if (m?.type === 'ext_bridge_res') {
    const r = extWaiting.get(String(m.reqId));
    if (!r) return;
    extWaiting.delete(String(m.reqId)); clearTimeout(r.timer);
    if (m.ok === false) r.reject(Object.assign(new Error(String(m.error ?? 'Jarvis Bridge request failed')), { code: m.code ?? 'bridge_error' }));
    else r.resolve(m.result ?? null);
  }
  else if (m?.t === 'steer' && typeof m.text === 'string') {
    const text = m.text.slice(0, 4000);
    const immediate = steer(text);
    send({ t: 'steered', immediate, preview: text.slice(0, 100) });
  } else if (m?.t === 'allow') allow = !!m.on;
  else if (m?.t === 'abort') abort(m.reason || 'Stopped by user');
});
process.on('SIGTERM', () => abort('Stopped by user'));
process.on('SIGINT', () => abort('Stopped by user'));

function end(ok, error) {
  clearInterval(beat);
  send({ t: 'end', ok, ...(error ? { error } : {}) }, () => process.exit(0));
}
const beat = setInterval(() => send({ t: 'beat' }), 15_000);
send({ t: 'beat' });

// Old tool results shrink once the run outgrows its budget; the brief and the latest turns stay whole.
const sizeOf = (c) => (typeof c === 'string' ? c.length : Array.isArray(c) ? c.reduce((n, p) => n + (p?.type === 'image' ? 6000 : String(p?.text ?? p?.content ?? '').length + JSON.stringify(p?.args ?? '').length), 0) : 0);
const msgSize = (m) => (m.role === 'tool' ? m.content.reduce((n, r) => n + sizeOf(r.content), 0) : sizeOf(m.content));
export function trimRun(msgs, budgetChars) {
  if (msgs.reduce((n, m) => n + msgSize(m), 0) <= budgetChars) return msgs;
  const keep = msgs.length - 12;
  const short = (c) => { const t = typeof c === 'string' ? c : (Array.isArray(c) ? c.map((p) => p?.text ?? '').join('') : ''); return t.length > 300 ? `${t.slice(0, 300)}\n…(trimmed to save space; read it again if you need it)` : t; };
  return msgs.map((m, i) => (m.role === 'tool' && i > 1 && i < keep ? { ...m, content: m.content.map((r) => ({ ...r, content: short(r.content) })) } : m));
}

async function run({ agent: a, model: md, content }) {
  allow = a.allow !== false;
  route = steersAfterTurn(md.route) ? md.route : 'api';
  let result = null;
  // agents.mjs sends the gate settings with the start message; the key is fetched from the parent on demand.
  const dec = a.decision ?? null;
  const gateOn = dec ? dec.on !== false : false;
  const decisionLayer = gateOn ? createDecisionLayer({
    enabled: () => gateOn,
    model: () => dec?.model ?? DECISION_MODEL,
    getKey: async () => (await request({ t: 'decision_key' }))?.key ?? null,
  }) : null;
  const decisionThreshold = () => { const n = Number(dec?.threshold); return Number.isFinite(n) && n >= 0 && n <= 1 ? n : 0.7; };
  const browserBridge = createBrowserBridge({ port: () => a.cdpPort ?? process.env.JARVIS_CDP_PORT ?? 9222, urlGuard: guardFetch, extBridge });
  const guiMarks = createSom({ bridge: browserBridge });
  const ledgerShim = {
    pinNote({ kind = 'finding', text } = {}) {
      if (!text) return null;
      process.send?.({ type: 'ledger_finding', kind, text: String(text).slice(0, 280) });
      return { kind, text };
    },
    recordAction(summary) {
      if (!summary) return null;
      process.send?.({ type: 'ledger_finding', kind: 'action', text: String(summary).slice(0, 240) });
      return { summary: String(summary) };
    },
  };
  // Each background agent gets its own FIDES session: it works from a brief and web content, so it starts UNTRUSTED
  // (consequential tools need the user's endorsement); a PRIVATE/SECRET parent turn also raises its confidentiality.
  const fides = createFidesSession();
  fides.taintFromTool('background_agent', { isUntrustedSource: true, origin: 'background agent brief' });
  const inheritedConfidentiality = Number(a?.fides?.confidentiality) || 0;
  if (inheritedConfidentiality >= CONFIDENTIALITY.PRIVATE) {
    fides.taintFromTool('parent_turn', { confidentialityLevel: inheritedConfidentiality, origin: 'parent turn' });
  }
  const { tools: all } = createTools({
    fides,
    // The overlay hears an operator take the cursor (and where each step lands), as it does for the chat's own act_in_app.
    allowActions: () => allow, ui: (m) => { if (m?.kind === 'hands' || m?.kind === 'ghost_cursor') send({ t: 'ui', m }); }, openUrl: () => {}, onCommitments: () => {}, showList: () => {}, fmtWhen: (ms) => new Date(ms).toLocaleString(),
    commitmentsText: () => '', userName: a.userName || 'The user', workdir: a.dir, own: a.dir, readOnly: () => a.readOnly ?? [], pointScale: () => pointScale(md.model ?? ''),
    // Its whole job is one request (nothing here starts a new one), so a yes covers one risky click, never the rest of the run.
    rememberAllow: false,
    // Operator and maker agents get the same decision-gated safety check as the chat's tools.
    decision: { enabled: () => gateOn, layer: () => decisionLayer, threshold: decisionThreshold },
    som: guiMarks, browserBridge,
    liveLedger: ledgerShim, syncLiveLedger: () => {},
    clickConfidence: () => { const n = Number(a.clickConfidence); return Number.isFinite(n) && n >= 0 && n <= 1 ? n : 0.75; },
    postClickVerify: () => !!a.postClickVerify,
    ask: (opts, signal) => request({ t: 'ask', question: String(opts?.placeholder ?? '').slice(0, 300) }, signal).then((yes) => (yes ? 'yes' : null)),
    // web_search's side search runs on the same Anthropic sign-in as this agent; other providers use TinyFish or keyless engines.
    sideSearch: async () => {
      if (md.provider !== 'anthropic') return null;
      if (route === 'claude-code') return { cc: md.cc, cwd: a.dir };
      const c = await request({ t: 'creds' });
      return c?.apiKey ? { apiKey: c.apiKey, baseUrl: md.baseUrl } : null;
    },
    tinyfishKey: async () => (await request({ t: 'search_key' }))?.key ?? null,
  });
  const tools = [
    ...guardTools(toolsFor(a.type, all)),
    {
      name: 'plan', description: 'Say what you are doing now, in one short line (under 60 characters). It shows on your row in the corner of their screen. Call it at the start of each new stage.',
      parameters: z.object({ now: z.string().min(1).max(120) }),
      execute: async ({ now }) => {
        const step = String(now).replace(/\s+/g, ' ').trim().slice(0, 60);
        send({ t: 'plan', text: step });
        send({ t: 'progress', kind: 'plan', step });
        return 'ok';
      },
    },
    {
      name: 'finish', description: `Report the result, once, when the work is done (or can't be done). outcome: one plain sentence under 90 characters. report: what you found or did, plain text under 1,200 characters, answer first${a.returns === 'answer' ? ' (required: it is passed on to them)' : ' (optional)'}. place: the folder, file or http(s) web address you worked on, if any. files: what they should open, paths from your folder (files/…), each with a few words on what it is. needs_you: under 70 characters, only if they must do something. Then stop.`,
      parameters: z.object({ outcome: z.string(), report: z.string().optional(), place: z.string().optional(), files: z.array(z.object({ path: z.string(), what: z.string().optional() })).max(20).optional(), needs_you: z.string().optional() }),
      execute: async (args) => {
        const r = checkFinish(args, { dir: a.dir, deliverTo: a.deliverTo, returns: a.returns });
        if (r.error) throw new Error(r.error);
        result = r.result;
        send({ t: 'finish', result });
        return 'Saved: that is what they see. You are done; stop now and write nothing more.';
      },
    },
  ];
  if (md.modelInfo) registerRuntimeModels([md.modelInfo]);
  ctl = new AbortController();
  const budget = (md.budget ?? 100_000) * 3.6;
  const common = {
    model: md.model, system: agentSystem(a.type, { dir: a.dir, userName: a.userName, deliverTo: a.deliverTo, returns: a.returns }), tools, maxTurns: a.maxTurns ?? 80,
    thinking: md.thinking ?? undefined, signal: ctl.signal, priorMessages: [], transformContext: (msgs) => trimRun(msgs, budget),
  };
  const Fake = process.env.JARVIS_FAKE_AGENT ? (await import(pathToFileURL(process.env.JARVIS_FAKE_AGENT).href)).default : null;
  if (Fake) agent = new Fake({ ...common, provider: md.provider });
  else if (route === 'claude-code') agent = new ClaudeCodeAgent({ ...common, executable: md.cc.executable, env: md.cc.env, cwd: a.dir });
  // Codex runs headless with our tools served to it over MCP (codex.mjs); md.codex is the CLI to run.
  // Types that make or move files (the Builder, Writer, Tidier) may let Codex write in their folder while actions are
  // allowed (checked again for every turn, so turning actions off mid-run reaches the next one); researchers and
  // operators stay read-only.
  else if (route === 'codex') agent = new CodexAgent({ ...common, codex: md.codex, cwd: a.dir, write: () => allow && (a.type === 'maker' || a.type === 'organizer') });
  else {
    agent = new Agent({
      ...common, provider: md.provider, maxTurnExtensions: 0, baseUrl: md.baseUrl, transportSessionId: a.id ? `jarvis-agent-${a.id}` : undefined,
      // A gateway that rejects reasoning_effort/thinking is retried once without it and remembered for this endpoint.
      fetch: createGatewayFetch(),
      resolveCredentials: async () => {
        const c = await request({ t: 'creds' });
        if (!c?.apiKey) throw new Error(c?.error || 'No sign-in for this model.');
        return { apiKey: c.apiKey, ...(c.accountId !== undefined ? { accountId: c.accountId } : {}) };
      },
    });
  }

  let lastTick = 0, outOfTurns = false;
  const tick = () => { const n = Date.now(); if (n - lastTick > 5000) { lastTick = n; send({ t: 'tick' }); } };
  const detailOf = (e) => {
    const raw = e?.args ?? e?.result ?? e?.content ?? e?.error ?? '';
    const s = typeof raw === 'string' ? raw : JSON.stringify(raw);
    return String(s ?? '').replace(/\s+/g, ' ').slice(0, 160);
  };
  const once = async (input) => {
    if (aborted) return;
    for await (const e of agentEvents(agent.prompt(input))) {
      if (aborted) return;
      if (e.type === 'text_delta' || e.type === 'thinking_delta' || e.type === 'toolcall_delta') tick();
      else if (e.type === 'tool_call_start') {
        send({ t: 'tool', name: e.name });
        send({ t: 'progress', kind: 'tool_start', name: e.name, detail: detailOf(e) });
      } else if (e.type === 'tool_call_end') {
        send({ t: 'progress', kind: 'tool_end', name: e.name, ok: !e.isError, detail: detailOf(e) });
        tick();
      }
      else if (e.type === 'server_tool_call') send({ t: 'tool', name: 'web_search' });
      else if (e.type === 'turn_end') { const u = e.usage ?? {}; send({ t: 'turn', usage: { in: (u.inputTokens ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0), out: u.outputTokens ?? 0 } }); }
      else if (e.type === 'max_turns') outOfTurns = true;
      else if (e.type === 'error') throw e.error;
    }
  };
  await once(content);
  if (aborted) return;
  // Claude Code and Codex have no mid-run steering: what was said meanwhile is the next turn.
  while (queued.length && !outOfTurns && !aborted) await once(queued.splice(0).join('\n'));
  if (!result && !outOfTurns && !aborted) await once('(You stopped without calling finish. Call finish now with what you made. If you couldn\'t make it, finish with an outcome that says so in plain words.)');
  if (aborted) return;
  if (result) return end(true);
  end(false, outOfTurns ? `Used all its ${common.maxTurns} turns` : 'Ended without a result');
}
