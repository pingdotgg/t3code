# Install Dum-E

Dum-E runs coding agents on your computer (or server) and lets you control them from the desktop app or web app. Install Dum-E on the machine where your agents will run first.

## Requirements

You need at least one installed, authenticated coding agent (provider) before starting a thread. You can launch Dum-E first and set up providers from the [Welcome page](./welcome-page.md) or **Settings → Providers**.

## Command line

Install the `dume` command to `~/.local/bin`:

```bash
# macOS / Linux
curl -fsSL https://raw.githubusercontent.com/prnvtripathi/dum-e/main/scripts/install.sh | sh
```

```powershell
# Windows (PowerShell)
irm https://raw.githubusercontent.com/prnvtripathi/dum-e/main/scripts/install.ps1 | iex
```

Set `DUME_VERSION=<ver>` to pin a version. On macOS and Linux, if the desktop app already set up a newer `dume`, the script keeps it unless you set this.

| Task                          | Command                                                                 |
| ----------------------------- | ----------------------------------------------------------------------- |
| Start server and open web app | `dume` (or `dume ./my-project`)                                             |
| Start server without browser  | `dume serve`                                                              |
| Set up remote access          | `dume up` ([Remote access](./remote-access.md))                           |
| Run in the background         | `dume service install` ([Background service](./background-service.md))    |
| Update                        | `dume update`                                                             |
| Reclaim database space        | `dume doctor` ([Details](./background-service.md#reclaim-database-space)) |
| Uninstall                     | `dume uninstall`                                                          |

If `dume` reports a server is already running, connect with `dume pair` or pass a separate `--base-dir`. Run `dume --help` for all commands.

### Intel Macs

There is no standalone `dume` binary for Intel Macs—build a server from source with `vp` ([development runbook](../operations/00_development.md#first-checkout)):

```bash
git clone https://github.com/prnvtripathi/dum-e
cd dume && vp i && vp run build:desktop
node apps/server/dist/bin.mjs
```

## Desktop app

Download an installer from [Releases](https://github.com/prnvtripathi/dum-e/releases):

- **macOS (Apple silicon):** the `.dmg`.
- **Windows (x64):** the `.exe`.
- **Linux (x64):** the `.AppImage`. Make it executable and run it directly.

The builds are not signed. On macOS, allow the first launch in **System Settings → Privacy & Security**; on Windows, choose **More info → Run anyway**.

### The `dume` command

The desktop app bundles `dume` and sets it up on first launch (manage anytime under **Settings → About → dume command**). Use **Add to PATH** if needed, then open a new terminal.

- **Open a folder in the running desktop app**: Run `dume app` (or `dume app ../my-project`) from a terminal, or drag folders from your file manager onto the desktop sidebar.

### Windows Subsystem for Linux

Select a WSL distro in **Settings → Sharing & access** to run agents and projects inside WSL (install provider CLIs inside that distro). Dum-E manages its own server runtime inside WSL automatically. With **WSL only** on, the `dume` command installs inside that distro, where it uses the same server and data as the app.

## Providers

Open **Settings → Providers**, select the environment, and enable the providers you use. Installation and sign-in always happen on the **environment's machine**. The mobile app lists each account once for all your environments: tap one, then an environment, to turn it on, sign in, or change its settings and environment variables. **Add provider** adds another account or provider to the environments you choose. If Codex, Claude or Antigravity is missing on an environment, you can install it there as you sign in. The same page updates a provider that is behind, or shows the command to run when Dum-E can't update that installation.

| Provider         | Install and authenticate                                                                                                                | Guide                                     |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| **Codex**        | **Set up** on the Welcome page installs [Codex CLI](https://developers.openai.com/codex/cli) and signs in, or run `codex login`.        | [Codex](./providers-codex.md)             |
| **Claude**       | **Set up** on the Welcome page installs [Claude Code](https://claude.com/product/claude-code) and signs in, or run `claude auth login`. | [Claude](./providers-claude.md)           |
| **Antigravity**  | **Set up** on the Welcome page installs Google's CLI (or the managed runtime) and signs in with Google.                                 | [Antigravity](./providers-antigravity.md) |
| **OpenCode**     | Install [OpenCode](https://opencode.ai) and run `opencode auth login`.                                                                  | [OpenCode](./providers-opencode.md)       |
| **ACP Registry** | Add other agents in **Settings → Providers → Add provider → More agents**.                                                              | [ACP](./providers-acp.md)                 |

- **Command**: If a CLI isn't on the server's `PATH` (common with version managers), set **Command** in the provider's settings.
- **Updates**: Select an outdated provider and click **Update** (supports Homebrew, mise `latest`, npm/pnpm/Yarn/Bun/Volta/Vite+, or the CLI's own updater; update Nix, Chocolatey, or pinned mise installs manually).
- **Multiple instances**: Add extra provider instances for separate accounts, API keys, or custom endpoints (mark secret env vars as sensitive).

### Provider check timeouts

If a working CLI times out during Dum-E's readiness check, increase its probe deadline (in milliseconds) in the server's environment (or systemd override / `service.env`) and restart:

```bash
DUME_CODEX_PROBE_TIMEOUT_MS=60000 DUME_CLAUDE_PROBE_TIMEOUT_MS=60000 dume serve
```

| Provider     | Environment variable                   |
| ------------ | -------------------------------------- |
| Codex        | `DUME_CODEX_PROBE_TIMEOUT_MS`        |
| Claude       | `DUME_CLAUDE_PROBE_TIMEOUT_MS`       |
| Antigravity  | `DUME_ANTIGRAVITY_PROBE_TIMEOUT_MS`  |
| OpenCode     | `DUME_OPENCODE_PROBE_TIMEOUT_MS`     |
| ACP Registry | `DUME_ACP_REGISTRY_PROBE_TIMEOUT_MS` |

## Next steps

- [User guide index](./README.md): overview of how Dum-E works.
- [Working with threads](./thread-sidebar.md): start tasks and organize parallel work.
- [Permission modes](./permission-modes.md): control when agents ask before acting.
- [Remote access](./remote-access.md): connect from another device.
- [Updating Dum-E](./updating.md): keep apps, servers, and providers up to date.
