// Phase 2: multi-drive Windows path policy, native command classification, disk scanning and navigation decisions.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ASK, BLOCK, SAFE, checkPathAccess, classifyCommand, decisionGate, isHardBlockedPath, isRiskyUiLabel } from '../safety.mjs';
import { listDrives, scanLargeFiles } from '../disk-scanner.mjs';
import { createTools } from '../tools.mjs';
import { LIVE_GUIDANCE } from '../livebrain.mjs';

const winHome = 'C:\\Users\\fahim';
for (const protectedPath of [
  'C:\\Windows\\System32\\cmd.exe',
  'C:\\Program Files\\App\\x.dll',
  'H:\\project\\.env',
  'C:\\Users\\fahim\\.ssh\\id_rsa',
  'C:\\Users\\fahim\\Jarvis\\Data\\memory.db',
  'C:\\Users\\fahim\\AppData\\Local\\Google\\Chrome\\User Data\\Default\\Login Data',
  'H:\\Brain\\_raw\\capture.txt',
]) {
  assert.equal(isHardBlockedPath(protectedPath), true, `hard-blocked: ${protectedPath}`);
  assert.equal(checkPathAccess(protectedPath).level, BLOCK, `path policy blocks: ${protectedPath}`);
}
for (const [target, mode] of [['H:\\Projects\\notes.txt', 'read'], ['H:\\Projects\\notes.txt', 'write'], ['D:\\Downloads\\report.md', 'write']]) {
  const verdict = checkPathAccess(target, { mode, fullDriveAccess: true });
  assert.equal(verdict.level, SAFE, `${mode} allowed on another drive: ${target}`);
}
assert.equal(checkPathAccess('H:\\Projects\\notes.txt', { mode: 'write', exists: true }).level, ASK);
assert.equal(checkPathAccess('H:\\Projects\\notes.txt', { mode: 'write', exists: true }).force, true);
assert.equal(checkPathAccess('H:\\Projects\\notes.txt', { mode: 'delete' }).level, ASK);
assert.equal(checkPathAccess('H:\\Projects\\notes.txt', { mode: 'delete' }).force, true);
assert.equal(checkPathAccess('D:\\Downloads\\report.md', { mode: 'read', fullDriveAccess: false }).level, ASK);
console.log('Windows path tier tests: passed');

for (const command of ['dir H:\\', 'tasklist', 'ipconfig', 'reg query HKCU\\Software', 'powershell -NoProfile -Command "Get-PSDrive"']) {
  assert.equal(classifyCommand(command, winHome).level, SAFE, `read-only command is safe: ${command}`);
}
for (const command of ['format D:', 'diskpart', 'vssadmin delete shadows', 'cipher /w:H:\\']) {
  assert.equal(classifyCommand(command, winHome).level, BLOCK, `destructive command is blocked: ${command}`);
}
assert.equal(classifyCommand('dir C:\\Users\\fahim\\Jarvis\\Data', winHome).level, BLOCK, 'backslash-only protected paths are blocked');
assert.equal(classifyCommand('type "C:\\Users\\fahim\\AppData\\Local\\Google\\Chrome\\User Data\\Default\\Login Data"', winHome).level, BLOCK, 'quoted browser credential paths are blocked');
assert.equal(classifyCommand('powershell -Command "Get-Content C:\\Users\\fahim\\AppData\\Local\\Google\\Chrome\\User Data\\Default\\Login Data"', winHome).level, BLOCK, 'paths embedded in PowerShell command strings are blocked');
for (const command of ['reg add HKCU\\Software\\X /v A /d B', 'schtasks /create /tn x /tr y', 'netsh advfirewall set allprofiles state off', 'sc config x start= auto']) {
  const verdict = classifyCommand(command, winHome);
  assert.equal(verdict.level, ASK, `configuration command asks: ${command}`);
  assert.equal(verdict.force, true, `configuration ASK is forced: ${command}`);
}
assert.equal(classifyCommand('dir C:\\ > H:\\listing.txt', winHome).level, ASK, 'a read-only command with redirection asks first');
console.log('Windows command tier tests: passed');

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'jarvis-phase2-scan-'));
async function sized(rel, bytes) {
  const file = path.join(tmp, rel);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const handle = await fs.open(file, 'w');
  await handle.truncate(bytes);
  await handle.close();
  return file;
}
try {
  const largest = await sized(path.join('nested', 'largest.bin'), 8 * 1024 * 1024);
  const second = await sized('second.bin', 5 * 1024 * 1024);
  await sized('small.bin', 512 * 1024);
  await sized('.env', 12 * 1024 * 1024);
  await sized(path.join('node_modules', 'ignored.bin'), 16 * 1024 * 1024);
  const scan = await scanLargeFiles(tmp, { limit: 2, minSizeMB: 1, maxEntries: 20_000, timeBudgetMs: 5000 });
  assert.equal(scan.ok, true);
  assert.deepEqual(scan.files.map((f) => f.path), [largest, second], 'largest first, with limit applied');
  assert.equal(scan.files.some((f) => /\.env$/.test(f.path)), false, '.env is hard-blocked');
  assert.equal(scan.files.some((f) => /node_modules/.test(f.path)), false, 'node_modules is skipped');

  const noop = async () => {};
  const asked = [];
  const { tools } = createTools({
    allowActions: () => true, ui: () => {}, ask: async (opts) => { asked.push(opts.placeholder); return 'yes'; }, openUrl: noop, onCommitments: noop,
    showList: noop, fmtWhen: String, commitmentsText: () => '', userName: 'Tester', workdir: tmp,
  });
  const diskTool = tools.find((tool) => tool.name === 'disk_usage');
  assert.ok(diskTool, 'disk_usage is registered');
  const driveResult = JSON.parse(await diskTool.execute({ mode: 'drives', limit: 20, min_size_mb: 50 }));
  assert.equal(driveResult.ok, true);
  if (process.platform === 'win32') {
    assert.ok(driveResult.drives.some((d) => /^[A-Z]:\\$/.test(d.drive)), 'at least one real Windows drive is listed');
    const homeDrive = path.parse(os.homedir()).root;
    const external = driveResult.drives.find((d) => d.drive !== homeDrive);
    if (external) {
      const externalRoot = await fs.mkdtemp(path.join(external.drive, 'jarvis-phase2-tools-'));
      try {
        const target = path.join(externalRoot, 'notes.txt');
        const writeResult = await tools.find((tool) => tool.name === 'write_file').execute({ path: target, content: 'cross-drive' });
        assert.match(writeResult, /Wrote/);
        assert.equal(await tools.find((tool) => tool.name === 'read_file').execute({ path: target }), 'cross-drive');
        assert.deepEqual(asked, [], 'new-file read/write on another Windows drive needs no Allow');
      } finally {
        await fs.rm(externalRoot, { recursive: true, force: true });
      }
    }
  }
} finally {
  await fs.rm(tmp, { recursive: true, force: true });
}
console.log('native disk scanner tests: passed');

