# This fork: T3 Code with the GitHub Copilot provider

Read this before working in this checkout. It explains what this branch is, how it differs from
upstream and from the fork it borrows from, and the jobs that come back regularly. It exists only on
the working branch below. Never include it, `HANDOVER.md`, the pointers to it in `AGENTS.md`
and `CLAUDE.md`, or `scripts/fork-check.ts`, `scripts/fork-mcp-fixture.mjs`,
`scripts/fork-copilot-gaps.txt`, `packages/provider-copilot/src/server/forkLive.ts`,
`.agents/skills/fork-update` and their entries in `knip.jsonc` in a pull request to another
repository.

Work in flight, if any, is in [HANDOVER.md](HANDOVER.md). To update the fork, use the
`fork-update` skill; it gives the order of work, and this file gives the reasons.

## What this is

`Swiftpaws/t3code` is a personal fork of `pingdotgg/t3code`. Its purpose is one thing: run T3 Code
with a first-class **GitHub Copilot provider**, built as a Windows desktop app, on top of the latest upstream
**stable release** instead of `main`.

The provider itself was written by `sensslen` (`sensslen/t3code`, branch
`feat/github-copilot-provider`, based on upstream `main`). It is not in upstream. This fork carries
it plus our own fixes.

| Repository         | Role                              | Git remote         |
| ------------------ | --------------------------------- | ------------------ |
| `pingdotgg/t3code` | Upstream. Source of release tags. | none; fetch by URL |
| `sensslen/t3code`  | Author of the Copilot provider.   | none; fetch by URL |
| `Swiftpaws/t3code` | This fork.                        | `origin`           |

## Branches

| Branch                                | What it is                                                                                |
| ------------------------------------- | ----------------------------------------------------------------------------------------- |
| `feat/github-copilot-provider-stable` | **Working branch** on the latest stable release (`vX.Y.Z` tag).                           |
| `feat/github-copilot-provider`        | Untouched copy of sensslen's branch, for reference. Re-copy it on request; never edit it. |
| `main`                                | Copy of upstream `main` from the last sync. Not used for work.                            |

## How the working branch is layered

Bottom to top:

1. An upstream stable release commit, a `vX.Y.Z` tag.
2. sensslen's provider, squashed into one commit:
   `feat(provider-copilot): add GitHub Copilot provider on @microsoft/copilot-sdk v2`.
3. Our commits, everything above that one.

To see what is ours: `git log --oneline` and read down to the squashed provider commit. To see what
the provider adds over upstream, diff that commit. Almost all of it is `packages/provider-copilot`.

## What we changed on top of sensslen's provider

- **SDK pin kept current.** `@microsoft/copilot-sdk` is an exact pin.
- **MCP tools load on demand** (setting, on by default): Copilot's tool search is on again for the
  user's own MCP servers and only T3's `t3-code` server is pinned. sensslen's provider preloads
  everything, which put about 310k tokens into every request for the owner (about 108k in the
  Copilot app) and overflowed the default window. The matching error now says how to fix it.
- **The user's Copilot config loads in threads**: personal skills, Copilot-home hooks and custom
  agents. sensslen's provider loads explicit skill folders instead. Copilot extensions stay off.
- **Skills in the composer's `$` menu**, and a picked skill runs as Copilot's own command.
  On a rebuild, keep our skill handling in place of sensslen's f93836f4a5. Their inline
  expansion and explicit skill roots overlap with our command checks and config discovery.
- **A cost note on the Long context option** when Copilot charges more past the default window.
- **Background requests** (titles, commit messages) start no hooks, skills or MCP servers.
- **Copilot's sandbox applies in threads**, with the saved setting and a thread's own
  `/sandbox … session` choice kept through new sessions, rewinds and native forks.
- **Approvals show the real action**, Decline lets the turn go on and Cancel stops it. T3 Code
  answers `/permissions`, `/plan`, `/fleet` and schedule commands itself.
- **Live command output, file diffs, MCP questions and links, compaction, rewind and limits** are
  translated for the shared UI, as are Copilot's todos, its Autopilot summary and a reply it streams
  again after a lost connection.
- **MCP servers sign in from the thread**, and one turned off in T3 Code does not start.
- **Cards close when Copilot settles them itself**, as newer CLIs do for what an "Always allow" covers.
- **Shared code we change for this:** `effect-acp` (a request the agent withdraws), `provider-acp`
  (live output, Cancel, withdrawn requests and replies, MCP sign-in, plans after a rewind, lost
  runtimes, empty compactions), `ProviderTurnStartService` and `Orchestrator` (a session the
  provider rewound itself keeps its history), and in the web app steering, emptied task lists and
  the **Turn on** button beside a turned-off MCP server.
