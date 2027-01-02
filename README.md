<h1 align="center">
  <img src="./assets/prod/black-macos-1024.png" alt="AgentVela" width="56" valign="middle" /> AgentVela
</h1>

<p align="center">
  <a href="https://github.com/redwolf2019/AgentVela/stargazers"><img src="https://img.shields.io/github/stars/redwolf2019/AgentVela?style=flat&amp;label=%E2%98%85&amp;color=2563eb" alt="GitHub stars" /></a>
  <a href="https://github.com/redwolf2019/AgentVela/releases/latest"><img src="https://img.shields.io/github/v/release/redwolf2019/AgentVela?style=flat&amp;label=release&amp;color=0891b2" alt="Latest release" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-2563eb?style=flat" alt="License: MIT" /></a>
  <img src="https://img.shields.io/badge/macOS%20%7C%20Windows%20%7C%20Linux%20%7C%20Android%20%7C%20iOS-334155?style=flat" alt="Supported platforms: macOS, Windows, Linux, Android, and iOS" />
</p>

<p align="center">
  <sub><strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a></sub>
</p>

<h2 align="center">One command center for every AI coding agent</h2>

<p align="center">
  Open-source, self-hosted-first workspace for Desktop, Web, and Mobile. Bring your own Claude Code, Codex, Cursor, DeepSeek Harness, or ACP agents—run them in isolated Git worktrees on your own machines with zero telemetry.
</p>

<h3 align="center">
  <a href="https://github.com/redwolf2019/AgentVela/releases/latest"><ins>Download Latest Release</ins></a>
  &nbsp;·&nbsp;
  <a href="./docs/user/README.md"><ins>User Guide</ins></a>
  &nbsp;·&nbsp;
  <a href="./docs/operations/02_connect-setup.md"><ins>Self-Hosted Relay →</ins></a>
</h3>

<p align="center">
  <img src="./assets/screenshots/hero.webp" alt="AgentVela desktop workspace showing multi-agent threads, syntax-highlighted Git diffs, portable model handoff, and the synced mobile client" width="960" />
</p>

## Features

<table>
<tr>
<td width="46%" valign="middle">

### Multi-Agent Workspace &amp; Handoffs

Run Claude Code, Codex, Cursor, DeepSeek Harness, Antigravity, OpenCode, and ACP agents side by side in one interface. Switch providers or models mid-thread with portable context handoffs, or delegate subtasks to parallel subagents.

[Subagents &amp; delegation](./docs/user/subagents.md) · [Portable handoffs](./docs/user/portable-handoffs.md)

</td>
<td width="54%">
  <img src="./assets/screenshots/feature-multi-agent.webp" alt="AgentVela model picker with multi-provider rail, reasoning controls, and cross-provider context handoff" width="100%" />
</td>
</tr>
<tr>
<td width="46%" valign="middle">

### Parallel Worktrees &amp; Diff Review

Isolate every thread in its own Git branch and worktree so parallel agents never overwrite each other. Review syntax-highlighted turn diffs, comment on exact lines, and manage commits, PR stacks, and issues across GitHub, GitLab, Forgejo, Bitbucket, Azure DevOps, and Linear.

[Diffs &amp; workspace files](./docs/user/diffs.md) · [Source control](./docs/user/source-control.md)

</td>
<td width="54%">
  <img src="./assets/screenshots/feature-worktrees-diff.webp" alt="Syntax-highlighted Git diff review inside an isolated AgentVela worktree" width="100%" />
</td>
</tr>
<tr>
<td width="46%" valign="middle">

### Built-in Preview Browser

Open local dev servers right next to your agent. Pick DOM elements, attach annotated screenshots, import existing browser cookies, and let agents inspect and drive preview tabs directly over MCP.

[Built-in browser](./docs/user/browser.md) · [Live devices](./docs/user/devices.md)

</td>
<td width="54%">
  <img src="./assets/screenshots/feature-browser-preview.webp" alt="Built-in AgentVela preview browser inspecting a local checkout page beside the agent chat" width="100%" />
</td>
</tr>
<tr>
<td width="46%" valign="middle">

### Self-Hosted &amp; Multi-Machine

Code and prompts stay on your hardware—no proprietary cloud and no built-in telemetry. Connect across machines over LAN, SSH, Tailscale, or your own self-hosted [AgentVela Connect](./apps/relay) server with multi-route failover and linked environments.

[Remote access](./docs/user/remote-access.md) · [Relay setup](./docs/operations/02_connect-setup.md)

</td>
<td width="54%">
  <img src="./assets/screenshots/feature-remote-selfhosted.webp" alt="AgentVela Sharing and access settings showing local version, AgentVela Connect, MCP endpoint, and preview tunnel" width="100%" />
