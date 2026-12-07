# Thread groups

Checks the Organize prompt on synthetic threads: whether the model groups threads by the work they hold, and leaves unrelated threads out. The eval grades itself.

## Run

```sh
cd evals
pnpm thread-groups --model <model> --out runs/groups
pnpm thread-groups --model <model> --prompt titles --out runs/groups-titles
```

- `--provider claude` (default) or `--provider codex` uses that CLI's local login, like the server does.
- `--prompt titles` sends the same threads with titles only, as an older client does. Use it as the baseline: the cases with a misleading title must fail on it.
- `--case <id>` limits the run. Repeat the flag for more cases. `--samples <count>` sets the samples per case (default 3).
- A run writes `results.json` with each reply, its failed checks, and the prompt size. The log ends with the cases that passed.

The eight cases run three times each: 24 short calls on a small model.

## Add a case

Add an entry to `cases.ts` with an `id`, a `source`, the `candidates` the client would send, and `checks`: threads that must be `together`, `apart`, or `alone`, groups a thread `joins`, and a `forbiddenName`. Use synthetic threads only. Add a control when a fix could make the model group too much.
