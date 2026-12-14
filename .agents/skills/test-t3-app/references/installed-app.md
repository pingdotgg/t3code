# Updating or replacing the installed app

Read this before you update, restart or replace the T3 Code app someone uses
every day, as opposed to the dev server. The sources are
[docs/user/updating.md](../../../../docs/user/updating.md) and the
[Desktop artifacts](../../../../docs/operations/00_development.md#desktop-artifacts)
section of the development runbook.

## Check what is installed first

- On Linux the app is usually an AppImage, such as
  `~/Applications/T3-Code-Nightly-arm64.AppImage`. A running copy is mounted
  under `/tmp/.mount_T3-Cod…/`. Its `resources/app-update.yml` names the
  repository and channel it updates from.
- The official Stable and Nightly builds update from `pingdotgg/t3code`. They
  don't contain features that exist only on a fork or an unmerged branch.
- Compare the app's start time (`ps -o lstart= -p <pid>`) with the AppImage's
  modified time. If the app started after the file changed, it already runs the
  newest download, and a restart changes nothing.

## Updating the official app

- The **Update** button at the bottom of the sidebar updates the desktop app,
  servers that are behind, and providers in one step.
- **Settings → About → Update track** switches between Stable and Nightly.
- Use `t3 update <version>` for an installed `t3` CLI host, and
  `t3 service restart` if you declined the restart prompt.

## Restarting

The desktop app hosts the server that runs agent threads, including yours.
Restarting or quitting it ends your session and every background command you
started. Threads resume after the restart if **Continue threads after
restarts** is on, but your commands don't. Ask the user to restart it, or
restart it as your last action once nothing of yours is running.

## Building a desktop app from a branch

Use this to put an unreleased change, or a fork's features, into a desktop app.

```sh
vp run dist:desktop:artifact --platform linux --target AppImage --arch arm64
# x64: vp run dist:desktop:linux
# Run `vp run dist:desktop:artifact --help` for --arch, --signed and --keep-stage.
```

- The unsigned build lands in `release/`. On Linux it needs Rust, the C/C++
  build tools, `libsecret` headers, `pkg-config`, ImageMagick and the Electron
  runtime libraries listed in the runbook.
- It's a heavy build. On a machine with little free RAM, wait until enough is
  free, and cap it with `systemd-run --user --scope -p MemoryMax=…` so it
  can't take down the desktop session.
- A local build gets an update feed only if `T3CODE_DESKTOP_UPDATE_REPOSITORY`
  or `GITHUB_REPOSITORY` is set. Leave both unset so the build doesn't update
  itself back to an official release. Set `T3CODE_DISABLE_AUTO_UPDATE=1` when
  launching it to be sure.
- Keep the build next to the official app under its own name, such as
  `~/Applications/T3-Code-Fork-arm64.AppImage`. Don't overwrite the official
  AppImage: its updater replaces it with the next official release.
- Both apps use the same data (`~/.config/t3code-v2` and `~/.t3`), and only one
  server may own the T3 home directory. Quit one app before you open the other.
