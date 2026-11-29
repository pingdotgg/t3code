//! Thread reads: records, rows and the whole projection.

use rusqlite::{OptionalExtension, params};
use serde_json::{Value, json};

use crate::transcript::{ProjectedRows, RowSink};

use super::schema::COLLECTIONS;
use super::{Store, StoreRead, StoreResult, entities, err, keyed_rows, parse, thread};

impl Store {
    pub(crate) fn thread_projection(&self, thread_id: &str) -> StoreResult<Option<Value>> {
        self.reader().thread_projection(thread_id)
    }

    /// Runs that were live when the store was last written: `(thread_id, run)`.
    pub(crate) fn unfinished_runs(&self) -> StoreResult<Vec<(String, Value)>> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT thread_id, body FROM entities WHERE kind = 'runs'
                 AND json_extract(body, '$.status') IN ('preparing','queued','starting','running','waiting')",
            )
            .map_err(err)?;
        let rows = stmt
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(err)?;
        keyed_rows(rows)
    }

    /// Threads with a provider-native subagent still open: no process is left to end it.
    pub(crate) fn threads_with_live_native_subagents(&self) -> StoreResult<Vec<String>> {
        let mut stmt = self
            .conn
            .prepare(
                "SELECT DISTINCT thread_id FROM entities WHERE kind = 'subagents'
                 AND json_extract(body, '$.origin') = 'provider_native'
                 AND json_extract(body, '$.status') IN ('pending','running','waiting')",
            )
            .map_err(err)?;
        let rows = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(err)?;
        rows.collect::<Result<_, _>>().map_err(err)
    }
}

