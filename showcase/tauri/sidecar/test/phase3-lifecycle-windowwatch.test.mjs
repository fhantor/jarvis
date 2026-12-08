// Phase 3: event-driven active-window context and mid-task agent lifecycle control. All mocked: no helper, no
// model, no network. Run: node test/phase3-lifecycle-windowwatch.test.mjs
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWindowWatcher } from '../windowwatch.mjs';
import { createAgents } from '../agents.mjs';
import { checkOpen, checkRead, checkWrite } from '../safety.mjs';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 3000) => {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error('timed out');
    await wait(10);
  }
};

// 1. Polling/notify path: identical windows never re-fire, rapid switches coalesce, stop is final.
{
  const changes = [];
  let fronts = 0;
  const w = createWindowWatcher({
    onChange: (m) => changes.push(m), intervalMs: 10_000, debounceMs: 40,
    getFront: async () => { fronts++; return { app: 'Notepad', title: 'Untitled' }; },
  });
  w.start();
  assert.equal(w.running, true);
  w.notifyFront({ app: 'Notepad', title: 'Untitled' });
  await wait(70);
  assert.equal(changes.length, 1, 'the first real window fires once');
  assert.equal(changes[0].reason, 'window_switch');
  assert.equal(changes[0].changed, true);
  assert.equal(changes[0].url, '');
  w.notifyFront({ app: 'Notepad', title: 'Untitled' });
  await wait(70);
  assert.equal(changes.length, 1, 'an identical window does not re-fire');
  w.notifyFront({ app: 'Chrome', title: 'Mail' });
  w.notifyFront({ app: 'Chrome', title: 'Inbox' });
  w.notifyFront({ app: 'Chrome', title: 'Inbox 2', url: 'https://mail' });
  await wait(80);
  assert.equal(changes.length, 2, 'a burst coalesces into one change');
  assert.equal(changes.at(-1).title, 'Inbox 2');
  assert.equal(changes.at(-1).url, 'https://mail');
  assert.equal(w.current().app, 'Chrome');
  w.stop();
  assert.equal(w.running, false);
  w.notifyFront({ app: 'Terminal', title: 'zsh' });
  await wait(70);
  assert.equal(changes.length, 2, 'a stopped watcher ignores pushes');
  assert.ok(fronts >= 1, 'getFront was available as a fallback even with the stream idle');
}

// 2. shouldRun gates changes without losing the observation.
{
  let on = false;
  const changes = [];
  const w = createWindowWatcher({ onChange: (m) => changes.push(m), shouldRun: () => on, debounceMs: 30 });
  w.start();
  w.notifyFront({ app: 'A', title: '1' });
  await wait(60);
  assert.equal(changes.length, 0, 'nothing fires while gated');
  on = true;
  w.notifyFront({ app: 'A', title: '2' });
  await wait(60);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].title, '2');
  w.stop();
}

// 3. spawnWatch stdout stream, clean exit and getFront fallback.
{
  const changes = [];
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.killed = false;
  child.kill = () => { child.killed = true; };
  let spawned = 0;
  const w = createWindowWatcher({
    onChange: (m) => changes.push(m), debounceMs: 30,
    spawnWatch: () => { spawned++; return child; },
  });
  w.start();
  assert.equal(spawned, 1);
  child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'front_changed', app: 'Notepad', title: 'Hi', url: '', pid: 7, hwnd: 9 }) + '\n'));
  await wait(60);
  assert.equal(changes.length, 1, 'the stdout line became a foreground change');
  assert.equal(changes[0].app, 'Notepad');
  assert.equal(changes[0].pid, 7);
  w.stop();
  assert.equal(child.killed, true, 'stop kills the watch child');
  assert.equal(w.running, false);

  // A watcher that dies falls back to getFront polling (and can be relaunched without losing context).
  const dead = new EventEmitter();
  dead.stdout = new EventEmitter();
  dead.kill = () => {};
  let polls = 0;
  const fallback = createWindowWatcher({
    onChange: () => {}, debounceMs: 30, intervalMs: 60,
    spawnWatch: () => dead,
    getFront: async () => { polls++; return { app: 'Chrome', title: 'Polled' }; },
  });
  fallback.start();
  const before = polls;
  dead.emit('exit', 0, null);
  await wait(130);
  assert.ok(polls > before, 'polling continues after the stream child exits');
  assert.equal(fallback.current()?.app, 'Chrome');
  fallback.stop();
}

