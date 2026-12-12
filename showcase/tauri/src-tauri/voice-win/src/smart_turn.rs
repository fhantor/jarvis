//! Pipecat Smart Turn v3.2 end-of-turn detection for the full-duplex call (feature `smart-turn`).
//!
//! The pure decision helper is exact and Bengali-calibrated (0.70 Bengali, 0.50 English, 2 s silence hard cap over the
//! last 8 s of audio). With the feature on, the real signal is produced by `voice-vad`'s pure-Rust Candle
//! implementation of Smart Turn v3.2: it downloads the official 32 MB ONNX weights into the HuggingFace cache on first
//! load (network access authorized for this build) and runs them locally on CPU. The engine is loaded in the helper's
//! background thread, so the 32 MB download/load never blocks the `ready` line; the caps line advertises `smartTurn`
//! only once a successful load is installed ([`install_shared`]). Off, or when the load fails, the capability is false
//! and the sidecar keeps its debounced Silero fallback.
//!
//! Feature-off builds only need the thresholds/decision helpers, so the model-facing items are allowed to be unused.
#![allow(dead_code)]
#[cfg(feature = "smart-turn")]
use std::collections::VecDeque;
use std::path::Path;
#[cfg(feature = "smart-turn")]
use std::sync::{Mutex, OnceLock};
#[cfg(feature = "smart-turn")]
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};

/// Completion threshold for English speech (Smart Turn v3.2 turn-completion probability).
pub const SMART_TURN_THRESHOLD_EN: f32 = 0.50;
/// Completion threshold for Bengali speech: higher, because Bengali/Banglish speakers pause mid-sentence.
pub const SMART_TURN_THRESHOLD_BN: f32 = 0.70;
/// Never hold a turn open longer than this, whatever the score says.
pub const TURN_COMPLETION_MAX_SILENCE_MS: u64 = 2000;
/// Evaluation window: the last 8 s of 16 kHz audio (the crate's own `SMART_TURN_MAX_SAMPLES`).
pub const SMART_TURN_WINDOW_SAMPLES: usize = 16000 * 8;
/// Where the official weights come from (the crate's HuggingFace repo); the file itself lives in the HF cache.
pub const SMART_TURN_REPO_ID: &str = "pipecat-ai/smart-turn-v3";
pub const SMART_TURN_WEIGHTS_FILE: &str = "smart-turn-v3.2-gpu.onnx";
/// Real inference exists in this build: caps may advertise `smartTurn` once the engine has loaded.
pub const INFERENCE_INTEGRATED: bool = cfg!(feature = "smart-turn");

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TurnLanguage {
    English,
    Bengali,
}

impl TurnLanguage {
    pub fn threshold(self) -> f32 {
        match self {
            TurnLanguage::English => SMART_TURN_THRESHOLD_EN,
            TurnLanguage::Bengali => SMART_TURN_THRESHOLD_BN,
        }
    }

