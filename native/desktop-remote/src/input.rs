//! Turns viewer input into host input, and remembers what is held so it can always be let go.
//!
//! Keys follow one rule on every host: a key that types a character is sent as the host key
//! that types the same character, whatever key the viewer's own layout had it on. A character
//! the host layout cannot type as things stand is typed directly instead of pressing a key.

use crate::protocol::{Command, KeyAction, MouseAction, MouseButton};

const ALT: u32 = 1;
const CTRL: u32 = 2;
const META: u32 = 4;
const SHIFT: u32 = 8;

/// DOM wheel px that make one notch of a host wheel, for hosts that scroll in notches. A notch
/// scrolls most applications about this far, so touch and trackpad scrolling track the finger.
pub const WHEEL_NOTCH_PX: f64 = 60.0;
#[cfg(any(target_os = "linux", test))]
const MAX_WHEEL_NOTCHES: f64 = 20.0;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Button {
    Left,
    Middle,
    Right,
}

impl Button {
    fn of(button: MouseButton) -> Option<Self> {
        match button {
            MouseButton::None => None,
            MouseButton::Left => Some(Self::Left),
            MouseButton::Middle => Some(Self::Middle),
            MouseButton::Right => Some(Self::Right),
        }
    }

    /// The button's bit in a DOM `buttons` mask.
    fn mask(self) -> u32 {
        match self {
            Self::Left => 1,
            Self::Right => 2,
            Self::Middle => 4,
        }
    }
}

/// How one host injects input. Nothing here can fail: an adapter that loses its display
/// remembers that and reports it from its next `Desktop::pump` or `Desktop::capture`.
pub trait Backend {
    /// A host key, in whatever form `key` needs to press and later release it.
    type Key: Copy + PartialEq;

    /// Moves the pointer to a point in native screen px, already inside the screen.
    fn pointer(&mut self, x: i32, y: i32);
    /// `click_count` is the viewer's: 1 for a single click, 2 for the second of a double click.
    /// Hosts that time double clicks themselves ignore it.
    fn button(&mut self, button: Button, pressed: bool, click_count: u32);
    /// Scrolls at the pointer by DOM wheel px: positive is down and right.
    fn wheel(&mut self, delta_x: f64, delta_y: f64);
    fn key(&mut self, key: Self::Key, pressed: bool);
    /// The viewer's keyboard repeated a key that is still held. Hosts that repeat held keys
    /// themselves ignore this; the others press the key again.
    fn key_repeat(&mut self, key: Self::Key);
    /// The key that types `ch` right now, given the host layout and whether Shift is held
    /// (`shift` is the viewer's, which was forwarded). None if no key would.
    fn char_key(&mut self, ch: char, shift: bool) -> Option<Self::Key>;
    /// The key for the character of a shortcut such as Ctrl+C: the host layout's key for `ch`
    /// whatever its shift level, or failing that the physical key `code`.
    fn shortcut_key(&mut self, ch: char, code: &str) -> Option<Self::Key>;
    /// A key with no character, by DOM `key` name ("Enter", "Shift") and physical `code`.
    fn named_key(&mut self, key: &str, code: &str) -> Option<Self::Key>;
    /// Types text as characters, leaving nothing held. `\n` is Enter and `\t` is Tab; other
    /// control characters are skipped. Never more than `TEXT_PIECE_CHARS` at a time. Returns
    /// how many characters it got through, at least one of a text that has any: a host that
    /// has to wait before it can type on stops there, and is called again with the rest.
    fn type_text(&mut self, text: &str) -> usize;
}

/// Characters typed between two looks at whether the session is over.
const TEXT_PIECE_CHARS: usize = 64;

/// A viewer's text in pieces short enough that a paste cannot hold up releasing what is held,
/// with every line ending as `\n`.
pub fn text_pieces(text: &str) -> Vec<String> {
    let characters: Vec<char> = text
        .replace("\r\n", "\n")
        .replace('\r', "\n")
        .chars()
        .collect();
    characters
        .chunks(TEXT_PIECE_CHARS)
        .map(|piece| piece.iter().collect())
        .collect()
}

/// Whole notches out of a run of wheel deltas, for hosts whose wheels turn in notches.
#[cfg(any(target_os = "linux", test))]
#[derive(Default)]
pub struct WheelNotches {
    remainder: f64,
}

