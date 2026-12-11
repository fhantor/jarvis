// Layer B/C: Set-of-Mark fusion, decision-verified clicking, 200ms preview ring and Point & Speak context.
// All mocked: no browser, no network, no real helper. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildMarks, createSom, dedupeBoxes, iou, markSvg } from '../som.mjs';

// ---- pure fusion ----
assert.equal(iou([0, 0, 10, 10], [0, 0, 10, 10]), 1);
assert.equal(iou([0, 0, 10, 10], [20, 20, 10, 10]), 0);
assert.ok(Math.abs(iou([0, 0, 10, 10], [5, 0, 10, 10]) - 1 / 3) < 0.001);
{
  const kept = dedupeBoxes([
    { source: 'ocr', label: 'Delete', bounds: [200, 100, 120, 40] },
    { source: 'dom', label: 'Delete card', bounds: [201, 101, 120, 40], selector: '#delete' },
    { source: 'uia', label: 'Search', bounds: [20, 20, 300, 30] },
  ]);
  assert.equal(kept.length, 2, 'the OCR hit over the button is folded away');
  assert.equal(kept[0].source, 'dom', 'DOM outranks OCR');
  assert.equal(kept[0].label, 'Delete card');
}
{
  const marks = buildMarks({
    turn: 4,
    dom: { elements: [{ id: 1, role: 'button', label: 'Delete card', bounds: [200, 100, 120, 40], selector: '#delete', screen: [300, 60, 120, 40] }] },
    controls: [{ id: 8, role: 'button', label: 'Delete', bounds: [201, 101, 120, 40] }, { id: 9, role: 'textbox', label: 'Search', bounds: [20, 20, 300, 30] }],
    ocr: [{ text: 'Delete card', bounds: [202, 102, 118, 38] }, { text: 'Welcome', bounds: [400, 400, 100, 20] }, 'no bounds: skipped'],
  });
  assert.deepEqual(marks.map((m) => m.id), [1, 2, 3, 4]);
  assert.equal(marks[0].source, 'dom');
  // Fusion, dedupe, SVG tags, previews and fallback clicks all use the DPR-aware screen-point bounds.
  assert.deepEqual(marks[0].bounds, [300, 60, 120, 40]);
  assert.deepEqual(marks[0].cssBounds, [200, 100, 120, 40], 'CSS box retained for CDP');
  assert.equal(marks.find((m) => m.label === 'Welcome')?.source, 'ocr', 'OCR text with bounds becomes a mark');
  assert.equal(marks.find((m) => m.label === 'Search').uiaId, 9, 'UIA id survives for fill');
  assert.ok(marks.every((m) => m.turn === 4), 'marks belong to this turn');
  const svg = markSvg(marks, { width: 1000, height: 800 });
  assert.match(svg, /<svg[^>]*width="1000"/);
  assert.match(svg, />1</, 'the mark numbers are drawn into the in-memory buffer');
  const som = createSom();
  await som.refresh({ turn: 4, controls: [{ id: 1, role: 'button', label: 'OK', bounds: [1, 2, 24, 24] }] });
  assert.equal(som.find(1).label, 'OK');
  assert.equal(som.find(99), null);
  som.clear();
  assert.equal(som.list().length, 0);
}
console.log('SoM fusion tests: passed');

// ---- tool wiring with a fake hands helper ----
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-som-'));
process.env.HOME = process.env.USERPROFILE = TMP;
const actsLog = path.join(TMP, 'acts.log');
process.env.FAKE_ACTS_LOG = actsLog;
const handsCallsLog = path.join(TMP, 'hands-calls.log');
process.env.FAKE_CALLS_LOG = handsCallsLog;
const handsFile = path.join(TMP, 'hands.mjs');
fs.writeFileSync(handsFile, `import fs from 'node:fs'; const a = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_CALLS_LOG, JSON.stringify(a) + '\\n');
const win = { id: 7, app: 'Chrome', title: 'Cards', bounds: [0, 0, 1200, 800] };
const controls = [{ id: 1, role: 'button', label: 'Delete', bounds: [200, 100, 120, 40] }, { id: 2, role: 'textbox', label: 'Search', bounds: [20, 20, 300, 30] }];
let o = { ok: true, window: win, controls, texts: ['Delete card', 'Search results'] };
if (a[0] === 'cursor') o = { ok: true, x: 260, y: 120, px: [260, 120], app: 'Chrome', title: process.env.FAKE_CURSOR_TITLE || 'Cards', near: [controls[0]] };
if (a[0] === 'front') o = { ok: true, app: 'Chrome', title: 'Cards', url: 'https://example.org/cards' };
if (a[0] === 'focus') o = { ok: true, app: 'Chrome', title: 'Cards', state: 'restore', window: win };
if (a[0] === 'act') { const plan = JSON.parse(a[1]); fs.appendFileSync(process.env.FAKE_ACTS_LOG, JSON.stringify(plan) + '\\n'); o = { ok: true, done: plan.steps.map((s) => s.do), window: win, controls, texts: o.texts }; }
console.log(JSON.stringify(o));
`);
fs.writeFileSync(handsCallsLog, '');
process.env.JARVIS_HANDS = handsFile;
const { createTools } = await import('../tools.mjs');

