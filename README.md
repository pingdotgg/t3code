<p align="center">
  <img src="./apps/web/public/truly-free-mark.svg" width="72" height="72" alt="Truly Free mark" />
</p>

<h1 align="center">TruHub</h1>

<p align="center">Truly Free's desktop app and server for running coding agents.</p>

> **TruHub is an unofficial fork based on the T3 Code source code. It is not affiliated with, endorsed by or maintained by T3 Tools, Inc.**
> T3 Code, T3 Connect and their logos are trademarks of T3 Tools, Inc. This repository uses its own names and marks; see [Trademarks](#trademarks).

TruHub runs the coding agents on your machine (Claude Code, Codex, OpenCode and other [ACP](./docs/user/providers-acp.md) agents) behind one fast interface. It adds Truly Free's own features on top of the upstream source: Messaging with teammates, bots, and sign-in through TruSphere. Its phone companion is **TruHub**.

## Install (Truly Free staff)

TruHub is built for use inside Truly Free. Releases are published on this repository's [Releases](https://github.com/Truly-Free-Inc/t3code/releases/latest) page; the macOS builds are signed and notarized by Truly Free.

| Platform              | Download                               |
| --------------------- | -------------------------------------- |
| macOS (Apple silicon) | `TruHub-<version>-arm64.dmg`           |
| macOS (Intel)         | `TruHub-<version>-x64.dmg`             |
| Linux                 | `TruHub-x86_64.AppImage` or the `.deb` |

Open the DMG and drag TruHub into Applications. Installed apps update themselves from published releases.

TruHub was called TruCode until December 2026. An installed TruCode app updates to TruHub in place and keeps its data; it may keep the file name `TruCode (Beta).app`. If you install the new DMG by hand, delete the old `TruCode (Beta).app` so only one copy remains.

TruHub keeps its own data in `~/.trucode`, uses the `trucode://` link scheme and the `trucode` command, and listens on port 4773 by default, so it runs beside an official T3 Code install without touching it. The desktop app can put the `trucode` command on your PATH from **Settings → App**.

To run it from source, follow the [development runbook](./docs/operations/00_development.md#first-checkout). Fork-specific behaviour, releases and the daily upstream sync are described in [docs/operations/06_trucode-fork.md](./docs/operations/06_trucode-fork.md).

## Sign in to an agent

TruHub needs one agent that is installed and signed in. For example, install [Claude Code](https://claude.com/product/claude-code) and run `claude auth login`, or install [Codex CLI](https://developers.openai.com/codex/cli) and run `codex login`. [Provider setup](./docs/user/install.md#providers) has the steps for each agent.

## Documentation

The user docs in [`docs/user/`](./docs/user/) come from upstream and still describe upstream's product in places.

- [Remote access from a phone or another machine](./docs/user/remote-access.md)
- [Permission modes](./docs/user/permission-modes.md)
- [Source control](./docs/user/source-control.md)
- [Connect outside agents over MCP](./docs/user/outside-agents.md)

## Upstream

TruHub merges [pingdotgg/t3code](https://github.com/pingdotgg/t3code) every day. Report problems with TruHub here, not upstream: upstream's maintainers do not support this fork.

## Trademarks

The MIT license covers the source code only. It grants no rights to T3 Tools, Inc.'s trademarks, including the T3 Code and T3 Connect names, the T3 wordmark, logos and app icons. This fork replaces them with its own: the product is TruHub, the phone app is TruHub, and the icon is the Truly Free mark. References to T3 Code in this repository are factual attribution. Upstream's policy is in [TRADEMARK.md](./TRADEMARK.md).

## License

The source code in this repository is licensed under the [MIT License](./LICENSE), as is the upstream T3 Code source it is based on.
