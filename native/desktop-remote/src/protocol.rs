//! The helper's stdin: one JSON object per line, in the shape of the viewer's `PreviewStreamInput`.

use std::io::{self, BufRead};

use serde::Deserialize;

/// A `text` command may carry 16,384 characters, each up to twelve bytes once JSON-escaped.
pub const MAX_LINE_BYTES: usize = 256 * 1024;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum MouseAction {
    Move,
    Down,
    Up,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum MouseButton {
    #[default]
    None,
    Left,
    Middle,
    Right,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum KeyAction {
    Down,
    Up,
}

/// Fields no host has a use for (`keyCode`, a key's `text`) are left unread. Counts and masks
/// are read loosely, since a refused `up` would leave a key or button held on the host.
#[derive(Debug, Deserialize, PartialEq)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Command {
    /// `x` and `y` are native screen px. `buttons` is the DOM mask: left 1, right 2, middle 4.
    /// `click_count` is 2 for the second press of a double click, on hosts that must be told.
    Mouse {
        action: MouseAction,
        x: f64,
        y: f64,
        #[serde(default)]
        button: MouseButton,
        #[serde(default)]
        buttons: u32,
        #[serde(default)]
        click_count: u32,
        #[serde(default)]
        modifiers: u32,
    },
    /// Deltas are DOM wheel px: positive scrolls down and right.
    Wheel {
        x: f64,
        y: f64,
        #[serde(default)]
        delta_x: f64,
        #[serde(default)]
        delta_y: f64,
        #[serde(default)]
        modifiers: u32,
    },
    /// `key` and `code` are the DOM event's. `modifiers` is the keys held with any of these
    /// three: Alt 1, Ctrl 2, Meta 4, Shift 8.
    Key {
        action: KeyAction,
        #[serde(default)]
        key: String,
        #[serde(default)]
        code: String,
        #[serde(default)]
        modifiers: u32,
    },
    Text {
        text: String,
    },
    ReleaseControl,
    Pause,
    Resume,
    FrameCap {
        max_width: f64,
        max_height: f64,
    },
    #[serde(other)]
    Unknown,
}

/// A line that is not a command is skipped: the server decodes viewer input before sending it.
pub fn parse(line: &[u8]) -> Option<Command> {
    serde_json::from_slice(line).ok()
}

/// Reads the next line into `line`, without its newline. A line over `MAX_LINE_BYTES` is read
/// to its end and dropped, so input without newlines cannot grow the buffer. False at the end.
pub fn read_line(reader: &mut impl BufRead, line: &mut Vec<u8>) -> io::Result<bool> {
    line.clear();
    let mut oversized = false;
    loop {
        let available = match reader.fill_buf() {
            Ok(available) => available,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        };
        if available.is_empty() {
            // An unfinished last line is not a command.
            line.clear();
            return Ok(false);
        }
        let newline = available.iter().position(|byte| *byte == b'\n');
        let taken = newline.map_or(available.len(), |index| index + 1);
        let content = &available[..newline.unwrap_or(taken)];
        if !oversized && line.len() + content.len() <= MAX_LINE_BYTES {
            line.extend_from_slice(content);
        } else {
            oversized = true;
            line.clear();
        }
        reader.consume(taken);
        if newline.is_some() {
            if !oversized {
                return Ok(true);
            }
            oversized = false;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_the_viewer_input_shapes() {
        assert_eq!(
            parse(br#"{"type":"mouse","action":"down","x":10.5,"y":20,"button":"left","buttons":1,"clickCount":2,"modifiers":8}"#),
            Some(Command::Mouse {
                action: MouseAction::Down,
                x: 10.5,
                y: 20.0,
                button: MouseButton::Left,
                buttons: 1,
                click_count: 2,
                modifiers: 8,
            }),
        );
        assert_eq!(
            parse(br#"{"type":"wheel","x":1,"y":2,"deltaX":0,"deltaY":-120,"modifiers":2}"#),
            Some(Command::Wheel {
                x: 1.0,
                y: 2.0,
                delta_x: 0.0,
                delta_y: -120.0,
                modifiers: 2,
            }),
        );
        assert_eq!(
            parse(br#"{"type":"key","action":"up","key":"A","code":"KeyA","keyCode":65,"text":"A","modifiers":8}"#),
            Some(Command::Key {
                action: KeyAction::Up,
                key: "A".into(),
                code: "KeyA".into(),
                modifiers: 8,
            }),
        );
        assert_eq!(
            parse(br#"{"type":"text","text":"h\u00e9"}"#),
            Some(Command::Text { text: "hé".into() }),
        );
        assert_eq!(
            parse(br#"{"type":"releaseControl"}"#),
            Some(Command::ReleaseControl)
        );
        assert_eq!(parse(br#"{"type":"pause"}"#), Some(Command::Pause));
        assert_eq!(parse(br#"{"type":"resume"}"#), Some(Command::Resume));
        assert_eq!(
            parse(br#"{"type":"frameCap","maxWidth":1280,"maxHeight":720}"#),
            Some(Command::FrameCap {
                max_width: 1280.0,
                max_height: 720.0
            }),
        );
    }

    #[test]
    fn skips_what_is_not_a_command() {
        assert_eq!(
            parse(br#"{"type":"navigate","url":"https://example.com"}"#),
            Some(Command::Unknown)
        );
        for line in [
            &b""[..],
            b"not json",
            b"[]",
            b"{}",
            br#"{"type":"mouse","action":"hover","x":1,"y":2}"#,
            br#"{"type":"mouse","action":"move","x":"1","y":2}"#,
            br#"{"type":"mouse","action":"move","x":1e999,"y":2}"#,
            br#"{"type":"mouse","action":"move","x":1,"y":2,"buttons":-1}"#,
            br#"{"type":"key","action":"down","key":7}"#,
            br#"{"type":"frameCap","maxWidth":1}"#,
            b"{\"type\":\"text\",\"text\":\"\xff\"}",
        ] {
            assert_eq!(parse(line), None, "{}", String::from_utf8_lossy(line));
        }
    }

    #[test]
    fn reads_lines_and_drops_oversized_ones() {
        let mut input = Vec::new();
        input.extend_from_slice(b"first\n");
        input.extend(std::iter::repeat_n(b'x', MAX_LINE_BYTES + 1));
        input.extend_from_slice(b"\nsecond\r\n\nunfinished");
        // A small buffer makes every line span several reads.
        let mut reader = io::BufReader::with_capacity(7, &input[..]);
        let mut line = Vec::new();
        let mut lines = Vec::new();
        while read_line(&mut reader, &mut line).unwrap() {
            lines.push(String::from_utf8(line.clone()).unwrap());
        }
        assert_eq!(lines, ["first", "second\r", ""]);
    }
}