</td>
</tr>
<tr>
<td width="46%" valign="middle">

### Desktop, Web &amp; Mobile Sync

One Node WebSocket control plane drives Electron Desktop, Web, and React Native mobile clients in real time. Pair your phone to track active runs, approve actions, and continue threads away from your desk.

[Mobile app](./apps/mobile/README.md) · [Background service](./docs/user/background-service.md)

</td>
<td width="54%">
  <img src="./assets/screenshots/feature-mobile.webp" alt="AgentVela mobile client synced with the active desktop thread" width="100%" />
</td>
</tr>
</table>

**Also in the box:**

- **[Live iOS &amp; Android Devices](./docs/user/devices.md)**: Stream simulators, emulators, and physical Android devices beside your agent so it can tap, type, and verify native builds.
- **[Integrated Host Terminal](./docs/user/terminal.md)**: Open persistent shells on local or remote environments alongside any thread.
- **[Visual Replies &amp; MCP Apps](./docs/user/html-renders.md)**: Render sandboxed HTML charts, diagrams, mockups, and interactive MCP Apps inline in chat.
- **[Workflows &amp; Scheduled Tasks](./docs/user/workflows.md)**: Automate multi-stage TypeScript workflows, recurring schedules, and webhook triggers.
- **[Permission Modes &amp; Managed Policy](./docs/user/permission-modes.md)**: Choose Supervised, Auto-accept edits, Auto, or Full access per thread, or enforce machine-wide [managed policies](./docs/user/managed-policy.md).
- **[1Password Secrets &amp; Guest Links](./docs/user/secrets.md)**: Inject secrets safely without exposing plaintext values, and share live threads via temporary [guest links](./docs/user/guest-links.md).
- **[Voice Dictation &amp; SnapShots](./docs/user/voice-input.md)**: Dictate prompts locally or via cloud STT, and attach desktop window [SnapShots](./docs/user/snap-shot.md) with accessibility text.
- **[Outside Agents via MCP &amp; CLI](./docs/user/outside-agents.md)**: Drive AgentVela threads, environments, browsers, and devices from external agents or scripts using MCP or the [`agentvela` CLI](./docs/user/cli.md).

---

## Supported Agents

Bring your own subscriptions or API keys—AgentVela drives the agent CLIs installed on your host and never resells tokens. Includes **11 built-in providers** plus any agent from the **ACP Registry** or a local ACP command.

<p>
  <a href="./docs/user/providers-claude.md"><kbd><img src="./assets/icons/providers/claude.svg" alt="Claude Code" width="16" valign="middle" /> Claude Code</kbd></a> &nbsp;
  <a href="./docs/user/providers-codex.md"><kbd><img src="./assets/icons/providers/codex.svg" alt="Codex" width="16" valign="middle" /> Codex</kbd></a> &nbsp;
  <a href="./docs/user/cursor.md"><kbd><img src="./assets/icons/providers/cursor.svg" alt="Cursor" width="16" valign="middle" /> Cursor</kbd></a> &nbsp;
  <a href="https://deepseek-harness.github.io/deepseek-harness/"><kbd><img src="./assets/icons/providers/deepseek-harness.svg" alt="DeepSeek Harness" width="16" valign="middle" /> DeepSeek Harness</kbd></a> &nbsp;
  <a href="./docs/user/providers-grok.md"><kbd><img src="./assets/icons/providers/grok.svg" alt="Grok Build" width="16" valign="middle" /> Grok Build</kbd></a> &nbsp;
  <a href="./docs/user/providers-antigravity.md"><kbd><img src="./assets/icons/providers/antigravity.png" alt="Antigravity" width="16" valign="middle" /> Antigravity</kbd></a> &nbsp;
  <a href="./docs/user/providers-opencode.md"><kbd><img src="./assets/icons/providers/opencode.svg" alt="OpenCode" width="16" valign="middle" /> OpenCode</kbd></a> &nbsp;
  <a href="./docs/user/providers-kiro.md"><kbd><img src="./assets/icons/providers/kiro.svg" alt="Kiro" width="16" valign="middle" /> Kiro</kbd></a> &nbsp;
  <a href="./docs/user/providers-pi.md"><kbd><img src="./assets/icons/providers/pi.svg" alt="Pi" width="16" valign="middle" /> Pi</kbd></a> &nbsp;
  <a href="./docs/user/providers-muse.md"><kbd><img src="./assets/icons/providers/muse.svg" alt="Muse Code" width="16" valign="middle" /> Muse Code</kbd></a> &nbsp;
  <a href="./docs/user/providers-fx.md"><kbd><img src="./assets/icons/providers/fx.svg" alt="fx" width="16" valign="middle" /> fx</kbd></a> &nbsp;
  <a href="./docs/user/providers-acp.md"><kbd><img src="./assets/icons/providers/acp.svg" alt="ACP Registry" width="16" valign="middle" /> ACP Registry &amp; Local ACP</kbd></a>
