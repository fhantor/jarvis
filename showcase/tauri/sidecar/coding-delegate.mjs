// Phase 6: bounded background coding-agent tasks with strict workspace validation and redacted progress.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const MAX_CONCURRENT = 2;
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_TIMEOUT_MS = 20 * 60 * 1000;
const MAX_LOG_LINES = 40;
const AGENT_NAMES = ['codex', 'opencode', 'hermes'];

const SECRET_PATTERNS = [
  /\bsk-(?:proj-)?[A-Za-z0-9_-]{16,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+\/-]{16,}\b/gi,
  /\bghp_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /["']?(?:api[_-]?key|access[_-]?token|bridge[_-]?token|token|secret)["']?\s*[:=]\s*["']?[^\s"',;]{8,}/gi,
];

export function redactSecrets(text) {
  let out = String(text ?? '');
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, '[REDACTED]');
  return out;
}

const normalizedPath = (value) => path.resolve(String(value ?? '')).replace(/\//g, '\\').toLowerCase();
const blockedWorkspace = (value) => {
  const p = normalizedPath(value);
  return /^[a-z]:\\windows(?:\\|$)/.test(p)
    || /^[a-z]:\\program files(?: \(x86\))?(?:\\|$)/.test(p)
    || /\\appdata\\(?:local|roaming)\\(?:bravesoftware|google\\chrome|microsoft\\edge)(?:\\|$)/.test(p)
    || /\\user data(?:\\|$)/.test(p)
    || /\\login data(?:\\|$)/.test(p)
    || /\\brave-browser(?:\\|$)/.test(p)
    || /\\\.ssh(?:\\|$)/.test(p)
    || /\\\.gnupg(?:\\|$)/.test(p);
};

export function validateWorkspaceDir(rawCwd) {
  const input = String(rawCwd ?? '').trim();
  if (!input) return { ok: false, error: 'Workspace directory (cwd) is required.' };
  if (!path.isAbsolute(input)) return { ok: false, error: `Workspace directory must be absolute: ${input}` };
  const cwd = path.resolve(input);
  if (blockedWorkspace(cwd)) return { ok: false, error: `Blocked workspace path for security: ${cwd}` };
  let real;
  try {
    if (!fs.statSync(cwd).isDirectory()) return { ok: false, error: `Not a directory: ${cwd}` };
    real = fs.realpathSync.native ? fs.realpathSync.native(cwd) : fs.realpathSync(cwd);
    if (!fs.statSync(real).isDirectory()) return { ok: false, error: `Not a directory: ${real}` };
    if (blockedWorkspace(real)) return { ok: false, error: `Blocked workspace path for security: ${real}` };
  } catch {
    return { ok: false, error: `Workspace directory does not exist: ${cwd}` };
  }
  return { ok: true, cwd: real };
}

export function buildAgentInvocation(agent, prompt, cwd) {
  const text = String(prompt ?? '').slice(0, 20_000), dir = String(cwd ?? '');
  switch (agent) {
    case 'codex': return { bin: 'codex', args: ['exec', '--cd', dir, text] };
    case 'opencode': return { bin: 'opencode', args: ['run', text] };
    case 'hermes': return { bin: 'hermes', args: ['-z', text] };
    default: return null;
  }
}

export function resolveExecutable(bin, platform = process.platform) {
  const checker = platform === 'win32' ? 'where.exe' : 'which';
  try {
    const result = spawnSync(checker, [bin], { encoding: 'utf8', windowsHide: true, timeout: 3000 });
    if (result.status !== 0 || !result.stdout) return null;
    const paths = result.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    return paths.find((item) => /\.exe$/i.test(item))
      ?? paths.find((item) => /\.com$/i.test(item))
      ?? paths.find((item) => /\.cmd$/i.test(item))
      ?? paths.find((item) => /\.bat$/i.test(item))
      ?? paths[0] ?? null;
  } catch { return null; }
}

export function detectAvailableAgent(preferred = 'auto', resolver = resolveExecutable) {
  if (preferred && preferred !== 'auto' && !AGENT_NAMES.includes(preferred)) return null;
  const order = preferred && preferred !== 'auto' ? [preferred] : AGENT_NAMES;
  for (const agent of order) {
    const invocation = buildAgentInvocation(agent, '', '.');
    const binPath = invocation ? resolver(invocation.bin) : null;
    if (binPath) return { agent, binPath };
  }
  return null;
}

function killProcessTree(child, platform = process.platform) {
  if (!child || child.killed) return;
  if (platform === 'win32' && child.pid) {
    const killed = spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 4000 });
    if (killed.status === 0) return;
  }
  try { child.kill('SIGTERM'); } catch {}
}

