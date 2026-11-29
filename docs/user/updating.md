# Updating T3CodeJP

Use installers and server archives from the
[T3CodeJP releases](https://github.com/YmSaki/t3codeJP/releases). The official T3 Code
npm package and app-store listings do not distribute this fork. Its default data
directory is `~/.t3codejp`; keep a backup before moving data from another installation.

For a standalone CLI server, run `t3 update` on its host. It selects the newest
published release on the server's current channel, including CLI-only releases.
Use `t3 update 1.0.1` to request a particular published version. Stop active
agent work before restarting a server, and restart an unmanaged `t3 serve`
process yourself after updating. Saved threads, settings, and attachments stay
in the same data home. Updating one host does not update your desktop app or
servers on other machines.

The app you use and the server running your agents can be on different machines.
When a server is behind your web or desktop app, the update button at the bottom
of the sidebar and **Settings → Environments** offer to update it.

## Update everything at once

The update button at the bottom of the sidebar updates every connected machine
in one step. It updates outdated providers, then servers that are behind, then
the desktop app you are using. Servers move to the
version your desktop app is installing, or to your web app's version. A
background service stays on its current release channel. A remote desktop app
installs the latest release from its own channel. Hover the button to see what
it will update.

While it runs, the button widens to show progress. It names a machine that is
taking longer than usual, and offers **Retry** for a server that failed. Click
it to see every machine. The desktop app restarts once each server has started
its own restart, after a short countdown. Choose **Later** to keep working and
restart from the update button when you are ready. A server still restarting
finishes on its own, and the button keeps showing it after the desktop app
restarts.

Each server checks that it can install the release before it restarts. If the
release is not available to a server yet, its update fails, the server keeps
running, and you can retry. The confirmation lists each machine it skips and
why, such as a machine that is offline or needs a manual update. Use
**Settings → Environments** for those.

If a desktop app restarts on its old version, T3 Code tells you the update did
not apply. It does not install that version again on its own, even when another
device asks. Use the update button on that machine to retry.

The confirmation counts the running threads that the restarts will interrupt,
and how many can resume afterwards. See **Continue threads after restarts**
below.

## Switch between Stable and Nightly

In the desktop app, change **Settings → About → Update track**. T3 Code shows each
connected machine it will move and each one it skips, then moves them in one
step. Remote servers install the latest release on the new track. Remote desktop
apps reinstall on the new track. This app reinstalls last. Your threads,
settings, and data stay.

A background service cannot move to an older release remotely. When Stable is
older than its Nightly, run `t3 update --channel stable --allow-downgrade` on
that machine.

A switch is blocked for a machine whose database already has changes the
target release does not support, or when T3 Code cannot confirm that it does.
The dialog says why: update a machine on its current track first when its
release is too old to check, or wait until the target track includes the
changes. A Mac running the desktop app must switch on that Mac.

Each machine keeps the new track even if its switch did not finish, but it
moves to that track only through a switch. **Update track** shows how many
machines still run the other track. **Review** opens the same dialog with fresh
checks.

## Before you update

Server updates restart the connection and can interrupt active agents and
terminal commands. Saved threads, settings, and project files remain.

Before an upgrade or a track switch, keep the exact installer or archive for
the version that works. Quit the desktop app and stop the server before
copying its full T3 home directory to a separate location. The default is
`~/.t3codejp`. If you configured `T3CODE_HOME` or `--base-dir`, back up that
directory instead. For a background service, `t3 service uninstall` stops it
and preserves its data. Run `t3 service install` when you are ready to start it
again. Use the same home for both commands. Back up project repositories
separately if they contain work you need.

**Settings → Maintenance → Continue threads after restarts** is on by default.
It resumes supported active threads after an update, crash, or machine
restart. Changes are saved to connected environments that support this setting;
update older servers first. If a supported environment was offline or has a
different value, use **Apply to all** in Settings after it connects.
T3 Code must start again on that machine;
the setting does not enable automatic startup. Terminal commands may still be
interrupted, and threads without saved provider resume state need a new message.
A thread that finished its turn to wait on a subagent, a background task, a Claude
monitor, or a command or other monitor the agent said it was waiting on is woken and told that this work
stopped. Other background shells and monitors, such as a dev server and its
watchdog, do not wake it; the thread learns about them with your next message.
A thread is not resumed while it waits for your approval, answer, or secret, or
while it is archived, snoozed, or settled. After three consecutive crash recoveries
of an unfinished turn, the thread waits for your next message, even when crashes
are more than five minutes apart. A completed turn or a planned shutdown resets
that limit.

Updates from the previous orchestration system preserve conversation transcripts but cannot carry
every kind of runtime history forward. Read [Threads from older T3 Code versions](./thread-migration.md)
before continuing an important older thread.

## When versions don't match

A client and server must speak the same orchestration protocol. Desktop and
the bundled web client ship with their own server version. For a remote server,
use that server's bundled web client or a compatible T3CodeJP desktop release.
Stable and Nightly releases can use the same protocol, and a release in either
track can change it.

- If the client requires a newer protocol, update the server on the machine
  named in the notice.
- If the server requires a newer protocol, update the app you are using.

If the matching fork release is unavailable, open the bundled web client on
the server's URL. T3CodeJP supports fork clients paired to fork servers. An
upstream client on the same protocol can connect directly in some versions.
Use each product's own releases and Connect configuration.

## Update a connected server

The offered action depends on how the server runs:

| Action                     | What to do                                                                                                                                                                                                   |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Update server**          | Keep the client open while it installs and reconnects. Supported background services update remotely. For a desktop-hosted server, this also closes and relaunches the desktop app on the host.              |
| **Update the desktop app** | Update the desktop app on the machine running the server, then reopen it if needed.                                                                                                                          |
| **Copy update command**    | Run the command on the named host using the fork's installed CLI, then restart the server with your usual options. If the command names the official npm package, install the matching fork archive instead. |
| **Copy relaunch command**  | Stop the command-line server on its host and relaunch with the copied command, keeping your usual subcommand and options. This does not update an installed `t3` command.                                    |

On the host, run:

```sh
t3 update <client-version>
```

Replace `<client-version>` with the version shown in the notice. The command
asks before restarting the background service; if you decline, run
`t3 service restart` when you are ready. For a server you started by hand,
stop it and start it again afterwards with your usual options such as `--host`
or `--tailscale-serve`.

If you decline the restart for a background service installed by an older
release, the service can stay down after a crash or reboot until you run
`t3 service restart`.

If you previously ran the official server through `npx t3`, install the fork's
standalone CLI instead. Do not use `npx t3@<client-version>` to obtain a T3CodeJP
version. Check which `t3` your shell runs before updating; the fork's default
launcher is `~/.t3codejp/cli-bin/t3` on macOS/Linux or
`~\.t3codejp\cli-bin\t3.cmd` on Windows.

## If an update fails

Keep the client open until it reconnects or reports a failure. A failed service
update can roll back to the previous version. If the update still fails:

1. Check the notice for the machine and target version, then retry the offered action once.
2. If the target release is unavailable, keep using the working version. For a
   command-line server you manage yourself, use `t3 update <version>` on the
   host and relaunch it once the download succeeds.
3. If the new version is installed and fails to start, restore the previous
   version and its data together.

Only one server can use a T3 home directory at a time. If startup reports that
another server owns it, stop that server before retrying, or use a separate home
directory and pair with the running server.

### Restore a previous version and its data

1. On the server's machine, quit the desktop app and stop any CLI server. Use
   `t3 service uninstall` to stop a background service and remove it from startup.
2. Move the current T3 home directory aside to keep its logs and any work made
   since the backup. Put the complete backup from before the update in its
   place. Keep settings, secrets, attachments, and SQLite files together.
3. For desktop, reinstall the matching fork installer. For the standalone CLI,
   reinstall the exact fork version with `T3CODE_VERSION` set as described in
   [Install T3CodeJP](./install.md#command-line). For a server run directly from
   an archive, start the retained version with the same arguments and home.
   Run `t3 service install` with the restored home if you used a background service.
4. Check that your threads, settings, and attachments are present, then
   reconnect your clients. Keep the newer copy until recovery is complete.

Restoring a backup returns the server to the state captured in that backup.
`t3 update --allow-downgrade` changes the installed version when the database
preflight passes. It cannot undo database migrations. If you have no matching
backup and the previous version rejects the database, keep the data and use a
release that supports it.

### macOS app does not reopen after an Alpha update

Updating an older **T3 Code (Alpha)** installation can replace it with
**T3 Code (Beta)** without reopening the app. Open **T3 Code (Beta)** from
Applications, or run:

```sh
open "/Applications/T3 Code (Beta).app"
```

If an old Dock shortcut no longer opens the app, remove it and add the Beta app
from Applications again.

## If the desktop app does not start

If the desktop app's server keeps failing at startup, T3 Code shows a "T3 Code
could not start" window instead of the app. If a newer version is available,
choose **Update** to install it. The window can also link to the last version
that started on your computer. If you go back, follow the [restore steps](#restore-a-previous-version-and-its-data)
so the older app starts with the matching backup. Use **Copy details** to include
the error in a bug report.

## Registries and proxies

T3CodeJP checks its own GitHub Releases for server versions and downloads.
A missing fork archive is unavailable; an official build is not substituted.
`T3CODE_RELEASE_BASE_URL` can select an archive mirror on the server, but does
not change the repository used to discover versions.

Provider updates still use the package manager that installed each provider.
For npm-installed providers, configure npm's registry, authentication, and proxy
on the server's machine. Homebrew and pnpm installations use their respective
tools.

## Update providers

**Settings → Providers** shows provider updates for the selected environment.
**Update all** updates every outdated provider on every connected environment
at once. Hover it to see which providers it will update. A provider is left out
when any of its enabled, outdated instances offers only a manual update command,
or when its instances use different update commands, such as two instances that
run different CLI installs. Update those by hand, or point every instance of the
provider at the same CLI.

After a successful provider CLI update, T3 Code refreshes model discovery for
every enabled instance of that provider using its own configuration. Connected
clients receive the refreshed catalogs automatically. Provider update checks
must be enabled to download the latest T3 Code model catalog.

Provider updates do not restart running chats. An existing session can keep
using the previous CLI until it ends. If discovery fails, check the provider
status and refresh it again.

## Mobile updates

On a compatible mobile build, you can update an environment from
**Settings → Environments**. Select it and use **Check for updates** to find the
latest release on its current channel that is published for the environment's
platform. Keep the app open while the environment
updates and reconnects. Hosts that cannot update remotely show instructions for
updating on the machine instead.

The same page lets you refresh provider status and update supported providers.
These controls require a connected environment and permission to operate it.
Provider update checks and restart continuation preferences are in
**Settings → Maintenance**. If provider update checks are disabled, enable them
there before refreshing to find newer versions. The same setting controls whether
T3 Code downloads model catalog updates, so with it off new models may not appear
until you enable it and refresh provider status.

Fork mobile distribution is in preparation. If a mobile or hosted client can no
longer connect after an update, use the server's bundled web client in your
browser while a compatible client is being restored. [Install T3CodeJP](./install.md)
lists the available fork clients.
