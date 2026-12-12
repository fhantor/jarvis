// Audio in: the default microphone (cpal: WASAPI on Windows, ALSA on Linux, which PipeWire and PulseAudio
// both answer) or a WAV file played in real time (dev tests), both mixed down to mono 16 kHz for Parakeet and
// metered for the listening animation.

use crate::aec::DspPipeline;
use crate::vad::VadDetector;
use crate::{Ev, RATE};
#[cfg(any(windows, target_os = "linux"))]
use crate::log;
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::Sender;
use std::sync::{Arc, Mutex, OnceLock};

/// Mono, any rate in, 16 kHz out. Each output sample averages the input it covers (a box filter),
/// which is enough anti-aliasing for speech.
pub struct Resampler {
    step: f64,
    next: f64,
    base: usize,
    hist: Vec<f32>,
}

impl Resampler {
    pub fn new(rate: u32) -> Self {
        Resampler { step: rate as f64 / RATE as f64, next: 0.0, base: 0, hist: Vec::new() }
    }

    pub fn push(&mut self, input: &[f32], out: &mut Vec<f32>) {
        if self.step == 1.0 {
            return out.extend_from_slice(input);
        }
        self.hist.extend_from_slice(input);
        let half = (self.step / 2.0).max(0.5);
        loop {
            let lo = (self.next - half).floor().max(0.0) as usize;
            let hi = (self.next + half).ceil() as usize;
            if hi > self.base + self.hist.len() {
                break;
            }
            let s = &self.hist[lo - self.base..hi - self.base];
            out.push(s.iter().sum::<f32>() / s.len() as f32);
            self.next += self.step;
        }
        let keep = ((self.next - half).floor().max(0.0) as usize).max(self.base);
        self.hist.drain(..keep - self.base);
        self.base = keep;
    }
}

/// Friendly name of the current default output (render) device, when the platform can name it. Used by the portable
/// headphone heuristic: with headphones there is no acoustic echo path, so AEC can idle and the loopback can stop.
#[cfg(any(windows, target_os = "linux"))]
pub fn default_output_name() -> Option<String> {
    use cpal::traits::{DeviceTrait, HostTrait};
    let device = cpal::default_host().default_output_device()?;
    device.description().ok().map(|description| description.name().to_owned())
}

#[cfg(not(any(windows, target_os = "linux")))]
pub fn default_output_name() -> Option<String> {
    None
}

/// The far-end (speaker) reference for echo cancellation: 16 kHz mono samples written by WASAPI loopback, or by
/// the app's own playback ring through `feed_far`. Capped at a second so a stalled reader can't grow it forever.
#[derive(Default)]
pub struct FarEnd {
    samples: Mutex<VecDeque<f32>>,
    /// Whether any reference is available (system loopback or the app's own playback).
    has_reference: AtomicBool,
    /// True only while the genuine WASAPI loopback thread is running.
    running: AtomicBool,
}

impl FarEnd {
    const CAP: usize = RATE as usize;
    pub const MAX_LAG: usize = 288; // AecFilter::default(): 32 delay + 256 taps (18 ms @ 16 kHz)

    pub fn push(&self, data: &[f32]) {
        if data.is_empty() {
            return;
        }
        let mut q = self.samples.lock().unwrap();
        q.extend(data.iter().copied());
        while q.len() > Self::CAP {
            q.pop_front();
        }
        drop(q);
        self.has_reference.store(true, Ordering::Relaxed);
    }

    /// Up to `n` reference samples, zero-padded when no loopback is feeding the ring.
    pub fn take(&self, n: usize) -> Vec<f32> {
        let mut q = self.samples.lock().unwrap();
        (0..n).map(|_| q.pop_front().unwrap_or(0.0)).collect()
    }

    /// As `take`, but keeps at most `max_lag` older samples buffered so the far-end frames stay aligned with the
    /// mic frames the AEC filter is actually cancelling (and a stalled reader can't desync it by seconds).
    pub fn take_aligned(&self, n: usize, max_lag: usize) -> Vec<f32> {
        let mut q = self.samples.lock().unwrap();
        let limit = n.saturating_add(max_lag);
        if q.len() > limit {
            let drop_n = q.len() - n;
            q.drain(..drop_n);
        }
        (0..n).map(|_| q.pop_front().unwrap_or(0.0)).collect()
    }

    /// Drops buffered samples without clearing `running` (used on mic start while loopback is active).
    pub fn flush_samples(&self) {
        self.samples.lock().unwrap().clear();
    }

    pub fn reference_available(&self) -> bool {
        self.has_reference.load(Ordering::Relaxed)
    }

    /// Set by the WASAPI loopback thread once the capture client is started, and cleared when it stops.
    pub fn set_running(&self, on: bool) {
        self.running.store(on, Ordering::Relaxed);
    }

    pub fn clear(&self) {
        self.samples.lock().unwrap().clear();
        self.has_reference.store(false, Ordering::Relaxed);
        self.running.store(false, Ordering::Relaxed);
    }
}

static FAR_END: OnceLock<FarEnd> = OnceLock::new();
pub fn far_end() -> &'static FarEnd {
    FAR_END.get_or_init(FarEnd::default)
}

/// Feed internal playback into the reference ring when system loopback isn't available.
pub fn feed_far(data: &[f32]) {
    far_end().push(data);
}

/// Honest status: true only if a real WASAPI render loopback capture is running.
pub fn loopback_active() -> bool {
    far_end().running.load(Ordering::Relaxed)
}

// --------------------------------------------------------------------------------------------------------------
// Phase 1B full-duplex chain (feature-gated). The legacy pure-Rust DSP above stays the always-on fallback: the real
// chain only exists (and is only reported as active) when its feature is compiled in and its engine built.
// --------------------------------------------------------------------------------------------------------------

static AEC3_ACTIVE: AtomicBool = AtomicBool::new(false);
static DFN3_ACTIVE: AtomicBool = AtomicBool::new(false);
/// Headphones on the render endpoint: there is no acoustic echo path, so AEC is bypassed and the loopback can idle.
static HEADPHONE_ACTIVE: AtomicBool = AtomicBool::new(false);
/// Soft Sleep (sidecar `{"cmd":"sleep_mode","on":true}`): bypass the AEC3/DFN3 chain and live PCM IPC, keeping only the
/// lightweight VAD plus a short pre-roll, so a sleeping call costs almost no CPU and no extra RAM.
pub static SLEEP_MODE: AtomicBool = AtomicBool::new(false);
/// The pre-roll kept while sleeping: 400 ms of 16 kHz mono audio, flushed right after wake.
const SLEEP_PREROLL_SAMPLES: usize = 6400;
/// One-time notice when the `dfn3` feature is compiled in but the embedded model cannot be built.
#[cfg(feature = "dfn3")]
static DFN3_NOTICE: AtomicBool = AtomicBool::new(false);

/// What the running full-duplex chain can truthfully do: (aec3, dfn3, smart_turn). Smart Turn is advertised only after
/// its background load installed a working engine (see smart_turn::shared_available); AEC3 counts only when it is
/// actually processing (headphone output bypasses it).
pub fn full_duplex_caps() -> (bool, bool, bool) {
    let aec3 = AEC3_ACTIVE.load(Ordering::Relaxed) && !HEADPHONE_ACTIVE.load(Ordering::Relaxed);
    (aec3, DFN3_ACTIVE.load(Ordering::Relaxed), crate::smart_turn::shared_available())
}

/// AEC3 (16 kHz) followed by DeepFilterNet3, fed 10 ms frames and returning cleaned 16 kHz audio. Only built when at
/// least one of the two features is on and at least one engine is actually active; otherwise the legacy pipeline runs.
#[cfg(any(feature = "aec3", feature = "dfn3"))]
struct FdChain {
    aec: crate::aec::AecProcessor,
    denoise: crate::denoise::Denoiser,
    /// Input samples not yet a full 10 ms frame (VecDeque: no per-frame `drain(..).collect()` allocation).
    in_buf: VecDeque<f32>,
    out_q: VecDeque<f32>,
    /// Fixed scratch frames reused for every 10 ms frame (no per-frame `vec![0.0; 160]`).
    frame: [f32; crate::aec::FRAME_SAMPLES_16K],
    cleaned: [f32; crate::aec::FRAME_SAMPLES_16K],
}

