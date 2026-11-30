//! Which MCP servers this client signed in to, so their sign-in notices settle.
//!
//! The server keeps no "signed in" mark on a `system_notice`, so the client remembers each
//! sign-in for the session: a notice from before it reads as signed in, a newer one asks again.

use std::collections::HashMap;

/// Sign-ins this session finished, keyed by environment, thread and server.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct McpSignIns {
    signed_in_at: HashMap<(String, String, String), i64>,
}

impl McpSignIns {
    /// Records that `server` on `thread_id` in `environment` signed in at `at_ms`.
    pub fn record(&mut self, environment: &str, thread_id: &str, server: &str, at_ms: i64) {
        let at = self
            .signed_in_at
            .entry((
                environment.to_owned(),
                thread_id.to_owned(),
                server.to_owned(),
            ))
            .or_insert(at_ms);
        *at = (*at).max(at_ms);
    }

    /// True when a sign-in at or after `notice_at_ms` settles this notice. A notice with no
    /// timestamp settles on any sign-in.
    #[must_use]
    pub fn is_signed_in(
        &self,
        environment: &str,
        thread_id: &str,
        server: &str,
        notice_at_ms: Option<i64>,
    ) -> bool {
        self.signed_in_at
            .get(&(
                environment.to_owned(),
                thread_id.to_owned(),
                server.to_owned(),
            ))
            .is_some_and(|at| *at >= notice_at_ms.unwrap_or(i64::MIN))
    }
}

#[cfg(test)]
mod tests {
    use super::McpSignIns;

    #[test]
    fn a_sign_in_settles_older_notices_and_a_newer_notice_asks_again() {
        let mut sign_ins = McpSignIns::default();
        assert!(!sign_ins.is_signed_in("env", "t1", "linear", Some(100)));

        sign_ins.record("env", "t1", "linear", 200);
        assert!(sign_ins.is_signed_in("env", "t1", "linear", Some(100)));
        assert!(sign_ins.is_signed_in("env", "t1", "linear", Some(200)));
        assert!(sign_ins.is_signed_in("env", "t1", "linear", None));
        assert!(!sign_ins.is_signed_in("env", "t1", "linear", Some(201)));

        // An older timestamp never rolls a sign-in back.
        sign_ins.record("env", "t1", "linear", 50);
        assert!(sign_ins.is_signed_in("env", "t1", "linear", Some(150)));
    }

    #[test]
    fn sign_ins_do_not_cross_environments_threads_or_servers() {
        let mut sign_ins = McpSignIns::default();
        sign_ins.record("env", "t1", "linear", 200);
        assert!(!sign_ins.is_signed_in("other", "t1", "linear", Some(100)));
        assert!(!sign_ins.is_signed_in("env", "t2", "linear", Some(100)));
        assert!(!sign_ins.is_signed_in("env", "t1", "github", Some(100)));
    }
}
