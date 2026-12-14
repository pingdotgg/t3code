# Moorage Next: working on the fork

Moorage Next is an unofficial fork of T3 Code (github.com/pingdotgg/t3code). Upstream lands hundreds of
commits a day, so the fork changes as few upstream files as it can and merges upstream often.

## Merging upstream

Remotes: `origin` is this fork, `upstream` is T3 Code (fetch only).

```sh
git fetch upstream
git switch -c merge-upstream-$(date +%Y%m%d) origin/main
git merge upstream/main
# resolve conflicts, run the checks for what conflicted, then push the branch and open a pull request
```

Always merge all of upstream's `main`, never single commits: a cherry-picked change comes back as a
conflict later. `main` is public and others build on it, so it is never rebased. Merge the pull
request with a merge commit, never squashed, or Git forgets what has already arrived.

Never use GitHub's "Sync fork" button or `gh repo sync` once `main` has the fork's own commits: they
refuse to sync or overwrite `main` with upstream's.

When `README.md` conflicts, keep the fork's version. When upstream changes an icon file, keep the
fork's file.

## Where the fork's changes live

- `packages/shared/src/productName.ts`: the product name, the one place to rename the app.
- `apps/web/vite/productName.ts`: a build step that shows that name wherever upstream's web app says
  "T3 Code" (and "T3 thread", "T3 server" and similar), including the translations, the page title
  and the web app manifest. Upstream's text and translation files stay unchanged. Names of T3's own
  services (T3 Connect, T3 Chat, the T3 team) stay as they are. It does not run in tests, on
  server-written text or on the fork's own sample items.
- `apps/web/src/components/T3Wordmark.tsx`: draws Moorage's anchor instead of upstream's wordmark;
  `SidebarChrome.tsx` and `ui/standalone-page.tsx` print the product name beside it.
- Icons: every file under `assets/dev`, `assets/nightly`, `assets/prod` and the icons in
  `apps/web/public` keep upstream's file names but hold Moorage's anchor icon.
- Desktop: `apps/desktop/src/app/DesktopEnvironment.ts`, `apps/desktop/package.json` (`productName`)
  and `resolveDesktopProductName` in `scripts/build-desktop-artifact.ts`.