#[cfg(any(feature = "aec3", feature = "dfn3"))]
impl FdChain {
    fn new(aec_on: bool, model_dir: Option<&Path>, tx: &Sender<Ev>) -> Option<Self> {
        let aec = crate::aec::AecProcessor::new(aec_on);
        let denoise = crate::denoise::Denoiser::load(model_dir.unwrap_or_else(|| Path::new("")));
        let aec3 = cfg!(feature = "aec3") && aec.mode() == crate::aec::AecMode::Aec3;
        let dfn3 = cfg!(feature = "dfn3") && denoise.is_available();
        if !aec3 && !dfn3 {
            return None;
        }
        AEC3_ACTIVE.store(aec3, Ordering::Relaxed);
        DFN3_ACTIVE.store(dfn3, Ordering::Relaxed);
        #[cfg(feature = "dfn3")]
        if !dfn3 && !DFN3_NOTICE.swap(true, Ordering::Relaxed) {
            // The feature is compiled in but its embedded model did not build: say it once (main turns this into the
            // documented {"type":"info","msg":...} line), then fall back to passthrough.
            let _ = tx.send(Ev::Info(crate::denoise::DFN3_UNAVAILABLE_MSG.to_string()));
        }
        #[cfg(not(feature = "dfn3"))]
        let _ = tx;
        // Direct evidence for live checks in sidekick-voice.log: the real engines now exist for this stream.
        crate::log(&format!(
            "full-duplex: aec3 {}, dfn3 {}",
            if aec3 { "on" } else { "off" },
            if dfn3 { "on" } else { "off" }
        ));
        Some(Self {
            aec,
            denoise,
            in_buf: VecDeque::new(),
            out_q: VecDeque::new(),
            frame: [0.0; crate::aec::FRAME_SAMPLES_16K],
            cleaned: [0.0; crate::aec::FRAME_SAMPLES_16K],
        })
    }

    fn has_aec(&self) -> bool {
        self.aec.mode() == crate::aec::AecMode::Aec3
    }

    /// True when the DeepFilterNet3 stage is really running (used for truthful caps on a reused chain).
    fn has_denoise(&self) -> bool {
        cfg!(feature = "dfn3") && self.denoise.is_available()
    }

    /// Headphone render endpoint: AEC3 has no echo path to cancel, so its frames are bypassed.
    fn set_headphone_active(&mut self, active: bool) {
        self.aec.set_headphone_active(active);
    }

    /// 10 ms frames in order: AEC3 (render = the aligned loopback reference) then DFN3. Output is queued so every call
    /// returns cleaned samples for the input it consumed once the models have warmed up.
    fn process(&mut self, input: &[f32]) -> Vec<f32> {
        self.in_buf.extend(input.iter().copied());
        let frame_len = crate::aec::FRAME_SAMPLES_16K;
        while self.in_buf.len() >= frame_len {
            // Fill the pre-allocated scratch frame, then drop those samples from the queue.
            for (slot, sample) in self.frame.iter_mut().zip(self.in_buf.iter()) {
                *slot = *sample;
            }
            self.in_buf.drain(..frame_len);
            let render = if self.has_aec() && !self.aec.headphone_active() {
                far_end().take_aligned(frame_len, FarEnd::MAX_LAG)
            } else {
                Vec::new()
            };
            self.aec.process_frame(&render, &self.frame, &mut self.cleaned);
            for sample in self.denoise.process(&self.cleaned) {
                self.out_q.push_back(sample);
            }
        }
        // Drain everything the chain has produced so far: capping at input.len() left a one-callback tail that caused
        // jitter on small USB-mic chunks.
        self.out_q.drain(..).collect()
    }

    fn reset(&mut self) {
        self.in_buf.clear();
        self.out_q.clear();
        self.aec.reset();
        self.denoise.reset();
    }
}

/// Engines reused across calls: rebuilding AEC3 + DeepFilterNet3 and reloading `silero_vad.onnx` on every Live capture is
/// expensive. A Sink takes a config-matching set in `set_duplex` and gives it back on Drop; a mismatch drops the old set.
struct CachedEngines {
    aec: bool,
    vad: bool,
    voice_dir: Option<PathBuf>,
    #[cfg(any(feature = "aec3", feature = "dfn3"))]
    fd: Option<FdChain>,
    vad_detector: Option<VadDetector>,
}

static ENGINE_CACHE: OnceLock<Mutex<Option<CachedEngines>>> = OnceLock::new();

fn engine_cache() -> &'static Mutex<Option<CachedEngines>> {
    ENGINE_CACHE.get_or_init(|| Mutex::new(None))
}

/// Report that no capture stream owns the real chain any more (call/capture end), so caps stop claiming AEC3/DFN3.
pub fn reset_full_duplex_caps() {
    AEC3_ACTIVE.store(false, Ordering::Relaxed);
    DFN3_ACTIVE.store(false, Ordering::Relaxed);
}

/// Where captured audio goes: the take buffer (16 kHz mono), level events, and the full-duplex DSP chain.
pub struct Sink {
    buf: Arc<Mutex<Vec<f32>>>,
    tx: Sender<Ev>,
    resampler: Option<Resampler>,
    channels: usize,
    mono: Vec<f32>,
    out: Vec<f32>,
    dsp: Option<DspPipeline>,
    #[cfg(any(feature = "aec3", feature = "dfn3"))]
    fd: Option<FdChain>,
    vad: Option<VadDetector>,
    live_passthrough: bool,
    /// Whether the sidecar asked for AEC on this stream (the real chain or the legacy filter).
    aec_requested: bool,
    /// Whether the sidecar asked for VAD on this stream (kept for the engine-cache key).
    vad_requested: bool,
    /// The voice-model folder the engines were built for (cache key).
    voice_dir: Option<PathBuf>,
    hp_prev_x: f32,
    hp_prev_y: f32,
    #[cfg(feature = "smart-turn")]
    turn: crate::smart_turn::TurnTracker,
    #[cfg(feature = "smart-turn")]
    turn_speech: bool,
    /// The last VAD verdict, so each feed knows the current speech state (the detector itself only reports transitions).
    #[cfg(feature = "smart-turn")]
    vad_speech: bool,
    /// Soft Sleep state observed on the previous feed: the transition back to false flushes the pre-roll.
    sleeping: bool,
    /// 400 ms of 16 kHz mic audio kept while sleeping, played out first after wake.
    pre_roll: VecDeque<f32>,
}

impl Sink {
    pub fn new(buf: Arc<Mutex<Vec<f32>>>, tx: Sender<Ev>) -> Self {
        Sink {
            buf,
            tx,
            resampler: None,
            channels: 1,
            mono: Vec::new(),
            out: Vec::new(),
            dsp: None,
            #[cfg(any(feature = "aec3", feature = "dfn3"))]
            fd: None,
            vad: None,
            live_passthrough: false,
            aec_requested: false,
            vad_requested: false,
            voice_dir: None,
            hp_prev_x: 0.0,
            hp_prev_y: 0.0,
            #[cfg(feature = "smart-turn")]
            turn: crate::smart_turn::TurnTracker::default(),
            #[cfg(feature = "smart-turn")]
            turn_speech: false,
            #[cfg(feature = "smart-turn")]
            vad_speech: false,
            sleeping: false,
            pre_roll: VecDeque::new(),
        }
    }

    /// Stream clean high-passed 16 kHz mic PCM directly to Gemini Live without destructive noise gating,
    /// 8x AGC noise-pumping, or short-window NLMS artifacts (Gemini Live handles neural denoising/VAD server-side).
    pub fn set_live_passthrough(&mut self, on: bool) {
        self.live_passthrough = on;
        self.hp_prev_x = 0.0;
        self.hp_prev_y = 0.0;
    }

    /// Tell the chain whether the render endpoint is a headphone/headset (detected by the helper from the device name):
    /// there is no acoustic echo path then, so AEC3 bypasses the frame and the loopback can idle. Sends a caps refresh
    /// when that changes what is actually processing.
    pub fn set_headphone_active(&mut self, active: bool) {
        let before = full_duplex_caps();
        HEADPHONE_ACTIVE.store(active, Ordering::Relaxed);
        #[cfg(any(feature = "aec3", feature = "dfn3"))]
        if let Some(fd) = self.fd.as_mut() {
            fd.set_headphone_active(active);
        }
        if active {
            far_end().clear();
        }
        self.refresh_caps_if_changed(before);
    }

