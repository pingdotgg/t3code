<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/brand/logo/dum-e-logo-on-pine.svg" />
    <img alt="Dum-E" src="./assets/brand/logo/dum-e-logo-on-light.svg" width="320" />
  </picture>
</h1>

<p align="center"><strong>Smart agents. Dumb simple.</strong></p>

<p align="center">A personal control plane for coding agents.</p>

Dum-E is an unofficial, slimmed-down personal fork of [T3 Code](https://github.com/pingdotgg/t3code). It is not affiliated with or endorsed by T3 Tools, Inc.

It runs the coding agents on your machine, or on a Linux server you own, and gives them one interface in the browser and on the desktop.

## What it keeps

- **Agents:** Claude, Codex, OpenCode and Antigravity, plus any [ACP](./docs/user/providers-acp.md) agent, with usage and limits for each.
- **Apps:** the web app, and desktop apps for macOS, Windows and Linux.
- **Remote:** connect to another machine over [Tailscale or SSH](./docs/user/remote-access.md).
- **Work:** threads, worktrees, terminal, diffs, GitHub pull requests and issues, a built-in browser, scheduled tasks and workflows.

It has no mobile apps, no hosted relay, no accounts of its own and no telemetry.

## Start

- [Install](./docs/user/install.md)
- [Run agents on a Linux server](./docs/user/remote-access.md)
- [Develop](./docs/operations/00_development.md) · [Release](./docs/operations/03_release.md) · [All docs](./docs/README.md) · [Roadmap](./PLAN.md)

## License

The source code is licensed under the [MIT License](./LICENSE). T3 Code's name, logos and icons belong to T3 Tools, Inc. and are not covered by it; see [TRADEMARK.md](./TRADEMARK.md).
