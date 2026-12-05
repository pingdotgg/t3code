# Install L3 Code

L3 Code runs coding agents on your computer (or server) and lets you control them from the desktop app, web app, or mobile app. Install L3 Code on the machine where your agents will run first.

## Requirements

You need at least one installed, authenticated coding agent (provider) before starting a thread. You can launch L3 Code first and set up providers from the [Welcome page](./welcome-page.md) or **Settings → Providers**.

## Desktop app

Download from [GitHub Releases](https://github.com/luinbytes/l3code/releases).

- **Linux:** Download the AppImage for your machine. Make it executable with `chmod +x ./L3-Code-*.AppImage` and open it. AppImage builds update in place from the fork's releases.
- **macOS:** Open the unsigned DMG and copy the app to Applications. Download a new DMG to update.
- **Other platforms:** See [local desktop builds](https://github.com/luinbytes/l3code/blob/main/docs/operations/00_development.md#desktop-artifacts).

## Existing data

If L3 Code detects an existing T3 Code data directory on first launch, choose one of these options:

- **Use in place:** L3 Code opens the existing data directory. Close the upstream app before using this option.
- **Copy to L3 Code:** L3 Code copies data into `~/.l3` and leaves the original files intact. Existing threads keep their original worktree paths. New worktrees go under `~/.l3/worktrees`.
- **Start fresh:** L3 Code starts with an empty data directory.

Desktop profiles are separate. Pair saved remote environments again in L3 Code.

Use `l3 data status` to check the active data source. To change it, stop L3 Code and run `l3 data use-t3`, `l3 data copy-t3`, or `l3 data fresh`. An explicit `L3CODE_HOME` overrides the data choice.

## Command line

The desktop app bundles `l3`. In **Settings → About → l3 command**, choose **Add to PATH**, then open a new terminal. On a headless Linux x64 host, download the CLI archive from [GitHub Releases](https://github.com/luinbytes/l3code/releases), verify its checksum, extract it, and put the executable on your `PATH`.

- Run `l3` to start the server and open its web app, or `l3 serve` to run without a browser.
- Run `l3 up --lan` to install a background service reachable from your network. See [Background service](./background-service.md).
- Run `l3 app ../my-project` to open a folder in the running desktop app.
- Run `l3 --help` for all commands.

### Windows Subsystem for Linux

In a local Windows build with a bundled WSL runtime, select a WSL distro in **Settings → Sharing & access** to run agents and projects there. Install the provider CLIs in that distro.

## Mobile app

Build the iOS or Android app from source. See [mobile development](https://github.com/luinbytes/l3code/blob/main/docs/internals/13_mobile-development.md). On the phone, scan a one-time QR code from your LAN or Tailscale host. See [pair a phone](./remote-access.md#pair-a-phone).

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
