//! Inline token detection, display resolution, and click handling for [`super::Composer`].
//!
//! Turns pasted or inserted `conn://thread/...` links, `t3-thread://...` links, `file://...`
//! URLs, markdown file/thread links (`[label](target)`), and completed `@path` mentions into
//! atomic `gpui_kit::component::input::InlineToken` chips inside the composer textarea while
//! preserving the exact underlying link text for sending, drafts, copy, and undo.

use std::ops::Range;

use conn_contract::source::SourceLocation;
use conn_theme::Tokens;
use gpui_kit::Hsla;
use gpui_kit::component::input::InlineToken;

use super::super::color::{file_chip_color, thread_chip_color};
use super::super::icons;
use super::super::markdown::{
    file_chip_icon_asset, format_file_chip_label, resolve_clickable_file_path,
    resolve_markdown_file_link,
};
use super::super::thread_links::{
    ProsePart, ThreadDirectory, ThreadLink, chip_label, parse_thread_link, split_bare_links,
};

const THREAD_TOKEN_PREFIX: &str = "thread:";
const FILE_TOKEN_PREFIX: &str = "file:";

/// A byte span in the composer text that should be presented as an atomic inline token.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct DetectedToken {
    pub(super) range: Range<usize>,
    pub(super) token: InlineToken,
}

