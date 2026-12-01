//! Operator voice dictation lifecycle and microphone button rendering for [`Composer`].

use std::time::{SystemTime, UNIX_EPOCH};

use conn_desktop::operator::{DictationStart, DictationWait, OperatorClient};
use conn_theme::Tokens;
use gpui_kit::{
    AnyElement, Context, InteractiveElement as _, IntoElement, ParentElement as _,
    StatefulInteractiveElement as _, Styled as _, Window, div, px,
};

use super::super::color::{hsla, hsla_alpha};
use super::super::icons;
use super::footer::FOOTER_CONTROL_HEIGHT_PX;
use super::{Composer, DictationState, ICON_MICROPHONE};
use crate::a11y::ConnA11yExt as _;
use crate::panels::chrome::ConnTooltipExt as _;

impl Composer {
    /// Toggles Operator voice dictation: starts a session when idle, stops & transcribes when
    /// recording.
    pub(crate) fn toggle_dictation(&mut self, window: &mut Window, cx: &mut Context<'_, Self>) {
        self.dictation_error = None;
        match self.dictation.clone() {
            DictationState::Idle => self.start_dictation(window, cx),
            DictationState::Recording { session_id } => {
                self.stop_dictation(session_id, window, cx);
            }
            DictationState::Starting { session_id } => {
                self.cancel_dictation(session_id, cx);
            }
            DictationState::Transcribing { .. } => {}
        }
    }

    fn start_dictation(&mut self, window: &mut Window, cx: &mut Context<'_, Self>) {
        let seq = self.next_dictation_seq;
        self.next_dictation_seq = self.next_dictation_seq.wrapping_add(1);
        let session_id = next_dictation_session_id(seq);
        self.dictation = DictationState::Starting {
            session_id: session_id.clone(),
        };
        cx.notify();

        let sid_for_start = session_id.clone();
        cx.spawn_in(window, async move |this, cx| {
            let start_res = crate::live::RT
                .spawn(async move {
                    let client = OperatorClient::from_config()?;
                    match client.start(&sid_for_start).await? {
                        DictationStart::Started => Ok(DictationStart::Started),
                        DictationStart::Unsupported => {
                            // Older Operator without session API: trigger legacy toggle.
                            client.legacy_toggle().await?;
                            Ok(DictationStart::Unsupported)
                        }
                    }
                })
                .await;

            match start_res {
                Ok(Ok(DictationStart::Started)) => {
                    let still_same = this
                        .update_in(cx, |composer, window, cx| {
                            if composer.dictation.session_id() == Some(session_id.as_str()) {
                                composer.dictation = DictationState::Recording {
                                    session_id: session_id.clone(),
                                };
                                composer.spawn_dictation_wait(session_id.clone(), window, cx);
                                cx.notify();
                                true
                            } else {
                                false
                            }
                        })
                        .unwrap_or(false);
                    if !still_same {
                        let sid = session_id.clone();
                        crate::live::RT.spawn(async move {
                            if let Ok(client) = OperatorClient::from_config() {
                                let _ = client.cancel(&sid).await;
                            }
                        });
                    }
                }
                Ok(Ok(DictationStart::Unsupported)) => {
                    let _ = this.update(cx, |composer, cx| {
                        composer.dictation = DictationState::Idle;
                        cx.notify();
                    });
                }
                Ok(Err(err)) => {
                    let _ = this.update(cx, |composer, cx| {
                        composer.dictation = DictationState::Idle;
                        composer.dictation_error = Some(friendly_operator_error(&err));
                        cx.notify();
                    });
                }
                Err(err) => {
                    let _ = this.update(cx, |composer, cx| {
                        composer.dictation = DictationState::Idle;
                        composer.dictation_error = Some(err.to_string());
                        cx.notify();
                    });
                }
            }
        })
        .detach();
    }

    fn spawn_dictation_wait(
        &mut self,
        session_id: String,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        cx.spawn_in(window, async move |this, cx| {
            loop {
                let sid = session_id.clone();
                let wait_res = crate::live::RT
                    .spawn(async move {
                        let client = OperatorClient::from_config()?;
                        client.wait(&sid).await
                    })
                    .await;

                match wait_res {
                    Ok(Ok(DictationWait::StillWaiting)) => {
                        let keep_going = this
                            .read_with(cx, |composer, _| {
                                matches!(
                                    &composer.dictation,
                                    DictationState::Recording { session_id: active }
                                        if active == &session_id
                                )
                            })
                            .unwrap_or(false);
                        if !keep_going {
                            break;
                        }
                    }
                    Ok(Ok(DictationWait::Transcript(text))) => {
                        let _ = this.update_in(cx, |composer, window, cx| {
                            if matches!(
                                &composer.dictation,
                                DictationState::Recording { session_id: active }
                                    if active == &session_id
                            ) {
                                composer.dictation = DictationState::Idle;
                                composer.apply_dictation_transcript(&text, window, cx);
                                cx.notify();
                            }
                        });
                        break;
                    }
                    // Older Operator without /dictate/wait, or wait cancelled when user clicked stop.
                    Ok(Ok(DictationWait::Unsupported)) | Ok(Err(_)) | Err(_) => {
                        break;
                    }
                }
            }
        })
        .detach();
    }

