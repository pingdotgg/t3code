# Prompt suggestions

Run from `evals/` with a signed-in Codex CLI that supports `thread/sample`.

```sh
pnpm prompt-suggestions --model <model> --out runs/before
pnpm prompt-suggestions --model <model> --out runs/after --baseline runs/before/results.json
```

The eval samples the production prompt against temporary conversations. It checks the raw prediction before Pipeline filters it. During a PR watch, a stale check result should get no suggestion. When a reviewer needs a decision, the suggestion should address it.

The default run makes six model requests using your Codex account. Use `--case watching` or `--case decision` to select one case and `--samples 1` for a quick check. Review the text and token counts in `results.json`. A case fails if half or more of its samples fail. The runner writes `summary.json` even when a case fails.

## Add a case

Add a case to `cases.ts` with a unique `id` and cite the originating PR or issue in `source`. Write each turn as a pair of synthetic messages, first the user or watcher input and then the assistant reply. Define `passes` for the trimmed prediction, using an empty string for silence. Test both passing and failing examples in `run.test.ts`.

Run both commands above with `--case <id> --samples 3` on the same model, once before changing the prompt and once after. Check that a regression case fails on the original prompt and passes on the new one.
