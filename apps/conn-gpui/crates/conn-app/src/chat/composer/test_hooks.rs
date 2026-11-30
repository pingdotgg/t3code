//! Test-only helpers and accessors for [`Composer`].

use std::sync::Arc;

use conn_contract::ChatAttachment;
use gpui_kit::{App, Context, Window};

use super::super::attachment_thumb;
use super::{AttachmentUploadStatus, Composer, PendingAttachment};

impl Composer {
    #[must_use]
    pub(crate) fn draft_text_for_test(&self, cx: &App) -> String {
        self.textarea.read(cx).value().to_string()
    }

    /// How many inline tokens (chips) the composer textarea holds.
    #[must_use]
    pub(crate) fn inline_token_count_for_test(&self, cx: &App) -> usize {
        self.textarea.read(cx).tokens().len()
    }

    /// Whether a render would still schedule a token catch-up for a context change.
    #[must_use]
    pub(crate) fn token_context_dirty_for_test(&self) -> bool {
        self.token_context_dirty
    }

    pub(crate) fn parked_text_for_test(&self, key: &str) -> Option<String> {
        self.drafts.parked_draft(key).map(|d| d.text.clone())
    }

    pub(crate) fn attachment_states_for_test(&self) -> Vec<(String, String)> {
        Self::states_for_test(&self.attachments)
    }

    pub(crate) fn parked_attachment_states_for_test(&self, key: &str) -> Vec<(String, String)> {
        self.drafts
            .parked_draft(key)
            .map(|d| Self::states_for_test(&d.attachments))
            .unwrap_or_default()
    }

    fn states_for_test(attachments: &[PendingAttachment]) -> Vec<(String, String)> {
        attachments
            .iter()
            .map(|a| {
                let state = match &a.status {
                    AttachmentUploadStatus::Uploading(_) => "uploading".to_owned(),
                    AttachmentUploadStatus::Ready(att) => {
                        let id = match att {
                            ChatAttachment::Image(img) => img.id.as_str(),
                            ChatAttachment::File(file) => file.id.as_str(),
                            ChatAttachment::Unknown(_) => "unknown",
                        };
                        format!("ready:{id}")
                    }
                    AttachmentUploadStatus::Error(err) => format!("error:{err}"),
                };
                (a.name.clone(), state)
            })
            .collect()
    }

    /// Test helper: stages an image as a paste does, without uploading it. Returns its id.
    pub(crate) fn stage_image_for_test(
        &mut self,
        name: &str,
        mime_type: &str,
        bytes: Vec<u8>,
        window: &Window,
        cx: &mut Context<'_, Self>,
    ) -> u64 {
        let local_id = self.next_attachment_id;
        self.next_attachment_id = self.next_attachment_id.wrapping_add(1);
        self.decode_attachment_preview(local_id, mime_type, &bytes, window, cx);
        self.attachments.push(PendingAttachment {
            local_id,
            name: name.to_owned(),
            size_bytes: bytes.len(),
            status: AttachmentUploadStatus::Uploading(0.0),
            source: None,
            server: self.server.clone(),
        });
        cx.notify();
        local_id
    }

    /// Test helper: stages an image and uploads it, as a paste does. Returns its id.
    pub(crate) fn upload_image_for_test(
        &mut self,
        name: &str,
        mime_type: &str,
        bytes: Vec<u8>,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) -> u64 {
        let local_id = self.next_attachment_id;
        self.stage_and_upload_bytes(name.to_owned(), mime_type.to_owned(), bytes, window, cx);
        local_id
    }

    /// Test helper: the chip's remove button.
    pub(crate) fn remove_attachment_for_test(&mut self, local_id: u64, cx: &mut Context<'_, Self>) {
        self.remove_attachment(local_id, cx);
    }

    /// Test helper: the decoded thumbnail of staged image `local_id`, once it is ready.
    pub(crate) fn attachment_preview_image_for_test(
        &self,
        local_id: u64,
    ) -> Option<Arc<gpui_kit::RenderImage>> {
        match self.attachment_previews.get(&local_id)? {
            attachment_thumb::SentImage::Ready(image) => Some(image.clone()),
            _ => None,
        }
    }

    /// Test helper: how many staged-image thumbnails the composer holds, and how many decoded.
    pub(crate) fn attachment_previews_for_test(&self) -> (usize, usize) {
        let ready = self
            .attachment_previews
            .values()
            .filter(|p| matches!(p, attachment_thumb::SentImage::Ready(_)))
            .count();
        (self.attachment_previews.len(), ready)
    }
}
