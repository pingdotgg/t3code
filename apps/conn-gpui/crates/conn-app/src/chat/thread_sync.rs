//! Thread synchronization, typing guard, working timer, and thread/project context setters on
//! [`ChatView`].

use std::collections::HashMap;
use std::rc::Rc;

use conn_state::{RunStatus, ThreadState, TimelineEntry};
use gpui_kit::{Context, FollowMode, ListOffset};

use super::spinner::SHIMMER_STEP_INTERVAL;
use super::{
    ChatView, SenderView, SubagentChild, composer, composer_state, now_epoch_ms, request_stack,
    thread_links,
};

impl ChatView {
    /// Updates the rendered thread state.
    ///
    /// Fast even on huge threads: Markdown is parsed lazily when a row enters the
    /// virtualized viewport, and streaming updates splice only the changed tail of
    /// GPUI's `ListState` while preserving measured heights above.
    pub(crate) fn set_thread(
        &mut self,
        thread: Option<&ThreadState>,
        title: Option<String>,
        resolve_sender: impl Fn(&conn_state::AgentMessageSender) -> SenderView,
        cx: &mut Context<'_, Self>,
    ) {
        let title_changed = self.thread_title != title;
        self.thread_title = title;

        let Some(thread) = thread else {
            self.synced_revision = None;
            self.has_thread = false;
            self.thread_id = None;
            self.anchored_prompt = None;
            self.pending_prompt = None;
            self.synchronized = true;
            self.working = false;
            self.has_more_history = false;
            self.loading_earlier = false;
            self.working_started_at_ms = None;
            self._working_tick = None;
            self.cache.clear();
            self.entry_timings.clear();
            self.subagent_models.clear();
            self.run_timings.clear();
            self.turn_checkpoints.clear();
            self.expanded_ids.clear();
            self.wrapped_code_keys.clear();
            self.copied_code_blocks.clear();
            self.sender_views.clear();
            self.toc_hovered_slot = None;
            self.toc_pinned_slot = None;
            self.editing_queued_run_id = None;
            self.reset_card_state();
            self.list_state.reset(0);
            self.list_state.set_follow_mode(FollowMode::Tail);
            self.composer.update(cx, |c, cx| {
                c.set_working(false, cx);
                c.set_can_resume(false, cx);
                c.set_plan_follow_up(None, cx);
                c.set_context_window(None, cx);
                c.clear_edit_queued_if_missing(&[], cx);
            });
            cx.notify();
            return;
        };

        let switched_thread = self.thread_id.as_deref() != Some(thread.thread_id.as_str());
        if switched_thread {
            self.anchored_prompt = None;
            self.pending_prompt = None;
            self.thread_id = Some(thread.thread_id.clone());
            self.expanded_ids.clear();
            self.wrapped_code_keys.clear();
            self.copied_code_blocks.clear();
            self.sender_views.clear();
            self.toc_hovered_slot = None;
            self.toc_pinned_slot = None;
            self.editing_queued_run_id = None;
            self.working_started_at_ms = None;
            self.reset_card_state();
        } else if self.has_thread
            && self.synced_revision == Some(thread.revision)
            && self.has_more_history == thread.has_more_history
            && self.loading_earlier == thread.loading_earlier
        {
            // A sender can be renamed or loaded independently of this thread's timeline.
            let mut sender_changed = false;
            for (sender, view) in &mut self.sender_views {
                let latest = resolve_sender(sender);
                if latest != *view {
                    *view = latest;
                    sender_changed = true;
                }
            }
            if title_changed || sender_changed {
                cx.notify();
            }
            return;
        }
        self.sender_views.clear();
        for entry in &thread.entries {
            if let TimelineEntry::User {
                created_by_agent: true,
                sender: Some(sender),
                ..
            } = entry
                && !self.sender_views.contains_key(sender)
            {
                let view = resolve_sender(sender);
                self.sender_views.insert(sender.clone(), view);
            }
        }
        self.synced_revision = Some(thread.revision);
        let history =
            composer_state::prompt_history_entries(thread.entries.iter().filter_map(|e| match e {
                TimelineEntry::User {
                    id,
                    text,
                    created_by_agent,
                    ..
                } => Some((id.as_str(), text.as_str(), *created_by_agent)),
                _ => None,
            }));
        self.composer
            .update(cx, |c, _| c.set_prompt_history(history));

        let was_following_tail = self.list_state.is_following_tail();
        let prev_scroll = self.list_state.logical_scroll_top();

        let queued_run_ids: Vec<&str> = thread
            .entries
            .iter()
            .filter_map(|entry| match entry {
                TimelineEntry::QueuedUser { run_id, .. } if !run_id.is_empty() => {
                    Some(run_id.as_str())
                }
                _ => None,
            })
            .collect();
        if self
            .editing_queued_run_id
            .as_deref()
            .is_some_and(|id| !queued_run_ids.contains(&id))
        {
            self.editing_queued_run_id = None;
        }
        self.composer.update(cx, |c, cx| {
            c.clear_edit_queued_if_missing(&queued_run_ids, cx);
        });

        self.has_thread = true;
        self.synchronized = thread.synchronized;
        self.working = thread.working;
        self.has_more_history = thread.has_more_history;
        self.loading_earlier = thread.loading_earlier;
        self.entry_timings = thread.entry_timings.clone();
        self.subagent_models = thread
            .subagent_of_entry
            .iter()
            .filter_map(|(entry, subagent)| {
                Some((entry.clone(), thread.subagent_models.get(subagent)?.clone()))
            })
            .collect();
        self.run_timings = thread.run_timings.clone();
        self.turn_checkpoints = thread.turn_checkpoints.clone();
        self.interrupted_run_id = thread
            .latest_run_id()
            .filter(|run| thread.run_status(run) == Some(RunStatus::Interrupted))
            .map(str::to_owned);
        self.pending_card_ids = thread
            .entries
            .iter()
            .filter_map(|entry| match entry {
                TimelineEntry::UserInputRequest {
                    id, pending: true, ..
                }
                | TimelineEntry::SecretRequest {
                    id, pending: true, ..
                } => Some(id.clone()),
                _ => None,
            })
            .collect();
        self.incoming_approvals = thread.pending_approvals();
        self.incoming_questions = thread
            .entries
            .iter()
            .filter_map(|entry| match entry {
                TimelineEntry::UserInputRequest {
                    id,
                    request_id,
                    pending: true,
                    ..
                } => Some((id.clone(), request_id.clone())),
                _ => None,
            })
            .collect();
        self.sync_incoming_requests(thread);
        let request_ids: Vec<String> = self
            .incoming_approvals
            .iter()
            .map(|approval| approval.request_id.clone())
            .chain(thread.entries.iter().filter_map(|entry| match entry {
                TimelineEntry::UserInputRequest {
                    request_id,
                    pending: true,
                    ..
                } => Some(request_id.clone()),
                _ => None,
            }))
            .collect();
        self.typing_guard
            .requests(&request_ids, std::time::Instant::now());
        self.apply_typing_guard(cx);
        self.schedule_typing_guard_idle(cx);
        self.sync_question_panel(thread);
        self.sync_working_timer(cx);
        if self.anchored_prompt.is_none() {
            let sync_start = std::time::Instant::now();
            let stats = self.cache.sync(
                &thread.entries,
                &self.entry_timings,
                &self.turn_checkpoints,
                self.working,
                self.has_more_history,
                self.loading_earlier,
            );
            self.reconcile_queue_state(cx);
            if let Some((perf_thread, opened_at)) = &self.perf_open
                && perf_thread == &thread.thread_id
            {
                conn_client::perf_log!(
                    "app.chat_synced thread={perf_thread} entries={} items={} synchronized={} row_cache_ms={:.1} +{:.1}ms",
                    stats.total,
                    stats.new_item_count,
                    thread.synchronized,
                    conn_client::perf::ms_since(sync_start),
                    conn_client::perf::ms_since(*opened_at),
                );
            }

            if switched_thread || stats.old_item_count == 0 {
                self.list_state.reset(stats.new_item_count);
                self.list_state.set_follow_mode(FollowMode::Tail);
                self.list_state.scroll_to_end();
            } else if stats.splice_start < stats.splice_old_end
                || stats.splice_start < stats.splice_new_end
            {
                self.list_state.splice(
                    stats.splice_start..stats.splice_old_end,
                    stats.splice_new_end - stats.splice_start,
                );
                if !was_following_tail && stats.prepended_delta != 0 && stats.new_item_count > 0 {
                    let next_ix = prev_scroll
                        .item_ix
                        .saturating_add_signed(stats.prepended_delta)
                        .min(stats.new_item_count - 1);
                    self.list_state.scroll_to(ListOffset {
                        item_ix: next_ix,
                        offset_in_item: prev_scroll.offset_in_item,
                    });
                }
            }
        }
        cx.notify();
        let working = self.working;
        let can_resume = !working && self.interrupted_run_id.is_some();
        let plan_follow_up = latest_actionable_plan_markdown(thread, working);
        let context_window = thread
            .context_window()
            .map(|cw| composer::ContextWindowSnapshot {
                used_tokens: cw.used_tokens,
                max_tokens: cw.max_tokens,
                total_processed_tokens: cw.total_processed_tokens,
                cost: cw.cost,
                compacts_automatically: cw.compacts_automatically,
                auto_compact_threshold: cw.auto_compact_threshold,
            });
        self.composer.update(cx, |c, cx| {
            c.set_working(working, cx);
            c.set_can_resume(can_resume, cx);
            c.set_plan_follow_up(plan_follow_up, cx);
            c.set_context_window(context_window, cx);
        });
    }

