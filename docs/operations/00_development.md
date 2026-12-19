# Development

## First checkout

Install [Vite+](https://viteplus.dev/guide/) (`vp` provides the pinned Node version from `package.json`):

```sh
curl -fsSL https://vite.plus | bash
# Windows PowerShell: irm https://vite.plus/ps1 | iex
```

On Windows, clone with long paths enabled so `.repos/` checks out cleanly:

```powershell
git clone -c core.longpaths=true https://github.com/pingdotgg/t3code.git
```

From the repository root:

```sh
vp i
vp run dev
```

Open the pairing URL printed by the dev runner (the bare origin does not authenticate a new browser). Prefer a container? See [Dev container](./01_devcontainer.md).

## Forge mirror (optional)

GitHub is the source of truth; [source.tanstack.com/@pingdotgg/t3code](https://source.tanstack.com/@pingdotgg/t3code) is a two-way mirror for parallel agent work:

```sh
git remote set-url origin https://source.tanstack.com/@pingdotgg/t3code.git
git remote add github https://github.com/pingdotgg/t3code.git
src auth login --web && src auth setup-git
```

With `origin` on the mirror, use `src` instead of `gh`. PRs into `main` still merge on GitHub, and numbers can differ between forges—use the GitHub number in text that reaches GitHub.

## Running dev servers

- `vp run dev` (server + web), `vp run dev:desktop` (Electron), `vp run dev:server`, `vp run dev:web`. See [apps/mobile/README.md](../../apps/mobile/README.md) for mobile.
- To hot reload a trusted worktree in the desktop app you already have open, run `vp run dev:web` in that worktree and paste its **Local** URL into **View → Use Custom Frontend…**. This starts only Vite. The checkout needs the desktop frontend plugin in its Vite config and a compatible desktop bridge and server API. Leave T3 Connect settings unset to inherit the desktop build’s public configuration. See [custom frontends](../user/custom-frontends.md) for LAN and Tailscale setup, verification and recovery.
- Pass flags directly after the task name (e.g. `vp run dev --home-dir /tmp/t3code-dev`, `--browser`).
- **State and ports:** Linked worktrees default to `<worktree>/.t3/userdata` (outranking `T3CODE_HOME`) and seed on first start from a read-only snapshot of `~/.t3/userdata/statev2.sqlite` when it is at most 500 MiB (`--no-seed` or `T3CODE_DEV_SEED=0` skips; `vp run migrate-dev-db` refreshes manually). Plain clones and the main checkout default to `~/.t3/dev`. Never point a dev server at `~/.t3/userdata`. Read actual ports from `[dev-runner]` output (`T3CODE_PORT_OFFSET` / `T3CODE_DEV_INSTANCE` override).
- **Resource monitor:** First start builds `native/resource-monitor` via Cargo when missing; without Rust, dev starts without process telemetry.
- **Sharing:** `vp run dev --share` exposes the web port over Tailscale and prints a pairing URL. Add `--built` to serve `apps/web/dist` via `vp build --watch` (no HMR, faster over slow links). Never set `VITE_HTTP_URL` or `VITE_WS_URL` in dev—Vite proxies `/api` and `/ws` single-origin.
- **mise tasks (fork):** `mise run dev:desktop` installs dependencies and builds `native/resource-monitor` before `vp run dev:desktop`. The runner keeps one instance per checkout, exits with its parent, and pauses restarts after repeated Electron crashes until a watched file changes; `dev:desktop:stop` stops it and `dev:desktop:reset` also deletes `apps/desktop/.electron-runtime`. A worktree or explicit home keeps its own Electron profile, so it runs beside the main checkout's dev app. Tasks live in `.config/mise/tasks`.
- **Server only on a remote machine (fork):** `mise run dev:server --host <tailnet-ip>` runs only the server from source (needs `vp` and Rust on the remote). The printed `pairingUrl:` points at a web origin this mode does not serve, so mint a code with `mise run dev:server:pair` (pass the server's `--home-dir` as `--base-dir`), then in the desktop dev app use Add Environment, "Remote link", `http://<tailnet-ip>:<serverPort>`, and that token. `--share` does nothing here; do not bind a wildcard host on an untrusted network.
- **Startup profiling:** `vp run profile:startup` captures the first 20 s of Node processes under `.t3/startup-profiles/<timestamp>`.

### Measure history reads locally

Set `T3CODE_DEBUG_HISTORY_READS=1` in the **server process** environment and restart that server. For a managed service, put the line in `service.env` under its T3 home. Only the exact value `1` enables the probe. Unset it and restart to stop. Existing files remain on disk.

Each minute and on clean shutdown, the server appends one aggregate to `debug/history-reads.ndjson` next to the database, with up to three numbered backups at 4 MiB per file. The probe has no upload path. It keeps source thread IDs in memory for a batched read-only lookup. It writes no IDs, titles, search terms, commands, tool names or content.

- `requests` counts calls by route. `open` counts accepted client open signals and skips receipt replays and plain read marks. Windows, snapshots, history and work pages can load automatically.
- `groups` counts rows by route, item kind, source thread (root, fork or subagent), item age and thread inactivity. Both ages use last update time. Inherited rows count against their source. Tasks delegated from a linked environment count as subagents. If the thread changed after the first read in a group, inactivity is unknown.
- `outputs` counts command and tool rows with output present on detail requests, completed command subscriptions and exports. Completed command subscriptions include guest reads and count the text returned. Results can be clipped. Keep exports separate. Agent rows count after response limits, task result lookups count internal reads, and handoffs count selected rows before delivery.
- Check `droppedRows`, `lostIntervals`, missing time ranges and unknown groups before using a low count. The probe limits each batch to 4,096 distinct counter keys. It cannot see local cache hits, prove a person read an output, or establish that deletion is safe.

### Replay provider

`vp run dev` registers `Replay (dev)` ([dev-replay-agent.ts](../../apps/server/scripts/dev-replay-agent.ts)), a local ACP agent that streams recorded transcripts without calling a paid model. Add scenarios under `SCENARIOS` pointing at a generic ACP fixture (`registry_transcript.ndjson`) or a file in `apps/server/scripts/dev-replay`.

Subagents and background shells only exist on ACP v2. To see them, add another local ACP agent in Settings → Providers with command `node` and arguments `apps/server/scripts/dev-replay-agent.ts --acp-v2` (absolute path), then pick its `Subagents` or `Background shell` model.

### TrogoN workspace slots (fork)

To use a host workspace pool for a project, install `trogon-sandbox-workspace-slots` for the account that runs the T3 server and initialize a pool with its `init` command. Set `T3CODE_MANAGED_WORKSPACE_CONFIG` on the server to the absolute path of an operator-controlled JSON file:

```json
{
  "projects": [
    {
      "projectRoot": "/Volumes/Projects/example",
      "binary": "/usr/local/bin/trogon-sandbox-workspace-slots",
      "poolConfig": "/Volumes/Workspaces/example-pool.json",
      "repository": "example"
    }
  ]
}
```

Use the project's canonical repository path and an alias from the pool configuration. A new worktree thread that starts from the remote can reserve a standalone checkout when it needs a full checkout of a single repository. Requests for local commits, sparse checkouts, and repositories with submodules continue through the regular Git worktree path. With the configuration above, the agent runs on the T3 server host. Deleting the checkout releases the reservation so another thread can use the slot.

To run the agent in a native Darwin guest, register an ACP Registry provider instance in T3 and add a `guest` object to the project entry.

```json
{
  "guest": {
    "binary": "/usr/local/bin/sandbox",
    "profile": "darwin-worker",
    "image": "registry.example/sandbox/darwin@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "providerInstanceId": "acpRegistry-darwin",
    "command": "/usr/local/bin/opencode",
    "gitCommand": "/usr/local/bin/git",
    "args": ["acp"],
    "modelRelay": true
  }
}
```

Use the configured T3 provider instance for the thread. The sandbox profile points to the worker's gateway and tenant, and the pinned image supplies the provider command and its server configuration. Enable `modelRelay` when the guest uses the worker's tenant-scoped model relay. Guest pools are dedicated to guest execution. Restart the T3 server after editing the operator configuration.

Set `gitCommand` to the absolute Git executable in the pinned image to enable thread-scoped Git status. Enable structured file operations on the Darwin image to browse, read, and edit workspace files from T3. These operations use the live lease owned by the thread.

Guest slots support provider turns over ACP. Host-side terminals, project setup, and checkpoints are disabled for guest slots. T3 confirms deletion of the guest lease before releasing its slot when you remove the workspace.

### Reusable dev credential

Only use this on a hostname where you trust every service (browsers share cookies across ports on the same hostname). Generate one secret once and put it in the main checkout's gitignored `.env` (which `t3.json` links into worktrees):

```sh
openssl rand -hex 32
# Add to .env: T3CODE_DEV_AUTH_TOKEN=<value>
```

Restart `vp run dev --share` and open its printed pairing URL once per browser profile. Never commit or publish the token or startup URLs. Desktop and non-dev servers ignore it; see [environment auth](../internals/04_environment-auth.md#reusable-dev-credential).

## Checks

- `vp run check:changed` — CI's fast checks for your branch (format, lint, knip, i18n catalogs, lint and type check of the affected packages, nearby tests, and React Compiler coverage).
- Focused iteration: `vp test run <files>`, `vp run check <paths>`, `vp run knip:check`, `vp run lint:mobile`.
- `apps/web` uses real Chromium (`*.browser.test.{ts,tsx}`) for DOM/React tests (no jsdom) and Node for `*.test.ts`.
- `vp run check` is the one static check: format, lint, type errors and the Effect rules in Oxlint's type-aware pass, plus `astro check` for `apps/marketing`. Pass paths to check part of the workspace. It runs `effect-tsgo vp check`, the Effect build of Oxlint; stock `vp lint` and `vp check` reject the config's `effecttsgo` plugin. On Windows, open the workspace through WSL for VS Code's `.vscode/tsdk/tsgo`.

## Desktop artifacts

Unsigned local builds write to `release/`:

```sh
vp run dist:desktop:dmg
vp run dist:desktop:linux
vp run dist:desktop:win
# Linux ARM64: vp run dist:desktop:artifact --platform linux --target AppImage --arch arm64
```

Run `vp run dist:desktop:artifact --help` for `--arch`, `--signed`, and `--keep-stage`.

### Build and install the macOS app

`mise run dev:desktop` starts the app from source. To get an app bundle you can keep in
`/Applications`, build the artifacts instead:

```sh
vp run dist:desktop:dmg --arch arm64 --output-dir release
```

The command writes `release/T3-Code-<version>-arm64.dmg` and a `.zip` with the same bundle. Open
the `.dmg` and drag the app to `/Applications`, or extract the `.zip` there:

```sh
ditto -x -k release/T3-Code-<version>-arm64.zip /Applications
```

A local build carries an ad hoc signature, so it runs without a developer certificate. Pass
`--arch x64` on an Intel Mac. The build pins the Node version in `engines.node`, so run it with that
version.

### Keep a local macOS build current from inside the app (fork)

A build made with `T3CODE_DESKTOP_SOURCE_UPDATE_CONFIG` set checks its own git checkout for new
commits instead of a release feed. The update pill then offers the commits merged to the
configured branch, and Update rebases the checkout's branch onto them, rebuilds, stages the app,
runs your checks and swaps the installed bundle on restart. The feature is macOS only.

1. Write a `source-update.json` outside the repository. `checkout` is the repository, `outputDir`
   is where builds land. Relative paths resolve against the file. The other keys are optional:
   `remote` and `branch` (default `origin` and `main`), `build` (the build command, with
   `{arch}`, `{outputDir}` and `{version}` filled in), `install` (runs when the incoming commits
   change a manifest or the lockfile), `verify` (commands run on the staged app with `{app}` filled
   in; a failure stops the update), `reviewPaths` (git pathspecs a person must read first; a change
   under one stops the update), `shell` (the login shell that runs the commands) and `label` (names
   the source in the update copy, as in "Check for Trogon fork Updates"). Each placeholder is
   filled in as one shell-quoted word, so do not put quotes around it.

   ```json
   {
     "checkout": "/Users/me/dev/t3code",
     "outputDir": "/Users/me/dev/t3code-builds",
     "build": "mise x node@26.13.1 -- pnpm exec vp run dist:desktop:dmg --arch {arch} --output-dir {outputDir}",
     "verify": ["node /Users/me/dev/checks/verify-bundle.mjs {app}"],
     "reviewPaths": ["pnpm-lock.yaml", "apps/server/src/telemetry/**", "scripts/**"]
   }
   ```

2. Build and stage the app once by hand:

   ```sh
   vp run desktop:source-update build --config /Users/me/source-update.json
   ```

   The build gets a version such as `0.1.13-source.20261204.4821`: the manifest version, the UTC
   day of the branch commit it was built from, and the number of commits in that commit's history.
   The staged bundle lands in its own `<outputDir>/app-<id>` directory, so a later run never replaces one the app has yet to install. Move it to `/Applications` yourself the first
   time.

3. From then on, the app's update pill does the rest. The checkout must be on a branch with no
   uncommitted changes. The previous bundle moves to `<outputDir>/backup-<time>` together with an
   `install.log`.

The app runs `scripts/source-update.ts` from the checkout through the login shell, so the
`node` on your PATH must be able to run the build. The header of that script lists its commands.
The build it starts gets `T3CODE_DESKTOP_SOURCE_UPDATE_CONFIG` from the configuration path, so the
rebuilt app keeps updating the same way.

### Linux AppImage prerequisites

Build on Linux (the browser-secret helper links against `libsecret`). Install Rust stable (`rustup`), C/C++ build tools, `libsecret` dev headers, `pkg-config`, ImageMagick, and Electron runtime libs (`gtk3`, `nss`, `alsa`, `gbm`):

```sh
# Ubuntu 24.04 / Debian 13 (on 22.04/Debian 12 use libgtk-3-0 and libasound2)
sudo apt-get install build-essential libsecret-1-dev pkg-config imagemagick libgtk-3-0t64 libnss3 libasound2t64 libgbm1

# Fedora
sudo dnf install gcc gcc-c++ make libsecret-devel pkgconf-pkg-config ImageMagick gtk3 nss alsa-lib mesa-libgbm

# Arch
sudo pacman -S base-devel libsecret pkgconf imagemagick gtk3 nss alsa-lib mesa
```

### macOS DMG prerequisites

Install Xcode Command Line Tools (`xcode-select --install`) and Rust. For cross-arch/universal builds:

```sh
rustup target add aarch64-apple-darwin x86_64-apple-darwin
```

### Windows installer prerequisites

Install Rust, Python 3, and Visual Studio Build Tools (**Desktop development with C++**, Windows SDK, MSVC build tools, Spectre-mitigated libraries), then add the Rust target:

```powershell
rustup target add x86_64-pc-windows-msvc   # or aarch64-pc-windows-msvc
```

WSL support also requires passing the Linux CLI archive via `--wsl-runtime`; see [release runbook](./03_release.md#windows-payload-topology-and-update-validation). For signing and macOS passkeys, see [release](./03_release.md) and [Connect setup](./02_connect-setup.md#desktop-passkeys).
