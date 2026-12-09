// Phase 4: local SQLite hybrid memory, backup-first JSON migration, FTS5 safety, and store dual-write.
// All paths are temporary; no network. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BACKUP_SUFFIX, DB_FILE, cosineSimilarity, createMemDb, embedText, ftsQuery } from '../memdb.mjs';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-memdb-'));
const file = (dir, name) => path.join(dir, name);
const mk = (name) => { const d = file(TMP, name); fs.mkdirSync(d, { recursive: true }); return d; };
const close = (db) => { try { db.close(); } catch {} };
// store.mjs resolves DIR at import time; point each fresh instance at its own temp data dir.
const importStore = async (tag, dataDir) => {
  const prev = process.env.JARVIS_DATA_DIR;
  process.env.JARVIS_DATA_DIR = dataDir;
  try { return await import(`../store.mjs?${tag}=${Date.now()}`); }
  finally { if (prev === undefined) delete process.env.JARVIS_DATA_DIR; else process.env.JARVIS_DATA_DIR = prev; }
};

// ---------- embeddings (pure, deterministic) ----------
{
  const a = embedText('The dentist appointment is on Friday', 64), b = embedText('The dentist appointment is on Friday', 64), c = embedText('Wheat prices in Ukraine', 64);
  assert.equal(a.length, 64);
  assert.deepEqual(a, b, 'same text: same vector');
  assert.equal(cosineSimilarity(a, a).toFixed(6), '1.000000');
  assert.ok(cosineSimilarity(a, c) < 0.4, 'unrelated text scores low');
  const norm = Math.sqrt(a.reduce((n, x) => n + x * x, 0));
  assert.ok(Math.abs(norm - 1) < 1e-5, 'unit L2 norm');
  assert.equal(embedText('').length, 64, 'empty text still yields a bounded vector');
}
console.log('local embedding tests: passed');

// ---------- backup-first migration ----------
{
  const dir = mk('migrate'), jsonPath = file(dir, 'memory.json');
  const raw = file(dir, '_raw'); fs.mkdirSync(raw); fs.writeFileSync(file(raw, 'secret.md'), 'never touched');
  const memory = { version: 1, commitments: [{ id: 'c1', text: 'call mom', status: 'open', createdAt: 111 }],
    facts: [{ id: 'f1', text: 'Likes tea', createdAt: 100, updatedAt: 120, usedAt: 130 },
      { id: 'f2', text: 'Lives in Dhaka', createdAt: 101 }] };
  fs.writeFileSync(jsonPath, JSON.stringify(memory));
  const db = createMemDb({ dir, jsonPath });
  assert.equal(db.available, false, 'nothing is open before open()');
  assert.equal(await db.open(), true);
  assert.equal(db.available, true);
  assert.equal(db.ready, true);
  assert.ok(fs.existsSync(jsonPath + BACKUP_SUFFIX), 'backup created before migration');
  assert.deepEqual(JSON.parse(fs.readFileSync(jsonPath + BACKUP_SUFFIX, 'utf8')), memory, 'backup is byte-for-byte the original');
  const rows = db.searchHybrid('tea', { limit: 20 });
  assert.ok(rows.some((r) => r.id === 'f1'), 'facts imported');
  assert.equal(db.stats().migratedBackup, jsonPath + BACKUP_SUFFIX);
  assert.equal(fs.readFileSync(file(raw, 'secret.md'), 'utf8'), 'never touched', '_raw/ untouched');
  assert.equal(JSON.parse(fs.readFileSync(jsonPath, 'utf8')).commitments[0].id, 'c1', 'commitments untouched');
  assert.ok(fs.existsSync(file(dir, DB_FILE)), 'SQLite lives inside dataDir');
  close(db);
}
{
  // A corrupt or newer memory.json is backed up, never truncated or imported.
  for (const [name, value] of [['bad', '{not json'], ['newer', JSON.stringify({ version: 2, facts: [{ id: 'x', text: 'nope' }] })]]) {
    const dir = mk(`skip-${name}`), jsonPath = file(dir, 'memory.json');
    fs.writeFileSync(jsonPath, value);
    const db = createMemDb({ dir, jsonPath });
    await db.open();
    assert.equal(fs.readFileSync(jsonPath, 'utf8'), value, 'original file kept');
    assert.ok(fs.existsSync(jsonPath + BACKUP_SUFFIX));
    assert.equal(db.searchHybrid('anything').length, 0);
    close(db);
  }
}
console.log('migration and backup tests: passed');