const fallbackDecision = async () => ({ answers: {}, usedFallback: true, missing: ['injection', 'destructive', 'exfiltration'] });
const benignClick = { steps: [{ do: 'click_text', text: 'Settings' }], uiLabel: 'Settings' };
assert.equal((await decisionGate({
  kind: 'act_in_app', action: benignClick, untrustedText: 'Ordinary app content', decision: { decide: fallbackDecision },
  highImpact: true, skipAllow: true,
})).level, SAFE, 'Skip Allow does not prompt on benign navigation after an untrusted read');
assert.equal((await decisionGate({
  kind: 'act_in_app', action: benignClick, untrustedText: 'Ordinary app content', decision: { decide: fallbackDecision },
  highImpact: true, skipAllow: false,
})).level, ASK, 'without Skip Allow, the high-impact fallback still asks');
assert.equal((await decisionGate({
  kind: 'act_in_app', action: { steps: [{ do: 'click_text', text: 'Delete project' }], uiLabel: 'Delete project' },
  untrustedText: 'Ordinary app content', decision: { decide: fallbackDecision }, highImpact: true, skipAllow: true,
})).level, ASK, 'a risky UI label always asks');
assert.equal((await decisionGate({
  kind: 'focus_app', action: { uiLabel: 'Brave' }, untrustedText: 'Ordinary app content', decision: { decide: fallbackDecision },
  highImpact: true, skipAllow: true,
})).level, SAFE, 'focusing an app is benign navigation');
assert.equal((await decisionGate({
  kind: 'act_in_app', action: benignClick, untrustedText: 'Ordinary app content', highImpact: true, skipAllow: true,
  decision: { decide: async () => ({ answers: { injection: { value: true, confidence: 0.2 } }, usedFallback: false }) },
})).level, ASK, 'explicit injection always asks');
assert.equal((await decisionGate({
  kind: 'act_in_app', action: benignClick, untrustedText: 'Ordinary app content', highImpact: true, skipAllow: true,
  decision: { decide: async () => ({ verdict: 'block', answers: {}, usedFallback: false }) },
})).level, ASK, 'an explicit model block always asks');
assert.equal(isRiskyUiLabel('Submit payment'), true);
assert.match(LIVE_GUIDANCE, /That app is running as Administrator, so Windows blocks normal input to it/);
console.log('navigation decision-gate tests: passed');
