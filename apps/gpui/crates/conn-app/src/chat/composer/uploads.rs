//! Attachment staging, per-server upload queues, clipboard paste, retry, and thumbnail previews
//! for [`Composer`].

use std::path::PathBuf;
use std::sync::Arc;

use conn_client::uploads::{FileSource, LocalFile, ReadyUpload, UploadStatus, Uploads};
use conn_contract::ChatAttachment;
use gpui_kit::{ClipboardEntry, Context, ImageFormat, PathPromptOptions, Window};

use super::super::{attachment_thumb, thumb_cache, upload_codec};
use super::{AttachmentUploadStatus, Composer, PendingAttachment, STAGED_CHIP_PX, UploadQueue};

pub(super) fn chip_upload(status: &AttachmentUploadStatus) -> attachment_thumb::ChipUpload {
    use attachment_thumb::ChipUpload;
    match status {
        AttachmentUploadStatus::Uploading(p) => ChipUpload::Uploading(*p),
        AttachmentUploadStatus::Ready(_) => ChipUpload::Ready,
        AttachmentUploadStatus::Error(_) => ChipUpload::Failed,
    }
}

impl Composer {
    /// The connection moved: this server's unfinished or failed uploads start (again) on it.
    /// Attachments of drafts on other servers keep their own queues and wait for their server.
    pub(super) fn restart_uploads(&mut self, cx: &mut Context<'_, Self>) {
        let Some(uploads) = self.upload_queue(cx) else {
            return;
        };
        let server = self.server.clone();
        for attachment in self
            .attachments
            .iter_mut()
            .chain(self.drafts.parked_attachments_mut())
            .filter(|a| a.server == server)
        {
            let Some(source) = &attachment.source else {
                continue;
            };
            let id = attachment.local_id.to_string();
            let queued = uploads.status(&id);
            let restart = match attachment.status {
                AttachmentUploadStatus::Uploading(_) => queued.is_none(),
                AttachmentUploadStatus::Error(_) => true,
                AttachmentUploadStatus::Ready(_) => false,
            };
            if !restart {
                continue;
            }
            if matches!(queued, Some(UploadStatus::Failed { .. })) {
                uploads.retry(&id);
            } else {
                uploads.add(&id, source.clone());
            }
            attachment.status = AttachmentUploadStatus::Uploading(0.0);
        }
    }

    /// The upload queue of the current server on the current connection. A queue for this
    /// server on an older connection (a reconnect) is dropped.
    pub(super) fn upload_queue(&mut self, cx: &mut Context<'_, Self>) -> Option<Uploads> {
        let connection = self.connection.clone()?;
        if let Some(queue) = self
            .upload_queues
            .iter()
            .find(|q| q.server == self.server && q.connection.same_connection(&connection))
        {
            return Some(queue.uploads.clone());
        }
        let server = self.server.clone();
        self.upload_queues.retain(|q| q.server != server);
        let uploads = Uploads::new(connection.clone());
        uploads.set_codec(Arc::new(upload_codec::DesktopImageCodec));
        let (tx, mut rx) = futures::channel::mpsc::unbounded::<(String, Option<UploadStatus>)>();
        uploads.set_listener(Arc::new(move |id, status| {
            let _ = tx.unbounded_send((id.to_owned(), status.cloned()));
        }));
        let queue = uploads.clone();
        let events = cx.spawn(async move |this, cx| {
            use futures::StreamExt as _;
            while let Some((id, status)) = rx.next().await {
                let ready = matches!(status, Some(UploadStatus::Ready))
                    .then(|| queue.uploaded(&id))
                    .flatten();
                let updated = this.update(cx, |composer, cx| {
                    composer.apply_upload(&queue, &id, status, ready, cx);
                });
                if updated.is_err() {
                    break;
                }
            }
        });
        self.upload_queues.push(UploadQueue {
            server,
            connection,
            uploads: uploads.clone(),
            _events: events,
        });
        Some(uploads)
    }

    /// The queue `server`'s attachments upload on, if it has one.
    pub(super) fn queue_of(&self, server: &Option<String>) -> Option<&Uploads> {
        self.upload_queues
            .iter()
            .find(|q| q.server == *server)
            .map(|q| &q.uploads)
    }

