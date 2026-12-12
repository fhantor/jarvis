// Voice helper for Jarvis on Windows and Linux: the twin of voice/main.swift, with the same JSON lines in and out.
// Watches the talk chord (GetAsyncKeyState on Windows, the X server on Linux X11 sessions; neither needs a
// permission), records the default microphone and
// transcribes on this PC with NVIDIA Parakeet TDT 0.6B v3 (int8 ONNX via parakeet-rs). Parakeet isn't a
// streaming model, so live text comes from re-reading the take about once a second.
// Hold the chord = push-to-talk (release sends). Quick tap = hands-free (ends on a pause or another tap).
// While the chord is held, moving the cursor round something circles it (ink.rs); the circled area goes out with
// what was said, as on macOS (Windows only). On Wayland no app can watch the keyboard, so there {"cmd":"toggle"}
// (sent for `jarvis --talk`, which people bind to a key) starts a take, and sends it when it comes again or on a
// pause. With the wake word on, the mic stays open between takes and each thing said is read once, on this PC, for
// "Hey Jarvis" (wake.rs); hearing it starts a hands-free take. Exits when stdin closes.
//
// jarvis-voice --model <dir> [--chord control,option]   normal use (Jarvis starts it)
// jarvis-voice --perms                                   prints {"type":"perms","mic":…}
// jarvis-voice --devices                                 prints {"type":"devices",…}: every mic, the default, formats
// jarvis-voice --model <dir> --transcribe <wav>          dev: transcribe a file and exit
// jarvis-voice --model <dir> --test-audio <wav>          dev: a file stands in for the mic ({"cmd":"listen"} starts)
// jarvis-voice --model <dir> --test-audio <wav> --wake   dev: the same with the wake word on, so "Hey Jarvis" starts
//                                                         a take (tests/wake_e2e.rs runs it on a spoken recording)

mod aec;
mod audio;
mod denoise;
mod hotkeys;
mod ink;
mod keys;
mod smart_turn;
mod vad;
mod wake;

use audio::{MicError, Sink, Source};
use hotkeys::platform::Engine as HotkeyEngine;
use hotkeys::{HotkeyEvent, HotkeysConfig, Slot};
use parakeet_rs::{ExecutionConfig, ParakeetTDT, Transcriber};
use serde_json::{json, Value};
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

pub const RATE: u32 = 16_000;

pub fn emit(v: Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{v}");
    let _ = out.flush();
}

pub fn f32_to_pcm16_le(samples: &[f32]) -> Vec<u8> {
    let mut out = Vec::with_capacity(samples.len() * 2);
    for &s in samples {
        let clamped = s.clamp(-1.0, 1.0);
        let v = (clamped * 32767.0).round() as i16;
        out.extend_from_slice(&v.to_le_bytes());
    }
    out
}

pub fn base64_encode(bytes: &[u8]) -> String {
    const TBL: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as usize;
        let b1 = if chunk.len() > 1 { chunk[1] as usize } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as usize } else { 0 };
        out.push(TBL[b0 >> 2] as char);
        out.push(TBL[((b0 & 0x03) << 4) | (b1 >> 4)] as char);
        out.push(if chunk.len() > 1 { TBL[((b1 & 0x0f) << 2) | (b2 >> 6)] as char } else { '=' });
        out.push(if chunk.len() > 2 { TBL[b2 & 0x3f] as char } else { '=' });
    }
    out
}

pub fn log(s: &str) {
    eprintln!("[voice] {s}");
}

/// Portable headphone detection for the render endpoint (cpal's friendly device name, no new crates): with headphones
/// there is no acoustic echo path, so AEC3 is bypassed and the WASAPI loopback can idle.
fn render_headphones() -> bool {
    audio::default_output_name().is_some_and(|name| aec::looks_like_headphones(&name))
}

/// Loopback decision for AEC: start it only for an AEC stream whose render endpoint is speakers, stop it when AEC is off
/// or the render endpoint is headphones, and leave it alone when it is already in the right state (or unavailable on
/// this platform). Pure so the three transitions can be tested without touching WASAPI.
fn loopback_action(aec: bool, headphones: bool, active: bool) -> Option<bool> {
    if aec && !headphones && !active {
        Some(true)
    } else if (!aec || headphones) && active {
        Some(false)
    } else {
        None
    }
}

/// Live PCM IPC chunk: 60 ms at 16 kHz. Batching this much cuts the JSON/base64 IPC rate from ~31-50/s to ~16/s with no
/// audible latency, because a speech-end flush drains the tail immediately.
const LIVE_PCM_CHUNK_SAMPLES: usize = 960;

/// Take one IPC chunk from the live buffer and its RMS (0..=1). `None` until a full chunk is buffered, unless `force`
/// drains whatever tail is left (speech ended, turn_end, call end).
fn take_live_pcm_chunk(buf: &mut Vec<f32>, force: bool) -> Option<(Vec<f32>, f32)> {
    if buf.len() < LIVE_PCM_CHUNK_SAMPLES && !(force && !buf.is_empty()) {
        return None;
    }
    if buf.is_empty() {
        return None;
    }
    let samples = std::mem::take(buf);
    let rms = (samples.iter().map(|s| s * s).sum::<f32>() / samples.len() as f32).sqrt().clamp(0.0, 1.0);
    Some((samples, rms))
}

/// The error the app shows when the microphone can't be used; `reason` picks what Jarvis says.
fn mic_error(e: &MicError) -> Value {
    json!({ "type": "error", "code": "no_input", "reason": e.reason, "message": e.detail })
}

pub enum Ev {
    Cmd(Value),
    StdinClosed,
    Level(f64),
    AudioFailed(MicError),
    Text { take: u64, text: String, last: bool, wake: bool },
    EngineFailed(String),
    /// The app reports what full-duplex processing is actually active (never a crash on headless machines).
    /// `aec3` is a capability flag: a call asked for it and the feature was compiled in (the echo cancellation that
    /// ships is still the pure-Rust pipeline); `dfn3`/`smart_turn` are true only with their feature compiled in, their
    /// weights on disk and their engine available. `smart_turn` stays false until ONNX inference is integrated.
    AudioCaps { aec: bool, loopback: bool, vad: bool, vad_onnx: bool, aec3: bool, dfn3: bool, smart_turn: bool },
    /// A running WASAPI loopback capture died on its own: the previously reported caps are now stale.
    LoopbackStopped,
    /// A VAD state transition from the mic stream.
    Vad { speech: bool, prob: f64 },
    /// Smart Turn's end-of-turn verdict from the full-duplex chain (already past its 200 ms debounce and 2 s cap).
    TurnEnd { score: f32, silence_ms: u64, forced: bool },
    /// A full-duplex engine loaded in the background: re-emit caps so the sidecar sees the new truth.
    CapsRefresh,
    /// A one-time startup note for the app log (a compiled feature whose model could not be built, etc.).
    Info(String),
    /// A registered global hotkey fired; `slot` is the slot name the sidecar expects.
    Hotkey { slot: Slot, pressed: bool },
    /// Explicit global abort (also emitted as a hotkey line by `hotkey_events`).
    Abort,
}

/// The final transcript line. A wake-word take carries the marker the sidecar uses to tell its ambient gate
/// the answer was requested by the phrase, not by random speech in the room.
fn final_message(text: String, area: Option<Value>, via_wake: bool) -> Value {
    let mut msg = json!({ "type": "final", "text": text });
    if via_wake {
        msg["wake"] = json!(true);
        msg["via"] = json!("wake");
    }
    if let Some(a) = area {
        msg["area"] = a;
    }
    msg
}

fn audio_take_message(pcm_b64: String, area: Option<Value>, via_wake: bool) -> Value {
    let mut msg = json!({ "type": "audio_take", "pcm": pcm_b64, "rate": RATE });
    if via_wake {
        msg["wake"] = json!(true);
        msg["via"] = json!("wake");
    }
    if let Some(a) = area {
        msg["area"] = a;
    }
    msg
}

/// JSON lines emitted for a hotkey. Abort gets its own event in the same breath, before anything else can
/// happen, so the sidecar can cancel an in-flight answer immediately.
fn hotkey_events(slot: &str, pressed: bool) -> Vec<Value> {
    let mut out = vec![json!({ "type": "hotkey", "slot": slot, "pressed": pressed })];
    if pressed && slot == Slot::Abort.as_str() {
        out.push(json!({ "type": "abort" }));
    }
    out
}

// ---------- transcription (its own thread: loading and reading never stall the hotkey loop) ----------

struct Job {
    take: u64,
    audio: Vec<f32>,
    last: bool,
    /// A read of something said while listening for the wake phrase.
    wake: bool,
}

fn model_present(dir: &Path) -> bool {
    dir.join("vocab.txt").is_file() && dir.join("encoder-model.int8.onnx").is_file() && dir.join("decoder_joint-model.int8.onnx").is_file()
}

fn load_model(dir: &Path) -> Result<ParakeetTDT, String> {
    // Half the cores: quick enough to read a minute of speech in a second or two, without starving the PC.
    let threads = thread::available_parallelism().map(|n| n.get() / 2).unwrap_or(2).clamp(1, 8);
    let t0 = Instant::now();
    let env = parakeet_rs::ort::init().with_name("jarvis-voice").build().map_err(|e| e.to_string())?;
    let config = ExecutionConfig::new().with_environment(env).with_intra_threads(threads);
    let mut asr = ParakeetTDT::from_pretrained(dir, Some(config)).map_err(|e| e.to_string())?;
    // One short warm-up run, so the first real request doesn't pay for ONNX Runtime's setup.
    let _ = asr.transcribe_samples(vec![0.0; RATE as usize / 2], RATE, 1, None);
    log(&format!("model ready in {:.1}s ({threads} threads)", t0.elapsed().as_secs_f64()));
    Ok(asr)
}

fn transcribe(asr: &mut ParakeetTDT, audio: Vec<f32>) -> String {
    if audio.len() < RATE as usize / 5 {
        return String::new();
    }
    match asr.transcribe_samples(audio, RATE, 1, None) {
        Ok(r) => r.text.split_whitespace().collect::<Vec<_>>().join(" "),
        Err(e) => {
            log(&format!("transcribe: {e}"));
            String::new()
        }
    }
}

fn spawn_engine(dir: PathBuf, tx: Sender<Ev>) -> (Sender<Job>, thread::JoinHandle<()>) {
    let (jtx, jrx) = mpsc::channel::<Job>();
    let handle = thread::spawn(move || {
        let mut asr = match load_model(&dir) {
            Ok(a) => a,
            Err(e) => {
                log(&format!("model failed to load: {e}"));
                let _ = tx.send(Ev::EngineFailed(e));
                return;
            }
        };
        while let Ok(first) = jrx.recv() {
            // Only the newest live read matters; a closing read always runs.
            let mut jobs = vec![first];
            jobs.extend(jrx.try_iter());
            let job = match jobs.iter().rposition(|j| j.last) {
                Some(i) => jobs.swap_remove(i),
                None => jobs.pop().expect("at least one job"),
            };
            let text = transcribe(&mut asr, job.audio);
            if tx.send(Ev::Text { take: job.take, text, last: job.last, wake: job.wake }).is_err() {
                return;
            }
        }
    });
    (jtx, handle)
}

// ---------- the talk session (port of the Voice class in voice/main.swift) ----------

#[derive(Clone, Copy, PartialEq, Debug)]
enum Phase {
    Idle,
    // Listening quietly for the wake phrase (nothing shown); hearing it turns into a hands-free take.
    Wake,
    Armed,
    Holding,
    HandsFree,
    Finishing,
}

const TAP_LIMIT: f64 = 0.25;
// A release must last this long to count, so one glitchy frame of key state can't end a session.
const RELEASE_DEBOUNCE: f64 = 0.09;
const PAUSE_ENDS: f64 = 1.5;
const MAX_SESSION: f64 = 60.0;
// A tap-started hands-free session stays on until a second tap, but not forever: the mic is open.
const HANDS_FREE_MAX: f64 = 120.0;
// Keep the mic open a moment after release so a word said while letting go isn't clipped.
const TAIL: f64 = 0.3;
const FINAL_TIMEOUT: f64 = 30.0;
const READ_EVERY: f64 = 0.8;
// Parakeet makes up words ("Thank you.") from silence, so a take is only read once the mic heard a voice:
// about -49 dBFS, above room noise and below quiet speech.
const SPEECH_LEVEL: f64 = 0.15;
// Hands-free, a take also ends once this much more sound came in without new words: steady noise or a voice in the
// background can keep the level up, but it doesn't keep adding to what was said (#64).
const STALE_ENDS: f64 = 4.0;
// Wake listening keeps this much sound while nobody talks, and starts what's said this far before the voice was heard.
const WAKE_KEEP: f64 = 0.5;
const WAKE_PREROLL: f64 = 0.3;
// Something said is read once for the phrase: at its first pause, or this long after it started (the phrase has to
// come first, so a longer read wouldn't find it anyway).
const WAKE_PAUSE: f64 = 0.7;
const WAKE_LONGEST: f64 = 2.5;
const WAKE_COOLDOWN: f64 = 2.0;

/// The room's steady noise on the level scale, so background noise (a fan, a TV, a busy room) doesn't count as talking
/// and keep a hands-free take open (#64). It starts at the take's first reading, falls almost at once to a quieter
/// level and rises slowly to a louder one: speech dips between words, so it barely moves the floor, while noise that
/// stays up soon becomes it.
#[derive(Default)]
struct NoiseFloor {
    level: f64,
    at: Option<f64>,
}

impl NoiseFloor {
    const FALL: f64 = 0.05;
    const RISE: f64 = 4.0;
    // A voice is at least this far above the floor (0.25 is 10 dB) and above the old fixed bar.
    const ABOVE: f64 = 0.25;
    const VOICE: f64 = 0.2;

