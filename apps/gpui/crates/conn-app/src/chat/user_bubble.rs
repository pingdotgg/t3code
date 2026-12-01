//! Human user message bubbles: framed attachments/review comments, bubble width sizing,
//! captions, and grouped corner radii.

use conn_contract::ChatAttachment;
use gpui_kit::{
    AnyElement, Context, FontWeight, InteractiveElement, IntoElement, ParentElement, SharedString,
    Styled, Window, div, px, relative,
};

use super::color::hsla;
use super::{
    BODY_FONT_PX, BODY_LINE_HEIGHT_PX, BUBBLE_GROUPED_RADIUS_PX, BUBBLE_RADIUS_PX, ChatView,
    MONO_FONT_FAMILY, UI_FONT_PX, USER_ACTIONS_PAD_TOP_PX, attachment_thumb, cache, markdown,
    selection,
};
use crate::a11y::ConnA11yExt as _;

/// Fast check for whether user message text may contain an inline thread or file link.
fn may_have_inline_links(text: &str) -> bool {
    text.contains("conn://thread/")
        || text.contains("t3-thread://")
        || text.contains("file://")
        || text.contains("](")
}

struct MessageBody<'a> {
    caption_key: &'a str,
    attachment_key: &'a str,
    text: &'a str,
    attachments: &'a [ChatAttachment],
    review_comments: &'a [conn_state::ReviewComment],
    notes: &'a [Option<String>],
    /// Orders the text among the window's selectable text; `None` leaves it unselectable.
    selection: Option<&'a selection::SelectionScope>,
}

/// One human user bubble's render inputs.
pub(super) struct UserBubble<'a> {
    pub(super) id: &'a str,
    /// The bubble's row in the timeline, which orders its text for selection.
    pub(super) row_idx: usize,
    pub(super) text: &'a str,
    pub(super) attachments: &'a [ChatAttachment],
    pub(super) review_comments: &'a [conn_state::ReviewComment],
    pub(super) is_steer: bool,
    pub(super) created_at: Option<&'a str>,
    pub(super) grouped_with_previous: bool,
    pub(super) grouped_with_next: bool,
}

impl ChatView {
    /// Renders user message text: plain selectable text in the common case, or inline thread/file
    /// link chips when the text contains `conn://thread/...`, `file://...`, or Markdown links.
    fn render_user_text(
        &self,
        id: &str,
        text: &str,
        selection: Option<&selection::SelectionScope>,
        cx: &mut Context<'_, Self>,
    ) -> AnyElement {
        if may_have_inline_links(text) {
            let mut options = self.markdown_options(cx);
            options.prose = Some(markdown::ProseStyle {
                color: hsla(self.tokens.message_foreground),
                size: None,
            });
            options.selection = selection.cloned();
            return markdown::render_plain_with_inline_links(id, text, &self.tokens, &options);
        }
        selection::selectable_message_text(id, text, selection)
    }

    /// The bubble's 3px frame and the caption's 13px padding align its text with plain messages.
    fn render_bubble_caption(
        &self,
        key: &str,
        text: &str,
        bottom_px: f32,
        selection: Option<&selection::SelectionScope>,
        cx: &mut Context<'_, Self>,
    ) -> AnyElement {
        let caption = SharedString::from(text.to_owned());
        div()
            .min_w_0()
            .px(px(13.0))
            .pt(px(7.0))
            .pb(px(bottom_px))
            .child(
                div()
                    .id(SharedString::from(format!("chat-caption-{key}")))
                    .a11y(
                        gpui_kit::Role::Label,
                        SharedString::from(format!("chat.caption.{key}")),
                        caption,
                    )
                    .min_w_0()
                    .child(self.render_user_text(
                        &format!("chat-caption-text-{key}"),
                        text,
                        selection,
                        cx,
                    )),
            )
            .into_any_element()
    }

