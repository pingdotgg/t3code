<p align="center">
  <img src="./assets/prod/t3-black-web-icon-192x192.png" width="80" height="80" alt="Moorage Next icon" />
</p>

<h1 align="center">Moorage Next</h1>

> **Moorage Next is an unofficial fork based on the T3 Code source code. It is not affiliated with, endorsed by, or maintained by T3 Tools, Inc.**

Moorage Next is a workbench for coding agents. It runs the agents on your own machine (Claude Code, Codex, OpenCode, Grok Build and others) and gives them one interface in the browser, the desktop app or the phone.

It tracks the upstream T3 Code project ([github.com/pingdotgg/t3code](https://github.com/pingdotgg/t3code)) closely and merges its updates. Moorage's own features (Work Items, Knowledge, Milestones) will be built on top of it here. [MOORAGE.md](./MOORAGE.md) explains how upstream is merged, where the fork's changes live and how the fork is installed.

## Build from source

Install [Vite+](https://viteplus.dev/guide/), then from the repository root:

```sh
vp i
vp run dev
```

The [development runbook](./docs/operations/00_development.md) covers dev servers, checks and builds. The [architecture overview](./docs/internals/01_architecture.md) explains how it works. The user guide in [docs/user](./docs/user/README.md) is upstream's and still uses upstream's name.

## License

The source code is licensed under the [MIT License](./LICENSE), which keeps T3 Tools Inc.'s copyright notice for the code this fork is based on.

The MIT License covers the source code only. The T3 Code name, wordmark, logos and icons belong to T3 Tools, Inc.; the app shows Moorage Next's own name and icon in their place. See [TRADEMARK.md](./TRADEMARK.md).