    /// Takes the next level reading; true when it's loud enough over the room to be someone talking.
    fn is_voice(&mut self, v: f64, now: f64) -> bool {
        let Some(at) = self.at.replace(now) else {
            self.level = v;
            return v > Self::VOICE;
        };
        let dt = (now - at).clamp(0.0, 1.0);
        let voice = v > Self::VOICE.max(self.level + Self::ABOVE);
        let tau = if v < self.level { Self::FALL } else { Self::RISE };
        self.level += (v - self.level) * (dt / tau).min(1.0);
        voice
    }
}

/// What was said, ignoring case and punctuation: a re-read that only moves a comma isn't new words.
fn words(text: &str) -> String {
    text.chars().filter(|c| c.is_alphanumeric() || c.is_whitespace()).flat_map(char::to_lowercase).collect::<String>().split_whitespace().collect::<Vec<_>>().join(" ")
}

struct Voice {
    phase: Phase,
    chord: u8,
    chord_at: f64,
    // A tap-started hands-free session: stays on across utterances until a second tap or a cancel.
    hands_free: bool,
    hands_free_at: f64,
    // When the chord went down during hands-free: released before TAP_LIMIT turns it off, held becomes PTT.
    hands_free_press_at: Option<f64>,
    listen_at: f64,
    /// How long a hands-free take waits for words before giving up (auto-listen's setting; 8 s otherwise).
    nothing_wait: f64,
    heard_at: f64,
    voice_at: f64,
    floor: NoiseFloor,
    level_at: f64,
    released_at: Option<f64>,
    blocked: bool,
    prev_chord: bool,
    /// The non-chord keys held when the chord was pressed: only keys pressed after that count as a shortcut.
    held_at_arm: keys::KeyMask,
    report_empty: bool,
    spoke: bool,
    best: String,
    // Each session gets a new take number; results for older takes are ignored.
    take: u64,
    buf: Arc<Mutex<Vec<f32>>>,
    source: Option<Source>,
    engine: Option<Sender<Job>>,
    engine_error: Option<String>,
    reading: bool,
    read_at: f64,
    read_len: usize,
    // How much of the take had come in when its words last changed.
    heard_len: usize,
    tail_until: Option<f64>,
    final_until: Option<f64>,
    test_audio: Option<PathBuf>,
    ink: ink::Ink,
    // Wake word: on in settings; held off while Jarvis answers and speaks; resting just after a take.
    wake_on: bool,
    wake_hold: bool,
    wake: wake::WakeWord,
    wake_cooldown_until: f64,
    wake_retry_at: f64,
    wake_started_at: f64,
    wake_drops: usize,
    // What's being said while listening for the phrase: where it starts in the buffer, when, whether it was read.
    utter: Option<usize>,
    utter_at: f64,
    utter_read: bool,
    wake_reading: bool,
    // This take was started by the phrase, which took this many words: they aren't part of what was said.
    woke: bool,
    wake_words: usize,
    live_mode: bool,
    live_capture: bool,
    live_source: Option<Source>,
    live_buf: Arc<Mutex<Vec<f32>>>,
    cloud_stt: bool,
    highlight_chord: u8,
    highlight_down: bool,
    highlight_blocked: bool,
    highlight_released_at: Option<f64>,
    highlight_opened_live: bool,
    prev_highlight: bool,
    /// The non-chord keys held when the highlight chord was pressed.
    highlight_held_at_arm: keys::KeyMask,
    // Full-duplex: AEC (with WASAPI loopback when available) and VAD on the mic stream.
    aec_on: bool,
    vad_on: bool,
    vad_speech: bool,
    /// Last known state of the Silero ONNX model, so caps are re-emitted only on a real change.
    vad_onnx: Option<bool>,
    /// Cached `silero_vad.onnx` probe keyed by the voice-model folder: the ONNX status does not change mid-run, and
    /// building a throwaway `VadDetector` on every caps event reloads the model from disk.
    vad_onnx_cache: Option<(Option<PathBuf>, bool)>,
    voice_dir: Option<PathBuf>,
    /// The `--model` folder: the Parakeet engine is spawned lazily on first need (Classic STT or the wake word), so
    /// Live-only and Cloud-STT sessions never pay its ~350-400 MB.
    model_dir: Option<PathBuf>,
    engine_started: bool,
    /// The lazily spawned engine thread, joined at shutdown so ONNX Runtime is never torn down under a loading model.
    engine_thread: Option<thread::JoinHandle<()>>,
    /// The render endpoint is a headphone/headset (portable cpal name heuristic): AEC3 is bypassed and loopback idles.
    headphones: bool,
    /// A PTT hotkey slot is being held: releasing the talk chord must not end its take.
    ptt_held: bool,
    // The Windows key-swallowing hotkey engine; None in unit tests (no keyboard hook needed).
    hotkeys: Option<HotkeyEngine>,
    tx: Sender<Ev>,
    t0: Instant,
}

impl Voice {
    fn new(engine: Option<Sender<Job>>, test_audio: Option<PathBuf>, tx: Sender<Ev>) -> Voice {
        Voice {
            phase: Phase::Idle,
            chord: keys::mask(&["control".into(), "option".into()]).expect("default chord"),
            chord_at: 0.0,
            hands_free: false,
            hands_free_at: 0.0,
            hands_free_press_at: None,
            listen_at: 0.0,
            nothing_wait: 8.0,
            heard_at: 0.0,
            voice_at: 0.0,
            floor: NoiseFloor::default(),
            level_at: 0.0,
            released_at: None,
            blocked: false,
            prev_chord: false,
            held_at_arm: [0; 4],
            report_empty: false,
            spoke: false,
            best: String::new(),
            take: 0,
            buf: Arc::new(Mutex::new(Vec::new())),
            source: None,
            engine,
            engine_error: None,
            reading: false,
            read_at: 0.0,
            read_len: 0,
            heard_len: 0,
            tail_until: None,
            final_until: None,
            test_audio,
            ink: ink::Ink::default(),
            model_dir: None,
            engine_started: false,
            engine_thread: None,
            wake_on: false,
            wake_hold: false,
            wake: wake::WakeWord::default(),
            wake_cooldown_until: 0.0,
            wake_retry_at: 0.0,
            wake_started_at: 0.0,
            wake_drops: 0,
            utter: None,
            utter_at: 0.0,
            utter_read: false,
            wake_reading: false,
            woke: false,
            wake_words: 0,
            live_mode: false,
            live_capture: false,
            live_source: None,
            live_buf: Arc::new(Mutex::new(Vec::new())),
            cloud_stt: false,
            highlight_chord: 0,
            highlight_down: false,
            highlight_blocked: false,
            highlight_released_at: None,
            highlight_opened_live: false,
            prev_highlight: false,
            highlight_held_at_arm: [0; 4],
            aec_on: false,
            vad_on: false,
            vad_speech: false,
            vad_onnx: None,
            vad_onnx_cache: None,
            voice_dir: None,
            headphones: false,
            ptt_held: false,
            hotkeys: None,
            tx,
            t0: Instant::now(),
        }
    }

    fn now(&self) -> f64 {
        self.t0.elapsed().as_secs_f64()
    }

    fn set_chord(&mut self, names: &[String]) {
        if self.phase == Phase::Wake {
            self.stop_wake();
        } else if self.phase != Phase::Idle {
            self.cancel();
        }
        if names.is_empty() || (names.len() == 1 && names[0].eq_ignore_ascii_case("off")) {
            self.chord = 0;
            self.prev_chord = false;
            self.released_at = None;
            self.blocked = false;
            log("talk chord: off");
            return;
        }
        let Some(m) = keys::mask(names) else { return log(&format!("ignored chord {names:?}")) };
        self.chord = m;
        self.prev_chord = false;
        self.released_at = None;
        self.blocked = true;
        log(&format!("talk chord: {}", names.join("+")));
    }

    fn set_highlight(&mut self, names: &[String]) {
        let now = self.now();
        self.highlight_down = false;
        self.highlight_released_at = None;
        self.prev_highlight = false;
        if self.highlight_opened_live {
            self.highlight_opened_live = false;
            emit(json!({ "type": "live_cancel" }));
        }
        self.ink.clear(now);
        if names.is_empty() || (names.len() == 1 && names[0].eq_ignore_ascii_case("off")) {
            self.highlight_chord = 0;
            self.highlight_blocked = false;
            log("highlight chord: off");
            return;
        }
        let Some(m) = keys::mask(names) else { return log(&format!("ignored highlight {names:?}")) };
        self.highlight_chord = m;
        self.highlight_blocked = true;
        log(&format!("highlight chord: {}", names.join("+")));
    }

    fn tick(&mut self) {
        let now = self.now();
        let f = keys::held();
        // One key snapshot per tick: keys already down when a chord was pressed aren't a shortcut.
        let other = keys::other_keys_mask();
        self.tick_keys_with(now, f, other);
        self.tick_highlight_with(now, f, other);
        self.flush_live_pcm(false);
        self.ink.set_armed(self.highlight_down, now);
        self.ink.follow(now);
        match self.phase {
            Phase::Holding | Phase::HandsFree => self.maybe_read(now),
            Phase::Wake => self.tick_wake(now),
            Phase::Finishing => {
                if self.tail_until.is_some_and(|t| now >= t) {
                    self.tail_until = None;
                    self.close_take(now);
                } else if self.final_until.is_some_and(|t| now >= t) {
                    log("final read timed out");
                    self.finalize();
                }
            }
            _ => {}
        }
    }

    /// Test entry point: no real keyboard state, so a chord can't be cancelled by keys the test machine holds.
    fn tick_keys(&mut self, now: f64, f: keys::Held) {
        self.tick_keys_with(now, f, [0; 4]);
    }

    fn tick_keys_with(&mut self, now: f64, f: keys::Held, other: keys::KeyMask) {
        let (held, down, extra, chord) = if self.chord == 0 {
            (0, false, false, false)
        } else {
            let held = f.mods & self.chord;
            let down = held == self.chord; // once talking, a stray extra modifier doesn't count as letting go
            let extra = f.mods & !self.chord != 0;
            (held, down, extra, down && !extra)
        };
        let prev = self.prev_chord;
        self.prev_chord = chord;
        if held == 0 {
            self.blocked = false;
        }
        let released = if down {
            self.released_at = None;
            false
        } else {
            let at = *self.released_at.get_or_insert(now);
            now - at >= RELEASE_DEBOUNCE
        };

        match self.phase {
            Phase::Idle => {
                if chord && !prev && !self.blocked {
                    self.arm(now);
                    self.held_at_arm = other;
                } else if self.wake_allowed(now) {
                    self.start_wake(now);
                }
            }
            Phase::Wake => {
                if chord && !prev && !self.blocked {
                    self.stop_wake();
                    self.arm(now);
                    self.held_at_arm = other;
                } else if !self.wake_on || self.wake_hold {
                    self.stop_wake();
                }
            }
            Phase::Armed => {
                // Only the first moment decides shortcut vs. talk: the chord plus a key or another modifier is a shortcut.
                if down && (extra || keys::has_new_key(self.held_at_arm, other)) {
                    log("not a talk: the chord was part of a shortcut");
                    self.cancel();
                    self.blocked = true;
                } else if self.live_mode {
                    if released {
                        self.phase = Phase::Idle;
                        emit(json!({ "type": "live_toggle" }));
                    }
                } else if released {
                    self.phase = Phase::HandsFree;
                    self.hands_free = true;
                    self.hands_free_at = now;
                    self.hands_free_press_at = None;
                    self.show_listening("handsfree", now);
                } else if down && now - self.chord_at >= TAP_LIMIT {
                    self.phase = Phase::Holding;
                    self.show_listening("hold", now);
                }
            }
            Phase::Holding => {
                // A held PTT slot owns the take: releasing the talk chord (or an unrelated key) must not send it.
                if !self.ptt_held && released {
                    self.end("released", now);
                    self.finish();
                } else if now - self.listen_at > MAX_SESSION {
                    self.end("max length", now);
                    self.finish();
                }
            }
            Phase::HandsFree => {
                if !self.hands_free {
                    // Listening started from the panel or --talk: a chord press is push-to-talk, as before.
                    if chord && !prev && !self.blocked {
                        self.phase = Phase::Holding;
                        self.released_at = None;
                        return;
                    }
                } else {
                    // A second press is a tap to stop; held past the tap limit it is push-to-talk for this take.
                    if chord && !prev && !self.blocked {
                        self.chord_at = now;
                        self.hands_free_press_at = Some(now);
                    }
                    if let Some(at) = self.hands_free_press_at {
                        if !chord {
                            self.hands_free_press_at = None;
                            if now - at < TAP_LIMIT {
                                self.end("tapped off", now);
                                return self.stop_hands_free(now);
                            }
                            // Released after a hold without an intermediate tick: finish that held take.
                            self.phase = Phase::Holding;
                            self.listen_at = now;
                            self.released_at = Some(now);
                            return;
                        }
                        if now - at >= TAP_LIMIT {
                            self.hands_free_press_at = None;
                            self.phase = Phase::Holding;
                            self.released_at = None;
                            self.report_empty = false;
                            self.show_listening("hold", now);
                            return;
                        }
                        return; // still inside the tap window: don't end the take on a pause yet
                    }
                }
                // A tap session has a total cap; each utterance still ends at MAX_SESSION below.
                if self.hands_free && now - self.hands_free_at >= HANDS_FREE_MAX {
                    log("hands-free limit reached");
                    let heard = self.spoke || !self.best.is_empty();
                    self.hands_free = false;
                    self.hands_free_press_at = None;
                    if heard {
                        self.end("hands-free limit", now);
                        self.finish();
                    } else {
                        self.stop_hands_free(now);
                    }
                    return;
                }
                let quiet = now - self.heard_at.max(self.voice_at);
                let stale = self.read_len.saturating_sub(self.heard_len) as f64 / RATE as f64;
                if self.cloud_stt {
                    if self.spoke && now - self.voice_at > PAUSE_ENDS {
                        self.end("pause", now);
                        self.finish();
                    } else if !self.hands_free && !self.spoke && now - self.listen_at > self.nothing_wait && now - self.voice_at > PAUSE_ENDS {
                        self.end("nothing heard", now);
                        self.cancel();
                    } else if now - self.listen_at > MAX_SESSION {
                        self.end("max length", now);
                        self.finish();
                    }
                } else if !self.best.is_empty() && quiet > PAUSE_ENDS {
                    self.end("pause", now);
                    self.finish();
                } else if !self.best.is_empty() && stale > STALE_ENDS {
                    self.end("no new words", now);
                    self.finish();
                } else if !self.hands_free && self.best.is_empty() && !self.reading && now - self.listen_at > self.nothing_wait && now - self.voice_at > PAUSE_ENDS {
                    self.end("nothing heard", now);
                    self.cancel();
                } else if now - self.listen_at > MAX_SESSION {
                    self.end("max length", now);
                    self.finish();
                }
            }
            Phase::Finishing => {}
        }
    }

