<p align="center">
  <img src="./assets/prod/t3-black-web-icon-192x192.png" width="80" height="80" alt="RA Code logo" />
</p>

<h1 align="center">RA Code (RiparianAi Code)</h1>

<p align="center">
  RiparianAi's fork of <a href="https://github.com/pingdotgg/t3code">T3 Code</a>, tailored to work seamlessly with <strong>PCB</strong> and the <strong>RiparianAi</strong> platform.
</p>

<p align="center">
  <a href="./RIPARIAN.md"><strong>Fork Guide</strong></a> ·
  <a href="./docs/README.md">Docs</a> ·
  <a href="https://github.com/RiparianDev/racode/releases">Releases</a>
</p>

**RA Code** (RiparianAi Code) is RiparianAi's maintained fork of the open-source [T3 Code](https://github.com/pingdotgg/t3code) control plane for coding agents, adapted to integrate tightly with **PCB** and RiparianAi's Cloud, On-Prem, and Air-Gapped deployments.

> **Upstream & Trademark Notice:** RA Code is an independent fork of [pingdotgg/t3code](https://github.com/pingdotgg/t3code) built on its MIT-licensed source code. It is developed by RiparianAi and is not affiliated with or endorsed by T3 Tools, Inc. See [TRADEMARK.md](./TRADEMARK.md) and [LICENSE](./LICENSE).

## What this fork adds on top of upstream T3 Code

- **PCB & RiparianAi integration.** Designed to work seamlessly alongside PCB and the companion `RiparianDev/RiparianAi-V2` control plane.
- **Cloud & On-Prem / Air-Gapped modes.** Supports both RiparianAi Cloud (`authMode: "clerk"`) and self-hosted / air-gapped On-Prem deployments (`authMode: "riparian"`) via runtime `/config.js` (`window.__RIPARIAN_CONFIG__`), RiparianAi local authentication, and private-network Go On-Prem Relay without external Clerk/Cloudflare/PlanetScale dependencies.
- **Customer-hosted installs & web container.** Ships a multi-arch Caddy web container (`docker/t3code-web.Dockerfile`) and customer-hosted desktop/CLI release artifacts.
- **Minimal upstream diff.** RiparianAi features and RA Code branding live in isolated adapter seams (`apps/web/src/riparian/`, `packages/shared/src/riparianBrand.ts`, `docker/`) so weekly merges from `pingdotgg/t3code` remain clean and low-conflict.

## Core capabilities (from upstream)

- **Bring your own subscriptions.** Drives Claude Code, Codex, OpenCode, Grok Build, Antigravity, Kiro, Pi, Muse Code, fx, and any [ACP](./docs/user/providers-acp.md) agent you are already signed in to.
- **Desktop, web, and mobile.** One server powers desktop, web, iOS, and Android clients.
- **Remote ready.** Connect over your local network, Tailscale, or RA Connect / RiparianAi On-Prem Relay.
- **Git worktrees built in.** Isolate threads in worktrees, review diffs, commit, push, and manage pull requests directly.

## Development & Fork Maintenance

Read [RIPARIAN.md](./RIPARIAN.md) alongside [AGENTS.md](./AGENTS.md) before making changes:

- Always push branches and open pull requests against `origin` (`RiparianDev/racode`), never `upstream` (`pingdotgg/t3code`).
- Weekly upstream merges from `pingdotgg/t3code` are managed via `.github/workflows/sync-upstream.yml` and AI-assisted merge reviews.
- Build the web container locally:

```bash
docker build -f docker/t3code-web.Dockerfile -t riparian/t3code-web:dev .
```

- See [docs/operations/00_development.md](./docs/operations/00_development.md) for local monorepo setup and [docs/README.md](./docs/README.md) for the full documentation index.

## License

Source code is licensed under the [MIT License](./LICENSE). RiparianAi / RA Code brand marks and assets belong to RiparianAi; T3 Code trademarks belong to T3 Tools, Inc. (see [TRADEMARK.md](./TRADEMARK.md)).
