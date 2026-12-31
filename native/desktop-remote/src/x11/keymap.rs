//! Which X keycode types what. X clients turn a keycode into a keysym through the server's
//! keyboard mapping, so typing a character means finding a keycode whose keysym it is.

pub const NO_SYMBOL: u32 = 0;
pub const SHIFT_LEFT: u32 = 0xffe1;
const RETURN: u32 = 0xff0d;
const TAB: u32 = 0xff09;

/// Keycodes the helper may borrow for characters the layout has no key for.
const SPARE_KEYS: usize = 16;

/// A borrowed keycode to type a character with.
#[derive(Debug, PartialEq, Eq)]
pub struct Spare {
    pub keycode: u8,
    /// The server has to be given the keycode's new keysym first.
    pub remap: bool,
}

/// The keysym of a printable character: Latin-1 is its own keysym, the rest of Unicode is
/// offset. Layouts that name a character by an older keysym are served by a spare keycode.
pub fn char_keysym(ch: char) -> Option<u32> {
    match u32::from(ch) {
        code @ (0x20..=0x7e | 0xa0..=0xff) => Some(code),
        code @ 0x100.. if !ch.is_control() => Some(0x0100_0000 | code),
        _ => None,
    }
}

/// The keysym of a character of typed text, where line ends and tabs are keys.
pub fn text_keysym(ch: char) -> Option<u32> {
    match ch {
        '\n' => Some(RETURN),
        '\t' => Some(TAB),
        ch => char_keysym(ch),
    }
}

/// The keysym of a key without a character, by DOM `key`, with `code` telling sides apart.
pub fn named_keysym(key: &str, code: &str) -> Option<u32> {
    let sided = |left: u32, right: u32| if code.ends_with("Right") { right } else { left };
    Some(match key {
        "Backspace" => 0xff08,
        "Tab" => TAB,
        "Enter" if code == "NumpadEnter" => 0xff8d,
        "Enter" => RETURN,
        "Pause" => 0xff13,
        "ScrollLock" => 0xff14,
        "Escape" => 0xff1b,
        "Home" => 0xff50,
        "ArrowLeft" => 0xff51,
        "ArrowUp" => 0xff52,
        "ArrowRight" => 0xff53,
        "ArrowDown" => 0xff54,
        "PageUp" => 0xff55,
        "PageDown" => 0xff56,
        "End" => 0xff57,
        "PrintScreen" => 0xff61,
        "Insert" => 0xff63,
        "ContextMenu" => 0xff67,
        "NumLock" => 0xff7f,
        "Shift" => sided(SHIFT_LEFT, 0xffe2),
        "Control" => sided(0xffe3, 0xffe4),
        "CapsLock" => 0xffe5,
        "Alt" => sided(0xffe9, 0xffea),
        "Meta" | "OS" | "Super" => sided(0xffeb, 0xffec),
        "Delete" => 0xffff,
        _ => {
            let number: u32 = key.strip_prefix('F')?.parse().ok()?;
            (1..=24).contains(&number).then(|| 0xffbe + number - 1)?
        }
    })
}

/// The keyboard state that picks a key's symbol.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct State {
    pub shift: bool,
    pub caps_lock: bool,
    /// The active layout when several are configured.
    pub group: u8,
}

/// The lower and upper case of a Latin-1 letter keysym.
fn case_pair(keysym: u32) -> Option<(u32, u32)> {
    fn single(mut cased: impl Iterator<Item = char>) -> Option<u32> {
        let first = u32::from(cased.next()?);
        (cased.next().is_none() && first < 0x100).then_some(first)
    }
    let ch = char::from_u32(keysym).filter(|_| keysym < 0x100)?;
    let lower = single(ch.to_lowercase())?;
    let upper = single(ch.to_uppercase())?;
    (lower != upper).then_some((lower, upper))
}

/// The unshifted and shifted symbols of a key in a layout group. The core mapping lists group
/// one's two levels, then group two's; later groups are out of its reach.
fn levels(symbols: &[u32], group: u8) -> (u32, u32) {
    let at = |index: usize| symbols.get(index).copied().unwrap_or(NO_SYMBOL);
    let (base, shifted) = match group {
        0 => (at(0), at(1)),
        // A key with one group keeps it whichever group is active.
        1 if at(2) == NO_SYMBOL && at(3) == NO_SYMBOL => (at(0), at(1)),
        1 => (at(2), at(3)),
        _ => return (NO_SYMBOL, NO_SYMBOL),
    };
    if shifted != NO_SYMBOL {
        return (base, shifted);
    }
    // A letter listed alone stands for both of its cases; anything else ignores Shift.
    case_pair(base).unwrap_or((base, base))
}

