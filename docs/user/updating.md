# Updating L3 Code

L3 Code clients and servers can run on different machines and must share a compatible orchestration protocol. When a server or provider is behind, the sidebar update button and **Settings → Environments** handle updates.

## Update the desktop app

- **Linux AppImage or .deb:** Use the in-app updater to download and apply updates from [GitHub Releases](https://github.com/luinbytes/l3code/releases).
- **macOS and Windows:** The app can't update itself yet. The update button and **Settings → About** show **Update manually** and open the releases page; download the new release and replace the installed app.

## Update connected servers and providers

Click the **Update** button at the bottom of the sidebar (web or desktop) to update outdated providers and servers in one step.

- Hover to preview what will update; click while running to view per-machine progress or retry failures.
- Confirmation dialogs show which machines are skipped (offline or manual-only) and how many active threads will pause/resume.
- Choose **Later** on the desktop restart countdown to restart when ready.

## Continue threads after restarts

**Settings → Maintenance → Continue threads after restarts** is enabled by default. After an update, crash, or reboot (once L3 Code starts again), supported active threads automatically resume—and threads waiting on subagents or monitors are woken and notified that background work stopped.

- Threads waiting for your approval/answer/secret—or archived, snoozed, or settled—are not auto-resumed.
- After 3 consecutive crash recoveries of an unfinished turn, the thread waits for your next message.
- Updating from V1? Read [Threads from older L3 Code versions](./thread-migration.md).

## Update a connected server manually

| Situation                           | Action                                                                                                                                                |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Background service / desktop server | Click **Update server** in **Settings → Environments** (Linux desktop hosts relaunch automatically; macOS and Windows desktop hosts update manually). |
| Installed `l3` CLI                  | Run `l3 update` on the host (then `l3 service restart` if you declined the restart prompt).                                                           |

## Update a headless install

On a Linux x64 machine installed with the install script, run `l3 update`. It installs the newest release from [GitHub Releases](https://github.com/luinbytes/l3code/releases) after checking its `SHA256SUMS`, and never moves to an older version. If a background service is running, it asks before restarting it; pass `--yes` to restart without asking. On other platforms, download the new release yourself.

## Update providers

Open **Settings → Providers** and click **Update now** on individual providers or **Update all** across connected environments. Running chats keep using their current CLI until they end; new sessions and model catalogs refresh automatically. (Provider update checks in **Settings → Maintenance** must be enabled to fetch model catalog updates.)

## Mobile updates

- Update connected environments and providers from **Settings → Environments** on mobile.
- Rebuild and install the mobile app from the updated source. See [mobile development](https://github.com/luinbytes/l3code/blob/main/docs/internals/13_mobile-development.md).

## Troubleshooting

- **Version mismatch**: Update whichever side (app or server) the connection notice names.
- **Failed update**: Retry once; confirm you updated the host machine (not just the client) and that only one server owns the L3 home directory.
- **Desktop won't start**: Use the recovery window's **Update** button, install the linked last-working version, or **Copy details** for a bug report.