impl StoreRead<'_> {
    pub(crate) fn entities(&self, thread_id: &str, kind: &str) -> StoreResult<Vec<Value>> {
        entities(self.conn, thread_id, kind)
    }

    pub(crate) fn thread_ever_deleted(&self, thread_id: &str) -> StoreResult<bool> {
        self.conn
            .prepare_cached(
                "SELECT EXISTS(SELECT 1 FROM events WHERE thread_id = ?1 AND type = 'thread.deleted')",
            )
            .map_err(err)?
            .query_row([thread_id], |row| row.get::<_, bool>(0))
            .map_err(err)
    }

    pub(crate) fn open_remote_tasks(&self, limit: usize) -> StoreResult<Vec<(String, String)>> {
        let mut statement = self
            .conn
            .prepare_cached(
                "SELECT e.thread_id, e.id FROM entities e JOIN threads t ON t.id = e.thread_id
                 WHERE e.kind = 'subagents' AND t.deleted = 0
                   AND json_extract(e.body, '$.origin') = 'app_owned'
                   AND json_type(e.body, '$.remoteChild') = 'object'
                   AND (
                     json_type(e.body, '$.result') IS NOT 'text'
                     OR (json_extract(e.body, '$.status') IN ('cancelled', 'interrupted')
                         AND json_type(e.body, '$.remoteChild.stoppedThere') IS NOT 'true')
                     OR json_type(e.body, '$.remoteChild.stoppedThere') = 'false'
                   )
                 ORDER BY e.first_seq LIMIT ?1",
            )
            .map_err(err)?;
        let rows = statement
            .query_map([i64::try_from(limit).unwrap_or(i64::MAX)], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(err)?;
        rows.map(|row| row.map_err(err)).collect()
    }

    pub(crate) fn thread_exists(&self, thread_id: &str) -> StoreResult<bool> {
        thread(self.conn, thread_id).map(|t| t.is_some())
    }

    /// Whether the thread was ever created here, deleted or not.
    pub(crate) fn thread_known(&self, thread_id: &str) -> StoreResult<bool> {
        self.conn
            .prepare_cached("SELECT 1 FROM threads WHERE id = ?1")
            .map_err(err)?
            .query_row([thread_id], |_| Ok(()))
            .optional()
            .map(|row| row.is_some())
            .map_err(err)
    }

    /// A live thread's stored record, without its history.
    pub(crate) fn thread_record(&self, thread_id: &str) -> StoreResult<Option<Value>> {
        thread(self.conn, thread_id)
    }

    /// The records idle compaction decides on (`IdleCompactionService.ts:56`), shaped as a
    /// projection: the thread, its latest run that ran, that run's user message, the active
    /// provider thread with its latest token usage, and pending requests and transfers.
    pub(crate) fn idle_compaction_records(&self, thread_id: &str) -> StoreResult<Option<Value>> {
        let Some(thread) = thread(self.conn, thread_id)? else {
            return Ok(None);
        };
        let provider_thread = thread["activeProviderThreadId"]
            .as_str()
            .unwrap_or_default();
        let runs = self.query_json(
            "SELECT body FROM entities WHERE thread_id = ?1 AND kind = 'runs'
             AND NOT (json_extract(body, '$.status') = 'cancelled'
                      AND json_extract(body, '$.startedAt') IS NULL)
             ORDER BY ordinal DESC LIMIT 1",
            [thread_id],
        )?;
        let message = runs
            .first()
            .and_then(|run| run["userMessageId"].as_str())
            .unwrap_or_default();
        let one = |kind: &str, id: &str| -> StoreResult<Vec<Value>> {
            self.query_json(
                "SELECT body FROM entities WHERE thread_id = ?1 AND kind = ?2 AND id = ?3",
                params![thread_id, kind, id],
            )
        };
        let pending = |kind: &str| -> StoreResult<Vec<Value>> {
            self.query_json(
                "SELECT body FROM entities WHERE thread_id = ?1 AND kind = ?2
                 AND json_extract(body, '$.status') = 'pending'",
                params![thread_id, kind],
            )
        };
        Ok(Some(json!({
            "messages": one("messages", message)?,
            "providerThreads": one("providerThreads", provider_thread)?,
            "providerTurns": self.query_json(
                "SELECT body FROM entities WHERE thread_id = ?1 AND kind = 'providerTurns'
                 AND json_extract(body, '$.providerThreadId') = ?2
                 AND json_type(body, '$.tokenUsage') = 'object'
                 ORDER BY json_extract(body, '$.tokenUsage.updatedAt') DESC LIMIT 1",
                params![thread_id, provider_thread],
            )?,
            "runtimeRequests": pending("runtimeRequests")?,
            "contextTransfers": pending("contextTransfers")?,
            "runs": runs,
            "thread": thread,
        })))
    }

    /// See [`crate::settlement`].
    pub(crate) fn settlement_candidates(&self, thread_id: Option<&str>) -> StoreResult<Vec<Value>> {
        crate::settlement::candidates(self.conn, thread_id)
    }

    /// T3's projection also lists the provider threads this thread's subagents run on
    /// (`provider_thread_id IN (SELECT provider_thread_id FROM subagents WHERE thread_id =
    /// …)` in `ProjectionStore`). Those rows live on the child threads; each is read by key.
    pub(super) fn add_subagent_provider_threads(
        &self,
        projection: &mut serde_json::Map<String, Value>,
    ) -> StoreResult<()> {
        let wanted: Vec<(String, String)> = projection
            .get("subagents")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|s| {
                Some((
                    s["childThreadId"].as_str()?.to_owned(),
                    s["providerThreadId"].as_str()?.to_owned(),
                ))
            })
            .collect();
        let Some(Value::Array(rows)) = projection.get_mut("providerThreads") else {
            return Ok(());
        };
        for (child, id) in wanted {
            if rows.iter().any(|row| row["id"] == id.as_str()) {
                continue;
            }
            let row = self
                .conn
                .prepare_cached(
                    "SELECT body FROM entities
                     WHERE thread_id = ?1 AND kind = 'providerThreads' AND id = ?2",
                )
                .map_err(err)?
                .query_row(params![child, id], |row| row.get::<_, String>(0))
                .optional()
                .map_err(err)?;
            if let Some(row) = row {
                rows.push(parse(row)?);
            }
        }
        Ok(())
    }

    /// `OrchestrationV2ThreadProjection`, or `None` for an unknown or deleted thread.
    pub(crate) fn thread_projection(&self, thread_id: &str) -> StoreResult<Option<Value>> {
        Ok(self
            .thread_projection_with(thread_id, false)?
            .map(|(projection, _)| projection))
    }

    /// The projection, built with one copy of each turn item where it can: when the visible
    /// local rows are exactly the first turn items, `omit_local_items` leaves them out of
    /// `turnItems` (the client restores them from `visibleTurnItems` when the snapshot says
    /// `turnItemsOmitLocalVisible`) and the flag is `true`. Otherwise `turnItems` is whole, as
    /// T3's `omitLocalVisibleTurnItems` returns nothing then.
    pub(crate) fn thread_projection_with(
        &self,
        thread_id: &str,
        omit_local_items: bool,
    ) -> StoreResult<Option<(Value, bool)>> {
        let row = self
            .conn
            .prepare_cached("SELECT thread, activity_at, deleted FROM threads WHERE id = ?1")
            .map_err(err)?
            .query_row([thread_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, bool>(2)?,
                ))
            })
            .optional()
            .map_err(err)?;
        let Some((thread, activity_at, false)) = row else {
            return Ok(None);
        };
        let mut projection = serde_json::Map::new();
        projection.insert("thread".into(), parse(thread)?);
        for kind in COLLECTIONS {
            let rows = if kind == "turnItems" {
                vec![]
            } else {
                entities(self.conn, thread_id, kind)?
            };
            projection.insert(kind.into(), Value::Array(rows));
        }
        self.add_subagent_provider_threads(&mut projection)?;
        // Turn items in timeline order, read once and moved into their rows.
        let mut items = self.query_json(
            "SELECT body FROM entities WHERE thread_id = ?1 AND kind = 'turnItems'
             ORDER BY ordinal, id",
            [thread_id],
        )?;
        let shown = crate::visibility::visible_items(
            projection["runs"].as_array().map_or(&[], Vec::as_slice),
            projection["attempts"].as_array().map_or(&[], Vec::as_slice),
            &items,
        );
        let prefix = shown.iter().enumerate().all(|(at, shown)| at == *shown);
        let omitted = omit_local_items && prefix && !shown.is_empty();
        // A run fork shows the history it inherits first, then its own rows.
        let mut visible = ProjectedRows::default();
        self.inherited_rows(&projection["thread"], &mut visible)?;
        for item in shown.iter().filter_map(|at| items.get(*at)) {
            visible.push(
                "local",
                json!(thread_id),
                item["id"].clone(),
                item.clone(),
                None,
            )?;
        }
        if let Some(Value::Array(messages)) = projection.get_mut("messages") {
            sort_messages_by_turn_items(messages, &items);
        }
        if omitted {
            items.drain(..shown.len());
        }
        projection.insert("turnItems".into(), Value::Array(items));
        projection.insert("visibleTurnItems".into(), Value::Array(visible.0));
        projection.insert("updatedAt".into(), Value::String(activity_at));
        Ok(Some((Value::Object(projection), omitted)))
    }

    /// The thread record and `activity_at` of a thread that is not deleted.
    pub(crate) fn live_thread(&self, thread_id: &str) -> StoreResult<Option<(Value, String)>> {
        let row = self
            .conn
            .prepare_cached("SELECT thread, activity_at, deleted FROM threads WHERE id = ?1")
            .map_err(err)?
            .query_row([thread_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, bool>(2)?,
                ))
            })
            .optional()
            .map_err(err)?;
        match row {
            Some((thread, activity_at, false)) => Ok(Some((parse(thread)?, activity_at))),
            _ => Ok(None),
        }
    }

    /// The thread record, deleted or not: a fork inherits from a deleted source.
    pub(super) fn stored_thread(&self, thread_id: &str) -> StoreResult<Option<Value>> {
        self.conn
            .prepare_cached("SELECT thread FROM threads WHERE id = ?1")
            .map_err(err)?
            .query_row([thread_id], |row| row.get::<_, String>(0))
            .optional()
            .map_err(err)?
            .map(parse)
            .transpose()
    }
}

