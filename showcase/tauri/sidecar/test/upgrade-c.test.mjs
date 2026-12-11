// Upgrade C: compact-icon SoM grounding, operator tools, borrow-click escalation and human yield.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildMarks, matchControlAlias } from '../som.mjs';
import { OPERATOR_TOOLS } from '../agents.mjs';
import { chooseYouTubeTab } from '../tools.mjs';
import { createLiveBrain } from '../livebrain.mjs';

{
  const controls = [];
  for (let i = 0; i < 60; i++) controls.push({ id: i + 1, role: 'group', label: `Panel ${i}`, bounds: [0, i * 10, 600, 400] });
  controls.push({ id: 99, role: 'button', label: 'Manage', bounds: [12, 980, 24, 24] });
  const marks = buildMarks({ controls, turn: 1 });
  assert.equal(marks[0].label, 'Manage', 'a compact button is preserved before large containers');
  assert.ok(marks.some((m) => m.label === 'Manage' && m.bounds[2] === 24 && m.bounds[3] === 24));
  assert.equal(matchControlAlias('Settings', 'Manage'), true);
  assert.equal(matchControlAlias('Extensions', 'Marketplace'), true);
  assert.equal(matchControlAlias('close', 'dismiss'), true);
}

assert.deepEqual(chooseYouTubeTab([
  { title: 'Cats', url: 'https://youtube.com/watch?v=1', active: true },
], { query: 'quantum mechanics' }), null, 'an unmatched query never falls through to the first background tab');

for (const name of ['web_search', 'web_fetch', 'read_youtube', 'read_reddit', 'read_file', 'pin_session_note']) {
  assert.ok(OPERATOR_TOOLS.includes(name), `operator can research and remember: ${name}`);
}

{
  let session = null;
  const brain = createLiveBrain({
    emit: () => {}, key: 'k', tools: [], system: () => 'system', suppressMidCallContext: true,
    connect: async (params) => {
      session = { sent: [], params, sendClientContent: (m) => session.sent.push(m), sendRealtimeInput() {}, sendToolResponse() {}, close() {}, server: (m) => params.callbacks.onmessage(m) };
      return session;
    },
  });
  await brain.start();
  session.server({ serverContent: { turnComplete: true } });
  assert.equal(brain.syncLedger({ text: '[LIVE SESSION LEDGER] Antigravity', hash: 'ledger-1' }), true);
  const pushed = session.sent.find((m) => /LIVE SESSION LEDGER/.test(m?.turns?.[0]?.parts?.[0]?.text ?? ''));
  assert.ok(pushed && pushed.turnComplete === false, 'mid-call ledger forces past suppressMidCallContext');
}

async function withHands(source, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-upgrade-c-'));
  const fake = path.join(dir, 'hands.mjs');
  fs.writeFileSync(fake, source(dir));
  const old = process.env.JARVIS_HANDS;
  process.env.JARVIS_HANDS = fake;
  try { return await fn(dir); }
  finally {
    if (old === undefined) delete process.env.JARVIS_HANDS; else process.env.JARVIS_HANDS = old;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const mark = { id: 1, source: 'uia', role: 'button', label: 'Manage', bounds: [100, 100, 25, 25], uiaId: 1, turn: 1 };
const som = { get turn() { return 1; }, list: () => [mark], find: (id) => Number(id) === 1 ? mark : null, dom: () => null, refresh: async () => [mark] };

await withHands((dir) => `import fs from 'node:fs';
const log=${JSON.stringify(path.join(dir,'calls.jsonl'))}, a=process.argv.slice(2); fs.appendFileSync(log,JSON.stringify(a)+'\\n');
const w={id:42,app:'Codex',title:'Settings'}, controls=[{id:1,role:'button',label:'Manage',bounds:[100,100,24,24]}];
if(a[0]==='ui') console.log(JSON.stringify({ok:true,window:w,controls,texts:['Settings']}));
else if(a[0]==='front') console.log(JSON.stringify({ok:true,app:'Codex',title:'Settings'}));
else if(a[0]==='cursor') console.log(JSON.stringify({ok:true,x:10,y:10,app:'Codex',title:'Settings'}));
else if(a[0]==='act') console.log(JSON.stringify({ok:true,window:w,controls,texts:['Settings'],done:['clicked']}));
else if(a[0]==='borrow-click') console.log(JSON.stringify({ok:true,borrowed:true,x:+a[1],y:+a[2]}));
else console.log(JSON.stringify({ok:false,error:'unexpected'}));
`, async (dir) => {
  const mod = await import(`../tools.mjs?upgrade-c=borrow-${Date.now()}`);
  const uiEvents = [];
  const made = mod.createTools({ allowActions: () => true, ui: (m) => uiEvents.push(m), ask: async () => true, openUrl: async () => {}, onCommitments: () => {}, showList: () => {}, fmtWhen: String, commitmentsText: () => '', userName: 'Test', som, liveLedger: { setActiveTab: () => {} } });
  made.nextTurn();
  const out = await made.tools.find((t) => t.name === 'act_on_mark').execute({ id: 1 });
  const calls = fs.readFileSync(path.join(dir, 'calls.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  if (process.platform === 'win32') {
    assert.ok(calls.some((c) => c[0] === 'borrow-click'), 'unchanged UIA click escalates to borrow-click');
    assert.deepEqual(calls.find((c) => c[0] === 'borrow-click'), ['borrow-click', '113', '113', 'left'], 'float coordinates are rounded before Rust');
  }
  assert.ok(uiEvents.some((e) => e.kind === 'ghost_cursor' && /Manage/.test(e.label)), 'ghost cursor keeps the control label');
  if (process.platform === 'win32') assert.match(out, /Method: borrow-click/);
});

await withHands((dir) => `import fs from 'node:fs';
const state=${JSON.stringify(path.join(dir,'cursor-state'))}; const a=process.argv.slice(2); const w={id:42,app:'Codex',title:'Settings'}, controls=[{id:1,role:'button',label:'Manage',bounds:[100,100,24,24]}];
if(a[0]==='ui') console.log(JSON.stringify({ok:true,window:w,controls,texts:['Settings']}));
else if(a[0]==='front') console.log(JSON.stringify({ok:true,app:'Codex',title:'Settings'}));
else if(a[0]==='cursor'){const seen=fs.existsSync(state);fs.writeFileSync(state,'1');console.log(JSON.stringify({ok:true,x:seen?110:10,y:10,app:'Codex',title:'Settings'}))}
else if(a[0]==='act') console.log(JSON.stringify({ok:true,window:w,controls,texts:['Settings'],done:['clicked']}));
else console.log(JSON.stringify({ok:true,borrowed:true}));
`, async () => {
  const mod = await import(`../tools.mjs?upgrade-c=yield-${Date.now()}`);
  let yielded = 0;
  const made = mod.createTools({ allowActions: () => true, ui: () => {}, ask: async () => true, openUrl: async () => {}, onCommitments: () => {}, showList: () => {}, fmtWhen: String, commitmentsText: () => '', userName: 'Test', som, liveLedger: { setActiveTab: () => {} }, onHumanYield: () => { yielded++; } });
  made.nextTurn();
  const out = await made.tools.find((t) => t.name === 'act_on_mark').execute({ id: 1 });
  assert.deepEqual(out, { ok: false, code: 'human_yield', message: 'User moved mouse — paused action.' });
  assert.equal(yielded, 1, 'human yield pauses the running operator');
});

console.log('Upgrade C tests: passed');
