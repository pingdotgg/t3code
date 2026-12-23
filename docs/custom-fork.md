# The T3 Code fork

**`main`** is the fork and the default branch: upstream T3 Code nightlies plus
the patches listed in `.fork-kit.toml` (placement profiles, thread moves, public
preview shares and the Prism Android app), and the workflows that sync and release it. Feature
work lands here through pull requests.

## Keeping up with upstream

[fork-kit](https://github.com/BierDav/fork-kit), run by BierDav/fork-kit's central `sync-forks.yml`
every two hours and by `fork-kit.yml` here when Prism sees a new upstream nightly,
merges the newest upstream nightly tag into the branch `fork-kit/sync` and keeps
one pull request into `main` open for it.

- **Clean merge and `Typecheck and test` green:** the PR merges itself.
- **Conflicts:** the PR is labelled `fork-kit:conflict` and lists the
  conflicting files with the patches they belong to. Resolve them on
  `fork-kit/sync` (`npx github:BierDav/fork-kit#v0.4.0 resolve`, or GitHub's
  conflict editor) and merge the PR yourself.
- **Holding a PR:** add the label `fork-kit:hold` to any PR into `main`.
  The required check `fork-kit/hold` then fails and auto-merge goes off, so the
  PR cannot merge until the label is removed; the next fork-kit run turns
  auto-merge back on for a sync PR. It holds that PR only, not releases.

Upstream changes `.github/` in most nightlies, so this fork sets
`workflow_changes = "push"`: those changes are pushed without a human review and
run on `main`. The repository has no repository secrets; the keys live in the
`fork-kit` and `prism-android-signing` environments, which deploy only from
`main` and which a workflow reaches only by naming them. Read upstream
workflow changes that name an environment before they merge.

## Releases

- **Server and desktop:** a successful `Fork check` after a push to `main` starts
  `fork-nightly.yml`, which builds `main` and publishes the prerelease
  `fork-v<version>`, where `<version>` is the newest upstream nightly merged into
  it. The fleet's `bump-t3-nightly.sh` moves to a release once its three assets
  are up.
  When GitHub had no macOS runner for it, `fork-nightly-retry.yml` runs the
  missing jobs again within half an hour.
- **Android:** `prism-android-nightly.yml` builds `main` daily as the Prism app
  (`at.quickme.t3chat`), signs it in `prism-android-signing` and publishes
  `prism-android-<run>` as the latest release. The run number is the version
  code, so the workflow keeps its file name.

## Repository settings this relies on

- **The GitHub App** (fork-kit-bierdav) is installed on all repositories. Its
  key is in BierDav/fork-kit's `fork-kit` environment for the central sync, and
  in this repository's `fork-kit` environment for the sync Prism dispatches.
  The guard in `fork-kit.yml` runs on `GITHUB_TOKEN`.
- **A ruleset on `main`:** a pull request and the checks
  `Typecheck and test` and `fork-kit/hold`; no force pushes or deletion.
  Repository admins may bypass it. Add `fork-kit/hold` once the guard runs.
- **Auto-merge** is allowed in the repository settings.
