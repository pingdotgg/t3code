# Factory workflows

`factory-status.ts` writes the document that the Factory page reads. It runs every 2 minutes on the
Mac whose factory it describes.

## Install

1. List the projects to follow in `~/.infinitearch/factory/projects.json`. This file stays out of the
   repo, because the repo is public.

   ```json
   {
     "mac": "A name for this Mac",
     "projects": [{ "key": "almanac", "name": "Almanac", "repo": "example-org/almanac" }]
   }
   ```

   `key` uses letters, digits and `-`. `repo` is `owner/name` on GitHub. One bad entry refuses the
   whole file, and the Factory page says so.

2. Copy the workflow and its helper folder:

   ```sh
   mkdir -p ~/.t3/workflows/lib
   cp factory/workflows/lib/factory-status.ts ~/.t3/workflows/lib/
   cp factory/workflows/factory-status.ts ~/.t3/workflows/
   ```

3. Turn on **Settings > Labs > Workflows**.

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

The document goes to the workflow store as `factory.status` (`t3 workflow store list factory.`) and
to `~/.infinitearch/factory/status.json`, readable only by you. It holds no internal ids. Messages,
titles and probe text are shortened, and anything that looks like a key is removed. It stays under
64 KB: the oldest rows go first, and `omitted` counts them.

`apps/web/src/factory/types.ts` is the contract. Change it together with
`lib/factory-status.ts`; `apps/web/src/factory/types.test.ts` runs one against the other.
