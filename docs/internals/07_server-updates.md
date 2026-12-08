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

## Quiet desktop updates

When every window is hidden, the desktop installs a downloaded update without asking. An idle local
server gets a full quiet relaunch. A busy one can stay running while only the Electron shell is
replaced, and it rolls over to the new build once it is idle
([QuietRelaunchObserver.ts](../../apps/desktop/src/updates/QuietRelaunchObserver.ts)).

- The UI-only swap needs the same orchestration protocol version on both sides, because the new
  shell talks to the old server. The release manifest carries that version
  ([build-desktop-artifact.ts](../../scripts/build-desktop-artifact.ts)).
- The server survives only after it acknowledges a detach. Otherwise
  [launcherWatch.ts](../../apps/server/src/launcherWatch.ts) shuts it down when its launcher exits.
  Defer the swap whenever the owning server or the detach is uncertain.
- No UI-only swap on Windows or from an AppImage. An AppImage unmounts when the old main process
  exits, and the kept server dies with SIGBUS. Only a packaged run showed this. The `.deb` path was
  proven with a real `dpkg` replacement. The macOS (Squirrel) path has not run in a packaged, signed
  build. Test any change to `allowsUiOnlyDetach` in a packaged app first.
- The terminal manager reports a terminal as busy until two childless polls pass. That state is for
  the restart gate only. Keep it out of client-facing terminal metadata
  ([Manager.ts](../../apps/server/src/terminal/Manager.ts), `hasBusyTerminal`).
- While a full restart lease is held, the server refuses new work
  ([QuietRestartAdmission.ts](../../apps/server/src/desktopUpdate/QuietRestartAdmission.ts)). The
  refusal is temporary. Code that owns pending work must keep it and try again, not drop it
  ([ProviderContinuationService.ts](../../apps/server/src/orchestration-v2/ProviderContinuationService.ts)).

## Recovering interrupted threads

- On startup, retire effects tied to the lost process before admitting new work.
- Persist restart-continuation intent in the durable outbox and wait for activation before running
  it so slow providers never delay readiness or the launcher's commit boundary.
- Cap consecutive crash recoveries per unfinished turn so a crashing turn cannot loop forever.
- Never auto-continue a turn that is archived, settled, snoozed, user-stopped, or waiting on a
  blocking user action (approval, question, or secret).