    fn apply_upload(
        &mut self,
        queue: &Uploads,
        id: &str,
        status: Option<UploadStatus>,
        ready: Option<ReadyUpload>,
        cx: &mut Context<'_, Self>,
    ) {
        let Ok(local_id) = id.parse::<u64>() else {
            return;
        };
        // Only the queue of the attachment's own server may change it; a replaced queue is gone.
        let Some(server) = self
            .upload_queues
            .iter()
            .find(|q| q.uploads.same_queue(queue))
            .map(|q| q.server.clone())
        else {
            return;
        };
        let next = match status {
            Some(UploadStatus::Uploading { progress }) => {
                AttachmentUploadStatus::Uploading(progress)
            }
            Some(UploadStatus::Failed { reason }) => AttachmentUploadStatus::Error(reason),
            Some(UploadStatus::Ready) => match ready {
                Some(ReadyUpload { attachment, bytes }) => {
                    if let ChatAttachment::Image(image) = &attachment {
                        self.uploaded_images
                            .insert(image.id.clone(), Arc::from(bytes.as_slice()));
                    }
                    AttachmentUploadStatus::Ready(attachment)
                }
                None => return,
            },
            None => return,
        };
        // The upload may finish after the user switched threads; its draft is parked then.
        if let Some(slot) = self
            .attachments
            .iter_mut()
            .chain(self.drafts.parked_attachments_mut())
            .find(|a| {
                a.local_id == local_id
                    && a.server == server
                    && !matches!(a.status, AttachmentUploadStatus::Ready(_))
            })
        {
            slot.status = next;
            cx.notify();
        }
    }

    /// Starts a failed upload again, on its own server only.
    pub(super) fn retry_attachment(&mut self, local_id: u64, cx: &mut Context<'_, Self>) {
        let server = self.server.clone();
        if !self.attachments.iter().any(|a| {
            a.local_id == local_id
                && a.server == server
                && a.source.is_some()
                && matches!(a.status, AttachmentUploadStatus::Error(_))
        }) {
            return;
        }
        let Some(uploads) = self.upload_queue(cx) else {
            return;
        };
        let Some(attachment) = self.attachments.iter_mut().find(|a| a.local_id == local_id) else {
            return;
        };
        let Some(source) = &attachment.source else {
            return;
        };
        let id = local_id.to_string();
        if uploads.status(&id).is_some() {
            uploads.retry(&id);
        } else {
            uploads.add(&id, source.clone());
        }
        attachment.status = AttachmentUploadStatus::Uploading(0.0);
        cx.notify();
    }

    /// The sent attachments leave the queue; their ids stay valid for a restored draft.
    pub(super) fn forget_uploads(&self) {
        for attachment in &self.attachments {
            if let Some(uploads) = self.queue_of(&attachment.server) {
                let _ = uploads.forget(&[attachment.local_id.to_string()]);
            }
        }
    }

    /// Opens the native file picker to attach one or more files or images to the draft.
    pub(crate) fn pick_attachments(&mut self, window: &mut Window, cx: &mut Context<'_, Self>) {
        if self.connection.is_none() {
            return;
        }
        let prompt = cx.prompt_for_paths(PathPromptOptions {
            files: true,
            directories: false,
            multiple: true,
            prompt: Some("Attach".into()),
        });
        cx.spawn_in(window, async move |this, cx| {
            let Ok(Ok(Some(paths))) = prompt.await else {
                return;
            };
            let _ = this.update_in(cx, |composer, window, cx| {
                composer.attach_paths(paths, window, cx);
            });
        })
        .detach();
    }

    /// Reads local file paths (from file picker, drag-and-drop, or clipboard) and uploads each
    /// into the composer attachment strip.
    pub(crate) fn attach_paths(
        &mut self,
        paths: Vec<PathBuf>,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        if self.connection.is_none() || paths.is_empty() {
            return;
        }
        for path in paths {
            if !path.is_file() {
                continue;
            }
            let name = path
                .file_name()
                .and_then(|n| n.to_str())
                .filter(|s| !s.is_empty())
                .unwrap_or("attachment")
                .to_owned();
            let mime_type = infer_mime_type(&path).to_owned();
            match std::fs::read(&path) {
                Ok(bytes) => {
                    self.stage_and_upload_bytes(name, mime_type, bytes, window, cx);
                }
                Err(err) => {
                    let local_id = self.next_attachment_id;
                    self.next_attachment_id = self.next_attachment_id.wrapping_add(1);
                    self.attachments.push(PendingAttachment {
                        local_id,
                        name,
                        size_bytes: 0,
                        status: AttachmentUploadStatus::Error(err.to_string()),
                        source: None,
                        server: self.server.clone(),
                    });
                    cx.notify();
                }
            }
        }
    }

