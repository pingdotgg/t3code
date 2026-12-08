# Migrate container threads to the Mac

This runbook merges the threads from every container T3 state volume into the Mac's T3. Threads keep their history, diffs, worktree links, and Claude resume. The scripts work offline: they read copies and write new files. You swap the result in once, with T3 quit.

Every script is a dry run unless you pass `--apply`. Out of scope here, and in chezmoi's switchover runbook (`docs/runbooks/same-path-switchover.md` in the chezmoi repo): `git worktree repair`, running the Claude folder merge for real, phase 2 (removing volumes, sshd, and SSH environments), and their rollback.

Run every command from the root of the fork checkout (`<fork>`).

## Placeholders

| Placeholder             | Meaning                                                                                |
| ----------------------- | -------------------------------------------------------------------------------------- |
| `<fork>`                | The fork checkout. Commands run from its root.                                         |
| `<work>`                | A scratch folder outside `~/.t3`.                                                      |
| `<volume>`              | A T3 state volume, such as `dev-t3-<id>`.                                              |
| `<container>`           | The dev container that uses the volume.                                                |
| `<repo>`                | A repo that has threads in a volume.                                                   |
| `<mac-repo>`            | The repo's path on the Mac.                                                            |
| `<container-workspace>` | The repo's path in the container, such as `/workspaces/<repo>`.                        |
| `<container-home>`      | The container user's home folder.                                                      |
| `<worktrees-root>`      | The Mac folder that the base config mounts at the same path in containers.             |
| `<mount-path>`          | Where the volume was mounted in the container. The scripts default to `/mnt/t3-state`. |

## Before you start

- Run the scripts on the Mac host, not in a dev container. They use Docker and Mac paths. If your checkout's `.devcontainer` keeps `node_modules` in a volume, install dependencies on the host in a separate checkout next to it.
- The scripts need Node 24 or newer, with `node:sqlite`. On a Mac without `node`, run them with the T3 app's executable in its place. Define this once in your shell, and every `node` command below then works as written:

  ```sh
  APP="/Applications/T3 Code.app" # the Nightly build is "T3 Code (Nightly).app"
  node() {
    ELECTRON_RUN_AS_NODE=1 ELECTRON_NO_ASAR=1 \
      NODE_PATH="$APP/Contents/Resources/app.asar.unpacked/node_modules" \
      "$APP/Contents/MacOS/$(basename "$APP" .app)" "$@"
  }
  node apps/server/scripts/container-volume.ts --help
  ```

  The last line is a smoke test: it prints the usage when everything loads. `ELECTRON_NO_ASAR=1` stops the app's runtime from treating `.asar` files inside a worktree as folders, which breaks the snapshot. `NODE_PATH` lends the app's macOS native modules when the checkout's `node_modules` was installed in a Linux container. Without it, `container-volume.ts` and `import-container-threads.ts` stop with `Cannot find module '@yuuang/ffi-rs-darwin-arm64'`. If the smoke test still fails, install dependencies on the host as above.

- The checkout must be at the Mac T3 build's migration level. `--apply` refuses otherwise and says which side is ahead. The dry run does not check this, so compare `MAX(migration_id)` of your Mac snapshot with the checkout's latest migration first.
- Lock the unlocked prunable container worktree records before the dry run. Follow chezmoi's switchover runbook for this. The dry run, `--apply`, and `copy-worktrees` all stop on each such record until it is locked. `verify` only warns.
  In a repo with relative worktree paths (`worktree.useRelativePaths`), `git worktree list` shows such a record under a wrong path, the container path placed below a Mac folder above the repo, and `git worktree lock <path>` refuses it. Lock it by its folder name instead, the last part of the path the dry run prints: `git -C <mac-repo> worktree lock --reason switchover <name>`. Git matches the end of the listed path, so add parent folders if the name alone is not unique.
- Pull the snapshot image once. Every snapshot runs with `--pull never`.

```sh
docker pull busybox:1.37
mkdir -p <work>/maps <work>/plans <work>/snapshots <work>/merged <work>/verify <work>/backup
```