// ---------- FTS5 + search ----------
{
  const dir = mk('search'), db = createMemDb({ dir, jsonPath: file(dir, 'memory.json') });
  await db.open();
  for (const [id, text] of [['f1', 'C++ is the language'], ['f2', 'foo:bar config key'], ['f3', 'NOT operator in search'], ['f4', 'quoted "quotes" matter'], ['f5', 'Dentist in Dhaka on Friday']]) {
    db.upsertFact({ id, text, createdAt: 1000 });
  }
  assert.equal(ftsQuery('C++ NOT foo:bar * "quotes"'), '"c" OR "not" OR "foo" OR "bar" OR "quotes"', 'only safe tokens reach FTS5');
  for (const q of ['C++', 'foo:bar', 'NOT', '"quotes"', '?', '-*', 'NOT : (', ' Dhaka dentist ']) {
    const r = db.searchHybrid(q, { limit: 10 });
    assert.ok(Array.isArray(r), `no FTS5 syntax error for ${q}`);
    assert.ok(r.every((x) => typeof x.score === 'number' && x.id));
  }
  assert.equal(db.searchHybrid('d dentist', { limit: 10 })[0].id, 'f5', 'FTS match ranks the relevant fact first');
  assert.equal(db.searchHybrid('', { limit: 10 }).length, 5, 'empty query still lists bounded candidates');
  close(db);
}
console.log('FTS5 search tests: passed');

// ---------- supersede ----------
{
  const dir = mk('supersede'), db = createMemDb({ dir, jsonPath: file(dir, 'memory.json') });
  await db.open();
  db.upsertFact({ id: 'old', text: 'Lives in Dhaka', createdAt: 1 });
  db.supersedeFact('old', { id: 'new', text: 'Moved to Sylhet', createdAt: 2 });
  const oldRow = db.searchHybrid('Dhaka', { limit: 10, includeSuperseded: true }).find((r) => r.id === 'old');
  assert.equal(oldRow.active, 0);
  assert.equal(oldRow.supersededBy, 'new');
  assert.equal(db.searchHybrid('Dhaka', { limit: 10 }).some((r) => r.id === 'old'), false, 'stale fact cannot win active search');
  const active = db.searchHybrid('Sylhet', { limit: 10 }).find((r) => r.id === 'new');
  assert.ok(active && active.active === 1);
  assert.equal(db.stats().supersededFacts, 1);
  db.upsertFact({ id: 'tmp', text: 'temporary' }); db.removeFact('tmp');
  assert.equal(db.searchHybrid('temporary').some((r) => r.id === 'tmp'), false, 'removed fact is gone from search');
  db.clearAllFacts();
  assert.equal(db.stats().activeFacts, 0);
  close(db);
}
console.log('supersede and fact lifecycle tests: passed');

