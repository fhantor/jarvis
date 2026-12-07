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

const priority = { dom: 3, uia: 2, ocr: 1 };

/** Keep the strongest box in each overlapping group; an OCR hit never hides a real DOM/UIA control. */
export function dedupeBoxes(items, threshold = 0.65) {
  const sorted = items.filter((x) => x && Array.isArray(x.bounds) && x.bounds.length >= 4 && x.bounds[2] > 0 && x.bounds[3] > 0)
    .sort((a, b) => (priority[b.source] ?? 0) - (priority[a.source] ?? 0) || b.bounds[2] * b.bounds[3] - a.bounds[2] * a.bounds[3]);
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
export function buildMarks({ controls = [], ocr = [], dom = null, turn = 0, max = 40, threshold = 0.65 } = {}) {
  const items = [];
  if (dom?.elements) for (const e of dom.elements) {
    const bounds = e.screen ?? e.bounds;
    if (!bounds) continue;
    items.push({
      source: 'dom', role: e.role ?? e.tag ?? 'element', label: labelOf(e.label),
      bounds: [...bounds], cssBounds: e.cssBounds ? [...e.cssBounds] : e.bounds ? [...e.bounds] : null,
      selector: e.selector ?? null, disabled: !!e.disabled,
      url: e.url ?? dom.url ?? null, mon: e.mon ?? dom.mon ?? null,
    });
  }
  for (const c of controls ?? []) {
    if (!c?.bounds) continue;
    items.push({ source: 'uia', role: c.role ?? 'control', label: labelOf(c.label ?? c.name), bounds: [...c.bounds], id: c.id ?? null, uiaId: c.id ?? null, mon: c.mon ?? null });
  }
  for (const t of ocr ?? []) {
    const hit = typeof t === 'string' ? { text: t } : t;
    if (!hit?.bounds) continue;
    items.push({ source: 'ocr', role: 'text', label: labelOf(hit.text ?? hit.label), bounds: [...hit.bounds], mon: hit.mon ?? null });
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
export function createSom({ bridge = null } = {}) {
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
      marks = buildMarks({ controls, ocr, dom, turn });
      markTurn = turn;
      return marks;
    },
    clear() { marks = []; domPage = null; },
    svg: (opts) => markSvg(marks, opts),
  };
}

export default createSom;