If you want these threads to run their tools in the container afterward, install the runtimes feature first. The migration does not need it.

## Step 1: Snapshot every volume

List the volumes. Filter on the volume prefix from your base config, such as `dev-t3-`:

```sh
docker volume ls --filter name=dev-t3-
```

For a volume whose container is still running, stop new work in its threads, then stop the container. Keep it stopped through step 6. Its T3 can write to the volume at any time. A change after the snapshot makes `verify` report `VOLUME-CHANGED`, and you need a new snapshot and import. Work done in the container after the snapshot is not migrated.

```sh
docker stop <container>
```

Snapshot each volume. Add `--volume-mount <mount-path>` only if the base config mounted it somewhere other than `/mnt/t3-state`.

```sh
node apps/server/scripts/container-volume.ts snapshot --volume <volume> --to <work>/snapshots/<volume>
```

Check: the last line.

- `VOLUME <volume> SNAPSHOTTED db=yes ...`: continue with the import steps.
- `VOLUME <volume> SNAPSHOTTED db=no ...`: skip the import steps. Still run step 5 if `worktrees` is above zero, and run step 6.
- `VOLUME <volume> NOTHING-TO-MIGRATE`: skip to step 6.

If the volume holds two paths whose names differ only in letter case, and `<work>` is on a disk that ignores case (a default Mac disk does), the snapshot stops at once with a case-collision error that lists the pairs. Retrying does not help. Start the container, delete or rename one path of each pair (often build output), stop it, remove `<work>/snapshots/<volume>`, and snapshot again. You can instead stage on a case-sensitive disk image (`hdiutil create -size 20g -fs "Case-sensitive APFS" -volname staging -type SPARSE <image>`), but a worktree holding the pairs then stays `blocked` in step 5.

Undo: none needed. The volume is mounted read-only. To retry a snapshot, remove `<work>/snapshots/<volume>` first.

## Step 2: Write a path map per volume

Write one path map per volume to `<work>/maps/<volume>.json`:

```json
{
  "rules": [
    { "from": "<container-workspace>", "to": "<mac-repo>" },
    { "from": "<container-home>/workspaces/worktrees", "to": "<worktrees-root>" },
    { "from": "<container-home>/.t3/worktrees", "to": "<worktrees-root>" },
    { "from": "<mount-path>/worktrees", "to": "<worktrees-root>" }
  ]
}
```

Threads record the volume's worktrees under the container T3's home (`<container-home>/.t3/worktrees`) as well as under `<mount-path>`, so map both. Containers built at different times can have different users, such as `/home/node` and `/home/vscode`. Add the two home rules for each one.

Rules use absolute paths with no trailing `/`. The longest `from` wins. A path already under a rule's `to` is left as it is. A folder mounted at the same path on the Mac and in the container that no rule's `to` covers gets a rule whose `from` and `to` are the same. Clone any repo that is missing on the Mac before you plan. The dry run lists any path that no rule covers, and warns about missing roots.

Check: the dry run in step 3 reports no unmatched paths you did not expect.

Undo: none needed. Edit the file and rerun step 3.

## Step 3: Dry run

Copy the Mac's database and settings while T3 runs. The database copy uses `-readonly`.

```sh
sqlite3 -readonly ~/.t3/userdata/statev2.sqlite ".backup '<work>/mac-dryrun.sqlite'"
cp ~/.t3/userdata/settings.json <work>/mac-settings.json
```

Run the import dry run for each volume with `db=yes`. Add `--volume-mount <mount-path>` only if the volume was mounted somewhere other than `/mnt/t3-state`.

```sh
node apps/server/scripts/import-container-threads.ts --snapshot <work>/snapshots/<volume> --mac <work>/mac-dryrun.sqlite --path-map <work>/maps/<volume>.json --mac-settings <work>/mac-settings.json --mac-attachments ~/.t3/userdata/attachments --plan-out <work>/plans/<volume>.json
```

Review gate. The dry run must exit 0. The report ends with `Result: ok`. Read each section.

