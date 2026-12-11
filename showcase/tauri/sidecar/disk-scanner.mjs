// Native, bounded disk inspection for Jarvis. This replaces fragile model-written PowerShell and cmd one-liners.
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isHardBlockedPath } from './safety.mjs';

const execFileAsync = promisify(execFile);
const GB = 1_000_000_000;
const MB = 1024 * 1024;

const roundedGB = (bytes) => +(Number(bytes || 0) / GB).toFixed(2);

export async function listDrives() {
  if (process.platform !== 'win32') {
    try {
      const st = await fs.statfs('/');
      const total = Number(st.blocks) * Number(st.bsize);
      const free = Number(st.bavail) * Number(st.bsize);
      return [{ drive: '/', label: 'root', usedGB: roundedGB(total - free), freeGB: roundedGB(free), totalGB: roundedGB(total) }];
    } catch {
      return [{ drive: '/', label: 'root' }];
    }
  }
  const ps = 'Get-PSDrive -PSProvider FileSystem | Select-Object Name,Used,Free | ConvertTo-Json -Compress';
  const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
    timeout: 10_000,
    windowsHide: true,
    maxBuffer: 1_000_000,
  });
  const raw = JSON.parse(String(stdout ?? '').replace(/^\uFEFF/, '').trim() || '[]');
  const arr = Array.isArray(raw) ? raw : [raw];
  return arr.filter((d) => d?.Name).map((d) => {
    const used = Number(d.Used ?? 0);
    const free = Number(d.Free ?? 0);
    const total = used + free;
    return {
      drive: `${String(d.Name).replace(/:$/, '')}:\\`,
      usedGB: roundedGB(used),
      freeGB: roundedGB(free),
      totalGB: roundedGB(total),
    };
  });
}

export async function scanLargeFiles(rootDir, {
  limit = 20,
  minSizeMB = 50,
  maxEntries = 60_000,
  timeBudgetMs = 6_000,
  skipNodeModules = true,
} = {}) {
  const rawRoot = String(rootDir ?? '').trim();
  if (!rawRoot) return { ok: false, error: 'A folder path is required.' };
  const root = path.resolve(rawRoot);
  if (isHardBlockedPath(root)) return { ok: false, error: 'Cannot scan a protected system or secret directory.' };

  const minBytes = Math.max(0, Number(minSizeMB) || 0) * MB;
  const cap = path.basename(root).toLowerCase() === 'node_modules' ? 12_000 : Math.min(500_000, Math.max(1, Math.floor(Number(maxEntries) || 60_000)));
  const deadline = Date.now() + Math.max(100, Math.min(60_000, Number(timeBudgetMs) || 6_000));
  const queue = [root];
  const top = [];
  let scanned = 0;
  let skipped = 0;
  let timedOut = false;

  while (queue.length && scanned < cap) {
    if (Date.now() > deadline) { timedOut = true; break; }
    const dir = queue.pop();
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); }
    catch { skipped++; continue; }

    for (const ent of entries) {
      if (++scanned > cap) break;
      const full = path.join(dir, ent.name);
      if (isHardBlockedPath(full) || ent.isSymbolicLink()) { skipped++; continue; }
      if (ent.isDirectory()) {
        if (skipNodeModules && ent.name.toLowerCase() === 'node_modules') { skipped++; continue; }
        queue.push(full);
        continue;
      }
      if (!ent.isFile()) { skipped++; continue; }
      try {
        const st = await fs.stat(full);
        if (st.size >= minBytes) top.push({ path: full, sizeBytes: st.size, sizeMB: +(st.size / MB).toFixed(2) });
      } catch { skipped++; }
    }
  }
  if (queue.length && scanned >= cap) timedOut = false; // hitting the entry cap is distinct from the time budget
  top.sort((a, b) => b.sizeBytes - a.sizeBytes);
  return {
    ok: true,
    root,
    scanned,
    skipped,
    timedOut,
    files: top.slice(0, Math.min(50, Math.max(1, Math.floor(Number(limit) || 20)))),
  };
}

export default { listDrives, scanLargeFiles };
