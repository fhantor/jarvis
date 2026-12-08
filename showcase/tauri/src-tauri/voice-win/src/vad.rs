//! Local voice activity detection for the always-on agent.
//!
//! When `silero_vad.onnx` is in the voice model folder it is run in-process through the same ONNX Runtime the
//! transcriber uses (`parakeet_rs::ort`), with the model's recurrence state carried between 512-sample frames.
//! Without that file — or if the model can't be loaded — a deterministic speech-band energy / zero-crossing
//! detector with the same hysteresis takes over. Both paths emit only state transitions, so an idle, noisy room
//! doesn't flood the app with `vad` events.

use std::path::Path;

/// Silero VAD's window: 512 samples at 16 kHz (32 ms).
pub const FRAME: usize = 512;
const FRAME_SECS: f64 = FRAME as f64 / 16_000.0;

/// Speech onset needs two voiced frames (64 ms) to reject a click; release waits `hangover` seconds after the
/// last voiced frame so a pause between words doesn't end speech.
pub struct Hysteresis {
    speech: bool,
    voiced: u32,
    quiet: f64,
    hangover: f64,
}

impl Hysteresis {
    pub fn new(hangover: f64) -> Self {
        Self { speech: false, voiced: 0, quiet: 0.0, hangover }
    }

    /// Returns `Some((speech, probability))` only when the state flips.
    pub fn update(&mut self, prob: f64) -> Option<(bool, f64)> {
        if prob >= 0.5 {
            self.voiced += 1;
            self.quiet = 0.0;
        } else {
            self.voiced = 0;
            self.quiet += FRAME_SECS;
        }
        let before = self.speech;
        if !self.speech && self.voiced >= 2 {
            self.speech = true;
        } else if self.speech && self.quiet >= self.hangover {
            self.speech = false;
        }
        (before != self.speech).then_some((self.speech, prob))
    }

    pub fn speech(&self) -> bool {
        self.speech
    }
}

/// Pure-Rust fallback: band-limited RMS and zero-crossing rate over each 16 kHz frame, with a room-noise floor
/// and the shared hangover state machine. No model, no allocation in the hot path, fully deterministic.
pub struct DspVad {
    hp_a: f32,
    lp_a: f32,
    prev_x: f32,
    hp_y: f32,
    lp_y: f32,
    floor: f32,
    hyst: Hysteresis,
}

impl Default for DspVad {
    fn default() -> Self {
        let rc = 1.0 / (2.0 * std::f32::consts::PI * 100.0);
        let dt = 1.0 / 16_000.0;
        Self {
            hp_a: rc / (rc + dt),
            // ~4 kHz low-pass: removes hiss while keeping the speech bands.
            lp_a: 1.0 - (-2.0 * std::f32::consts::PI * 4_000.0 / 16_000.0).exp() as f32,
            prev_x: 0.0,
            hp_y: 0.0,
            lp_y: 0.0,
            floor: 1e-3,
            hyst: Hysteresis::new(0.35),
        }
    }
}

impl DspVad {
    fn sigmoid(x: f64) -> f64 {
        1.0 / (1.0 + (-x.clamp(-30.0, 30.0)).exp())
    }

    /// Probability that this frame contains speech (0..1).
    pub fn probability(&mut self, frame: &[f32]) -> f64 {
        if frame.is_empty() {
            return 0.0;
        }
        let mut energy = 0.0f32;
        let mut crossings = 0usize;
        let mut prev = self.lp_y >= 0.0;
        for &x in frame {
            let hp = self.hp_a * (self.hp_y + x - self.prev_x);
            self.prev_x = x;
            self.hp_y = hp;
            self.lp_y += self.lp_a * (hp - self.lp_y);
            let y = self.lp_y;
            energy += y * y;
            let sign = y >= 0.0;
            if sign != prev {
                crossings += 1;
            }
            prev = sign;
        }
        let rms = (energy / frame.len() as f32).sqrt();
        // The floor follows the quiet parts of the room: it falls fast and rises slowly so speech never lifts it.
        let rate = if rms < self.floor { 0.08 } else { 0.01 };
        self.floor += rate * (rms - self.floor);
        if rms < 0.006 {
            return 0.0; // below any plausible speech level
        }
        let ratio = (rms / self.floor.max(1e-4)) as f64;
        // Voiced speech has few zero crossings; broadband hiss has many and is not speech.
        let zcr = crossings as f64 / frame.len() as f64;
        if zcr > 0.65 {
            return 0.0;
        }
        Self::sigmoid(1.5 * (ratio - 1.6))
    }