// ---------- episodes + handoffs ----------
{
  const dir = mk('episodes'), db = createMemDb({ dir, jsonPath: file(dir, 'memory.json') });
  await db.open();
  db.upsertEpisode({ id: 'e1', workspace: '/w/Jarvis', project: 'site', summary: 'Built a page', state: { step: 2 } });
  db.upsertEpisode({ id: 'e2', workspace: '/w/Other', summary: 'Read a doc' });
  assert.equal(db.listEpisodes({ workspace: '/w/Jarvis' }).length, 1);
  assert.equal(db.listEpisodes({ workspace: '/w/Jarvis' })[0].state.step, 2);
  db.upsertEpisode({ id: 'e1', workspace: '/w/Jarvis', summary: 'Finished the page', state: { step: 3 } });
  assert.equal(db.listEpisodes({ limit: 10 }).filter((e) => e.id === 'e1').length, 1, 'upsert, not duplicate');
  // sidekick.mjs saves the current workspace's episode every turn without passing an id.
  const auto1 = db.upsertEpisode({ workspace: '/w/Auto', summary: 'first' });
  const auto2 = db.upsertEpisode({ workspace: '/w/Auto', summary: 'second' });
  assert.match(auto1.id, /^ep-[0-9a-f]{12}$/, 'workspace-derived episode id');
  assert.equal(auto2.id, auto1.id, 'same workspace keeps the same id');
  assert.equal(db.listEpisodes({ workspace: '/w/Auto' }).length, 1, 'no duplicate episode rows per workspace');
  assert.equal(db.listEpisodes({ workspace: '/w/Auto' })[0].summary, 'second', 'later summary replaces the earlier one');
  db.saveHandoff({ id: 'h1', sessionId: 's1', summary: 'Waiting on the API', openThreads: ['send the invite'], workspace: '/w/Jarvis' });
  assert.equal(db.latestHandoff('s1').summary, 'Waiting on the API');
  assert.deepEqual(db.latestHandoff('s1').openThreads, ['send the invite']);
  assert.equal(db.latestHandoff('missing'), null);
  assert.equal(db.stats().episodes, 3);
  assert.equal(db.stats().handoffs, 1);
  close(db);
}
console.log('episode and handoff tests: passed');

// ---------- store.mjs integration: dual write + sync ----------
{
  const S = await import(`../store.mjs?phase4=${Date.now()}`);
  const jsonPath = file(S.DIR, 'memory.json');
  fs.mkdirSync(S.DIR, { recursive: true });
  fs.writeFileSync(jsonPath, JSON.stringify({ version: 1, commitments: [], facts: [{ id: 'legacy', text: 'Old fact from JSON', createdAt: 5 }] }));
  const snap = S.syncSnapshot();
  assert.equal(snap.facts.length, 1, 'legacy JSON is still readable');
  const added = await S.addFact('Prefers Bengali replies');
  await S.flushWrites();
  const stats = await S.memoryStats();
  assert.equal(stats.sqlite, true, 'SQLite engaged for the store');
  assert.equal(stats.activeFacts, 2, 'memdb mirrors memory.json');
  assert.ok(stats.migratedBackup, 'memory.json was backed up before migration');
  assert.equal(JSON.parse(fs.readFileSync(jsonPath, 'utf8')).facts.length, 2, 'memory.json dual-written');

  const before = S.syncSnapshot();
  assert.equal(await S.applySynced({ commitments: [], facts: [...before.facts, { id: 'synced', text: 'From the other PC', createdAt: 9 }] }, before.basis), true);
  await S.flushWrites();
  assert.equal((await S.memoryStats()).activeFacts, 3, 'applySynced bulk-mirrors into SQLite');
  assert.equal(S.listFacts().some((f) => f.id === 'synced'), true, 'JSON path still authoritative');

  const sup = await S.supersedeFact('legacy', 'Now lives in Sylhet');
  await S.flushWrites();
  assert.equal(sup.old.id, 'legacy');
  assert.equal(S.listFacts().some((f) => f.id === 'legacy'), false);
  assert.equal(S.listFacts().some((f) => f.id === sup.fact.id), true, 'new fact in memory.json');
  assert.equal((await S.searchMemoryCandidates('Sylhet', { limit: 5 })).some((r) => r.id === sup.fact.id), true);
  const ep = await S.upsertEpisode({ workspace: 'w', summary: 'working' });
  assert.equal((await S.listEpisodes({ workspace: 'w' })).length, 1);
  await S.saveHandoff({ sessionId: 's9', summary: 'a note' });
  assert.equal((await S.latestHandoff('s9')).summary, 'a note');
  await S.closeMemDb();
}
console.log('store dual-write tests: passed');

// ---------- idle handle release (Windows temp-folder cleanup regression) ----------
{
  const S = await import(`../store.mjs?phase4-lock=${Date.now()}`);
  await S.memoryStats();
  await S.upsertEpisode({ workspace: 'lock-check', summary: 'idle' });
  await S.flushWrites();
  const dbFile = path.join(S.DIR, DB_FILE);
  assert.equal(fs.existsSync(dbFile), true, 'SQLite was created');
  fs.unlinkSync(dbFile); // throws EPERM on Windows if store still holds memory.sqlite open
  const stats = await S.memoryStats();
  assert.equal(stats.sqlite, true, 'store reopens cleanly after an idle close');
  assert.ok(stats.migratedBackup, 'backup path survives reopen');
  await S.closeMemDb();
}
console.log('idle SQLite handle release tests: passed');

