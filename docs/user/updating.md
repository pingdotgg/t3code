# Updating T3.CodeShip

The app you use and the server running your agents can be on different machines.
When a server is behind your web or desktop app, the update button at the bottom
of the sidebar and **Settings → Machines & access** offer to update it. The desktop
app checks for new releases on its own, so the update button appears only when
there is something to update. If a downloaded update's installer goes missing,
the button offers **Check again** so the update can be downloaded again.

Open **Release notes** at the top of the sidebar or search for **Release notes**
in the command palette. The history covers your installed app version. Search by
date, title, or a word in a note to find older changes offline.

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
**Settings → Machines & access** for those.

If a desktop app restarts on its old version, T3.CodeShip tells you the update did
not apply. It does not install that version again on its own, even when another
device asks. Use the update button on that machine to retry.

The confirmation counts the running threads that the restarts will interrupt,
and how many can resume afterwards. See **Continue threads after restarts**
below.

## Safe update with running chats

When chats are running on the desktop app's own server, installing its update
from the update button or **Settings → Maintenance & about** becomes a **Safe update**. The
confirmation lists the chats that resume after the restart, and any waiting for
your answer, which stop and need a reply. T3.CodeShip saves where each running chat
is, installs the update, restarts, and resumes them, even when **Continue
threads after restarts** is off. An update another device starts follows that
setting instead.

Agents run the commands they wait on, such as a test run, a build or a push,
through T3.CodeShip, outside the agent and the server. These carry on through the
update and tell their chat when they finish, so the Safe update lists them under
**Carry on through the update** and does not wait for them.

A restart stops other background work: a task or subagent a chat's agent started
and is waiting on. It also stops the tool calls and subagents a running chat is
waiting on, and the calls it queued behind them never start.
When chats are waiting on such work or running tool calls, the Safe update lists
them, and **Update when it finishes** installs the update once the listed work is
done and each listed chat has no tool call running, so the chats still get their
results. Background work the chats start after you choose this does not delay
the update: the restart stops it, and the chats restart it when they resume. A
chat that keeps working holds the update only until its first moment between
tool calls. While it waits, the update button shows how many tasks are still
running; open it to **Update now** or **Stop waiting**. A dev server or watcher
left running does not hold the update, and neither does a chat that is only
answering, waiting for your answer, or waiting for another chat or a delegated
task: it resumes after the restart and waits again, while the other chat's own
work holds the update if it runs on this server. When a restart does cut a
chat's tool calls, the resumed chat is told which ones, so it checks them
before running them again.

Updating a server on another machine waits the same way for the work its chats
are waiting on, and shows how many tasks it waits for, with **Update now** and
**Cancel**.

## Install updates automatically

Turn on **Install updates automatically** under **Settings → Maintenance & about → Updates**.
Set **Automatic update time** in the machine's local time. It defaults to **03:00**. The machine checks at that time. If a newer
release was published by then, the machine installs the newest available release.
The desktop app installs the newest release its update feed offers, which is never older than
the one due. A machine that was off or asleep checks when it comes back. If only releases
published after the scheduled time are available, it waits for the next day. You can share the
setting across machines.

The machine first gives chats two hours to finish, then holds new scheduled starts and gives
running chats another three hours. Messages you send still start while it waits; agents' wakes and
automatic retries wait for the update. After that it waits up to one more hour for background work
and running tool calls, then installs. A chat that starts while the release downloads does not
restart these waits. Scheduled starts and accepted webhooks stay held while the release downloads
and until the restart, and run after it (or when the wait ends without an install). A held
fixed-time occurrence runs once if its scheduled time is closer than the next regular occurrence,
even with **Catch up a missed run** off. You can still run tasks manually. Turn automatic updates
off to cancel the wait, or use the manual update controls to install at any time.

Chats the update interrupted resume after the restart according to **Continue threads after
restarts**, which is on by default. On desktop, the app installs even when its window is closed
if it is still running. The install restarts every server the app runs, such as its WSL server,
so the waits cover every server, including one that is still starting. Even after the chat
deadline, the app retries later if it cannot confirm which servers are running and that each
has paused scheduled starts and reported its work. You can start updates manually on a
server you run with `t3 serve`.

On a Linux server that runs T3.CodeShip as its background service, the update reboots the machine
instead of only restarting T3.CodeShip when the operating system asks for a reboot, for example
after a kernel upgrade. The machine comes back on the new release and chats resume as after any
update. With no release to install, the check at the automatic update time waits for chats the
same way and reboots, but it never stops a chat: if one is still running after the wait, the reboot
waits for the next night. This needs the machine's reboot helper,
`/usr/local/sbin/agent-reboot-if-required`, which the service user may run with `sudo -n`; without
it, updates only restart T3.CodeShip. The helper skips the reboot while a CI job runs or when the
machine rebooted in the last 20 hours, and the next night tries again.

