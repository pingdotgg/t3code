# Factory workflows

`factory-status.ts` writes the document that the Factory page reads. It runs every 2 minutes on the
Mac whose factory it describes.

## Install

1. List the projects to follow in `~/.infinitearch/factory/projects.json`. This file stays out of the
   repo, because the repo is public.

   ```json
   {
     "mac": "A name for this Mac",
     "projects": [
       { "key": "almanac", "name": "Almanac", "repo": "example-org/almanac", "root": "almanac" }
     ]
   }
   ```

   `key` uses letters, digits and `-`. `repo` is `owner/name` on GitHub. `root` is an optional
   folder name under `~/Code`; without it, the repository name is used. One bad entry refuses the
   whole file, and the Factory page says so.

2. Copy the workflow and its helper folder into the Infinite Arch Factory desktop app's own workflow
   data folder. The app identity change sets this folder to `~/.infinitearch-factory/workflows`:

   ```sh
   mkdir -p ~/.infinitearch-factory/workflows/lib
   cp factory/workflows/lib/factory-status.ts factory/workflows/lib/pr-gates.ts ~/.infinitearch-factory/workflows/lib/
   cp factory/workflows/factory-status.ts ~/.infinitearch-factory/workflows/
   ```

   A plain `t3` server uses `~/.t3/workflows` unless `T3CODE_HOME` or `T3CODE_WORKFLOWS` is set.

3. Turn on **Labs > Workflows** in Settings.

The first run comes 2 minutes later. Its runs end as skipped, so the run list leaves them out.

## What it reads and writes

| Source                                         | When                                                |
| ---------------------------------------------- | --------------------------------------------------- |
| `orca agent list --json`                       | every run                                           |
| `orca orchestration worker-list --full --json` | every run                                           |
| `orca worktree list --json`                    | every run, for names and branches                   |
| `orca orchestration run-list --json`           | every run                                           |
| `gh pr list`, for each listed project          | every run                                           |
| `factory-probe`, from the agent kit            | every 15 minutes, one tiny paid prompt to each crew |

The probe runs from `~/Code/infinitearch-agent-kit/bin`, a folder your own account can write to, which
is acceptable on a Mac with one user.

A worker that is still open is flagged as stalled after 30 minutes without an update.

A source that fails is marked in the document with a category. Its error text is never kept.

The document goes only to the workflow store as `factory.status`
(`t3 workflow store list factory.`). The Factory page reads it through the server RPC
`factory.status`; no status file is mirrored on disk. It holds no internal ids. Messages, titles and
probe text are shortened, and anything that looks like a key is removed. It stays under 64 KB:
the oldest rows go first, and `omitted` counts them.

`apps/web/src/factory/types.ts` is the contract. Change it together with
`lib/factory-status.ts`; `apps/web/src/factory/types.test.ts` runs one against the other.

## PR gate comments

The Foreman or Integrator posts one exact line on each factory PR:
`factory-gates: builder=<family> reviewer=<family> verdict=<PASS|FAIL|PENDING> security=<PASS|BLOCK|PENDING|NA> design=<PASS|FAIL|PENDING|NA> qa=<PASS|FAIL|PENDING|NA> spine=<yes|no>`.
Only the latest matching line is stored. Free text and unknown values are dropped or normalized.
Verdict, security, design, and QA values are case-sensitive; lowercase forms normalize to pending.

## Publishing to the other Macs (`factory-publish.ts`)

A second workflow copies a trimmed `factory.status` to the private `factory-status` branch of
`Rla102277/ArchambaultAi`, as `<mac-label>.json`, so the other Macs can show it read-only. It runs
every 5 minutes, writes only when the stored document is newer than the last one published
(`factory.publish.at`), and skips a document marked `synthetic`. It is one-way: no Mac controls another.

1. Name this Mac with a label of `a-z`, `0-9` and `-`, up to 24 characters, in
   `~/.infinitearch/factory/mac.json` as `{ "label": "mbp" }`. Without that file the `mac` of
   `projects.json` is used when it fits the same rule. With neither, nothing is published.
2. Copy the workflow and its helpers. The helpers go in `lib/` beside it, because the workflow imports
   them as `./lib/...`. `lib/factory-status.ts` must be there too, so install the first workflow first:

   ```sh
   cp factory/workflows/lib/publish.ts factory/workflows/lib/other-macs.ts ~/.infinitearch-factory/workflows/lib/
   cp factory/workflows/factory-publish.ts ~/.infinitearch-factory/workflows/
   ```

The Mac's existing `gh` sign-in does the writing. If `gh` needs a sign-in (exit 4), the run ends
without publishing and tries again 5 minutes later. The file holds counts, states, crews, pull request
numbers and gates, ages and the titles of what needs you; no agent or worker message, branch or link.

`lib/other-macs.ts` has `readOtherMacs`, which reads the other Macs' files and returns each with its
age. Nothing calls it yet.
