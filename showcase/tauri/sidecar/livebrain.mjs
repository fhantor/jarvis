// Jarvis's own brain inside a Gemini Live call (live.mjs): the same prompt Classic builds, plus a few lines for talking
// out loud, and the same tools. The tools are declared to Gemini here, in one place, and every call Gemini makes runs
// through that tool's own execute, so Allow prompts, allowActions, skipAllow and read-only folders work as in Classic.
// Everything else (the hotkey, playback, captions, the panel) stays with the caller, which hears it through emit():
// every live.mjs event except toolCall/toolCancel (handled here), plus
//   {type:'tool', id, name, args}      a tool started (args as Gemini sent them)
//   {type:'toolEnd', id, name, ok, output}  it finished (ok false: it failed, was refused or was cancelled); output: its
//                                      answer's text or error (none when cancelled)
// A cancelled call (they cut in) is aborted and gets no answer. A picture in a tool's result (a screenshot) goes into
// the call as an image, its text as the answer. context() adds silent context (no reply); news() holds a background
// agent's report until the call is quiet and sends it as a realtime turn so she says it.
import { resolveToolSchema } from '@kenkaiiii/gg-ai';
import { unknownToolMessage } from '@kenkaiiii/gg-agent';
import { createLive, val } from './live.mjs';
import { SLOW_TOOLS } from './tools.mjs';

export const LIVE_GUIDANCE = `You're in a live voice call acting as ${'a'} cohesive, observant desktop partner: everything you say is heard out loud the moment you say it, and they can cut in any time.
Read cues and implied intent naturally rather than taking broad questions literally:
- Match your response depth to what they actually want. For quick confirmations, casual remarks, greetings, or simple factual questions (like the time), keep it crisp and natural (1 to 2 short sentences — never pad or repeat yourself).
- When they clearly want information, nuance, analysis, or point at something on screen (like "Can you see this post?" / "তুমি কি এই পোস্টটা দেখতে পাচ্ছো?" or "What's happening here?"), never reply with a flat "Yes, I see it" and stop. Show immediately that you understand it: summarize who/what it is about, share a thoughtful takeaway or context, and offer a natural next step (e.g., offering to scroll comments or search further).
- Stay cohesive across the session: build smoothly on what you both were just discussing or looking at on screen rather than starting cold every turn.
- While screen watching is on, you receive automatic visual updates of their screen; use read_browser_page (with scroll_to_load: true for X posts/comments, YouTube results, or feeds) and web_search proactively when important context is hidden or needs verification. Use read_youtube and read_reddit directly for video transcripts or Reddit thread consensus instead of scrolling the DOM, zoom_cursor_region when small text near the cursor is blurry, read_clipboard when they refer to what they copied, inspect_browser_errors / diagnose_system when asked why a web app, port, or local service is failing, and disk_usage for drive space or large files instead of inventing a shell one-liner. For closing or switching browser tabs (such as closing N tabs from the left/right), use read_browser_page with tab_action: 'close_tab' (position: 'left'|'right'|'current', count). Use focus_app to bring an already-open local app forward before reading or acting in it. When act_on_mark returns "no DOM/URL/focus change detected", do not blindly repeat the same click: inspect the page, scroll once, or try a clearly different control before reporting back. When the user asks you to explain a multi-step workflow, architecture, or learning topic (for example an Unreal Engine and Blender asset pipeline, system design, or a coding guide), call show_visual_board with a structured flowchart, steps, and checklist while explaining it clearly in voice. Prefer flowchart blocks over raw svg unless a custom shape is needed. When the user asks to diagnose a bug, refactor, or fix code in a local repository, delegate it immediately using coding_agent with action 'start' instead of trying to edit files manually; keep conversing naturally while it runs and summarize the result when it completes. If a tool returns code: 'elevated_window', do not retry or describe a generic security policy: tell them “That app is running as Administrator, so Windows blocks normal input to it.” If browser access is offline, say “The Jarvis Bridge browser extension is not connected yet”; never blame Live mode and never say CDP is disabled in Live Call. Never fabricate excuses like an internet connection issue when a local tool fails — state the real issue briefly.
Talk naturally for the ear: contractions, plain words, no markdown, bullet lists, emoji, links, code, file paths, or bracketed tags like [happy] (they'd be read aloud). Name the site, file or app instead. When explaining concepts, comparing options, or summarizing YouTube/Reddit research, keep your spoken response crisp (2 to 3 sentences) and pair it with a draw card (table, flowchart, or bullet summary) when visual structure helps. Never speak filler phrases like "One second, let me check that" or "Checking now" before tool calls — the UI earcon and status pill already show progress automatically. Never say you don't know something about them before looking it up with your tools (their second brain, if they have one). Reply in the language they're speaking and keep that one language for the whole call: never switch because a bit of audio was unclear or sounded foreign, only when they clearly switch themselves. If you're not sure, use English.
Choose the display by content: song lyrics, poetry, scripts and dialogue must use show_reader_card with format 'verse' and keep every line break; never turn lyrics into bullet points. Emails, messages, articles and translations use show_reader_card with 'prose' or 'markdown'. Code snippets, plugin configs and terminal commands use show_reader_card with 'code'. Use show_visual_board for multi-step workflows, architecture, pipelines, learning guides and interactive comparisons. Use draw for a quick on-screen annotation or one small diagram; use show_visual_board when the material deserves a persistent, scrollable learning surface.`;

