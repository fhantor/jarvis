// Pre-fix file snapshots and 1-command rollback under <dataDir>/undo/ with a bounded 30-entry ring buffer.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { dataPaths } from './datadir.mjs';
import { BLOCK } from './safety.mjs';

export const MAX_SNAPSHOTS = 30;
export const MAX_BACKUP_BYTES = 10 * 1024 * 1024;

const undoRoot = (dataDir) => path.join(dataDir || dataPaths().dir, 'undo');
const manifestPath = (root) => path.join(root, 'manifest.json');

const locks = new Map();
const withLock = (key, fn) => {
  const prev = locks.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  locks.set(key, next.catch(() => {}));
  return next;
};

async function readManifest(root) {
  try {
    const data = JSON.parse(await fs.readFile(manifestPath(root), 'utf8'));
    if (Array.isArray(data?.snapshots)) return { version: 1, snapshots: data.snapshots };
  } catch { /* missing or unreadable manifest starts fresh */ }
  return { version: 1, snapshots: [] };
}

async function writeManifestAtomic(root, manifest) {
  await fs.mkdir(root, { recursive: true });
  const tmp = path.join(root, `manifest.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  await fs.writeFile(tmp, JSON.stringify(manifest, null, 2), 'utf8');
  await fs.rename(tmp, manifestPath(root));
}

async function pruneOldSnapshots(root, manifest) {
  if (manifest.snapshots.length <= MAX_SNAPSHOTS) return;
  const excess = manifest.snapshots.length - MAX_SNAPSHOTS;
  const removed = manifest.snapshots.splice(0, excess);
  for (const s of removed) {
    if (!s?.id) continue;
    await fs.rm(path.join(root, s.id), { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Snapshot a target file before editing so it can be restored (or deleted if newly created) via rollbackSnapshot.
 */
export async function snapshotFile(filePath, { reason = 'write_file', dataDir } = {}) {
  const abs = path.resolve(String(filePath));
  const root = undoRoot(dataDir);
  return withLock(root, async () => {
    await fs.mkdir(root, { recursive: true });
    const id = `snap_${Date.now()}_${randomBytes(2).toString('hex')}`;
    let existed = false, size = 0, skippedTooLarge = false;
    try {
      const st = await fs.stat(abs);
      if (st.isFile()) {
        existed = true;
        size = st.size;
        if (size > MAX_BACKUP_BYTES) {
          skippedTooLarge = true;
        } else {
          const snapDir = path.join(root, id);
          await fs.mkdir(snapDir, { recursive: true });
          await fs.copyFile(abs, path.join(snapDir, 'backup.bin'));
        }
      }
    } catch (e) {
      if (e?.code !== 'ENOENT') throw e;
    }

    const manifest = await readManifest(root);
    const entry = {
      id,
      ts: Date.now(),
      filePath: abs,
      existed,
      size,
      reason: String(reason || 'write_file'),
      ...(skippedTooLarge ? { skippedTooLarge: true } : {}),
    };
    manifest.snapshots.push(entry);
    await pruneOldSnapshots(root, manifest);
    await writeManifestAtomic(root, manifest);
    return { id, filePath: abs, existed, ...(skippedTooLarge ? { skippedTooLarge: true } : {}) };
  });
}

/**
 * Return the most recent `limit` snapshots (newest first).
 */
export async function listSnapshots({ limit = 10, dataDir } = {}) {
  const root = undoRoot(dataDir);
  const manifest = await readManifest(root);
  const n = Math.max(1, Math.min(MAX_SNAPSHOTS, Number(limit) || 10));
  return manifest.snapshots.slice(-n).reverse();
}

/**
 * Roll back the matching snapshot (or `'latest'`) atomically, restoring prior bytes or removing a newly created file.
 */
export async function rollbackSnapshot(idOrLatest = 'latest', { dataDir, safety = null, home = os.homedir() } = {}) {
  const root = undoRoot(dataDir);
  return withLock(root, async () => {
    const manifest = await readManifest(root);
    if (!manifest.snapshots.length) throw new Error('No file snapshots available to roll back.');
    const targetId = String(idOrLatest || 'latest');
    const entry = targetId === 'latest'
      ? manifest.snapshots[manifest.snapshots.length - 1]
      : manifest.snapshots.find((s) => s.id === targetId);
    if (!entry) throw new Error(`Snapshot "${targetId}" not found.`);
    if (entry.skippedTooLarge) {
      throw new Error(`Snapshot ${entry.id} was skipped because ${entry.filePath} exceeded ${MAX_BACKUP_BYTES} bytes.`);
    }

    if (typeof safety?.checkWrite === 'function') {
      const v = safety.checkWrite(entry.filePath, home, { exists: true });
      if (v?.level === BLOCK) throw new Error(`Blocked for safety: ${v.reason}`);
    }

    if (entry.existed) {
      const backupFile = path.join(root, entry.id, 'backup.bin');
      const data = await fs.readFile(backupFile);
      const dir = path.dirname(entry.filePath);
      await fs.mkdir(dir, { recursive: true });
      const tmp = path.join(dir, `.jarvis-rollback.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
      await fs.writeFile(tmp, data);
      try {
        await fs.rename(tmp, entry.filePath);
      } catch {
        await fs.unlink(tmp).catch(() => {});
        await fs.writeFile(entry.filePath, data);
      }
    } else {
      await fs.unlink(entry.filePath).catch((e) => {
        if (e?.code !== 'ENOENT') throw e;
      });
    }

    entry.rolledBackAt = Date.now();
    await writeManifestAtomic(root, manifest);
    return {
      ok: true,
      id: entry.id,
      filePath: entry.filePath,
      action: entry.existed ? 'restored' : 'deleted',
    };
  });
}