/// Visual icon + label + accent color for rendering an inline token inside the composer textarea.
#[derive(Clone, Debug)]
pub(super) struct TokenPresentation {
    pub(super) icon: TokenIcon,
    pub(super) label: String,
    pub(super) color: Hsla,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum TokenIcon {
    File(&'static str),
    Glyph { path: &'static str, color: Hsla },
}

/// Navigation target when the user clicks an inline token inside the composer.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum TokenAction {
    OpenThread(ThreadLink),
    OpenFile(SourceLocation),
}

/// Scans `text` for non-overlapping thread links, `file://` URLs, markdown file/thread links, and
/// completed `@path` mentions (skipping any range overlapping `active_trigger_range` so an active
/// `@` completion menu is never disrupted while the user types).
pub(super) fn detect_inline_tokens(
    text: &str,
    workspace_root: Option<&str>,
    directory: Option<&ThreadDirectory>,
    active_trigger_range: Option<Range<usize>>,
) -> Vec<DetectedToken> {
    let mut found: Vec<DetectedToken> = Vec::new();
    let mut cursor = 0;

    while cursor < text.len() {
        if let Some((end, token)) = try_markdown_link_at(text, cursor, workspace_root, directory) {
            push_if_clear(&mut found, cursor..end, token, &active_trigger_range);
            cursor = end;
            continue;
        }
        if let Some((end, token)) = try_file_url_at(text, cursor, workspace_root) {
            push_if_clear(&mut found, cursor..end, token, &active_trigger_range);
            cursor = end;
            continue;
        }
        if let Some((end, token)) = try_completed_file_mention_at(text, cursor, workspace_root) {
            push_if_clear(&mut found, cursor..end, token, &active_trigger_range);
            cursor = end;
            continue;
        }
        let Some(ch) = text[cursor..].chars().next() else {
            break;
        };
        cursor += ch.len_utf8();
    }

    // Also catch bare `conn://thread/...` and `t3-thread://...` links in regions not already
    // claimed by markdown links above.
    let mut offset = 0;
    for part in split_bare_links(text) {
        let len = match &part {
            ProsePart::Text(s) | ProsePart::ThreadLink(s) => s.len(),
        };
        if let ProsePart::ThreadLink(raw) = part
            && let Some(link) = parse_thread_link(&raw)
        {
            let range = offset..offset + len;
            let overlaps_existing = found.iter().any(|existing| {
                existing.range.start < range.end && range.start < existing.range.end
            });
            if !overlaps_existing {
                let label = chip_label(directory, &link, None);
                let token =
                    InlineToken::new(format!("{THREAD_TOKEN_PREFIX}{raw}"), raw).with_label(label);
                push_if_clear(&mut found, range, token, &active_trigger_range);
            }
        }
        offset += len;
    }

    found.sort_by_key(|item| item.range.start);
    found
}

/// The byte range, in the final text, that a batch of sequential edits touched. Each edit is
/// `(start, old_end, new_end)` in the text as it stood before that edit, as `InputEditsEvent`
/// reports them. An empty batch (an edit the input did not itemize) counts as the whole text.
pub(super) fn edited_range(
    edits: impl IntoIterator<Item = (usize, usize, usize)>,
) -> Option<Range<usize>> {
    let mut touched: Option<Range<usize>> = None;
    for (start, old_end, new_end) in edits {
        // Move the range touched so far through this edit.
        let shift = |offset: usize| {
            if offset >= old_end {
                (offset - old_end) + new_end
            } else if offset > start {
                new_end.min(offset).max(start)
            } else {
                offset
            }
        };
        touched = Some(match touched {
            None => start..new_end,
            Some(prev) => shift(prev.start).min(start)..shift(prev.end).max(new_end),
        });
    }
    touched.or(Some(0..usize::MAX))
}

fn push_if_clear(
    out: &mut Vec<DetectedToken>,
    range: Range<usize>,
    token: InlineToken,
    active_trigger: &Option<Range<usize>>,
) {
    if let Some(trigger) = active_trigger
        && trigger.start < range.end
        && range.start < trigger.end
    {
        return;
    }
    if out
        .iter()
        .any(|existing| existing.range.start < range.end && range.start < existing.range.end)
    {
        return;
    }
    out.push(DetectedToken { range, token });
}

/// Parses `[label](target)` starting at byte `start` when `target` is a thread or file link.
fn try_markdown_link_at(
    text: &str,
    start: usize,
    workspace_root: Option<&str>,
    directory: Option<&ThreadDirectory>,
) -> Option<(usize, InlineToken)> {
    let slice = text.get(start..)?;
    if !slice.starts_with('[') {
        return None;
    }
    // Single-line links only (`InlineToken` forbids control characters/newlines).
    let close_bracket = slice[1..].find(']')? + 1;
    let label_raw = &slice[1..close_bracket];
    if label_raw.is_empty() || label_raw.contains('[') || label_raw.chars().any(char::is_control) {
        return None;
    }
    let after_bracket = slice.get(close_bracket + 1..)?;
    if !after_bracket.starts_with('(') {
        return None;
    }
    let close_paren = after_bracket[1..].find(')')? + 1;
    let target_raw = after_bracket[1..close_paren].trim();
    if target_raw.is_empty() || target_raw.chars().any(char::is_control) {
        return None;
    }
    let total_len = close_bracket + 1 + close_paren + 1;
    let raw = &slice[..total_len];
    let end = start + total_len;

    if let Some(link) = parse_thread_link(target_raw) {
        let written = (target_raw != label_raw.trim()).then_some(label_raw);
        let label = chip_label(directory, &link, written);
        let token =
            InlineToken::new(format!("{THREAD_TOKEN_PREFIX}{target_raw}"), raw).with_label(label);
        return Some((end, token));
    }
    if let Some(location) = resolve_markdown_file_link(target_raw, workspace_root) {
        let label = format_file_chip_label(&location);
        let token =
            InlineToken::new(format!("{FILE_TOKEN_PREFIX}{target_raw}"), raw).with_label(label);
        return Some((end, token));
    }
    None
}

/// Parses a bare `file://...` URL starting at `start` (must sit on a word boundary).
fn try_file_url_at(
    text: &str,
    start: usize,
    workspace_root: Option<&str>,
) -> Option<(usize, InlineToken)> {
    let slice = text.get(start..)?;
    if !slice.starts_with("file://") {
        return None;
    }
    let after_word = text[..start]
        .chars()
        .next_back()
        .is_none_or(|before| !(before.is_alphanumeric() || matches!(before, '/' | '-' | '_')));
    if !after_word {
        return None;
    }
    let rel_end = slice
        .find(|ch: char| ch.is_whitespace() || matches!(ch, ')' | ']' | '>' | '"' | '\''))
        .unwrap_or(slice.len());
    let candidate = slice[..rel_end].trim_end_matches(['.', ',', ';', '!', '?']);
    if candidate.chars().any(char::is_control) {
        return None;
    }
    let location = resolve_markdown_file_link(candidate, workspace_root)?;
    let label = format_file_chip_label(&location);
    let token =
        InlineToken::new(format!("{FILE_TOKEN_PREFIX}{candidate}"), candidate).with_label(label);
    Some((start + candidate.len(), token))
}

/// Parses a completed `@path/to/file.rs` mention (preceded by start-of-text/whitespace and
/// followed by whitespace) so typing inside an active `@` completion stays raw until committed.
fn try_completed_file_mention_at(
    text: &str,
    start: usize,
    workspace_root: Option<&str>,
) -> Option<(usize, InlineToken)> {
    let slice = text.get(start..)?;
    if !slice.starts_with('@') {
        return None;
    }
    let preceded_by_boundary = text[..start]
        .chars()
        .next_back()
        .is_none_or(|ch| ch.is_whitespace() || matches!(ch, '(' | '['));
    if !preceded_by_boundary {
        return None;
    }
    let rel_end = slice.find(char::is_whitespace)?;
    if rel_end <= 1 {
        return None;
    }
    let raw = &slice[..rel_end];
    let candidate = &raw[1..];
    if candidate.chars().any(char::is_control) {
        return None;
    }
    let location = resolve_clickable_file_path(candidate, workspace_root)?;
    let label = format_file_chip_label(&location);
    let token = InlineToken::new(format!("{FILE_TOKEN_PREFIX}{candidate}"), raw).with_label(label);
    Some((start + raw.len(), token))
}

/// Resolves live display presentation (icon, title/basename+lines, accent color) for a composer
/// token at render time so thread titles stay fresh when the thread directory updates.
pub(super) fn token_presentation(
    token: &InlineToken,
    directory: Option<&ThreadDirectory>,
    workspace_root: Option<&str>,
    tokens: &Tokens,
) -> Option<TokenPresentation> {
    let id = token.id().as_ref();
    if let Some(target) = id.strip_prefix(THREAD_TOKEN_PREFIX) {
        let color = thread_chip_color(tokens);
        let label = parse_thread_link(target).map_or_else(
            || token.label().to_string(),
            |link| {
                let written = extract_markdown_label(token.text().as_ref())
                    .filter(|text| parse_thread_link(text).is_none());
                chip_label(directory, &link, written)
            },
        );
        return Some(TokenPresentation {
            icon: TokenIcon::Glyph {
                path: icons::THREADS,
                color,
            },
            label,
            color,
        });
    }
    if let Some(target) = id.strip_prefix(FILE_TOKEN_PREFIX) {
        let color = file_chip_color(tokens);
        let location = resolve_markdown_file_link(target, workspace_root)
            .or_else(|| resolve_clickable_file_path(target, workspace_root));
        let (asset, label) = match location {
            Some(loc) => (
                file_chip_icon_asset(&loc.path, tokens.appearance),
                format_file_chip_label(&loc),
            ),
            None => (
                file_chip_icon_asset(target, tokens.appearance),
                token.label().to_string(),
            ),
        };
        return Some(TokenPresentation {
            icon: TokenIcon::File(asset),
            label,
            color,
        });
    }
    None
}

/// Resolves the navigation action when a composer inline token is clicked.
pub(super) fn token_click_action(
    token: &InlineToken,
    workspace_root: Option<&str>,
) -> Option<TokenAction> {
    let id = token.id().as_ref();
    if let Some(target) = id.strip_prefix(THREAD_TOKEN_PREFIX) {
        return parse_thread_link(target).map(TokenAction::OpenThread);
    }
    if let Some(target) = id.strip_prefix(FILE_TOKEN_PREFIX) {
        return resolve_markdown_file_link(target, workspace_root)
            .or_else(|| resolve_clickable_file_path(target, workspace_root))
            .map(TokenAction::OpenFile);
    }
    None
}

fn extract_markdown_label(raw: &str) -> Option<&str> {
    let rest = raw.strip_prefix('[')?;
    let end = rest.find("](")?;
    let label = rest[..end].trim();
    (!label.is_empty()).then_some(label)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn directory() -> ThreadDirectory {
        ThreadDirectory::new(
            vec!["env-1".to_owned()],
            [("thr-1", None, "Check for Stalled Orbit Tasks")],
        )
    }

    #[test]
    fn detects_bare_thread_links_and_resolves_titles() {
        let dir = directory();
        let text = "conn://thread/env-1/thr-1 Hello";
        let tokens = detect_inline_tokens(text, Some("/repo"), Some(&dir), None);
        assert_eq!(tokens.len(), 1);
        assert_eq!(tokens[0].range, 0.."conn://thread/env-1/thr-1".len());
        assert_eq!(
            tokens[0].token.label().as_ref(),
            "Check for Stalled Orbit Tasks"
        );
        assert_eq!(tokens[0].token.text().as_ref(), "conn://thread/env-1/thr-1");
    }

    #[test]
    fn detects_file_urls_and_completed_mentions_without_disrupting_active_trigger() {
        let dir = directory();
        let text = "Check file:///repo/src/main.rs#L10-L20 and @src/lib.rs ";
        let tokens = detect_inline_tokens(text, Some("/repo"), Some(&dir), None);
        assert_eq!(tokens.len(), 2);
        assert_eq!(tokens[0].token.label().as_ref(), "main.rs · L10–20");
        assert_eq!(tokens[1].token.label().as_ref(), "lib.rs");

        // An active `@` trigger at the end is left raw while the menu is open.
        let typing = "Open @src/lib.rs";
        let none = detect_inline_tokens(typing, Some("/repo"), Some(&dir), Some(5..typing.len()));
        assert!(none.is_empty());
    }

    #[test]
    fn edited_range_follows_sequential_edits() {
        // Typing one character after "see ".
        assert_eq!(edited_range([(4, 4, 5)]), Some(4..5));
        // A paste that replaced a selection.
        assert_eq!(edited_range([(4, 9, 30)]), Some(4..30));
        // A later edit before the first one shifts it right.
        assert_eq!(edited_range([(10, 10, 12), (0, 0, 3)]), Some(0..15));
        // A later edit after it widens the end only.
        assert_eq!(edited_range([(2, 2, 3), (8, 8, 9)]), Some(2..9));
        // No itemized edits: treat the whole text as touched.
        assert_eq!(
            edited_range(std::iter::empty::<(usize, usize, usize)>()),
            Some(0..usize::MAX)
        );
    }
}
