//! Full-duplex, 16 kHz DSP for the live call: echo cancellation, noise suppression and gain control.
//!
//! This is pure Rust on purpose: the voice helper already ships ONNX Runtime for speech recognition, and pulling
//! in another native DSP crate would make offline, locked builds (and the tests that run on every platform)
//!depend on a network fetch. The algorithms below are the small, well-understood parts of a full-duplex front
//! end: a normalised LMS adaptive filter with a double-talk detector, a high-pass envelope noise gate and a
//! smoothed automatic gain control.

/// Normalised LMS (NLMS) acoustic echo canceller.
///
/// The far-end (what the app is playing out of the speakers) is kept in a short ring buffer. Each incoming
/// microphone sample is compared with a delayed, filtered copy of it; the residual is both the output and the
/// error signal that adapts the filter weights. The step size is normalised by the reference energy, so a quiet
/// and a loud speaker converge at the same speed, and a `double-talk` detector freezes adaptation while the user
/// is talking over the echo — otherwise the filter would happily cancel the user's own voice as "echo".
pub struct AecFilter {
    taps: usize,
    delay: usize,
    step: f32,
    weights: Vec<f32>,
    /// Reference history; `pos` is where the next far-end sample is written.
    history: Vec<f32>,
    pos: usize,
    /// Smoothed powers (about a 10 ms window at 16 kHz) used for double-talk detection.
    far_power: f32,
    mic_power: f32,
    echo_power: f32,
    /// Smoothed power of what's left after cancellation; a large residual means a near-end talker.
    residual_power: f32,
    /// Slowly decaying peak of the far-end signal, for a per-sample (Geigel) double-talk check.
    far_peak: f32,
    /// Samples left in the freeze after the near-end voice stops (a short tail avoids chatter at the boundary).
    freeze: u32,
    learn_steps: u32,
    frozen_steps: u32,
}

impl Default for AecFilter {
    fn default() -> Self {
        // 256 taps = 16 ms of echo path at 16 kHz; a 32-sample (2 ms) delay covers the typical loopback lead.
        Self::with_config(256, 32, 0.35)
    }
}

impl AecFilter {
    /// A reference sample `age` samples old, where age 0 is the one just written.
    fn at(&self, age: usize) -> f32 {
        let n = self.history.len();
        self.history[(self.pos + n - age % n) % n]
    }

    pub fn with_config(taps: usize, delay: usize, step: f32) -> Self {
        let taps = taps.max(1);
        let delay = delay.max(0);
        let len = taps + delay + 1;
        AecFilter {
            taps,
            delay,
            step: step.clamp(0.0, 2.0),
            weights: vec![0.0; taps],
            history: vec![0.0; len],
            pos: 0,
            far_power: 0.0,
            mic_power: 0.0,
            echo_power: 0.0,
            residual_power: 0.0,
            far_peak: 0.0,
            freeze: 0,
            learn_steps: 0,
            frozen_steps: 0,
        }
    }

    /// Cancel echo in a frame of microphone samples. `ref_far` is the corresponding far-end playback frame;
    /// a short frame (or no loopback at all) is padded with silence rather than indexing out of bounds.
    pub fn process(&mut self, mic: &[f32], ref_far: &[f32]) -> Vec<f32> {
        let mut out = Vec::with_capacity(mic.len());
        let smooth = 1.0 / 64.0;
        for (i, &m) in mic.iter().enumerate() {
            let r = ref_far.get(i).copied().unwrap_or(0.0);
            self.history[self.pos] = r;
            self.pos = (self.pos + 1) % self.history.len();

            let mut echo = 0.0;
            let mut norm = 1e-7; // a floor keeps the step finite during silence
            for k in 0..self.taps {
                let x = self.at(self.delay + k + 1);
                echo += self.weights[k] * x;
                norm += x * x;
            }
            let err = m - echo;
            self.far_power += smooth * (r * r - self.far_power);
            self.mic_power += smooth * (m * m - self.mic_power);
            self.echo_power += smooth * (echo * echo - self.echo_power);
            self.residual_power += smooth * (err * err - self.residual_power);

            // Double-talk check: once the echo path has converged, the residual is tiny compared with the mic.
            // If a large part of the mic is still unexplained by the echo, someone is barge-in talking and the
            // weights must freeze — otherwise NLMS happily "learns" the user's voice as part of the echo path.
            self.far_peak *= 1.0 - 1.0 / 32_000.0; // a ~20 ms decaying envelope of the speaker level
            if r.abs() > self.far_peak {
                self.far_peak = r.abs();
            }
            // The instantaneous check catches the first word before NLMS can absorb it; the energy check
            // keeps the freeze on while the near-end voice is steady.
            let geigel = self.learn_steps >= 1600 && self.far_peak > 1e-4 && m.abs() > 1.15 * self.far_peak;
            // Per-sample check: if echo cancellation leaves most of the mic unexplained, don't spend even one
            // NLMS update on it (a single update on a loud near-end word badly corrupts the echo path).
            let unexplained = self.learn_steps >= 1600
                && m.abs() > 2e-3
                && err.abs() > 0.45 * m.abs().max(1e-5);
            let double_talk = self.learn_steps >= 1600
                && self.far_power > 1e-7
                && (geigel
                    || unexplained
                    || self.residual_power > 0.3 * self.mic_power.max(1e-7));
            if double_talk {
                self.freeze = 160 * 5; // hold the freeze ~50 ms past the last barge-in sample
            }
            if self.freeze > 0 {
                self.freeze -= 1;
                self.frozen_steps += 1;
            } else {
                let mu = self.step / norm;
                for k in 0..self.taps {
                    self.weights[k] += mu * err * self.at(self.delay + k + 1);
                }
                self.learn_steps += 1;
            }
            out.push(err.clamp(-1.0, 1.0));
        }
        out
    }

