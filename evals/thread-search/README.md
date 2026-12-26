# Thread search

Checks that searching for a word finds the thread the user means, near enough to the top to see. No model runs: each case writes its threads to an in-memory server database, searches it with the server's message index, and orders the results with each client's own code (web and desktop palette, thread lists, both mobile palettes).

## Run

```sh
cd evals
pnpm thread-search --out runs/search
pnpm thread-search --out runs/search-new --baseline runs/search/results.json
```

- Free, needs no key, and takes about two seconds. CI runs every case in `run.test.ts`.
- `--case <id>` runs one case.
- A run writes `summary.md` (the expected thread's row on each surface) and `results.json` (every row).

Each case has one machine that answers once. How rows hold still while slower machines answer is tested beside `nextShownOrder` in `packages/client-runtime`.

## Add a case

Add an entry to `cases.ts` with an `id`, a `source`, the `query`, the `threads` (title, project, what the user wrote, age), and what to `expect`: the thread the user wants, `within` how many rows, and optionally `above` which thread. Use `bad` for a real miss and `guard` for an order a fix could break. A `bad` case must fail on the code it was reported against.