    fn stop_dictation(
        &mut self,
        session_id: String,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        self.dictation = DictationState::Transcribing {
            session_id: session_id.clone(),
        };
        cx.notify();

        let sid = session_id.clone();
        cx.spawn_in(window, async move |this, cx| {
            let stop_res = crate::live::RT
                .spawn(async move {
                    let client = OperatorClient::from_config()?;
                    client.stop(&sid).await
                })
                .await;

            let _ = this.update_in(cx, |composer, window, cx| {
                if composer.dictation.session_id() != Some(session_id.as_str()) {
                    return;
                }
                composer.dictation = DictationState::Idle;
                let submit = std::mem::take(&mut composer.submit_after_dictation);
                match stop_res {
                    Ok(Ok(text)) => {
                        composer.apply_dictation_transcript(&text, window, cx);
                        if submit {
                            composer.submit(window, cx);
                        }
                    }
                    Ok(Err(err)) => {
                        composer.dictation_error = Some(friendly_operator_error(&err));
                    }
                    Err(err) => {
                        composer.dictation_error = Some(err.to_string());
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub(super) fn cancel_dictation(&mut self, session_id: String, cx: &mut Context<'_, Self>) {
        self.dictation = DictationState::Idle;
        self.dictation_error = None;
        cx.notify();
        crate::live::RT.spawn(async move {
            if let Ok(client) = OperatorClient::from_config() {
                let _ = client.cancel(&session_id).await;
            }
        });
    }

    fn apply_dictation_transcript(
        &mut self,
        transcript: &str,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        let existing = self.textarea.read(cx).value().to_string();
        let Some(merged) = append_transcript(&existing, transcript) else {
            return;
        };
        self.textarea.update(cx, |input, cx| {
            input.set_value(merged, window, cx);
            input.focus(window, cx);
        });
        self.on_draft_changed(cx);
        self.sync_inline_tokens(window, cx);
    }

    /// Send on the question panel while dictating: ends the dictation, then submits its text.
    pub(crate) fn finish_dictation_and_submit(
        &mut self,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        if let DictationState::Recording { session_id } = self.dictation.clone() {
            self.submit_after_dictation = true;
            self.stop_dictation(session_id, window, cx);
        } else {
            self.submit(window, cx);
        }
    }
}

/// Microphone button styled like Conn's `ComposerSpeechButton` wired to local Operator dictation.
pub(super) fn render_microphone_button<FClick>(
    state: &DictationState,
    tokens: &Tokens,
    on_click: FClick,
) -> AnyElement
where
    FClick: Fn(&gpui_kit::ClickEvent, &mut Window, &mut gpui_kit::App) + 'static,
{
    let highlight_bg = hsla(tokens.shell_highlight);
    let fg = hsla(tokens.foreground);
    let muted = hsla(tokens.muted_foreground);
    let destructive = hsla(tokens.destructive);

    let (tooltip, icon_color, active_bg) = match state {
        DictationState::Idle => ("Dictate with Operator", muted, None),
        DictationState::Starting { .. } => (
            "Starting Operator dictation… (Esc to cancel)",
            destructive,
            Some(hsla_alpha(tokens.destructive, 0.14)),
        ),
        DictationState::Recording { .. } => (
            "Stop dictation (click or Esc to cancel)",
            destructive,
            Some(hsla_alpha(tokens.destructive, 0.18)),
        ),
        DictationState::Transcribing { .. } => {
            ("Transcribing…", fg, Some(hsla_alpha(tokens.accent, 0.16)))
        }
    };

    let mut btn = div()
        .id("chat-composer-mic")
        .a11y_button("composer.mic", tooltip)
        .flex()
        .items_center()
        .justify_center()
        .size(px(FOOTER_CONTROL_HEIGHT_PX))
        .rounded_full()
        .cursor_pointer()
        .on_click(on_click)
        .conn_tooltip(tooltip, tokens)
        .child(icons::icon(ICON_MICROPHONE, 16.0, icon_color));

    if let Some(bg) = active_bg {
        btn = btn.bg(bg);
    } else {
        btn = btn.hover(move |s| s.bg(highlight_bg).text_color(fg));
    }

    btn.into_any_element()
}

fn next_dictation_session_id(seq: u64) -> String {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis());
    format!("conn-composer-{millis}-{seq}")
}

fn friendly_operator_error(err: &conn_desktop::operator::OperatorError) -> String {
    match err {
        conn_desktop::operator::OperatorError::Unreachable { .. } => {
            "Operator isn't running".to_owned()
        }
        conn_desktop::operator::OperatorError::Unauthorized(_) => {
            "Enable Local API in Operator → Settings".to_owned()
        }
        other => other.to_string(),
    }
}

/// Appends dictated `transcript` to `existing` draft text with a single space separator when
/// needed. Returns `None` when `transcript` is empty/whitespace.
fn append_transcript(existing: &str, transcript: &str) -> Option<String> {
    let trimmed = transcript.trim();
    if trimmed.is_empty() {
        return None;
    }
    if existing.is_empty() {
        return Some(trimmed.to_owned());
    }
    let needs_space = !existing.ends_with(char::is_whitespace);
    let mut out = String::with_capacity(existing.len() + trimmed.len() + usize::from(needs_space));
    out.push_str(existing);
    if needs_space {
        out.push(' ');
    }
    out.push_str(trimmed);
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::{append_transcript, next_dictation_session_id};

    #[test]
    fn append_transcript_joins_cleanly_and_ignores_blank() {
        assert_eq!(append_transcript("", "   "), None);
        assert_eq!(
            append_transcript("", "  fix the build  "),
            Some("fix the build".to_owned())
        );
        assert_eq!(
            append_transcript("Please", "check tests"),
            Some("Please check tests".to_owned())
        );
        assert_eq!(
            append_transcript("Line 1\n", "Line 2"),
            Some("Line 1\nLine 2".to_owned())
        );
    }

    #[test]
    fn dictation_session_ids_validate() {
        let sid = next_dictation_session_id(7);
        assert!(conn_desktop::operator::is_valid_session_id(&sid));
    }
}
