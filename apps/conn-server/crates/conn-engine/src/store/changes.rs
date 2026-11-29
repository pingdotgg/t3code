//! Event reads for resumes and replays, and the retention that bounds them.

use rusqlite::{Connection, params};
use serde_json::{Value, json};

use super::schema::row_event_types;
use super::{Store, StoreRead, StoreResult, err, parse};

/// The sequences of a thread's rows changed after `?2` and of its rowless events after it,
/// each input bounded to its first `?3` by sequence.
#[cfg(test)]
pub(super) const CHANGED_SEQS_SQL: &str = concat!(
    "SELECT seq FROM (SELECT seq FROM entities INDEXED BY entities_by_seq
       WHERE thread_id = ?1 AND seq > ?2 ORDER BY seq LIMIT ?3)
     UNION SELECT seq FROM (SELECT seq FROM events WHERE thread_id = ?1 AND seq > ?2
       AND type NOT IN (",
    row_event_types!(),
    ") ORDER BY seq LIMIT ?3)"
);

const THREAD_CHANGES_SQL: &str = concat!(
    "SELECT seq, event FROM events WHERE seq IN (
     SELECT seq FROM (SELECT seq FROM entities INDEXED BY entities_by_seq
       WHERE thread_id = ?1 AND seq > ?2 ORDER BY seq LIMIT ?3)
     UNION SELECT seq FROM (SELECT seq FROM events WHERE thread_id = ?1 AND seq > ?2
       AND type NOT IN (",
    row_event_types!(),
    ") ORDER BY seq LIMIT ?3)) ORDER BY seq LIMIT ?3"
);

/// Whether a thread's rows changed after `?2` hold a rolled-back run, or its events a second
/// `thread.created`. The runs are picked from `entities_by_seq` alone, which holds `kind`, so
/// only their bodies are read. The rowless-event filter lets `thread.created` use its index.
pub(super) const NEED_RESET_SQL: &str = concat!(
    "SELECT EXISTS (SELECT 1 FROM entities WHERE thread_id = ?1 AND kind = 'runs'
       AND id IN (SELECT id FROM entities INDEXED BY entities_by_seq
         WHERE thread_id = ?1 AND seq > ?2 AND kind = 'runs')
       AND json_extract(body, '$.status') = 'rolled_back')
     OR EXISTS (SELECT 1 FROM events WHERE thread_id = ?1 AND seq > ?2
       AND type = 'thread.created' AND type NOT IN (",
    row_event_types!(),
    "))"
);

/// A committed command or run event: `(sequence, thread id, event)`.
pub(crate) type CommandEvent = (u64, String, Value);

/// Shell changes kept for resuming streams. An older cursor gets a fresh snapshot instead.
pub(super) const SHELL_CHANGES_KEEP: i64 = 1024;
/// Streaming (`streaming = 1`) events within this many sequences of high water are kept for
/// live and resuming streams; older superseded streaming rows no longer referenced by
/// `entities.seq` are pruned during periodic maintenance.
pub(super) const STREAMING_EVENTS_KEEP: u64 = 1024;
/// Bound per-maintenance deletion so a large backlog of old streaming rows drains smoothly.
pub(super) const STREAMING_PRUNE_BATCH: i64 = 1024;

/// Retention runs when the sequence crosses a multiple of this, not on every commit.
pub(super) const PRUNE_EVERY: u64 = 256;

pub(super) const PRUNE_STREAMING_EVENTS_SQL: &str = "DELETE FROM events
 WHERE seq IN (
   SELECT e.seq FROM events e INDEXED BY events_streaming_by_seq
   WHERE e.streaming = 1
     AND e.seq <= ?1
     AND NOT EXISTS (
       SELECT 1 FROM entities INDEXED BY entities_by_seq
       WHERE entities.thread_id = e.thread_id
         AND entities.seq = e.seq
     )
   ORDER BY e.seq
   LIMIT ?2
 )";

/// [`Store::thread_replay_stats`].
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct ReplayStats {
    pub(crate) events: u64,
    /// The bytes of the events' payload JSON.
    pub(crate) payload_bytes: u64,
    /// Whether one of them is `thread.created`.
    pub(crate) has_create: bool,
}

impl Store {
    #[cfg(test)]
    pub(crate) fn thread_events_after(
        &self,
        thread_id: &str,
        after: u64,
        limit: usize,
    ) -> StoreResult<Vec<(u64, Value)>> {
        self.reader().thread_events_after(thread_id, after, limit)
    }

    #[cfg(test)]
    pub(crate) fn stored_events_after(&self, after: u64, limit: usize) -> StoreResult<Vec<Value>> {
        self.reader().stored_events_after(after, limit)
    }

    #[cfg(test)]
    pub(crate) fn command_events_after(
        &self,
        after: u64,
        limit: usize,
    ) -> StoreResult<(Vec<CommandEvent>, u64)> {
        self.reader().command_events_after(after, limit)
    }

    #[cfg(test)]
    pub(crate) fn command_events(&self, command_id: &str) -> StoreResult<Vec<Value>> {
        self.reader().command_events(command_id)
    }

    #[cfg(test)]
    pub(crate) fn thread_replay_stats(
        &self,
        thread_id: &str,
        after: u64,
        limit: usize,
    ) -> StoreResult<ReplayStats> {
        self.reader().thread_replay_stats(thread_id, after, limit)
    }

    #[cfg(test)]
    pub(crate) fn thread_changes_after(
        &self,
        thread_id: &str,
        after: u64,
        limit: usize,
    ) -> StoreResult<Vec<(u64, Value)>> {
        self.reader().thread_changes_after(thread_id, after, limit)
    }

    #[cfg(test)]
    pub(crate) fn thread_changes_if_fit(
        &self,
        thread_id: &str,
        after: u64,
        max_items: usize,
        max_bytes: u64,
    ) -> StoreResult<Option<Vec<(u64, Value)>>> {
        self.reader()
            .thread_changes_if_fit(thread_id, after, max_items, max_bytes)
    }

    #[cfg(test)]
    pub(crate) fn thread_changes_need_reset(
        &self,
        thread_id: &str,
        after: u64,
    ) -> StoreResult<bool> {
        self.reader().thread_changes_need_reset(thread_id, after)
    }

    #[cfg(test)]
    pub(crate) fn event_count(&self, thread_id: &str) -> u64 {
        self.conn
            .query_row(
                "SELECT COUNT(*) FROM events WHERE thread_id = ?1",
                [thread_id],
                |row| row.get::<_, i64>(0),
            )
            .unwrap_or(0) as u64
    }
}

impl StoreRead<'_> {
    /// Stored events recorded for one command, in order.
    #[cfg(test)]
    pub(crate) fn command_events(&self, command_id: &str) -> StoreResult<Vec<Value>> {
        let mut stmt = self
            .conn
            .prepare("SELECT event FROM events WHERE command_id = ?1 ORDER BY seq")
            .map_err(err)?;
        let rows = stmt
            .query_map([command_id], |row| row.get::<_, String>(0))
            .map_err(err)?
            .map(|row| parse(row.map_err(err)?))
            .collect::<StoreResult<Vec<_>>>()?;
        Ok(rows)
    }

    /// What a resume from `after` would replay (`getAgentReplayStats`), read from at most the
    /// first `limit` events of the thread after it, in sequence order, without decoding them.
    pub(crate) fn thread_replay_stats(
        &self,
        thread_id: &str,
        after: u64,
        limit: usize,
    ) -> StoreResult<ReplayStats> {
        self.conn
            .prepare_cached(
                "SELECT COUNT(*),
                        COALESCE(SUM(LENGTH(CAST(json_extract(event, '$.payload') AS BLOB))), 0),
                        COALESCE(MAX(type = 'thread.created'), 0)
                 FROM (SELECT event, type FROM events WHERE thread_id = ?1 AND seq > ?2
                       ORDER BY seq LIMIT ?3)",
            )
            .map_err(err)?
            .query_row(params![thread_id, after as i64, limit as i64], |row| {
                Ok(ReplayStats {
                    events: row.get::<_, i64>(0)? as u64,
                    payload_bytes: row.get::<_, i64>(1)? as u64,
                    has_create: row.get(2)?,
                })
            })
            .map_err(err)
    }

    /// Stored events of one thread after `after`, at most `limit`, as `(sequence, event)`.
    pub(crate) fn thread_events_after(
        &self,
        thread_id: &str,
        after: u64,
        limit: usize,
    ) -> StoreResult<Vec<(u64, Value)>> {
        let mut stmt = self
            .conn
            .prepare_cached(
                "SELECT seq, event FROM events WHERE thread_id = ?1 AND seq > ?2 ORDER BY seq LIMIT ?3",
            )
            .map_err(err)?;
        let rows = stmt
            .query_map(params![thread_id, after as i64, limit as i64], |row| {
                Ok((row.get::<_, i64>(0)? as u64, row.get::<_, String>(1)?))
            })
            .map_err(err)?
            .map(|row| {
                let (seq, text) = row.map_err(err)?;
                Ok((seq, parse(text)?))
            })
            .collect::<StoreResult<Vec<_>>>()?;
        Ok(rows)
    }

    /// One page of "what changed since `after`" for a thread: for each row changed after it,
    /// the stored event that last wrote the row, and every event after it that writes no row,
    /// at most `limit`, by sequence. Its size follows the changed rows, not the event count.
    pub(crate) fn thread_changes_after(
        &self,
        thread_id: &str,
        after: u64,
        limit: usize,
    ) -> StoreResult<Vec<(u64, Value)>> {
        let mut stmt = self.conn.prepare_cached(THREAD_CHANGES_SQL).map_err(err)?;
        let rows = stmt
            .query_map(params![thread_id, after as i64, limit as i64], |row| {
                Ok((row.get::<_, i64>(0)? as u64, row.get::<_, String>(1)?))
            })
            .map_err(err)?
            .map(|row| {
                let (seq, text) = row.map_err(err)?;
                Ok((seq, parse(text)?))
            })
            .collect::<StoreResult<Vec<_>>>()?;
        Ok(rows)
    }

    /// The changes after `after` when they fit a catch-up, as [`Self::thread_changes_after`]
    /// returns them: at most `max_items` changed rows and rowless events, and at most
    /// `max_bytes` of their stored events. `None` when they do not. Reads at most
    /// `max_items + 1` events, so a long gap costs no more than a short one to judge.
    pub(crate) fn thread_changes_if_fit(
        &self,
        thread_id: &str,
        after: u64,
        max_items: usize,
        max_bytes: u64,
    ) -> StoreResult<Option<Vec<(u64, Value)>>> {
        let mut stmt = self.conn.prepare_cached(THREAD_CHANGES_SQL).map_err(err)?;
        let mut rows = stmt
            .query(params![thread_id, after as i64, (max_items + 1) as i64])
            .map_err(err)?;
        let mut texts = Vec::new();
        let mut bytes = 0u64;
        while let Some(row) = rows.next().map_err(err)? {
            let text: String = row.get(1).map_err(err)?;
            bytes += text.len() as u64;
            if texts.len() == max_items || bytes > max_bytes {
                return Ok(None);
            }
            texts.push((row.get::<_, i64>(0).map_err(err)? as u64, text));
        }
        texts
            .into_iter()
            .map(|(seq, text)| Ok((seq, parse(text)?)))
            .collect::<StoreResult<Vec<_>>>()
            .map(Some)
    }

    /// Whether rows a client holds as of `after` can no longer be patched by changed rows: a
    /// run rolled back after it (the server now hides rows), or the thread was created again.
    pub(crate) fn thread_changes_need_reset(
        &self,
        thread_id: &str,
        after: u64,
    ) -> StoreResult<bool> {
        self.conn
            .prepare_cached(NEED_RESET_SQL)
            .map_err(err)?
            .query_row(params![thread_id, after as i64], |row| row.get(0))
            .map_err(err)
    }

    /// Committed `command_execution` item updates and run updates of every thread after
    /// `after`, at most `limit`, as `(sequence, thread id, event)`, and the sequence the read
    /// covered: the high water for a short page, so rows that match nothing are read once.
    pub(crate) fn command_events_after(
        &self,
        after: u64,
        limit: usize,
    ) -> StoreResult<(Vec<CommandEvent>, u64)> {
        let high = self.high_water();
        let mut stmt = self
            .conn
            .prepare_cached(
                "SELECT seq, thread_id, event FROM events WHERE seq > ?1 AND seq <= ?3
                 AND (type = 'run.updated' OR (type = 'turn-item.updated'
                   AND json_extract(event, '$.payload.type') = 'command_execution'))
                 ORDER BY seq LIMIT ?2",
            )
            .map_err(err)?;
        let rows = stmt
            .query_map(params![after as i64, limit as i64, high as i64], |row| {
                Ok((
                    row.get::<_, i64>(0)? as u64,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })
            .map_err(err)?
            .map(|row| {
                let (seq, thread_id, text) = row.map_err(err)?;
                Ok((seq, thread_id, parse(text)?))
            })
            .collect::<StoreResult<Vec<_>>>()?;
        let through = match rows.last() {
            Some((seq, _, _)) if rows.len() == limit => *seq,
            _ => high.max(after),
        };
        Ok((rows, through))
    }

    /// One page of the whole event log after `after`, oldest first, as
    /// `OrchestrationV2StoredEvent` rows (`sequence`, `commandId`, `event`).
    pub(crate) fn stored_events_after(&self, after: u64, limit: usize) -> StoreResult<Vec<Value>> {
        let mut stmt = self
            .conn
            .prepare_cached(
                "SELECT seq, command_id, event FROM events WHERE seq > ?1 ORDER BY seq LIMIT ?2",
            )
            .map_err(err)?;
        let rows = stmt
            .query_map(params![after as i64, limit as i64], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })
            .map_err(err)?
            .map(|row| {
                let (seq, command_id, text) = row.map_err(err)?;
                Ok(json!({"sequence": seq, "commandId": command_id, "event": parse(text)?}))
            })
            .collect::<StoreResult<Vec<_>>>()?;
        Ok(rows)
    }
}

/// Bounds the tables that only serve resumes and retries, and prunes superseded `streaming = 1`
/// rows older than [`STREAMING_EVENTS_KEEP`] that are no longer referenced by `entities.seq`.
pub(super) fn prune(conn: &Connection, high: u64) -> StoreResult<()> {
    conn.prepare_cached(
        "INSERT INTO meta (key, value)
         SELECT 'shell_pruned_through', seq FROM shell_changes ORDER BY seq DESC LIMIT 1 OFFSET ?1
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    )
    .map_err(err)?
    .execute([SHELL_CHANGES_KEEP])
    .map_err(err)?;
    conn.prepare_cached(
        "DELETE FROM shell_changes WHERE seq <= COALESCE(
           (SELECT value FROM meta WHERE key = 'shell_pruned_through'), 0)",
    )
    .map_err(err)?
    .execute([])
    .map_err(err)?;
    if let Some(cutoff) = high.checked_sub(STREAMING_EVENTS_KEEP)
        && cutoff > 0
    {
        conn.prepare_cached(PRUNE_STREAMING_EVENTS_SQL)
            .map_err(err)?
            .execute(params![cutoff as i64, STREAMING_PRUNE_BATCH])
            .map_err(err)?;
    }
    Ok(())
}