function resolveNodeShim(bin) {
  if (!/\.(?:cmd|bat)$/i.test(bin)) return null;
  let text;
  try { text = fs.readFileSync(bin, 'utf8'); } catch { return null; }
  const dir = path.dirname(bin);
  for (const match of text.matchAll(/"([^"]+)"/g)) {
    const raw = match[1];
    if (!/node_modules/i.test(raw)) continue;
    const expanded = raw.replace(/%~?dp0%?/gi, dir).replace(/\\/g, path.sep);
    const target = path.resolve(dir, expanded);
    if (!fs.existsSync(target)) continue;
    if (/\.(?:c?js|mjs)$/i.test(target)) return target;
    try {
      const first = fs.readFileSync(target, 'utf8').split(/\r?\n/, 1)[0]?.slice(0, 256) ?? '';
      if (/^#!.*\bnode\b/i.test(first)) return target;
    } catch {}
  }
  return null;
}

function spawnAgent(inv, cwd) {
  const options = { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] };
  if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(inv.bin)) {
    const shim = resolveNodeShim(inv.bin);
    if (!shim) throw new Error(`Batch-file coding agent has no safe Node entrypoint: ${inv.bin}`);
    return spawn(process.execPath, [shim, ...inv.args], options);
  }
  return spawn(inv.bin, inv.args, options);
}