    /// Test entry point: no real keyboard state, so a highlight can't be cancelled by keys the test machine holds.
    fn tick_highlight(&mut self, now: f64, f: keys::Held) {
        self.tick_highlight_with(now, f, [0; 4]);
    }

    fn tick_highlight_with(&mut self, now: f64, f: keys::Held, other: keys::KeyMask) {
        if self.highlight_chord == 0 {
            return;
        }
        let held = f.mods & self.highlight_chord;
        let down = held == self.highlight_chord;
        let extra = f.mods & !self.highlight_chord != 0;
        let chord = down && !extra;
        let prev = self.prev_highlight;
        self.prev_highlight = chord;
        if held == 0 {
            self.highlight_blocked = false;
        }
        let released = if down {
            self.highlight_released_at = None;
            false
        } else {
            let at = *self.highlight_released_at.get_or_insert(now);
            now - at >= RELEASE_DEBOUNCE
        };

        if !self.highlight_down {
            if chord && !prev && !self.highlight_blocked && matches!(self.phase, Phase::Idle | Phase::Wake) {
                self.highlight_down = true;
                self.highlight_held_at_arm = other;
                self.highlight_released_at = None;
                if self.live_mode && !self.live_capture {
                    self.highlight_opened_live = true;
                    emit(json!({ "type": "live_open" }));
                }
            }
            return;
        }

        if down && (extra || keys::has_new_key(self.highlight_held_at_arm, other)) {
            log("not a highlight: the chord was part of a shortcut");
            self.highlight_down = false;
            self.highlight_blocked = true;
            self.ink.clear(now);
            if self.highlight_opened_live {
                self.highlight_opened_live = false;
                emit(json!({ "type": "live_cancel" }));
            }
        } else if released {
            self.highlight_down = false;
            self.ink.capture(now);
            if let Some(area) = self.ink.take() {
                if self.live_mode {
                    emit(json!({ "type": "live_look", "area": area }));
                } else {
                    emit(json!({ "type": "highlight", "area": area }));
                }
            } else {
                self.ink.clear(now);
                if self.highlight_opened_live {
                    emit(json!({ "type": "live_cancel" }));
                }
            }
            self.highlight_opened_live = false;
        }
    }

    fn end(&self, why: &str, now: f64) {
        log(&format!("session end: {why} after {:.1}s", now - self.listen_at));
    }

    /// Spawn the Parakeet engine the first time it is actually needed (Classic offline speech, or the wake word). Live
    /// calls and Cloud STT never load it, which is the ~350-400 MB RAM saving.
    fn ensure_parakeet_loaded(&mut self) {
        if self.engine_started {
            return;
        }
        let Some(dir) = self.model_dir.clone() else { return; };
        if !model_present(&dir) {
            return;
        }
        self.engine_started = true;
        log("speech model loading on demand");
        let (jobs, handle) = spawn_engine(dir, self.tx.clone());
        self.engine = Some(jobs);
        self.engine_thread = Some(handle);
    }

    fn arm(&mut self, now: f64) {
        self.phase = Phase::Armed;
        self.nothing_wait = 8.0;
        self.chord_at = now;
        self.best.clear();
        self.spoke = false;
        self.take += 1;
        self.reading = false;
        self.read_len = 0;
        self.heard_len = 0;
        // Classic offline speech only: load Parakeet now, on the first take that can need it.
        if !self.live_mode && !self.cloud_stt {
            self.ensure_parakeet_loaded();
        }
        // Start the mic now so the first word isn't lost (a shortcut cancels it a moment later).
        if !self.live_mode && (self.engine.is_some() || self.cloud_stt) && keys::mic_allowed() {
            self.start_audio();
        }
    }

    fn show_listening(&mut self, mode: &str, now: f64) {
        self.listen_at = now;
        self.heard_at = now;
        self.voice_at = now;
        self.read_at = now;
        if !self.live_mode && !self.cloud_stt {
            self.ensure_parakeet_loaded();
        }
        if self.engine.is_none() && !self.cloud_stt {
            let code = if self.engine_error.is_some() { "recognition" } else { "model_missing" };
            emit(json!({ "type": "error", "code": code, "message": self.engine_error.clone().unwrap_or_default() }));
            return self.cancel();
        }
        if !keys::mic_allowed() {
            emit(json!({ "type": "error", "code": "permission", "what": "microphone" }));
            return self.cancel();
        }
        if self.source.is_none() {
            self.start_audio();
            if self.phase == Phase::Idle {
                return;
            }
        }
        emit(json!({ "type": "state", "state": "listening", "mode": mode }));
        if !self.best.is_empty() {
            emit(json!({ "type": "partial", "text": self.best }));
        }
    }

    /// Truthful ONNX status for the caps line: the DSP VAD fallback stays on when there is no usable model. The probe
    /// result is cached per voice-model folder (a throwaway `VadDetector` reloads the ONNX model from disk).
    fn probe_vad_onnx(&mut self) -> bool {
        if let Some(true) = self.vad_onnx {
            return true;
        }
        let key = self.voice_dir.clone();
        if let Some((cached_key, has)) = &self.vad_onnx_cache {
            if *cached_key == key {
                self.vad_onnx = Some(*has);
                return *has;
            }
        }
        let has = key.as_deref().is_some_and(|d| {
            d.join("silero_vad.onnx").is_file() && vad::VadDetector::new(Some(d)).has_onnx()
        });
        self.vad_onnx_cache = Some((key, has));
        self.vad_onnx = Some(has);
        has
    }

    fn sync_vad_onnx(&mut self, onnx: bool) {
        if self.vad_on && self.vad_onnx != Some(onnx) {
            self.vad_onnx = Some(onnx);
            self.emit_audio_caps();
        }
    }

    /// What the full-duplex pipeline can truthfully do right now: the real AEC3/DFN3 chain reports its engines, and
    /// Smart Turn flips true only after its background load installed a working model. With the features off (default
    /// builds, CI, Linux) all three stay false and the legacy pipeline runs.
    fn audio_capabilities(&self) -> (bool, bool, bool) {
        let (aec3_engine, dfn3_engine, smart_turn_engine) = audio::full_duplex_caps();
        let aec3 = cfg!(feature = "aec3") && self.aec_on && aec3_engine;
        let dfn3 = cfg!(feature = "dfn3") && (self.aec_on || self.vad_on) && dfn3_engine;
        let smart_turn = cfg!(feature = "smart-turn") && smart_turn::INFERENCE_INTEGRATED && smart_turn_engine;
        (aec3, dfn3, smart_turn)
    }

    fn emit_audio_caps(&self) {
        let vad_onnx = self.vad_on && self.vad_onnx.unwrap_or(false);
        let (aec3, dfn3, smart_turn) = self.audio_capabilities();
        let _ = self.tx.send(Ev::AudioCaps {
            aec: self.aec_on,
            loopback: audio::loopback_active(),
            vad: self.vad_on,
            vad_onnx,
            aec3,
            dfn3,
            smart_turn,
        });
    }

    fn open_audio(&mut self) -> Result<(), MicError> {
        self.buf.lock().unwrap().clear();
        self.floor = NoiseFloor::default();
        let mut sink = Sink::new(self.buf.clone(), self.tx.clone());
        sink.set_duplex(self.aec_on, self.vad_on, self.voice_dir.as_deref());
        sink.set_headphone_active(self.headphones); // bypass AEC3 and idle the loopback when the render is headphones
        // The real engines are built inside Sink::set_duplex; re-emit caps right here so the first truthful frame
        // reaches the sidecar even if the Sink's own refresh event is consumed before the event loop is ready.
        self.emit_audio_caps();
        let onnx = sink.has_onnx_vad();
        let started = match &self.test_audio {
            Some(p) => audio::play_file(p, sink).map_err(|e| MicError::new("failed", e)),
            None => audio::open_mic(sink),
        };
        self.source = Some(started?);
        self.sync_vad_onnx(onnx);
        Ok(())
    }

    fn start_audio(&mut self) {
        if let Err(e) = self.open_audio() {
            log(&format!("audio: {} ({})", e.detail, e.reason));
            emit(mic_error(&e));
            self.cancel();
        }
    }

    fn stop_audio(&mut self) {
        self.source = None;
        // A Classic take leaving the mic on must not keep the WASAPI loopback thread spinning (Live captures own it
        // themselves and stop it when they end).
        if !self.live_capture && audio::loopback_active() {
            audio::reset_full_duplex_caps();
            audio::stop_loopback();
            audio::far_end().clear();
            self.emit_audio_caps();
        }
    }

    // While listening: re-read the whole take now and then, for live text and pause detection.
    fn maybe_read(&mut self, now: f64) {
        if self.cloud_stt {
            return;
        }
        self.ensure_parakeet_loaded();
        let Some(engine) = &self.engine else { return };
        if !self.spoke || self.reading || now - self.read_at < READ_EVERY {
            return;
        }
        let audio = self.buf.lock().unwrap().clone();
        if audio.len() < RATE as usize / 2 || audio.len() < self.read_len + RATE as usize * 3 / 10 {
            return;
        }
        self.read_at = now;
        self.read_len = audio.len();
        self.reading = engine.send(Job { take: self.take, audio, last: false, wake: false }).is_ok();
    }

    fn finish(&mut self) {
        if !matches!(self.phase, Phase::Armed | Phase::Holding | Phase::HandsFree) {
            return;
        }
        self.ptt_held = false;
        let shown = self.phase != Phase::Armed;
        self.report_empty = shown;
        self.phase = Phase::Finishing;
        if shown {
            emit(json!({ "type": "state", "state": "processing" }));
        }
        if self.source.is_none() {
            return self.finalize();
        }
        self.tail_until = Some(self.now() + TAIL);
    }

    // Mic off, then one last read of the whole take; its result ends the session.
    fn close_take(&mut self, now: f64) {
        self.stop_audio();
        let audio = std::mem::take(&mut *self.buf.lock().unwrap());
        if self.cloud_stt {
            if self.spoke && audio.len() >= RATE as usize / 5 {
                let pcm = f32_to_pcm16_le(&audio);
                emit(audio_take_message(base64_encode(&pcm), self.ink.take(), self.woke));
                self.report_empty = false;
            }
            return self.finalize();
        }
        self.ensure_parakeet_loaded();
        match &self.engine {
            Some(engine) if self.spoke && engine.send(Job { take: self.take, audio, last: true, wake: false }).is_ok() => self.final_until = Some(now + FINAL_TIMEOUT),
            _ => self.finalize(),
        }
    }

    fn on_text(&mut self, take: u64, text: String, last: bool) {
        if take != self.take {
            return;
        }
        if !last {
            self.reading = false;
        }
        // A take started by the wake phrase: the phrase itself isn't part of what was said.
        let text = if self.woke && !text.is_empty() { self.wake.match_rest(&text).unwrap_or_else(|| wake::dropping(self.wake_words, &text)) } else { text };
        // A closing read that came back empty keeps whatever the live reads heard.
        if !text.is_empty() && text != self.best {
            if words(&text) != words(&self.best) {
                self.heard_at = self.now();
                if !last {
                    self.heard_len = self.read_len;
                }
            }
            self.best = text;
            if !matches!(self.phase, Phase::Idle | Phase::Armed) {
                emit(json!({ "type": "partial", "text": self.best }));
            }
        }
        if last && self.phase == Phase::Finishing {
            self.finalize();
        }
    }

    fn on_level(&mut self, v: f64) {
        let now = self.now();
        if self.floor.is_voice(v, now) {
            self.voice_at = now;
            if self.phase == Phase::Wake && self.utter.is_none() {
                let len = self.buf.lock().unwrap().len();
                self.utter = Some(len.saturating_sub((WAKE_PREROLL * RATE as f64) as usize));
                self.utter_at = now;
                self.utter_read = false;
            }
        }
        if v > SPEECH_LEVEL && !matches!(self.phase, Phase::Idle | Phase::Wake) {
            self.spoke = true;
        }
        if !matches!(self.phase, Phase::Holding | Phase::HandsFree) || now - self.level_at < 0.05 {
            return;
        }
        self.level_at = now;
        emit(json!({ "type": "level", "v": (v * 100.0).round() / 100.0 }));
    }