- Problems: no errors. Any error makes the report end with `Result: blocked`. Examples are `source-project-missing`, `mac-settings-invalid`, `provider-instance-missing`, `unlocked-prunable-worktree-record`, `volume-worktree-unmapped`, `worktree-not-staged`, `attachment-collision`, `collision-thread-id`, `collision-other`, and `path-unmatched` on a project root, worktree or other path the import must rewrite.
- Problems: read the warnings. Without `--mac-settings`, provider instances show as `provider-instance-unverified`.
- Collisions: no `thread-id` or `other` collisions. `shared-provider-session` and `task-folder` collisions are expected.
- Path rewrites: check each `unmatched` line. Add a rule to the path map and rerun if a path should move.
- Threads: note the first number on the Threads line. Step 4 checks against it.
- Projects: `map-existing`, `import`, and `merge-into-imported`. A soft-deleted Mac project at the same root stays deleted.
- Resumable threads and provider counts: note them for your records.

This tool does not move Codex's own session files.

Optional, recommended: run the whole chain from step 4 with `--apply` against `<work>/mac-dryrun.sqlite`, writing into `<work>/trial/`. This writes only there. It catches problems that show up only in the chain, before T3 is quit, and shows how long the real run takes. Delete `<work>/trial/` afterward.

Check: the plan files exist in `<work>/plans/`.

Undo: none needed. The dry run writes only to `<work>`.

## Step 4: Swap

> **Warning:** quitting T3 stops every running thread on the Mac, including any agent you are driving this from, and any coordinator or blueprint thread. Do this only when nothing is running.

Quit the desktop app. Stop the background service if one runs.

Check: the `pid` in `~/.t3/userdata/server-runtime.json` is not alive, and this prints nothing:

```sh
lsof ~/.t3/userdata/statev2.sqlite*
```

Take the final Mac snapshot now. Anything the Mac does after this point would be lost in the swap.

```sh
sqlite3 -readonly ~/.t3/userdata/statev2.sqlite ".backup '<work>/mac-final.sqlite'"
```

Run the chained apply for each `db=yes` volume, in a fixed order. The first volume reads `<work>/mac-final.sqlite`. Each next volume reads the previous `--out` as `--mac`. Each apply plans again. Its new plan file is written beside the reviewed one.

```sh
node apps/server/scripts/import-container-threads.ts --snapshot <work>/snapshots/<first-volume> --mac <work>/mac-final.sqlite --path-map <work>/maps/<first-volume>.json --mac-settings <work>/mac-settings.json --mac-attachments ~/.t3/userdata/attachments --plan-out <work>/plans/01-<first-volume>-apply.json --apply --out <work>/merged/01-<first-volume>.sqlite
node apps/server/scripts/import-container-threads.ts --snapshot <work>/snapshots/<second-volume> --mac <work>/merged/01-<first-volume>.sqlite --path-map <work>/maps/<second-volume>.json --mac-settings <work>/mac-settings.json --mac-attachments ~/.t3/userdata/attachments --plan-out <work>/plans/02-<second-volume>-apply.json --apply --out <work>/merged/02-<second-volume>.sqlite
```

Continue the same way for each remaining `db=yes` volume, numbering the outputs in order.

If an apply refuses, or its plan differs from the reviewed dry run, stop. Nothing on the Mac has changed yet, so restart T3 and go back to step 3.

Check: each apply prints `<n> of <n> planned threads imported`. The first number must match that volume's Threads line from step 3.

Back up the Mac's database. Move all three files together. A WAL file left beside the new file would be applied to it. Skip any that do not exist.

```sh
mkdir -p <work>/backup
mv ~/.t3/userdata/statev2.sqlite ~/.t3/userdata/statev2.sqlite-wal ~/.t3/userdata/statev2.sqlite-shm <work>/backup/
```

Keep `<work>/backup/` until phase 2 is done, because Rollback needs it.

Copy the last `--out` file into place and make it private:

```sh
cp <work>/merged/<last-out>.sqlite ~/.t3/userdata/statev2.sqlite
chmod 600 ~/.t3/userdata/statev2.sqlite
```

