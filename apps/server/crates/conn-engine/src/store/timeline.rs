//! Timeline reads: the bounded thread, history pages, the outline, jump windows and the
//! transcript, each read row by row with the visibility rule and what a run fork inherits.

use rusqlite::params;
use serde_json::{Value, json};

use crate::transcript::RowSink;

use super::read_thread::sort_messages_by_turn_items;
use super::receipts::{ReceiptOwner, latest_sequence};
use super::schema::COLLECTIONS;
use super::{StoreRead, StoreResult, entities, err, parse};

/// A thread's turn items in timeline order; served by `turn_items_in_order`.
pub(crate) const TRANSCRIPT_ITEMS_SQL: &str = "SELECT body FROM entities INDEXED BY turn_items_in_order WHERE thread_id = ?1 AND kind = 'turnItems' ORDER BY ordinal, id";
/// The runs of a thread with a Stop request; served by `turn_item_interrupts`.
pub(crate) const TRANSCRIPT_INTERRUPTS_SQL: &str = "SELECT DISTINCT json_extract(body, '$.runId')
     FROM entities WHERE thread_id = ?1 AND kind = 'turnItems'
     AND json_extract(body, '$.type') = 'run_interrupt_request'
     AND json_extract(body, '$.runId') IS NOT NULL";

/// `inheritedRunFork`: the source thread and run of a run fork that is not a side chat.
fn inherited_run_fork(thread: &Value) -> Option<(String, String)> {
    let forked = &thread["forkedFrom"];
    if forked["type"] != "run" || thread["lineage"]["sideChat"] == true {
        return None;
    }
    Some((
        forked["threadId"].as_str()?.to_owned(),
        forked["runId"].as_str()?.to_owned(),
    ))
}

/// `makeForkMarkerTurnItem`: the synthetic "Forked from conversation" item of a fork.
fn fork_marker(thread: &Value, source_id: &str, run_id: &str) -> Value {
    let id = thread["id"].as_str().unwrap_or_default();
    let created_at = thread["createdAt"].clone();
    json!({
        "id": format!("turn-item:fork:{id}"),
        "threadId": id,
        "runId": null,
        "nodeId": null,
        "providerTurnId": null,
        "nativeItemRef": null,
        "parentItemId": null,
        "ordinal": 0,
        "status": "completed",
        "title": "Forked from conversation",
        "startedAt": null,
        "completedAt": created_at,
        "updatedAt": created_at,
        "type": "fork",
        "source": {"type": "run", "threadId": source_id, "runId": run_id},
        "targetThreadId": id,
    })
}

