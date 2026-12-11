// Upgrade A: bounded Live ledger, pending vision retries and content-aware reader cards.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLiveLedger } from '../liveledger.mjs';
import { createLiveVision } from '../livevision.mjs';
import { createBrowserBridge } from '../browser-bridge.mjs';
import { createTools } from '../tools.mjs';

const until = async (fn, ms = 1000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('condition timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
};

// Ledger tier 2 overwrites slots and hard-caps every ring buffer; tier 1 remains recallable.
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-ledger-'));
  const file = path.join(dir, 'live-ledger.jsonl');
  let tick = 0;
  const ledger = createLiveLedger({ ledgerPath: file, now: () => ++tick });
  ledger.setActiveWindow({ app: 'Codex', title: 'Upgrade A' });
  ledger.setActiveWindow({ app: 'Codex', title: 'Upgrade A' });
  ledger.setActiveTab({ title: 'Gemini', url: 'https://gemini.google.com/share/test' });
  for (const text of ['Use Codex for this task', 'Remember the blue theme', 'Keep answers concise', 'Mention the deadline tomorrow', 'Open the second tab only']) {
    ledger.pinNote({ kind: 'correction', text });
  }
  ledger.pinNote({ kind: 'correction', text: 'Use Codex for this task now' });
  for (let i = 0; i < 7; i++) ledger.pinNote({ kind: 'directive', text: `Directive item ${i}` });
  for (let i = 0; i < 8; i++) ledger.pinNote({ kind: 'finding', text: `Finding item ${i}` });
  for (let i = 0; i < 6; i++) ledger.recordAction(`Action item ${i}`);
  ledger.recordTurn('user', 'Please remember the cobalt launch checklist.');
  ledger.recordTurn('assistant', 'The cobalt checklist is pinned.');
  const first = ledger.snapshot();
  const stable = ledger.snapshot();
  assert.equal(first.hash, stable.hash, 'unchanged ledger snapshots have a stable hash');
  assert.match(first.text, /^\[LIVE SESSION LEDGER — authoritative current state\]/);
  assert.match(first.text, /Active window: Codex — Upgrade A/);
  assert.match(first.text, /Active tab: Gemini/);
  assert.ok(first.text.length <= 1800, 'snapshot stays bounded');
  assert.deepEqual(ledger.recall('cobalt'), ['Jarvis: The cobalt checklist is pinned.', 'User: Please remember the cobalt launch checklist.']);
  ledger.pinNote({ kind: 'finding', text: 'A newer finding changes the delta hash.' });
  assert.notEqual(ledger.snapshot().hash, first.hash, 'a ledger mutation changes the delta hash');
  await ledger.flush();
  assert.ok(fs.readFileSync(file, 'utf8').includes('"type":"user_turn"'), 'tier 1 is persisted as JSONL');
  const final = ledger.reset();
  assert.equal(final.corrections.length, 5);
  assert.equal(final.directives.length, 5);
  assert.equal(final.findings.length, 6);
  assert.equal(final.recentActions.length, 4);
  assert.ok(!ledger.snapshot().text.includes('Active window:'), 'reset clears the call-scoped slots');
  fs.rmSync(dir, { recursive: true, force: true });
}

// A window switch that arrives during capture is retried immediately instead of being dropped.
{
  const reasons = [], stamps = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  const vision = createLiveVision({
    intervalMs: 0,
    minGapMs: 0,
    windowGapMs: 0,
    captureFrame: async (reason) => {
      reasons.push(reason);
      if (reasons.length === 1) await gate;
      return { data: Buffer.from(reason), mimeType: 'image/jpeg', activeWindow: { app: 'Codex', title: 'Upgrade A' } };
    },
    pushImage: () => {},
    onActiveWindow: (w) => stamps.push(w.app),
  });
  vision.start();
  await until(() => reasons.length === 1);
  assert.equal(await vision.onWindowChange({ app: 'Codex', title: 'Upgrade A' }), false);
  release();
  await until(() => reasons.some((x) => x.startsWith('window_switch')));
  assert.deepEqual(reasons.slice(0, 2), ['start', 'window_switch:Codex']);
  assert.deepEqual(stamps, ['Codex'], 'the sent frame stamps the active window');
  vision.stop();
}

// Reader cards accept the full 8,000-character verse and reject unknown display formats at the schema.
{
  let emitted = null;
  const { tools } = createTools({
    allowActions: false, ui: () => {}, ask: async () => false, openUrl: async () => {}, onCommitments: () => {},
    showList: () => {}, fmtWhen: String, commitmentsText: () => '', userName: 'Test', emitIpc: (type, payload) => { emitted = { type, payload }; },
  });
  const reader = tools.find((t) => t.name === 'show_reader_card');
  assert.ok(reader, 'show_reader_card is registered');
  const content = `${'line of verse\n'.repeat(615).slice(0, 7999)}x`;
  assert.equal(content.length, 8000);
  const result = await reader.execute({ title: 'Long verse', content, format: 'verse', source: 'Test' });
  assert.deepEqual(result, { ok: true, shown: 'Long verse', format: 'verse' });
  assert.equal(emitted.payload.content.length, 8000, 'the complete verse reaches IPC');
  assert.equal(reader.parameters.safeParse({ title: 'Bad', content: 'x', format: 'list' }).success, false, 'unknown format is rejected');
  assert.equal(reader.parameters.parse({ title: 'Default', content: 'x' }).format, 'markdown');
}

// CDP availability is a lightweight cached /json/version probe, independent of an open WebSocket.
{
  let calls = 0, clock = 1000;
  const bridge = createBrowserBridge({
    port: 9222,
    now: () => clock,
    fetchImpl: async (url) => {
      assert.match(String(url), /\/json\/version$/);
      calls++;
      return { ok: true };
    },
  });
  assert.equal(await bridge.available(), true);
  assert.equal(await bridge.available(), true);
  assert.equal(calls, 1, 'a successful probe is cached for three seconds');
  clock += 3001;
  assert.equal(await bridge.available(), true);
  assert.equal(calls, 2, 'the cache expires after three seconds');
  bridge.close();
}

console.log('Upgrade A tests: passed');