/** The tools as Live function declarations: [{functionDeclarations}] for the session's config.tools. */
export function liveDeclarations(tools, slow = SLOW_TOOLS) {
  const functionDeclarations = [];
  for (const t of tools) {
    let schema;
    try { schema = resolveToolSchema(t); } catch { continue; } // unconvertible schema: left out
    functionDeclarations.push({ name: t.name, description: t.description, parametersJsonSchema: schema, ...(slow.has(t.name) ? { behavior: 'NON_BLOCKING' } : {}) });
  }
  return [{ functionDeclarations }];
}

const stripNulls = (v) => (Array.isArray(v) ? v.map(stripNulls)
  : v !== null && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([, x]) => x !== null).map(([k, x]) => [k, stripNulls(x)])) : v);
const parse = (tool, args) => {
  try { return tool.parameters.parse(args); } catch (first) {
    try { return tool.parameters.parse(stripNulls(args)); } catch { throw first; }
  }
};

// A chosen speech language (a locale like 'ar-SA'), as a prompt line; '' for 'auto'.
export const langLine = (code) => {
  if (!code || code === 'auto') return '';
  if (code === 'bn-BD' || code === 'bn-IN') {
    return `\nThey've set their language to Bengali (বাংলা): understand and reply in natural spoken Bengali, keeping common English technical terms naturally when they use them. Never switch to English unless they clearly switch to English themselves.`;
  }
  let name = code;
  try { name = new Intl.DisplayNames(['en'], { type: 'language' }).of(code) || code; } catch {}
  return `\nThey've set their language to ${name}: reply in it unless they speak another.`;
};

/**
 * tools: the tool array (or a function returning it, read on every connect and call). system: a function returning the
 * prompt Classic would send (personality, memory, second brain, focus, crew). The rest goes to createLive (key, model,
 * voice, connect). speechLang: 'auto' or a locale like 'ar-SA' (a value or a function, read on every connect); a locale
 * is named in the prompt. Native-audio Live models take their language from the conversation and the system
 * instruction (the Live API guide), so it isn't sent as speechConfig.languageCode. onToolCancel: called with
 * { ids, names } when Gemini drops running calls (the user cut in), so their status can end instead of hanging.
 */
