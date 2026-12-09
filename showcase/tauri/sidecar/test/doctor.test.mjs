// Step 2: doctor.mjs tests — port validation and safety-gated log tailing.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { diagnoseSystem } from '../doctor.mjs';
import { checkRead } from '../safety.mjs';

// ---------- port validation rejects non-numeric/out-of-range inputs safely ----------
for (const badPort of ['bad', '80;whoami', '', null, 0, -1, 65536, 3.14]) {
  await assert.rejects(
    diagnoseSystem({ mode: 'port', port: badPort }),
    /Invalid port/,
    `rejects invalid port: ${String(badPort)}`,
  );
}
console.log('doctor port validation tests: passed');

// ---------- logs mode enforces safety.checkRead and tails error lines ----------
{
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-doctor-'));
  try {
    const envPath = path.join(tmpHome, '.env');
    const sshPath = path.join(tmpHome, '.ssh', 'id_rsa');
    fs.mkdirSync(path.dirname(sshPath), { recursive: true });
    fs.writeFileSync(envPath, 'API_KEY=secret\n');
    fs.writeFileSync(sshPath, 'PRIVATE KEY\n');

    await assert.rejects(
      diagnoseSystem({ mode: 'logs', logPath: envPath, safety: { checkRead }, home: tmpHome }),
      /Blocked for safety/,
      'blocks .env logPath',
    );
    await assert.rejects(
      diagnoseSystem({ mode: 'logs', logPath: sshPath, safety: { checkRead }, home: tmpHome }),
      /Blocked for safety/,
      'blocks .ssh/id_rsa logPath',
    );

    const logFile = path.join(tmpHome, 'app.log');
    const lines = [];
    for (let i = 1; i <= 30; i++) {
      lines.push(i % 10 === 0 ? `[INFO] line ${i} ERROR: connection refused on :3000` : `[INFO] line ${i} healthy`);
    }
    fs.writeFileSync(logFile, lines.join('\n') + '\n');

    const res = await diagnoseSystem({ mode: 'logs', logPath: logFile, lines: 12, safety: { checkRead }, home: tmpHome });
    assert.equal(res.ok, true);
    assert.equal(res.mode, 'logs');
    assert.equal(res.lineCount, 12);
    assert.ok(!res.text.includes('line 18 '), 'only tails requested last N lines');
    assert.match(res.text, /line 30 ERROR/);
    assert.ok(res.errorLines.length >= 2);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
}
console.log('doctor logs safety tests: passed');