export function createCodingDelegate({
  onUpdate = () => {},
  onComplete = () => {},
  resolver = resolveExecutable,
  commandBuilder = null,
  maxConcurrent = MAX_CONCURRENT,
  killTree = killProcessTree,
} = {}) {
  const tasks = new Map();
  const limit = Math.max(1, Math.min(4, Number(maxConcurrent) || MAX_CONCURRENT));
  let seq = 0;
  const safeUpdate = (task) => { try { onUpdate(snapshot(task)); } catch {} };
  const safeComplete = (task) => { try { onComplete(snapshot(task)); } catch {} };
  const running = () => [...tasks.values()].filter((task) => task.status === 'running').length;
  const elapsed = (task) => Math.max(0, Math.round(((task.finishedAt ?? Date.now()) - task.startedAt) / 1000));
  const clearTaskTimers = (task) => {
    if (task.timer) clearTimeout(task.timer);
    task.timer = null;
    if (task.updateTimer) clearTimeout(task.updateTimer);
    task.updateTimer = null;
  };
  const flushUpdate = (task) => {
    if (task.updateTimer) clearTimeout(task.updateTimer);
    task.updateTimer = null;
    task.lastUpdateAt = Date.now();
    safeUpdate(task);
  };
  const scheduleUpdate = (task) => {
    if (task.status !== 'running') return;
    const wait = 250 - (Date.now() - (task.lastUpdateAt || 0));
    if (wait <= 0) return flushUpdate(task);
    if (task.updateTimer) return;
    task.updateTimer = setTimeout(() => {
      task.updateTimer = null;
      if (task.status === 'running') flushUpdate(task);
    }, wait);
    task.updateTimer.unref?.();
  };

  function snapshot(task) {
    return {
      id: task.id, agent: task.agent, title: task.title, cwd: task.cwd,
      status: task.status, startedAt: task.startedAt, finishedAt: task.finishedAt, elapsedSeconds: elapsed(task),
      exitCode: task.exitCode, lastLine: redactSecrets(task.lastLine), summary: redactSecrets(task.summary), error: task.error ? redactSecrets(task.error) : null,
    };
  }

  function finish(task, status, { error = '', summary = '' } = {}) {
    if (task.status !== 'running') return false;
    clearTaskTimers(task);
    task.status = status; task.finishedAt = Date.now();
    task.error = error ? redactSecrets(error) : null;
    task.summary = redactSecrets(summary || task.logs.slice(-6).join('\n') || (status === 'completed' ? 'Completed with no output.' : `${status}${error ? `: ${error}` : ''}`));
    task.lastLine = task.error || task.summary.split(/\r?\n/).filter(Boolean).at(-1) || status;
    safeUpdate(task); safeComplete(task);
    return true;
  }

  function startTask({ prompt, cwd, agent = 'auto', title = '', timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    const cleanPrompt = String(prompt ?? '').trim().slice(0, 20_000);
    if (!cleanPrompt) return { ok: false, error: 'Task prompt is required.' };
    const dir = validateWorkspaceDir(cwd);
    if (!dir.ok) return dir;
    if (running() >= limit) return { ok: false, error: `Maximum ${limit} concurrent coding tasks already running. Cancel or wait for one to finish.` };

    let chosenAgent = agent, invocation = null;
    if (commandBuilder) {
      const built = commandBuilder({ agent, prompt: cleanPrompt, cwd: dir.cwd });
      if (!built || typeof built.bin !== 'string' || !Array.isArray(built.args)) return { ok: false, error: 'Invalid coding-agent command override.' };
      invocation = { bin: built.bin, args: built.args.map(String) };
      chosenAgent = String(built.agent ?? (agent === 'auto' ? 'custom' : agent)).slice(0, 24);
    } else {
      const detected = detectAvailableAgent(agent, resolver);
      if (!detected) return { ok: false, error: agent === 'auto' ? 'No local coding agent found on PATH (checked: codex, opencode, hermes).' : `Requested coding agent "${agent}" was not found on PATH.` };
      chosenAgent = detected.agent;
      invocation = buildAgentInvocation(chosenAgent, cleanPrompt, dir.cwd);
      if (!invocation) return { ok: false, error: `Unsupported coding agent "${chosenAgent}".` };
      invocation = { ...invocation, bin: detected.binPath };
    }

    const id = `code_${Date.now().toString(36)}_${++seq}`;
    const clampedTimeout = Math.max(5_000, Math.min(Number(timeoutMs) || DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS));
    const task = {
      id, agent: chosenAgent, title: redactSecrets(String(title || cleanPrompt).replace(/\s+/g, ' ').trim()).slice(0, 72), cwd: dir.cwd,
      status: 'running', startedAt: Date.now(), finishedAt: null, exitCode: null,
      lastLine: `Starting ${chosenAgent}...`, summary: '', error: null, logs: [], child: null, timer: null, updateTimer: null, lastUpdateAt: 0,
    };
    tasks.set(id, task);
    const push = (chunk) => {
      const lines = redactSecrets(String(chunk ?? '')).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      if (!lines.length) return;
      for (const line of lines) {
        task.logs.push(line.slice(0, 240));
        if (task.logs.length > MAX_LOG_LINES) task.logs.shift();
      }
      task.lastLine = task.logs.at(-1);
      scheduleUpdate(task);
    };

    let child;
    try { child = spawnAgent(invocation, dir.cwd); }
    catch (error) {
      finish(task, 'failed', { error: `Failed to spawn ${chosenAgent}: ${error?.message ?? error}` });
      return { ok: false, error: task.error, task: snapshot(task) };
    }
    task.child = child;
    flushUpdate(task);
    child.stdout?.on('data', push);
    child.stderr?.on('data', push);
    child.on('error', (error) => finish(task, 'failed', { error: error?.message ?? String(error) }));
    child.on('close', (code, signal) => {
      task.child = null;
      if (task.status !== 'running') return;
      clearTaskTimers(task);
      task.exitCode = Number.isInteger(code) ? code : null;
      const ok = code === 0 && !signal;
      finish(task, ok ? 'completed' : 'failed', {
        error: ok ? '' : (signal ? `Terminated by signal ${signal}` : `Exited with code ${code}`),
      });
    });
    task.timer = setTimeout(() => {
      if (task.status !== 'running') return;
      killTree(child);
      finish(task, 'failed', { error: `Timed out after ${Math.round(clampedTimeout / 1000)}s` });
    }, clampedTimeout);
    task.timer.unref?.();
    return { ok: true, task: snapshot(task) };
  }

  function cancelTask(id) {
    const task = tasks.get(String(id ?? ''));
    if (!task) return { ok: false, error: `Unknown coding task: ${id}` };
    if (task.status !== 'running') return { ok: true, task: snapshot(task), note: `Task already ${task.status}.` };
    const child = task.child;
    killTree(child);
    finish(task, 'cancelled', { error: 'Cancelled by user.' });
    return { ok: true, task: snapshot(task) };
  }

  function getTask(id) {
    const task = tasks.get(String(id ?? ''));
    return task ? { ...snapshot(task), logs: [...task.logs] } : null;
  }

  function listTasks() {
    return [...tasks.values()].sort((a, b) => b.startedAt - a.startedAt).slice(0, 10).map(snapshot);
  }

  function shutdown(reason = 'Jarvis shut down.') {
    for (const task of tasks.values()) {
      if (task.status !== 'running') continue;
      clearTaskTimers(task);
      const child = task.child;
      task.child = null;
      task.status = 'cancelled';
      task.finishedAt = Date.now();
      task.lastLine = String(reason || 'Cancelled.');
      task.error = task.lastLine;
      task.summary = task.lastLine;
      killTree(child);
      flushUpdate(task);
    }
  }

  return { startTask, cancelTask, getTask, listTasks, shutdown };
}

export default createCodingDelegate;