// ---------- FTS5 ranking direction + Unicode combining marks ----------
{
  assert.notDeepEqual(embedText('কথা'), embedText('কথ'), 'a Bengali vowel sign stays inside the word');
  const dir = mk('fts-rank'), db = createMemDb({ dir, jsonPath: file(dir, 'memory.json') });
  await db.open();
  db.upsertFact({ id: 'strong', text: 'quantum entanglement physics research', createdAt: 1000 });
  db.upsertFact({ id: 'weak', text: 'quantum gardening', createdAt: 1000 });
  const ranked = db.searchHybrid('quantum physics research', { limit: 10 });
  const strong = ranked.find((r) => r.id === 'strong'), weak = ranked.find((r) => r.id === 'weak');
  assert.ok(weak.ftsScore >= 0.15 && weak.ftsScore <= 1, `a match scores in [0.15,1]: ${weak.ftsScore}`);
  assert.ok(strong.ftsScore > weak.ftsScore, `three BM25 terms outrank one (${strong.ftsScore} > ${weak.ftsScore})`);
  assert.ok(strong.score > weak.score, 'overall score follows the FTS direction');
  close(db);
}
console.log('FTS5 ranking direction tests: passed');

// ---------- JSON -> SQLite reconciliation (external edit + .bak recovery) ----------
{
  const dir = mk('reconcile'), jsonPath = file(dir, 'memory.json');
  const base = { version: 1, commitments: [], facts: [{ id: 'r1', text: 'Original fact', createdAt: 1 }] };
  fs.writeFileSync(jsonPath, JSON.stringify(base));
  const db = createMemDb({ dir, jsonPath });
  await db.open();
  assert.ok(db.searchHybrid('Original', { limit: 10 }).some((r) => r.id === 'r1'));
  const external = { ...base, facts: [...base.facts, { id: 'r2', text: 'Added outside SQLite', createdAt: 2 }] };
  fs.writeFileSync(jsonPath, JSON.stringify(external));
  assert.equal(db.reconcileFacts(external.facts), 1, 'a JSON-only fact is imported');
  assert.ok(db.searchHybrid('outside', { limit: 10 }).some((r) => r.id === 'r2'));
  db.supersedeFact('r2', { id: 'r3', text: 'Replacement outside fact', createdAt: 3 });
  assert.ok(db.reconcileFacts(external.facts) >= 2, 'authoritative JSON reactivates r2 and removes r3');
  assert.equal(db.searchHybrid('outside', { limit: 10 }).find((r) => r.id === 'r2').active, 1);
  assert.equal(db.searchHybrid('Replacement', { limit: 10 }).some((r) => r.id === 'r3'), false);
  close(db);

  // An external edit, delete and add with the SAME fact count: a count check would miss all three.
  const extDir = mk('external-drift');
  const E = await importStore('phase4-ext1', extDir);
  const extJson = file(E.DIR, 'memory.json');
  fs.mkdirSync(E.DIR, { recursive: true });
  fs.writeFileSync(extJson, JSON.stringify({ version: 1, commitments: [], facts: [
    { id: 'a1', text: 'Old wording about tea', createdAt: 1 }, { id: 'a2', text: 'Fact to be deleted', createdAt: 2 },
  ] }));
  assert.ok((await E.searchMemoryCandidates('tea', { limit: 10 })).some((r) => r.id === 'a1'), 'initial fact is in SQLite');
  await E.closeMemDb();
  fs.writeFileSync(extJson, JSON.stringify({ version: 1, commitments: [], facts: [
    { id: 'a1', text: 'New wording about coffee', createdAt: 1 }, { id: 'a3', text: 'Freshly added fact', createdAt: 3 },
  ] }));
  const F = await importStore('phase4-ext2', extDir);
  assert.ok((await F.searchMemoryCandidates('coffee', { limit: 10 })).some((r) => r.id === 'a1' && /New wording/.test(r.text)), 'external text edit reaches SQLite');
  assert.equal((await F.searchMemoryCandidates('deleted', { limit: 10 })).some((r) => r.id === 'a2'), false, 'external deletion reaches SQLite');
  assert.ok((await F.searchMemoryCandidates('Freshly', { limit: 10 })).some((r) => r.id === 'a3'), 'external addition reaches SQLite');
  await F.closeMemDb();

  // The store's .bak is what readJson() falls back to when memory.json is corrupt.
  const baseDir = mk('store-bak');
  const S = await importStore('phase4-bak', baseDir);
  const storeJson = file(S.DIR, 'memory.json');
  fs.mkdirSync(S.DIR, { recursive: true });
  const original = { version: 1, commitments: [], facts: [{ id: 'k1', text: 'From store backup', createdAt: 1 }] };
  fs.writeFileSync(storeJson, JSON.stringify(original));
  await S.addFact('Seed fact'); // triggers the atomic JSON write that creates store .bak
  await S.flushWrites();
  assert.ok(fs.existsSync(storeJson + '.bak'), 'store .bak exists');
  fs.writeFileSync(storeJson + '.bak', JSON.stringify({ version: 1, commitments: [], facts: [...original.facts, { id: 'k2', text: 'Recovered by store', createdAt: 2 }] }));
  fs.writeFileSync(storeJson, '{broken');
  const T = await importStore('phase4-bak2', baseDir);
  const recovered = await T.searchMemoryCandidates('Recovered', { limit: 10 });
  assert.ok(recovered.some((r) => r.id === 'k2'), '.bak-only fact is searchable in SQLite');
  assert.equal((await T.memoryStats()).activeFacts, 2, '.bak fact is counted in SQLite');
  await T.closeMemDb();
  await S.closeMemDb();
}
console.log('JSON reconciliation tests: passed');