An update that fails, or restarts the same version, is tried again after 15 minutes, then after
twice as long each time, up to six hours, also across restarts. A release the launcher rolled
back, or a desktop update that did not apply, holds off automatic installation until a newer
release reaches its daily install time.

## Switch between Stable and Nightly

In the desktop app, change **Settings → Maintenance & about → Update track**. T3.CodeShip shows each
connected machine it will move and each one it skips, then moves them in one
step. Remote servers install the latest release on the new track. Remote desktop
apps reinstall on the new track. This app reinstalls last. Your threads,
settings, and data stay.

A background service cannot move to an older release remotely. When Stable is
older than its Nightly, run `t3 update --channel stable --allow-downgrade` on
that machine.

A switch is blocked for a machine whose database already has changes the
target release does not support, or when T3.CodeShip cannot confirm that it does.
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

**Settings → Threads → Recovery → Continue threads after restarts** is on by default.
It resumes supported active threads after an update, crash, or machine
restart. Changes are saved to connected environments that support this setting;
update older servers first. If a supported environment was offline or has a
different value, use **Apply to all** in Settings after it connects.
T3.CodeShip must start again on that machine;
the setting does not enable automatic startup. Threads resume one at a time and wait
while the machine is short of memory; see
[Wait while memory is short](project-settings.md#wait-while-memory-is-short). Terminal commands may still be
interrupted, and threads without saved provider resume state need a new message.
A message the restart cut before the agent received it, while its worktree was
being prepared or its agent was starting, is sent again as it was, with the same
model and worktree. If its agent still cannot start, or does not answer within 5 minutes,
the message fails with the reason instead of staying in **Starting**. A resumed agent is
told the delegated tasks its cut turn started, with their ids, so it checks on them
instead of delegating them again. If you or an agent send that chat a new message, or press
**Resume**, before it resumed, also with this setting off, the cut message goes
first in its own worktree and the new one follows. When the restart came while the message was being sent, the
agent is also told it may have it already, so it does not repeat work; a `/goal`
command in that state is not sent again, so send it yourself if you still need it.
Messages you queued behind a resumed turn follow once it finishes; if it fails,
they wait for you, as after any failure.
A thread that finished its turn to wait on a subagent, a background task, a Claude monitor or `sleep` timer, or another
command or monitor the agent said it was waiting on is woken and told that this work
stopped. The same happens when the agent's own process ends while it waits, or its session
fails or is closed after a long time without activity, even if the server keeps running.
A thread woken that way is not woken again by a second closure for inactivity.
Ending the agent's process yourself does not wake it: **Stop**, **Edit from here** or
**Retry**, a forced stop, a sign-out, archiving or settling the thread, or changing its
account, access mode, workspace or provider. Neither does a process that ends in the
middle of a turn, which fails that turn instead. Other background shells and monitors,
such as a dev server and its watchdog, do not wake it either. In those cases the thread
learns what stopped with your next message. After **Edit from here** or **Retry** that
leaves out work started by the messages you removed. **Stop and send**, and a turn moved
to another account during a usage limit, restart the running turn and end its process too:
the restarted turn is told.
An interrupted `/compact` compacts again. An approval or secret the restart
cancelled is asked for again when the thread resumes. A question the agent asked
stays open for your answer, which continues the thread. A thread is not resumed
while it is archived, snoozed, or settled, or after you stopped it. One that waits
for memory has begun to resume: snoozing it only hides it, and Stop ends it. After three
consecutive crash recoveries of an unfinished turn, even when they are more than five
minutes apart, or three automatic resumes of the same turn within five minutes, the
thread waits for your next message. A completed turn or a planned shutdown resets the
crash limit.
Scheduled-task runs also stay stopped when a newer run of their task started, or its
next scheduled time came, while they were stopped. After a crash, that counts from the
server's last activity, not from when it came back. If `settings.json` cannot be read, threads still resume
unless the file sets this option to `false`.

Updates from the previous orchestration system preserve conversation transcripts but cannot carry
every kind of runtime history forward. Read [Threads from older T3.CodeShip versions](./thread-migration.md)
before continuing an important older thread.

## When versions don't match

A client and server must speak the same orchestration protocol. If they do not, the connection is
refused rather than running half-upgraded:

- An app newer than the server is blocked before connecting, with a notice telling you to update
  T3.CodeShip on the machine named in the notice.
- A server newer than your app refuses the connection with an update message.

Update the side the notice names, then reconnect.

## Update a connected server

The offered action depends on how the server runs:

| Action                     | What to do                                                                                                                                                                                                                                                    |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Update server**          | Keep the client open while it installs and reconnects. Supported background services update remotely and move the host's installed `t3` command to the new version. For a desktop-hosted server, this also closes and relaunches the desktop app on the host. |
| **Update the desktop app** | Update the desktop app on the machine running the server, then reopen it if needed.                                                                                                                                                                           |
| **Copy update command**    | Run the command on the named host to update the detected global npm install or installed `t3` command, then restart the server with your usual options.                                                                                                       |
| **Copy relaunch command**  | Stop the command-line server on its host and relaunch with the copied command, keeping your usual subcommand and options. This does not update an installed `t3` command.                                                                                     |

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

If you run the server with `npx` rather than an installed `t3`, there is
nothing to update on the host: stop the server and relaunch it as
`npx t3@<client-version>` with the same subcommand and options.

## If an update fails

Keep the client open until it reconnects or reports a failure. A failed service
update can roll back to the previous version. If the update still fails:

1. Retry the offered action once.
2. Check that you updated the server's machine, not only the device you are using.
3. For a command-line server, stop it and relaunch the exact version shown in the notice.

Only one server can use a T3 home directory at a time. If startup reports that
another server owns it, stop that server before retrying, or use a separate home
directory and pair with the running server.

### macOS app does not reopen after an Alpha update

Updating an older **T3.CodeShip (Alpha)** installation can replace it with
**T3.CodeShip (Beta)** without reopening the app. Open **T3.CodeShip (Beta)** from
Applications, or run:

```sh
open "/Applications/T3.CodeShip (Beta).app"
```

If an old Dock shortcut no longer opens the app, remove it and add the Beta app
from Applications again.

## If the desktop app does not start

If the desktop app's server keeps failing at startup, T3.CodeShip shows a "T3.CodeShip
could not start" window instead of the app. If a newer version is available,
choose **Update** to install it. If not, the window links to the last version
that started on your computer. Download and install it to go back. Use **Copy
details** to include the error in a bug report.

## Registries and proxies

Each server checks T3.CodeShip releases, and providers installed with npm, through
its own npm, so the checks use npm's configured registry, authentication, and
proxy settings. Providers installed with Homebrew or pnpm check through those
tools.
Configure npm on the server's machine. If that registry cannot be reached, the
release shows as unavailable; T3.CodeShip does not try the public registry instead.
Machines without npm check the public npm registry directly.

## Update providers

**Settings → Providers & models** shows provider updates for the selected environment.
**Update all** updates every outdated provider on every connected environment
at once. Hover it to see which providers it will update. A provider is left out
when any of its enabled, outdated instances offers only a manual update command,
or when its instances use different update commands, such as two instances that
run different CLI installs. Update those by hand, or point every instance of the
provider at the same CLI.

After a successful provider CLI update, T3.CodeShip refreshes model discovery for
every enabled instance of that provider using its own configuration. Connected
clients receive the refreshed catalogs automatically. In **Settings → Maintenance &
about → Provider updates**, choose **Off**, **Notify me**, or **Install automatically**.
Automatic installation checks as soon as you enable it, at server startup, and
hourly while the server runs. It installs available updates for providers that
support one-click updates and skips releases known to be incompatible. **Notify me**
and **Install automatically** both download the latest model catalog. **Off** leaves
manual updates available.

Provider updates do not restart running chats. An existing session can keep
using the previous CLI until it ends. If discovery fails, check the provider
status and refresh it again.

## Mobile updates

To update an environment from your phone, open **Settings → Environments** and
select it. **Check for updates** finds the latest release on that environment's
current release channel. Keep the app open while the environment updates and
reconnects. Hosts that cannot update remotely show instructions for updating on
the machine instead.

The same page lets you refresh provider status and update supported providers.
These controls require a connected environment and permission to operate it.
Provider updates and restart continuation preferences are in
**Settings → Maintenance & about**. If provider update checks are disabled, enable them
there before refreshing to find newer versions. The same setting controls whether
T3.CodeShip downloads model catalog updates, so with it off new models may not appear
until you enable it and refresh provider status.

Install App Store or Google Play releases as usual. The mobile app can also
download updates in the background and apply them when you next leave the app.
It saves drafts and queued messages before restarting. If you keep the app open
for a long time, it may ask to install immediately; choosing **Later** leaves the
update queued for the next suitable moment.
