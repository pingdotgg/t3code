# The tieo/t3code fork

This fork is upstream T3 Code (pingdotgg/t3code) plus a short series of our own
commits on top, rebased rather than merged so the series stays readable and each
commit can be dropped once upstream covers it.

## Branches and tags

- `main`: an upstream release tag (stable or nightly) plus our commits. Rebases
  force-push it.
- Feature branches go into `main` by pull request. A feature the user should try
  before it is live waits for the user's word before merging.
- `fork-<upstream tag>-<sha>` releases: each build of `main`, with the Linux CLI
  archive and its `SHA256SUMS`. Hosts pin one by URL and hash; older releases stay so
  a bad build is rolled back by pinning the previous one.

## Rebasing onto upstream

The base is the newest upstream release tag (stable or nightly) that our sync job
first saw at least 3 days ago. The wait counts from our first sight, never from the
tag's date, so a tag that appears with an old date still waits.

The daily sync is `node fork/sync.ts` (`--dry-run` reports without changing anything),
run by a timer the host configuration declares. It reads `FORK_REPO_DIR` (a clone with
remote `upstream`), `FORK_STATE_DIR` (first-seen times, reported overlaps),
`FORK_OWNER_THREAD` (the T3 thread its reports go to with `t3 thread send`) and
`FORK_WAIT_DAYS` (default 3). Each run:

1. Fetches upstream and records each new release tag with the time it was first seen.
2. Runs the overlap watch below.
3. When a newer tag has waited 3 days, rebases `main` onto it. Commits that become
   empty because upstream already made the same change are dropped and listed. A
   conflict aborts the rebase and is reported; `main` stays where it was.
4. Pushes `main`. The push runs `.github/workflows/fork-release.yml`.

The push needs a credential allowed to update workflow files, which GitHub's
built-in Actions token is not, so the sync runs on a host and not in Actions.

## What a build must pass before it is published

`fork-release.yml` on a GitHub-hosted runner:

1. `vp run check:changed <base tag>`: format, lint, typecheck of affected packages
   and the tests beside the files our commits change.
2. Build of the server and web client, the single executable, and the CLI archive
   with upstream's own scripts.
3. `scripts/smoke-cli-archive.ts` on the archive.
4. Only then the release.

A failed check, build or smoke test publishes nothing; hosts keep the last release.

Upstream's own workflows are disabled on the fork: they need Blacksmith runners
and upstream secrets.

## Overlap watch

Each change of ours is listed in `fork/changes.json` with the words that would name
it upstream. Before work on a change starts, upstream pull requests, issues and
discussions are searched for those words and the matches recorded there. The daily
sync searches again and reports new matches, so work upstream is already doing is
noticed before ours grows beside it.

## Where things go

[CODEBASE.md](CODEBASE.md) maps the code and says where each kind of change belongs.

## Relay connector

`fork/relay` carries T3 Code traffic over the relay worker the Paseo daemon already uses, so a
host whose network must not change (the work laptop) reaches home with the same traffic as before.
It depends on `@getpaseo/relay` at the exact version Paseo ships, so the wire protocol stays
Paseo's, and needs no Paseo install. `node fork/relay/connector.mjs {keygen|host|edge} <config>`:
`host` runs beside a T3 server and dials it for each stream, `edge` listens on loopback and carries
each connection to its host.
