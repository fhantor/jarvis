// Upgrade B: active browser-tab disambiguation, YouTube target choice and window focus states.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBrowserBridge } from '../browser-bridge.mjs';

const TARGETS = [
  { id: 'p1', type: 'page', title: 'Old YouTube', url: 'https://youtube.com/watch?v=one', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/p1' },
  { id: 'p2', type: 'page', title: 'Docs', url: 'https://example.org/docs', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/p2' },
];
class FakeWS {
  constructor(url) { this.url = url; this.readyState = 1; this.sent = []; }
  send(raw) {
    const m = JSON.parse(raw); this.sent.push(m);
    queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ id: m.id, result: { result: { value: false } } }) }));
  }
  close() { this.readyState = 3; }
  addEventListener() {}
}
const fetchImpl = async (url) => {
  const u = String(url);
  if (u.endsWith('/json/version')) return { ok: true };
  if (u.endsWith('/json/list')) return { ok: true, json: async () => TARGETS };
  if (u.includes('/json/close/')) return { ok: true, json: async () => ({}) };
  throw new Error(`unexpected ${u}`);
};

{
  const bridge = createBrowserBridge({ port: 9222, fetchImpl, WebSocketImpl: FakeWS });
  const tabs = await bridge.listTabs({ frontTitle: 'Docs — Brave' });
  assert.deepEqual(tabs.map((t) => [t.id, t.active]), [['p1', false], ['p2', true]], 'front title wins over list order');
  const sw = await bridge.switchTab('current', { frontTitle: 'Docs — Google Chrome' });
  assert.equal(sw.id, 'p2', 'current chooses the active tab even when it is not first');
  bridge.close();
}

{
  class PageWS extends FakeWS {
    send(raw) {
      const m = JSON.parse(raw); this.sent.push(m);
      const value = m.method === 'Runtime.evaluate' ? { title: 'Docs', url: 'https://example.org/docs', text: 'Active Docs body', articles: [], links: [], scrollY: 0, scrollHeight: 800, innerHeight: 800 } : {};
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ id: m.id, result: { result: { value } } }) }));
    }
  }
  const bridge = createBrowserBridge({ port: 9222, fetchImpl, WebSocketImpl: PageWS });
  const page = await bridge.readPage({ frontTitle: 'Docs — Brave' });
  assert.equal(page.url, 'https://example.org/docs', 'default read follows the active tab, not list[0]');
  assert.match(page.text, /Active Docs body/);
  bridge.close();
}

{
  const { chooseYouTubeTab } = await import('../tools.mjs');
  const active = { id: 'a', title: 'Active video', url: 'https://youtube.com/watch?v=a', active: true };
  const old = { id: 'b', title: 'Old video', url: 'https://youtube.com/watch?v=b', active: false };
  const picked = chooseYouTubeTab([old, active]);
  assert.equal(picked.target.id, 'a', 'active YouTube tab beats an earlier background tab');

  const docs = { id: 'd', title: 'Docs', url: 'https://example.org', active: true };
  const multi = chooseYouTubeTab([old, { ...active, id: 'c', active: false }, docs]);
  assert.equal(multi.needsDisambiguation, true);
  assert.equal(multi.youtubeTabs.length, 2);

  const exact = chooseYouTubeTab([old, { ...active, title: 'Gemini launch keynote', id: 'g', active: false }, docs], { query: 'gemini launch' });
  assert.equal(exact.target.id, 'g');
  assert.equal(exact.background, true);
}

// focus_app forwards the requested lifecycle mode and reports an elevated window without spawning a duplicate.
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-upgrade-b-'));
  const calls = path.join(dir, 'calls.jsonl');
  const fake = path.join(dir, 'hands.mjs');
  fs.writeFileSync(fake, `import fs from 'node:fs';
const a=process.argv.slice(2); fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify(a)+'\\n');
if(a[0]==='focus') console.log(JSON.stringify({ok:false,code:'elevated_window',app:'Brave',title:'Docs',message:'Target window is running as Administrator (UIPI blocks input).'}));
else if(a[0]==='windows') console.log(JSON.stringify({ok:true,windows:[{id:42,app:'Brave',title:'Docs',state:'minimized'}]}));
else console.log(JSON.stringify({ok:false,error:'unexpected '+a[0]}));
`);
  const old = process.env.JARVIS_HANDS;
  process.env.JARVIS_HANDS = fake;
  try {
    const mod = await import(`../tools.mjs?upgrade-b=${Date.now()}`);
    const { tools } = mod.createTools({
      allowActions: () => true, ui: () => {}, ask: async () => true, openUrl: async () => {}, onCommitments: () => {},
      showList: () => {}, fmtWhen: String, commitmentsText: () => '', userName: 'Test',
    });
    const focus = tools.find((t) => t.name === 'focus_app');
    await assert.rejects(focus.execute({ target: 'Brave', window_state: 'maximize' }), (e) => e.code === 'elevated_window' && /Administrator/.test(e.message));
    const logged = fs.readFileSync(calls, 'utf8').trim().split('\n').map((x) => JSON.parse(x));
    assert.deepEqual(logged[0], ['focus', 'app:Brave', 'maximize'], 'window_state is forwarded');
    assert.deepEqual(logged.slice(1), [['windows']], 'an elevated existing window is not launched a second time');
  } finally {
    if (old === undefined) delete process.env.JARVIS_HANDS; else process.env.JARVIS_HANDS = old;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

console.log('Upgrade B tests: passed');
