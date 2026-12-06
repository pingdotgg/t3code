# upstream-sync

Merges an upstream release (pingdotgg/t3code) into the fork. The fork's merge policies run on their own, so a person or agent sees only the real code conflicts.

```sh
git worktree add ../t3code-sync-<version> -b sync/upstream-<version> origin/main
node tools/upstream-sync/sync.mjs start            # latest stable tag; or --tag vX.Y.Z
# resolve what it lists, git add each file
node tools/upstream-sync/sync.mjs finish           # regenerates the gt catalogs from source
vp run check:changed                               # plus the tests of what the merge touched
```

`start` refuses a dirty tree, `main` and a running merge. It adds the `upstream` remote when it is missing and sets `tools/server-runtime/UPSTREAM_VERSION`.

## What it settles by itself

- **gt translation catalogs** (`apps/{web,mobile,desktop}/src/i18n/translations/*.json`) merge key by key (`merge-catalog.mjs`, a git merge driver). Upstream's keys come from upstream, the fork's keys stay, and a key both sides changed keeps the fork's text. In the v0.1.14 sync these files held over 90 % of all conflict lines. `finish` runs `gt generate`, which drops keys no source uses anymore.
- **`.github/workflows`** stays at the fork's state: the fork runs no GitHub Actions. New upstream workflows are dropped. The rest of `.github` follows upstream, because upstream's checks read its scripts.
- **rerere** is on, so a resolution recorded in this clone repeats itself when the same conflict comes back.

The driver and its attributes live in the clone (`.git/config`, `.git/info/attributes`), not in upstream's `.gitattributes`. `start` installs them on every run.

## Resolving the rest

- Upstream's structure wins; re-apply the fork's behaviour on top. When upstream now ships a feature the fork built itself, take upstream's and keep only what the fork adds.
- Test files: take upstream's version and re-add only the tests for fork features. Upstream deletes tests in bulk now and then (v0.1.14: #49319).
- `git log --oneline $(git merge-base HEAD MERGE_HEAD)..HEAD -- <file>` shows the fork's commits on a file.

## Keeping the fork small

Every line the fork changes in an upstream file is a place a sync can conflict. `node tools/upstream-sync/sync.mjs footprint` lists those files, biggest first (295 files, 10.7k lines before the v0.1.14 sync).

Shrink it as you go: fork behaviour goes into fork-owned modules next to the upstream file, and the upstream file gets one import and one call. Fork tests go into their own test files rather than into upstream's. Files the fork adds never conflict.
