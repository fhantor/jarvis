// Phase 5: safe, zero-dependency visual learning boards. Model data is normalized here and never trusted as HTML.

const ALLOWED_SVG_TAGS = new Set([
  'svg', 'g', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon',
  'path', 'text', 'tspan', 'defs', 'marker', 'lineargradient', 'stop', 'title', 'desc',
]);

const ALLOWED_SVG_ATTRS = new Set([
  'viewbox', 'width', 'height', 'xmlns', 'x', 'y', 'x1', 'y1', 'x2', 'y2',
  'cx', 'cy', 'r', 'rx', 'ry', 'd', 'points', 'fill', 'stroke', 'stroke-width',
  'stroke-dasharray', 'stroke-linecap', 'stroke-linejoin', 'opacity', 'fill-opacity',
  'stroke-opacity', 'transform', 'font-size', 'font-weight', 'font-family', 'text-anchor',
  'dominant-baseline', 'id', 'marker-end', 'marker-start', 'markerwidth', 'markerheight',
  'refx', 'refy', 'orient', 'offset', 'stop-color', 'stop-opacity', 'class',
]);

const TAG_CASE = new Map([['lineargradient', 'linearGradient']]);
const ATTR_CASE = new Map([
  ['viewbox', 'viewBox'], ['markerwidth', 'markerWidth'], ['markerheight', 'markerHeight'],
  ['refx', 'refX'], ['refy', 'refY'],
]);
const FORBIDDEN_BLOCKS = /<\s*(script|style|foreignobject|iframe|object|embed|image|use)\b[\s\S]*?<\s*\/\s*\1\s*>/gi;
const FORBIDDEN_SINGLE = /<\s*(script|style|foreignobject|iframe|object|embed|image|use)\b[^>]*\/?>/gi;
const LOCAL_URL = /^url\(\s*#[A-Za-z_][\w:-]*\s*\)$/;
let markerSeq = 0;

export function escapeXml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function nextTagEnd(source, start) {
  let quote = '';
  for (let i = start; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '>') return i;
  }
  return -1;
}