    /// Enable/disable AEC + VAD for this stream. The voice model folder is where `silero_vad.onnx` is looked up. With a
    /// full-duplex feature compiled in, the real AEC3/DFN3 chain replaces the legacy pipeline when it builds; otherwise
    /// (default build, or a build failure) the pure-Rust pipeline stays in charge and the caps stay honest.
    pub fn set_duplex(&mut self, aec: bool, vad: bool, voice_dir: Option<&Path>) {
        // The engines (and so the truthful caps) only exist once this Sink builds the chain: report a change here, on
        // whatever thread opens the sink, so the sidecar never keeps the stale pre-engine caps.
        let caps_before = full_duplex_caps();
        AEC3_ACTIVE.store(false, Ordering::Relaxed);
        DFN3_ACTIVE.store(false, Ordering::Relaxed);
        self.aec_requested = aec;
        self.vad_requested = vad;
        self.voice_dir = voice_dir.map(Path::to_path_buf);
        #[cfg(feature = "smart-turn")]
        {
            // A duplex (re)configuration starts a new capture session: only here, on a completed turn, or on the hard cap
            // is the 8 s Smart Turn ring reset (never on a brief mid-sentence pause).
            self.turn = crate::smart_turn::TurnTracker::new();
            self.turn_speech = false;
            crate::smart_turn::set_generation(self.turn.generation());
            crate::smart_turn::shared_reset_turn();
        }
        if !aec && !vad {
            self.release_engines();
            self.dsp = None;
            self.vad = None;
            self.refresh_caps_if_changed(caps_before);
            return;
        }
        self.dsp = Some(DspPipeline::new(aec));
        // Reuse a matching cached engine set (the expensive AEC3/DFN3/VAD builds), or build a fresh one.
        let cache_key = (aec, vad, voice_dir.map(Path::to_path_buf));
        let cached = engine_cache().lock().ok().and_then(|mut slot| slot.take());
        let reuse = matches!(
            cached.as_ref(),
            Some(engines) if engines.aec == cache_key.0 && engines.vad == cache_key.1 && engines.voice_dir == cache_key.2
        );
        if let (true, Some(mut engines)) = (reuse, cached) {
            #[cfg(any(feature = "aec3", feature = "dfn3"))]
            {
                self.fd = engines.fd.take();
            }
            self.vad = engines.vad_detector.take();
        } else {
            #[cfg(any(feature = "aec3", feature = "dfn3"))]
            {
                self.fd = FdChain::new(aec, voice_dir, &self.tx);
            }
            self.vad = vad.then(|| VadDetector::new(voice_dir));
        }
        #[cfg(any(feature = "aec3", feature = "dfn3"))]
        {
            if self.fd.is_some() {
                self.dsp = None; // the full-duplex chain replaces the legacy AEC/NS/AGC pipeline
            }
            // Truthful caps for a reused chain too: what is actually running now.
            AEC3_ACTIVE.store(self.fd.as_ref().is_some_and(FdChain::has_aec), Ordering::Relaxed);
            DFN3_ACTIVE.store(self.fd.as_ref().is_some_and(FdChain::has_denoise), Ordering::Relaxed);
        }
        if let Some(dsp) = self.dsp.as_mut() {
            dsp.reset();
        }
        #[cfg(any(feature = "aec3", feature = "dfn3"))]
        if let Some(fd) = self.fd.as_mut() {
            fd.reset();
        }
        self.refresh_caps_if_changed(caps_before);
    }

    /// Hand the built engines back to the one-slot cache (reset) instead of dropping them; the next capture of the same
    /// shape reuses them. Queue/scratch state is fully cleared by `reset()`.
    fn release_engines(&mut self) {
        #[cfg(any(feature = "aec3", feature = "dfn3"))]
        if self.fd.is_none() && self.vad.is_none() {
            return;
        }
        #[cfg(not(any(feature = "aec3", feature = "dfn3")))]
        if self.vad.is_none() {
            return;
        }
        #[cfg(any(feature = "aec3", feature = "dfn3"))]
        let mut fd = self.fd.take();
        #[cfg(any(feature = "aec3", feature = "dfn3"))]
        if let Some(chain) = fd.as_mut() {
            chain.reset();
        }
        let mut vad_detector = self.vad.take();
        if let Some(vad) = vad_detector.as_mut() {
            vad.reset();
        }
        let engines = CachedEngines {
            aec: self.aec_requested,
            vad: self.vad_requested,
            voice_dir: self.voice_dir.clone(),
            #[cfg(any(feature = "aec3", feature = "dfn3"))]
            fd,
            vad_detector,
        };
        if let Ok(mut slot) = engine_cache().lock() {
            *slot = Some(engines);
        }
    }

    /// Send one caps-refresh event when the real full-duplex capabilities changed (engines built or torn down). Only a
    /// real change is reported, so a refresh can never start a caps↔duplex loop.
    fn refresh_caps_if_changed(&self, before: (bool, bool, bool)) {
        if full_duplex_caps() != before {
            let _ = self.tx.send(Ev::CapsRefresh);
        }
    }

    pub fn has_dsp(&self) -> bool {
        self.dsp.is_some()
    }

    pub fn has_onnx_vad(&self) -> bool {
        self.vad.as_ref().is_some_and(VadDetector::has_onnx)
    }

    fn start(&mut self, rate: u32, channels: usize) {
        self.resampler = Some(Resampler::new(rate));
        self.channels = channels.max(1);
        let legacy_aec = self.dsp.as_ref().is_some_and(DspPipeline::has_aec);
        #[cfg(any(feature = "aec3", feature = "dfn3"))]
        let real_aec = self.fd.as_ref().is_some_and(FdChain::has_aec);
        #[cfg(not(any(feature = "aec3", feature = "dfn3")))]
        let real_aec = false;
        if self.aec_requested || legacy_aec || real_aec {
            far_end().flush_samples();
        }
    }

