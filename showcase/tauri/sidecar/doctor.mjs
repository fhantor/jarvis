// Read-only Windows System & Dev Doctor: port listeners, safe log tails, Windows events, and resource health.
// Every subprocess call uses execFile with fixed arguments (or UTF-16LE -EncodedCommand) and never runs shell strings.
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { BLOCK, checkRead } from './safety.mjs';

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_LOG_BYTES = 64 * 1024;
const ERROR_LINE_RE = /(error|exception|fatal|panic|uncaught|failed|stack|traceback)/i;

const runFixed = (cmd, args, opts = {}) => new Promise((resolve) => {
  execFile(cmd, args, { maxBuffer: 4 << 20, timeout: DEFAULT_TIMEOUT_MS, windowsHide: true, ...opts }, (err, stdout, stderr) => {
    resolve({ err, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
  });
});

const runPs = (script) => runFixed('powershell', [
  '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64'),
]);

const parseJsonList = (text) => {
  const s = String(text ?? '').trim();
  if (!s) return [];
  try {
    const v = JSON.parse(s);
    return Array.isArray(v) ? v : v ? [v] : [];
  } catch {
    return [];
  }
};

function parseValidPort(port) {
  if (typeof port === 'number') {
    if (Number.isInteger(port) && port >= 1 && port <= 65535) return port;
    throw new Error(`Invalid port "${port}": must be an integer between 1 and 65535.`);
  }
  const s = String(port ?? '').trim();
  if (!/^\d+$/.test(s)) throw new Error(`Invalid port "${port}": must be an integer between 1 and 65535.`);
  const n = Number(s);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error(`Invalid port "${port}": must be an integer between 1 and 65535.`);
  }
  return n;
}

async function inspectPort(port) {
  const p = parseValidPort(port);
  if (process.platform === 'win32') {
    const ps = [
      `$conns = @(Get-NetTCPConnection -LocalPort ${p} -ErrorAction SilentlyContinue)`,
      'if (-not $conns.Count) { "[]"; exit 0 }',
      '$out = foreach ($c in $conns) {',
      '  $proc = Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue',
      '  $cim = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $c.OwningProcess) -ErrorAction SilentlyContinue',
      '  [PSCustomObject]@{',
      '    pid = [int]$c.OwningProcess',
      '    processName = if ($proc) { $proc.ProcessName } else { "" }',
      '    state = [string]$c.State',
      '    localAddress = [string]$c.LocalAddress',
      '    commandLine = if ($cim -and $cim.CommandLine) { [string]$cim.CommandLine } else { "" }',
      '  }',
      '}',
      '@($out) | ConvertTo-Json -Compress',
    ].join('; ');
    const r = await runPs(ps);
    if (r.err && !r.stdout.trim()) throw new Error(`Port inspection failed: ${r.stderr.trim() || r.err.message}`);
    const listeners = parseJsonList(r.stdout).map((x) => ({
      pid: Number(x.pid) || 0,
      processName: String(x.processName ?? ''),
      state: String(x.state ?? ''),
      localAddress: String(x.localAddress ?? ''),
      commandLine: String(x.commandLine ?? '').slice(0, 300),
    }));
    return { ok: true, mode: 'port', port: p, listeners };
  }

  const r = await runFixed('lsof', [`-iTCP:${p}`, '-sTCP:LISTEN', '-n', '-P']);
  const lines = r.stdout.trim().split(/\r?\n/).slice(1);
  const listeners = lines.filter(Boolean).map((line) => {
    const cols = line.trim().split(/\s+/);
    return {
      pid: Number(cols[1]) || 0,
      processName: cols[0] ?? '',
      state: 'Listen',
      localAddress: cols[8] ?? '',
      commandLine: '',
    };
  });
  return { ok: true, mode: 'port', port: p, listeners };
}

