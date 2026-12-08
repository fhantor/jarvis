// The talk chord (Win32 key state on Windows, the X server's on Linux X11 sessions) and the Windows microphone
// privacy switches.
// Modifier bits: control, option (Alt), shift, command (Win), the same names the Mac helper uses.

pub const CONTROL: u8 = 1;
pub const OPTION: u8 = 2;
pub const SHIFT: u8 = 4;
pub const COMMAND: u8 = 8;

/// Which modifier bit a Win32 virtual key represents (used by the global hotkey hook to track modifier state).
/// Left/right variants count alike; right Alt (AltGr on some layouts) counts as Option, for chords too.
pub fn mod_from_vk(vk: u16) -> Option<u8> {
    match vk {
        0x10 | 0xA0 | 0xA1 => Some(SHIFT),       // VK_SHIFT, VK_LSHIFT, VK_RSHIFT
        0x11 | 0xA2 | 0xA3 => Some(CONTROL),     // VK_CONTROL, VK_LCONTROL, VK_RCONTROL
        0x12 | 0xA4 | 0xA5 => Some(OPTION),      // VK_MENU, VK_LMENU, VK_RMENU
        0x5B | 0x5C => Some(COMMAND),            // VK_LWIN, VK_RWIN
        _ => None,
    }
}

pub fn mask(names: &[String]) -> Option<u8> {
    let mut m = 0u8;
    for n in names {
        m |= match n.to_lowercase().as_str() {
            "control" | "ctrl" => CONTROL,
            "option" | "alt" => OPTION,
            "shift" => SHIFT,
            "command" | "cmd" | "win" => COMMAND,
            _ => return None,
        };
    }
    (names.len() == 2 && m.count_ones() == 2).then_some(m)
}

#[derive(Clone, Copy)]
pub struct Held {
    pub mods: u8,
    // Right Alt is AltGr on many layouts (Windows reports it as Ctrl+Alt), used to type characters such
    // as @ or €. It counts as the chord's Alt like the left one; this only records that it was the right key.
    pub altgr: bool,
}

/// The modifier bits for an OS-independent key state. Both Alt keys count as Option; `altgr` records the
/// right one (it types characters, but it is still Alt, so Ctrl+RightAlt is the Control+Option chord).
pub fn held_from_vks(ctrl: bool, lalt: bool, ralt: bool, shift: bool, win: bool) -> Held {
    let mut mods = 0;
    if ctrl {
        mods |= CONTROL;
    }
    if lalt || ralt {
        mods |= OPTION;
    }
    if shift {
        mods |= SHIFT;
    }
    if win {
        mods |= COMMAND;
    }
    Held { mods, altgr: ralt }
}

/// The non-modifier keys held at one moment: one bit per virtual key, 0x00..=0xFF. Fixed size and `Copy`, so
/// the 15 ms tick can snapshot and compare it without allocating.
pub type KeyMask = [u64; 4];

/// Whether a virtual key is one someone actually pressed: not a modifier, an IME key, a packet or a sentinel.
/// IME, packet and sentinel codes are skipped because some are permanently "down" or appear out of nowhere.
pub fn is_non_modifier_vk(vk: u16) -> bool {
    (0x08..=0xFE).contains(&vk)
        && !matches!(vk, 0x10..=0x12 | 0x5B | 0x5C | 0xA0..=0xA5 | 0x15..=0x1A | 0x1C..=0x1F | 0xE5 | 0xE7 | 0xF6..=0xFE)
}

/// The mask with just `vk` set (all zeros for codes outside 0x00..=0xFF).
pub fn mask_with_vk(vk: u16) -> KeyMask {
    let mut m = [0u64; 4];
    if vk < 256 {
        m[vk as usize / 64] |= 1u64 << (vk % 64);
    }
    m
}

/// Whether a key went down since the chord was pressed: a bit in `now` that wasn't in `held_at_arm`.
pub fn has_new_key(held_at_arm: KeyMask, now: KeyMask) -> bool {
    (0..4).any(|i| now[i] & !held_at_arm[i] != 0)
}

#[cfg(windows)]
mod imp {
    use super::*;
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState;

    fn down(vk: i32) -> bool {
        // SAFETY: plain Win32 call with a virtual-key code; no pointers involved.
        unsafe { (GetAsyncKeyState(vk) as u16) & 0x8000 != 0 }
    }

