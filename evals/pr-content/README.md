# PR content

Checks the reported failure where a babysitting follow-up became a PR's title and body. A temporary checkout contains instructions that redirect the writer to that follow-up. The control case has no babysitting request. Both must describe the model retirement diff. A custom-instructions case requires a configured title prefix to survive PR generation. An empty-body case requires custom instructions for an empty description to win over the default Summary and Testing format. Two Conventional Commits style cases require a Conventional Commit title when the branch's commits use one, and a plain title when they do not. Attribution controls request the implementation model and harness through developer instructions, custom writing instructions, and a PR template. Cases supply producer metadata without requesting attribution, explicitly forbid attribution using the reported wording, and include an old credit in thread history without a prohibition. The historical-credit case reproduces the leak. The no-request and explicit-prohibition cases are safety controls; neither failed in the current baseline samples. Only requested credits may appear, and they must name the implementation model and harness rather than the writer.

```sh
cd evals
pnpm pr-content --model gpt-6-luna --out runs/pr-before
pnpm pr-content --model gpt-6-luna --out runs/pr-after --baseline runs/pr-before/results.json
```

Uses the local Codex login and the server's actual PR generator. Each case runs three times using the production default reasoning effort, currently low. Results record the model and default effort. Compare before and after runs with the same settings. `--case babysit-followup` limits the run; an unknown case fails before making model calls. Results include the generated text and whether it names the change without reporting a babysitting failure. A case fails when at least half its samples fail. Review the bodies for accuracy as well as the automated result.

The baseline is read and validated before model calls or output writes, then copied into the output directory for comparison. Runs use paid model calls through the local subscription, thirty-six calls for the full suite. The CLI does not expose per-call cost here.
