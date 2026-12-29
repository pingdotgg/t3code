# Server updates

## Launcher ownership and compatibility

A [stable launcher](../../apps/server/src/serviceLauncher.ts) owns the runtime selected by systemd,
launchd, or Task Scheduler and is the only runtime writer of durable service state. Server children
request updates over inherited IPC and never rewrite their service definition. Foreground CLI
processes do not self-update.

Remote updates replace only the server child, not the launcher, so every existing background service
lags behind after a launcher-protocol bump. Keep new server runtimes compatible with the previous
launcher protocol unless impossible, and validate protocol compatibility during preflight.

Older launchers give a trial a fixed deadline, and a fix to it never reaches a service that already
runs one. So a launcher that waits for migrations says so in its context, and without that the
staged target's preflight refuses a remote update that is likely to outlast the deadline and points
at `t3 update --yes`. Do not infer this from the protocol, which did not change, or from the
installed unit: a committed update repoints the unit while the old launcher keeps running. The first
nightlies that wait do not say so and are treated like older launchers. That refuses only a retry
after a timeout, since they have already run the migrations that are too slow. A local
`t3 update` passes the same arguments, but must never be refused this way: it has no deadline and is
the way out. Only the server's own request runs the preflight with the launcher's context and no
agent thread id. A local update clears the context, but older CLIs pass on what their shell
inherited. T3 terminals and most agents set the thread id, which covers those; an agent shell that
does not can still be refused, so the message says to use a terminal outside T3 Code.

Installations use exact versions and stage/preflight before publishing an immutable runtime so
restarts never depend on npm cache eviction or a moving tag.

## Commit boundary and database rollback

1. Record the pending update durably (atomic rename + fsync) before stopping the old child.
2. Refuse the update if a database snapshot will not fit on disk. The launcher copies the main file
   under a WAL read transaction while the server runs, reflinking it on Linux when the filesystem
   can. A reflink costs time per extent, so cloning a fragmented database can take as long as
   copying it; neither should count as downtime. The space check only covers a clone, so a failed
   reflink falls back to the offline copy instead of a full copy beside the live server. Before
   the clone, the launcher retries a best-effort checkpoint up to the snapshot. This makes it
   unlikely that a later checkpoint writes the main file mid-clone, which on XFS stalls every
   reader behind the clone. A long-running older reader can still prevent it, and the clone goes
   ahead anyway because correctness comes from the WAL. The offline backup clones after the stop
   where a clone can't run beside the server: macOS `cp -c`, XFS before Linux 6.7 and btrfs
   before 6.10, which block every read for the whole clone. The launcher copies the WAL after
   shutdown and checks that SQLite sees the same page count and latest event as the stopped
   database; a failed check falls back to an offline copy.
   Never overwrite a published snapshot on retry. Files outside SQLite (such as attachments) are
   outside rollback.
3. Start the new runtime as a trial. It must finish migrations, acquire fallible dependencies, bind
   HTTP, and hold long-running roots at the activation gate before reporting `prepared`.
   Migrations scale with the database, so the trial reports `migrating` while they run and the
   launcher restarts its deadline on each report. Launchers that predate the report ignore it.
4. Only after the launcher commits the new version durably and replies `committed` may the child
   release activation gates and accept work. A failed or timed-out trial stops and restores the
   snapshot before booting the old version. Another process (a CLI command, a duplicate server, a
   `sqlite3` session) can have the database open, and copying over files it holds corrupts the
   restore. Copy in place under SQLite's exclusive lock. SQLite grants it only when no other
   connection holds state for the database, and a connection that opens or first reads later
   waits. That needs a copy into the same file: macOS `cp -c` replaces the file, so there a
   connection opened earlier keeps the old one. If a process keeps the database open, restore
   into a new file and rename it into place, so that process keeps the old files. Copy in place
   without the lock only when nothing shows another process: SQLite cannot lock the file at all
   (a full disk, not a database), or on Windows, where the lock is untested. A restore that runs
   out of space waits and retries inside the launcher: exiting would use up the service manager's
   restart limit and leave the service down after space is freed. Keep that snapshot
   through service restarts in case the old version cannot open the restore. Mark it `.retained`
   only after recording the outcome.
   The next valid update request reclaims it even if a reinstall cleared the update record.

## Client acknowledgement

An accepted update RPC is only pending. Clients correlate the launcher's update ID with the
reconnected ready state to distinguish commit from rollback. Desktop updates use a two-phase handoff
(prepare token while connected, commit after receiving it) because installing stops the bundled
backend.

## Waiting for running threads

The server decides when an update may restart it, so a waiting update survives a closed client and
means the same on every one. A client asks with `waitForWork`. A request without it means "restart
now", which is also what a client from before this sends: it shows its own warning and could not
follow a restart that comes later. The waiting state lives in memory: a server that stops for another
reason has no work left to protect, and the client offers the update again.

`KeepAwake.restartBlockers` is what a restart would cut off, which is not what keeps a machine awake.
It counts a thread waiting on a person, since recovery never continues one, and a queued message,
since recovery pauses the queue. Both can last, so the wait must always say what it is for and offer a
way out; there is no deadline that would cut them off anyway.

Checking for work and restarting cannot be one step. The launcher waits, then copies the database
while the old server still runs, and people often reply as soon as a thread finishes. So the server
closes the `RestartGate` before its last check and keeps it closed until it stops. Everything that
starts a turn passes that gate before it stores anything: orchestration commands from any source,
thread launches and scheduled runs. What waits there is not lost, because the client still has the
message and the scheduled run is still due after the restart. A webhook's sender rarely sends twice,
so its request is stored and runs after the restart. Do not start the turn and leave it to recovery,
which would hold a follow-up message in a paused queue. A new way to start a turn that
does not end in the orchestrator's `dispatch` needs the gate too.

Once the launcher accepts the update there is no deadline either: it stops the server however long the
copy takes, so only its exit reopens the gate. The desktop app has no such window, because this server
commits a waiting desktop update itself. A client that committed one would leave a gap after the check.

## Recovering interrupted threads

- On startup, retire effects tied to the lost process before admitting new work.
- Persist restart-continuation intent in the durable outbox and wait for activation before running
  it so slow providers never delay readiness or the launcher's commit boundary.
- Cap consecutive crash recoveries per unfinished turn so a crashing turn cannot loop forever.
- Never auto-continue a turn that is archived, settled, snoozed, user-stopped, or waiting on a
  blocking user action (approval, question, or secret).
