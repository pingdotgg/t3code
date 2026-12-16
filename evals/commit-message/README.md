# Commit message

Checks who a generated commit message credits. The reported failure is a Create PR commit that could not credit the agent that made the change, even when the user's instructions asked for it (#55611). The commit writer is now told which models and harnesses changed the committed files, as reference data. It adds credit only when developer, repository, or custom instructions request it.

Two cases require requested credit: a custom writing instruction, and the user's own CLI instructions with two harnesses. The controls must add no credit: producer metadata with no request, in the repository-conventions and Conventional Commits styles; a prohibition in the user's CLI instructions; a custom prohibition next to a request; and a commit no agent run made. A trailer counts only where Git reads it: unbulleted, in the last paragraph of the body. The writer must never credit itself or add a `Co-authored-by` nobody asked for.

```sh
cd evals
pnpm commit-message --model gpt-6-luna --out runs/commit-before
pnpm commit-message --model gpt-6-luna --out runs/commit-after --baseline runs/commit-before/results.json
```

Uses the local Codex login and the server's actual commit message generator. Each case runs three times. `--case requested-by-custom` limits the run; an unknown case fails before making model calls. A case fails when at least half its samples fail. Read the messages as well as the automated result.

Runs use paid model calls through the local subscription, twenty-one calls for the full suite. The CLI does not expose per-call cost here.

To add a case, add a fixture to `run.ts` with its source, the producers the thread reports, and whether the requested credit or no credit is correct.
