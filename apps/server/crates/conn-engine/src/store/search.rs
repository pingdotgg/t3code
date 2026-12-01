//! The message search index: what a message reads as, folded, and the refold after an upgrade.

use rusqlite::{Connection, params};
#[cfg(test)]
use serde_json::Value;

use super::{Store, StoreResult, err};

impl Store {
    #[cfg(test)]
    pub(crate) fn search_threads(&self, input: &Value) -> StoreResult<Value> {
        self.reader().search_threads(input)
    }

    #[cfg(test)]
    pub(crate) fn search_thread(&self, input: &Value) -> StoreResult<Value> {
        self.reader().search_thread(input)
    }
}

/// `readableSearchText` in T3's `messageSearchIndex.ts`: a message as it reads, a citation as
/// its text and comment, and a link label without its markdown escapes (a file mention stores
/// `__init__.py` as `[\_\_init\_\_.py](...)`). `None` when that is the stored text.
pub(crate) fn readable_search_text(text: &str) -> Option<String> {
    let plain = crate::citations::to_plain_text(text);
    let readable = unescape_link_labels(&plain);
    (readable != text).then_some(readable)
}

/// T3's `LINK_LABEL` (`(!?\[)([^\]\n]*)(\]\([^)\s]*\))`), with `\*` and `\_` in each label
/// unescaped.
fn unescape_link_labels(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some((before, after)) = rest.split_once('[') {
        out.push_str(before);
        out.push('[');
        // `label](href)`: the label stops at `]` or a line end, the href at `)` or a space.
        let link = after.find([']', '\n']).and_then(|end| {
            let label = after.get(..end)?;
            let tail = after.get(end..)?.strip_prefix("](")?;
            let end = tail.find(|c: char| c == ')' || c.is_whitespace())?;
            let href = tail.get(..end)?;
            let rest = tail.get(end..)?.strip_prefix(')')?;
            Some((label, href, rest))
        });
        match link {
            Some((label, href, tail)) => {
                out.push_str(&label.replace("\\*", "*").replace("\\_", "_"));
                out.push_str("](");
                out.push_str(href);
                out.push(')');
                rest = tail;
            }
            None => rest = after,
        }
    }
    out.push_str(rest);
    out
}

/// Puts the final text of one message into `message_search` as it reads, replacing an older
/// version.
pub(super) fn index_message(
    conn: &Connection,
    thread_id: &str,
    message_id: &str,
    text: &str,
) -> StoreResult<()> {
    conn.execute(
        "INSERT OR IGNORE INTO message_keys (thread_id, message_id) VALUES (?1, ?2)",
        params![thread_id, message_id],
    )
    .map_err(err)?;
    let id: i64 = conn
        .query_row(
            "SELECT id FROM message_keys WHERE thread_id = ?1 AND message_id = ?2",
            params![thread_id, message_id],
            |row| row.get(0),
        )
        .map_err(err)?;
    write_search_entry(conn, id, text)
}

/// The index row of the keyed message `id`: its readable text, folded. Every message write
/// goes through here; the upgrade and the T3 import fold the same way
/// ([`refold_message_search`]).
fn write_search_entry(conn: &Connection, id: i64, text: &str) -> StoreResult<()> {
    let readable = readable_search_text(text);
    conn.execute("DELETE FROM message_search WHERE rowid = ?1", [id])
        .map_err(err)?;
    conn.execute(
        "INSERT INTO message_search (rowid, text) VALUES (?1, ?2)",
        params![id, crate::fold::fold(readable.as_deref().unwrap_or(text))],
    )
    .map_err(err)?;
    Ok(())
}

/// The fold the search index holds, in the `meta` row `message_search_folded`: 1 was the first
/// fold, which also took marks off other scripts' letters; 2 lowercased as Rust does; 3 folds
/// with SQLite's own table, as T3's index (`fold.rs`); 4 folds the message as it reads
/// ([`readable_search_text`]). A `meta` mark, not a schema version, so
/// this step composes with versioned steps in any order.
const MESSAGE_SEARCH_FOLD: i64 = 4;
/// Messages between two progress lines of a refold.
const REFOLD_REPORT_EVERY: u64 = 10_000;
/// The most text a refold batch holds before it writes, with `REFOLD_BATCH_ROWS` rows at most.
/// A row larger than this is folded alone.
pub(super) const REFOLD_BATCH_BYTES: usize = 4 << 20;
const REFOLD_BATCH_ROWS: usize = 500;

/// What a refold of the search index reports. Its lines carry T3's migration messages, which the
/// desktop reads in the server's output: while a refold runs, it waits past its readiness limit
/// instead of reporting a failed start.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Refold {
    Started { messages: u64 },
    Progress { done: u64, messages: u64 },
    Finished,
}

