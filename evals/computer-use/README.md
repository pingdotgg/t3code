# Computer use bench

Measures how well an agent gets real desktop work done on macOS through a product's computer use: whether the task ends in the right state, how long it takes, how many tool and model calls it spends, how many tokens, and how often it takes the user's focus. T3 Code runs fully automatically. Any other product (Claude's or Codex's desktop apps, other agent apps) runs through the same tasks by hand, so the numbers compare like for like.

## What a task is

`tasks.ndjson` has one task per line: the app, a prompt, and three shell snippets. `setup` builds the starting state in a scratch folder (`$BENCH_DIR`, `~/.t3/scratch/computer-use-bench`, wiped before every sample), `check` exits 0 when the end state is right, and `cleanup` closes what the task opened. A task with an `answer` also needs that number in the agent's reply. Checks read files and app state, never the transcript, so every product is graded the same way.

Tasks only touch the scratch folder and local apps (Calculator, TextEdit, Finder). Nothing signs in, syncs, or sends anything. Add a task when a real run went badly or a kind of app is missing; give it a `kind` that names what it stresses.

## Run T3 Code

T3 Code (Beta) must be running with Computer Use on, because macOS grants Screen Recording and Accessibility to the app that started the driver. The runner starts its own server in `--out`, attaches it to that driver (`T3CODE_CUA_DRIVER_SOCKET`), sets the Computer Use default to `full` (protected apps stay blocked) so no approval prompt stops a run, and runs one thread per sample.

```sh
cd evals
pnpm computer-use --out runs/cub-opus                      # every task, Opus
node computer-use/run.ts --out runs/cub-sonnet --model claude-sonnet-5-5 --samples 3
node computer-use/run.ts --out runs/cub-calc --case calculator-arithmetic
```

The apps run in the background on your real desktop. Leave the Mac alone during a run if you want clean focus numbers.

## Run another product

```sh
node computer-use/run.ts --arm manual --out runs/cub-claude-desktop
```

The runner prints each prompt and resets the scratch folder. Paste the prompt into the product, press Enter as you send it, and press Enter again when the agent says it is done (type its answer first if the task asks for one). The runner times it, watches the frontmost app, and runs the same check.

## What the results mean

`results.jsonl` has one row per sample and `summary.md` a table.

- **Pass**: setup worked, the check passed, the answer (if any) was right, and the agent did not use the shell. The prompt asks for the app's own interface; a shell `mv` would otherwise pass a Finder task.
- **Time**: from sending the prompt to the reply, including model time.
- **computer_act / Other tools / Model calls**: round trips. Model calls dominate the time, so fewer and bigger batches are the main lever.
- **Tokens**: from Claude Code's transcript (cache read / cache write / output). Other providers and products don't report this yet.
- **Focus steals**: how many times the task's app came to the front. T3 Code delivers input in the background, so this should be 0.

A run costs roughly what its tokens say; one Opus sample of a short task reads about 200k cached tokens.
