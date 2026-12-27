<p align="center">
  <img src="./assets/prod/t3-black-web-icon-192x192.png" width="80" height="80" alt="CabriCode logo" />
</p>

<h1 align="center">CabriCode</h1>

<p align="center">A self-hostable control plane for coding agents.</p>

<p align="center">
  <a href="https://github.com/ElCabrii/CabriCode/releases"><strong>Releases</strong></a> ·
  <a href="./docs/README.md">Docs</a> ·
  <a href="./FORK.md">Fork notes</a>
</p>

> CabriCode is an unofficial fork based on the MIT-licensed T3 Code source code, not affiliated with or endorsed by T3 Tools, Inc.

CabriCode runs the coding agents on your machine and gives them one fast interface. Start a thread at your desk, then approve the next step from your phone.

It works with Claude Code, Codex, OpenCode, Grok Build, Antigravity, Kiro, Pi, Muse Code, fx, GitHub Copilot, and any [ACP](./docs/user/providers-acp.md) agent. If an agent is set up on your computer, CabriCode can control it.

## What you get

- **Your subscriptions.** CabriCode does not resell tokens. It drives the agents you are already signed in to.
- **Every agent in one place.** Change models in the middle of a thread. Let Claude hand a task to Codex.
- **Desktop, web, and phone.** One server, and every client shows the same threads.
- **Your own cloud.** Accounts, organizations, and tunnels run on a CabriCode Cloud that you host. You can also connect over your local network or Tailscale.
- **Git built in.** Each thread can work in its own worktree. Review the diff, then commit, push, and open a pull request with one button.
- **Open.** The source code is MIT licensed.

## Install

### Desktop app

Download a build for macOS, Windows, or Linux from [Releases](https://github.com/ElCabrii/CabriCode/releases) when one is published, or [build from source](./docs/operations/00_development.md#first-checkout).

### Command line

This installs the `cabricode` command from the latest release. Run `cabricode` to start the server and open the web app.

```bash
curl -fsSL https://raw.githubusercontent.com/ElCabrii/CabriCode/main/scripts/install.sh | sh
```

On Windows, in PowerShell:

```powershell
irm https://raw.githubusercontent.com/ElCabrii/CabriCode/main/scripts/install.ps1 | iex
```

CabriCode keeps its data in `~/.cabricode`, so it can run next to an existing T3 Code install without touching it.

### Sign in to an agent

CabriCode needs one agent that is installed and signed in. For example, install [Claude Code](https://claude.com/product/claude-code) and run `claude auth login`, or install [Codex CLI](https://developers.openai.com/codex/cli) and run `codex login`. [Provider setup](./docs/user/install.md#providers) has the steps for each agent.

### CabriCode Cloud

The cloud is optional. To build clients against your own deployment, copy [`.env.example`](./.env.example) to `.env` and set its address. On a machine without a browser, `cabricode connect` prints a code to approve on the cloud's `/device` page.

## Documentation

- [Architecture and API contracts](./TRD.md)
- [Fork maintenance and upstream syncs](./FORK.md)
- [Development runbook](./docs/operations/00_development.md)
- [All docs](./docs/README.md). Pages inherited from upstream may still describe T3 Code.

## License and trademarks

The source code in this repository is licensed under the [MIT License](./LICENSE).

"T3 Code", its wordmark, logos, and application icons are trademarks of T3 Tools, Inc. The MIT license does not cover them, and CabriCode uses its own name and artwork. See [TRADEMARK.md](./TRADEMARK.md) for the upstream policy.