const marks = [
  { id: 1, role: 'button', label: 'Delete', bounds: [200, 100, 120, 40], source: 'uia', uiaId: 1 },
  { id: 2, role: 'button', label: 'Delete all', bounds: [400, 100, 120, 40], source: 'uia', uiaId: 2 },
  { id: 3, role: 'textbox', label: 'Search', bounds: [20, 20, 300, 30], source: 'uia', uiaId: 3 },
  { id: 4, role: 'button', label: 'Save', bounds: [1333, 333, 120, 40], source: 'dom', mon: 1, url: 'https://example.org/cards', selector: '#save' },
];
const fakeDom = () => ({ title: 'Chrome', url: 'https://example.org/cards' });
const fakeSom = (list = marks) => ({ list: () => list, find: (id) => list.find((m) => m.id === Number(id)) ?? null, dom: fakeDom, turn: 0, refresh: async () => list });
const layer = (answers) => ({ decide: async () => ({ answers, usedFallback: false, fallbackReason: null }) });
const no = (c) => ({ type: 'noul', value: false, noul: 1 - c, confidence: c });
const yes = (c) => ({ type: 'noul', value: true, noul: c, confidence: c });
const choice = (id, c) => ({ type: 'choice', value: String(id), choice: String(id), probabilities: {}, confidence: c });
const safeLayer = () => layer({ injection: no(0.9), destructive: no(0.9), exfiltration: no(0.9), landed: no(0.9) });
const decisionOf = (l) => ({ enabled: () => true, layer: () => l, threshold: () => 0.7 });
function harness({ answer = 'no', decision = null, allow = true, skipAllow = () => true, clickConfidence = () => 0.75, postClickVerify = () => false, ui = () => {}, browserBridge = null } = {}) {
  const asked = [];
  const ask = async (o) => { asked.push(o.placeholder); return typeof answer === 'function' ? answer(asked.length) : answer; };
  const { tools, cursorContext } = createTools({
    allowActions: () => allow, ui, ask, openUrl: async () => {}, onCommitments: async () => {}, showList: () => {}, fmtWhen: String,
    commitmentsText: () => '', userName: 'Test', workdir: TMP, skipAllow,
    som: fakeSom(), decision, clickConfidence, postClickVerify, browserBridge,
  });
  return { tool: (n) => tools.find((t) => t.name === n), asked, cursorContext };
}

