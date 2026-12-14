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

### Launch retries across upgrades

Stop the previous writer before migrating. Once the new server accepts work, keep the upgraded
database and fix forward. Restoring the trial snapshot would discard accepted work. An older server
can miss the startup version check if it already has the database open or predates that check.
[SQLite blocks its fallback launch commands](../../apps/server/src/persistence/Migrations/138_LaunchReceipts.ts)
because a missing run event after cleanup does not prove the original launch was empty.
This also blocks a first prompt that requests a worktree on an existing draft through an older
server. The old process can already be preparing that checkout without a record in SQLite.
Reconnect to the upgraded server to send the prompt. Older clients can use that server.

Retry on the upgraded server with the original command ID. If the outcome of a pre-upgrade launch
is unknown, inspect the thread and its runs before sending another prompt. A new ID requests new work.

An older server recorded the checkout before setup and never recorded completion. Current script
settings cannot prove what ran. If that checkout is still bound to a launch with no run, check it
and send the first prompt directly in the thread. Automated messages and a new prompt added to
the old launch must wait. An explicit workspace move replaces the old binding.

If the server stopped after Git created a worktree but before the database recorded it, inspect
the unused checkout. Its path and branch alone cannot prove which launch owns it.

A setup script can finish before SQLite records its success. During a storage failure the owner
keeps the checkout and retries the database operation. If the process exits first, a retry can run
the script again. Make setup scripts safe to repeat and check for completed work before retrying.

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