export function createLiveBrain({ emit, tools, system, slow = SLOW_TOOLS, toolFilter = null, useDefaultGuidance = true, speechLang = 'auto', restoreContext = null, maxRollingTurns = 8, watchdogMs = 4500, onTurn = null, onTool = null, onToolCancel = null, onSessionHandle = null, onGoAway = null, onInterimText = null, ...liveOpts }) {
  const running = new Map(); // call id → { ac, name }
  const held = []; // agent news waiting for a quiet moment
  let watchdog = null, watchdogFired = false, speaking = false, pendingToolFollowup = false;
  let pendingLedger = null, lastPushedHash = '';
  const clearWatchdog = () => { if (watchdog) { clearTimeout(watchdog); watchdog = null; } };
  const armWatchdog = (why) => {
    if (!(watchdogMs > 0) || watchdogFired || live.state === 'closed' || running.size || speaking) return;
    clearWatchdog();
    const wait = why === 'tool_result' ? Math.min(watchdogMs, 3500) : watchdogMs;
    watchdog = setTimeout(() => {
      watchdog = null;
      if (watchdogFired || live.state === 'closed' || running.size || speaking) return;
      watchdogFired = true;
      emit({ type: 'stall', kind: 'live_silent', why });
      live.pushNote('[System: The user is waiting. Answer concisely out loud right now.]');
    }, wait);
    watchdog.unref?.();
  };
  const maxTurns = Number.isFinite(Number(maxRollingTurns)) && Number(maxRollingTurns) > 0 ? Math.floor(Number(maxRollingTurns)) : 8;
  const activeTools = () => {
    const list = val(tools);
    return Array.isArray(list) ? (typeof toolFilter === 'function' ? list.filter(toolFilter) : list) : [];
  };
  const rolling = []; // compact [{ who, text }] log of finished turns and tool results in this call
  const record = (who, text) => {
    const t = String(text ?? '').replace(/\s+/g, ' ').trim();
    if (!t) return;
    rolling.push({ who, text: t.slice(0, 300) });
    if (rolling.length > maxTurns) rolling.splice(0, rolling.length - maxTurns);
  };
  const rollingText = () => rolling.map((r) => `${r.who}: ${r.text}`).join('\n');
  /** A silent note for the model after a reconnect: current live state + rolling memory, never shown as a user turn. */
  async function restore(e) {
    let ctx = {};
    if (typeof restoreContext === 'function') {
      try { ctx = (await restoreContext()) ?? {}; } catch { ctx = {}; }
    }
    if (typeof ctx === 'string') ctx = { liveState: ctx };
    const liveState = String(ctx.liveState ?? '').trim();
    const memory = String(ctx.rollingMemory ?? '').trim();
    const internal = rollingText();
    const ledger = ctx.ledger && typeof ctx.ledger === 'object' ? ctx.ledger : null;
    if (!liveState && !memory && !internal && !ledger?.text && !pendingLedger?.text) return;
    const parts = ['[Silent reconnect context restoration — do not mention reconnecting; continue seamlessly]'];
    if (liveState) parts.push(`<live-state>\n${liveState}\n</live-state>`);
    if (ledger?.text) { parts.push(String(ledger.text)); lastPushedHash = String(ledger.hash ?? ''); }
    const mem = [memory, internal, pendingLedger?.text].filter(Boolean).join('\n');
    pendingLedger = null;
    if (mem) parts.push(`[Rolling memory]\n${mem}`);
    live.pushContext(parts.join('\n'), { force: true }); // silent restore on reconnect only
    void e; // reconnected payload is intentionally not discussed with the user
  }
  const quiet = () => live.state === 'listening' && live.ready !== false && !running.size;
  const flush = () => { while (held.length && quiet()) live.pushNote(held.shift()); };
  const flushLedger = () => {
    if (!pendingLedger?.text || !quiet()) return false;
    live.pushContext(pendingLedger.text, { force: true });
    lastPushedHash = pendingLedger.hash || lastPushedHash;
    pendingLedger = null;
    return true;
  };
  // Gemini dropped running calls (the user cut in): abort them and tell the caller which tools stopped, so a
  // status card ends instead of looking like it still works. The dropped calls themselves get no tool response.
  function cancelRunning(ids) {
    const cancelledIds = [], names = [];
    for (const id of Array.isArray(ids) ? ids : []) {
      const entry = running.get(id);
      if (!entry) continue;
      cancelledIds.push(id);
      names.push(entry.name);
      entry.ac.abort();
    }
    // Nothing is left to wait for: drop the stale nudge state so the cut-in turn is not left hanging silently.
    clearWatchdog();
    pendingToolFollowup = false;
    watchdogFired = false;
    if (cancelledIds.length) { try { onToolCancel?.({ ids: cancelledIds, names }); } catch {} }
  }
  const live = createLive({
    ...liveOpts,
    // The caller may persist/observe the resumption handle; the app also wants the goAway as a UI-friendly event, so it
    // is forwarded to the caller (livecall logs it) while live.mjs itself keeps doing the silent reconnect.
    onSessionHandle: (nextHandle) => { try { onSessionHandle?.(nextHandle); } catch {} },
    onGoAway: (info = {}) => {
      try { onGoAway?.(info); } catch {}
      emit({ type: 'goAway', timeLeft: info?.timeLeft ?? null, resumeHandle: info?.resumeHandle ?? null });
    },
    systemInstruction: () => {
      const lang = val(speechLang);
      const includeGuidance = typeof useDefaultGuidance === 'function' ? useDefaultGuidance() : useDefaultGuidance;
      const guidance = lang && lang !== 'auto'
        ? LIVE_GUIDANCE.replace(/ If you're not sure, use English\./, '')
        : LIVE_GUIDANCE;
      const base = String(val(system) ?? '').trim();
      return `${includeGuidance ? [base, guidance].filter(Boolean).join('\n\n') : base}${langLine(lang)}`;
    },
    tools: () => {
      return liveDeclarations(activeTools(), slow);
    },
    emit: (e) => {
      if (e.type === 'toolCall') { pendingToolFollowup = false; clearWatchdog(); return batch(e.calls); }
      if (e.type === 'toolCancel') return cancelRunning(e.ids);
      emit(e);
      if (e.type === 'turn') { clearWatchdog(); watchdogFired = false; flushLedger(); }
      if (e.type === 'caption' && e.who === 'user' && !e.done) {
        clearWatchdog();
        // Interim words are the speculative-prefetch trigger: the brain can start reading while they finish talking.
        try { onInterimText?.(e.text); } catch {}
      }
      if (e.type === 'userTurn') { watchdogFired = false; armWatchdog('userTurn'); }
      if (e.type === 'audio' || e.type === 'interrupted') { clearWatchdog(); watchdogFired = true; if (e.type === 'interrupted' || !speaking) pendingToolFollowup = false; }
      if (e.type === 'caption' && e.who === 'jarvis') { clearWatchdog(); watchdogFired = true; if (!speaking) pendingToolFollowup = false; }
      if (e.type === 'caption' && e.done) {
        const who = e.who === 'jarvis' ? 'jarvis' : 'user';
        record(who, e.text);
        try { onTurn?.(who, e.text); } catch {}
      }
      if (e.type === 'reconnected') { pendingToolFollowup = false; clearWatchdog(); restore(e); flush(); } // silent: no state flash, just compact notes into the new session
      if (e.type === 'state') {
        speaking = e.state === 'speaking';
        if (e.state === 'speaking') clearWatchdog();
        else if (e.state === 'listening') {
          flushLedger();
          flush();
          if (pendingToolFollowup && !running.size) {
            pendingToolFollowup = false;
            watchdogFired = false;
            armWatchdog('tool_result');
          }
        }
      }
    },
  });

  // Parallel calls in one turn are answered together, one toolResponse per kind once the last of that kind is done:
  // one per result made her answer once per result. The quick (blocking) ones and the slow (NON_BLOCKING) ones go
  // separately, so a slow one never holds back what Gemini is waiting on. toolEnd fires as the answer goes out. A
  // cancelled call is dropped at once (its tool may ignore the abort) and gets no answer.
  function batch(calls) {
    for (const group of [calls.filter((c) => !slow.has(c.name)), calls.filter((c) => slow.has(c.name))]) if (group.length) answer(group);
  }
  async function answer(group) {
    const done = (await Promise.all(group.map(run))).filter(Boolean);
    for (const { id, name, ok, response } of done) {
      const output = response.output ?? response.error;
      record('tool', `${name}: ${String(output ?? '').slice(0, 160)}`);
      try { onTool?.({ name, ok, output: String(output ?? '') }); } catch {}
      emit({ type: 'toolEnd', id, name, ok, output });
    }
    if (done.length) {
      const responses = done.map(({ id, name, response }) => ({ id, name, response, ...(slow.has(name) ? { scheduling: 'WHEN_IDLE' } : {}) }));
      if (pendingLedger?.text) {
        responses[0] = { ...responses[0], response: { ...responses[0].response, context_note: pendingLedger.text } };
        lastPushedHash = pendingLedger.hash || lastPushedHash;
        pendingLedger = null;
      }
      live.respond(responses);
      if (!running.size) {
        if (speaking) {
          pendingToolFollowup = true;
        } else {
          pendingToolFollowup = false;
          watchdogFired = false;
          armWatchdog('tool_result');
        }
      }
    }
    flush();
    flushLedger();
  }

  async function run({ id, name, args }) {
    const ac = new AbortController();
    const entry = { ac, name };
    running.set(id, entry);
    emit({ type: 'tool', id, name, args });
    const cancelled = new Promise((res) => ac.signal.addEventListener('abort', () => {
      if (running.get(id) === entry) running.delete(id);
      res(null);
    }, { once: true }));
    const work = (async () => {
      let response, ok = false;
      try {
        const available = activeTools();
        const tool = available.find((t) => t.name === name);
        if (!tool) throw new Error(unknownToolMessage(name, available.map((t) => t.name)));
        const raw = await tool.execute(parse(tool, args), { signal: ac.signal, toolCallId: id });
        const content = typeof raw === 'string' ? raw : raw?.content ?? (raw && typeof raw === 'object' ? JSON.stringify(raw) : '');
        const parts = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
        for (const b of parts) if (b.type === 'image' && !ac.signal.aborted) live.pushImage(b.data, b.mediaType);
        const text = parts.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
        response = { output: text };
        ok = true;
      } catch (err) {
        response = { error: err?.message || String(err) };
      }
      if (running.get(id) === entry) running.delete(id);
      if (ac.signal.aborted) flush();
      return ac.signal.aborted ? null : { id, name, ok, response };
    })();
    const r = await Promise.race([work, cancelled]);
    if (!r) {
      if (running.get(id) === entry) running.delete(id);
      emit({ type: 'toolEnd', id, name, ok: false });
      flush();
    }
    return r;
  }

  return {
    get state() { return live.state; },
    get effort() { return live.effort; },
    setEffort: (level) => live.setEffort?.(level),
    reconfigure: (vad = null, options = {}) => live.reconfigure?.(vad, options),
    start: () => live.start(),
    stop() {
      clearWatchdog();
      speaking = false;
      pendingToolFollowup = false;
      pendingLedger = null;
      live.stop();
      held.length = 0;
      for (const { ac } of running.values()) ac.abort();
    },
    /** True when nothing is going on in the call: she isn't talking or thinking and no tool is running. */
    quiet,
    /** Silent context (memory, routing notes): added without starting a reply. */
    context(text) {
      const line = String(text ?? '').trim();
      if (!line) return;
      if (liveOpts.suppressMidCallContext) { pendingLedger = { text: line.slice(0, 500), hash: '' }; return; }
      live.pushContext(line);
    },
    /** Re-sync only a changed, bounded ledger snapshot at a safe conversation boundary. */
    syncLedger(snapshot) {
      const text = String(snapshot?.text ?? '').trim();
      const hash = String(snapshot?.hash ?? '');
      if (!text || !hash || hash === lastPushedHash) return false;
      if (quiet()) {
        live.pushContext(text, { force: true });
        lastPushedHash = hash;
        pendingLedger = null;
        return true;
      }
      pendingLedger = { text, hash };
      return false;
    },
    /** A background agent's news (newsDesk's enqueue text): spoken into the call now if quiet, else at the next quiet moment. */
    news(text) { held.push(String(text)); flush(); },
    pushAudio: (pcm) => live.pushAudio(pcm),
    pushImage: (data, mimeType) => live.pushImage(data, mimeType),
    // Hybrid VAD: livecall.turnEnd asks the brain to end the audio stream so Gemini starts answering immediately.
    sendAudioStreamEnd: () => live.sendAudioStreamEnd(),
  };
}