// 4. Agents: progress streaming, steer ack, graceful abort IPC, stopAll's stopped ids.
{
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-phase3-')));
  const root = path.join(home, 'Jarvis');
  const children = [], ui = [], progress = [];
  const fork = () => {
    const c = new EventEmitter();
    Object.assign(c, {
      sent: [], connected: true, signals: [],
      send(m) { c.sent.push(m); },
      kill(sig) { c.signals.push(sig); if (sig === 'SIGTERM') setImmediate(() => c.emit('close', null, sig)); },
    });
    children.push(c);
    return c;
  };
  const config = {
    model: async () => ({ provider: 'anthropic', model: 'm1', route: 'api' }),
    creds: async () => ({ accessToken: 'k' }),
    allowActions: () => true,
    image: () => null,
    open: async () => {}, reveal: async () => {},
  };
  const openRule = (p, h, o) => checkOpen(String(p).replace(home, '/Users/ken'), '/Users/ken', o);
  const mgr = createAgents({
    fork, ui: (m) => ui.push(m), config, root, userName: 'Ken', runner: '/x/agentrun.mjs',
    safety: { checkRead, checkWrite, checkOpen: openRule, checkLink: () => ({ level: 'safe' }) },
    home, onProgress: (p) => progress.push(p),
  });
  const a = await mgr.start({ type: 'maker', title: 'Progress run', brief: 'make a page' });
  const c = children[0];

  c.emit('message', { t: 'tool', name: 'write_file' });
  c.emit('message', { t: 'progress', kind: 'tool_start', name: 'write_file', detail: 'draft.html' });
  await wait(400); // the row's 300 ms update timer
  assert.equal(progress.length, 1, 'onProgress hears the milestone');
  assert.equal(progress[0].kind, 'tool_start');
  assert.equal(progress[0].detail, 'draft.html');
  assert.equal(progress[0].id, a.id);
  assert.ok(mgr.get(a.id).step.startsWith('tool:'), 'the row gets a clean step');
  assert.ok(ui.some((m) => m.e?.type === 'progress' && m.e.agent.id === a.id), 'the overlay gets the progress line');

  const reply = await mgr.steer(a.id, 'make the logo bigger');
  assert.ok(reply.includes('Passed on'), reply);
  assert.ok(c.sent.some((m) => m.t === 'steer' && m.text.includes('make the logo bigger')), 'tell_agent reaches the worker');
  c.emit('message', { t: 'steered', immediate: true, preview: 'make the logo bigger' });
  assert.ok(ui.some((m) => m.kind === 'agents' && m.e.type === 'steered' && m.e.immediate === true), 'the steer ack reaches the UI');

  assert.equal(mgr.cancel(a.id, 'Emergency abort'), true, 'cancel is an alias for stop');
  assert.ok(c.sent.some((m) => m.t === 'abort' && m.reason === 'Emergency abort'), 'abort IPC goes first');
  assert.ok(c.signals.includes('SIGTERM'), 'SIGTERM remains the fallback');
  c.emit('message', { t: 'cancelled', reason: 'Emergency abort' });
  await until(() => mgr.get(a.id).state === 'stopped');
  assert.equal(mgr.get(a.id).reason, 'Emergency abort');

  const b = await mgr.start({ type: 'researcher', title: 'Second run', brief: 'find things' });
  const ids = mgr.stopAll('Emergency abort');
  assert.deepEqual(ids, [b.id], 'stopAll returns the ids it stopped');
  assert.ok(children[1].sent.some((m) => m.t === 'abort' && m.reason === 'Emergency abort'));
  // Subsequent run after Emergency abort still gets health/limit enforcement and isn't killed by a dead watcher.
  await mgr.start({ type: 'researcher', title: 'Third run', brief: 'keep running' });
  for (let i = 0; i < 81; i++) children[2].emit('message', { t: 'turn', usage: { in: 1, out: 1 } });
  assert.ok(children[2].sent.some((m) => m.t === 'abort'), 'health/limit checks remain active after mid-session stopAll');
  const agentsSrc = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'agents.mjs'), 'utf8');
  assert.match(agentsSrc, /shutdown = reason === 'Jarvis closed'[\s\S]*if \(shutdown\) clearInterval\(watch\)/, 'monitor clears only on shutdown');
  fs.rmSync(home, { recursive: true, force: true });
}

// 5. agentrun's worker-side abort path is a real module (the IPC contract above lands in it).
{
  const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'agentrun.mjs'), 'utf8');
  assert.match(src, /m\?\.t === 'abort'/, 'worker handles the abort IPC message');
  assert.match(src, /process\.on\('SIGTERM'/, 'SIGTERM uses the same abort path');
  assert.match(src, /process\.on\('SIGINT'/, 'SIGINT uses the same abort path');
  assert.match(src, /t: 'progress', kind: 'tool_start'/, 'tool starts stream milestones');
  assert.match(src, /t: 'progress', kind: 'tool_end'/, 'tool ends stream milestones');
  assert.match(src, /t: 'steered'/, 'steers are acknowledged');
  assert.match(src, /queued\.length = 0/, 'abort drops queued follow-ups');
}