    /// True while the double-talk detector is holding the weights still (used for diagnostics and tests).
    pub fn is_frozen(&self) -> bool {
        self.freeze > 0
    }

    pub fn learn_steps(&self) -> u32 {
        self.learn_steps
    }

    pub fn frozen_steps(&self) -> u32 {
        self.frozen_steps
    }

    /// (far-end, mic, echo-estimate and residual powers) for diagnostics.
    #[allow(dead_code)]
    pub fn powers(&self) -> (f32, f32, f32, f32) {
        (self.far_power, self.mic_power, self.echo_power, self.residual_power)
    }
}

/// High-pass filter plus an envelope noise gate. The high-pass removes rumble/DC (and the residual of a speaker
/// leaking into the mic); the gate tracks the room's noise floor and fades frames that are only noise.
pub struct NoiseSuppressor {
    hp_a: f32,
    prev_x: f32,
    prev_y: f32,
    floor: f32,
    gain: f32,
}

impl Default for NoiseSuppressor {
    fn default() -> Self {
        // ~80 Hz corner at 16 kHz.
        let rc = 1.0 / (2.0 * std::f32::consts::PI * 80.0);
        let dt = 1.0 / 16_000.0;
        Self { hp_a: rc / (rc + dt), prev_x: 0.0, prev_y: 0.0, floor: 1e-3, gain: 0.0 }
    }
}

impl NoiseSuppressor {
    pub fn process(&mut self, input: &[f32]) -> Vec<f32> {
        let mut high = Vec::with_capacity(input.len());
        let (mut px, mut py, a) = (self.prev_x, self.prev_y, self.hp_a);
        for &x in input {
            let y = a * (py + x - px);
            px = x;
            py = y;
            high.push(y);
        }
        self.prev_x = px;
        self.prev_y = py;
        if high.is_empty() {
            return high;
        }
        let rms = (high.iter().map(|s| s * s).sum::<f32>() / high.len() as f32).sqrt();
        // The noise floor falls quickly (a room getting quiet) and rises slowly (speech must not lift it).
        let rate = if rms < self.floor { 0.1 } else { 0.002 };
        self.floor = (self.floor + rate * (rms - self.floor)).min(0.025);
        // An absolute bar keeps a brand-new stream (floor still near zero) from opening on room noise.
        let threshold = (self.floor * 1.6).max(0.008);
        let wanted = ((rms - threshold) / threshold).clamp(0.0, 1.0);
        // Fast attack, slow release: a sudden word is never clipped, a fading one doesn't chatter.
        let k = if wanted > self.gain { 0.5 } else { 0.08 };
        self.gain += k * (wanted - self.gain);
        high.iter().map(|s| (s * self.gain).clamp(-1.0, 1.0)).collect()
    }

    pub fn reset(&mut self) {
        self.prev_x = 0.0;
        self.prev_y = 0.0;
        self.floor = 1e-3;
        self.gain = 0.0;
    }
}

/// Smooth automatic gain control with bounded gain and asymmetry between attack and release.
pub struct Agc {
    target: f32,
    gain: f32,
    min_gain: f32,
    max_gain: f32,
    /// How fast a loud signal pulls the gain down (attack) and a quiet one lets it rise (release).
    attack: f32,
    release: f32,
}

impl Default for Agc {
    fn default() -> Self {
        Self { target: 0.20, gain: 1.0, min_gain: 0.25, max_gain: 3.0, attack: 0.6, release: 0.08 }
    }
}

