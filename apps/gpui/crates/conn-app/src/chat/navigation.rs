//! Timeline navigation: TOC minimap hover/pin/jump, prompt window jumps, earlier history
//! pagination, tail tracking, and automation metrics.

use std::collections::HashMap;

use conn_state::TimelineEntry;
use gpui_kit::{Context, FollowMode, ListOffset, px};

use super::cache::VirtualItem;
use super::{ChatEvent, ChatView, ThreadOutline, TocEntry};
#[cfg(feature = "automation")]
use super::{TimelineMetrics, toc};

impl ChatView {
    /// Updates which sampled tick slot is hovered on the left-edge minimap rail.
    pub(super) fn set_toc_hovered_slot(
        &mut self,
        slot: usize,
        hovered: bool,
        cx: &mut Context<'_, Self>,
    ) {
        let next = if hovered {
            Some(slot)
        } else if self.toc_hovered_slot == Some(slot) {
            None
        } else {
            self.toc_hovered_slot
        };
        if self.toc_hovered_slot != next {
            self.toc_hovered_slot = next;
            cx.notify();
        }
    }

    /// Clears minimap hover when the pointer leaves the minimap column.
    pub(super) fn clear_toc_hover(&mut self, cx: &mut Context<'_, Self>) {
        if self.toc_hovered_slot.take().is_some() {
            cx.notify();
        }
    }

    pub(crate) fn set_outline(
        &mut self,
        outline: Option<std::sync::Arc<ThreadOutline>>,
        cx: &mut Context<'_, Self>,
    ) {
        let changed = match (&self.whole_outline, &outline) {
            (Some(a), Some(b)) => !std::sync::Arc::ptr_eq(a, b),
            (None, None) => false,
            _ => true,
        };
        if changed {
            self.whole_outline = outline;
            self.toc_hovered_slot = None;
            self.toc_pinned_slot = None;
            cx.notify();
        }
    }

    pub(super) fn toc_entries(&self) -> &[TocEntry] {
        self.whole_outline
            .as_ref()
            .map_or_else(|| self.cache.toc(), |outline| outline.markers.as_slice())
    }

    fn prompt_index(&self, id: &str) -> Option<usize> {
        self.cache.items().iter().position(|item| matches!(item, VirtualItem::User { row_idx, .. } if self.cache.rows()[*row_idx].entry.id() == id))
    }

    pub(super) fn jump_to_prompt(&mut self, id: &str, cx: &mut Context<'_, Self>) -> Option<usize> {
        self.pending_prompt = None;
        self.set_error(None, cx);
        if let Some(index) = self.prompt_index(id) {
            self.anchored_prompt = Some(id.to_owned());
            self.jump_to_toc_item(index, cx);
            Some(index)
        } else {
            self.pending_prompt = Some(id.to_owned());
            cx.emit(ChatEvent::JumpToPrompt(id.to_owned()));
            None
        }
    }

    pub(crate) fn awaiting_prompt(&self, id: &str) -> bool {
        self.pending_prompt.as_deref() == Some(id)
    }

    pub(crate) fn show_prompt_window(
        &mut self,
        id: &str,
        entries: &[TimelineEntry],
        cx: &mut Context<'_, Self>,
    ) {
        if !self.awaiting_prompt(id) {
            return;
        }
        if !entries
            .iter()
            .any(|e| matches!(e, TimelineEntry::User { id: target, .. } if target == id))
        {
            self.set_error(Some("This message is no longer available".to_owned()), cx);
            return;
        }
        let stats = self.cache.sync(
            entries,
            &HashMap::new(),
            &HashMap::new(),
            false,
            false,
            false,
        );
        self.list_state.reset(stats.new_item_count);
        self.jump_to_prompt(id, cx);
    }

    /// Pins or unpins the minimap preview on the active tick (used by automation / inspection).
    #[cfg(feature = "automation")]
    pub(crate) fn set_toc_pinned(&mut self, pinned: bool, cx: &mut Context<'_, Self>) {
        let next = if pinned {
            let active = self.active_toc_index();
            let sampled = toc::sample_tick_indices(self.toc_entries().len(), active);
            active
                .and_then(|idx| sampled.iter().position(|&s| s == idx))
                .or_else(|| (!sampled.is_empty()).then_some(0))
        } else {
            None
        };
        if self.toc_pinned_slot != next {
            self.toc_pinned_slot = next;
            cx.notify();
        }
    }

