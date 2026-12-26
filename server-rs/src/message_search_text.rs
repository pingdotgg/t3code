//! Readable message text shared by projection writes and search backfills.
use std::collections::{HashMap, VecDeque};
use url::Url;

/// Most messages don't need a second copy in SQLite. Ordinary Markdown links
/// alone don't warrant one; citations and decoded label escapes do.
pub fn readable_search_text(text: &str) -> Option<String> {
    if !text.contains("](") {
        return None;
    }
    let (plain, store) = decode_search_text(text);
    store.then_some(plain)
}

/// Visible text for matching and snippets, even when search_text is NULL.
pub fn plain_search_text(text: &str) -> String {
    decode_search_text(text).0
}

fn decode_search_text(text: &str) -> (String, bool) {
    let base = assistant_citations_to_plain_text(text);
    let mut store = base != text;
    if !base.contains("](") {
        return (base, store);
    }
    let mut output = String::with_capacity(base.len());
    for part in base.split_inclusive(['\r', '\n']) {
        let line = part.strip_suffix(['\r', '\n']).unwrap_or(part);
        if line.contains("](") {
            store |= decode_line(line, &mut output);
        } else {
            output.push_str(line);
        }
        output.push_str(&part[line.len()..]);
    }
    (output, store)
}

#[derive(Clone, Copy)]
enum Kind {
    Literal,
    Open,
    Close,
}

struct Span {
    start: usize,
    end: usize,
    kind: Kind,
}

// Match on the raw line, then emit it once. Code spans stay opaque, and labels
// inside nested images are decoded only once, never reparsed as new links.
fn decode_line(line: &str, out: &mut String) -> bool {
    let bytes = line.as_bytes();
    let mut stack = Vec::new();
    let mut spans = Vec::new();
    let mut ticks = None;
    let mut last_link_end = 0;
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'\\' => i += 2,
            b'`' => {
                let open = i;
                i = tick_end(bytes, open);
                let len = i - open;
                let runs = ticks.get_or_insert_with(|| tick_runs(bytes, i));
                if let Some(positions) = runs.get_mut(&len) {
                    while positions.front().is_some_and(|&p| p < i) {
                        positions.pop_front();
                    }
                    if let Some(close) = positions.pop_front() {
                        i = close + len;
                        spans.push(Span {
                            start: open,
                            end: i,
                            kind: Kind::Literal,
                        });
                    }
                }
            }
            b'[' | b'!' if bytes[i] == b'[' || bytes.get(i + 1) == Some(&b'[') => {
                let image = bytes[i] == b'!';
                let end = i + if image { 2 } else { 1 };
                stack.push((spans.len(), image));
                spans.push(Span {
                    start: i,
                    end,
                    kind: Kind::Literal,
                });
                i = end;
            }
            b']' => {
                let close = i;
                i += 1;
                let Some((open, image)) = stack.pop() else {
                    continue;
                };
                // A resolved link deactivates every enclosing link, but not images.
                if !image && spans[open].start < last_link_end {
                    continue;
                }
                if let Some(end) = destination_end(bytes, i) {
                    spans[open].kind = Kind::Open;
                    spans.push(Span {
                        start: close,
                        end,
                        kind: Kind::Close,
                    });
                    if !image {
                        last_link_end = end;
                    }
                    i = end;
                }
            }
            _ => i += 1,
        }
    }
    let mut decoded = false;
    let mut depth = 0;
    let mut start = 0;
    for span in spans {
        let raw = &line[start..span.start];
        if depth > 0 {
            decoded |= push_label(raw, out);
        } else {
            out.push_str(raw);
        }
        match span.kind {
            Kind::Open => depth += 1,
            Kind::Close => depth -= 1,
            Kind::Literal => out.push_str(&line[span.start..span.end]),
        }
        start = span.end;
    }
    out.push_str(&line[start..]);
    decoded
}

fn tick_end(bytes: &[u8], start: usize) -> usize {
    let mut end = start + 1;
    while bytes.get(end) == Some(&b'`') {
        end += 1;
    }
    end
}

// Index equal-length code delimiters once, even for a line full of unmatched runs.
fn tick_runs(bytes: &[u8], mut i: usize) -> HashMap<usize, VecDeque<usize>> {
    let mut runs: HashMap<_, VecDeque<_>> = HashMap::new();
    while i < bytes.len() {
        if bytes[i] == b'`' {
            let end = tick_end(bytes, i);
            runs.entry(end - i).or_default().push_back(i);
            i = end;
        } else {
            i += 1;
        }
    }
    runs
}

fn push_label(raw: &str, out: &mut String) -> bool {
    let bytes = raw.as_bytes();
    let mut start = 0;
    let mut i = 0;
    while i < bytes.len() {
        let (ch, len) = match bytes[i] {
            b'\\' if bytes.get(i + 1).is_some_and(u8::is_ascii_punctuation) => (bytes[i + 1], 2),
            b'&' if bytes[i..].starts_with(b"&#91;") => (b'[', 5),
            b'&' if bytes[i..].starts_with(b"&#93;") => (b']', 5),
            _ => {
                i += 1;
                continue;
            }
        };
        out.push_str(&raw[start..i]);
        out.push(ch as char);
        i += len;
        start = i;
    }
    out.push_str(&raw[start..]);
    start != 0
}

fn spaces(bytes: &[u8], mut i: usize) -> usize {
    while matches!(bytes.get(i), Some(b' ' | b'\t' | 0x0b | 0x0c)) {
        i += 1;
    }
    i
}

