// Cloud speech-to-text for Classic mode on Windows/Linux when the selected language (e.g. Bengali) is not
// supported by the local Parakeet TDT v3 model. Sends the recorded 16 kHz mono PCM take wrapped as a WAV file
// to Gemini's multimodal generateContent API using the user's Gemini API key.

const GEMINI_API = 'https://generativelanguage.googleapis.com/v1beta';
const STT_MODELS = ['gemini-3.8-flash', 'gemini-2.5-flash'];

/** Wraps raw 16-bit signed little-endian mono PCM bytes in a standard 44-byte RIFF/WAVE header. */
export function pcm16ToWav(pcmBytes, sampleRate = 16_000) {
  const pcm = Buffer.isBuffer(pcmBytes) ? pcmBytes : Buffer.from(pcmBytes);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16); // PCM chunk size
  header.writeUInt16LE(1, 20); // PCM format
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28); // byte rate = sampleRate * channels * bytesPerSample
  header.writeUInt16LE(2, 32); // block align
  header.writeUInt16LE(16, 34); // bits per sample
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

function languageHint(lang) {
  if (lang === 'bn-BD' || lang === 'bn-IN') {
    return 'Bengali (বাংলা, preserving any English technical words as spoken)';
  }
  if (!lang || lang === 'auto') return 'the spoken language';
  try {
    return new Intl.DisplayNames(['en'], { type: 'language' }).of(lang) || lang;
  } catch {
    return lang;
  }
}

/**
 * Transcribes a base64 16 kHz s16le mono PCM take using Gemini Audio.
 * Returns the verbatim transcript string (or '' for silence/no speech).
 */
export async function transcribeWithGemini({ pcmBase64, rate = 16_000, key, lang = 'bn-BD', fetchImpl = fetch, timeoutMs = 20_000 } = {}) {
  if (!key) throw Object.assign(new Error('Missing Gemini API key'), { code: 'key' });
  const pcm = Buffer.from(String(pcmBase64 ?? ''), 'base64');
  if (!pcm.length) return '';
  const wav = pcm16ToWav(pcm, Number(rate) || 16_000);
  const prompt = `Transcribe this audio verbatim in ${languageHint(lang)}. Output ONLY the exact spoken words with natural punctuation and no commentary, translation, or labels. If there is only silence or noise with no intelligible speech, output an empty string.`;
  const body = JSON.stringify({
    contents: [{
      role: 'user',
      parts: [
        { text: prompt },
        { inlineData: { mimeType: 'audio/wav', data: wav.toString('base64') } },
      ],
    }],
    generationConfig: { temperature: 0 },
  });

  let lastErr;
  for (const model of STT_MODELS) {
    const res = await fetchImpl(`${GEMINI_API}/models/${model}:generateContent`, {
      method: 'POST',
      headers: { 'x-goog-api-key': key, 'content-type': 'application/json' },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 404) {
      lastErr = new Error(`Model ${model} unavailable (404)`);
      continue;
    }
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      const msg = txt.match(/"message"\s*:\s*"((?:\\.|[^"\\])*)"/)?.[1] || `HTTP ${res.status}`;
      throw Object.assign(new Error(msg), { status: res.status });
    }
    const data = await res.json();
    const parts = data?.candidates?.[0]?.content?.parts ?? [];
    return parts.map((p) => p?.text ?? '').join(' ').trim();
  }
  throw lastErr ?? new Error('Gemini transcription failed');
}
