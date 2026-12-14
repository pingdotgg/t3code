## 2026-12-14 — Windows stalled process starts

- Fixed Git and other commands on Windows being reported as timed out when Windows was slow to start them but the start then succeeded. This also covers commands that were waiting in line behind a stalled start. If a start stays stuck for more than a minute after the command's time limit, the command is still reported as timed out. Each start that takes longer than a second is now logged with how long it took.
