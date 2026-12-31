//! What the helper knows about DOM keyboard events on every host.

/// DOM `code`, its Linux evdev code, and its PS/2 set 1 scancode (`0xE0xx` when extended).
const PHYSICAL_KEYS: &[(&str, u8, u16)] = &[
    ("Escape", 1, 0x01),
    ("Digit1", 2, 0x02),
    ("Digit2", 3, 0x03),
    ("Digit3", 4, 0x04),
    ("Digit4", 5, 0x05),
    ("Digit5", 6, 0x06),
    ("Digit6", 7, 0x07),
    ("Digit7", 8, 0x08),
    ("Digit8", 9, 0x09),
    ("Digit9", 10, 0x0a),
    ("Digit0", 11, 0x0b),
    ("Minus", 12, 0x0c),
    ("Equal", 13, 0x0d),
    ("Backspace", 14, 0x0e),
    ("Tab", 15, 0x0f),
    ("KeyQ", 16, 0x10),
    ("KeyW", 17, 0x11),
    ("KeyE", 18, 0x12),
    ("KeyR", 19, 0x13),
    ("KeyT", 20, 0x14),
    ("KeyY", 21, 0x15),
    ("KeyU", 22, 0x16),
    ("KeyI", 23, 0x17),
    ("KeyO", 24, 0x18),
    ("KeyP", 25, 0x19),
    ("BracketLeft", 26, 0x1a),
    ("BracketRight", 27, 0x1b),
    ("Enter", 28, 0x1c),
    ("ControlLeft", 29, 0x1d),
    ("KeyA", 30, 0x1e),
    ("KeyS", 31, 0x1f),
    ("KeyD", 32, 0x20),
    ("KeyF", 33, 0x21),
    ("KeyG", 34, 0x22),
    ("KeyH", 35, 0x23),
    ("KeyJ", 36, 0x24),
    ("KeyK", 37, 0x25),
    ("KeyL", 38, 0x26),
    ("Semicolon", 39, 0x27),
    ("Quote", 40, 0x28),
    ("Backquote", 41, 0x29),
    ("ShiftLeft", 42, 0x2a),
    ("Backslash", 43, 0x2b),
    ("KeyZ", 44, 0x2c),
    ("KeyX", 45, 0x2d),
    ("KeyC", 46, 0x2e),
    ("KeyV", 47, 0x2f),
    ("KeyB", 48, 0x30),
    ("KeyN", 49, 0x31),
    ("KeyM", 50, 0x32),
    ("Comma", 51, 0x33),
    ("Period", 52, 0x34),
    ("Slash", 53, 0x35),
    ("ShiftRight", 54, 0x36),
    ("NumpadMultiply", 55, 0x37),
    ("AltLeft", 56, 0x38),
    ("Space", 57, 0x39),
    ("CapsLock", 58, 0x3a),
    ("F1", 59, 0x3b),
    ("F2", 60, 0x3c),
    ("F3", 61, 0x3d),
    ("F4", 62, 0x3e),
    ("F5", 63, 0x3f),
    ("F6", 64, 0x40),
    ("F7", 65, 0x41),
    ("F8", 66, 0x42),
    ("F9", 67, 0x43),
    ("F10", 68, 0x44),
    // Windows tells these two apart by the extended flag alone.
    ("NumLock", 69, 0xe045),
    ("Pause", 119, 0x45),
    ("ScrollLock", 70, 0x46),
    ("Numpad7", 71, 0x47),
    ("Numpad8", 72, 0x48),
    ("Numpad9", 73, 0x49),
    ("NumpadSubtract", 74, 0x4a),
    ("Numpad4", 75, 0x4b),
    ("Numpad5", 76, 0x4c),
    ("Numpad6", 77, 0x4d),
    ("NumpadAdd", 78, 0x4e),
    ("Numpad1", 79, 0x4f),
    ("Numpad2", 80, 0x50),
    ("Numpad3", 81, 0x51),
    ("Numpad0", 82, 0x52),
    ("NumpadDecimal", 83, 0x53),
    ("IntlBackslash", 86, 0x56),
    ("F11", 87, 0x57),
    ("F12", 88, 0x58),
    ("IntlRo", 89, 0x73),
    ("NumpadEnter", 96, 0xe01c),
    ("ControlRight", 97, 0xe01d),
    ("NumpadDivide", 98, 0xe035),
    ("PrintScreen", 99, 0xe037),
    ("AltRight", 100, 0xe038),
    ("Home", 102, 0xe047),
    ("ArrowUp", 103, 0xe048),
    ("PageUp", 104, 0xe049),
    ("ArrowLeft", 105, 0xe04b),
    ("ArrowRight", 106, 0xe04d),
    ("End", 107, 0xe04f),
    ("ArrowDown", 108, 0xe050),
    ("PageDown", 109, 0xe051),
    ("Insert", 110, 0xe052),
    ("Delete", 111, 0xe053),
    ("NumpadEqual", 117, 0x59),
    ("IntlYen", 124, 0x7d),
    ("MetaLeft", 125, 0xe05b),
    ("MetaRight", 126, 0xe05c),
    ("ContextMenu", 127, 0xe05d),
    ("F13", 183, 0x64),
    ("F14", 184, 0x65),
    ("F15", 185, 0x66),
    ("F16", 186, 0x67),
    ("F17", 187, 0x68),
    ("F18", 188, 0x69),
    ("F19", 189, 0x6a),
    ("F20", 190, 0x6b),
    ("F21", 191, 0x6c),
    ("F22", 192, 0x6d),
    ("F23", 193, 0x6e),
    ("F24", 194, 0x76),
];

