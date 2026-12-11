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
// A tiny fake hands helper: it only needs to exist so tools.mjs declares the screen/act tools; no test here calls it.
const handsFile = path.join(TMP, 'hands.mjs');
fs.writeFileSync(handsFile, `const a = process.argv.slice(2);
const win = { id: 7, app: 'Chrome', title: 'Cards', bounds: [0, 0, 1000, 700] };
const o = { ok: true, window: win, controls: [], texts: [], done: a[0] === 'act' ? JSON.parse(a[1]).steps.map((s) => s.do) : [] };
console.log(JSON.stringify(o));
`);
process.env.JARVIS_HANDS = handsFile;

const { createCortexPerception } = await import('../cortex-perception.mjs');
const { createTools } = await import('../tools.mjs');
const { CORTEX_SYSTEM_PREFIX, buildCortexUserMessage, classifyTurnIntent, createConsultCortexTool, createCortexBrain } = await import('../cortex-brain.mjs');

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
    </body></html>`);
    const { document, window: domWindow } = page;
    // The page defaults the extension's DOM code expects: events, a no-op MutationObserver and a selection.
    domWindow.MouseEvent = class extends domWindow.Event { constructor(type, init = {}) { super(type, init); Object.assign(this, init); } };
    domWindow.MutationObserver = class { observe() {} disconnect() {} takeRecords() { return []; } };
    const selection = { rangeCount: 0, getRangeAt: () => null, removeAllRanges() {}, addRange() {} };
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
    // lines, so the unflattened text is exactly what the read-back must see.
    document.execCommand = (cmd, _ui, text) => {
      if (cmd !== 'insertText') return false;
      const target = document.querySelector('[contenteditable="true"]');
      if (!target) return false;
      target.textContent = '';
      String(text ?? '').split(/\r?\n/).forEach((line, index) => {
        if (index) target.appendChild(document.createElement('br'));
        if (line) target.appendChild(document.createTextNode(line));
      });
      return true;
    };
    const clicks = [];
    document.getElementById('b3').addEventListener('click', () => clicks.push('button'));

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
  }
  console.log('WO 7.1 item 7 (extension DOM verification): passed');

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
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log('Phase 7.1 reliability tests: passed');
