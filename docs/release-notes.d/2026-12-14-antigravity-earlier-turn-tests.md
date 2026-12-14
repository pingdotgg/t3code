## 2026-12-14 — Maintenance: tests for what an earlier Antigravity turn leaves behind

- For people who work on T3.CodeShip: tests now check that a scheduled wake-up an earlier turn left, with a duration no real timer has, does not keep the next turn open, and that a subagent an earlier turn started keeps the next turn open until it reports back.
