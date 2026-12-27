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

CabriCode has no published release yet, so run it from source for now.

### Run from source

You need Git and [Vite+](https://viteplus.dev/guide/), which installs the right Node version.

```bash
git clone https://github.com/ElCabrii/CabriCode.git
cd CabriCode
vp i
vp run dev
```

Open the pairing URL it prints. For the desktop app, use `vp run dev:desktop`. The [development runbook](./docs/operations/00_development.md) covers installers and mobile builds.

### Host CabriCode Cloud with Docker Compose

The cloud is optional. It adds accounts, organizations, issues, and access to your machines from anywhere.

```bash
cd deploy
cp .env.example .env    # then fill it in
docker compose up -d --build
```

This starts the database, the cloud, the web app, the administration dashboard, and Caddy for TLS. The [self-hosting guide](./docs/user/self-hosting.md) covers the DNS records, first administrator, single sign-on, your own reverse proxy, backups, and upgrades.

To build desktop and mobile apps that use your cloud, copy the root [`.env.example`](./.env.example) to `.env` and set its address before you build. On a machine without a browser, `cabricode connect` prints a code to approve on the cloud's `/device` page.

If you also publish mobile apps, links to threads open in them only after you replace the placeholders in [`apps/web/public/.well-known/`](./apps/web/public/.well-known) and rebuild the web app:

- `apple-app-site-association.json`: your Apple Team ID in place of `TEAMID0000`.
- `assetlinks.json`: the SHA-256 fingerprint of each Android signing certificate, in place of the zeros.

### Install a release

These need the first [GitHub release](https://github.com/ElCabrii/CabriCode/releases). Until then the scripts fail, because there is nothing to download.

Desktop installers for macOS, Windows, and Linux will be on the releases page. The scripts below install the `cabricode` command. Run `cabricode` to start the server and open the web app.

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

## Documentation

- [Self-hosting guide](./docs/user/self-hosting.md)
- [Architecture and API contracts](./TRD.md)
- [Fork maintenance and upstream syncs](./FORK.md)
- [Development runbook](./docs/operations/00_development.md)
- [All docs](./docs/README.md). Pages inherited from upstream may still describe T3 Code.

## License and trademarks

The source code in this repository is licensed under the [MIT License](./LICENSE).

"T3 Code", its wordmark, logos, and application icons are trademarks of T3 Tools, Inc. The MIT license does not cover them, and CabriCode uses its own name and artwork. See [TRADEMARK.md](./TRADEMARK.md) for the upstream policy.
