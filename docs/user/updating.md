# Updating T3 Code

T3 Code clients and servers can run on different machines and must share a compatible orchestration protocol. When a server or provider is behind, the sidebar update button and **Settings → Environments** handle updates.

## Automatic updates

**Settings → Maintenance → Automatic updates** is on by default for background services (`t3 service install`) and the desktop app. T3 Code downloads a new release in the background, then installs it once nothing would be interrupted:

- no thread is working or waiting for an answer, and no workflow or terminal command is running;
- no scheduled task is about to start;
- nobody has used T3 Code (on any device) or, with the desktop app, the computer for 10 minutes.

After 72 hours of waiting, recent use, terminal commands, and scheduled tasks no longer hold an update back, but it never interrupts a thread that is working or waiting for an approval, answer, or sign-in. Workflows and browser recordings also always hold it back. Leaving the mobile app open does not count as use; opening it does. The desktop app installs on its own only while it runs no other backends (such as WSL); otherwise install it yourself.

Threads interrupted anyway continue after the restart (see below), and a scheduled run that came due during the restart runs once it is back, as long as that is within 10 minutes of its scheduled time (a longer restart skips it, like any other missed run). T3 Connect is asked to hold webhooks until then; if it cannot be reached, webhooks sent during the restart fail, so configure senders to retry. A background service rolls back a release that fails to start and does not try it again automatically; if the desktop app fails to start after an update, see **Desktop won't start** below.

`npx` and foreground `t3` runs cannot replace themselves; update them as shown below. A managed policy with `updates.mode: "off"` turns automatic updates off, and its `feedUrl` decides which release is installed.

## Update everything at once

Click the **Update** button at the bottom of the sidebar (web or desktop) to update outdated providers, behind servers, and the desktop app in one step.

- Hover to preview what will update; click while running to view per-machine progress or retry failures.
- Confirmation dialogs show which machines are skipped (offline or manual-only) and how many active threads will pause/resume.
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

## Update providers

Open **Settings → Providers** and click **Update now** on individual providers or **Update all** across connected environments. Running chats keep using their current CLI until they end; new sessions and model catalogs refresh automatically. (Provider update checks in **Settings → Maintenance** must be enabled to fetch model catalog updates.)

## Mobile updates

- Update connected environments and providers from **Settings → Environments** on mobile.
- Update the mobile app via the App Store or Google Play (background over-the-air updates apply on next app switch and preserve drafts/queued messages).

## Troubleshooting

- **Version mismatch**: Update whichever side (app or server) the connection notice names.
- **Failed update**: Retry once; confirm you updated the host machine (not just the client) and that only one server owns the T3 home directory.
- **macOS Alpha → Beta**: Open `/Applications/T3 Code (Beta).app` manually and re-pin it to the Dock.
- **Desktop won't start**: Use the recovery window's **Update** button, install the linked last-working version, or **Copy details** for a bug report.
