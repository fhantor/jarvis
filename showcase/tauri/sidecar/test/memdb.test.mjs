// Step 3: memdb.mjs mixed-dimension (256-dim Gemini + legacy 64-dim FNV-1a) and backfill tests.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { backfillEmbeddings, createMemDb } from '../memdb.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-memdb-step3-'));
const unit = (seed, dim = 256) => {
  const v = new Array(dim).fill(0);
  v[seed % dim] = 1;
  return v;
};

try {
  const db = createMemDb({ dir: tmp, jsonPath: path.join(tmp, 'memory.json') });
  assert.equal(await db.open(), true);

  // Insert one legacy 64-dim row (default embedding) and two 256-dim semantic rows.
  db.upsertFact({ id: 'legacy1', text: 'Uses dark theme editor preference', createdAt: 1000 });
  db.upsertFact({ id: 'sem_match', text: 'User lives in Dhaka Bangladesh', createdAt: 1000, embedding: unit(7, 256) });
  db.upsertFact({ id: 'sem_other', text: 'Favorite coffee is espresso', createdAt: 1000, embedding: unit(42, 256) });

  // Querying with a 256-dim Bengali-meaning vector matching unit(7) should rank sem_match top and never NaN on legacy1.
  const results = db.searchHybrid('থাকার জায়গা কোথায়', { queryVec: unit(7, 256), limit: 10 });
  assert.equal(results.length, 3);
  for (const r of results) {
    assert.ok(Number.isFinite(r.score), `finite score for ${r.id}`);
    assert.ok(Number.isFinite(r.vecScore), `finite vecScore for ${r.id}`);
  }
  assert.equal(results[0].id, 'sem_match', '256-dim semantic match ranks above unrelated and legacy rows');
  assert.ok(results[0].vecScore > 0.99);

  // Backfill upgrades legacy1 (64-dim) to 256-dim cleanly.
  const fakeEmbedder = {
    dims: 256,
    embed: async (text) => ({ kind: 'gemini', vec: /dark/i.test(text) ? unit(99, 256) : unit(1, 256) }),
  };
  const bf = await backfillEmbeddings(db, fakeEmbedder, { batchSize: 5 });
  assert.equal(bf.checked, 1);
  assert.equal(bf.updated, 1);
  assert.equal(db.listLegacyFacts({ limit: 5, targetDim: 256 }).length, 0);
  db.close();
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log('memdb mixed-dimension & backfill tests: passed');
