//! Multi-slot global hotkeys with key swallowing.
//!
//! The config is pure data (so it can be parsed and tested anywhere); the Windows implementation installs a
//! low-level keyboard hook on its own message-pumping thread, returns `1` for a registered combo so the
//! foreground app never sees the key, and falls back to `RegisterHotKey` if a hook can't be installed.
//! Unhooking happens when the engine is stopped or reconfigured.

use crate::keys;
use serde_json::Value;
use std::sync::mpsc::Sender;

/// Slots are in priority order: a global abort always wins over a normal hotkey on the same chord.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Slot {
    Abort,
    Ptt,
    LiveToggle,
    Mute,
    Highlight,
}

impl Slot {
    pub const ALL: [Slot; 5] = [Slot::Abort, Slot::Ptt, Slot::LiveToggle, Slot::Mute, Slot::Highlight];

    pub fn index(self) -> usize {
        match self {
            Slot::Abort => 0,
            Slot::Ptt => 1,
            Slot::LiveToggle => 2,
            Slot::Mute => 3,
            Slot::Highlight => 4,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Slot::Abort => "abort",
            Slot::Ptt => "ptt",
            Slot::LiveToggle => "live_toggle",
            Slot::Mute => "mute",
            Slot::Highlight => "highlight",
        }
    }

    pub fn from_str(s: &str) -> Option<Self> {
        match s.to_ascii_lowercase().replace(['-', ' '], "_").as_str() {
            // The sidecar's panel uses camelCase slot ids; accept both it and the wire event names.
            "abort" | "emergency_abort" | "emergencyabort" => Some(Slot::Abort),
            "ptt" | "push_to_talk" | "talk" => Some(Slot::Ptt),
            "live_toggle" | "livetoggle" | "live" | "toggle" => Some(Slot::LiveToggle),
            "mute" | "quick_mute" | "quickmute" => Some(Slot::Mute),
            "highlight" | "ink" => Some(Slot::Highlight),
            _ => None,
        }
    }
}

/// A key combination: required modifiers and a virtual key, or `key == 0` for a modifier pair (e.g. ctrl+shift).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Combo {
    pub mods: u8,
    pub key: u16,
}

fn modifier(name: &str) -> Option<u8> {
    match name {
        "control" | "ctrl" => Some(keys::CONTROL),
        "option" | "alt" => Some(keys::OPTION),
        "shift" => Some(keys::SHIFT),
        "command" | "cmd" | "win" | "super" | "meta" => Some(keys::COMMAND),
        _ => None,
    }
}

/// Virtual-key codes for the keys people bind to shortcuts (the Win32 values, also used for matching in tests).
fn key_vk(name: &str) -> Option<u16> {
    if let Some(rest) = name.strip_prefix('f') {
        if let Ok(n) = rest.parse::<u16>() {
            return (1..=24).contains(&n).then_some(0x6F + n);
        }
    }
    // The panel records accelerators as "KeyV" / "Digit1"; plain "v" / "1" are accepted too.
    let name = name.strip_prefix("key").unwrap_or(name);
    let name = name.strip_prefix("digit").unwrap_or(name);
    if name.len() == 1 {
        let c = name.as_bytes()[0];
        if c.is_ascii_lowercase() {
            return Some(c.to_ascii_uppercase() as u16);
        }
        if c.is_ascii_digit() {
            return Some(c as u16);
        }
    }
    Some(match name {
        "space" | "spacebar" => 0x20,
        "escape" | "esc" => 0x1B,
        "enter" | "return" => 0x0D,
        "tab" => 0x09,
        "backspace" => 0x08,
        "delete" | "del" => 0x2E,
        "insert" => 0x2D,
        "home" => 0x24,
        "end" => 0x23,
        "pageup" | "pgup" => 0x21,
        "pagedown" | "pgdn" => 0x22,
        "up" => 0x26,
        "down" => 0x28,
        "left" => 0x25,
        "right" => 0x27,
        "minus" => 0xBD,
        "equals" | "equal" => 0xBB,
        "comma" => 0xBC,
        "period" | "dot" => 0xBE,
        "slash" => 0xBF,
        "semicolon" => 0xBA,
        "apostrophe" | "quote" => 0xDE,
        "backtick" => 0xC0,
        "lbracket" => 0xDB,
        "rbracket" => 0xDD,
        "backslash" => 0xDC,
        _ => return None,
    })
}

