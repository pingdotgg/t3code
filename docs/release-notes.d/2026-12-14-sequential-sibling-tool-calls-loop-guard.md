## 2026-12-14 — Fast tool calls run one after another no longer trip the loop guard

- When Antigravity or Codex runs a step's tool calls one after another and they fail within milliseconds, the calls still count as one attempt, so the loop guard no longer stops a healthy run before the model sees a single result. Three real retry steps that hit the same error still stop it, whether or not the model writes anything between them.
