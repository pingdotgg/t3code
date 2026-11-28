//! The Database panel's backend: a read-only runner for MySQL/MariaDB, PostgreSQL and SQLite
//! (Conn's `apps/desktop/src/ipc/methods/database.ts`), its SSH tunnel (`sshTunnel.ts`), and the
//! panel's pure connection logic (`apps/web/src/database/databaseApi.ts`).
//!
//! The panel keeps one [`DatabaseRunner`] and calls [`DatabaseRunner::run`], or the typed
//! wrappers in [`api`]. External/Vault credential references (`vault_item_id`) are resolved
//! through an optional [`DatabaseCredentialResolver`]; without one, they fail with
//! [`VAULT_UNSUPPORTED`].
#![forbid(unsafe_code)]

pub mod api;
#[cfg(feature = "runner")]
mod cells;
pub mod client;
pub mod protocol;
#[cfg(feature = "runner")]
mod runner;
mod sql;
#[cfg(feature = "runner")]
pub mod ssh_tunnel;
mod types;

#[cfg(all(test, feature = "runner"))]
mod tests;

pub use client::DatabaseHelperClient;
#[cfg(feature = "runner")]
pub use runner::{DatabaseRunner, IDLE, MAX_SQL_LENGTH, ROW_LIMIT, TIMEOUT};
pub use types::{
    CredentialFuture, DatabaseColumn, DatabaseConnection, DatabaseCredentialResolver,
    DatabaseDriver, DatabaseExecutor, DatabaseOperation, DatabaseRequest, DatabaseResponse,
    DatabaseRow, DatabaseSsh, DatabaseTls, ResolvedDatabaseCredential, RunFuture,
    VAULT_UNSUPPORTED,
};

/// Whether `sql` starts with a statement the panel runs (`select`, `with`, `show`, `describe`,
/// `desc`, `explain`, `values`, `table`, `pragma`), after leading comments.
pub fn is_reading_statement(sql: &str) -> bool {
    sql::is_reading(sql)
}