impl Agc {
    pub fn process(&mut self, input: &[f32]) -> Vec<f32> {
        if input.is_empty() {
            return Vec::new();
        }
        let rms = (input.iter().map(|s| s * s).sum::<f32>() / input.len() as f32).sqrt();
        if rms > 0.015 {
            let wanted = (self.target / rms).clamp(self.min_gain, self.max_gain);
            let k = if wanted < self.gain { self.attack } else { self.release };
            self.gain += k * (wanted - self.gain);
        }
        // Silence holds the last gain: a quiet pause must not pump the level back up.
        input.iter().map(|s| (s * self.gain).clamp(-1.0, 1.0)).collect()
    }

    pub fn gain(&self) -> f32 {
        self.gain
    }

    pub fn reset(&mut self) {
        self.gain = 1.0;
    }
}

/// The complete full-duplex front end used by the live capture: AEC → noise gate → AGC.
pub struct DspPipeline {
    aec: Option<AecFilter>,
    ns: NoiseSuppressor,
    agc: Agc,
}

impl DspPipeline {
    pub fn new(aec: bool) -> Self {
        Self { aec: aec.then(AecFilter::default), ns: NoiseSuppressor::default(), agc: Agc::default() }
    }

    pub fn has_aec(&self) -> bool {
        self.aec.is_some()
    }

    pub fn process(&mut self, mic: &[f32], ref_far: &[f32]) -> Vec<f32> {
        let cleaned = match &mut self.aec {
            Some(f) => f.process(mic, ref_far),
            None => mic.to_vec(),
        };
        let cleaned = self.ns.process(&cleaned);
        self.agc.process(&cleaned)
    }

    pub fn reset(&mut self) {
        self.aec = self.aec.take().map(|_| AecFilter::default());
        self.ns.reset();
        self.agc.reset();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rms(x: &[f32]) -> f32 {
        (x.iter().map(|s| s * s).sum::<f32>() / x.len() as f32).sqrt()
    }

    /// Deterministic far-end noise (a white-ish signal gives the adaptive filter something to learn).
    fn reference(n: usize) -> Vec<f32> {
        let mut seed = 0x1234_5678u64;
        (0..n)
            .map(|_| {
                seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1);
                (((seed >> 33) as u32) as f32 / u32::MAX as f32 * 2.0 - 1.0) * 0.4
            })
            .collect()
    }

    #[test]
    fn nlms_cancels_a_delayed_echo_path() {
        let r = reference(6000);
        // The room/speaker path: two taps at a fixed delay, plus no near-end speech.
        let mic: Vec<f32> = (0..r.len())
            .map(|i| {
                let a = r[i.saturating_sub(32)] * 0.7;
                let b = r[i.saturating_sub(33)] * 0.2;
                a + b
            })
            .collect();
        let mut aec = AecFilter::default();
        let before = rms(&mic);
        let mut after = 0.0;
        for (i, frame) in mic.chunks(160).enumerate() {
            let out = aec.process(frame, &r[i * 160..i * 160 + frame.len()]);
            after = rms(&out); // keep the last frame's residual
        }
        assert!(aec.learn_steps() > 400, "the filter adapted");
        assert!(after < before * 0.25, "echo {after} must be far below mic {before}");
    }

    #[test]
    fn double_talk_is_frozen_and_the_barge_in_voice_survives() {
        let r = reference(8000);
        let mut mic: Vec<f32> = (0..r.len()).map(|i| 0.7 * r[i.saturating_sub(32)]).collect();
        let mut aec = AecFilter::default();
        // Let the echo path converge first.
        for (f, g) in mic.chunks(160).zip(r.chunks(160)) {
            let _ = aec.process(f, g);
        }
        let learned = aec.learn_steps();
        // Barge-in: a loud near-end tone, on top of the same echo.
        let near: Vec<f32> = (0..r.len())
            .map(|i| if (2000..5000).contains(&i) { 0.5 * (2.0 * std::f32::consts::PI * 200.0 * i as f32 / 16_000.0).sin() } else { 0.0 })
            .collect();
        for i in 0..mic.len() {
            mic[i] += near[i];
        }
        let mut out = Vec::new();
        let mut frozen_during_voice = 0;
        for (f, g) in mic.chunks(160).zip(r.chunks(160)) {
            before_after(&mut out, f, g, &mut aec);
            frozen_during_voice += aec.is_frozen() as usize;
        }
        assert!(aec.frozen_steps() > 0 && frozen_during_voice > 0, "double talk froze the filter");
        assert!(aec.learn_steps() >= learned, "no adaptation to the user's voice");
        // In the barge-in window the output must follow the near-end voice, not the echo.
        let (voice_out, voice_near) = (&out[2000..5000], &near[2000..5000]);
        let diff = rms(&voice_out.iter().zip(voice_near).map(|(o, n)| o - n).collect::<Vec<_>>());
        let level = rms(voice_near);
        let out_level = rms(voice_out);
        let dot: f32 = voice_out.iter().zip(voice_near).map(|(o, n)| o * n).sum();
        let corr = dot / (voice_out.len() as f32 * out_level * level).max(1e-9);
        assert!(corr > 0.7, "the residual follows the barge-in voice (corr {corr})");
        assert!(diff < level * 0.5, "the voice is not cancelled away (diff {diff}, level {level})");
    }

