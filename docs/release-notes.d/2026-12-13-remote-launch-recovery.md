## 2026-12-13 — Keep remote tasks running after an unreadable launch reply

- CodeShip follows the original remote task when a launch reply is unreadable. If it cannot confirm the outcome, it shows a link to the remote thread and leaves the child running.
- Concurrent retries share one repository slot. Cancelling a task also ends the wait for its next launch attempt.
