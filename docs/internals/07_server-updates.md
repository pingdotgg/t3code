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

## Automatic updates

[`UpdateReadiness`](../../apps/server/src/updates/UpdateReadiness.ts) is the one answer to "may an update interrupt this server now". It reads each blocker from its owner (runs, workflows, schedules, terminals, recordings, devices, client and OS idle time) and treats a failed read as a blocker. Anything that replaces code under running work (the [`AutoUpdater`](../../apps/server/src/updates/AutoUpdater.ts), future harness updaters) asks it instead of keeping its own rules.

- Download any time; restart only when ready. The decision is made once, after every await before the point of no return (the relay hold included): re-read the setting, re-run readiness with fresh terminal inspection, then hand off to the launcher or the desktop commit with nothing awaited in between. Readiness never takes a lock or queues writes: a gate that held work back during the handoff lost terminal writes queued behind it.
- Installing the desktop app stops every backend it runs, but a server can only check itself, so the desktop refuses an automatic commit while another backend (WSL) runs.
- Updates go through the same paths as a manual one (`ServerSelfUpdate`, the launcher trial, desktop prepare/commit), so rollback and the outcome on the ready payload are unchanged. A target the launcher rolled back or failed is recorded under `runtime/` and never retried automatically.
- A deadline relaxes only the soft blockers (idle time, terminals, devices, background work, schedules). Turns, including ones waiting on an approval or question, a queued run being started, sign-ins, workflows, and recordings always block: recovery expires a pending approval and cancels its run without continuing it, and a restart ends a sign-in. A forgotten approval therefore holds an update until someone answers or stops it.
- Planned restarts keep their inputs without a special case, within bounds: before the deadline, the 2-minute schedule lookahead plus the scheduler's 10-minute grace for missed fixed-time slots covers any restart shorter than 12 minutes. Past the deadline the lookahead is skipped, so a slot runs after the restart only if the server is back within that 10-minute grace; a slot missed by longer is skipped as on any other restart. The server asks T3 Connect to hold webhooks for a bounded time before it hands off.
- Mobile clients report foreground, not input, so for idle time a mobile client counts as used only when it comes to the foreground.