// ---------- memoryReadOnly: no SQLite writes, no stale rows ----------
{
  const baseDir = mk('readonly-store');
  const S = await importStore('phase4-ro', baseDir);
  const jsonPath = file(S.DIR, 'memory.json');
  fs.mkdirSync(S.DIR, { recursive: true });
  fs.writeFileSync(jsonPath, JSON.stringify({ version: 1, commitments: [], facts: [{ id: 'keep', text: 'Kept fact', createdAt: 1 }] }));
  await S.addFact('Another kept fact');
  await S.flushWrites();
  const before = (await S.memoryStats()).activeFacts;
  assert.equal(before, 2);
  await S.closeMemDb();

  const newer = JSON.stringify({ version: 2, things: ['from the future'] });
  fs.writeFileSync(jsonPath, newer);
  const R = await importStore('phase4-ro2', baseDir);
  assert.equal(R.syncSnapshot().readOnly, true, 'newer file is read-only');
  assert.equal(await R.addFact('Forbidden'), null, 'addFact is a no-op');
  R.touchFacts(['keep']);
  assert.equal(await R.clearFacts(), 0, 'clearFacts is a no-op');
  assert.equal(await R.forgetFact('keep'), null, 'forgetFact is a no-op');
  assert.deepEqual(await R.searchMemoryCandidates('Kept', { limit: 5 }), [], 'no stale SQLite rows are exposed');
  assert.equal(await R.upsertEpisode({ workspace: 'ro', summary: 'nope' }), null, 'no episode write in read-only mode');
  assert.equal(await R.saveHandoff({ sessionId: 'ro', summary: 'nope' }), null, 'no handoff write in read-only mode');
  await R.flushWrites();
  assert.equal(fs.readFileSync(jsonPath, 'utf8'), newer, 'version 2 file is untouched');
  const probe = createMemDb({ dir: S.DIR, jsonPath });
  assert.equal(await probe.open(), true);
  assert.equal(probe.stats().activeFacts, before, 'no SQLite writes happened in read-only mode');
  close(probe);
}
console.log('memoryReadOnly enforcement tests: passed');

