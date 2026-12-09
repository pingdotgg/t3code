<p align="center">
  <img src="./assets/prod/t3-black-web-icon-192x192.png" width="80" height="80" alt="Context Agent logo" />
</p>

<h1 align="center">Context Agent</h1>

<p align="center">An unofficial fork of T3 Code, the open-source control plane for coding agents.</p>

<p align="center">
  <a href="https://github.com/CreeJee/context-generactive-t3code/releases"><strong>Download</strong></a> ·
  <a href="./docs/README.md">Docs</a>
</p>

> [!NOTE]
> Context Agent is an unofficial fork of [T3 Code](https://github.com/pingdotgg/t3code). It is not affiliated with or endorsed by T3 Tools, Inc. Report problems with this fork here, not to the T3 Code project.

Context Agent runs the coding agents on your machine and gives them one fast interface.

It works with Claude Code, Codex, OpenCode, Grok Build, Antigravity, Kiro, Pi, Muse Code, fx, and any [ACP](./docs/user/providers-acp.md) agent. If an agent is set up on your computer, Context Agent can control it.

## What you get

- **Your subscriptions.** Context Agent does not resell tokens. It drives the agents you are already signed in to.
- **Every agent in one place.** Change models in the middle of a thread. Let Claude hand a task to Codex.
- **Desktop and web.** One server, and every client shows the same threads.
- **Remote ready.** Run agents on any machine. Connect over your local network, Tailscale, or [T3 Connect](./docs/user/remote-access.md).
- **Git built in.** Each thread can work in its own worktree. Review the diff, then commit, push, and open a pull request with one button.

## Install

### Desktop app

Download Context Agent for macOS, Windows, or Linux from [Releases](https://github.com/CreeJee/context-generactive-t3code/releases). The package managers and app stores that carry T3 Code install the official app, not this fork.

### Command line

This installs the `ca-desktop` command. Run it at a terminal and the installer also sets Context Agent up as a background service that starts when you sign in, then opens it in your browser once the server answers.

```bash
curl -fsSL https://raw.githubusercontent.com/CreeJee/context-generactive-t3code/main/scripts/install.sh | sh
```

On Windows, in PowerShell:

```powershell
irm https://raw.githubusercontent.com/CreeJee/context-generactive-t3code/main/scripts/install.ps1 | iex
```

Check the service with `ca-desktop service status` and remove it with `ca-desktop service uninstall`. Piped or non-interactive runs only install the command; run `ca-desktop service install` yourself for the background setup.

### Sign in to an agent

Context Agent needs one agent that is installed and signed in. For example, install [Claude Code](https://claude.com/product/claude-code) and run `claude auth login`, or install [Codex CLI](https://developers.openai.com/codex/cli) and run `codex login`.

[Provider setup](./docs/user/install.md#providers) has the steps for each agent. [Install Context Agent](./docs/user/install.md) covers nightly builds, Intel Macs, and WSL.

## Documentation

- [Install and first run](./docs/user/install.md)
- [Remote access from another machine](./docs/user/remote-access.md)
- [Permission modes](./docs/user/permission-modes.md)
- [Source control](./docs/user/source-control.md)
- [Connect outside agents over MCP](./docs/user/outside-agents.md)
- [FAQ](./docs/user/faq.md)

[All docs](./docs/README.md) has the full list.

## Contributing

- Report bugs in [Issues](https://github.com/CreeJee/context-generactive-t3code/issues) and suggest ideas in [Discussions](https://github.com/CreeJee/context-generactive-t3code/discussions/categories/ideas).
- Build from source with the [development runbook](./docs/operations/00_development.md#first-checkout). The [architecture overview](./docs/internals/01_architecture.md) explains how it works.

## License

The source code in this repository is licensed under the [MIT License](./LICENSE).

## Trademarks

T3 Code and its name, wordmark, logos, and application icons are trademarks of T3 Tools, Inc. Context Agent uses its own name and icon, and the MIT license applies only to the source code. See [TRADEMARK.md](./TRADEMARK.md) for T3 Tools' trademark and branding policy, which also applies to forks of this repository.
