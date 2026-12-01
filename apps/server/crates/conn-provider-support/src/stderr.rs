//! The line of a provider's stderr tail that says what failed (`stderrExcerpt` in T3's
//! `effect-codex-app-server` `_internal/stdio.ts`).

/// `stripVTControlCharacters`: ANSI escape sequences (7-bit and C1).
fn strip_controls(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\u{1b}' => match chars.peek() {
                Some('[') => {
                    chars.next();
                    skip_csi(&mut chars);
                }
                Some(']') => {
                    chars.next();
                    // OSC: until BEL or ESC \.
                    while let Some(c) = chars.next() {
                        if c == '\u{7}' {
                            break;
                        }
                        if c == '\u{1b}' && chars.peek() == Some(&'\\') {
                            chars.next();
                            break;
                        }
                    }
                }
                Some(_) => {
                    chars.next();
                }
                None => {}
            },
            '\u{9b}' => skip_csi(&mut chars),
            other => out.push(other),
        }
    }
    out
}

fn skip_csi(chars: &mut std::iter::Peekable<std::str::Chars<'_>>) {
    for c in chars.by_ref() {
        if ('\u{40}'..='\u{7e}').contains(&c) {
            break;
        }
    }
}

/// `ERROR_LINE_PATTERN`: `/^(?:[a-z]*error|fatal)(?: ?\[[^\]]+\])?:\s*\S/i`.
fn is_error_line(line: &str) -> bool {
    let lower = line.to_ascii_lowercase();
    let letters = lower.bytes().take_while(u8::is_ascii_lowercase).count();
    // Every place the label can end: after a run of letters ending in "error", or "fatal".
    let mut ends: Vec<usize> = (5..=letters)
        .filter(|end| lower.get(..*end).is_some_and(|w| w.ends_with("error")))
        .collect();
    if lower.starts_with("fatal") {
        ends.push(5);
    }
    ends.into_iter().any(|end| {
        let rest = lower.get(end..).unwrap_or("");
        let candidates = [Some(rest), bracketed(rest)];
        candidates.into_iter().flatten().any(|rest| {
            rest.strip_prefix(':')
                .is_some_and(|after| after.trim_start().chars().next().is_some())
        })
    })
}

/// The text after an optional ` [code]` (`(?: ?\[[^\]]+\])`).
fn bracketed(rest: &str) -> Option<&str> {
    let inner = rest.strip_prefix(" [").or_else(|| rest.strip_prefix('['))?;
    let close = inner.find(']').filter(|close| *close > 0)?;
    inner.get(close + 1..)
}

/// `EXIT_SUMMARY_PATTERN`: `/\b(?:exit status|exit code|exited with code)\s+\d+\.?$/i`.
fn is_exit_summary(line: &str) -> bool {
    let lower = line.to_ascii_lowercase();
    let body = lower.strip_suffix('.').unwrap_or(&lower);
    let digits = body.bytes().rev().take_while(u8::is_ascii_digit).count();
    if digits == 0 {
        return false;
    }
    let Some(head) = body.get(..body.len() - digits) else {
        return false;
    };
    let trimmed = head.trim_end();
    if trimmed.len() == head.len() {
        return false;
    }
    ["exit status", "exit code", "exited with code"]
        .iter()
        .any(|phrase| {
            trimmed.strip_suffix(phrase).is_some_and(|before| {
                before
                    .chars()
                    .next_back()
                    .is_none_or(|c| !(c.is_ascii_alphanumeric() || c == '_'))
            })
        })
}

/// `TRAILING_NOTE_PATTERN`: `/^note:\s/i`. Rust panics and aborts end with
/// `note: run with \`RUST_BACKTRACE=1\` …` after the cause.
fn is_trailing_note(line: &str) -> bool {
    line.get(..5)
        .is_some_and(|l| l.eq_ignore_ascii_case("note:"))
        && line
            .get(5..)
            .is_some_and(|rest| rest.starts_with(char::is_whitespace))
}

