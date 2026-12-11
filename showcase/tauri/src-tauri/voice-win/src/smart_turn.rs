//! Pipecat Smart Turn v3.2 (INT8 ONNX) turn-completion hook for the full-duplex call, feature-gated as `smart-turn`.
//!
//! The pure decision helper below is exact and Bengali-calibrated (0.70 Bengali, 0.50 English, 2 s silence hard cap,
//! evaluated over the last 8 s of audio). The ONNX inference that would produce the score is the remaining step: until
//! it is integrated the engine never advertises itself to the sidecar (`INFERENCE_INTEGRATED` stays false), so Node
//! keeps its safe debounced Silero fallback instead of trusting a model that is not actually run.
//!
//! The whole module is scaffolding until that inference round: its public API is exercised by the tests and the helper
//! only reads the engine's availability, so dead-code warnings would be noise here.
#![allow(dead_code)]
use std::path::Path;

/// Completion threshold for English speech (Smart Turn v3.2 turn-completion probability).
pub const SMART_TURN_THRESHOLD_EN: f32 = 0.50;
/// Completion threshold for Bengali speech: higher, because Bengali/Banglish speakers pause mid-sentence.
pub const SMART_TURN_THRESHOLD_BN: f32 = 0.70;
/// Never hold a turn open longer than this, whatever the score says.
pub const TURN_COMPLETION_MAX_SILENCE_MS: u64 = 2000;
/// Evaluation window: the last 8 s of 16 kHz audio.
pub const SMART_TURN_WINDOW_SAMPLES: usize = 16000 * 8;
/// The INT8 weights, next to the speech model and `silero_vad.onnx` in the voice model folder.
pub const SMART_TURN_MODEL_FILE: &str = "smart-turn-v3.2-int8.onnx";
/// Real ONNX inference is not integrated yet: never advertise `smartTurn` to the sidecar until it is (a future round
/// flips this after wiring `ort` inference and validating it on real calls).
pub const INFERENCE_INTEGRATED: bool = false;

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
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct TurnDecision {
    pub complete: bool,
    pub score: f32,
    pub silence_ms: u64,
    pub forced_by_cap: bool,
}

/// Pure turn-completion decision: complete when the score clears the language threshold, or when the silence cap is
/// reached (so a hesitant speaker is never held open forever). Exact so it can be tested without ONNX.
pub fn evaluate_turn_completion(score: f32, silence_ms: u64, language: TurnLanguage) -> TurnDecision {
    let forced_by_cap = silence_ms >= TURN_COMPLETION_MAX_SILENCE_MS;
    TurnDecision {
        complete: forced_by_cap || score >= language.threshold(),
        score,
        silence_ms,
        forced_by_cap,
    }
}

pub struct SmartTurnEngine {
    available: bool,
    language: TurnLanguage,
}

impl SmartTurnEngine {
    /// Available only when the `smart-turn` feature is compiled in AND the INT8 weights exist. Even then the helper
    /// reports `smartTurn: false` until inference is integrated (see [`INFERENCE_INTEGRATED`]).
    pub fn load(model_path: &Path, language: TurnLanguage) -> Self {
        Self { available: cfg!(feature = "smart-turn") && model_path.is_file(), language }
    }

    pub fn is_available(&self) -> bool {
        self.available
    }

    pub fn language(&self) -> TurnLanguage {
        self.language
    }
}

// The ONNX session (Pipecat Smart Turn v3.2 INT8 through the `ort` runtime) would be built here: feed the last
// SMART_TURN_WINDOW_SAMPLES of 16 kHz PCM, get the completion probability, then call evaluate_turn_completion. The
// remaining step is inference: the helper therefore emits no `turn_end` yet and advertises `smartTurn: false`.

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
    fn the_engine_is_not_advertised_before_inference_exists() {
        let engine = SmartTurnEngine::load(Path::new("/definitely/not/here/smart-turn-v3.2-int8.onnx"), TurnLanguage::Bengali);
        assert!(!engine.is_available(), "no weights and/or no feature: not available");
        assert_eq!(engine.language(), TurnLanguage::Bengali);
        assert_eq!(INFERENCE_INTEGRATED, false);
        assert_eq!(SMART_TURN_WINDOW_SAMPLES, 128_000);
    }
}
