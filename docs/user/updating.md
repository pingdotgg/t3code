# Updating T3 Code

T3 Code clients and servers can run on different machines and must share a compatible orchestration protocol. When a server or provider is behind, the sidebar update button and **Settings → Environments** handle updates.

## Update everything at once

On a machine that is always on (up about 22 hours a day for two of the last three days), the desktop app and the T3 Code background service download updates for their current track in advance. On other machines, such as laptops and new installs, updates download when you choose to update. Preparing an update leaves the app and server running. Choose when to install it, since restarting can interrupt work. Nightly builds can download several times a day. The desktop app also waits for you when Windows or NetworkManager marks the connection as metered.

Click the **Update** button at the bottom of the sidebar (web or desktop) to update outdated providers, behind servers, and the desktop app in one step.

- Hover to preview what will update; click while running to view per-machine progress or retry failures.
- Confirmation dialogs show which machines are skipped (offline, manual-only, or already refused by the server's own check) and how many active threads will pause/resume.
- Choose **Later** on the desktop restart countdown to restart when ready.

## Switch between Stable and Nightly

In the desktop app, change **Settings → About → Update track** to switch connected machines together.

- Moving a background service to an older Stable release requires running `t3 update --channel stable --allow-downgrade` on that host.
- A switch is blocked if the machine's database has schema changes the target track doesn't support yet. macOS desktop apps must switch on that Mac.

## Continue threads after restarts

**Settings → Maintenance → Continue threads after restarts** is enabled by default. After an update, crash, or reboot (once T3 Code starts again), supported active threads automatically resume—and threads waiting on subagents or monitors are woken and notified that background work stopped.

- Threads waiting for your approval/answer/secret—or archived, snoozed, or settled—are not auto-resumed.
- After 3 consecutive crash recoveries of an unfinished turn, the thread waits for your next message.
- Updating from V1? Read [Threads from older T3 Code versions](./thread-migration.md).

## Update a connected server manually

| Situation                           | Action                                                                                                |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Background service / desktop server | Click **Update server** in **Settings → Environments** (desktop hosts relaunch automatically).        |
| Installed `t3` CLI                  | Run `t3 update <version>` on the host (then `t3 service restart` if you declined the restart prompt). |
| `npx` server                        | Stop the server and relaunch with `npx t3@<version>` and your usual flags.                            |
| Package manager (Nix, AUR)          | Update via your package manager.                                                                      |

Each server checks npm/Homebrew/pnpm using its own local registry and proxy settings.

## Run your own fork

If you keep a fork of T3 Code, a machine can build it and run it instead of the releases:

```sh
t3 fork github.com/you/t3code
```

This builds the newest commit of the fork's default branch and switches the `t3` command and the background service to it. After you push a change, run `t3 update` on the machine to build and switch to it.

Before the switch, the build must start in a throwaway home and support your database's version. If the build or one of these checks fails, nothing changes. The switch itself makes no backup and has no automatic rollback: a commit that fails only on your existing data can leave the server down until you push a fix and run `t3 update`. If a switch stops partway, run the same command again.

- The machine needs Git, [Vite+](https://viteplus.dev) (`vp`), and Rust (`cargo`), and about 7 GB of free disk space during a build. Keep the fork up to date with T3 Code's `main`.
- The fork's build scripts and server run as you, so only use a repository you trust. Private repositories use your Git credential helper or SSH agent.
- `t3 fork` without a repository shows what the machine runs. `t3 fork --reset` goes back to the newest stable release.
- If your fork upgraded the database, a release that does not know the upgrade cannot open it. `t3 fork --reset` then stops and the machine stays on the fork. Try again after the next stable release. To keep a way back, [copy the database](#manual-update-on-the-server) before you switch.
- Releases refuse to run on a home that follows a fork, so the **Update** button, `npx t3`, the desktop app's own server, and a new SSH connection cannot replace the fork by accident. Releases up to 0.1.18 do not have this check, so do not run one there. The desktop app reports an incompatible database on such a home. The apps can still connect to the running server; the fork's interface can also replace the desktop app's as a [custom frontend](./custom-frontends.md). On a computer that runs the desktop app, give the fork its own home: add `--base-dir ~/.t3-fork` to `t3 fork <repository>`, to the command it prints for starting the fork, and to every later `t3 update` and `t3 fork --reset` for it.

## Update providers

Open **Settings → Providers** and click **Update** on a provider or **Update all** across connected environments. Running chats keep using their current CLI until they end; new sessions and model catalogs refresh automatically. (Provider update checks in **Settings → Maintenance** must be enabled to fetch model catalog updates.)

Turn on **Automatically update provider CLIs** (**Automatic updates** on mobile) in **Settings → Providers → Advanced** to install compatible updates per environment when no agent is working or waiting for your approval. A new release is installed once it has been out for a day, and a failed update is retried once a day later (requires provider update checks).

## Mobile updates

- Update connected environments and providers from **Settings → Environments** on mobile. A provider's own page in **Settings → Providers** can also install a recommended version and copy the update command, and **Update all** at the top of **Providers** updates every provider that is behind on the environments you have selected. It leaves out environments you can only view and installations T3 Code can't update itself, and it is hidden while a project is selected.
- Update the mobile app via the App Store or Google Play (background over-the-air updates apply on next app switch and preserve drafts/queued messages).
- When a newer store release has been out for about half a day and your device has not installed it, the thread list shows **Update available**. Dismissing it hides that release; **Settings → About** keeps the link.

## Troubleshooting

- **Version mismatch**: Update whichever side (app or server) the connection notice names.
- **Failed update**: Retry once; confirm you updated the host machine (not just the client) and that only one server owns the T3 home directory.
- **Update refused: run the command from the refusal on the server machine**: A background service last started by an older version may roll an update back when its database upgrade takes long. After an earlier timeout, or with a large database, the server refuses the update from the app and keeps running. Update on the host once instead, in a terminal outside T3 Code, since stopping the service closes T3 Code's terminals. It has no time limit but makes no backup, and the server is down until the upgrade ends. On Linux:
  1. Stop the service: `systemctl --user stop t3code`.
  2. Copy the database file that the message names, with any `-wal` and `-shm` files beside it. For the default T3 home: `mkdir -m 700 ~/t3-backup && cp ~/.t3/userdata/statev2.sqlite* ~/t3-backup/`. Versions before 0.1.0 use `state.sqlite` instead of `statev2.sqlite`.
  3. Run the command from the message (`t3 update --yes --base-dir <T3 home>`). It returns right away and the service finishes the upgrade; follow "Upgrading database (N of M)" in `userdata/logs/boot-service.log` in that T3 home. If the upgrade is interrupted, finished steps are kept and only the interrupted one starts over. Later updates can run from the app again, however long the database upgrade takes.
- **macOS app did not reopen after an update**: Older versions renamed the app when its label or track changed. Open T3 Code from `/Applications` and re-pin it to the Dock.
- **Desktop won't start?** If the recovery window reports an incompatible migration history, use the build that last wrote to the database or install a compatible update. Select **Update** if available or **Copy details** for a bug report.

### Update refused: old service launcher

An app update replaces the server process, but an older background service launcher keeps running until the service restarts. Launchers from before `0.1.17-nightly.20261217.6373` (or launchers whose version cannot be verified) can damage the database if an update rolls back, so T3 Code refuses the remote update and leaves everything running unchanged.

#### If the error gives a `t3 service restart` command

Your service definition already points to a safe launcher, and only the old launcher process is still running. Run the `t3 service restart` command from the error on the server machine (keeping its `--base-dir` flag if shown), wait for the server to reconnect, and update from the app again. You do not need the manual steps below.

#### Manual update on the server

Use these steps when a restart is not enough or the running launcher could not be verified.

> **Warning:** This manual update path makes **no automatic database backup**. Do not skip the backup step below.

First, identify the T3 home directory (`<T3 home>`) and database path for the service:

- The default T3 home is `~/.t3` on Linux/macOS and `%USERPROFILE%\.t3` on Windows (`$HOME\.t3` in PowerShell).
- If the service uses a custom home, run `t3 service status` or inspect the installed service definition:
  - **Linux**: Check `T3CODE_HOME` in `systemctl --user cat t3code.service` (`~/.config/systemd/user/t3code.service`).
  - **macOS**: Check `T3CODE_HOME` in `~/Library/LaunchAgents/com.t3tools.t3code.service.plist`.
  - **Windows**: Check the `--base-dir` argument in the `t3code-<domain>-<user>` task's action in Task Scheduler.
- The database is `<T3 home>/userdata/statev2.sqlite` (versions before `0.1.0` use `state.sqlite`).

Then follow these steps in order:

1. **Disconnect all T3 Code SSH environments for this home** on every desktop before stopping the service. Keep them disconnected on every desktop until recovery is complete, so a desktop SSH environment does not reconnect and start another server against the same database while the service is stopped. Regular SSH terminals can stay open.
2. **Stop the running service** while keeping its service definition installed:
   - If you started `__service-launcher` in the foreground, press `Ctrl-C` in its terminal.
   - **Linux**: Run `systemctl --user stop t3code.service`. Keep the unit installed.
   - **macOS**: Run `launchctl bootout gui/$(id -u)/com.t3tools.t3code.service`. Keep the plist (`~/Library/LaunchAgents/com.t3tools.t3code.service.plist`).
   - **Windows**: Open Task Scheduler, find the `t3code-<domain>-<user>` task (for `%USERDOMAIN%` and `%USERNAME%`), **disable** it, and then **End** it. Keep the task.
3. **Wait for both the launcher and server processes to exit completely** before touching the database:
   - **Linux**: Confirm `systemctl --user status t3code.service` shows the service is inactive with no running processes.
   - **macOS**: Confirm `launchctl print gui/$(id -u)/com.t3tools.t3code.service` reports that the service could not be found (plain `bootout` can return before shutdown finishes).
   - **Windows**: Confirm the task shows Ready/Disabled in Task Scheduler and no `t3.exe` process for this home is still running.
4. **Copy the database with its `-wal` and `-shm` files** (this path makes no automatic backup):
   - **Linux / macOS** (replace `~/.t3` with your `<T3 home>` and `statev2.sqlite` with `state.sqlite` if pre-0.1.0):
     ```sh
     mkdir -m 700 ~/t3-backup && cp ~/.t3/userdata/statev2.sqlite* ~/t3-backup/
     ```
   - **Windows (PowerShell)** (replace `$HOME\.t3` with your `<T3 home>` and `statev2.sqlite` with `state.sqlite` if pre-0.1.0):
     ```powershell
     New-Item -ItemType Directory "$HOME\t3-backup" -ErrorAction Stop | Out-Null
     Copy-Item "$HOME\.t3\userdata\statev2.sqlite*" "$HOME\t3-backup\" -ErrorAction Stop
     ```
   Use a new backup directory name if `t3-backup` already exists so you never overwrite an earlier backup or mix `-wal` files from different runs. Verify that the main database file and any `-wal` and `-shm` files beside it were copied.
5. **Run the update in a fresh terminal outside T3 Code** (a fresh PowerShell window on Windows):
   - **Linux / macOS**:
     ```sh
     t3 update --yes --base-dir ~/.t3
     ```
   - **Windows (PowerShell)**:
     ```powershell
     t3 update --yes --base-dir "$HOME\.t3"
     ```
   Replace `~/.t3` / `$HOME\.t3` with your `<T3 home>` so an outside shell's `T3CODE_HOME` cannot redirect the update. Pass `--channel nightly` if this host tracks Nightly, or pass an exact release (`t3 update <version> --yes --base-dir <T3 home>`).
6. **Check and repair the service**: With the updated `t3` CLI and the same `--base-dir`, check `t3 service status --base-dir <T3 home>`. If the service is stopped, disabled, or missing (including on Windows after disabling the Task Scheduler task), run `t3 service install --base-dir <T3 home>`. Once the service is running again, you can reconnect the T3 Code SSH environments from step 1.
