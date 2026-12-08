// Phase 4: Decision-Layer re-ranking, stable memory signatures and noul-gated consolidation. Fully mocked.
// Run: node test/phase4-rerank-consolidate.test.mjs
import assert from 'node:assert/strict';
import { rerankMemories, sigOfMemory } from '../memrank.mjs';
import { consolidateFacts, buildWorkingHandoff, extractEpisodeUpdate } from '../memconsolidate.mjs';

/** Decision mock enforcing the exact memrank→decision.mjs contract: a call carries at most MAX_CANDIDATES (8)
 *  candidates, with one score question per candidate naming its 1-based index and snippet. `seen` records every
 *  candidate that was actually scored so the 20-candidate/3-batch fan-out can be asserted. */
const scoreDecision = (scoreOf, seen = []) => ({
  decide: async ({ input, questions }) => {
    const cands = Array.isArray(input?.candidates) ? input.candidates : [];
    assert.ok(cands.length >= 1 && cands.length <= 8, `a batch carries at most 8 candidates (got ${cands.length})`);
    assert.ok(String(input?.text ?? '').length <= 900, 'the query text is bounded');
    assert.deepEqual(Object.keys(questions), cands.map((_, i) => `c${i}`), 'one score question per candidate');
    for (let i = 0; i < cands.length; i++) {
      const prefix = `[${i + 1}] `;
      assert.ok(cands[i].startsWith(prefix), `candidate ${i + 1} carries its 1-based index`);
      const snippet = cands[i].slice(prefix.length);
      const q = questions[`c${i}`];
      assert.equal(q.type, 'score');
      assert.deepEqual(q.criteria, ['low', 'medium', 'high']);
      assert.ok(q.instructions.includes(`Candidate [${i + 1}]`), `c${i} names its candidate`);
      assert.ok(q.instructions.includes(snippet.slice(0, 120)), `c${i} carries its candidate snippet`);
      seen.push(snippet);
    }
    return {
      usedFallback: false,
      answers: Object.fromEntries(cands.map((c, i) => [`c${i}`, { type: 'score', score: scoreOf(c.replace(/^\[\d+\] /, '')), confidence: 0.9 }])),
    };
  },
});
/** `consolidateFacts` swallows a thrown decision error as an offline fallback, so the criteria audit is recorded
 *  here and asserted by the caller instead of throwing inside `decide`. */
const noulDecision = (answers = {}, audit = { checks: [] }) => ({
  decide: async ({ questions }) => {
    if (questions.supersedes) {
      audit.sawSupersedes = true;
      const keepDesc = questions.keep?.criteria?.true_description ?? '';
      const supDesc = questions.supersedes.criteria?.true_description ?? '';
      if (!supDesc || supDesc === keepDesc || !/updat|correct|replac|supersed/i.test(supDesc)) {
        audit.checks.push('supersedes needs its own true_description about replacing/updating an existing fact');
      }
    }
    return {
      usedFallback: false,
      answers: Object.fromEntries(Object.keys(questions).map((k) => [k, answers[k] ?? { type: 'noul', value: true, noul: 0.9, confidence: 0.9 }])),
    };
  },
});

// 1. Re-ranking: 20 candidates → 5–8 via Decision score, split into 3 concurrent batches of <= 8.
{
  const candidates = Array.from({ length: 20 }, (_, i) => ({ id: `f${i}`, text: `memory ${i} about ${i % 2 ? 'Paris cafes' : 'rain today'}` }));
  const seen = [];
  const r = await rerankMemories({
    query: 'Paris cafes rain', candidates, topK: 8,
    decision: scoreDecision((text) => (/Paris cafes/.test(text) ? 2 : 0), seen), prevSig: null,
  });
  assert.equal(seen.length, 20, 'all twenty candidates were scored across three batches');
  assert.equal(new Set(seen).size, 20, 'no candidate was scored twice or lost between batches');
  assert.equal(r.candidateCount, 20, 'all twenty hybrid candidates were capped in');
  assert.equal(r.facts.length, 8, 'topK is respected');
  assert.ok(r.facts.every((f) => /Paris cafes/.test(f.text)), 'batch answers map back to the right candidates');
  assert.equal(r.usedDecision, true);
  assert.equal(r.changed, true, 'a first selection is a change');
  assert.match(r.sig, /^[0-9a-f]{12}$/);
  assert.ok(r.facts.every((f) => candidates.includes(f)), 'selected items are originals');

  const fallback = await rerankMemories({ query: 'Paris cafes', candidates, topK: 6, decision: null, prevSig: r.sig });
  assert.equal(fallback.usedDecision, false, 'offline fallback is honest');
  assert.ok(fallback.facts.length >= 5 && fallback.facts.length <= 6);

  // Same *set*, different order and prior scores: the digest must not move.
  const base = [
    { id: 'a', text: 'likes tea', score: 0.1 }, { id: 'b', text: 'lives in Lima', score: 0.2 },
    { id: 'c', text: 'uses Linux', score: 0.3 }, { id: 'd', text: 'plays cello', score: 0.4 },
    { id: 'e', text: 'likes rain', score: 0.5 },
  ];
  const first = await rerankMemories({ query: 'likes rain tea', candidates: base, topK: 5 });
  const shuffled = [base[4], base[3], base[2], base[1], base[0]].map((f, i) => ({ ...f, score: 1 - i / 10 }));
  const second = await rerankMemories({ query: 'likes rain tea', candidates: shuffled, topK: 5, prevSig: first.sig });
  assert.equal(second.changed, false, 'order/score noise does not bust the cache');
  assert.equal(sigOfMemory([base[4], base[3], base[2], base[1], base[0]]), first.sig);
  const changed = await rerankMemories({ query: 'likes rain tea', candidates: shuffled.slice(1).concat({ id: 'z', text: 'new fact here' }), topK: 5, prevSig: first.sig });
  assert.equal(changed.changed, true, 'a different set flips the signature');
}

