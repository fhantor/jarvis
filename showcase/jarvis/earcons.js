// Lightweight zero-asset Web Audio API earcon synthesizer for tool progress feedback.
// Gain stays subtle (0.04–0.06) so playback never triggers microphone VAD during Live calls.
(() => {
  const R = window.Jarvis;
  if (!R) return;

  let ctx = null;
  let enabled = true;

  const ensureCtx = () => {
    if (ctx) {
      if (ctx.state === 'suspended') ctx.resume?.().catch(() => {});
      return ctx;
    }
    const AC = window.AudioContext || window.webkitAudioContext;
    if (typeof AC !== 'function') return null;
    try {
      ctx = new AC();
      return ctx;
    } catch {
      return null;
    }
  };

  const tone = (ac, startAt, { freq0, freq1, dur, gain = 0.05 }) => {
    const osc = ac.createOscillator();
    const g = ac.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(freq0, startAt);
    if (freq1 && freq1 !== freq0) {
      osc.frequency.exponentialRampToValueAtTime(freq1, startAt + dur);
    }
    g.gain.setValueAtTime(gain, startAt);
    g.gain.exponentialRampToValueAtTime(0.0001, startAt + dur);
    osc.connect(g);
    g.connect(ac.destination);
    osc.start(startAt);
    osc.stop(startAt + dur + 0.01);
  };

  function play(cue) {
    if (!enabled || R.sfx?.enabled === false) return false;
    const ac = ensureCtx();
    if (!ac) return false;
    const t = ac.currentTime;
    if (cue === 'tool_start') {
      tone(ac, t, { freq0: 520, freq1: 660, dur: 0.07, gain: 0.045 });
      return true;
    }
    if (cue === 'tool_done') {
      tone(ac, t, { freq0: 780, freq1: 780, dur: 0.06, gain: 0.045 });
      return true;
    }
    if (cue === 'tool_err') {
      tone(ac, t, { freq0: 260, freq1: 240, dur: 0.04, gain: 0.05 });
      tone(ac, t + 0.05, { freq0: 260, freq1: 220, dur: 0.04, gain: 0.05 });
      return true;
    }
    return false;
  }

  R.earcons = {
    play,
    get enabled() { return enabled; },
    set enabled(v) { enabled = v !== false; },
  };
})();
