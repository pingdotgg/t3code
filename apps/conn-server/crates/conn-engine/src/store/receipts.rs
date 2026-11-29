//! Command receipts: what a handled command answered, so a retry gets the same answer.

use rusqlite::{Connection, OptionalExtension, params};
use serde_json::Value;

use super::{Store, StoreRead, StoreResult, Tx, err, parse};

/// A command's receipt: a key lookup, never a scan of the event log.
pub(crate) const RECEIPT_SQL: &str = "SELECT sequence, owner_kind, owner_id, error, command_type FROM receipts WHERE command_id = ?1";

/// The command a receipt is for, and what it answers for: a receipt replays only for its own
/// owner (T3's `aggregateKind` and `aggregateId`).
pub(crate) struct ReceiptKey<'a> {
    pub command_id: &'a str,
    pub command_type: &'a str,
    pub owner: ReceiptOwner<'a>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ReceiptOwner<'a> {
    Thread(&'a str),
    Project(&'a str),
}

impl<'a> ReceiptOwner<'a> {
    pub(super) fn kind(self) -> &'static str {
        match self {
            Self::Thread(_) => "thread",
            Self::Project(_) => "project",
        }
    }

    pub(super) fn id(self) -> Option<&'a str> {
        match self {
            Self::Thread(id) | Self::Project(id) => Some(id),
        }
    }
}

/// A command's recorded outcome. Receipts are kept for good, as T3 keeps them: a retry long
/// after, or after an undo, must not run the command again.
#[derive(Debug)]
pub(crate) struct Receipt {
    pub sequence: u64,
    /// `None` on a receipt from before receipts named an owner, when no event proves it.
    pub owner: Option<StoredOwner>,
    /// The refusal, for a refused command.
    pub refusal: Option<String>,
    pub command_type: String,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum StoredOwner {
    Thread(String),
    /// `None` on a project receipt from before receipts named their project.
    Project(Option<String>),
}

/// A command's receipt, read on any connection or write.
fn receipt_of(conn: &Connection, command_id: &str) -> StoreResult<Option<Receipt>> {
    conn.prepare_cached(RECEIPT_SQL)
        .map_err(err)?
        .query_row([command_id], |row| {
            let kind: Option<String> = row.get(1)?;
            let id: Option<String> = row.get(2)?;
            Ok(Receipt {
                sequence: row.get::<_, i64>(0)? as u64,
                owner: match (kind.as_deref(), id) {
                    (Some("thread"), Some(id)) => Some(StoredOwner::Thread(id)),
                    (Some("project"), id) => Some(StoredOwner::Project(id)),
                    _ => None,
                },
                refusal: row.get(3)?,
                command_type: row.get(4)?,
            })
        })
        .optional()
        .map_err(err)
}

/// Records a refusal under the command's id, unless the id already has a receipt.
fn refuse(conn: &Connection, key: &ReceiptKey<'_>, refusal: &str) -> StoreResult<()> {
    conn.execute(
        "INSERT OR IGNORE INTO receipts
           (command_id, command_type, sequence, owner_kind, owner_id, error)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            key.command_id,
            key.command_type,
            latest_sequence(conn, key.owner)? as i64,
            key.owner.kind(),
            key.owner.id(),
            refusal
        ],
    )
    .map(|_| ())
    .map_err(err)
}

/// The sequence a command that wrote nothing answers: its thread's latest event.
pub(super) fn latest_sequence(conn: &Connection, owner: ReceiptOwner<'_>) -> StoreResult<u64> {
    let ReceiptOwner::Thread(thread_id) = owner else {
        return Ok(0);
    };
    conn.prepare_cached("SELECT COALESCE(MAX(seq), 0) FROM events WHERE thread_id = ?1")
        .map_err(err)?
        .query_row([thread_id], |row| row.get::<_, i64>(0))
        .map(|seq| seq.max(0) as u64)
        .map_err(err)
}

impl Store {
    /// The sequence a handled command answered with, accepted or refused.
    pub(crate) fn receipt(&self, command_id: &str) -> StoreResult<Option<u64>> {
        self.reader().receipt(command_id)
    }

    /// What a handled command's receipt recorded (`CommandReceiptStore.ts`).
    pub(crate) fn outcome(&self, command_id: &str) -> StoreResult<Option<Receipt>> {
        self.reader().outcome(command_id)
    }

    /// Records a refused command, as T3's `commitRejectedCommand`, so a retry gets the same
    /// answer. A receipt already there stays.
    pub(crate) fn record_refusal(&self, key: &ReceiptKey<'_>, refusal: &str) -> StoreResult<()> {
        refuse(&self.conn, key, refusal)
    }

