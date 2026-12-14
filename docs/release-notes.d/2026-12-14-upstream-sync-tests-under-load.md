## 2026-12-14 — Upstream sync tests pass on a loaded machine

- Maintainers: the upstream sync tests start fewer processes, and the slowest of them takes about half as long, so they no longer time out on a busy machine and fail landings that have nothing to do with them. A sync run that renews its own lease no longer fetches that lease back from origin first.