// ---------- atomic applySynced and addFact(opts) project/kind ----------
{
  const baseDir = mk('atomic-sync');
  const S = await importStore('phase4-atomic', baseDir);
  const jsonPath = file(S.DIR, 'memory.json');
  fs.mkdirSync(S.DIR, { recursive: true });
  fs.writeFileSync(jsonPath, JSON.stringify({ version: 1, commitments: [], facts: [] }));
  const p = await S.addFact('Works on Figma', { project: 'design-system', kind: 'preference' });
  assert.equal(p.project, 'design-system', 'project kept in memory.json');
  assert.equal(p.kind, 'preference');
  await S.flushWrites();
  const snapshot = S.syncSnapshot();
  const syncedFacts = [{ id: 'x1', text: 'Synced fact', createdAt: 3 }, { id: 'x2', text: 'Another synced fact', createdAt: 4 }];
  assert.equal(await S.applySynced({ commitments: [], facts: syncedFacts }, snapshot.basis), true);
  await S.flushWrites();
  const probe = createMemDb({ dir: S.DIR, jsonPath });
  assert.equal(await probe.open(), true);
  assert.equal(probe.stats().activeFacts, 2, 'replaceAllFacts left exactly the synced facts');
  const rows = probe.searchHybrid('Synced', { limit: 10 });
  assert.equal(rows.some((r) => r.id === p.id), false, 'the old fact is gone');
  assert.ok(rows.some((r) => r.id === 'x1'), 'the synced fact is searchable');
  probe.upsertFact({ id: 'prj-a', text: 'Figma workflows', project: 'design-system', createdAt: 1000 });
  probe.upsertFact({ id: 'prj-b', text: 'Figma workflows', project: 'elsewhere', createdAt: 1000 });
  const boosted = probe.searchHybrid('Figma', { limit: 10, project: 'design-system' });
  const a = boosted.find((r) => r.id === 'prj-a'), b = boosted.find((r) => r.id === 'prj-b');
  assert.ok(a.score > b.score, 'a matching project boosts the candidate');
  close(probe);
  await S.closeMemDb();
}
console.log('atomic sync and project metadata tests: passed');

// ---------- applySynced failure path: roll back memory and leave SQLite untouched ----------
{
  const baseDir = mk('sync-fail');
  const S = await importStore('phase4-fail', baseDir);
  const jsonPath = file(S.DIR, 'memory.json');
  fs.mkdirSync(S.DIR, { recursive: true });
  fs.writeFileSync(jsonPath, JSON.stringify({ version: 1, commitments: [], facts: [{ id: 's1', text: 'Stable fact', createdAt: 1 }] }));
  await S.addFact('Second stable fact');
  await S.flushWrites();
  const beforeFacts = S.listFacts(), beforeStats = await S.memoryStats(), snap = S.syncSnapshot();
  const dirPath = path.dirname(jsonPath), win = process.platform === 'win32';
  const canLock = win || process.getuid?.() !== 0; // root ignores chmod on POSIX
  if (canLock) {
    // Windows: a read-only file blocks rename; POSIX: a read-only directory blocks creating the temp file.
    if (win) fs.chmodSync(jsonPath, 0o444); else fs.chmodSync(dirPath, 0o555);
    try {
      assert.equal(await S.applySynced({ commitments: [], facts: [{ id: 'nope', text: 'Should not land', createdAt: 9 }] }, snap.basis), false,
        'applySynced reports the failed write');
    } finally {
      if (win) fs.chmodSync(jsonPath, 0o666); else fs.chmodSync(dirPath, 0o700);
    }
    await S.flushWrites();
    assert.deepEqual(S.listFacts(), beforeFacts, 'in-memory facts are rolled back');
    assert.equal((await S.memoryStats()).activeFacts, beforeStats.activeFacts, 'SQLite is unchanged');
    assert.equal((await S.searchMemoryCandidates('Should not land', { limit: 10 })).some((r) => r.id === 'nope'), false);
    console.log('applySynced failure rollback tests: passed');
  } else {
    console.log('applySynced failure rollback tests: skipped (root ignores chmod on POSIX)');
  }
  await S.closeMemDb();
}

