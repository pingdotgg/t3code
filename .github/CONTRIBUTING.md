# Contributing to J4 Code

J4 Code is a fork of [T3 Code](https://github.com/pingdotgg/t3code). This page is about changing the fork. Upstream's own rules are in the root [CONTRIBUTING.md](../CONTRIBUTING.md); its scope limits, such as "no new features", don't apply here.

**Open pull requests against a feature branch, never against `main`.** `main` is generated: a GitHub Action rebuilds it every week from the feature branches.

```text
your work branch ──PR──▶ feat/<feature> ──weekly rebuild──▶ main ──▶ J4 Code release
```

The feature branches form one stack. Each sits on the one before it, the first sits on upstream's `main`, and the fork's `main` is the top of the stack. The table in [`rebuild-main.md`](https://github.com/DIGIMONDO-GmbH/j4code/blob/fork-tools/rebuild-main.md#branches) lists them in order.

## Change an existing feature

1. Find the feature branch that owns the code in that table. Release and CI changes belong to `feat/j4-releases`.
2. Branch from it, not from `main`:

   ```bash
   git fetch origin
   git switch -c fix/my-change origin/feat/pipelines
   ```

3. Open the pull request against that branch. Name the repository and base, because GitHub otherwise suggests upstream:

   ```bash
   gh pr create -R DIGIMONDO-GmbH/j4code --base feat/pipelines
   ```

4. Get a review from @jappyjan or @JappyMondo, then merge.

If the weekly run rebased the feature branch while your pull request was open, move only your own commits onto it: `git rebase --onto origin/feat/pipelines <commit you branched from>`.

## Add a new feature

Give it its own branch on top of the stack. With `feat/last` as the last branch in the table:

```bash
git fetch origin
git push origin origin/feat/last:refs/heads/feat/my-feature
git push origin origin/feat/last:refs/fork-base/feat/my-feature
```

The second ref records where the feature's own commits start; the weekly run fails without it. Open pull requests against `feat/my-feature` as above. When the feature is ready to ship, open a second pull request against `fork-tools` that adds it as the last row of the table. **A branch that is not in the table never reaches `main`.**

## Getting it into `main`

The [weekly update](../fork/README.md#weekly-update) runs on Sundays at 19:00 UTC. It rebases and checks every feature branch, rebuilds `main` and starts a release. To ship sooner, start it by hand:

```bash
gh workflow run fork-update.yml -R DIGIMONDO-GmbH/j4code
```

Don't push to feature branches while it runs; that makes the run fail.

`main` and `fork-tools` are protected: changes need a pull request approved by a [code owner](CODEOWNERS). Only the weekly run should bypass that, and only for `main`. Even an approved pull request into `main` is a mistake, because the weekly run fails when `main` has commits that no feature branch contains. If that happens, put the same commits on the feature branch they belong to.