</p>

> Through [ACP Registry](./docs/user/providers-acp.md), you can also install GitHub Copilot, Devin, Goose, Cline, Kimi, Qwen Code, and any other ACP-compatible agent directly from **Settings → Providers**.

---

## Install

### Desktop &amp; Mobile (Prebuilt Releases)

Download prebuilt packages from [**GitHub Releases**](https://github.com/redwolf2019/AgentVela/releases/latest):

| Surface          | Packages                                               | Notes                                                                 |
| ---------------- | ------------------------------------------------------ | --------------------------------------------------------------------- |
| **macOS**        | `AgentVela-<version>-arm64.dmg`                        | Apple Silicon desktop app (bundles the `agentvela` CLI)               |
| **Windows**      | `AgentVela-<version>-x64.exe`                          | NSIS installer with built-in WSL environment support                  |
| **Linux**        | `AgentVela-<version>-x86_64.AppImage`, `...-amd64.deb` | Run AppImage directly (`chmod +x`) or install `.deb` on Debian/Ubuntu |
| **Android**      | `AgentVela-<version>-android-arm64-v8a.apk`            | Signed APK with in-app updates via **Settings → About → Updates**     |
| **iOS / Mobile** | Build from source                                      | See [apps/mobile/README.md](./apps/mobile/README.md)                  |

### CLI &amp; Background Service (`agentvela`)

Install the standalone `agentvela` server and CLI (verifies `SHA256SUMS` against `release-manifest.json`):

```bash
# macOS & Linux
curl -fsSL https://raw.githubusercontent.com/redwolf2019/AgentVela/main/scripts/install.sh | sh
```

```powershell
# Windows (PowerShell)
irm https://raw.githubusercontent.com/redwolf2019/AgentVela/main/scripts/install.ps1 | iex
```

Common commands once installed (see [Install AgentVela](./docs/user/install.md) for full details):

```bash
agentvela                  # Start the server and open the web app
agentvela up               # Enable remote access and background service
agentvela service install  # Keep the host running in the background
agentvela relay link       # Connect this host to your self-hosted AgentVela Connect server
```

### Build from Source

Install [Vite+](https://viteplus.dev/guide/) (`vp` manages the pinned Node.js toolchain from `package.json`), then clone and run:

```bash
curl -fsSL https://vite.plus | bash
# Windows (PowerShell): irm https://vite.plus/ps1 | iex

git clone https://github.com/redwolf2019/AgentVela.git
cd AgentVela
vp i
vp run dev
```

_(On Windows, clone with `git clone -c core.longpaths=true https://github.com/redwolf2019/AgentVela.git`.)_

Open the pairing URL printed in the terminal to authenticate your browser session. Other development targets:

- **Desktop (Electron):** `vp run dev:desktop`
- **Share over Tailscale:** `vp run dev --share`
- **Local desktop installers:** `vp run dist:desktop:dmg`, `vp run dist:desktop:linux`, or `vp run dist:desktop:win` (see [development runbook](./docs/operations/00_development.md))

---

## Documentation

- [User Guide &amp; Feature Index](./docs/user/README.md)
- [Install AgentVela](./docs/user/install.md)
- [Remote Access](./docs/user/remote-access.md) · [AgentVela Connect Setup](./docs/operations/02_connect-setup.md)
- [ACP Providers](./docs/user/providers-acp.md) · [Permission Modes](./docs/user/permission-modes.md)
- [Source Control &amp; Worktrees](./docs/user/source-control.md) · [Outside Agents (MCP)](./docs/user/outside-agents.md)
- [Architecture Overview](./docs/internals/01_architecture.md) · [Development Runbook](./docs/operations/00_development.md)
- [Full Documentation Directory](./docs/README.md)

## Contributing

Contributions, bug reports, and ideas are welcome:

- Read [CONTRIBUTING.md](./CONTRIBUTING.md) for scope, PR conventions, and verification steps.
- Open bug reports or feature proposals in [GitHub Issues](https://github.com/redwolf2019/AgentVela/issues).
- Run `vp run check:changed` from a local checkout before opening a pull request.

## License

The source code in this repository is licensed under the [MIT License](./LICENSE).

## Acknowledgments

AgentVela is independently maintained, occasionally syncing selected upstream improvements as needed. It originated from the MIT-licensed open-source codebase of [T3 Code](https://github.com/pingdotgg/t3code).
