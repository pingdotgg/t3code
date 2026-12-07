# This fork: T3 Code with the GitHub Copilot provider

Read this before working in this checkout. It explains what this branch is, how it differs from
upstream and from the fork it borrows from, and the jobs that come back regularly. It exists only on
the two working branches below. Never include it, `HANDOVER.md`, the pointers to it in `AGENTS.md`
and `CLAUDE.md`, or `scripts/fork-check.ts`, `scripts/fork-mcp-fixture.mjs`,
`scripts/fork-copilot-gaps.txt`, `packages/provider-copilot/src/server/forkLive.ts` and their
entries in `knip.jsonc` in a pull request to another repository.

Work in flight, if any, is in [HANDOVER.md](HANDOVER.md).

## What this is

`Swiftpaws/t3code` is a personal fork of `pingdotgg/t3code`. Its purpose is one thing: run T3 Code
with a first-class **GitHub Copilot provider**, built as a Windows desktop app, on top of an upstream
**release** instead of `main`: the latest nightly or the latest stable release, one working branch
each.

The provider itself was written by `sensslen` (`sensslen/t3code`, branch
`feat/github-copilot-provider`, based on upstream `main`). It is not in upstream. This fork carries
it plus our own fixes.

| Repository         | Role                                                | Git remote                 |
| ------------------ | --------------------------------------------------- | -------------------------- |
| `pingdotgg/t3code` | Upstream. Source of release tags.                   | none; fetch by URL         |
| `sensslen/t3code`  | Author of the Copilot provider. We send fixes here. | `sensslen` (add if absent) |
| `Swiftpaws/t3code` | This fork.                                          | `origin`                   |

## Branches

| Branch                                 | What it is                                                                                |
| -------------------------------------- | ----------------------------------------------------------------------------------------- |
| `feat/github-copilot-provider-nightly` | **Working branch** on the latest nightly (`v*-nightly.*` tag).                            |
| `feat/github-copilot-provider-stable`  | **Working branch** on the latest stable release (`vX.Y.Z` tag). Same commits on top.      |
| `copilot/cli-compat-update`            | Our commits alone on top of sensslen's branch. Source of the pull request to sensslen.    |
| `feat/github-copilot-provider`         | Untouched copy of sensslen's branch, for reference. Re-copy it on request; never edit it. |
| `main`                                 | Copy of upstream `main` from the last sync. Not used for work.                            |

## How the working branch is layered

Bottom to top:

1. An upstream release commit: a `v*-nightly.*` tag for the nightly branch, a `vX.Y.Z` tag for the
   stable one.
2. sensslen's provider, squashed into one commit:
   `feat(provider-copilot): add GitHub Copilot provider on @microsoft/copilot-sdk v2`.
3. Our commits, everything above that one.

To see what is ours: `git log --oneline` and read down to the squashed provider commit. To see what
the provider adds over upstream, diff that commit. Almost all of it is `packages/provider-copilot`.

## What we changed on top of sensslen's provider

- **SDK pin kept current.** `@microsoft/copilot-sdk` is an exact pin. sensslen's branch had 2.0.4.
- **Read-only shell commands skip the approval prompt** (`ls`, `git status`), but only when Copilot
  marks them `readOnly` and none of `managedApprovalRequired`, `requestSandboxBypass` or
  `hasWriteFileRedirection` is set. This knowingly departs from the "do not auto-answer approvals"
  rule in `docs/internals/03_providers.md`; the pull request to sensslen says so.
- **Incompatible CLI error** names which side to update, in the thread and in Settings > Providers.
- **Settings shows the version of the binary T3 Code launches**, not of another copy on the machine.
- **Thread titles use a free Copilot utility model**, falling back to the selected model when that
  model fails or its reply does not decode as a title.
- **Context window choice** (Default / Long) for models Copilot offers with a long-context tier.
- **MCP tools load on demand** (setting, on by default): Copilot's tool search is on again for the
  user's own MCP servers and only T3's `t3-code` server is pinned. sensslen's provider preloaded
  everything, which put about 310k tokens into every request for the owner (about 108k in the
  Copilot app) and overflowed the default window. The matching error now says how to fix it.
- **Windows builds ship Copilot's runtime.** With Binary path empty, T3 Code starts the runtime
  from the SDK's `@microsoft/copilot-sdk-win32-*` package, which the desktop build puts in
  `resources/node_modules`. It is built for the pinned SDK, so the installed CLI updating itself
  no longer breaks T3 Code. sensslen's provider always started the installed CLI. Checkouts and
  other platforms have no such package and still start `copilot` from `PATH`. It adds about 90 MB
  to the installer and 125 loose files, for which the Windows payload file limit was raised to 260
  (a v0.1.14 build has 229).
- The three entries above are on the stable branch only so far.
- A Windows-only test fix, tests for the above, and `docs/user/providers-copilot.md`.

## Why the SDK pin matters

Each SDK release is built for one Copilot release (`copilotCliVersion` in the SDK package) and
accepts a fixed protocol version range. In a Windows build the pin decides which Copilot runs:
bump it to get a newer one.

Where T3 Code starts an installed CLI instead (Binary path set, a checkout, another platform), that
CLI updates itself every few days and T3 Code does not. When its protocol moves past the pinned
SDK, the provider stops with "newer than this version of T3 Code supports". The fix is a pin bump,
or on Windows clearing Binary path.

