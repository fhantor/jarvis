// A stand-in model for test/agentrun.test.mjs (loaded by agentrun.mjs through JARVIS_FAKE_AGENT): it calls the
// worker's real tools in a fixed order, like a model would, and logs each result to FAKE_LOG.
import fs from 'node:fs';

const STEPS = [
  ['plan', { now: 'Writing the page' }],
  ['write_file', { path: 'files/index.html', content: '<h1>Woof</h1>' }],
  ['write_file', { path: 'files/index.html', content: '<h1>Woof Co</h1>' }], // overwriting its own file: no yes needed
  ['run_command', { command: `node -e "require('fs').writeFileSync('work/scratch.txt', 'x')"` }], // runs code: asks once (and works in cmd too)
  ['finish', { outcome: 'Made a one-page site for Woof Co.', files: [{ path: 'files/index.html', what: 'the page' }] }],
];
// Asked for an answer (agentSystem says so): notes in work/, then a report and where it looked, no files. The first
// finish leaves the report out, so the check's error comes back and it tries again.
const ANSWER = [
  ['plan', { now: 'Reading the news' }],
  ['write_file', { path: 'work/notes.md', content: 'GPT-6, Claude 6' }],
  ['finish', { outcome: 'GPT-6 and Claude 6 came out this week.' }],
  ['finish', { outcome: 'GPT-6 and Claude 6 came out this week.', report: 'GPT-6 and Claude 6 both came out this week.\nSources: https://example.com/news', place: 'https://example.com/news' }],
];
const BRIDGE = [
  ['read_browser_page', { target: 'Cards' }],
  ['finish', { outcome: 'Read the page through Jarvis Bridge.', report: 'The extension bridge reached the browser.' }],
];
const BRIDGE_OFFLINE = [
  ['read_browser_page', { target: 'Cards' }],
  ['read_browser_page', { target: 'Cards' }],
  ['finish', { outcome: 'Checked the offline bridge.', report: 'The unavailable extension did not claim a page action.' }],
];

// An operator (a long task in other apps, from a Live call): the same scroll four times on a window that never
// changes, so the loop guard refuses the fourth, then a look, two sends and a report.
const scroll = ['act_in_app', { target: 'front', steps: [{ do: 'scroll', direction: 'down' }] }];
const OPERATOR = [
  ['plan', { now: 'Filling in the cards' }],
  scroll, scroll, scroll, scroll,
  ['take_screenshot', { target: 'front' }],
  // Two sends in one app, minutes apart in a long job: each needs its own yes (one Allow never covers the whole run).
  ['act_in_app', { target: 'Chrome', steps: [{ do: 'click_text', text: 'Send' }] }],
  ['act_in_app', { target: 'Chrome', steps: [{ do: 'click_text', text: 'Send' }] }],
  ['finish', { outcome: 'The Cards editor needs Video + first.', report: 'The list behind the Cards window does not scroll; open Video + first.' }],
];

export default class FakeAgent {
  constructor(o) { this.o = o; this.running = false; }
  steer() {}
  prompt(content) {
    const o = this;
    fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ prompt: typeof content === 'string' ? content : content[0].text, tools: o.o.tools.map((t) => t.name), system: o.o.system }) + '\n');
    async function* run() {
      o.running = true;
      let i = 0;
      const steps = (process.env.JARVIS_FAKE_BRIDGE_OFFLINE || process.env.JARVIS_FAKE_BRIDGE_TIMEOUT) ? BRIDGE_OFFLINE : process.env.JARVIS_FAKE_BRIDGE ? BRIDGE : /(You work other apps|unified desktop operator)/.test(o.o.system) ? OPERATOR : /wants an answer, not a file/.test(o.o.system) ? ANSWER : STEPS;
      for (const [name, args] of steps) {
        const id = `t${++i}`;
        yield { type: 'tool_call_start', toolCallId: id, name, args };
        let isError = false, result;
        try { result = await o.o.tools.find((t) => t.name === name).execute(args, { signal: o.o.signal }); } catch (e) { isError = true; result = e.message; }
        fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ name, isError, result }) + '\n');
        yield { type: 'tool_call_end', toolCallId: id, isError, result };
        yield { type: 'turn_end', usage: { inputTokens: 100, outputTokens: 10 } };
      }
      o.running = false;
      return { message: { role: 'assistant', content: [] }, totalTurns: i, totalUsage: {} };
    }
    const g = run();
    return { [Symbol.asyncIterator]: () => g, then: (a, b) => Promise.resolve({}).then(a, b) };
  }
}
