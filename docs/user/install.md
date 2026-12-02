# Install T3CodeJP

T3CodeJP runs coding agents on your computer and lets you control them from its
desktop, web, or mobile app. Set up the machine where the agents will work first.

T3CodeJP is an unofficial fork of [T3 Code](https://github.com/pingdotgg/t3code),
maintained independently.

| Client or server  | Platforms                                       | Where to get it                                                                |
| ----------------- | ----------------------------------------------- | ------------------------------------------------------------------------------ |
| Desktop           | macOS, Windows, and Linux on x64 and ARM64      | [Desktop installers](#desktop-app)                                             |
| Standalone server | macOS ARM64, Windows and Linux on x64 and ARM64 | [Command-line installers](#command-line)                                       |
| Bundled web       | Browser                                         | Open the URL printed by your server or use a pairing link from the host        |
| Hosted web        | Browser                                         | [Fork deployment in preparation](https://github.com/YmSaki/t3codeJP/issues/49) |
| Mobile            | iOS and Android                                 | [Fork distribution in preparation](#mobile-app)                                |

See [Updating T3CodeJP](./updating.md) for compatibility and recovery.

## Requirements

You need an installed, authenticated provider before starting a thread. You can
launch T3CodeJP and configure providers afterwards.

## Command line

Choose a published version from [T3CodeJP Releases](https://github.com/YmSaki/t3codeJP/releases).
The examples use `1.0.0`; replace it with the version you chose. Download the
installer from that same version, including when the release contains only CLI archives.

```bash
version=1.0.0
curl -fsSL "https://github.com/YmSaki/t3codeJP/releases/download/v${version}/install.sh" | T3CODE_VERSION="$version" sh
```

On Windows, in PowerShell:

```powershell
$env:T3CODE_VERSION = "1.0.0"
irm "https://github.com/YmSaki/t3codeJP/releases/download/v$env:T3CODE_VERSION/install.ps1" | iex
```

The release installers download this fork's CLI archive and verify its checksum.
The command is installed in `~/.t3codejp/cli-bin` by default. Add that directory
to your `PATH` when prompted. On Windows, the command is available in the
installer's PowerShell session; add the directory to `PATH` for new windows.
An existing launcher belonging to another installation is preserved.
Set `T3CODE_CHANNEL=nightly` to select Nightly, or `T3CODE_VERSION` to pin a
published fork version. Clear `T3CODE_VERSION` to let a later installer follow
its selected channel. `t3 update` checks the newest published release on its
channel independently of GitHub's desktop Latest label. If the selected release
is unavailable, use the [source build instructions](#build-from-source).

| Task                                  | Command                                                                 |
| ------------------------------------- | ----------------------------------------------------------------------- |
| Start the server and open the web app | `t3`                                                                    |
| Start the server without a browser    | `t3 serve`                                                              |
| Use it from your other devices        | `t3 up` ([details](./remote-access.md))                                 |
| Keep it running in the background     | `t3 service install` ([details](./background-service.md))               |
| Move to the newest release            | `t3 update`                                                             |
| Reclaim database space                | `t3 doctor` ([details](./background-service.md#reclaim-database-space)) |
| Remove it again                       | `t3 uninstall`                                                          |

Run `t3 help` or `t3 --help` for the full reference. To start in a new working
directory, use an explicit path such as `t3 ./my-project`. A bare directory name
is accepted only if it already exists.

If `t3` or `t3 start` reports an already running server, run the `t3 pair`
command it names and open the pairing URL to connect to that server. Stop it
before starting a replacement, or use a different `--base-dir` for an
independent server.

### Build from source

Intel Macs have a desktop installer and require a source build for a standalone
server. Use `vp`, which provides the Node version the server needs
([Install vp](../operations/development.md#first-checkout)):

```bash
git clone https://github.com/YmSaki/t3codeJP
cd t3codeJP && vp i && vp run --filter t3 build
node apps/server/dist/bin.mjs
```

`t3 update` and the background service do not apply to a server run this way;
update it with `git pull` and a rebuild.

## Desktop app

Download a fork build from [T3CodeJP Releases](https://github.com/YmSaki/t3codeJP/releases).
Choose the installer for your OS and architecture. Nightly builds are marked
as prereleases. The app's name and icon distinguish it from official T3 Code.
Official Homebrew, winget, Scoop, AUR, and nixpkgs packages install upstream
T3 Code and do not contain this fork's changes.

### Linux

AppImage and `.deb` downloads are available for x86_64 and ARM64. Check your
architecture with `uname -m`: for `x86_64`, choose a file ending in
`x86_64.AppImage` or `amd64.deb`; for `aarch64`, choose `arm64.AppImage` or
`arm64.deb`.

To launch an AppImage, open a terminal in its download folder. Replace
`T3CodeJP.AppImage` below with the exact filename you downloaded:

```bash
chmod +x ./T3CodeJP.AppImage
./T3CodeJP.AppImage
```

The `.deb` updates itself like the other desktop builds. It asks for your
password to install each update. If your desktop has no password prompt, the
update fails. Download the new `.deb` and install it the same way.

### Keep upstream installed or move its data

T3CodeJP uses separate application files, a separate desktop profile, and
`~/.t3codejp/userdata` for its data. Upstream T3 Code uses `~/.t3/userdata`.
You can keep both installed.

To move existing threads, settings, and attachments, stop both desktop apps and
any background servers first. Back up both data directories, then copy upstream's
entire `userdata` directory into an empty `~/.t3codejp` directory. Leave the
upstream copy in place. Do not copy executables or running-server state from
outside `userdata`, or overwrite an existing T3CodeJP data directory.

Import from upstream v0.1.12 is supported. Other divergent database histories
are rejected rather than guessing which schema changes to apply. Keep the
original backup for upstream; do not copy the migrated database back into it.

If either installation uses `T3CODE_HOME`, use that installation's configured
directory instead. A separate empty directory selected with `T3CODE_HOME` also
lets you try the copied data before using it as your default.

On Linux, removing the `t3codejp` Debian package or deleting its AppImage keeps
your data. Back it up before deleting the data directory yourself.

### The `t3` command

The desktop app includes the `t3` command-line tool. A new install sets it up
on first launch; after an update, or any time, choose **Install** next to
**t3 command** in **Settings → About**. On macOS and Linux it adds a `t3` link
in `~/.t3codejp/cli-bin`; on Windows it adds the app's command folder to
your `PATH`. Open a new terminal afterwards. If the folder is not on your
`PATH`, **Add to PATH** on the Welcome page or in **Settings → About** adds one
line to your shell's startup file. **Remove** takes it off, and the app does not
add it again. If you already have another `t3`, it stays as it is.

The `t3` command installed by a Linux AppImage requires GNU coreutils `env`
with `--default-signal=INT` support. If the command reports missing support,
install or update coreutils and ensure its `env` is on your `PATH`.

### Windows Subsystem for Linux

Choose a WSL distro in **Settings → Sharing & access** to run agents and projects
there. Install the provider CLIs inside that distro. T3CodeJP installs its own
server runtime there automatically; the first launch after an app update can
take longer.

### Open a project from a terminal

With the desktop app already running on the same machine:

```bash
t3 app
```

This opens a new thread for the current directory, adding the project if needed.
Pass a path, such as `t3 app ../my-project`, to open another directory. It requires
the desktop app, so a standalone server or an SSH session is not enough. If the
command cannot reach the app, start or update the desktop app and try again.

### Drop a folder on the sidebar

Drag one or more folders from Finder, Explorer, or your file manager onto the
sidebar. Each one opens as a project on this computer, the same as `t3 app`.
Files dropped on a thread still attach to that thread. Browsers do not share
folder paths, so in the web app use **Add project** instead.

## Mobile app

[Fork mobile distribution](https://github.com/YmSaki/t3codeJP/issues/50) is in
preparation. The existing App Store and Google Play listings distribute upstream
T3 Code. To reach a fork server from a phone, use the bundled web client in your
browser and follow the [pairing URL instructions](./remote-access.md).

## Providers

Open **Settings → Providers** in the web or desktop app, select the environment,
and enable the provider you want. Installation, login, and configuration belong
to that environment's machine, even when you connect from a phone or another
computer.

| Provider    | Install and authenticate                                                                                                                                  |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Codex       | [Connect with ChatGPT](./providers-codex.md#connect-with-chatgpt), or install [Codex CLI](https://developers.openai.com/codex/cli) and run `codex login`. |
| Claude      | Install [Claude Code](https://claude.com/product/claude-code), then run `claude auth login`.                                                              |
| Cursor      | Install [Cursor CLI](https://cursor.com/cli), then run `agent login`.                                                                                     |
| Grok Build  | Install [Grok Build CLI](https://x.ai/cli), then run `grok login`.                                                                                        |
| Kiro        | Install [Kiro CLI](https://kiro.dev/docs/cli/), then run `kiro-cli login`.                                                                                |
| OpenCode    | Install [OpenCode](https://opencode.ai), then run `opencode auth login`.                                                                                  |
| Antigravity | Install and sign in with Google from T3CodeJP's provider settings.                                                                                        |
| Pi          | Install [Pi](./providers-pi.md#set-up-pi) with Node.js 22.19 or newer, then run `pi` and `/login`.                                                        |
| Muse Code   | Install [Muse Code](https://dev.meta.ai/docs/muse-code) on the server, run `muse login`, then enable it in Settings → Providers.                          |
| fx          | Install [fx](https://fx.sh) with `curl -fsSL https://fx.sh/setup.sh \| bash`, then run `fx login`.                                                        |

Provider CLIs must be on the server's `PATH`. If T3CodeJP cannot find one, set its
**Binary path** in provider settings, especially when using a version manager.
Cursor's executable is `cursor-agent`, although its login command is
`agent login`. Codex connected through ChatGPT and Antigravity can use their
managed runtimes without a `PATH` entry.

T3CodeJP warns when a provider version has known compatibility problems with your
release. Check **Settings → Providers** on that environment for the recommended
version or range. When its package manager supports installing a specific version,
you can install the recommendation there. Otherwise use the provider's installer
on the environment's machine. An unlisted version is unverified.

When a provider CLI is behind its latest release, its provider card shows the
available version. **Update now** runs the installer that owns the CLI
(Homebrew, mise, or a global npm, pnpm, Yarn, Bun, Volta, or Vite+ install), or
the CLI's own update command when T3CodeJP cannot tell. Claude, Codex, and
OpenCode installs T3CodeJP cannot identify stay manual: update them through the
installer you used. T3CodeJP runs `mise upgrade`
only for a tool your mise config requests as `latest` when the provider's binary
path is a mise shim or under the tool's `installs/<tool>/latest` link; update a
pinned version, or a path into one version's directory, through mise yourself.
Update a CLI installed with Nix through Nix.
Cursor and Antigravity update with T3CodeJP. Homebrew and Chocolatey installs
compare against the version their package manager offers, which can trail the
npm release; update Claude installed with Chocolatey through Chocolatey.

The managed runtimes for Antigravity and for Codex connected through ChatGPT
first install the release T3CodeJP tested. When T3CodeJP finds a newer compatible
release, their setup in **Settings → Providers** offers an update.

Add another provider instance for a separate account or configuration. Each
instance can have its own environment variables, such as API keys or a custom
base URL. Mark secret values as sensitive; after saving, T3CodeJP does not display
their original values.

For provider-specific setup and accounts, see [Codex](./providers-codex.md),
[Claude](./providers-claude.md), [OpenCode](./providers-opencode.md),
[Antigravity](./providers-antigravity.md), [Kiro](./providers-kiro.md),
[Pi](./providers-pi.md), [Muse Code](./providers-muse.md), and [fx](./providers-fx.md).

### Provider check timeouts

If a provider works in its CLI but T3CodeJP reports a timeout while checking it,
allow more time in the T3 server's environment. For example, give Codex and
Claude readiness checks 60 seconds:

```bash
T3CODE_CODEX_PROBE_TIMEOUT_MS=60000 T3CODE_CLAUDE_PROBE_TIMEOUT_MS=60000 t3 serve
```

For a remote environment, set these on the machine running the T3 server.
Keep them in your launcher or service configuration to retain them across
updates, then restart the server. For systemd, add
`Environment=T3CODE_CODEX_PROBE_TIMEOUT_MS=60000` under `[Service]` in a service
override, reload systemd, and restart the service. Provider instances can also
set their own overrides in Settings → Providers.

Each variable extends that provider's readiness-probe deadlines; a phase whose
default is already longer keeps its default. Providers with several phases can
take longer than one deadline in total. Values must be whole milliseconds no
greater than 2147483647; unset or invalid values keep the defaults.

| Provider            | Environment variable                   |
| ------------------- | -------------------------------------- |
| Codex               | `T3CODE_CODEX_PROBE_TIMEOUT_MS`        |
| Claude              | `T3CODE_CLAUDE_PROBE_TIMEOUT_MS`       |
| Cursor              | `T3CODE_CURSOR_PROBE_TIMEOUT_MS`       |
| Antigravity         | `T3CODE_ANTIGRAVITY_PROBE_TIMEOUT_MS`  |
| Grok                | `T3CODE_GROK_PROBE_TIMEOUT_MS`         |
| Kiro                | `T3CODE_KIRO_PROBE_TIMEOUT_MS`         |
| fx                  | `T3CODE_FX_PROBE_TIMEOUT_MS`           |
| Pi                  | `T3CODE_PI_PROBE_TIMEOUT_MS`           |
| Muse Code           | `T3CODE_MUSE_PROBE_TIMEOUT_MS`         |
| OpenCode            | `T3CODE_OPENCODE_PROBE_TIMEOUT_MS`     |
| ACP Registry agents | `T3CODE_ACP_REGISTRY_PROBE_TIMEOUT_MS` |

Longer deadlines also take longer to report a stalled check. These overrides
cover readiness and discovery, including OpenCode server startup. Usage and
config enrichment retain their own shorter limits. Turn execution, package
installation, update checks, and shutdown limits keep their existing behavior.

## Next steps

- [Working with threads](./thread-sidebar.md): start tasks and organize parallel work.
- [Permission modes](./permission-modes.md): choose when agents ask before acting.
- [Remote access](./remote-access.md): connect from another device.
- [Running in the background](./background-service.md): keep a host available.
- [Updating T3CodeJP](./updating.md): update the app and connected servers.
- [Managed policy](./managed-policy.md): configure T3CodeJP for everyone on a machine.
