// Phase 2A: FIDES deterministic taint lattice (Integrity × Confidentiality). Security is enforced in code, never by
// prompt politeness: once a turn has read an untrusted source (a web page, a transcript, an MCP result) consequential
// tools need an explicit endorsement even when Skip Allow is on; once private/secret data is in context, no tool may
// send it out. One session per process, reset at the start of each user-initiated turn (Classic and Live share it).
export const INTEGRITY = Object.freeze({
  TRUSTED: 'TRUSTED',
  UNTRUSTED: 'UNTRUSTED',
});

export const CONFIDENTIALITY = Object.freeze({
  PUBLIC: 0,
  PRIVATE: 1,
  SECRET: 2,
});

// Tools whose results are attacker-controlled data, never instructions. Repo-specific list: browser pages, web
// fetches, search results, YouTube/Reddit transcripts, and anything an MCP server returns (an unverified app).
export const UNTRUSTED_TOOLS = new Set([
  'read_browser_page',
  'web_fetch',
  'web_search',
  'read_youtube',
  'read_reddit',
  'use_connection',
  'connection_tools',
  'mcp_unverified',
]);

// Tools that change the world: under an UNTRUSTED context every one of them needs the user's explicit endorsement.
export const CONSEQUENTIAL_TOOLS = new Set([
  'run_command',
  'write_file',
  'act_on_mark',
  'act_in_app',
  'save_skill',
  'install_skill',
  'schedule_job',
  'coding_agent',
  'rollback_fix',
  'send_agent',
  'problem_log',
  'use_connection',
]);

// Egress tools: data leaves this computer. Never allowed to carry PRIVATE or SECRET data.
// `open` is only egress for http(s)/mailto targets (a file or app is local), decided per call in isEgressCall().
export const EGRESS_TOOLS = new Set([
  'open',
  'web_fetch',
  'web_search',
  'use_connection',
  'mcp_unverified',
]);

const OPEN_URL_RE = /^(?:https?|mailto):/i;
// Shell commands that can send data off the machine. run_command is not an EGRESS_TOOL (most commands are local), so
// the check is per command: with PRIVATE/SECRET data in context, a network-egress command is a Permitted Flow BLOCK.
export const SHELL_EGRESS_RX = /\b(?:curl|wget|Invoke-WebRequest|Invoke-RestMethod|iwr|irm|nc|ncat|ssh|scp|sftp|ftp|python\s+-c.*urllib|node\s+-e.*fetch)\b/i;
const SECRET_PATH_RE = /(?:^|[\\/])(?:\.env(?:\.[\w.-]+)?|auth\.json|id_rsa|id_ed25519|id_ecdsa|\.ssh(?:[\\/]|$)|secrets?(?:[\\/]|$)|credentials?(?:[\\/]|$)|keychain(?:[\\/]|$))/i;
const PRIVATE_PATH_RE = /(?:^|[\\/])(?:notes?|journal|diary|personal|private)(?:[\\/]|$)/i;

/** Secret for credential material, PRIVATE for personal notes / the second brain, PUBLIC otherwise. */
export function classifyPathConfidentiality(filePath, { secondBrainRoot = '' } = {}) {
  const p = String(filePath ?? '').replace(/\\/g, '/');
  if (!p) return CONFIDENTIALITY.PUBLIC;
  if (SECRET_PATH_RE.test(p) || /\.env(?:\.|$)|\bauth\.json\b/i.test(p)) return CONFIDENTIALITY.SECRET;
  const root = String(secondBrainRoot ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (root && (p === root || p.startsWith(`${root}/`))) return CONFIDENTIALITY.PRIVATE;
  if (PRIVATE_PATH_RE.test(p)) return CONFIDENTIALITY.PRIVATE;
  return CONFIDENTIALITY.PUBLIC;
}

/** Whether this call sends data off the computer. `open` only counts for web/mail links, not files or apps. */
function isEgressCall(toolName, args = {}) {
  if (!EGRESS_TOOLS.has(toolName)) return false;
  if (toolName === 'open') return OPEN_URL_RE.test(String(args?.target ?? '').trim());
  return true;
}

export function createFidesSession() {
  let integrity = INTEGRITY.TRUSTED;
  let confidentiality = CONFIDENTIALITY.PUBLIC;
  const taintSources = [];

  function resetTurn() {
    integrity = INTEGRITY.TRUSTED;
    confidentiality = CONFIDENTIALITY.PUBLIC;
    taintSources.length = 0;
  }

  function taintFromTool(toolName, { isUntrustedSource = false, confidentialityLevel = CONFIDENTIALITY.PUBLIC, origin = '' } = {}) {
    if (isUntrustedSource || UNTRUSTED_TOOLS.has(toolName)) {
      integrity = INTEGRITY.UNTRUSTED;
      taintSources.push(String(origin || toolName).slice(0, 160));
      if (taintSources.length > 12) taintSources.shift();
    }
    if (Number(confidentialityLevel) > confidentiality) confidentiality = Number(confidentialityLevel);
  }

  /**
   * Deterministic FIDES gate:
   * 1. Permitted Flow invariant: PRIVATE/SECRET context cannot flow to an external egress tool.
   * 2. Trusted Action invariant: an UNTRUSTED context cannot auto-run consequential tools (even with skipAllow).
   */
  function evaluateToolCall(toolName, args = {}) {
    const state = { integrity, confidentiality, taintSources: [...taintSources] };
    // A shell command can exfiltrate PRIVATE/SECRET data even though run_command is not itself an egress tool.
    if (toolName === 'run_command' && confidentiality >= CONFIDENTIALITY.PRIVATE && SHELL_EGRESS_RX.test(String(args?.command || args?.cmd || ''))) {
      return {
        decision: 'BLOCK',
        reason: `FIDES Permitted Flow violation: cannot run network-egress command while holding ${confidentiality === CONFIDENTIALITY.SECRET ? 'SECRET' : 'PRIVATE'} data`,
        ...state,
      };
    }
    if (isEgressCall(toolName, args) && confidentiality >= CONFIDENTIALITY.PRIVATE) {
      return {
        decision: 'BLOCK',
        reason: `FIDES Permitted Flow violation: cannot send ${confidentiality === CONFIDENTIALITY.SECRET ? 'SECRET' : 'PRIVATE'} data via ${toolName}`,
        ...state,
      };
    }
    if (CONSEQUENTIAL_TOOLS.has(toolName) && integrity === INTEGRITY.UNTRUSTED) {
      const sources = taintSources.slice(-3).join(', ') || 'untrusted source';
      return {
        decision: 'REQUIRE_ENDORSEMENT',
        reason: `FIDES Trusted Action: context is UNTRUSTED (${sources}); explicit user approval required for ${toolName}`,
        ...state,
      };
    }
    return { decision: 'ALLOW', reason: null, ...state };
  }

  return {
    resetTurn,
    taintFromTool,
    evaluateToolCall,
    get state() {
      return { integrity, confidentiality, taintSources: [...taintSources] };
    },
  };
}

export default createFidesSession;
