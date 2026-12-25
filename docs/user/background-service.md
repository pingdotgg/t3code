# Running T2 Code in the background

Run T2 Code as a background user service on Linux, macOS, or Windows so your host stays reachable without keeping a terminal open.

## Manage the service

Install the `t2code` CLI first ([Command line](./install.md#command-line)), then run these commands on the host machine:

| Task                                    | Command                                                       |
| --------------------------------------- | ------------------------------------------------------------- |
| Set up access from other devices        | `t2code up`                                                   |
| Check how other devices reach it        | `t2code status`                                               |
| Install and start (or repair)           | `t2code service install`                                      |
| Check status and log path               | `t2code service status`                                       |
| Update to a newer release               | `t2code update`                                               |
| Restart                                 | `t2code service restart`                                      |
| Stop and remove from startup            | `t2code service uninstall`                                    |
| Remove service, launcher, and downloads | `t2code uninstall` (keeps `~/.t2/userdata` and `service.env`) |

- Pairing codes are never written to logs; run `t2code pair` or `t2code up` on the host to connect a device.
- `t2code update` asks before restarting (pass `--yes` in scripts). Pin a version with `t2code update 0.0.42`, switch tracks with `--channel nightly`, or downgrade with `--allow-downgrade`.

## Local network access

With T2 Connect on, your signed-in desktop and mobile apps connect directly over your LAN or Tailscale when they can reach the host there, and through T2 Connect otherwise. There is nothing to turn on. A Linux virtual machine opens only Tailscale by itself, because its other network can belong to a hosting provider. If it is on your own LAN, run `t2code up --lan`. Direct connections use plain HTTP, so on a network you don't trust, add `T2CODE_HOST=127.0.0.1` to `service.env` to keep every connection inside T2 Connect. Hosted `app.t2.codes` always uses T2 Connect.

To pair devices over your LAN or tailnet without T2 Connect, run `t2code up --lan` (sets `T2CODE_LAN=true` in `service.env`), or `t2code up --no-lan` to stop. `T2CODE_HOST` overrides `T2CODE_LAN`.

## Configure the service environment

Add `KEY=VALUE` entries to `service.env` in your T2 home directory (`~/.t2/service.env` by default). Values are literal (quote spaces or `#`; no shell expansion) and survive installs and updates.

```dotenv
T2CODE_PORT=3772
T2CODE_HOST=127.0.0.1
```

- `PATH`, `T2CODE_HOME`, `T2_BOOT_SERVICE_UNIT`, and `T2_SERVICE_LAUNCHER_CONTEXT` cannot be overridden here.
- Run `t2code service restart` after editing (and `chmod 600 ~/.t2/service.env` if it holds secrets).

## Platform support

- **Linux**: Requires systemd user services with lingering enabled so T2 Code starts at boot and survives logout.
- **macOS**: Starts at login, stops at logout. Keep the Mac logged in and awake for unattended access. If agents can't read Desktop/Documents/Downloads, grant Full Disk Access to the `t2` path in `~/Library/LaunchAgents/com.t2code.t2code.service.plist`. That path stays the same across updates, so the grant carries over; a service installed by an older version moves to it on its next update and needs the grant once more.
- **Windows**: Runs windowless via Task Scheduler (`t2code-<domain>-<user>`) while signed in and auto-restarts on exit. Lock the screen instead of signing out for unattended access.

> Note: Signing out of T2 Connect does not stop or uninstall the background service.

## Keep the server responsive under memory pressure (Linux)

On Linux, agents run at lower priority than the server, but heavy memory use can still trigger the OOM killer. Run as your normal user:

```sh
t2code service protect
```

It previews system changes, asks for confirmation and `sudo`, and optionally protects Tailscale and SSH too. Run `t2code service restart` for OOM-killer protection to take effect, or `t2code service protect --undo` to remove it.

When the host is in trouble, the sidebar (or a pill at the bottom of the thread
list on mobile) says so: **Low on memory** (this can happen before
memory runs out), **Almost out of disk space** (where T2 Code keeps its data and
worktrees), **Machine overloaded** (work waiting for a CPU), or **Disk I/O waits**
(some tasks are waiting for disk reads or writes).
A machine that is merely busy shows nothing. With several machines in trouble,
one notice covers them all. On Linux the warning names the agents using the most
memory or CPU, and you can force stop one there to free the machine for the
rest. Their threads also show a warning icon in the thread list.

You can hide the notice until the problem clears, for an hour, or until tomorrow
(on mobile, swipe the pill away to hide it until the problem clears). Hiding
lasts only on that device, and a different problem always shows. A notice hidden
until the problem clears also shows again if the problem comes back later, or if
no device was connected to that machine for a while. The thread warning icons
stay. A machine running an older T2 Code
Code can't tell when a problem clears, so there only the timed choices are
offered and a swipe hides the pill for an hour.

## Troubleshooting

Run `t2code service status` on the host to see the log path and health checks:

| Status                                 | Fix                                                                                                                                             |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `linger-disabled`                      | Run `sudo loginctl enable-linger "$(id -un)"` (or `ssh -t your-server '...'`), then retry setup as your normal user. Never run T2 Code as root. |
| `linger-unavailable`                   | Check `loginctl show-user "$(id -un)" --property=Linger` and verify `systemd-logind`.                                                           |
| `user-manager-unavailable`             | Run `systemctl --user status` in a login session to verify systemd user support.                                                                |
| `service-disabled` / `service-stopped` | Check the log and `systemctl --user status t2code.service`, then run `t2code service install`.                                                  |
| `restart-pending`                      | Run `t2code service restart` to switch to the newly installed version.                                                                          |

For T2 Connect issues, see [T2 Connect troubleshooting](./t2-connect-troubleshooting.md).

## Reclaim database space

T2 Code automatically prunes old internal history while keeping conversations. To keep large databases small, turn on **Settings → Labs → Delete old tool calls** on each machine. Once its database passes 1 GiB, T2 Code then permanently deletes tool calls, their output and reasoning that nobody has needed for a while:

- **Subagents:** after 2 days without activity. The parent thread keeps the prompt and the answer.
- **Other threads:** after 30 days without activity.
- **Compacted threads:** 2 days after a compaction, long tool input and output from before it goes. The calls stay with the start and end of a long input, and commands keep the last 2,000 characters of their output.

Messages, answers, plans, failed steps, checkpoints, rendered pages, side chats and anything a live fork still shows stay. Turning it off stops the deletion but does not bring anything back. The provider's own session files are separate and are not changed.

With or without it, very long tool input and output is shortened when it is saved.

T2 Code returns freed space to the disk in the background while you keep working. With 1 GiB or more to return, that takes minutes to a few hours. To get it back at once, use **Reclaim** in **Settings → Maintenance** on any client. T2 Code on that machine goes offline for a few minutes, and running agents stop. Databases from older versions never shrink on their own until you do this once.

For manually started servers (or CLI use), stop any hand-started server or desktop app and run:

```sh
t2code doctor          # Interactive repair (auto-stops/restarts a background service)
t2code doctor --dry-run
t2code doctor --fix    # Non-interactive recommended repairs
```

- Needs free disk space of ~2× active data size (in `TMPDIR`/`/var/tmp` and beside the database). Large databases can take over an hour.
- `t2code doctor` optionally offers to remove the legacy pre-0.1.0 `state.sqlite` backup only when all active projects and threads exist in the current database (`--fix` never deletes it automatically).