    /// Starts timing the open of `thread_id` for `CONN_GPUI_PERF_LOG` (logs its first paint).
    pub(crate) fn set_perf_open(&mut self, thread_id: String, opened_at: std::time::Instant) {
        if conn_client::perf::enabled() {
            self.perf_open = Some((thread_id, opened_at));
        }
    }

    pub(crate) fn set_perf_source(&mut self, source: &'static str) {
        self.perf_source = source;
    }

    /// Logs the first paint of a thread opened with [`Self::set_perf_open`] once it has rows
    /// (or is synchronized and empty).
    pub(super) fn log_first_paint(&mut self) {
        let Some((perf_thread, opened_at)) = &self.perf_open else {
            return;
        };
        if self.thread_id.as_deref() != Some(perf_thread.as_str()) {
            return;
        }
        let items = self.cache.items().len();
        if items == 0 && !self.synchronized {
            return;
        }
        conn_client::perf_log!(
            "app.first_paint thread={perf_thread} items={items} +{:.1}ms",
            conn_client::perf::ms_since(*opened_at)
        );
        if items > 0 {
            conn_client::perf::open_drawn(perf_thread, self.perf_source);
        }
        self.perf_open = None;
    }

    /// The project whose provider overrides apply to the composer (`projectSettingsOverrides`).
    pub(crate) fn set_project_id(
        &mut self,
        project_id: Option<String>,
        cx: &mut Context<'_, Self>,
    ) {
        self.project_id.clone_from(&project_id);
        self.composer
            .update(cx, |c, cx| c.set_project_id(project_id, cx));
    }