Copy the staged attachments. Only volumes whose apply staged attachments have an `<out>.attachments` folder. Skip the others. Repeat the guarded copy for each volume's `--out` file. `cp -n` never overwrites a file.

```sh
if [ -d <work>/merged/01-<first-volume>.sqlite.attachments ]; then cp -Rn <work>/merged/01-<first-volume>.sqlite.attachments/. ~/.t3/userdata/attachments/; fi
# repeat for 02-<second-volume> and any further volumes
```

Check: step 6 checks attachments with `--mac-attachments`.

Restart T3 the way you stopped it.

Undo: see [Rollback](#rollback).

## Step 5: Copy worktrees out

For each volume whose snapshot has worktrees, review the copy. Then run the same command with `--apply`.

```sh
node apps/server/scripts/container-volume.ts copy-worktrees --staging <work>/snapshots/<volume> --map <work>/maps/<volume>.json
node apps/server/scripts/container-volume.ts copy-worktrees --staging <work>/snapshots/<volume> --map <work>/maps/<volume>.json --apply
```

The command exits non-zero on any `conflict`, `unmapped` or `blocked` worktree. It also blocks on an unlocked prunable worktree record, in the dry run too.

A worktree is `blocked` when it holds paths whose names differ only in letter case and the target's disk ignores case, as a default Mac disk does. Nothing of it is copied. Delete or rename one path of each listed pair inside the volume, then snapshot again.

Check: the `WORKTREES` line has `conflict=0 unmapped=0 blocked=0`. Run the `--apply` command again. It reports `already-copied` and copies nothing.

A conflict means something already exists at the target. Resolve it by hand. The tool never writes into an existing folder. The copies' git pointers still name container paths until chezmoi's `git worktree repair`.

Undo: the copies are new folders, and the originals stay in the volume. Remove only the folders this step created.

## Step 6: Verify every volume

Take a read-only copy of the live database, with T3 running:

```sh
sqlite3 -readonly ~/.t3/userdata/statev2.sqlite ".backup '<work>/mac-verify.sqlite'"
```

Verify every volume, including the ones with no database. Pass `--db` only for volumes with `db=yes`. Pass `--map` for volumes with `db=yes` or with worktrees. Pass `--mac-attachments` for every volume with attachments. A volume with none of these and no other files passes as `NOTHING-TO-MIGRATE`.

```sh
node apps/server/scripts/container-volume.ts verify --staging <work>/snapshots/<volume> --db <work>/mac-verify.sqlite --map <work>/maps/<volume>.json --mac-attachments ~/.t3/userdata/attachments --report <work>/verify/<volume>.json
```

Check: each volume exits 0. The last line reads `COMPLETE`, `NOTHING-TO-MIGRATE` or `ACCEPTED-ORPHANS`. Phase 2 deletes a volume only after a passing `verify`.

If a volume fails:

- `VOLUME-CHANGED`: the container's T3 wrote after the snapshot. Stop it, then redo that volume: a new snapshot, a new import, and a fresh swap. That means a rollback first.
- `INCOMPLETE`: read the failed threads and worktree paths in the report.
- `HAS-ORPHANS`: the volume holds files that are not on the Mac and that T3 does not rebuild on its own, such as logs, settings or secrets. The report lists every one. Copy out what you need. Once you have looked, rerun with `--accept-orphans` to get `ACCEPTED-ORPHANS` and let phase 2 delete them with the volume.
- `BLOCKED`: the message names the cause. A volume that holds only V1 threads cannot be imported by this tool. Do not delete it.

Then take a short look in the Mac's T3. Open a few old threads and check their history. Open an old turn's diff. Threads whose worktree is under `<worktrees-root>` get file, terminal, and review access only after chezmoi's `git worktree repair`. Until then, those tools stay blocked for them.

Next, follow chezmoi's runbook for `git worktree repair`, the Claude folder merge (see [Claude session folder merge](#claude-session-folder-merge)), resuming one Claude thread from the Mac to prove it, and phase 2.

## After migration

Never delete or clean up migrated threads in a container's T3. Its storage cleanup deletes the checkpoint refs of the threads it tombstones, and those refs live in the repo's shared `.git`.

Keep the stopped containers stopped until phase 2. If you start one again, a later `verify` of its volume reports `VOLUME-CHANGED`.

## Rollback

Rolling back undoes the swap. Quit T3 with the same checks as step 4. Then move the merged database and its WAL and SHM files aside, and move the backed-up files back.

```sh
mkdir -p <work>/rolled-back
mv ~/.t3/userdata/statev2.sqlite ~/.t3/userdata/statev2.sqlite-wal ~/.t3/userdata/statev2.sqlite-shm <work>/rolled-back/
mv <work>/backup/statev2.sqlite <work>/backup/statev2.sqlite-wal <work>/backup/statev2.sqlite-shm ~/.t3/userdata/
```

Skip any file that does not exist. Restart T3.

Everything done in the Mac's T3 since the swap is lost, for every thread, not just the migrated ones. Copied attachments and worktree copies are harmless, so you can leave them.

If chezmoi's runbook has already run the Claude folder merge, undo it there.

## Claude session folder merge

chezmoi's runbook runs this script after `git worktree repair`. The script must not run before it. Also make sure no Claude session is running for these projects. The script cannot detect that.

The script moves, and never copies, `<id>.jsonl` files and `<id>/` session folders from container-named folders into the Mac-named folders under `~/.claude/projects`. Claude's `--resume` fails when one session id is in two folders. The script never moves `memory/` files and never edits transcripts.

Dry run. Repeat `--map` once for each volume's path map from step 2.

```sh
node apps/server/scripts/merge-claude-project-folders.ts --map <work>/maps/<volume-1>.json --map <work>/maps/<volume-2>.json
```

Apply. `--apply` writes a verified backup tarball and an undo log into `--backup-dir` before it moves anything. Keep both. Use a folder outside `~/.claude/projects` and `~/.t3`.

```sh
node apps/server/scripts/merge-claude-project-folders.ts --map <work>/maps/<volume-1>.json --map <work>/maps/<volume-2>.json --apply --backup-dir <work>/claude-backup
```

Check, read-only:

```sh
node apps/server/scripts/merge-claude-project-folders.ts --map <work>/maps/<volume-1>.json --map <work>/maps/<volume-2>.json --check
```

Undo. The first command previews the restore. The second restores from the tarball. It sets aside, outside the projects folder, anything changed since the apply.

```sh
node apps/server/scripts/merge-claude-project-folders.ts --undo <undo-log>
node apps/server/scripts/merge-claude-project-folders.ts --undo <undo-log> --apply
```

The script exits with one of these codes:

```text
0  Clean. Nothing left to move, no collisions, no duplicate ids, no container-named folders left. Dry run: an apply would end clean. Undo: restored.
1  Error. The script stopped. The message says what was changed so far and where the undo log is, if one was written.
2  Collisions to settle. Only CONFLICT and MEMORY items are left, still in their source folders, for you to settle by hand.
3  Needs attention. Something besides collisions is left: RECENT, OTHER or DUPLICATE items, an unmapped folder, a name too long to map, or (check only) sessions not merged yet.
When both 2 and 3 apply, the code is 3.
```

The run output lists what to do for each item type:

```text
  CONFLICT   Both folders hold this session id. Compare them, keep one, move the other out of ~/.claude/projects, and rerun.
  MEMORY     Merge or move these memory files into the target's memory/ by hand, then delete the source copies.
  RECENT     A Claude process wrote this session recently. Stop it, wait out the window, and rerun.
  DUPLICATE  Keep one copy of the id, move the other out of ~/.claude/projects, and rerun.
  OTHER      Look at these items, move them by hand, and rerun.
  UNMAPPED   Add a --map rule for these folders and rerun.
  TOO LONG   Merge these folders by hand; the script will not guess their names.
```

Other flags:

- `--quiet-minutes <n>` leaves alone any session written within the last `<n>` minutes. The default is 30.
- `--projects-dir <dir>` sets Claude's projects folder. The default is `~/.claude/projects`.
