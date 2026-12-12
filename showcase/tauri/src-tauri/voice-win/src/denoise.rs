//! DeepFilterNet3 denoising for the full-duplex call (feature `dfn3`).
//!
//! The official model is embedded in the `deep-filter-rt` crate (pure-Rust tract inference, no ONNX Runtime file and no
//! network), operating at 48 kHz in 10 ms frames (480 samples/channel). The stream here is 16 kHz mono, so this module
//! owns the 16k→48k→16k resampler and the model's look-ahead delay: frames go in at 16 kHz, the same count comes out,
//! delayed by the model's own ~30 ms. When the feature is off or the embedded model cannot be built the frame is
//! passed through unchanged (zero overhead beyond the copy), so audio can never be lost to the denoiser.
//!
//! The helper (main.rs) prints exactly one startup info line if the feature is compiled in but the model cannot be
//! built; this library never prints.
//!
//! Feature-off builds only need the passthrough shell, so its feature-only items are allowed to be unused there.
#![allow(dead_code)]
#[cfg(feature = "dfn3")]
use std::collections::VecDeque;
use std::path::Path;

/// One-time notice when the `dfn3` feature is compiled in but the embedded model cannot be built.
pub const DFN3_UNAVAILABLE_MSG: &str = "dfn3 model could not be built; passthrough active";

pub struct Denoiser {
    #[cfg(feature = "dfn3")]
    inner: Option<DfnStream>,
}

impl Denoiser {
    /// Build the embedded DeepFilterNet3 model. `_model_dir` is kept for the caller's convenience: the model is
    /// embedded in the crate, so no weights file is needed on disk.
    pub fn load(_model_dir: &Path) -> Self {
        #[cfg(feature = "dfn3")]
        {
            // `DfTract::default()` panics if the embedded model cannot be built; degrade to passthrough instead.
            let built = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| deep_filter_rt::tract::DfTract::default())).ok();
            Self { inner: built.and_then(DfnStream::new) }
        }
        #[cfg(not(feature = "dfn3"))]
        {
            Self {}
        }
    }

    pub fn is_available(&self) -> bool {
        #[cfg(feature = "dfn3")]
        {
            self.inner.is_some()
        }
        #[cfg(not(feature = "dfn3"))]
        {
            false
        }
    }

    /// Denoise one 16 kHz frame. Returns the same number of samples (the model's look-ahead is carried in the stream's
    /// output queue, so the call site keeps a constant frame size); passthrough when the feature is off/unavailable.
    pub fn process(&mut self, frame: &[f32]) -> Vec<f32> {
        #[cfg(feature = "dfn3")]
        if let Some(inner) = self.inner.as_mut() {
            return inner.process(frame);
        }
        frame.to_vec()
    }

    pub fn reset(&mut self) {
        #[cfg(feature = "dfn3")]
        if let Some(inner) = self.inner.as_mut() {
            inner.reset();
        }
    }
}

/// 16 kHz → 48 kHz upsample ×3 (linear between consecutive samples; a speech-band approximation that keeps the model's
/// 48 kHz contract without another crate).
#[cfg(feature = "dfn3")]
#[derive(Default)]
struct Up3 {
    last: f32,
}

#[cfg(feature = "dfn3")]
impl Up3 {
    fn push(&mut self, frame: &[f32], out: &mut Vec<f32>) {
        let mut prev = self.last;
        for &sample in frame {
            out.push(prev);
            out.push(prev + (sample - prev) / 3.0);
            out.push(prev + 2.0 * (sample - prev) / 3.0);
            prev = sample;
        }
        self.last = prev;
    }

    fn reset(&mut self) {
        self.last = 0.0;
    }
}

/// One streaming DeepFilterNet3 pass at 48 kHz, wrapped around the model: 480-sample frames, enhanced output queued,
/// then decimated ×3 back to 16 kHz (averaging each three samples).
#[cfg(feature = "dfn3")]
struct DfnStream {
    df: deep_filter_rt::tract::DfTract,
    up: Up3,
    in48: Vec<f32>,
    out48: VecDeque<f32>,
    pending16: VecDeque<f32>,
}

#[cfg(feature = "dfn3")]
impl DfnStream {
    fn new(df: deep_filter_rt::tract::DfTract) -> Option<Self> {
        if df.ch == 0 || df.hop_size == 0 {
            return None;
        }
        Some(Self { df, up: Up3::default(), in48: Vec::new(), out48: VecDeque::new(), pending16: VecDeque::new() })
    }

    fn process(&mut self, frame: &[f32]) -> Vec<f32> {
        self.up.push(frame, &mut self.in48);
        let hop = self.df.hop_size;
        while self.in48.len() >= hop {
            let noisy_frame: Vec<f32> = self.in48.drain(..hop).collect();
            let ch = self.df.ch;
            let mut noisy = ndarray::Array2::<f32>::zeros((ch, hop));
            for (c, chunk) in noisy_frame.chunks(hop).enumerate().take(ch) {
                for (j, &value) in chunk.iter().enumerate() {
                    noisy[[c, j]] = value;
                }
            }
            let mut enhanced = ndarray::Array2::<f32>::zeros((ch, hop));
            let enhanced_ok = self.df.process(noisy.view(), enhanced.view_mut()).is_ok();
            for j in 0..hop {
                let value = if enhanced_ok { enhanced[[0, j]] } else { noisy[[0, j]] };
                self.out48.push_back(value);
            }
        }
        // 48 kHz → 16 kHz in the same phase every time (three samples per output sample).
        while self.out48.len() >= 3 {
            let a = self.out48.pop_front().unwrap_or(0.0);
            let b = self.out48.pop_front().unwrap_or(0.0);
            let c = self.out48.pop_front().unwrap_or(0.0);
            self.pending16.push_back((a + b + c) / 3.0);
        }
        // The model's look-ahead is carried here: early frames return silence, later frames return the enhanced audio
        // one-to-one with the input frame size.
        (0..frame.len()).map(|_| self.pending16.pop_front().unwrap_or(0.0)).collect()
    }

    fn reset(&mut self) {
        self.up.reset();
        self.in48.clear();
        self.out48.clear();
        self.pending16.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn without_the_feature_or_weights_a_frame_is_unchanged() {
        let mut denoiser = Denoiser::load(Path::new(""));
        assert_eq!(denoiser.is_available(), cfg!(feature = "dfn3"), "available only with the feature");
        let frame: Vec<f32> = (0..160).map(|i| (i as f32 * 0.1).sin()).collect();
        let out = denoiser.process(&frame);
        assert_eq!(out.len(), frame.len(), "the frame size is preserved");
        if !cfg!(feature = "dfn3") {
            assert_eq!(out, frame, "without dfn3 the frame is a passthrough");
        }
        assert!(out.iter().all(|v| v.is_finite()));
    }

    /// Feature smoke test: the embedded model builds and one 10 ms frame of zeroes stays finite.
    #[cfg(feature = "dfn3")]
    #[test]
    fn dfn3_embedded_model_builds_and_processes_a_silent_frame() {
        let mut denoiser = Denoiser::load(Path::new(""));
        assert!(denoiser.is_available(), "the embedded DeepFilterNet3 model builds");
        let out = denoiser.process(&[0.0; 160]);
        assert_eq!(out.len(), 160);
        assert!(out.iter().all(|v| v.is_finite()), "denoised output stays finite");
        denoiser.reset();
    }
}

