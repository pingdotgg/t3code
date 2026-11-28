# Fork server runtime (Linux and Windows hosts)

Every host except the PC runs T3 as a headless background service (`t3 __service-launcher`, a systemd user unit on Linux, a scheduled task on Windows). These tools build that service from this fork and switch a host to it, so every host runs fork `main` instead of upstream's release (#110). The PC runs the desktop app instead: `tools/windows-desktop`.

Normally nothing here is run by hand: the hosts jobs `t3-fork-build` and `t3-fork-ship` (home repo, `gils-standards/tools/t3-fork`) build each new `main` and switch every host to it once no agent is working.

## Versions

`version.sh` prints `<upstream release merged in>-gils.<commits on HEAD>`, for example `0.1.13-gils.5702`. `UPSTREAM_VERSION` holds the upstream release; bump it with every upstream sync. The count grows with each merge to `main`, so a newer `main` is a newer version, and each version names exactly one commit. The commit is also written to `~/.t3/runtime/versions/<version>/fork-build.json` on each host.

To the server, `0.1.13-gils.N` sorts before upstream's `0.1.13`, so the first switch from upstream passes `--allow-downgrade`. A fork server refuses upstream's update paths (`t3 update`, Settings → About → Update) when they would install an upstream release (`apps/server/src/cloud/forkRelease.ts`); it moves only through these tools.

## Build

`build.sh` builds the archive for the node it runs on: Linux x64, or Windows x64 under Git Bash. The archive carries platform `node_modules`, so Windows must build on Windows.

```sh
fleet push debian-nils . --git --as t3-server-build
fleet job start debian-nils --name t3srv --in t3-server-build -- bash tools/server-runtime/build.sh --version "$(bash tools/server-runtime/version.sh)"
fleet job wait t3srv --timeout 90m
fleet pull debian-nils t3-server-build release-cli --to ~/.t3/fork-switch/
```

- Node: the exact `engines.node` (a single executable needs it), provided by `vp env`.
- Linux needs `ldd`, `dpkg-query` and `patchelf`; without `patchelf` on PATH the script fetches a pinned static one.
- The nodes have no Rust toolchain for every target, so the archive reuses the resource monitor of the runtime installed on the build node (`--resource-monitor-dir` to pick another).
- T3 Connect's public config (relay, Clerk keys) is baked in like upstream's releases, so `t3 connect` keeps working.
- Output: `release-cli/t3-<version>-linux-x64.tar.gz` or `t3-<version>-win32-x64.zip` plus `<stem>.json` with version and commit, smoke-tested with `scripts/smoke-cli-archive.ts`.

## Switch a host

```sh
bash tools/server-runtime/ship.sh ~/.t3/fork-switch/release-cli/t3-<version>-linux-x64.tar.gz --commit <sha> [--now] [--notify-thread <threadId>]
```

```powershell
powershell -File tools\server-runtime\ship.ps1 -Archive <path to .zip> -Commit <sha> [-Now] [-NotifyThread <threadId>]
```

1. It copies itself to `~/.t3/fork-switch` and re-runs outside the service (a transient systemd unit, or the scheduled task `T3ForkShip`), because stopping the service ends every agent shell it started.
2. It unpacks the archive next to the installed runtimes (`~/.t3/runtime/versions/<version>`) and checks `t3 --version`.
3. It waits until no run is active and nobody records a voice message (`~/.t3-voice/live`) for two minutes, up to 8 hours. `--now` only waits out a voice recording.
4. It stops the service and backs up `statev2.sqlite`, `server-owner.sqlite`, `settings.json`, the unit and `service-state.json` to `~/.t3/fork-switch/backup-<time>`. The old runtime is kept as `~/.t3/fork-switch/rollback/<version>` (a new server prunes runtimes it does not run).
5. It runs the new `t3 service install --allow-downgrade`, which repoints the unit and starts it, and waits for a server that started after it, answers HTTP and reports the new version. On Linux it also repoints `~/.local/bin/t3`.
6. It tells every thread whose turn it interrupted to continue, and posts the result to `--notify-thread`.
7. If the new server does not come up, it restores the old runtime, database and unit, starts the old service and writes `~/.t3/fork-switch/failed-<version>`, which keeps the keeper from retrying that version.

Log: `~/.t3/fork-switch/ship.log`; a successful switch writes `~/.t3/fork-switch/done`. Delete old `backup-*` and `rollback/*` folders once the new version has run for a day.

## Roll back by hand

Stop the service, copy the files from `backup-<time>` back to `~/.t3/userdata`, move `rollback/<version>` back to `~/.t3/runtime/versions/<version>`, and run its `t3 service install --allow-downgrade`. Add `~/.t3/fork-switch/failed-<fork version>` so the keeper leaves the host there.