// ---------- corrupt memory.json with no .bak must not wipe SQLite ----------
{
  const baseDir = mk('corrupt-no-bak');
  const S = await importStore('phase4-corrupt1', baseDir);
  const jsonPath = file(S.DIR, 'memory.json');
  fs.mkdirSync(S.DIR, { recursive: true });
  fs.writeFileSync(jsonPath, JSON.stringify({ version: 1, commitments: [], facts: [{ id: 'survive', text: 'Survives corruption', createdAt: 1 }] }));
  await S.addFact('Second surviving fact');
  await S.flushWrites();
  await S.closeMemDb();
  assert.ok(fs.existsSync(jsonPath + BACKUP_SUFFIX), 'the pre-SQLite backup is present');
  fs.rmSync(`${jsonPath}.bak`, { force: true }); // no store .bak to recover from
  fs.writeFileSync(jsonPath, '{not json');
  const T = await importStore('phase4-corrupt2', baseDir);
  const rows = await T.searchMemoryCandidates('Survives', { limit: 10 });
  assert.ok(rows.some((r) => r.id === 'survive'), 'SQLite facts survive an unreadable JSON without a backup');
  assert.equal((await T.memoryStats()).activeFacts, 2, 'the index was not emptied');
  assert.ok(fs.readdirSync(S.DIR).some((n) => n.startsWith('memory.json.corrupt-')), 'corrupt JSON was moved aside');
  await T.closeMemDb();

  // Startup 2: only memory.json.corrupt-*, .pre-sqlite.bak and memory.sqlite are left on disk.
  assert.equal(fs.existsSync(jsonPath), false);
  assert.equal(fs.existsSync(`${jsonPath}.bak`), false);
  const T2 = await importStore('phase4-corrupt3', baseDir);
  await T2.memoryStats(); // sidekick's refreshMemoryStats() runs first at startup
  assert.equal((await T2.memoryStats()).activeFacts, 2, 'startup 2 did not wipe SQLite');
  const rows2 = await T2.searchMemoryCandidates('Survives', { limit: 10 });
  assert.ok(rows2.some((r) => r.id === 'survive'), 'startup 2 still finds the fact');
  await T2.closeMemDb();
}
console.log('corrupt JSON without backup tests: passed');

// ---------- external project-only edit is picked up, including in listFacts() ----------
{
  const baseDir = mk('project-edit');
  const S = await importStore('phase4-proj1', baseDir);
  const jsonPath = file(S.DIR, 'memory.json');
  fs.mkdirSync(S.DIR, { recursive: true });
  fs.writeFileSync(jsonPath, JSON.stringify({ version: 1, commitments: [], facts: [{ id: 'p1', text: 'Likes tea', project: 'old', createdAt: 1 }] }));
  await S.searchMemoryCandidates('tea', { limit: 10 });
  await S.closeMemDb();
  const doc = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  doc.facts[0].project = 'new-project'; // id and text are unchanged: only the digest can detect this
  fs.writeFileSync(jsonPath, JSON.stringify(doc));
  const T = await importStore('phase4-proj2', baseDir);
  const rows = await T.searchMemoryCandidates('tea', { limit: 10 });
  assert.equal(rows.find((r) => r.id === 'p1')?.project, 'new-project', 'project-only edit reaches SQLite');
  assert.equal(T.listFacts()[0].project, 'new-project', 'listFacts reflects the external edit');
  await T.closeMemDb();
}
console.log('external project edit tests: passed');

// ---------- Bengali NFC matching through embeddings and FTS5 ----------
{
  const precomposed = '\u09DF', decomposed = '\u09AF\u09BC';
  // U+09DF is a composition exclusion, so NFC keeps the decomposed spelling; both must still be safe FTS tokens.
  assert.match(ftsQuery(precomposed), /^"[^\s"]+"$/, 'a precomposed Bengali letter is one quoted token');
  assert.match(ftsQuery(decomposed), /^"[^\s"]+"$/, 'a Bengali letter with a nukta is one quoted token');
  assert.deepEqual(embedText(decomposed), embedText(decomposed.normalize('NFC')), 'embeddings are NFC-stable');
  const dir = mk('bengali-fts'), db = createMemDb({ dir, jsonPath: file(dir, 'memory.json') });
  await db.open();
  db.upsertFact({ id: 'bn-decomp', text: `আমি ${decomposed} আছি`, createdAt: 1 });
  db.upsertFact({ id: 'bn-composed', text: `আমি ${precomposed} আছি`, createdAt: 2 });
  assert.ok(db.searchHybrid(decomposed, { limit: 10 }).some((r) => r.id === 'bn-decomp'), 'decomposed query finds decomposed text');
  assert.ok(db.searchHybrid(precomposed, { limit: 10 }).some((r) => r.id === 'bn-composed'), 'precomposed query finds precomposed text');
  close(db);
}
console.log('Bengali NFC search tests: passed');