    /// Sets the project root used to shorten tool row paths.
    pub(crate) fn set_workspace_root(&mut self, root: Option<String>, cx: &mut Context<'_, Self>) {
        if self.workspace_root != root {
            self.composer
                .update(cx, |c, cx| c.set_workspace_root(root.clone(), cx));
            self.workspace_root = root;
            cx.notify();
        }
    }

    /// The thread's folder on its server, if it has one.
    pub(crate) fn workspace_root(&self) -> Option<&str> {
        self.workspace_root.as_deref()
    }

    /// The editor the `Open in` card picked; `None` lets the file menu use the first installed.
    pub(crate) fn set_preferred_editor(
        &mut self,
        editor: Option<crate::header::details_card::EditorTarget>,
    ) {
        self.preferred_editor = editor;
    }

    /// `Read /private/tmp/x/src/main.rs` → `Read src/main.rs` under root `/tmp/x`.
    pub(super) fn relative_title(&self, title: &str) -> String {
        let Some(root) = self.workspace_root.as_deref() else {
            return title.to_owned();
        };
        let root = root.trim_end_matches('/');
        let private = format!("/private{root}");
        title
            .replace(&format!("{private}/"), "")
            .replace(&format!("{root}/"), "")
    }

    pub(crate) fn set_model_selection(
        &mut self,
        instance_id: Option<String>,
        model: String,
        options: Option<serde_json::Map<String, serde_json::Value>>,
        cx: &mut Context<'_, Self>,
    ) {
        self.composer.update(cx, |c, cx| {
            c.set_model_selection(instance_id, None, model.clone(), options, cx);
        });
        if self.model_label != model {
            self.model_label = model;
            cx.notify();
        }
    }