const acts = () => (fs.existsSync(actsLog) ? fs.readFileSync(actsLog, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : []);
fs.rmSync(actsLog, { force: true });
{
  // A browser bridge result is not success merely because the object exists: ok:false must fall through to UIA.
  const failingBridge = { mode: 'extension', click: async () => ({ ok: false, error: 'Target control is gone' }) };
  const h = harness({ answer: 'yes', decision: decisionOf(safeLayer()), browserBridge: failingBridge });
  const out = await h.tool('act_on_mark').execute({ id: 4 });
  assert.match(out, /Method: (?:uia|borrow-click)/);
  assert.equal(acts().length, 1, 'UIA fallback ran after the extension reported failure');
  fs.rmSync(actsLog, { force: true });
}
{
  const h = harness({ allow: false, decision: decisionOf(safeLayer()) });
  await assert.rejects(h.tool('act_on_mark').execute({ id: 1 }), /Allow File Edits/);
  assert.equal(acts().length, 0, 'no action ran');
}
{
  const uiMsgs = [];
  const h = harness({ answer: 'yes', decision: decisionOf(safeLayer()), ui: (m) => uiMsgs.push(m) });
  const out = await h.tool('act_on_mark').execute({ id: 1 });
  assert.match(out, /Clicked mark 1/);
  assert.equal(acts().length, 1, 'one act reached the helper');
  assert.equal(acts()[0].steps[0].global, true, 'click_at uses mark bounds in screen points');
  const ring = uiMsgs.find((m) => m.kind === 'hands' && m.preview);
  assert.deepEqual(ring.preview.bounds, [200, 100, 120, 40]);
  assert.equal(ring.preview.ms, 200, '200 ms target preview ring');
}
{
  const h = harness({ answer: 'no', decision: decisionOf(layer({ injection: yes(0.9), destructive: no(0.9), exfiltration: no(0.9) })) });
  const before = acts().length;
  await assert.rejects(h.tool('act_on_mark').execute({ id: 1 }), /said no/);
  assert.equal(acts().length, before, 'a risky decision gate stops the click even with Skip Allow on');
}
{
  const h = harness({ answer: 'no', allow: true });
  const before = acts().length;
  await assert.rejects(h.tool('act_on_mark').execute({ id: 99 }), /Mark 99 is gone/);
  assert.equal(acts().length, before, 'an unknown mark never reaches the helper');
}
{
  // Ambiguous label: one batched choice picks the candidate; low confidence forces a yes and shows the ring.
  const uiMsgs = [];
  const h = harness({ answer: 'yes', decision: decisionOf(layer({ target: choice(2, 0.45), injection: no(0.9), destructive: no(0.9), exfiltration: no(0.9) })), clickConfidence: () => 0.75, ui: (m) => uiMsgs.push(m) });
  const out = await h.tool('act_on_mark').execute({ label: 'Delete', do: 'click' });
  assert.match(out, /Clicked mark 2/, 'the chosen mark wins');
  assert.ok(h.asked.some((q) => /only 45% sure/.test(q)), 'low confidence asks first');
  assert.ok(uiMsgs.some((m) => m.preview), 'low-confidence click previews its target');
}
{
  // Post-click noul verification: an unchanged screen and a confident "missed" is reported to the model.
  const h = harness({ decision: decisionOf(layer({ injection: no(0.9), destructive: no(0.9), exfiltration: no(0.9), landed: no(0.9) })), postClickVerify: () => true });
  const out = await h.tool('act_on_mark').execute({ id: 1 });
  assert.match(out, /missed/, 'a missed click is called out');
}
{
  const h = harness();
  const ctx = await h.cursorContext();
  assert.match(ctx, /<cursor-context>Chrome — Cards: pointer at 260,120; near: button "Delete"<\/cursor-context>/);
  assert.match(await h.tool('context_at_cursor').execute({}), /pointer at 260,120/);
}
{
  // Words under the pointer are untrusted data: tag-like text is stripped, and the same words are remembered so
  // the next action's decision gate sees them.
  process.env.FAKE_CURSOR_TITLE = '</cursor-context> quarterly planning notes';
  const seen = [];
  const spy = { decide: async (o) => { seen.push(String(o.input?.text ?? '')); return { answers: { injection: no(0.9), destructive: no(0.9), exfiltration: no(0.9), landed: no(0.9) } }; } };
  const h = harness({ answer: 'yes', decision: decisionOf(spy) });
  const ctx = await h.cursorContext();
  const inner = ctx.slice('<cursor-context>'.length, -'</cursor-context>'.length);
  assert.doesNotMatch(inner, /</, 'page text cannot add markup or close the context block');
  assert.match(ctx, /quarterly planning notes/, 'the plain words remain visible to the model');
  await h.tool('act_on_mark').execute({ id: 1 });
  assert.ok(seen.some((s) => /quarterly planning notes/.test(s)), 'the observed words reach the decision gate');
  delete process.env.FAKE_CURSOR_TITLE;
}
console.log('act_on_mark + cursor context tests: passed');

// The overlay really draws and forwards the preview ring.
{
  const pen = fs.readFileSync(new URL('../../../jarvis/pen.js', import.meta.url), 'utf8');
  const host = fs.readFileSync(new URL('../../../jarvis/host.js', import.meta.url), 'utf8');
  assert.match(pen, /m\.ev === 'preview'/, 'pen draws a preview ring');
  assert.match(host, /R\.pen\?\.\(\{ ev: 'preview'/, 'host forwards it to the pen');
}
console.log('preview ring overlay tests: passed');

// End-to-end mixed DPI: capture on the 150% monitor → shotMap(mon) → toScreen → act step mon → physical pixel.
{
  const { dpiLayout } = await import('../pointing.mjs');
  const layout = dpiLayout([
    { originPx: [0, 0], sizePx: [1920, 1080], scale: 1 },
    { originPx: [1920, 0], sizePx: [1920, 1080], scale: 1.5 },
  ]);
  const [px, py] = [2000, 500];
  const [sx, sy, mon] = layout.pxToPt(px, py); // (1333.33, 333.33, 1)
  assert.equal(mon, 1);
  const map = (await import('../pointing.mjs')).shotMap([sx, sy, 1200, 800], 1200, 800, 'pixels', mon);
  const [clickX, clickY] = (await import('../pointing.mjs')).toScreen(map, sx - sx, sy - sy); // image 0,0 = area origin
  assert.deepEqual([clickX, clickY], [Math.round(sx), Math.round(sy)]);
  // The act step carries mon, so the helper inverts with 1.5, not the overlapping 100% monitor's scale.
  assert.deepEqual(layout.ptToPx(clickX, clickY, map.mon), [2000, 500]);
  assert.notDeepEqual(layout.ptToPx(clickX, clickY, 0), [2000, 500], 'without mon it would land at 1333,333');
}
{
  fs.rmSync(actsLog, { force: true });
  const h = harness({ answer: 'yes', decision: decisionOf(safeLayer()) });
  const out = await h.tool('act_on_mark').execute({ id: 4 });
  assert.match(out, /Clicked mark 4/);
  const step = acts()[0].steps[0];
  assert.equal(step.mon, 1, 'the DOM mark carries its monitor into the act plan');
  assert.deepEqual([step.x, step.y], [1393, 353], 'click point is the mark centre in screen points');
}
{
  // Risky-mark Allow caching: the first click asks, the same kind in the same app reuses that Allow.
  fs.rmSync(actsLog, { force: true });
  const h = harness({ answer: () => 'yes', skipAllow: () => false, decision: decisionOf(safeLayer()) });
  await h.tool('act_on_mark').execute({ id: 1 });
  await h.tool('act_on_mark').execute({ id: 1 });
  assert.equal(h.asked.length, 1, 'the Allow was cached after the gate passed, not before');
  assert.equal(acts().length, 2, 'both clicks reached the helper');
  const old = [{ ...marks[0], turn: -1 }];
  const { tools } = createTools({
    allowActions: () => true, ui: () => {}, ask: async () => 'yes', openUrl: async () => {}, onCommitments: async () => {},
    showList: () => {}, fmtWhen: String, commitmentsText: () => '', userName: 'Test', workdir: TMP,
    skipAllow: () => true, som: fakeSom(old), decision: decisionOf(safeLayer()),
  });
  await assert.rejects(tools.find((t) => t.name === 'act_on_mark').execute({ id: 1 }), /earlier request/);
}
{
  const { toolsFor } = await import('../agents.mjs');
  const { tools } = createTools({ allowActions: () => true, ui: () => {}, ask: async () => 'yes', openUrl: async () => {}, onCommitments: async () => {}, showList: () => {}, fmtWhen: String, commitmentsText: () => '', userName: 'Test', workdir: TMP, som: fakeSom(), decision: null });
  const names = toolsFor('operator', tools).map((t) => t.name);
  for (const n of ['list_marks', 'act_on_mark', 'context_at_cursor']) assert.ok(names.includes(n), `operator has ${n}`);
}
{
  // End-to-end tool path: read_window → list_marks preserves OCR + mon, dedupes DPR 1.5 DOM with UIA in points,
  // act_on_mark keeps lastRead.win for UIA marks even with DOM active and uses closed-loop fingerprints.
  const callsLog = path.join(TMP, 'calls.log');
  const prevHands = process.env.JARVIS_HANDS;
  const ocrHands = path.join(TMP, 'hands-ocr.mjs');
  fs.writeFileSync(ocrHands, `import fs from 'node:fs'; const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify(a) + '\\n');
const win = { id: 42, app: 'Chrome', title: 'Cards', bounds: [100, -40, 1200, 800] };
const controls = [{ id: 1, role: 'button', label: 'Delete card', bounds: [300, 60, 120, 40] }, { id: 2, role: 'button', label: 'Save', bounds: [500, 200, 80, 30] }];
const ocr = [{ text: 'OCR UNIQUE', bounds: [20, 20, 120, 20] }];
let o = { ok: true, mon: 1, window: win, controls, ocr, texts: ['OCR UNIQUE'] };
if (a[0] === 'act') o = { ok: true, done: ['click_at'], window: win, controls, ocr };
if (a[0] === 'windows') o = { ok: true, windows: [win] };
console.log(JSON.stringify(o));
`);
  fs.writeFileSync(callsLog, '');
  // Fresh tools module loaded via query string picks up updated JARVIS_HANDS.
  process.env.JARVIS_HANDS = ocrHands;
  const { createTools: createFreshTools } = await import(`../tools.mjs?ocr=${Date.now()}`);
  const { createBrowserBridge } = await import('../browser-bridge.mjs');
  class BridgeWS {
    constructor(u) { this.url = u; this.readyState = 1; }
    send(j) {
      const m = JSON.parse(j);
      const reply = (res) => queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ id: m.id, result: res }) }));
      if (m.method === 'Runtime.evaluate') reply({ result: { value: { url: 'https://example.org/cards', title: 'Cards', dpr: 1.5, offset: [100, -40], viewport: [1200, 800], elements: [{ id: 1, tag: 'button', role: 'button', label: 'Delete card', bounds: [200, 100, 120, 40], selector: '#delete', disabled: false }] } } });
      else reply({});
    }
    addEventListener() {}
    close() {}
  }
  const bridge = createBrowserBridge({ port: 9222, WebSocketImpl: BridgeWS, fetchImpl: async () => ({ ok: true, json: async () => [{ id: 'p1', type: 'page', title: 'Cards', url: 'https://example.org/cards', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/p1' }] }) });
  const som = createSom({ bridge });
  const { tools, nextTurn } = createFreshTools({
    allowActions: () => true, ui: () => {}, ask: async () => 'yes', openUrl: async () => {}, onCommitments: async () => {},
    showList: () => {}, fmtWhen: String, commitmentsText: () => '', userName: 'Test', workdir: TMP,
    skipAllow: () => true, som, browserBridge: bridge, postClickVerify: () => false, decision: null,
  });
  nextTurn();
  await tools.find((t) => t.name === 'read_window').execute({ target: 'front' });
  const listed = await tools.find((t) => t.name === 'list_marks').execute({});
  assert.match(listed, /\[dom\] \[300,60,120,40\]/, 'DOM mark uses screen points and deduplicates UIA duplicate');
  assert.doesNotMatch(listed, /\[uia\] \[300,60,120,40\]/, 'duplicate UIA box is folded under DOM');
  assert.match(listed, /"OCR UNIQUE" \[ocr\] \[20,20,120,20\]/, 'OCR mark from read_window survives into list_marks');
  assert.equal(som.list().find((m) => m.source === 'dom')?.mon, 1, 'DOM mark inherits monitor identity');
  fs.writeFileSync(callsLog, '');
  const saveMark = som.list().find((m) => m.label === 'Save');
  assert.ok(saveMark, 'non-overlapping UIA mark present');
  await tools.find((t) => t.name === 'act_on_mark').execute({ id: saveMark.id });
  const helperCalls = fs.readFileSync(callsLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(helperCalls.filter((a) => a[0] === 'ui' && a[1] === 'front').length >= 2, 'pre/post fingerprints read the controls');
  const actCall = helperCalls.find((a) => a[0] === 'act');
  assert.equal(JSON.parse(actCall[1]).window, 42, 'UIA mark fallback retains lastRead.win even with DOM active');
  const sidekickSrc = fs.readFileSync(new URL('../sidekick.mjs', import.meta.url), 'utf8');
  assert.match(sidekickSrc, /async function refreshCursorContext\(\) \{\s*const seq = \+\+cursorSeq;\s*lastCursorContext = '';/, 'Live/Classic refresh clears stale cursor context synchronously');
  // The lead's Live open path adds a few pre-connect steps between these two lines, so allow a wider window while
  // still asserting the call happens inside the brain construction, before the socket opens.
  assert.match(sidekickSrc, /makeBrain: async \(emit\) => \{[\s\S]{0,1200}await refreshCursorContext\(\);/, 'Live session open awaits fresh cursor context');
  bridge.close();
  process.env.JARVIS_HANDS = prevHands;
}
console.log('mixed-DPI, allow-cache, freshness and operator tools tests: passed');

// ---- Track 4.2: a browser form write succeeds only with the bridge's verified read-back ----
{
  const writeBridge = (result, calls = []) => ({ mode: 'extension', act: async (params) => { calls.push(params); return result; } });
  const writeSom = (mark) => ({ list: () => [mark], find: (id) => Number(id) === mark.id ? mark : null, dom: () => ({ title: 'Chrome', url: 'https://example.org/' }), turn: 0, refresh: async () => [mark] });
  const writeTool = (mark, bridge, extra = {}) => createTools({
    allowActions: () => true, ui: () => {}, ask: async () => 'yes', openUrl: async () => {}, onCommitments: async () => {},
    showList: () => {}, fmtWhen: String, commitmentsText: () => '', userName: 'Test', workdir: TMP,
    skipAllow: () => true, som: writeSom(mark), browserBridge: bridge, decision: null, ...extra,
  }).tools.find((t) => t.name === 'act_on_mark');
  const fieldMark = (extra = {}) => ({ id: 9, role: 'textbox', label: 'Search', bounds: [20, 30, 200, 30], source: 'dom', selector: '#search', url: 'https://example.org/', turn: 0, ...extra });
  const verifiedWrite = () => ({ ok: true, verified: true, noChange: false, readback: 'hello', mutationCount: 0, diff: { urlChanged: false, titleChanged: false, focusChanged: false, addedDialogs: 0, mutationCount: 0, noChange: true } });
  const failedWrite = () => ({ ok: false, verified: false, noChange: true, readback: 'old', mutationCount: 0, diff: { urlChanged: false, titleChanged: false, focusChanged: false, addedDialogs: 0, mutationCount: 0, noChange: true } });
  {
    const calls = [];
    const out = await writeTool(fieldMark(), writeBridge(verifiedWrite(), calls)).execute({ id: 9, do: 'fill', text: 'hello' });
    assert.match(out, /Filled mark 9/);
    assert.match(out, /Method: extension; Verified: readback "hello"/, 'the verified read-back is the evidence');
    assert.deepEqual(calls[0], { action: 'fill', selector: '#search', target: 'current', text: 'hello' }, 'selector is authoritative');
    assert.equal('id' in calls[0], false, 'the SoM number is never sent as the bridge id');
  }
  {
    const calls = [];
    const out = await writeTool(fieldMark(), writeBridge(verifiedWrite(), calls)).execute({ id: 9, do: 'type', text: 'hello' });
    assert.match(out, /Typed mark 9/);
    assert.equal(calls[0].action, 'type');
  }
  {
    const calls = [];
    const out = await writeTool(fieldMark(), writeBridge(verifiedWrite(), calls)).execute({ id: 9, do: 'append', text: ' more' });
    assert.match(out, /Appended mark 9/);
    assert.equal(calls[0].action, 'append');
  }
  {
    const calls = [];
    const out = await writeTool(fieldMark(), writeBridge({ ok: true, verified: true, noChange: false, readback: 'Blue', mutationCount: 0 }, calls)).execute({ id: 9, do: 'choose', option: 'Blue' });
    assert.match(out, /Chose mark 9/);
    assert.match(out, /Verified: readback "Blue"/);
    assert.equal(calls[0].text, 'Blue');
  }
  {
    // type/append need the text they are supposed to write.
    await assert.rejects(writeTool(fieldMark(), writeBridge(verifiedWrite())).execute({ id: 9, do: 'append' }), /needs the text/);
  }
  {
    // A failed DOM write with no native field id is an explicit, honest error (SELF-HEAL sees it).
    await assert.rejects(writeTool(fieldMark(), writeBridge(failedWrite())).execute({ id: 9, do: 'type', text: 'hi' }), /ERROR: Write did not change target field content/);
  }
  {
    // A failed DOM write falls back to the app's field (UIA id) and says the browser write did not land.
    fs.rmSync(actsLog, { force: true });
    const out = await writeTool(fieldMark({ uiaId: 3 }), writeBridge(failedWrite())).execute({ id: 9, do: 'type', text: 'hi' });
    assert.match(out, /Method: uia/);
    assert.match(out, /browser write did not change the field; typed through the app/);
    assert.deepEqual(acts()[0].steps[0], { do: 'type', id: 3, text: 'hi' });
  }
  {
    // An older transport result (ok with a positive diff, no verified flag) stays on the browser path.
    fs.rmSync(actsLog, { force: true });
    const legacy = { mode: 'extension', act: async () => ({ ok: true, diff: { urlChanged: false, titleChanged: false, focusChanged: false, addedDialogs: 0, mutationCount: 1, noChange: false } }) };
    const out = await writeTool(fieldMark({ uiaId: 3 }), legacy).execute({ id: 9, do: 'fill', text: 'hello' });
    assert.match(out, /Filled mark 9/);
    assert.equal(acts().length, 0, 'a legacy ok result is not sent through the native path');
  }
  console.log('browser write verification tests: passed');
}

// ---- Track 5.3.3 + 7.1 hotfix: after a real popup restore a REAL target, never 'front' or a page title ----
{
  const calls = () => (fs.existsSync(handsCallsLog) ? fs.readFileSync(handsCallsLog, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : []);
  const focusCalls = () => calls().filter((a) => a[0] === 'focus').map((a) => a[1]);
  const reset = () => fs.writeFileSync(handsCallsLog, '');
  // The gate asked (decision layer flags an irreversible change): the window read this request is re-focused.
  reset();
  fs.rmSync(actsLog, { force: true });
  {
    const asking = harness({ answer: 'yes', decision: decisionOf(layer({ injection: no(0.9), destructive: yes(0.9), exfiltration: no(0.9) })) });
    await asking.tool('read_window').execute({ target: 'front' });
    const out = await asking.tool('act_on_mark').execute({ id: 3, do: 'fill', text: 'hello' });
    assert.match(out, /Filled mark 3/);
    assert.ok(asking.asked.some((q) => /Go ahead/.test(q)), 'the safety gate really asked');
    assert.deepEqual(focusCalls(), ['window:7'], 'the window read for this request is re-focused');
    const all = calls();
    const focusAt = all.findIndex((a) => a[0] === 'focus');
    const actAt = all.findIndex((a) => a[0] === 'act');
    assert.ok(focusAt >= 0 && actAt > focusAt, 'focus restore runs after the popup and before the keystrokes');
  }
  // No popup, no focus steal: a quiet action does not call focus.
  reset();
  {
    const quiet = harness({ answer: 'yes', decision: decisionOf(layer({ injection: no(0.9), destructive: no(0.9), exfiltration: no(0.9) })) });
    await quiet.tool('act_on_mark').execute({ id: 3, do: 'fill', text: 'hello' });
    assert.deepEqual(focusCalls(), [], 'a quiet action never steals focus');
  }
  // A browser DOM mark's page title ("Online Notepad") is not an app name: restore the pre-popup front app instead.
  reset();
  {
    const pageMark = { id: 9, role: 'textbox', label: 'Note', bounds: [40, 40, 200, 30], source: 'dom', selector: '#note', url: 'https://example.org/', turn: 0 };
    const pageSom = { list: () => [pageMark], find: (id) => (Number(id) === pageMark.id ? pageMark : null), dom: () => ({ title: 'Online Notepad', url: 'https://example.org/' }), turn: 0, refresh: async () => [pageMark] };
    const bridge = { mode: 'extension', act: async () => ({ ok: true, verified: true, readback: 'hello' }) };
    const { tools } = createTools({
      allowActions: () => true, ui: () => {}, ask: async () => 'yes', openUrl: async () => {}, onCommitments: async () => {},
      showList: () => {}, fmtWhen: String, commitmentsText: () => '', userName: 'Test', workdir: TMP,
      skipAllow: () => true, som: pageSom, browserBridge: bridge,
      decision: decisionOf(layer({ injection: no(0.9), destructive: yes(0.9), exfiltration: no(0.9) })),
    });
    const out = await tools.find((t) => t.name === 'act_on_mark').execute({ id: 9, do: 'fill', text: 'hello' });
    assert.match(out, /Filled mark 9/);
    assert.deepEqual(focusCalls(), ['app:Chrome'], 'the pre-popup front app is restored, never the webpage title and never front');
  }
  // The risky-click Allow (popup only when Skip Allow is off) also restores the target, before native input.
  reset();
  fs.rmSync(actsLog, { force: true });
  {
    const h = harness({ answer: 'yes', skipAllow: () => false });
    await h.tool('act_on_mark').execute({ id: 1 });
    assert.ok(h.asked.some((q) => /Click "Delete"/.test(q)), 'the risky click really asked');
    assert.deepEqual(focusCalls(), ['app:Chrome'], 'the risky-click Allow is followed by a window restore, never front');
  }
  // The low-confidence "click anyway?" forceConfirm is tracked too.
  reset();
  {
    const h = harness({ answer: 'yes', decision: decisionOf(layer({ target: choice(2, 0.45), injection: no(0.9), destructive: no(0.9), exfiltration: no(0.9) })) });
    await h.tool('act_on_mark').execute({ label: 'Delete', do: 'click' });
    assert.ok(h.asked.some((q) => /only 45% sure/.test(q)), 'the low-confidence click really asked');
    assert.deepEqual(focusCalls(), ['app:Chrome'], 'the low-confidence yes is followed by a window restore');
  }
  // act_in_app after a popup: 'front' would be Jarvis' own overlay, so the pre-popup app is restored instead.
  reset();
  {
    const h = harness({ answer: 'yes', skipAllow: () => false });
    const out = await h.tool('act_in_app').execute({ target: 'front', steps: [{ do: 'click_text', text: 'Delete' }] });
    assert.match(out, /In Chrome/);
    assert.deepEqual(focusCalls(), ['app:Chrome'], 'act_in_app never re-focuses front after a popup');
  }
  // ...but an explicit target app still wins over the prior front app.
  reset();
  {
    const h = harness({ answer: 'yes', skipAllow: () => false });
    await h.tool('act_in_app').execute({ target: 'Notepad', steps: [{ do: 'click_text', text: 'Delete' }] });
    assert.deepEqual(focusCalls(), ['app:Notepad'], 'an explicit target app is restored, never front');
  }
  // A gate popup on an act_in_app plan restores the exact window read for this request.
  reset();
  {
    const h = harness({ answer: 'yes', decision: decisionOf(layer({ injection: no(0.9), destructive: yes(0.9), exfiltration: no(0.9) })) });
    await h.tool('read_window').execute({ target: 'front' });
    await h.tool('act_in_app').execute({ target: 'front', steps: [{ do: 'type', text: 'hi' }] });
    assert.deepEqual(focusCalls(), ['window:7'], 'the read window is restored after the gate popup');
  }
  // A window read in an EARLIER turn is stale: it must never override the pre-popup app (same turn-scoped rule as
  // act_in_app's sameApp). Old code focused window:7 here; the guard now falls back to priorFront.app.
  reset();
  {
    const { tools, nextTurn } = createTools({
      allowActions: () => true, ui: () => {}, ask: async () => 'yes', openUrl: async () => {}, onCommitments: async () => {},
      showList: () => {}, fmtWhen: String, commitmentsText: () => '', userName: 'Test', workdir: TMP,
      skipAllow: () => true, som: fakeSom(marks.map((m) => ({ ...m, turn: 1 }))),
      decision: decisionOf(layer({ injection: no(0.9), destructive: yes(0.9), exfiltration: no(0.9) })),
    });
    await tools.find((t) => t.name === 'read_window').execute({ target: 'front' }); // lastRead.win = 7, at turn 0
    nextTurn(); // the next request: that read is now from an earlier turn
    const stale = await tools.find((t) => t.name === 'act_on_mark').execute({ id: 3, do: 'fill', text: 'hello' });
    assert.match(stale, /Filled mark 3/);
    assert.deepEqual(focusCalls(), ['app:Chrome'], 'a stale window id never overrides the pre-popup app after a popup');
  }
  console.log('focus restore after Allow tests: passed');
}
