# Install L3 Code

L3 Code runs coding agents on your computer (or server) and lets you control them from the desktop app, web app, or mobile app. Install L3 Code on the machine where your agents will run first.

## Requirements

You need at least one installed, authenticated coding agent (provider) before starting a thread. You can launch L3 Code first and set up providers from the [Welcome page](./welcome-page.md) or **Settings → Providers**.

## Command line

Install the `l3` command to `~/.local/bin`:

```bash
# macOS / Linux
curl -fsSL https://t3.codes/install.sh | sh
```

```powershell
# Windows (PowerShell)
irm https://t3.codes/install.ps1 | iex
```

Set `L3CODE_CHANNEL=nightly` for nightly builds or `L3CODE_VERSION=<ver>` to pin a version. To try once without installing, run `npx l3@latest` (requires Node.js; always runs the latest stable release).

| Task                          | Command                                                                 |
| ----------------------------- | ----------------------------------------------------------------------- |
| Start server and open web app | `l3` (or `l3 ./my-project`)                                             |
| Start server without browser  | `l3 serve`                                                              |
| Set up remote access          | `l3 up` ([Remote access](./remote-access.md))                           |
| Run in the background         | `l3 service install` ([Background service](./background-service.md))    |
| Update                        | `l3 update`                                                             |
| Reclaim database space        | `l3 doctor` ([Details](./background-service.md#reclaim-database-space)) |
| Uninstall                     | `l3 uninstall`                                                          |

If `l3` reports a server is already running, connect with `l3 pair` or pass a separate `--base-dir`. Run `l3 --help` for all commands.

### Intel Macs

There is no standalone `l3` binary for Intel Macs—use the desktop app, or build a server from source with `vp` ([development runbook](https://github.com/luinbytes/l3code/blob/main/docs/operations/00_development.md#first-checkout)):

```bash
git clone https://github.com/luinbytes/l3code
cd l3code && vp i && vp run build:desktop
node apps/server/dist/bin.mjs
```

## Desktop app

Download from [GitHub Releases](https://github.com/luinbytes/l3code/releases) or install via a package manager:

| Platform                | Command                                                          |
| ----------------------- | ---------------------------------------------------------------- |
| macOS                   | `brew install --cask l3-code`                                    |
| Windows                 | `winget install L3Tools.L3Code` or `scoop install extras/l3code` |
| Debian / Ubuntu         | `sudo apt install ./L3-Code-*.deb`                               |
| Arch Linux              | `yay -S l3code-bin` (or `yay -S l3code-nightly-bin`)             |
| Nix (flakes, Nix 2.30+) | `nix profile add github:NixOS/nixpkgs/nixos-unstable#l3code`     |

- **Linux AppImage**: `chmod +x ./L3-Code-*.AppImage && ./L3-Code-*.AppImage` (x86_64 and ARM64). `.deb` self-updates with a password prompt; update AUR packages via your AUR helper (`yay -Syu`).
- **NixOS / Home Manager**: Add `pkgs.l3code` to `environment.systemPackages` or `home.packages` (`l3code-desktop` launches the app; `l3` is included). Update via Nix rather than the in-app updater.

### The `l3` command

The desktop app bundles `l3` and sets it up on first launch (manage anytime under **Settings → About → l3 command**). Use **Add to PATH** if needed, then open a new terminal.

- **Open a folder in the running desktop app**: Run `l3 app` (or `l3 app ../my-project`) from a terminal, or drag folders from your file manager onto the desktop sidebar.

### Windows Subsystem for Linux

Select a WSL distro in **Settings → Sharing & access** to run agents and projects inside WSL (install provider CLIs inside that distro). L3 Code manages its own server runtime inside WSL automatically.

## Mobile app

Install from the [App Store](https://apps.apple.com/us/app/l3-code-remote-claude-more/id6787819824) or [Google Play](https://play.google.com/store/apps/details?id=com.l3tools.l3code) (QR codes are also in **Settings → About → Mobile app**). The mobile app connects to a server on another machine via [remote access](./remote-access.md).

- Store builds work with both Stable and Nightly servers. Optional Android beta APKs are under [Android beta releases](https://github.com/luinbytes/l3code/releases?q=android-beta-).
- If the mobile app crashes on launch, open **Settings → Diagnostics** on the next launch to copy recent startup crash reports.

## Providers

Open **Settings → Providers** (web or desktop), select the environment, and enable the providers you use. Installation and sign-in always happen on the **environment's machine**.

| Provider         | Install and authenticate                                                                                                 | Guide                                     |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------- |
| **Codex**        | Connect with ChatGPT in Settings, or install [Codex CLI](https://developers.openai.com/codex/cli) and run `codex login`. | [Codex](./providers-codex.md)             |
| **Claude**       | Install [Claude Code](https://claude.com/product/claude-code) and run `claude auth login`.                               | [Claude](./providers-claude.md)           |
| **Grok Build**   | Enable Grok Build and sign in in Settings, or set `CURSOR_API_KEY`.                                                      | [Grok Build](./providers-grok.md)         |
| **Antigravity**  | Install managed runtime and sign in with Google in Settings.                                                             | [Antigravity](./providers-antigravity.md) |
| **OpenCode**     | Install [OpenCode](https://opencode.ai) and run `opencode auth login`.                                                   | [OpenCode](./providers-opencode.md)       |
| **Kiro**         | Install [Kiro CLI](https://kiro.dev/docs/cli/) and run `kiro-cli login`.                                                 | [Kiro](./providers-kiro.md)               |
| **Pi**           | Install [Pi](./providers-pi.md) (Node.js 22.19+) and run `pi` → `/login`.                                                | [Pi](./providers-pi.md)                   |
| **Muse Code**    | Install [Muse Code](https://dev.meta.ai/docs/muse-code) and run `muse login`.                                            | [Muse Code](./providers-muse.md)          |
| **fx**           | Install [fx](https://fx.sh) and run `fx login`.                                                                          | [fx](./providers-fx.md)                   |
| **ACP Registry** | Add GitHub Copilot and other agents in **Settings → Providers → Add provider → Show more**.                              | [ACP](./providers-acp.md)                 |

- **Binary path**: If a CLI isn't on the server's `PATH` (common with version managers), set **Binary path** in the provider's settings.
- **Updates**: Click **Update now** on outdated provider cards (supports Homebrew, mise `latest`, npm/pnpm/Yarn/Bun/Volta/Vite+, or the CLI's own updater; update Nix, Chocolatey, or pinned mise installs manually).
- **Multiple instances**: Add extra provider instances for separate accounts, API keys, or custom endpoints (mark secret env vars as sensitive).

### Provider check timeouts

If a working CLI times out during L3 Code's readiness check, increase its probe deadline (in milliseconds) in the server's environment (or systemd override / `service.env`) and restart:

```bash
L3CODE_CODEX_PROBE_TIMEOUT_MS=60000 L3CODE_CLAUDE_PROBE_TIMEOUT_MS=60000 l3 serve
```

| Provider     | Environment variable                   |
| ------------ | -------------------------------------- |
| Codex        | `L3CODE_CODEX_PROBE_TIMEOUT_MS`        |
| Claude       | `L3CODE_CLAUDE_PROBE_TIMEOUT_MS`       |
| Grok Build   | `L3CODE_CURSOR_PROBE_TIMEOUT_MS`       |
| Antigravity  | `L3CODE_ANTIGRAVITY_PROBE_TIMEOUT_MS`  |
| Kiro         | `L3CODE_KIRO_PROBE_TIMEOUT_MS`         |
| fx           | `L3CODE_FX_PROBE_TIMEOUT_MS`           |
| Pi           | `L3CODE_PI_PROBE_TIMEOUT_MS`           |
| Muse Code    | `L3CODE_MUSE_PROBE_TIMEOUT_MS`         |
| OpenCode     | `L3CODE_OPENCODE_PROBE_TIMEOUT_MS`     |
| ACP Registry | `L3CODE_ACP_REGISTRY_PROBE_TIMEOUT_MS` |

## Next steps

- [User guide index](./README.md): overview of how L3 Code works.
- [Working with threads](./thread-sidebar.md): start tasks and organize parallel work.
- [Permission modes](./permission-modes.md): control when agents ask before acting.
- [Remote access](./remote-access.md): connect from another device.
- [Updating L3 Code](./updating.md): keep apps, servers, and providers up to date.
