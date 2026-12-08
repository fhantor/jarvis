import assert from 'node:assert/strict';
import { geminiConnect, reasonFor } from '../live.mjs';

// The SDK constructor is injected as a stub; nothing touches the network.
{
  let seen = null;
  class FakeGenAI {
    constructor(opts) { seen = opts; this.live = { connect: async (p) => ({ p }) }; }
  }
  const params = { model: 'm' };
  const out = await geminiConnect('k', async () => ({ GoogleGenAI: FakeGenAI }))(params);
  assert.equal(seen.apiKey, 'k');
  assert.equal(seen.httpOptions?.apiVersion, 'v1alpha');
  assert.equal(out.p, params);
}

// v1alpha closes a bad key with 1007 and this text: the key wins over the close code.
const BAD_KEY = 'API key not valid. Please pass a valid API key.';
assert.equal(reasonFor(BAD_KEY), 'key');
assert.equal(reasonFor(BAD_KEY, 1007), 'key');

// Gemini 3+/4 Live rejects a thinking budget with 1007 and this text: that is a config error, not the network.
assert.equal(reasonFor('Thinking budget is not supported for this model. Use thinking level instead.', 1007), 'config');

console.log('liveversion ok');