impl StoreRead<'_> {
    /// The control projection of a live thread (no `messages`, `turnItems` or
    /// `visibleTurnItems`) and its timeline index: each visible row's selection fields and
    /// size, read one body at a time (`history::IndexRows`). `None` for an unknown or deleted
    /// thread.
    fn timeline_index(&self, thread_id: &str) -> StoreResult<Option<(Value, Vec<Value>)>> {
        let Some((thread, activity_at)) = self.live_thread(thread_id)? else {
            return Ok(None);
        };
        let mut projection = serde_json::Map::new();
        projection.insert("thread".into(), thread.clone());
        // Nodes, provider turns and subagents grow with every turn; a window reads its
        // cohort's only.
        for kind in COLLECTIONS {
            if !matches!(
                kind,
                "turnItems" | "messages" | "nodes" | "providerTurns" | "subagents"
            ) {
                projection.insert(
                    kind.into(),
                    Value::Array(entities(self.conn, thread_id, kind)?),
                );
            }
        }
        projection.insert("updatedAt".into(), Value::String(activity_at));
        let mut index = crate::history::IndexRows::default();
        self.inherited_rows(&thread, &mut index)?;
        let rows = |kind: &str| {
            projection
                .get(kind)
                .and_then(Value::as_array)
                .map_or(&[][..], Vec::as_slice)
        };
        let rule = self.visibility(thread_id, rows("runs"), rows("attempts"))?;
        self.transcript_rows(thread_id, "local", &mut index, |item| rule.shows(item))?;
        Ok(Some((Value::Object(projection), index.0)))
    }

    /// Index rows with their stored items in place (T3's `materializeHistoryRows`).
    fn materialize_rows(&self, rows: Vec<Value>) -> StoreResult<Vec<Value>> {
        let mut stmt = self
            .conn
            .prepare_cached(
                "SELECT body FROM entities WHERE thread_id = ?1 AND kind = 'turnItems' AND id = ?2",
            )
            .map_err(err)?;
        rows.into_iter()
            .map(|mut row| {
                if !crate::history::is_generated(&row["item"]) {
                    let source = row["sourceThreadId"].as_str().unwrap_or_default();
                    let id = row["sourceItemId"].as_str().unwrap_or_default();
                    let body: String = stmt
                        .query_row(params![source, id], |r| r.get(0))
                        .map_err(err)?;
                    row["item"] = parse(body)?;
                }
                Ok(row)
            })
            .collect()
    }

    /// `buildBoundedThreadProjection` on indexed reads: the newest window of the thread and
    /// what it needs, with only the window's bodies, the open requests and the kept messages
    /// read. `None` for an unknown or deleted thread.
    pub(crate) fn bounded_thread(
        &self,
        thread_id: &str,
    ) -> StoreResult<Option<crate::history::Bounded>> {
        use crate::history;
        let Some((control, index)) = self.timeline_index(thread_id)? else {
            return Ok(None);
        };
        let pending = history::pending_request_ids(&control);
        let dependencies: Vec<Value> = self
            .query_json(
                "SELECT body FROM entities WHERE thread_id = ?1 AND kind = 'turnItems'
                 AND json_extract(body, '$.type') IN
                   ('run_interrupt_request', 'user_input_request', 'approval_request')
                 ORDER BY ordinal, id",
                [thread_id],
            )?
            .into_iter()
            .filter(|item| history::is_retained_dependency(item, &pending))
            .collect();
        // The cursor identifies a version of this timeline. Activity elsewhere advances
        // the stream watermark, but does not invalidate this cached history prefix.
        let sequence = self.history_revision(&control["thread"])?;
        let window = history::select_window(&control, &index, &dependencies, sequence);
        drop(index);
        let mut control = control;
        let cohort = history::cohort_runs(&control, &window.rows);
        history::keep_cohort(&mut control, &cohort);
        let attempts: Vec<Value> = control["attempts"]
            .as_array()
            .map(|rows| rows.iter().map(|a| a["id"].clone()).collect())
            .unwrap_or_default();
        let nodes = self.query_json(
            "SELECT body FROM entities WHERE thread_id = ?1 AND kind = 'nodes' AND (
               json_extract(body, '$.runId') IN (SELECT value FROM json_each(?2))
               OR json_extract(body, '$.status') IN ('pending', 'starting', 'running', 'waiting'))
             ORDER BY first_seq",
            params![thread_id, Value::from(cohort.clone()).to_string()],
        )?;
        let provider_turns = self.query_json(
            "SELECT body FROM entities WHERE thread_id = ?1 AND kind = 'providerTurns' AND (
               json_extract(body, '$.runAttemptId') IN (SELECT value FROM json_each(?2))
               OR json_extract(body, '$.status') IN ('starting', 'running', 'waiting'))
             ORDER BY first_seq",
            params![thread_id, Value::from(attempts).to_string()],
        )?;
        // T3's windowed subagent read: the live ones, and those of the cohort's runs and nodes.
        let node_ids: Vec<Value> = nodes.iter().map(|node| node["id"].clone()).collect();
        let subagents = self.query_json(
            "SELECT body FROM entities WHERE thread_id = ?1 AND kind = 'subagents' AND (
               json_extract(body, '$.status') IN ('pending', 'starting', 'running', 'waiting')
               OR json_extract(body, '$.runId') IN (SELECT value FROM json_each(?2))
               OR json_extract(body, '$.parentNodeId') IN (SELECT value FROM json_each(?3)))
             ORDER BY first_seq",
            params![
                thread_id,
                Value::from(cohort).to_string(),
                Value::from(node_ids).to_string()
            ],
        )?;
        control["nodes"] = Value::Array(nodes);
        control["providerTurns"] = Value::Array(provider_turns);
        if let Value::Object(map) = &mut control {
            map.insert("subagents".into(), Value::Array(subagents));
            self.add_subagent_provider_threads(map)?;
        }
        let rows = self.materialize_rows(window.rows)?;
        let turn_items = history::window_turn_items(&control["thread"]["id"], &rows, dependencies);
        let (message_ids, run_ids) = history::message_scope(&control, &turn_items);
        let mut messages = self.query_json(
            "SELECT body FROM entities WHERE thread_id = ?1 AND kind = 'messages' AND (
               id IN (SELECT value FROM json_each(?2))
               OR json_extract(body, '$.runId') IN (SELECT value FROM json_each(?3))
               OR json_extract(body, '$.delegatedCompletion') IS NOT NULL
               OR json_extract(body, '$.workflowScript') = 1)
             ORDER BY first_seq",
            params![
                thread_id,
                Value::from(message_ids).to_string(),
                Value::from(run_ids).to_string()
            ],
        )?;
        sort_messages_by_turn_items(&mut messages, &turn_items);
        let latest_local_turn_ordinal = self
            .conn
            .prepare_cached(
                "SELECT MAX(ordinal) FROM entities WHERE thread_id = ?1 AND kind = 'turnItems'",
            )
            .map_err(err)?
            .query_row([thread_id], |row| row.get::<_, Option<i64>>(0))
            .map_err(err)?
            .and_then(|n| u64::try_from(n).ok());
        Ok(Some(history::Bounded {
            projection: history::finish(control, rows, turn_items, messages),
            history_cursor: window.next_cursor,
            has_more_history: window.has_more_history,
            latest_local_turn_ordinal,
        }))
    }

    fn history_revision(&self, thread: &Value) -> StoreResult<u64> {
        let id = thread["id"].as_str().unwrap_or_default();
        let mut revision = latest_sequence(self.conn, ReceiptOwner::Thread(id))?;
        let mut ancestor = inherited_run_fork(thread);
        let mut seen = std::collections::HashSet::from([id.to_owned()]);
        while let Some((id, _)) = ancestor {
            if !seen.insert(id.clone()) {
                break;
            }
            revision = revision.max(latest_sequence(self.conn, ReceiptOwner::Thread(&id))?);
            ancestor = self
                .stored_thread(&id)?
                .as_ref()
                .and_then(inherited_run_fork);
        }
        Ok(revision)
    }

    /// `getThreadHistoryPage` on indexed reads: only the page's bodies are read. `None` for an
    /// unknown or deleted thread.
    pub(crate) fn history_page(
        &self,
        thread_id: &str,
        sequence: u64,
        cursor: &crate::history::Cursor,
        through_entry_id: Option<&str>,
        view: crate::HistoryView,
    ) -> StoreResult<Option<Value>> {
        use crate::history;
        if view == crate::HistoryView::Messages && cursor.source_thread == thread_id {
            let Some((thread, _)) = self.live_thread(thread_id)? else {
                return Ok(None);
            };
            if self.unfiltered_local(thread_id, &thread)?
                && let Some(page) =
                    crate::outline::local_message_page(self.conn, thread_id, sequence, cursor)
                        .map_err(err)?
            {
                return self.finish_page(thread_id, sequence, page).map(Some);
            }
        }
        let Some((_, index)) = self.timeline_index(thread_id)? else {
            return Ok(None);
        };
        let mut page = history::page_rows(
            &index,
            sequence,
            cursor,
            through_entry_id,
            view != crate::HistoryView::Timeline,
        );
        if view == crate::HistoryView::Messages {
            page.rows.retain(|row| {
                matches!(
                    row["item"]["type"].as_str(),
                    Some("user_message" | "assistant_message")
                )
            });
        }
        drop(index);
        self.finish_page(thread_id, sequence, page).map(Some)
    }

    pub(crate) fn thread_outline(
        &self,
        thread_id: &str,
    ) -> StoreResult<Option<conn_contract::ThreadOutline>> {
        let Some((thread, _)) = self.live_thread(thread_id)? else {
            return Ok(None);
        };
        let mut stmt = self.conn.prepare_cached(
            "SELECT DISTINCT body ->> '$.runId' FROM entities WHERE thread_id=? AND kind='checkpoints'
             AND body ->> '$.status'='ready' AND body ->> '$.runId' IS NOT NULL
             AND coalesce(body ->> '$.filesTotal.count', json_array_length(body,'$.files')) > 0"
        ).map_err(err)?;
        let checkpoints = stmt
            .query_map([thread_id], |row| row.get(0))
            .map_err(err)?
            .collect::<rusqlite::Result<_>>()
            .map_err(err)?;
        let mut outline = crate::outline::Markers::new(checkpoints);
        self.visible_rows(&thread, &mut outline)?;
        Ok(Some(conn_contract::ThreadOutline {
            snapshot_sequence: self.high_water(),
            markers: outline.markers,
        }))
    }

    fn unfiltered_local(&self, thread_id: &str, thread: &Value) -> StoreResult<bool> {
        if inherited_run_fork(thread).is_some() {
            return Ok(false);
        }
        self.conn
            .prepare_cached(
                "SELECT NOT EXISTS (SELECT 1 FROM entities WHERE thread_id=?1 AND kind='runs'
                    AND body ->> '$.status' IN ('rolled_back','queued','cancelled'))
                 AND NOT EXISTS (SELECT 1 FROM entities WHERE thread_id=?1 AND kind='attempts'
                    AND body ->> '$.status'='superseded')
                 AND NOT EXISTS (SELECT 1 FROM entities WHERE thread_id=?1 AND kind='turnItems' AND ordinal IS NULL)",
            )
            .map_err(err)?
            .query_row([thread_id], |r| r.get::<_, bool>(0))
            .map_err(err)
    }

    pub(crate) fn thread_window(
        &self,
        thread_id: &str,
        target: &str,
    ) -> StoreResult<Option<Value>> {
        let Some((thread, _)) = self.live_thread(thread_id)? else {
            return Ok(None);
        };
        let mut window = crate::outline::JumpWindow::new(target, 0);
        // Forks and runs with hidden rows use the same visibility walk as the transcript.
        // In an ordinary timeline seek by key and deserialize only the neighboring rows.
        if self.unfiltered_local(thread_id, &thread)? {
            let mut stmt = self
                .conn
                .prepare_cached(crate::outline::LOCAL_WINDOW)
                .map_err(err)?;
            let mut rows = stmt.query(params![thread_id, target]).map_err(err)?;
            let Some(first) = rows.next().map_err(err)? else {
                return Ok(None);
            };
            window = crate::outline::JumpWindow::new(target, first.get(1).map_err(err)?);
            let mut row = Some(first);
            while let Some(current) = row {
                let item = parse(current.get(0).map_err(err)?)?;
                if !window.push(
                    "local",
                    item["threadId"].clone(),
                    item["id"].clone(),
                    item,
                    None,
                )? {
                    break;
                }
                row = rows.next().map_err(err)?;
            }
        } else {
            self.visible_rows(&thread, &mut window)?;
        }
        let sequence = self.high_water();
        window
            .finish(sequence)
            .map(|page| self.finish_page(thread_id, sequence, page))
            .transpose()
    }

    fn finish_page(
        &self,
        thread_id: &str,
        sequence: u64,
        mut page: crate::history::Page,
    ) -> StoreResult<Value> {
        page.rows = self.materialize_rows(std::mem::take(&mut page.rows))?;
        let ids: Vec<Value> = page
            .rows
            .iter()
            .filter(|row| row["item"]["type"] == "subagent")
            .map(|row| row["item"]["subagentId"].clone())
            .collect();
        let subagents = self.query_json(
            "SELECT body FROM entities WHERE thread_id = ?1 AND kind = 'subagents'
             AND id IN (SELECT value FROM json_each(?2)) ORDER BY first_seq",
            params![thread_id, Value::from(ids).to_string()],
        )?;
        Ok(crate::history::page_body(
            thread_id, sequence, page, &subagents,
        ))
    }

    /// `GET /api/orchestration/threads/:threadId/transcript`, encoded: the thread's visible
    /// turn items read one at a time in timeline order, written straight into the JSON body.
    /// It stops at the first row that would make the file the client builds (the header line
    /// plus one line per item, T3's `getThreadTranscript`) pass `limit` bytes, so a long
    /// thread never sits in memory whole. Only runs and attempts are read as a whole.
    ///
    /// A run fork that is not a side chat starts with the history it inherits, as T3's
    /// `buildVisibleTurnItems`: the source's rows through the fork run (recursively for a fork
    /// of a fork), then the synthetic fork marker, then its own rows.
    pub(crate) fn thread_transcript(
        &self,
        thread_id: &str,
        environment_id: &str,
        limit: u64,
    ) -> StoreResult<crate::ThreadTranscript> {
        use crate::ThreadTranscript;
        let Some((thread, updated_at)) = self.live_thread(thread_id)? else {
            return Ok(ThreadTranscript::NotFound);
        };
        let (Some(id), Some(title)) = (thread["id"].as_str(), thread["title"].as_str()) else {
            return Err(format!("store: thread {thread_id} has no id or title"));
        };
        let header = crate::transcript::header_bytes([title, environment_id, id, &updated_at]);
        let mut out = crate::transcript::Rows::new(header, limit);
        if !out.fits() {
            return Ok(ThreadTranscript::TooLarge);
        }
        if !self.visible_rows(&thread, &mut out)? {
            return Ok(ThreadTranscript::TooLarge);
        }
        Ok(ThreadTranscript::Body(out.finish(
            id,
            title,
            &updated_at,
        )?))
    }

    /// A thread's visible timeline rows, read one at a time into `out`: what a run fork
    /// inherits, then the thread's own visible rows. `false` when the sink is full.
    pub(crate) fn visible_rows(&self, thread: &Value, out: &mut impl RowSink) -> StoreResult<bool> {
        if !self.inherited_rows(thread, out)? {
            return Ok(false);
        }
        let thread_id = thread["id"].as_str().unwrap_or_default();
        let runs = entities(self.conn, thread_id, "runs")?;
        let attempts = entities(self.conn, thread_id, "attempts")?;
        let rule = self.visibility(thread_id, &runs, &attempts)?;
        self.transcript_rows(thread_id, "local", out, |item| rule.shows(item))
    }

    /// The rows a run fork that is not a side chat shows before its own, as T3's
    /// `buildVisibleTurnItems`: the source's rows through the fork run (recursively for a fork
    /// of a fork), then the synthetic fork marker. Nothing for any other thread. `false` when
    /// the sink is full.
    pub(super) fn inherited_rows(
        &self,
        thread: &Value,
        out: &mut impl RowSink,
    ) -> StoreResult<bool> {
        let Some((source, run)) = inherited_run_fork(thread) else {
            return Ok(true);
        };
        let thread_id = thread["id"].as_str().unwrap_or_default();
        let created_at = thread["createdAt"].as_str().unwrap_or_default();
        let mut seen = vec![thread_id.to_owned()];
        if !self.transcript_inherited(&source, &run, created_at, &mut seen, out)? {
            return Ok(false);
        }
        let marker = fork_marker(thread, &source, &run);
        let marker_id = marker["id"].clone();
        out.push("synthetic", json!(source), marker_id, marker, None)
    }

    /// The visibility rule of a thread, with its Stop requests when the rule needs them.
    fn visibility(
        &self,
        thread_id: &str,
        runs: &[Value],
        attempts: &[Value],
    ) -> StoreResult<crate::visibility::Visibility> {
        let mut rule = crate::visibility::Visibility::new(runs, attempts);
        if rule.needs_interrupts() {
            let mut stmt = self
                .conn
                .prepare_cached(TRANSCRIPT_INTERRUPTS_SQL)
                .map_err(err)?;
            let runs = stmt
                .query_map([thread_id], |row| row.get::<_, String>(0))
                .map_err(err)?
                .collect::<rusqlite::Result<_>>()
                .map_err(err)?;
            rule.set_interrupted(runs);
        }
        Ok(rule)
    }

    /// Writes a thread's turn items that `keep` accepts, in timeline order, one at a time.
    /// `false` when the limit stopped it.
    fn transcript_rows<S: RowSink>(
        &self,
        thread_id: &str,
        visibility: &str,
        out: &mut S,
        keep: impl Fn(&Value) -> bool,
    ) -> StoreResult<bool> {
        let mut stmt = self.conn.prepare_cached(S::ITEMS_SQL).map_err(err)?;
        let mut rows = stmt.query([thread_id]).map_err(err)?;
        while let Some(row) = rows.next().map_err(err)? {
            let text = row
                .get_ref(0)
                .map_err(err)?
                .as_str()
                .map_err(|e| format!("store: a stored row is not text: {e}"))?;
            let item: Value = serde_json::from_str(text)
                .map_err(|e| format!("store: a stored row is not JSON: {e}"))?;
            if !keep(&item) {
                continue;
            }
            // The stored text is the item's compact JSON; its line in the file is longer. A
            // row that cannot fit is refused before it is encoded.
            if !out.has_room(text.len() as u64) {
                return Ok(false);
            }
            let source_thread = item["threadId"].clone();
            let source_item = item["id"].clone();
            if !out.push(
                visibility,
                source_thread,
                source_item,
                item,
                Some(text.len()),
            )? {
                return Ok(false);
            }
        }
        Ok(true)
    }

    /// `visibleTurnItemsThroughRun`: what a fork of `source` at `run_id`, made at
    /// `fork_created_at`, inherits. `seen` guards against a cycle, as T3's `seenThreadIds`.
    /// `false` when the limit stopped it.
    fn transcript_inherited(
        &self,
        source_id: &str,
        run_id: &str,
        fork_created_at: &str,
        seen: &mut Vec<String>,
        out: &mut impl RowSink,
    ) -> StoreResult<bool> {
        // A deleted source keeps its rows, and T3 still shows them in the fork.
        let Some(source) = self.stored_thread(source_id)? else {
            return Ok(true);
        };
        let runs = entities(self.conn, source_id, "runs")?;
        let Some(cutoff) = runs
            .iter()
            .find(|run| run["id"] == run_id)
            .and_then(|run| run["ordinal"].as_u64())
        else {
            return Ok(true);
        };
        // The source's own inherited rows and its marker come first.
        if let Some((parent, parent_run)) = inherited_run_fork(&source)
            && !seen.contains(&parent)
        {
            seen.push(source_id.to_owned());
            let created_at = source["createdAt"].as_str().unwrap_or_default();
            if !self.transcript_inherited(&parent, &parent_run, created_at, seen, out)? {
                return Ok(false);
            }
            let marker = fork_marker(&source, &parent, &parent_run);
            let marker_id = marker["id"].clone();
            if !out.push("inherited", json!(parent), marker_id, marker, None)? {
                return Ok(false);
            }
        }
        // `createInheritedTurnItemVisibility`: a later rollback does not hide inherited
        // history; a rolled-back run with a cancelled attempt counts as cancelled.
        let attempts = entities(self.conn, source_id, "attempts")?;
        let cancelled: std::collections::HashSet<&str> = attempts
            .iter()
            .filter(|attempt| attempt["status"] == "cancelled")
            .filter_map(|attempt| attempt["runId"].as_str())
            .collect();
        let inherited_runs: Vec<Value> = runs
            .iter()
            .filter_map(|run| {
                if run["status"] != "rolled_back" {
                    return Some(run.clone());
                }
                let id = run["id"].as_str()?;
                cancelled.contains(id).then(|| {
                    let mut run = run.clone();
                    run["status"] = json!("cancelled");
                    run
                })
            })
            .collect();
        let rule = self.visibility(source_id, &inherited_runs, &attempts)?;
        // `forkInheritedRunOrdinals`: runs rolled back before the fork are not inherited.
        let ordinals: std::collections::HashMap<&str, u64> = runs
            .iter()
            .filter(|run| {
                !(run["status"] == "rolled_back"
                    && run["completedAt"]
                        .as_str()
                        .is_some_and(|at| at < fork_created_at))
            })
            .filter_map(|run| Some((run["id"].as_str()?, run["ordinal"].as_u64()?)))
            .collect();
        let v1_import = source["historyOrigin"] == "v1_import";
        self.transcript_rows(source_id, "inherited", out, |item| {
            let at_or_before = match item["runId"].as_str() {
                None => v1_import,
                Some(run) => ordinals.get(run).is_some_and(|ordinal| *ordinal <= cutoff),
            };
            at_or_before && rule.shows(item)
        })
    }
}
