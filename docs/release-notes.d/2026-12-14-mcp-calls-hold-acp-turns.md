## 2026-12-14 — Long T3 tool calls no longer stop Antigravity turns as stalled

- An Antigravity turn that waits on a long T3 tool call, such as `request_secret`, a first `preview_open`, `t3_project_clone` or `html_render`, or on a question to you, is no longer stopped as stalled after 10 minutes. The turn's stall and inactivity timers start again when the call ends.
- When a call's request is aborted or the agent's process is replaced, the call stops holding the turn at once. A call that never ends stops holding the turn after the longest time that tool can wait.
