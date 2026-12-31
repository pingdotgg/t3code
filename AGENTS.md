# T3 Code

This fork runs coding agents through a shared server on local and remote
clients. Check `origin` before using a forge and keep fork changes covered
by [the patch ledger](.fork-kit.toml).

- Protect the developer's running instance. Never start a server against,
  modify or clean live T3 data. Never kill processes by pattern. Use a PID
  you captured or verify port ownership and working directory first. Bound
  expensive scripts. Keep development single-origin and leave Vite HTTP
  and WebSocket origins unset.
- Before implementation read [the area guide](docs/skill/areas.md) and
  its matching references. Keep orchestration pure, provider behavior in
  adapters, wire types in contracts and shared client logic in client-runtime.
  Treat vendored references as read-only.
- Before setup, testing or a push read [development and checks](docs/skill/development.md).
  Run `vp run check:changed` before pushing. Leave repo-wide suites to CI
  unless asked. For model-facing changes read [evals](evals/README.md) first.
- Check [surface parity](docs/skill/surfaces.md) for all changes. For UI
  work read the [web and desktop](docs/skill/test-t3-app/README.md) or
  [mobile](docs/skill/test-t3-mobile/README.md) procedure and the
  [Nitro references](docs/skill/nitro.md) when applicable.
- For evidence use [feature clips](docs/skill/record-feature-clip/README.md)
  or [launch videos](docs/skill/launch-video/README.md). For external
  submissions read [triage](docs/skill/contribution-triage/README.md).
- Read [delivery and documentation](docs/skill/delivery.md) before publishing.
  Open PRs only when explicitly asked. Never commit research, scratch data
  or PR-only assets. Raise conflicts with these rules for human sign-off.
