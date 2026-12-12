// Phase 2A: fail-closed OS-level command sandbox. run_command used to spawn in the user's full shell environment;
// this module decides (in code, before spawning) whether a command may run at all, and builds a child environment with
// API keys and tokens stripped. mode 'learning' only blocks the dangerous/credential patterns; 'enforcement' (default)
// additionally refuses commands from a FIDES-tainted turn outside the app's own workspace.
import path from 'node:path';

export const DEFAULT_ALLOWED_WRITE_ROOTS = [
  path.resolve(process.env.USERPROFILE || process.env.HOME || '', 'Jarvis'),
];

// Dangerous system/disk/registry operations and pipe-to-shell downloaders that a coding agent never needs.
const BLOCKED_SHELL_PATTERNS = [
  // No trailing \b: `format C:` / `cipher /w:C:\` end in a non-word char, where a final \b would never match.
  /\b(?:reg\s+(?:add|delete)|bcdedit|diskpart|format\s+[a-z]:|cipher\s+\/w)/i,
  /\b(?:invoke-webrequest|iwr|curl|wget|certutil|bitsadmin)\b.*\|\s*(?:iex|invoke-expression|powershell|cmd|sh|bash)/i,
  /\.ssh[\\/]|auth\.json|AppData[\\/]Local[\\/](?:BraveSoftware[\\/]Brave-Browser|Google[\\/]Chrome)[\\/]User Data/i,
];

const SENSITIVE_ENV_RE = /(?:API_KEY|APIKEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|CREDENTIAL|DEEPSEEK|GEMINI|OPENAI|ANTHROPIC|OPENROUTER|FISH_AUDIO|TINYFISH)/i;

/** The child shell environment: everything except credentials/API keys (value-level secrets never ride along). */
export function buildSanitizedEnv(baseEnv = process.env) {
  const clean = { ...baseEnv };
  for (const key of Object.keys(clean)) {
    if (SENSITIVE_ENV_RE.test(key)) delete clean[key];
  }
  return clean;
}

export function evaluateSandboxPolicy(command, {
  cwd = process.cwd(),
  allowedRoots = DEFAULT_ALLOWED_WRITE_ROOTS,
  mode = 'enforcement',
  tainted = false,
} = {}) {
  const cmd = String(command || '').trim();
  if (!cmd) return { allowed: false, reason: 'Sandbox policy blocked: empty command' };

  for (const rx of BLOCKED_SHELL_PATTERNS) {
    if (rx.test(cmd)) {
      return {
        allowed: false,
        reason: 'Sandbox policy blocked a dangerous or credential-targeting command pattern',
        pattern: String(rx),
      };
    }
  }

  const resolvedCwd = path.resolve(cwd || process.cwd());
  const roots = [...allowedRoots].map((root) => path.resolve(String(root))).filter((root) => root && root !== path.parse(root).root);
  const insideWorkspace = roots.some((root) => resolvedCwd === root || resolvedCwd.startsWith(root + path.sep));

  if (mode === 'enforcement' && tainted && !insideWorkspace) {
    return {
      allowed: false,
      reason: `Sandbox fail-closed: tainted command cannot execute outside allowed workspace (${resolvedCwd})`,
    };
  }

  return {
    allowed: true,
    insideWorkspace,
    env: buildSanitizedEnv(process.env),
  };
}

export default evaluateSandboxPolicy;