    /// Interleaved samples at the rate and channel count given to start().
    pub fn feed(&mut self, data: &[f32]) {
        let ch = self.channels;
        self.mono.clear();
        self.mono.extend(data.chunks(ch).map(|f| f.iter().sum::<f32>() / f.len() as f32));
        if self.mono.is_empty() {
            return;
        }
        let raw_rms = (self.mono.iter().map(|s| s * s).sum::<f32>() / self.mono.len() as f32).sqrt();
        self.out.clear();
        if let Some(r) = self.resampler.as_mut() {
            r.push(&self.mono, &mut self.out);
        }
        // Which path produced the cleaned frame decides the level source (the raw input only when nothing ran).
        #[cfg(any(feature = "aec3", feature = "dfn3"))]
        let full_duplex = self.fd.is_some();
        #[cfg(not(any(feature = "aec3", feature = "dfn3")))]
        let full_duplex = false;
        let legacy = !full_duplex && !self.live_passthrough && self.dsp.is_some();
        // Soft Sleep only makes sense while a VAD exists (the VAD is the wake trigger): without one, never sleep.
        let sleep_now = SLEEP_MODE.load(Ordering::Acquire) && self.vad.is_some();
        if self.sleeping && !sleep_now {
            // Wake: play the pre-roll out first, then let the AEC3/DFN3 chain and Smart Turn start from a clean state
            // BEFORE this same frame is processed below.
            self.sleeping = false;
            let pre_roll: Vec<f32> = self.pre_roll.drain(..).collect();
            if !pre_roll.is_empty() {
                self.buf.lock().unwrap().extend_from_slice(&pre_roll);
            }
            #[cfg(any(feature = "aec3", feature = "dfn3"))]
            if let Some(fd) = self.fd.as_mut() {
                fd.reset();
            }
            #[cfg(feature = "smart-turn")]
            {
                self.turn = crate::smart_turn::TurnTracker::new();
                crate::smart_turn::set_generation(self.turn.generation());
                crate::smart_turn::shared_reset_turn();
            }
        }
        let cleaned: Vec<f32> = if sleep_now {
            // Soft Sleep: no AEC3/DFN3, just the plain 16 kHz mic stream for the VAD and the pre-roll.
            std::mem::take(&mut self.out)
        } else if full_duplex {
            #[cfg(any(feature = "aec3", feature = "dfn3"))]
            {
                self.fd.as_mut().map(|fd| fd.process(&self.out)).unwrap_or_default()
            }
            #[cfg(not(any(feature = "aec3", feature = "dfn3")))]
            {
                Vec::new()
            }
        } else if self.live_passthrough {
            let rc = 1.0 / (2.0 * std::f32::consts::PI * 80.0);
            let dt = 1.0 / RATE as f32;
            let a = rc / (rc + dt);
            let mut cleaned = Vec::with_capacity(self.out.len());
            let (mut px, mut py) = (self.hp_prev_x, self.hp_prev_y);
            for &x in &self.out {
                let y = a * (py + x - px);
                px = x;
                py = y;
                cleaned.push(y.clamp(-1.0, 1.0));
            }
            self.hp_prev_x = px;
            self.hp_prev_y = py;
            cleaned
        } else if let Some(dsp) = self.dsp.as_mut() {
            let far = if dsp.has_aec() {
                far_end().take_aligned(self.out.len(), FarEnd::MAX_LAG)
            } else {
                Vec::new()
            };
            dsp.process(&self.out, &far)
        } else {
            std::mem::take(&mut self.out)
        };
        if cleaned.is_empty() {
            return;
        }
        let rms = if legacy || full_duplex || self.live_passthrough {
            (cleaned.iter().map(|s| s * s).sum::<f32>() / cleaned.len().max(1) as f32).sqrt()
        } else {
            raw_rms
        };

        // VAD runs on the audio that actually goes out (amplitude changes the detector's estimates). It reports
        // transitions only, so the last verdict is remembered for the Smart Turn wiring below.
        #[cfg(feature = "smart-turn")]
        let speech_now = {
            let mut speech = self.vad_speech;
            if let Some(vad) = self.vad.as_mut() {
                if let Some((now, prob)) = vad.process(&cleaned) {
                    let _ = self.tx.send(Ev::Vad { speech: now, prob });
                    speech = now;
                }
            }
            speech
        };
        #[cfg(not(feature = "smart-turn"))]
        if let Some(vad) = self.vad.as_mut() {
            if let Some((speech, prob)) = vad.process(&cleaned) {
                let _ = self.tx.send(Ev::Vad { speech, prob });
            }
        }
        // Soft Sleep: the chain and the live PCM IPC sit out; only the VAD and a 400 ms pre-roll run, so wake is instant
        // and a sleeping call costs almost no CPU. Main's flush_live_pcm also refuses to emit while SLEEP_MODE is on.
        if sleep_now {
            if !self.sleeping {
                self.sleeping = true;
                self.pre_roll.clear();
            }
            self.pre_roll.extend(cleaned.iter().copied());
            while self.pre_roll.len() > SLEEP_PREROLL_SAMPLES {
                self.pre_roll.pop_front();
            }
            return;
        }
        // Smart Turn: keep the 8 s window of cleaned mic audio and evaluate asynchronously at the checkpoints. The audio
        // thread never runs inference: it only snapshots the ring and `try_send`s a bounded job to the worker.
        #[cfg(feature = "smart-turn")]
        {
            self.vad_speech = speech_now;
            crate::smart_turn::shared_push_16k(&cleaned);
            if speech_now && !self.turn_speech {
                // A new speech segment restarts the checkpoint ladder and invalidates in-flight inference, but the 8 s
                // ring deliberately survives: a short Bengali/Banglish pause must not wipe the sentence.
                self.turn.on_speech();
                crate::smart_turn::set_generation(self.turn.generation());
                self.turn_speech = true;
            } else if !speech_now {
                self.turn_speech = false;
            }
            // The worker (or the forced cap below) already ended this turn: adopt its generation so the audio side never
            // emits a duplicate turn_end for the same turn. Never adopt while the user is speaking: a late worker claim
            // must not complete a turn the speaker is already in the middle of.
            if !speech_now && crate::smart_turn::generation() != self.turn.generation() {
                self.turn.on_turn_complete();
                crate::smart_turn::set_generation(self.turn.generation());
            }
            if !speech_now {
                let frame_ms = ((cleaned.len() as u64) * 1000) / 16_000;
                if let Some((generation, silence_ms, forced)) = self.turn.on_silence_frame(frame_ms) {
                    if forced {
                        // The 2 s hard cap is handled right here (no inference needed) and always ends the turn.
                        let _ = self.tx.send(Ev::TurnEnd { score: 0.0, silence_ms, forced: true });
                        self.turn.on_turn_complete();
                        crate::smart_turn::set_generation(self.turn.generation());
                        crate::smart_turn::shared_reset_turn();
                    } else {
                        let job = crate::smart_turn::TurnEvalJob {
                            generation,
                            silence_ms,
                            lang: crate::smart_turn::language(),
                            pcm_16k: crate::smart_turn::shared_ring_snapshot(),
                        };
                        crate::smart_turn::submit_turn_eval(job, self.tx.clone());
                    }
                }
            }
        }
        // Same scale as the Mac helper: about -55 dB is silence, -15 dB is loud speech.
        let level = ((20.0 * rms.max(1e-7).log10() as f64 + 55.0) / 40.0).clamp(0.0, 1.0);
        self.buf.lock().unwrap().extend_from_slice(&cleaned);
        let _ = self.tx.send(Ev::Level(level));
    }
}

impl Drop for Sink {
    fn drop(&mut self) {
        // Keep the expensive engines warm for the next call instead of rebuilding DfTract/AEC3/VAD from scratch.
        self.release_engines();
    }
}

/// Why the microphone didn't open or stopped: "missing", "busy", "blocked", "lost" or "failed", with the
/// system's own words. The app turns the reason into what Jarvis says.
#[derive(Debug, Clone, PartialEq)]
pub struct MicError {
    pub reason: &'static str,
    pub detail: String,
}

impl MicError {
    pub fn new(reason: &'static str, detail: impl Into<String>) -> Self {
        MicError { reason, detail: detail.into() }
    }
}

// E_ACCESSDENIED, which cpal passes on as an unclassified backend error: what a Windows desktop app gets when a
// privacy switch, a policy or security software keeps it off the microphone.
#[cfg(any(windows, target_os = "linux"))]
const ACCESS_DENIED: &str = "(os error -2147024891)";

/// A cpal error as a MicError, or None for a glitch the stream carries on through (a dropped buffer, a refused
/// priority boost, a rerouted default), which must not end the take. `opening`: while starting, not mid-take.
#[cfg(any(windows, target_os = "linux"))]
pub fn mic_problem(e: &cpal::Error, opening: bool) -> Option<MicError> {
    use cpal::ErrorKind::*;
    let detail = e.to_string();
    let reason = match e.kind() {
        Xrun | RealtimeDenied | DeviceChanged => return None,
        PermissionDenied => "blocked",
        _ if detail.contains(ACCESS_DENIED) => "blocked",
        DeviceBusy => "busy",
        DeviceNotAvailable if opening => "missing",
        DeviceNotAvailable | StreamInvalidated => "lost",
        _ => "failed",
    };
    Some(MicError { reason, detail })
}

#[cfg(any(windows, target_os = "linux"))]
fn open_failed(e: cpal::Error) -> MicError {
    mic_problem(&e, true).unwrap_or_else(|| MicError::new("failed", e.to_string()))
}

/// Recording stops when this is dropped.
pub struct Source {
    #[cfg(any(windows, target_os = "linux"))]
    _stream: Option<cpal::Stream>,
    stop: Arc<AtomicBool>,
}

impl Drop for Source {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
    }
}

pub fn read_wav(path: &Path) -> Result<(Vec<f32>, u32), String> {
    let mut r = hound::WavReader::open(path).map_err(|e| e.to_string())?;
    let spec = r.spec();
    let raw: Vec<f32> = match spec.sample_format {
        hound::SampleFormat::Float => r.samples::<f32>().map(|s| s.unwrap_or(0.0)).collect(),
        hound::SampleFormat::Int => {
            let scale = (1i64 << (spec.bits_per_sample - 1)) as f32;
            r.samples::<i32>().map(|s| s.unwrap_or(0) as f32 / scale).collect()
        }
    };
    let ch = spec.channels.max(1) as usize;
    let mono: Vec<f32> = raw.chunks(ch).map(|f| f.iter().sum::<f32>() / f.len() as f32).collect();
    let mut out = Vec::new();
    Resampler::new(spec.sample_rate).push(&mono, &mut out);
    Ok((out, RATE))
}