    /// Jumps directly to virtual list item `item_index` (disabling tail follow).
    pub(super) fn jump_to_toc_item(&mut self, item_index: usize, cx: &mut Context<'_, Self>) {
        if item_index >= self.cache.items().len() {
            return;
        }
        self.list_state.set_follow_mode(FollowMode::Normal);
        self.list_state.scroll_to(ListOffset {
            item_ix: item_index,
            offset_in_item: px(0.0),
        });
        cx.notify();
    }

    /// Jumps to 1-based user turn number (automation & keyboard navigation).
    #[cfg(feature = "automation")]
    pub(crate) fn jump_to_toc_turn(
        &mut self,
        turn_number: usize,
        cx: &mut Context<'_, Self>,
    ) -> Result<Option<usize>, String> {
        let Some(entry) = self
            .toc_entries()
            .iter()
            .find(|entry| entry.turn_number == turn_number)
        else {
            return Err(format!(
                "turn {turn_number} out of range (1..={})",
                self.toc_entries().len()
            ));
        };
        let id = entry.entry_id.clone();
        Ok(self.jump_to_prompt(&id, cx))
    }

    /// Jumps back to the live tail and re-engages bottom auto-follow.
    pub(crate) fn scroll_to_latest(&mut self, cx: &mut Context<'_, Self>) {
        self.pending_prompt = None;
        if self.anchored_prompt.take().is_some() {
            self.synced_revision = None;
            cx.emit(ChatEvent::ReturnToLatest);
        }
        self.set_error(None, cx);
        self.list_state.set_follow_mode(FollowMode::Tail);
        self.list_state.scroll_to_end();
        cx.notify();
    }

    /// Emits [`ChatEvent::LoadEarlierHistory`] once while more history is available and idle.
    pub(super) fn request_earlier_history(&mut self, cx: &mut Context<'_, Self>) {
        if self.anchored_prompt.is_some() || !self.has_more_history || self.loading_earlier {
            return;
        }
        self.loading_earlier = true;
        cx.emit(ChatEvent::LoadEarlierHistory);
        cx.notify();
    }

    /// Auto-loads earlier history when the user scrolls near the top (`item_ix <= 2`) of a
    /// bounded thread.
    pub(super) fn maybe_request_earlier_history(&mut self, cx: &mut Context<'_, Self>) {
        if !self.has_thread
            || self.draft.is_some()
            || !self.has_more_history
            || self.loading_earlier
            || self.list_state.is_following_tail()
        {
            return;
        }
        let top = self.list_state.logical_scroll_top();
        if top.item_ix <= 2 {
            self.request_earlier_history(cx);
        }
    }

    /// Whether the virtualized timeline is currently following/resting at the tail.
    pub(super) fn is_at_bottom(&self) -> bool {
        self.cache.items().is_empty()
            || self.list_state.is_following_tail()
            || self.list_state.is_scrolled_to_end() == Some(true)
    }

    /// Index into the displayed outline for the turn at the top of the viewport.
    pub(super) fn active_toc_index(&self) -> Option<usize> {
        let entries = self.toc_entries();
        if self.anchored_prompt.is_none() && self.is_at_bottom() {
            return entries.len().checked_sub(1);
        }
        let top = self.list_state.logical_scroll_top().item_ix;
        match &self.whole_outline {
            Some(outline) => self.cache.active_outline_index(top, outline),
            None => self.cache.active_toc_index(top),
        }
    }

    /// Returns diagnostic metrics for the virtualized timeline & TOC rail.
    #[cfg(feature = "automation")]
    pub(crate) fn timeline_metrics(&self) -> TimelineMetrics {
        let top = self.list_state.logical_scroll_top();
        let active_toc_turn = self
            .active_toc_index()
            .and_then(|idx| self.toc_entries().get(idx))
            .map(|entry| entry.turn_number);
        TimelineMetrics {
            total_entries: self.cache.rows().len(),
            virtual_items: self.cache.items().len(),
            toc_turns: self.toc_entries().len(),
            anchor_prompt: self.anchored_prompt.clone(),
            top_prompt: self.cache.prompt_at(top.item_ix).map(str::to_owned),
            jump_error: self.error_banner.clone(),
            parsed_markdown_rows: self.cache.parsed_markdown_count(),
            active_toc_turn,
            scroll_top_item: top.item_ix,
            following_tail: self.list_state.is_following_tail(),
            at_bottom: self.is_at_bottom(),
            toc_open: self.toc_hovered_slot.is_some() || self.toc_pinned_slot.is_some(),
        }
    }
}
