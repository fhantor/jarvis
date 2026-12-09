// Plays spoken replies: 16-bit mono PCM chunks from the brain (Fish Audio), scheduled back to back so a
// reply plays without gaps or clicks. A new reply's id replaces the old one at once; "stop" fades out fast.
// level() is the live loudness, for the body to move with the voice.
(() => {
  const R = window.Jarvis;
  const LEAD = 0.12; // cushion before a reply's first chunk, so the next chunk is never late
  // Linux (WebKitGTK, #80): a chunk that comes just after the audio ran out (a stream in bursts, or an audio clock
  // running ahead over Bluetooth) restarts it behind a cushion that doubles each time, so the rest join up. Longer
  // pauses (a tool running) don't count; it eases back after a reply with none late. Elsewhere it stays LEAD.
  const ADAPT = !!window.JARVIS_LINUX, MAX_LEAD = 1, JITTER = 0.5;
  let lead = LEAD, late = false;
  let ac = null, meter = null, buf = null, id = null, endAt = 0, live = [], lv = 0;
  // Each reply gets its own GainNode: the old reply's 40–60 ms fade-out and the new reply's 30 ms fade-in run
  // on separate nodes, so a replacement can never cancel the tail that is fading away (which would click).
  let group = null; // { id, gain, sources }, the reply being scheduled now
  const retire = (g) => { try { g.gain.disconnect(); } catch { /* already gone */ } };
  // How fast the voice talks (characters a second), learned from each whole reply: its audio length against how much
  // text it said. Drawings pace their marks to it (ink.js).
  let rate = 15, secs = 0;
  // Replies that are over: their end arrived, or they were stopped or replaced (auto-listen waits for this).
  const over = new Set();
  // The feelings in a reply (speech.mjs cueFeel): [where it starts in characters, feeling], from the brain ahead of the
  // audio. Placed in time by how much of the reply has played (pauses for tools don't count) and how fast it talks.
  const feels = new Map();
  let sched = []; // the reply's chunks: [start, duration]
  const isOver = (x) => { over.add(x); if (over.size > 20) over.delete(over.values().next().value); };

  const ctx = () => {
    if (ac && ac.state === 'closed') {
      ac = null; meter = null; buf = null; group = null; id = null; endAt = 0; live = [];
    }
    if (!ac) {
      // Fish sends 44.1 kHz; a context at the same rate avoids resampling every chunk (older WebKit can't set it).
      // Gemini's 24 kHz chunks say their own rate and are resampled as they play.
      try { ac = new AudioContext({ sampleRate: 44100, latencyHint: 'interactive' }); } catch { ac = new AudioContext({ latencyHint: 'interactive' }); }
      meter = ac.createAnalyser(); meter.fftSize = 512; buf = new Float32Array(meter.fftSize);
      meter.connect(ac.destination);
    }
    if (ac.state !== 'running') ac.resume().catch(() => {});
    return ac;
  };

  const pcm = (b64, rate) => {
    const raw = atob(b64), n = raw.length >> 1, f = new Float32Array(n);
    for (let i = 0; i < n; i++) { let v = raw.charCodeAt(2 * i) | (raw.charCodeAt(2 * i + 1) << 8); if (v > 32767) v -= 65536; f[i] = v / 32768; }
    const b = ac.createBuffer(1, Math.max(1, n), rate);
    b.getChannelData(0).set(f);
    return b;
  };

  // A barge-in must not click: fade only this reply's gain to zero over 40–60 ms, then stop its sources.
  // A stop message can name fadeMs (livecall's 45 ms cut-in); anything else uses 50 ms. A replacement calls
  // this too, and a brand-new group / gain is made for the next reply, so neither fade touches the other.
  const stop = (fadeMs = 50) => {
    if (id) isOver(id);
    const old = group;
    group = null; id = null; endAt = 0;
    if (old) old.retired = true;
    if (!ac || !old) return;
    live = live.filter((s) => s.group !== old);
    if (!old.sources.length) { retire(old); return; }
    const t = ac.currentTime, given = Number(fadeMs);
    const fade = (Number.isFinite(given) && given > 0 ? Math.min(60, Math.max(40, given)) : 50) / 1000;
    const gain = old.gain.gain;
    gain.cancelScheduledValues(t); gain.setValueAtTime(gain.value, t); gain.linearRampToValueAtTime(0, t + fade);
    // Stop just after the ramp: cutting a source while its sample is still non-zero is what makes the pop.
    for (const s of old.sources) { try { s.stop(t + fade + 0.005); } catch { /* not started */ } }
  };

  const play = (m) => {
    const a = ctx();
    if (m.id !== id) {
      stop(); // the old group keeps fading on its own gain
      id = m.id; secs = 0; sched = []; if (!late) lead = Math.max(LEAD, lead * 0.75); late = false;
      const gain = a.createGain(); gain.gain.value = 0; gain.connect(meter);
      group = { id: m.id, gain, sources: [], retired: false };
    } else if (!group || group.retired) {
      const gain = a.createGain(); gain.gain.value = 0; gain.connect(meter);
      group = { id: m.id, gain, sources: [], retired: false };
    }
    const b = pcm(m.pcm, m.rate || 44100), s = a.createBufferSource();
    s.buffer = b; s.connect(group.gain);
    const now = a.currentTime;
    // The reply's first chunk fades in over 30 ms on its own gain; the previous one's fade-out is untouched.
    if (!group.sources.length) {
      const gain = group.gain.gain;
      gain.cancelScheduledValues(now); gain.setValueAtTime(0, now); gain.linearRampToValueAtTime(1, now + 0.03);
    }
    const gap = endAt ? now - endAt : 0; // > 0: what was queued has already played out
    let cushion = LEAD;
    if (ADAPT && gap > 0 && gap < JITTER) { late = true; lead = Math.min(MAX_LEAD, lead * 2); cushion = lead; }
    const at = Math.max(endAt, now + cushion);
    s.start(at); endAt = at + b.duration; secs += b.duration; sched.push([at, b.duration]);
    s.group = group; group.sources.push(s); live.push(s);
    s.onended = () => {
      live = live.filter((x) => x !== s);
      const g = s.group;
      if (g) { g.sources = g.sources.filter((x) => x !== s); if (!g.sources.length && (g.retired || g !== group)) retire(g); }
    };
  };

  R.voiceOut = {
    handle(m) {
      if (m.stop) return stop(m.fadeMs);
      if ('feel' in m) {
        if (!feels.has(m.id)) { feels.set(m.id, []); if (feels.size > 8) feels.delete(feels.keys().next().value); }
        feels.get(m.id).push([m.at ?? 0, m.feel]);
        return;
      }
      if (m.end) { // the last chunk is already scheduled
        isOver(m.id);
        if (m.id === id && m.chars > 20 && secs > 1) rate = Math.min(30, Math.max(8, rate * 0.6 + (m.chars / secs) * 0.4));
        return;
      }
      if (m.pcm) play(m);
    },
    playing: () => !!ac && ac.state === 'running' && live.length > 0 && ac.currentTime < endAt + 0.05,
    cps: () => rate,
    // The feeling in what's being said right now (null: none, or nothing playing).
    feel() {
      const list = feels.get(id);
      if (!list || !this.playing()) return null;
      const t = ac.currentTime;
      let played = 0;
      for (const [s, d] of sched) { if (t <= s) break; played += Math.min(d, t - s); }
      const at = played * rate;
      let f = null;
      for (const [c, x] of list) { if (c > at) break; f = x; }
      return f;
    },
    lead: () => lead,
    // That reply has nothing left to play: its end arrived (or it was stopped), and nothing is still sounding.
    finished(rid) { return !this.playing() && (!rid || over.has(rid)); },
    // Smoothed RMS, roughly 0 (quiet) to 1 (loud speech).
    level() {
      if (!this.playing()) return (lv = 0);
      meter.getFloatTimeDomainData(buf);
      let sum = 0;
      for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
      const v = Math.min(1, Math.sqrt(sum / buf.length) * 4);
      return (lv += (v - lv) * (v > lv ? 0.5 : 0.15));
    },
    // The voice itself as it plays: the analyser's latest window of samples (-1..1), or null when silent. Shared
    // buffer, read it before the next call. For drawing a true waveform of what's being said (notch.js).
    samples() {
      if (!this.playing()) return null;
      meter.getFloatTimeDomainData(buf);
      return buf;
    },
    stop,
    // Make the audio context ahead of the first reply (host.js calls it when a request starts), so the first
    // chunk doesn't pay for creating it.
    warm() { try { ctx(); } catch { /* no audio */ } },
  };
})();