    /// From a setting/env word: "en"/"english" (case-insensitive) means English, anything else (including unset)
    /// means the Bengali-calibrated default.
    pub fn from_setting(value: &str) -> Self {
        match value.trim().to_ascii_lowercase().as_str() {
            "en" | "eng" | "english" => TurnLanguage::English,
            _ => TurnLanguage::Bengali,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct TurnDecision {
    pub complete: bool,
    pub score: f32,
    pub silence_ms: u64,
    pub forced_by_cap: bool,
}

/// Pure turn-completion decision: complete when the score clears the language threshold, or when the silence cap is
/// reached (so a hesitant speaker is never held open forever). Exact so it can be tested without the model.
pub fn evaluate_turn_completion(score: f32, silence_ms: u64, language: TurnLanguage) -> TurnDecision {
    let forced_by_cap = silence_ms >= TURN_COMPLETION_MAX_SILENCE_MS;
    TurnDecision { complete: forced_by_cap || score >= language.threshold(), score, silence_ms, forced_by_cap }
}

/// Silence checkpoints that each get one Smart Turn evaluation before the hard cap. A Bengali/Banglish speaker who
/// pauses mid-sentence may score low at 200 ms; re-evaluating at 600/1100 ms lets a real turn end before the 2 s cap.
pub const SMART_TURN_CHECKPOINTS_MS: [u64; 3] = [200, 600, 1100];

/// Multi-checkpoint turn tracker. One decision opportunity at each checkpoint, then the 2 s hard cap, at most one
/// completed turn per speech segment. `generation` names the current speech segment: an inference result from an older
/// segment (the speaker resumed while it was running) is discarded instead of ending the new turn.
#[derive(Debug, Clone)]
pub struct TurnTracker {
    silence_ms: u64,
    next_checkpoint_idx: usize,
    turn_emitted: bool,
    /// A speech segment started: silence checkpoints only mean something after actual speech, never in an idle room.
    speech_seen: bool,
    generation: u64,
}

impl Default for TurnTracker {
    fn default() -> Self {
        Self::new()
    }
}

impl TurnTracker {
    pub fn new() -> Self {
        Self { silence_ms: 0, next_checkpoint_idx: 0, turn_emitted: false, speech_seen: false, generation: 1 }
    }

    /// A new speech segment started: restart the checkpoint ladder and invalidate in-flight inference. The 8 s audio
    /// ring deliberately survives (a short pause must never wipe the sentence).
    pub fn on_speech(&mut self) {
        self.silence_ms = 0;
        self.next_checkpoint_idx = 0;
        self.turn_emitted = false;
        self.speech_seen = true;
        self.generation = self.generation.wrapping_add(1);
    }

    /// The turn is over (model verdict or hard cap): stop evaluating until the next speech segment.
    pub fn on_turn_complete(&mut self) {
        self.turn_emitted = true;
        self.speech_seen = false;
        self.silence_ms = 0;
        self.next_checkpoint_idx = 0;
        self.generation = self.generation.wrapping_add(1);
    }

    pub fn generation(&self) -> u64 {
        self.generation
    }

    pub fn silence_ms(&self) -> u64 {
        self.silence_ms
    }

    pub fn is_finished(&self) -> bool {
        self.turn_emitted
    }

    /// Feed one frame of post-speech silence. `Some((generation, silence_ms, forced_by_cap))` when a checkpoint or the
    /// hard cap should fire; the caller submits an async evaluation for the non-forced case. Before any speech in this
    /// turn nothing fires: an idle room must never be treated as a finished sentence.
    pub fn on_silence_frame(&mut self, frame_ms: u64) -> Option<(u64, u64, bool)> {
        if self.turn_emitted || !self.speech_seen {
            return None;
        }
        self.silence_ms = self.silence_ms.saturating_add(frame_ms);
        if self.silence_ms >= TURN_COMPLETION_MAX_SILENCE_MS {
            self.turn_emitted = true;
            return Some((self.generation, self.silence_ms, true));
        }
        if let Some(&checkpoint) = SMART_TURN_CHECKPOINTS_MS.get(self.next_checkpoint_idx) {
            if self.silence_ms >= checkpoint {
                self.next_checkpoint_idx += 1;
                return Some((self.generation, self.silence_ms, false));
            }
        }
        None
    }
}

/// One asynchronous Smart Turn evaluation: a snapshot of the last ≤8 s plus the speech-segment generation it belongs
/// to, so a result that arrives after the speaker resumed can be discarded.
#[derive(Debug, Clone)]
pub struct TurnEvalJob {
    pub generation: u64,
    pub silence_ms: u64,
    pub lang: TurnLanguage,
    pub pcm_16k: Vec<f32>,
}

/// Bounded, non-blocking submission: the audio thread calls this and a full channel simply drops the extra job, so a
/// busy worker can never stall the real-time capture callback.
pub fn try_submit(tx: &std::sync::mpsc::SyncSender<TurnEvalJob>, job: TurnEvalJob) -> bool {
    tx.try_send(job).is_ok()
}

/// Worker decision seam (pure and testable without the model): discard results from a stale speech segment, run the
/// injected predictor, and accept only a complete verdict.
pub fn accept_turn_result(
    job: &TurnEvalJob,
    current_generation: u64,
    predict: impl FnOnce(&[f32], TurnLanguage) -> Option<TurnDecision>,
) -> Option<TurnDecision> {
    if job.generation != current_generation {
        return None;
    }
    let decision = predict(&job.pcm_16k, job.lang)?;
    if !decision.complete {
        return None;
    }
    Some(decision)
}

/// The turn-end language: env `JARVIS_TURN_LANG=en` at startup, or a `turn_lang` field in the duplex command.
pub fn language_from_env() -> TurnLanguage {
    TurnLanguage::from_setting(&std::env::var("JARVIS_TURN_LANG").unwrap_or_default())
}

#[cfg(feature = "smart-turn")]
static LANGUAGE: AtomicU8 = AtomicU8::new(1); // 0 = English, 1 = Bengali (the calibrated default)
#[cfg(feature = "smart-turn")]
pub fn language() -> TurnLanguage {
    if LANGUAGE.load(Ordering::Relaxed) == 0 {
        TurnLanguage::English
    } else {
        TurnLanguage::Bengali
    }
}
#[cfg(feature = "smart-turn")]
pub fn set_language(language: TurnLanguage) {
    LANGUAGE.store(if language == TurnLanguage::English { 0 } else { 1 }, Ordering::Relaxed);
}
#[cfg(not(feature = "smart-turn"))]
pub fn language() -> TurnLanguage {
    language_from_env()
}
#[cfg(not(feature = "smart-turn"))]
pub fn set_language(_language: TurnLanguage) {}

pub struct SmartTurnEngine {
    #[cfg(feature = "smart-turn")]
    engine: Option<voice_vad::SmartTurnV3>,
    #[cfg(feature = "smart-turn")]
    ring: VecDeque<f32>,
    language: TurnLanguage,
}

impl SmartTurnEngine {
    /// Load the official Smart Turn v3.2 weights (download to the HuggingFace cache on first use). `_model_path` is
    /// kept for caller compatibility: the weights are cached by `voice-vad`, not read from the Parakeet folder.
    pub fn load(_model_path: &Path, language: TurnLanguage) -> Self {
        #[cfg(feature = "smart-turn")]
        {
            // A load failure (no network on a first run, cache corruption) must only disable the capability, not panic.
            let engine = std::panic::catch_unwind(std::panic::AssertUnwindSafe(voice_vad::SmartTurnV3::load_default))
                .ok()
                .and_then(|result| result.ok());
            Self { engine, ring: VecDeque::with_capacity(SMART_TURN_WINDOW_SAMPLES), language }
        }
        #[cfg(not(feature = "smart-turn"))]
        {
            Self { language }
        }
    }

    /// True only with the feature compiled in AND the weights loaded successfully; caps use this.
    pub fn is_available(&self) -> bool {
        #[cfg(feature = "smart-turn")]
        {
            self.engine.is_some()
        }
        #[cfg(not(feature = "smart-turn"))]
        {
            false
        }
    }

    pub fn language(&self) -> TurnLanguage {
        self.language
    }

    /// Keep the newest [`SMART_TURN_WINDOW_SAMPLES`] of cleaned 16 kHz mic audio for the next evaluation.
    pub fn push_16k(&mut self, samples: &[f32]) {
        #[cfg(feature = "smart-turn")]
        {
            self.ring.extend(samples.iter().copied());
            while self.ring.len() > SMART_TURN_WINDOW_SAMPLES {
                self.ring.pop_front();
            }
        }
        #[cfg(not(feature = "smart-turn"))]
        let _ = samples;
    }

    /// Score the buffered window. `None` when the feature is off or the model failed; the crate pads a short window
    /// with leading silence, matching Pipecat's "last 8 s" convention.
    pub fn evaluate(&mut self, language: TurnLanguage) -> Option<TurnDecision> {
        #[cfg(feature = "smart-turn")]
        {
            let engine = self.engine.as_ref()?;
            let window: Vec<f32> = self.ring.iter().copied().collect();
            let prediction = engine.predict_16khz(&window).ok()?;
            return Some(evaluate_turn_completion(prediction.probability, 0, language));
        }
        #[cfg(not(feature = "smart-turn"))]
        {
            let _ = language;
            None
        }
    }

    /// Score an explicit PCM window (the async worker's job snapshot) with the injected language.
    pub fn evaluate_pcm(&self, pcm: &[f32], language: TurnLanguage) -> Option<TurnDecision> {
        #[cfg(feature = "smart-turn")]
        {
            let engine = self.engine.as_ref()?;
            let prediction = engine.predict_16khz(pcm).ok()?;
            Some(evaluate_turn_completion(prediction.probability, 0, language))
        }
        #[cfg(not(feature = "smart-turn"))]
        {
            let _ = (pcm, language);
            None
        }
    }

    pub fn reset_turn(&mut self) {
        #[cfg(feature = "smart-turn")]
        self.ring.clear();
    }
}

/// The loaded model. Locked only by `install_shared()` briefly and by the worker for the length of one inference; the
/// audio thread and the caps path never touch it, so a slow debug-build prediction cannot stall a mic callback or a
/// capability report.
#[cfg(feature = "smart-turn")]
static ENGINE: OnceLock<Mutex<Option<voice_vad::SmartTurnV3>>> = OnceLock::new();

/// The newest 8 s ring. Locked only for microseconds by `shared_push_16k`/`shared_ring_snapshot`/`shared_reset_turn`;
/// the worker never holds it during inference (it uses the job's PCM snapshot instead).
#[cfg(feature = "smart-turn")]
static RING: OnceLock<Mutex<VecDeque<f32>>> = OnceLock::new();

/// Lock-free capability flag for the caps path and the push fast path: true only after a successful background install.
#[cfg(feature = "smart-turn")]
static SHARED_AVAILABLE: AtomicBool = AtomicBool::new(false);

#[cfg(feature = "smart-turn")]
fn engine_slot() -> &'static Mutex<Option<voice_vad::SmartTurnV3>> {
    ENGINE.get_or_init(|| Mutex::new(None))
}

#[cfg(feature = "smart-turn")]
fn ring_slot() -> &'static Mutex<VecDeque<f32>> {
    RING.get_or_init(|| Mutex::new(VecDeque::with_capacity(SMART_TURN_WINDOW_SAMPLES)))
}

/// The engine loaded by the helper's background thread, split into the engine proper and the audio ring so a caps
/// query or the audio thread never waits behind an inference.
#[cfg(feature = "smart-turn")]
pub fn install_shared(mut engine: SmartTurnEngine) -> bool {
    let available = engine.is_available();
    let model = engine.engine.take();
    if let Ok(mut slot) = engine_slot().lock() {
        *slot = model;
    }
    SHARED_AVAILABLE.store(available, Ordering::Release);
    // The ring starts empty for the new engine; capacity comes from `ring_slot()`'s initialiser.
    shared_reset_turn();
    available
}

/// True only after a successful background load (the caps line flips `smartTurn` then, via a refreshed caps event).
pub fn shared_available() -> bool {
    #[cfg(feature = "smart-turn")]
    {
        SHARED_AVAILABLE.load(Ordering::Acquire)
    }
    #[cfg(not(feature = "smart-turn"))]
    {
        false
    }
}

/// Feed cleaned 16 kHz audio into the shared 8 s window. Fast-returns before the model loads (zero locks), then only
/// holds the ring lock for the append/drop-oldest.
pub fn shared_push_16k(samples: &[f32]) {
    #[cfg(feature = "smart-turn")]
    {
        if !SHARED_AVAILABLE.load(Ordering::Acquire) {
            return;
        }
        if let Ok(mut ring) = ring_slot().lock() {
            ring.extend(samples.iter().copied());
            while ring.len() > SMART_TURN_WINDOW_SAMPLES {
                ring.pop_front();
            }
        }
    }
    #[cfg(not(feature = "smart-turn"))]
    let _ = samples;
}

/// The speech-segment generation shared with the async worker: bumped when speech starts and claimed when a turn ends,
/// so an inference result computed for an older segment is discarded instead of ending the new one.
#[cfg(feature = "smart-turn")]
static GENERATION: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

#[cfg(feature = "smart-turn")]
pub fn generation() -> u64 {
    GENERATION.load(Ordering::Acquire)
}

#[cfg(feature = "smart-turn")]
pub fn set_generation(generation: u64) {
    GENERATION.store(generation, Ordering::Release);
}

#[cfg(feature = "smart-turn")]
pub fn bump_generation() -> u64 {
    GENERATION.fetch_add(1, Ordering::AcqRel) + 1
}

/// Atomically end the turn only if it is still the one the job was computed for: a successful compare-exchange is the
/// single point that claims the completion (and bumps the generation), so two late worker results or a resumed-speech
/// race cannot both end the same turn.
#[cfg(feature = "smart-turn")]
pub fn claim_turn_completion(expected_generation: u64) -> bool {
    GENERATION
        .compare_exchange(
            expected_generation,
            expected_generation.wrapping_add(1),
            Ordering::AcqRel,
            Ordering::Acquire,
        )
        .is_ok()
}

#[cfg(not(feature = "smart-turn"))]
pub fn generation() -> u64 {
    0
}

#[cfg(not(feature = "smart-turn"))]
pub fn set_generation(_generation: u64) {}

#[cfg(not(feature = "smart-turn"))]
pub fn bump_generation() -> u64 {
    0
}

#[cfg(not(feature = "smart-turn"))]
pub fn claim_turn_completion(_expected_generation: u64) -> bool {
    false
}

/// One snapshot of the shared 8 s ring for an async evaluation (empty while the model is not installed).
pub fn shared_ring_snapshot() -> Vec<f32> {
    #[cfg(feature = "smart-turn")]
    {
        if !SHARED_AVAILABLE.load(Ordering::Acquire) {
            return Vec::new();
        }
        ring_slot().lock().map(|ring| ring.iter().copied().collect()).unwrap_or_default()
    }
    #[cfg(not(feature = "smart-turn"))]
    {
        Vec::new()
    }
}

/// The single Smart Turn worker's job queue. A bounded channel of 2 means the audio thread's `try_send` can never block
/// for long: a slow debug-build inference drops excess checkpoints rather than stalling the mic callback.
#[cfg(feature = "smart-turn")]
static WORKER: OnceLock<std::sync::mpsc::SyncSender<TurnEvalJob>> = OnceLock::new();

/// Run one inference against the installed engine. The engine lock is held for the prediction only: never the ring, and
/// never on the audio thread.
#[cfg(feature = "smart-turn")]
fn predict_with_engine(pcm: &[f32], language: TurnLanguage) -> Option<TurnDecision> {
    let slot = engine_slot().lock().ok()?;
    let engine = slot.as_ref()?;
    let prediction = engine.predict_16khz(pcm).ok()?;
    Some(evaluate_turn_completion(prediction.probability, 0, language))
}

#[cfg(feature = "smart-turn")]
fn start_worker(main_tx: std::sync::mpsc::Sender<crate::Ev>) -> std::sync::mpsc::SyncSender<TurnEvalJob> {
    let (job_tx, job_rx) = std::sync::mpsc::sync_channel::<TurnEvalJob>(2);
    let spawned = std::thread::Builder::new().name("smart-turn-worker".into()).spawn(move || {
        while let Ok(job) = job_rx.recv() {
            if job.generation != generation() {
                continue; // the speaker resumed before the job even started
            }
            let decision = accept_turn_result(&job, generation(), predict_with_engine);
            let Some(decision) = decision else { continue; };
            // The claim IS the generation bump: a stale/late job (speaker resumed, or another result already claimed
            // this turn) fails the compare-exchange and is dropped without touching the ring or the sidecar.
            if !claim_turn_completion(job.generation) {
                continue;
            }
            shared_reset_turn();
            let _ = main_tx.send(crate::Ev::TurnEnd { score: decision.score, silence_ms: job.silence_ms, forced: false });
        }
    });
    if spawned.is_err() {
        // Without a worker the capability is inert; the 2 s cap still ends turns from the audio thread.
        crate::log("smart-turn: worker thread could not start; async evaluations disabled");
    }
    job_tx
}

/// Queue one async evaluation (non-blocking). The worker starts on the first job once the model is loaded.
#[cfg(feature = "smart-turn")]
pub fn submit_turn_eval(job: TurnEvalJob, main_tx: std::sync::mpsc::Sender<crate::Ev>) -> bool {
    let sender = WORKER.get_or_init(|| start_worker(main_tx));
    try_submit(sender, job)
}

#[cfg(not(feature = "smart-turn"))]
pub fn submit_turn_eval(_job: TurnEvalJob, _main_tx: std::sync::mpsc::Sender<crate::Ev>) -> bool {
    false
}

/// Clear the shared 8 s window after a turn ended or a new capture session started. Only the ring lock is touched.
pub fn shared_reset_turn() {
    #[cfg(feature = "smart-turn")]
    if let Ok(mut ring) = ring_slot().lock() {
        ring.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bengali_needs_the_higher_threshold() {
        let decision = evaluate_turn_completion(0.60, 300, TurnLanguage::Bengali);
        assert_eq!(decision.complete, false, "0.60 is below the Bengali 0.70 threshold");
        assert_eq!(decision.forced_by_cap, false);
    }

    #[test]
    fn english_uses_the_lower_threshold() {
        let decision = evaluate_turn_completion(0.60, 300, TurnLanguage::English);
        assert_eq!(decision.complete, true, "0.60 clears the English 0.50 threshold");
    }

    #[test]
    fn the_silence_cap_forces_completion() {
        let decision = evaluate_turn_completion(0.10, TURN_COMPLETION_MAX_SILENCE_MS, TurnLanguage::Bengali);
        assert_eq!(decision.complete, true, "the 2 s cap completes a low-confidence Bengali turn");
        assert_eq!(decision.forced_by_cap, true);
        assert_eq!(decision.score, 0.10);
        assert_eq!(decision.silence_ms, TURN_COMPLETION_MAX_SILENCE_MS);
    }

    #[test]
    fn the_engine_is_not_advertised_without_a_loaded_model() {
        // With the feature on the engine's loader would download the official weights; that path is the ignored
        // `smart_turn_weights_load_and_predict_silence` test, so only the feature-off shell is checked here.
        #[cfg(not(feature = "smart-turn"))]
        {
            let mut engine = SmartTurnEngine::load(Path::new(""), TurnLanguage::Bengali);
            assert!(!engine.is_available(), "no feature: never available");
            assert!(engine.evaluate(TurnLanguage::English).is_none(), "no model: nothing to evaluate");
            assert_eq!(engine.language(), TurnLanguage::Bengali);
            engine.reset_turn();
        }
        assert_eq!(SMART_TURN_WINDOW_SAMPLES, 128_000);
        assert_eq!(TurnLanguage::from_setting("EN"), TurnLanguage::English);
        assert_eq!(TurnLanguage::from_setting(""), TurnLanguage::Bengali);
    }

    /// The 32 MB official weights download to the HuggingFace cache on first run, then load on CPU and score 1 s of
    /// silence. Ignored by default because it needs network on a fresh cache; run with `--ignored`.
    #[cfg(feature = "smart-turn")]
    #[test]
    #[ignore]
    fn smart_turn_weights_load_and_predict_silence() {
        let mut engine = SmartTurnEngine::load(Path::new(""), TurnLanguage::English);
        assert!(engine.is_available(), "Smart Turn v3.2 weights load (download is authorized)");
        engine.push_16k(&vec![0.0; 16_000]);
        let decision = engine.evaluate(TurnLanguage::English).expect("a prediction from 1 s of silence");
        assert!((0.0..=1.0).contains(&decision.score), "probability is in [0,1]: {}", decision.score);
    }

    /// Every checkpoint gets exactly one decision opportunity, then the 2 s cap fires once and nothing follows. An idle
    /// room (silence before any speech) never produces a decision.
    #[test]
    fn checkpoints_fire_at_200_600_1100_and_the_cap_at_2000() {
        let mut idle = TurnTracker::new();
        for _ in 0..300 {
            assert!(idle.on_silence_frame(10).is_none(), "silence before any speech must never evaluate a turn");
        }
        let mut tracker = TurnTracker::new();
        tracker.on_speech();
        let mut events = Vec::new();
        for _ in 0..260 {
            if let Some((_, silence_ms, forced)) = tracker.on_silence_frame(10) {
                events.push((silence_ms, forced));
            }
        }
        assert_eq!(events, vec![(200, false), (600, false), (1100, false), (2000, true)]);
        assert!(tracker.is_finished(), "the cap ends the turn");
        assert!(tracker.on_silence_frame(10).is_none(), "no more decisions after the turn ended");
    }

    /// A low 200 ms score is not final: the 600 ms checkpoint can still end the turn once the model is confident.
    #[test]
    fn a_below_threshold_200ms_score_allows_a_later_checkpoint_to_end_the_turn() {
        let mut tracker = TurnTracker::new();
        tracker.on_speech();
        let mut results = Vec::new();
        // 200 ms: score 0.40, below the Bengali 0.70 threshold.
        let (gen, silence_ms, forced) = tracker.on_silence_frame(200).expect("first checkpoint");
        assert!(!forced);
        let job = TurnEvalJob { generation: gen, silence_ms, lang: TurnLanguage::Bengali, pcm_16k: vec![0.0; 1600] };
        let low = accept_turn_result(&job, gen, |_, lang| Some(evaluate_turn_completion(0.40, 0, lang)));
        assert!(low.is_none(), "0.40 must not end a Bengali turn at 200 ms");
        // 400 more ms (600 ms checkpoint): score 0.85 -> the turn ends.
        let (gen2, silence_ms2, forced2) = tracker.on_silence_frame(400).expect("second checkpoint");
        assert!(!forced2);
        assert_eq!(silence_ms2, 600);
        let job2 = TurnEvalJob { generation: gen2, silence_ms: silence_ms2, lang: TurnLanguage::Bengali, pcm_16k: vec![0.0; 4800] };
        let high = accept_turn_result(&job2, gen2, |_, lang| Some(evaluate_turn_completion(0.85, 0, lang)))
            .expect("a confident 600 ms checkpoint ends the turn");
        results.push((silence_ms2, high.score));
        tracker.on_turn_complete();
        assert_eq!(results, vec![(600, 0.85)]);
        assert!(tracker.is_finished());
    }

    /// Filling the bounded queue must never block the caller (audio thread): the third job is simply dropped.
    #[test]
    fn try_send_never_blocks_when_the_queue_is_full() {
        let (tx, _rx) = std::sync::mpsc::sync_channel::<TurnEvalJob>(2);
        let job = || TurnEvalJob { generation: 1, silence_ms: 600, lang: TurnLanguage::Bengali, pcm_16k: vec![0.0; 160] };
        assert!(try_submit(&tx, job()));
        assert!(try_submit(&tx, job()));
        let started = std::time::Instant::now();
        assert!(!try_submit(&tx, job()), "a full queue drops the checkpoint instead of blocking");
        assert!(started.elapsed() < std::time::Duration::from_millis(50), "try_send must return immediately");
    }

    /// Results from a speech segment that already ended are discarded, and only complete verdicts are accepted.
    #[test]
    fn stale_generation_results_are_discarded() {
        let job = TurnEvalJob { generation: 3, silence_ms: 600, lang: TurnLanguage::English, pcm_16k: vec![0.0; 160] };
        assert!(accept_turn_result(&job, 4, |_, _| None).is_none(), "a stale generation is dropped before inference");
        let stale = accept_turn_result(&job, 3, |_, lang| {
            let _ = lang;
            Some(evaluate_turn_completion(0.9, 0, TurnLanguage::English))
        });
        assert!(stale.is_some(), "the current generation is accepted");
        assert!(accept_turn_result(&job, 3, |_, lang| Some(evaluate_turn_completion(0.1, 0, lang))).is_none(),
            "an incomplete verdict never ends the turn");
    }

    /// Lock ordering: holding the ENGINE lock (an inference in the worker) must never block the ring operations or the
    /// lock-free caps query — those are the only things the audio thread and a caps query touch.
    #[cfg(feature = "smart-turn")]
    #[test]
    fn ring_operations_do_not_block_while_engine_lock_is_held() {
        let _ = ring_slot(); // initialise both statics before the measured window
        let engine_guard = engine_slot().lock().unwrap();
        SHARED_AVAILABLE.store(true, Ordering::Release);
        shared_reset_turn();
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let started = std::time::Instant::now();
        std::thread::spawn(move || {
            shared_push_16k(&[0.01; 160]);
            assert_eq!(shared_ring_snapshot().len(), 160, "the snapshot sees the pushed frame");
            shared_reset_turn();
            assert!(shared_available(), "the caps query answers from the atomic flag");
            let _ = done_tx.send(());
        });
        done_rx
            .recv_timeout(std::time::Duration::from_millis(250))
            .expect("ring/caps operations blocked on the engine lock");
        let elapsed = started.elapsed();
        assert!(elapsed < std::time::Duration::from_millis(50), "ring/caps operations took {elapsed:?} with ENGINE held");
        drop(engine_guard);
        SHARED_AVAILABLE.store(false, Ordering::Release);
        shared_reset_turn();
    }

    /// The completion claim is the atomic turn-end point: one winner, no generation change for duplicates or stale jobs.
    #[cfg(feature = "smart-turn")]
    #[test]
    fn claim_turn_completion_is_atomic_and_rejects_stale_generation() {
        set_generation(7);
        assert!(claim_turn_completion(7), "the first claim for the current generation wins");
        assert_eq!(generation(), 8, "the successful claim is the generation bump");
        assert!(!claim_turn_completion(7), "a duplicate claim for the same generation loses");
        assert_eq!(generation(), 8, "a rejected duplicate does not mutate the generation");
        assert!(!claim_turn_completion(6), "a stale generation loses");
        assert_eq!(generation(), 8, "a rejected stale claim does not mutate the generation");
        set_generation(1); // leave the shared counter at its fresh-turn value for the rest of the suite
    }
}