    /// Workspace facts for the composer's branch picker and workspace selector.
    pub(crate) fn set_branch_context(
        &mut self,
        context: composer::BranchContext,
        cx: &mut Context<'_, Self>,
    ) {
        self.composer
            .update(cx, |c, cx| c.set_branch_context(context, cx));
    }

    /// Sets the child thread of each subagent card, by timeline entry id. A child whose selection
    /// or provider changes repaints its card.
    pub(crate) fn set_subagent_children(
        &mut self,
        children: HashMap<String, SubagentChild>,
        cx: &mut Context<'_, Self>,
    ) {
        if self.subagent_children != children {
            self.subagent_children = children;
            cx.notify();
        }
    }

    pub(crate) fn set_thread_context(
        &mut self,
        branch: Option<String>,
        worktree_active: bool,
        runtime_mode: String,
        interaction_mode: String,
        cx: &mut Context<'_, Self>,
    ) {
        self.composer.update(cx, |c, cx| {
            c.set_thread_context(branch, worktree_active, runtime_mode, interaction_mode, cx);
        });
        self.follow_worktree_setup(cx);
    }

    /// Shows the pending approval and question the typing guard does not hold. A held request
    /// stays out of the request stack, as in Conn.
    pub(super) fn apply_typing_guard(&mut self, cx: &mut Context<'_, Self>) {
        let (approval, _) = composer_state::guarded_pending_requests(
            &self.incoming_approvals,
            self.incoming_questions.first(),
            self.typing_guard.held(),
        );
        self.pending_approval = approval;
        self.refresh_request_stack();
        cx.notify();
    }

    /// Releases held requests once typing pauses (`useComposerTypingGuard` idle timer).
    pub(super) fn schedule_typing_guard_idle(&mut self, cx: &mut Context<'_, Self>) {
        let Some(deadline) = self.typing_guard.idle_deadline() else {
            self._typing_guard_idle = None;
            return;
        };
        let wait = deadline.saturating_duration_since(std::time::Instant::now());
        self._typing_guard_idle = Some(cx.spawn(async move |this, cx| {
            cx.background_executor().timer(wait).await;
            let _ = this.update(cx, |view, cx| {
                view._typing_guard_idle = None;
                if view.typing_guard.update(
                    composer_state::TypingGuardInput::Idle,
                    std::time::Instant::now(),
                ) {
                    view.apply_typing_guard(cx);
                }
            });
        }));
    }

    /// Request ids the typing guard holds back, so a send leaves those approvals pending.
    pub(crate) fn held_request_ids(&self) -> &std::collections::HashSet<String> {
        self.typing_guard.held()
    }

