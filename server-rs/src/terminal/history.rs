//! Terminal history filtering and snapshot clipping. Derived from T3 Code (MIT),
//! packages/contracts/src/terminal.ts and apps/server/src/terminal/Manager.ts.
use std::borrow::Cow;

pub(super) const HISTORY_BYTES: usize = 8 * 1024 * 1024;
pub(super) const BUFFER_BYTES: usize = 512 * 1024;
const HISTORY_LINES: usize = 5000;
const SNAPSHOT_UNITS: usize = 4096;
const ESC: char = '\x1b';
const ST: &str = "\x1b\\";

// Wire values, not arbitrary parser discriminants. Rust PTY decoding already
// joins split UTF-8 scalars, so there is no pending UTF-16 surrogate to encode.
#[derive(Clone, Copy, Default, PartialEq, Eq)]
#[repr(u8)]
enum State {
    #[default]
    Ground = 0,
    Escape = 1,
    Intermediate = 2,
    Csi = 3,
    Dcs = 4,
    StringControl = 5,
    Osc = 6,
}
use State::*;

// Outside ground and OSC Ghostty consumes non-ASCII input byte by byte. A
// continuation byte can switch modes or return to ground partway through a scalar.
fn c1(c: char) -> Option<(State, u8, usize)> {
    let mut buf = [0; 4];
    let bytes = c.encode_utf8(&mut buf).as_bytes();
    let mut effect = None;
    for (i, &byte) in bytes.iter().enumerate().skip(1) {
        let next = match byte {
            0x90 => Dcs,
            0x9b => Csi,
            0x9d => Osc,
            0x98 | 0x9e | 0x9f => StringControl,
            0x80..=0x9f => Ground,
            _ => continue,
        };
        effect = Some((next, byte, bytes.len() - i - 1));
        if matches!(next, Ground | Osc) {
            break;
        }
    }
    effect
}

impl State {
    fn is_string(self) -> bool {
        matches!(self, Osc | Dcs | StringControl)
    }

    fn next(self, c: char) -> Self {
        if c == ESC {
            return Escape;
        }
        if self == Ground || matches!(c, '\x18' | '\x1a') {
            return Ground;
        }
        if !c.is_ascii() {
            return if self == Osc {
                Osc
            } else {
                c1(c).map_or(self, |e| e.0)
            };
        }
        match self {
            Escape => match c {
                ' '..='/' => Intermediate,
                '[' => Csi,
                ']' => Osc,
                'P' => Dcs,
                'X' | '^' | '_' => StringControl,
                '0'..='~' => Ground,
                _ => Escape,
            },
            Intermediate if ('0'..='~').contains(&c) => Ground,
            Csi if ('@'..='~').contains(&c) => Ground,
            Osc if c == '\x07' => Ground,
            _ => self,
        }
    }

    fn after(mut self, text: &str) -> Self {
        // ESC starts a new sequence from every state.
        let tail = match text.rsplit_once(ESC) {
            Some((_, tail)) => {
                self = Escape;
                tail
            }
            None => text,
        };
        for c in tail.chars() {
            if self == Ground {
                break;
            }
            self = self.next(c);
        }
        self
    }
}

/// The server's retained history is independent of each viewer's byte budget.
/// Keep a moving head to avoid shifting megabytes for each line of output.
#[derive(Default)]
pub(super) struct History {
    text: String,
    start: usize,
    breaks: usize,
    state: State,
}
impl History {
    pub(super) fn as_str(&self) -> &str {
        &self.text[self.start..]
    }

    pub(super) fn append(&mut self, data: &str, max: usize) {
        self.text.push_str(data);
        self.breaks += data.matches('\n').count();
        let lines = self.breaks + usize::from(!self.text.ends_with('\n'));
        let mut cut = self.start.max(self.text.len().saturating_sub(max));
        if lines > HISTORY_LINES {
            if let Some((index, _)) = self
                .as_str()
                .match_indices('\n')
                .nth(lines - HISTORY_LINES - 1)
            {
                cut = cut.max(self.start + index + 1);
            }
        }
        cut = self.text.ceil_char_boundary(cut);
        if cut == self.start && self.state == Ground {
            return;
        }
        self.state = self.state.after(&self.text[self.start..cut]);
        // A cut may be inside a title or control string, even across disk reads.
        for c in self.text[cut..].chars() {
            if self.state == Ground {
                break;
            }
            self.state = self.state.next(c);
            cut += c.len_utf8();
        }
        self.breaks -= self.text[self.start..cut].matches('\n').count();
        self.start = cut;
        if cut >= self.text.len() / 2 || cut >= 1024 * 1024 {
            self.text.drain(..cut);
            self.start = 0;
        }
    }
}