    /// The widest line of `text` in `font` at `size_px`, unwrapped, in px.
    fn widest_line_px(window: &Window, text: &str, size_px: f32, font: &gpui_kit::Font) -> f32 {
        text.lines()
            .map(|line| {
                let run = gpui_kit::TextRun {
                    len: line.len(),
                    font: font.clone(),
                    color: gpui_kit::black(),
                    background_color: None,
                    underline: None,
                    strikethrough: None,
                };
                f32::from(
                    window
                        .text_system()
                        .shape_line(
                            SharedString::from(line.to_owned()),
                            px(size_px),
                            &[run],
                            None,
                        )
                        .width,
                )
            })
            .fold(0.0, f32::max)
    }

    /// The width a framed sent bubble with a gallery or a player is given: its widest block (the
    /// caption, each note, each review quote, each file row) measured with the text system, then
    /// held between 32% and the 80% / 54% cap of the lane (`attachment_thumb::bubble_width_px`).
    /// Without a measured list yet there is no lane: the caller keeps the fractional caps and a
    /// repaint is asked for once the list has a width.
    fn framed_bubble_width(
        &self,
        window: &Window,
        text: &str,
        notes: &[Option<String>],
        review_comments: &[conn_state::ReviewComment],
        attachments: &[ChatAttachment],
    ) -> Option<f32> {
        use attachment_thumb::{
            AttachmentKind, BubbleFit, attachment_kind, attachment_name_and_size,
            attachment_size_label, bubble_width_px,
        };
        let lane_px = self.sent_lane_px.get();
        if lane_px <= 0.0 {
            return None;
        }
        let has_video = attachments
            .iter()
            .any(|att| attachment_kind(att) == AttachmentKind::Video);
        let has_images = attachments
            .iter()
            .any(|att| attachment_kind(att) == AttachmentKind::Image);
        let has_words = !text.is_empty() || !review_comments.is_empty();
        let font = window.text_style().font();
        let medium = gpui_kit::Font {
            weight: FontWeight::MEDIUM,
            ..font.clone()
        };
        let mono = gpui_kit::Font {
            family: MONO_FONT_FAMILY.into(),
            ..font.clone()
        };
        // Words sit in 13px of padding on each side.
        let mut widest = 0.0f32;
        for words in std::iter::once(text).chain(notes.iter().flatten().map(String::as_str)) {
            if !words.is_empty() {
                widest =
                    widest.max(Self::widest_line_px(window, words, BODY_FONT_PX, &font) + 26.0);
            }
        }
        for comment in review_comments {
            // Header: 11px padding, a 14px icon, 8px gap, the label; body: 14px padding.
            let header = 22.0
                + 14.0
                + 8.0
                + Self::widest_line_px(window, &comment.label(), UI_FONT_PX, &font);
            let body = 28.0 + Self::widest_line_px(window, &comment.diff, 13.0, &mono);
            // The quote card's own 3px frame, both sides.
            widest = widest.max(header.max(body) + 6.0);
        }
        for att in attachments {
            if attachment_kind(att) != AttachmentKind::File {
                continue;
            }
            let (name, size) = attachment_name_and_size(att);
            // 13px padding each side, a 14px icon, the name and its 8px margin, the size, and
            // three 8px gaps minus the one the margin replaces.
            let row = 26.0
                + 14.0
                + 8.0
                + Self::widest_line_px(window, name, BODY_FONT_PX, &medium)
                + 16.0
                + Self::widest_line_px(window, &attachment_size_label(size), BODY_FONT_PX, &font);
            widest = widest.max(row);
        }
        Some(bubble_width_px(&BubbleFit {
            lane_px,
            // The bubble's own 3px frame, both sides.
            content_px: widest + 6.0,
            has_words,
            has_images,
            has_video,
        }))
    }