/// `stderrExcerpt`: the line that says what failed, at most 512 characters.
pub fn excerpt(tail: &str) -> Option<String> {
    const MAX: usize = 512;
    let stripped = strip_controls(tail);
    let lines: Vec<String> = stripped
        .split('\n')
        .map(|l| l.strip_suffix('\r').unwrap_or(l))
        .map(|l| l.split_whitespace().collect::<Vec<_>>().join(" "))
        .filter(|l| !l.is_empty())
        .collect();
    let last = lines.len().checked_sub(1)?;
    let error_index = lines.iter().rposition(|l| is_error_line(l));
    let cause_index = lines.iter().rposition(|l| !is_trailing_note(l));
    let ends_with_note = cause_index.is_some_and(|i| i < last);
    let index = match (error_index, cause_index) {
        (Some(i), _) if !lines.last().is_some_and(|l| is_exit_summary(l)) => i,
        (_, Some(cause)) if ends_with_note => cause,
        _ => last,
    };
    let line = lines.get(index)?;
    // Wrappers can print the actual failure before their generic exit-status summary, and a
    // Rust panic prints its location on the line before its message.
    let context = if is_exit_summary(line) {
        2
    } else if ends_with_note && cause_index == Some(index) {
        1
    } else {
        0
    };
    let excerpt = lines
        .get(index.saturating_sub(context)..=index)
        .map(|l| l.join(" | "))?;
    let count = excerpt.chars().count();
    if count <= MAX {
        return Some(excerpt);
    }
    if excerpt != *line {
        let tail: String = excerpt.chars().skip(count - (MAX - 1)).collect();
        Some(format!("…{tail}"))
    } else {
        let head: String = excerpt.chars().take(MAX - 1).collect();
        Some(format!("{head}…"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// T3's own cases for `stderrExcerpt` (`effect-codex-app-server` `_internal/stdio.test.ts`).
    #[test]
    fn stderr_excerpts_match_t3() {
        let cases: [(&str, &str, String); 15] = [
            (
                "node launcher",
                [
                    "file:///usr/local/lib/node_modules/@openai/codex/bin/codex.js:107",
                    "  throw new Error(",
                    "        ^",
                    "",
                    "Error: Missing optional dependency @openai/codex-darwin-arm64. Reinstall Codex: npm install -g @openai/codex@latest",
                    "    at findCodexExecutable (file:///usr/local/lib/node_modules/@openai/codex/bin/codex.js:107:9)",
                    "",
                    "Node.js v26.8.2",
                    "",
                ]
                .join("\n")
                .leak(),
                "Error: Missing optional dependency @openai/codex-darwin-arm64. Reinstall Codex: npm install -g @openai/codex@latest".into(),
            ),
            (
                "node error code",
                "node:internal/modules/esm/resolve:873\n  throw new ERR_MODULE_NOT_FOUND(\n\nError [ERR_MODULE_NOT_FOUND]: Cannot find package 'x'\n    at packageResolve (node:internal/modules/esm/resolve:873:9)\n",
                "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'x'".into(),
            ),
            (
                "rust cli",
                "error: unexpected argument 'app-server' found\n\nUsage: codex [OPTIONS]\n",
                "error: unexpected argument 'app-server' found".into(),
            ),
            ("upper", "ERROR: Missing dependency\nUsage: codex [OPTIONS]\n", "ERROR: Missing dependency".into()),
            (
                "unlabelled",
                "WARNING: proceeding without PATH aliases\nMissing OpenAI API key.\n",
                "Missing OpenAI API key.".into(),
            ),
            (
                "dns",
                "Starting provider\nпроверить токен LLM: Get \"https://llm-gateway.example/api/models\": dial tcp: lookup llm-gateway.example: no such host\nне удалось отправить метрики на сервер: no such host\nОшибка: ошибка запуска плагина: exit status 1",
                "проверить токен LLM: Get \"https://llm-gateway.example/api/models\": dial tcp: lookup llm-gateway.example: no such host | не удалось отправить метрики на сервер: no such host | Ошибка: ошибка запуска плагина: exit status 1".into(),
            ),
            (
                "auth",
                "oauth2: \"invalid_request\" \"Errors.OIDCSession.RefreshTokenInvalid\"\nError: provider launcher exited with code 1.",
                "oauth2: \"invalid_request\" \"Errors.OIDCSession.RefreshTokenInvalid\" | Error: provider launcher exited with code 1.".into(),
            ),
            (
                "summary first",
                "Error: starting provider\nlookup failed: no such host\nОшибка: exit status 1",
                "Error: starting provider | lookup failed: no such host | Ошибка: exit status 1".into(),
            ),
            ("summary alone", "Error: command failed with exit code 1\n", "Error: command failed with exit code 1".into()),
            (
                "bounded",
                format!("{}\noauth2: invalid_request\nError: launcher exited with code 1\n", "x".repeat(1000)).leak(),
                {
                    let full = format!("{} | oauth2: invalid_request | Error: launcher exited with code 1", "x".repeat(1000));
                    let tail: String = full.chars().skip(full.chars().count() - 511).collect();
                    format!("…{tail}")
                },
            ),
            (
                "ansi",
                "\u{1b}[31m  Error:\t  config.toml   is invalid \u{1b}[0m\r\n",
                "Error: config.toml is invalid".into(),
            ),
            ("c1", "\u{9b}31mError: invalid config\u{9b}0m\nUsage: codex [OPTIONS]\n", "Error: invalid config".into()),
            (
                "rust abort",
                "thread 'tokio-rt-worker' (51304) has overflowed its stack\nmemory allocation of 45408 bytes failed\nnote: run with `RUST_BACKTRACE=1` environment variable to display a backtrace\n",
                "thread 'tokio-rt-worker' (51304) has overflowed its stack | memory allocation of 45408 bytes failed".into(),
            ),
            (
                "rust panic",
                "thread 'main' panicked at codex-rs/core/src/codex.rs:120:5:\ncalled `Option::unwrap()` on a `None` value\nnote: run with `RUST_BACKTRACE=1` environment variable to display a backtrace\n",
                "thread 'main' panicked at codex-rs/core/src/codex.rs:120:5: | called `Option::unwrap()` on a `None` value".into(),
            ),
            (
                "oversized",
                format!("Error: {}", "x".repeat(1000)).leak(),
                format!("Error: {}…", "x".repeat(504)),
            ),
        ];
        for (name, stderr, expected) in cases {
            assert_eq!(
                excerpt(stderr).as_deref(),
                Some(expected.as_str()),
                "{name}"
            );
            assert!(expected.chars().count() <= 512, "{name}");
        }
        assert_eq!(excerpt("\n \t\r\n\u{1b}[0m\n"), None);
    }
}
