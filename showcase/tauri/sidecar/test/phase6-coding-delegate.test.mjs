// Phase 6: isolated background coding delegates, process cleanup, redaction and UI/tool wiring.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveToolSchema } from '@kenkaiiii/gg-ai';
import { buildAgentInvocation, createCodingDelegate, redactSecrets, validateWorkspaceDir } from '../coding-delegate.mjs';
import { createTools } from '../tools.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-coding-delegate-'));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const waitFor = async (predicate, timeout = 4000) => {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeout) throw new Error('Timed out waiting for condition');
    await wait(30);
  }
};
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

{
  assert.equal(validateWorkspaceDir(tmp).ok, true);
  for (const blocked of [
    'C:\\Windows\\System32',
    'C:\\Program Files\\Brave',
    'C:\\Users\\Example\\AppData\\Local\\BraveSoftware\\Brave-Browser\\User Data\\Default',
    'C:\\Users\\Example\\.ssh',
    'C:\\Users\\Example\\.gnupg',
  ]) assert.equal(validateWorkspaceDir(blocked).ok, false, `blocked workspace: ${blocked}`);
  assert.equal(validateWorkspaceDir('relative\\repo').ok, false, 'workspace must be absolute');
}

{
  const text = 'sk-abcdefghijklmnopqrstuvwx AIzaABCDEFGHIJKLMNOPQRSTUVWXYZ123456 Bearer abcdefghijklmnopqrstuvwxyz ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456';
  const clean = redactSecrets(text);
  assert.doesNotMatch(clean, /sk-|AIza|Bearer\s+abc|ghp_/);
  assert.equal((clean.match(/\[REDACTED\]/g) ?? []).length, 4);
  const invocation = buildAgentInvocation('hermes', 'fix this & do not inject', tmp);
  assert.deepEqual(invocation.args, ['-z', 'fix this & do not inject'], 'prompt remains one explicit argument');
}

if (process.platform === 'win32') {
  const stub = path.join(tmp, 'stub-agent.cmd'), out = path.join(tmp, 'stub-args.txt');
  const moduleDir = path.join(tmp, 'node_modules', 'stub-agent');
  fs.mkdirSync(moduleDir, { recursive: true });
  fs.writeFileSync(path.join(moduleDir, 'cli'), `#!/usr/bin/env node\nrequire('node:fs').writeFileSync(${JSON.stringify(out)}, process.argv[2] || '', 'utf8');\n`, 'utf8');
  fs.writeFileSync(stub, '@echo off\r\n"%dp0%\\node_modules\\stub-agent\\cli" %*\r\n', 'utf8');
  const payload = 'alpha & whoami | echo injected ^ %PATH% "quoted"';
  let done;
  const completed = new Promise((resolve) => { done = resolve; });
  const delegate = createCodingDelegate({
    commandBuilder: () => ({ agent: 'custom', bin: stub, args: [payload] }),
    onComplete: (task) => done(task),
  });
  const started = delegate.startTask({ prompt: 'cmd shim safety', cwd: tmp, timeoutMs: 5000 });
  assert.equal(started.ok, true);
  const task = await completed;
  assert.equal(task.status, 'completed', JSON.stringify(task));
  assert.equal(fs.readFileSync(out, 'utf8').trim(), payload, 'batch shim receives shell metacharacters as one literal argument');
  delegate.shutdown();
}

{
  const updates = [], completes = [];
  let done;
  const completed = new Promise((resolve) => { done = resolve; });
  const delegate = createCodingDelegate({
    commandBuilder: () => ({
      agent: 'codex', bin: process.execPath,
      args: ['-e', `console.log('first Bearer abcdefghijklmnopqrstuvwxyz'); setTimeout(()=>{ console.log('finished sk-abcdefghijklmnopqrstuvwx'); }, 50);`],
    }),
    onUpdate: (task) => updates.push(task),
    onComplete: (task) => { completes.push(task); done(task); },
  });
  const started = delegate.startTask({ prompt: 'Check warnings', cwd: tmp, title: 'Warning audit', timeoutMs: 5000 });
  assert.equal(started.ok, true);
  const task = await Promise.race([completed, wait(3000).then(() => { throw new Error('coding task timed out'); })]);
  assert.equal(task.status, 'completed');
  assert.equal(task.exitCode, 0);
  assert.ok(updates.some((item) => /finished \[REDACTED\]/.test(item.lastLine)));
  assert.doesNotMatch(task.summary, /sk-|Bearer\s+abc/);
  assert.equal(completes.length, 1);
  const status = delegate.getTask(started.task.id);
  assert.equal(status.status, 'completed');
  assert.ok(status.logs.some((line) => line.includes('[REDACTED]')));
  delegate.shutdown();
}