    fn render_message_body(
        &self,
        mut bubble: gpui_kit::Stateful<gpui_kit::Div>,
        body: MessageBody<'_>,
        window: &Window,
        cx: &mut Context<'_, Self>,
    ) -> gpui_kit::Stateful<gpui_kit::Div> {
        let MessageBody {
            caption_key,
            attachment_key,
            text,
            attachments,
            review_comments,
            notes,
            selection,
        } = body;
        bubble = bubble
            .relative()
            .flex()
            .flex_col()
            .min_w_0()
            .rounded(px(BUBBLE_RADIUS_PX))
            .text_size(px(BODY_FONT_PX))
            .line_height(px(BODY_LINE_HEIGHT_PX))
            .text_color(hsla(self.tokens.message_foreground));
        if !attachments.is_empty() || !review_comments.is_empty() {
            // Up to 80% wide with words, 54% without (a gallery alone is never narrower than
            // 32%; a player always fills the cap). The caption comes first (16px sides, 10px
            // from the top), then each review comment (its note, then its quote), then the
            // attachments in their own order, all 3px apart. A gallery below the caption sits
            // 13px under its last line.
            let gallery_follows = review_comments.is_empty()
                && matches!(attachments.first(), Some(ChatAttachment::Image(_)));
            let has_images = attachments
                .iter()
                .any(|att| matches!(att, ChatAttachment::Image(_)));
            let has_video = attachments.iter().any(|att| {
                attachment_thumb::attachment_kind(att) == attachment_thumb::AttachmentKind::Video
            });
            let has_words = !text.is_empty() || !review_comments.is_empty();
            let cap = if has_words { 0.8 } else { 0.54 };
            bubble = bubble
                .gap(px(attachment_thumb::GALLERY_INSET_PX))
                .p(px(attachment_thumb::GALLERY_INSET_PX));
            // A gallery or a player has no width of its own, and its height follows its width:
            // the bubble gets a definite width before layout. Other bubbles fit their content.
            let definite = (has_images || has_video)
                .then(|| {
                    self.framed_bubble_width(window, text, notes, review_comments, attachments)
                })
                .flatten();
            bubble = match definite {
                Some(width) => bubble.w(px(width)),
                // No lane measured yet (the first frame): the fractional caps, until the repaint
                // that `framed_bubble_width` asked for.
                None => {
                    let bubble = bubble.max_w(relative(cap));
                    let bubble = if has_images {
                        bubble.min_w(relative(0.32))
                    } else {
                        bubble
                    };
                    if has_video {
                        bubble.w(relative(cap))
                    } else {
                        bubble
                    }
                }
            };

            if !text.is_empty() {
                bubble = bubble.child(self.render_bubble_caption(
                    caption_key,
                    text,
                    if gallery_follows { 10.0 } else { 7.0 },
                    selection,
                    cx,
                ));
            }
            for (idx, comment) in review_comments.iter().enumerate() {
                if let Some(note) = &notes[idx] {
                    bubble = bubble.child(self.render_bubble_caption(
                        &format!("{caption_key}.note.{idx}"),
                        note,
                        7.0,
                        selection,
                        cx,
                    ));
                }
                bubble = bubble.child(self.render_review_comment(attachment_key, idx, comment));
            }
            // A user message's turn item is `turn-item:<messageId>` (conn-engine `commands.rs`).
            if let Some(item_id) = attachment_key.strip_prefix("user-") {
                let message_id = item_id.strip_prefix("turn-item:").unwrap_or(item_id);
                self.adopt_sent_images(message_id, attachments, cx);
            }
            for block in self.render_message_attachments(attachment_key, attachments, cx) {
                bubble = bubble.child(block);
            }
        } else {
            bubble = bubble
                .max_w(relative(0.8))
                .px(px(16.0))
                .pt(px(10.0))
                .pb(px(12.0));
            if !text.is_empty() {
                bubble = bubble.child(div().min_w_0().child(self.render_user_text(
                    &format!("chat-text-{caption_key}"),
                    text,
                    selection,
                    cx,
                )));
            }
        }

        bubble
    }