- Desktop app kept apart from the official T3 Code, so both can be installed and run at once. The
  names are in `packages/shared/src/productName.ts` (`DESKTOP_APP_ID`, `DESKTOP_COMMAND_NAME`,
  `DESKTOP_HOME_DIRECTORY`); each place below uses them in a line or two:
  - Data folder `~/.moorage-next` when `T3CODE_HOME` is not set: `DesktopStatePaths.ts`, and inside
    WSL `apps/desktop/src/wsl/DesktopWslEnvironment.ts`. The server the app starts is given this
    folder.
  - Electron profile `moorage-next`, which also holds the single-instance lock: `DesktopUserData.ts`.
    It never copies from T3 Code's profiles, and `DesktopLegacyLocalStorage.ts` never imports their
    settings.
  - Link scheme `moorage-next://`, which the OS opens this app for: `getDesktopLinkScheme` and
    `fromDesktopLink` in `apps/desktop/src/electron/ElectronProtocol.ts`, used by
    `DesktopClerk.ts` (incoming links and Clerk's sign-in callback), `DesktopLinuxUrlHandler.ts`,
    `DesktopPreReadyPlatform.ts` and `DesktopLifecycle.ts`. The window still loads from
    `t3code://app`: that scheme lives only inside the app, and servers and Clerk expect that origin.
  - App ID, Linux desktop entry and window class: `DesktopEnvironment.ts`,
    `DesktopEarlyElectronStartup.ts`.
  - The command the app puts on `PATH` is `moorage-next` (never `t3`): `DesktopCliShim.ts`,
    `DesktopCliCommand.ts`.
  - Packaging: app ID, schemes, program name, `.deb` package name and paths in
    `scripts/build-desktop-artifact.ts`, and
    `apps/desktop/resources/linux/io.github.herki18.MoorageNext.metainfo.xml`.
- The server's release source, background service and data folder:
  `scripts/lib/moorage-next-identity.ts` puts the names from `productName.ts` in when the server is
  built, so upstream's files and the tests that name T3 Code's merge unchanged. A build stops when
  upstream has changed one of those lines; fix the list there, never the check. A server run from
  source (`vp run dev`, `node src/bin.ts`) still has T3 Code's names.
- Automatic updates: `apps/server/src/moorage/AutomaticUpdates.ts`, its switch in
  `apps/web/src/moorage/updates/`, and the `automaticServerUpdates` setting in
  `packages/contracts/src/settings.ts`.
- `README.md`, `MOORAGE.md`, the second copyright line in `LICENSE`, `.local/` in `.gitignore`, and
  `scripts/moorage-next/`.

Internal names stay upstream's: package scopes (`@t3tools/*`), the server's `t3` command (the
service runs `t3 serve`), `T3CODE_*` environment variables and ids.

## GitHub Actions

The repository is public, so GitHub's standard Linux, Windows and Mac machines cost nothing. T3
Code's workflows need paid runners and their secrets, so each one is disabled on this repository.
Only ours run, all named `moorage-*.yml`:

- `moorage-checks.yml`: the checks for a pull request's changed files.
- `moorage-nightly-tests.yml`: the full test suites, for every change that lands on `main`, every
  night, by hand, or on a pull request given the label `full tests`. Give every merge from upstream
  that label.
- `moorage-release.yml`: publishes `main` once those tests pass (Releases, below).
- `moorage-iphone-pictures.yml`: pictures of the phone app on an iPhone and an iPad simulator. It
  runs only by hand, from the Actions page or by giving a pull request the label `iphone pictures`.

A workflow that arrives with an upstream merge starts out enabled. After each merge, list them with
`gh workflow list` and turn off any that is not ours with `gh workflow disable <name>`.

Never use a runner label outside GitHub's standard ones: larger runners are billed for public
repositories too.

## Releases

When the full tests pass for the newest commit on `main`, `moorage-release.yml` builds the server for
Linux and Windows x64, starts the Windows one on a Windows machine, and publishes both with their
checksums as a GitHub prerelease. Versions follow T3 Code's nightly numbering, for example
`0.1.17-nightly.20261215.3`: the version after the one in `package.json`, so a release counts as newer
than a server built from source.

A server started by its service launcher (`t3 service install`) looks for a newer release every ten
minutes and installs it once no agent is working. The launcher backs the database up, tries the new
version, and goes back to the old version and data if it does not start; that release is then not
tried again. **Settings > Maintenance > Update Moorage Next automatically** turns this off. Only a
server installed from a release updates itself: one built from source has `package.json`'s version,
which belongs to T3 Code's stable track, and no release is published on that track here.

- To withdraw a bad release, delete it on GitHub. Servers that already run it stay on it until a newer
  one is published, so publish a fix.
- Never push T3 Code's tags or reuse its version numbers here.
- `scripts/moorage-next/build-release.sh <version> <folder>` builds the same files by hand, in a
  checkout made for it. It needs `cargo-xwin` and Rust's `x86_64-pc-windows-msvc` target beside the
  toolchain below.

## The installation on this machine

Moorage Next runs as its own user service beside the official T3 Code (`t3code.service`, `~/.t3`),
sharing nothing with it.

| What               | Where                                                    |
| ------------------ | -------------------------------------------------------- |
| Service            | `moorage-next.service` (systemd user unit)               |
| Server             | `http://127.0.0.1:3790`                                  |
| Tailnet address    | `https://<machine>.<tailnet>.ts.net:9450` (tailnet only) |
| Data (T3CODE_HOME) | `~/.local/share/moorage-next/home`                       |
| Releases           | `~/.local/share/moorage-next/releases/<commit>`          |
| Current release    | `~/.local/share/moorage-next/current` (link)             |
| Service log        | `~/.local/share/moorage-next/logs/service.log`           |

After merging to `main`, install the new commit:

```sh
git fetch origin && git switch --detach origin/main
scripts/moorage-next/install.sh            # or: scripts/moorage-next/install.sh <commit>
```

It builds the commit in a temporary worktree the way T3 Code's release builds its CLI archive,
unpacks it into a new release folder, points the unit at it and restarts only
`moorage-next.service`. It keeps the three newest releases; installing an older commit switches back
to it. The unit runs `t3 serve` directly, without the service launcher, so it does not update itself.
It sets `DO_NOT_TRACK=1`, so the fork sends no usage data
to T3's servers. Without the launcher, `t3 serve` also writes a five-minute pairing
link to the service log on every start, so the log is readable only by its owner.

The tailnet route was added once with
`tailscale serve --bg --https=9450 http://127.0.0.1:3790`. Never use port 443 for it: a serve route
on 443 turns off public Funnel for the machine's other apps.

### Signing in from a browser

A new browser needs a one-time pairing link. On this machine run:

```sh
scripts/moorage-next/pair.sh
```

and open the link it prints in the browser. The browser then stays signed in while it is used.

### Toolchain

`install.sh` needs `vp` (Vite+, which brings the Node and pnpm versions `package.json` pins), Rust's
`cargo` and `patchelf`, found in `~/.local/share/moorage-next/toolchain/bin` or on `PATH`. The
toolchain folder holds the `vp` binary from the npm package `@voidzero-dev/vite-plus-cli-linux-x64-gnu`
(the `vite-plus` version in `pnpm-workspace.yaml`) with `VP_HOME` set to
`~/.local/share/moorage-next/toolchain/vite-plus`, and `patchelf` from the NixOS/patchelf releases.
Run `vp` with `VP_SELF_SETUP_NO_MODIFY_PATH=1`, or its first run adds itself to your shell profile.
