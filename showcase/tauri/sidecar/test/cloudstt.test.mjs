// Cloud STT (Gemini Audio) for Classic mode on Windows/Linux. Run: npm test
import assert from 'node:assert/strict';
import { pcm16ToWav, transcribeWithGemini } from '../cloudstt.mjs';

// WAV header check: 44-byte RIFF/WAVE mono 16kHz 16-bit PCM.
const pcm = Buffer.from([1, 0, 2, 0, 3, 0, 4, 0]);
const wav = pcm16ToWav(pcm, 16_000);
assert.equal(wav.length, 44 + pcm.length);
assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
assert.equal(wav.readUInt32LE(4), 36 + pcm.length);
assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
assert.equal(wav.readUInt16LE(22), 1);
assert.equal(wav.readUInt32LE(24), 16_000);
assert.equal(wav.readUInt16LE(34), 16);
assert.equal(wav.toString('ascii', 36, 40), 'data');
assert.equal(wav.readUInt32LE(40), pcm.length);
assert.deepEqual(wav.subarray(44), pcm);

// Missing key rejects with code='key'.
await assert.rejects(
  () => transcribeWithGemini({ pcmBase64: pcm.toString('base64'), key: '' }),
  (e) => e.code === 'key',
);

// Happy path: transcribes Bengali text and sends x-goog-api-key + audio/wav.
const seen = [];
const transcript = await transcribeWithGemini({
  pcmBase64: pcm.toString('base64'),
  key: 'test-key',
  lang: 'bn-BD',
  fetchImpl: async (url, init) => {
    seen.push({ url, key: init.headers['x-goog-api-key'], body: JSON.parse(init.body) });
    return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: '  আমার ফাইলটা খোলো।  ' }] } }] }) };
  },
});
assert.equal(transcript, 'আমার ফাইলটা খোলো।');
assert.match(seen[0].url, /gemini-3\.8-flash:generateContent/);
assert.equal(seen[0].key, 'test-key');
assert.equal(seen[0].body.contents[0].parts[1].inlineData.mimeType, 'audio/wav');

// Falls back to gemini-2.5-flash when primary model returns 404.
const urls = [];
const fallback = await transcribeWithGemini({
  pcmBase64: pcm.toString('base64'),
  key: 'test-key',
  lang: 'bn-BD',
  fetchImpl: async (url) => {
    urls.push(url);
    if (url.includes('gemini-3.8-flash')) return { ok: false, status: 404, text: async () => '' };
    return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: 'ঠিক আছে' }] } }] }) };
  },
});
assert.equal(fallback, 'ঠিক আছে');
assert.equal(urls.length, 2);
assert.match(urls[1], /gemini-2\.5-flash:generateContent/);

console.log('cloudstt tests: passed');