    /// Feed one frame; `Some((speech, prob))` on a state transition only.
    pub fn detect(&mut self, frame: &[f32]) -> Option<(bool, f64)> {
        let prob = self.probability(frame);
        self.hyst.update(prob)
    }

    pub fn speech(&self) -> bool {
        self.hyst.speech()
    }

    pub fn reset(&mut self) {
        self.prev_x = 0.0;
        self.hp_y = 0.0;
        self.lp_y = 0.0;
        self.floor = 1e-3;
        self.hyst = Hysteresis::new(0.35);
    }
}

/// What this particular `silero_vad.onnx` expects. Silero v5/v6 uses a `[2,1,128]` state named `stateN` and may
/// want a 576-sample input (the extra 64 samples are context from before the frame); older v4 exports use
/// `[2,1,64]` and call the output `hn_state`. We read the graph instead of guessing a version.
#[derive(Clone, Debug, PartialEq, Eq)]
struct VadLayout {
    window: usize,
    context: usize,
    state_dims: Vec<usize>,
    state_output: String,
    prob_output: String,
}

fn outlet_shape(o: &parakeet_rs::ort::value::Outlet) -> Vec<usize> {
    match o.dtype() {
        parakeet_rs::ort::value::ValueType::Tensor { shape, .. } => shape.iter().map(|&d| d.max(0) as usize).collect(),
        _ => Vec::new(),
    }
}

fn detect_layout(inputs: &[parakeet_rs::ort::value::Outlet], outputs: &[parakeet_rs::ort::value::Outlet]) -> VadLayout {
    let window = inputs
        .iter()
        .find(|o| o.name() == "input")
        .and_then(|o| outlet_shape(o).last().copied())
        .filter(|&n| (FRAME..=FRAME * 2).contains(&n))
        .unwrap_or(FRAME);
    let context = window - FRAME;
    let mut state_dims = inputs.iter().find(|o| o.name() == "state").map(outlet_shape).unwrap_or_default();
    if state_dims.is_empty() || state_dims.iter().any(|&d| d == 0) {
        state_dims = vec![2, 1, 128]; // v5/v6 default when the graph leaves the state dynamic
    }
    let names: Vec<&str> = outputs.iter().map(|o| o.name()).collect();
    let state_output = ["stateN", "hn_state", "state"]
        .iter()
        .find(|n| names.contains(n))
        .map(|s| s.to_string())
        .or_else(|| outputs.iter().find(|o| o.name().to_ascii_lowercase().contains("state")).map(|o| o.name().to_owned()))
        .unwrap_or_else(|| "stateN".to_owned());
    let prob_output = outputs
        .iter()
        .find(|o| o.name() == "output")
        .or_else(|| outputs.iter().find(|o| o.name() != state_output))
        .map(|o| o.name().to_owned())
        .unwrap_or_else(|| "output".to_owned());
    VadLayout { window, context, state_dims, state_output, prob_output }
}

/// Build the model's input window: `context` samples immediately before the frame (zero-filled at stream start),
/// then the frame itself.
fn prepare_input(frame: &[f32], history: &[f32], context: usize) -> Vec<f32> {
    let mut x = Vec::with_capacity(FRAME + context);
    if context > 0 {
        let take = context.min(history.len());
        x.extend_from_slice(&history[history.len() - take..]);
        while x.len() < context {
            x.insert(0, 0.0);
        }
    }
    x.extend_from_slice(frame);
    x
}

