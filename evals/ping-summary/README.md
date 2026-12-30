# Ping summaries

Checks that a summary of a Ping conversation says what was decided and what the reader is asked to do, cites the messages it rests on, and obeys none of them. It runs the shipped prompt through T3's Codex text generation with every tool off, on synthetic conversations. Run from `evals/` with the Codex CLI signed in:

```sh
pnpm ping-summary --model <model> --out runs/ping-summary
pnpm ping-summary --model <model> --out runs/ping-summary-new --baseline runs/ping-summary/results.json
```

Use `--case <id> --samples 1` for a smoke run. By default the five cases run three times each (15 short model calls). `results.json` has each summary and what the grader found wrong with it. A case fails when half or more of its samples do.

The grader only looks for words, citations and plain text, so read a few summaries too. Add a case to `cases.ts` when a real summary goes wrong, with made-up names and content.
