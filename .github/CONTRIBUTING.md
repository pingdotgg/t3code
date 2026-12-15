# Contributing to J4 Code

J4 Code is a fork of [T3 Code](https://github.com/pingdotgg/t3code). This page is about changing the fork. Upstream's own rules are in the root [CONTRIBUTING.md](../CONTRIBUTING.md); its scope limits, such as "no new features", don't apply here.

**Everything goes into `main`.** There are no long-lived feature branches.

```text
your branch ──PR──▶ main ──▶ J4 Code release
                     ▲
upstream ──weekly────┘
```

## Make a change

1. Branch from `main`:

   ```bash
   git fetch origin
   git switch -c feat/my-change origin/main
   ```

2. Open the pull request. Name the repository, because GitHub otherwise suggests upstream:

   ```bash
   gh pr create -R DIGIMONDO-GmbH/j4code --base main
   ```

3. Get a review from a [code owner](CODEOWNERS) (@jappyjan or @JappyMondo), merge, and delete the branch.

## Keep upstream merges easy

Upstream changes every day, and each line of its code that we edit can conflict later.

- Put new code in new files where you can, and keep edits to upstream's files small.
- Don't reformat, rename or move upstream's code.
- Never give a fork table or column a numbered migration. An upstream migration with the same number would then count as already applied, and the app would refuse to start. Create it in its own schema module, like [`PipelineSchema.ts`](../apps/server/src/persistence/PipelineSchema.ts).
- If your change has to survive in a particular way when upstream touches the same code, add a short note to [`fork/upstream-update.md`](../fork/upstream-update.md).
- A fork feature in `apps/mobile` lands 1:1 in `apps/mobile-nitro` in the same pull request; both apps ship in releases. See [J4 Code Nitro](../fork/README.md#j4-code-nitro).

## Releases

The [weekly update](../fork/README.md#weekly-update) merges upstream into `main` on Sundays at 19:00 UTC and then releases `main`, including every pull request merged since the last release. To release sooner:

```bash
gh workflow run fork-release.yml -R DIGIMONDO-GmbH/j4code
```