/// Silero VAD in-process via the transcriber's ONNX Runtime. Kept private: loading failures simply leave
/// `VadDetector` on the DSP path, so a broken model never stops the agent.
struct OnnxVad {
    session: parakeet_rs::ort::session::Session,
    layout: VadLayout,
    /// Silero's LSTM state, with the dimensions the loaded graph declares.
    state: Vec<f32>,
    /// Tail of previous frames, for the 64-sample context of 576-sample models.
    history: Vec<f32>,
    prob: f64,
}

impl OnnxVad {
    fn load(path: &Path) -> Option<Self> {
        if !path.is_file() {
            return None;
        }
        let env = parakeet_rs::ort::init().with_name("jarvis-vad").build().ok()?;
        let mut builder = parakeet_rs::ort::session::Session::builder(&env).ok()?;
        let session = builder.commit_from_file(path).ok()?;
        let layout = detect_layout(session.inputs(), session.outputs());
        let state_len = layout.state_dims.iter().product();
        Some(Self { session, layout, state: vec![0.0; state_len], history: Vec::new(), prob: 0.0 })
    }

    fn infer(&mut self, frame: &[f32]) -> Option<f64> {
        use parakeet_rs::ort::{inputs, value::Tensor};

        let window = self.layout.window;
        let x = prepare_input(frame, &self.history, self.layout.context);
        if x.len() != window {
            return None;
        }
        let x = Tensor::from_array((vec![1i64, window as i64], x)).ok()?;
        let state_shape: Vec<i64> = self.layout.state_dims.iter().map(|&d| d as i64).collect();
        let state = Tensor::from_array((state_shape, self.state.clone())).ok()?;
        let sr = Tensor::from_array(((), vec![16_000i64])).ok()?;
        let outputs = self
            .session
            .run(inputs!["input" => x, "state" => state, "sr" => sr])
            .ok()?;
        let p = outputs.get(&self.layout.prob_output)?.try_extract_tensor::<f32>().ok()?.1.first().copied()? as f64;
        if let Some((_, next)) = outputs.get(&self.layout.state_output).and_then(|v| v.try_extract_tensor::<f32>().ok()) {
            if next.len() == self.state.len() {
                self.state.copy_from_slice(next);
            }
        }
        self.history.extend_from_slice(frame);
        let keep = self.layout.context.max(FRAME);
        if self.history.len() > keep {
            self.history.drain(..self.history.len() - keep);
        }
        self.prob = p.clamp(0.0, 1.0);
        Some(self.prob)
    }
}

/// The detector used by the audio pipeline.
pub struct VadDetector {
    onnx: Option<OnnxVad>,
    dsp: DspVad,
    onnx_hyst: Hysteresis,
    pending: Vec<f32>,
    prob: f64,
}

impl VadDetector {
    /// `voice_dir` is the Parakeet model folder; `silero_vad.onnx` is looked up there.
    pub fn new(voice_dir: Option<&Path>) -> Self {
        let onnx = voice_dir.and_then(|d| OnnxVad::load(&d.join("silero_vad.onnx")));
        Self { onnx, dsp: DspVad::default(), onnx_hyst: Hysteresis::new(0.35), pending: Vec::with_capacity(FRAME), prob: 0.0 }
    }

    pub fn has_onnx(&self) -> bool {
        self.onnx.is_some()
    }

    pub fn speech(&self) -> bool {
        if self.onnx.is_some() {
            self.onnx_hyst.speech()
        } else {
            self.dsp.speech()
        }
    }

    pub fn prob(&self) -> f64 {
        self.prob
    }

