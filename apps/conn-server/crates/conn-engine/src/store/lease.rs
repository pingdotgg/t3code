//! An engine's lease on the store: only the engine that took it last may write.

use rusqlite::{Connection, OptionalExtension};

use super::{Store, StoreResult, err, stored_high};

/// An engine's lease on the store: the `engine_epoch` it took at open, and the flag its drop
/// raises. Every write checks both in its own transaction, so a dropped or replaced engine
/// never writes again (T3 scopes its workers to the runtime that owns the database).
#[derive(Clone)]
pub(crate) struct Owner {
    epoch: i64,
    released: std::sync::Arc<std::sync::atomic::AtomicBool>,
}

impl Owner {
    pub(crate) fn epoch(&self) -> Option<i64> {
        (!self.released.load(std::sync::atomic::Ordering::SeqCst)).then_some(self.epoch)
    }
}

/// Whether a single-statement write may go ahead ([`Store::lease`]).
pub(crate) enum Lease {
    /// No engine took the store: write freely.
    Unowned,
    /// The statement checks this epoch against `meta.engine_epoch` itself.
    Held(i64),
    /// This engine was dropped: write nothing.
    Released,
}

impl Lease {
    /// The epoch a statement's [`lease_guard`] binds; `None` for a store no engine owns.
    pub(crate) fn guard(&self) -> Option<i64> {
        match self {
            Self::Held(epoch) => Some(*epoch),
            Self::Unowned | Self::Released => None,
        }
    }
}

/// The guard a single statement adds, with its epoch bound to `?{n}`.
pub(crate) fn lease_guard(n: usize) -> String {
    format!("(?{n} IS NULL OR ?{n} = (SELECT value FROM meta WHERE key = 'engine_epoch'))")
}

/// A start its caller gave up on before it took the store.
pub(super) const ABANDONED: &str =
    "store: the engine's start was abandoned before it took the store";

/// A write by an engine that no longer owns the store.
pub(crate) const NOT_OWNER: &str = "store: this engine no longer owns the database";

/// Whether `owner` still holds the store, read in `conn`'s open transaction.
pub(crate) fn owns(conn: &Connection, owner: Option<&Owner>) -> StoreResult<bool> {
    let Some(owner) = owner else { return Ok(true) };
    let Some(epoch) = owner.epoch() else {
        return Ok(false);
    };
    let current: Option<i64> = conn
        .prepare_cached("SELECT value FROM meta WHERE key = 'engine_epoch'")
        .map_err(err)?
        .query_row([], |row| row.get(0))
        .optional()
        .map_err(err)?;
    Ok(current == Some(epoch))
}

impl Store {
    /// Makes this store's engine the one that may write: a newer epoch fences every engine
    /// that opened the database before. Returns the flag that releases the lease on drop.
    ///
    /// `abandoned` is read under the lease's write lock: a start its caller gave up on before
    /// that takes nothing, so it cannot fence an engine that opened after it.
    pub(crate) fn take_ownership(
        &mut self,
        abandoned: Option<&std::sync::atomic::AtomicBool>,
    ) -> StoreResult<std::sync::Arc<std::sync::atomic::AtomicBool>> {
        let tx = self
            .conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(err)?;
        if abandoned.is_some_and(|a| a.load(std::sync::atomic::Ordering::SeqCst)) {
            return Err(ABANDONED.into());
        }
        let epoch: i64 = tx
            .query_row(
                "INSERT INTO meta (key, value) VALUES ('engine_epoch', 1)
                 ON CONFLICT (key) DO UPDATE SET value = value + 1
                 RETURNING value",
                [],
                |row| row.get(0),
            )
            .map_err(err)?;
        // An older engine may have committed since `open` read the sequence; none can now.
        let high = stored_high(&tx)?;
        tx.commit().map_err(err)?;
        self.next_seq = high + 1;
        self.published.send_replace(high);
        let released = std::sync::Arc::default();
        self.owner = Some(Owner {
            epoch,
            released: std::sync::Arc::clone(&released),
        });
        // Repairs append domain events, so they need the same lease as a user command.
        self.restore_native_child_threads()?;
        Ok(released)
    }

    pub(crate) fn owner(&self) -> Option<&Owner> {
        self.owner.as_ref()
    }

    /// Whether this engine still holds the store, by the durable epoch and its drop flag.
    pub(crate) fn owns_store(&self) -> StoreResult<bool> {
        owns(&self.conn, self.owner())
    }

    /// What a write outside [`Tx`] must check (`Owner`).
    pub(crate) fn lease(&self) -> Lease {
        match &self.owner {
            None => Lease::Unowned,
            Some(owner) => owner.epoch().map_or(Lease::Released, Lease::Held),
        }
    }
}
