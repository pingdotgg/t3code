//! The reads a write makes inside its own transaction.

use rusqlite::{OptionalExtension, params};
use serde_json::Value;

use super::{StoreResult, Tx, entities, err, json_rows, parse, thread};

/// [`Tx::checkpoint_capture_folder`].
pub(crate) enum CaptureFolder {
    /// No capture event: the checkpoint came from the T3 server's import.
    Imported,
    /// Captured here, before any event recorded the scope's folder.
    Unknown,
    Known(String),
}

impl Tx<'_> {
    /// The ordinal of a thread's next run: one above its highest. A thread imported from T3
    /// can have gaps (T3 moves a queued run past newer ones when it starts it), so the count
    /// of runs would give an ordinal already taken.
    pub(crate) fn next_run_ordinal(&self, thread_id: &str) -> StoreResult<u64> {
        self.tx
            .query_row(
                "SELECT COALESCE(MAX(ordinal), 0) FROM entities WHERE thread_id = ?1 AND kind = 'runs'",
                [thread_id],
                |row| row.get::<_, i64>(0),
            )
            .map(|max| max.max(0) as u64 + 1)
            .map_err(err)
    }

    pub(crate) fn thread(&self, thread_id: &str) -> StoreResult<Option<Value>> {
        thread(&self.tx, thread_id)
    }

    /// Where the checkpoint was captured, by the log: the `cwd` of the last
    /// `checkpoint-scope.created` before its last capture that did not mark it `stale`.
    pub(crate) fn checkpoint_capture_folder(
        &self,
        thread_id: &str,
        checkpoint_id: &str,
    ) -> StoreResult<CaptureFolder> {
        let captured: Option<i64> = self
            .tx
            .query_row(
                "SELECT MAX(seq) FROM events
                 WHERE thread_id = ?1 AND type = 'checkpoint.captured'
                   AND json_extract(event, '$.payload.id') = ?2
                   AND json_extract(event, '$.payload.status') <> 'stale'",
                [thread_id, checkpoint_id],
                |row| row.get(0),
            )
            .map_err(err)?;
        let Some(captured) = captured else {
            return Ok(CaptureFolder::Imported);
        };
        let cwd: Option<String> = self
            .tx
            .query_row(
                "SELECT json_extract(event, '$.payload.cwd') FROM events
                 WHERE thread_id = ?1 AND type = 'checkpoint-scope.created' AND seq < ?2
                 ORDER BY seq DESC LIMIT 1",
                params![thread_id, captured],
                |row| row.get(0),
            )
            .optional()
            .map_err(err)?
            .flatten();
        Ok(cwd.map_or(CaptureFolder::Unknown, CaptureFolder::Known))
    }

    /// Whether the thread's log holds a `checkpoint-scope.created`. A scope imported from the
    /// T3 server has its row but none.
    pub(crate) fn has_scope_event(&self, thread_id: &str) -> StoreResult<bool> {
        self.tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM events
                 WHERE thread_id = ?1 AND type = 'checkpoint-scope.created')",
                [thread_id],
                |row| row.get(0),
            )
            .map_err(err)
    }

    /// Whether a thread with this ID was ever deleted. Its rows stay under the ID, so a
    /// thread created again with it would carry them.
    pub(crate) fn thread_ever_deleted(&self, thread_id: &str) -> StoreResult<bool> {
        self.tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM events WHERE thread_id = ?1 AND type = 'thread.deleted')",
                [thread_id],
                |row| row.get::<_, bool>(0),
            )
            .map_err(err)
    }

    /// Whether `thread_id` was ever used, deleted or not: a row in `threads` or any event.
    pub(crate) fn thread_id_used(&self, thread_id: &str) -> StoreResult<bool> {
        self.tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM threads WHERE id = ?1)
                     OR EXISTS(SELECT 1 FROM events WHERE thread_id = ?1)",
                [thread_id],
                |row| row.get::<_, bool>(0),
            )
            .map_err(err)
    }

    pub(crate) fn entity(
        &self,
        thread_id: &str,
        kind: &str,
        id: &str,
    ) -> StoreResult<Option<Value>> {
        self.tx
            .prepare_cached(
                "SELECT body FROM entities WHERE thread_id = ?1 AND kind = ?2 AND id = ?3",
            )
            .map_err(err)?
            .query_row(params![thread_id, kind, id], |row| row.get::<_, String>(0))
            .optional()
            .map_err(err)?
            .map(parse)
            .transpose()
    }

    pub(crate) fn entities(&self, thread_id: &str, kind: &str) -> StoreResult<Vec<Value>> {
        entities(&self.tx, thread_id, kind)
    }

    /// Rows of one collection whose JSON field `field` equals `value`, oldest first.
    pub(crate) fn entities_where(
        &self,
        thread_id: &str,
        kind: &str,
        field: &str,
        value: &str,
    ) -> StoreResult<Vec<Value>> {
        let mut stmt = self
            .tx
            .prepare_cached(
                "SELECT body FROM entities WHERE thread_id = ?1 AND kind = ?2
                 AND json_extract(body, ?3) = ?4 ORDER BY first_seq",
            )
            .map_err(err)?;
        let rows = json_rows(
            stmt.query_map(
                params![thread_id, kind, format!("$.{field}"), value],
                |row| row.get::<_, String>(0),
            )
            .map_err(err)?,
        )?;
        Ok(rows)
    }

    /// The newest run in an active status, read without loading the thread's other runs.
    pub(crate) fn active_run(&self, thread_id: &str) -> StoreResult<Option<Value>> {
        self.tx
            .prepare_cached(
                "SELECT body FROM entities WHERE thread_id = ?1 AND kind = 'runs'
                 AND json_extract(body, '$.status') IN ('preparing', 'starting', 'running', 'waiting')
                 ORDER BY ordinal DESC LIMIT 1",
            )
            .map_err(err)?
            .query_row([thread_id], |row| row.get::<_, String>(0))
            .optional()
            .map_err(err)?
            .map(parse)
            .transpose()
    }

    /// Whether the thread has any record of `kind`: stops at the first row of the key range.
    pub(crate) fn has(&self, thread_id: &str, kind: &str) -> StoreResult<bool> {
        self.tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM entities WHERE thread_id = ?1 AND kind = ?2)",
                params![thread_id, kind],
                |row| row.get(0),
            )
            .map_err(err)
    }

    pub(crate) fn count(&self, thread_id: &str, kind: &str) -> StoreResult<u64> {
        self.tx
            .query_row(
                "SELECT COUNT(*) FROM entities WHERE thread_id = ?1 AND kind = ?2",
                params![thread_id, kind],
                |row| row.get::<_, i64>(0),
            )
            .map(|n| n as u64)
            .map_err(err)
    }

    /// The sequence of the thread's latest stored event, or 0.
    pub(crate) fn thread_latest_sequence(&self, thread_id: &str) -> StoreResult<u64> {
        self.tx
            .query_row(
                "SELECT COALESCE(MAX(seq), 0) FROM events WHERE thread_id = ?1",
                [thread_id],
                |row| row.get::<_, i64>(0),
            )
            .map(|seq| seq.max(0) as u64)
            .map_err(err)
    }

    /// Thread rows (not deleted) whose JSON field `field` equals `value`.
    pub(crate) fn threads_where(&self, field: &str, value: &str) -> StoreResult<Vec<Value>> {
        let mut stmt = self
            .tx
            .prepare("SELECT thread FROM threads WHERE deleted = 0 AND json_extract(thread, ?1) = ?2 ORDER BY rowid")
            .map_err(err)?;
        let rows = json_rows(
            stmt.query_map(params![format!("$.{field}"), value], |row| {
                row.get::<_, String>(0)
            })
            .map_err(err)?,
        )?;
        Ok(rows)
    }

    pub(crate) fn html_cleanup_items(
        &self,
        thread_id: &str,
        mut visit: impl FnMut(String, Value, bool),
    ) -> StoreResult<()> {
        let mut stmt = self
            .tx
            .prepare(
                "WITH RECURSIVE sources(id) AS (
              SELECT ?1
              UNION
              SELECT json_extract(t.thread, '$.forkedFrom.threadId')
              FROM sources JOIN threads t USING(id)
              WHERE t.deleted = 1 AND json_extract(t.thread, '$.forkedFrom.type') = 'run'
                AND json_extract(t.thread, '$.lineage.sideChat') IS NOT 1
            ), showing(source, id, through) AS (
              SELECT sources.id, fork.id, run.ordinal
              FROM sources JOIN threads fork
                ON json_extract(fork.thread, '$.forkedFrom.threadId') = sources.id
              JOIN entities run ON run.thread_id = sources.id AND run.kind = 'runs'
                AND run.id = json_extract(fork.thread, '$.forkedFrom.runId')
              WHERE json_extract(fork.thread, '$.forkedFrom.type') = 'run'
                AND json_extract(fork.thread, '$.lineage.sideChat') IS NOT 1
                AND EXISTS (SELECT 1 FROM entities transfer WHERE transfer.thread_id = fork.id
                  AND transfer.kind = 'contextTransfers' AND json_extract(transfer.body, '$.type') = 'fork'
                  AND json_extract(transfer.body, '$.sourceThreadId') = sources.id
                  AND json_extract(transfer.body, '$.targetThreadId') = fork.id)
              UNION
              SELECT showing.source, child.id, showing.through
              FROM showing JOIN threads child
                ON json_extract(child.thread, '$.forkedFrom.threadId') = showing.id
              WHERE json_extract(child.thread, '$.forkedFrom.type') = 'run'
                AND json_extract(child.thread, '$.lineage.sideChat') IS NOT 1
                AND EXISTS (SELECT 1 FROM entities transfer WHERE transfer.thread_id = child.id
                  AND transfer.kind = 'contextTransfers' AND json_extract(transfer.body, '$.type') = 'fork'
                  AND json_extract(transfer.body, '$.sourceThreadId') = showing.id
                  AND json_extract(transfer.body, '$.targetThreadId') = child.id)
            ), retained(source, through) AS (
              SELECT showing.source, MAX(showing.through)
              FROM showing JOIN threads t ON t.id = showing.id
              WHERE t.deleted = 0 GROUP BY showing.source
            )
            SELECT t.id, item.body, COALESCE(run.ordinal, -1) <= retained.through
            FROM sources JOIN threads t USING(id)
            JOIN entities item ON item.thread_id = t.id AND item.kind = 'turnItems'
            LEFT JOIN entities run ON run.thread_id = t.id AND run.kind = 'runs'
              AND run.id = json_extract(item.body, '$.runId')
            LEFT JOIN retained ON retained.source = t.id
            WHERE t.deleted = 1 AND json_extract(item.body, '$.type') = 'dynamic_tool'",
            )
            .map_err(err)?;
        let mut rows = stmt.query([thread_id]).map_err(err)?;
        while let Some(row) = rows.next().map_err(err)? {
            let owner: String = row.get(0).map_err(err)?;
            let item = parse(row.get(1).map_err(err)?)?;
            let retained = row.get::<_, Option<bool>>(2).map_err(err)?.unwrap_or(false);
            visit(owner, item, retained);
        }
        Ok(())
    }
}
