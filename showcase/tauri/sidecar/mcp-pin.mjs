// Phase 2A: MCP SHA-256 tool-schema pinning. A compromised or malicious MCP server can silently rewrite its tool
// descriptions/schemas after install ("rug pull" prompt injection). The first successful discovery pins a hash; any
// later change blocks every tool from that server until the user re-approves it.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** Stable SHA-256 over the sorted tool declarations (name, description, input schema). */
export function hashToolSchemas(tools = []) {
  const canonical = [...tools]
    .map((t) => ({
      name: String(t?.name || ''),
      description: String(t?.description || ''),
      inputSchema: t?.inputSchema ?? t?.parameters ?? t?.rawInputSchema ?? null,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

/**
 * Pins a server's tools the first time it connects; after that verifies the hash.
 * Returns { status: 'PINNED_NEW' | 'VERIFIED' | 'MISMATCH_BLOCKED', hash, expectedHash?, actualHash?, reason? }.
 */
export function verifyOrPinServer(pinFile, serverId, tools = []) {
  const currentHash = hashToolSchemas(tools);
  let pins = {};
  try {
    if (fs.existsSync(pinFile)) pins = JSON.parse(fs.readFileSync(pinFile, 'utf8')) || {};
  } catch {
    pins = {}; // an unreadable pins file loses the pins, not the app: treat as first install
  }

  const existing = pins[serverId];
  if (!existing) {
    pins[serverId] = { hash: currentHash, pinnedAt: new Date().toISOString(), toolCount: tools.length };
    writePins(pinFile, pins);
    return { status: 'PINNED_NEW', hash: currentHash };
  }

  if (existing.hash !== currentHash) {
    return {
      status: 'MISMATCH_BLOCKED',
      expectedHash: existing.hash,
      actualHash: currentHash,
      reason: `MCP schema rug-pull detected for "${serverId}" (SHA-256 mismatch). Server tools blocked until re-approved.`,
    };
  }

  return { status: 'VERIFIED', hash: currentHash };
}

// Atomic write: a crash never leaves a half-written pins file (a truncated one would silently re-pin everything).
function writePins(pinFile, pins) {
  fs.mkdirSync(path.dirname(pinFile), { recursive: true });
  const tmp = `${pinFile}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(pins, null, 2), 'utf8');
  fs.renameSync(tmp, pinFile);
}

/** Forget a server's pin (its tools were removed/uninstalled): the next connection starts as a fresh PINNED_NEW. */
export function removeServerPin(pinFile, serverId) {
  try {
    if (!fs.existsSync(pinFile)) return false;
    const pins = JSON.parse(fs.readFileSync(pinFile, 'utf8')) || {};
    if (!(serverId in pins)) return false;
    delete pins[serverId];
    writePins(pinFile, pins);
    return true;
  } catch {
    return false;
  }
}

/** The user explicitly approved a server's current tools after a legitimate update: replace its pin. */
export function reapproveServerPin(pinFile, serverId, tools = []) {
  removeServerPin(pinFile, serverId);
  return verifyOrPinServer(pinFile, serverId, tools);
}

export default verifyOrPinServer;
