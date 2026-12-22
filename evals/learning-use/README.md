# Learning use

Checks whether agents make use of what Dreaming learned, and which way of giving it to them works best. [dreaming](../dreaming/) checks what is learned; this checks what it is good for.

Claude Code does a small task in a temporary project, without your settings, plugins or `CLAUDE.md`. The server's own store ranks the learnings, renders the block and answers `t3_learning_search`. The checks read the files, commits and commands the agent leaves behind. No model grades.

| Arm           | The agent gets                                                                                                                                            |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `nothing`     | No learnings. A case that passes here cannot show that learnings help.                                                                                    |
| `block`       | The block in its instructions.                                                                                                                            |
| `search`      | The search tool.                                                                                                                                          |
| `shipped`     | Both, as the server does today.                                                                                                                           |
| `everything`  | Every learning in full in its instructions, with no limit on size, and the search tool.                                                                   |
| `wrong-notes` | A block of unrelated learnings only. Doing worse than `nothing` here is harm.                                                                             |
| `small`       | As `shipped`, but the block holds 3,200 bytes instead of 32,000, so it leaves learnings out. The arms below try to make up for that.                      |
| `when-hint`   | As `small`, and the block says when to search.                                                                                                            |
| `index`       | As `small`, but the block only lists when each learning applies.                                                                                          |
| `mixed`       | As `small`, with the best learnings in full in half the block and the rest listed as in `index`.                                                          |
| `moment`      | As `small`. A learning the block left out also arrives after a tool call that shows a path or error code its situation names, through a Claude Code hook. |
| `graph`       | As `moment`, and each learning brings along those that name the same thing: a path, an error code or a name such as `CDN`.                                |

Run it from `evals/`, logged in to Claude Code:

```sh
pnpm learning-use --out runs/learning-use
pnpm learning-use --out runs/one-case --case found-only-by-search --arm small --arm when-hint --samples 1
```

A run costs about a third of a US cent on Haiku and four on Sonnet at API prices. It counts against your Claude plan. `--max-usd` (default 5) stops the eval, with every arm about equally far along. Runs work in a sandbox that can write only to their own project.

`summary.md` compares the arms and `results.jsonl` holds every run. Each run's transcript is beside them. Read the transcripts of a surprising result first: an agent that passes without the note, or the wrong arm being given it, means the case measures something else.

## Two sets of cases

`cases.ts` holds small projects built to show one thing each, such as a learning that only another one leads to. Good for finding out how a form fails.

The `web-`, `server-` and `tooling-` cases come from authors who did not know the arms, and each project remembers all their learnings at once. The server's ranking decides what the block holds. Use these to choose between forms. Those starting with `large-` remember 100 more, which is more than the block of `shipped` holds. `--case` takes a pattern:

```sh
pnpm learning-use --out runs/bank --case 'web-*' --case 'server-*' --case 'tooling-*' --arm nothing --arm small --arm shipped --arm everything
```

## Change what agents get

Try a new text as an arm in `memory.ts` before you change the server. Decide what result would convince you before you run it. Compare arms only within one run and model, and treat a gap of one or two samples as noise.

To add a case, add it to `cases.ts` with a check that fails on the untouched project. Use a fact the agent cannot find in the files, or only finds after it fails. Do not make the check look like a password or a security gate: agents then refuse to act on a note, whichever way they got it.