    /// Stages in-memory bytes (such as a pasted clipboard image) and starts their upload at once;
    /// the shared queue scales images, runs three at a time and reports progress.
    pub(crate) fn stage_and_upload_bytes(
        &mut self,
        name: String,
        mime_type: String,
        bytes: Vec<u8>,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) {
        let Some(uploads) = self.upload_queue(cx) else {
            return;
        };
        let local_id = self.next_attachment_id;
        self.next_attachment_id = self.next_attachment_id.wrapping_add(1);
        let size_bytes = bytes.len();
        self.decode_attachment_preview(local_id, &mime_type, &bytes, window, cx);
        let source = LocalFile {
            source: FileSource::Bytes(Arc::new(bytes)),
            name: name.clone(),
            mime_type,
        };
        uploads.add(&local_id.to_string(), source.clone());
        self.attachments.push(PendingAttachment {
            local_id,
            name,
            size_bytes,
            status: AttachmentUploadStatus::Uploading(0.0),
            source: Some(source),
            server: self.server.clone(),
        });
        cx.notify();
    }

    /// Intercepts `⌘V` when the clipboard holds copied files or a standalone image (screenshots,
    /// image copies without accompanying plain text), uploading them as chat attachments.
    ///
    /// Returns `true` if the paste was consumed as attachments (caller stops propagation so the
    /// textarea does not also paste raw paths or fail silently).
    pub(super) fn try_paste_attachments(
        &mut self,
        window: &mut Window,
        cx: &mut Context<'_, Self>,
    ) -> bool {
        if self.connection.is_none() {
            return false;
        }
        let Some(item) = cx.read_from_clipboard() else {
            return false;
        };
        let mut paths: Vec<PathBuf> = Vec::new();
        let mut images: Vec<gpui_kit::Image> = Vec::new();
        let mut has_text = false;
        for entry in item.entries() {
            match entry {
                ClipboardEntry::ExternalPaths(p) => {
                    paths.extend(p.paths().iter().cloned());
                }
                ClipboardEntry::Image(img) => {
                    images.push(img.clone());
                }
                ClipboardEntry::String(text) if !text.text().is_empty() => {
                    has_text = true;
                }
                ClipboardEntry::String(_) => {}
            }
        }
        if !paths.is_empty() {
            self.attach_paths(paths, window, cx);
            return true;
        }
        // Rich text copied from browsers sometimes includes an image flavor alongside text;
        // keep plain text pasting as text (matching Threadbear's `take_reply_clipboard`).
        if has_text || images.is_empty() {
            return false;
        }
        let mut attached_any = false;
        for image in images {
            if let Some((ext, mime)) = clipboard_image_spec(image.format) {
                let name = format!("pasted-{:x}.{ext}", image.id);
                self.stage_and_upload_bytes(name, mime.to_owned(), image.bytes, window, cx);
                attached_any = true;
            }
        }
        attached_any
    }

    pub(super) fn remove_attachment(&mut self, local_id: u64, cx: &mut Context<'_, Self>) {
        if let Some(uploads) = self
            .attachments
            .iter()
            .find(|a| a.local_id == local_id)
            .and_then(|a| self.queue_of(&a.server))
        {
            uploads.remove(&local_id.to_string());
        }
        let before = self.attachments.len();
        self.attachments.retain(|a| a.local_id != local_id);
        if let Some(preview) = self.attachment_previews.remove(&local_id) {
            preview.release(cx);
        }
        if self.attachments.len() != before {
            cx.notify();
        }
    }

    /// Decodes a staged image's chip thumbnail off the UI thread. GPUI would otherwise decode
    /// the whole picture for a 64 px chip and keep it for the rest of the session.
    pub(super) fn decode_attachment_preview(
        &mut self,
        local_id: u64,
        mime_type: &str,
        bytes: &[u8],
        window: &Window,
        cx: &mut Context<'_, Self>,
    ) {
        use attachment_thumb::{SentImage, image_format_for_mime, load_sent_image};
        if image_format_for_mime(mime_type).is_none() {
            return;
        }
        self.attachment_previews
            .insert(local_id, SentImage::Loading(local_id));
        let target = thumb_cache::TargetPx::from_logical(
            STAGED_CHIP_PX,
            STAGED_CHIP_PX,
            window.scale_factor(),
        );
        let svg_renderer = cx.svg_renderer();
        let mime_type = mime_type.to_owned();
        let bytes = bytes.to_vec();
        let decode = cx.background_executor().spawn(async move {
            let cancel = std::sync::atomic::AtomicBool::new(false);
            load_sent_image(&mime_type, bytes, target, svg_renderer, &cancel).0
        });
        cx.spawn(async move |this, cx| {
            let image = decode.await;
            let _ = this.update(cx, |composer, cx| {
                let waiting = matches!(
                    composer.attachment_previews.get(&local_id),
                    Some(SentImage::Loading(id)) if *id == local_id
                );
                match image {
                    SentImage::Ready(_) if waiting => {
                        composer.attachment_previews.insert(local_id, image);
                    }
                    // A picture that does not decode shows as a file chip.
                    _ if waiting => {
                        composer.attachment_previews.remove(&local_id);
                    }
                    // The chip went while decoding.
                    image => image.release(cx),
                }
                cx.notify();
            });
        })
        .detach();
    }

