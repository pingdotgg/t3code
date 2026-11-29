<p align="center">
  <img src="./assets/prod/t3-black-web-icon-192x192.png" width="80" height="80" alt="HYR Code logo" />
</p>

<h1 align="center">HYR Code</h1>

<p align="center">An unofficial fork of T3 Code, maintained by HYRMedia.</p>

<p align="center">
  <a href="https://github.com/HYRMedia-LLC/t3code/releases"><strong>Releases</strong></a> ·
  <a href="./docs/README.md">Docs</a>
</p>

> HYR Code is an unofficial fork based on the [T3 Code](https://github.com/pingdotgg/t3code) source code. It is not affiliated with, endorsed by, or maintained by T3 Tools, Inc.

## What this fork is

HYR Code is [T3 Code](https://github.com/pingdotgg/t3code) with a small set of changes on top. This page calls T3 Code "upstream". Upstream is a GUI for coding agents such as Claude Code, Codex, Cursor, and OpenCode. It runs the agents that are installed on your machine. All features of HYR Code come from upstream, except the changes in the next section.

## What is different from upstream

- **Name and branding.** The product name is HYR Code, with its own icons. Some text keeps the T3 Code name: text that names upstream or T3 Connect, and profile and folder names that old installs wrote.
- **LiteLLM.** Claude, Codex, and OpenCode can run through a [LiteLLM](https://docs.litellm.ai) gateway. The Usage page shows gateway spend, thread costs, key budgets, and cost by request tag. See [LiteLLM setup](./docs/user/providers-litellm.md).
- **Hardened build.** Each release applies [`hardened.patch`](./.github/hardened/hardened.patch) before the build. The patch:
  - turns off telemetry: product events, identity file reads, and relay traces.
  - turns off the T3 Connect relay, T3 Connect tunnels, and guest share links.
  - stops the model manifest fetch from upstream. HYR Code uses its bundled model list.
  - keeps LAN and Tailscale remote access. They stay off until you turn them on in Settings.
  - gives HYR Code its own bundle ID, Electron profile, and data folder, `~/.t3-hyr`. HYR Code does not share state with T3 Code or T3 Code Nightly.

## How the fork follows upstream

- A workflow merges upstream `main` into this fork every hour.
- A coding agent resolves merge conflicts and runs the fork tests.
- The merge goes to `main` only when CI passes. When CI fails, the merge stays in a pull request, and the agent tries to repair it.
- After a sync, a workflow builds, signs, notarizes, and publishes a new release. It publishes at most one release in six hours.
- Installed copies get updates from this repository's [Releases](https://github.com/HYRMedia-LLC/t3code/releases), not from upstream.

## Install

- Download a Hardened build from [Releases](https://github.com/HYRMedia-LLC/t3code/releases). Hardened builds are for macOS on Apple silicon.
- For other platforms, build from source with the [development runbook](./docs/operations/00_development.md#first-checkout).

HYR Code needs one coding agent that is installed and signed in. For example, install [Claude Code](https://claude.com/product/claude-code) and run `claude auth login`, or install [Codex CLI](https://developers.openai.com/codex/cli) and run `codex login`. [Provider setup](./docs/user/install.md#providers) has the steps for each agent.

## Documentation

Most documentation comes from upstream. Some pages describe features that the Hardened build turns off, for example T3 Connect and guest links.

- [Install and first run](./docs/user/install.md)
- [LiteLLM](./docs/user/providers-litellm.md)
- [Remote access from a phone or another machine](./docs/user/remote-access.md)
- [Permission modes](./docs/user/permission-modes.md)
- [Source control](./docs/user/source-control.md)
- [FAQ](./docs/user/faq.md)

[All docs](./docs/README.md) has the full list.

## Issues and contributions

- Report problems with LiteLLM, the Hardened build, or the HYR Code branding in [this repository](https://github.com/HYRMedia-LLC/t3code/issues).
- Report problems that also occur in T3 Code to [upstream](https://github.com/pingdotgg/t3code). Read upstream's [CONTRIBUTING.md](./CONTRIBUTING.md) first.
- The [architecture overview](./docs/internals/01_architecture.md) explains how the code works.

## Credits

HYR Code is built on [T3 Code](https://github.com/pingdotgg/t3code) by T3 Tools, Inc. and its contributors. Almost all of the code in this repository is their work.

## License

The source code in this repository is licensed under the [MIT License](./LICENSE). Third-party notices are in [`third-party-licenses/`](./third-party-licenses/).

## Unofficial fork

HYR Code is an unofficial fork based on the [T3 Code](https://github.com/pingdotgg/t3code) source code. It is not affiliated with, endorsed by, or maintained by T3 Tools, Inc. "T3 Code", "T3 Connect", and the T3 logos are trademarks of T3 Tools, Inc. See [TRADEMARK.md](./TRADEMARK.md).
