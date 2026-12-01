//! Test-only accessors and helpers for [`ChatView`].

use std::rc::Rc;

use gpui_kit::{Context, Entity};

use super::composer::Composer;
use super::{ChatView, PendingSendRow, image_store, thread_links};

impl ChatView {
    /// Test helper: keeps attachment bytes in `store` from now on.
    pub(crate) fn set_image_store_for_test(&mut self, store: image_store::ImageStore) {
        self.image_store = store;
    }

    /// Test helper: drops every decoded thumbnail, as a restart does.
    pub(crate) fn drop_thumbs_for_test(&mut self, cx: &mut Context<'_, Self>) {
        self.cancel_thumb_loads(cx);
        for image in self.attachment_thumbs.get_mut().clear() {
            image.release(cx);
        }
    }

    /// Test helper: the environment the chat keys attachments by.
    pub(crate) fn environment_key_for_test(&self) -> Option<String> {
        self.environment_key.clone()
    }

    /// Test helper: gallery tiles that painted a picture in the last render.
    pub(crate) fn ready_tiles_for_test(&self) -> usize {
        self.ready_tiles.get()
    }

    /// The neutral notice above the composer (`set_notice`), as shown on the open thread.
    pub(crate) fn notice_for_test(&self) -> Option<&str> {
        self.visible_notice()
    }

    /// Returns the active error banner text for headless GPUI tests.
    #[must_use]
    pub(crate) fn error_for_test(&self) -> Option<String> {
        self.error_banner.clone()
    }

    /// Returns the child composer entity for headless GPUI tests.
    pub(crate) fn composer_for_test(&self) -> Entity<Composer> {
        self.composer.clone()
    }

    /// The timeline rows drawn: with any, the view draws them, never the loader.
    pub(crate) fn timeline_rows_for_test(&self) -> usize {
        self.cache.items().len()
    }

    pub(crate) fn pending_sends_for_test(&self) -> Vec<PendingSendRow> {
        self.pending_sends.clone()
    }

    pub(crate) fn thread_directory_for_test(&self) -> Option<Rc<thread_links::ThreadDirectory>> {
        self.thread_directory.clone()
    }
}

mod code_copy_tests {
    use gpui_kit::TestAppContext;
    use std::time::Duration;

    #[gpui_kit::test]
    fn copying_code_restarts_only_that_blocks_feedback(cx: &mut TestAppContext) {
        let (_, app) = crate::ui_tests::mount_app(cx);
        let chat = app.read_with(cx, |app, _| app.chat_for_test());
        let copy = |cx: &mut TestAppContext, key: &str| {
            chat.update(cx, |chat, cx| chat.mark_code_copied(key.to_owned(), cx));
            cx.run_until_parked();
        };
        let copied = |cx: &mut TestAppContext, key: &str| {
            chat.read_with(cx, |chat, _| chat.copied_code_blocks.contains_key(key))
        };
        let advance = |cx: &mut TestAppContext, ms| {
            cx.executor().advance_clock(Duration::from_millis(ms));
            cx.run_until_parked();
        };
        copy(cx, "a");
        copy(cx, "b");
        advance(cx, 900);
        copy(cx, "a");
        advance(cx, 300);
        assert!(copied(cx, "a"));
        assert!(!copied(cx, "b"));
        advance(cx, 899);
        assert!(copied(cx, "a"));
        advance(cx, 1);
        assert!(!copied(cx, "a"));
    }
}
