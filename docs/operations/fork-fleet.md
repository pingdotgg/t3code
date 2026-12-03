# Personal fork fleet

For web UI changes on M5, use `scripts/fork-deploy ui`. It builds only
the web client, retains old chunks, and atomically replaces the HTML entry.
Reload the window to use it; running turns, remote hosts, CLI versions and
server processes are unaffected. Changes to contracts, shared runtime or
dependencies, or the desktop shell, require the full rollout below. The signed
desktop shell needs the UI-loader bootstrap once before this command works. UI
revisions live in `~/.t3/ui/<desktop-version>/revision.json`, independently of the
server version. Previous entry pages are kept in `~/.t3/ui/<desktop-version>/backups`.
Delete `~/.t3/ui/<desktop-version>/client` and reload to return to the bundled UI.

M5 runs the signed desktop app. M3, K, S and R run managed server services.
The desktop's SSH runner needs the same private CLI version on each environment.

Install the `x86_64-unknown-linux-musl` Rust target on M5 with
`rustup target add x86_64-unknown-linux-musl`. Fleet builds package the resource
monitor from the fork source for both macOS and Linux.

From a clean, committed M5 checkout with dependencies installed:

```sh
scripts/fork-deploy fleet --version 0.1.14-preview.20261201.2 --upstream-tag v0.1.14-nightly.20261201.5564 --force --detach
```

M5 builds the signed app and both runtimes, then publishes them over SSH through `r.jlzov.com`. R also
stores the deployment helpers and the version's SSH runner. Artifacts are
checksummed, published together and retained under `~/.t3/fleet-archive/<version>`
on R. Use a new version for a different build. R owns staging and activation
through its systemd user manager, so a dropped SSH session or a restart on M5
does not kill the rollout. When M5 returns, log back into its desktop session
so R can switch and verify the app. Servers switch before the app. A successful
rollout writes `fleet-complete.json` in the release directory on R.

Full builds require `T3CODE_RELAY_URL`, `T3CODE_CLERK_PUBLISHABLE_KEY` and
`T3CODE_CLERK_CLI_OAUTH_CLIENT_ID`. The helper reads these from the environment,
falling back to `~/.t3/fork-connect-public.json` with the same keys, where
`T3CODE_CLERK_JWT_TEMPLATE` is optional but web clients lose T3 Connect without it.
That file contains public build configuration, not login credentials. Missing
values fail before building: a signed app without them can run locally while
silently leaving every phone unable to connect after a restart.

## Activating around running agents