    const VK_SHIFT: i32 = 0x10;
    const VK_CONTROL: i32 = 0x11;
    const VK_LMENU: i32 = 0xA4;
    const VK_RMENU: i32 = 0xA5;
    const VK_LWIN: i32 = 0x5B;
    const VK_RWIN: i32 = 0x5C;

    pub fn held() -> Held {
        held_from_vks(down(VK_CONTROL), down(VK_LMENU), down(VK_RMENU), down(VK_SHIFT), down(VK_LWIN) || down(VK_RWIN))
    }

    /// Every non-modifier key held, for comparing against the keys that were down when a chord was pressed.
    pub fn other_keys_mask() -> KeyMask {
        let mut m = [0u64; 4];
        for vk in 0x08u16..=0xFE {
            if is_non_modifier_vk(vk) && down(vk as i32) {
                m[vk as usize / 64] |= 1u64 << (vk % 64);
            }
        }
        m
    }

    /// Any non-modifier key held (mouse buttons don't count).
    #[allow(dead_code)] // chords compare masks now; the yes/no query stays for other callers
    pub fn other_key_down() -> bool {
        other_keys_mask() != [0u64; 4]
    }

    /// Windows has no prompt for desktop apps: the microphone is either allowed or switched off in
    /// Settings > Privacy & security > Microphone (for the whole PC, for this user, or for desktop apps).
    pub fn mic_allowed() -> bool {
        use windows_sys::Win32::System::Registry::{RegGetValueW, HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, RRF_RT_REG_SZ};
        const KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\microphone";
        let wide = |s: &str| s.encode_utf16().chain(Some(0)).collect::<Vec<u16>>();
        let denied = |root: HKEY, sub: &str| {
            let (sub, name) = (wide(sub), wide("Value"));
            let mut buf = [0u16; 16];
            let mut size = (buf.len() * 2) as u32;
            // SAFETY: valid NUL-terminated strings and a buffer whose byte size is passed in `size`.
            let rc = unsafe { RegGetValueW(root, sub.as_ptr(), name.as_ptr(), RRF_RT_REG_SZ, std::ptr::null_mut(), buf.as_mut_ptr().cast(), &mut size) };
            rc == 0 && String::from_utf16_lossy(&buf[..(size as usize / 2).saturating_sub(1)]).eq_ignore_ascii_case("Deny")
        };
        !(denied(HKEY_LOCAL_MACHINE, KEY) || denied(HKEY_CURRENT_USER, KEY) || denied(HKEY_CURRENT_USER, &format!(r"{KEY}\NonPackaged")))
    }
}

/// X11's modifier state (Shift 1, Control 4, Mod1 = Alt 8, Mod4 = Super 64) as the chord's bits. Lock, Num Lock
/// and Mod5 (AltGr, which X11 doesn't report as Ctrl+Alt) aren't part of any chord.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn mods_from_x11(mask: u16) -> u8 {
    let mut mods = 0;
    for (bit, m) in [(0x04, CONTROL), (0x08, OPTION), (0x01, SHIFT), (0x40, COMMAND)] {
        if mask & bit != 0 {
            mods |= m;
        }
    }
    mods
}

/// Any key held that isn't a modifier: X11's key bitmap (one bit per keycode), less the keycodes in its modifier map.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn other_key(keymap: &[u8], modifiers: &[u8]) -> bool {
    (8..keymap.len() * 8).any(|k| keymap[k / 8] & (1 << (k % 8)) != 0 && !modifiers.contains(&(k as u8)))
}

/// Whether the keyboard can be watched: only on an X11 session. On Wayland an X11 client (through XWayland) sees
/// keys only while an X11 window has the keyboard, so there the talk shortcut is `jarvis --talk` ({"cmd":"toggle"}).
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn x11_session(session_type: Option<&str>, wayland_display: Option<&str>, display: Option<&str>) -> bool {
    let wayland = session_type.is_some_and(|s| s.eq_ignore_ascii_case("wayland")) || wayland_display.is_some_and(|s| !s.is_empty());
    !wayland && display.is_some_and(|s| !s.is_empty())
}

#[cfg(target_os = "linux")]
mod imp {
    use super::*;
    use std::sync::OnceLock;
    use x11rb::connection::Connection;
    use x11rb::protocol::xproto::ConnectionExt;
    use x11rb::rust_connection::RustConnection;

    struct X {
        conn: RustConnection,
        root: u32,
        modifiers: Vec<u8>,
    }