{
  if (process.platform === 'win32') {
    const updates = [];
    const delegate = createCodingDelegate({
      commandBuilder: () => ({ agent: 'codex', bin: process.execPath, args: ['-e', 'setInterval(() => {}, 1000);'] }),
      onUpdate: (task) => updates.push(task),
    });
    const started = delegate.startTask({ prompt: 'terminate', cwd: tmp, timeoutMs: 5000 });
    await waitFor(() => updates.some((task) => task.id === started.task.id));
    const cancelled = delegate.cancelTask(started.task.id);
    assert.equal(cancelled.task.exitCode, null, 'cancellation is not overwritten by a synthetic exit code');
    assert.doesNotMatch(cancelled.task.error ?? '', /code null/i);
    delegate.shutdown();
  } else {
    let done;
    const completed = new Promise((resolve) => { done = resolve; });
    const delegate = createCodingDelegate({
      commandBuilder: () => ({ agent: 'codex', bin: process.execPath, args: ['-e', `setTimeout(() => process.kill(process.pid, 'SIGTERM'), 30); setInterval(() => {}, 1000);`] }),
      onComplete: (task) => done(task),
    });
    const started = delegate.startTask({ prompt: 'terminate', cwd: tmp, timeoutMs: 5000 });
    const task = await completed;
    assert.equal(task.status, 'failed');
    assert.equal(task.exitCode, null, 'a signal exit never becomes exit code 0');
    assert.doesNotMatch(task.error ?? '', /code null/i);
    assert.match(task.error ?? '', /signal|exited with code/i);
    delegate.shutdown();
  }
}

{
  const updates = [];
  let done;
  const completed = new Promise((resolve) => { done = resolve; });
  const delegate = createCodingDelegate({
    commandBuilder: () => ({
      agent: 'codex', bin: process.execPath,
      args: ['-e', `let n=0; const t=setInterval(()=>{ console.log('line '+n); if(++n===8){ clearInterval(t); process.exit(0); } }, 25);`],
    }),
    onUpdate: (task) => updates.push(task),
    onComplete: (task) => done(task),
  });
  const started = delegate.startTask({ prompt: 'throttle', cwd: tmp, timeoutMs: 5000 });
  await completed;
  const runningUpdates = updates.filter((task) => task.id === started.task.id && task.status === 'running');
  assert.ok(runningUpdates.length <= 3, `progress updates are throttled (${runningUpdates.length} updates)`);
  delegate.shutdown();
}

{
  const updates = [], completes = [];
  const delegate = createCodingDelegate({
    commandBuilder: () => ({ agent: 'codex', bin: process.execPath, args: ['-e', `setInterval(() => {}, 1000);`] }),
    onUpdate: (task) => updates.push(task),
    onComplete: (task) => completes.push(task),
  });
  const started = delegate.startTask({ prompt: 'abort me', cwd: tmp, title: 'Abort me', timeoutMs: 5000 });
  await waitFor(() => updates.some((task) => task.id === started.task.id && task.status === 'running'));
  delegate.shutdown('Emergency abort.');
  const stopped = delegate.getTask(started.task.id);
  assert.equal(stopped.status, 'cancelled');
  assert.equal(stopped.lastLine, 'Emergency abort.');
  assert.equal(completes.length, 0, 'shutdown emits final updates without completion announcements');
}

{
  const updates = [];
  const delegate = createCodingDelegate({
    maxConcurrent: 1,
    commandBuilder: ({ prompt }) => ({
      agent: 'codex', bin: process.execPath,
      args: ['-e', prompt === 'long'
        ? `const{spawn}=require('child_process');const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});console.log(JSON.stringify({self:process.pid,child:c.pid}));setInterval(()=>{},1000);`
        : `console.log('short');`],
    }),
    onUpdate: (task) => updates.push(task),
  });
  const long = delegate.startTask({ prompt: 'long', cwd: tmp, title: 'Long task', timeoutMs: 5000 });
  assert.equal(long.ok, true);
  await waitFor(() => updates.some((task) => task.id === long.task.id && task.lastLine.startsWith('{')));
  const pids = JSON.parse([...updates].reverse().find((task) => task.id === long.task.id)?.lastLine ?? '{}');
  const capped = delegate.startTask({ prompt: 'short', cwd: tmp, title: 'Second task' });
  assert.equal(capped.ok, false);
  assert.match(capped.error, /Maximum 1 concurrent coding tasks/);
  const cancelled = delegate.cancelTask(long.task.id);
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.task.status, 'cancelled');
  await wait(700);
  if (pids.child) assert.equal(alive(pids.child), false, 'cancelled task child process is not orphaned');
  if (pids.self) assert.equal(alive(pids.self), false, 'cancelled task parent process is gone');
  delegate.shutdown();
}