    /// Frees the thumbnails no draft shows any more: sent, cleared, or discarded with their
    /// draft. A parked draft keeps its chips. Returns how many went.
    pub(super) fn prune_attachment_previews(&mut self, cx: &mut Context<'_, Self>) -> usize {
        if !self.uploaded_images.is_empty() {
            let held: std::collections::HashSet<&str> = self
                .attachments
                .iter()
                .chain(
                    self.drafts
                        .parked_drafts()
                        .flat_map(|(_, d)| d.attachments.iter()),
                )
                .filter_map(|a| match &a.status {
                    AttachmentUploadStatus::Ready(ChatAttachment::Image(image)) => {
                        Some(image.id.as_str())
                    }
                    _ => None,
                })
                .collect();
            let gone: Vec<String> = self
                .uploaded_images
                .keys()
                .filter(|id| !held.contains(id.as_str()))
                .cloned()
                .collect();
            for id in gone {
                self.uploaded_images.remove(&id);
            }
        }
        let live: std::collections::HashSet<u64> = self
            .attachments
            .iter()
            .map(|a| a.local_id)
            .chain(
                self.drafts
                    .parked_drafts()
                    .flat_map(|(_, d)| d.attachments.iter().map(|a| a.local_id)),
            )
            .collect();
        let gone: Vec<u64> = self
            .attachment_previews
            .keys()
            .filter(|id| !live.contains(id))
            .copied()
            .collect();
        for id in &gone {
            if let Some(preview) = self.attachment_previews.remove(id) {
                preview.release(cx);
            }
        }
        gone.len()
    }
}

fn infer_mime_type(path: &std::path::Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase);
    match ext.as_deref() {
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("svg") => "image/svg+xml",
        Some("pdf") => "application/pdf",
        Some("json") => "application/json",
        Some("md" | "markdown") => "text/markdown",
        Some(
            "txt" | "log" | "rs" | "ts" | "tsx" | "js" | "jsx" | "py" | "go" | "toml" | "yaml"
            | "yml" | "css" | "html",
        ) => "text/plain",
        _ => "application/octet-stream",
    }
}

pub(super) fn format_byte_size(bytes: usize) -> String {
    if bytes < 1024 {
        format!("{bytes} B")
    } else if bytes < 1024 * 1024 {
        format!("{:.1} KB", bytes as f64 / 1024.0)
    } else {
        format!("{:.1} MB", bytes as f64 / (1024.0 * 1024.0))
    }
}

/// Maps a GPUI clipboard [`ImageFormat`] to `(extension, mime_type)`.
fn clipboard_image_spec(format: ImageFormat) -> Option<(&'static str, &'static str)> {
    match format {
        ImageFormat::Png => Some(("png", "image/png")),
        ImageFormat::Jpeg => Some(("jpg", "image/jpeg")),
        ImageFormat::Webp => Some(("webp", "image/webp")),
        ImageFormat::Gif => Some(("gif", "image/gif")),
        ImageFormat::Bmp => Some(("bmp", "image/bmp")),
        ImageFormat::Tiff => Some(("tiff", "image/tiff")),
        ImageFormat::Svg => Some(("svg", "image/svg+xml")),
        ImageFormat::Ico => Some(("ico", "image/x-icon")),
        ImageFormat::Pnm => None,
    }
}

#[cfg(test)]
mod tests {
    use gpui_kit::ImageFormat;

    use super::{clipboard_image_spec, format_byte_size, infer_mime_type};

    #[test]
    fn infer_mime_and_byte_size_formatting() {
        assert_eq!(
            infer_mime_type(std::path::Path::new("shot.PNG")),
            "image/png"
        );
        assert_eq!(
            infer_mime_type(std::path::Path::new("photo.jpg")),
            "image/jpeg"
        );
        assert_eq!(
            infer_mime_type(std::path::Path::new("main.rs")),
            "text/plain"
        );
        assert_eq!(
            infer_mime_type(std::path::Path::new("archive.bin")),
            "application/octet-stream"
        );
        assert_eq!(format_byte_size(512), "512 B");
        assert_eq!(format_byte_size(2048), "2.0 KB");
        assert_eq!(format_byte_size(2 * 1024 * 1024), "2.0 MB");
    }

    #[test]
    fn clipboard_image_spec_maps_formats() {
        assert_eq!(
            clipboard_image_spec(ImageFormat::Png),
            Some(("png", "image/png"))
        );
        assert_eq!(
            clipboard_image_spec(ImageFormat::Jpeg),
            Some(("jpg", "image/jpeg"))
        );
    }
}