/// `sortMessagesByTurnItemOrder` in T3's `ProjectionStore`: a projection lists messages in
/// the order of the lowest turn item ordinal that shows each (a user or assistant message
/// item), then by `createdAt`, then by id. So a queued message sits after the answer before
/// it, whatever the clock stamped.
pub(super) fn sort_messages_by_turn_items(messages: &mut [Value], items: &[Value]) {
    let mut ordinals: std::collections::HashMap<&str, i64> = std::collections::HashMap::new();
    for item in items {
        if !matches!(
            item["type"].as_str(),
            Some("user_message" | "assistant_message")
        ) {
            continue;
        }
        let (Some(id), Some(ordinal)) = (item["messageId"].as_str(), item["ordinal"].as_i64())
        else {
            continue;
        };
        let lowest = ordinals.entry(id).or_insert(ordinal);
        *lowest = (*lowest).min(ordinal);
    }
    let key = |message: &Value| {
        (
            message["id"]
                .as_str()
                .and_then(|id| ordinals.get(id).copied())
                .unwrap_or(i64::MAX),
            message["createdAt"]
                .as_str()
                .and_then(conn_support::time::millis_from_iso)
                .unwrap_or(0),
        )
    };
    messages.sort_by(|left, right| {
        key(left)
            .cmp(&key(right))
            .then_with(|| left["id"].as_str().cmp(&right["id"].as_str()))
    });
}
