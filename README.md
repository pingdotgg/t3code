<p align="center">
  <img src="./fork/branding/web-192.png" width="80" height="80" alt="J4 Code icon" />
</p>

<h1 align="center">J4 Code</h1>

<p align="center">One interface for the coding agents on your machine.</p>

> [!IMPORTANT]
> **J4 Code is an unofficial fork** based on the [T3 Code](https://github.com/pingdotgg/t3code) source code. It is not affiliated with, endorsed by, or maintained by T3 Tools, Inc. For the official product, go to [t3.codes](https://t3.codes).

<p align="center">
  <a href="https://github.com/DIGIMONDO-GmbH/j4code/releases/latest"><strong>Download</strong></a> ·
  <a href="./docs/README.md">Docs</a> ·
  <a href="./.github/CONTRIBUTING.md">Contributing</a>
</p>

<p align="center">
  <img src="./fork/branding/readme-hero.webp" width="100%" alt="J4 Code showing a finished pipeline run: the coordinator sums up the Implement, Review and Test steps, which are listed as completed beside it" />
</p>

J4 Code runs the coding agents on your machine and gives them one interface on desktop, web and phone. It works with Claude Code, Codex, OpenCode, Grok Build, Antigravity, Kiro, Pi, Muse Code, fx, and any [ACP](./docs/user/providers-acp.md) agent, using the subscriptions you are already signed in to.

DIGIMONDO GmbH maintains it. Upstream is merged in every week.

## What the fork changes

- **Pipelines.** Chain agent steps into a repeatable run, for example implement, review, test.
- **Issue trackers.** Linear projects and milestones, self-hosted Jira Data Center, and starting a chat or a pipeline from any tracker's issue.
- **Multi-repo projects.** One project can span several repositories.
- **Host capacity.** New turns wait in a queue while the machine has no headroom.
- **HTML full screen.** A chat link to an `.html` file opens full screen.
- **No telemetry.** No product analytics, tracing or crash reports leave the app.
- **No hosted relay.** Builds ship without upstream's tunnel service. Connect remote devices over your local network or Tailscale, or set a public URL and optionally a tunnel helper: see [Expose this host](./docs/user/expose-host.md).

## Install

Every [release](https://github.com/DIGIMONDO-GmbH/j4code/releases/latest) has builds for macOS (Apple Silicon), Linux, headless Linux servers, Android and iOS, and its notes give the steps for each, including how each one updates.

J4 Code needs one agent that is installed and signed in. For example, install [Claude Code](https://claude.com/product/claude-code) and run `claude auth login`, or install [Codex CLI](https://developers.openai.com/codex/cli) and run `codex login`.

## Documentation

The [docs](./docs/README.md) come from upstream and are merged with it, so they say "T3 Code" where the app says "J4 Code". Their install pages describe upstream's own downloads; for J4 Code use the release notes instead.

- [Remote access from a phone or another machine](./docs/user/remote-access.md)
- [Expose this host to the internet](./docs/user/expose-host.md)
- [Permission modes](./docs/user/permission-modes.md)
- [Source control and issue trackers](./docs/user/source-control.md)
- [Pipelines](./docs/user/pipelines.md)
- [Connect outside agents over MCP](./docs/user/outside-agents.md)

## Contributing

Pull requests go into `main` of this repository, never upstream. Read [Contributing to J4 Code](./.github/CONTRIBUTING.md) first. [`fork/README.md`](./fork/README.md) explains the weekly upstream merge and how releases are built and rebranded.

Problems with J4 Code belong in this repository. Please don't report them to upstream.

## License and trademarks

The source code is licensed under the [MIT License](./LICENSE).

That license does not cover T3 Tools, Inc.'s trademarks. "T3 Code", "T3 Tools", the T3 wordmark, logos and application icons belong to T3 Tools, Inc.; see upstream's [TRADEMARK.md](./TRADEMARK.md). The T3 brand files are still in this source tree because it tracks upstream. J4 Code's releases replace them with its own name and icons at build time and fail the build if a T3 mark would ship.

If you fork J4 Code and publish it, use your own name and icons for it as well.