/// Dev stand-in for the mic: plays a WAV into the sink at real speed, then silence until stopped.
pub fn play_file(path: &Path, mut sink: Sink) -> Result<Source, String> {
    let (samples, _) = read_wav(path)?;
    sink.start(RATE, 1);
    let stop = Arc::new(AtomicBool::new(false));
    let stop2 = stop.clone();
    std::thread::spawn(move || {
        let chunk = RATE as usize / 50;
        let silence = vec![0.0f32; chunk];
        let mut i = 0;
        while !stop2.load(Ordering::Relaxed) {
            let piece = if i < samples.len() { &samples[i..(i + chunk).min(samples.len())] } else { &silence[..] };
            sink.feed(piece);
            i += chunk;
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
    });
    Ok(Source {
        #[cfg(any(windows, target_os = "linux"))]
        _stream: None,
        stop,
    })
}

#[cfg(any(windows, target_os = "linux"))]
pub fn has_input() -> bool {
    use cpal::traits::HostTrait;
    cpal::default_host().default_input_device().is_some()
}

/// The mic picked in the panel, by name (cpal has no id that survives a replug); None is the default.
pub static CHOSEN: Mutex<Option<String>> = Mutex::new(None);

/// Names once each, in the order listed: the picker can't tell two mics with one name apart anyway.
#[cfg(any(windows, target_os = "linux", test))]
pub fn unique(names: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    names.into_iter().filter(|n| !n.is_empty() && seen.insert(n.clone())).collect()
}

#[cfg(any(windows, target_os = "linux"))]
fn name_of(d: &cpal::Device) -> Option<String> {
    use cpal::traits::DeviceTrait;
    d.description().ok().map(|x| x.name().to_owned())
}

/// {"type":"mics"}: every input by name, the default's, and the pick (the panel's mic picker).
#[cfg(any(windows, target_os = "linux"))]
pub fn mics() -> serde_json::Value {
    use cpal::traits::HostTrait;
    let host = cpal::default_host();
    let names = unique(host.input_devices().map(|l| l.filter_map(|d| name_of(&d)).collect::<Vec<_>>()).unwrap_or_default());
    let list: Vec<_> = names.iter().map(|n| serde_json::json!({ "id": n, "name": n })).collect();
    let default = host.default_input_device().and_then(|d| name_of(&d)).unwrap_or_default();
    serde_json::json!({ "type": "mics", "list": list, "default": default, "chosen": CHOSEN.lock().unwrap().clone().unwrap_or_default() })
}

#[cfg(not(any(windows, target_os = "linux")))]
pub fn mics() -> serde_json::Value {
    serde_json::json!({ "type": "mics", "list": [], "default": "", "chosen": "" })
}

/// Every microphone the system lists, the default one, and the format each records in, or why it can't (--devices,
/// for diagnostics reports).
#[cfg(any(windows, target_os = "linux"))]
pub fn devices() -> serde_json::Value {
    use cpal::traits::{DeviceTrait, HostTrait};
    use serde_json::json;
    let host = cpal::default_host();
    let about = |d: &cpal::Device| {
        let name = d.description().map(|x| x.name().to_owned()).unwrap_or_else(|e| format!("(no name: {e})"));
        match d.default_input_config() {
            Ok(c) => json!({ "name": name, "format": format!("{:?} {} Hz {} ch", c.sample_format(), c.sample_rate(), c.channels()) }),
            Err(e) => {
                let p = open_failed(e);
                json!({ "name": name, "error": p.detail, "reason": p.reason })
            }
        }
    };
    let inputs = match host.input_devices() {
        Ok(list) => json!(list.map(|d| about(&d)).collect::<Vec<_>>()),
        Err(e) => json!({ "error": e.to_string() }),
    };
    json!({ "type": "devices", "host": host.id().name(), "default": host.default_input_device().map(|d| about(&d)), "inputs": inputs })
}

#[cfg(not(any(windows, target_os = "linux")))]
pub fn devices() -> serde_json::Value {
    serde_json::json!({ "type": "devices", "unsupported": true })
}

#[cfg(not(any(windows, target_os = "linux")))]
pub fn has_input() -> bool {
    false
}

/// Genuine WASAPI render loopback (Windows only). `cpal`'s `build_input_stream` on a render endpoint does not
/// request `AUDCLNT_STREAMFLAGS_LOOPBACK`, so it cannot give the AEC a far-end reference. Here we walk the COM
/// interfaces directly: MMDeviceEnumerator → default render endpoint → IAudioClient (shared, loopback) →
/// IAudioCaptureClient, then downmix each packet to mono and resample it into `far_end()`. Every failure
/// (headless machine, no render endpoint, no capture client) is handled as "no loopback" and reported honestly.
#[cfg(windows)]
mod wasapi_loopback {
    use super::*;
    use std::ffi::c_void;
    use std::ptr::{null, null_mut};
    use std::sync::mpsc::{self, Sender};
    use std::thread::{self, JoinHandle};
    use std::time::Duration;
    use windows_sys::core::{GUID, HRESULT};
    use windows_sys::Win32::Media::Audio::{
        AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_LOOPBACK, MMDeviceEnumerator, eConsole, eRender,
    };
    use windows_sys::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED,
    };
    use windows_sys::Win32::System::Threading::Sleep;

    // Interface IDs from the Windows SDK. windows-sys only ships the CLSID for MMDeviceEnumerator.
    const IID_ENUMERATOR: GUID = GUID::from_u128(0xa95664d2_9614_4f35_a746_de8db63617e6);
    const IID_CLIENT: GUID = GUID::from_u128(0x1cb9ad4c_dbfa_4c32_b178_c2f568a703b2);
    const IID_CAPTURE: GUID = GUID::from_u128(0xc8adbd64_e71e_48a0_a4de_185c395cd317);
    const KSDATAFORMAT_SUBTYPE_IEEE_FLOAT: GUID = GUID::from_u128(0x00000003_0000_0010_8000_00aa00389b71);
    const WAVE_FORMAT_IEEE_FLOAT_TAG: u16 = 3;
    const WAVE_FORMAT_EXTENSIBLE_TAG: u16 = 0xFFFE;

    #[repr(C)]
    struct WaveFormatEx {
        tag: u16,
        channels: u16,
        sample_rate: u32,
        _avg_bytes: u32,
        _block_align: u16,
        bits: u16,
        _size: u16,
    }

    #[repr(C)]
    struct EnumeratorVtbl {
        unknown: [usize; 3],
        _enum_audio_endpoints: usize,
        get_default_audio_endpoint: unsafe extern "system" fn(*mut c_void, i32, i32, *mut *mut c_void) -> HRESULT,
    }
    #[repr(C)]
    struct DeviceVtbl {
        unknown: [usize; 3],
        activate: unsafe extern "system" fn(*mut c_void, *const GUID, u32, *mut c_void, *mut *mut c_void) -> HRESULT,
    }
    #[repr(C)]
    struct ClientVtbl {
        unknown: [usize; 3],
        initialize: unsafe extern "system" fn(*mut c_void, i32, u32, i64, i64, *const c_void, *const GUID) -> HRESULT,
        _get_buffer_size: usize,
        _get_stream_latency: usize,
        _get_current_padding: usize,
        _is_format_supported: usize,
        get_mix_format: unsafe extern "system" fn(*mut c_void, *mut *mut u8) -> HRESULT,
        _get_device_period: usize,
        start: unsafe extern "system" fn(*mut c_void) -> HRESULT,
        stop: unsafe extern "system" fn(*mut c_void) -> HRESULT,
        _reset: usize,
        _set_event_handle: usize,
        get_service: unsafe extern "system" fn(*mut c_void, *const GUID, *mut *mut c_void) -> HRESULT,
    }
    #[repr(C)]
    struct CaptureVtbl {
        unknown: [usize; 3],
        get_buffer: unsafe extern "system" fn(
            *mut c_void,
            *mut *mut u8,
            *mut u32,
            *mut u32,
            *mut u64,
            *mut u64,
        ) -> HRESULT,
        release_buffer: unsafe extern "system" fn(*mut c_void, u32) -> HRESULT,
        get_next_packet_size: unsafe extern "system" fn(*mut c_void, *mut u32) -> HRESULT,
    }

    /// A COM pointer points to a vtable pointer at offset zero.
    unsafe fn vtbl<T>(obj: *mut c_void) -> &'static T {
        &**(obj as *const *const T)
    }

    unsafe fn release(obj: *mut c_void) {
        if obj.is_null() {
            return;
        }
        let vt = &**(obj as *const *const windows_sys::core::IUnknown_Vtbl);
        (vt.Release)(obj);
    }

    fn guid_eq(a: &GUID, b: &GUID) -> bool {
        a.data1 == b.data1 && a.data2 == b.data2 && a.data3 == b.data3 && a.data4 == b.data4
    }

    fn failed(hr: HRESULT) -> bool {
        hr < 0
    }

    static STOP: OnceLock<AtomicBool> = OnceLock::new();
    static THREAD: Mutex<Option<JoinHandle<()>>> = Mutex::new(None);

    fn stop_flag() -> &'static AtomicBool {
        STOP.get_or_init(|| AtomicBool::new(false))
    }

    /// Set up COM and the loopback client. Returns the objects to the caller, which owns every release.
    unsafe fn open(client_out: *mut *mut c_void, capture_out: *mut *mut c_void, fmt_out: *mut *mut u8) -> bool {
        // This is a dedicated thread, so MTA initialisation either succeeds or loopback is unavailable.
        if failed(CoInitializeEx(null(), COINIT_MULTITHREADED as u32)) {
            return false;
        }
        let mut enumerator = null_mut();
        if failed(CoCreateInstance(
            &MMDeviceEnumerator,
            null_mut(),
            CLSCTX_ALL,
            &IID_ENUMERATOR,
            &mut enumerator,
        )) || enumerator.is_null() {
            CoUninitialize();
            return false;
        }
        let mut device = null_mut();
        let get = vtbl::<EnumeratorVtbl>(enumerator).get_default_audio_endpoint;
        let hr = get(enumerator, eRender, eConsole, &mut device);
        release(enumerator);
        if failed(hr) || device.is_null() {
            CoUninitialize();
            return false;
        }
        let mut client = null_mut();
        let activate = vtbl::<DeviceVtbl>(device).activate;
        let hr = activate(device, &IID_CLIENT, CLSCTX_ALL, null_mut(), &mut client);
        release(device);
        if failed(hr) || client.is_null() {
            CoUninitialize();
            return false;
        }
        let mut fmt = null_mut();
        let get_mix = vtbl::<ClientVtbl>(client).get_mix_format;
        if failed(get_mix(client, &mut fmt)) || fmt.is_null() {
            release(client);
            CoUninitialize();
            return false;
        }
        let cvt = vtbl::<ClientVtbl>(client);
        if failed((cvt.initialize)(
            client,
            AUDCLNT_SHAREMODE_SHARED,
            AUDCLNT_STREAMFLAGS_LOOPBACK,
            0,
            0,
            fmt as *const c_void,
            null(),
        )) {
            CoTaskMemFree(fmt as *const c_void);
            release(client);
            CoUninitialize();
            return false;
        }
        let mut capture = null_mut();
        let service = vtbl::<ClientVtbl>(client).get_service;
        if failed(service(client, &IID_CAPTURE, &mut capture)) || capture.is_null() {
            CoTaskMemFree(fmt as *const c_void);
            release(client);
            CoUninitialize();
            return false;
        }
        let start = vtbl::<ClientVtbl>(client).start;
        if failed(start(client)) {
            release(capture);
            CoTaskMemFree(fmt as *const c_void);
            release(client);
            CoUninitialize();
            return false;
        }
        *client_out = client; // kept alive for the whole capture
        *capture_out = capture;
        *fmt_out = fmt;
        true
    }

    unsafe fn close(client: *mut c_void, capture: *mut c_void, fmt: *mut u8) {
        if client.is_null() {
            return; // `open` already cleaned up after a failed setup
        }
        let stop = vtbl::<ClientVtbl>(client).stop;
        stop(client);
        release(capture);
        CoTaskMemFree(fmt as *const c_void);
        release(client);
        CoUninitialize();
    }

    fn capture_thread(ready: Sender<bool>, ev_tx: Sender<Ev>) {
        let (mut client, mut capture, mut fmt) = (null_mut(), null_mut(), null_mut());
        // SAFETY: all COM pointers come from CoCreateInstance / Activate / GetService and are released in `close`.
        let mut resampler = Resampler::new(0);
        let mut mono = Vec::new();
        let mut out = Vec::new();
        let mut is_float = false;
        let mut channels = 1usize;
        let mut fatal_err = false;
        let opened = unsafe {
            if !open(&mut client, &mut capture, &mut fmt) {
                false
            } else {
                let w = &*(fmt as *const WaveFormatEx);
                channels = w.channels.max(1) as usize;
                is_float = w.tag == WAVE_FORMAT_IEEE_FLOAT_TAG
                    || (w.tag == WAVE_FORMAT_EXTENSIBLE_TAG && guid_eq(&*(fmt.add(24) as *const GUID), &KSDATAFORMAT_SUBTYPE_IEEE_FLOAT));
                resampler = Resampler::new(w.sample_rate);
                true
            }
        };
        if opened {
            // Mark running *before* signalling `ready` so the caller's immediate `loopback_active()` query sees `true`.
            far_end().set_running(true);
        }
        let _ = ready.send(opened);
        if !opened {
            return; // `open` released everything it created
        }
        log(&format!("WASAPI loopback on ({channels} ch, {})", if is_float { "float32" } else { "int16" }));
        const AUDCLNT_BUFFERFLAGS_SILENT: u32 = 0x2;
        while !fatal_err && !stop_flag().load(Ordering::Relaxed) {
            let cvt = unsafe { vtbl::<CaptureVtbl>(capture) };
            let mut packets = 0u32;
            let hr = unsafe { (cvt.get_next_packet_size)(capture, &mut packets) };
            if failed(hr) {
                fatal_err = true;
                break;
            }
            if packets == 0 {
                unsafe { Sleep(10) };
                continue;
            }
            while packets > 0 && !stop_flag().load(Ordering::Relaxed) {
                let (mut data, mut frames, mut flags, mut device_pos, mut qpc_pos) = (null_mut(), 0u32, 0u32, 0u64, 0u64);
                let hr = unsafe { (cvt.get_buffer)(capture, &mut data, &mut frames, &mut flags, &mut device_pos, &mut qpc_pos) };
                if failed(hr) {
                    fatal_err = true;
                    break;
                }
                if frames == 0 {
                    break;
                }
                let silent = (flags & AUDCLNT_BUFFERFLAGS_SILENT) != 0;
                if !silent && data.is_null() {
                    if failed(unsafe { (cvt.release_buffer)(capture, frames) }) {
                        fatal_err = true;
                    }
                    break;
                }
                mono.clear();
                if silent {
                    // WASAPI leaves the data buffer undefined (or null) on silent packets: push silence and still release.
                    mono.resize(frames as usize, 0.0);
                } else {
                    let count = frames as usize * channels;
                    // SAFETY: WASAPI guarantees `frames * channels` samples of the mix format in this buffer until
                    // ReleaseBuffer when AUDCLNT_BUFFERFLAGS_SILENT is not set.
                    unsafe {
                        if is_float {
                            let samples = std::slice::from_raw_parts(data as *const f32, count);
                            mono.extend(samples.chunks(channels).map(|f| f.iter().sum::<f32>() / channels as f32));
                        } else {
                            let samples = std::slice::from_raw_parts(data as *const i16, count);
                            mono.extend(samples.chunks(channels).map(|f| f.iter().map(|s| *s as f32 / 32768.0).sum::<f32>() / channels as f32));
                        }
                    }
                }
                out.clear();
                resampler.push(&mono, &mut out);
                far_end().push(&out);
                if failed(unsafe { (cvt.release_buffer)(capture, frames) }) {
                    fatal_err = true;
                    break;
                }
                if failed(unsafe { (cvt.get_next_packet_size)(capture, &mut packets) }) {
                    fatal_err = true;
                    break;
                }
            }
        }
        far_end().set_running(false);
        far_end().flush_samples();
        unsafe { close(client, capture, fmt) };
        // A real capture failure must invalidate the caps we first reported, but an intentional stop must not.
        if fatal_err && !stop_flag().load(Ordering::Relaxed) {
            let _ = ev_tx.send(Ev::LoopbackStopped);
        }
        log("WASAPI loopback stopped");
    }

    /// Start genuine render loopback. Returns only once COM/IAudioClient setup has succeeded or failed.
    pub fn start(ev_tx: Sender<Ev>) -> bool {
        // A stale STOP from a previous startup timeout must never permanently disable future loopback starts.
        stop_flag().store(false, Ordering::Relaxed);
        if far_end().running.load(Ordering::Relaxed) {
            return true;
        }
        let (tx, rx) = mpsc::channel();
        let handle = thread::spawn(move || capture_thread(tx, ev_tx));
        *THREAD.lock().unwrap() = Some(handle);
        match rx.recv_timeout(Duration::from_secs(2)) {
            Ok(true) => true,
            Ok(false) => {
                log("WASAPI render loopback unavailable; the AEC uses the internal reference only");
                false
            }
            Err(_) => {
                // Timed out: ask the stuck thread to stop, let it wind down, then clear the flag so the next start is
                // not disabled by this transient failure.
                stop_flag().store(true, Ordering::Relaxed);
                if let Some(handle) = THREAD.lock().unwrap().take() {
                    let _ = handle.join();
                }
                far_end().set_running(false);
                stop_flag().store(false, Ordering::Relaxed);
                log("WASAPI render loopback timed out");
                false
            }
        }
    }

    pub fn stop() {
        stop_flag().store(true, Ordering::Relaxed);
        if let Some(h) = THREAD.lock().unwrap().take() {
            let _ = h.join();
        }
        far_end().set_running(false);
        stop_flag().store(false, Ordering::Relaxed);
    }
}

