// Spoken replies' playback (showcase/jarvis/voice-out.js): on Linux, chunks that come just late grow the cushion
// (#80); elsewhere scheduling is unchanged. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const noop = () => {};
const src = fs.readFileSync(new URL('../../../jarvis/voice-out.js', import.meta.url), 'utf8');
const chunk = Buffer.alloc(4410 * 2).toString('base64'); // 0.1 s at 44.1 kHz
// A player with its own clock; starts: when each chunk was scheduled to play.
function player(linux) {
  const clock = { t: 0 }, starts = [], ramps = [], stops = [], gains = [], sources = [], contexts = [];
  class AudioContext {
    constructor() { this.state = 'running'; this.destination = {}; contexts.push(this); }
    get currentTime() { return clock.t; }
    resume() { return Promise.resolve(); }
    createGain() {
      const id = gains.length + 1;
      const gainObj = {
        disconnected: false,
        gain: { value: 1, cancelScheduledValues: noop, setValueAtTime: (v) => { gainObj.gain.value = v; }, linearRampToValueAtTime: (v, at) => ramps.push({ v, at, gain: id }) },
        connect: noop,
        disconnect: () => { gainObj.disconnected = true; },
      };
      gains.push(gainObj.gain);
      gains[id - 1].node = gainObj;
      return gainObj;
    }
    createAnalyser() { return { connect: noop, getFloatTimeDomainData: noop }; }
    createBuffer(_c, n, rate) { return { duration: n / rate, getChannelData: () => new Float32Array(n) }; }
    createBufferSource() {
      const s = { connect: noop, stop(at) { stops.push(at); }, start(at) { starts.push({ at, d: this.buffer.duration }); } };
      sources.push(s);
      return s;
    }
  }
  const window = { Jarvis: {}, ...(linux ? { JARVIS_LINUX: 'x11' } : {}) };
  vm.runInNewContext(src, { window, AudioContext, Float32Array, Math, Set, atob: (s) => Buffer.from(s, 'base64').toString('latin1') });
  const out = window.Jarvis.voiceOut;
  const at = (t, id) => { clock.t = t; out.handle({ id, rate: 44100, pcm: chunk }); return starts.at(-1).at - t; };
  // Silence between chunks, from the nth one on.
  const gaps = (from) => { let g = 0; for (let i = from + 1; i < starts.length; i++) g += Math.max(0, starts[i].at - (starts[i - 1].at + starts[i - 1].d)); return g; };
  return { out, at, gaps, starts, ramps, stops, clock, gains, sources, contexts };
}
const bursty = (p, id, t0) => { for (let i = 0; i < 40; i++) p.at(t0 + i * 0.1 + (i % 2 ? 0.25 : 0), id); };