    /// Drops per-thread card, copy, and fetched-detail state.
    pub(super) fn reset_card_state(&mut self) {
        self.interrupted_run_id = None;
        self.copied_message_key = None;
        self._copy_reset = None;
        self.pending_card_ids.clear();
        self.pending_approval = None;
        self.pending_question_id = None;
        self.incoming_approvals.clear();
        self.incoming_questions.clear();
        self.own_approvals.clear();
        self.incoming_requests.clear();
        self.request_order = request_stack::RequestOrder::default();
        self.request_stack.clear();
        self.approval_responding.clear();
        self.approval_errors.clear();
        self.card_epoch += 1;
        self.typing_guard.reset_scope();
        self._typing_guard_idle = None;
        self.user_input_cards.clear();
        self.secret_forms.clear();
        self.mcp_sign_in_cards.clear();
        self.changed_files_expanded.clear();
        self.changed_files_dir_overrides.clear();
        self.fetched_details.clear();
        self.link_preview.hover.dismiss();
    }

    /// Replaces the threads thread link chips look their title up in. `fingerprint` says whether
    /// they changed since the last call, so the directory is built only then.
    pub(crate) fn set_thread_directory(
        &mut self,
        fingerprint: u64,
        build: impl FnOnce() -> thread_links::ThreadDirectory,
        cx: &mut Context<'_, Self>,
    ) {
        if self.thread_directory.is_some() && self.thread_directory_fingerprint == fingerprint {
            return;
        }
        let directory = Rc::new(build());
        self.thread_directory = Some(Rc::clone(&directory));
        self.thread_directory_fingerprint = fingerprint;
        self.composer.update(cx, |composer, cx| {
            composer.set_thread_directory(Some(directory), cx);
        });
        // Cached rows measured their chips with the old titles.
        cx.notify();
    }

    /// Tracks the active turn's start timestamp and maintains a calm 1 Hz ticker while
    /// `self.working` is true so `"Working for 44s"` updates smoothly without GPU spin.
    pub(super) fn sync_working_timer(&mut self, cx: &mut Context<'_, Self>) {
        if !self.working {
            self.working_started_at_ms = None;
            self._working_tick = None;
            return;
        }

        // Prefer the newest incomplete run's `started_at_ms`, then the newest entry's start time.
        let active_start = self
            .run_timings
            .values()
            .filter(|r| r.completed_at_ms.is_none())
            .filter_map(|r| r.started_at_ms)
            .max()
            .or_else(|| {
                self.run_timings
                    .values()
                    .filter_map(|r| r.started_at_ms)
                    .max()
            });
        if let Some(start) = active_start {
            self.working_started_at_ms = Some(start);
        } else if self.working_started_at_ms.is_none() {
            self.working_started_at_ms = Some(now_epoch_ms());
        }

        if self._working_tick.is_none() {
            self._working_tick = Some(cx.spawn(async move |this, cx| {
                loop {
                    cx.background_executor().timer(SHIMMER_STEP_INTERVAL).await;
                    let keep_going = this
                        .update(cx, |view, cx| {
                            if view.working {
                                cx.notify();
                                true
                            } else {
                                view._working_tick = None;
                                false
                            }
                        })
                        .unwrap_or(false);
                    if !keep_going {
                        break;
                    }
                }
            }));
        }
    }
}

/// Returns the markdown of the latest completed `ProposedPlan` when the thread is idle and no
/// later human user message has followed it, matching Conn's plan follow-up composer trigger.
#[must_use]
pub(super) fn latest_actionable_plan_markdown(
    thread: &ThreadState,
    working: bool,
) -> Option<String> {
    if working {
        return None;
    }
    let latest_run = thread.latest_run_id();
    for entry in thread.entries.iter().rev() {
        match entry {
            TimelineEntry::User { .. }
            | TimelineEntry::QueuedUser { .. }
            | TimelineEntry::Assistant { .. } => return None,
            TimelineEntry::ProposedPlan {
                run_id,
                markdown,
                streaming: false,
                ..
            } => {
                if latest_run.is_none() || run_id.as_deref() == latest_run {
                    let trimmed = markdown.trim();
                    return (!trimmed.is_empty()).then(|| markdown.clone());
                }
                return None;
            }
            _ => {}
        }
    }
    None
}
