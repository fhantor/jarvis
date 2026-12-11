// Phase 4: hybrid memory wiring and the panel's Memory/Decision UI. Source contracts plus real behavioral
// checks — the sidekick's own functions are extracted from its source and run with stubs, and the real
// store/memdb/memrank/memconsolidate modules are exercised in an isolated data dir. Run: node test/phase4-memory-ui.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const read = (p) => fs.readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8');
const side = read('../sidekick.mjs'), panel = read('../../../panel/panel.js'), css = read('../../../panel/panel.css');

// The sidecar runs at import, so its functions are taken from the exact source and executed in a vm with stubs.
const fnFrom = (text, start, end = '\n}') => {
  const a = text.indexOf(start);
  assert.ok(a >= 0, `missing ${start}`);
  const b = text.indexOf(end, a + start.length);
  assert.ok(b > a, `missing end marker ${end}`);
  return text.slice(a, b + end.length);
};
const fnSrc = (start, end) => fnFrom(side, start, end);
const asExpr = (src) => `(${src.replace(/^const \w+ = /, '').replace(/;\s*$/, '')})`;

// 1. Sidecar source contracts (settings, retrieval, re-rank, signatures, Live wiring, actions and panel state).
{
  assert.ok(side.includes('memoryRerank: true,') && side.includes('memoryConsolidation: true,'), 'both Phase 4 settings default on');
  assert.ok(side.includes("async function prepareTurnMemory(context = '', session = null)"), 'the synchronous prompt has an async memory half');
  assert.ok(side.includes('await storeMod.searchMemoryCandidates?.(q, { limit: 20, workspace: currentWorkspace() })'), 'hybrid retrieval asks for 20 workspace candidates');
  assert.ok(side.includes('?? pickFacts(q, 40)'), 'the file-memory fallback is preserved');
  assert.ok(side.includes('await rank.rerankMemories({ query: q, candidates: candidates.slice(0, 20), topK: 8, candidateCap: 20, decision: decisionLayer, prevSig: lastRerankSig })'), 'decision-ranked top-8 re-rank with the previous signature');
  assert.ok(side.includes('config.memoryRerank === false || !rank?.rerankMemories') && side.includes('rankedFacts = null; // no top-8 truncation'), 're-ranking off keeps full 40-fact recall');
  assert.ok(side.includes('const memorySigOf = (live) => sigOf(live.memory)'), 'the rendered memory section is the signature input');
  assert.ok(side.includes('const handoffVisible = (h) =>') && side.includes('latestHandoff?.({ sessionId: session?.id ?? null, workspace: currentWorkspace() })'), 'handoffs are session-scoped with a workspace fallback and are workspace-filtered');
  assert.ok(side.includes("agents.list().filter((a) => a.state === 'working' || a.state === 'waiting')") && side.includes('activeAgents: runningAgents'), 'live agents, not crew specs, are handoff threads');
  assert.ok(side.includes('await prepareTurnMemory(turnWords || lastFrontApp, session);'), 'makeBrain prepares memory before createLiveBrain');
  assert.ok(side.includes('liveState: `${lp.turn}\\n${lp.memory}`'), 'reconnect restores turn AND memory');
  assert.ok(side.includes('if (rankedFacts == null && !memoryPrepared) prepareTurnMemory'), 'liveSystem no longer races a refresh on every call');
  assert.ok(side.includes('await prepareTurnMemory(text || lastFrontApp, session)') && side.includes('lastRerankMeta.changed && rankedFacts?.length') && side.includes('[Silent memory context'), 'each Live turn refreshes memory and forwards changed facts silently');
  assert.ok(side.includes('Working memory handoff:') && side.includes('Episodic workspace context ('), 'livePrompt carries rolling context');
  for (const call of ['prepareTurnMemory(turnWords || lastFrontApp).catch(() => {})', 'await prepareTurnMemory(lastFrontApp || turnWords, session)', 'await prepareTurnMemory(turnWords || text)']) {
    assert.ok(side.includes(call), `${call} refreshes memory before a turn`);
  }
  assert.ok(side.includes('await mc.consolidateFacts({ incoming: facts, existing: listFacts(), decision: decisionLayer })'), 'facts are consolidated before being written');
  assert.ok(side.includes('config.memoryConsolidation !== false && facts.length ? await loadConsolidate() : null'), 'consolidation is opt-out and skipped without facts');
  assert.ok(side.includes("storeMod.supersedeFact(s.replaces, s.text, { project: currentWorkspace() })") && side.includes('addFact(a.text, { project: a.project || currentWorkspace()'), 'workspace/project boosting metadata is passed through');
  assert.ok(side.includes("logLine('memory_consolidation',"), 'consolidation telemetry is logged');
  assert.ok(side.includes('await storeMod.upsertEpisode({ workspace, project: path.basename(workspace)') && side.includes('await storeMod.saveHandoff({ sessionId: s.id,'), 'episodes and rolling handoffs are written');
  assert.ok(side.includes("mc.extractEpisodeUpdate({ app: 'Jarvis'") && side.includes('mc.buildWorkingHandoff({ sessionId: s.id,'), 'the memory helpers shape those writes');
  for (const point of ["updateMemoryScaffolding(s, 'fold')", 'updateMemoryScaffolding(s, why)', "memoryPass({ id: 'live', messages }, `live_${why}`)"]) {
    assert.ok(side.includes(point), `${point} updates context`);
  }
  assert.equal((side.match(/updateMemoryScaffolding\(/g) ?? []).length, 3, 'one definition, one fold call and one memoryPassNow call — no duplicate in freshSession');
  assert.ok(!/freshSession\(why\)[\s\S]{0,400}updateMemoryScaffolding/.test(side), 'freshSession leaves the single handoff write to memoryPassNow');
  // store.test.mjs: the clean shutdown() saves a running reply before flushing, and closeMemDb is awaited after it.
  assert.match(side, /\.on\('close', \(\) => shutdown\('stdin_eof'\)\)/, 'stdin EOF runs the clean shutdown');
  const shutdownAt = side.indexOf('function shutdown(');
  assert.ok(shutdownAt >= 0, 'the clean shutdown exists');
  const close = side.slice(shutdownAt, shutdownAt + 1200);
  assert.ok(/if \(busy\) syncSession\(\);[\s\S]*flushWrites\(\)/.test(close), 'a running reply is saved before the flush, inside the asserted window');
  assert.ok(side.includes('flushWrites().then(() => storeMod.closeMemDb?.())'), 'SQLite close is awaited inside the flush chain');
  assert.ok(side.includes("id === 'memoryrerank'") && side.includes("id === 'memoryconsolidation'"), 'both toggle actions exist');
  assert.ok(side.includes('hybridMemory: {') && side.includes('...memoryStatsSafe()') && side.includes('episodeCount:') && side.includes('handoff: cachedHandoff') && side.includes('lastRerank: { ...lastRerankMeta }'), 'panelState exposes the hybrid memory summary');
  assert.ok(side.includes('rerank: config.memoryRerank !== false, consolidation: config.memoryConsolidation !== false'), 'the toggles are reflected in state');
}

// 2. Execute the sidecar's real memory functions with stubs (behavior, not just source text).
{
  const source = fnSrc("async function prepareTurnMemory(context = '', session = null) {");
  const setup = ({ rerank = true, candidates, rank = null, handoff = null, episodes = [] } = {}) => {
    const calls = { candidates: [], rank: [], handoff: [], episodes: [] };
    const meta = { at: null, candidates: 0, selected: 0, changed: false, usedDecision: false, sig: null };
    const scope = {
      config: { memoryRerank: rerank }, decisionLayer: { tag: 'score' },
      currentWorkspace: () => '/ws/Jarvis', pickFacts: () => [],
      refreshMemoryStats: async () => ({}), loadRank: async () => rank,
      storeMod: {
        searchMemoryCandidates: async (q, o) => { calls.candidates.push([q, o]); return candidates; },
        // memdb: an explicit session matches first, then falls back to the workspace, never globally.
        latestHandoff: async (q) => {
          calls.handoff.push(q);
          if (q && typeof q === 'object') {
            if (q.sessionId && handoff?.sessionId === q.sessionId) return handoff;
            if (q.workspace && handoff?.workspace === q.workspace) return handoff;
            return null;
          }
          return handoff;
        },
        listEpisodes: async (o) => { calls.episodes.push(o); return episodes; },
      },
      lastRerankSig: null, lastRerankMeta: meta, logLine: () => {},
      handoffVisible: (h) => (h && (!h.workspace || h.workspace === '/ws/Jarvis') ? h : null),
    };
    const ctx = vm.createContext(scope);
    return { fn: vm.runInContext(asExpr(source), ctx), ctx, meta, calls };
  };
  const candidates = Array.from({ length: 12 }, (_, i) => ({ id: `f${i}`, text: `fact ${i}` }));
  const chosen = candidates.slice(0, 3);
  let rankArgs = null;
  const rank = { rerankMemories: async (o) => {
    rankArgs = o;
    return { facts: chosen, sig: 'sig-1', changed: true, usedDecision: true, candidateCount: 12 };
  } };
  const on = setup({ candidates, rank, handoff: { summary: 'rolling note', sessionId: 'old-session', workspace: '/ws/Jarvis' }, episodes: [{ summary: 'worked on X' }] });
  // A fresh Live session has a new id: the handoff saved under the old id must still be found via workspace.
  const facts = await on.fn('budget planning', { id: 'new-session' });
  assert.deepEqual(facts, chosen, 'the ranked top set is the snapshot livePrompt reads');
  assert.equal(rankArgs.topK, 8); assert.equal(rankArgs.candidateCap, 20);
  assert.equal(rankArgs.prevSig, null); assert.equal(rankArgs.query, 'budget planning');
  assert.equal(rankArgs.decision.tag, 'score');
  assert.equal(on.calls.candidates[0][0], 'budget planning');
  assert.equal(on.calls.candidates[0][1].limit, 20);
  assert.equal(on.calls.candidates[0][1].workspace, '/ws/Jarvis');
  assert.equal(on.calls.handoff[0].sessionId, 'new-session', 'the current session id is passed first');
  assert.equal(on.calls.handoff[0].workspace, '/ws/Jarvis', 'the workspace fallback is passed too');
  assert.equal(vm.runInContext('cachedHandoff.summary', on.ctx), 'rolling note', 'a new session still sees the prior session\'s handoff in the same workspace');
  assert.equal(vm.runInContext('cachedEpisode.summary', on.ctx), 'worked on X');
  const metaOn = vm.runInContext('lastRerankMeta', on.ctx);
  assert.deepEqual([metaOn.candidates, metaOn.selected, metaOn.changed, metaOn.usedDecision, metaOn.sig], [12, 3, true, true, 'sig-1']);
  assert.ok(vm.runInContext('memoryPrepared', on.ctx), 'the one-shot liveSystem guard is set');

  const off = setup({ rerank: false, candidates, handoff: { summary: 'foreign', workspace: '/elsewhere' } });
  assert.equal(await off.fn('hello'), null, 're-ranking off leaves the snapshot null so livePrompt falls back to 40 facts');
  const metaOff = vm.runInContext('lastRerankMeta', off.ctx);
  assert.deepEqual([metaOff.selected, metaOff.sig], [0, null]);
  assert.equal(vm.runInContext('cachedHandoff', off.ctx), null, 'another workspace handoff is never shown');
  assert.equal(off.calls.handoff[0].sessionId, null);
  assert.equal(off.calls.handoff[0].workspace, '/ws/Jarvis');
  assert.ok(vm.runInContext('memoryPrepared', off.ctx));

  const sameSessionForeign = setup({ candidates, handoff: { summary: 'foreign', sessionId: 'sess-9', workspace: '/elsewhere' } });
  await sameSessionForeign.fn('hi', { id: 'sess-9' });
  assert.equal(vm.runInContext('cachedHandoff', sameSessionForeign.ctx), null, 'a session match from another workspace is still filtered');
}
{
  // A real Live turn: fresh memory is awaited before routing, and changed ranked facts reach the call silently.
  const source = fnSrc('onUserTurn: async (text) => {', '\n  },');
  const makeTurn = ({ changed, facts }) => {
    const calls = { prepare: [], note: [], news: [], classify: [], menu: 0, touch: [] };
    const scope = {
      prepareTurnMemory: async (...a) => { calls.prepare.push(a); },
      lastFrontApp: 'Safari', session: { id: 'new-session' },
      lastRerankMeta: { changed }, rankedFacts: facts,
      touchFacts: (ids) => calls.touch.push(ids),
      liveCall: { note: (n) => { calls.note.push(n); return true; }, news: (n) => { calls.news.push(n); return true; } },
      preClassifyRoute: async (...a) => { calls.classify.push(a); },
      smartRoute: null, routeMod: {}, config: {}, cortexModeOf: () => 'direct_live', turnWords: '', turnImage: null,
      menu: () => { calls.menu++; },
    };
    const expr = `(${source.replace(/^onUserTurn: /, '').replace(/,\s*$/, '')})`;
    return { fn: vm.runInNewContext(expr, scope), calls };
  };
  const turn = makeTurn({ changed: true, facts: [{ id: 'f1', text: 'prefers tea' }, { id: 'f2', text: 'works late' }] });
  await turn.fn('what do you know about me?');
  assert.equal(turn.calls.prepare.length, 1, 'the turn awaits a fresh memory snapshot');
  assert.equal(turn.calls.prepare[0][0], 'what do you know about me?');
  assert.equal(turn.calls.prepare[0][1].id, 'new-session', 'the lookup is session-scoped');
  assert.equal(turn.calls.note.length, 1, 'changed facts are pushed to the call silently');
  assert.match(turn.calls.note[0], /Silent memory context — use only if relevant, do not acknowledge/);
  assert.match(turn.calls.note[0], /- f1: prefers tea\n- f2: works late/);
  assert.equal(turn.calls.news.length, 0, 'memory is silent context, never spoken news');
  assert.deepEqual([...turn.calls.touch[0]], ['f1', 'f2'], 'the turn touches exactly the facts it just used');
  assert.equal(turn.calls.classify[0][0], 'what do you know about me?');
  assert.equal(turn.calls.classify[0][1].inCall, true);
  assert.equal(turn.calls.classify[0][1].app, 'Safari');
  assert.equal(turn.calls.menu, 1);
  const stable = makeTurn({ changed: false, facts: [{ id: 'f1', text: 'prefers tea' }] });
  await stable.fn('thanks');
  assert.equal(stable.calls.note.length, 0, 'an unchanged memory never spams the call');
  const empty = makeTurn({ changed: true, facts: [] });
  await empty.fn('hello');
  assert.equal(empty.calls.note.length, 0, 'an empty selection sends no note');
}
{
  const sigOf = (t) => createHash('sha256').update(t).digest('hex').slice(0, 8);
  const memorySigOf = vm.runInNewContext(asExpr(side.match(/const memorySigOf = [^\n]+/)[0]), { sigOf });
  const memory = 'What you know: - f1: tea\nOpen commitments: none';
  assert.equal(memorySigOf({ memory }), memorySigOf({ memory }), 'an identical rendered section keeps the cache signature');
  for (const change of ['\nWorking memory handoff:\n- Summary: new', '\nEpisodic workspace context (Jarvis):\n- new', '\nDone today (ticked off):\n- chore', '\nSkills you\'ve learned:\n- cook']) {
    assert.notEqual(memorySigOf({ memory }), memorySigOf({ memory: memory + change }), `every rendered part rotates the signature: ${change.slice(0, 24)}`);
  }
}
{
  const source = fnSrc('const liveSystem = () => {', '\n};');
  const make = (rankedFacts, memoryPrepared) => {
    const calls = [], touched = [];
    const fn = vm.runInNewContext(asExpr(source), {
      rankedFacts, memoryPrepared, turnWords: 'question', lastFrontApp: 'Safari',
      prepareTurnMemory: async (...a) => { calls.push(a); },
      touchFacts: (ids) => touched.push(ids), pickFacts: () => [],
      livePrompt: () => ({ turn: 'TURN', memory: 'MEMORY' }), system: () => 'SYSTEM',
    });
    return { fn, calls, touched };
  };
  const ready = make([{ id: 'f1' }], true);
  assert.equal(ready.fn(), 'SYSTEM\n\nTURN\nMEMORY', 'the system prompt still carries turn + memory');
  assert.equal(ready.calls.length, 0, 'no unawaited refresh when a snapshot exists');
  assert.deepEqual([...ready.touched[0]], ['f1'], 'the live prompt touches the ranked facts');
  const off = make(null, true);
  off.fn();
  assert.equal(off.calls.length, 0, 're-ranking off (null snapshot, prepared) also skips the race');
  assert.deepEqual([...off.touched[0]], [], 'a null snapshot still touches facts defensively');
  const cold = make(null, false);
  cold.fn();
  assert.deepEqual(cold.calls, [['question']], 'a genuinely cold connect still refreshes once');
}
{
  const source = fnSrc('const restoreContext = async () => {', '\n    };');
  const calls = [];
  const fn = vm.runInNewContext(asExpr(source), {
    prepareTurnMemory: async (...a) => { calls.push(a); },
    lastFrontApp: 'Safari', turnWords: 'hello',
    livePrompt: () => ({ turn: 'TURN', memory: 'FACTS + HANDOFF' }),
    liveLedger: { snapshot: () => ({ text: 'LEDGER', hash: 'ledger-hash' }) },
    session: { id: 's1', messages: [{ role: 'user', content: 'hello there friend' }, { role: 'assistant', content: 'hi' }] },
  });
  const out = await fn();
  assert.equal(out.liveState, 'TURN\nFACTS + HANDOFF', 'reconnect restores memory inside <live-state>');
  assert.equal(out.ledger.text, 'LEDGER', 'reconnect restores the active Live ledger');
  assert.equal(calls[0][0], 'Safari');
  assert.equal(calls[0][1].id, 's1', 'the reconnect refresh is session-scoped');
  assert.match(out.rollingMemory, /user: hello there friend/);
}
{
  const source = fnSrc('async function updateMemoryScaffolding(s, why) {');
  const calls = { handoff: null, upsert: null, saved: null, latest: [] };
  const scope = {
    config: { model: 'm' }, currentWorkspace: () => '/ws/Jarvis', path,
    stripNote: (x) => x, transcript: (m) => m.map((x) => x.content).join(' '), userName: 'Sam',
    lookName: () => 'Jarvis', openCommitments: () => [],
    loadConsolidate: async () => ({
      extractEpisodeUpdate: (o) => ({ summary: 'ep summary', state: { app: o.app }, workspace: o.cwd }),
      buildWorkingHandoff: (o) => { calls.handoff = o; return { summary: 'handoff summary', openThreads: ['agent a1 working'] }; },
    }),
    agents: { list: () => [
      { id: 'a1', title: 'Fix login', state: 'working' },
      { id: 'a2', title: 'Waiting on you', state: 'waiting' },
      { id: 'a3', title: 'Done', state: 'done' },
    ] },
    storeMod: {
      upsertEpisode: async (e) => { calls.upsert = e; },
      saveHandoff: async (h) => { calls.saved = h; },
      latestHandoff: async (id) => { calls.latest.push(id); return { summary: 'saved elsewhere', workspace: '/elsewhere' }; },
      listEpisodes: async () => [{ summary: 'stored episode' }],
      memoryStats: async () => ({}),
    },
    cachedHandoff: null, cachedEpisode: null, refreshMemoryStats: async () => ({}), logLine: () => {}, String,
    handoffVisible: (h) => (h && (!h.workspace || h.workspace === '/ws/Jarvis') ? h : null),
  };
  const ctx = vm.createContext(scope);
  await vm.runInContext(asExpr(source), ctx)({ id: 'sess-1', messages: [{ role: 'user', content: 'hello' }] }, 'fold');
  assert.equal(calls.handoff.activeAgents.length, 2, 'only real working/waiting agents become handoff threads');
  assert.deepEqual(calls.handoff.activeAgents.map((a) => [a.id, a.title, a.state]), [
    ['a1', 'Fix login', 'working'], ['a2', 'Waiting on you', 'waiting'],
  ]);
  assert.equal(calls.upsert.summary, 'ep summary');
  assert.equal(calls.saved.summary, 'handoff summary');
  assert.deepEqual(calls.latest, ['sess-1']);
  assert.equal(vm.runInContext('cachedHandoff', ctx), null, 'a handoff from another workspace is filtered');

  // A fold or Live end can write a handoff even with no model configured (the guard is only about messages).
  let writes = 0;
  const noModel = {
    config: {}, currentWorkspace: () => '/ws/Jarvis', path,
    stripNote: (x) => x, transcript: () => '', userName: 'Sam', lookName: () => 'Jarvis', openCommitments: () => [],
    loadConsolidate: async () => ({ extractEpisodeUpdate: () => ({ summary: 'ep', state: {} }), buildWorkingHandoff: () => ({ summary: 'h', openThreads: [] }) }),
    agents: { list: () => [] },
    storeMod: {
      upsertEpisode: async () => { writes++; }, saveHandoff: async () => { writes++; },
      latestHandoff: async () => null, listEpisodes: async () => [], memoryStats: async () => ({}),
    },
    cachedHandoff: null, cachedEpisode: null, refreshMemoryStats: async () => ({}), logLine: () => {},
    handoffVisible: (h) => h,
  };
  await vm.runInContext(asExpr(source), vm.createContext(noModel))({ id: 's2', messages: [{ role: 'user', content: 'hi' }] }, 'fold');
  assert.equal(writes, 2, 'no model needed: the episode and rolling handoff are still written');
}

// 3. Real hybrid-memory modules in an isolated data dir: retrieval, re-rank, consolidation, handoff and episode.
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-phase4-memory-'));
  process.env.JARVIS_DATA_DIR = tmp;
  try {
    const S = await import(`../store.mjs?phase4=${Date.now()}`);
    const { rerankMemories, sigOfMemory } = await import('../memrank.mjs');
    const { consolidateFacts, buildWorkingHandoff, extractEpisodeUpdate } = await import('../memconsolidate.mjs');
    const ws = path.join(tmp, 'Jarvis');
    const f = await S.addFact('Prefers oat flat whites with two sugars');
    const candidates = await S.searchMemoryCandidates('oat flat whites', { limit: 20, workspace: ws });
    assert.ok(Array.isArray(candidates) && candidates.some((c) => String(c.text).includes('oat flat whites')), 'hybrid retrieval finds the saved fact');
    const first = await rerankMemories({ query: 'oat flat whites', candidates, topK: 8, candidateCap: 20, decision: null });
    const reversed = await rerankMemories({ query: 'oat flat whites', candidates: candidates.slice().reverse(), topK: 8, candidateCap: 20, decision: null });
    assert.ok(first.facts.length <= 8 && first.sig, 'a bounded set and a signature come back');
    assert.equal(first.sig, reversed.sig, 'the selected set signature ignores candidate order');
    assert.equal(sigOfMemory([{ id: 'f1', text: 'A' }, { id: 'f2', text: 'B' }]), sigOfMemory([{ id: 'f2', text: 'B' }, { id: 'f1', text: 'A' }]));
    const plan = await consolidateFacts({ incoming: [{ text: 'Prefers oat flat whites with one sugar' }], existing: S.listFacts(), decision: null });
    assert.ok(plan.adds?.length || plan.supersedes?.length, 'consolidation produces a concrete plan');
    const sup = await S.supersedeFact(f.id, 'Prefers oat flat whites with one sugar', { project: ws });
    assert.equal(sup.fact.project, ws, 'workspace/project metadata reaches the fact store');
    assert.equal(S.listFacts().some((x) => x.id === f.id), false, 'the old fact is superseded');
    const h = buildWorkingHandoff({ sessionId: 'sess-B', summary: 'Returned to the budget', activeAgents: [{ id: 'a1', title: 'Fix login', state: 'working' }], workspace: ws });
    assert.ok(h.openThreads.some((t) => /agent a1 Fix login: working/.test(t)), 'the real handoff renders running agents');
    await S.saveHandoff(h);
    assert.equal((await S.latestHandoff('sess-B'))?.summary, h.summary);
    assert.equal(await S.latestHandoff('unknown-session'), null, 'an explicit unknown session never returns another handoff');
    const ep = extractEpisodeUpdate({ app: 'Jarvis', title: 'Editor', cwd: ws, summary: 'Worked on the budget', messages: [] });
    await S.upsertEpisode(ep);
    assert.equal((await S.listEpisodes({ workspace: ws, limit: 1 }))[0]?.summary, 'Worked on the budget');
    await S.closeMemDb();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// 4. Panel: execute hybridMemoryCard() from panel.js against a mocked state, plus the Decision/preview contracts.
{
  const source = fnFrom(panel, 'function hybridMemoryCard() {', '\n  }');
  const cardOf = (state) => vm.runInNewContext(asExpr(source), {
    state, el: (tag, props, ...children) => ({ tag, props, children: children.filter(Boolean) }),
  })();
  const texts = (n) => [n.props?.textContent, ...n.children.flatMap(texts)].filter(Boolean).join(' | ');
  const card = cardOf({ hybridMemory: {
    sqlite: true, activeFacts: 3, supersededFacts: 2, episodeCount: 1,
    lastRerank: { candidates: 18, selected: 6, usedDecision: true },
    handoff: { summary: 'Q3 launch open' }, episodes: [{ summary: 'Drafted the budget' }],
  } });
  const shown = texts(card);
  assert.equal(card.props['data-k'], 'hybrid-memory');
  assert.match(shown, /SQLite FTS5 \+ Embeddings/);
  assert.match(shown, /Active 3 · Superseded 2 · Episodes 1/);
  assert.match(shown, /18 → 6 re-ranked · decided/);
  assert.match(shown, /Working handoff: Q3 launch open/);
  assert.match(shown, /Workspace episode: Drafted the budget/);
  assert.match(texts(cardOf({ hybridMemory: { sqlite: false } })), /File memory/);
  assert.equal(cardOf({}), null, 'no card until hybrid state arrives');
  assert.ok(panel.includes('function hybridMemoryCard()') && panel.includes('hybridMemoryCard(),'), 'the card leads the Memory page');
  assert.ok(panel.includes("toggle('Decision memory re-ranking'") && panel.includes("act('memoryrerank')"), 'the re-ranking toggle is on the Decision page');
  assert.ok(panel.includes("toggle('Background consolidation'") && panel.includes("act('memoryconsolidation')"), 'the consolidation toggle is on the Decision page');
  assert.ok(panel.includes("q.get('hybrid') !== 'off'") && panel.includes("String(q.get('rerank') ?? '18:6')"), 'preview mock supports ?hybrid and ?rerank');
  assert.ok(panel.includes("q.has('handoff')") && panel.includes("q.has('episode')"), 'preview mock supports ?handoff and ?episode');
  assert.ok(panel.includes("q.get('memoryrerank') !== 'off'") && panel.includes("q.get('memoryconsolidation') !== 'off'"), 'preview toggles start from the URL');
  assert.ok(panel.includes("id === 'memoryrerank' || id === 'memoryconsolidation'"), 'preview actions flip both settings');
  assert.ok(css.includes('.hybrid-memory') && css.includes('.hybrid-memory .hm-head'), 'the card has styling');
}
console.log('phase4 memory/UI tests: passed');