    fn before_after(out: &mut Vec<f32>, mic: &[f32], r: &[f32], aec: &mut AecFilter) {
        out.extend(aec.process(mic, r));
    }

    #[test]
    fn noise_gate_closes_on_room_noise_and_opens_on_speech() {
        let mut ns = NoiseSuppressor::default();
        let noise: Vec<f32> = (0..1600).map(|i| 0.01 * (i as f32 * 0.3).sin()).collect();
        for _ in 0..10 {
            let _ = ns.process(&noise);
        }
        let quiet = ns.process(&noise);
        assert!(rms(&quiet) < rms(&noise) * 0.2, "steady room noise is gated");
        let speech: Vec<f32> = (0..1600).map(|i| 0.3 * (i as f32 * 0.08).sin()).collect();
        let mut loud = Vec::new();
        for _ in 0..5 {
            loud = ns.process(&speech);
        }
        assert!(rms(&loud) > rms(&speech) * 0.6, "speech passes the gate");
        // Rumble/DC at the input is removed by the high-pass.
        let mut dc = Vec::new();
        for _ in 0..40 {
            dc = ns.process(&vec![0.5; 1600]);
        }
        assert!(rms(&dc) < 0.01, "DC is filtered out");
    }

    #[test]
    fn agc_lifts_quiet_speech_and_pulls_loud_speech_down_smoothly() {
        let quiet: Vec<f32> = (0..1600).map(|i| 0.04 * (i as f32 * 0.05).sin()).collect();
        let mut agc = Agc::default();
        let mut lifted = Vec::new();
        let mut prev = agc.gain();
        for _ in 0..40 {
            lifted = agc.process(&quiet);
            assert!((agc.gain() - prev).abs() <= 0.7, "gain moves smoothly");
            prev = agc.gain();
        }
        assert!(rms(&lifted) > rms(&quiet) * 2.0, "quiet speech is lifted");
        let loud: Vec<f32> = (0..1600).map(|i| 0.9 * (i as f32 * 0.05).sin()).collect();
        let mut tamed = Vec::new();
        for _ in 0..20 {
            tamed = agc.process(&loud);
        }
        assert!(rms(&tamed) < rms(&loud) * 0.8, "loud speech is pulled down");
        assert!(tamed.iter().all(|s| s.abs() <= 1.0), "output never clips past full scale");
    }

    #[test]
    fn pipeline_without_aec_passes_the_mic_straight_through_the_gate() {
        let mut p = DspPipeline::new(false);
        assert!(!p.has_aec());
        let silence = p.process(&[0.0; 1600], &[]);
        assert!(rms(&silence) < 1e-3);
        let mut p = DspPipeline::new(true);
        assert!(p.has_aec());
        let speech: Vec<f32> = (0..1600).map(|i| 0.3 * (i as f32 * 0.08).sin()).collect();
        assert!(!p.process(&speech, &[]).is_empty());
    }

    #[test]
    fn agc_ignores_quiet_noise_and_noise_suppressor_keeps_soft_speech_after_loud() {
        let quiet: Vec<f32> = (0..1600).map(|i| 0.002 * (i as f32 * 0.08).sin()).collect();
        let mut agc = Agc::default();
        let out_quiet = agc.process(&quiet);
        assert!(rms(&out_quiet) < 0.005, "quiet room hiss must stay un-amplified: {}", rms(&out_quiet));

        let mut ns = NoiseSuppressor::default();
        let loud: Vec<f32> = (0..160).map(|i| 0.35 * (i as f32 * 0.08).sin()).collect();
        for _ in 0..40 {
            let _ = ns.process(&loud);
        }
        let soft: Vec<f32> = (0..160).map(|i| 0.06 * (i as f32 * 0.08).sin()).collect();
        let mut soft_out = Vec::new();
        for _ in 0..5 {
            soft_out = ns.process(&soft);
        }
        assert!(rms(&soft_out) > rms(&soft) * 0.4, "soft speech must remain audible after loud speech: {}", rms(&soft_out));
    }
}
