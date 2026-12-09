<p align="center">
  <img src="./assets/prod/t3-black-web-icon-192x192.png" width="80" height="80" alt="Refresh logo" />
</p>

<h1 align="center">Refresh</h1>

<p align="center">An open-source control plane for coding agents with an in-process plugin host.</p>

> **Unofficial Fork Notice:** Refresh is an **unofficial fork** based on the MIT-licensed [T3 Code](https://github.com/pingdotgg/t3code) source code. Refresh is **not affiliated with, sponsored by, endorsed by, or maintained by T3 Tools, Inc.** All T3 Code, T3 Connect, and T3 Tools trademarks, wordmarks, logos, and icons belong to T3 Tools, Inc.

Refresh runs the coding agents on your machine and gives them one fast interface, extended with Refresh's plugin host architecture.

It works with Claude Code, Codex, OpenCode, Grok Build, Antigravity, Kiro, Pi, Muse Code, fx, and any [ACP](./docs/user/providers-acp.md) agent.

## What you get

- **Your subscriptions.** Refresh does not resell tokens. It drives the agents you are already signed in to.
- **Every agent in one place.** Change models in the middle of a thread or switch providers on demand.
- **Desktop and web.** One server, consistent threads across desktop (`Refresh`, bundle ID `app.refresh-agents.desktop`, URL schemes `refresh://` and `refresh-dev://`) and web.
- **Extensible plugin host.** Install, enable, disable, and manage Refresh plugins via the `refresh plugin` CLI and UI.
- **Git built in.** Each thread can work in its own worktree. Review diffs, commit, push, and open pull requests directly.
- **Open source.** Licensed under the MIT License with full upstream attribution in [`LICENSE`](./LICENSE) and [`NOTICE`](./NOTICE).

## Command line

Run the `refresh` CLI to start the server, manage plugins, and open the web app:

```bash
refresh --help
```

## Development

Build and run from source following [docs/operations/00_development.md](./docs/operations/00_development.md) and [docs/internals/01_architecture.md](./docs/internals/01_architecture.md).

## Documentation

- [Install and first run](./docs/user/install.md)
- [Remote access from a phone or another machine](./docs/user/remote-access.md)
- [Permission modes](./docs/user/permission-modes.md)
- [Source control](./docs/user/source-control.md)
- [Connect outside agents over MCP](./docs/user/outside-agents.md)
- [FAQ](./docs/user/faq.md)

[All docs](./docs/README.md) has the full list.

## Attribution & License

Refresh is an unofficial fork derived from the [T3 Code](https://github.com/pingdotgg/t3code) source code and is not affiliated with, endorsed by, or maintained by T3 Tools, Inc. See [`NOTICE`](./NOTICE) and [`LICENSE`](./LICENSE).

### Upstream MIT License (Full Text)

```text
MIT License

Copyright (c) 2026 T3 Tools Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