### Bumping the SDK

1. Change the version in `packages/provider-copilot/package.json` and in the
   `@microsoft/copilot-sdk` entry of `third-party-licenses.config.json`. They must match.
2. Install. pnpm adds the new version to `minimumReleaseAgeExclude` in `pnpm-workspace.yaml` when
   the release is young; keep that line and drop the previous version's.
3. Compare the old and new SDK typings for changes to what the provider uses, and confirm the
   protocol range.
4. Commit on both working branches, then cherry-pick onto `copilot/cli-compat-update` if the pull
   request to sensslen is still open.

### Moving to a newer release, or picking up new sensslen commits

Rebuild the working branch: new release tag of its channel, then sensslen's provider squashed on top, then our
commits cherry-picked in order (including the one that adds this file). Drop any of our commits
sensslen has merged. Put each commit's own lockfile change in that commit (run
`pnpm install --lockfile-only` per commit) so every commit installs. This rewrites the branch, so ask
before force-pushing.

## Verifying an update

Run this after every rebuild, sensslen pickup or SDK bump, before pushing. It is meant to be cheap:
do not run repo-wide checks, review whole commits, or re-test upstream's own changes.

1. `node scripts/fork-check.ts status` says which of the branch's release channel, sensslen and the
   SDK is newer. If
   none is, stop.
2. Make the update (sections above).
3. `node scripts/fork-check.ts verify --old origin/<working branch>`. Each step
   prints one line. It checks:
   - conflict markers in our commits;
   - that the SDK pin matches the licence override and the release-age exclusion;
   - a frozen install;
   - files that list other providers but not Copilot;
   - `vp run check:changed` against the release tag. This runs format, lint, knip, i18n, typecheck
     of every affected package and its dependents, and the tests beside our changed files, which
     include all of `packages/provider-copilot`.
4. `node scripts/fork-check.ts dry`. It needs no Copilot sign-in, so it runs in a cloud session.
   It fetches the SDK's runtime for the machine it runs on, starts it through the provider with
   Binary path empty, and expects the Copilot version the pin is built for. It also checks that
   the Windows runtime still fits the payload file limit.
5. Act only on what these report:
   - **Provider list** (new file listing other providers but not Copilot): add Copilot to it, or
     list it in `scripts/fork-copilot-gaps.txt` with a reason. Delete stale lines it reports.
   - **Test failure in a file our commits do not touch**: run that one test on the bare release
     tag. If it fails there too, it is not ours. Node 22, running as root, and a missing Playwright
     Chromium all cause such failures in cloud containers.
   - **DIFF lines**: these commits changed against the previous branch. Read
     `git range-diff <old base>..<old head> <new base>..HEAD` for those commits only. A few changed
     context lines are normal. A fresh reviewer is worth it only when a commit's own hunks had to
     change; give it just that range-diff.
6. On a machine with a Copilot sign-in, from the checkout: `node scripts/fork-check.ts live`. It
   takes about a minute and nine short Copilot turns, in a temporary git repository. It checks
   - the shipped runtime and the installed CLI (`--binary <path>` to name one) both start on the
     pin, signed in;
   - full access and auto: a read and a write run without asking, and the file exists;
   - approval required: a write asks, and declining it leaves no file;
   - on-demand MCP loading shrinks the first request and the tool is still found;
   - a thread title is generated.

   It runs in the signed-in user's own Copilot home, so each run adds about six short sessions
   to their Copilot history. SKIP and INFO lines are not failures: the Long context check needs a sign-in that lists such
   a model, and whether `git status` asks under approval required is Copilot's decision.

7. On the Windows machine, after a rebuild or SDK bump only: build with
   `vp run dist:desktop:win:x64`, install it, and look at what `live` cannot reach: Settings >
   Providers shows the SDK's `copilotCliVersion` with Binary path empty and the on-demand
   switch, and one Copilot thread streams a reply.

## Pull request to sensslen

`sensslen/t3code` pull request 2, from `copilot/cli-compat-update`, offers our commits back. Once
merged, those commits arrive with sensslen's provider and no longer need carrying. Check its state
before a rebuild or a pin bump.

## This machine (Windows)

- `vp` is not installed globally. Install with `npx -y pnpm@<version from packageManager> install`,
  then use `node_modules/.bin/vp`.
- The `gh` token can push to `Swiftpaws/t3code` only. It cannot open or edit pull requests on other
  repositories; hand the owner a prefilled browser link instead.
- `copilot` on `PATH` in an agent shell resolves to a VS Code shim, not the real CLI. Do not trust
  it for the installed CLI version.
- Windows app: `vp run dist:desktop:win:x64`. The build has the official app's identity and data
  folder (`~/.t3/userdata`), so installing it replaces the official app rather than sitting beside it.

## Known gaps

- Review-guide read-only rules are disabled on Windows and have only unit-test coverage. They need
  a macOS or Linux machine with Copilot signed in.
- Title sessions still load the user's personal Copilot MCP servers; with many servers, small
  models can exceed their context budget.
- sensslen's provider changes some behaviour shared by all providers without tests (when a
  follow-up steers versus queues, and the status of ACP proposed plans) and turns on Copilot's MCP
  Apps feature with an environment variable.

Keep this file to facts a newcomer cannot get from the code or `git log`. Update it when one of
them changes; do not append a history of sessions.
