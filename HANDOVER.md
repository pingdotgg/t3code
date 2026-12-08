# Handover: Copilot fork, 2026-12-08

Read [FORK.md](FORK.md) first. It explains the fork, the branches and the recurring jobs. This file
holds only what is in flight: the state at handover, the open work, and what the owner has decided.
Delete an item when it is done, and delete the file when nothing is left. Like `FORK.md`, it is
fork-only: never include it in a pull request to another repository.

## State

| Thing                                 | State                                                     |
| ------------------------------------- | --------------------------------------------------------- |
| `feat/github-copilot-provider-stable` | On `v0.1.15`, the latest stable, rebuilt on 2026-12-08.   |
| sensslen's branch                     | `5664dbe203`, carried squashed as the provider commit.    |
| `@microsoft/copilot-sdk`              | Pinned 2.0.10, built for Copilot 1.0.123. Protocol 4.     |
| Copilot engine                        | The installed CLI. Nothing is shipped in the app anymore. |

Refresh these with `node scripts/fork-check.ts status`.

Stable is the only working branch. The owner had the nightly branch (`5b1a02d133`),
`copilot/cli-compat-update` (`ef104c4510`) and a leftover cloud branch (`48c60e039b`) deleted on
2026-12-07; nothing on them was missing from stable.

### The rebuild of 2026-12-08

The branch was rebuilt to pick up sensslen's pull requests 4 and 5 and release `v0.1.15`:

- sensslen's provider at `5664dbe203` went onto `v0.1.15` as one commit, without conflicts. Two
  things the release needs and their branch lacks were added to that commit again: Copilot's icon
  in `apps/mobile-nitro` and a case in `threadSubagents.test.ts`.
- Dropped, because sensslen merged them: free thread titles with its setting and time limit, and
  the Default / Long context choice. `packages/provider-copilot` came out byte-identical to the
  old branch head.
- Still ours: on-demand MCP tools and its switch, the SDK pin, and the fork's scripts and docs.
- The old branch head was `d5ead2546d`.

### Tested at the rebuild, on the owner's Windows machine

`fork-check.ts live`, from a checkout, with a real sign-in (free plan, `auto` only) and the
installed CLI 1.0.122:

- The CLI starts on the pin, signed in.
- Full access and auto: a read and a write run without asking.
- Approval required: a write asks, and declining it leaves no file.
- On-demand MCP loading, with an 81-tool test server: 16k tokens in the first request with the
  setting on, 41k with it off, and the deferred tool is still found.
- A thread title is generated.

Not seen yet, by anyone:

- **An installed build of this branch.** The last build the owner installed was the old branch
  with the shipped runtime. See "Windows check for the next build".
- The on-demand switch in Settings. It needs that build.
- The Default / Long context choice with a real model. `auto` has no long-context tier, so only
  unit tests cover it. SDK 2.0.10's typings still have `maxPromptTokens` and no `contextMax`, so
  `copilotContextTiers` (`copilotSdkEvents.ts`) should keep its sizes.

### Read-only commands still ask for approval

`git status`, `git log`, `Get-ChildItem` and `Get-Content` all arrived with no request-level
`readOnly` and per-command `readOnly: false`, so the provider's auto-approve never applied.
Copilot's own terminal prompted for `git status` too. It was the same on runtime 1.0.121 and CLI
1.0.122, in Manual and Assisted mode, and in a trusted git repository. The owner's installed build
ran `git status` unprompted earlier the same day, so an account-side difference is the remaining
suspect. The owner will retest on a machine whose sign-in has named models; leave the code until
then. The code is sensslen's now, so a fix would go to them.

This only shows where every request needs approval. T3 Code answers Copilot's approval requests
itself, from the thread's access mode, and the owner works in auto or full access:

| Access mode       | Read  | Write |
| ----------------- | ----- | ----- |
| Full access       | ran   | ran   |
| Auto              | ran   | ran   |
| Auto-accept edits | asked | asked |
| Approval required | asked | asked |

Auto approves everything Copilot asks, shell commands included, so with this provider it is the
same as full access. Auto-accept edits asked for a file write inside the project folder, which
that mode is meant to approve; not investigated, since the owner does not use it. The table is
from the old branch; `live` rechecks all rows but auto-accept edits.

### `fork-check.ts`

- `dry` has never run on Linux. The first cloud run is its real test. It starts the SDK's own
  runtime, which has no `--version`, so it proves the start and the protocol, not a version.
- `live` measures on-demand MCP loading in a throwaway Copilot home. That worked because the
  sign-in came from `COPILOT_GITHUB_TOKEN`. With a stored `copilot login` instead, the check
  should print SKIP with the reason; that path is untested.
- `live` failed once in about ten runs: full access finished both turns without asking, but the
  file was missing. The likeliest cause is the model answering without writing anything. A turn
  that makes no tool call is now asked once more, and a failure prints each turn's tool calls and
  prompts. The cause was not proven, so read that detail if it repeats.
- `verify`'s knip step ran out of memory on the Windows machine on 2026-12-08 (15.6 GB RAM, under
  4 GB free). Knip's export check crashed the same way on the old branch, so it is not the rebuild. The cause
  is unproven: Node here is 26.11.1 and the repository wants 26.14.0.
  Knip without the export check passed on the rebuilt branch. Rerun it with memory free.
- `rebuild` stops at the first conflict. When sensslen's branch has taken over one of our
  commits, cherry-picking it conflicts widely; port what is left by hand and skip the commit.

## Open work

1. **Not seen in a running app:** the Free thread titles switch and its time limit, and whether
   changing the reasoning level keeps a chosen Long context window.

### Declined or parked

- **Bare title sessions.** Thread titles come from the provider chosen under Settings > Text
  generation, which is not necessarily Copilot. Stripping MCP servers and instructions from
  Copilot's title session only matters if the owner sets that to a Copilot model. Not built.
- **Other VS Code behaviours** (always deferring MCP tools, a built-in tool allow-list, defaulting
  to the long context): reviewed and skipped. No problem seen that they would fix.

## What the owner has decided

- Use the installed Copilot CLI, as sensslen does. Do not ship Copilot's runtime in the app.
- On-demand MCP tool loading stays on by default.
- No pull request to any repository unless asked. Work lands by pushing to the working branch.
- Explanations brief and to the point.

## Working in a cloud session

- `vp` is not on `PATH`. Prefix commands with `PATH="$PWD/node_modules/.bin:$PATH"`, which
  `scripts/fork-check.ts verify` and the desktop build tests also need.
- The container has Node 22 and no Playwright Chromium 1248, so
  `Orchestrator.control-reads.test.ts` and the browser tests fail there on a bare release tag too.
- The GitHub API for `sensslen/t3code` is blocked. Anonymous git works: `git ls-remote` and
  `git fetch https://github.com/sensslen/t3code refs/pull/<n>/head`.
- There is no Windows machine and no Copilot sign-in, so `fork-check.ts live` cannot run there.
  `fork-check.ts dry` can.

## Windows check for the next build

Step 7 of "Verifying an update" in `FORK.md` lists the checks. Before building, back up
`~/.t3/userdata` by copying it, and set `$env:T3CODE_DESKTOP_VERSION` to the release version, or
the build reports the previous one. Installing replaces the official app. With Binary path empty
the app now needs `copilot` on `PATH`; Settings > Providers says so when it is missing.
