# Install Cove Code

Cove Code runs coding agents on your computer (or server) and lets you control them from the desktop app, web app, or mobile app. Install Cove Code on the machine where your agents will run first.

## Requirements

You need at least one installed, authenticated coding agent (provider) before starting a thread. You can launch Cove Code first and set up providers from the [Welcome page](./welcome-page.md) or **Settings → Providers**.

## Command line

Install the `cove` command to `~/.local/bin`:

```bash
# macOS / Linux
curl -fsSL https://raw.githubusercontent.com/reonokiy/covecode/covecode/scripts/install.sh | sh
```

```powershell
# Windows (PowerShell)
irm https://raw.githubusercontent.com/reonokiy/covecode/covecode/scripts/install.ps1 | iex
```

Set `T3CODE_CHANNEL=nightly` for nightly builds or `T3CODE_VERSION=<ver>` to pin a version. Release archives are also available from [GitHub Releases](https://github.com/reonokiy/covecode/releases); unpack one and run its `cove` binary to try a build without installing.

| Task                          | Command                                                                   |
| ----------------------------- | ------------------------------------------------------------------------- |
| Start server and open web app | `cove` (or `cove ./my-project`)                                           |
| Start server without browser  | `cove serve`                                                              |
| Set up remote access          | `cove up` ([Remote access](./remote-access.md))                           |
| Run in the background         | `cove service install` ([Background service](./background-service.md))    |
| Update                        | `cove update`                                                             |
| Reclaim database space        | `cove doctor` ([Details](./background-service.md#reclaim-database-space)) |
| Uninstall                     | `cove uninstall`                                                          |

If `cove` reports a server is already running, connect with `cove pair` or pass a separate `--base-dir`. Run `cove --help` for all commands.

### Intel Macs

There is no standalone `cove` binary for Intel Macs—use the desktop app, or build a server from source with `vp` ([development runbook](../operations/00_development.md#first-checkout)):

```bash
git clone https://github.com/reonokiy/covecode
cd covecode && vp i && vp run build:desktop
node apps/server/dist/bin.mjs
```

## Desktop app

Download from [GitHub Releases](https://github.com/reonokiy/covecode/releases). Each release publishes installers for every desktop platform:

| Platform              | Download                       |
| --------------------- | ------------------------------ |
| macOS (Apple silicon) | `.dmg`                         |
| macOS (Intel)         | `.dmg`                         |
| Windows               | `.exe` installer               |
| Debian / Ubuntu       | `.deb`                         |
| Linux                 | `.AppImage` (x86_64 and ARM64) |

- **Linux AppImage**: `chmod +x ./Cove-Code-*.AppImage && ./Cove-Code-*.AppImage`. The `.deb` self-updates with a password prompt.
- **Arch Linux, Nix, and other package repositories**: Cove Code is not packaged there. T3 Code packages from those repositories install T3 Code, not Cove Code. Use a release installer instead.

### The `cove` command

The desktop app bundles `cove` and sets it up on first launch (manage anytime under **Settings → About → cove command**). Use **Add to PATH** if needed, then open a new terminal.

- **Open a folder in the running desktop app**: Run `cove app` (or `cove app ../my-project`) from a terminal, or drag folders from your file manager onto the desktop sidebar.

### Windows Subsystem for Linux

Select a WSL distro in **Settings → Sharing & access** to run agents and projects inside WSL (install provider CLIs inside that distro). Cove Code manages its own server runtime inside WSL automatically.

## Mobile app

There are no App Store or Google Play listings for Cove Code. Build the iOS or Android client from this repository by following the [mobile source build guide](../../apps/mobile/README.md); it connects to a server on another machine through [remote access](./remote-access.md).

If the mobile app crashes on launch, open **Settings → Diagnostics** on the next launch to copy recent startup crash reports.

## Providers

Open **Settings → Providers** (web or desktop), select the environment, and enable the providers you use. Installation and sign-in always happen on the **environment's machine**.

| Provider         | Install and authenticate                                                                                                 | Guide                                     |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------- |
| **Codex**        | Connect with ChatGPT in Settings, or install [Codex CLI](https://developers.openai.com/codex/cli) and run `codex login`. | [Codex](./providers-codex.md)             |
| **Claude**       | Install [Claude Code](https://claude.com/product/claude-code) and run `claude auth login`.                               | [Claude](./providers-claude.md)           |
| **Cursor**       | Sign in in Settings or install [Cursor CLI](https://cursor.com/cli) and run `agent login`.                               | [Cursor](./cursor.md)                     |
| **Grok Build**   | Install [Grok Build CLI](https://x.ai/cli) and run `grok login`.                                                         | [Grok](./providers-grok.md)               |
| **Antigravity**  | Install managed runtime and sign in with Google in Settings.                                                             | [Antigravity](./providers-antigravity.md) |
| **OpenCode**     | Install [OpenCode](https://opencode.ai) and run `opencode auth login`.                                                   | [OpenCode](./providers-opencode.md)       |
| **Kiro**         | Install [Kiro CLI](https://kiro.dev/docs/cli/) and run `kiro-cli login`.                                                 | [Kiro](./providers-kiro.md)               |
| **Pi**           | Install [Pi](./providers-pi.md) (Node.js 22.19+) and run `pi` → `/login`.                                                | [Pi](./providers-pi.md)                   |
| **Muse Code**    | Install [Muse Code](https://dev.meta.ai/docs/muse-code) and run `muse login`.                                            | [Muse Code](./providers-muse.md)          |
| **TRAE**         | Install `traecli` on the server and run `traecli login`.                                                                 |                                           |
| **fx**           | Install [fx](https://fx.sh) and run `fx login`.                                                                          | [fx](./providers-fx.md)                   |
| **ACP Registry** | Add GitHub Copilot and other agents in **Settings → Providers → Add provider → Show more**.                              | [ACP](./providers-acp.md)                 |

- **Binary path**: If a CLI isn't on the server's `PATH` (common with version managers), set **Binary path** in the provider's settings.
- **Updates**: Click **Update now** on outdated provider cards (supports Homebrew, mise `latest`, npm/pnpm/Yarn/Bun/Volta/Vite+, or the CLI's own updater; update Nix, Chocolatey, or pinned mise installs manually).
- **Multiple instances**: Add extra provider instances for separate accounts, API keys, or custom endpoints (mark secret env vars as sensitive).

TRAE connects through its native app-server. It reads your existing TRAE login and models. To use another account or configuration, set **TRAE_HOME path** on that provider instance and sign in with `TRAE_HOME` set to the same directory. Use the latest TRAE CLI; update it with `traecli update` on the server's machine. Older versions without the required model settings API are not supported.

For TRAE models that offer a larger context window, enable **Max Mode** in the model options. The choice is saved with the thread; turn it off to return to the standard backend. Models without a Max backend do not show this option. The options show the standard and Max context limits when TRAE reports them.

Cove Code warns when a provider version has known compatibility problems with your release. Check **Settings → Providers** on that environment for the recommended version or range.

### Provider check timeouts

If a working CLI times out during Cove Code's readiness check, increase its probe deadline (in milliseconds) in the server's environment (or systemd override / `service.env`) and restart:

```bash
T3CODE_CODEX_PROBE_TIMEOUT_MS=60000 T3CODE_CLAUDE_PROBE_TIMEOUT_MS=60000 cove serve
```

| Provider     | Environment variable                   |
| ------------ | -------------------------------------- |
| Codex        | `T3CODE_CODEX_PROBE_TIMEOUT_MS`        |
| Claude       | `T3CODE_CLAUDE_PROBE_TIMEOUT_MS`       |
| Cursor       | `T3CODE_CURSOR_PROBE_TIMEOUT_MS`       |
| Antigravity  | `T3CODE_ANTIGRAVITY_PROBE_TIMEOUT_MS`  |
| Grok         | `T3CODE_GROK_PROBE_TIMEOUT_MS`         |
| Kiro         | `T3CODE_KIRO_PROBE_TIMEOUT_MS`         |
| fx           | `T3CODE_FX_PROBE_TIMEOUT_MS`           |
| Pi           | `T3CODE_PI_PROBE_TIMEOUT_MS`           |
| Muse Code    | `T3CODE_MUSE_PROBE_TIMEOUT_MS`         |
| TRAE         | `T3CODE_TRAECLI_PROBE_TIMEOUT_MS`      |
| OpenCode     | `T3CODE_OPENCODE_PROBE_TIMEOUT_MS`     |
| ACP Registry | `T3CODE_ACP_REGISTRY_PROBE_TIMEOUT_MS` |

## Next steps

- [User guide index](./README.md): overview of how Cove Code works.
- [Working with threads](./thread-sidebar.md): start tasks and organize parallel work.
- [Permission modes](./permission-modes.md): control when agents ask before acting.
- [Remote access](./remote-access.md): connect from another device.
- [Updating Cove Code](./updating.md): keep apps, servers, and providers up to date.
