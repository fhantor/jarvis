// One sidecar per data folder. A PID lock file (Data/sidecar.pid) makes a second instance notice a leftover one and
// ask it to leave before this instance touches settings, memory or the browser bridge. Killing is deliberately
// conservative: a pid can be reused by an unrelated process, so an old pid is only signalled after a best-effort
// process-name check proves it is a Node/Jarvis sidecar; otherwise the lock is taken over without killing anything.
// Node built-ins only (fs, path, child_process), synchronous on purpose: this runs once at startup and once on exit.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const logLine = (message) => console.error(`[sidecar-lock] ${message}`);
const output = (cmd, args) => String(execFileSync(cmd, args, { encoding: 'utf8', timeout: 2500, windowsHide: true }) ?? '').trim();

/** Alive? EPERM means it exists but belongs to another user: still alive, just not signalable. */
export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

/** Best-effort: does this pid really look like a Node/Jarvis sidecar, not an unrelated process that reused the pid? */
export function looksLikeJarvisSidecar(pid) {
  try {
    if (process.platform === 'win32') {
      // tasklist prints CSV rows: "node.exe","1234","Console","1","50,000 K". Our bundled runtime is jarvis-node.exe;
      // a dev run is node.exe. Anything else is not provably ours, so it is never signalled.
      const row = output('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH']);
      const image = row.split(/\r?\n/)[0]?.split(',')[0]?.replace(/^"|"$/g, '').trim().toLowerCase() ?? '';
      return /^(?:jarvis-)?node(?:\.exe)?$/.test(image) || image === 'node.exe';
    }
    if (process.platform === 'linux') {
      const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim();
      if (!cmdline) return false;
      const image = path.basename(cmdline.split(/\s+/)[0] ?? '').toLowerCase();
      return /^(?:jarvis-)?node$/.test(image) && /sidekick\.mjs|jarvis-node/i.test(cmdline);
    }
    // macOS: the command line is the only portable truth here (pids there are small and churn quickly).
    const cmdline = output('ps', ['-p', String(pid), '-o', 'command=']);
    if (!cmdline) return false;
    return /(?:^|\/)(?:jarvis-)?node(?:\s|$)/i.test(cmdline) && /sidekick\.mjs|jarvis-node/i.test(cmdline);
  } catch {
    return false;
  }
}

/**
 * Acquire the single-instance lock. Returns a `release()` that only unlinks the file while it still holds our pid
 * (so a newer instance's lock is never removed). If an older live sidecar is found and verified, it gets a graceful
 * SIGTERM before this instance takes the lock over; if it cannot be verified it is left alone and the lock is simply
 * rewritten (stale/reused-pid safety). Never throws: a lock failure must not keep Jarvis from starting.
 */
export function acquireSidecarLock(lockPath, { verify = looksLikeJarvisSidecar, log = logLine } = {}) {
  try {
    if (fs.existsSync(lockPath)) {
      const oldPid = Number(String(fs.readFileSync(lockPath, 'utf8')).trim());
      if (Number.isInteger(oldPid) && oldPid > 0 && oldPid !== process.pid && isProcessAlive(oldPid)) {
        let sidecar = false;
        try { sidecar = !!verify(oldPid); } catch { sidecar = false; }
        if (sidecar) {
          try {
            process.kill(oldPid, 'SIGTERM');
            log(`stopped the previous sidecar (pid ${oldPid}) holding the lock`);
          } catch (error) {
            log(`previous sidecar (pid ${oldPid}) could not be stopped: ${error?.message ?? error}`);
          }
        } else {
          log(`lock pid ${oldPid} is alive but not provably a Jarvis sidecar; leaving it alone and taking over the lock`);
        }
      }
    }
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    fs.writeFileSync(lockPath, String(process.pid), 'utf8');
  } catch (error) {
    log(`lock acquire warning: ${error?.message ?? error}`);
  }

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    try {
      if (Number(String(fs.readFileSync(lockPath, 'utf8')).trim()) === process.pid) fs.unlinkSync(lockPath);
    } catch {}
  };
  process.once('exit', release);
  return release;
}

export default acquireSidecarLock;