    fn finalize(&mut self) {
        if self.phase != Phase::Finishing {
            return;
        }
        self.stop_audio();
        self.tail_until = None;
        self.final_until = None;
        self.take += 1;
        // A take started by "Hey Jarvis" must tell the sidecar so it can pass wakeWordUsed to its ambient gate.
        let via_wake = self.woke;
        self.woke = false;
        self.wake_cooldown_until = self.now() + WAKE_COOLDOWN;
        let text = self.best.trim().to_string();
        let area = self.ink.take();
        if !text.is_empty() {
            // What was circled on screen while talking rides along with the words.
            if area.is_some() {
                log("sent what was said, with the circled area");
            }
            emit(final_message(text.clone(), area, via_wake));
        } else if let Some(f) = area.as_ref().and_then(|a| a["file"].as_str()) {
            // Circled something but said nothing: drop it quietly (no "I didn't hear you").
            let _ = std::fs::remove_file(f);
            log("nothing said, dropped the circled area");
            self.report_empty = false;
        }
        if self.hands_free {
            // A tap session keeps going: this utterance is sent, then the mic reopens for the next one.
            self.report_empty = false;
            let now = self.now();
            return self.rearm_hands_free(now);
        }
        self.phase = Phase::Idle;
        emit(json!({ "type": "state", "state": "idle" }));
        // Listened but got no words: say so instead of closing silently.
        if text.is_empty() && self.report_empty {
            emit(json!({ "type": "error", "code": "nothing_heard", "spoke": self.voice_at > self.listen_at + 0.05 }));
        }
        self.report_empty = false;
    }

    /// A tap session was sent: keep it on and open the mic for the next thing said, without losing its first word.
    fn rearm_hands_free(&mut self, now: f64) {
        self.phase = Phase::HandsFree;
        self.hands_free_press_at = None;
        self.ptt_held = false;
        self.released_at = None;
        self.tail_until = None;
        self.final_until = None;
        self.reading = false;
        self.read_len = 0;
        self.heard_len = 0;
        self.best.clear();
        self.spoke = false;
        self.report_empty = false;
        self.show_listening("handsfree", now);
    }

    /// The second tap (or the total cap) ends a tap session: stop the mic and send nothing.
    fn stop_hands_free(&mut self, now: f64) {
        self.hands_free = false;
        self.hands_free_at = 0.0;
        self.hands_free_press_at = None;
        self.ptt_held = false;
        self.stop_audio();
        self.buf.lock().unwrap().clear();
        self.tail_until = None;
        self.final_until = None;
        self.take += 1;
        self.reading = false;
        self.read_len = 0;
        self.heard_len = 0;
        self.best.clear();
        self.spoke = false;
        self.report_empty = false;
        self.phase = Phase::Idle;
        self.ink.clear(now);
        log("hands-free off");
        emit(json!({ "type": "state", "state": "idle" }));
    }

    fn cancel(&mut self) {
        self.hands_free = false;
        self.hands_free_at = 0.0;
        self.hands_free_press_at = None;
        self.ptt_held = false;
        self.stop_audio();
        self.buf.lock().unwrap().clear();
        self.tail_until = None;
        self.final_until = None;
        self.take += 1;
        self.reading = false;
        self.phase = Phase::Idle;
        self.report_empty = false;
        let now = self.now();
        self.woke = false;
        self.wake_cooldown_until = now + WAKE_COOLDOWN;
        self.ink.clear(now);
        emit(json!({ "type": "state", "state": "idle", "cancelled": true }));
    }

    /// Start listening hands-free without a key press (after an area snap). Ends on a pause or a tap.
    fn listen_now(&mut self, wait: Option<f64>) {
        self.stop_wake();
        if self.phase != Phase::Idle {
            return;
        }
        self.hands_free = false;
        self.hands_free_at = 0.0;
        self.hands_free_press_at = None;
        let now = self.now();
        self.arm(now);
        self.nothing_wait = wait.unwrap_or(8.0).clamp(3.0, 15.0);
        self.phase = Phase::HandsFree;
        self.blocked = true; // the snap shortcut's keys may still be held: don't read them as a tap
        self.show_listening("handsfree", now);
    }

    /// The talk shortcut where the keys can't be watched (`jarvis --talk`): the first one starts listening
    /// hands-free, the next one sends what was said (so does a pause).
    fn toggle(&mut self) {
        if self.live_mode {
            emit(json!({ "type": "live_toggle" }));
            return;
        }
        match self.phase {
            Phase::Idle | Phase::Wake => self.listen_now(None),
            Phase::Armed | Phase::Holding | Phase::HandsFree => {
                let now = self.now();
                self.end("toggled", now);
                self.finish();
            }
            Phase::Finishing => {}
        }
    }

    /// A real push-to-talk slot: holding it opens the mic and keeps the take in `Holding`, letting go submits it.
    /// Only the key events are sent to the sidecar (it owns the Live call); the take itself stays here, as with
    /// the modifier chord. `ptt_held` keeps a chord release from ending a take owned by this hotkey.
    fn ptt(&mut self, pressed: bool) {
        if self.live_mode {
            return; // Live calls are toggled by the sidecar from the hotkey line
        }
        if pressed {
            if matches!(self.phase, Phase::Idle | Phase::Wake) {
                self.stop_wake();
                let now = self.now();
                self.arm(now);
                if self.phase != Phase::Armed {
                    return; // opening audio failed and already cancelled/errored
                }
                self.ptt_held = true;
                self.phase = Phase::Holding;
                self.blocked = true;
                self.show_listening("hold", now);
            }
        } else if self.ptt_held {
            self.ptt_held = false;
            if matches!(self.phase, Phase::Armed | Phase::Holding | Phase::HandsFree) {
                let now = self.now();
                self.end("ptt released", now);
                self.finish();
            }
        }
    }

    fn set_live_mode(&mut self, on: bool) {
        if on == self.live_mode {
            return;
        }
        self.live_mode = on;
        let now = self.now();
        self.highlight_down = false;
        self.highlight_released_at = None;
        self.highlight_opened_live = false;
        self.ink.clear(now);
        log(&format!("live mode {}", if on { "on" } else { "off" }));
        if !on {
            self.set_live_capture(false);
        }
    }

    fn set_live_capture(&mut self, on: bool) {
        if on == self.live_capture {
            return;
        }
        if !on {
            // A dropped call must never leave the helper stuck in Soft Sleep (AEC3/DFN3 bypassed, no PCM flowing).
            audio::SLEEP_MODE.store(false, std::sync::atomic::Ordering::Release);
            self.live_capture = false;
            self.live_source = None;
            self.live_buf.lock().unwrap().clear();
            // Call end: the WASAPI loopback thread must not keep spinning with nothing consuming its reference.
            audio::reset_full_duplex_caps();
            if audio::loopback_active() {
                audio::stop_loopback();
                audio::far_end().clear();
            }
            self.emit_audio_caps();
            log("live capture off");
            return;
        }
        // A fresh call always starts awake: never inherit Soft Sleep from a previous/dropped call.
        audio::SLEEP_MODE.store(false, std::sync::atomic::Ordering::Release);
        if self.phase == Phase::Wake {
            self.stop_wake();
        } else if matches!(self.phase, Phase::Armed | Phase::Holding | Phase::HandsFree) {
            self.cancel();
        }
        if !keys::mic_allowed() {
            emit(json!({ "type": "error", "code": "live_mic", "reason": "permission", "message": "microphone permission denied" }));
            return;
        }
        self.live_buf.lock().unwrap().clear();
        // The default playback device can change between calls (Bluetooth headset at startup -> speakers later): re-detect
        // the render endpoint and align the loopback with the device actually in use, not just with the last duplex
        // command. AEC3 needs the speaker loopback reference to cancel echo; with headphones it must stay idle.
        let loopback_was_active = audio::loopback_active();
        self.headphones = self.aec_on && render_headphones();
        match loopback_action(self.aec_on, self.headphones, loopback_was_active) {
            Some(true) => {
                if audio::start_loopback(self.tx.clone()) {
                    log("live capture: WASAPI loopback on");
                }
            }
            Some(false) => {
                audio::stop_loopback();
                audio::far_end().clear();
            }
            None => {}
        }
        let loopback_changed = audio::loopback_active() != loopback_was_active;
        let mut sink = Sink::new(self.live_buf.clone(), self.tx.clone());
        sink.set_duplex(self.aec_on, self.vad_on, self.voice_dir.as_deref());
        sink.set_headphone_active(self.headphones);
        sink.set_live_passthrough(true);
        let onnx = sink.has_onnx_vad();
        let started = match &self.test_audio {
            Some(p) => audio::play_file(p, sink).map_err(|e| MicError::new("failed", e)),
            None => audio::open_mic(sink),
        };
        match started {
            Ok(src) => {
                self.live_source = Some(src);
                self.live_capture = true;
                self.sync_vad_onnx(onnx);
                // The sidecar must see loopback:true as soon as this capture actually starts on speakers.
                if loopback_changed {
                    self.emit_audio_caps();
                }
                log("live capture on");
            }
            Err(e) => {
                // A failed capture must not leave a loopback (and an AEC reference ring) running with no consumer.
                let loopback_was_active = audio::loopback_active();
                if loopback_was_active {
                    audio::stop_loopback();
                    audio::far_end().clear();
                }
                if loopback_changed || loopback_was_active {
                    self.emit_audio_caps();
                }
                log(&format!("live capture failed: {} ({})", e.detail, e.reason));
                let reason = if e.reason == "blocked" { "permission" } else { e.reason };
                emit(json!({ "type": "error", "code": "live_mic", "reason": reason, "message": e.detail }));
            }
        }
    }

    /// Enable/disable full-duplex DSP. WASAPI loopback is best-effort: if it can't be opened the AEC runs on
    /// silence (or the app's own playback reference) and every capability is reported honestly. The audio Sink builds
    /// the real AEC3/DFN3 chain itself when its feature is compiled in, so caps are re-emitted only on a real change.
    fn set_duplex(&mut self, aec: bool, vad: bool) {
        let prev_aec = self.aec_on;
        let prev_vad = self.vad_on;
        // The sidecar answers every caps line with a duplex command: only report a real change to avoid a loop.
        let was = (self.aec_on, self.vad_on, audio::loopback_active(), self.vad_onnx.unwrap_or(false));
        self.aec_on = aec;
        self.vad_on = vad;
        // Portable headphone detection from the render-device friendly name: with headphones there is no acoustic echo
        // path, so the chain bypasses AEC3 and the WASAPI loopback stays idle (caps/loopback keep reporting the truth).
        self.headphones = aec && render_headphones();
        let vad_onnx_now = if vad { self.probe_vad_onnx() } else { false };
        self.vad_onnx = Some(vad_onnx_now);
        match loopback_action(aec, self.headphones, audio::loopback_active()) {
            Some(true) => {
                audio::start_loopback(self.tx.clone());
            }
            Some(false) => {
                audio::stop_loopback();
                audio::far_end().clear();
            }
            None => {}
        }
        // A language-only duplex command (bn<->en) must not restart capture: that would drop audio and wipe AEC3's
        // echo convergence. Restart only when the AEC/VAD topology itself changed.
        let audio_topology_changed = aec != prev_aec || vad != prev_vad;
        if audio_topology_changed && self.live_capture {
            self.set_live_capture(false);
            self.set_live_capture(true);
        }
        let now = (self.aec_on, self.vad_on, audio::loopback_active(), self.vad_onnx.unwrap_or(false));
        if was != now {
            self.emit_audio_caps();
        }
    }

    /// Send one 60 ms live PCM chunk with its Rust-computed RMS. `force` drains the remaining tail when speech ends, so
    /// the sidecar sees no added latency; while Soft Sleep is on the helper is not streaming PCM at all.
    fn flush_live_pcm(&mut self, force: bool) {
        if !self.live_capture || audio::SLEEP_MODE.load(std::sync::atomic::Ordering::Acquire) {
            return;
        }
        let chunk = {
            let mut buf = self.live_buf.lock().unwrap();
            take_live_pcm_chunk(&mut buf, force)
        };
        let Some((samples, rms)) = chunk else { return; };
        let pcm = f32_to_pcm16_le(&samples);
        emit(json!({ "type": "pcm", "data": base64_encode(&pcm), "rms": rms }));
    }

    /// Jarvis saw its show/hide shortcut: that chord press was a shortcut, not a request to talk.
    fn external_cancel(&mut self) {
        // Esc/abort/panel stop ends a tap session too, even while its last utterance is being finalized.
        let hands_free = self.hands_free;
        self.hands_free = false;
        self.hands_free_press_at = None;
        if hands_free || matches!(self.phase, Phase::Armed | Phase::Holding | Phase::HandsFree) {
            self.cancel();
        }
        if self.highlight_down {
            self.highlight_down = false;
            self.highlight_blocked = true;
            if self.highlight_opened_live {
                self.highlight_opened_live = false;
                emit(json!({ "type": "live_cancel" }));
            }
            self.ink.clear(self.now());
        }
        self.blocked = true;
    }

    // ---------- wake word ----------

    fn set_wake(&mut self, on: bool) {
        if on == self.wake_on {
            return;
        }
        self.wake_on = on;
        if on {
            self.wake_drops = 0;
            self.wake_retry_at = 0.0;
            // Wake-word detection needs Parakeet to read the phrase's takes: load it now, not at process start.
            self.ensure_parakeet_loaded();
        }
        log(&format!("wake word {}", if on { "on" } else { "off" }));
        if !on {
            self.stop_wake();
        }
    }

    fn set_wake_hold(&mut self, on: bool) {
        if self.wake_on && on != self.wake_hold {
            log(if on { "wake: paused while Jarvis answers" } else { "wake: resumed" });
        }
        self.wake_hold = on;
        if on {
            self.stop_wake();
        }
    }

    // Never asks for anything: wake listening starts only once the model is there and the mic is allowed.
    fn wake_allowed(&mut self, now: f64) -> bool {
        if self.live_capture || !self.wake_on || self.wake_hold || self.engine.is_none() || now < self.wake_cooldown_until || now < self.wake_retry_at {
            return false;
        }
        if !keys::mic_allowed() {
            self.wake_retry_at = now + 5.0;
            return false;
        }
        true
    }

    fn start_wake(&mut self, now: f64) {
        self.wake_started_at = now;
        self.phase = Phase::Wake;
        self.take += 1;
        self.best.clear();
        self.woke = false;
        self.utter = None;
        self.utter_read = false;
        self.wake_reading = false;
        self.voice_at = now;
        self.heard_at = now;
        match self.open_audio() {
            Ok(()) => log("wake: listening"),
            Err(e) => {
                log(&format!("wake: couldn't open the mic: {} ({})", e.detail, e.reason));
                self.stop_wake();
                self.back_off_wake(now);
            }
        }
    }

