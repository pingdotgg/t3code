# Queue heavy test runs with TGQ

[TGQ](https://github.com/G5532475/tgq) is an optional, independently maintained third-party scheduler (MIT) for running expensive test commands across Git worktrees and trusted development machines. It runs on Windows, macOS, Linux, and WSL and requires Python 3.9+ and `psutil`. T3 Code does not bundle or install it.

Use TGQ when several threads, worktrees, or machines run the same heavy suites and compete for CPU, memory, disk I/O, or a shared MySQL server. Each `tgq run` submits one job to a shared queue, starts it in its original working directory with the same arguments and environment, and waits until host load, concurrency slots, and resource reservations allow it to run.

## Install

Install TGQ on the environment host that executes the commands, using an isolated Python environment:

```sh
pipx install git+https://github.com/G5532475/tgq.git
tgq doctor
```

Make sure `tgq` is available on the `PATH` that T3 Code terminals and agents use. `tgq doctor` prints the detected platform, queue mode, current load, and recent job count.

## Run queued commands

Wrap an existing command with `tgq run --`:

```sh
tgq run -- go test ./...
tgq run -- pnpm test-all
tgq run --mysql -- make integration
```

- Go test commands and Make targets reserve the MySQL lock automatically. Add `--mysql` for other commands that need the database, and reserve it on the outermost command when a nested command needs it.
- `tgq status` lists active jobs, recent history, and why a waiting job is blocked.
- `tgq shards 4 ./...` splits Go packages across sequential shards and stops at the first failure. `--resume` works only for the same working directory, Git `HEAD`, package list, and shard count, and rechecks every package with Go's test cache.
- Output is streamed to the terminal and saved to `<state-dir>/<job-id>.log` on the execution host (`~/.tgq` by default). Logs and job history have no automatic retention limit and should not contain secrets.

Local jobs from the same user account share one queue and one slot by default across all worktrees on that machine. Optional settings in `~/.tgq/config.json` adjust the slot count and CPU, memory, and disk I/O thresholds.

## Add T3 Code project actions

Add TGQ commands to the project's [`t3.json`](./t3-json.md) so any thread can launch them from the actions menu or command palette on the environment host:

```json
{
  "$schema": "https://t3.codes/schema/t3.json",
  "scripts": [
    { "name": "Queue status", "command": "tgq status", "icon": "configure" },
    { "name": "Queued tests", "command": "tgq run -- pnpm test-all", "icon": "test" }
  ]
}
```

A queued action runs in a T3 Code terminal at the project root. Nested `tgq run` calls inside a queued command reuse the outer reservation after verifying the owner process; reserve MySQL on the outer command if any child needs it.

## Share one queue across machines

Each execution host can use its own local queue, or trusted development machines can share one HTTPS coordinator:

```sh
tgq serve <coordinator-address>
```

Clients keep executing and storing logs locally and send only job metadata to the coordinator. A client configured for a remote queue refuses to fall back to a local queue when the coordinator is unreachable, so two disconnected hosts cannot both start the same gate. See the [TGQ README](https://github.com/G5532475/tgq#share-a-queue-between-machines) for token and certificate files, firewall guidance, and lease behavior.

## Limits

TGQ manages only commands wrapped with `tgq run` or scripts that call it. It cannot stop commands that bypass the queue, and T3 Code project actions do not intercept unrelated terminal commands. Keep existing CI, race, coverage, uncached, and real-database gates unchanged; sharding is intended for ordinary Go package tests. For strict database isolation, use database-level constraints as well as the MySQL reservation.
