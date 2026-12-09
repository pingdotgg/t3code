# Handover: Copilot fork, 2026-12-09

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

### Pull request 2, open

`claude/confident-knuth-6iu0sv` into the working branch, on `Swiftpaws/t3code`. The owner asked for
it and merges it; nothing else is waiting on it. Its description lists every check. It holds:

- **Cost note on Long context.** `2x above 272K` under the Long option when Copilot's price list
  has a higher long-context rate; nothing when the rates are equal (`longContextCost` in
  `copilotSdkEvents.ts`).
- **Threads load the user's Copilot config.** `enableConfigDiscovery` is on for thread sessions
  (`sessionConfig` in `copilotSdkRuntime.ts`): personal skills, Copilot-home hooks, custom agents,
  GitHub's built-in MCP server and a trusted project's `.mcp.json`. Copilot extensions stay off,
  because T3 Code cannot show or approve them and eight of them doubled the wait for a reply.
- **Skills in the composer.** The provider lists a project's skills without opening a session
  (`checkGitHubCopilotSkills` in `status.ts`), and a message starting with a picked skill is sent
  as Copilot's `/name` (`copilotSkillCommandText`).
- **Bare background requests.** Titles, commit messages, branch names and pull request text run
  with hooks, skills, MCP servers and memory off; a title also skips the instruction files
  (`generateCopilotText` in `copilotSdkClient.ts`).
- Copilot's own `/model` is not listed, so the `/` menu has one.

Tested on the owner's Windows machine, signed in, CLI 1.0.120, in a dev server from the branch:
round 1 at `56ec625726`, round 2 at `b7c18c6535`. All items passed. The four review fixes after that
(`759ea296c1` onward) were checked with unit tests, `fork-check.ts live` and list-only probes on CLI
1.0.122; no picked skill was run through them against a real Copilot. The numbers worth keeping:

| Measure                             | Before | After |
| ----------------------------------- | ------ | ----- |
| Skills a thread sees                | 0      | 102   |
| Extensions started per thread       | 8      | 0     |
| First token, extensions on then off | 20.7s  | 9.6s  |
| Title, with 15 personal MCP servers | 7.5s   | 5.5s  |

Before any of it the first token took 9.2s.

