# Commit message

Checks who a generated commit message credits. The reported failure is a Create PR commit with no credit for the agent that made the change (#55611). The commit writer is told which models and harnesses changed files in the thread, and by default ends the body with each harness's own `Co-authored-by` trailer.

Two cases require that default: one harness with the repository-conventions style, and two harnesses with Conventional Commits, whose style instructions say nothing about credit. The controls are a custom credit format that must replace the default, a prohibition in the user's own CLI instructions, a prohibition in custom writing instructions, and a commit no agent run made. A trailer counts only where Git reads it: unbulleted, in the last paragraph of the body. The writer must never credit itself.

```sh
cd evals
pnpm commit-message --model gpt-6-luna --out runs/commit-before
pnpm commit-message --model gpt-6-luna --out runs/commit-after --baseline runs/commit-before/results.json
```

Uses the local Codex login and the server's actual commit message generator. Each case runs three times. `--case default-trailer` limits the run; an unknown case fails before making model calls. A case fails when at least half its samples fail. Read the messages as well as the automated result.

Runs use paid model calls through the local subscription, eighteen calls for the full suite. The CLI does not expose per-call cost here.

To add a case, add a fixture to `run.ts` with its source, the producers the thread reports, and whether the default trailers, the requested format, or no credit is correct.
