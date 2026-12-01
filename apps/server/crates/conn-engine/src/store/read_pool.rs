//! The read-only WAL connections that slow reads run on.

use std::path::Path;

use rusqlite::Connection;

use super::{STMT_CACHE_CAPACITY, StoreRead, StoreResult, err, stored_high};

/// Number of read-only WAL reader connections in [`ReadPool`].
const READER_POOL_SIZE: usize = 4;
/// Busy timeout for read-only WAL connections.
const READER_BUSY_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

/// A small pool of `SQLITE_OPEN_READ_ONLY` WAL reader connections so slow reads never block
/// live streaming commits on the single writer connection. Starts with one reader and lazily
/// opens additional connections up to [`READER_POOL_SIZE`] under concurrent read load.
pub(crate) struct ReadPool {
    path: std::path::PathBuf,
    conns: std::sync::Mutex<Vec<Connection>>,
    permits: std::sync::Arc<tokio::sync::Semaphore>,
    imported_through: u64,
    clock: std::sync::Arc<dyn crate::clock::Clock>,
}

impl ReadPool {
    fn open_reader(path: &Path) -> StoreResult<Connection> {
        let flags =
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let conn = Connection::open_with_flags(path, flags).map_err(err)?;
        conn.busy_timeout(READER_BUSY_TIMEOUT).map_err(err)?;
        conn.execute_batch(
            "PRAGMA query_only=ON;
             PRAGMA cache_size=-2048;
             PRAGMA mmap_size=0;",
        )
        .map_err(err)?;
        conn.set_prepared_statement_cache_capacity(STMT_CACHE_CAPACITY);
        Ok(conn)
    }

    pub(crate) fn open(
        path: &Path,
        imported_through: u64,
        clock: std::sync::Arc<dyn crate::clock::Clock>,
    ) -> StoreResult<Self> {
        let first = Self::open_reader(path)?;
        let mut conns = Vec::with_capacity(READER_POOL_SIZE);
        conns.push(first);
        Ok(Self {
            path: path.to_path_buf(),
            permits: std::sync::Arc::new(tokio::sync::Semaphore::new(READER_POOL_SIZE)),
            conns: std::sync::Mutex::new(conns),
            imported_through,
            clock,
        })
    }

    pub(crate) async fn acquire_permit(&self) -> tokio::sync::OwnedSemaphorePermit {
        self.permits
            .clone()
            .acquire_owned()
            .await
            .expect("read pool semaphore closed")
    }

    /// Runs `f` inside a deferred read transaction on a pooled WAL reader connection, pinning a
    /// consistent WAL snapshot and reading its matching `stored_high` before invoking `f`.
    pub(crate) fn run_with_permit<T>(
        &self,
        _permit: tokio::sync::OwnedSemaphorePermit,
        f: impl FnOnce(&StoreRead<'_>) -> StoreResult<T>,
    ) -> StoreResult<T> {
        struct ReturnConn<'a> {
            pool: &'a ReadPool,
            conn: Option<Connection>,
        }
        impl Drop for ReturnConn<'_> {
            fn drop(&mut self) {
                if let Some(conn) = self.conn.take() {
                    crate::lock(&self.pool.conns).push(conn);
                }
            }
        }
        let conn = match crate::lock(&self.conns).pop() {
            Some(conn) => conn,
            None => Self::open_reader(&self.path)?,
        };
        let mut guard = ReturnConn {
            pool: self,
            conn: Some(conn),
        };
        let conn = guard.conn.as_mut().expect("connection present");
        let tx = conn.transaction().map_err(err)?;
        let high = stored_high(&tx)?;
        let reader = StoreRead {
            conn: &tx,
            high,
            imported_through: self.imported_through,
            clock: self.clock.as_ref(),
        };
        let result = f(&reader);
        drop(tx);
        result
    }
}
