// Step 2: undo.mjs tests — pre-edit snapshots, byte-exact restore, new-file deletion, and 30-entry ring buffer.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listSnapshots, MAX_SNAPSHOTS, rollbackSnapshot, snapshotFile } from '../undo.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-undo-'));
const dataDir = path.join(tmp, 'data');
const workDir = path.join(tmp, 'work');
fs.mkdirSync(workDir, { recursive: true });

try {
  // 1. Existing file: snapshot + modify + rollback('latest') restores byte-for-byte
  const target = path.join(workDir, 'config.json');
  const originalBytes = Buffer.from('{"port":3000,"note":"বাংলা"}\n', 'utf8');
  fs.writeFileSync(target, originalBytes);

  const snap1 = await snapshotFile(target, { reason: 'write_file', dataDir });
  assert.equal(snap1.existed, true);
  assert.equal(snap1.filePath, path.resolve(target));

  fs.writeFileSync(target, '{"broken":true}');
  const rb1 = await rollbackSnapshot('latest', { dataDir });
  assert.equal(rb1.ok, true);
  assert.equal(rb1.action, 'restored');
  assert.deepEqual(fs.readFileSync(target), originalBytes, 'restores exact original bytes');

  const listed = await listSnapshots({ limit: 5, dataDir });
  assert.equal(listed.length, 1);
  assert.ok(listed[0].rolledBackAt > 0, 'manifest marks snapshot as rolledBackAt');

  // 2. Non-existent path: snapshot + create + rollback deletes the newly created file
  const freshFile = path.join(workDir, 'new-created.txt');
  assert.equal(fs.existsSync(freshFile), false);
  const snap2 = await snapshotFile(freshFile, { reason: 'write_file', dataDir });
  assert.equal(snap2.existed, false);
  fs.writeFileSync(freshFile, 'temporary content');
  assert.equal(fs.existsSync(freshFile), true);

  const rb2 = await rollbackSnapshot(snap2.id, { dataDir });
  assert.equal(rb2.ok, true);
  assert.equal(rb2.action, 'deleted');
  assert.equal(fs.existsSync(freshFile), false, 'newly created file deleted on rollback');

  // 3. Ring buffer prunes entries beyond 30 and deletes stale snapshot directories
  const ids = [];
  for (let i = 0; i < 34; i++) {
    fs.writeFileSync(target, `version-${i}`);
    const s = await snapshotFile(target, { reason: `iter-${i}`, dataDir });
    ids.push(s.id);
  }
  const all = await listSnapshots({ limit: 50, dataDir });
  assert.equal(all.length, MAX_SNAPSHOTS, 'manifest keeps at most 30 snapshots');
  assert.equal(all[0].id, ids[ids.length - 1], 'newest snapshot is first');
  assert.equal(fs.existsSync(path.join(dataDir, 'undo', ids[0])), false, 'pruned oldest snapshot directory from disk');
  assert.equal(fs.existsSync(path.join(dataDir, 'undo', ids[ids.length - 1])), true, 'latest snapshot directory retained');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log('undo snapshot & rollback tests: passed');