impl Combo {
    /// Parses `"ctrl+space"`, `"ctrl+shift+m"`, `"alt+escape"`, `"f9"`, `"ctrl+shift"` or `"off"`/empty.
    pub fn parse(input: &str) -> Option<Self> {
        let tokens: Vec<&str> = input.split('+').map(str::trim).filter(|s| !s.is_empty()).collect();
        if tokens.is_empty() || tokens.iter().any(|t| t.eq_ignore_ascii_case("off") || t.eq_ignore_ascii_case("none")) {
            return None;
        }
        let mut mods = 0u8;
        let mut key = 0u16;
        for t in tokens {
            let lower = t.to_ascii_lowercase();
            if let Some(m) = modifier(&lower) {
                mods |= m;
            } else if let Some(vk) = key_vk(&lower) {
                if key != 0 {
                    return None; // two non-modifier keys is not a combo
                }
                key = vk;
            } else {
                return None;
            }
        }
        if mods == 0 && key == 0 {
            None
        } else {
            Some(Self { mods, key })
        }
    }

    /// Whether this combo is satisfied by an event. Modifier pairs match when every required modifier is held.
    pub fn matches(&self, mods: u8, vk: u16) -> bool {
        if self.key == 0 {
            self.mods != 0 && mods & self.mods == self.mods
        } else {
            vk == self.key && mods & self.mods == self.mods
        }
    }

