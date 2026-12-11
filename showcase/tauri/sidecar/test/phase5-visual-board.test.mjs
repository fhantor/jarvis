// Phase 5: safe visual-board normalization, deterministic flowcharts, UI payloads and idempotent bridge close.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveToolSchema } from '@kenkaiiii/gg-ai';
import { boardToMarkdown, normalizeVisualBoard, renderFlowchartSvg, sanitizeSvg } from '../visual-board.mjs';
import { createTools } from '../tools.mjs';
import { createExtBridge } from '../ext-bridge.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-visual-board-'));

{
  const raw = `<svg viewBox="0 0 120 60" onload="alert(1)" xmlns="http://www.w3.org/2000/svg">
    <script>alert(1)</script><foreignObject><div>bad</div></foreignObject>
    <a href="https://evil.test/x"><rect x="2" y="3" width="20" height="10" fill="url(javascript:alert(1))" marker-end="url(#jb-arrow)" /></a>
    <path d="M0 0 L20 20" stroke="#fff" /><text x="10" y="20">Safe &amp; sound</text>
  </svg>`;
  const safe = sanitizeSvg(raw);
  assert.match(safe, /^<svg\b/);
  assert.match(safe, /viewBox="0 0 120 60"/);
  assert.match(safe, /<rect\b/);
  assert.match(safe, /<path\b/);
  assert.match(safe, /<text\b/);
  assert.match(safe, /marker-end="url\(#jb-arrow\)"/);
  assert.doesNotMatch(safe, /script|foreignObject|onload|javascript:|https:\/\/evil/i);
  assert.equal(sanitizeSvg('<div>not svg</div>'), '');
}

