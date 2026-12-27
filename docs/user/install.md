# Install CabriCode

CabriCode runs coding agents on your computer (or server) and lets you control them from the desktop app, web app, or mobile app. Install CabriCode on the machine where your agents will run first.

## Requirements

You need at least one installed, authenticated coding agent (provider) before starting a thread. You can launch CabriCode first and set up providers from the [Welcome page](./welcome-page.md) or **Settings → Providers**.

CabriCode has no published release yet. Until the first [GitHub release](https://github.com/ElCabrii/CabriCode/releases), [run it from source](#run-from-source): the install scripts below have nothing to download. CabriCode isn't on npm, Homebrew, winget, or any other package manager, and packages named `t3`, `t3-code`, or `t3code` install T3 Code instead.

To use a cloud that you host, the app must know its address. See [Self-hosting](./self-hosting.md#point-your-apps-at-the-cloud).

## Command line

Install the `cabricode` command to `~/.local/bin`:

```bash
# macOS / Linux
curl -fsSL https://raw.githubusercontent.com/ElCabrii/CabriCode/main/scripts/install.sh | sh
```

```powershell
# Windows (PowerShell)
irm https://raw.githubusercontent.com/ElCabrii/CabriCode/main/scripts/install.ps1 | iex
```

Set `T3CODE_CHANNEL=nightly` for nightly builds or `T3CODE_VERSION=<ver>` to pin a version. On macOS and Linux, if the desktop app already set up a newer `cabricode`, the script keeps it unless you set one of these.

| Task                          | Command                                                                        |
| ----------------------------- | ------------------------------------------------------------------------------ |
| Start server and open web app | `cabricode` (or `cabricode ./my-project`)                                      |
| Start server without browser  | `cabricode serve`                                                              |
| Set up remote access          | `cabricode up` ([Remote access](./remote-access.md))                           |
| Run in the background         | `cabricode service install` ([Background service](./background-service.md))    |
| Update                        | `cabricode update`                                                             |
| Reclaim database space        | `cabricode doctor` ([Details](./background-service.md#reclaim-database-space)) |
| Uninstall                     | `cabricode uninstall`                                                          |

If `cabricode` reports a server is already running, connect with `cabricode pair` or pass a separate `--base-dir`. Run `cabricode --help` for all commands.

### Intel Macs

There is no standalone `cabricode` binary for Intel Macs. Use the desktop app, or run it from source.

## Run from source

You need Git and [Vite+](https://viteplus.dev/guide/), which installs the right Node version.

```bash
git clone https://github.com/ElCabrii/CabriCode.git
cd CabriCode && vp i && vp run build:desktop
node apps/server/dist/bin.mjs
```

Where these guides say `cabricode <command>`, run `node apps/server/dist/bin.mjs <command>` from that folder. The [development runbook](https://github.com/ElCabrii/CabriCode/blob/main/docs/operations/00_development.md) covers desktop installers and mobile builds.

## Desktop app

Download the installer for macOS, Windows, or Linux from the [releases page](https://github.com/ElCabrii/CabriCode/releases).

- **Ubuntu and Debian**: Install the `.deb` package. CabriCode asks for your password when it installs an update.
- **Linux AppImage**: Make the file executable and run it directly. Extracted copies cannot update themselves. If you already extracted the app, point your shortcut to the original AppImage.

### The `cabricode` command

The desktop app bundles `cabricode` and sets it up on first launch (manage anytime under **Settings → About → cabricode command**). Use **Add to PATH** if needed, then open a new terminal.

- **Open a folder in the running desktop app**: Run `cabricode app` (or `cabricode app ../my-project`) from a terminal, or drag folders from your file manager onto the desktop sidebar.

### Windows Subsystem for Linux

Select a WSL distro in **Settings → Sharing & access** to run agents and projects inside WSL (install provider CLIs inside that distro). CabriCode manages its own server runtime inside WSL automatically. With **WSL only** on, the `cabricode` command installs inside that distro, where it uses the same server and data as the app.

## Mobile app

CabriCode's mobile app isn't in the App Store or Google Play, and the T3 Code apps there can't sign in to your CabriCode Cloud. Open your cloud's web app in the phone's browser, or [build the mobile app](https://github.com/ElCabrii/CabriCode/blob/main/docs/operations/00_development.md) with [the address of your cloud](./self-hosting.md#point-your-apps-at-the-cloud).

The mobile app connects to a server on another machine via [remote access](./remote-access.md). If it crashes on launch, open **Settings → Diagnostics** on the next launch to copy recent startup crash reports.

## Providers

Open **Settings → Providers**, select the environment, and enable the providers you use. Installation and sign-in always happen on the **environment's machine**. The mobile app lists each account once for all your environments: tap one, then an environment, to turn it on, sign in, or change its settings and environment variables. **Add provider** adds another account or provider to the environments you choose. If Codex, Claude or Antigravity is missing on an environment, you can install it there as you sign in. The same page updates a provider that is behind, or shows the command to run when CabriCode can't update that installation.

| Provider           | Install and authenticate                                                                                                                | Guide                                     |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| **Codex**          | **Set up** on the Welcome page installs [Codex CLI](https://developers.openai.com/codex/cli) and signs in, or run `codex login`.        | [Codex](./providers-codex.md)             |
| **Claude**         | **Set up** on the Welcome page installs [Claude Code](https://claude.com/product/claude-code) and signs in, or run `claude auth login`. | [Claude](./providers-claude.md)           |
| **Grok Build**     | Enable Grok Build and sign in in Settings, or set `CURSOR_API_KEY`.                                                                     | [Grok Build](./providers-grok.md)         |
| **Antigravity**    | **Set up** on the Welcome page installs Google's CLI (or the managed runtime) and signs in with Google.                                 | [Antigravity](./providers-antigravity.md) |
| **OpenCode**       | Install [OpenCode](https://opencode.ai) and run `opencode auth login`.                                                                  | [OpenCode](./providers-opencode.md)       |
| **Kiro**           | Install [Kiro CLI](https://kiro.dev/docs/cli/) and run `kiro-cli login`.                                                                | [Kiro](./providers-kiro.md)               |
| **Pi**             | Install [Pi](./providers-pi.md) (Node.js 22.19+) and run `pi` → `/login`.                                                               | [Pi](./providers-pi.md)                   |
| **Muse Code**      | Install [Muse Code](https://dev.meta.ai/docs/muse-code) and run `muse login`.                                                           | [Muse Code](./providers-muse.md)          |
| **fx**             | Install [fx](https://fx.sh) and run `fx login`.                                                                                         | [fx](./providers-fx.md)                   |
| **GitHub Copilot** | Install the [Copilot CLI](./providers-copilot.md) (`npm install -g @github/copilot`), then sign in from the Welcome page or Settings.   | [GitHub Copilot](./providers-copilot.md)  |
| **ACP Registry**   | Add other agents in **Settings → Providers → Add provider → More agents**.                                                              | [ACP](./providers-acp.md)                 |

- **Command**: If a CLI isn't on the server's `PATH` (common with version managers), set **Command** in the provider's settings.
- **Updates**: Select an outdated provider and click **Update** (supports Homebrew, mise `latest`, npm/pnpm/Yarn/Bun/Volta/Vite+, or the CLI's own updater; update Nix, Chocolatey, or pinned mise installs manually).
- **Multiple instances**: Add extra provider instances for separate accounts, API keys, or custom endpoints (mark secret env vars as sensitive).

### Provider check timeouts

If a working CLI times out during CabriCode's readiness check, increase its probe deadline (in milliseconds) in the server's environment (or systemd override / `service.env`) and restart:

```bash
T3CODE_CODEX_PROBE_TIMEOUT_MS=60000 T3CODE_CLAUDE_PROBE_TIMEOUT_MS=60000 cabricode serve
```

| Provider     | Environment variable                   |
| ------------ | -------------------------------------- |
| Codex        | `T3CODE_CODEX_PROBE_TIMEOUT_MS`        |
| Claude       | `T3CODE_CLAUDE_PROBE_TIMEOUT_MS`       |
| Grok Build   | `T3CODE_CURSOR_PROBE_TIMEOUT_MS`       |
| Antigravity  | `T3CODE_ANTIGRAVITY_PROBE_TIMEOUT_MS`  |
| Kiro         | `T3CODE_KIRO_PROBE_TIMEOUT_MS`         |
| fx           | `T3CODE_FX_PROBE_TIMEOUT_MS`           |
| Pi           | `T3CODE_PI_PROBE_TIMEOUT_MS`           |
| Muse Code    | `T3CODE_MUSE_PROBE_TIMEOUT_MS`         |
| OpenCode     | `T3CODE_OPENCODE_PROBE_TIMEOUT_MS`     |
| ACP Registry | `T3CODE_ACP_REGISTRY_PROBE_TIMEOUT_MS` |

## Next steps

- [User guide index](./README.md): overview of how CabriCode works.
- [Working with threads](./thread-sidebar.md): start tasks and organize parallel work.
- [Permission modes](./permission-modes.md): control when agents ask before acting.
- [Remote access](./remote-access.md): connect from another device.
- [Updating CabriCode](./updating.md): keep apps, servers, and providers up to date.
