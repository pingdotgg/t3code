# Handover: Copilot fork, 2026-12-07

Read [FORK.md](FORK.md) first. It explains the fork, the branches and the recurring jobs. This file
holds only what is in flight: the state at handover, the open work, and what the owner has decided.
Delete an item when it is done, and delete the file when nothing is left. Like `FORK.md`, it is
fork-only: never include it in a pull request to another repository.

## State

| Thing                                 | State                                                                      |
| ------------------------------------- | -------------------------------------------------------------------------- |
| `feat/github-copilot-provider-stable` | `6dd28744c4` on `v0.1.14`, the latest stable. Built and tested on Windows. |
| sensslen's branch                     | `b5737d1352`. We carry it squashed at `23c2970fbd`, so it is newer.        |
| `@microsoft/copilot-sdk`              | Pinned 2.0.8 (Copilot 1.0.121). 2.0.9 (Copilot 1.0.122) is out.            |

Refresh these with `node scripts/fork-check.ts status`.

Stable is the only working branch. The owner had the nightly branch (`5b1a02d133`),
`copilot/cli-compat-update` (`ef104c4510`) and a leftover cloud branch (`48c60e039b`) deleted on
2026-12-07; nothing on them was missing from stable.

The newest provider commits on stable, oldest first:

| Commit       | What it does                                                                                    |
| ------------ | ----------------------------------------------------------------------------------------------- |
| `cae111d8d8` | Context option (Default / Long) for models with a long-context tier.                            |
| `a90a33186b` | "Load MCP tools on demand" setting, on by default, and a context error that says how to fix it. |
| `0e0da64478` | Windows builds ship Copilot's runtime; an empty Binary path uses it.                            |
| `37287c10dd` | Windows payload file limit raised to 260 for the runtime's 123 files.                           |
| `6dd28744c4` | The on-demand setting shows as a switch (it rendered as an empty text box).                     |

### Tested on Windows at `37287c10dd`

The owner built `T3-Code-0.1.14-x64.exe`, installed it and ran one Copilot thread on Opus:

- Settings showed version 1.0.121 with Binary path empty, signed in with the existing
  `copilot login`, no incompatibility error.
- The build had 229 files, one `copilot-runtime.exe`, and 123 files under
  `resources\node_modules\@microsoft`.
- A reply streamed, `git status` ran without a prompt, `Remove-Item` asked for approval, and the
  thread got a title.
- Context usage was 78k. It was 311k before on-demand loading.

Not yet seen by the owner:

- The switch from `6dd28744c4`. It needs a rebuild.
- A run on the Default context. The test thread showed a 952k window, which is the Long tier. No
  code picks Long by itself, so the likely cause is the owner's earlier choice of Long for Opus,
  which T3 Code remembers per model. 78k fits the Default window too.

### Tested against a real CLI at `d256e3196a`, 2026-12-07

Run on the owner's Windows machine from a checkout, driving the provider's own runtime and status
check with a real Copilot sign-in (free plan, `auto` only) and the installed CLI 1.0.122:

- A turn streams a reply and ends normally. A file write asks for approval.
- CLI 1.0.122 starts on the 2.0.8 pin; both speak protocol 4.
- With the SDK's Windows runtime package under `node_modules/@microsoft`, an empty Binary path
  starts it and Settings reports 1.0.121. With Binary path set, it reports that binary's version.
- On-demand MCP loading, with an 81-tool test server: the first request is 16k tokens with the
  setting on and 42k with it off. The deferred tool is still found through tool search. A server
  named `t3-code` stays loaded.
- A thread title comes back from the free utility model in about four seconds.

Known gap found there: **read-only commands still ask for approval.** `git status`, `git log`,
`Get-ChildItem` and `Get-Content` all arrived with no request-level `readOnly` and per-command
`readOnly: false`, so the auto-approve in `copilotSdkRuntime.ts` never applied. Copilot's own
terminal prompted for `git status` too. It was the same on runtime 1.0.121 and CLI 1.0.122, in
Manual and Assisted mode, and in a trusted git repository. The owner's installed build ran
`git status` unprompted earlier the same day, so an account-side difference is the remaining
suspect. The owner will retest on a machine whose sign-in has named models; leave the code until
then.

This gap only shows where every request needs approval. T3 Code answers Copilot's approval
requests itself, from the thread's access mode, and the owner works in auto or full access. Run
through the whole adapter, one read turn and one write turn per mode:

| Access mode       | Read  | Write |
| ----------------- | ----- | ----- |
| Full access       | ran   | ran   |
| Auto              | ran   | ran   |
| Auto-accept edits | asked | asked |
| Approval required | asked | asked |

Auto approves everything Copilot asks, shell commands included, so with this provider it is the
same as full access. Auto-accept edits asked for a file write inside the project folder, which
that mode is meant to approve; not investigated, since the owner does not use it.

Not testable there: the Default / Long context choice (`auto` has no long-context tier) and the
incompatible-CLI error (no incompatible CLI at hand). Both have unit tests only.

