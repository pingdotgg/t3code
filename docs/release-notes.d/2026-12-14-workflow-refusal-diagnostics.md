## 2026-12-14 — Workflow refusals say why

- A `delegate_task` that a workflow refuses now names the reason in its message, such as `Workflow refusal [participant_taken]` or `Workflow refusal [target_mismatch]`. When the participant is unknown, its role differs, or it is already taken, the message also lists the declared participants and the tasks that already hold the workflow's participants. A target mismatch names each target the chosen provider, model or options fail.
- Unknown, already taken and wrong-role participants are refused before the task's worktree, review checkout or Auto route is prepared, and before a linked environment is contacted. These refusals now use the `invalid_request` code.
- A task delegated to a named model in another environment no longer reports only "Unable to record the delegated task." when its workflow refuses it: the message now includes the reason.
- Auto no longer says it has "no eligible provider with verified funding" when the real problem is a workflow refusal, such as a participant that is already taken, unknown, or belongs to a declaration that has finished. It reports the workflow refusal instead.
- MCP tool analytics record arguments that fail a tool's schema as `invalid_params`, not as a handler exception.
