<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./branding/l3/l3-wordmark-dark.svg">
  <img src="./branding/l3/l3-wordmark.svg" alt="L3 Code" width="240">
</picture>

L3 Code is an open-source desktop, web, and mobile interface for coding agents. Run agents such as Codex, Claude Code, and OpenCode on your own machine and use your existing provider credentials.

L3 Code is an unofficial fork based on the T3 Code source code. It is not affiliated with, endorsed by, or sponsored by T3 Tools, Inc. See [NOTICE](./NOTICE).

## Install

Download the desktop app from [GitHub Releases](https://github.com/luinbytes/l3code/releases).

- **Linux:** Run the AppImage. It updates in place from the fork's GitHub releases.
- **macOS:** Download and install the unsigned DMG manually. Repeat for updates.

Connect through localhost, your LAN, Tailscale, or desktop-managed SSH. L3 Code requires no L3 account and runs no hosted service. Pair a source-built mobile app by scanning a one-time LAN or Tailscale QR code from the host. See [remote access](./docs/user/remote-access.md).

## Build from source

Install [Vite+](https://viteplus.dev/) and use the pinned Node and pnpm versions from the repository.

```sh
git clone https://github.com/luinbytes/l3code.git
cd l3code
vp i
vp run build:desktop
```

See the [development runbook](./docs/operations/00_development.md#desktop-artifacts) for platform prerequisites and commands to package the desktop build. See the [installation guide](./docs/user/install.md#existing-data) for first-launch data choices.

[User guide](./docs/user/README.md) · [Contributing](./CONTRIBUTING.md) · [MIT License](./LICENSE)
