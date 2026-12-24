# Commit workflow

Checks the structured planner used by logical commits. The model must assign each supplied change
ID exactly once, return commit messages, and honor repository writing instructions when provided.
The regression fixture has no optional `.t3code/commit-message.md`; the control supplies a subject
prefix. Source checkout contents, index, and HEAD must remain unchanged during text generation.
The `omitted-unit-correction` case supplies a plan missing one unit and checks that the repair covers
all units while preserving the valid prior message. It reproduces the failed correction path
reported in November 2026 using synthetic changes.
The `large-fixture-plan` regression supplies 61 units, including text fixtures and a large source
file, matching the scale of a November 2026 omission report. Every unit must be assigned once.
The `branch-history-fixup` case supplies an earlier alpha commit and checks that its follow-up
becomes a `fixup!` commit while the independent beta change remains an ordinary commit.
The `branch-history-unrelated` case checks that a stack force-push change becomes one ordinary
commit when the recent history contains only unrelated changes, including two that touch the
same files. It guards against choosing a substitute target when the relevant commit is absent
from the history window.
Git staging and commits are covered by the server's GitManager integration tests.
The `binary-assets-plan` regression reproduces a December 2026 input-limit failure with a
synthetic 900 KB mesh buffer and its descriptor. It checks that both units form one commit
without sending the encoded binary payload to the model.
The `recursive-text-plan` case exceeds the CLI input limit with four complete hunks in one file.
It checks that recursive reading partitions still yield two concerns that each combine separate
hunks from that file, with the original working tree and index preserved.

```sh
cd evals
pnpm commit-workflow --model <model> --out runs/commit-plans
```

Uses the actual Codex text-generation implementation and local login, with an isolated generation
folder and read-only execution. The model receives the supplied diff, not a task to manipulate Git.
`--case missing-instructions`, `--case present-instructions`, `--case omitted-unit-correction`, `--case large-fixture-plan`, `--case branch-history-fixup`, `--case branch-history-unrelated`, `--case binary-assets-plan`, or `--case recursive-text-plan`
selects one fixture. Each case defaults
to three samples; `--samples 1` runs a first check. JSON responses and per-sample grades are retained.
A case fails when at least half its samples fail. `--baseline` copies earlier JSON results for review;
compare only runs of the same planner and model.

A full run makes twenty-four planner requests through the local subscription. Oversized requests
use multiple CLI calls for partitioning and reconciliation. The CLI does not report per-call cost.
Fixtures contain no real project or application state.
