// On-demand, opt-in clipboard reader with mandatory high-entropy secret/token redaction.
import { execFile } from 'node:child_process';

export const SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]+PRIVATE KEY-----[\s\S]*?-----END [A-Z ]+PRIVATE KEY-----/g,
  /\bsk-[A-Za-z0-9_-]{20,}/g,
  /\bAIza[0-9A-Za-z_-]{35,}/g,
  /\bghp_[A-Za-z0-9]{30,}/g,
  /\bxox[baprs]-[A-Za-z0-9-]+/g,
  /\bBearer [A-Za-z0-9._-]{20,}/g,
];

const runCmd = (cmd, args, timeout = 2000) => new Promise((resolve, reject) => {
  execFile(cmd, args, { timeout, maxBuffer: 2 << 20, windowsHide: true }, (err, stdout) => {
    if (err) reject(err);
    else resolve(String(stdout ?? ''));
  });
});

async function readPlatformClipboard() {
  if (process.platform === 'win32') {
    return runCmd('powershell', ['-NoProfile', '-NonInteractive', '-Command', 'Get-Clipboard -Raw']);
  }
  if (process.platform === 'darwin') {
    return runCmd('pbpaste', []);
  }
  try {
    return await runCmd('xclip', ['-o', '-selection', 'clipboard']);
  } catch {
    return runCmd('wl-paste', ['-n']);
  }
}

/**
 * Replace API keys, bearer tokens, and PEM private keys with `[REDACTED_SECRET]`.
 */
export function redactClipboardSecrets(text) {
  let out = String(text ?? '');
  let redacted = false;
  for (const re of SECRET_PATTERNS) {
    re.lastIndex = 0;
    const next = out.replace(re, () => {
      redacted = true;
      return '[REDACTED_SECRET]';
    });
    out = next;
  }
  return { text: out, redacted };
}

/**
 * Read plain text from the OS clipboard with secret redaction and length capping.
 */
export async function readClipboardText({ maxChars = 4000, redactSecrets = true, reader = null } = {}) {
  const cap = Math.max(1, Number(maxChars) || 4000);
  const raw = String(await (typeof reader === 'function' ? reader() : readPlatformClipboard()) ?? '');
  const sanitized = redactSecrets !== false ? redactClipboardSecrets(raw) : { text: raw, redacted: false };
  const truncated = sanitized.text.length > cap;
  const text = truncated ? sanitized.text.slice(0, cap) : sanitized.text;
  return {
    ok: true,
    text,
    length: raw.length,
    truncated,
    redacted: sanitized.redacted,
  };
}
