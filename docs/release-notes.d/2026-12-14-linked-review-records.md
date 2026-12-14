## 2026-12-14 — Linked-environment reviews record their verdict

- A review delegated to a linked environment with `worktreeCommit` now gets the same review-record note and verdict request as a local one, and `t3_review_records` lists its verdict for that commit, naming the reviewer's thread and environment.
- A verdict there counts only from the reviewer's first turn, as it does here: a report without a submission, or a submission after the run ended, records `unstated`, and a thread there that got another message or turn, or whose instruction was edited while it waited, records nothing.
- The reviewer's turns in the linked environment start only on a checkout at the reviewed commit, as a local pinned review's do.
- A linked environment running a T3.CodeShip version that cannot report the reviewer's turn refuses such a review before it starts, and asks to be updated.