    // Wake listening that stops soon after starting, again and again: wait longer each time (5 s, 30 s, 2 min, 10 min).
    fn back_off_wake(&mut self, now: f64) {
        self.wake_drops = if now - self.wake_started_at < 20.0 { self.wake_drops + 1 } else { 1 };
        let wait = [5.0, 30.0, 120.0, 600.0][(self.wake_drops - 1).min(3)];
        self.wake_retry_at = now + wait;
        if self.wake_drops > 1 {
            log(&format!("wake: stopped again soon after starting: next try in {wait} s"));
        }
    }

    fn stop_wake(&mut self) {
        if self.phase != Phase::Wake {
            return;
        }
        self.stop_audio();
        self.buf.lock().unwrap().clear();
        self.phase = Phase::Idle;
        self.take += 1; // a wake read still running is dropped
        self.utter = None;
        self.wake_reading = false;
        self.best.clear();
    }

    // Reads each thing said once, and keeps only the last moment of sound while nobody talks.
    fn tick_wake(&mut self, now: f64) {
        let quiet = now - self.voice_at >= WAKE_PAUSE;
        if let Some(start) = self.utter {
            if !self.utter_read && !self.wake_reading && (quiet || now - self.utter_at >= WAKE_LONGEST) {
                self.utter_read = true;
                let audio = {
                    let buf = self.buf.lock().unwrap();
                    buf[start.min(buf.len())..].to_vec()
                };
                if let Some(engine) = &self.engine {
                    self.wake_reading = engine.send(Job { take: self.take, audio, last: false, wake: true }).is_ok();
                }
                return;
            }
            if self.utter_read && !self.wake_reading && quiet {
                self.utter = None;
            }
        }
        // Read and not the phrase (or nothing being said): the start of it is no longer needed.
        if self.utter.is_none() || (self.utter_read && !self.wake_reading) {
            let keep = (WAKE_KEEP * RATE as f64) as usize;
            let mut buf = self.buf.lock().unwrap();
            if buf.len() > keep + RATE as usize / 10 {
                let cut = buf.len() - keep;
                buf.drain(..cut);
            }
        }
    }

    fn on_wake_text(&mut self, take: u64, text: String) {
        if take != self.take || self.phase != Phase::Wake {
            return;
        }
        self.wake_reading = false;
        let scan = self.wake.scan(&text);
        let Some(rest) = scan.rest else {
            if !text.is_empty() {
                log(&format!("wake: heard {} words, not the phrase", wake::tokens(&text).len()));
            }
            return;
        };
        log(&format!("wake: heard the phrase (distance {})", scan.distance.unwrap_or(0)));
        let now = self.now();
        // Same mic, same buffer from where the phrase began: the rest of the sentence is already the take's start.
        let start = self.utter.take().unwrap_or(0);
        {
            let mut buf = self.buf.lock().unwrap();
            let cut = start.min(buf.len());
            buf.drain(..cut);
        }
        self.woke = true;
        self.wake_words = wake::tokens(&text).len().saturating_sub(wake::tokens(&rest).len());
        self.phase = Phase::HandsFree;
        self.nothing_wait = 8.0;
        self.chord_at = now;
        self.take += 1;
        self.spoke = true;
        self.reading = false;
        self.read_len = 0;
        self.heard_len = 0;
        self.best = rest;
        self.show_listening("wake", now);
    }

    /// Returns true when Jarvis has gone (stdin closed) and the helper should exit.
    fn handle(&mut self, ev: Ev) -> bool {
        match ev {
            Ev::Cmd(msg) => match msg.get("cmd").and_then(Value::as_str) {
                Some("cancel") => self.external_cancel(),
                Some("listen") => self.listen_now(msg.get("wait").and_then(Value::as_f64)),
                Some("toggle") => self.toggle(),
                // The panel's mic picker: the list, and a pick (a name from it; none or "" is the default), used from the
                // next time the mic opens.
                Some("mics") => emit(audio::mics()),
                Some("mic") => {
                    let id = msg.get("id").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_owned);
                    log(&format!("mic: {}", id.as_deref().unwrap_or("default")));
                    *audio::CHOSEN.lock().unwrap() = id;
                    self.stop_wake(); // wake listening starts again on the new mic
                }
                Some("wake") => self.set_wake(msg.get("on").and_then(Value::as_bool) == Some(true)),
                Some("wake_name") => {
                    let ok = self.wake.set_name(msg.get("word").and_then(Value::as_str));
                    log(if !ok { "wake name refused" } else if self.wake.custom().is_some() { "wake name: custom" } else { "wake name: Jarvis" });
                }
                // Jarvis is answering or speaking: don't listen for the phrase (it mustn't wake itself).
                Some("wake_hold") => self.set_wake_hold(msg.get("on").and_then(Value::as_bool) == Some(true)),
                Some("chord") => {
                    let mods: Vec<String> = msg.get("mods").and_then(Value::as_array).map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_owned)).collect()).unwrap_or_default();
                    self.set_chord(&mods);
                }
                Some("highlight") => {
                    let mods: Vec<String> = msg.get("mods").and_then(Value::as_array).map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_owned)).collect()).unwrap_or_default();
                    self.set_highlight(&mods);
                }
                Some("clear_ink") => {
                    let now = self.now();
                    self.highlight_down = false;
                    self.ink.clear(now);
                    emit(json!({ "type": "ink", "ev": "fade", "after": 0 }));
                }
                Some("live_mode") => self.set_live_mode(msg.get("on").and_then(Value::as_bool) == Some(true)),
                Some("live_capture") => self.set_live_capture(msg.get("on").and_then(Value::as_bool) == Some(true)),
                Some("cloud_stt") => {
                    self.cloud_stt = msg.get("on").and_then(Value::as_bool) == Some(true);
                    log(&format!("cloud stt {}", if self.cloud_stt { "on" } else { "off" }));
                }
                // Soft Sleep: the sidecar asks the helper to stop AEC3/DFN3 and live PCM IPC and keep only VAD plus a
                // 400 ms pre-roll, so a sleeping call costs almost no CPU and no extra RAM.
                Some("sleep_mode") => {
                    let on = msg.get("on").and_then(Value::as_bool).unwrap_or(false);
                    audio::SLEEP_MODE.store(on, std::sync::atomic::Ordering::Release);
                    log(&format!("sleep mode {}", if on { "on" } else { "off" }));
                }
                // Multi-slot, key-swallowing global hotkeys: reconfigure the Windows hook in place.
                Some("hotkeys") => {
                    // A rebind can remove or move the held PTT slot: let go of it first so no take is stuck.
                    if self.ptt_held {
                        self.ptt(false);
                    }
                    let cfg = HotkeysConfig::from_json(&msg);
                    if let Some(engine) = self.hotkeys.as_mut() {
                        engine.reconfigure(cfg);
                        log("global hotkeys reconfigured");
                    }
                }
                // Full duplex: AEC with loopback reference and VAD on the mic stream. An optional `turn_lang` ("en" or
                // "bn") picks the Smart Turn threshold: Bengali 0.70 is the default, English 0.50.
                Some("duplex") => {
                    let aec = msg.get("aec").and_then(Value::as_bool).unwrap_or(self.aec_on);
                    let vad = msg.get("vad").and_then(Value::as_bool).unwrap_or(self.vad_on);
                    if let Some(lang) = msg.get("turn_lang").and_then(Value::as_str) {
                        smart_turn::set_language(smart_turn::TurnLanguage::from_setting(lang));
                    }
                    log(&format!("duplex: aec {}, vad {}", if aec { "on" } else { "off" }, if vad { "on" } else { "off" }));
                    self.set_duplex(aec, vad);
                }
                // Muting the speakers while listening is macOS-only for now.
                _ => {}
            },
            Ev::StdinClosed => return true,
            Ev::Level(v) => self.on_level(v),
            Ev::AudioFailed(e) => {
                log(&format!("audio stream: {} ({})", e.detail, e.reason));
                if self.live_capture {
                    self.set_live_capture(false);
                    let reason = if e.reason == "blocked" { "permission" } else { e.reason };
                    emit(json!({ "type": "error", "code": "live_mic", "reason": reason, "message": e.detail }));
                } else if self.phase == Phase::Wake {
                    // Wake listening never bothers the user: it tries again later.
                    self.stop_wake();
                    let now = self.now();
                    self.back_off_wake(now);
                } else if matches!(self.phase, Phase::Armed | Phase::Holding | Phase::HandsFree) {
                    emit(mic_error(&e));
                    self.cancel();
                }
            }
            Ev::Text { take, text, wake: true, .. } => self.on_wake_text(take, text),
            Ev::Text { take, text, last, wake: false } => self.on_text(take, text, last),
            Ev::EngineFailed(e) => {
                self.engine = None;
                self.engine_error = Some(e);
            }
            Ev::AudioCaps { aec, loopback, vad, vad_onnx, aec3, dfn3, smart_turn } => {
                emit(json!({
                    "type": "audio_caps", "aec": aec, "loopback": loopback, "vad": vad, "vad_onnx": vad_onnx,
                    "aec3": aec3, "dfn3": dfn3, "smart_turn": smart_turn
                }));
            }
            Ev::LoopbackStopped => {
                if self.aec_on {
                    self.emit_audio_caps();
                }
            }
            Ev::Vad { speech, prob } => {
                self.vad_speech = speech;
                emit(json!({ "type": "vad", "speech": speech, "prob": (prob * 1000.0).round() / 1000.0 }));
                // The user stopped talking: flush the short tail right away instead of waiting for a full 60 ms chunk.
                if !speech {
                    self.flush_live_pcm(true);
                }
            }
            // The full-duplex chain decided the user's turn ended: the exact line the sidecar expects. The 2 s silence
            // cap reports itself as `smart_turn_cap` with score 0, so the sidecar can tell it apart from a model verdict.
            Ev::TurnEnd { score, silence_ms, forced } => {
                let source = if forced { "smart_turn_cap" } else { "smart_turn" };
                self.flush_live_pcm(true); // no PCM tail latency behind the turn end
                emit(json!({
                    "type": "turn_end", "source": source, "score": score, "silenceMs": silence_ms
                }));
            }
            Ev::CapsRefresh => self.emit_audio_caps(),
            Ev::Info(msg) => emit(json!({ "type": "info", "msg": msg })),
            Ev::Hotkey { slot, pressed } => {
                for msg in hotkey_events(slot.as_str(), pressed) {
                    emit(msg);
                }
                match slot {
                    // The sidecar owns the Live call: an extra toggle here would open/close it twice.
                    Slot::LiveToggle => {}
                    Slot::Ptt => self.ptt(pressed),
                    // Abort cancels any take immediately; the sidecar gets the abort line above.
                    Slot::Abort => {
                        if pressed {
                            self.external_cancel();
                        }
                    }
                    // Mute and highlight are handled by the sidecar from the hotkey line.
                    Slot::Mute | Slot::Highlight => {}
                }
            }
            Ev::Abort => {
                emit(json!({ "type": "abort" }));
                self.external_cancel();
            }
        }
        false
    }
}