#[cfg(windows)]
pub fn start_loopback(ev_tx: Sender<Ev>) -> bool {
    wasapi_loopback::start(ev_tx)
}

#[cfg(windows)]
pub fn stop_loopback() {
    wasapi_loopback::stop();
}

#[cfg(not(windows))]
pub fn start_loopback(ev_tx: Sender<Ev>) -> bool {
    let _ = ev_tx;
    false
}

#[cfg(not(windows))]
pub fn stop_loopback() {}

#[cfg(any(windows, target_os = "linux"))]
pub fn open_mic(mut sink: Sink) -> Result<Source, MicError> {
    use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
    use cpal::{FromSample, SampleFormat, SizedSample, I24, U24};

    fn build<T>(dev: &cpal::Device, cfg: cpal::StreamConfig, mut sink: Sink, err_tx: Sender<Ev>) -> Result<cpal::Stream, cpal::Error>
    where
        T: SizedSample,
        f32: FromSample<T>,
    {
        let mut tmp = Vec::new();
        dev.build_input_stream::<T, _, _>(
            cfg,
            move |data: &[T], _| {
                tmp.clear();
                tmp.extend(data.iter().map(|&s| s.to_sample::<f32>()));
                sink.feed(&tmp);
            },
            move |e| {
                if let Some(p) = mic_problem(&e, false) {
                    let _ = err_tx.send(Ev::AudioFailed(p));
                }
            },
            None,
        )
    }

    // The picked mic while it's plugged in, else the default.
    let host = cpal::default_host();
    let chosen = CHOSEN.lock().unwrap().clone();
    let picked = chosen.and_then(|want| host.input_devices().ok()?.find(|d| name_of(d).as_deref() == Some(want.as_str())));
    let dev = picked.or_else(|| host.default_input_device()).ok_or_else(|| MicError::new("missing", "no default input device"))?;
    let supported = dev.default_input_config().map_err(open_failed)?;
    sink.start(supported.sample_rate(), supported.channels() as usize);
    let err_tx = sink.tx.clone();
    let format = supported.sample_format();
    let cfg: cpal::StreamConfig = supported.into();
    let stream = match format {
        SampleFormat::F32 => build::<f32>(&dev, cfg, sink, err_tx),
        SampleFormat::F64 => build::<f64>(&dev, cfg, sink, err_tx),
        SampleFormat::I8 => build::<i8>(&dev, cfg, sink, err_tx),
        SampleFormat::I16 => build::<i16>(&dev, cfg, sink, err_tx),
        // 24-bit mics (some USB and studio interfaces) come through as I24.
        SampleFormat::I24 => build::<I24>(&dev, cfg, sink, err_tx),
        SampleFormat::I32 => build::<i32>(&dev, cfg, sink, err_tx),
        SampleFormat::I64 => build::<i64>(&dev, cfg, sink, err_tx),
        SampleFormat::U8 => build::<u8>(&dev, cfg, sink, err_tx),
        SampleFormat::U16 => build::<u16>(&dev, cfg, sink, err_tx),
        SampleFormat::U24 => build::<U24>(&dev, cfg, sink, err_tx),
        SampleFormat::U32 => build::<u32>(&dev, cfg, sink, err_tx),
        other => return Err(MicError::new("failed", format!("unsupported sample format {other:?}"))),
    }
    .map_err(open_failed)?;
    stream.play().map_err(open_failed)?;
    log("microphone on");
    Ok(Source { _stream: Some(stream), stop: Arc::new(AtomicBool::new(false)) })
}