R pauses Software Factory dispatch through
[Factory control](https://github.com/flexi767/caria/issues/1) before activation.
R checks for turns waiting on a reply before the drain and again before
switching. If a waiting turn would be interrupted, the job reports its host,
thread ID and title. Resolve those turns before retrying.

R clears its own factory pause after verification or if the rollout ends
before the first switch. If switching starts and verification fails, the
factory stays paused. Retry activation after resolving the failure. A
successful retry also clears a pause left by an interrupted job. Pauses
already set by an operator are preserved. Check R's `caria-dispatch.service`
journal to confirm live dispatch.

Use `fleet-stage` with the same version and upstream flags to build, publish and
stage without switching, or `fleet-publish --version VERSION` to publish an
existing build. Then use `fleet-activate --version VERSION` to activate a
published release. R checks the staging on every host and refills any missing
runtime from its archive.

| Flags                         | Behavior                                                                              |
| ----------------------------- | ------------------------------------------------------------------------------------- |
| none                          | Refuses unless every host is idle.                                                    |
| `--force`                     | Pauses new turns and waits for running turns without a deadline.                      |
| `--when-idle-timeout SECONDS` | Waits up to the specified limit (at most four hours) and switches nothing on timeout. |

A drain preserves work that running turns depend on, such as child tasks, wakes
and steers. New sends are refused and scheduled tasks wait. Threads waiting on
a person are reported before the switch. R renews each host's pause while
waiting and retries a host that temporarily drops SSH. If R stops, T3's
per-host holds expire within 15 minutes. A host needs a build that enforces the
hold.

From a T3 turn, pass `--detach` with a drain flag and end the turn. Watch the
job with `ssh r journalctl --user -u t3-fork-rollout.service -f`. Use
`scripts/fork-deploy fleet-activate-cancel` to cancel while waiting. The
cancellation releases the holds. A switch already in progress finishes its
verification or rollback. Use `fleet-verify --version VERSION` to check the
running CLI, server, SSH runner and M5 app.

`T3CODE_FLEET_SKIP_M3=1`, `T3CODE_FLEET_SKIP_K=1` or `T3CODE_FLEET_SKIP_R=1`
excludes that host from a rollout. Use `T3CODE_FLEET_M3_SSH_HOST` to select
an alternate M3 SSH alias that resolves on R. The desktop needs the matching
CLI on any skipped environment before it can connect over SSH.

## Keeping agents running through a switch

With **Keep agents running across restarts** on (Settings → Maintenance, per host, off by
default), Claude and Codex sessions run in a separate holder process, so a restart no longer
interrupts their turns. Threads on a live holder don't count as busy, so plain `fleet` and
`fleet-activate` switch without waiting for them, and a drain doesn't wait for them.

With **Continue threads after restarts** (`continueThreadsAfterServerUpdate`) on, running turns
on any provider with a strong native thread reference (such as Antigravity, Claude, or Codex)
are recorded during graceful shutdown and resumed automatically on startup, so they also do not
count as busy during a switch. Turns still starting, turns without a strong native reference,
and turns waiting on a human reply still block or drain as before.

Holders are registered under `<state dir>/agent-holders/`. A holder from an older version
finishes the turn it has and exits; the next turn opens on the new version. A held agent can
outlive `t3 service stop` or quitting the app: it finishes its turn, and the holder exits after
30 quiet minutes with no server. To stop one now, send SIGTERM to the pid in its file.

## Failure and rollback

A server host that doesn't report the new version within five minutes is rolled
back automatically: its previous service definition, CLI link and database backup
(the first snapshot, taken after the old server stopped) return, and the old version
restarts. M5 does the same with its previous app. Other hosts are not rolled back, so
the error can leave the fleet on mixed versions. Before the backup and before a
restore, the switch also stops a leftover `t3 serve` that still owns the T3 home,
such as one the desktop started over SSH while the service was down. If it won't
exit, the rollback stops there and leaves the database and backup for you to restore.
Retry with `fleet-activate` and the same archived version. Healthy hosts that
already run it are verified and left running. A host with an interrupted
switch is checked and recovered by its helper.

These are the deploy tool's rollbacks. M3 runs `t3 serve`
directly, without the launcher described in
[server updates](../internals/07_server-updates.md), so its trial boot and rollback
do not apply here. K's, S's and R's services run that launcher, which serves the `activeVersion` in
`~/.t3/runtime/service-state.json` rather than the unit's version, so the switch sets
and restores that field with the unit. It refuses while the launcher has an update in progress.

## Distributor setup

R needs a lingering systemd user manager and batch SSH access to the fleet
aliases. Its systemd user needs authenticated `gh` access to change the pause
label on the factory issue. R builds the Linux `t3-fork-deploy` helper with
`cargo build --locked --release --manifest-path native/fork-deploy/Cargo.toml`.
Install the helper to `~/.local/bin` on R.
R's installed helper runs one transient `t3-fork-rollout.service`, so two
rollouts cannot switch the fleet at the same time. To disable submissions,
remove the installed helper on R after the job finishes. Keep the release
archive for recovery.

Each Linux target needs `rsync` and `sqlite3`. M5 uses its local macOS helper.
R verifies all artifacts when it receives them
and verifies the transferred archives again on each target before staging.
Target staging uses persistent storage under `~/.t3/fleet-staging` so the
helper remains available after reboot. The T3 runtime may prune unused staged
versions. The R archive is independent of that pruning.

Project folders are off by default because that beta layout disables thread
dragging. Rebuilds preserve existing Labs choices. Change folder settings in the
app; browser and mobile preferences can override defaults on each device.

Focused helper tests run with `cargo test --locked --manifest-path native/fork-deploy/Cargo.toml`.

Backups of the database, previous service definitions and M5's app are under
`~/.t3/backups/fleet/<version>` on each host. Incomplete staging does not switch
any host. Never use a public `t3 update` to repair a private fork version.
