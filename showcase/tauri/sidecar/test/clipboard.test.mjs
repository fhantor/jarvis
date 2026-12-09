// Step 3: clipboard.mjs tests — secret redaction and maxChars truncation (offline).
import assert from 'node:assert/strict';
import { readClipboardText, redactClipboardSecrets } from '../clipboard.mjs';

// ---------- secret redaction preserves normal code/error text ----------
{
  const sample = [
    'TypeError: Cannot read properties of undefined (reading "map") at App.tsx:42',
    'openai=sk-proj1234567890abcdefghijklmnop',
    'google=AIzaSyA123456789012345678901234567890123',
    'github=ghp_1234567890abcdefghijklmnopqrstuvwxyz',
    'slack=xoxb-123456789012-123456789012-abcdef',
    'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig',
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAtokenBody\n-----END RSA PRIVATE KEY-----',
  ].join('\n');

  const r = await readClipboardText({ reader: async () => sample });
  assert.equal(r.ok, true);
  assert.equal(r.redacted, true);
  assert.equal(r.truncated, false);
  assert.match(r.text, /TypeError: Cannot read properties of undefined/);
  assert.ok(!r.text.includes('sk-proj1234'), 'OpenAI key redacted');
  assert.ok(!r.text.includes('AIzaSyA123'), 'Google API key redacted');
  assert.ok(!r.text.includes('ghp_12345'), 'GitHub PAT redacted');
  assert.ok(!r.text.includes('xoxb-1234'), 'Slack token redacted');
  assert.ok(!r.text.includes('eyJhbGci'), 'Bearer token redacted');
  assert.ok(!r.text.includes('BEGIN RSA PRIVATE KEY'), 'PEM key redacted');
  assert.match(r.text, /\[REDACTED_SECRET\]/);
}

// ---------- normal text sets redacted: false; maxChars sets truncated: true ----------
{
  const clean = 'const server = createServer({ port: 3000 });\n';
  const r1 = await readClipboardText({ reader: async () => clean, maxChars: 100 });
  assert.equal(r1.redacted, false);
  assert.equal(r1.truncated, false);
  assert.equal(r1.text, clean);

  const big = 'error line '.repeat(40);
  const r2 = await readClipboardText({ reader: async () => big, maxChars: 50 });
  assert.equal(r2.truncated, true);
  assert.equal(r2.text.length, 50);
  assert.equal(r2.length, big.length);

  assert.deepEqual(redactClipboardSecrets('hello world'), { text: 'hello world', redacted: false });
}
console.log('clipboard tests: passed');
