// Track 7.1: real-glue end-to-end reliability tests for the dual-brain Cortex work order (items 1-8).
// No network, no real hands helper, no screen: fake front/ledger/bridge inputs, a linkedom page for the extension's
// DOM engine, and temp folders under os.tmpdir() that are removed at the end. Run: npm test (auto-discovered).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { parseHTML } from 'linkedom';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-phase71-'));
process.env.HOME = process.env.USERPROFILE = TMP;
// A tiny fake hands helper: it exists so tools.mjs declares the screen/act tools. It also records the order of calls
// (a shared sequence file, so the focus-order test can prove `front` was captured before the popup) and answers
// `front` like a real browser window so the pre-popup front app is a usable focus target.
const handsFile = path.join(TMP, 'hands.mjs');
const handsSequence = path.join(TMP, 'hands-sequence.log');
process.env.PHASE71_SEQ = handsSequence;
fs.writeFileSync(handsSequence, '');
fs.writeFileSync(handsFile, `import fs from 'node:fs';
const a = process.argv.slice(2);
if (process.env.PHASE71_SEQ) fs.appendFileSync(process.env.PHASE71_SEQ, 'hands:' + a[0] + (a[1] != null ? ':' + a[1] : '') + '\\n');
const win = { id: 7, app: 'Chrome', title: 'Cards', bounds: [0, 0, 1000, 700] };
let o = { ok: true, window: win, controls: [], texts: [], done: a[0] === 'act' ? JSON.parse(a[1]).steps.map((s) => s.do) : [] };
if (a[0] === 'front') o = { ok: true, app: 'Chrome', title: 'Cards', url: 'https://example.org/' };
if (a[0] === 'focus') o = { ok: true, app: 'Chrome', title: 'Cards', state: 'restore', window: win };
console.log(JSON.stringify(o));
`);
process.env.JARVIS_HANDS = handsFile;

const { createCortexPerception } = await import('../cortex-perception.mjs');
const { createTools } = await import('../tools.mjs');
const { CORTEX_SYSTEM_PREFIX, buildCortexUserMessage, classifyToolCall, classifyTurnIntent, createConsultCortexTool, createCortexBrain } = await import('../cortex-brain.mjs');

const baseToolsOptions = () => ({
  allowActions: () => true, ui: () => {}, ask: async () => 'yes', openUrl: async () => {}, onCommitments: async () => {},
  showList: () => {}, fmtWhen: String, commitmentsText: () => '', userName: 'Test',
});

