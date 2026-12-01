//! The write path: appending events to the log and the projection, and the commit.

use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};

use crate::shell;

use super::changes::{PRUNE_EVERY, prune};
use super::lease::{NOT_OWNER, owns};
use super::receipts::{ReceiptKey, latest_sequence};
use super::schema::collection_of;
use super::search::index_message;
use super::{StoreResult, Tx, err, parse};

// The next queued run can reserve a provider row before it owns a native conversation.
fn is_queued_provider_thread_placeholder(row: &Value) -> bool {
    row["status"] == "not_loaded"
        && row["firstRunOrdinal"].is_null()
        && row["nativeThreadRef"].is_null()
        && row["providerSessionId"].is_null()
}

/// Events that change only a row's body: they move the shell only when they add a row.
fn streams_only(event_type: &str, payload: &Value) -> bool {
    if event_type == "turn-item.updated"
        && matches!(
            payload.get("type").and_then(Value::as_str),
            Some("secret_request" | "link_request" | "user_message" | "error")
        )
    {
        return false;
    }

    matches!(
        event_type,
        "message.updated" | "turn-item.updated" | "node.updated" | "provider-turn.updated"
    )
}

impl Tx<'_> {
    /// The open transaction, for a module that keeps its own tables (`outbox.rs`).
    pub(crate) fn sql(&self) -> &Connection {
        &self.tx
    }

    /// Outbox rows were written: the commit wakes the effect worker.
    pub(crate) fn mark_effects_written(&mut self) {
        self.effects_written = true;
    }

    /// Now, in milliseconds since the epoch, as [`Self::now`].
    pub(crate) fn now_ms(&self) -> u64 {
        self.now_ms
    }

    /// Whether a queued run may start on `instance` in `project`, by T3's queue rule (the
    /// server's settings; all, without a host).
    pub(crate) fn queue_enabled(&self, project: Option<&str>, instance: &str) -> bool {
        self.host
            .as_ref()
            .is_none_or(|host| host.queue_instance_enabled(project, instance))
    }

    /// Milliseconds since the epoch of a command's time string, as T3's `DateTime.make`.
    pub(crate) fn date_input_millis(&self, text: &str) -> Option<i64> {
        crate::time::date_input_millis(text, &self.zone)
    }

    /// The driver of a provider instance, found as a turn start finds the instance.
    pub(crate) fn driver(&self, instance: &str) -> Option<String> {
        self.providers
            .resolve(instance)
            .map(|provider| provider.driver().to_owned())
    }

    pub(crate) fn now(&self) -> &str {
        &self.now
    }

    pub(super) fn alloc(&mut self) -> u64 {
        let seq = self.next_seq;
        self.next_seq += 1;
        seq
    }

    /// `attributePendingBackgroundTasks` (`ProjectionStore.ts:915`): adapters resend whole
    /// rosters without runs, so the projection's copy of a task keeps the run it first appeared
    /// under: the event's run, else the thread's active run. `None` when nothing changes; the
    /// event itself keeps the provider's roster.
    fn attributed_background_tasks(
        &self,
        thread_id: &str,
        payload: &Value,
        run_id: Option<&str>,
    ) -> StoreResult<Option<Value>> {
        let Some(tasks) = payload["pendingBackgroundTasks"].as_array() else {
            return Ok(None);
        };
        if tasks.iter().all(|task| task["runId"].is_string()) {
            return Ok(None);
        }
        let id = payload["id"].as_str().unwrap_or_default();
        let previous = self.entity(thread_id, "providerThreads", id)?;
        let known: Vec<(Value, Value)> = previous
            .as_ref()
            .and_then(|thread| thread["pendingBackgroundTasks"].as_array().cloned())
            .unwrap_or_default()
            .into_iter()
            .map(|task| (task["taskId"].clone(), task["runId"].clone()))
            .collect();
        let current = match run_id {
            Some(run) => Some(Value::String(run.to_owned())),
            None => crate::commands::active_run(self, thread_id)?.map(|run| run["id"].clone()),
        };
        let mut projected = payload.clone();
        if let Some(tasks) = projected["pendingBackgroundTasks"].as_array_mut() {
            for task in tasks.iter_mut().filter(|task| !task["runId"].is_string()) {
                let owner = match known.iter().find(|(id, _)| *id == task["taskId"]) {
                    Some((_, owner)) => Some(owner.clone()).filter(Value::is_string),
                    None => current.clone(),
                };
                if let Some(owner) = owner {
                    task["runId"] = owner;
                }
            }
        }
        Ok(Some(projected))
    }

    /// Appends one domain event and applies it to the projection. Returns its sequence.
    pub(crate) fn append(&mut self, draft: Draft) -> StoreResult<u64> {
        let seq = self.alloc();
        let Draft {
            thread_id,
            event_type,
            mut payload,
            run_id,
            node_id,
            command_id,
            provider_instance,
        } = draft;
        let projected = match event_type {
            "provider-thread.updated" => {
                self.attributed_background_tasks(&thread_id, &payload, run_id.as_deref())?
            }
            _ => None,
        };
        let provider_instance_id = match provider_instance {
            Instance::Given(id) => Some(id),
            Instance::Absent => None,
            // A run's own event carries it; any other reads the stored run.
            Instance::FromRun => match &run_id {
                Some(_)
                    if event_type.starts_with("run.")
                        && payload["providerInstanceId"].is_string() =>
                {
                    payload["providerInstanceId"].as_str().map(str::to_owned)
                }
                Some(run) => self
                    .entity(&thread_id, "runs", run)?
                    .and_then(|r| r["providerInstanceId"].as_str().map(str::to_owned)),
                None => None,
            },
        };
        let collection = collection_of(event_type);
        let mut inserted = false;
        let payload_sets_updated_at =
            conn_contract::PAYLOAD_UPDATED_AT_EVENTS.contains(&event_type);
        if let Some(kind) = collection {
            let id = payload["id"].as_str().unwrap_or_default().to_owned();
            let existing: Option<(i64, Option<i64>)> = self
                .tx
                .prepare_cached(
                    "SELECT first_seq, ordinal FROM entities WHERE thread_id = ?1 AND kind = ?2 AND id = ?3",
                )
                .map_err(err)?
                .query_row(params![thread_id, kind, id], |row| {
                    Ok((row.get(0)?, row.get(1)?))
                })
                .optional()
                .map_err(err)?;
            inserted = existing.is_none();
            let ordinal = match kind {
                "turnItems" => {
                    // The engine owns turn item positions: a new item goes after every item
                    // of the thread, an update keeps the position it already has.
                    // A held item's reserved position wins (`reserve_turn_item_position`).
                    let ordinal = match existing {
                        Some((_, Some(ordinal))) => ordinal,
                        _ => match take_reserved_position(&self.tx, &thread_id, &id)? {
                            Some(ordinal) => ordinal,
                            None => {
                                let wanted = payload["ordinal"].as_i64().unwrap_or(0);
                                wanted.max(next_turn_item_ordinal(&self.tx, &thread_id)?)
                            }
                        },
                    };
                    payload["ordinal"] = json!(ordinal);
                    Some(ordinal)
                }
                "runs" => payload["ordinal"].as_i64(),
                _ => None,
            };
            if kind == "messages" && payload["streaming"] != true {
                index_message(
                    &self.tx,
                    &thread_id,
                    &id,
                    payload["text"].as_str().unwrap_or(""),
                )?;
            }
            let first_seq = existing.map(|(first, _)| first).unwrap_or(seq as i64);
            self.tx
                .prepare_cached(
                    "INSERT OR REPLACE INTO entities (thread_id, kind, id, first_seq, seq, ordinal, body)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                )
                .map_err(err)?
                .execute(params![
                    thread_id,
                    kind,
                    id,
                    first_seq,
                    seq as i64,
                    ordinal,
                    projected.as_ref().unwrap_or(&payload).to_string()
                ])
                .map_err(err)?;
        } else if event_type.starts_with("thread.") {
            // A visit carries only the read mark; T3's projection applies it to the thread
            // (`applyOrchestrationV2ThreadVisit`).
            let applied;
            let thread_row = if event_type == "thread.visit-recorded" {
                let mut thread = self.thread(&thread_id)?.unwrap_or(Value::Null);
                if thread.is_object() {
                    thread["lastVisitedAt"] = payload["lastVisitedAt"].clone();
                    if let Some(opens) = payload.get("opens") {
                        thread["opens"] = opens.clone();
                    }
                }
                applied = thread;
                &applied
            } else {
                &payload
            };
            let project_id = thread_row["projectId"]
                .as_str()
                .unwrap_or_default()
                .to_owned();
            let deleted = event_type == "thread.deleted";
            // T3's `ProjectionStore.ts`: a thread event writes its payload's `updatedAt`.
            let updated_at = match thread_row["updatedAt"].as_str() {
                Some(at) if payload_sets_updated_at => at.to_owned(),
                _ => self.now.clone(),
            };
            if deleted {
                self.tx
                    .execute(
                        "DELETE FROM mcp_app_model_context WHERE thread_id=?1",
                        [&thread_id],
                    )
                    .map_err(err)?;
            }
            self.tx
                .execute(
                    "INSERT INTO threads (id, project_id, deleted, activity_at, thread) VALUES (?1, ?2, ?3, ?4, ?5)
                     ON CONFLICT(id) DO UPDATE SET project_id = ?2, deleted = ?3, activity_at = ?4, thread = ?5",
                    params![thread_id, project_id, deleted, updated_at, thread_row.to_string()],
                )
                .map_err(err)?;
        } else if event_type == "provider-session.detached" {
            let id = payload["providerSessionId"].as_str().unwrap_or_default();
            self.tx
                .execute(
                    "DELETE FROM entities WHERE thread_id = ?1 AND kind = 'providerSessions' AND id = ?2",
                    params![thread_id, id],
                )
                .map_err(err)?;
        }

        let affects_shell = inserted || !streams_only(event_type, &payload);
        let mut event = json!({
            "id": format!("event:{seq}"),
            "threadId": thread_id,
            "occurredAt": self.now,
            "type": event_type,
            "payload": payload,
        });
        if let Some(run_id) = run_id {
            event["runId"] = json!(run_id);
        }
        if let Some(node_id) = node_id {
            event["nodeId"] = json!(node_id);
        }
        if let Some(id) = provider_instance_id {
            event["providerInstanceId"] = json!(id);
        }
        let streaming = event["payload"]["streaming"] == json!(true);
        self.tx
            .prepare_cached(
                "INSERT INTO events (seq, thread_id, command_id, type, streaming, event) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            )
            .map_err(err)?
            .execute(params![
                seq as i64,
                thread_id,
                command_id,
                event_type,
                streaming,
                event.to_string()
            ])
            .map_err(err)?;
        if !self.appended.contains(&thread_id) {
            self.appended.push(thread_id.clone());
        }
        // Every other event moves the thread's `updatedAt` to its time, in the row and in the
        // stored thread, as T3's `writeThreadTouches`.
        let row = &event["payload"];
        if event_type == "provider-thread.updated"
            && row["appThreadId"] == thread_id
            && !is_queued_provider_thread_placeholder(row)
        {
            if let Some(mut selected) = self.thread(&thread_id)?
                && selected["activeProviderThreadId"] != row["id"]
            {
                let other_instance = row["providerInstanceId"].is_string()
                    && selected["providerInstanceId"].is_string()
                    && selected["providerInstanceId"] != row["providerInstanceId"];
                let released = match row["providerSessionId"].as_str() {
                    Some(session) if !other_instance => self
                        .entity(&thread_id, "providerSessions", session)?
                        .is_some_and(|owner| {
                            matches!(owner["status"].as_str(), Some("stopped" | "error"))
                        }),
                    _ => false,
                };
                if other_instance || released {
                    // Clients also project a provider-thread event as an activation. Keep the
                    // historical row update and restore the current selection in the same batch.
                    selected["updatedAt"] = json!(self.now);
                    self.append(
                        Draft::new(&thread_id, "thread.metadata-updated", selected)
                            .payload_instance(),
                    )?;
                    return Ok(seq);
                }
            }
            // Native child threads do not start an app run. Their first provider row
            // activates their conversation just as it does on an ordinary app thread.
            self.tx
                .prepare_cached(
                    "UPDATE threads SET activity_at = ?2,
                    thread = json_set(thread, '$.updatedAt', ?2, '$.activeProviderThreadId', ?3)
                 WHERE id = ?1",
                )
                .map_err(err)?
                .execute(params![thread_id, self.now, row["id"].as_str()])
                .map_err(err)?;
        } else if !payload_sets_updated_at {
            self.tx
                .prepare_cached(
                    "UPDATE threads SET activity_at = ?2, thread = json_set(thread, '$.updatedAt', ?2)
                     WHERE id = ?1",
                )
                .map_err(err)?
                .execute(params![thread_id, self.now])
                .map_err(err)?;
        }
        if affects_shell {
            match self.touched.iter_mut().find(|(id, _)| *id == thread_id) {
                Some(entry) => entry.1 = seq,
                None => self.touched.push((thread_id, seq)),
            }
        }
        Ok(seq)
    }

    /// Marks a thread's shell row for the commit to recompute, at a new sequence.
    pub(crate) fn touch(&mut self, thread_id: &str) {
        let seq = self.alloc();
        match self.touched.iter_mut().find(|(id, _)| id == thread_id) {
            Some(entry) => entry.1 = seq,
            None => self.touched.push((thread_id.to_owned(), seq)),
        }
    }

    /// Takes the next turn item position for an item whose text is held and not stored yet
    /// (T3's `TurnItemPositionStore.allocate`). The item gets it when it is written; nothing
    /// changes when the item has a position already.
    pub(crate) fn reserve_turn_item_position(
        &mut self,
        thread_id: &str,
        item_id: &str,
    ) -> StoreResult<()> {
        if self.entity(thread_id, "turnItems", item_id)?.is_some() {
            return Ok(());
        }
        let next = next_turn_item_ordinal(&self.tx, thread_id)?;
        self.tx
            .execute(
                "INSERT OR IGNORE INTO turn_item_positions (thread_id, item_id, ordinal) VALUES (?1, ?2, ?3)",
                params![thread_id, item_id, next],
            )
            .map(|_| ())
            .map_err(err)
    }

    /// Drops the positions of a thread's held items that were never written (a run ended).
    pub(crate) fn release_turn_item_positions(&mut self, thread_id: &str) -> StoreResult<()> {
        self.tx
            .execute(
                "DELETE FROM turn_item_positions WHERE thread_id = ?1",
                [thread_id],
            )
            .map(|_| ())
            .map_err(err)
    }

    /// Freeze membership at fork creation. A later rollback in the parent must not change it.
    pub(crate) fn snapshot_fork_runs(
        &self,
        fork: &str,
        source: &str,
        through: u64,
    ) -> StoreResult<()> {
        self.tx
            .execute(
                "INSERT OR REPLACE INTO fork_history(fork_id, run_ids)
             SELECT ?1, json_group_array(id) FROM entities WHERE thread_id = ?2 AND kind = 'runs'
             AND ordinal <= ?3 AND json_extract(body, '$.status') != 'rolled_back'",
                params![fork, source, through],
            )
            .map_err(err)?;
        Ok(())
    }

    /// Older and imported forks use the rollback timestamp, as in T3's getForkSourceRunIds.
    pub(crate) fn fork_run_ids(
        &self,
        fork: &Value,
        source: &str,
        through: u64,
    ) -> StoreResult<std::collections::HashSet<String>> {
        let encoded: String = self
            .tx
            .query_row(
                "SELECT COALESCE((SELECT run_ids FROM fork_history WHERE fork_id = ?1),
               (SELECT json_group_array(id) FROM entities WHERE thread_id = ?2 AND kind = 'runs'
               AND ordinal <= ?3 AND NOT COALESCE(json_extract(body, '$.status') = 'rolled_back'
                 AND julianday(json_extract(body, '$.completedAt')) < julianday(?4), 0)))",
                params![
                    fork["id"].as_str(),
                    source,
                    through,
                    fork["createdAt"].as_str()
                ],
                |row| row.get(0),
            )
            .map_err(err)?;
        serde_json::from_str(&encoded).map_err(|e| format!("invalid fork run IDs: {e}"))
    }

    /// Recomputes touched shell rows, records the receipt, and commits. Returns the sequence
    /// a client waits for: the last change of this write, or the high water if it wrote none.
    pub(crate) fn commit(mut self, receipt: Option<&ReceiptKey<'_>>) -> StoreResult<u64> {
        let mut limited_thread_changed = false;
        for (thread_id, seq) in std::mem::take(&mut self.touched) {
            let previous: Option<(Option<String>, bool)> = self
                .tx
                .query_row(
                    "SELECT shell, deleted FROM threads WHERE id = ?1",
                    [&thread_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()
                .map_err(err)?;
            let Some((previous, deleted)) = previous else {
                continue;
            };
            let item = if deleted {
                if previous.is_none() {
                    continue;
                }
                let location = previous
                    .clone()
                    .map(parse)
                    .transpose()?
                    .filter(|row| !row["archivedAt"].is_null())
                    .map_or("active", |_| "archive");
                self.tx
                    .execute(
                        "UPDATE threads SET shell = NULL WHERE id = ?1",
                        [&thread_id],
                    )
                    .map_err(err)?;
                json!({"kind": "thread.removed", "sequence": seq, "location": location, "threadId": thread_id})
            } else {
                let row = shell::thread_shell(&self, &thread_id)?;
                let text = row.to_string();
                if previous.as_deref() == Some(text.as_str()) {
                    continue;
                }
                limited_thread_changed |=
                    row["status"] == "failed" && row["lastErrorClass"] == "usage_limit";
                if self.attention.is_some() || self.thread_push.is_some() {
                    let before: Option<Value> = previous
                        .as_deref()
                        .and_then(|p| serde_json::from_str(p).ok());
                    if self.attention.is_some() {
                        self.attention_written |= crate::attention::record(
                            &self.tx,
                            &thread_id,
                            before.as_ref(),
                            &row,
                            self.now_ms,
                            &self.now,
                        )?;
                    }
                    if self.thread_push.is_some() {
                        self.thread_push_written |= crate::thread_push::record(
                            &self.tx,
                            &thread_id,
                            before.as_ref(),
                            &row,
                            self.now_ms,
                        )?;
                    }
                }
                self.tx
                    .execute(
                        "UPDATE threads SET shell = ?2 WHERE id = ?1",
                        params![thread_id, text],
                    )
                    .map_err(err)?;
                let location = if row["archivedAt"].is_null() {
                    "active"
                } else {
                    "archive"
                };
                json!({"kind": "thread.updated", "sequence": seq, "location": location, "thread": row})
            };
            self.tx
                .execute(
                    "INSERT OR REPLACE INTO shell_changes (seq, item) VALUES (?1, ?2)",
                    params![seq as i64, item.to_string()],
                )
                .map_err(err)?;
            self.shell_written = true;
        }
        let high = self.next_seq - 1;
        // A command that wrote nothing answers its own thread's latest sequence, as T3's
        // `eventSink.latestSequence({ threadId })`, not whatever another thread wrote last.
        let mut answer = high;
        if let Some(key) = receipt {
            if self.next_seq == self.start {
                answer = latest_sequence(&self.tx, key.owner)?;
            }
            // A receipt is never replaced: one another command holds fails this write.
            if self.reserved.as_deref() == Some(key.command_id) {
                self.tx
                    .execute(
                        "UPDATE receipts SET sequence = ?2 WHERE command_id = ?1",
                        params![key.command_id, answer as i64],
                    )
                    .map_err(err)?;
            } else {
                self.tx
                    .execute(
                        "INSERT INTO receipts
                           (command_id, command_type, sequence, owner_kind, owner_id)
                         VALUES (?1, ?2, ?3, ?4, ?5)",
                        params![
                            key.command_id,
                            key.command_type,
                            answer as i64,
                            key.owner.kind(),
                            key.owner.id()
                        ],
                    )
                    .map_err(err)?;
            }
        }
        if high / PRUNE_EVERY != (self.start.saturating_sub(1)) / PRUNE_EVERY {
            prune(&self.tx, high)?;
        }
        // Last, after every write: the write lock is held, so no newer engine can take the
        // store between this check and the commit.
        if !owns(&self.tx, self.owner.as_ref())? {
            return Err(NOT_OWNER.into());
        }
        self.tx.commit().map_err(err)?;
        if limited_thread_changed {
            self.limit_recovery_wake.notify_one();
        }
        *self.store_seq = self.next_seq;
        self.published.send_if_modified(|published| {
            let newer = high > *published;
            if newer {
                *published = high;
            }
            newer
        });
        if self.shell_written {
            self.shell_published.send_if_modified(|published| {
                let newer = high > *published;
                if newer {
                    *published = high;
                }
                newer
            });
        }
        self.thread_wakes.raise(&self.appended, high);
        if self.attention_written
            && let Some(attention) = &self.attention
        {
            attention.notify_one();
        }
        if self.thread_push_written
            && let Some(thread_push) = &self.thread_push
        {
            thread_push.notify_one();
        }
        if self.effects_written {
            self.effects_wake.notify_one();
        }
        if let Some(starts) = self.starts_changed.take() {
            *self.starts = starts;
        }
        Ok(answer)
    }

    /// Ends the write without committing. Sequences it took are given back: the store's
    /// counter only moves on a commit.
    pub(crate) fn rollback(self) {}

    // Raw access for the shell derivation in `shell.rs`.
    pub(crate) fn conn(&self) -> &Connection {
        &self.tx
    }
}

/// The position after every turn item of the thread and every reserved one.
fn next_turn_item_ordinal(conn: &Connection, thread_id: &str) -> StoreResult<i64> {
    let max: Option<i64> = conn
        .query_row(
            "SELECT MAX(ordinal) FROM (
               SELECT MAX(ordinal) AS ordinal FROM entities WHERE thread_id = ?1 AND kind = 'turnItems'
               UNION ALL
               SELECT MAX(ordinal) FROM turn_item_positions WHERE thread_id = ?1)",
            [thread_id],
            |row| row.get(0),
        )
        .map_err(err)?;
    Ok(max.unwrap_or(0) + 1)
}

/// A held item's reserved position, removed as the item takes it.
fn take_reserved_position(
    conn: &Connection,
    thread_id: &str,
    item_id: &str,
) -> StoreResult<Option<i64>> {
    let ordinal: Option<i64> = conn
        .query_row(
            "SELECT ordinal FROM turn_item_positions WHERE thread_id = ?1 AND item_id = ?2",
            params![thread_id, item_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(err)?;
    if ordinal.is_some() {
        conn.execute(
            "DELETE FROM turn_item_positions WHERE thread_id = ?1 AND item_id = ?2",
            params![thread_id, item_id],
        )
        .map_err(err)?;
    }
    Ok(ordinal)
}

/// One event before it gets its sequence, id and time.
#[derive(Clone, Debug)]
pub(crate) struct Draft {
    pub thread_id: String,
    pub event_type: &'static str,
    pub payload: Value,
    pub run_id: Option<String>,
    pub node_id: Option<String>,
    pub command_id: Option<String>,
    pub provider_instance: Instance,
}

/// The envelope's top-level `providerInstanceId`. T3 sets it on most events: on a run's events
/// the run's instance, which is the default here. Some flows name another instance, and some
/// leave it out (a runtime request answered by message, a closed link request, the remote
/// delegation rows); those drafts say so.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) enum Instance {
    /// The instance of the draft's run, if it names one.
    #[default]
    FromRun,
    Given(String),
    Absent,
}

impl Draft {
    pub(crate) fn new(thread_id: &str, event_type: &'static str, payload: Value) -> Self {
        Self {
            thread_id: thread_id.to_owned(),
            event_type,
            payload,
            run_id: None,
            node_id: None,
            command_id: None,
            provider_instance: Instance::FromRun,
        }
    }

    /// The envelope names this instance, as T3 does for this flow; `None` leaves it out.
    pub(crate) fn provider_instance(mut self, id: Option<&str>) -> Self {
        self.provider_instance = id.map_or(Instance::Absent, |id| Instance::Given(id.to_owned()));
        self
    }

    /// The envelope names the instance a row carries (a thread, run, session, provider thread
    /// or subagent row).
    pub(crate) fn instance_of(self, row: &Value) -> Self {
        let id = row["providerInstanceId"].as_str().map(str::to_owned);
        self.provider_instance(id.as_deref())
    }

    /// The envelope names the instance of the row this event carries.
    pub(crate) fn payload_instance(self) -> Self {
        let id = self.payload["providerInstanceId"]
            .as_str()
            .map(str::to_owned);
        self.provider_instance(id.as_deref())
    }

    /// The envelope leaves the instance out, as T3 does for this flow.
    pub(crate) fn without_instance(mut self) -> Self {
        self.provider_instance = Instance::Absent;
        self
    }

    pub(crate) fn run(mut self, run_id: Option<&str>) -> Self {
        self.run_id = run_id.map(str::to_owned);
        self
    }

    pub(crate) fn node(mut self, node_id: Option<&str>) -> Self {
        self.node_id = node_id.map(str::to_owned);
        self
    }

    pub(crate) fn command(mut self, command_id: Option<&str>) -> Self {
        self.command_id = command_id.map(str::to_owned);
        self
    }
}