// 2. Fractional ScoreAnswer.score is an expected level in [0, 2], not a rounded level index.
{
  const pair = [{ id: 'mango', text: 'zz separate mango note' }, { id: 'kiwi', text: 'yy separate kiwi note' }];
  const a = await rerankMemories({
    query: 'qq unrelated', candidates: pair, topK: 2, minK: 1, scoreThreshold: 0.6,
    decision: scoreDecision((text) => (/mango/.test(text) ? 2.0 : 1.5)),
  });
  // 2.0 → 1.0 → 0.7 blended clears 0.6; 1.5 → 0.75 → 0.525 does not (a rounded 1.5→1.0 would wrongly clear it).
  assert.deepEqual(a.facts.map((f) => f.id), ['mango'], '2.0 outranks 1.5');

  const b = await rerankMemories({
    query: 'qq unrelated', candidates: pair, topK: 2, minK: 1, scoreThreshold: 0.3,
    decision: scoreDecision((text) => (/mango/.test(text) ? 1.5 : 0.5)),
  });
  // 1.5 → 0.75 → 0.525 clears 0.3; 0.5 → 0.25 → 0.175 does not (a raw 0.5 would wrongly clear it).
  assert.deepEqual(b.facts.map((f) => f.id), ['mango'], '1.5 normalizes to 0.75, 0.5 to 0.25');
}

// 3. Consolidation: noul approval/rejection, duplicates, temporal supersede, redaction and offline fallback.
{
  const novel = await consolidateFacts({
    incoming: [{ text: 'Prefers oat milk in coffee' }], existing: [],
    decision: noulDecision({ keep: { type: 'noul', value: true, noul: 0.92, confidence: 0.9 } }),
  });
  assert.equal(novel.adds.length, 1, 'a novel lasting fact is added');
  assert.equal(novel.usedDecision, true);

  const rejected = await consolidateFacts({
    incoming: ['Hi there, buddy'], existing: [],
    decision: noulDecision({ keep: { type: 'noul', value: false, noul: 0.1, confidence: 0.9 } }),
  });
  assert.equal(rejected.adds.length, 0);
  assert.equal(rejected.skipped[0]?.reason, 'skip_rejected', 'a rejected/trivial fact is skipped');

  const duplicate = await consolidateFacts({
    incoming: ['Lives in Seattle and likes rain'],
    existing: [{ id: 'f1', text: 'Lives in Seattle and likes rain' }],
  });
  assert.equal(duplicate.adds.length, 0);
  assert.equal(duplicate.skipped[0]?.reason, 'skip_duplicate');
  assert.equal(duplicate.skipped[0]?.existingId, 'f1');

  const audit = { checks: [] };
  const superseded = await consolidateFacts({
    incoming: [{ text: 'Moved to Austin last month' }],
    existing: [{ id: 'f2', text: 'Moved to Seattle last month' }],
    decision: noulDecision({ supersedes: { type: 'noul', value: true, noul: 0.9, confidence: 0.9 } }, audit),
  });
  assert.equal(audit.sawSupersedes, true, 'a close existing fact triggers a supersedes question');
  assert.deepEqual(audit.checks, [], 'supersedes criteria differ from keep and describe replacing/updating');
  assert.equal(superseded.supersedes.length, 1, 'the noul gate supersedes the old fact');
  assert.equal(superseded.supersedes[0]?.replaces, 'f2');

  const offline = await consolidateFacts({
    incoming: [{ text: 'Moved to Austin last month' }],
    existing: [{ id: 'f3', text: 'Moved to Seattle last month' }],
  });
  assert.equal(offline.supersedes[0]?.replaces, 'f3', 'temporal superseding works offline too');

  const secret = await consolidateFacts({ incoming: ['my passphrase is hunting rhinos together'], existing: [], decision: null });
  assert.equal(secret.adds.length, 0, 'secret markers are never stored');
  assert.ok(secret.skipped.some((s) => s.reason === 'redacted_or_trivial'));
}