// Read in bounded chunks so a cut in a legacy log can still find the parser
// state at the beginning of the retained tail, including split UTF-8 scalars.
pub(super) fn read_tail(file: &mut std::fs::File) -> std::io::Result<String> {
    use std::io::Read;
    let mut history = History::default();
    let mut pending = Vec::new();
    let mut bytes = [0; 64 * 1024];
    let len = file.metadata()?.len();
    let mut reader = file.take(len);
    loop {
        let n = reader.read(&mut bytes)?;
        history.append(
            &super::decode_pty_output(&mut pending, &bytes[..n], n == 0),
            BUFFER_BYTES,
        );
        if n == 0 {
            break;
        }
    }
    Ok(history.as_str().to_owned())
}

/// Clip a full snapshot, never a delta. Preserve controls executed inside a
/// clipped CSI and a new escape following a clipped string (but not its ST).
pub(super) fn trim_history(history: &str, max: usize) -> Cow<'_, str> {
    if max == 0 {
        return Cow::Borrowed("");
    }
    if history.len() <= max {
        return Cow::Borrowed(history);
    }
    let cut = history.ceil_char_boundary(history.len() - max);
    let mut state = Ground.after(&history[..cut]);
    let mut tail = &history[cut..];
    if state == Ground {
        return Cow::Borrowed(tail);
    }
    let mut control = String::new();
    let mut replacements = 0;
    while let Some(c) = tail.chars().next() {
        if c == ESC {
            tail = tail.strip_prefix(ST).unwrap_or(tail);
            break;
        }
        if state == Csi && c < '\x10' {
            control.push(c);
        }
        state = state.next(c);
        tail = &tail[c.len_utf8()..];
        if state == Ground {
            if let Some((_, byte, remaining)) = c1(c) {
                if matches!(byte, 0x84 | 0x85 | 0x88 | 0x8d) {
                    control.push(ESC);
                    control.push(char::from(byte - 0x40));
                }
                replacements = remaining;
            }
            break;
        }
    }
    let room = max.saturating_sub(control.len() + tail.len());
    control.extend(std::iter::repeat_n('\u{fffd}', replacements.min(room / 3)));
    if control.is_empty() {
        return Cow::Borrowed(tail);
    }
    control.push_str(tail);
    Cow::Owned(control)
}

fn strip_csi(body: &str, last: char) -> bool {
    let numeric = |s: &str| s.bytes().all(|b| b.is_ascii_digit() || b";?".contains(&b));
    match last {
        'n' => true,
        'R' => numeric(body),
        'c' => body
            .bytes()
            .all(|b| b.is_ascii_digit() || b">=;?".contains(&b)),
        'p' | 'y' => body.strip_suffix('$').is_some_and(numeric),
        'q' => body
            .strip_prefix('>')
            .is_some_and(|s| s.bytes().all(|b| b.is_ascii_digit() || b == b';')),
        'u' => body.starts_with('?'),
        _ => false,
    }
}
fn strip_string(state: State, content: &str) -> bool {
    if state == Dcs {
        let body = content.strip_prefix(['0', '1']).unwrap_or(content);
        return matches!(body.as_bytes(), [b'$' | b'+', b'q' | b'r', ..]);
    }
    if state != Osc {
        return false;
    }
    let Some(("10" | "11" | "12", value)) = content.split_once(';') else {
        return false;
    };
    let Some(rgb) = value.strip_prefix("rgb:") else {
        return value.starts_with('?');
    };
    // A lone short rgb value is a setter; Ghostty answers with four digits per channel.
    let mut parts = rgb.split('/');
    let setters = (0..3).all(|_| {
        parts
            .next()
            .is_some_and(|s| (1..=4).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_hexdigit()))
    });
    !setters || parts.next().is_some() || rgb.len() == 14
}
fn palette_query(content: &str) -> bool {
    if !content.contains('?') {
        return false;
    }
    let cleaned: String = content.chars().filter(|c| *c >= ' ').collect();
    let mut fields = cleaned.split(';').filter(|s| !s.is_empty());
    fields.next() == Some("4")
        && fields.next().is_some()
        && fields.next() == Some("?")
        && fields.skip(1).step_by(2).all(|field| field == "?")
}