fn physical_key(code: &str) -> Option<&'static (&'static str, u8, u16)> {
    PHYSICAL_KEYS.iter().find(|(name, ..)| *name == code)
}

/// The DOM `code` of the key that usually carries a named DOM `key`, for viewers that send no
/// `code` (on-screen keyboards). Most named keys share their name with their `code`.
pub fn code_for_key(key: &str) -> Option<&'static str> {
    match key {
        "Shift" => Some("ShiftLeft"),
        "Control" => Some("ControlLeft"),
        "Alt" => Some("AltLeft"),
        "Meta" | "OS" | "Super" => Some("MetaLeft"),
        _ => physical_key(key).map(|(name, ..)| *name),
    }
}

/// The evdev code of a DOM `code`. X servers on Linux number keys as evdev plus eight.
#[cfg(any(target_os = "linux", test))]
pub fn evdev_code(code: &str) -> Option<u8> {
    physical_key(code).map(|(_, evdev, _)| *evdev)
}

/// The set 1 scancode of a DOM `code` and whether it carries the extended prefix.
#[cfg(any(windows, test))]
pub fn scancode(code: &str) -> Option<(u16, bool)> {
    physical_key(code).map(|(_, _, scancode)| (scancode & 0xff, scancode >> 8 == 0xe0))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_dom_codes_to_each_host_numbering() {
        assert_eq!(evdev_code("KeyA"), Some(30));
        assert_eq!(scancode("KeyA"), Some((0x1e, false)));
        assert_eq!(evdev_code("ArrowLeft"), Some(105));
        assert_eq!(scancode("ArrowLeft"), Some((0x4b, true)));
        assert_eq!(scancode("NumLock"), Some((0x45, true)));
        assert_eq!(scancode("Pause"), Some((0x45, false)));
        assert_eq!(evdev_code("Unidentified"), None);
        assert_eq!(scancode(""), None);
    }

    #[test]
    fn names_each_key_once() {
        for (index, (name, evdev, scancode)) in PHYSICAL_KEYS.iter().enumerate() {
            for (other, other_evdev, other_scancode) in &PHYSICAL_KEYS[index + 1..] {
                assert_ne!(name, other);
                assert_ne!(evdev, other_evdev, "{name} {other}");
                assert_ne!(scancode, other_scancode, "{name} {other}");
            }
        }
    }

    #[test]
    fn finds_a_code_for_named_keys() {
        assert_eq!(code_for_key("Enter"), Some("Enter"));
        assert_eq!(code_for_key("Shift"), Some("ShiftLeft"));
        assert_eq!(code_for_key("Meta"), Some("MetaLeft"));
        assert_eq!(code_for_key("Unidentified"), None);
    }
}