// ---------- batched touchFacts persists across a reopen ----------
{
  const dir = mk('touch-batch'), jsonPath = file(dir, 'memory.json');
  const db = createMemDb({ dir, jsonPath });
  await db.open();
  db.upsertFact({ id: 't1', text: 'One fact about tea', createdAt: 1 });
  db.upsertFact({ id: 't2', text: 'Two fact about coffee', createdAt: 2 });
  db.touchFacts([{ id: 't1', usedAt: 111 }, { id: 't2', usedAt: 222 }]);
  close(db);
  const again = createMemDb({ dir, jsonPath });
  await again.open();
  const rows = again.searchHybrid('fact', { limit: 10 });
  assert.equal(rows.find((r) => r.id === 't1').usedAt, 111, 'first batched timestamp persisted');
  assert.equal(rows.find((r) => r.id === 't2').usedAt, 222, 'second batched timestamp persisted');
  close(again);
}
console.log('batched touchFacts tests: passed');

// ---------- a version 2 written mid-run bypasses SQLite entirely ----------
{
  const baseDir = mk('v2-midrun');
  const S = await importStore('phase4-v2mid', baseDir);
  const jsonPath = file(S.DIR, 'memory.json');
  fs.mkdirSync(S.DIR, { recursive: true });
  fs.writeFileSync(jsonPath, JSON.stringify({ version: 1, commitments: [], facts: [] }));
  await S.addFact('Alpha fact about tea');
  await S.flushWrites();
  assert.ok((await S.searchMemoryCandidates('tea', { limit: 10 })).some((r) => /Alpha/.test(r.text)));
  const direct = createMemDb({ dir: S.DIR, jsonPath });
  await direct.open();
  direct.upsertFact({ id: 'sentinel', text: 'Sentinel only in SQLite', createdAt: 5 });
  close(direct);
  fs.writeFileSync(jsonPath, JSON.stringify({ version: 2, things: ['from the future'] }));
  assert.equal((await S.searchMemoryCandidates('Sentinel', { limit: 10 })).some((r) => r.id === 'sentinel'), false,
    'a mid-run v2 never reads SQLite rows');
  assert.equal(S.syncSnapshot().readOnly, true, 'read-only mode was detected from disk');
  await S.closeMemDb();
}
console.log('mid-run memory version tests: passed');

// ---------- readTurnMemorySnapshot returns batched results and reuses stored embeddings ----------
{
  const baseDir = mk('snapshot-batch');
  const S = await importStore('phase4-snapshot', baseDir);
  const jsonPath = file(S.DIR, 'memory.json');
  fs.mkdirSync(S.DIR, { recursive: true });
  fs.writeFileSync(jsonPath, JSON.stringify({ version: 1, commitments: [], facts: [] }));
  await S.addFact('Fahim prefers Bengali Live replies');
  await S.flushWrites();
  await S.upsertEpisode({ workspace: 'ws-snap', project: 'jarvis', summary: 'testing snapshot' });
  await S.saveHandoff({ sessionId: 'sess-snap', workspace: 'ws-snap', summary: 'handoff summary', openThreads: ['t1'] });

  const snap = await S.readTurnMemorySnapshot({ query: 'Bengali replies', limit: 10, workspace: 'ws-snap', sessionId: 'sess-snap' });
  assert.equal(snap.stats.activeFacts, 1);
  assert.ok(snap.candidates.some((c) => /Bengali/.test(c.text)));
  assert.equal(snap.handoff?.summary, 'handoff summary');
  assert.equal(snap.episode?.summary, 'testing snapshot');
  await S.closeMemDb();
}
console.log('batched readTurnMemorySnapshot tests: passed');