#[derive(Default)]
pub(super) struct Output {
    pub visible: String,
    pub omitted: String,
}

/// Unfinished controls are never persisted or separately appended as deltas.
/// Only the live stream receives raw output, including device queries.
#[derive(Default)]
pub(super) struct Pending {
    state: State,
    held: String,
    units: usize,
    oversized: bool,
}
impl Pending {
    pub(super) fn is_empty(&self) -> bool {
        self.state == Ground
    }

    fn push(&mut self, c: char) {
        self.held.push(c);
        self.units += c.len_utf16();
    }
    fn reset(&mut self) {
        self.state = Ground;
        self.held.clear();
        self.units = 0;
        self.oversized = false;
    }
    fn executed(&self, out: &mut Output) {
        if self.state == Csi {
            out.visible
                .extend(self.held.chars().filter(|&c| c < '\x10'));
        }
    }
    fn finish_string(&mut self, out: &mut Output, end: &str) {
        let content = &self.held[2..];
        if !self.oversized {
            let palette = self.state == Osc && !end.is_empty() && palette_query(content);
            if palette || strip_string(self.state, content) {
                if !end.is_empty() && (self.state == Dcs || content.contains('?')) {
                    out.omitted.push_str(&self.held);
                    out.omitted.push_str(end);
                }
                if palette {
                    out.visible.push_str(ST);
                }
            } else {
                out.visible.push_str(&self.held);
                out.visible.push_str(end);
            }
        }
        self.reset();
    }
    fn finish_c1(
        &mut self,
        out: &mut Output,
        c: char,
        (next, byte, remaining): (State, u8, usize),
    ) {
        let string = self.state.is_string();
        let strip = self.oversized || (string && strip_string(self.state, &self.held[2..]));
        if !strip && next == Ground && byte != 0x9a {
            out.visible.push_str(&self.held);
            out.visible.push(c);
        } else {
            self.executed(out);
            if string && !strip {
                out.visible.push_str(&self.held);
                out.visible.push('\u{9c}');
            }
            if next == Ground {
                if !matches!(byte, 0x9a | 0x9c) {
                    out.visible.push(ESC);
                    out.visible.push(char::from(byte - 0x40));
                }
                out.visible
                    .extend(std::iter::repeat_n('\u{fffd}', remaining));
            }
        }
        self.reset();
        if next != Ground {
            self.state = next;
            self.push(ESC);
            self.push(match next {
                Csi => '[',
                Dcs => 'P',
                Osc => ']',
                _ => '_',
            });
            if next == Osc {
                for _ in 0..remaining {
                    self.push('\u{fffd}');
                }
            }
        }
    }