{
  const nodes = [
    { id: 'a', label: 'Import model', sub: 'FBX or GLB', tone: 'accent' },
    { id: 'b', label: 'Build materials', tone: 'success' },
    { id: 'c', label: 'Validate in Unreal', tone: 'warn' },
  ];
  const edges = [{ from: 'a', to: 'b', label: 'mesh' }, { from: 'b', to: 'c', label: 'shader' }];
  const horizontal = renderFlowchartSvg({ nodes, edges, direction: 'horizontal' });
  const vertical = renderFlowchartSvg({ nodes, edges, direction: 'vertical' });
  const horizontalMarker = horizontal.match(/id="(jb-arrow-\d+)"/)?.[1];
  const verticalMarker = vertical.match(/id="(jb-arrow-\d+)"/)?.[1];
  assert.ok(horizontalMarker && verticalMarker);
  assert.notEqual(horizontalMarker, verticalMarker, 'each flowchart gets a unique arrow marker');
  for (const svg of [horizontal, vertical]) {
    assert.match(svg, /^<svg\b/);
    for (const node of nodes) assert.match(svg, new RegExp(node.label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(svg, /marker-end="url\(#jb-arrow-\d+\)"/);
    assert.match(svg, /<path d="M/);
  }
  assert.ok(horizontal.length > 0 && vertical.length > 0);
  assert.ok(vertical.includes('width="328"'), 'vertical layout keeps one node column');
  const wrapped = renderFlowchartSvg({ nodes: [{ id: 'long', label: 'Blender to Unreal Engine 5.9' }] });
  assert.match(wrapped, /5\.9/, 'second wrapped line keeps the trailing version');
}

{
  const aliased = normalizeVisualBoard({
    title: 'Alias fields',
    blocks: [
      { type: 'flowchart', nodes: [{ id: 'a', name: 'Source' }, { id: 'b', title: 'Target' }], links: [{ from: 'a', to: 'b' }] },
      { type: 'steps', steps: [{ name: 'Prepare', text: 'Clean transforms', badge: '1' }] },
      { type: 'comparison', columns: ['Option', 'Use'], rows: [['FBX', 'Rig']] },
      { type: 'checklist', steps: [{ title: 'Scale', body: 'Apply scale', checked: true }] },
      { type: 'callout', tone: 'tip', text: 'Alias body text' },
    ],
  });
  assert.equal(aliased.ok, true);
  assert.deepEqual(aliased.board.blocks.map((block) => block.type), ['svg', 'steps', 'comparison', 'checklist', 'callout']);
  assert.equal(aliased.board.blocks[1].items[0].title, 'Prepare');
  assert.equal(aliased.board.blocks[2].headers[0], 'Option');
  assert.equal(aliased.board.blocks[3].items[0].label, 'Scale');
  assert.equal(aliased.board.blocks[4].body, 'Alias body text');
}

{
  assert.equal(normalizeVisualBoard({ blocks: [] }).ok, false);
  assert.equal(normalizeVisualBoard({ title: '', blocks: [{ type: 'callout', body: 'x' }] }).ok, false);
  const normalized = normalizeVisualBoard({
    title: 'Blender to Unreal pipeline',
    subtitle: 'From source asset to a validated game-ready mesh',
    blocks: [
      { type: 'flowchart', heading: 'Flow', nodes: [{ id: 'a', label: 'Blender' }, { id: 'b', label: 'Unreal' }] },
      { type: 'steps', heading: 'Steps', items: [{ title: 'Export', body: 'Use FBX', badge: 'Step 1' }] },
      { type: 'comparison', heading: 'Compare', headers: ['Path', 'Best for'], rows: [['FBX', 'Rigged meshes'], ['GLB', 'Portable previews']] },
      { type: 'checklist', heading: 'Check', items: [{ label: 'Scale applied', checked: true }, 'Collision checked'] },
      { type: 'callout', tone: 'warn', heading: 'Caution', body: 'Check lightmap UVs.' },
      { type: 'code', heading: 'Command', lang: 'bash', code: 'blender --background scene.blend' },
      { type: 'svg', heading: 'Custom', svg: '<svg viewBox="0 0 20 20"><rect x="1" y="1" width="10" height="10" /></svg>' },
    ],
  });
  assert.equal(normalized.ok, true);
  assert.deepEqual(normalized.board.blocks.map((block) => block.type), ['svg', 'steps', 'comparison', 'checklist', 'callout', 'code', 'svg']);
  assert.equal(normalized.board.blocks[2].rows[1][1], 'Portable previews');
  const markdown = boardToMarkdown(normalized.board);
  for (const expected of ['# Blender to Unreal pipeline', '## Flow', '1. **Export**', '| Path | Best for |', '- [x] **Scale applied**', '> **WARN:**', '```bash', '[Visual diagram rendered']) {
    assert.ok(markdown.includes(expected), `Markdown includes ${expected}`);
  }
}

{
  const payloads = [];
  const noop = () => {};
  const { tools } = createTools({
    allowActions: () => true, ui: noop, ask: async () => true, openUrl: async () => {}, onCommitments: noop,
    showList: noop, fmtWhen: String, commitmentsText: () => '', userName: 'Test', workdir: tmp,
    onVisualBoard: (payload) => payloads.push(payload),
  });
  const boardTool = tools.find((tool) => tool.name === 'show_visual_board');
  assert.ok(boardTool, 'show_visual_board is registered when a UI callback exists');
  assert.equal(resolveToolSchema(boardTool).type, 'object', 'show_visual_board schema is Live-declarable');
  const parsedAliases = boardTool.parameters.parse({
    action: 'show', title: 'Schema aliases',
    blocks: [{ type: 'flowchart', nodes: [{ id: 'a', name: 'Source' }, { id: 'b', title: 'Target' }], links: [{ from: 'a', to: 'b' }] }],
  });
  assert.equal(parsedAliases.blocks[0].nodes[0].name, 'Source', 'schema preserves node aliases');
  assert.equal(parsedAliases.blocks[0].links[0].to, 'b', 'schema preserves edge aliases');
  const shown = await boardTool.execute({
    title: 'System design', subtitle: 'A safe visual explanation',
    blocks: [{ type: 'flowchart', nodes: [{ id: 'api', label: 'API' }, { id: 'db', label: 'Database' }] }],
  });
  assert.match(shown, /Visual board rendered: System design \(1 blocks\)/);
  assert.equal(payloads[0].action, 'show');
  assert.equal(payloads[0].board.title, 'System design');
  assert.match(payloads[0].markdown, /# System design/);
  assert.equal(await boardTool.execute({ action: 'close' }), 'Closed the visual board.');
  assert.deepEqual(payloads[1], { action: 'close' });
  assert.equal(await boardTool.execute({ title: '', blocks: [] }), 'Visual board requires a non-empty title.');
}

{
  const bridge = createExtBridge({ port: 0, tokenPath: path.join(tmp, 'bridge-token.json') });
  await bridge.ready;
  await bridge.close();
  await bridge.close();
  assert.equal(bridge.listening, false);
  assert.equal(bridge.port, null);
  assert.equal(bridge.bindError, null, 'double close of a healthy hub is idempotent');
}

{
  const dock = fs.readFileSync(new URL('../../../jarvis/dock.js', import.meta.url), 'utf8');
  const host = fs.readFileSync(new URL('../../../jarvis/host.js', import.meta.url), 'utf8');
  const sidekick = fs.readFileSync(new URL('../sidekick.mjs', import.meta.url), 'utf8');
  const livebrain = fs.readFileSync(new URL('../livebrain.mjs', import.meta.url), 'utf8');
  assert.match(dock, /const visualBoard = \(payload = \{\}\)/);
  assert.match(dock, /const safeSvgElement = \(raw\)/);
  assert.match(dock, /jvb-diagram-stage/);
  assert.match(dock, /const svgIntrinsicSize/);
  assert.match(dock, /get boardOpen\(\)/);
  assert.match(dock, /get boardPinned\(\)/);
  assert.match(dock, /type: 'copy_text'/);
  assert.match(dock, /R\.dockRects = \(\) => hitRects\(\)/);
  assert.match(host, /m\.type === 'visual_board'/);
  assert.match(host, /Jarvis\.dockRects\?\.\(\)/);
  assert.match(host, /Jarvis\.dock\?\.boardOpen && !Jarvis\.dock\?\.boardPinned/);
  assert.match(host, /Jarvis\.dock\.closeBoard\?\.\(\{ force: false \}\)/);
  assert.match(sidekick, /onVisualBoard: \(payload\) => emitIpc\('visual_board', payload\)/);
  assert.match(sidekick, /'show_visual_board'/);
  assert.match(sidekick, /For multi-step explanations, architecture diagrams or learning guides, call show_visual_board/);
  assert.match(livebrain, /call show_visual_board with a structured flowchart/);
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log('Phase 5 visual board tests: passed');
