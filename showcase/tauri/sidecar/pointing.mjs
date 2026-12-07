// Screenshots reach the model resized (Retina pixels, then capped), so its x/y are image pixels, not screen points.
// scale 'norm1000': the model answers on a 0–1000 grid over the image whatever its size (Qwen3-VL, Qwen3.5), so
// size is that grid and the bounds checks match it.
export function shotMap([x, y, w, h], imgW, imgH, scale = 'pixels', mon = null) {
  const [gw, gh] = scale === 'norm1000' ? [1000, 1000] : [imgW, imgH];
  // Keep the monitor identity of the captured window: in mixed-DPI setups the same point can belong to two
  // monitors, so click_at must be sent back with this mon to reach the original physical pixel.
  return { origin: [x, y], sx: w / gw, sy: h / gh, size: [gw, gh], scale, mon };
}

/** What a screenshot's result says about giving x, y: its size, and image pixels or the 0–1000 grid. */
export function shotUnits(imgW, imgH, scale = 'pixels', use = 'draw or click_at') {
  return scale === 'norm1000'
    ? ` (${imgW}×${imgH} px; for ${use} give x, y on a 0–1000 grid over this image, not pixels: 0, 0 is its top left corner and 1000, 1000 its bottom right. Wherever a tool says screenshot pixels, use this grid, for w, h too)`
    : ` (${imgW}×${imgH} px; for ${use} give x, y in this image's pixels)`;
}

/** Whether a picture of imgW×imgH can show the area [x, y, w, h]: resizing keeps the shape, so a different shape
 *  means the picture shows something else (CapCut's button had the bounds; the picture was its whole window). */
export function shotFits([, , w, h], imgW, imgH) {
  return w > 0 && h > 0 && imgW > 0 && imgH > 0 && Math.abs((w / h) / (imgW / imgH) - 1) <= 0.02;
}

/** The real control a loop drawn from screenshot pixels was meant for: the one it overlaps most, if they overlap well
 *  and are about the same size (so a loop round a group of icons stays round the group). Rects in screen points. */
export function snapRect(rect, controls) {
  const [x, y, w, h] = rect, area = w * h;
  if (!(area > 0)) return null;
  let best = null, bestFit = 0.35;
  for (const b of controls ?? []) {
    if (!Array.isArray(b) || !(b[2] > 0 && b[3] > 0)) continue;
    const ratio = (b[2] * b[3]) / area;
    if (ratio < 0.4 || ratio > 2.5) continue;
    const ix = Math.max(0, Math.min(x + w, b[0] + b[2]) - Math.max(x, b[0])), iy = Math.max(0, Math.min(y + h, b[1] + b[3]) - Math.max(y, b[1]));
    const fit = (ix * iy) / (area + b[2] * b[3] - ix * iy);
    if (fit > bestFit) { bestFit = fit; best = b; }
  }
  return best ? [...best] : null;
}

export function toScreen(map, x, y) {
  return [Math.round(map.origin[0] + x * map.sx), Math.round(map.origin[1] + y * map.sy)];
}

/** The exact inverse of toScreen, within the half-pixel rounding of the forward transform. */
export function fromScreen(map, x, y) {
  const sx = map.sx || 1, sy = map.sy || 1;
  return [(x - map.origin[0]) / sx, (y - map.origin[1]) / sy];
}

// ---------- mixed-DPI monitors ----------
// Screen points follow the overlays' convention: an absolute coordinate divided by the scale of the monitor it
// belongs to. Point rectangles of a 100% and a 150% monitor overlap (0..1920 pt vs 1280..2560 pt), so a scale
// guessed from a point alone is not invertible. Keep the monitor with the transform: with it both directions are
// exact, even for negative origins and secondary monitors.

export function dpiMon({ originPx = [0, 0], sizePx = [0, 0], scale = 1 } = {}) {
  const s = Number.isFinite(Number(scale)) && Number(scale) > 0 ? Number(scale) : 1;
  const ptRect = [originPx[0] / s, originPx[1] / s, sizePx[0] / s, sizePx[1] / s];
  const pxRect = [originPx[0], originPx[1], sizePx[0], sizePx[1]];
  const contains = (r, x, y) => x >= r[0] && y >= r[1] && x < r[0] + r[2] && y < r[1] + r[3];
  const dist = (r, x, y) => Math.hypot(Math.max(r[0] - x, 0, x - r[0] - r[2]), Math.max(r[1] - y, 0, y - r[1] - r[3]));
  return {
    originPx, sizePx, scale: s, ptRect, pxRect,
    pxToPt: (x, y) => [x / s, y / s],
    ptToPx: (x, y) => [Math.round(x * s), Math.round(y * s)],
    rectPxToPt: ([l, t, r, b]) => [l / s, t / s, (r - l) / s, (b - t) / s],
    rectPtToPx: ([x, y, w, h]) => [Math.round(x * s), Math.round(y * s), Math.round((x + w) * s), Math.round((y + h) * s)],
    containsPx: (x, y) => contains(pxRect, x, y),
    containsPt: (x, y) => contains(ptRect, x, y),
    distancePx: (x, y) => dist(pxRect, x, y),
    distancePt: (x, y) => dist(ptRect, x, y),
  };
}