async function inspectLogs({ logPath, lines, safety, home }) {
  if (!logPath) throw new Error('logPath is required for mode "logs".');
  const readFn = typeof safety?.checkRead === 'function' ? safety.checkRead : checkRead;
  const verdict = readFn(logPath, home);
  if (verdict?.level === BLOCK) throw new Error(`Blocked for safety: ${verdict.reason}`);
  const target = verdict?.path || path.resolve(String(logPath));
  const limit = Math.min(Math.max(1, Number(lines) || 50), 200);

  const fh = await fs.open(target, 'r');
  let raw = '';
  try {
    const st = await fh.stat();
    const len = Math.min(st.size, MAX_LOG_BYTES);
    const start = Math.max(0, st.size - len);
    if (len > 0) {
      const buf = Buffer.allocUnsafe(len);
      const { bytesRead } = await fh.read(buf, 0, len, start);
      raw = buf.subarray(0, bytesRead).toString('utf8');
    }
  } finally {
    await fh.close();
  }

  const allLines = raw.replace(/\r\n/g, '\n').split('\n');
  if (allLines.length > 1 && allLines[allLines.length - 1] === '') allLines.pop();
  const tail = allLines.slice(-limit);
  const errorLines = tail.filter((l) => ERROR_LINE_RE.test(l)).slice(-40);
  return {
    ok: true,
    mode: 'logs',
    path: target,
    lineCount: tail.length,
    text: tail.join('\n'),
    errorLines,
  };
}

async function inspectEvents(hours) {
  const h = Math.min(Math.max(1, Math.round(Number(hours) || 24)), 168);
  if (process.platform !== 'win32') {
    return { ok: true, mode: 'events', hours: h, events: [], note: 'Windows Event Log is only available on Windows.' };
  }
  const ps = [
    `$ev = @(Get-WinEvent -FilterHashtable @{ LogName='Application','System'; Level=1,2; StartTime=(Get-Date).AddHours(-${h}) } -MaxEvents 20 -ErrorAction SilentlyContinue)`,
    'if (-not $ev.Count) { "[]"; exit 0 }',
    '$ev | Select-Object @{N="TimeCreated";E={$_.TimeCreated.ToString("o")}}, LogName, ProviderName, Id, @{N="Message";E={if($_.Message){$_.Message.Substring(0,[Math]::Min(300,$_.Message.Length))}else{""}}} | ConvertTo-Json -Compress',
  ].join('; ');
  const r = await runPs(ps);
  const events = parseJsonList(r.stdout).map((e) => ({
    time: String(e.TimeCreated ?? ''),
    logName: String(e.LogName ?? ''),
    providerName: String(e.ProviderName ?? ''),
    id: Number(e.Id) || 0,
    message: String(e.Message ?? '').slice(0, 300),
  }));
  return { ok: true, mode: 'events', hours: h, events };
}

async function inspectResources() {
  const totalMemMB = Math.round(os.totalmem() / (1024 * 1024));
  const freeMemMB = Math.round(os.freemem() / (1024 * 1024));
  const usedMemPct = totalMemMB > 0 ? Math.round(((totalMemMB - freeMemMB) / totalMemMB) * 100) : 0;
  const uptimeSec = Math.round(os.uptime());
  let topProcesses = [];
  if (process.platform === 'win32') {
    const ps = 'Get-Process | Sort-Object WorkingSet64 -Descending | Select-Object -First 8 Name, Id, @{N="MB";E={[math]::Round($_.WorkingSet64/1MB,1)}}, @{N="CPU";E={[math]::Round([double]$_.CPU,1)}} | ConvertTo-Json -Compress';
    const r = await runPs(ps);
    topProcesses = parseJsonList(r.stdout).map((p) => ({
      name: String(p.Name ?? ''),
      id: Number(p.Id) || 0,
      mb: Number(p.MB) || 0,
      cpu: Number(p.CPU) || 0,
    }));
  }
  return { ok: true, mode: 'resources', totalMemMB, freeMemMB, usedMemPct, uptimeSec, topProcesses };
}

/**
 * Run read-only system and developer diagnostics across ports, logs, crash events, or resource usage.
 */
export async function diagnoseSystem({ mode, port, logPath, lines = 50, hours = 24, safety = null, home = os.homedir() } = {}) {
  switch (mode) {
    case 'port':
      return inspectPort(port);
    case 'logs':
      return inspectLogs({ logPath, lines, safety, home });
    case 'events':
      return inspectEvents(hours);
    case 'resources':
      return inspectResources();
    default:
      throw new Error(`Unsupported diagnoseSystem mode "${mode}". Expected one of: port, logs, events, resources.`);
  }
}