What config discovery adds to a thread's first request has not been measured. `fork-check.ts
live` cannot show it: its on-demand MCP check runs in a throwaway Copilot home that holds only a
test MCP server, in a one-file repository, so discovery finds nothing there. That check gave
16,121 tokens on the base and 16,133 on this branch (CLI 1.0.122), and 22.7k in the signed-in
rounds on CLI 1.0.120; why those differ is not known. To measure it, compare one real turn on the
base with one on this branch in a Copilot home that has skills.

The `/model` change has only a unit test; the `app` check in
[VERIFY.md](.agents/skills/fork-update/VERIFY.md) covers it. Nothing was looked at on a phone, and
the owner does not care about mobile for this work.

What a newcomer would get wrong:

- The `$` menu hides a skill named like a Copilot command, because Copilot runs the command.
  The names come from the CLI's complete command list (`serverCommands(true)`). The default list
  leaves out the six that need a session.
- Only a name the newest session in the thread's folder lists as a skill is turned into
  `/name`. Copilot marks each command as built-in or skill. The adapter keeps one list per
  folder, not per thread, and replaces it whenever a session there lists its commands again
  (`sessionSkills` in `adapter.ts`). A skill that shares a name or alias with another command,
  in any case, is left out, because Copilot would run the command. `$session is undefined` must
  stay a plain message; a test covers it.
- Two threads in one folder share that list, and editing a project's folder leaves a live
  session under the old one. In both cases the worst outcome is a skill name reaching the model
  as text: the runtime only runs a command its own session lists.
- A `/name` the session does not list is not lost: Copilot passed it to the model as text in
  the one probe made (the 1.0.123 runtime, one name).
- A failed skill read fails the scan on purpose, so the previous list stays. Returning an empty
  list would be cached for five minutes.
- A new skill shows up in the `$` menu after at most five minutes. By code reading, Refresh in
  Settings > Providers rescans a project's skills only when the model list changed.
- Skills also appear in the `/` menu as `/skill:<name>`. That is the shared composer, not ours.

Left as they are:

- **No folder trust step.** A project's hooks, skills and agents run where the Copilot CLI would
  first ask, and a `preToolUse` hook that returns `allow` skips the approval prompt. VS Code only
  runs a repository's hooks in a folder Copilot trusts. The owner does not care.
- **A picked skill sent while a turn runs** (steering) reaches the model as `$name …`. The model
  still used the skill when tested. A `/command` sent then is queued and runs after the turn.
- `/allow-all`, `/permissions` and `/autopilot` typed in the composer change Copilot's own
  approvals behind T3 Code's access mode. It was so before this pull request. All three are in a
  session's command list on CLI 1.0.122, so they do run. Orca refuses them and VS Code maps them
  to its own mode; the owner has not decided.
- The owner's Hindsight hook runs at chat start. In a project it is not enabled for, it cost
  0.1s. Its cost in an enabled project was not measured.

None of this has been offered to sensslen.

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

No build of this branch has been installed. The last build the owner installed was the old
branch with the shipped runtime.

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

### 1. The owner tests pull request 2 in the client, then it merges

Three checks in [VERIFY.md](.agents/skills/fork-update/VERIFY.md) have never passed. The owner
does them by hand in the client and pastes the results into a new session.

| Check     | Where                                                 | Gates the merge                                       |
| --------- | ----------------------------------------------------- | ----------------------------------------------------- |
| `skill`   | A dev server from this branch, or the installed build | Yes. No picked skill has run through the review fixes |
| `request` | The same, once on `1562e1cbe6` and once on the branch | No. It gives two numbers and the owner judges them    |
| `app`     | The installed Windows build only                      | No. The owner decides whether to build first          |

- Do not run `fork-check.ts live` for this. It is not owed, cannot see skills and costs nine
  Copilot turns.
- Results to bring back: the commit tested, the date, the Copilot CLI version from Settings >
  Providers, the skill picked and whether Copilot followed it, and the two context meter
  readings.
- With those: record the rows (rule 6 in VERIFY.md), then rewrite the pull request's
  description, which predates the review fixes and the checklist.
- Merge only when the owner says so, with a merge commit. A squash or a rebase replaces the
  commits the rows name, and every check would read as owed.

### 2. After the merge: what the audit found

The working branch was audited against Microsoft's SDK 2.0.10 on 2026-12-08, at `1562e1cbe6`.
The provider's calls match the SDK. Four findings are rated High, none is fixed, pull request 2
touches none of them, and none was reproduced against a running Copilot:

- **H1.** A model or context window switch is recorded as done without reading the result. When
  Copilot refuses it (the conversation is larger than the target window), the picker shows the
  new choice and turns keep running on the old one. sensslen's code for the model, ours (merged
  there) for the context window.
- **H2.** Any `session.idle` ends the turn. In Autopilot mode a turn can end while Copilot keeps
  working. sensslen's code.
- **H3.** A turn shows as running until every background agent and attached shell has ended.
  sensslen's code.
- **H5.** Starting a thread has no time limit, so a Binary path that never answers leaves the
  thread starting forever. sensslen's code.

The owner has not asked for any of these to be fixed. A fix to sensslen's code goes to them first
(`FORK.md`, "Our fixes and sensslen"). The full report, with the Medium and Low findings and the
line numbers, is `t3code-copilot-audit-2026-12-08.md` in the owner's Documents folder on the
Windows machine, outside the repository. The two reviews of pull request 2 are next to it in
`t3code-pr2-review`.

### Declined or parked

- **Other VS Code behaviours** (always deferring MCP tools, a built-in tool allow-list, defaulting
  to the long context, running a repository's hooks only in a trusted folder): reviewed and
  skipped. No problem seen that they would fix.
- **Keeping one Copilot CLI running for skill reads.** A read starts its own CLI and took 0.7s.

## What the owner has decided

- Use the installed Copilot CLI, as sensslen does. Do not ship Copilot's runtime in the app.
- On-demand MCP tool loading stays on by default.
- No pull request to any repository unless asked. Work lands by pushing to the working branch.
- No folder trust step, and no work on the mobile apps for the Copilot provider.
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
- The runtime `dry` fetches still opens sessions without a sign-in, runs hooks, starts MCP
  servers and answers the discover calls. Only a model reply needs the sign-in. So what a session
  loads can be checked in the cloud: point `COPILOT_HOME` at a scratch folder and start the
  runtime through `makeCopilotSdkClient`. Keep the script inside `packages/provider-copilot`
  while it runs, or its imports do not resolve.
  On a machine with a stored Copilot sign-in a scratch `COPILOT_HOME` does not sign you out:
  the runtime found the sign-in and answered, so a send there spends real requests.
- `vp run check:changed` on its own compares against `main` and runs out of time. Use
  `fork-check.ts verify`, which compares against the release tag.

## Windows check for the next build

The `app` check in [VERIFY.md](.agents/skills/fork-update/VERIFY.md) lists what to look at.
Before building, back up
`~/.t3/userdata` by copying it, and set `$env:T3CODE_DESKTOP_VERSION` to the release version, or
the build reports the previous one. Installing replaces the official app. With Binary path empty
the app now needs `copilot` on `PATH`; Settings > Providers says so when it is missing.
