//! DeepFilterNet3 denoising hook for the full-duplex call (feature `dfn3`).
//!
//! The model is optional: with the `dfn3` feature compiled in and `<voice model dir>/deepfilternet3.onnx` on disk the
//! engine reports itself available (inference itself runs through the passthrough hook below); without the feature or
//! the weights a mic frame is returned unchanged and the caller emits exactly one info line at startup. This library
//! never prints: the helper owns the JSON-line protocol and says its piece once, when it starts.
use std::path::Path;

/// The ONNX weights, next to the speech model and `silero_vad.onnx` in the voice model folder.
pub const DFN3_MODEL_FILE: &str = "deepfilternet3.onnx";
/// One-time startup notice when the feature is compiled in but the weights are not on disk.
pub const DFN3_MISSING_MSG: &str = "dfn3 weights not found; passthrough active";

pub struct Denoiser {
    available: bool,
}

impl Denoiser {
    /// Available only when the `dfn3` feature is compiled in AND the weights exist; otherwise a silent passthrough.
    pub fn load(model_path: &Path) -> Self {
        Self { available: cfg!(feature = "dfn3") && model_path.is_file() }
    }

    pub fn is_available(&self) -> bool {
        self.available
    }

    /// Denoise one 10 ms frame. The ONNX session hook lives here; until it is wired it is a passthrough, so a missing
    /// model can never hurt the audio path.
    #[allow(dead_code)] // the live capture loop calls this once denoising inference is wired
    pub fn process(&mut self, frame: &[f32]) -> Vec<f32> {
        // ONNX inference hook (DeepFilterNet3 weights through the `ort` runtime) lives here; passthrough for now.
        frame.to_vec()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_missing_or_disabled_model_is_a_passthrough() {
        let mut denoiser = Denoiser::load(Path::new("/definitely/not/here/deepfilternet3.onnx"));
        assert!(!denoiser.is_available(), "no weights on disk: not available");
        let frame: Vec<f32> = (0..160).map(|i| (i as f32 * 0.1).sin()).collect();
        assert_eq!(denoiser.process(&frame), frame, "without weights the frame is unchanged");
        assert_eq!(DFN3_MISSING_MSG, "dfn3 weights not found; passthrough active");
    }
}