export function dpiLayout(monitors = []) {
  const mons = monitors.map((m) => (m.pxToPt ? m : dpiMon(m)));
  const monForPx = (x, y) => {
    const i = mons.findIndex((m) => m.containsPx(x, y));
    if (i >= 0) return i;
    let best = -1, d = Infinity;
    mons.forEach((m, j) => { const q = m.distancePx(x, y); if (q < d) { d = q; best = j; } });
    return best >= 0 ? best : null;
  };
  const monForPt = (x, y) => {
    const hits = mons.map((m, i) => (m.containsPt(x, y) ? i : -1)).filter((i) => i >= 0);
    if (!hits.length) {
      let best = -1, d = Infinity;
      mons.forEach((m, j) => { const q = m.distancePt(x, y); if (q < d) { d = q; best = j; } });
      return best >= 0 ? best : null;
    }
    const exact = hits.find((i) => { const [px, py] = mons[i].ptToPx(x, y); return mons[i].containsPx(px, py); });
    if (exact !== undefined) return exact;
    return hits.reduce((a, b) => (mons[b].originPx[0] >= mons[a].originPx[0] && mons[b].originPx[1] >= mons[a].originPx[1] ? b : a));
  };
  return {
    mons,
    monForPx,
    monForPt,
    /** Physical pixels → [point x, point y, monitor index]. */
    pxToPt: (x, y, mon = null) => {
      const i = mon ?? monForPx(x, y);
      return i == null ? null : [...mons[i].pxToPt(x, y), i];
    },
    /** Screen points → physical pixels, exact when the monitor is supplied. */
    ptToPx: (x, y, mon = null) => {
      const i = mon ?? monForPt(x, y);
      return i == null ? null : mons[i].ptToPx(x, y);
    },
    rectPxToPt: ([l, t, r, b], mon = null) => {
      const i = mon ?? monForPx(Math.round((l + r) / 2), Math.round((t + b) / 2));
      return i == null ? null : mons[i].rectPxToPt([l, t, r, b]);
    },
    rectPtToPx: ([x, y, w, h], mon = null) => {
      const i = mon ?? monForPt(x + w / 2, y + h / 2);
      return i == null ? null : mons[i].rectPtToPx([x, y, w, h]);
    },
  };
}

export function parseSipsSize(out) {
  const w = +/pixelWidth:\s*(\d+)/.exec(out)?.[1], h = +/pixelHeight:\s*(\d+)/.exec(out)?.[1];
  return w > 0 && h > 0 ? [w, h] : null;
}

export const sameBounds = (a, b) => !!a && !!b && a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) <= 1);

const same = (a, b) => a.role === b.role && (a.label ?? '').trim() === (b.label ?? '').trim();

// read_window ids are list positions, so after the page changes the same id can be another control.
// expected: what read_window listed at that id; fresh: the window's controls now. Returns the live control or null.
export function rematch(expected, fresh, id) {
  if (!expected) return null;
  const now = fresh[id - 1];
  if (now && same(expected, now)) return now;
  if (!(expected.label ?? '').trim()) return null; // nothing to recognise it by
  const [ex, ey] = expected.bounds ?? [0, 0];
  const hits = fresh.filter((c) => same(expected, c));
  hits.sort((a, b) => Math.hypot(a.bounds[0] - ex, a.bounds[1] - ey) - Math.hypot(b.bounds[0] - ex, b.bounds[1] - ey));
  return hits[0] ?? null;
}

const OLD_LOOK = "That's from before the user's latest message, and the screen may have changed since (another page, tab or app). Look again first.";

/** Why a screenshot can't be used to point any more, or null if it still can. */
export function shotProblem(shot, turn) {
  if (!shot) return 'Take a screenshot first, then give x, y in its pixels.';
  if (shot.unmapped) return "That screenshot doesn't line up with the window on screen, so its pixels can't be used to point or click. Point with the thing's visible words (text) instead.";
  if (shot.turn !== turn) return `The screenshot: ${OLD_LOOK}`;
  if (shot.used) return 'Something was clicked or opened since that screenshot, so it may be out of date. Take a new screenshot.';
  return null;
}

/** Why a read_window list can't be used for this window any more, or null if it still can. */
export function readProblem(read, windowId, turn) {
  if (!read || read.win !== windowId) return 'Call read_window on this window first, then use its ids.';
  if (read.turn !== turn) return `The read_window list: ${OLD_LOOK}`;
  return null;
}
