## 2026-12-14 — Scheduled checks keep running while accounts are out of usage

- A scheduled task with **Check before running** now runs its check even when every account it could use is out of usage, since the check needs no model. **Run history** shows what the check found, and the run is skipped for usage only when the check finds work. Check-only tasks, such as a canary that records each run, no longer leave hours without a record while a machine is limited.
- A **One machine** task whose machine claimed a time and then skipped it for memory or usage after the check leaves that time to the next machine in its order.