- Tests for the above, and additions to `docs/user/providers-copilot.md`.

sensslen's own branch now covers what we used to carry besides: read-only shell commands skipping
the approval prompt, an incompatible-CLI message that names which side to update, Settings
showing the version of the binary T3 Code starts, free thread titles (a setting, off by default,
with a time limit) and the Default / Long context window choice. The last two are our code, merged
there.

## Why the SDK pin matters

T3 Code starts the Copilot CLI the user has installed (`copilot` on `PATH`, or Binary path). We
once shipped Copilot's runtime inside Windows builds instead; the owner dropped that on 2026-12-07
in favour of sensslen's approach. It added 90 MB and a second Copilot beside the installed one,
both writing to the same Copilot home.

Each SDK release is built for one Copilot release (`copilotCliVersion` in the SDK package) and
accepts a fixed protocol version range. The installed CLI updates itself every few days and T3 Code
does not. When its protocol moves past the pinned SDK, the provider stops and says which side to
update. The fix is a pin bump. sensslen's compatibility ranges for the CLI are in
`apps/server/src/provider/model-manifest.json`.

### Bumping the SDK

1. Change the version in `packages/provider-copilot/package.json` and in the
   `@microsoft/copilot-sdk` entry of `third-party-licenses.config.json`. They must match.
2. Install. pnpm adds the new version to `minimumReleaseAgeExclude` in `pnpm-workspace.yaml` when
   the release is young; keep that line and drop the previous version's.
3. Compare the old and new SDK typings for changes to what the provider uses, and confirm the
   protocol range.
4. Commit on the working branch.

### Moving to a newer release, or picking up new sensslen commits

`node scripts/fork-check.ts rebuild` builds the working branch again in a new worktree next to the
checkout, on a branch `rebuild/<tag>`: the latest stable release tag (`--tag` to name one), then
sensslen's provider as one commit, then our commits cherry-picked in order. It stops at the first
conflict and prints the next command.

- sensslen's provider is their branch's diff against the last upstream commit they merged. When
  their branch has not moved, the command reuses our previous provider commit instead, because
  that one already carries what the release needed on top.
- Drop any of our commits sensslen has merged (`git cherry-pick --skip`).
- Put each commit's own lockfile change in that commit (run `pnpm install --lockfile-only` per
  commit) so every commit installs.
- This rewrites the branch, so ask before force-pushing.

## Verifying an update

Follow the [Copilot test plan](.agents/skills/fork-update/VERIFY.md). Check the behavior
that changed. Reserve full fork verification for a new stable release or Windows release build.

## Our fixes and sensslen

Pull request 2 offered our commits back; sensslen closed it unmerged on 2026-12-07 and merged their
own pull request 3, which covers the same ground their way. They merged pull requests 4 (free
thread titles) and 5 (context window choice) on 2026-12-08, so both now arrive with their branch.
Nothing is open there. On-demand MCP loading and the changes listed after it above have not been
offered to them.

To offer a change, push a branch that is sensslen's code plus our commits for that one change and
hand the owner the link. A change sensslen asks for goes on that branch first and is then
cherry-picked here. When their branch gains a fix we also carry, drop ours at the next rebuild.

## This machine (Windows)

- `vp` is not installed globally. Install with `npx -y pnpm@<version from packageManager> install`,
  then use `node_modules/.bin/vp`.
- `fork-check.ts verify` needs `pnpm` and `node_modules/.bin` on `PATH`, or its check:changed step
  fails before checking anything. Its browser tests need Playwright's Chromium, which is not
  installed here.
- The `gh` token can push to `Swiftpaws/t3code` only. It cannot open or edit pull requests on other
  repositories; hand the owner a prefilled browser link instead.
- `copilot` on `PATH` in an agent shell resolves to a VS Code shim, not the real CLI. Do not trust
  it for the installed CLI version.
- Windows app: `vp run dist:desktop:win:x64`. The build has the official app's identity and data
  folder (`~/.t3/userdata`), so installing it replaces the official app rather than sitting beside it.

## Known gaps

- Review-guide read-only rules are disabled on Windows and have only unit-test coverage. They need
  a macOS or Linux machine with Copilot signed in.
- sensslen's provider changes some behaviour shared by all providers without tests (when a
  follow-up steers versus queues, and the status of ACP proposed plans) and turns on Copilot's MCP
  Apps feature with an environment variable.

Keep this file to facts a newcomer cannot get from the code or `git log`. Update it when one of
them changes; do not append a history of sessions.
