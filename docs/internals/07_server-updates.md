# Server updates

## Launcher ownership and compatibility

A [stable launcher](../../apps/server/src/serviceLauncher.ts) owns the runtime selected by systemd,
launchd, or Task Scheduler and is the only runtime writer of durable service state. Server children
request updates over inherited IPC and never rewrite their service definition. Foreground CLI
processes do not self-update.

Remote updates replace only the server child, not the launcher, so every existing background service
lags behind after a launcher-protocol bump. Keep new server runtimes compatible with the previous
launcher protocol unless impossible, and validate protocol compatibility during preflight.

Installations use exact versions and stage/preflight before publishing an immutable runtime so
restarts never depend on npm cache eviction or a moving tag.

## Fork builds

`t3 fork` makes a host build itself from a repository instead of installing releases. The launcher,
the runtime store, and the trial are the same; these are the decisions that keep them unchanged.

- **Version.** A fork build is `<core>-fork.<build time>+<commit>`
  ([forkBuild.ts](../../packages/shared/src/forkBuild.ts)). Commits of one fork usually share a
  manifest version, and the launcher only moves to a version of higher precedence, so the build
  time is what orders them. Do not move it into the build metadata, which precedence ignores. Each
  host stamps its own time, so compare two hosts by commit, never by version.
- **Source.** `<home>/fork.json` is the only record that a home follows a fork
  ([ForkRuntime.ts](../../apps/server/src/fork/ForkRuntime.ts)). Only `t3 fork` on the host writes
  or removes it, at the last step before it changes anything else. A failure before that step
  leaves the old source. A failure after it leaves the new one, and a rerun completes the switch.
  Read it on each use, not once at startup.
- **One source per home.** A server start and a service installation refuse a build whose kind
  (fork or release) does not match the record, the SSH runner starts a fork host's own `t3`, and
  a server on a fork refuses release targets. A release must never run on a fork's data without
  `t3 fork --reset`. The service's own child is exempt, so an interrupted switch cannot keep the
  service down; service installation keeps its selection in step with the record.
- **Remote updates.** A client names a commit, and the host builds it only when it is the
  branch's newest one. A maintainer chooses when to update, not which code runs.
- **Recipe.** The checkout builds itself with `scripts/build-local-cli.ts`, so the steps follow
  the source. The installed `t3` only fetches the commit, installs dependencies, and runs it.

## Commit boundary and database rollback

1. Record the pending update durably (atomic rename + fsync) before stopping the old child.
2. Refuse the update if a database snapshot will not fit on disk. After the old child exits, snapshot
   SQLite (main, WAL, SHM) once per update so failed trial migrations are reversible without down
   migrations. Never overwrite that snapshot on retry. Files outside SQLite (such as attachments)
   are outside this rollback boundary.
3. Start the new runtime as a trial. It must finish migrations, acquire fallible dependencies, bind
   HTTP, and hold long-running roots at the activation gate before reporting `prepared`.
4. Only after the launcher commits the new version durably and replies `committed` may the child
   release activation gates and accept work. A failed or timed-out trial stops and restores the
   snapshot before booting the old version.

## Client acknowledgement

An accepted update RPC is only pending. Clients correlate the launcher's update ID with the
reconnected ready state to distinguish commit from rollback. Desktop updates use a two-phase handoff
(prepare token while connected, commit after receiving it) because installing stops the bundled
backend.

## Recovering interrupted threads

- On startup, retire effects tied to the lost process before admitting new work.
- Persist restart-continuation intent in the durable outbox and wait for activation before running
  it so slow providers never delay readiness or the launcher's commit boundary.
- Cap consecutive crash recoveries per unfinished turn so a crashing turn cannot loop forever.
- Never auto-continue a turn that is archived, settled, snoozed, user-stopped, or waiting on a
  blocking user action (approval, question, or secret).