{
  const calls = [];
  const task = {
    id: 'code_test', agent: 'codex', title: 'Test task', cwd: tmp, status: 'running',
    startedAt: Date.now() - 2000, finishedAt: null, elapsedSeconds: 2, exitCode: null,
    lastLine: 'Analyzing warnings', summary: '', error: null, logs: ['one', 'two'],
  };
  const codingDelegate = {
    startTask: (args) => { calls.push(['start', args]); return { ok: true, task }; },
    getTask: (id) => id === task.id ? { ...task, logs: ['one', 'two'] } : null,
    listTasks: () => [task],
    cancelTask: (id) => { calls.push(['cancel', id]); return { ok: true, task: { ...task, status: 'cancelled' } }; },
  };
  const noop = () => {};
  const { tools } = createTools({
    allowActions: () => true, ui: noop, ask: async () => true, openUrl: async () => {}, onCommitments: noop,
    showList: noop, fmtWhen: String, commitmentsText: () => '', userName: 'Test', workdir: tmp, codingDelegate,
  });
  const tool = tools.find((item) => item.name === 'coding_agent');
  assert.ok(tool, 'coding_agent is registered');
  assert.equal(resolveToolSchema(tool).type, 'object', 'coding_agent has a flat Live-compatible schema');
  assert.match(await tool.execute({ action: 'start', prompt: 'Find warnings', cwd: tmp, title: 'Warnings' }), /Started background coding task code_test using codex/);
  assert.match(await tool.execute({ action: 'status', taskId: task.id }), /is running after 2s/);
  assert.match(await tool.execute({ action: 'list' }), /code_test \[running\]/);
  assert.equal(await tool.execute({ action: 'cancel', taskId: task.id }), 'Cancelled coding task code_test.');
  assert.deepEqual(calls.map(([kind]) => kind), ['start', 'cancel']);
  const denied = createTools({
    allowActions: () => false, ui: noop, ask: async () => true, openUrl: async () => {}, onCommitments: noop,
    showList: noop, fmtWhen: String, commitmentsText: () => '', userName: 'Test', workdir: tmp, codingDelegate,
  }).tools.find((item) => item.name === 'coding_agent');
  await assert.rejects(denied.execute({ action: 'start', prompt: 'Fix', cwd: tmp }), /Allow File Edits/);
}

{
  const sidekick = fs.readFileSync(new URL('../sidekick.mjs', import.meta.url), 'utf8');
  const livebrain = fs.readFileSync(new URL('../livebrain.mjs', import.meta.url), 'utf8');
  const host = fs.readFileSync(new URL('../../../jarvis/host.js', import.meta.url), 'utf8');
  const dock = fs.readFileSync(new URL('../../../jarvis/dock.js', import.meta.url), 'utf8');
  assert.match(sidekick, /createCodingDelegate/);
  assert.match(sidekick, /codingDelegate\.shutdown\(\)/);
  assert.match(sidekick, /codingDelegate\?\.shutdown\?\.\('Emergency abort\.'\)/);
  assert.match(sidekick, /cancel_coding_task/);
  assert.match(sidekick, /'coding_agent'/);
  assert.match(sidekick, /liveCall\?\.open/);
  assert.match(sidekick, /liveCall\.news\?\.\(note\)/);
  assert.match(sidekick, /Coding Task Done/);
  assert.match(livebrain, /delegate it immediately using coding_agent/);
  assert.match(host, /m\.type === 'coding_task'/);
  assert.match(dock, /class = 'jct-card|className = 'jct-card'/);
  assert.match(dock, /type: 'cancel_coding_task'/);
  assert.match(dock, /updateCodingTask/);
  assert.match(dock, /setInterval\(\(\) => renderCodingTasks\(\), 1000\)/);
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log('Phase 6 coding delegate tests: passed');
