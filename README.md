# Wrapper

The local-first desktop and web workspace for coding agents.

[Website](https://wrapper.run) · [Docs](./docs/README.md)

> **Notice:** Wrapper is an unofficial, independent project built on the MIT-licensed source code of T3 Code (`pingdotgg/t3code`). It is not affiliated with, endorsed by, or maintained by T3 Tools, Inc. See [TRADEMARK.md](./TRADEMARK.md).

## Overview

Wrapper runs coding agents on your machine and gives them one fast interface across desktop and web. It works with your existing agent CLIs and subscriptions (Claude Code, Codex, and ACP agents), supports isolated Git worktrees per thread, inline diff review, and optional WorkOS AuthKit sign-in.

## Development

Install [Vite+](https://viteplus.dev/guide/) (`vp` manages the pinned Node version from `package.json`):

```sh
curl -fsSL https://vite.plus | bash
```

Install dependencies and start a dev environment from the repository root:

```sh
vp i

# Web + server (browser preview)
vp run dev

# Live Electron desktop app
vp run dev:desktop
```

### Optional WorkOS AuthKit sign-in

By default, omitting `WRAPPER_WORKOS_CLIENT_ID` runs Wrapper in local-only mode without a sign-in gate. To enable WorkOS sign-in locally, copy `.env.example` to `.env.local` and set `WRAPPER_WORKOS_CLIENT_ID`.

### Building desktop artifacts

```sh
# Production desktop bundle
vp run build:desktop
vp run start:desktop

# Unsigned macOS DMG (written to release/)
vp run dist:desktop:dmg
```

See [docs/operations/00_development.md](./docs/operations/00_development.md) for full setup, testing, and platform build prerequisites.

## License

The source code in this repository is licensed under the [MIT License](./LICENSE).
