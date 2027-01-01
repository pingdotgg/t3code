# Server updates

The [launcher](../../apps/server/src/serviceLauncher.ts) alone writes durable service state.
Remote updates replace the child only. Preflight exact staged versions against the running
launcher's advertised behavior. A unit file or protocol version cannot tell you whether
migration progress extends its trial deadline. Keep local `t3 update --yes` outside T3 available
without that deadline.

## Commit and rollback

- Persist pending intent before shutdown. Require space for a SQLite snapshot. A live clone needs
  WAL protection and validation against the stopped database. Fall back to an offline copy.
  Never overwrite a published snapshot on retry. Attachments are outside rollback.
- Report prepared only after migrations, dependency acquisition and binding. Gate work until
  durable launcher commit. An accepted RPC is pending. Match the update ID on reconnect.
  Desktop must return the prepare token before stopping its own backend.
- Stop failed trials before restoring. Never overwrite a file another reader holds.
  Restore under SQLite's exclusive lock or replace via a new file when readers remain.
  Retry disk exhaustion inside the launcher to avoid exhausting service restart limits.
  Retain the snapshot across restarts until the outcome is recorded.

## Interrupted work

Retire lost-process effects before admitting work. Continue from the durable outbox only after
activation. Bound consecutive crash recoveries. Never auto-resume archived, settled, snoozed,
user-stopped turns or those awaiting approval, a question response or a secret.

## Automatic updates

[`AutoUpdater`](../../apps/server/src/updates/AutoUpdater.ts) installs only a release that is
already on disk. `ServerSelfUpdate` and the desktop pollers own downloads because they know whether
the machine is always on and the network unmetered. Installation uses the manual update paths.

- Ask [`UpdateReadiness`](../../apps/server/src/updates/UpdateReadiness.ts) again after the relay
  hold, and read the setting before and after it. A failed read blocks the restart. Never gate work
  during the handoff: terminal writes queued behind such a gate were lost.
- Read running turns and pending sign-ins from one snapshot. A turn can end as it starts a sign-in.
- The server sees only its own work. Desktop must also refuse while another backend runs or a
  native browser recording is active.
- The deadline relaxes idle time, terminals, devices, background work and schedules. Turns, queued
  runs being started, approvals, questions, sign-ins, workflows and recordings always block,
  because a restart cannot restore them.
- Never retry a target automatically after it failed or rolled back.
- The schedule lookahead and the scheduler's grace for missed slots must together cover a normal
  restart. Past the deadline only the grace applies.
- Mobile reports foreground, not input. Count it as use only when the app comes forward.