fn symbol(symbols: &[u32], state: State) -> u32 {
    let (base, shifted) = levels(symbols, state.group);
    // On a letter's own key Caps Lock is another Shift, and Shift undoes it.
    if case_pair(base) == Some((base, shifted)) {
        return if state.shift != state.caps_lock {
            shifted
        } else {
            base
        };
    }
    // On any other key it leaves the level to Shift and capitalizes the letter found there,
    // such as the `é` a French layout has under its 2.
    let symbol = if state.shift { shifted } else { base };
    match case_pair(symbol) {
        Some((_, upper)) if state.caps_lock => upper,
        _ => symbol,
    }
}

/// The server's keyboard mapping plus the keycodes this helper borrowed from it.
pub struct Keyboard {
    first_keycode: u8,
    symbols_per_key: usize,
    symbols: Vec<u32>,
    /// Borrowed keycodes and the keysym each was given, least recently used first.
    spares: Vec<(u8, u32)>,
}

impl Keyboard {
    pub fn new(first_keycode: u8, symbols_per_key: u8, symbols: Vec<u32>) -> Self {
        Self {
            first_keycode,
            symbols_per_key: usize::from(symbols_per_key).max(1),
            symbols,
            spares: Vec::new(),
        }
    }

    /// Takes a freshly read mapping, keeping track of the keycodes already borrowed.
    pub fn reload(&mut self, first_keycode: u8, symbols_per_key: u8, symbols: Vec<u32>) {
        let spares = std::mem::take(&mut self.spares);
        *self = Self::new(first_keycode, symbols_per_key, symbols);
        // A keycode that no longer shows what this helper gave it belongs to the host again,
        // which changed its layout in the meantime.
        self.spares = spares
            .into_iter()
            .filter(|(keycode, keysym)| self.shows_only(*keycode, *keysym))
            .collect();
    }

    fn shows_only(&self, keycode: u8, keysym: u32) -> bool {
        let Some(index) = keycode.checked_sub(self.first_keycode) else {
            return false;
        };
        self.symbols
            .chunks(self.symbols_per_key)
            .nth(usize::from(index))
            .is_some_and(|symbols| {
                symbols.first() == Some(&keysym)
                    && symbols
                        .iter()
                        .all(|symbol| *symbol == keysym || *symbol == NO_SYMBOL)
            })
    }

    /// The layout's own keys. Borrowed keycodes are left out: they are only ever tapped.
    fn keys(&self) -> impl DoubleEndedIterator<Item = (u8, &[u32])> {
        (self.first_keycode..=u8::MAX)
            .zip(self.symbols.chunks(self.symbols_per_key))
            .filter(|(keycode, _)| !self.spares.iter().any(|(spare, _)| spare == keycode))
    }

    /// The key that types `keysym` in this state.
    pub fn key_typing(&self, keysym: u32, state: State) -> Option<u8> {
        self.keys()
            .find(|(_, symbols)| symbol(symbols, state) == keysym)
            .map(|(keycode, _)| keycode)
    }

    /// The key that carries `keysym` at any level, preferring one where it is unshifted. A
    /// letter listed alone carries its capital too, in either group.
    pub fn key_carrying(&self, keysym: u32) -> Option<u8> {
        self.keys()
            .find(|(_, symbols)| symbols.first() == Some(&keysym))
            .or_else(|| {
                self.keys().find(|(_, symbols)| {
                    symbols.contains(&keysym)
                        || (0..2).any(|group| levels(symbols, group).1 == keysym)
                })
            })
            .map(|(keycode, _)| keycode)
    }

    /// A keycode the mapping leaves unused, while there are borrowed ones to spare.
    fn unused(&self) -> Option<u8> {
        (self.spares.len() < SPARE_KEYS)
            .then(|| {
                self.keys()
                    .rev()
                    .find(|(_, symbols)| symbols.iter().all(|symbol| *symbol == NO_SYMBOL))
                    .map(|(keycode, _)| keycode)
            })
            .flatten()
    }

    /// The keycode `spare` would take from another character to give to `keysym`. Programs look
    /// a keycode up when they get to its event, so they need time to finish with the old
    /// meaning first.
    pub fn recycled_for(&self, keysym: u32) -> Option<u8> {
        let has_one = self.spares.iter().any(|(_, held)| *held == keysym);
        if has_one || self.unused().is_some() {
            return None;
        }
        self.spares.first().map(|(keycode, _)| *keycode)
    }

