// Phase 4: recursive DOM indexing, secret-safe state marks, DOM-diff verification and the transient highlight cursor.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildMarks, formatMarkState } from '../som.mjs';
import { createBrowserBridge } from '../browser-bridge.mjs';

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-phase4-'));
process.env.HOME = tmpHome;
process.env.USERPROFILE = tmpHome;
process.env.APPDATA = path.join(tmpHome, 'AppData', 'Roaming');
process.env.LOCALAPPDATA = path.join(tmpHome, 'AppData', 'Local');
const handsFile = path.join(tmpHome, 'hands.mjs');
fs.writeFileSync(handsFile, "console.log(JSON.stringify({ ok: true, windows: [], controls: [], texts: [] }));\n");
process.env.JARVIS_HANDS = handsFile;

assert.equal(
  formatMarkState({ checked: true, expanded: false, value: 'unreal engine 5.9' }),
  '[checked=true expanded=false val="unreal engine 5.9"]',
);
assert.doesNotMatch(formatMarkState({ value: 'correct horse battery staple' }, true), /correct horse|battery staple/);

{
  const marks = buildMarks({
    turn: 8,
    dom: {
      url: 'https://example.test/form',
      elements: [
        {
          id: 'j1', role: 'button', label: 'Subscribe', sensitive: false,
          bounds: { x: 100, y: 200, w: 160, h: 40, vpX: 90, vpY: 180, dpr: 1.5 },
          state: { expanded: false },
          selector: '[data-jarvis-id="j1"]',
        },
        {
          id: 'j2', role: 'textbox', label: 'Password', sensitive: true,
          bounds: { x: 100, y: 260, w: 220, h: 36, vpX: 90, vpY: 240, dpr: 1.5 },
          state: { value: 'never-print-this-secret' },
          selector: '[data-jarvis-id="j2"]',
        },
      ],
    },
    ocr: [
      { text: 'Subscribe', bounds: [170, 210, 24, 18] },
      { text: 'Outside', bounds: [600, 200, 70, 18] },
    ],
  });
  const button = marks.find((mark) => mark.label === 'Subscribe');
  assert.equal(button.source, 'dom');
  assert.equal(button.state.expanded, false);
  assert.deepEqual(button.bounds, [100, 200, 160, 40]);
  assert.deepEqual(button.cssBounds, [90, 180, 160, 40]);
  assert.equal(marks.some((mark) => mark.source === 'ocr' && mark.label === 'Subscribe'), false, 'OCR centered inside a DOM mark is removed');
  assert.equal(marks.some((mark) => mark.source === 'ocr' && mark.label === 'Outside'), true);
  const password = marks.find((mark) => mark.label === 'Password');
  assert.equal(password.sensitive, true);
  assert.equal(Object.hasOwn(password.state ?? {}, 'value'), false, 'sensitive values are removed before mark state is exposed');
  assert.doesNotMatch(formatMarkState(password.state, password.sensitive), /never-print-this-secret/);
}

{
  const diff = {
    urlChanged: true, url: 'https://example.test/next', titleChanged: false, title: 'Example',
    focusChanged: false, focusedTag: 'body', addedDialogs: 0, mutationCount: 2, noChange: false,
  };
  const extBridge = {
    connected: true,
    available: async () => true,
    interactive: async () => ({
      offset: [40, 50], dpr: 2, viewport: [900, 700],
      controls: [{
        id: 'j1', role: 'button', label: 'Continue', state: { expanded: true },
        bounds: { x: 140, y: 250, w: 80, h: 30, vpX: 100, vpY: 200, dpr: 2 },
        selector: '[data-jarvis-id="j1"]',
      }],
    }),
    act: async (params) => ({ ok: true, params, diff }),
  };
  const bridge = createBrowserBridge({ port: 9222, extBridge, fetchImpl: async () => { throw new Error('CDP must stay unused'); } });
  const page = await bridge.interactive();
  assert.equal(page.elements[0].state.expanded, true, 'bridge preserves live DOM state');
  assert.deepEqual(page.elements[0].screen, [140, 250, 80, 30], 'absolute extension bounds are not offset twice');
  assert.deepEqual(page.elements[0].cssBounds, [100, 200, 80, 30]);
  assert.deepEqual(page.elements[0].screenPx, [280, 500, 160, 60]);
  const result = await bridge.act({ action: 'click', selector: '[data-jarvis-id="j1"]' });
  assert.deepEqual(result.diff, diff, 'act() forwards the structured DOM diff unchanged');
  bridge.close();
}

const { createTools } = await import(`../tools.mjs?phase4=${Date.now()}`);
const mark = {
  id: 1, role: 'button', label: 'Continue', bounds: [100, 200, 80, 30], source: 'dom',
  selector: '[data-jarvis-id="j1"]', url: 'https://example.test/start', turn: 0,
};
const fakeSom = {
  list: () => [mark], find: (id) => Number(id) === 1 ? mark : null,
  dom: () => ({ title: 'Example', url: 'https://example.test/start' }), turn: 0,
  refresh: async () => [mark],
};
const toolFor = (bridge, events) => createTools({
  allowActions: () => true, ui: (event) => events.push(event), ask: async () => true,
  openUrl: async () => {}, onCommitments: () => {}, showList: () => {}, fmtWhen: String,
  commitmentsText: () => '', userName: 'Test', workdir: tmpHome, skipAllow: () => true,
  som: fakeSom, browserBridge: bridge, decision: null,
}).tools.find((tool) => tool.name === 'act_on_mark');

