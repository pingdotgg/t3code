//! Wall clock trait shared by `conn-server` services so unit tests can control time cleanly.

#[cfg(test)]
use std::sync::{
    Arc,
    atomic::{AtomicI64, Ordering},
};

/// Wall clock returning milliseconds since the Unix epoch.
pub trait Clock: Send + Sync + std::fmt::Debug {
    fn now_ms(&self) -> i64;
}

/// Real system wall clock using `conn_support::time::now_ms`.
#[derive(Clone, Copy, Debug, Default)]
pub struct SystemClock;

impl Clock for SystemClock {
    fn now_ms(&self) -> i64 {
        i64::try_from(conn_support::time::now_ms()).unwrap_or(i64::MAX)
    }
}

/// Wall time that follows tokio's clock: with `tokio::time::pause`, `advance` moves both.
/// [`TestClock::set`] jumps the wall time, and [`TestClock::advance_ms`] shifts it forward.
#[cfg(test)]
#[derive(Clone, Debug)]
pub struct TestClock {
    base: Arc<AtomicI64>,
    start: tokio::time::Instant,
}

#[cfg(test)]
impl TestClock {
    pub fn new(now_ms: i64) -> Self {
        Self {
            base: Arc::new(AtomicI64::new(now_ms)),
            start: tokio::time::Instant::now(),
        }
    }

    pub fn set(&self, now_ms: i64) {
        let elapsed = self.elapsed_ms();
        self.base.store(now_ms - elapsed, Ordering::SeqCst);
    }

    pub fn advance_ms(&self, delta_ms: i64) {
        self.base.fetch_add(delta_ms, Ordering::SeqCst);
    }

    fn elapsed_ms(&self) -> i64 {
        i64::try_from(self.start.elapsed().as_millis()).unwrap_or(i64::MAX)
    }
}

#[cfg(test)]
impl Clock for TestClock {
    fn now_ms(&self) -> i64 {
        self.base.load(Ordering::SeqCst) + self.elapsed_ms()
    }
}