fn arg(args: &[String], name: &str) -> Option<String> {
    args.iter().position(|a| a == name).and_then(|i| args.get(i + 1)).cloned()
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|a| a == "--perms") {
        emit(json!({ "type": "perms", "mic": if keys::mic_allowed() { "granted" } else { "denied" }, "input": audio::has_input() }));
        return;
    }
    if args.iter().any(|a| a == "--devices") {
        let mut v = audio::devices();
        v["mic_allowed"] = json!(keys::mic_allowed());
        emit(v);
        return;
    }
    let model = arg(&args, "--model").map(PathBuf::from);
    // Cursor positions and captures in real pixels on every monitor (ink.rs turns them into screen points).
    #[cfg(windows)]
    // SAFETY: a plain call at startup, before any window or thread exists.
    unsafe {
        windows_sys::Win32::UI::HiDpi::SetProcessDpiAwarenessContext(windows_sys::Win32::UI::HiDpi::DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    }

    if let Some(wav) = arg(&args, "--transcribe") {
        let dir = model.expect("--transcribe needs --model <dir>");
        let mut asr = load_model(&dir).unwrap_or_else(|e| panic!("model: {e}"));
        let (samples, rate) = audio::read_wav(Path::new(&wav)).unwrap_or_else(|e| panic!("{wav}: {e}"));
        let t0 = Instant::now();
        let text = transcribe(&mut asr, samples.clone());
        emit(json!({ "text": text, "seconds": (t0.elapsed().as_secs_f64() * 100.0).round() / 100.0, "audio": samples.len() as f64 / rate as f64 }));
        return;
    }

    let (tx, rx): (Sender<Ev>, Receiver<Ev>) = mpsc::channel();
    // Phase 1.5: Parakeet is NOT loaded here. Live-only / Cloud-STT sessions never need its ~350-400 MB, so the engine
    // is spawned lazily by `Voice::ensure_parakeet_loaded()` on the first Classic take or when the wake word turns on.
    let mut voice = Voice::new(None, arg(&args, "--test-audio").map(PathBuf::from), tx.clone());
    voice.voice_dir = model.clone();
    voice.model_dir = model.clone();
    if model.as_deref().is_none_or(|dir| !model_present(dir)) {
        log("speech model not downloaded yet");
    }
    // Phase 1B: the real full-duplex engines are built by the audio Sink when a duplex is requested (no behaviour
    // change in a default build). Smart Turn's 32 MB official weights download and load can block for a long time on a
    // cold HuggingFace cache, so it loads in a BACKGROUND thread: caps say smartTurn=false until it is installed, then
    // one refreshed caps event tells the sidecar. JARVIS_TURN_LANG=en selects the English 0.50 threshold.
    smart_turn::set_language(smart_turn::language_from_env());
    #[cfg(feature = "smart-turn")]
    {
        let models = model.clone().unwrap_or_default();
        let smart_tx = tx.clone();
        thread::spawn(move || {
            let engine = smart_turn::SmartTurnEngine::load(&models, smart_turn::language());
            if smart_turn::install_shared(engine) {
                log("smart-turn: v3.2 weights ready");
                let _ = smart_tx.send(Ev::CapsRefresh);
            } else {
                log("smart-turn: weights unavailable; debounced Silero fallback stays in charge");
            }
        });
    }
    // The hook thread is not allowed to write JSON itself; a tiny bridge feeds its events into the same loop as
    // commands and audio, so an abort is handled on the next wake-up (16 ms) rather than after a whole tick.
    let (hk_tx, hk_rx) = mpsc::channel::<HotkeyEvent>();
    let hk_bridge = tx.clone();
    thread::spawn(move || {
        for ev in hk_rx {
            let _ = hk_bridge.send(Ev::Hotkey { slot: ev.slot, pressed: ev.pressed });
        }
    });
    voice.hotkeys = Some(HotkeyEngine::start(HotkeysConfig::default(), hk_tx));
    if args.iter().any(|a| a == "--wake") {
        voice.set_wake(true);
    }
    if let Some(c) = arg(&args, "--chord") {
        voice.set_chord(&c.split(',').map(str::to_owned).collect::<Vec<_>>());
    }
    if let Some(h) = arg(&args, "--highlight") {
        voice.set_highlight(&h.split(',').map(str::to_owned).collect::<Vec<_>>());
    }

    let stdin_tx = tx.clone();
    thread::spawn(move || {
        for line in std::io::stdin().lock().lines().map_while(Result::ok) {
            if let Ok(v) = serde_json::from_str::<Value>(&line) {
                let _ = stdin_tx.send(Ev::Cmd(v));
            }
        }
        let _ = stdin_tx.send(Ev::StdinClosed);
    });

    emit(json!({
        "type": "ready", "engine": "parakeet", "model": voice.model_dir.as_deref().is_some_and(model_present),
        "caps": {
            "aec3": voice.audio_capabilities().0,
            "dfn3": voice.audio_capabilities().1,
            "smartTurn": voice.audio_capabilities().2,
        }
    }));
    let _ = tx.send(Ev::AudioCaps {
        aec: false,
        loopback: audio::loopback_active(),
        vad: false,
        vad_onnx: false,
        aec3: false,
        dfn3: false,
        smart_turn: false,
    });
    loop {
        // Idle (no session and no talk/highlight chord configured) waits for events only: 250 ms instead of waking 62.5x/s
        // to poll key state. Any active session keeps the fast 16 ms tick for audio and pause detection.
        // A Live call that is Soft-Asleep has no audio to tick either: treat it as idle so the helper does not wake at
        // 62.5x/s for nothing.
        let idle = voice.phase == Phase::Idle
            && voice.chord == 0
            && voice.highlight_chord == 0
            && (!voice.live_capture || audio::SLEEP_MODE.load(std::sync::atomic::Ordering::Relaxed));
        let wait = if idle { Duration::from_millis(250) } else { Duration::from_millis(16) };
        let quit = match rx.recv_timeout(wait) {
            Ok(ev) => {
                let mut quit = voice.handle(ev);
                while let Ok(ev) = rx.try_recv() {
                    quit |= voice.handle(ev);
                }
                quit
            }
            Err(RecvTimeoutError::Timeout) => false,
            Err(RecvTimeoutError::Disconnected) => true,
        };
        if quit {
            break;
        }
        voice.tick();
    }
    // Let the lazily spawned engine thread finish (a model still loading included) before exiting: tearing ONNX Runtime
    // down under it crashes.
    let engine_thread = voice.engine_thread.take();
    drop(voice);
    if let Some(h) = engine_thread {
        let _ = h.join();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // A Voice with a stand-in engine (the test reads its jobs) and a short WAV in place of the microphone.
    fn voice() -> (Voice, Receiver<Job>, PathBuf) {
        static N: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let wav = std::env::temp_dir().join(format!("jarvis-voice-test-{}-{}.wav", std::process::id(), N.fetch_add(1, std::sync::atomic::Ordering::Relaxed)));
        let spec = hound::WavSpec { channels: 1, sample_rate: RATE, bits_per_sample: 16, sample_format: hound::SampleFormat::Int };
        let mut w = hound::WavWriter::create(&wav, spec).expect("test wav");
        for i in 0..RATE / 2 {
            w.write_sample(((i as f32 * 0.2).sin() * 8000.0) as i16).expect("sample");
        }
        w.finalize().expect("wav written");
        let (jobs, jrx) = mpsc::channel();
        let (tx, _events) = mpsc::channel();
        (Voice::new(Some(jobs), Some(wav.clone()), tx), jrx, wav)
    }

    #[test]
    fn toggle_starts_a_take_and_the_next_one_sends_it() {
        let (mut v, jobs, wav) = voice();
        v.toggle();
        assert_eq!(v.phase, Phase::HandsFree, "the first toggle listens hands-free");
        assert!(v.source.is_some(), "the microphone is on");
        v.on_level(0.5);
        v.on_text(v.take, "hello there".into(), false);
        v.toggle();
        assert_eq!(v.phase, Phase::Finishing, "the second toggle ends the take");
        v.toggle();
        assert_eq!(v.phase, Phase::Finishing, "a third one while it finishes changes nothing");
        // The mic's tail is over: the whole take goes for one last read.
        v.tail_until = Some(0.0);
        v.tick();
        let job = jobs.try_recv().expect("a closing read");
        assert!(job.last && job.take == v.take);
        assert!(v.source.is_none(), "the microphone is off");
        v.on_text(job.take, "hello there friend".into(), true);
        assert_eq!(v.phase, Phase::Idle);
        assert_eq!(v.best, "hello there friend");
        // And it's ready to go again.
        v.toggle();
        assert_eq!(v.phase, Phase::HandsFree);
        let _ = std::fs::remove_file(wav);
    }

    #[test]
    fn steady_background_noise_stops_counting_as_a_voice() {
        // Regression (#64): a fan or TV at a steady level kept a hands-free take open until its 60 s limit.
        let mut f = NoiseFloor::default();
        let mut t = 0.0;
        let mut voiced = 0;
        for i in 0..400 {
            t += 0.01;
            if f.is_voice(0.45 + if i % 2 == 0 { 0.03 } else { -0.03 }, t) && i > 4 {
                voiced += 1;
            }
        }
        assert_eq!(voiced, 0, "steady noise is the floor, not a voice");
        assert!(f.is_voice(0.8, t + 0.01), "speech well above the noise still counts");
        // Speech in a quiet room: from the first dip between words, every word counts.
        let mut q = NoiseFloor::default();
        let mut t = 0.0;
        let (mut spoken, mut voiced) = (0, 0);
        for i in 0..300 {
            t += 0.01;
            let v = if i % 30 < 22 { 0.6 } else { 0.05 };
            let voice = q.is_voice(v, t);
            if i >= 30 && v > 0.5 {
                spoken += 1;
                voiced += voice as u32;
            }
        }
        assert_eq!(voiced, spoken, "a voice over a quiet room counts throughout");
        assert!(!NoiseFloor::default().is_voice(0.19, 0.0), "never below the old fixed bar");
    }

    #[test]
    fn a_hands_free_take_ends_when_no_new_words_come() {
        let (mut v, _jobs, wav) = voice();
        v.toggle();
        v.on_level(0.5);
        v.read_len = RATE as usize * 2;
        v.on_text(v.take, "turn on the".into(), false);
        assert_eq!(v.heard_len, RATE as usize * 2);
        // More sound, but a re-read that only changes punctuation or case isn't new words.
        v.read_len = RATE as usize * 5;
        v.on_text(v.take, "Turn on the.".into(), false);
        assert_eq!(v.heard_len, RATE as usize * 2);
        v.voice_at = v.now();
        v.heard_at = v.now();
        v.tick();
        assert_eq!(v.phase, Phase::HandsFree, "3 s without new words: still listening");
        v.read_len = RATE as usize * 7;
        v.tick();
        assert_eq!(v.phase, Phase::Finishing, "5 s of sound without new words ends it, noise or not");
        let _ = std::fs::remove_file(wav);
    }

    #[test]
    fn the_mic_list_names_each_mic_once() {
        let names = ["USB Mic", "Built-in", "USB Mic", "", "Headset"].map(String::from);
        assert_eq!(audio::unique(names), ["USB Mic", "Built-in", "Headset"]);
    }

    #[test]
    fn a_hotkey_line_and_an_immediate_abort_go_out_together() {
        assert_eq!(hotkey_events("abort", true), vec![
            json!({ "type": "hotkey", "slot": "abort", "pressed": true }),
            json!({ "type": "abort" }),
        ]);
        assert_eq!(hotkey_events("abort", false), vec![json!({ "type": "hotkey", "slot": "abort", "pressed": false })]);
        assert_eq!(hotkey_events("ptt", true), vec![json!({ "type": "hotkey", "slot": "ptt", "pressed": true })]);
    }

    /// Live PCM batching: a chunk is emitted at 60 ms (960 samples) with a Rust-computed RMS, and a forced flush emits
    /// the tail immediately (speech end / turn end) so there is no added latency.
    #[test]
    fn live_pcm_flush_batches_60ms_with_rms() {
        let mut buf: Vec<f32> = vec![0.0; 959];
        assert!(take_live_pcm_chunk(&mut buf, false).is_none(), "59.9 ms is not a full chunk");
        assert_eq!(buf.len(), 959, "nothing is drained before a chunk is due");
        buf.push(0.0);
        let (chunk, rms) = take_live_pcm_chunk(&mut buf, false).expect("a full 60 ms chunk");
        assert_eq!(chunk.len(), 960);
        assert_eq!(rms, 0.0);
        let sine: Vec<f32> = (0..960).map(|i| (i as f32 * 0.1).sin() * 0.5).collect();
        buf.extend(sine);
        let (chunk, rms) = take_live_pcm_chunk(&mut buf, false).expect("60 ms of sine");
        assert_eq!(chunk.len(), 960);
        assert!(rms > 0.1 && rms <= 1.0, "the sine's RMS is computed in Rust: {rms}");
        buf.extend([0.25f32; 100]);
        assert!(take_live_pcm_chunk(&mut buf, false).is_none(), "a 6 ms tail waits unless forced");
        let (tail, rms) = take_live_pcm_chunk(&mut buf, true).expect("speech-end flush drains the tail");
        assert_eq!(tail.len(), 100);
        assert!((rms - 0.25).abs() < 1e-6);
        assert!(buf.is_empty());
    }

    /// Phase 1.5: the ~350-400 MB Parakeet engine is not loaded at startup; it starts only when Classic offline speech
    /// or the wake word actually needs it.
    #[test]
    fn parakeet_is_not_loaded_until_requested() {
        let (tx, _rx) = mpsc::channel();
        let mut voice = Voice::new(None, None, tx);
        assert!(!voice.engine_started, "startup must not load the speech model");
        assert!(voice.engine.is_none(), "startup has no engine sender");
        voice.ensure_parakeet_loaded();
        assert!(!voice.engine_started && voice.engine.is_none(), "no model folder: nothing to load");
        let dir = std::env::temp_dir().join(format!("jarvis-voice-empty-model-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        voice.model_dir = Some(dir.clone());
        voice.ensure_parakeet_loaded();
        assert!(!voice.engine_started && voice.engine.is_none(), "weights absent: the engine stays unloaded");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The loopback transition decision used when a capture starts: speakers+AEC need a running reference, headphones or
    /// a non-AEC stream must idle it, and an already-correct state is left alone.
    #[test]
    fn loopback_action_starts_only_for_speaker_aec_and_stops_for_headphones() {
        assert_eq!(loopback_action(true, false, false), Some(true), "speaker AEC with loopback off: start it");
        assert_eq!(loopback_action(true, false, true), None, "speaker AEC with the reference running: leave it");
        assert_eq!(loopback_action(true, true, true), Some(false), "headphones: idle the loopback");
        assert_eq!(loopback_action(true, true, false), None, "headphones with no loopback: nothing to do");
        assert_eq!(loopback_action(false, false, true), Some(false), "no AEC: no loopback needed");
        assert_eq!(loopback_action(false, false, false), None);
    }

    #[test]
    fn duplex_command_enables_dsp_and_reports_capabilities() {
        // The duplex command starts/stops the real loopback and clears the global far-end ring: share the audio tests'
        // guard so a parallel test never sees its loopback flag flip underneath it.
        let _guard = crate::audio::GLOBAL_FAR_END.lock().unwrap();
        let (tx, rx) = mpsc::channel();
        let mut v = Voice::new(None, None, tx);
        v.handle(Ev::Cmd(json!({ "cmd": "duplex", "aec": true, "vad": true })));
        assert!(v.aec_on && v.vad_on, "the command turns both on");
        match rx.try_recv().expect("a capability report") {
            Ev::AudioCaps { aec, loopback: _, vad, vad_onnx, .. } => assert!(aec && vad && !vad_onnx, "no ONNX model: VAD falls back to DSP"),
            _ => panic!("unexpected event"),
        }
        v.handle(Ev::Cmd(json!({ "cmd": "duplex", "aec": false, "vad": false })));
        assert!(!v.aec_on && !v.vad_on);
    }

    #[test]
    fn loopback_stopped_event_re_emits_audio_caps_with_loopback_false() {
        // Shares the audio tests' guard: `loopback_active()` reads the process-global far-end running flag.
        let _guard = crate::audio::GLOBAL_FAR_END.lock().unwrap();
        let (tx, rx) = mpsc::channel();
        let mut v = Voice::new(None, None, tx);
        v.aec_on = true;
        v.vad_on = true;
        v.vad_onnx = Some(false);
        v.handle(Ev::LoopbackStopped);
        match rx.try_recv().expect("a fresh capability report") {
            Ev::AudioCaps { aec, loopback, vad, vad_onnx, .. } => {
                assert!(aec && vad, "the DSP is still on");
                assert!(!loopback, "a dead loopback can no longer be reported as available");
                assert!(!vad_onnx);
            }
            _ => panic!("unexpected event"),
        }
        // A late notification when AEC is off must not send stale caps to the sidecar.
        v.aec_on = false;
        v.handle(Ev::LoopbackStopped);
        assert!(rx.try_recv().is_err(), "no caps re-emit without AEC");
    }

    #[test]
    fn probe_vad_onnx_is_false_without_model_dir_and_when_file_is_corrupt() {
        let (tx, _rx) = mpsc::channel();
        let mut v = Voice::new(None, None, tx);
        assert!(!v.probe_vad_onnx(), "no model folder means no ONNX VAD");
        assert_eq!(v.vad_onnx, Some(false));

        let dir = std::env::temp_dir().join(format!("jarvis-voice-vad-test-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let model = dir.join("silero_vad.onnx");
        std::fs::write(&model, b"this is not an onnx model").expect("corrupt model file");
        v.voice_dir = Some(dir.clone());
        v.vad_onnx = None;
        assert!(!v.probe_vad_onnx(), "a corrupt model is not a usable ONNX VAD");
        assert_eq!(v.vad_onnx, Some(false));
        let _ = std::fs::remove_file(&model);
        let _ = std::fs::remove_dir(&dir);
    }

    #[test]
    fn live_toggle_hotkey_does_not_toggle_the_take_twice() {
        let (mut v, _jobs, wav) = voice();
        v.handle(Ev::Hotkey { slot: Slot::LiveToggle, pressed: true });
        assert_eq!(v.phase, Phase::Idle, "only the sidecar toggles the Live call");
        assert!(!v.live_mode, "the helper must not emit a second live_toggle");
        let _ = std::fs::remove_file(wav);
    }

    #[test]
    fn highlight_hotkey_emits_press_and_release_without_changing_phase() {
        assert_eq!(hotkey_events(Slot::Highlight.as_str(), true), vec![
            json!({ "type": "hotkey", "slot": "highlight", "pressed": true }),
        ]);
        assert_eq!(hotkey_events(Slot::Highlight.as_str(), false), vec![
            json!({ "type": "hotkey", "slot": "highlight", "pressed": false }),
        ]);
        let (tx, _events) = mpsc::channel();
        let mut v = Voice::new(None, None, tx);
        v.handle(Ev::Hotkey { slot: Slot::Highlight, pressed: true });
        assert_eq!(v.phase, Phase::Idle, "highlight never arms a take");
        assert!(v.source.is_none(), "and never opens the mic");
        v.handle(Ev::Hotkey { slot: Slot::Highlight, pressed: false });
        assert_eq!(v.phase, Phase::Idle, "nor does its release");
        assert!(!v.ptt_held, "highlight is not a push-to-talk slot");
    }

    #[test]
    fn ptt_press_holds_and_release_submits_the_take() {
        let (mut v, jobs, wav) = voice();
        v.handle(Ev::Hotkey { slot: Slot::Ptt, pressed: true });
        assert_eq!(v.phase, Phase::Holding, "press opens the mic and holds the take");
        assert!(v.source.is_some());
        v.on_level(0.5);
        // The talk chord going away must not end a take held by the PTT hotkey.
        let t = v.now();
        v.tick_keys(t, keys::Held { mods: 0, altgr: false });
        v.tick_keys(t + 5.0, keys::Held { mods: 0, altgr: false });
        assert_eq!(v.phase, Phase::Holding, "a released chord cannot submit a held PTT take");
        v.handle(Ev::Hotkey { slot: Slot::Ptt, pressed: false });
        assert_eq!(v.phase, Phase::Finishing, "release submits what was said");
        v.tail_until = Some(0.0);
        v.tick();
        let job = jobs.try_recv().expect("a closing read");
        assert!(job.last);
        v.on_text(job.take, "hello".into(), true);
        assert_eq!(v.phase, Phase::Idle);
        let _ = std::fs::remove_file(wav);
    }

    #[test]
    fn cloud_stt_wake_take_includes_wake_marker() {
        let wake = audio_take_message("AA==".into(), None, true);
        assert_eq!(wake["type"], "audio_take");
        assert_eq!(wake["wake"], true);
        assert_eq!(wake["via"], "wake");
        let normal = audio_take_message("AA==".into(), None, false);
        assert!(normal.get("wake").is_none());
    }

    #[test]
    fn wake_word_final_is_marked_for_the_ambient_gate() {
        let wake = final_message("what time is it".into(), None, true);
        assert_eq!(wake["wake"], true);
        assert_eq!(wake["via"], "wake");
        let normal = final_message("hello".into(), None, false);
        assert!(normal.get("wake").is_none(), "ordinary takes carry no wake marker");
        assert_eq!(final_message("hi".into(), Some(json!({ "file": "x.png" })), false)["area"]["file"], "x.png");
    }

    #[test]
    fn vad_and_abort_events_drive_the_session() {
        let (mut v, _jobs, wav) = voice();
        v.handle(Ev::Vad { speech: true, prob: 0.9 });
        assert!(v.vad_speech);
        v.handle(Ev::Vad { speech: false, prob: 0.1 });
        assert!(!v.vad_speech);
        v.toggle();
        assert_eq!(v.phase, Phase::HandsFree);
        v.handle(Ev::Hotkey { slot: Slot::Abort, pressed: true });
        assert_eq!(v.phase, Phase::Idle, "a global abort drops the take");
        let _ = std::fs::remove_file(wav);
    }

    #[test]
    fn words_ignores_case_and_punctuation() {
        assert_eq!(words("Turn on the, lights."), "turn on the lights");
        assert_eq!(words("  Hello   there "), words("hello there!"));
        assert_ne!(words("hello there"), words("hello there friend"));
    }

    #[test]
    fn toggle_without_a_speech_model_stays_idle() {
        let (tx, _events) = mpsc::channel();
        let mut v = Voice::new(None, None, tx);
        v.toggle();
        assert_eq!(v.phase, Phase::Idle);
        assert!(v.source.is_none());
    }

    #[test]
    fn a_toggled_take_with_nothing_said_ends_without_a_read() {
        let (mut v, jobs, wav) = voice();
        v.toggle();
        v.toggle();
        v.tail_until = Some(0.0);
        v.tick();
        assert!(jobs.try_recv().is_err(), "silence isn't read (Parakeet makes words up from it)");
        assert_eq!(v.phase, Phase::Idle);
        let _ = std::fs::remove_file(wav);
    }

    fn wake_cmd(v: &mut Voice, cmd: &str, on: bool) {
        v.handle(Ev::Cmd(json!({ "cmd": cmd, "on": on })));
    }

    // Wake listening with something said: the voice starts, then it's been going long enough to be read.
    fn heard_something(v: &mut Voice, jobs: &Receiver<Job>) -> Job {
        v.floor = NoiseFloor::default(); // a quiet room
        v.on_level(0.6);
        assert!(v.utter.is_some(), "a voice marks the start of what's said");
        v.utter_at -= WAKE_LONGEST;
        v.tick();
        let job = jobs.try_recv().expect("one wake read");
        assert!(job.wake && !job.last);
        v.tick();
        assert!(jobs.try_recv().is_err(), "one read per thing said, and one at a time");
        job
    }

    #[test]
    fn the_wake_phrase_starts_a_hands_free_take_without_itself() {
        let (mut v, jobs, wav) = voice();
        v.tick();
        assert_eq!(v.phase, Phase::Idle, "the wake word is off: the mic stays closed");
        assert!(v.source.is_none());
        wake_cmd(&mut v, "wake", true);
        v.tick();
        assert_eq!(v.phase, Phase::Wake);
        assert!(v.source.is_some(), "the mic is open for the phrase");
        let job = heard_something(&mut v, &jobs);
        v.handle(Ev::Text { take: job.take, text: "Hey Jarvis, what time".into(), last: false, wake: true });
        assert_eq!(v.phase, Phase::HandsFree);
        assert!(v.woke);
        assert_eq!(v.best, "what time");
        assert!(v.source.is_some(), "the same mic carries on into the take");
        // Live reads cover the phrase too; it comes off, also when a later reading of it no longer matches.
        v.on_text(v.take, "Hey Jarvis, what time is it".into(), false);
        assert_eq!(v.best, "what time is it");
        v.toggle();
        v.tail_until = Some(0.0);
        v.tick();
        let last = jobs.try_recv().expect("a closing read");
        assert!(last.last && !last.wake);
        v.on_text(last.take, "Hey Romy's, what time is it?".into(), true);
        assert_eq!(v.phase, Phase::Idle);
        assert_eq!(v.best, "what time is it?", "the final text is only the request");
        assert!(!v.woke);
        v.tick();
        assert_eq!(v.phase, Phase::Idle, "a short rest after a take before listening again");
        v.wake_cooldown_until = 0.0;
        v.tick();
        assert_eq!(v.phase, Phase::Wake);
        let _ = std::fs::remove_file(wav);
    }

    #[test]
    fn other_talk_keeps_listening_for_the_phrase() {
        let (mut v, jobs, wav) = voice();
        wake_cmd(&mut v, "wake", true);
        v.tick();
        let job = heard_something(&mut v, &jobs);
        v.handle(Ev::Text { take: job.take, text: "so I told him hey Jarvis".into(), last: false, wake: true });
        assert_eq!(v.phase, Phase::Wake, "not at the start: no take");
        assert!(!v.wake_reading);
        // Once it's quiet, the next thing said gets its own read; meanwhile only the last moment of sound is kept.
        v.voice_at -= WAKE_PAUSE;
        v.buf.lock().unwrap().extend(vec![0.0; RATE as usize * 3]);
        v.tick();
        assert!(v.utter.is_none());
        assert!(v.buf.lock().unwrap().len() <= (WAKE_KEEP * RATE as f64) as usize + RATE as usize / 10);
        heard_something(&mut v, &jobs);
        let _ = std::fs::remove_file(wav);
    }

    #[test]
    fn holding_the_wake_word_closes_the_mic_and_drops_its_read() {
        let (mut v, jobs, wav) = voice();
        wake_cmd(&mut v, "wake", true);
        v.tick();
        let job = heard_something(&mut v, &jobs);
        wake_cmd(&mut v, "wake_hold", true);
        assert_eq!(v.phase, Phase::Idle);
        assert!(v.source.is_none(), "the mic is off while Jarvis answers");
        v.handle(Ev::Text { take: job.take, text: "Hey Jarvis".into(), last: false, wake: true });
        v.tick();
        assert_eq!(v.phase, Phase::Idle, "the read that was under way doesn't wake it");
        wake_cmd(&mut v, "wake_hold", false);
        v.tick();
        assert_eq!(v.phase, Phase::Wake);
        wake_cmd(&mut v, "wake", false);
        assert_eq!(v.phase, Phase::Idle);
        assert!(v.source.is_none());
        let _ = std::fs::remove_file(wav);
    }

    #[test]
    fn the_talk_chord_during_wake_listening_starts_a_normal_take() {
        let (mut v, _jobs, wav) = voice();
        wake_cmd(&mut v, "wake", true);
        v.tick();
        assert_eq!(v.phase, Phase::Wake);
        let now = v.now();
        v.tick_keys(now, keys::Held { mods: v.chord, altgr: false });
        assert_eq!(v.phase, Phase::Armed);
        assert!(v.source.is_some(), "the mic opened again for the take");
        assert!(!v.woke);
        let _ = std::fs::remove_file(wav);
    }

    #[test]
    fn wake_listening_backs_off_when_the_mic_keeps_failing() {
        let (mut v, _jobs, wav) = voice();
        let waits: Vec<f64> = (0..5)
            .map(|_| {
                v.wake_started_at = 100.0;
                v.back_off_wake(101.0);
                v.wake_retry_at - 101.0
            })
            .collect();
        assert_eq!(waits, [5.0, 30.0, 120.0, 600.0, 600.0]);
        let _ = std::fs::remove_file(wav);
    }

    #[test]
    fn a_mic_error_tells_the_app_why() {
        let v = mic_error(&MicError::new("busy", "device in use"));
        assert_eq!(v["code"], "no_input", "the code older app builds already handle");
        assert_eq!(v["reason"], "busy");
        assert_eq!(v["message"], "device in use");
    }

    #[test]
    fn losing_the_mic_mid_take_ends_it_and_idle_ignores_it() {
        let (mut v, _jobs, wav) = voice();
        v.handle(Ev::AudioFailed(MicError::new("lost", "unplugged")));
        assert_eq!(v.phase, Phase::Idle, "nothing to end while idle");
        v.toggle();
        assert_eq!(v.phase, Phase::HandsFree);
        v.handle(Ev::AudioFailed(MicError::new("lost", "unplugged")));
        assert_eq!(v.phase, Phase::Idle, "the take ends");
        assert!(v.source.is_none(), "the microphone is off");
        let _ = std::fs::remove_file(wav);
    }

    #[test]
    fn talk_chord_can_be_disabled_and_highlight_is_separate() {
        let (mut v, _jobs, wav) = voice();
        v.set_chord(&[]);
        assert_eq!(v.chord, 0, "empty chord turns modifier talk off");
        v.set_highlight(&["control".into(), "command".into()]);
        assert_ne!(v.highlight_chord, 0);
        // Talk chord off still ignores modifier presses for talk, while highlight arms only on highlight_chord.
        let t0 = v.now();
        v.tick_highlight(t0, keys::Held { mods: 0, altgr: false });
        v.tick_keys(t0, keys::Held { mods: keys::CONTROL | keys::OPTION, altgr: false });
        assert_eq!(v.phase, Phase::Idle);
        v.tick_highlight(t0 + 0.01, keys::Held { mods: v.highlight_chord, altgr: false });
        assert!(v.highlight_down, "highlight chord arms highlight separately from talk");
        assert_eq!(v.phase, Phase::Idle, "highlight never puts Talk into Armed");
        // Releasing highlight past debounce clears highlight_down.
        v.tick_highlight(t0 + 0.01, keys::Held { mods: 0, altgr: false });
        v.tick_highlight(t0 + 0.2, keys::Held { mods: 0, altgr: false });
        assert!(!v.highlight_down);
        v.set_highlight(&["off".into()]);
        assert_eq!(v.highlight_chord, 0);
        let _ = std::fs::remove_file(wav);
    }

    #[test]
    fn live_mode_talk_chord_never_arms_highlight_and_highlight_shortcut_cancels() {
        let (mut v, _jobs, wav) = voice();
        v.set_live_mode(true);
        v.set_highlight(&["control".into(), "command".into()]);
        let t0 = v.now();
        v.tick_highlight(t0, keys::Held { mods: 0, altgr: false });
        v.tick_keys(t0, keys::Held { mods: v.chord, altgr: false });
        assert_eq!(v.phase, Phase::Armed);
        assert!(!v.highlight_down, "holding the talk chord in live mode never arms highlight");
        // Return to idle by releasing talk chord cleanly.
        v.tick_keys(t0 + 0.01, keys::Held { mods: 0, altgr: false });
        v.tick_keys(t0 + 0.2, keys::Held { mods: 0, altgr: false });
        assert_eq!(v.phase, Phase::Idle);
        // Holding highlight while live opens highlight_opened_live, and an extra modifier cancels it cleanly.
        v.tick_highlight(t0 + 0.3, keys::Held { mods: v.highlight_chord, altgr: false });
        assert!(v.highlight_down);
        assert!(v.highlight_opened_live);
        v.tick_highlight(t0 + 0.35, keys::Held { mods: v.highlight_chord | keys::SHIFT, altgr: false });
        assert!(!v.highlight_down);
        assert!(!v.highlight_opened_live);
        assert!(v.highlight_blocked);
        let _ = std::fs::remove_file(wav);
    }

    fn chord_held() -> keys::Held {
        keys::Held { mods: keys::CONTROL | keys::OPTION, altgr: false }
    }

    fn altgr_chord_held() -> keys::Held {
        keys::Held { mods: keys::CONTROL | keys::OPTION, altgr: true }
    }

    fn no_mods() -> keys::Held {
        keys::Held { mods: 0, altgr: false }
    }

    #[test]
    fn holding_ctrl_left_alt_arms_holds_and_finishes_on_release() {
        let (mut v, _jobs, wav) = voice();
        let t0 = v.now();
        let held = chord_held();
        v.tick_keys_with(t0, held, [0; 4]);
        assert_eq!(v.phase, Phase::Armed, "Ctrl+left Alt arms a talk");
        v.tick_keys_with(t0 + 0.01, held, [0; 4]);
        assert_eq!(v.phase, Phase::Armed);
        v.tick_keys_with(t0 + TAP_LIMIT + 0.01, held, [0; 4]);
        assert_eq!(v.phase, Phase::Holding, "holding past the tap limit is push-to-talk");
        v.tick_keys_with(t0 + 0.5, no_mods(), [0; 4]);
        assert_eq!(v.phase, Phase::Holding, "one released frame isn't enough");
        v.tick_keys_with(t0 + 0.5 + RELEASE_DEBOUNCE + 0.01, no_mods(), [0; 4]);
        assert_eq!(v.phase, Phase::Finishing, "releasing past the debounce sends the take");
        let _ = std::fs::remove_file(wav);
    }

    #[test]
    fn ctrl_right_alt_is_a_talk_chord_not_a_shortcut() {
        // Holding it talks, exactly like Ctrl+left Alt.
        let (mut v, _jobs, wav) = voice();
        let t0 = v.now();
        let held = altgr_chord_held();
        v.tick_keys_with(t0, held, [0; 4]);
        assert_eq!(v.phase, Phase::Armed);
        v.tick_keys_with(t0 + TAP_LIMIT + 0.01, held, [0; 4]);
        assert_eq!(v.phase, Phase::Holding, "Ctrl+RightAlt holds like Ctrl+left Alt");
        v.tick_keys_with(t0 + 0.5, no_mods(), [0; 4]);
        v.tick_keys_with(t0 + 0.5 + RELEASE_DEBOUNCE + 0.01, no_mods(), [0; 4]);
        assert_eq!(v.phase, Phase::Finishing);
        let _ = std::fs::remove_file(wav);

        // A quick tap starts hands-free.
        let (mut v, _jobs, wav) = voice();
        let t0 = v.now();
        v.tick_keys_with(t0, held, [0; 4]);
        assert_eq!(v.phase, Phase::Armed);
        v.tick_keys_with(t0 + 0.05, no_mods(), [0; 4]);
        v.tick_keys_with(t0 + 0.05 + RELEASE_DEBOUNCE + 0.01, no_mods(), [0; 4]);
        assert_eq!(v.phase, Phase::HandsFree, "a quick Ctrl+RightAlt tap starts hands-free");
        let _ = std::fs::remove_file(wav);

        // In live mode a tap opens Live and returns to Idle without cancelling the take.
        let (tx, _events) = mpsc::channel();
        let mut v = Voice::new(None, None, tx);
        v.set_live_mode(true);
        let t0 = v.now();
        v.tick_keys_with(t0, held, [0; 4]);
        assert_eq!(v.phase, Phase::Armed);
        let take_after_arm = v.take;
        v.tick_keys_with(t0 + 0.05, no_mods(), [0; 4]);
        v.tick_keys_with(t0 + 0.05 + RELEASE_DEBOUNCE + 0.01, no_mods(), [0; 4]);
        assert_eq!(v.phase, Phase::Idle);
        assert_eq!(v.take, take_after_arm, "a tap in live mode is not cancelled");
    }

    #[test]
    fn altgr_plus_a_letter_is_a_shortcut_not_a_talk() {
        let (mut v, _jobs, wav) = voice();
        let t0 = v.now();
        let held = altgr_chord_held();
        v.tick_keys_with(t0, held, [0; 4]);
        assert_eq!(v.phase, Phase::Armed);
        v.tick_keys_with(t0 + 0.01, held, keys::mask_with_vk(b'Q' as u16));
        assert_eq!(v.phase, Phase::Idle, "AltGr+Q types a character: not a talk");
        assert!(v.blocked, "and the still-held chord doesn't re-arm");
        let _ = std::fs::remove_file(wav);
    }

    #[test]
    fn an_extra_modifier_on_the_talk_chord_is_a_shortcut() {
        let (mut v, _jobs, wav) = voice();
        let t0 = v.now();
        v.tick_keys_with(t0, chord_held(), [0; 4]);
        assert_eq!(v.phase, Phase::Armed);
        let with_shift = keys::Held { mods: keys::CONTROL | keys::OPTION | keys::SHIFT, altgr: false };
        v.tick_keys_with(t0 + 0.01, with_shift, [0; 4]);
        assert_eq!(v.phase, Phase::Idle);
        assert!(v.blocked, "a chord plus Shift is a shortcut");
        let _ = std::fs::remove_file(wav);
    }

    #[test]
    fn a_key_already_down_when_the_chord_arms_is_not_a_shortcut() {
        let (mut v, _jobs, wav) = voice();
        let t0 = v.now();
        let held = chord_held();
        let typing = keys::mask_with_vk(b'A' as u16);
        v.tick_keys_with(t0, held, typing);
        assert_eq!(v.phase, Phase::Armed);
        v.tick_keys_with(t0 + 0.01, held, typing);
        v.tick_keys_with(t0 + TAP_LIMIT + 0.01, held, typing);
        assert_eq!(v.phase, Phase::Holding, "a key still releasing from typing isn't a shortcut");
        let _ = std::fs::remove_file(wav);
    }

    #[test]
    fn a_new_modifier_cancels_the_highlight_chord() {
        let (mut v, _jobs, wav) = voice();
        v.set_highlight(&["control".into(), "command".into()]);
        let t0 = v.now();
        v.tick_highlight_with(t0, no_mods(), [0; 4]); // a clean frame clears the "set just now" block
        let chord = keys::Held { mods: v.highlight_chord, altgr: false };
        v.tick_highlight_with(t0 + 0.01, chord, [0; 4]);
        assert!(v.highlight_down);
        let right_alt = keys::Held { mods: v.highlight_chord | keys::OPTION, altgr: true };
        v.tick_highlight_with(t0 + 0.02, right_alt, [0; 4]);
        assert!(!v.highlight_down, "the chord plus right Alt is a shortcut");
        assert!(v.highlight_blocked);
        let _ = std::fs::remove_file(wav);
    }

    /// Tap the chord once and return the moment hands-free came on.
    fn tap_hands_free(v: &mut Voice, t0: f64) -> f64 {
        v.tick_keys_with(t0, chord_held(), [0; 4]);
        assert_eq!(v.phase, Phase::Armed);
        v.tick_keys_with(t0 + 0.01, no_mods(), [0; 4]);
        let at = t0 + 0.01 + RELEASE_DEBOUNCE + 0.001;
        v.tick_keys_with(at, no_mods(), [0; 4]);
        assert_eq!(v.phase, Phase::HandsFree);
        assert!(v.hands_free);
        at
    }

    #[test]
    fn a_tap_session_ignores_silence() {
        let (mut v, _jobs, wav) = voice();
        let t0 = v.now();
        let hf = tap_hands_free(&mut v, t0);
        v.tick_keys_with(hf + 30.0, no_mods(), [0; 4]);
        assert_eq!(v.phase, Phase::HandsFree, "silence never ends a tap session");
        assert!(v.hands_free);
        assert!(v.source.is_some(), "the mic stays open");
        let _ = std::fs::remove_file(wav);
    }

    #[test]
    fn a_pause_sends_one_take_then_hands_free_rearms() {
        let (mut v, jobs, wav) = voice();
        let t0 = v.now();
        let hf = tap_hands_free(&mut v, t0);
        assert!(v.source.is_some());
        v.spoke = true;
        v.on_text(v.take, "hello there".into(), false);
        let spoken_at = v.now();
        v.voice_at = spoken_at;
        v.heard_at = spoken_at;
        v.tick_keys_with(hf + PAUSE_ENDS + 0.2, no_mods(), [0; 4]);
        assert_eq!(v.phase, Phase::Finishing, "a pause sends that utterance");
        // The mic's tail is over: the whole utterance goes for one last read.
        v.close_take(v.now());
        let job = jobs.try_recv().expect("one closing read");
        assert!(job.last);
        assert!(v.source.is_none(), "the mic is off while the take is read");
        v.on_text(job.take, "hello there".into(), true);
        assert_eq!(v.phase, Phase::HandsFree, "the tap session stays on");
        assert!(v.hands_free);
        assert!(v.source.is_some(), "the mic reopened for the next utterance");
        assert!(v.best.is_empty());
        assert!(jobs.try_recv().is_err(), "one take per utterance");
        v.tick_keys_with(hf + 20.0, no_mods(), [0; 4]);
        assert_eq!(v.phase, Phase::HandsFree, "and it keeps listening after the take");
        let _ = std::fs::remove_file(wav);
    }

    #[test]
    fn a_second_tap_turns_hands_free_off() {
        let (mut v, jobs, wav) = voice();
        let t0 = v.now();
        let hf = tap_hands_free(&mut v, t0);
        v.tick_keys_with(hf + 5.0, chord_held(), [0; 4]);
        assert_eq!(v.phase, Phase::HandsFree, "the press waits to see tap or hold");
        v.tick_keys_with(hf + 5.1, no_mods(), [0; 4]);
        assert_eq!(v.phase, Phase::Idle);
        assert!(!v.hands_free);
        assert!(v.source.is_none(), "the mic is off");
        assert!(jobs.try_recv().is_err(), "no empty take");
        v.tick_keys_with(hf + 30.0, no_mods(), [0; 4]);
        assert_eq!(v.phase, Phase::Idle, "and it stays off");
        let _ = std::fs::remove_file(wav);
    }

    #[test]
    fn holding_in_hands_free_is_push_to_talk_then_resumes() {
        let (mut v, _jobs, wav) = voice();
        let t0 = v.now();
        let hf = tap_hands_free(&mut v, t0);
        v.tick_keys_with(hf + 5.0, chord_held(), [0; 4]);
        v.tick_keys_with(hf + 5.0 + TAP_LIMIT + 0.01, chord_held(), [0; 4]);
        assert_eq!(v.phase, Phase::Holding, "a held press becomes push-to-talk");
        assert!(v.hands_free);
        v.tick_keys_with(hf + 6.0, no_mods(), [0; 4]);
        v.tick_keys_with(hf + 6.0 + RELEASE_DEBOUNCE + 0.01, no_mods(), [0; 4]);
        assert_eq!(v.phase, Phase::Finishing);
        v.close_take(v.now());
        assert_eq!(v.phase, Phase::HandsFree, "letting go resumes hands-free");
        assert!(v.hands_free);
        assert!(v.source.is_some(), "the mic reopened");
        let _ = std::fs::remove_file(wav);
    }

    #[test]
    fn cancel_ends_hands_free_and_stops_the_mic() {
        let (mut v, jobs, wav) = voice();
        let t0 = v.now();
        let hf = tap_hands_free(&mut v, t0);
        v.tick_keys_with(hf + 5.0, no_mods(), [0; 4]);
        assert!(v.source.is_some());
        v.handle(Ev::Hotkey { slot: Slot::Abort, pressed: true });
        assert_eq!(v.phase, Phase::Idle);
        assert!(!v.hands_free);
        assert!(v.source.is_none(), "abort stops the mic");
        assert!(jobs.try_recv().is_err(), "nothing is sent");
        let _ = std::fs::remove_file(wav);
    }
}

