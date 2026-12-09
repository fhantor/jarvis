// Local hybrid memory: SQLite (FTS5 + deterministic local embeddings) under Jarvis/Data, with a lossless,
// backup-first migration from memory.json. Uses Node's built-in node:sqlite (v24+); when that module isn't available
// the whole layer degrades cleanly — `available` stays false and callers fall back to the JSON store.
import { copyFileSync, existsSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { dataPaths } from './datadir.mjs';

export const DIM = 64;
export const DB_FILE = 'memory.sqlite';
export const BACKUP_SUFFIX = '.pre-sqlite.bak';

let sqlite = null, checked = false;
async function loadSqlite() {
  if (!checked) { checked = true; try { sqlite = await import('node:sqlite'); } catch { sqlite = null; } }
  return sqlite;
}

// ---------- deterministic local embeddings ----------

const hash = (s) => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; };
const terms = (text) => {
  // Keep combining marks (\p{M}) inside a word: Bengali/Indic vowel signs and viramas must not be stripped apart.
  const t = String(text ?? '').toLowerCase().normalize('NFC').replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ').trim();
  const out = t ? t.split(/\s+/).filter(Boolean) : [];
  for (const w of out.slice()) for (let i = 0; i + 3 <= w.length; i++) out.push(`^${w.slice(i, i + 3)}$`);
  return out;
};

/** Unit-L2-normalized signed feature-hash vector over words + character trigrams. No network, fully reproducible. */
export function embedText(text, dim = DIM) {
  const n = Math.max(1, Math.min(4096, Math.floor(Number(dim) || DIM))), v = new Float32Array(n);
  for (const term of terms(text)) {
    const h = hash(term), i = h % n;
    v[i] += (h & 0x10000 ? 1 : -1) * (term.startsWith('^') ? 0.5 : 1);
  }
  let norm = 0; for (const x of v) norm += x * x;
  norm = Math.sqrt(norm);
  if (norm > 0) for (let i = 0; i < n; i++) v[i] /= norm;
  return Array.from(v);
}

