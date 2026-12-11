// Pure HUD status helpers shared by Live and Classic tool progress reporting.

const TOOL_STATUS_LABELS = {
  read_youtube: 'Reading YouTube transcript…',
  read_reddit: 'Reading Reddit thread…',
  web_search: 'Searching web…',
  web_fetch: 'Searching web…',
  inspect_browser_errors: 'Inspecting browser console…',
  diagnose_system: 'Running system diagnostics…',
  draw: 'Drawing visual card…',
  zoom_cursor_region: 'Zooming near cursor…',
  read_clipboard: 'Reading clipboard…',
  rollback_fix: 'Rolling back file…',
  send_agent: 'Delegating to background agent…',
  consult_cortex: 'Thinking with Cortex…',
};

/**
 * Map an internal tool name to a compact human-readable HUD pill label.
 */
export function statusLabelForTool(name) {
  const key = String(name ?? '').trim();
  return TOOL_STATUS_LABELS[key] ?? `Running ${key}…`;
}
