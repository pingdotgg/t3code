//! A click on a file link in the chat. Inline code such as `src/app.rs` links whenever it looks
//! like a file, because laying out text must never ask a server whether a file exists. The click
//! asks the thread's server (`filesystem.getMetadata`, as Conn's `findWorkspaceFileMatch` does)
//! before the Files panel opens. A file that is not there gets a short note in the composer's
//! banner, so the panel never opens on a file it cannot show.

use conn_contract::rpc::filesystem::get_metadata;
use conn_contract::source::SourceLocation;
use conn_contract::{FilesystemGetMetadataInput, FilesystemGetMetadataResult};
use gpui_kit::Context;

use super::ConnApp;

/// What the server's answer means for a click.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum FileCheck {
    /// The file is there, or the server could not tell (no connection, no read scope): the
    /// Files panel opens as it did before the check.
    Open,
    /// The server says nothing is at that path.
    Missing,
}

impl ConnApp {
    /// Opens a chat file link in the Files panel once the thread's server confirms the file.
    pub(crate) fn open_chat_file(&mut self, location: SourceLocation, cx: &mut Context<'_, Self>) {
        let root = self.chat.read(cx).workspace_root().map(str::to_owned);
        let (Some(server_path), Some(connection)) = (
            host_path(&location.path, root.as_deref()),
            self.context_connection(),
        ) else {
            self.show_source_location(&location, cx);
            return;
        };
        let thread_id = self.layout.selected_thread_id.clone();
        cx.spawn(async move |this, cx| {
            let reply = connection
                .call::<get_metadata::Payload, get_metadata::Success>(
                    "filesystem.getMetadata",
                    &FilesystemGetMetadataInput {
                        paths: vec![server_path],
                    },
                )
                .await;
            let check = file_check(reply.as_ref().ok());
            let _ = this.update(cx, |app, cx| {
                // The user moved to another thread while the server answered.
                if app.layout.selected_thread_id != thread_id {
                    return;
                }
                match check {
                    FileCheck::Open => app.show_source_location(&location, cx),
                    FileCheck::Missing => {
                        let note = not_found_note(&location.path);
                        app.chat
                            .update(cx, |chat, cx| chat.set_error(Some(note), cx));
                    }
                }
            });
        })
        .detach();
    }
}

/// The path `filesystem.getMetadata` takes for a link: an absolute or `~/` path as written, a
/// workspace-relative path under the thread's folder. `None` when there is nothing to check: a
/// folder (it opens in the Files tree) or a relative path with no workspace.
fn host_path(path: &str, workspace_root: Option<&str>) -> Option<String> {
    if path.is_empty() || path.ends_with('/') {
        return None;
    }
    if path.starts_with('/') || path.starts_with("~/") {
        return Some(path.to_owned());
    }
    let root = workspace_root?.trim_end_matches('/');
    (!root.is_empty()).then(|| format!("{root}/{path}"))
}

/// `Missing` only when the server answered and its one entry is empty.
fn file_check(reply: Option<&FilesystemGetMetadataResult>) -> FileCheck {
    match reply.and_then(|result| result.entries.first()) {
        Some(None) => FileCheck::Missing,
        _ => FileCheck::Open,
    }
}

fn not_found_note(path: &str) -> String {
    format!("File not found: {path}")
}

#[cfg(test)]
mod tests {
    use conn_contract::{FilesystemEntryMetadata, FilesystemEntryMetadataKind};

    use super::*;

    #[test]
    fn host_paths_join_the_workspace_and_skip_folders() {
        assert_eq!(
            host_path("src/app.rs", Some("/repo/")).as_deref(),
            Some("/repo/src/app.rs")
        );
        assert_eq!(
            host_path("/other/notes.md", Some("/repo")).as_deref(),
            Some("/other/notes.md")
        );
        assert_eq!(host_path("~/notes.md", None).as_deref(), Some("~/notes.md"));
        assert_eq!(host_path("src/", Some("/repo")), None);
        assert_eq!(host_path("src/app.rs", None), None);
        assert_eq!(host_path("src/app.rs", Some("")), None);
    }

    #[test]
    fn a_missing_file_shows_the_note_and_never_opens_the_panel() {
        let missing = FilesystemGetMetadataResult {
            entries: vec![None],
        };
        assert_eq!(file_check(Some(&missing)), FileCheck::Missing);
        assert_eq!(not_found_note("routing.md"), "File not found: routing.md");
    }

    #[test]
    fn an_existing_file_or_an_unanswered_check_opens_the_panel() {
        let present = FilesystemGetMetadataResult {
            entries: vec![Some(FilesystemEntryMetadata {
                kind: FilesystemEntryMetadataKind::File,
                byte_length: Some(12),
                mime_type: None,
            })],
        };
        assert_eq!(file_check(Some(&present)), FileCheck::Open);
        // No connection, no read scope or an error: open as before the check.
        assert_eq!(file_check(None), FileCheck::Open);
        assert_eq!(
            file_check(Some(&FilesystemGetMetadataResult { entries: vec![] })),
            FileCheck::Open
        );
    }
}
