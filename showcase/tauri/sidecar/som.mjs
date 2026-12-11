// Layer B — Set-of-Mark (SoM): fuse browser DOM bounds (Layer A), UIA controls and OCR text hits into one short,
// numbered list for the current turn. Nothing is drawn on screen: the marks are ephemeral IDs over boxes, with an
// optional SVG annotation buffer for a vision call. Every box is in global screen points (see pointing.mjs).

export function iou(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length < 4 || b.length < 4) return 0;
  if (!(a[2] > 0 && a[3] > 0 && b[2] > 0 && b[3] > 0)) return 0;
  const ix = Math.max(0, Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0]));
  const iy = Math.max(0, Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1]));
  const inter = ix * iy, union = a[2] * a[3] + b[2] * b[3] - inter;
  return union > 0 ? inter / union : 0;
}

/** Accept the extension's `{x,y,w,h}` box and the bridge's `[x,y,w,h]` box. */
export function boundsArray(bounds) {
  if (Array.isArray(bounds) && bounds.length >= 4) return bounds.slice(0, 4).map(Number);
  if (bounds && typeof bounds === 'object') {
    const x = Number(bounds.x ?? bounds.left);
    const y = Number(bounds.y ?? bounds.top);
    const w = Number(bounds.w ?? bounds.width);
    const h = Number(bounds.h ?? bounds.height);
    return [x, y, w, h];
  }
  return null;
}

/** A short, secret-safe state suffix for a DOM mark. */
export function formatMarkState(state, sensitive = false) {
  if (!state || typeof state !== 'object') return '';
  const parts = [];
  for (const key of ['checked', 'expanded', 'selected', 'pressed', 'disabled']) {
    if (typeof state[key] === 'boolean') parts.push(`${key}=${state[key]}`);
  }
  if (!sensitive && typeof state.value === 'string' && state.value.trim()) {
    const value = state.value.replace(/\s+/g, ' ').trim().slice(0, 60);
    parts.push(`val=${JSON.stringify(value)}`);
  }
  return parts.length ? `[${parts.join(' ')}]` : '';
}

const centerInside = (center, box) => center[0] >= box[0] && center[0] <= box[0] + box[2]
  && center[1] >= box[1] && center[1] <= box[1] + box[3];

const priority = { dom: 3, uia: 2, ocr: 1 };
const rolePriority = (role) => {
  const r = String(role ?? '').toLowerCase();
  if (/(button|menuitem|tab|link|textbox|searchbox|checkbox|radio|combobox|switch)/.test(r)) return 3;
  if (/(listitem|treeitem|slider|spinbutton|edit)/.test(r)) return 2;
  return 1;
};

const ALIAS_GROUPS = [
  ['settings', 'manage', 'preferences', 'options', 'customize', 'control', 'gear', 'config'],
  ['close', 'dismiss', 'cancel', 'exit'],
  ['search', 'find', 'filter', 'lookup'],
  ['menu', 'more', 'more actions', 'overflow', 'navigation'],
  ['extensions', 'extension', 'plugins', 'plugin', 'marketplace', 'add-ons', 'addons'],
];
const aliasText = (s) => String(s ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
/** True for direct/contained names and for the UI synonyms used by Electron menu buttons. */
export function matchControlAlias(query, controlName) {
  const q = aliasText(query), c = aliasText(controlName);
  if (!q || !c) return false;
  if (q.includes(c) || c.includes(q)) return true;
  return ALIAS_GROUPS.some((group) => group.some((x) => q.includes(x)) && group.some((x) => c.includes(x)));
}

/** Keep the strongest box in each overlapping group; an OCR hit never hides a real DOM/UIA control. */
export function dedupeBoxes(items, threshold = 0.65) {
  const sorted = items.filter((x) => x && Array.isArray(x.bounds) && x.bounds.length >= 4 && x.bounds[2] >= 6 && x.bounds[3] >= 6)
    .sort((a, b) => rolePriority(b.role) - rolePriority(a.role)
      || (priority[b.source] ?? 0) - (priority[a.source] ?? 0)
      || a.bounds[2] * a.bounds[3] - b.bounds[2] * b.bounds[3]);
  const kept = [];
  for (const item of sorted) {
    if (kept.some((k) => iou(k.bounds, item.bounds) > threshold)) continue;
    kept.push(item);
  }
  return kept;
}

const labelOf = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);

/**
 * Fuse the sources into numbered marks, all in global screen points. DOM `screen` is already DPR/offset-aware
 * (browser-bridge keeps the CSS box in `cssBounds` for CDP); UIA bounds come from hands-win in points; OCR accepts
 * both `{text,bounds}` from the helper's `ocr` list and plain strings from `texts` (those have no box and can't be
 * clicked, so they are skipped rather than guessed).
 */
