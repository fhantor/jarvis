// Two-tier Live-call state: a durable local JSONL transcript for recall and a tiny,
// bounded snapshot that can be re-synced to the Live model without replaying the call.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const LIMITS = Object.freeze({ corrections: 5, directives: 5, findings: 6, recentActions: 4 });
const NOTE_LIMITS = Object.freeze({ correction: LIMITS.corrections, directive: LIMITS.directives, finding: LIMITS.findings });
const SNAPSHOT_CHARS = 1800; // roughly 450 tokens
const clip = (v, n = 240) => {
  const s = String(v ?? '').replace(/\s+/g, ' ').trim();
  return s.length > n ? `${s.slice(0, Math.max(1, n - 1))}…` : s;
};
const tokensOf = (text) => [...new Set(String(text ?? '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])];
const similarTopic = (a, b) => {
  const aa = tokensOf(a), bb = new Set(tokensOf(b));
  if (!aa.length || !bb.size) return false;
  const hit = aa.filter((t) => bb.has(t)).length;
  return hit / Math.max(aa.length, bb.size) >= 0.6;
};
const sha256 = (text) => createHash('sha256').update(String(text)).digest('hex');

const eventLine = (event) => {
  switch (event.type) {
    case 'user_turn': return `User: ${clip(event.text)}`;
    case 'assistant_turn': return `Jarvis: ${clip(event.text)}`;
    case 'window_change': return `Window: ${clip([event.app, event.title].filter(Boolean).join(' — '), 160)}`;
    case 'tab_change': return `Tab: ${clip(event.title, 100)} — ${clip(event.url, 160)}`;
    case 'correction': return `Correction: ${clip(event.text)}`;
    case 'directive': return `Directive: ${clip(event.text)}`;
    case 'finding': return `Finding: ${clip(event.text)}`;
    case 'action': return `Action: ${clip(event.summary)}`;
    default: return '';
  }
};

function readEntries(file) {
  if (!file) return [];
  try {
    return fs.readFileSync(file, 'utf8').split('\n').flatMap((line) => {
      if (!line.trim()) return [];
      try {
        const event = JSON.parse(line);
        return event && typeof event === 'object' ? [event] : [];
      } catch { return []; }
    });
  } catch { return []; }
}

export function createLiveLedger({ ledgerPath = path.join(os.homedir(), 'Jarvis', 'Data', 'live-ledger.jsonl'), now = Date.now } = {}) {
  const file = ledgerPath == null ? null : path.resolve(String(ledgerPath));
  const entries = readEntries(file);
  let callStart = entries.length; // history stays durable; tool recall is scoped to this call
  let writeChain = Promise.resolve();
  let activeWindow = null;
  let activeBrowserTab = null;
  let corrections = [], directives = [], findings = [], recentActions = [];

  const append = (type, payload = {}) => {
    const event = { ts: now(), type, ...payload };
    entries.push(event);
    if (file) {
      writeChain = writeChain
        .then(async () => { await fsp.mkdir(path.dirname(file), { recursive: true }); await fsp.appendFile(file, `${JSON.stringify(event)}\n`, 'utf8'); })
        .catch(() => {});
    }
    return event;
  };

  const cap = (list, max) => { if (list.length > max) list.splice(0, list.length - max); };
  const pin = (kind, text) => {
    const clean = clip(text, 500);
    if (!clean) return null;
    const item = { text: clean, updatedAt: now() };
    const list = kind === 'correction' ? corrections : kind === 'directive' ? directives : findings;
    if (kind === 'correction') {
      const i = list.findIndex((x) => similarTopic(x.text, clean));
      if (i >= 0) list.splice(i, 1);
    }
    list.push(item);
    cap(list, NOTE_LIMITS[kind]);
    append(kind, { text: clean });
    return { ...item };
  };

  function snapshot() {
    const lines = ['[LIVE SESSION LEDGER — authoritative current state]'];
    if (activeWindow) lines.push(`Active window: ${clip([activeWindow.app, activeWindow.title].filter(Boolean).join(' — '), 180)}`);
    if (activeBrowserTab) lines.push(`Active tab: ${clip(activeBrowserTab.title, 100)} — ${clip(activeBrowserTab.url, 180)}`);
    if (corrections.length) lines.push(`Corrections: ${corrections.map((x) => clip(x.text, 180)).join(' | ')}`);
    if (directives.length) lines.push(`Directives: ${directives.map((x) => clip(x.text, 180)).join(' | ')}`);
    if (findings.length) lines.push(`Findings: ${findings.map((x) => clip(x.text, 180)).join(' | ')}`);
    if (recentActions.length) lines.push(`Recent actions: ${recentActions.map((x) => clip(x.summary, 160)).join(' | ')}`);
    let text = lines.join('\n');
    if (text.length > SNAPSHOT_CHARS) text = `${text.slice(0, SNAPSHOT_CHARS - 1)}…`;
    return { text, hash: sha256(text) };
  }

  function reset() {
    const final = {
      ...snapshot(),
      activeWindow: activeWindow ? { ...activeWindow } : null,
      activeBrowserTab: activeBrowserTab ? { ...activeBrowserTab } : null,
      corrections: corrections.map((x) => ({ ...x })),
      directives: directives.map((x) => ({ ...x })),
      findings: findings.map((x) => ({ ...x })),
      recentActions: recentActions.map((x) => ({ ...x })),
    };
    activeWindow = null;
    activeBrowserTab = null;
    corrections = [];
    directives = [];
    findings = [];
    recentActions = [];
    callStart = entries.length;
    return final;
  }

  return {
    setActiveWindow({ app = '', title = '' } = {}) {
      const next = { app: clip(app, 100), title: clip(title, 180), updatedAt: now() };
      if (!next.app && !next.title) return activeWindow;
      if (activeWindow?.app !== next.app || activeWindow?.title !== next.title) append('window_change', { app: next.app, title: next.title });
      activeWindow = next;
      return { ...next };
    },
    setActiveTab({ title = '', url = '' } = {}) {
      const next = { title: clip(title, 140), url: clip(url, 500), updatedAt: now() };
      if (!next.title && !next.url) return activeBrowserTab;
      if (activeBrowserTab?.title !== next.title || activeBrowserTab?.url !== next.url) append('tab_change', { title: next.title, url: next.url });
      activeBrowserTab = next;
      return { ...next };
    },
    pinNote({ kind, text } = {}) {
      return ['correction', 'directive', 'finding'].includes(kind) ? pin(kind, text) : null;
    },
    recordAction(summary) {
      const clean = clip(summary, 300);
      if (!clean) return null;
      const item = { summary: clean, updatedAt: now() };
      recentActions.push(item);
      cap(recentActions, LIMITS.recentActions);
      append('action', { summary: clean });
      return { ...item };
    },
    recordTurn(role, text) {
      const clean = clip(text, 1000);
      if (!clean) return null;
      const type = role === 'user' ? 'user_turn' : 'assistant_turn';
      append(type, { text: clean });
      return clean;
    },
    recall(query = '', limit = 8) {
      const words = tokensOf(query);
      const max = Math.max(1, Math.min(50, Number(limit) || 8));
      return [...entries.slice(callStart)].reverse().flatMap((event) => {
        const line = eventLine(event);
        if (!line) return [];
        const hay = line.toLowerCase();
        return !words.length || words.some((word) => hay.includes(word)) ? [line] : [];
      }).slice(0, max);
    },
    snapshot,
    reset,
    flush: () => writeChain,
  };
}
