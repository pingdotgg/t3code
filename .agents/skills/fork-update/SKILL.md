---
name: fork-update
description: Move this fork's GitHub Copilot branch onto a newer T3 Code stable release, pick up new commits from sensslen's provider branch, or bump the Copilot SDK pin. Use when asked to update the fork, pull in a new release, or check whether anything upstream is newer. Fork-only; see FORK.md.
---

# Update the Copilot fork

Read [FORK.md](../../../FORK.md) and [HANDOVER.md](../../../HANDOVER.md) first. This skill is the
order of work; `FORK.md` holds the reasons and `scripts/fork-check.ts` does the mechanical parts.

Run everything from the checkout of `feat/github-copilot-provider-stable`.

## 1. See what is newer

```sh
node scripts/fork-check.ts status
```

It prints one line each for the stable release, sensslen's branch and the SDK. A line ending in
`<- newer` needs work. If none does, stop and say so.

## 2. Rebuild

A newer release or a newer sensslen branch means a rebuild. An SDK bump alone does not: follow
"Bumping the SDK" in `FORK.md` on the working branch and go to step 4.

```sh
node scripts/fork-check.ts rebuild
```

It creates a worktree next to the checkout on a branch `rebuild/<tag>`, puts sensslen's provider
on the release as one commit, and cherry-picks our commits. It prints `DONE` per stage and `STOP`
with the next command at the first conflict.

## 3. Resolve what git could not

Work in the rebuild worktree.

- **sensslen's provider conflicts with the release.** Upstream moved code their branch touches.
  Resolve toward the release's shape, then commit with the message file the command printed. The
  previous provider commit shows what the last release needed on top.
- **One of our commits conflicts.** First check whether sensslen's branch now does the same thing.
  If it does, `git cherry-pick --skip`. If part of it still differs, keep only that part. Then
  `git cherry-pick --continue`.
- **Lockfile and generated files.** Never hand-merge `pnpm-lock.yaml`. Take the current side and
  run `pnpm install --lockfile-only`, so each commit carries its own lockfile change.
- Do not fold a fix for one commit into a later one. `verify --old` compares commit by commit.

If the SDK is also newer, bump it as one more commit on top.

## 4. Verify

Install in the worktree, then run these from it, in order. Act only on what they report.

```sh
node scripts/fork-check.ts verify --old origin/feat/github-copilot-provider-stable
node scripts/fork-check.ts dry
node scripts/fork-check.ts live   # only where Copilot is signed in
```

`FORK.md`, "Verifying an update", says how to read each result. `SKIP` and `INFO` are not
failures. A cloud session cannot run `live`; say so and leave it for the owner's machine.

## 5. Hand over

The rebuild replaces the working branch, so it needs a force-push. **Ask the owner first**, and
show them what `verify`, `dry` and `live` printed. Once they agree:

```sh
git push --force-with-lease origin rebuild/<tag>:feat/github-copilot-provider-stable
```

Then move the main checkout to the new branch head, remove the rebuild worktree and its branch,
and update `HANDOVER.md`: delete finished items, record anything left open.

Never open a pull request for any of this unless the owner asks.
