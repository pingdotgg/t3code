# mTalk

A personal, local-first, zero-telemetry fork of [T3 Code](https://github.com/pingdotgg/t3code).

- **Fork:** `https://github.com/markwai/mTalk` (`origin`)
- **Upstream:** `https://github.com/pingdotgg/t3code` (`upstream`)

## Goals

1. **Private & local-first:** Zero analytics/telemetry, no Clerk auth, and no T3 Connect cloud relay. Remote access runs directly over LAN, Tailscale HTTPS, or SSH.
2. **Clean identity & side-by-side isolation:** Scrubbed of T3 branding (`mTalk`, `com.markwai.mtalk`, `mtalk://`, CLI `mtalk`, port `4773`, state dir `~/.mtalk`) so it runs alongside `~/.t3` without touching it, while preserving peer-link wire compatibility and selective migration of live T3 threads.
3. **Fleet-ready & self-deployable:** Repeatable 1-command installs across your Mac fleet and self-signed iOS devices (`update:mac`, `update:ios`), with cross-Mac workflows (fleet search, repo catalog, clone-on-demand) owned locally.
4. **A graphical fleet manager:** The fleet is managed from the app, on any Mac or iOS device: see every Mac, what it is running, and which Mac owns each fleet-wide job, and change that with a click instead of editing config files. Usage limits are the first job to move in (one Mac is the usage host and every device shows its reading); other one-Mac jobs follow. _(In progress: see [docs/mtalk/README.md](docs/mtalk/README.md).)_
5. **CLI-first, remotely maintainable providers:** Prefer globally installed CLIs on `PATH` (e.g. `agy`, Codex, Claude) over opaque app-managed runtimes, paired with reusable inline terminals across the UI.
6. **Low-friction upstream syncing:** Track `upstream/main` cleanly by keeping mTalk additions isolated in fork-only `*/mtalk/` directories and guarded by `check:mtalk` + `sync:upstream`.
7. **Public-repo hygiene:** Never commit personal machine names, private paths, or account/project IDs.
8. **On-device dictation on iPhone:** Parakeet v3 runs on the phone itself (FluidAudio / Core ML) after a one-time download, so dictation works without a Mac or a connection, including on iOS 18–25; the mic stays in every text box and explains when voice can't be used.

## Fork Invariants

Enforced automatically by `vp run check:mtalk`:

- **No telemetry:** No PostHog (`ingest.t3.codes`, `phc_*`), Axiom/OTLP (`api.axiom.co`), `expo-observe`, or Vite+ remote task cache. _(Local host CPU/RAM metrics in `resourceTelemetry/` stay local-only.)_
- **No cloud auth/relay:** No `@clerk/*`, `infra/relay`, `relay.t3.codes`, or `apps/marketing`.
- **Isolated identity & wire compat:** `mTalk` / `com.markwai.mtalk` / `mtalk://` / port `4773` / `~/.mtalk`, while keeping `t3code-peer-link` wire IDs intact.

## Project Docs & Workstreams

Design docs, trade-off analyses, and decisions for mTalk workstreams live in [docs/mtalk/README.md](docs/mtalk/README.md) (`docs/mtalk/<workstream>/`), kept separate from upstream docs (`docs/internals/`, `docs/operations/`, `docs/user/`) to avoid merge conflicts.

## Common Commands

```sh
vp i                      # Install dependencies
vp run dev                # Run local server + web UI
vp run update:mac         # Build & install /Applications/mTalk.app
vp run update:ios         # Build, sign & install on paired iPhone
vp run migrate:t3         # Read-only sync of live unsettled threads from ~/.t3
vp run check:mtalk        # Verify all fork invariants
vp run sync:upstream      # Merge upstream/main + run strip & invariant checks
```

## License

MIT License (unofficial personal fork derived from the MIT-licensed source code of T3 Code, with T3 trademarks, logos, and cloud services removed).
