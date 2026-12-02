//! The Conn server: HTTP and WebSocket listener, pairing endpoints, method table.

pub mod acp_mcp_bridge;
pub mod attention;
pub mod auth;
pub mod cli;
pub mod console;
pub mod diagnostics;
pub mod environment;
pub mod events;
pub mod feature_ports;
pub mod home;
pub mod host;
pub mod http;
pub mod idle_compaction;
pub mod instances;
pub mod keybindings;
pub mod laravel_app;
pub mod limits;
pub mod local_servers;
pub mod managed;
pub mod methods;
pub mod model_manifest;
pub mod models;
pub mod oauth;
pub mod orbit_link;
pub mod peers;
mod project;
pub mod reload;
pub mod restart;
pub mod routes;
pub mod scopes;
pub mod serve;
pub mod services;
pub mod session;
pub mod settings;
pub mod settlement;
pub mod t3_carry;
pub mod table;
pub mod text_generation;
pub mod thread_push;
pub mod trace_diagnostics;
mod workflow_script;
pub mod worktree_cleanup;

pub use http::{AppState, router};
use table::MethodTable;

/// Builds the method table with every area registered.
pub fn method_table(deps: &methods::Deps) -> MethodTable {
    let mut table = MethodTable::new();
    methods::register_all(&mut table, deps);
    table
}

/// Locks a std mutex. A poisoned lock means a thread panicked while it held the lock: a bug.
/// With `panic = "abort"` a release build stops at the panic itself.
pub(crate) fn lock<T>(mutex: &std::sync::Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().expect("conn-server lock poisoned")
}