function safeAttribute(name, value) {
  const key = name.toLowerCase();
  const raw = String(value ?? '').trim();
  if (key.startsWith('on') || !ALLOWED_SVG_ATTRS.has(key)) return null;
  if (key === 'xmlns') return raw === 'http://www.w3.org/2000/svg' ? raw : null;
  if (/(?:javascript|vbscript|data|file|blob|mailto|tel):|(?:^|\s)https?:|^\s*\/\//i.test(raw)) return null;
  if (key === 'marker-end' || key === 'marker-start') return LOCAL_URL.test(raw) ? raw : null;
  if ((key === 'fill' || key === 'stroke') && /url\(/i.test(raw) && !LOCAL_URL.test(raw)) return null;
  if (key === 'id') return /^[A-Za-z_][\w:.-]{0,80}$/.test(raw) ? raw : null;
  if (key === 'class') return raw.replace(/[^A-Za-z0-9_\-\s]/g, '').slice(0, 120);
  return raw.slice(0, 600);
}

function parseAttributes(raw) {
  const attrs = [];
  const re = /([A-Za-z][A-Za-z0-9:_-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match;
  while ((match = re.exec(raw)) !== null) {
    const name = match[1].toLowerCase();
    const value = safeAttribute(name, match[2] ?? match[3] ?? '');
    if (value == null) continue;
    attrs.push(`${ATTR_CASE.get(name) ?? name}="${escapeXml(value)}"`);
  }
  return attrs;
}

/** Strict allowlist sanitizer for model-supplied inline SVG. */
export function sanitizeSvg(rawSvg) {
  if (typeof rawSvg !== 'string' || !rawSvg.trim()) return '';
  let source = rawSvg.trim()
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\?[\s\S]*?\?>/g, '')
    .replace(/<!\s*DOCTYPE[^>]*>/gi, '')
    .replace(FORBIDDEN_BLOCKS, '')
    .replace(FORBIDDEN_SINGLE, '');

  const out = [];
  let cursor = 0, depth = 0, sawSvg = false;
  while (cursor < source.length) {
    const start = source.indexOf('<', cursor);
    if (start < 0) {
      if (depth > 0) out.push(source.slice(cursor));
      break;
    }
    if (start > cursor && depth > 0) out.push(source.slice(cursor, start));
    if (source.startsWith('<!--', start)) {
      const end = source.indexOf('-->', start + 4);
      cursor = end < 0 ? source.length : end + 3;
      continue;
    }
    const end = nextTagEnd(source, start + 1);
    if (end < 0) break;
    const token = source.slice(start + 1, end).trim();
    cursor = end + 1;
    if (!token || token.startsWith('!') || token.startsWith('?')) continue;
    const closing = token.startsWith('/');
    const body = closing ? token.slice(1).trim() : token;
    const nameMatch = body.match(/^([A-Za-z][A-Za-z0-9:_-]*)/);
    if (!nameMatch) continue;
    const rawName = nameMatch[1].toLowerCase();
    if (!ALLOWED_SVG_TAGS.has(rawName)) continue;
    const tag = TAG_CASE.get(rawName) ?? rawName;
    if (!sawSvg) {
      if (closing || rawName !== 'svg') return '';
      sawSvg = true;
    }
    if (closing) {
      if (rawName === 'svg' && depth === 1) {
        out.push('</svg>');
        depth--;
        if (source.slice(cursor).trim()) return '';
        break;
      }
      if (depth <= 0) return '';
      out.push(`</${tag}>`);
      depth--;
      continue;
    }
    const attrText = body.slice(nameMatch[0].length).replace(/\/\s*$/, '');
    const attrs = parseAttributes(attrText);
    const selfClosing = /\/\s*$/.test(body);
    out.push(`<${tag}${attrs.length ? ` ${attrs.join(' ')}` : ''}${selfClosing ? ' /' : ''}>`);
    if (!selfClosing) depth++;
  }
  const svg = out.join('').trim();
  return sawSvg && depth === 0 && /^<svg\b/i.test(svg) && /<\/svg>$/i.test(svg) ? svg : '';
}

const cleanText = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const wrapWords = (text, width = 22) => {
  const words = String(text ?? '').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return [''];
  const lines = [''];
  for (const word of words) {
    const current = lines.at(-1);
    const next = current ? `${current} ${word}` : word;
    if (next.length <= width || !current) lines[lines.length - 1] = next.slice(0, width);
    else if (lines.length < 2) lines.push(word.slice(0, width));
    else {
      lines[1] = `${lines[1].slice(0, Math.max(1, width - 1)).trimEnd()}…`;
      break;
    }
  }
  return lines;
};

/** Deterministic auto-layout flowchart renderer. */
export function renderFlowchartSvg({ nodes = [], edges = [], links = [], direction = 'horizontal' } = {}) {
  const seen = new Set();
  const cleanNodes = [];
  for (const [index, node] of (Array.isArray(nodes) ? nodes : []).slice(0, 12).entries()) {
    const id = cleanText(node?.id ?? `n${index + 1}`, 48);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    cleanNodes.push({
      id,
      label: cleanText(node?.label ?? node?.name ?? node?.title ?? node?.text ?? `Step ${index + 1}`, 42) || `Step ${index + 1}`,
      sub: cleanText(node?.sub, 48),
      tone: ['accent', 'success', 'warn', 'neutral'].includes(node?.tone) ? node.tone : 'neutral',
    });
  }
  if (!cleanNodes.length) return '';

  const horizontal = direction !== 'vertical';
  const boxW = horizontal ? 168 : 280;
  const boxH = 62;
  const gap = horizontal ? 44 : 36;
  const pad = 24;
  const positions = new Map();
  cleanNodes.forEach((node, index) => {
    const x = horizontal ? pad + index * (boxW + gap) : pad;
    const y = horizontal ? pad : pad + index * (boxH + gap);
    positions.set(node.id, { x, y, cx: x + boxW / 2, cy: y + boxH / 2 });
  });

  const totalW = horizontal ? pad * 2 + cleanNodes.length * boxW + (cleanNodes.length - 1) * gap : pad * 2 + boxW;
  const totalH = horizontal ? pad * 2 + boxH : pad * 2 + cleanNodes.length * boxH + (cleanNodes.length - 1) * gap;
  const tones = {
    accent: ['#111f33', '#38bdf8'],
    success: ['#10251e', '#34d399'],
    warn: ['#2a2113', '#fbbf24'],
    neutral: ['#171c25', '#64748b'],
  };

  const inputEdges = Array.isArray(edges) && edges.length ? edges
    : Array.isArray(links) && links.length ? links
      : cleanNodes.slice(0, -1).map((node, index) => ({ from: node.id, to: cleanNodes[index + 1].id, label: '' }));
  const arrowId = `jb-arrow-${++markerSeq}`;
  const edgeSvg = inputEdges.slice(0, 24).map((edge) => {
    const from = positions.get(String(edge?.from ?? ''));
    const to = positions.get(String(edge?.to ?? ''));
    if (!from || !to || from === to) return '';
    let path;
    if (horizontal) {
      const x1 = from.x + boxW, y1 = from.cy, x2 = to.x - 5, y2 = to.cy, mid = (x1 + x2) / 2;
      path = Math.abs(y1 - y2) < 1 ? `M${x1},${y1} H${x2}` : `M${x1},${y1} H${mid} V${y2} H${x2}`;
    } else {
      const x1 = from.cx, y1 = from.y + boxH, x2 = to.cx, y2 = to.y - 5, mid = (y1 + y2) / 2;
      path = Math.abs(x1 - x2) < 1 ? `M${x1},${y1} V${y2}` : `M${x1},${y1} V${mid} H${x2} V${y2}`;
    }
    const label = cleanText(edge?.label, 24);
    const lx = horizontal ? (from.x + boxW + to.x) / 2 : (from.cx + to.cx) / 2;
    const ly = horizontal ? (from.cy + to.cy) / 2 - 9 : (from.y + boxH + to.y) / 2;
    return `<path d="${path}" fill="none" stroke="#64748b" stroke-width="2" marker-end="url(#${arrowId})" />`
      + (label ? `<text x="${lx}" y="${ly}" fill="#94a3b8" font-size="11" text-anchor="middle">${escapeXml(label)}</text>` : '');
  }).join('');

  const nodeSvg = cleanNodes.map((node) => {
    const pos = positions.get(node.id), [fill, stroke] = tones[node.tone];
    const titleLines = wrapWords(node.label);
    const titleBase = node.sub ? pos.y + (titleLines.length > 1 ? 21 : 27) : pos.y + (titleLines.length > 1 ? 29 : 37);
    const title = titleLines.map((line, index) => `<tspan x="${pos.cx}" dy="${index ? 15 : 0}">${escapeXml(line)}</tspan>`).join('');
    return `<g><rect x="${pos.x}" y="${pos.y}" width="${boxW}" height="${boxH}" rx="10" fill="${fill}" stroke="${stroke}" stroke-width="1.5" />`
      + `<text x="${pos.cx}" y="${titleBase}" fill="#f8fafc" font-size="13" font-weight="600" text-anchor="middle">${title}</text>`
      + (node.sub ? `<text x="${pos.cx}" y="${pos.y + 47}" fill="#94a3b8" font-size="11" text-anchor="middle">${escapeXml(node.sub)}</text>` : '')
      + '</g>';
  }).join('');

  return sanitizeSvg([
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalW} ${totalH}" width="${totalW}" height="${totalH}">`,
    `<defs><marker id="${arrowId}" markerWidth="8" markerHeight="8" refX="6" refY="3" orient="auto"><path d="M0,0 L6,3 L0,6 Z" fill="#64748b" /></marker></defs>`,
    edgeSvg,
    nodeSvg,
    '</svg>',
  ].join(''));
}

/** Normalize and validate a board payload for safe UI rendering. */
export function normalizeVisualBoard(input = {}) {
  const title = cleanText(input?.title, 120);
  if (!title) return { ok: false, error: 'Visual board requires a non-empty title.' };
  const subtitle = cleanText(input?.subtitle, 200);
  const blocks = [];

  for (const block of (Array.isArray(input?.blocks) ? input.blocks.slice(0, 12) : [])) {
    if (!block || typeof block !== 'object') continue;
    const type = String(block.type ?? '').toLowerCase();
    const heading = cleanText(block.heading, 80);
    if (type === 'flowchart') {
      const svg = renderFlowchartSvg(block);
      if (svg) blocks.push({ type: 'svg', heading, svg });
    } else if (type === 'svg') {
      const svg = sanitizeSvg(block.svg);
      if (svg) blocks.push({ type: 'svg', heading, svg });
    } else if (type === 'steps' && Array.isArray(block.items ?? block.steps)) {
      const items = (block.items ?? block.steps).slice(0, 10).map((item, index) => ({
        step: index + 1,
        title: cleanText(item?.title ?? item?.label ?? item?.name ?? (typeof item === 'string' ? item : ''), 100),
        body: cleanText(item?.body ?? item?.text ?? item?.detail, 400),
        badge: cleanText(item?.badge, 32),
      })).filter((item) => item.title || item.body);
      if (items.length) blocks.push({ type: 'steps', heading, items });
    } else if (type === 'comparison' && Array.isArray(block.headers ?? block.columns) && Array.isArray(block.rows)) {
      const headers = (block.headers ?? block.columns).slice(0, 6).map((value) => cleanText(value, 48));
      const rows = block.rows.slice(0, 12).map((row) => (Array.isArray(row) ? row : []).slice(0, headers.length).map((value) => cleanText(value, 120)));
      if (headers.length && rows.length) blocks.push({ type: 'comparison', heading, headers, rows });
    } else if (type === 'checklist' && Array.isArray(block.items ?? block.steps)) {
      const items = (block.items ?? block.steps).slice(0, 12).map((item) => ({
        label: cleanText(typeof item === 'string' ? item : item?.label ?? item?.title ?? item?.text ?? item?.name, 120),
        detail: cleanText(typeof item === 'string' ? '' : item?.detail ?? item?.body, 220),
        checked: typeof item === 'object' && !!item?.checked,
      })).filter((item) => item.label);
      if (items.length) blocks.push({ type: 'checklist', heading, items });
    } else if (type === 'callout' && (block.body ?? block.text)) {
      blocks.push({
        type: 'callout', heading,
        tone: ['info', 'tip', 'warn'].includes(block.tone) ? block.tone : 'info',
        body: cleanText(block.body ?? block.text, 500),
      });
    } else if (type === 'code' && block.code) {
      blocks.push({
        type: 'code', heading,
        lang: cleanText(block.lang, 24),
        code: String(block.code).slice(0, 2500),
      });
    }
  }

  if (!blocks.length) return { ok: false, error: 'Visual board requires at least one valid block.' };
  return { ok: true, board: { id: `vb_${Date.now().toString(36)}`, title, subtitle, blocks, createdAt: Date.now() } };
}

const mdCell = (value) => String(value ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>').trim();
const mdHeading = (value) => String(value ?? '').replace(/\r?\n/g, ' ').trim();

export function boardToMarkdown(board) {
  if (!board) return '';
  const out = [`# ${mdHeading(board.title)}`];
  if (board.subtitle) out.push(`_${mdHeading(board.subtitle)}_`);
  out.push('');
  for (const block of board.blocks ?? []) {
    if (block.heading) out.push(`## ${mdHeading(block.heading)}`);
    if (block.type === 'steps') {
      for (const item of block.items ?? []) out.push(`${item.step}. **${mdHeading(item.title)}**${item.badge ? ` (${mdHeading(item.badge)})` : ''}${item.body ? ` — ${mdHeading(item.body)}` : ''}`);
    } else if (block.type === 'comparison') {
      out.push(`| ${(block.headers ?? []).map(mdCell).join(' | ')} |`);
      out.push(`| ${(block.headers ?? []).map(() => '---').join(' | ')} |`);
      for (const row of block.rows ?? []) out.push(`| ${row.map(mdCell).join(' | ')} |`);
    } else if (block.type === 'checklist') {
      for (const item of block.items ?? []) out.push(`- [${item.checked ? 'x' : ' '}] **${mdHeading(item.label)}**${item.detail ? `: ${mdHeading(item.detail)}` : ''}`);
    } else if (block.type === 'callout') {
      out.push(`> **${mdHeading(block.tone).toUpperCase()}:** ${mdHeading(block.body)}`);
    } else if (block.type === 'code') {
      out.push('```' + (block.lang || ''));
      out.push(String(block.code ?? ''));
      out.push('```');
    } else if (block.type === 'svg') {
      out.push('_[Visual diagram rendered on Jarvis Visual Board]_');
    }
    out.push('');
  }
  return out.join('\n').trim();
}