    // One connection for the helper's life; None on Wayland or when the X server can't be reached.
    fn x() -> Option<&'static X> {
        static X11: OnceLock<Option<X>> = OnceLock::new();
        X11.get_or_init(|| {
            let env = |k: &str| std::env::var(k).ok();
            if !x11_session(env("XDG_SESSION_TYPE").as_deref(), env("WAYLAND_DISPLAY").as_deref(), env("DISPLAY").as_deref()) {
                crate::log("not an X11 session: the talk keys can't be watched (use jarvis --talk)");
                return None;
            }
            let (conn, screen) = x11rb::connect(None).map_err(|e| crate::log(&format!("X11: {e}"))).ok()?;
            let root = conn.setup().roots.get(screen)?.root;
            let modifiers = conn.get_modifier_mapping().ok()?.reply().ok()?.keycodes;
            Some(X { conn, root, modifiers })
        })
        .as_ref()
    }

    pub fn held() -> Held {
        // The pointer query carries the modifier state, whichever window has the keyboard.
        let mask = x().and_then(|x| x.conn.query_pointer(x.root).ok()?.reply().ok()).map_or(0, |r| u16::from(r.mask));
        Held { mods: mods_from_x11(mask), altgr: false }
    }

    /// X11's key bitmap (one bit per keycode) as the mask, less the keycodes in its modifier map. Keycodes fit
    /// in the mask (X11 keycodes are 8-bit).
    pub fn other_keys_mask() -> KeyMask {
        let Some(x) = x() else { return [0; 4] };
        let Some(keys) = x.conn.query_keymap().ok().and_then(|c| c.reply().ok()).map(|r| r.keys) else {
            return [0; 4];
        };
        let mut m = [0u64; 4];
        for k in 8..(keys.len() * 8).min(256) {
            if keys[k / 8] & (1 << (k % 8)) != 0 && !x.modifiers.contains(&(k as u8)) {
                m[k / 64] |= 1u64 << (k % 64);
            }
        }
        m
    }

    #[allow(dead_code)] // chords compare masks now; the yes/no query stays for other callers
    pub fn other_key_down() -> bool {
        other_keys_mask() != [0u64; 4]
    }

    /// No privacy switch to read: PipeWire and PulseAudio hand the microphone to desktop apps.
    pub fn mic_allowed() -> bool {
        true
    }
}

// Elsewhere there's no hotkey (only {"cmd":"listen"} starts a take) and no privacy switch to read.
#[cfg(not(any(windows, target_os = "linux")))]
mod imp {
    use super::*;
    pub fn held() -> Held {
        Held { mods: 0, altgr: false }
    }
    pub fn other_keys_mask() -> KeyMask {
        [0; 4]
    }
    #[allow(dead_code)] // chords compare masks now; the yes/no query stays for other callers
    pub fn other_key_down() -> bool {
        false
    }
    pub fn mic_allowed() -> bool {
        true
    }
}