    /// A borrowed keycode for `keysym`: one already typing it, else an unused one, else the
    /// one unused longest. None when the mapping has no unused keycode to borrow.
    pub fn spare(&mut self, keysym: u32) -> Option<Spare> {
        if let Some(index) = self.spares.iter().position(|(_, held)| *held == keysym) {
            let spare = self.spares.remove(index);
            self.spares.push(spare);
            return Some(Spare {
                keycode: spare.0,
                remap: false,
            });
        }
        let keycode = match self.unused() {
            Some(keycode) => keycode,
            None if self.spares.is_empty() => return None,
            None => self.spares.remove(0).0,
        };
        self.spares.push((keycode, keysym));
        Some(Spare {
            keycode,
            remap: true,
        })
    }

    /// Gives up the borrowed keycodes, for the caller to clear on the server. Reload first: only
    /// those the server still shows as borrowed are the helper's to clear.
    pub fn take_spares(&mut self) -> Vec<u8> {
        self.spares.drain(..).map(|(keycode, _)| keycode).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const A: u8 = 38;
    const TWO: u8 = 11;
    const SEMICOLON: u8 = 47;
    const E_ACUTE: u8 = 49;
    const RETURN_KEY: u8 = 36;
    const SHIFT_KEY: u8 = 50;
    const KEYPAD_ENTER: u8 = 104;

    /// Keycodes 8 to 255 with a few keys of a US layout whose second group is Russian.
    fn keyboard() -> Keyboard {
        let width = 4;
        let mut symbols = vec![NO_SYMBOL; (256 - 8) * width];
        let mut set = |keycode: u8, key: &[u32]| {
            let start = (usize::from(keycode) - 8) * width;
            symbols[start..start + key.len()].copy_from_slice(key);
        };
        set(A, &[0x61, 0x41, 0x6c6, 0x6e6]);
        set(TWO, &[0x32, 0x40]);
        set(SEMICOLON, &[0x3b, 0x3a, 0x6d6, 0x6f6]);
        // A French layout's 2, with a letter where a US one has the digit.
        set(E_ACUTE, &[0xe9, 0x32]);
        set(RETURN_KEY, &[RETURN]);
        set(SHIFT_KEY, &[SHIFT_LEFT]);
        set(KEYPAD_ENTER, &[0xff8d]);
        // A letter listed alone, and one alone in the second group.
        set(24, &[0x71]);
        set(25, &[0x77, 0x57, 0x79]);
        Keyboard::new(8, width as u8, symbols)
    }

    fn state(shift: bool, caps_lock: bool, group: u8) -> State {
        State {
            shift,
            caps_lock,
            group,
        }
    }

    #[test]
    fn names_characters_and_keys() {
        assert_eq!(char_keysym('a'), Some(0x61));
        assert_eq!(char_keysym('é'), Some(0xe9));
        assert_eq!(char_keysym('€'), Some(0x0100_20ac));
        assert_eq!(char_keysym('😀'), Some(0x0101_f600));
        assert_eq!(char_keysym('\u{7}'), None);
        assert_eq!(char_keysym('\u{85}'), None);
        assert_eq!(text_keysym('\n'), Some(RETURN));
        assert_eq!(named_keysym("Enter", "Enter"), Some(RETURN));
        assert_eq!(named_keysym("Enter", "NumpadEnter"), Some(0xff8d));
        assert_eq!(named_keysym("Shift", "ShiftRight"), Some(0xffe2));
        assert_eq!(named_keysym("Shift", ""), Some(0xffe1));
        assert_eq!(named_keysym("F1", "F1"), Some(0xffbe));
        assert_eq!(named_keysym("F12", "F12"), Some(0xffc9));
        assert_eq!(named_keysym("F25", ""), None);
        assert_eq!(named_keysym("Unidentified", ""), None);
    }

    #[test]
    fn finds_the_key_that_types_a_character_as_things_stand() {
        let keyboard = keyboard();
        let plain = State::default();
        assert_eq!(keyboard.key_typing(0x61, plain), Some(A));
        assert_eq!(keyboard.key_typing(0x41, plain), None);
        assert_eq!(keyboard.key_typing(0x41, state(true, false, 0)), Some(A));
        assert_eq!(keyboard.key_typing(0x61, state(true, false, 0)), None);
        // `@` is Shift+2 here, wherever the viewer's layout has it.
        assert_eq!(keyboard.key_typing(0x40, plain), None);
        assert_eq!(keyboard.key_typing(0x40, state(true, false, 0)), Some(TWO));
        // Keys with one symbol type it with or without Shift.
        assert_eq!(
            keyboard.key_typing(RETURN, state(true, true, 1)),
            Some(RETURN_KEY)
        );
        assert_eq!(keyboard.key_typing(0x71, plain), Some(24));
        assert_eq!(keyboard.key_typing(0x51, state(true, false, 0)), Some(24));
    }

    #[test]
    fn follows_caps_lock_for_letters_only() {
        let keyboard = keyboard();
        assert_eq!(keyboard.key_typing(0x41, state(false, true, 0)), Some(A));
        assert_eq!(keyboard.key_typing(0x61, state(true, true, 0)), Some(A));
        assert_eq!(keyboard.key_typing(0x61, state(false, true, 0)), None);
        assert_eq!(keyboard.key_typing(0x32, state(false, true, 0)), Some(TWO));
        assert_eq!(
            keyboard.key_typing(0x3b, state(false, true, 0)),
            Some(SEMICOLON)
        );
        // A letter that shares its key with something else is capitalized where it stands.
        assert_eq!(keyboard.key_typing(0xe9, State::default()), Some(E_ACUTE));
        assert_eq!(keyboard.key_typing(0xe9, state(false, true, 0)), None);
        assert_eq!(
            keyboard.key_typing(0xc9, state(false, true, 0)),
            Some(E_ACUTE)
        );
        assert_eq!(keyboard.key_typing(0xc9, state(true, true, 0)), None);
    }

    #[test]
    fn follows_the_active_layout_group() {
        let keyboard = keyboard();
        let russian = state(false, false, 1);
        assert_eq!(keyboard.key_typing(0x61, russian), None);
        assert_eq!(keyboard.key_typing(0x6c6, russian), Some(A));
        // A key with one group types the same in both.
        assert_eq!(keyboard.key_typing(0x32, russian), Some(TWO));
        // Groups past the second cannot be read from the core mapping.
        assert_eq!(keyboard.key_typing(0x32, state(false, false, 2)), None);
    }

    #[test]
    fn finds_keys_by_what_they_carry() {
        let keyboard = keyboard();
        assert_eq!(keyboard.key_carrying(SHIFT_LEFT), Some(SHIFT_KEY));
        assert_eq!(keyboard.key_carrying(0xff8d), Some(KEYPAD_ENTER));
        // Ctrl+Shift+A names the capital; it is still the A key.
        assert_eq!(keyboard.key_carrying(0x41), Some(A));
        assert_eq!(keyboard.key_carrying(0x51), Some(24));
        assert_eq!(keyboard.key_carrying(0x59), Some(25));
        assert_eq!(keyboard.key_carrying(0xffe2), None);
    }

    fn spare(keycode: u8, remap: bool) -> Option<Spare> {
        Some(Spare { keycode, remap })
    }

    #[test]
    fn borrows_unused_keycodes_for_other_characters() {
        let mut keyboard = keyboard();
        let euro = char_keysym('€').unwrap();
        assert_eq!(keyboard.spare(euro), spare(255, true));
        assert_eq!(keyboard.spare(euro), spare(255, false));
        // A borrowed keycode is not one of the layout's keys.
        assert_eq!(keyboard.key_typing(euro, State::default()), None);
        for extra in 1..SPARE_KEYS as u32 {
            assert_eq!(keyboard.recycled_for(euro + extra), None);
            assert_eq!(keyboard.spare(euro + extra), spare(255 - extra as u8, true));
        }
        // With every spare taken, the one unused longest is given the new character.
        assert_eq!(keyboard.recycled_for(euro), None);
        assert_eq!(keyboard.spare(euro), spare(255, false));
        assert_eq!(keyboard.recycled_for(0x0100_2603), Some(254));
        assert_eq!(keyboard.spare(0x0100_2603), spare(254, true));
        assert_eq!(keyboard.spare(euro + 1), spare(253, true));
        assert_eq!(keyboard.take_spares().len(), SPARE_KEYS);
        assert!(keyboard.take_spares().is_empty());
    }

    #[test]
    fn keeps_only_the_borrowed_keycodes_the_server_still_shows() {
        let mut keyboard = keyboard();
        let (euro, snowman) = (char_keysym('€').unwrap(), char_keysym('☃').unwrap());
        assert_eq!(keyboard.spare(euro), spare(255, true));
        assert_eq!(keyboard.spare(snowman), spare(254, true));
        // The server's mapping after both were set, and after the host then took 254 back
        // for a key of its own.
        let mut symbols = vec![NO_SYMBOL; (256 - 8) * 2];
        symbols[(255 - 8) * 2..].copy_from_slice(&[euro, euro]);
        symbols[(254 - 8) * 2..(255 - 8) * 2].copy_from_slice(&[0x61, 0x41]);
        keyboard.reload(8, 2, symbols);
        assert_eq!(keyboard.key_typing(0x61, State::default()), Some(254));
        assert_eq!(keyboard.spare(euro), spare(255, false));
        assert_eq!(keyboard.take_spares(), [255]);
    }

    #[test]
    fn has_nothing_to_borrow_on_a_full_mapping() {
        let mut keyboard = Keyboard::new(8, 1, vec![0x61; 248]);
        assert_eq!(keyboard.spare(0x62), None);
    }
}
