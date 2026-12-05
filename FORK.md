# This fork: T3 Code with the GitHub Copilot provider

Read this before working in this checkout. It explains what this branch is, how it differs from
upstream and from the fork it borrows from, and the jobs that come back regularly. It exists only on
`feat/github-copilot-provider-nightly`. Never include it, or the pointers to it in `AGENTS.md` and
`CLAUDE.md`, in a pull request to another repository.

## What this is

`Swiftpaws/t3code` is a personal fork of `pingdotgg/t3code`. Its purpose is one thing: run T3 Code
with a first-class **GitHub Copilot provider**, built as a Windows desktop app, on top of the latest
T3 Code **nightly release** instead of `main`.

The provider itself was written by `sensslen` (`sensslen/t3code`, branch
`feat/github-copilot-provider`, based on upstream `main`). It is not in upstream. This fork carries
it plus our own fixes.

| Repository         | Role                                                | Git remote                 |
| ------------------ | --------------------------------------------------- | -------------------------- |
| `pingdotgg/t3code` | Upstream. Source of nightly release tags.           | none; fetch by URL         |
| `sensslen/t3code`  | Author of the Copilot provider. We send fixes here. | `sensslen` (add if absent) |
| `Swiftpaws/t3code` | This fork.                                          | `origin`                   |

## Branches

| Branch                                 | What it is                                                                                |
| -------------------------------------- | ----------------------------------------------------------------------------------------- |
| `feat/github-copilot-provider-nightly` | **The working branch.** Build and run from here.                                          |
| `copilot/cli-compat-update`            | Our commits alone on top of sensslen's branch. Source of the pull request to sensslen.    |
| `feat/github-copilot-provider`         | Untouched copy of sensslen's branch, for reference. Re-copy it on request; never edit it. |
| `main`                                 | Copy of upstream `main` from the last sync. Not used for work.                            |

## How the working branch is layered

Bottom to top:

1. An upstream nightly release commit (a `v*-nightly.*` tag in `pingdotgg/t3code`).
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
- A Windows-only test fix, tests for the above, and `docs/user/providers-copilot.md`.

## Why the SDK pin matters

The Copilot CLI updates itself every few days. T3 Code does not. Each SDK release is built for one
CLI release and accepts a fixed protocol version range (`copilotCliVersion` and the protocol
constants are in the SDK package). When the CLI's protocol moves past the pinned SDK, the provider
stops with "newer than this version of T3 Code supports". The fix is a pin bump.

### Bumping the SDK

1. Change the version in `packages/provider-copilot/package.json` and in the
   `@microsoft/copilot-sdk` entry of `third-party-licenses.config.json`. They must match.
2. Install. pnpm adds the new version to `minimumReleaseAgeExclude` in `pnpm-workspace.yaml` when
   the release is young; keep that line and drop the previous version's.
3. Compare the old and new SDK typings for changes to what the provider uses, and confirm the
   protocol range.
4. In `packages/provider-copilot`: `vp test run` and `vp run typecheck`.
5. Commit on the working branch, then cherry-pick onto `copilot/cli-compat-update` if the pull
   request to sensslen is still open.

### Moving to a newer nightly, or picking up new sensslen commits

Rebuild the working branch: new nightly tag, then sensslen's provider squashed on top, then our
commits cherry-picked in order (including the one that adds this file). Drop any of our commits
sensslen has merged. This rewrites the branch, so ask before force-pushing.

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
