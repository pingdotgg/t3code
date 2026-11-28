//! Annotations: the project's annotation state and the actions on it.

use gpui_kit::Context;

use super::ConnApp;

impl ConnApp {
    /// Synchronizes `annotations.subscribe` for the active project, pushes the queue into the
    /// Browser and Device panels, and runs Watch auto-dispatch when the active thread is idle.
    pub(super) fn sync_annotations_state(
        &mut self,
        project_id: Option<&str>,
        cx: &mut Context<'_, Self>,
    ) {
        if self.subscribed_annotation_project.as_deref() != project_id {
            if let Some(old) = self.subscribed_annotation_project.take()
                && let Some(conn) = &self.connection
            {
                conn.unsubscribe_annotations(&old);
            }
            self.annotations.clear();
            if let Some(next) = project_id {
                self.subscribed_annotation_project = Some(next.to_owned());
                if let Some(conn) = &self.connection {
                    conn.subscribe_annotations(next);
                }
            }
        }

        let thread_id = self.layout.selected_thread_id.clone();
        let watching = thread_id
            .as_deref()
            .is_some_and(|id| self.annotation_watching_threads.contains(id));
        let project_ready = project_id.is_some() && self.connection.is_some();

        self.right_panel.update(cx, |panel, cx| {
            panel.set_annotations(self.annotations.clone(), watching, project_ready, cx);
        });

        self.maybe_auto_send_annotations(cx);
    }

    pub(super) fn maybe_auto_send_annotations(&mut self, cx: &mut Context<'_, Self>) {
        let Some(thread_id) = self.layout.selected_thread_id.clone() else {
            return;
        };
        let watching = self.annotation_watching_threads.contains(&thread_id);
        let thread_idle = !self
            .thread(&thread_id)
            .is_some_and(|timeline| timeline.working);
        let last_sent = self
            .annotation_last_sent
            .get(&thread_id)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let to_send =
            conn_state::waiting_ids_to_send(watching, thread_idle, &self.annotations, last_sent);
        if to_send.is_empty() {
            return;
        }
        self.annotation_last_sent.insert(thread_id, to_send);
        let prompt = conn_state::build_annotation_prompt(&self.annotations);
        self.send_prompt(prompt, cx);
    }

    pub(super) fn handle_annotation_action(
        &mut self,
        action: crate::panels::annotations::AnnotationAction,
        cx: &mut Context<'_, Self>,
    ) {
        use crate::panels::annotations::AnnotationAction;

        match action {
            AnnotationAction::Create(annotation) => {
                let (Some(conn), Some(project_id)) = (
                    self.connection.clone(),
                    self.subscribed_annotation_project.clone(),
                ) else {
                    return;
                };
                let input = conn_contract::AnnotationCreateInput {
                    project_id,
                    annotation,
                };
                cx.spawn(async move |_, _| {
                    let _ = crate::live::RT
                        .spawn(async move {
                            let res = conn
                                .call::<conn_contract::AnnotationCreateInput, conn_contract::AnnotationCreateResult>(
                                    "annotations.create",
                                    &input,
                                )
                                .await;
                            if let Err(err) = res {
                                eprintln!("annotations.create failed: {err}");
                            }
                        })
                        .await;
                })
                .detach();
            }
            AnnotationAction::Remove { ids } => {
                if ids.is_empty() {
                    return;
                }
                let (Some(conn), Some(project_id)) = (
                    self.connection.clone(),
                    self.subscribed_annotation_project.clone(),
                ) else {
                    return;
                };
                let input = conn_contract::AnnotationRemoveInput {
                    project_id,
                    ids: Some(ids),
                    scope: None,
                };
                cx.spawn(async move |_, _| {
                    let _ = crate::live::RT
                        .spawn(async move {
                            let res = conn
                                .call::<conn_contract::AnnotationRemoveInput, conn_contract::AnnotationRemoveResult>(
                                    "annotations.remove",
                                    &input,
                                )
                                .await;
                            if let Err(err) = res {
                                eprintln!("annotations.remove failed: {err}");
                            }
                        })
                        .await;
                })
                .detach();
            }
            AnnotationAction::SendWaiting => {
                let waiting_ids: Vec<String> = self
                    .annotations
                    .iter()
                    .filter(|r| {
                        conn_state::annotation_state(r) == conn_state::AnnotationQueueState::Waiting
                    })
                    .map(|r| r.id.clone())
                    .collect();
                if waiting_ids.is_empty() {
                    return;
                }
                if let Some(thread_id) = self.layout.selected_thread_id.clone() {
                    self.annotation_last_sent.insert(thread_id, waiting_ids);
                }
                let prompt = conn_state::build_annotation_prompt(&self.annotations);
                self.send_prompt(prompt, cx);
            }
            AnnotationAction::ToggleWatch => {
                let Some(thread_id) = self.layout.selected_thread_id.clone() else {
                    return;
                };
                if !self.annotation_watching_threads.remove(&thread_id) {
                    self.annotation_watching_threads.insert(thread_id);
                }
                let project_id = self.subscribed_annotation_project.clone();
                self.sync_annotations_state(project_id.as_deref(), cx);
                cx.notify();
            }
        }
    }
}