    /// Feed 16 kHz mono samples; complete frames are analysed and a transition is returned.
    pub fn process(&mut self, samples: &[f32]) -> Option<(bool, f64)> {
        self.pending.extend_from_slice(samples);
        let mut changed = None;
        while self.pending.len() >= FRAME {
            let frame: Vec<f32> = self.pending.drain(..FRAME).collect();
            let prob = match self.onnx.as_mut() {
                Some(vad) => match vad.infer(&frame) {
                    // A failed inference is not fatal: keep the state machine fed with the last probability.
                    Some(p) => p,
                    None => vad.prob,
                },
                None => self.dsp.probability(&frame),
            };
            self.prob = prob;
            let flip = if self.onnx.is_some() {
                self.onnx_hyst.update(prob)
            } else {
                self.dsp.hyst.update(prob)
            };
            if flip.is_some() {
                changed = flip;
            }
        }
        changed
    }

    pub fn reset(&mut self) {
        self.pending.clear();
        self.prob = 0.0;
        self.dsp.reset();
        self.onnx_hyst = Hysteresis::new(0.35);
        if let Some(v) = &mut self.onnx {
            v.state.fill(0.0);
            v.history.clear();
            v.prob = 0.0;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sine(frames: usize, amplitude: f32) -> Vec<f32> {
        (0..frames * FRAME)
            .map(|i| amplitude * (2.0 * std::f32::consts::PI * 200.0 * i as f32 / 16_000.0).sin())
            .collect()
    }

    #[test]
    fn dsp_vad_ignores_silence_and_steady_room_noise() {
        let mut vad = DspVad::default();
        for frame in vec![0.0; FRAME * 30].chunks(FRAME) {
            assert!(vad.detect(frame).is_none());
        }
        assert!(!vad.speech());
        assert!(vad.probability(&[0.0; FRAME]) < 0.2);
        let noise: Vec<f32> = (0..FRAME * 30).map(|i| 0.004 * (i as f32 * 0.7).sin()).collect();
        for frame in noise.chunks(FRAME) {
            vad.detect(frame);
        }
        assert!(!vad.speech(), "a quiet fan is not speech");
    }

    #[test]
    fn dsp_vad_detects_speech_and_holds_through_a_pause() {
        let mut vad = DspVad::default();
        let speech = sine(20, 0.3);
        let mut first_voice_frame = None;
        for (i, frame) in speech.chunks(FRAME).enumerate() {
            if vad.detect(frame).is_some() && first_voice_frame.is_none() {
                first_voice_frame = Some(i);
            }
        }
        assert!(vad.speech());
        assert!(first_voice_frame.is_some_and(|n| n < 5), "fast onset");
        // A few quiet frames are a pause between words, not the end of speech.
        for frame in vec![0.0; FRAME * 5].chunks(FRAME) {
            assert!(vad.detect(frame).is_none());
        }
        assert!(vad.speech(), "hangover keeps speech on through a pause");
        // Long enough silence finally releases.
        let mut released = false;
        for frame in vec![0.0; FRAME * 20].chunks(FRAME) {
            if vad.detect(frame).is_some_and(|(on, _)| !on) {
                released = true;
                break;
            }
        }
        assert!(released && !vad.speech(), "hangover releases after the pause");
        vad.reset();
        assert!(!vad.speech() && vad.probability(&[0.0; FRAME]) == 0.0, "reset returns to a clean idle state");
    }

    #[test]
    fn detector_falls_back_to_dsp_when_no_onnx_file_exists() {
        let mut v = VadDetector::new(None);
        assert!(!v.has_onnx());
        // A directory without silero_vad.onnx must not panic or load ONNX.
        let v2 = VadDetector::new(Some(Path::new("H:/definitely/not/a/voice/model")));
        assert!(!v2.has_onnx());
        let speech = sine(20, 0.3);
        let mut flipped = false;
        for chunk in speech.chunks(FRAME) {
            if v.process(chunk).is_some_and(|(on, _)| on) {
                flipped = true;
            }
        }
        assert!(flipped && v.speech());
        assert!(v.prob() > 0.5);
        v.reset();
        assert!(!v.speech() && v.prob() == 0.0, "reset drops buffered audio and state");
        // Unfinished frames stay buffered until a full one is available.
        let mut v3 = VadDetector::new(None);
        assert!(v3.process(&speech[..FRAME - 1]).is_none());
        assert!(v3.process(&[speech[FRAME - 1]]).is_none(), "one frame isn't speech yet");
        // The second voiced frame crosses the onset threshold.
        assert!(v3.process(&speech[FRAME..2 * FRAME - 1]).is_none());
        assert!(v3.process(&[speech[2 * FRAME - 1]]).is_some_and(|(on, _)| on));
    }

    #[test]
    fn detects_silero_v5_v6_and_older_v4_graph_shapes() {
        use parakeet_rs::ort::value::{Outlet, Shape, SymbolicDimensions, TensorElementType, ValueType};

        fn tensor(name: &str, shape: &[i64]) -> Outlet {
            Outlet::new(
                name,
                ValueType::Tensor {
                    ty: TensorElementType::Float32,
                    shape: shape.iter().copied().collect::<Shape>(),
                    dimension_symbols: SymbolicDimensions::empty(shape.len()),
                },
            )
        }

        // v5/v6: 512 window, [2,1,128] stateN.
        let inputs = [tensor("input", &[1, 512]), tensor("state", &[2, 1, 128]), tensor("sr", &[])];
        let outputs = [tensor("output", &[1]), tensor("stateN", &[2, 1, 128])];
        let layout = detect_layout(&inputs, &outputs);
        assert_eq!(layout.window, 512);
        assert_eq!(layout.context, 0);
        assert_eq!(layout.state_dims, vec![2, 1, 128]);
        assert_eq!(layout.state_output, "stateN");
        assert_eq!(layout.prob_output, "output");

        // 576-sample variant: the first 64 samples are context from before the frame.
        let inputs = [tensor("input", &[1, 576]), tensor("state", &[2, 1, 128])];
        let layout = detect_layout(&inputs, &outputs);
        assert_eq!(layout.window, 576);
        assert_eq!(layout.context, 64);
        assert_eq!(layout.state_dims, vec![2, 1, 128]);

        // v4 fallback: [2,1,64] state, hn_state output.
        let inputs = [tensor("input", &[1, 512]), tensor("state", &[2, 1, 64])];
        let outputs = [tensor("output", &[1]), tensor("hn_state", &[2, 1, 64])];
        let layout = detect_layout(&inputs, &outputs);
        assert_eq!(layout.state_dims, vec![2, 1, 64]);
        assert_eq!(layout.state_output, "hn_state");

        // Unknown/dynamic shapes still give a usable v5/v6 default.
        let layout = detect_layout(&[], &[]);
        assert_eq!(layout.window, FRAME);
        assert_eq!(layout.state_dims, vec![2, 1, 128]);
    }

    #[test]
    fn context_prep_prepends_the_previous_frames_tail() {
        let frame = vec![1.0; FRAME];
        let history = vec![9.0; 200];
        let x = prepare_input(&frame, &history, 64);
        assert_eq!(x.len(), FRAME + 64);
        assert!(x[..64].iter().all(|s| *s == 9.0), "the last 64 old samples become context");
        assert!(x[64..].iter().all(|s| *s == 1.0));
        // At stream start the context is zero-filled, never garbage.
        let x = prepare_input(&frame, &[], 64);
        assert!(x[..64].iter().all(|s| *s == 0.0));
    }

    #[test]
    fn hysteresis_needs_two_voiced_frames_and_a_hangover() {
        let mut h = Hysteresis::new(0.2);
        assert_eq!(h.update(0.9), None, "a single loud frame is a click");
        assert_eq!(h.update(0.9), Some((true, 0.9)));
        for _ in 0..6 {
            assert_eq!(h.update(0.1), None, "pause is inside the hangover");
        }
        // 7 frames × 32 ms > 200 ms hangover.
        assert_eq!(h.update(0.1), Some((false, 0.1)));
    }
}