    pub(crate) fn accepted_first_message(
        &self,
        command_id: &str,
        thread_id: &str,
    ) -> StoreResult<bool> {
        self.reader().accepted_first_message(command_id, thread_id)
    }

    pub(crate) fn claimed_checkout(
        &self,
        command_id: &str,
        thread_id: &str,
    ) -> StoreResult<Option<Value>> {
        self.reader().claimed_checkout(command_id, thread_id)
    }

    pub(crate) fn created_run_status(&self, command_id: &str) -> StoreResult<Option<String>> {
        self.reader().created_run_status(command_id)
    }
}

impl StoreRead<'_> {
    /// The sequence a handled command answered with, accepted or refused.
    pub(crate) fn receipt(&self, command_id: &str) -> StoreResult<Option<u64>> {
        Ok(self.outcome(command_id)?.map(|receipt| receipt.sequence))
    }

    /// What a handled command's receipt recorded (`CommandReceiptStore.ts`).
    pub(crate) fn outcome(&self, command_id: &str) -> StoreResult<Option<Receipt>> {
        receipt_of(self.conn, command_id)
    }

    /// Whether `command_id` was an accepted `message.dispatch` for `thread_id` that made a run:
    /// the proof of a launch's first message (T3: "Initial message was accepted without a
    /// durable run"). Both reads are key lookups.
    pub(crate) fn accepted_first_message(
        &self,
        command_id: &str,
        thread_id: &str,
    ) -> StoreResult<bool> {
        self.conn
            .prepare_cached(
                "SELECT EXISTS(SELECT 1 FROM receipts WHERE command_id = ?1
                     AND command_type = 'message.dispatch' AND owner_kind = 'thread'
                     AND owner_id = ?2 AND error IS NULL)
                 AND EXISTS(SELECT 1 FROM events WHERE command_id = ?1 AND thread_id = ?2
                     AND type = 'run.created')",
            )
            .map_err(err)?
            .query_row(params![command_id, thread_id], |row| row.get(0))
            .map_err(err)
    }

    /// The checkout a launch's claim recorded: the `worktreePath` of the thread event that
    /// `command_id` wrote on `thread_id` (`thread.created`, or the reuse claim's
    /// `thread.metadata-updated`). `None` when no such event exists. Reads the thread's own
    /// events, through `events_by_thread`.
    pub(crate) fn claimed_checkout(
        &self,
        command_id: &str,
        thread_id: &str,
    ) -> StoreResult<Option<Value>> {
        let event: Option<String> = self
            .conn
            .query_row(
                "SELECT event FROM events WHERE thread_id = ?2 AND command_id = ?1
                   AND type IN ('thread.created', 'thread.metadata-updated')
                 ORDER BY seq LIMIT 1",
                params![command_id, thread_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(err)?;
        event
            .map(|event| parse(event).map(|e| e["payload"]["worktreePath"].clone()))
            .transpose()
    }

    pub(crate) fn created_run_status(&self, command_id: &str) -> StoreResult<Option<String>> {
        let event: Option<String> = self.conn.query_row(
            "SELECT event FROM events WHERE command_id = ?1 AND type = 'run.created' ORDER BY seq DESC LIMIT 1",
            [command_id], |row| row.get(0),
        ).optional().map_err(err)?;
        event
            .map(|event| {
                parse(event).map(|e| {
                    e["payload"]["status"]
                        .as_str()
                        .unwrap_or_default()
                        .to_owned()
                })
            })
            .transpose()
    }
}

impl Tx<'_> {
    /// What `command_id`'s receipt recorded, read inside this write.
    pub(crate) fn outcome(&self, command_id: &str) -> StoreResult<Option<Receipt>> {
        receipt_of(&self.tx, command_id)
    }

    /// Takes the command's id for this write, as T3's `insertIfAbsent`: `false` when another
    /// command holds it. The commit then fills in the sequence.
    pub(crate) fn reserve(&mut self, key: &ReceiptKey<'_>) -> StoreResult<bool> {
        let taken = self
            .tx
            .execute(
                "INSERT INTO receipts (command_id, command_type, sequence, owner_kind, owner_id)
                 VALUES (?1, ?2, 0, ?3, ?4) ON CONFLICT(command_id) DO NOTHING",
                params![
                    key.command_id,
                    key.command_type,
                    key.owner.kind(),
                    key.owner.id()
                ],
            )
            .map_err(err)?
            == 1;
        if taken {
            self.reserved = Some(key.command_id.to_owned());
        }
        Ok(taken)
    }
}