{ // On time, back to back: no gaps, and the cushion stays small.
  const p = player(true);
  for (let i = 0; i < 10; i++) p.at(i * 0.1, 'a');
  assert.ok(p.gaps(0) < 1e-9); assert.equal(p.out.lead(), 0.12);
}
{ // Linux, in bursts (real time on average, every other chunk 0.25 s late): the cushion grows, so most of it joins up.
  const p = player(true);
  bursty(p, 'b', 0);
  assert.ok(p.gaps(0) < 0.8, `bursty stream: ${p.gaps(0).toFixed(2)} s of gaps in 4 s`); // a fixed 0.12 s cushion leaves ~7 s
  assert.ok(p.out.lead() > 0.12 && p.out.lead() <= 1);
  // A new reply's first chunk still starts on the usual cushion; a long pause (a tool running) doesn't grow it.
  const grown = p.out.lead();
  assert.ok(Math.abs(p.at(20, 'c') - 0.12) < 1e-9, 'first chunk on the usual cushion');
  assert.ok(Math.abs(p.at(23, 'c') - 0.12) < 1e-9, 'after a long pause too');
  assert.equal(p.out.lead(), grown);
  // Replies with nothing late ease it back down.
  for (const [i, id] of ['d', 'e', 'f'].entries()) p.at(30 + i * 5, id);
  assert.ok(p.out.lead() < grown);
}
{ // Elsewhere: the same bursts are scheduled exactly as before (a fixed 0.12 s cushion).
  const p = player(false);
  let end = 0;
  for (let i = 0; i < 40; i++) {
    const t = i * 0.1 + (i % 2 ? 0.25 : 0), want = Math.max(end, t + 0.12);
    assert.ok(Math.abs(p.at(t, 'b') + t - want) < 1e-9, `chunk ${i} as before`);
    end = want + 0.1;
  }
  assert.equal(p.out.lead(), 0.12);
}
{ // A stop fades the shared gain to 0 before the sources are cut: no click on a barge-in.
  const p = player(false);
  p.clock.t = 0; p.at(0, 'fade');
  p.clock.t = 1; p.out.handle({ stop: true });
  const fade = p.ramps.at(-1);
  assert.equal(fade.v, 0, 'the ramp ends at silence');
  assert.ok(fade.at >= 1.04 && fade.at <= 1.06, `a 40–60 ms fade (${(fade.at - 1) * 1000} ms)`);
  assert.ok(p.stops.length >= 1 && p.stops.at(-1) >= fade.at, 'the source is stopped after the gain reached zero');
  assert.ok(p.out.finished('fade'), 'the stopped reply is over');
}
{ // A 45 ms cut-in (livecall) uses the requested ramp, still clamped to the safe window.
  const p = player(false);
  p.clock.t = 0; p.at(0, 'cut');
  p.clock.t = 2; p.out.handle({ stop: true, fadeMs: 45 });
  assert.ok(Math.abs(p.ramps.at(-1).at - 2.045) < 1e-9, `45 ms ramp (${(p.ramps.at(-1).at - 2) * 1000} ms)`);
  const q = player(false);
  q.clock.t = 0; q.at(0, 'long');
  q.clock.t = 3; q.out.handle({ stop: true, fadeMs: 5000 });
  assert.ok(q.ramps.at(-1).at <= 3.06, 'a wild fadeMs is clamped, never a drawn-out tail');
}
{ // Replacing a reply: a's gain fades out on its own node while b fades in on a fresh one.
  const p = player(false);
  p.clock.t = 0; p.at(0, 'a');
  p.clock.t = 1; p.at(1, 'b');
  const a = p.ramps.filter((r) => r.gain === 1), b = p.ramps.filter((r) => r.gain === 2);
  assert.equal(p.gains.length, 2, 'one gain per reply, not a shared one');
  assert.ok(a.some((r) => r.v === 0 && Math.abs(r.at - 1.05) < 1e-9), `a ramps to 0 over 50 ms: ${JSON.stringify(a)}`);
  assert.ok(!a.some((r) => r.v === 1 && r.at >= 1), 'a is never brought back to full level');
  assert.ok(b.some((r) => r.v === 1 && Math.abs(r.at - 1.03) < 1e-9), `b fades in on its own gain: ${JSON.stringify(b)}`);
  assert.ok(p.stops.some((at) => Math.abs(at - 1.055) < 1e-9), "a's sources stop after its ramp");
  assert.ok(!p.out.finished('b'), 'the new reply is still playing');
}
{ // Active reply gain must stay connected when queued sources drain mid-turn (e.g. >120ms chunk gap); only retired groups disconnect.
  const p = player(false);
  p.at(0, 'live-1');
  const firstGain = p.gains[0].node;
  const firstSource = p.sources[0];
  assert.equal(firstGain.disconnected, false);
  // Queue drains completely before chunk 2 arrives:
  p.clock.t = 0.5;
  firstSource.onended?.();
  assert.equal(firstGain.disconnected, false, 'active group gain must NOT be disconnected when sources drain mid-turn');
  // Chunk 2 of the same reply arrives after the gap and still schedules onto the live gain:
  p.at(0.6, 'live-1');
  assert.equal(p.gains.length, 1, 'same reply reuses its connected gain node');
  const secondSource = p.sources[1];
  assert.equal(secondSource.group.gain, firstGain);
  // After stop(), once remaining sources end, the retired gain IS disconnected cleanly:
  p.clock.t = 0.8;
  p.out.handle({ stop: true });
  secondSource.onended?.();
  assert.equal(firstGain.disconnected, true, 'retired gain disconnects once stopped and drained');
}
{ // Closed AudioContext is recreated cleanly on the next audio chunk.
  const p = player(false);
  p.at(0, 'live-1');
  assert.equal(p.contexts.length, 1);
  p.contexts[0].state = 'closed';
  p.at(1, 'live-2');
  assert.equal(p.contexts.length, 2, 'closed AudioContext is replaced with a fresh one');
}
console.log('voiceout tests: passed');