### `fork-check.ts` on Windows

`status` and `verify` took the provider commit itself as the release base on Windows, because
cmd.exe eats the caret in `<commit>^`. They now use `~1`. `verify` has not been rerun on Windows
since; do that at the next rebuild.

### `fork-check.ts dry` and `live`

Both are new and have only run on the owner's Windows machine:

- `dry` has never run on Linux. The first cloud run is its real test.
- `live` measures on-demand MCP loading in a throwaway Copilot home. That worked because the
  sign-in came from `COPILOT_GITHUB_TOKEN`. With a stored `copilot login` instead, the check
  should print SKIP with the reason; that path is untested.
- `live` failed once in six runs: full access finished both turns without asking, but the file
  was missing. The likeliest cause is the model answering without writing anything. A turn that
  makes no tool call is now asked once more, and a failure prints each turn's tool calls and
  prompts. The cause was not proven, so read that detail if it repeats.

## Open work

Nothing here is started. Items 1 to 3 are best done as one rebuild of the working branch, following
"Moving to a newer release, or picking up new sensslen commits" in `FORK.md`. Rebuilds rewrite the
branch: ask the owner before force-pushing.

1. **Pick up sensslen's new work.** Their branch gained `fae66d8613`, "rate and update the Copilot
   CLI like other providers" (their pull request 3), and a merge of upstream `main`. It touches
   `status.ts`, `copilotSdkClient.ts`, `driver.ts` and `settings.ts` in `packages/provider-copilot`,
   the same files our commits change, so expect conflicts.
   - sensslen tried shipping the SDK's runtime, then downloading it, and dropped both because of
     the installer size and the 80-file Windows limit. Their final design runs the user's CLI,
     refuses versions that speak the wrong protocol, and offers an update in Settings.
   - Ours ships the runtime in Windows builds (`0e0da64478`). The owner chose to keep ours and
     merge sensslen's work later. Keep `0e0da64478` on top unless the owner says otherwise, and
     keep sensslen's version rating for the case where Binary path is set.
   - sensslen's branch now has the 2.0.8 pin and the read-only shell approval with its
     `managedApprovalRequired` guard. Our three oldest commits (`f9d6c25d28`, `b02e4049a3`,
     `a93a197178` on stable) did the same, so most or all of each should drop out. Cherry-pick
     each and keep only what still differs.
   - Started on 2026-12-07 with `node scripts/fork-check.ts rebuild`: the worktree
     `../t3code-rebuild`, branch `rebuild/v0.1.14`, holds v0.1.14 plus sensslen's provider at
     `b5737d1352` as one commit (`467cfe454b`). Their diff applied to v0.1.14 without conflicts;
     it has not been type-checked or tested there yet.
   - Our commits are not on it yet. The first, `f9d6c25d28`, conflicts in eight files. Checked
     against their branch: they now have the 2.0.8 pin, the read-only approval, their own
     protocol-mismatch message (`copilotProtocolMismatchMessage`, so drop our
     `CopilotCliIncompatibleError`) and the Windows fix to the investigation test. They do not
     have titles on the free utility model; keep that part.
   - Continue in that worktree with
     `git cherry-pick --empty=drop 34178749a7..895ab25631`, then cherry-pick the commits made
     on stable after `895ab25631`.
2. **Bump the SDK to 2.0.9** ("Bumping the SDK" in `FORK.md`). Checked ahead on the published 2.0.9 packages:
   - Its typings still have `maxPromptTokens` and no `contextMax`, so `copilotContextTiers`
     (`copilotSdkEvents.ts`) should keep its sizes. Confirm on a sign-in that lists named models.
   - `@microsoft/copilot-sdk-win32-x64@2.0.9` has 122 files; the payload limit is 260.
3. **Fix the stable provider commit message.** `34178749a7` still says it sits on nightly
   `v0.1.15-nightly.20261207.5851`. Reword it during the next rebuild of stable. A force-push only
   to reword it was refused once in a cloud session, so do it as part of a rebuild the owner has
   approved.

### Declined or parked

- **Bare title sessions.** Thread titles come from the provider chosen under Settings > Text
  generation, which is not necessarily Copilot. Stripping MCP servers and instructions from
  Copilot's title session only matters if the owner sets that to a Copilot model. Not built.
- **Other VS Code behaviours** (always deferring MCP tools, a built-in tool allow-list, defaulting
  to the long context): reviewed and skipped. No problem seen that they would fix.

## What the owner has decided

- Keep our runtime shipping over sensslen's approach for now; merge sensslen's work later.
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
  `fork-check.ts dry` can: it starts the SDK's Linux runtime and expects the pinned Copilot
  version, signed in or not.

## Windows check for the next build

Step 7 of "Verifying an update" in `FORK.md` lists the checks. Before building, back up
`~/.t3/userdata` by copying it, and set `$env:T3CODE_DESKTOP_VERSION` to the release version, or
the build reports the previous one. Installing replaces the official app.