// 4. Unicode facts: distinct Bengali memories survive normalization; duplicates and temporal updates still work.
{
  const first = await consolidateFacts({ incoming: ['আমার প্রিয় খাবার ভাত'], existing: [] });
  assert.equal(first.adds.length, 1, 'a Bengali fact is stored');
  const second = await consolidateFacts({
    incoming: ['আমি ঢাকায় থাকি'], existing: [{ id: 'bn1', text: 'আমার প্রিয় খাবার ভাত' }],
  });
  assert.equal(second.adds.length, 1, 'a distinct Bengali fact is not dropped as a duplicate');
  const duplicate = await consolidateFacts({
    incoming: ['আমি ঢাকায় থাকি'], existing: [{ id: 'bn2', text: 'আমি ঢাকায় থাকি' }],
  });
  assert.equal(duplicate.skipped[0]?.reason, 'skip_duplicate', 'an identical Bengali fact is a duplicate');
  const update = await consolidateFacts({
    incoming: ['এখন আমি চট্টগ্রামে থাকি'], existing: [{ id: 'bn2', text: 'আমি ঢাকায় থাকি' }],
  });
  assert.equal(update.supersedes.length, 1, 'a Bengali temporal cue supersedes the old location');
  assert.equal(update.supersedes[0]?.replaces, 'bn2');
}

// 5. Rolling handoff and episodic state: bounded, redacted and carrying open work.
{
  const handoff = buildWorkingHandoff({
    sessionId: 's1', summary: 'Discussed a long project plan with api key sk-abcdefghijklmnopqrstuvwxyz0123456789',
    messages: [{ role: 'user', content: 'Check the budget tomorrow' }],
    activeAgents: [{ id: 'a1', title: 'Brand page', state: 'working' }],
    commitments: [{ text: 'Send the invoice', due: 'Friday' }],
    workspace: '/work/Jarvis', now: 1234,
  });
  assert.ok(JSON.stringify(handoff).length <= 1200, 'the handoff is bounded');
  assert.equal(handoff.createdAt, 1234);
  assert.ok(handoff.openThreads.some((t) => t.includes('a1')));
  assert.ok(handoff.openThreads.some((t) => t.includes('Send the invoice')));
  assert.ok(handoff.openThreads.some((t) => t.includes('budget')));
  assert.ok(!handoff.summary.includes('sk-abcdefghijklmnopqrstuvwxyz0123456789'), 'secrets are redacted');
  assert.match(handoff.id, /^wh-[0-9a-f]{12}$/);

  const episode = extractEpisodeUpdate({
    app: 'Chrome', title: 'Docs', cwd: 'C:\\work\\Jarvis', summary: 'Reviewed the roadmap',
    messages: [{ role: 'user', content: 'Check the budget' }], now: 5678,
  });
  assert.equal(episode.project, 'Jarvis');
  assert.equal(episode.state.app, 'Chrome');
  assert.equal(episode.state.title, 'Docs');
  assert.match(episode.state.lastIntent, /budget/);
  assert.equal(episode.updatedAt, 5678);
}
// 6. Bengali word overlap outranks a high supplied prior; a supplied score survives when no words match.
{
  const bn = await rerankMemories({
    query: 'আমি ঢাকায় থাকি',
    candidates: [{ id: 'bn', text: 'আমি ঢাকায় থাকি এখন', score: 0 }, { id: 'hi', text: 'completely unrelated note', score: 1 }],
    topK: 2, minK: 1, scoreThreshold: 0.1,
  });
  assert.equal(bn.facts[0].id, 'bn', 'Bengali overlap beats a high prior');

  const ascii = await rerankMemories({
    query: 'C++',
    candidates: [{ id: 'p', text: 'zz unrelated', score: 0.9 }, { id: 'q', text: 'yy unrelated', score: 0.1 }],
    topK: 2, minK: 1, scoreThreshold: 0.01,
  });
  assert.equal(ascii.facts[0].id, 'p', 'with no usable words the supplied score decides');
}

// 7. An explicit replaces wins over the local skip_duplicate shortcut.
{
  const r = await consolidateFacts({
    incoming: [{ text: 'Lives in Seattle and likes rain', replaces: 'f-old' }],
    existing: [{ id: 'f-old', text: 'Lives in Seattle and likes rain' }],
  });
  assert.equal(r.skipped.some((s) => s.reason === 'skip_duplicate'), false, 'explicit replacement is not skipped');
  assert.equal(r.supersedes[0]?.replaces, 'f-old');
}
console.log('phase4 rerank/consolidate tests: passed');
