//! Shared GPUI UI helpers for Conn: accessibility, panel chrome controls, color conversions,
//! empty states, icons, theme helpers, and the shared Tokio runtime.

use std::sync::LazyLock;

pub mod a11y;
pub mod chrome;
pub mod color;
pub mod editors;
pub mod empty_state;
pub mod file_icons;
pub mod icons;
pub mod prefs;
pub mod theme;

/// Whether the current binary is running under test (either a unit test or an app test that
/// enabled `conn-ui/test-support`).
#[must_use]
pub const fn in_test() -> bool {
    cfg!(any(test, feature = "test-support"))
}

/// Dedicated Tokio runtime shared by `conn-app` and the GPUI panel crates (GPUI's main thread
/// has no Tokio runtime).
#[expect(
    clippy::expect_used,
    reason = "without its runtime the app can reach no server, so it stops with why"
)]
pub static RT: LazyLock<tokio::runtime::Runtime> = LazyLock::new(|| {
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .thread_name("conn-client")
        .enable_all()
        .build()
        .expect("a tokio runtime")
});
