## 2026-12-14 — Delegated tasks wait for memory

- A task an agent delegates while the machine is short of memory now waits its turn and starts by itself once memory frees up, instead of being refused. `task_status` reports it as queued with the reason, the child chat says **Waiting for memory**, it keeps its place through a restart, and **Stop** or `task_cancel` takes it out of the line. A task another machine delegates here is still refused, so that machine can run it elsewhere.
