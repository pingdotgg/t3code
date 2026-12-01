//! The turn starts a Stop must know about.

use rusqlite::OptionalExtension;

use super::{StoreResult, Tx, err};

/// The turn starts a Stop must know about, kept beside the store so a command decides under
/// the store lock (T3's Stop plans under the thread lock from the stored provider turns).
///
/// A run's provider turn is *accepted* once `Session::start_turn` returned for it; before
/// that, Stop ends the run at once and abandons the start ("before provider start" in T3's
/// `dispatchRunInterrupt`). Each set holds only runs of threads whose start is in flight or
/// whose run is still active, and each is capped at [`START_LEDGER_CAP`].
#[derive(Clone, Default)]
pub(super) struct StartLedger {
    /// Run id to its thread id.
    accepted: std::collections::HashMap<String, String>,
    abandoned: std::collections::HashSet<String>,
}

/// More entries than this means runs ended on a path that did not forget them; the oldest
/// cannot be told apart, so the set is pruned to the runs that are still active.
const START_LEDGER_CAP: usize = 1024;

impl Tx<'_> {
    fn starts(&self) -> &StartLedger {
        self.starts_changed.as_ref().unwrap_or(self.starts)
    }

    fn starts_mut(&mut self) -> &mut StartLedger {
        let base = &*self.starts;
        self.starts_changed.get_or_insert_with(|| base.clone())
    }

    /// The provider accepted this run's turn start (`Session::start_turn` returned).
    pub(crate) fn start_accepted(&self, run_id: &str) -> bool {
        self.starts().accepted.contains_key(run_id)
    }

    /// Records that the provider accepted the run's start, while the run is still active.
    pub(crate) fn accept_start(&mut self, thread_id: &str, run_id: &str) -> StoreResult<()> {
        if self
            .active_run(thread_id)?
            .is_none_or(|run| run["id"] != run_id)
        {
            return Ok(());
        }
        if self.starts().accepted.len() >= START_LEDGER_CAP {
            let mut keep = std::collections::HashMap::new();
            for (run, thread) in self.starts().accepted.clone() {
                if self.run_is_active(&thread, &run)? {
                    keep.insert(run, thread);
                }
            }
            self.starts_mut().accepted = keep;
        }
        self.starts_mut()
            .accepted
            .insert(run_id.to_owned(), thread_id.to_owned());
        Ok(())
    }

    /// A run ended: Stop no longer needs to know about its start.
    pub(crate) fn forget_start(&mut self, run_id: &str) {
        if self.starts().accepted.contains_key(run_id) {
            self.starts_mut().accepted.remove(run_id);
        }
    }

    /// Stop ended the run before the provider accepted it; its start is abandoned.
    pub(crate) fn abandon_start(&mut self, run_id: &str) {
        let ledger = self.starts_mut();
        ledger.accepted.remove(run_id);
        if ledger.abandoned.len() >= START_LEDGER_CAP {
            // Each entry is taken back when its start ends; a full set means starts that never
            // ran (a shutdown), and none of them can run any more.
            ledger.abandoned.clear();
        }
        ledger.abandoned.insert(run_id.to_owned());
    }

    /// Whether Stop abandoned the run's start. With `take`, the entry goes (the start ended).
    pub(crate) fn start_abandoned(&mut self, run_id: &str, take: bool) -> bool {
        let abandoned = self.starts().abandoned.contains(run_id);
        if abandoned && take {
            self.starts_mut().abandoned.remove(run_id);
        }
        abandoned
    }

    fn run_is_active(&self, thread_id: &str, run_id: &str) -> StoreResult<bool> {
        let status: Option<String> = self
            .tx
            .query_row(
                "SELECT json_extract(body, '$.status') FROM entities
                 WHERE thread_id = ?1 AND kind = 'runs' AND id = ?2",
                [thread_id, run_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(err)?
            .flatten();
        Ok(status.is_some_and(|s| crate::shell::ACTIVE_RUN_STATUSES.contains(&s.as_str())))
    }
}