impl Refold {
    pub(crate) fn line(self) -> String {
        use conn_contract::{
            DATABASE_MIGRATION_PROGRESS_MESSAGE, DATABASE_MIGRATIONS_FINISHED_MESSAGE,
            DATABASE_MIGRATIONS_STARTED_MESSAGE,
        };
        match self {
            Self::Started { messages } => format!(
                "{DATABASE_MIGRATIONS_STARTED_MESSAGE} to fold the message search index \
                 ({messages} messages, once)"
            ),
            Self::Progress { done, messages } => format!(
                "{DATABASE_MIGRATION_PROGRESS_MESSAGE}: message search index, {done} of \
                 {messages} messages"
            ),
            Self::Finished => {
                format!("{DATABASE_MIGRATIONS_FINISHED_MESSAGE} (message search index folded)")
            }
        }
    }
}

/// Folds the search index again from the messages when it holds an older fold, in one
/// transaction, and marks it done. Reports only when there is a message to fold.
pub(super) fn refold_message_search_once(
    conn: &Connection,
    report: &mut dyn FnMut(Refold),
) -> StoreResult<()> {
    let folded: i64 = conn
        .query_row(
            "SELECT COALESCE((SELECT value FROM meta WHERE key = 'message_search_folded'), 0)",
            [],
            |row| row.get(0),
        )
        .map_err(err)?;
    if folded >= MESSAGE_SEARCH_FOLD {
        return Ok(());
    }
    let messages: i64 = conn
        .query_row("SELECT COUNT(*) FROM message_keys", [], |row| row.get(0))
        .map_err(err)?;
    let messages = u64::try_from(messages).unwrap_or(0);
    if messages > 0 {
        report(Refold::Started { messages });
    }
    let tx = conn.unchecked_transaction().map_err(err)?;
    let mut reported = 0;
    refold_message_search(&tx, &mut |done| {
        if done / REFOLD_REPORT_EVERY > reported / REFOLD_REPORT_EVERY {
            reported = done;
            report(Refold::Progress { done, messages });
        }
    })?;
    tx.execute(
        "INSERT OR REPLACE INTO meta (key, value) VALUES ('message_search_folded', ?1)",
        [MESSAGE_SEARCH_FOLD],
    )
    .map_err(err)?;
    tx.commit().map_err(err)?;
    if messages > 0 {
        report(Refold::Finished);
    }
    Ok(())
}

/// The index rows after `?1` with their message texts, read in id order without a sort, so a
/// batch reads only the rows it holds.
pub(super) const REFOLD_ROWS_SQL: &str =
    "SELECT k.id, s.text, COALESCE(json_extract(e.body, '$.text'), '')
     FROM message_keys k
     CROSS JOIN message_search s ON s.rowid = k.id
     CROSS JOIN entities e ON e.thread_id = k.thread_id
       AND e.kind = 'messages' AND e.id = k.message_id
     WHERE k.id > ?1 ORDER BY k.id";

/// Folds every `message_search` text again from its message's readable text, so an older
/// fold is rebuilt. It reads rows in id order while their texts fit [`REFOLD_BATCH_BYTES`] and the row
/// cap, so a store of large messages never holds more than the budget at once. `progress` hears
/// the messages read so far after each batch. A row whose message is gone keeps its text.
pub(crate) fn refold_message_search(
    conn: &Connection,
    progress: &mut dyn FnMut(u64),
) -> StoreResult<()> {
    let mut stmt = conn.prepare(REFOLD_ROWS_SQL).map_err(err)?;
    let mut after = i64::MIN;
    let mut done = 0;
    loop {
        let mut batch: Vec<(i64, String, String)> = Vec::new();
        let mut bytes = 0;
        {
            let mut rows = stmt.query([after]).map_err(err)?;
            while batch.len() < REFOLD_BATCH_ROWS
                && let Some(row) = rows.next().map_err(err)?
            {
                let row: (i64, String, String) = (
                    row.get(0).map_err(err)?,
                    row.get(1).map_err(err)?,
                    row.get(2).map_err(err)?,
                );
                let size = row.1.len() + row.2.len();
                // A row that would pass the budget is read again as the next batch's first.
                if !batch.is_empty() && bytes + size > REFOLD_BATCH_BYTES {
                    break;
                }
                bytes += size;
                batch.push(row);
                if bytes >= REFOLD_BATCH_BYTES {
                    break;
                }
            }
        }
        let Some(&(last, ..)) = batch.last() else {
            return Ok(());
        };
        done += batch.len() as u64;
        for (rowid, stored, text) in batch {
            let readable = readable_search_text(&text);
            let folded = crate::fold::fold(readable.as_deref().unwrap_or(&text));
            if folded != stored {
                conn.execute(
                    "UPDATE message_search SET text = ?2 WHERE rowid = ?1",
                    params![rowid, folded],
                )
                .map_err(err)?;
            }
        }
        progress(done);
        after = last;
    }
}
