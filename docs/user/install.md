# Install T2 Code

T2 Code runs coding agents on your computer (or server) and lets you control them from the desktop app, web app, or mobile app. Install T2 Code on the machine where your agents will run first.

## Requirements

You need at least one installed, authenticated coding agent (provider) before starting a thread. You can launch T2 Code first and set up providers from the [Welcome page](./welcome-page.md) or **Settings → Providers**.

## Command line

Install the standalone `t2` command:

```bash
# macOS / Linux
curl -fsSL https://t2.codes/install.sh | sh
```

```powershell
# Windows (PowerShell)
irm https://t2.codes/install.ps1 | iex
```

On macOS and Linux, the installer puts `t2` in `~/.local/bin` and shows how to add the directory to your `PATH` if needed. On Windows, the command is available in the current PowerShell session. The installer preserves an existing `t2` command owned by another installation.

Set `T2CODE_CHANNEL=nightly` for nightly builds or `T2CODE_VERSION=<ver>` to pin a version. To try once without installing, run `npx @t2code/cli@latest` (requires Node.js; always runs the latest stable release).

| Task                          | Command                                                                 |
| ----------------------------- | ----------------------------------------------------------------------- |
| Start server and open web app | `t2` (or `t2 ./my-project`)                                             |
| Start server without browser  | `t2 serve`                                                              |
| Set up remote access          | `t2 up` ([Remote access](./remote-access.md))                           |
| Run in the background         | `t2 service install` ([Background service](./background-service.md))    |
| Update                        | `t2 update`                                                             |
| Reclaim database space        | `t2 doctor` ([Details](./background-service.md#reclaim-database-space)) |
| Uninstall                     | `t2 uninstall`                                                          |

If `t2` reports a server is already running, connect with `t2 pair` or pass a separate `--base-dir`. Run `t2 --help` for all commands.

### Run one prompt from the terminal

Use `exec` with a harness selector to send one prompt and print its final answer
without opening the harness's interactive interface:

```bash
npx @t2code/cli --provider claude exec "Summarize this project"
```

`--provider` also accepts `-p`. Supported values are `claude`, `codex`,
`opencode`, `cursor`, and `grok`. For example:

```bash
npx @t2code/cli -p codex exec "Explain the failing test"
npx @t2code/cli --provider cursor exec "Review this project"
```

The selected CLI must be installed, authenticated, and on the current shell's
`PATH`. This command runs it in the current directory and uses that CLI's own
configuration and permissions; it does not use provider instance settings saved
in T2 Code. Antigravity is not available here because T2 Code connects to its
ACP runtime directly instead of invoking a prompt-oriented CLI. If the CLI
exits with an error, `exec` reports it and exits non-zero.

### Intel Macs

There is no standalone `t2code` binary for Intel Macs—use the desktop app, or build a server from source with `vp` ([development runbook](../operations/00_development.md#first-checkout)):

```bash
git clone https://github.com/ashutoshpw/t2code
cd t2code && vp i && vp run build:desktop
node apps/server/dist/bin.mjs
```

## Desktop app

Choose your installer on the [download page](https://t2.codes/download) or install via a package manager:

| Platform                | Command                                                          |
| ----------------------- | ---------------------------------------------------------------- |
| macOS                   | `brew install --cask t2-code`                                    |
| Windows                 | `winget install T2Tools.T2Code` or `scoop install extras/t2code` |
| Debian / Ubuntu         | `sudo apt install ./T2-Code-*.deb`                               |
| Arch Linux              | `yay -S t2code-bin` (or `yay -S t2code-nightly-bin`)             |
| Nix (flakes, Nix 2.30+) | `nix profile add github:NixOS/nixpkgs/nixos-unstable#t2code`     |

If you haven't added the Extras bucket, run `scoop bucket add extras` before installing with Scoop.

- **Ubuntu and Debian**: Install the `.deb` package. T2 Code asks for your password when it installs an update.
- **Linux AppImage**: Make the file executable and run it directly (`chmod +x ./T2-Code-*.AppImage && ./T2-Code-*.AppImage`). Extracted copies cannot update themselves. If you already extracted the app, point your shortcut to the original AppImage. On Ubuntu or Debian, you can also install the `.deb` and use its launcher.
- **Arch Linux**: Update AUR packages with your AUR helper (`yay -Syu`).
- **NixOS / Home Manager**: Add `pkgs.t2code` to `environment.systemPackages` or `home.packages` (`t2code-desktop` launches the app; `t2` is included). Update via Nix rather than the in-app updater.

### The `t2code` command

The desktop app bundles `t2code` and sets it up on first launch (manage anytime under **Settings → About → t2 command**). Use **Add to PATH** if needed, then open a new terminal.

- **Open a folder in the running desktop app**: Run `t2code app` (or `t2code app ../my-project`) from a terminal, or drag folders from your file manager onto the desktop sidebar.

### Windows Subsystem for Linux

Select a WSL distro in **Settings → Sharing & access** to run agents and projects inside WSL (install provider CLIs inside that distro). T2 Code manages its own server runtime inside WSL automatically. With **WSL only** on, the `t2code` command installs inside that distro, where it uses the same server and data as the app.

## Mobile app

Install from the [Google Play](https://play.google.com/store/apps/details?id=codes.t2.mobile) (QR codes are also in **Settings → About → Mobile app**). The mobile app connects to a server on another machine via [remote access](./remote-access.md).

- Store builds work with both Stable and Nightly servers. Optional Android beta APKs are under [Android beta releases](https://github.com/ashutoshpw/t2code/releases?q=android-beta-).
- If the mobile app crashes on launch, open **Settings → Diagnostics** on the next launch to copy recent startup crash reports.

## Providers

Open **Settings → Providers**, select the environment, and enable the providers you use. Installation and sign-in always happen on the **environment's machine**. The mobile app lists each account once for all your environments: tap one, then an environment, to turn it on, sign in, or change its settings and environment variables. **Add provider** adds another account or provider to the environments you choose. If Codex, Claude or Antigravity is missing on an environment, you can install it there as you sign in. The same page updates a provider that is behind, or shows the command to run when T2 Code can't update that installation.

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
| **GitHub Copilot** | Install the [Copilot CLI](./providers-copilot.md) (`npm install -g @github/copilot`) and run `copilot login`.                           | [GitHub Copilot](./providers-copilot.md)  |
| **ACP Registry**   | Add other agents in **Settings → Providers → Add provider → Show more**.                                                                | [ACP](./providers-acp.md)                 |

- **Binary path**: If a CLI isn't on the server's `PATH` (common with version managers), set **Binary path** in the provider's settings.
- **Updates**: Click **Update now** on outdated provider cards (supports Homebrew, mise `latest`, npm/pnpm/Yarn/Bun/Volta/Vite+, or the CLI's own updater; update Nix, Chocolatey, or pinned mise installs manually).
- **Multiple instances**: Add extra provider instances for separate accounts, API keys, or custom endpoints (mark secret env vars as sensitive).

### Provider check timeouts

If a working CLI times out during T2 Code's readiness check, increase its probe deadline (in milliseconds) in the server's environment (or systemd override / `service.env`) and restart:

```bash
T2CODE_CODEX_PROBE_TIMEOUT_MS=60000 T2CODE_CLAUDE_PROBE_TIMEOUT_MS=60000 t2 serve
```

| Provider     | Environment variable                   |
| ------------ | -------------------------------------- |
| Codex        | `T2CODE_CODEX_PROBE_TIMEOUT_MS`        |
| Claude       | `T2CODE_CLAUDE_PROBE_TIMEOUT_MS`       |
| Grok Build   | `T2CODE_CURSOR_PROBE_TIMEOUT_MS`       |
| Antigravity  | `T2CODE_ANTIGRAVITY_PROBE_TIMEOUT_MS`  |
| Kiro         | `T2CODE_KIRO_PROBE_TIMEOUT_MS`         |
| fx           | `T2CODE_FX_PROBE_TIMEOUT_MS`           |
| Pi           | `T2CODE_PI_PROBE_TIMEOUT_MS`           |
| Muse Code    | `T2CODE_MUSE_PROBE_TIMEOUT_MS`         |
| OpenCode     | `T2CODE_OPENCODE_PROBE_TIMEOUT_MS`     |
| ACP Registry | `T2CODE_ACP_REGISTRY_PROBE_TIMEOUT_MS` |

## Next steps

- [User guide index](./README.md): overview of how T2 Code works.
- [Working with threads](./thread-sidebar.md): start tasks and organize parallel work.
- [Permission modes](./permission-modes.md): control when agents ask before acting.
- [Remote access](./remote-access.md): connect from another device.
- [Updating T2 Code](./updating.md): keep apps, servers, and providers up to date.