/** Cosine similarity, clamped to [-1, 1]. */
export function cosineSimilarity(a, b) {
  if (!a?.length || !b?.length || a.length !== b.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { const x = Number(a[i]) || 0, y = Number(b[i]) || 0; dot += x * y; na += x * x; nb += y * y; }
  if (!na || !nb) return 0;
  return Math.min(1, Math.max(-1, dot / (Math.sqrt(na) * Math.sqrt(nb))));
}

/** FTS5 query from arbitrary words: only alphanumeric tokens, each quoted and joined with OR — never syntax errors. */
export function ftsQuery(text) {
  const words = String(text ?? '').toLowerCase().normalize('NFC').match(/[\p{L}\p{N}\p{M}]+/gu)?.slice(0, 24) ?? [];
  return words.map((w) => `"${w}"`).join(' OR ');
}

const jsonOf = (v, fallback = null) => { try { return JSON.parse(v ?? '') ?? fallback; } catch { return fallback; } };
const now = () => Date.now();

/** Schema shared by createMemDb and migrateFromJson. */
export function applySchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS facts (id TEXT PRIMARY KEY, text TEXT NOT NULL, embedding TEXT, kind TEXT DEFAULT 'fact',
      project TEXT DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER, used_at INTEGER, active INTEGER DEFAULT 1, superseded_by TEXT);
    CREATE VIRTUAL TABLE IF NOT EXISTS facts_fts USING fts5(id UNINDEXED, text);
    CREATE TABLE IF NOT EXISTS episodes (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, project TEXT, summary TEXT,
      state_json TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS handoffs (id TEXT PRIMARY KEY, session_id TEXT, summary TEXT, open_threads_json TEXT,
      workspace TEXT, created_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_facts_active ON facts(active);
    CREATE INDEX IF NOT EXISTS idx_episodes_ws ON episodes(workspace, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_handoffs_sess ON handoffs(session_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_handoffs_ws ON handoffs(workspace, created_at DESC);
  `);
}

/** FTS rows carry a rowid; keep it in step with facts on every insert/update/delete. */
function ftsDelete(db, id) {
  const q = db.prepare('SELECT rowid FROM facts_fts WHERE id = ?');
  const rows = q.all(id);
  const del = db.prepare('DELETE FROM facts_fts WHERE rowid = ?');
  for (const r of rows) del.run(r.rowid);
}
function ftsInsert(db, id, text) {
  db.prepare('INSERT INTO facts_fts(id, text) VALUES (?, ?)').run(id, String(text ?? '').normalize('NFC'));
}

/** Stable digest of active facts, so an add, delete or edit of text/project/kind is detectable at equal counts. */
const digestOf = (pairs) => createHash('sha256').update(
  pairs.map(([id, text, project, kind]) => `${id}\0${text}\0${project ?? ''}\0${kind ?? 'fact'}`).sort().join('\n')).digest('hex');
export function factsDigest(facts = []) {
  return digestOf((Array.isArray(facts) ? facts : [])
    .filter((f) => f && f.id && typeof f.text === 'string')
    .map((f) => [String(f.id), f.text, f.project ?? '', f.kind ?? 'fact']));
}

/**
 * INSERT OR IGNORE every valid JSON fact and keep FTS5 in step. An existing SQLite row is never clobbered: its
 * used_at/project/kind and its active/superseded state survive, so migration can't overwrite a newer mirror.
 * Caller owns the transaction.
 */
function insertMissingFacts(db, facts) {
  const put = db.prepare(`INSERT OR IGNORE INTO facts
    (id, text, embedding, kind, project, created_at, updated_at, used_at, active, superseded_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, NULL)`);
  let added = 0;
  for (const f of Array.isArray(facts) ? facts : []) {
    if (!f || !f.id || typeof f.text !== 'string') continue;
    const id = String(f.id);
    const r = put.run(id, f.text, JSON.stringify(embedText(f.text)), String(f.kind || 'fact'), String(f.project ?? ''),
      Number(f.createdAt) || now(), f.updatedAt ?? null, f.usedAt ?? null);
    if (r.changes) { ftsInsert(db, id, f.text); added++; }
  }
  return added;
}

/**
 * Backup FIRST, then import every fact from memory.json with INSERT OR IGNORE. A corrupt file or one written by a
 * newer app is never truncated: the backup preserves it and nothing is imported.
 */
export function migrateFromJson({ jsonPath, db }) {
  if (!jsonPath || !existsSync(jsonPath)) return { backup: null, imported: 0, skipped: 'missing' };
  const backup = `${jsonPath}${BACKUP_SUFFIX}`;
  if (!existsSync(backup)) copyFileSync(jsonPath, backup); // backup-first: before any write to the JSON file
  let data;
  try { data = JSON.parse(readFileSync(jsonPath, 'utf8')); }
  catch { return { backup, imported: 0, skipped: 'corrupt' }; }
  if (typeof data?.version === 'number' && data.version > 1) return { backup, imported: 0, skipped: 'newer_version' };
  if (!Array.isArray(data?.facts)) return { backup, imported: 0, skipped: 'no_facts' };
  db.exec('BEGIN');
  try {
    const imported = insertMissingFacts(db, data.facts);
    db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('migrated', '1')").run();
    db.exec('COMMIT');
    return { backup, imported, skipped: null };
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

/**
 * createMemDb({ dir, jsonPath }): dir defaults to Jarvis/Data, jsonPath to its memory.json.
 * Call `await open()` before using anything; `available` says whether SQLite really engaged.
 */
export function createMemDb({ dir = dataPaths().dir, jsonPath = path.join(dir, 'memory.json') } = {}) {
  const dbPath = path.join(dir, DB_FILE);
  let db = null, opened = false, migratedBackup = null;

  const active = () => { if (!db || !opened) throw new Error('memdb is not open'); return db; };
  const factRow = (r) => (r ? {
    id: r.id, text: r.text, project: r.project ?? '', kind: r.kind ?? 'fact',
    createdAt: r.created_at, updatedAt: r.updated_at ?? null, usedAt: r.used_at ?? null,
    active: r.active ? 1 : 0, supersededBy: r.superseded_by ?? null,
    ftsScore: 0, vecScore: 0, score: 0,
  } : null);

  const api = {
    get available() { return !!db && opened; },
    get ready() { return !!db && opened; },
    get dbPath() { return dbPath; },
    async open() {
      if (opened) return true;
      const mod = await loadSqlite();
      if (!mod?.DatabaseSync) return false;
      try {
        await fs.mkdir(dir, { recursive: true, mode: 0o700 });
        db = new mod.DatabaseSync(dbPath);
        db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;');
        applySchema(db);
        const done = db.prepare("SELECT value FROM meta WHERE key = 'migrated'").get();
        if (!done) {
          const r = migrateFromJson({ jsonPath, db });
          if (r.backup) migratedBackup = r.backup;
        }
        opened = true;
        return true;
      } catch (e) {
        console.error('[memdb] unavailable:', e?.message);
        try { db?.close(); } catch {}
        db = null;
        return false;
      }
    },
    upsertFact({ id, text, project = '', kind = 'fact', createdAt, updatedAt, usedAt, active: enabled = 1, supersededBy = null, embedding = null } = {}) {
      const d = active(), t = String(text ?? ''), at = Number(createdAt) || now();
      if (!id) return null;
      const vec = Array.isArray(embedding) && embedding.length ? embedding : embedText(t);
      d.exec('BEGIN');
      try {
        d.prepare(`INSERT INTO facts (id, text, embedding, kind, project, created_at, updated_at, used_at, active, superseded_by)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET text=excluded.text, embedding=excluded.embedding, kind=excluded.kind,
            project=excluded.project, updated_at=excluded.updated_at, used_at=excluded.used_at,
            active=excluded.active, superseded_by=excluded.superseded_by`)
          .run(String(id), t, JSON.stringify(vec), String(kind || 'fact'), String(project ?? ''), at,
            updatedAt ?? at, usedAt ?? null, enabled ? 1 : 0, supersededBy ?? null);
        ftsDelete(d, String(id));
        if (enabled) ftsInsert(d, String(id), t);
        d.exec('COMMIT');
      } catch (e) { d.exec('ROLLBACK'); throw e; }
      return factRow(d.prepare('SELECT * FROM facts WHERE id = ?').get(String(id)));
    },
    supersedeFact(oldId, newFact = {}) {
      const d = active(), id = String(newFact?.id ?? '');
      if (!id) return null;
      const vec = Array.isArray(newFact.embedding) && newFact.embedding.length ? newFact.embedding : embedText(newFact.text);
      d.exec('BEGIN');
      try {
        d.prepare('UPDATE facts SET active = 0, superseded_by = ?, updated_at = ? WHERE id = ?').run(id, now(), String(oldId));
        ftsDelete(d, String(oldId)); // a superseded fact must never win an active search
        d.prepare(`INSERT INTO facts (id, text, embedding, kind, project, created_at, updated_at, used_at, active, superseded_by)
          VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 1, NULL)
          ON CONFLICT(id) DO UPDATE SET text=excluded.text, embedding=excluded.embedding, active=1, superseded_by=NULL, updated_at=excluded.updated_at`)
          .run(id, String(newFact.text ?? ''), JSON.stringify(vec), String(newFact.kind || 'fact'),
            String(newFact.project ?? ''), Number(newFact.createdAt) || now(), now());
        ftsDelete(d, id);
        ftsInsert(d, id, String(newFact.text ?? ''));
        d.exec('COMMIT');
      } catch (e) { d.exec('ROLLBACK'); throw e; }
      return { old: factRow(d.prepare('SELECT * FROM facts WHERE id = ?').get(String(oldId))), fact: factRow(d.prepare('SELECT * FROM facts WHERE id = ?').get(id)) };
    },
    removeFact(id) {
      const d = active();
      const row = factRow(d.prepare('SELECT * FROM facts WHERE id = ?').get(String(id)));
      d.exec('BEGIN');
      try { d.prepare('DELETE FROM facts WHERE id = ?').run(String(id)); ftsDelete(d, String(id)); d.exec('COMMIT'); }
      catch (e) { d.exec('ROLLBACK'); throw e; }
      return row;
    },
    clearAllFacts() {
      const d = active();
      d.exec('BEGIN');
      try { d.prepare('DELETE FROM facts').run(); d.prepare('DELETE FROM facts_fts').run(); d.exec('COMMIT'); }
      catch (e) { d.exec('ROLLBACK'); throw e; }
    },
    /** One transaction for a whole turn's recency updates, instead of one mirror per fact. */
    touchFacts(facts = [], usedAt = now()) {
      const d = active();
      d.exec('BEGIN');
      try {
        const put = d.prepare('UPDATE facts SET used_at = ? WHERE id = ?');
        for (const f of Array.isArray(facts) ? facts : []) {
          if (!f?.id) continue;
          put.run(Number(f.usedAt) || Number(usedAt) || now(), String(f.id));
        }
        d.exec('COMMIT');
      } catch (e) { d.exec('ROLLBACK'); throw e; }
    },
    /**
     * Make active SQLite facts exactly match authoritative memory.json in one transaction: add missing ids, refresh
     * changed text/project/kind (and their FTS rows), and remove facts no longer in JSON. Superseded history and the
     * recency of unchanged rows are left alone.
     */
    reconcileFacts(jsonFacts = []) {
      const d = active();
      d.exec('BEGIN');
      try {
        const activeById = new Map();
        for (const r of d.prepare('SELECT id, text, project, kind FROM facts WHERE active = 1').all()) activeById.set(String(r.id), r);
        const jsonIds = new Set();
        const put = d.prepare(`INSERT INTO facts
          (id, text, embedding, kind, project, created_at, updated_at, used_at, active, superseded_by)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, NULL)
          ON CONFLICT(id) DO UPDATE SET text=excluded.text, embedding=excluded.embedding, active=1,
            superseded_by=NULL, updated_at=excluded.updated_at,
            project=COALESCE(NULLIF(excluded.project,''), facts.project),
            kind=COALESCE(NULLIF(excluded.kind,''), facts.kind)`);
        const touch = d.prepare(`UPDATE facts SET text=?, embedding=?, updated_at=?,
          project=COALESCE(NULLIF(?,'') , project), kind=COALESCE(NULLIF(?,'') , kind) WHERE id=?`);
        const del = d.prepare('DELETE FROM facts WHERE id = ?');
        let changed = 0;
        for (const f of Array.isArray(jsonFacts) ? jsonFacts : []) {
          if (!f || !f.id || typeof f.text !== 'string') continue;
          const id = String(f.id), old = activeById.get(id);
          const project = String(f.project ?? ''), kind = String(f.kind ?? '');
          jsonIds.add(id);
          if (!old) {
            put.run(id, f.text, JSON.stringify(embedText(f.text)), kind || 'fact', project,
              Number(f.createdAt) || now(), f.updatedAt ?? now(), f.usedAt ?? null);
            ftsDelete(d, id); ftsInsert(d, id, f.text); changed++;
          } else if (old.text !== f.text || (project && old.project !== project) || (kind && old.kind !== kind)) {
            touch.run(f.text, JSON.stringify(embedText(f.text)), f.updatedAt ?? now(), project, kind, id);
            ftsDelete(d, id); ftsInsert(d, id, f.text); changed++;
          }
        }
        for (const r of activeById.values()) {
          if (!jsonIds.has(String(r.id))) { del.run(String(r.id)); ftsDelete(d, String(r.id)); changed++; }
        }
        d.exec('COMMIT');
        return changed;
      } catch (e) { d.exec('ROLLBACK'); throw e; }
    },
    /** Atomic replacement used by applySynced: facts and their FTS index can never disagree after a crash. */
    replaceAllFacts(jsonFacts = []) {
      const d = active();
      d.exec('BEGIN');
      try {
        d.prepare('DELETE FROM facts').run();
        d.prepare('DELETE FROM facts_fts').run();
        insertMissingFacts(d, jsonFacts);
        d.exec('COMMIT');
      } catch (e) { d.exec('ROLLBACK'); throw e; }
      return Number(d.prepare('SELECT count(*) n FROM facts').get()?.n ?? 0);
    },
    searchHybrid(query, { limit = 20, workspace = null, project = null, includeSuperseded = false, queryVec = null } = {}) {
      const d = active(), q = String(query ?? '');
      const match = ftsQuery(q);
      const fts = new Map();
      if (match) {
        try {
          for (const r of d.prepare('SELECT id, bm25(facts_fts) AS s FROM facts_fts WHERE facts_fts MATCH ? LIMIT 200').all(match)) {
            // FTS5 bm25() is negative for a match: more negative = stronger. Map it monotonically to [0.15, 1]
            // so every match beats a non-match (0) and multiple strong terms outrank a weak single term.
            const rank = Math.max(0, -Number(r.s) || 0);
            fts.set(r.id, Math.min(1, 0.15 + 0.85 * (rank / (1 + rank))));
          }
        } catch { /* an empty or unusual query just falls back to vector + recency */ }
      }
      const localVec = embedText(q);
      const semVec = Array.isArray(queryVec) && queryVec.length ? queryVec : null;
      const rows = (includeSuperseded
        ? d.prepare('SELECT * FROM facts')
        : d.prepare('SELECT * FROM facts WHERE active = 1')).all();
      const scored = rows.map((r) => {
        const f = factRow(r), fs = fts.get(r.id) ?? 0;
        const cached = r.embedding ? jsonOf(r.embedding, null) : null;
        let rawVs = 0;
        if (semVec && Array.isArray(cached) && cached.length === semVec.length) {
          rawVs = cosineSimilarity(semVec, cached);
        } else if (Array.isArray(cached) && cached.length === localVec.length) {
          rawVs = cosineSimilarity(localVec, cached);
        } else {
          rawVs = cosineSimilarity(localVec, embedText(r.text));
        }
        const vs = Number.isFinite(rawVs) ? Math.max(0, rawVs) : 0;
        const recency = Math.max(0, 1 - (now() - (r.used_at ?? r.updated_at ?? r.created_at)) / (90 * 864e5));
        const boost = (project && r.project === project ? 0.15 : 0) + (workspace && r.project === workspace ? 0.1 : 0);
        f.ftsScore = fs; f.vecScore = vs;
        f.score = Math.min(1, fs * 0.45 + vs * 0.35 + recency * 0.1 + boost);
        return f;
      }).sort((a, b) => b.score - a.score).slice(0, Math.max(1, Math.min(100, Number(limit) || 20)));
      return scored;
    },
    updateFactEmbedding(id, vec) {
      if (!id || !Array.isArray(vec) || !vec.length) return false;
      const d = active();
      const info = d.prepare('UPDATE facts SET embedding = ? WHERE id = ?').run(JSON.stringify(vec), String(id));
      return Number(info?.changes ?? 0) > 0;
    },
    listLegacyFacts({ limit = 5, targetDim = 256 } = {}) {
      const d = active();
      const n = Math.max(1, Math.min(50, Number(limit) || 5));
      const out = [];
      for (const r of d.prepare('SELECT id, text, embedding FROM facts WHERE active = 1 ORDER BY COALESCE(used_at, updated_at, created_at) DESC').all()) {
        if (out.length >= n) break;
        const parsed = r.embedding ? jsonOf(r.embedding, null) : null;
        if (!Array.isArray(parsed) || parsed.length !== targetDim) {
          out.push({ id: r.id, text: r.text });
        }
      }
      return out;
    },
    upsertEpisode({ id, workspace, project = '', summary = '', state = {} } = {}) {
      // Sidekick saves an episode for the current workspace on every turn without an explicit id. Keying that
      // case by workspace makes the call a true upsert instead of stacking a duplicate row per turn.
      const d = active(), ws = String(workspace ?? '');
      const key = String(id ?? (ws ? `ep-${createHash('sha256').update(ws).digest('hex').slice(0, 12)}` : `e${randomId()}`)), at = now();
      d.prepare(`INSERT INTO episodes (id, workspace, project, summary, state_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET workspace=excluded.workspace, project=excluded.project, summary=excluded.summary,
          state_json=excluded.state_json, updated_at=excluded.updated_at`)
        .run(key, ws, String(project ?? ''), String(summary ?? ''), JSON.stringify(state ?? {}), at, at);
      return d.prepare('SELECT * FROM episodes WHERE id = ?').get(key);
    },
    listEpisodes({ workspace = null, limit = 10 } = {}) {
      const d = active();
      const rows = workspace ? d.prepare('SELECT * FROM episodes WHERE workspace = ? ORDER BY updated_at DESC LIMIT ?').all(String(workspace), Number(limit) || 10)
        : d.prepare('SELECT * FROM episodes ORDER BY updated_at DESC LIMIT ?').all(Number(limit) || 10);
      return rows.map((r) => ({ id: r.id, workspace: r.workspace, project: r.project, summary: r.summary, state: jsonOf(r.state_json, {}), createdAt: r.created_at, updatedAt: r.updated_at }));
    },
    saveHandoff({ id, sessionId = '', summary = '', openThreads = [], workspace = '' } = {}) {
      const d = active(), key = String(id ?? `h${randomId()}`);
      d.prepare(`INSERT INTO handoffs (id, session_id, summary, open_threads_json, workspace, created_at)
        VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET session_id=excluded.session_id, summary=excluded.summary,
          open_threads_json=excluded.open_threads_json, workspace=excluded.workspace`)
        .run(key, String(sessionId ?? ''), String(summary ?? ''), JSON.stringify(openThreads ?? []), String(workspace ?? ''), now());
      return d.prepare('SELECT * FROM handoffs WHERE id = ?').get(key);
    },
    /** Accepts a session id (legacy) or { sessionId, workspace }; workspace acts as a fallback when no session matches. */
    latestHandoff(sessionId = null, workspace = null) {
      const d = active();
      const opts = sessionId && typeof sessionId === 'object' ? sessionId : { sessionId, workspace };
      const sid = opts?.sessionId ?? null, ws = opts?.workspace ?? workspace ?? null;
      let r = sid ? d.prepare('SELECT * FROM handoffs WHERE session_id = ? ORDER BY created_at DESC LIMIT 1').get(String(sid)) : null;
      if (!r && ws) r = d.prepare('SELECT * FROM handoffs WHERE workspace = ? ORDER BY created_at DESC LIMIT 1').get(String(ws));
      // Only an unqualified lookup falls back to the newest handoff; an explicit but unknown session/workspace
      // must report null instead of silently returning somebody else's handoff.
      if (!r && !sid && !ws) r = d.prepare('SELECT * FROM handoffs ORDER BY created_at DESC LIMIT 1').get();
      return r ? { id: r.id, sessionId: r.session_id, summary: r.summary, openThreads: jsonOf(r.open_threads_json, []), workspace: r.workspace, createdAt: r.created_at } : null;
    },
    /** Same digest as factsDigest(), computed from active SQLite rows for a cheap drift check. */
    activeFactsDigest() {
      const d = db;
      if (!d || !opened) return factsDigest([]);
      try {
        return digestOf(d.prepare('SELECT id, text, project, kind FROM facts WHERE active = 1 ORDER BY id').all()
          .map((r) => [r.id, r.text, r.project ?? '', r.kind ?? 'fact']));
      } catch { return factsDigest([]); }
    },
    stats() {
      const d = db;
      const count = (sql) => { try { return d ? Number(d.prepare(sql).get()?.n ?? 0) : 0; } catch { return 0; } };
      return {
        sqlite: !!d && opened, dbPath,
        activeFacts: count('SELECT count(*) n FROM facts WHERE active = 1'),
        supersededFacts: count('SELECT count(*) n FROM facts WHERE active = 0'),
        episodes: count('SELECT count(*) n FROM episodes'),
        handoffs: count('SELECT count(*) n FROM handoffs'),
        migratedBackup: migratedBackup ?? (existsSync(`${jsonPath}${BACKUP_SUFFIX}`) ? `${jsonPath}${BACKUP_SUFFIX}` : null),
      };
    },
    close() { try { db?.close(); } catch {} db = null; opened = false; },
  };
  return api;
}

const randomId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

/**
 * Lazily upgrade up to `batchSize` legacy 64-dim rows to semantic embeddings in the background (non-blocking).
 */
export async function backfillEmbeddings(db, embedder, { batchSize = 5 } = {}) {
  if (!db?.available || typeof embedder?.embed !== 'function' || typeof db.listLegacyFacts !== 'function') {
    return { updated: 0, checked: 0 };
  }
  try {
    const rows = db.listLegacyFacts({ limit: batchSize, targetDim: embedder.dims || 256 });
    let updated = 0;
    for (const row of rows) {
      const res = await embedder.embed(row.text).catch(() => null);
      if (res?.kind === 'gemini' && Array.isArray(res.vec) && db.updateFactEmbedding(row.id, res.vec)) {
        updated++;
      }
    }
    return { updated, checked: rows.length };
  } catch {
    return { updated: 0, checked: 0 };
  }
}

export default createMemDb;