pub use imp::*;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn virtual_keys_map_to_modifier_bits() {
        assert_eq!(mod_from_vk(0x11), Some(CONTROL));
        assert_eq!(mod_from_vk(0xA2), Some(CONTROL));
        assert_eq!(mod_from_vk(0x10), Some(SHIFT));
        assert_eq!(mod_from_vk(0xA5), Some(OPTION));
        assert_eq!(mod_from_vk(0x5C), Some(COMMAND));
        assert_eq!(mod_from_vk(b'M' as u16), None);
    }

    #[test]
    fn chords_need_two_different_known_modifiers() {
        let m = |a: &[&str]| mask(&a.iter().map(|s| s.to_string()).collect::<Vec<_>>());
        assert_eq!(m(&["control", "option"]), Some(CONTROL | OPTION));
        assert_eq!(m(&["Ctrl", "shift"]), Some(CONTROL | SHIFT));
        assert_eq!(m(&["command", "option"]), Some(COMMAND | OPTION));
        assert_eq!(m(&["control", "control"]), None);
        assert_eq!(m(&["control"]), None);
        assert_eq!(m(&["control", "option", "shift"]), None);
        assert_eq!(m(&["control", "hyper"]), None);
    }

    #[test]
    fn x11_modifier_state_maps_to_chord_bits() {
        assert_eq!(mods_from_x11(0x04 | 0x08), CONTROL | OPTION);
        assert_eq!(mods_from_x11(0x01 | 0x40), SHIFT | COMMAND);
        // Caps Lock (2), Num Lock (16) and AltGr (128) never count.
        assert_eq!(mods_from_x11(0x02 | 0x10 | 0x80), 0);
        assert_eq!(mods_from_x11(0x04 | 0x10), CONTROL);
    }

    #[test]
    fn a_held_key_that_is_not_a_modifier_counts() {
        let mut map = [0u8; 32];
        let modifiers = [37u8, 64, 0, 0, 50, 133];
        assert!(!other_key(&map, &modifiers));
        map[37 / 8] |= 1 << (37 % 8); // Control_L
        map[64 / 8] |= 1 << (64 % 8); // Alt_L
        assert!(!other_key(&map, &modifiers), "only the chord's own keys are down");
        map[39 / 8] |= 1 << (39 % 8); // S
        assert!(other_key(&map, &modifiers));
    }

    #[test]
    fn both_alt_keys_are_option_and_right_alt_is_altgr() {
        let left = held_from_vks(false, true, false, false, false);
        assert_eq!(left.mods, OPTION, "left Alt is the chord's Option");
        assert!(!left.altgr);
        let right = held_from_vks(false, false, true, false, false);
        assert_eq!(right.mods, OPTION, "right Alt is the chord's Option too");
        assert!(right.altgr);
        let ctrl_right = held_from_vks(true, false, true, false, false);
        assert_eq!(ctrl_right.mods, CONTROL | OPTION, "Ctrl+RightAlt is the Control+Option chord");
        assert!(ctrl_right.altgr);
        let all = held_from_vks(true, true, false, true, true);
        assert_eq!(all.mods, CONTROL | OPTION | SHIFT | COMMAND);
        assert!(!all.altgr);
        assert_eq!(held_from_vks(false, false, false, false, false).mods, 0);
    }

    #[test]
    fn is_non_modifier_vk_skips_modifiers_and_ime_sentinels() {
        for vk in [0x10, 0x11, 0x12, 0x5B, 0x5C, 0xA0, 0xA1, 0xA2, 0xA3, 0xA4, 0xA5] {
            assert!(!is_non_modifier_vk(vk), "{vk:#x} is a modifier");
        }
        for vk in [0x15, 0x16, 0x17, 0x18, 0x19, 0x1A, 0x1C, 0x1D, 0x1E, 0x1F, 0xE5, 0xE7, 0xF6, 0xFE] {
            assert!(!is_non_modifier_vk(vk), "{vk:#x} is an IME, packet or sentinel key");
        }
        for vk in [0x08, 0x1B, 0x20, b'A' as u16, b'Q' as u16, 0x30] {
            assert!(is_non_modifier_vk(vk), "{vk:#x} is a real key");
        }
        assert!(!is_non_modifier_vk(0x07), "below the useful range");
        assert!(!is_non_modifier_vk(0xFF), "above the useful range");
    }

    #[test]
    fn a_new_key_is_only_one_that_was_not_held_when_arming() {
        let a = mask_with_vk(b'A' as u16);
        let q = mask_with_vk(b'Q' as u16);
        assert_eq!(a[1], 1 << 1, "A (0x41) lives in the second word");
        assert_eq!(mask_with_vk(0x100), [0; 4], "codes outside the mask are ignored");
        assert!(!has_new_key([0; 4], [0; 4]));
        assert!(!has_new_key(a, a), "a key already down at arm time isn't new");
        let mut both = a;
        for i in 0..4 {
            both[i] |= q[i];
        }
        assert!(has_new_key(a, both), "a key pressed after arming is new");
        assert!(!has_new_key(both, a), "letting go of keys doesn't make new ones");
    }

    #[test]
    fn keys_are_only_watched_on_x11_sessions() {
        assert!(x11_session(Some("x11"), None, Some(":0")));
        assert!(x11_session(None, None, Some(":99")), "Xvfb sets no session type");
        assert!(!x11_session(Some("wayland"), Some("wayland-0"), Some(":0")), "XWayland's DISPLAY doesn't make it X11");
        assert!(!x11_session(None, Some("wayland-0"), Some(":0")));
        assert!(!x11_session(Some("Wayland"), None, Some(":0")));
        assert!(!x11_session(Some("tty"), None, None));
        assert!(!x11_session(Some("x11"), Some(""), Some("")));
    }
}
