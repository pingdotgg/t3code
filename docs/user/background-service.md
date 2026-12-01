# Running Cove Code in the background

Run Cove Code as a background user service on Linux, macOS, or Windows so your host stays reachable without keeping a terminal open.

## Manage the service

Install the `cove` CLI first ([Command line](./install.md#command-line)), then run these commands on the host machine:

| Task                                    | Command                                                       |
| --------------------------------------- | ------------------------------------------------------------- |
| Set up access from other devices        | `cove up`                                                     |
| Check how other devices reach it        | `cove status`                                                 |
| Install and start (or repair)           | `cove service install`                                        |
| Check status and log path               | `cove service status`                                         |
| Update to a newer release               | `cove update`                                                 |
| Restart                                 | `cove service restart`                                        |
| Stop and remove from startup            | `cove service uninstall`                                      |
| Remove service, launcher, and downloads | `cove uninstall` (keeps `~/.cove/userdata` and `service.env`) |

- Pairing codes are never written to logs; run `cove pair` or `cove up` on the host to connect a device.
- `cove update` asks before restarting (pass `--yes` in scripts). Pin a version with `cove update 0.0.42`, switch tracks with `--channel nightly`, or downgrade with `--allow-downgrade`.

`cove uninstall` removes the background service, the `cove` launcher, and the downloaded versions after showing you the list and asking once. Your projects, threads, and settings under `~/.cove/userdata` are kept, along with `service.env` under Cove home.

## Local network access

New services bind to localhost only. Run `cove up --lan` (sets `T3CODE_LAN=true` in `service.env`) to listen on LAN and Tailscale addresses for direct desktop/mobile connections, or `cove up --no-lan` to disable it. Anyone on that network can reach the port (gated by pairing). `T3CODE_HOST` overrides `T3CODE_LAN`. A remote web client still connects through Cove Connect, because browsers block plain HTTP from an HTTPS page.

## Configure the service environment

Add `KEY=VALUE` entries to `service.env` in your Cove home directory (`~/.cove/service.env` by default). Values are literal (quote spaces or `#`; no shell expansion) and survive installs and updates.

```dotenv
T3CODE_PORT=3775
T3CODE_HOST=127.0.0.1
```

- `PATH`, `T3CODE_HOME`, `T3_BOOT_SERVICE_UNIT`, and `T3_SERVICE_LAUNCHER_CONTEXT` cannot be overridden here.
- Run `cove service restart` after editing (and `chmod 600 ~/.cove/service.env` if it holds secrets).

## Platform support

- **Linux**: Requires systemd user services with lingering enabled so Cove Code starts at boot and survives logout. The unit is `covecode.service`.
- **macOS**: Starts at login, stops at logout. Keep the Mac logged in and awake for unattended access. If agents can't read Desktop/Documents/Downloads, grant Full Disk Access to the `cove` path in `~/Library/LaunchAgents/net.nokiy.cove.service.plist`.
- **Windows**: Runs windowless via Task Scheduler (`covecode-<domain>-<user>`) while signed in and auto-restarts on exit. Lock the screen instead of signing out for unattended access.

> Note: Signing out of Cove Connect does not stop or uninstall the background service.

## Keep the server responsive under memory pressure (Linux)

On Linux, agents run at lower priority than the server, but heavy memory use can still trigger the OOM killer. Run as your normal user:

```sh
cove service protect
```

It previews system changes, asks for confirmation and `sudo`, and optionally protects Tailscale and SSH too. Run `cove service restart` for OOM-killer protection to take effect, or `cove service protect --undo` to remove it.

## Troubleshooting

Run `cove service status` on the host to see the log path and health checks:

| Status                                 | Fix                                                                                                                                               |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `linger-disabled`                      | Run `sudo loginctl enable-linger "$(id -un)"` (or `ssh -t your-server '...'`), then retry setup as your normal user. Never run Cove Code as root. |
| `linger-unavailable`                   | Check `loginctl show-user "$(id -un)" --property=Linger` and verify `systemd-logind`.                                                             |
| `user-manager-unavailable`             | Run `systemctl --user status` in a login session to verify systemd user support.                                                                  |
| `service-disabled` / `service-stopped` | Check the log and `systemctl --user status covecode.service`, then run `cove service install`.                                                    |
| `restart-pending`                      | Run `cove service restart` to switch to the newly installed version.                                                                              |

For Cove Connect issues, see [Cove Connect troubleshooting](./t3-connect-troubleshooting.md).

## Reclaim database space

Cove Code automatically prunes old internal history while keeping conversations. Older databases that still hold freed space show a **Reclaim** button in **Settings → Maintenance** when at least 1 GiB is reclaimable (pauses the server/agents during repair).

For manually started servers (or CLI use), stop any hand-started server or desktop app and run:

```sh
cove doctor          # Interactive repair (auto-stops/restarts a background service)
cove doctor --dry-run
cove doctor --fix    # Non-interactive recommended repairs
```

- Needs free disk space of ~2× active data size (in `TMPDIR`/`/var/tmp` and beside the database). Large databases can take over an hour.
- `cove doctor` optionally offers to remove the legacy pre-0.1.0 `state.sqlite` backup only when all active projects and threads exist in the current database (`--fix` never deletes it automatically).