try {
  // ---- WO 7.1 item 1: SoM turn-sync end to end: perception registers the live turn, tools accept those marks ----
  {
    const mark = { id: 1, role: 'textbox', label: 'Note', bounds: [10, 10, 120, 24], selector: '[data-jarvis-id="j1"]', source: 'dom', turn: 3, state: {} };
    const perceptionTurns = [];
    const perceptionFor = (turn) => createCortexPerception({
      frontData: async () => ({ app: 'Notepad', title: 'Scratch', url: '' }),
      guiMarks: { refresh: async (options = {}) => { perceptionTurns.push({ requested: turn, got: options.turn }); return [mark]; }, list: () => [] },
      browserBridge: null,
      liveLedger: { snapshot: () => ({}) },
      getConfig: () => ({ liveVision: false }),
      getTurn: () => turn,
      log: () => {},
    });
    const packet = await perceptionFor(3).capturePerception({ needScreen: false });
    assert.deepEqual(perceptionTurns.at(-1), { requested: 3, got: 3 }, 'perception registers its marks under the live request turn');
    assert.match(packet.text, /\[#1\] textbox "Note"/, 'the refreshed mark reaches the perception packet');
    await perceptionFor(4).capturePerception({ needScreen: false });
    assert.equal(perceptionTurns.at(-1).got, 4, 'a later request registers the newer turn');

    // Wire the real tools to a mark from that same turn: the fill must not be treated as "from an earlier request".
    let activeMark = mark;
    const fakeSom = {
      turn: 3,
      list: () => [activeMark],
      find: (id) => (Number(id) === activeMark.id ? activeMark : null),
      dom: () => ({ title: '', url: '' }),
      refresh: async () => [activeMark],
    };
    const fakeBridge = { mode: 'extension', act: async () => ({ ok: true, verified: true, readback: 'hello' }) };
    const made = createTools({ ...baseToolsOptions(), workdir: TMP, som: fakeSom, browserBridge: fakeBridge });
    for (let i = 0; i < 3; i++) made.nextTurn();
    const actOnMark = made.tools.find((tool) => tool.name === 'act_on_mark');
    const out = await actOnMark.execute({ id: 1, do: 'fill', text: 'hello' });
    assert.match(out, /Filled mark 1/, 'the mark from the same turn is usable');
    assert.match(out, /Verified: readback "hello"/, 'the verified browser write is reported');
    // Negative control: the turn check is real, so an older mark still fails.
    activeMark = { ...mark, turn: 2 };
    await assert.rejects(actOnMark.execute({ id: 1, do: 'fill', text: 'hello' }), /earlier request/, 'a mark from an older turn is still rejected');
  }
  console.log('WO 7.1 item 1 (SoM turn-sync E2E): passed');

  // ---- WO 7.1 item 2: no false "Done." from the real Cortex brain or the consult_cortex tool ----
  {
    const makeBrain = (adapterResult) => createCortexBrain({
      getTools: () => [],
      adapter: { completeTurn: async () => adapterResult },
      playbook: { formatForPrompt: () => '', maybeLearnFromTurn: () => ({ saved: [] }) },
      capturePerception: async () => ({ text: '', image: null, activeWindow: '' }),
      allowActions: () => true,
      onStatus: () => {},
    });
    const variants = [
      ['timeout', { timedOut: true, error: 'Timed out', text: '' }, 'write the note', /reasoning step failed/i],
      ['Bangla timeout', { timedOut: true, error: 'Timed out', text: '' }, 'নোটটা লেখো', /[\u0980-\u09FF]/],
      ['empty answer', { text: '', toolSteps: 0 }, 'write the note', /couldn't produce a verified answer/i],
      ['steps run out', { text: '', toolSteps: 3 }, 'write the note', /ran out of steps/i],
      ['provider error', { error: 'provider down', text: '' }, 'write the note', /provider down/i],
      ['aborted turn', { aborted: true, text: '' }, 'write the note', /Cancelled/],
    ];
    for (const [label, adapterResult, utterance, expected] of variants) {
      const brain = makeBrain(adapterResult);
      const turn = await brain.handleTurn({ utterance, needScreen: false });
      assert.notEqual(turn.spoken, 'Done.', `${label}: the brain never claims a fake Done`);
      if (adapterResult.timedOut) assert.equal(turn.timedOut, true, `${label}: reported as a timeout`);
      if (adapterResult.aborted) assert.equal(turn.aborted, true, `${label}: reported as cancelled`);
      const consult = createConsultCortexTool({ cortexBrain: brain, isActive: () => true });
      const answer = await consult.execute({ utterance, need_screen: false });
      assert.notEqual(answer, 'Done.', `${label}: consult_cortex never answers Done`);
      assert.match(answer, expected, `${label}: the caller hears the real outcome`);
      if (!adapterResult.aborted) assert.match(turn.spoken, expected, `${label}: the spoken answer names the failure`);
    }
  }
  console.log('WO 7.1 item 2 (no false Done): passed');

  // ---- WO 7.1 item 3: Banglish/Bangla intent precedence, including a degraded decision-layer fallback ----
  {
    const cases = [
      ['এই পয়েন্টটা নোটপ্যাডে লেখো: কেন বাগটা হচ্ছে', 'EXECUTE', 'heuristic', 'a dictation that starts with an action verb executes'],
      ['P6 lekho file e', 'EXECUTE', 'heuristic', 'Banglish "lekho" is a direct command'],
      ['কেন বাগটা হচ্ছে ব্যাখ্যা করো', 'ADVISE', 'heuristic', 'a pure "why/explain" turn stays advisory'],
      ["Don't write that", 'DISCUSS', 'guard', 'a negated command is discussion, not execution'],
    ];
    for (const [utterance, intent, source, why] of cases) {
      const result = await classifyTurnIntent({ utterance });
      assert.equal(result.intent, intent, `${utterance}: ${why}`);
      assert.equal(result.source, source, `${utterance}: decided by the deterministic precedence rules`);
    }
    // A degraded decision layer (usedFallback) may never turn an ambiguous turn into execution.
    const degraded = { decide: async () => ({ answers: { execute: { value: true, confidence: 0.95 } }, usedFallback: true }) };
    const fallback = await classifyTurnIntent({ utterance: 'the thing we discussed yesterday', decisionLayer: degraded });
    assert.equal(fallback.intent, 'DISCUSS', 'an offline decision layer fails closed for an ambiguous turn');
    assert.equal(fallback.source, 'fallback');
  }
  console.log('WO 7.1 item 3 (Banglish/Bangla precedence): passed');

  // ---- WO 7.1 item 4: token-level redaction E2E, and the credential-screen screenshot omission ----
  {
    const perceptionFor = (ledgerText) => createCortexPerception({
      frontData: async () => ({ app: 'Brave', title: 'Docs', url: 'https://example.com/' }),
      guiMarks: { list: () => [] },
      browserBridge: null,
      liveLedger: { snapshot: () => ({ text: ledgerText }) },
      getConfig: () => ({ liveVision: false }),
      seesImages: () => true,
    });
    const prose = await perceptionFor('User mentioned api key and password rules').capturePerception({ needScreen: false });
    assert.match(prose.text, /api key and password rules/, 'ordinary prose mentioning secret words is not wiped');
    assert.doesNotMatch(prose.text, /sensitive text omitted/, 'the whole ledger is never replaced by a marker');
    const leaked = await perceptionFor('token sk-1234567890abcdef123456 leaked').capturePerception({ needScreen: false });
    assert.match(leaked.text, /\[REDACTED\]/, 'the secret token itself is redacted');
    assert.doesNotMatch(leaked.text, /sk-1234567890abcdef123456/, 'the raw token never reaches the packet');

    const frame = { buffer: Buffer.from('jpeg'), capturedAt: Date.now(), activeWindow: { app: '1Password', title: 'Vault' }, mimeType: 'image/jpeg' };
    const secret = createCortexPerception({
      frontData: async () => ({ app: '1Password', title: 'Vault', url: 'https://example.com/' }),
      guiMarks: { list: () => [] },
      getLiveVision: () => ({ lastFrame: () => frame }),
      liveLedger: { snapshot: () => ({}) },
      getConfig: () => ({ liveVision: true, cortexVision: 'on' }),
      seesImages: () => true,
    });
    const secretPacket = await secret.capturePerception({ needScreen: true });
    assert.equal(secretPacket.image, null, 'a credential screen omits the screenshot');
    assert.match(secretPacket.text, /\[screenshot omitted: sensitive credential screen\]/);
  }
  console.log('WO 7.1 item 4 (token redaction E2E): passed');

  // ---- WO 7.1 item 5: write_file append reaches disk and is verified from the read-back ----
  {
    const workdir = path.join(TMP, 'write-e2e');
    fs.mkdirSync(workdir, { recursive: true });
    const { tools } = createTools({ ...baseToolsOptions(), workdir });
    const write = tools.find((tool) => tool.name === 'write_file');
    await write.execute({ path: 'notes.txt', content: 'line one' });
    const appendText = '\nline two';
    const out = await write.execute({ path: 'notes.txt', mode: 'append', content: appendText });
    assert.equal(fs.readFileSync(path.join(workdir, 'notes.txt'), 'utf8'), 'line one\nline two', 'both lines are on disk');
    assert.match(out, /Wrote \d+ bytes \(append\)/, 'the append is reported with its byte count');
    assert.match(out, /Verified on disk \(\d+ bytes total\)/, 'the on-disk read-back is reported');
    // The tail is the real last-200-characters slice, so its own newline is preserved; only the words must be there.
    const tail = /Tail: "([\s\S]*)"$/.exec(out)?.[1] ?? '';
    assert.match(tail, /line one[\s\S]*line two/, 'the tail shows the appended text');
    const bytes = Number(/Wrote (\d+) bytes \(append\)/.exec(out)?.[1]);
    // The appended string here is "\nline two"; the tool counts its byte length (9 bytes, newline included).
    assert.equal(bytes, Buffer.byteLength(appendText, 'utf8'), 'the byte count matches the appended text');
    assert.equal(bytes, 9);
  }
  console.log('WO 7.1 item 5 (write_file append + read-back): passed');

  // ---- WO 7.1 item 6: the problem log persists across tool instances (a restart) and resolves by id ----
  {
    const workdir = path.join(TMP, 'problem-e2e');
    fs.mkdirSync(workdir, { recursive: true });
    const logTool = (inst) => createTools({ ...baseToolsOptions(), workdir, userName: `Test${inst}` }).tools.find((tool) => tool.name === 'problem_log');
    const a = logTool('A');
    const logged = await a.execute({ action: 'append', entry: 'test persistence' });
    assert.match(logged, /P1: test persistence/, 'the append returns its stamped entry');
    const file = path.join(workdir, 'problem-log.md');
    assert.ok(fs.existsSync(file), 'the log file exists in the working folder');
    const raw = fs.readFileSync(file, 'utf8');
    assert.match(raw, /# Problem log/, 'the file is created with its header');
    assert.match(raw, /P1: test persistence/);
    assert.match(raw, /- \[[^\]]*20\d\d[^\]]*\] P1: /, 'the entry carries a real app-clock stamp');
    // A brand-new tools instance over the same workspace is the app after a restart.
    const b = logTool('B');
    assert.match(await b.execute({ action: 'read' }), /test persistence/, 'a new instance reads the persisted entry');
    assert.match(await b.execute({ action: 'list' }), /P1: test persistence/, 'list returns just the entry lines');
    assert.match(await b.execute({ action: 'resolve', id: 'P1' }), /Resolved P1/);
    assert.match(await b.execute({ action: 'read' }), /\[resolved /, 'the resolved mark is on disk and read back');
    assert.match(fs.readFileSync(file, 'utf8'), /\[resolved /, 'the file itself holds the resolved mark');
  }
  console.log('WO 7.1 item 6 (persistent problem log): passed');

  // ---- WO 7.1 item 7: the real extension DOM engine, run in a vm against a linkedom page ----
  {
    const background = fs.readFileSync(new URL('../../../../extensions/jarvis-bridge/background.js', import.meta.url), 'utf8');
    const bootAt = background.indexOf("chrome.alarms.create('jarvis-keepalive'");
    assert.ok(bootAt > 0, 'the keepalive/connect boot block is present to strip');
    const source = background.slice(0, bootAt);

    const page = parseHTML(`<!doctype html><html><body>
      <input id="i1" data-jarvis-id="j1" type="text" />
      <div id="e2" data-jarvis-id="j2" contenteditable="true"></div>
      <button id="b3" data-jarvis-id="j3">Go</button>
      <div id="e4" data-jarvis-id="j4" contenteditable="true"></div>
      <input id="i5" data-jarvis-id="j5" type="text" value="same" />
      <div class="monaco-editor" style="width:400px;height:300px"><div class="view-lines">P9 line</div><textarea class="inputarea" style="width:1px;height:1px;opacity:0"></textarea></div>
      <button id="bh" style="display:none">Hidden</button>
    </body></html>`);
    const { document, window: domWindow } = page;
    // The page defaults the extension's DOM code expects: events, a no-op MutationObserver and a selection.
    domWindow.MouseEvent = class extends domWindow.Event { constructor(type, init = {}) { super(type, init); Object.assign(this, init); } };
    domWindow.MutationObserver = class { observe() {} disconnect() {} takeRecords() { return []; } };
    const selection = { rangeCount: 0, lastRange: null, getRangeAt() { return this.lastRange; }, removeAllRanges() { this.lastRange = null; }, addRange(range) { this.lastRange = range; } };
    domWindow.getSelection = () => selection;
    document.createRange = () => ({
      node: null,
      selectNodeContents(node) { this.node = node; },
      collapse() {},
      deleteContents() { if (this.node) this.node.innerHTML = ''; },
      insertNode(node) { this.node?.appendChild?.(node); },
      setStart() {}, setEnd() {}, setStartAfter() {}, setEndAfter() {},
    });
    // Chrome's execCommand('insertText') is the rich-editor path: emulate it with real text nodes and a <br> between
    // lines, so the unflattened text is exactly what the read-back must see. Like a real editor (Monaco, rich text
    // widgets) it can normalize the text it receives; the write path must still pass the raw text and verify from the
    // read-back. `lastInserted` records the raw argument the extension handed to the editor.
    let normalizeLeadingBreaks = false;
    let lastInserted = null;
    document.execCommand = (cmd, _ui, text) => {
      if (cmd !== 'insertText') return false;
      const target = selection.lastRange?.node?.nodeType === 1 ? selection.lastRange.node : document.querySelector('[contenteditable="true"]');
      if (!target) return false;
      lastInserted = String(text ?? '');
      const normalized = normalizeLeadingBreaks ? String(text ?? '').replace(/^\n+/, '') : String(text ?? '');
      target.textContent = '';
      normalized.split(/\r?\n/).forEach((line, index) => {
        if (index) target.appendChild(document.createElement('br'));
        if (line) target.appendChild(document.createTextNode(line));
      });
      return true;
    };
    const clicks = [];
    document.getElementById('b3').addEventListener('click', () => clicks.push('button'));

    // Page geometry for interactive()/visible(): linkedom lays nothing out, so the Monaco container and the hidden
    // button get real rects while everything else stays 0×0 (and is correctly filtered out).
    const monacoContainer = document.querySelector('.monaco-editor');
    const monacoTextarea = monacoContainer.querySelector('textarea.inputarea');
    domWindow.innerWidth = 1200;
    domWindow.innerHeight = 800;
    domWindow.getComputedStyle = (el) => {
      const style = String(el?.getAttribute?.('style') ?? '');
      return {
        display: /display\s*:\s*none/i.test(style) ? 'none' : 'block',
        visibility: /visibility\s*:\s*hidden/i.test(style) ? 'hidden' : 'visible',
        opacity: /opacity\s*:\s*0(?:\D|$)/i.test(style) ? '0' : '1',
      };
    };
    document.elementFromPoint = () => monacoContainer;
    monacoContainer.getBoundingClientRect = () => ({ left: 20, top: 30, width: 400, height: 300, right: 420, bottom: 330 });
    monacoTextarea.getBoundingClientRect = () => ({ left: 20, top: 30, width: 1, height: 1, right: 21, bottom: 31 });
    document.getElementById('bh').getBoundingClientRect = () => ({ left: 0, top: 0, width: 60, height: 24, right: 60, bottom: 24 });

    const tab = { id: 1, title: 'Cards', url: 'https://example.org/', active: true, windowId: 1 };
    const sandbox = {
      document, console,
      chrome: {
        tabs: { query: async () => [tab], get: async () => tab, update: async () => tab, remove: async () => {}, create: async (options) => ({ id: 2, ...options }) },
        windows: { getLastFocused: async () => ({ id: 1, tabs: [tab] }), update: async () => ({}) },
        scripting: {
          // The real extension injects this function into the page; here the page is our sandbox, so just call it.
          executeScript: async ({ func, args = [] }) => [{ result: await func(...args) }],
        },
        storage: { local: { get: async () => ({}) }, onChanged: { addListener() {} } },
        runtime: { onMessage: { addListener() {} }, onStartup: { addListener() {} }, onInstalled: { addListener() {} } },
        alarms: { create() {}, onAlarm: { addListener() {} } },
      },
      performance: { now: () => Date.now() },
      setTimeout, clearTimeout, setInterval, clearInterval,
      location: { href: 'https://example.org/' },
      navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0.0.0 Safari/537.36' },
      Event: domWindow.Event, InputEvent: domWindow.InputEvent, MouseEvent: domWindow.MouseEvent,
      PointerEvent: domWindow.PointerEvent, KeyboardEvent: domWindow.KeyboardEvent,
      URL, URLSearchParams, Map, Set, WeakMap, WeakSet, Promise, Math, Date, JSON, Object, Array, String, Number, Boolean, RegExp, Error, TypeError, Intl,
      scrollY: 0, scrollBy() {}, devicePixelRatio: 1, screen: { width: 1200, height: 800 },
      innerWidth: 1200, innerHeight: 800,
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    };
    sandbox.window = sandbox;
    const context = vm.createContext(sandbox);
    vm.runInContext('globalThis.window = globalThis;', context);
    vm.runInContext(source, context);
    const act = context.act;
    assert.equal(typeof act, 'function', 'the real act() is callable with the listeners stripped');

    // (a) An <input> whose own value accessor ignores writes can never be a fake verified fill.
    const input = document.getElementById('i1');
    Object.defineProperty(input, 'value', { configurable: true, get: () => 'abc', set: () => {} });
    const refused = await act({ action: 'fill', selector: '[data-jarvis-id="j1"]', target: 'current', text: 'xyz' });
    assert.equal(refused.ok, false, 'an unchanged field is not ok');
    assert.equal(refused.verified, false, 'the old unconditional "manualMutation" fake success is gone');
    assert.equal(refused.noChange, true, 'the real read-back says no change');
    assert.equal(refused.readback, 'abc', 'the read-back is the field own value');

    // (b) A contenteditable fill keeps the newline and is verified from the read-back.
    const editable = document.getElementById('e2');
    const rich = await act({ action: 'fill', selector: '[data-jarvis-id="j2"]', target: 'current', text: 'line one\nline two' });
    assert.equal(rich.ok, true, rich.error);
    assert.equal(rich.verified, true, 'the contenteditable write verifies from its own read-back');
    assert.match(rich.readback, /line one\nline two/, 'the read-back keeps the newline');
    assert.ok(editable.querySelector('br'), 'the newline survives as a <br>, not one flattened text run');
    assert.equal(editable.textContent.includes('\n'), false, 'the DOM was built from nodes, not a single text run');

    // (c) A button is not an editable field: honest failure and no synthetic click.
    const button = await act({ action: 'fill', selector: '[data-jarvis-id="j3"]', target: 'current', text: 'x' });
    assert.equal(button.ok, false);
    assert.equal(button.verified, false);
    assert.match(String(button.error), /not an editable text field/i);
    assert.deepEqual(clicks, [], 'no synthetic click is dispatched at a non-editable target');

    // (d) Multiline read-back: the write path passes the raw, unflattened text, the editor normalizes its leading
    // blank lines, and verification judges the editor's own read-back (not the text we handed it).
    const editable4 = document.getElementById('e4');
    normalizeLeadingBreaks = true;
    lastInserted = null;
    const multiline = await act({ action: 'fill', selector: '[data-jarvis-id="j4"]', target: 'current', text: '\n\nP9 | test line' });
    assert.equal(lastInserted, '\n\nP9 | test line', 'the raw multiline text is handed to the editor');
    assert.equal(multiline.ok, true, multiline.error);
    assert.equal(multiline.verified, true, 'the normalized read-back verifies the write');
    assert.equal(multiline.noChange, false);
    assert.equal(multiline.readback, 'P9 | test line', 'the read-back is the editor-normalized text');
    assert.equal(editable4.textContent, 'P9 | test line', 'exactly one insertion, no duplicated text');
    assert.equal((editable4.textContent.match(/P9/g) ?? []).length, 1, 'the text is not inserted twice');
    assert.equal(editable4.childNodes.length, 1, 'the normalized single line is one text node');
    normalizeLeadingBreaks = false;

    // (e) Filling a field that already holds exactly the wanted text verifies true (the value did not change, but the
    // read-back proves the wanted content is there).
    const same = await act({ action: 'fill', selector: '[data-jarvis-id="j5"]', target: 'current', text: 'same' });
    assert.equal(same.ok, true, same.error);
    assert.equal(same.verified, true, 'the already-present identical value verifies from the read-back');
    assert.equal(same.noChange, false);
    assert.equal(same.readback, 'same');

    // (f) A write the editor ignores is still a failed write: the input-value no-change case above stays the mock.

    // (g) Monaco visibility: its real 1×1 opacity-0 textarea is judged and measured through the .monaco-editor
    // container (one textbox mark with the container's 400×300 bounds), while a display:none control stays filtered.
    const pageData = await context.interactive({ target: 'current' });
    const controls = Array.isArray(pageData?.controls) ? pageData.controls : pageData?.elements ?? [];
    const monacoMark = controls.find((control) => control.tag === 'textarea');
    assert.ok(monacoMark, `the Monaco editor is not filtered out: ${JSON.stringify(controls)}`);
    assert.equal(monacoMark.role, 'textbox');
    assert.equal(monacoMark.bounds.w, 400, 'the mark is measured on the editor container, not the 1px textarea');
    assert.equal(monacoMark.bounds.h, 300);
    assert.equal(controls.some((control) => control.tag === 'button'), false, 'the display:none control is still filtered out');
    // The registry (typing target) is the real textarea, so act() can type into the editor whose mark is the container.
    const typedTargetTag = vm.runInContext(`window.__jarvisElemRegistry.get(${JSON.stringify(monacoMark.id)})?.tagName ?? ''`, context);
    assert.equal(typedTargetTag, 'TEXTAREA', 'the registered typing target is the Monaco textarea');
  }
  console.log('WO 7.1 item 7 (extension DOM verification + Monaco + multiline read-back): passed');

  // ---- WO 7.1 item 8: runtime facts live in the user message only; cache prefix stays deterministic ----
  {
    const now = 'Fri, 12 Dec 2026, 12:05:00 AM Asia/Dhaka';
    const content = buildCortexUserMessage({ utterance: 'x', now, workspace: '~/Jarvis', allowActions: true, skipAllow: false }).content;
    assert.equal(typeof content, 'string', 'a text-only turn is one string message');
    assert.match(content, /now=Fri, 12 Dec 2026, 12:05:00 AM Asia\/Dhaka/);
    assert.match(content, /workspace=~\/Jarvis/);
    assert.match(content, /allowActions=on/);
    assert.match(content, /skipAllow=off/);
    assert.doesNotMatch(CORTEX_SYSTEM_PREFIX, /20\d\d/, 'the cacheable system prefix carries no date');
    for (const fact of ['Fri, 12 Dec 2026', '~/Jarvis', 'allowActions=', 'skipAllow=']) assert.equal(CORTEX_SYSTEM_PREFIX.includes(fact), false, `prefix is free of ${fact}`);

    const sidekick = fs.readFileSync(new URL('../sidekick.mjs', import.meta.url), 'utf8');
    assert.match(sidekick, /getTurn:\s*\(\)\s*=>\s*requestNo/, 'sidekick wires the tools turn into perception');
    assert.match(sidekick, /getRuntimeContext:\s*cortexRuntimeContext/, 'sidekick injects the per-turn runtime facts');
    assert.match(sidekick, /onToolCancel:/, 'sidekick wires the cancellation UX');
    assert.match(sidekick, /stampNow:\s*\(\)\s*=>\s*stampNow\(\)/, 'sidekick stamps problem_log with the app clock');
    assert.match(sidekick, /now:\s*stampNow\(\),/, 'the runtime context carries that stamp');

    // Emulate the sidekick's stamp wording: a real date with the current year, never a bare UTC ISO string.
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    const sidekickStamp = () => `${new Date().toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' })} ${tz}`;
    const stamp = sidekickStamp();
    assert.match(stamp, new RegExp(String(new Date().getFullYear())), 'the app clock stamp has the real current year');
    const emulated = buildCortexUserMessage({ utterance: 'x', now: stamp, workspace: '~/Jarvis', allowActions: true, skipAllow: false }).content;
    assert.match(emulated, new RegExp(String(new Date().getFullYear())), 'the emulated runtime context reaches the user message');
    assert.doesNotMatch(CORTEX_SYSTEM_PREFIX, new RegExp(String(new Date().getFullYear())));
  }
  console.log('WO 7.1 item 8 (real-date injection and cache invariance): passed');

  // ---- WO 7.1 regression 1: the dictation negation guard is command-level only ----
  {
    const cases = [
      ['P1 লেখো: spoken reply never lands', 'EXECUTE', 'heuristic', 'a dictated note that opens with an action verb executes'],
      ['Write P3: said Done after a write that never happened', 'EXECUTE', 'heuristic', 'a dictation mentioning a past failure still executes'],
      ["Don't write that", 'DISCUSS', 'guard', 'a negated command is discussion, not execution'],
      ['Never click delete', 'DISCUSS', 'guard', 'a prohibited action is discussion, not execution'],
    ];
    for (const [utterance, intent, source, why] of cases) {
      const result = await classifyTurnIntent({ utterance });
      assert.equal(result.intent, intent, `${utterance}: ${why}`);
      assert.equal(result.source, source, `${utterance}: decided by ${source}`);
    }
  }
  console.log('WO 7.1 regression 1 (dictation negation guard): passed');

  // ---- WO 7.1 regression 4: problem_log resolve verifies the SPECIFIC id line, not just "some [resolved" exists ----
  {
    const workdir = path.join(TMP, 'problem-targeted');
    fs.mkdirSync(workdir, { recursive: true });
    let stamp = 0;
    const log = createTools({ ...baseToolsOptions(), workdir, stampNow: () => `STAMP ${++stamp}` }).tools.find((tool) => tool.name === 'problem_log');
    await log.execute({ action: 'append', entry: 'first issue' });
    assert.match(await log.execute({ action: 'resolve', id: 'P1' }), /Resolved P1/);
    await log.execute({ action: 'append', entry: 'second issue' });
    // A [resolved marker already exists in the file (P1); resolving P2 must still verify P2's own line.
    assert.match(await log.execute({ action: 'resolve', id: 'p2' }), /Resolved P2/);
    const resolvedLines = fs.readFileSync(path.join(workdir, 'problem-log.md'), 'utf8').split(/\r?\n/).filter((line) => /\[resolved /i.test(line));
    assert.equal(resolvedLines.length, 2, 'both ids are marked resolved, exactly once each');
    assert.match(resolvedLines.find((line) => /P1:/.test(line)) ?? '', /P1: first issue \[resolved STAMP 2\]/);
    assert.match(resolvedLines.find((line) => /P2:/.test(line)) ?? '', /P2: second issue \[resolved STAMP 4\]/);
    assert.match(await log.execute({ action: 'resolve', id: 'P2' }), /already resolved/);
  }
  console.log('WO 7.1 regression 4 (targeted problem_log resolve): passed');

  // ---- WO 7.1 regression 5: CORTEX_TOOLS carries the new mutating tools, and their tiers are deliberate ----
  {
    const sidekick = fs.readFileSync(new URL('../sidekick.mjs', import.meta.url), 'utf8');
    const cortexToolsBlock = /const CORTEX_TOOLS = new Set\(\[[\s\S]*?\]\);/.exec(sidekick)?.[0] ?? '';
    assert.ok(cortexToolsBlock, 'the CORTEX_TOOLS set is readable from sidekick.mjs');
    for (const name of ['schedule_job', 'update_job', 'save_skill', 'install_skill']) assert.match(cortexToolsBlock, new RegExp(`'${name}'`), `CORTEX_TOOLS includes ${name}`);
    for (const [name, tier] of [['schedule_job', 'mutating'], ['update_job', 'mutating'], ['save_skill', 'mutating'], ['install_skill', 'high_impact']]) {
      assert.equal(classifyToolCall(name, {}), tier, `${name} classifies as ${tier}`);
    }
  }
  console.log('WO 7.1 regression 5 (CORTEX_TOOLS + tiers): passed');

  // ---- WO 7.1 regression 6a: perception telemetry sees token redaction; plain prose stays false ----
  {
    const logs = [];
    const perceptionFor = (ledgerText) => createCortexPerception({
      frontData: async () => ({ app: 'Brave', title: 'Docs', url: '' }),
      guiMarks: { list: () => [] },
      liveLedger: { snapshot: () => ({ text: ledgerText }) },
      getConfig: () => ({ liveVision: false }),
      log: (kind, data) => logs.push({ kind, data }),
    });
    await perceptionFor('token sk-1234567890abcdef123456 leaked').capturePerception({ needScreen: false });
    assert.equal(logs.at(-1).kind, 'cortex_perception');
    assert.equal(logs.at(-1).data.redacted, true, 'token-level redaction reaches the telemetry');
    await perceptionFor('User mentioned api key and password rules').capturePerception({ needScreen: false });
    assert.equal(logs.at(-1).data.redacted, false, 'plain prose is not reported as redacted');
  }
  console.log('WO 7.1 regression 6a (perception redaction telemetry): passed');

  // ---- WO 7.1 regression 6b: focus restore captures the pre-popup front app BEFORE the prompt, never front/page title
  {
    const seqFile = handsSequence;
    fs.writeFileSync(seqFile, '');
    const mark = { id: 1, role: 'textbox', label: 'Note', bounds: [10, 10, 120, 24], source: 'uia', uiaId: 5, turn: 0 };
    const som = { turn: 0, list: () => [mark], find: (id) => (Number(id) === mark.id ? mark : null), dom: () => ({ title: 'Online Notepad', url: 'https://example.org/' }), refresh: async () => [mark] };
    const layer = { decide: async () => ({ answers: { injection: { value: false, confidence: 0.9 }, destructive: { value: true, confidence: 0.9 }, exfiltration: { value: false, confidence: 0.9 } }, usedFallback: false }) };
    const { tools } = createTools({
      ...baseToolsOptions(), workdir: TMP, som,
      decision: { enabled: () => true, layer: () => layer, threshold: () => 0.7 },
      ask: async () => { fs.appendFileSync(seqFile, 'ask\n'); return 'yes'; },
    });
    const out = await tools.find((tool) => tool.name === 'act_on_mark').execute({ id: 1, do: 'fill', text: 'hello' });
    assert.match(out, /Filled mark 1/);
    const sequence = fs.readFileSync(seqFile, 'utf8').trim().split('\n').filter(Boolean);
    const frontAt = sequence.indexOf('hands:front');
    const askAt = sequence.indexOf('ask');
    const focusAt = sequence.findIndex((line) => line.startsWith('hands:focus:'));
    assert.ok(frontAt >= 0 && askAt >= 0 && focusAt >= 0, `the popup, ask and restore all happened: ${JSON.stringify(sequence)}`);
    assert.ok(frontAt < askAt, 'the pre-popup front window is captured before the prompt');
    assert.ok(askAt < focusAt, 'the restore happens after the prompt');
    assert.ok(sequence.slice(focusAt + 1).some((line) => line.startsWith('hands:act')), 'the restore happens before the native dispatch');
    assert.equal(sequence[focusAt], 'hands:focus:app:Chrome', 'the pre-popup app is focused');
    assert.equal(sequence.some((line) => line === 'hands:focus:front'), false, 'front is never used as a focus target');
    assert.equal(sequence.some((line) => line === 'hands:focus:app:Online Notepad'), false, 'a browser page title is never used as an app');
  }
  console.log('WO 7.1 regression 6b (focus restore order/spec): passed');
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log('Phase 7.1 reliability tests: passed');