    /// Win32 `RegisterHotKey` modifier flags for the fallback path.
    #[cfg(windows)]
    fn hotkey_flags(&self) -> u32 {
        use windows_sys::Win32::UI::Input::KeyboardAndMouse::{MOD_ALT, MOD_CONTROL, MOD_SHIFT, MOD_WIN};
        let mut f = 0;
        if self.mods & keys::CONTROL != 0 {
            f |= MOD_CONTROL;
        }
        if self.mods & keys::OPTION != 0 {
            f |= MOD_ALT;
        }
        if self.mods & keys::SHIFT != 0 {
            f |= MOD_SHIFT;
        }
        if self.mods & keys::COMMAND != 0 {
            f |= MOD_WIN;
        }
        f
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct HotkeysConfig {
    slots: [Option<Combo>; 5],
}

impl HotkeysConfig {
    pub fn from_json(msg: &Value) -> Self {
        let mut out = Self::default();
        let Some(map) = msg.get("slots").unwrap_or(msg).as_object() else { return out };
        for (name, value) in map {
            let Some(slot) = Slot::from_str(name) else { continue };
            let combo = match value {
                Value::String(s) => Combo::parse(s),
                // Also accept the existing modifier-array format used by the panel keybinds.
                Value::Array(a) => {
                    let mut mods = 0u8;
                    let mut ok = !a.is_empty();
                    for v in a {
                        if let Some(m) = v.as_str().and_then(modifier) {
                            mods |= m;
                        } else {
                            ok = false;
                        }
                    }
                    ok.then_some(Combo { mods, key: 0 })
                }
                _ => None,
            };
            out.slots[slot.index()] = combo;
        }
        out
    }

    pub fn set(&mut self, slot: Slot, combo: Option<Combo>) {
        self.slots[slot.index()] = combo;
    }

    pub fn get(&self, slot: Slot) -> Option<&Combo> {
        self.slots[slot.index()].as_ref()
    }

    pub fn is_empty(&self) -> bool {
        self.slots.iter().all(Option::is_none)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct KeyEvent {
    pub vk: u16,
    pub pressed: bool,
    pub mods: u8,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Hit {
    pub slot: Slot,
    pub pressed: bool,
    /// The combo was swallowed: the foreground app must not receive the key.
    pub swallow: bool,
}

/// Edge-triggered matcher: a held key fires once, and modifier pairs fire on the last modifier going down.
#[derive(Default)]
pub struct Decider {
    active: [bool; 5],
    mods_down: u8,
}

impl Decider {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn on_event(&mut self, cfg: &HotkeysConfig, ev: KeyEvent) -> Option<Hit> {
        let mod_bit = keys::mod_from_vk(ev.vk);
        if let Some(b) = mod_bit {
            if ev.pressed {
                self.mods_down |= b;
            } else {
                self.mods_down &= !b;
            }
        }
        // For a non-modifier key the hook passes the modifier state with the event; use it directly.
        let mods = if mod_bit.is_some() { self.mods_down } else { ev.mods | self.mods_down };
        let mut found = None;
        for (i, slot) in Slot::ALL.iter().enumerate() {
            let Some(combo) = cfg.get(*slot) else { continue };
            let all_mods = mods & combo.mods == combo.mods;
            // A hold ends when the main key goes up OR when a required modifier is released first. Otherwise
            // releasing Ctrl before Space leaves the slot stuck "active" and the next press never fires.
            if self.active[i] && !ev.pressed {
                let own_key = combo.key != 0 && ev.vk == combo.key;
                let broke_mod = mod_bit.is_some_and(|b| b & combo.mods != 0) && !all_mods;
                if own_key || broke_mod {
                    self.active[i] = false;
                    if found.is_none() {
                        found = Some(Hit { slot: *slot, pressed: false, swallow: true });
                    }
                    continue;
                }
            }
            if combo.key == 0 {
                if combo.mods != 0 && all_mods && ev.pressed && mod_bit.is_some() && !self.active[i] {
                    self.active[i] = true;
                    if found.is_none() {
                        found = Some(Hit { slot: *slot, pressed: true, swallow: true });
                    }
                }
            } else if ev.vk == combo.key && all_mods && ev.pressed && !self.active[i] {
                self.active[i] = true;
                if found.is_none() {
                    found = Some(Hit { slot: *slot, pressed: true, swallow: true });
                }
            }
        }
        found
    }
}

/// What the engine sends to the main loop (which turns it into `{"type":"hotkey",...}` / `{"type":"abort"}`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct HotkeyEvent {
    pub slot: Slot,
    pub pressed: bool,
}

/// Windows hook engine. `Send` for the channel only; the hook itself is thread-affine.
/// In the `RegisterHotKey` fallback (`WM_HOTKEY` only fires on key-down), a held slot ends as soon as either
/// the main key or any required modifier is no longer down.
pub fn fallback_released(key_down: bool, mods: u8, combo: &Combo) -> bool {
    !key_down || (mods & combo.mods) != combo.mods
}

#[cfg(windows)]
pub mod platform {
    use super::*;
    use std::mem::zeroed;
    use std::ptr::{null, null_mut};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex, OnceLock};
    use std::thread::{self, JoinHandle};
    use std::time::Duration;
    use windows_sys::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CallNextHookEx, PeekMessageW, SetWindowsHookExW, TranslateMessage, UnhookWindowsHookEx, HHOOK, MSG,
        HC_ACTION, PM_REMOVE, WH_KEYBOARD_LL, WM_HOTKEY, WM_KEYDOWN, WM_KEYUP, WM_SYSKEYDOWN, WM_SYSKEYUP,
    };

    struct Context {
        cfg: HotkeysConfig,
        decider: Decider,
        tx: Sender<HotkeyEvent>,
        /// Stored as an integer so the global `Mutex` stays `Sync` (raw Win32 handles are not `Send`).
        hook: usize,
    }

    static CTX: OnceLock<Mutex<Option<Context>>> = OnceLock::new();

    // SAFETY: the hook only reads the KBDLLHOOKSTRUCT Windows gives us, locks a short-lived mutex and either
    // returns 1 (swallow) or calls the next hook. It never blocks on the app's main thread.
    unsafe extern "system" fn hook_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        if code == HC_ACTION as i32 {
            let kbd = &*(lparam as *const windows_sys::Win32::UI::WindowsAndMessaging::KBDLLHOOKSTRUCT);
            let down = wparam == WM_KEYDOWN as WPARAM || wparam == WM_SYSKEYDOWN as WPARAM;
            let up = wparam == WM_KEYUP as WPARAM || wparam == WM_SYSKEYUP as WPARAM;
            if down || up {
                let vk = kbd.vkCode as u16;
                let bit = keys::mod_from_vk(vk).unwrap_or(0);
                let mut mods = keys::held().mods;
                if down {
                    mods |= bit;
                }
                if up {
                    mods &= !bit;
                }
                let mut swallow = false;
                if let Some(lock) = CTX.get() {
                    if let Ok(mut guard) = lock.lock() {
                        if let Some(c) = guard.as_mut() {
                            if let Some(hit) = c.decider.on_event(&c.cfg, KeyEvent { vk, pressed: down, mods }) {
                                let _ = c.tx.send(HotkeyEvent { slot: hit.slot, pressed: hit.pressed });
                                swallow = hit.swallow;
                            }
                        }
                    }
                }
                if swallow {
                    return 1;
                }
            }
        }
        CallNextHookEx(null_mut(), code, wparam, lparam)
    }

    /// Owns the hook thread. Dropping or reconfiguring it unhooks before anything else is installed.
    pub struct Engine {
        tx: Sender<HotkeyEvent>,
        cfg: HotkeysConfig,
        stop: Arc<AtomicBool>,
        thread: Option<JoinHandle<()>>,
    }

    impl Engine {
        pub fn start(cfg: HotkeysConfig, tx: Sender<HotkeyEvent>) -> Self {
            let stop = Arc::new(AtomicBool::new(false));
            let thread = Self::spawn(cfg.clone(), tx.clone(), stop.clone());
            Self { tx, cfg, stop, thread: Some(thread) }
        }

        fn spawn(cfg: HotkeysConfig, tx: Sender<HotkeyEvent>, stop: Arc<AtomicBool>) -> JoinHandle<()> {
            thread::spawn(move || {
                // For combos with a real key, install a low-level hook (it can swallow keys). If that fails —
                // locked-down session, no module handle — fall back to RegisterHotKey on this same thread.
                let hook = unsafe { SetWindowsHookExW(WH_KEYBOARD_LL, Some(hook_proc), get_module_handle_for_hook(), 0) };
                let fallback: Vec<(i32, Combo)> = if hook.is_null() {
                    Slot::ALL
                        .iter()
                        .filter_map(|slot| cfg.get(*slot).filter(|c| c.key != 0).map(|c| (slot.index() as i32 + 1, c.clone())))
                        .collect()
                } else {
                    Vec::new()
                };
                if hook.is_null() {
                    for (id, combo) in &fallback {
                        unsafe {
                            windows_sys::Win32::UI::Input::KeyboardAndMouse::RegisterHotKey(null_mut(), *id, combo.hotkey_flags(), combo.key as u32);
                        }
                    }
                }
                {
                    let mut guard = CTX.get_or_init(|| Mutex::new(None)).lock().unwrap();
                    *guard = Some(Context { cfg, decider: Decider::new(), tx, hook: hook as usize });
                }
                let mut msg: MSG = unsafe { zeroed() };
                let mut fallback_active: Vec<(Slot, Combo)> = Vec::new();
                while !stop.load(Ordering::Relaxed) {
                    unsafe {
                        while PeekMessageW(&mut msg, null_mut(), 0, 0, PM_REMOVE) != 0 {
                            if msg.message == WM_HOTKEY {
                                let idx = (msg.wParam as i32) - 1;
                                if (0..Slot::ALL.len()).contains(&(idx as usize)) {
                                    let slot = Slot::ALL[idx as usize];
                                    if let Some(lock) = CTX.get() {
                                        if let Ok(guard) = lock.lock() {
                                            if let Some(c) = guard.as_ref() {
                                                let _ = c.tx.send(HotkeyEvent { slot, pressed: true });
                                                if let Some(combo) = c.cfg.get(slot).cloned() {
                                                    if !fallback_active.iter().any(|(s, _)| *s == slot) {
                                                        fallback_active.push((slot, combo));
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                            TranslateMessage(&msg);
                            windows_sys::Win32::UI::WindowsAndMessaging::DispatchMessageW(&msg);
                        }
                    }
                    if !fallback_active.is_empty() {
                        let held_mods = crate::keys::held().mods;
                        let mut i = 0;
                        while i < fallback_active.len() {
                            let (slot, ref combo) = fallback_active[i];
                            let key_down = unsafe {
                                (windows_sys::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState(combo.key as i32) as u16) & 0x8000 != 0
                            };
                            if fallback_released(key_down, held_mods, combo) {
                                if let Some(lock) = CTX.get() {
                                    if let Ok(guard) = lock.lock() {
                                        if let Some(c) = guard.as_ref() {
                                            let _ = c.tx.send(HotkeyEvent { slot, pressed: false });
                                        }
                                    }
                                }
                                fallback_active.swap_remove(i);
                            } else {
                                i += 1;
                            }
                        }
                    }
                    thread::sleep(Duration::from_millis(5));
                }
                unsafe {
                    if let Some(lock) = CTX.get() {
                        if let Some(c) = lock.lock().unwrap().take() {
                            if c.hook != 0 {
                                UnhookWindowsHookEx(c.hook as HHOOK);
                            }
                        }
                    }
                    for (id, _) in &fallback {
                        windows_sys::Win32::UI::Input::KeyboardAndMouse::UnregisterHotKey(null_mut(), *id);
                    }
                }
            })
        }

        pub fn reconfigure(&mut self, cfg: HotkeysConfig) {
            self.stop();
            self.cfg = cfg;
            self.thread = Some(Self::spawn(self.cfg.clone(), self.tx.clone(), self.stop.clone()));
        }

        pub fn stop(&mut self) {
            self.stop.store(true, Ordering::Relaxed);
            if let Some(t) = self.thread.take() {
                let _ = t.join();
            }
            if self.thread.is_none() {
                self.stop.store(false, Ordering::Relaxed);
            }
        }
    }

    impl Drop for Engine {
        fn drop(&mut self) {
            self.stop();
        }
    }

    // Keep the unsafe call in one place: a global hook needs a module handle, and the EXE's handle is fine.
    unsafe fn get_module_handle_for_hook() -> windows_sys::Win32::Foundation::HINSTANCE {
        unsafe { windows_sys::Win32::System::LibraryLoader::GetModuleHandleW(null()) }
    }

}

#[cfg(not(windows))]
pub mod platform {
    use super::*;

    /// No keyboard hook off Windows: the config is still accepted and the sidecar's keybinds keep working.
    pub struct Engine;

    impl Engine {
        pub fn start(_cfg: HotkeysConfig, _tx: Sender<HotkeyEvent>) -> Self {
            Self
        }
        pub fn reconfigure(&mut self, _cfg: HotkeysConfig) {}
        pub fn stop(&mut self) {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_all_combo_forms_and_refuses_garbage() {
        let c = |s: &str| Combo::parse(s);
        let ctrl_space = c("ctrl+space").expect("a valid combo");
        assert!(ctrl_space.matches(keys::CONTROL, 0x20));
        assert!(!ctrl_space.matches(0, 0x20), "the modifier is required");
        assert!(!ctrl_space.matches(keys::CONTROL, b'A' as u16), "the key is required");
        assert_eq!(c("ctrl+space"), Some(Combo { mods: keys::CONTROL, key: 0x20 }));
        assert_eq!(c("ctrl+shift+m"), Some(Combo { mods: keys::CONTROL | keys::SHIFT, key: b'M' as u16 }));
        assert_eq!(c("alt+escape"), Some(Combo { mods: keys::OPTION, key: 0x1B }));
        assert_eq!(c("F9"), Some(Combo { mods: 0, key: 0x78 }));
        assert_eq!(c("Control+Shift+KeyV"), Some(Combo { mods: keys::CONTROL | keys::SHIFT, key: b'V' as u16 }));
        assert_eq!(c("Control+Alt+KeyM"), Some(Combo { mods: keys::CONTROL | keys::OPTION, key: b'M' as u16 }));
        assert_eq!(c("ctrl+shift"), Some(Combo { mods: keys::CONTROL | keys::SHIFT, key: 0 }));
        assert_eq!(c("off"), None);
        assert_eq!(c(""), None);
        assert_eq!(c("ctrl+nope"), None);
        assert_eq!(c("a+b"), None, "two non-modifier keys are not a combo");
    }

    #[test]
    fn parses_multi_slot_config_from_json() {
        let cfg = HotkeysConfig::from_json(&json!({
            "cmd": "hotkeys",
            "slots": {
                "ptt": "ctrl+space",
                "live_toggle": "ctrl+shift+m",
                "mute": "alt+m",
                "highlight": ["control", "command"],
                "abort": "alt+escape"
            }
        }));
        assert_eq!(cfg.get(Slot::Ptt), Some(&Combo { mods: keys::CONTROL, key: 0x20 }));
        assert_eq!(cfg.get(Slot::LiveToggle), Some(&Combo { mods: keys::CONTROL | keys::SHIFT, key: b'M' as u16 }));
        assert_eq!(cfg.get(Slot::Mute), Some(&Combo { mods: keys::OPTION, key: b'M' as u16 }));
        assert_eq!(cfg.get(Slot::Highlight), Some(&Combo { mods: keys::CONTROL | keys::COMMAND, key: 0 }));
        assert_eq!(cfg.get(Slot::Abort), Some(&Combo { mods: keys::OPTION, key: 0x1B }));
        // The panel's exact camelCase slots and KeyV-style accelerators (from platform.mjs).
        let cfg = HotkeysConfig::from_json(&json!({ "slots": {
            "ptt": "Control+Shift+KeyV", "liveToggle": "Control+Shift+KeyB", "quickMute": "Control+Shift+KeyM",
            "highlight": "Control+Shift+KeyH", "emergencyAbort": "Control+Shift+KeyX" } }));
        assert_eq!(cfg.get(Slot::Ptt), Some(&Combo { mods: keys::CONTROL | keys::SHIFT, key: b'V' as u16 }));
        assert_eq!(cfg.get(Slot::LiveToggle), Some(&Combo { mods: keys::CONTROL | keys::SHIFT, key: b'B' as u16 }));
        assert_eq!(cfg.get(Slot::Mute), Some(&Combo { mods: keys::CONTROL | keys::SHIFT, key: b'M' as u16 }));
        assert_eq!(cfg.get(Slot::Highlight), Some(&Combo { mods: keys::CONTROL | keys::SHIFT, key: b'H' as u16 }));
        assert_eq!(cfg.get(Slot::Abort), Some(&Combo { mods: keys::CONTROL | keys::SHIFT, key: b'X' as u16 }));
        // Unknown slots and null values are ignored, never a crash.
        let cfg = HotkeysConfig::from_json(&json!({ "slots": { "wat": "ctrl+a", "ptt": null } }));
        assert!(cfg.is_empty());
    }

    #[test]
    fn match_and_swallow_decision_is_edge_triggered() {
        let mut cfg = HotkeysConfig::default();
        cfg.set(Slot::Ptt, Combo::parse("ctrl+space"));
        let mut d = Decider::new();
        let down = KeyEvent { vk: 0x20, pressed: true, mods: keys::CONTROL };
        assert_eq!(d.on_event(&cfg, down), Some(Hit { slot: Slot::Ptt, pressed: true, swallow: true }));
        assert_eq!(d.on_event(&cfg, down), None, "a held key fires only once");
        let up = KeyEvent { vk: 0x20, pressed: false, mods: keys::CONTROL };
        assert_eq!(d.on_event(&cfg, up), Some(Hit { slot: Slot::Ptt, pressed: false, swallow: true }));
        assert_eq!(d.on_event(&cfg, down), Some(Hit { slot: Slot::Ptt, pressed: true, swallow: true }));
        // A different key is never swallowed and doesn't fire a slot.
        assert_eq!(d.on_event(&cfg, KeyEvent { vk: b'J' as u16, pressed: true, mods: keys::CONTROL }), None);
    }

    #[test]
    fn highlight_slot_decider_is_edge_triggered_and_swallowed() {
        let mut cfg = HotkeysConfig::default();
        cfg.set(Slot::Highlight, Combo::parse("ctrl+h"));
        let mut d = Decider::new();
        let down = KeyEvent { vk: b'H' as u16, pressed: true, mods: keys::CONTROL };
        assert_eq!(d.on_event(&cfg, down), Some(Hit { slot: Slot::Highlight, pressed: true, swallow: true }));
        assert_eq!(d.on_event(&cfg, down), None, "a held highlight key fires only once");
        let up = KeyEvent { vk: b'H' as u16, pressed: false, mods: keys::CONTROL };
        assert_eq!(d.on_event(&cfg, up), Some(Hit { slot: Slot::Highlight, pressed: false, swallow: true }));
        assert_eq!(d.on_event(&cfg, up), None, "the release edge fires only once");
        // Keys outside the combo pass through untouched; the slot rearms for the next press.
        assert_eq!(d.on_event(&cfg, KeyEvent { vk: b'J' as u16, pressed: true, mods: keys::CONTROL }), None);
        assert_eq!(d.on_event(&cfg, down), Some(Hit { slot: Slot::Highlight, pressed: true, swallow: true }));
    }

    #[test]
    fn releasing_a_modifier_before_the_main_key_ends_the_hold() {
        let mut cfg = HotkeysConfig::default();
        cfg.set(Slot::Ptt, Combo::parse("ctrl+space"));
        let mut d = Decider::new();
        let ctrl = KeyEvent { vk: 0x11, pressed: true, mods: keys::CONTROL };
        let space = KeyEvent { vk: 0x20, pressed: true, mods: keys::CONTROL };
        assert_eq!(d.on_event(&cfg, ctrl), None);
        assert_eq!(d.on_event(&cfg, space), Some(Hit { slot: Slot::Ptt, pressed: true, swallow: true }));
        // Ctrl goes up while Space is still held: the hold must end, not get stuck active.
        let ctrl_up = KeyEvent { vk: 0x11, pressed: false, mods: 0 };
        assert_eq!(d.on_event(&cfg, ctrl_up), Some(Hit { slot: Slot::Ptt, pressed: false, swallow: true }));
        assert_eq!(d.on_event(&cfg, KeyEvent { vk: 0x20, pressed: false, mods: 0 }), None);
        // A fresh chord works again.
        assert_eq!(d.on_event(&cfg, ctrl), None);
        assert_eq!(d.on_event(&cfg, space), Some(Hit { slot: Slot::Ptt, pressed: true, swallow: true }));
    }

    #[test]
    fn modifier_pairs_fire_on_the_last_modifier() {
        let mut cfg = HotkeysConfig::default();
        cfg.set(Slot::Mute, Combo::parse("ctrl+shift"));
        let mut d = Decider::new();
        let ctrl = KeyEvent { vk: 0x11, pressed: true, mods: keys::CONTROL };
        assert_eq!(d.on_event(&cfg, ctrl), None);
        let shift = KeyEvent { vk: 0x10, pressed: true, mods: keys::CONTROL | keys::SHIFT };
        assert_eq!(d.on_event(&cfg, shift), Some(Hit { slot: Slot::Mute, pressed: true, swallow: true }));
        assert_eq!(d.on_event(&cfg, shift), None);
        let shift_up = KeyEvent { vk: 0x10, pressed: false, mods: keys::CONTROL };
        assert_eq!(d.on_event(&cfg, shift_up), Some(Hit { slot: Slot::Mute, pressed: false, swallow: true }));
        assert_eq!(d.on_event(&cfg, shift), Some(Hit { slot: Slot::Mute, pressed: true, swallow: true }));
    }

    #[test]
    fn emergency_abort_wins_and_is_swallowed() {
        let mut cfg = HotkeysConfig::default();
        cfg.set(Slot::Ptt, Combo::parse("alt+escape"));
        cfg.set(Slot::Abort, Combo::parse("alt+escape"));
        let mut d = Decider::new();
        let alt = KeyEvent { vk: 0x12, pressed: true, mods: keys::OPTION };
        assert_eq!(d.on_event(&cfg, alt), None);
        let esc = KeyEvent { vk: 0x1B, pressed: true, mods: keys::OPTION };
        let hit = d.on_event(&cfg, esc).expect("abort fired");
        assert_eq!(hit.slot, Slot::Abort, "abort has priority over PTT on the same chord");
        assert!(hit.swallow, "the foreground app never receives the abort key");
    }

    #[test]
    fn register_hotkey_fallback_detects_key_and_modifier_release() {
        let c = Combo::parse("ctrl+space").unwrap();
        assert!(!fallback_released(true, keys::CONTROL, &c));
        assert!(fallback_released(false, keys::CONTROL, &c), "main key released");
        assert!(fallback_released(true, 0, &c), "modifier released before main key");
    }
}
