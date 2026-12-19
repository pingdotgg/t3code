# ThronNIL

**Your AI development workspace.** One focused interface for coding agents, projects, terminals, Git worktrees, and code review.

ThronNIL is an independent product built from the MIT-licensed source code of [T3 Code](https://github.com/pingdotgg/t3code). It is not affiliated with, endorsed by, or maintained by T3 Tools, Inc. All T3 names and marks remain the property of their respective owners.

## Product direction

ThronNIL keeps the fast, keyboard-first agent workflow while developing its own identity and product surface:

- A dark graphite workspace with crisp blue accents.
- A compact navigation rail and project/thread sidebar.
- Multi-agent coding sessions with terminal and browser tools.
- Git worktrees, diffs, and review workflows.
- A foundation for the wider ThronNIL workspace: Agents, Projects, Terminal, Code Review, Background Tasks, Library, Create, Games, LiveOps, and Market.

The wider PavelAI feature set is a product integration roadmap; entries are not represented as complete until their implementation is present and tested.

## Development

This repository is a pnpm workspace using Vite Plus.

Install dependencies with `pnpm install`, then start the development environment with `pnpm dev`.

Useful checks: `pnpm check`, `pnpm test`, and `pnpm build`.

See [the development runbook](./docs/operations/00_development.md), [architecture overview](./docs/internals/01_architecture.md), and [user documentation](./docs/README.md).

## License and attribution

The upstream source code is distributed under the MIT License; see [LICENSE](./LICENSE). This repository retains required third-party notices and upstream attribution. The ThronNIL name, wordmark, and visual assets are independent project branding and are not T3 trademarks.