    pub(super) fn sanitize(&mut self, mut data: &str) -> Output {
        let mut out = Output::default();
        while !data.is_empty() {
            if self.state == Ground {
                let plain = data.find(ESC).unwrap_or(data.len());
                out.visible.push_str(&data[..plain]);
                data = &data[plain..];
                if data.is_empty() {
                    break;
                }
            }
            let c = data.chars().next().unwrap();
            data = &data[c.len_utf8()..];
            // A string's final ESC can be the first half of ST in the next read.
            if self.state.is_string() && self.held.ends_with(ESC) {
                self.held.pop();
                if c == '\\' {
                    self.finish_string(&mut out, ST);
                    continue;
                }
                self.finish_string(&mut out, "");
                self.push(ESC);
                self.state = Escape;
            }
            if c == ESC {
                if !self.state.is_string() {
                    self.executed(&mut out);
                    self.reset();
                    self.state = Escape;
                }
                self.push(ESC);
                continue;
            }
            if !c.is_ascii() && self.state != Osc {
                if let Some(effect) = c1(c) {
                    self.finish_c1(&mut out, c, effect);
                    continue;
                }
            }
            let next = self.state.next(c);
            // Ignored bytes between ESC and an introducer are not part of
            // its body. Normalize the prefix before indexing the two ASCII
            // bytes, even if an ignored UTF-8 scalar crossed a read boundary.
            if self.state == Escape && (next == Csi || next.is_string()) {
                self.held.truncate(1);
                self.units = 1;
            }
            if next != Ground {
                self.push(c);
                self.state = next;
                continue;
            }
            if self.state.is_string() {
                self.finish_string(&mut out, c.encode_utf8(&mut [0; 4]));
                continue;
            }
            let strip = match self.state {
                Csi if !self.oversized => {
                    let body: String = self.held[2..]
                        .chars()
                        .filter(|c| (' '..='~').contains(c))
                        .collect();
                    strip_csi(&body, c)
                }
                Escape => c == 'Z',
                _ => false,
            };
            if strip || self.oversized {
                self.executed(&mut out);
                if !self.oversized {
                    out.omitted
                        .extend(self.held.chars().filter(|&c| c >= '\x10'));
                    out.omitted.push(c);
                }
            } else {
                out.visible.push_str(&self.held);
                out.visible.push(c);
            }
            self.reset();
        }
        if matches!(self.state, Escape | Intermediate) && self.held.len() > 5 {
            self.held.truncate(self.held.floor_char_boundary(5));
            self.units = self.held.encode_utf16().count();
        } else if self.oversized || self.units > BUFFER_BYTES {
            // Never accumulate a runaway title/CSI. Preserve its parser mode and
            // any controls that already ran, but swallow the eventual terminator.
            if !self.oversized {
                out.visible.push_str(ST);
            }
            self.executed(&mut out);
            let tail = self.held.ends_with(ESC);
            self.held.truncate(2);
            self.units = 2;
            if tail {
                self.push(ESC);
            }
            self.oversized = true;
        }
        out
    }

    pub(super) fn after_clear(&mut self) {
        if self.state == Csi {
            self.held.retain(|c| c >= '\x10');
            self.units = self.held.encode_utf16().count();
        }
    }

    pub(super) fn replay(&self) -> String {
        if self.units <= SNAPSHOT_UNITS {
            return self.held.clone();
        }
        let mut replay = self.held[..2].to_owned();
        if self.state != Csi {
            if self.held.ends_with(ESC) {
                replay.push(ESC);
            }
            return replay;
        }
        // Compress long CSI prefixes without turning discarded parameters into text.
        let budget = SNAPSHOT_UNITS - 2;
        let mut body = String::new();
        for c in self.held[2..].chars() {
            if matches!(c, '\x01'..='\x0f' | ' '..='?') && !(c == '\r' && body.ends_with('\r')) {
                body.push(c);
            }
        }
        if body.len() <= budget {
            replay.push_str(&body);
        } else {
            let params: String = body.chars().filter(|&c| c >= ' ').collect();
            if params.len() <= budget {
                replay.push_str(&params);
            }
            body.retain(|c| c < ' ');
            replay.push_str(&body[body.len().saturating_sub(SNAPSHOT_UNITS - replay.len())..]);
        }
        replay
    }

    pub(super) fn snapshot(
        &self,
        history: &str,
        max: usize,
        supports: bool,
    ) -> (String, Option<u8>) {
        let omit =
            supports && (self.oversized || (self.units > SNAPSHOT_UNITS && self.state != Csi));
        let mut state = Ground;
        let suffix = if omit {
            state = Ground.after(&self.held);
            if Ground.after(history) == Ground {
                String::new()
            } else {
                ST.into()
            }
        } else {
            self.replay()
        };
        let combined;
        let full = if suffix.is_empty() {
            history
        } else {
            combined = [history, &suffix].concat();
            &combined
        };
        let retained = trim_history(full, max);
        if supports && state == Ground && retained.len() < full.len() && !retained.contains(ESC) {
            state = Ground.after(full);
        }
        (
            retained.into_owned(),
            (state != Ground).then_some(state as u8),
        )
    }
}
