# Prompt suggestions

Run from `evals/` with a signed-in Codex CLI that supports `thread/sample`.

```sh
pnpm prompt-suggestions --model <model> --out runs/before
pnpm prompt-suggestions --model <model> --out runs/after --baseline runs/before/results.json
```

The eval samples the production prompt against temporary conversations. It checks the raw prediction before T3 filters it. During a PR watch, a stale check result should get no suggestion. When a reviewer needs a decision, the suggestion should address it.

The default run makes six model requests using your Codex account. Use `--case watching` or `--case decision` to select one case and `--samples 1` for a quick check. Review the text and token counts in `results.json`. A case fails if half or more of its samples fail. The runner writes `summary.json` even when a case fails.
