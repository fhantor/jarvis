// Step 4 polish: child-process tracking and dependency-free image sizing. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fitImage, run } from '../tools.mjs';

{
  let spawned = null;
  let wasLive = false;
  const result = await run(process.execPath, ['-e', 'setTimeout(() => {}, 20)'], {
    onSpawn: (child) => {
      spawned = child;
      wasLive = !!child && child.exitCode === null && child.signalCode === null && typeof child.kill === 'function';
    },
  });
  assert.equal(result.err, null);
  assert.ok(spawned, 'run() reports the spawned ChildProcess');
  assert.equal(typeof spawned.pid, 'number');
  assert.ok(wasLive, 'onSpawn receives a live ChildProcess');
}

{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-tools-polish-'));
  try {
    const png = path.join(tmpDir, 'small.png');
    fs.writeFileSync(png, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZQmcAAAAASUVORK5CYII=', 'base64'));
    assert.deepEqual(await fitImage(png), [1, 1], 'small PNG size is read without a platform image command');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

console.log('Step 4 tools polish tests: passed');