    pub(super) fn render_user_bubble(
        &self,
        bubble: UserBubble<'_>,
        window: &Window,
        cx: &mut Context<'_, Self>,
    ) -> AnyElement {
        let UserBubble {
            id,
            row_idx,
            text,
            attachments,
            review_comments,
            is_steer,
            created_at,
            grouped_with_previous,
            grouped_with_next,
        } = bubble;
        // A message that carries review comments shows each as a card, so the inline links and
        // legacy blocks that mark where they sat are dropped from the words shown.
        let unlinked;
        let text = if review_comments.is_empty() {
            text
        } else {
            unlinked = conn_state::text_without_review_comments(text);
            unlinked.as_str()
        };
        let text = &*cache::humanize_task_ids(self.cache.rows(), text);
        // Each comment's own note is regular text above its quote. A note that only repeats the
        // message's prose shows once; identical comments were already merged where they were read.
        let notes: Vec<Option<String>> = review_comments
            .iter()
            .map(|comment| {
                let note = comment.text.trim();
                (!note.is_empty() && note != text.trim())
                    .then(|| cache::humanize_task_ids(self.cache.rows(), note).into_owned())
            })
            .collect();
        // Copy takes every word of the message: the prose, then each note.
        let copy_text = std::iter::once(text)
            .chain(notes.iter().flatten().map(String::as_str))
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>()
            .join("\n\n");
        // Attachments and review comments are painted on the bubble itself: a 3px frame around
        // the caption and the blocks, which keep the 14px radius when grouped.
        let framed = !attachments.is_empty() || !review_comments.is_empty();
        // A framed message labels its Article structurally; its caption is a Label of its own.
        let article_label: String = if framed {
            "User message".to_owned()
        } else {
            text.chars().take(120).collect()
        };
        let mut selection = selection::SelectionScope::for_row(row_idx);
        if !copy_text.trim().is_empty() {
            selection =
                selection.with_message_menu(copy_text.as_str(), Self::message_menu_hook(cx));
        }
        // No top highlight: a sent message is one flat surface.
        let bubble = div()
            .id(SharedString::from(format!("chat-user-{id}")))
            .a11y(
                gpui_kit::Role::Article,
                SharedString::from(format!("chat.message.user.{id}")),
                article_label,
            )
            .bg(hsla(self.tokens.message_surface));
        let mut bubble = self.render_message_body(
            bubble,
            MessageBody {
                caption_key: id,
                attachment_key: &format!("user-{id}"),
                text,
                attachments,
                review_comments,
                notes: &notes,
                selection: Some(&selection),
            },
            window,
            cx,
        );

        if grouped_with_previous && !framed {
            bubble = bubble.rounded_tr(px(BUBBLE_GROUPED_RADIUS_PX));
        }
        if grouped_with_next && !framed {
            bubble = bubble.rounded_br(px(BUBBLE_GROUPED_RADIUS_PX));
        }

        #[cfg(test)]
        let bubble = gpui_kit::TestSupportExt::test_support(bubble);
        let group = SharedString::from(format!("user-row-{id}"));
        let actions = self.render_user_actions(id, &copy_text, created_at, &group, cx);
        let mut row = div().group(group).flex().flex_col().items_end().w_full();
        if is_steer {
            row = row.child(self.render_steer_marker(id));
        }
        if grouped_with_next {
            // Conn `floatActions`: grouped bubbles float their actions beside the bubble.
            row = row.child(
                bubble.child(
                    div()
                        .absolute()
                        .top_0()
                        .bottom_0()
                        .right(relative(1.0))
                        .mr(px(8.0))
                        .flex()
                        .items_center()
                        .child(actions),
                ),
            );
        } else {
            row = row.child(bubble).child(
                div()
                    .w_full()
                    .max_w(relative(0.8))
                    .pr(px(4.0))
                    .pt(px(USER_ACTIONS_PAD_TOP_PX))
                    .child(actions),
            );
        }
        row.into_any_element()
    }
}