export function buildMarks({ controls = [], ocr = [], dom = null, turn = 0, max = 80, threshold = 0.65 } = {}) {
  const items = [];
  if (dom?.elements) for (const e of dom.elements) {
    const bounds = boundsArray(e.screen ?? e.bounds);
    if (!bounds) continue;
    const sensitive = !!e.sensitive;
    const state = e.state && typeof e.state === 'object' ? { ...e.state } : null;
    const sensitiveValue = sensitive && typeof state?.value === 'string' ? state.value : '';
    if (sensitive && state) delete state.value;
    const rawLabel = labelOf(e.label ?? e.name);
    const label = sensitiveValue && rawLabel === sensitiveValue ? '' : rawLabel;
    const cssBounds = boundsArray(e.cssBounds)
      ?? (e.bounds && !Array.isArray(e.bounds)
        ? [e.bounds.vpX ?? e.bounds.x, e.bounds.vpY ?? e.bounds.y, e.bounds.w ?? e.bounds.width, e.bounds.h ?? e.bounds.height].map(Number)
        : boundsArray(e.bounds));
    items.push({
      source: 'dom', role: e.role ?? e.tag ?? 'element', label,
      bounds, cssBounds,
      selector: e.selector ?? null, disabled: !!e.disabled,
      state, sensitive,
      url: e.url ?? dom.url ?? null, mon: e.mon ?? dom.mon ?? null,
    });
  }
  const domBoxes = items.filter((item) => item.source === 'dom');
  for (const c of controls ?? []) {
    if (!c?.bounds) continue;
    items.push({ source: 'uia', role: c.role ?? 'control', label: labelOf(c.label ?? c.name), bounds: [...c.bounds], id: c.id ?? null, uiaId: c.id ?? null, mon: c.mon ?? null });
  }
  for (const t of ocr ?? []) {
    const hit = typeof t === 'string' ? { text: t } : t;
    if (!hit?.bounds) continue;
    const bounds = boundsArray(hit.bounds);
    if (!bounds) continue;
    const center = [bounds[0] + bounds[2] / 2, bounds[1] + bounds[3] / 2];
    if (domBoxes.some((item) => iou(item.bounds, bounds) > 0.45 || centerInside(center, item.bounds))) continue;
    items.push({ source: 'ocr', role: 'text', label: labelOf(hit.text ?? hit.label), bounds, mon: hit.mon ?? null });
  }
  const kept = dedupeBoxes(items, threshold).slice(0, Math.max(1, max));
  return kept.map((m, i) => ({ ...m, id: i + 1, turn })).filter((m) => m.label || m.role !== 'text');
}

/** Numbered tags for a vision call, as SVG. This stays in memory/temp: nothing is shown on the user's screen. */
export function markSvg(marks, { width = 1568, height = 1000 } = {}) {
  const tags = (marks ?? []).map((m) => {
    const [x, y, w, h] = m.bounds ?? [0, 0, 0, 0];
    const tx = Math.max(0, Math.min(width - 26, x)), ty = Math.max(0, Math.min(height - 20, y));
    return `<g><rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${Math.max(1, w).toFixed(1)}" height="${Math.max(1, h).toFixed(1)}" fill="none" stroke="#00d1ff" stroke-width="2"/><rect x="${tx.toFixed(1)}" y="${ty.toFixed(1)}" width="24" height="18" fill="#00d1ff" rx="4"/><text x="${(tx + 12).toFixed(1)}" y="${(ty + 14).toFixed(1)}" font-size="13" text-anchor="middle" fill="#000">${m.id}</text></g>`;
  }).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${tags}</svg>`;
}

/** A stateful per-turn mark set. `refresh` replaces the previous turn's IDs with a fresh 1..N list. */
export function createSom({ bridge = null, max = 80 } = {}) {
  let marks = [], markTurn = -1, domPage = null;
  return {
    get turn() { return markTurn; },
    list: () => marks,
    find: (id) => marks.find((m) => m.id === Number(id)) ?? null,
    dom: () => domPage,
    async refresh({ turn = 0, controls = [], ocr = [], domMon = null } = {}) {
      let dom = null;
      try { dom = bridge?.interactive ? await bridge.interactive() : null; } catch { dom = null; }
      if (dom && dom.mon == null && domMon != null) dom = { ...dom, mon: domMon };
      domPage = dom;
      marks = buildMarks({ controls, ocr, dom, turn, max });
      markTurn = turn;
      return marks;
    },
    clear() { marks = []; domPage = null; },
    svg: (opts) => markSvg(marks, opts),
  };
}

export default createSom;
