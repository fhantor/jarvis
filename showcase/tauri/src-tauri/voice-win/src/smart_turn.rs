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
use std::sync::atomic::{AtomicU8, Ordering};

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

    pub fn reset_turn(&mut self) {
        #[cfg(feature = "smart-turn")]
        self.ring.clear();
    }
}

#[cfg(feature = "smart-turn")]
static SHARED: OnceLock<Mutex<Option<SmartTurnEngine>>> = OnceLock::new();

#[cfg(feature = "smart-turn")]
fn shared() -> &'static Mutex<Option<SmartTurnEngine>> {
    SHARED.get_or_init(|| Mutex::new(None))
}

/// The engine loaded by the helper's background thread, shared with the audio capture threads.
#[cfg(feature = "smart-turn")]
pub fn install_shared(engine: SmartTurnEngine) -> bool {
    let available = engine.is_available();
    if let Ok(mut slot) = shared().lock() {
        *slot = Some(engine);
    }
    available
}

/// True only after a successful background load (the caps line flips `smartTurn` then, via a refreshed caps event).
pub fn shared_available() -> bool {
    #[cfg(feature = "smart-turn")]
    {
        shared().lock().map(|slot| slot.as_ref().is_some_and(SmartTurnEngine::is_available)).unwrap_or(false)
    }
    #[cfg(not(feature = "smart-turn"))]
    {
        false
    }
}

/// Feed cleaned 16 kHz audio into the shared engine's 8 s window (no-op when it is not loaded).
pub fn shared_push_16k(samples: &[f32]) {
    #[cfg(feature = "smart-turn")]
    if let Ok(mut slot) = shared().lock() {
        if let Some(engine) = slot.as_mut() {
            engine.push_16k(samples);
        }
    }
    #[cfg(not(feature = "smart-turn"))]
    let _ = samples;
}

/// Score the shared engine's window with the current turn-end language (no-op when it is not loaded).
pub fn shared_evaluate() -> Option<TurnDecision> {
    #[cfg(feature = "smart-turn")]
    {
        let mut slot = shared().lock().ok()?;
        let engine = slot.as_mut()?;
        engine.evaluate(language())
    }
    #[cfg(not(feature = "smart-turn"))]
    {
        None
    }
}

/// Clear the shared 8 s window after a turn ended or a new speech started.
pub fn shared_reset_turn() {
    #[cfg(feature = "smart-turn")]
    if let Ok(mut slot) = shared().lock() {
        if let Some(engine) = slot.as_mut() {
            engine.reset_turn();
        }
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
}