fn quoted_end(bytes: &[u8], start: usize, open: u8, close: u8) -> Option<usize> {
    let mut i = start + 1;
    while let Some(&ch) = bytes.get(i) {
        if ch == close {
            return Some(i + 1);
        }
        if ch == open {
            return None;
        }
        if ch == b'\\'
            && bytes
                .get(i + 1)
                .is_some_and(|&c| c == open || c == close || c == b'\\')
        {
            i += 1;
        }
        i += 1;
    }
    None
}

// A destination is either <angle enclosed> or bare with balanced/escaped
// parentheses. The optional title is quoted and separated by whitespace.
fn destination_end(bytes: &[u8], start: usize) -> Option<usize> {
    if bytes.get(start) != Some(&b'(') {
        return None;
    }
    let mut i = spaces(bytes, start + 1);
    if bytes.get(i) == Some(&b'<') {
        i = quoted_end(bytes, i, b'<', b'>')?;
    } else {
        let mut depth = 0;
        while let Some(&ch) = bytes.get(i) {
            match ch {
                b'\\' if matches!(bytes.get(i + 1), Some(b'(' | b')' | b'\\')) => i += 1,
                b'(' if depth == 32 => return None,
                b'(' => depth += 1,
                b')' if depth > 0 => depth -= 1,
                b')' | 1..=32 | 127 => break,
                _ => {}
            }
            i += 1;
        }
        if depth != 0 {
            return None;
        }
    }
    let tail = spaces(bytes, i);
    let quote = *bytes.get(tail)?;
    if quote == b')' {
        return Some(tail + 1);
    }
    if tail == i || !matches!(quote, b'"' | b'\'' | b'(') {
        return None;
    }
    let close = if quote == b'(' { b')' } else { quote };
    let end = spaces(bytes, quoted_end(bytes, tail, quote, close)?);
    (bytes.get(end) == Some(&b')')).then_some(end + 1)
}

// Parse and replace only validated serialized citations; invalid links stay literal.
pub(crate) fn assistant_citations_to_plain_text(input: &str) -> String {
    const PREFIX: &str = "[Assistant quote](t3-citation://v1/";
    let mut output = String::new();
    let mut cursor = 0;
    while let Some(offset) = input[cursor..].find(PREFIX) {
        let start = cursor + offset;
        output.push_str(&input[cursor..start]);
        let href_start = start + "[Assistant quote](".len();
        let Some(end_offset) = input[href_start..].find(')') else {
            cursor = start;
            break;
        };
        let end = href_start + end_offset;
        let href = &input[href_start..end];
        if href.chars().any(|c| c.is_whitespace() || c == '\u{feff}') {
            output.push_str(&input[start..start + 1]);
            cursor = start + 1;
            continue;
        }
        let replacement = parse_citation(href);
        if let Some((text, comment)) = replacement {
            output.push_str(&text);
            if let Some(comment) = comment {
                output.push_str("\nComment: ");
                output.push_str(&comment);
            }
        } else {
            output.push_str(&input[start..=end]);
        }
        cursor = end + 1;
    }
    output.push_str(&input[cursor..]);
    output
}
fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}
fn decode_component(s: &str) -> Option<String> {
    let bytes = s.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let digit = |b: u8| (b as char).to_digit(16).map(|n| n as u8);
            decoded.push(digit(bytes[i + 1])? * 16 + digit(bytes[i + 2])?);
            i += 3;
        } else {
            decoded.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(decoded).ok()
}
fn parse_citation(href: &str) -> Option<(String, Option<String>)> {
    const HREF_PREFIX: &str = "t3-citation://v1/";
    const MAX_HREF: usize = 9 * (8000 + 8000 + 3 * 4096 + 2 * 32) + 1000;
    if !href.starts_with(HREF_PREFIX) || utf16_len(href) > MAX_HREF {
        return None;
    }
    let url = Url::parse(href).ok()?;
    if url.scheme() != "t3-citation"
        || url.host_str() != Some("v1")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    // URL normalization removes dot segments, which can be valid citation IDs.
    let path = href.strip_prefix(HREF_PREFIX)?.split('?').next()?;
    let parts: Vec<_> = path.split('/').collect();
    if parts.len() != 3 {
        return None;
    }
    for part in parts {
        let decoded = decode_component(part)?;
        if decoded.trim().is_empty() || utf16_len(decoded.trim()) > 4096 {
            return None;
        }
    }
    let pairs: Vec<_> = url.query_pairs().collect();
    let count = |key: &str| pairs.iter().filter(|(k, _)| k == key).count();
    let value = |key: &str| {
        pairs
            .iter()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.as_ref())
    };
    let comment = value("comment");
    if pairs.len() != 5 + usize::from(comment.is_some())
        || ["text", "start", "end", "prefix", "suffix"]
            .iter()
            .any(|key| count(key) != 1)
    {
        return None;
    }
    let text = value("text")?;
    if text.trim().is_empty()
        || utf16_len(text) > 8000
        || comment.is_some_and(|v| utf16_len(v) > 8000)
        || utf16_len(value("prefix")?) > 32
        || utf16_len(value("suffix")?) > 32
    {
        return None;
    }
    let number = |key: &str| -> Option<u64> {
        let s = value(key)?;
        if s.is_empty() || s.len() > 16 || !s.bytes().all(|c| c.is_ascii_digit()) {
            return None;
        }
        let n = s.parse::<u64>().ok()?;
        (n <= 9_007_199_254_740_991).then_some(n)
    };
    if number("end")? <= number("start")? {
        return None;
    }
    Some((text.to_owned(), comment.map(str::to_owned)))
}