#[cfg(not(any(windows, target_os = "linux")))]
pub fn open_mic(_sink: Sink) -> Result<Source, MicError> {
    Err(MicError::new("failed", "the microphone is only wired up on Windows and Linux (use --test-audio)"))
}

// `far_end()` and the loopback thread are process-global: every test that touches them (here and in main.rs, whose
// duplex command starts/stops the real loopback) holds this, so parallel tests can neither steal its samples nor flip
// its running flag underneath another test.
#[cfg(test)]
pub(crate) static GLOBAL_FAR_END: Mutex<()> = Mutex::new(());

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    #[test]
    fn far_end_ring_buffers_reference_and_caps_it() {
        let _guard = GLOBAL_FAR_END.lock().unwrap();
        let fe = FarEnd::default();
        assert!(!fe.reference_available());
        assert_eq!(fe.take(2), vec![0.0, 0.0], "no loopback means silence, never a panic");
        fe.push(&[0.1, 0.2, 0.3]);
        assert!(fe.reference_available());
        assert_eq!(fe.take(4), vec![0.1, 0.2, 0.3, 0.0]);
        fe.clear();
        assert!(!fe.reference_available());
        assert!(fe.take(2).iter().all(|s| *s == 0.0));
        // The global ring is the one the AEC actually reads (and the app's playback can feed).
        feed_far(&[0.4]);
        assert!(far_end().reference_available());
        far_end().clear();
        assert!(!far_end().reference_available());
        // Feeding the ring is not the same as a live WASAPI loopback thread.
        assert!(!loopback_active());
    }

    #[test]
    fn far_end_flush_samples_preserves_running_and_take_aligned_caps_lag() {
        let _guard = GLOBAL_FAR_END.lock().unwrap();
        far_end().clear();
        far_end().set_running(true);
        far_end().push(&vec![0.25; FarEnd::CAP + FarEnd::MAX_LAG + 64]);
        let aligned = far_end().take_aligned(32, FarEnd::MAX_LAG);
        assert_eq!(aligned.len(), 32);
        assert!(aligned.iter().all(|s| *s == 0.25), "the retained tail is the one aligned with the mic");
        assert!(far_end().samples.lock().unwrap().len() <= 32 + FarEnd::MAX_LAG, "the far-end lag is capped");
        assert!(loopback_active(), "draining the ring never turns a live loopback off");
        far_end().flush_samples();
        assert!(loopback_active(), "flushing stale samples keeps the loopback running");
        assert!(far_end().take_aligned(4, FarEnd::MAX_LAG).iter().all(|s| *s == 0.0));
        assert_eq!(far_end().take(2), vec![0.0, 0.0], "plain take is unchanged");
        far_end().clear();
    }

    #[test]
    fn sink_start_with_aec_flushes_stale_far_end_without_clearing_running() {
        let _guard = GLOBAL_FAR_END.lock().unwrap();
        far_end().clear();
        far_end().set_running(true); // simulate a live loopback feeding the old session
        far_end().push(&vec![0.9; 512]);
        assert!(far_end().reference_available());
        let (tx, _rx) = mpsc::channel();
        let mut sink = Sink::new(Arc::new(Mutex::new(Vec::new())), tx);
        sink.set_duplex(true, false, None);
        assert!(!sink.has_onnx_vad(), "no VAD was asked for");
        sink.start(RATE, 1);
        assert!(loopback_active(), "start() must not clear() the ring and stop the loopback");
        assert!(far_end().take_aligned(4, FarEnd::MAX_LAG).iter().all(|s| *s == 0.0), "stale far-end audio is gone");
        far_end().clear();
    }

    // The two legacy-pipeline behaviour tests below describe the pure-Rust DSP path; a full-duplex feature build
    // replaces that path with AEC3/DFN3 (covered by `fd_chain_builds_and_processes_silence_with_finite_output`).
    #[cfg(not(any(feature = "aec3", feature = "dfn3")))]
    #[test]
    fn sink_with_duplex_writes_cleaned_audio_and_levels() {
        let _guard = GLOBAL_FAR_END.lock().unwrap();
        let (tx, rx) = mpsc::channel();
        let buf = Arc::new(Mutex::new(Vec::new()));
        let mut sink = Sink::new(buf.clone(), tx);
        sink.start(RATE, 1);
        sink.set_duplex(true, true, None);
        assert!(sink.has_dsp());
        let speech: Vec<f32> = (0..RATE as usize / 10).map(|i| 0.3 * (i as f32 * 0.08).sin()).collect();
        sink.feed(&speech);
        assert!(!buf.lock().unwrap().is_empty(), "cleaned audio reaches the take buffer");
        assert!(rx.try_iter().any(|e| matches!(e, Ev::Level(_))));
    }

    #[cfg(not(any(feature = "aec3", feature = "dfn3")))]
    #[test]
    fn sink_live_passthrough_preserves_quiet_speech_without_agc_noise_pumping() {
        let _guard = GLOBAL_FAR_END.lock().unwrap();
        let (tx, _rx) = mpsc::channel();
        let buf = Arc::new(Mutex::new(Vec::new()));
        let mut sink = Sink::new(buf.clone(), tx);
        sink.start(RATE, 1);
        sink.set_duplex(true, true, None);
        sink.set_live_passthrough(true);

        let sine = |amp: f32, len: usize| -> Vec<f32> {
            (0..len).map(|i| amp * (2.0 * std::f32::consts::PI * 200.0 * i as f32 / RATE as f32).sin()).collect()
        };
        let rms = |s: &[f32]| -> f32 { (s.iter().map(|v| v * v).sum::<f32>() / s.len().max(1) as f32).sqrt() };

        // Quiet room noise stays quiet (no 8x AGC amplification).
        let noise = sine(0.002, 160);
        for _ in 0..20 {
            sink.feed(&noise);
        }
        let noise_out = std::mem::take(&mut *buf.lock().unwrap());
        assert!(rms(&noise_out) < 0.005, "quiet room noise must not be pumped up: {}", rms(&noise_out));

        // Loud speech followed immediately by soft speech stays audible (no noise-floor lockout).
        let loud = sine(0.35, 160);
        for _ in 0..20 {
            sink.feed(&loud);
        }
        buf.lock().unwrap().clear();
        let soft = sine(0.03, 160);
        for _ in 0..10 {
            sink.feed(&soft);
        }
        let soft_out = std::mem::take(&mut *buf.lock().unwrap());
        assert!(rms(&soft_out) > 0.015, "soft speech must remain audible: {}", rms(&soft_out));
    }

    #[test]
    fn resamples_48k_to_16k_in_any_chunking() {
        let input: Vec<f32> = (0..48_000).map(|i| (i as f32 * 0.001).sin()).collect();
        let mut whole = Vec::new();
        Resampler::new(48_000).push(&input, &mut whole);
        let mut pieces = Vec::new();
        let mut r = Resampler::new(48_000);
        for c in input.chunks(441) {
            r.push(c, &mut pieces);
        }
        assert!((15_990..=16_000).contains(&whole.len()), "{}", whole.len());
        assert_eq!(whole, pieces);
        // A slow sine survives the box filter almost unchanged.
        assert!((whole[8000] - input[24_000]).abs() < 0.01);
    }

    #[test]
    fn resamples_44k1_and_passes_16k_through() {
        let mut out = Vec::new();
        Resampler::new(44_100).push(&vec![0.5; 44_100], &mut out);
        assert!((15_990..=16_000).contains(&out.len()), "{}", out.len());
        assert!(out.iter().all(|s| (s - 0.5).abs() < 1e-6));
        let mut same = Vec::new();
        Resampler::new(16_000).push(&[0.1, 0.2, 0.3], &mut same);
        assert_eq!(same, vec![0.1, 0.2, 0.3]);
    }

    // Each failure gets the reason the user is told; glitches must not end a take ("I can't find a microphone").
    #[cfg(any(windows, target_os = "linux"))]
    #[test]
    fn mic_errors_get_a_reason_and_glitches_are_ignored() {
        use cpal::{Error, ErrorKind};
        for kind in [ErrorKind::Xrun, ErrorKind::RealtimeDenied, ErrorKind::DeviceChanged] {
            assert_eq!(mic_problem(&kind.into(), false), None, "{kind:?} mid-take is a glitch");
        }
        let reason = |e: Error, opening| mic_problem(&e, opening).map(|p| p.reason);
        assert_eq!(reason(ErrorKind::DeviceBusy.into(), true), Some("busy"));
        assert_eq!(reason(ErrorKind::PermissionDenied.into(), true), Some("blocked"));
        // How cpal words E_ACCESSDENIED from WASAPI (an io::Error from the HRESULT).
        let denied = std::io::Error::from_raw_os_error(0x8007_0005_u32 as i32).to_string();
        assert_eq!(reason(Error::with_message(ErrorKind::BackendError, denied), true), Some("blocked"));
        assert_eq!(reason(ErrorKind::DeviceNotAvailable.into(), true), Some("missing"));
        assert_eq!(reason(ErrorKind::DeviceNotAvailable.into(), false), Some("lost"), "unplugged mid-take");
        assert_eq!(reason(ErrorKind::StreamInvalidated.into(), false), Some("lost"));
        let other = mic_problem(&Error::with_message(ErrorKind::BackendError, "boom"), true).expect("a failure");
        assert_eq!((other.reason, other.detail.as_str()), ("failed", "boom"));
        assert_eq!(open_failed(ErrorKind::Xrun.into()).reason, "failed", "nothing that stops opening is ignored");
    }

    /// Feature smoke test: the real full-duplex chain builds and ten 10 ms frames of silence stay finite.
    #[cfg(any(feature = "aec3", feature = "dfn3"))]
    #[test]
    fn fd_chain_builds_and_processes_silence_with_finite_output() {        let (tx, _rx) = mpsc::channel();
        let mut chain = FdChain::new(true, None, &tx).expect("a full-duplex engine builds with its feature on");
        let caps = full_duplex_caps();
        assert!(caps.0 || caps.1, "the chain reports a real engine as active");
        for _ in 0..10 {
            let out = chain.process(&[0.0; 160]);
            assert!(out.iter().all(|v: &f32| v.is_finite()), "cleaned silence stays finite");
            assert!(out.len() <= 160);
        }
        chain.reset();
    }

    /// Soft Sleep: while `SLEEP_MODE` is on nothing reaches the live PCM buffer or the level IPC, the VAD keeps running,
    /// and the 400 ms pre-roll is flushed exactly once on wake.
    #[test]
    fn sleep_mode_suppresses_live_pcm_emission() {
        use std::sync::atomic::Ordering as AtomicOrdering;
        let _guard = GLOBAL_FAR_END.lock().unwrap();
        let (tx, rx) = mpsc::channel();
        let live_buf = Arc::new(Mutex::new(Vec::new()));
        let mut sink = Sink::new(live_buf.clone(), tx);
        sink.start(RATE, 1);
        sink.set_duplex(true, true, None);
        sink.set_live_passthrough(true);
        let loud: Vec<f32> = (0..160).map(|i| 0.45 * (i as f32 * 0.3).sin()).collect();
        SLEEP_MODE.store(true, AtomicOrdering::Release);
        for _ in 0..100 {
            sink.feed(&loud);
        }
        let sleeping_events: Vec<Ev> = rx.try_iter().collect();
        let sleeping_buf_len = live_buf.lock().unwrap().len();
        SLEEP_MODE.store(false, AtomicOrdering::Release);
        sink.feed(&loud); // wake: pre-roll + this frame go out
        let after_wake = live_buf.lock().unwrap().len();
        sink.feed(&loud); // the pre-roll is flushed exactly once
        let after_second = live_buf.lock().unwrap().len();

        assert_eq!(sleeping_buf_len, 0, "sleeping never extends the live PCM buffer");
        assert!(sleeping_events.iter().any(|e| matches!(e, Ev::Vad { .. })), "the VAD keeps running while sleeping");
        assert!(!sleeping_events.iter().any(|e| matches!(e, Ev::Level(_))), "no level IPC while sleeping");
        assert!(after_wake > 0, "wake flushes the 400 ms pre-roll into the live buffer");
        assert_eq!(after_second, after_wake + 160, "the pre-roll is flushed exactly once");
    }

    /// Regression for the shipped runtime bug: a Sink opened with duplex on builds the real AEC3/DFN3 engines, and that
    /// must send a caps refresh (before the fix the engines existed but no truthful audio_caps was ever emitted, so the
    /// sidecar saw aec3/dfn3 false forever).
    #[cfg(feature = "full-duplex")]
    #[test]
    fn sink_duplex_reports_a_caps_refresh_when_the_real_engines_build() {
        let _guard = GLOBAL_FAR_END.lock().unwrap(); // serialise with the main.rs tests that start/stop the loopback
        let (tx, rx) = mpsc::channel();
        let mut sink = Sink::new(Arc::new(Mutex::new(Vec::new())), tx);
        sink.set_duplex(false, false, None); // begin from a known torn-down state, whatever another test left behind
        while rx.try_recv().is_ok() {}
        sink.set_duplex(true, true, None);
        let caps = full_duplex_caps();
        assert!(caps.0 || caps.1, "the real AEC3/DFN3 engines built: {caps:?}");
        assert!(
            rx.try_iter().any(|e| matches!(e, Ev::CapsRefresh)),
            "one caps refresh is sent once the real engines exist (stale caps were the runtime bug)"
        );
        sink.set_duplex(false, false, None);
        assert!(!full_duplex_caps().0 && !full_duplex_caps().1, "tearing the duplex down reports the engines off");
    }
}