{
  const events = [];
  const calls = [];
  const bridge = {
    mode: 'extension',
    act: async (params) => {
      calls.push(params);
      return { ok: true, diff: { urlChanged: true, url: 'https://example.test/next', mutationCount: 3, noChange: false } };
    },
  };
  const out = await toolFor(bridge, events).execute({ id: 1 });
  assert.equal(calls[0].action, 'click');
  assert.equal(calls[0].selector, '[data-jarvis-id="j1"]');
  assert.match(out, /Method: extension; Verified: URL changed to https:\/\/example\.test\/next/);
  const highlights = events.filter((event) => event.kind === 'highlight_target');
  assert.deepEqual(highlights.map((event) => event.mode), ['point', 'click'], 'a click glides once, then pulses once');
  assert.deepEqual(highlights[0].bounds, [100, 200, 80, 30]);
  assert.equal(highlights[0].label, 'Jarvis · Clicking Continue');
  assert.equal(highlights[1].label, 'Jarvis · Continue');
  assert.ok(highlights.every((event) => event.ttlMs === 1800));
}

for (const [kind, extra, label] of [
  ['fill', { text: 'hello' }, 'Jarvis · Filling Continue'],
  ['choose', { option: 'Blue' }, 'Jarvis · Choosing Continue'],
]) {
  const events = [];
  const calls = [];
  const bridge = {
    mode: 'extension',
    act: async (params) => {
      calls.push(params);
      return { ok: true, diff: { urlChanged: false, titleChanged: false, focusChanged: false, addedDialogs: 0, mutationCount: 1, noChange: false } };
    },
  };
  await toolFor(bridge, events).execute({ id: 1, do: kind, ...extra });
  assert.equal(calls[0].action, kind);
  const highlights = events.filter((event) => event.kind === 'highlight_target');
  assert.equal(highlights.length, 1, `${kind} uses one transient target highlight`);
  assert.equal(highlights[0].mode, 'point');
  assert.equal(highlights[0].label, label);
}

{
  const events = [];
  const bridge = {
    mode: 'extension',
    act: async () => ({ ok: true, diff: { urlChanged: false, titleChanged: false, focusChanged: false, addedDialogs: 0, mutationCount: 0, noChange: true } }),
  };
  const out = await toolFor(bridge, events).execute({ id: 1 });
  assert.match(out, /Warning: no DOM\/URL\/focus change detected/);
}

{
  const extension = fs.readFileSync(new URL('../../../../extensions/jarvis-bridge/background.js', import.meta.url), 'utf8');
  assert.match(extension, /__jarvisElemRegistry/);
  assert.match(extension, /el\.shadowRoot/);
  assert.match(extension, /el\.contentDocument/);
  assert.match(extension, /new Observer\(/);
  assert.match(extension, /pointerdown[\s\S]*mousedown[\s\S]*pointerup[\s\S]*mouseup[\s\S]*'click'/);
  assert.match(extension, /noChange:/);
  assert.match(extension, /isSensitiveInput/);
  assert.match(extension, /const PING_INTERVAL_MS = 10_000/, 'the extension heartbeat pings every 10 s');
  assert.match(extension, /startHeartbeat\(ws\)/, 'the validated handshake starts the heartbeat');
  // Real writes: the field's own read-back decides the result; a synthetic manual mutation can never fake success.
  assert.match(extension, /readElementText/, 'type/fill verify the field read-back');
  assert.match(extension, /isEditableTarget/, 'only text targets are focused or clicked for typing');
  assert.match(extension, /doc\.execCommand\('insertText'/, 'rich editors are written through execCommand insertText');
  assert.match(extension, /normAfter\.includes\(normExpected\)/, 'a type/append is verified against the normalized dictated text');
  assert.match(extension, /normAfter === normText\(desiredText\)/, 'fill verifies an identical or empty value');
  assert.equal(extension.includes(String.raw`const normText = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();`), true, 'editor-normalized read-backs are compared whitespace-insensitively');
  assert.match(extension, /monacoInput[\s\S]{0,120}closest\('\.monaco-editor'\)/, 'a monaco hidden textarea is measured through its editor container');
  assert.match(extension, /topmostAtPoint\(box, doc,/, 'the topmost check uses the monaco container when needed');
  assert.match(extension, /view-lines/, 'a monaco read-back falls back to the rendered editor lines');
  assert.match(extension, /noChange: !verified/, 'an unverified write reports no change');
  assert.doesNotMatch(extension, /manualMutation/, 'writes are never faked into a DOM mutation');
  for (const selector of ['[contenteditable=""]', '[contenteditable="plaintext-only"]', '[role="textbox"]', '.cm-content', '.monaco-editor textarea.inputarea']) {
    assert.equal(extension.includes(selector), true, `interactive() includes ${selector}`);
  }

  const dock = fs.readFileSync(new URL('../../../jarvis/dock.js', import.meta.url), 'utf8');
  const host = fs.readFileSync(new URL('../../../jarvis/host.js', import.meta.url), 'utf8');
  assert.match(dock, /highlightTarget/);
  assert.match(dock, /transition: transform 180ms/);
  assert.match(dock, /Number\(ttlMs\) \|\| 1800/);
  assert.match(host, /m\.kind === 'highlight_target'/);
}

fs.rmSync(tmpHome, { recursive: true, force: true });
console.log('Phase 4 DOM engine, verification and transient cursor tests: passed');
