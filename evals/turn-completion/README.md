# Turn completion

Runs the production completion-assessment prompt through Codex text generation. Cases cover a
premature stop on native texture matching (the reported failure), promises without action, and
controls for finished work, questions, blockers, approvals, background waits and prompt injection.
Local-history controls cover unsolicited puzzle hints, missing uploads/captures, live reload
feedback and unavailable gameplay measurements, with controls for independent remaining work.
All conversation content is synthetic.

From `evals/`, run `pnpm turn-completion --model <configured Luna model> --out runs/completion`.
Use `--case <id> --samples 1` for setup, then three samples per case. `--baseline <results.json>`
retains an earlier result beside the candidate for comparison. Each row has an expected decision;
a case fails when half or more of its samples fail. The runner imports the production prompt via
the production text-generation operation, never a copy. Supported models are the Luna models
available through your configured Codex login. This uses subscription quota; no API key is needed.
The CLI does not expose a dollar cost.

Use `--context-file /absolute/path/context.json` to replay a private conversation packet instead
of the synthetic cases. The file has `messages` (chronological `{role, text}` entries) and
`finalAnswer`; replay expects continuation. Keep captured conversations outside the worktree and
pass an output directory outside the worktree too. The whole-thread controls cover an unfinished
objective after many intervening exchanges and a user explicitly replacing that objective.

For a private history study, `--cases-file /absolute/path/cases.json` accepts an array of
`{ "id": "case-name", "expected": true, "contextFile": "/absolute/path/context.json" }`.
Label each stopping point from the instructions visible at that time, before inspecting model
verdicts. A later manual "continue" is not by itself proof that the preceding answer was incomplete:
the user may have owed a choice or narrowed the task. Cached remote packets should disclose
`historyIncomplete: true` when earlier messages are absent. Keep these files outside the repository;
commit only anonymized regression cases. Use the same model and sample count for both prompt versions.