#[cfg(any(target_os = "linux", test))]
impl WheelNotches {
    /// Adds a delta in DOM px and takes the notches it completes: positive is down or right.
    pub fn take(&mut self, delta: f64) -> i32 {
        if !delta.is_finite() {
            return 0;
        }
        let notches = ((self.remainder + delta) / WHEEL_NOTCH_PX).trunc();
        if notches.abs() > MAX_WHEEL_NOTCHES {
            // One absurd delta must not become a long burst of scrolling.
            self.remainder = 0.0;
            return (MAX_WHEEL_NOTCHES * notches.signum()) as i32;
        }
        self.remainder += delta - notches * WHEEL_NOTCH_PX;
        notches as i32
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Role {
    /// A modifier, with its bit in a `modifiers` mask.
    Modifier(u32),
    /// Went down while Meta was held, so its release may never be reported.
    MetaChord,
    Plain,
}

struct HeldKey<Key> {
    /// The DOM `code` (or `key`) that pressed it.
    id: String,
    /// The DOM `key` it was resolved from, which Shift can change while it is held.
    name: String,
    key: Key,
    role: Role,
}

/// The key that stands in for each modifier a click or a turn of the wheel was made with.
const POINTER_MODIFIERS: [(u32, &str, &str); 4] = [
    (ALT, "Alt", "AltLeft"),
    (CTRL, "Control", "ControlLeft"),
    (META, "Meta", "MetaLeft"),
    (SHIFT, "Shift", "ShiftLeft"),
];

pub struct Input<Key> {
    /// Held keys in press order.
    keys: Vec<HeldKey<Key>>,
    /// Held buttons with the click count they went down with.
    buttons: Vec<(Button, u32)>,
    /// Modifiers held for a click or a turn of the wheel, each with its bit in a `modifiers`
    /// mask. A viewer that held one from before it had the keyboard never sent the key-down.
    pointer_modifiers: Vec<(u32, Key)>,
    alt_graph: bool,
}

impl<Key: Copy + PartialEq> Input<Key> {
    pub fn new() -> Self {
        Self {
            keys: Vec::new(),
            buttons: Vec::new(),
            pointer_modifiers: Vec::new(),
            alt_graph: false,
        }
    }

    /// Applies a pointer, wheel or key command; `size` is the screen's in native px.
    pub fn handle(
        &mut self,
        command: &Command,
        size: (u16, u16),
        backend: &mut impl Backend<Key = Key>,
    ) {
        match command {
            Command::Mouse {
                action,
                x,
                y,
                button,
                buttons,
                click_count,
                modifiers,
            } => {
                let Some((x, y)) = point(*x, *y, size) else {
                    return;
                };
                backend.pointer(x, y);
                match (action, Button::of(*button)) {
                    (MouseAction::Down, Some(button)) if !self.holds(button) => {
                        self.hold_pointer_modifiers(*modifiers, backend);
                        let click_count = (*click_count).max(1);
                        backend.button(button, true, click_count);
                        self.buttons.push((button, click_count));
                    }
                    (MouseAction::Up, Some(button)) => self.release_button(button, backend),
                    (MouseAction::Move, _) => {
                        // A viewer that lost the pointer mid-drag never sends the release, but
                        // its next move no longer reports the button.
                        for (button, _) in self.buttons.clone() {
                            if buttons & button.mask() == 0 {
                                self.release_button(button, backend);
                            }
                        }
                    }
                    _ => {}
                }
                self.settle_pointer_modifiers(backend);
            }
            Command::Wheel {
                x,
                y,
                delta_x,
                delta_y,
                modifiers,
            } => {
                let Some((x, y)) = point(*x, *y, size) else {
                    return;
                };
                backend.pointer(x, y);
                if delta_x.is_finite() && delta_y.is_finite() {
                    // The turn has its own modifiers, and a drag under way gets its back.
                    let drag = self
                        .pointer_modifiers
                        .iter()
                        .fold(0, |mask, (modifier, _)| mask | modifier);
                    self.hold_pointer_modifiers(*modifiers, backend);
                    backend.wheel(*delta_x, *delta_y);
                    let after = if self.buttons.is_empty() { 0 } else { drag };
                    self.hold_pointer_modifiers(after, backend);
                }
            }
            Command::Key {
                action: KeyAction::Down,
                key,
                code,
                modifiers,
            } => self.key_down(key, code, *modifiers, backend),
            Command::Key {
                action: KeyAction::Up,
                key,
                code,
                ..
            } => {
                if key == "AltGraph" {
                    self.alt_graph = false;
                    return;
                }
                let id = key_id(key, code);
                let modifier = modifier_bit(key, code);
                let last_meta = modifier == META
                    && !self
                        .keys
                        .iter()
                        .any(|held| held.role == Role::Modifier(META) && held.id != id);
                if last_meta {
                    // A Mac viewer is never told about the release of a key that was pressed
                    // with Command held, so the S of Cmd+S would stay down for good.
                    self.release_where(|held| held.role == Role::MetaChord, backend);
                }
                self.release_key(id, backend);
                // The viewer let go of a modifier that only a click of its ever reported.
                self.release_pointer_modifiers(|held| held == modifier, backend);
            }
            _ => {}
        }
    }

    fn key_down(
        &mut self,
        key: &str,
        code: &str,
        modifiers: u32,
        backend: &mut impl Backend<Key = Key>,
    ) {
        match key {
            // The character these compose arrives by itself as a later key or text.
            "Dead" | "Process" | "Compose" => return,
            "AltGraph" => {
                // Characters are typed by what they are, so the host needs no AltGr of its own.
                // Windows viewers report AltGr as Ctrl+Alt and press ControlLeft before it.
                self.alt_graph = true;
                self.release_key("ControlLeft", backend);
                return;
            }
            _ => {}
        }
        let id = key_id(key, code);
        let held = self.keys.iter().position(|held| held.id == id);
        if let Some(index) = held
            && modifiers & META != 0
            && self.keys[index].role == Role::Plain
        {
            // Down since before Command was, and pressed again with it: a Mac says no more
            // about this key's release than about any other's while Command is held.
            self.keys[index].role = Role::MetaChord;
        }
        match held.map(|index| &self.keys[index]) {
            Some(held) if held.name == key => {
                backend.key_repeat(held.key);
                return;
            }
            // New, or held and now another character: Shift went down or up under it.
            _ => {}
        }
        let mut characters = key.chars();
        // A character no host key types right now is typed as text instead.
        let (resolved, typed) = match (characters.next(), characters.next()) {
            (Some(ch), None) if !self.alt_graph && modifiers & (ALT | CTRL | META) != 0 => {
                (backend.shortcut_key(ch, code), false)
            }
            (Some(ch), None) => {
                let resolved = backend.char_key(ch, modifiers & SHIFT != 0);
                (resolved, resolved.is_none())
            }
            _ => (backend.named_key(key, code), false),
        };
        if let Some(index) = held {
            if resolved == Some(self.keys[index].key) {
                self.keys[index].name = key.to_owned();
                backend.key_repeat(self.keys[index].key);
                return;
            }
            // The character is on another host key now, or on none. The old key goes up
            // before the new character arrives.
            let previous = self.keys.remove(index).key;
            self.let_go(previous, backend);
        }
        if typed {
            backend.type_text(key);
        }
        if let Some(resolved) = resolved {
            backend.key(resolved, true);
            let role = match modifier_bit(key, code) {
                0 if modifiers & META != 0 => Role::MetaChord,
                0 => Role::Plain,
                modifier => Role::Modifier(modifier),
            };
            self.keys.push(HeldKey {
                id: id.to_owned(),
                name: key.to_owned(),
                key: resolved,
                role,
            });
            if let Role::Modifier(modifier) = role {
                // The viewer's own key holds it from here on.
                self.release_pointer_modifiers(|held| held == modifier, backend);
            }
        }
    }

    fn release_key(&mut self, id: &str, backend: &mut impl Backend<Key = Key>) {
        self.release_where(|held| held.id == id, backend);
    }

    /// Releases the matching held keys, latest first.
    fn release_where(
        &mut self,
        matches: impl Fn(&HeldKey<Key>) -> bool,
        backend: &mut impl Backend<Key = Key>,
    ) {
        for index in (0..self.keys.len()).rev() {
            if matches(&self.keys[index]) {
                let key = self.keys.remove(index).key;
                self.let_go(key, backend);
            }
        }
    }

    /// Releases a host key once nothing holds it any more. Two viewer keys can be one host
    /// key, such as the 1 of the digit row and of the keypad, and it stays down for the other.
    fn let_go(&mut self, key: Key, backend: &mut impl Backend<Key = Key>) {
        let held = self.keys.iter().any(|held| held.key == key)
            || self.pointer_modifiers.iter().any(|(_, held)| *held == key);
        if !held {
            backend.key(key, false);
        }
    }

    /// Presses the modifiers of `mask` that no key holds, for the click or the turn of the
    /// wheel that comes next, and lets go of those held for an earlier one that it lacks.
    fn hold_pointer_modifiers(&mut self, mask: u32, backend: &mut impl Backend<Key = Key>) {
        // AltGr reaches a Windows viewer as Ctrl+Alt, and the host holds neither for it.
        let mask = if self.alt_graph {
            mask & !(ALT | CTRL)
        } else {
            mask
        };
        self.release_pointer_modifiers(|held| mask & held == 0, backend);
        for (modifier, key, code) in POINTER_MODIFIERS {
            let held = self
                .keys
                .iter()
                .any(|held| held.role == Role::Modifier(modifier))
                || self
                    .pointer_modifiers
                    .iter()
                    .any(|(held, _)| *held == modifier);
            if mask & modifier == 0 || held {
                continue;
            }
            if let Some(key) = backend.named_key(key, code) {
                backend.key(key, true);
                self.pointer_modifiers.push((modifier, key));
            }
        }
    }

    /// Modifiers pressed for a click last as long as its buttons, and for the wheel one turn:
    /// the key-up that would end them goes wherever the viewer's keyboard is.
    fn settle_pointer_modifiers(&mut self, backend: &mut impl Backend<Key = Key>) {
        if self.buttons.is_empty() {
            self.release_pointer_modifiers(|_| true, backend);
        }
    }

    fn release_pointer_modifiers(
        &mut self,
        matches: impl Fn(u32) -> bool,
        backend: &mut impl Backend<Key = Key>,
    ) {
        for index in (0..self.pointer_modifiers.len()).rev() {
            if matches(self.pointer_modifiers[index].0) {
                let (_, key) = self.pointer_modifiers.remove(index);
                self.let_go(key, backend);
            }
        }
    }

    fn holds(&self, button: Button) -> bool {
        self.buttons.iter().any(|(held, _)| *held == button)
    }

    fn release_button(&mut self, button: Button, backend: &mut impl Backend<Key = Key>) {
        if let Some(index) = self.buttons.iter().position(|(held, _)| *held == button) {
            let (button, click_count) = self.buttons.remove(index);
            backend.button(button, false, click_count);
        }
    }

    /// The letting go of a key-up, ahead of the command's turn. The command still takes its
    /// turn, where nothing is left for it to release.
    pub fn release_early(&mut self, command: &Command, backend: &mut impl Backend<Key = Key>) {
        if let Command::Key {
            action: KeyAction::Up,
            ..
        } = command
        {
            self.handle(command, (0, 0), backend);
        }
    }

    /// Whether a button is down, so that the pointer's moves are a drag.
    pub fn dragging(&self) -> bool {
        !self.buttons.is_empty()
    }

    /// Whether a key-down is the viewer's keyboard repeating a key that is held. Not so with
    /// Command held: a Mac reports no key's release then, so the next key-down for it is as
    /// likely the viewer pressing a shortcut again.
    pub fn repeats(&self, command: &Command) -> bool {
        matches!(
            command,
            Command::Key { action: KeyAction::Down, key, code, modifiers }
                if (modifiers & META == 0 || modifier_bit(key, code) != 0)
                    && self
                        .keys
                        .iter()
                        .any(|held| held.id == key_id(key, code) && held.name == *key)
        )
    }

    /// Lets go of every key and button this helper holds on the host.
    pub fn release_all(&mut self, backend: &mut impl Backend<Key = Key>) {
        self.release_where(|_| true, backend);
        while let Some((button, click_count)) = self.buttons.pop() {
            backend.button(button, false, click_count);
        }
        self.release_pointer_modifiers(|_| true, backend);
        self.alt_graph = false;
    }
}

/// A key is known by its physical `code`, so a release finds its press even when Shift changed
/// `key` in between. On-screen keyboards send no `code`.
fn key_id<'a>(key: &'a str, code: &'a str) -> &'a str {
    if code.is_empty() { key } else { code }
}

/// A modifier key's bit in a `modifiers` mask, or 0 for any other key.
fn modifier_bit(key: &str, code: &str) -> u32 {
    match key {
        "Alt" => ALT,
        "Control" => CTRL,
        "Shift" => SHIFT,
        "Meta" | "OS" | "Super" => META,
        _ if matches!(code, "MetaLeft" | "MetaRight") => META,
        _ => 0,
    }
}

fn point(x: f64, y: f64, (width, height): (u16, u16)) -> Option<(i32, i32)> {
    if !x.is_finite() || !y.is_finite() || width == 0 || height == 0 {
        return None;
    }
    let inside = |value: f64, edge: u16| value.round().clamp(0.0, f64::from(edge - 1)) as i32;
    Some((inside(x, width), inside(y, height)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::parse;

    #[derive(Debug, PartialEq)]
    enum Sent {
        Pointer(i32, i32),
        Button(Button, bool, u32),
        Wheel(f64, f64),
        Key(u32, bool),
        Repeat(u32),
        Text(String),
    }

    /// A host with a US layout: lowercase letters and digits are keys, capitals need Shift,
    /// and so does the `"` on the `'` key.
    #[derive(Default)]
    struct Host {
        sent: Vec<Sent>,
    }

    impl Backend for Host {
        type Key = u32;

        fn pointer(&mut self, x: i32, y: i32) {
            self.sent.push(Sent::Pointer(x, y));
        }
        fn button(&mut self, button: Button, pressed: bool, click_count: u32) {
            self.sent.push(Sent::Button(button, pressed, click_count));
        }
        fn wheel(&mut self, delta_x: f64, delta_y: f64) {
            self.sent.push(Sent::Wheel(delta_x, delta_y));
        }
        fn key(&mut self, key: u32, pressed: bool) {
            self.sent.push(Sent::Key(key, pressed));
        }
        fn key_repeat(&mut self, key: u32) {
            self.sent.push(Sent::Repeat(key));
        }
        fn char_key(&mut self, ch: char, shift: bool) -> Option<u32> {
            match ch {
                '"' if shift => Some(u32::from('\'')),
                _ if ch.is_ascii_digit() && !shift => Some(u32::from(ch)),
                _ => (ch.is_ascii_alphabetic() && ch.is_ascii_uppercase() == shift)
                    .then(|| u32::from(ch.to_ascii_lowercase())),
            }
        }
        fn shortcut_key(&mut self, ch: char, code: &str) -> Option<u32> {
            ch.is_ascii_alphabetic()
                .then(|| u32::from(ch.to_ascii_lowercase()))
                .or_else(|| self.named_key("", code))
        }
        fn named_key(&mut self, key: &str, code: &str) -> Option<u32> {
            match (key, code) {
                ("Shift", _) => Some(1),
                ("Meta", "MetaRight") => Some(5),
                ("Meta", _) => Some(4),
                ("Control", _) | (_, "ControlLeft") => Some(2),
                ("Enter", _) => Some(3),
                (_, "KeyC") => Some(u32::from('c')),
                _ => None,
            }
        }
        fn type_text(&mut self, text: &str) -> usize {
            self.sent.push(Sent::Text(text.to_owned()));
            text.chars().count()
        }
    }

    const SIZE: (u16, u16) = (800, 600);

    fn run(lines: &[&str]) -> (Input<u32>, Host) {
        let mut input = Input::new();
        let mut host = Host::default();
        for line in lines {
            let command = parse(line.as_bytes()).expect(line);
            input.handle(&command, SIZE, &mut host);
        }
        (input, host)
    }

    fn mouse(action: &str, x: f64, y: f64, button: &str, buttons: u32) -> String {
        format!(
            r#"{{"type":"mouse","action":"{action}","x":{x},"y":{y},"button":"{button}","buttons":{buttons},"clickCount":2}}"#
        )
    }

    fn key(action: &str, key: &str, code: &str, modifiers: u32) -> String {
        format!(
            r#"{{"type":"key","action":"{action}","key":"{key}","code":"{code}","modifiers":{modifiers}}}"#
        )
    }

    /// A left click or its release at the corner, with the viewer's modifiers.
    fn click(action: &str, modifiers: u32) -> String {
        let buttons = u32::from(action == "down");
        format!(
            r#"{{"type":"mouse","action":"{action}","x":0,"y":0,"button":"left","buttons":{buttons},"clickCount":1,"modifiers":{modifiers}}}"#
        )
    }

    #[test]
    fn drags_and_keeps_the_pointer_on_the_screen() {
        let (_, host) = run(&[
            &mouse("down", 10.4, 20.6, "left", 1),
            &mouse("down", 10.0, 21.0, "left", 1),
            &mouse("move", -50.0, 9000.0, "left", 1),
            &mouse("up", 800.0, 300.0, "left", 0),
            &mouse("up", 800.0, 300.0, "left", 0),
        ]);
        assert_eq!(
            host.sent,
            [
                Sent::Pointer(10, 21),
                Sent::Button(Button::Left, true, 2),
                Sent::Pointer(10, 21),
                Sent::Pointer(0, 599),
                Sent::Pointer(799, 300),
                Sent::Button(Button::Left, false, 2),
                Sent::Pointer(799, 300),
            ],
        );
    }

    #[test]
    fn releases_a_button_whose_release_was_lost() {
        let (_, host) = run(&[
            &mouse("down", 1.0, 1.0, "left", 1),
            &mouse("down", 1.0, 1.0, "right", 3),
            &mouse("move", 2.0, 2.0, "none", 2),
        ]);
        assert_eq!(
            host.sent[4..],
            [Sent::Pointer(2, 2), Sent::Button(Button::Left, false, 2)]
        );
    }

    #[test]
    fn splits_text_into_short_pieces_with_plain_line_endings() {
        assert_eq!(text_pieces("a\r\nb\rc\n"), ["a\nb\nc\n"]);
        let pieces = text_pieces(&"é".repeat(TEXT_PIECE_CHARS * 2 + 1));
        assert_eq!(
            pieces
                .iter()
                .map(|piece| piece.chars().count())
                .collect::<Vec<_>>(),
            [TEXT_PIECE_CHARS, TEXT_PIECE_CHARS, 1],
        );
        assert!(text_pieces("").is_empty());
    }

    #[test]
    fn turns_wheel_px_into_whole_notches() {
        let mut notches = WheelNotches::default();
        assert_eq!(notches.take(40.0), 0);
        assert_eq!(notches.take(40.0), 1);
        assert_eq!(notches.take(40.0), 1);
        assert_eq!(notches.take(-150.0), -2);
        assert_eq!(notches.take(-30.0), -1);
        assert_eq!(notches.take(1e12), 20);
        assert_eq!(notches.take(59.0), 0);
        assert_eq!(notches.take(f64::NAN), 0);
    }

    #[test]
    fn holds_a_key_until_its_release_and_passes_repeats_on() {
        let (_, host) = run(&[
            &key("down", "a", "KeyA", 0),
            &key("down", "a", "KeyA", 0),
            &key("down", "Shift", "ShiftLeft", 8),
            // Shift changed `key`, but it is still the same held key.
            &key("down", "A", "KeyA", 8),
            &key("up", "A", "KeyA", 8),
            &key("up", "A", "KeyA", 8),
            &key("up", "Shift", "ShiftLeft", 0),
        ]);
        let a = u32::from('a');
        assert_eq!(
            host.sent,
            [
                Sent::Key(a, true),
                Sent::Repeat(a),
                Sent::Key(1, true),
                Sent::Repeat(a),
                Sent::Key(a, false),
                Sent::Key(1, false),
            ],
        );

        let (input, _) = run(&[&key("down", "a", "KeyA", 0)]);
        let repeats = |line: String| input.repeats(&parse(line.as_bytes()).unwrap());
        assert!(repeats(key("down", "a", "KeyA", 0)));
        assert!(!repeats(key("down", "b", "KeyB", 0)));
        assert!(!repeats(key("up", "a", "KeyA", 0)));
        // A Z that went down before Command did, and may have come up since: no Mac viewer
        // says so with Command held. Command repeats like any other key.
        let (input, _) = run(&[
            &key("down", "z", "KeyZ", 0),
            &key("down", "Meta", "MetaLeft", 4),
        ]);
        let repeats = |line: String| input.repeats(&parse(line.as_bytes()).unwrap());
        assert!(!repeats(key("down", "z", "KeyZ", 4)));
        assert!(repeats(key("down", "Meta", "MetaLeft", 4)));
    }

    #[test]
    fn keeps_a_host_key_down_until_every_viewer_key_on_it_is_up() {
        let (_, host) = run(&[
            &key("down", "1", "Digit1", 0),
            &key("down", "1", "Numpad1", 0),
            &key("up", "1", "Digit1", 0),
            &key("up", "1", "Numpad1", 0),
        ]);
        let one = u32::from('1');
        assert_eq!(
            host.sent,
            [
                Sent::Key(one, true),
                Sent::Key(one, true),
                Sent::Key(one, false)
            ],
        );
    }

    #[test]
    fn follows_a_held_key_to_the_character_shift_made_of_it() {
        let (input, host) = run(&[
            // A British viewer holds 2 and then Shift, which makes it a double quote.
            &key("down", "2", "Digit2", 0),
            &key("down", "Shift", "ShiftLeft", 8),
            &key("down", "\\\"", "Digit2", 8),
            &key("down", "\\\"", "Digit2", 8),
            &key("up", "Shift", "ShiftLeft", 0),
            // Unshifted again, where this host has no key that types it with Shift up.
            &key("down", "£", "Digit3", 0),
            &key("down", "2", "Digit2", 0),
            &key("up", "2", "Digit2", 0),
        ]);
        let (two, quote) = (u32::from('2'), u32::from('\''));
        assert_eq!(
            host.sent,
            [
                Sent::Key(two, true),
                Sent::Key(1, true),
                Sent::Key(two, false),
                Sent::Key(quote, true),
                Sent::Repeat(quote),
                Sent::Key(1, false),
                Sent::Text("£".into()),
                Sent::Key(quote, false),
                Sent::Key(two, true),
                Sent::Key(two, false),
            ],
        );
        assert!(input.keys.is_empty());

        // The same key turns into a character this host can only type as text: its old host
        // key is up before the character arrives.
        let (_, host) = run(&[
            &key("down", "3", "Digit3", 0),
            &key("down", "Shift", "ShiftLeft", 8),
            &key("down", "£", "Digit3", 8),
        ]);
        let three = u32::from('3');
        assert_eq!(
            host.sent,
            [
                Sent::Key(three, true),
                Sent::Key(1, true),
                Sent::Key(three, false),
                Sent::Text("£".into()),
            ],
        );
    }

    #[test]
    fn holds_the_modifiers_of_a_click_whose_keys_were_never_reported() {
        let (input, host) = run(&[
            // Shift went down with the keyboard here, Control before the viewer had it.
            &key("down", "Shift", "ShiftLeft", 8),
            &click("down", 10),
            &click("up", 10),
            r#"{"type":"wheel","x":0,"y":0,"deltaX":0,"deltaY":60,"modifiers":10}"#,
            // Held for a drag, Control lasts until its own key says otherwise.
            &click("down", 2),
            &key("up", "Control", "ControlLeft", 0),
            &click("up", 0),
        ]);
        let at = || Sent::Pointer(0, 0);
        assert_eq!(
            host.sent,
            [
                Sent::Key(1, true),
                at(),
                Sent::Key(2, true),
                Sent::Button(Button::Left, true, 1),
                at(),
                Sent::Button(Button::Left, false, 1),
                Sent::Key(2, false),
                at(),
                Sent::Key(2, true),
                Sent::Wheel(0.0, 60.0),
                Sent::Key(2, false),
                at(),
                Sent::Key(2, true),
                Sent::Button(Button::Left, true, 1),
                Sent::Key(2, false),
                at(),
                Sent::Button(Button::Left, false, 1),
            ],
        );
        assert!(input.pointer_modifiers.is_empty());

        // A turn of the wheel mid-drag has its own modifiers and leaves the drag its own.
        let wheel = |modifiers: u32| {
            format!(r#"{{"type":"wheel","x":0,"y":0,"deltaY":60,"modifiers":{modifiers}}}"#)
        };
        let (input, host) = run(&[
            &click("down", 0),
            &wheel(2),
            &click("up", 0),
            &click("down", 2),
            &wheel(0),
            &click("up", 2),
        ]);
        assert_eq!(
            host.sent,
            [
                at(),
                Sent::Button(Button::Left, true, 1),
                at(),
                Sent::Key(2, true),
                Sent::Wheel(0.0, 60.0),
                Sent::Key(2, false),
                at(),
                Sent::Button(Button::Left, false, 1),
                at(),
                Sent::Key(2, true),
                Sent::Button(Button::Left, true, 1),
                at(),
                Sent::Key(2, false),
                Sent::Wheel(0.0, 60.0),
                Sent::Key(2, true),
                at(),
                Sent::Button(Button::Left, false, 1),
                Sent::Key(2, false),
            ],
        );
        assert!(input.pointer_modifiers.is_empty());
    }

    #[test]
    fn lets_a_key_go_ahead_of_its_release_s_turn_and_only_once() {
        let (mut input, mut host) =
            run(&[&key("down", "Shift", "ShiftLeft", 8), &click("down", 2)]);
        host.sent.clear();
        let ahead = [
            key("up", "Shift", "ShiftLeft", 0),
            // The pointer keeps its order, and so does a press.
            mouse("up", 5.0, 5.0, "left", 0),
            key("down", "a", "KeyA", 0),
            mouse("move", 9.0, 9.0, "none", 0),
        ];
        for line in &ahead {
            input.release_early(&parse(line.as_bytes()).unwrap(), &mut host);
        }
        assert_eq!(host.sent, [Sent::Key(1, false)]);
        host.sent.clear();
        for line in &ahead[..2] {
            input.handle(&parse(line.as_bytes()).unwrap(), SIZE, &mut host);
        }
        // The key's turn finds it up. The button comes up where the viewer let go of it.
        assert_eq!(
            host.sent,
            [
                Sent::Pointer(5, 5),
                Sent::Button(Button::Left, false, 1),
                Sent::Key(2, false),
            ],
        );
    }

    #[test]
    fn leaves_a_click_modifier_to_the_key_that_takes_it_over() {
        let (mut input, mut host) = run(&[
            &click("down", 2),
            // The keyboard's repeat of the Control the viewer was holding all along.
            &key("down", "Control", "ControlLeft", 2),
            &click("up", 2),
        ]);
        assert_eq!(
            host.sent,
            [
                Sent::Pointer(0, 0),
                Sent::Key(2, true),
                Sent::Button(Button::Left, true, 1),
                Sent::Key(2, true),
                Sent::Pointer(0, 0),
                Sent::Button(Button::Left, false, 1),
            ],
        );
        host.sent.clear();
        input.release_all(&mut host);
        assert_eq!(host.sent, [Sent::Key(2, false)]);
    }

    #[test]
    fn types_a_character_the_layout_has_no_key_for() {
        let (input, host) = run(&[
            &key("down", "é", "KeyE", 0),
            &key("up", "é", "KeyE", 0),
            // The viewer's Caps Lock made a capital without Shift.
            &key("down", "A", "KeyA", 0),
        ]);
        assert_eq!(host.sent, [Sent::Text("é".into()), Sent::Text("A".into())]);
        assert!(input.keys.is_empty());
    }

    #[test]
    fn sends_shortcuts_as_keys_even_when_the_character_is_foreign() {
        let (_, host) = run(&[
            &key("down", "Control", "ControlLeft", 2),
            &key("down", "C", "KeyC", 10),
            &key("up", "C", "KeyC", 10),
            // A Cyrillic layout's Ctrl+C: the character means nothing here, the key does.
            &key("down", "с", "KeyC", 2),
        ]);
        let c = u32::from('c');
        assert_eq!(
            host.sent,
            [
                Sent::Key(2, true),
                Sent::Key(c, true),
                Sent::Key(c, false),
                Sent::Key(c, true),
            ],
        );
    }

    #[test]
    fn releases_a_command_chord_whose_key_release_a_mac_never_reports() {
        let s = u32::from('s');
        let (input, host) = run(&[
            &key("down", "Shift", "ShiftLeft", 8),
            &key("down", "Meta", "MetaLeft", 12),
            &key("down", "Meta", "MetaRight", 12),
            &key("down", "S", "KeyS", 12),
            // The other Command key is still held, so the chord is too.
            &key("up", "Meta", "MetaRight", 12),
            &key("up", "Meta", "MetaLeft", 8),
        ]);
        assert_eq!(
            host.sent,
            [
                Sent::Key(1, true),
                Sent::Key(4, true),
                Sent::Key(5, true),
                Sent::Key(s, true),
                Sent::Key(5, false),
                Sent::Key(s, false),
                Sent::Key(4, false),
            ],
        );
        // Shift was not part of the chord's missing releases.
        assert_eq!(input.keys.len(), 1);

        // A key that was down before Command joins the chord when it is pressed with it.
        let z = u32::from('z');
        let (input, host) = run(&[
            &key("down", "z", "KeyZ", 0),
            &key("down", "Meta", "MetaLeft", 4),
            &key("down", "z", "KeyZ", 4),
            &key("up", "Meta", "MetaLeft", 0),
        ]);
        assert_eq!(
            host.sent,
            [
                Sent::Key(z, true),
                Sent::Key(4, true),
                Sent::Repeat(z),
                Sent::Key(z, false),
                Sent::Key(4, false),
            ],
        );
        assert!(input.keys.is_empty());
    }

    #[test]
    fn types_alt_graph_characters_instead_of_holding_modifiers() {
        let (input, host) = run(&[
            // A Windows viewer's AltGr+Q on a German layout.
            &key("down", "Control", "ControlLeft", 2),
            &key("down", "AltGraph", "AltRight", 3),
            &key("down", "@", "KeyQ", 3),
            &key("up", "@", "KeyQ", 3),
            &key("up", "Control", "ControlLeft", 1),
            &key("up", "AltGraph", "AltRight", 0),
            &key("down", "Dead", "Equal", 0),
        ]);
        assert_eq!(
            host.sent,
            [
                Sent::Key(2, true),
                Sent::Key(2, false),
                Sent::Text("@".into())
            ],
        );
        assert!(!input.alt_graph);
    }

    #[test]
    fn releases_everything_held_latest_first() {
        let (mut input, mut host) = run(&[
            &key("down", "Shift", "ShiftLeft", 8),
            &key("down", "Enter", "", 8),
            &mouse("down", 1.0, 1.0, "right", 2),
        ]);
        host.sent.clear();
        input.release_all(&mut host);
        input.release_all(&mut host);
        assert_eq!(
            host.sent,
            [
                Sent::Key(3, false),
                Sent::Key(1, false),
                Sent::Button(Button::Right, false, 2),
            ],
        );
    }
}
