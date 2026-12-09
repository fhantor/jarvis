// Step 3: HUD status labels, LIVE_CORE_TOOLS wiring, and LiveVision ROI auto-switching tests.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { statusLabelForTool } from '../hud.mjs';
import { createLiveVision } from '../livevision.mjs';

// ---------- statusLabelForTool ----------
assert.equal(statusLabelForTool('read_youtube'), 'Reading YouTube transcript…');
assert.equal(statusLabelForTool('read_reddit'), 'Reading Reddit thread…');
assert.equal(statusLabelForTool('web_search'), 'Searching web…');
assert.equal(statusLabelForTool('web_fetch'), 'Searching web…');
assert.equal(statusLabelForTool('inspect_browser_errors'), 'Inspecting browser console…');
assert.equal(statusLabelForTool('diagnose_system'), 'Running system diagnostics…');
assert.equal(statusLabelForTool('draw'), 'Drawing visual card…');
assert.equal(statusLabelForTool('zoom_cursor_region'), 'Zooming near cursor…');
assert.equal(statusLabelForTool('read_clipboard'), 'Reading clipboard…');
assert.equal(statusLabelForTool('rollback_fix'), 'Rolling back file…');
assert.equal(statusLabelForTool('send_agent'), 'Delegating to background agent…');
assert.equal(statusLabelForTool('custom_tool'), 'Running custom_tool…');

// ---------- sidekick LIVE_CORE_TOOLS includes Step 2 + Step 3 tools ----------
const side = fs.readFileSync(fileURLToPath(new URL('../sidekick.mjs', import.meta.url)), 'utf8');
const coreMatch = /const LIVE_CORE_TOOLS = new Set\(\[([\s\S]*?)\]\);/.exec(side);
assert.ok(coreMatch, 'LIVE_CORE_TOOLS block exists in sidekick.mjs');
const block = coreMatch[1];
for (const name of ['read_youtube', 'read_reddit', 'inspect_browser_errors', 'diagnose_system', 'rollback_fix', 'zoom_cursor_region', 'read_clipboard']) {
  assert.ok(block.includes(`'${name}'`), `LIVE_CORE_TOOLS includes ${name}`);
}

// ---------- Step 4: new tools animate correctly and legacy embeddings keep backfilling ----------
for (const name of ['read_youtube', 'read_reddit', 'inspect_browser_errors', 'diagnose_system', 'rollback_fix', 'zoom_cursor_region', 'read_clipboard']) {
  assert.ok(side.includes(`case '${name}':`), `anim() includes ${name}`);
}
assert.match(side, /const backfillTimer = setInterval\(async \(\) =>/, 'periodic backfill timer exists');
assert.match(side, /r\.checked === 0\) clearInterval\(backfillTimer\)/, 'periodic backfill stops once no legacy rows remain');

// ---------- liveVision auto ROI target switches to 'front' when active window < 75% of screen ----------
{
  const seenTargets = [];
  const smallWinVision = createLiveVision({
    roiMode: 'full',
    getActiveWindowBounds: async () => [100, 100, 800, 600], // 480k px (~23% of 1080p)
    getScreenBounds: async () => [0, 0, 1920, 1080],
    captureFrame: async (_reason, { target }) => {
      seenTargets.push(target);
      return { data: Buffer.from(`frame-${seenTargets.length}`), mimeType: 'image/jpeg' };
    },
    pushImage: () => {},
    intervalMs: 0,
    minGapMs: 0,
  });
  smallWinVision.start();
  await new Promise((r) => setTimeout(r, 30));
  smallWinVision.stop();
  assert.equal(seenTargets[0], 'front', 'auto-switches to front window ROI when < 75% of screen');
}
console.log('sidekick HUD & ROI tests: passed');
