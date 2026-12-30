# Dum-E roadmap

What we want to do next, in order. Each item gets its own detailed plan when we start it.

## 1. Rename to Dum-E (next)

Rename the app, CLI, background service, packages, data folder, GitHub repo and local folder.
Detailed plan: [rename to Dum-E](docs/superpowers/plans/2026-12-30-rename-to-dum-e.md).

## 2. Branding

Replace the placeholder icon and wordmark from the rename with a real logo and brand details.
Restore the macOS 26 icon catalog (`Assets.car`), which needs Icon Composer and Xcode.

## 3. Rust server

**Status:** on hold. Do not start it until asked.

**Scope:** a smaller Rust server that covers only the behaviour we use. It is not a line-by-line port.
It includes the server, CLI, background service and provider adapters. The web app stays TypeScript
and the desktop app stays on Electron.

**Approach:** build it beside the TypeScript server, speaking the same WebSocket protocol, and switch
once it covers daily use. Do not run a half-Rust, half-Node server: both would write to one database
that relies on single-transaction commits. It starts with a clean schema and no data migration.

### First slice

The existing web app, one Codex thread, and saved history that survives a restart.

Continue only if the slice:

- [ ] stays under 100 MB of memory with 10 threads open
- [ ] starts in under 200 ms
- [ ] works with the web app unchanged

If it misses any of these, stop, stay on TypeScript, and reduce the current server's memory instead.

### Baseline

TypeScript server, measured on 2026-12-30 on a 16 GB Mac. One `--quick` run of
`scripts/metrics/server/server-metrics.ts` per scenario, so treat small differences as noise.

| Scenario           | Server memory |
| ------------------ | ------------- |
| At rest            | 371 MB        |
| 10 threads open    | 412 MB        |
| 20 threads working | 426 MB        |
| Highest peak seen  | 721 MB        |

Time until ready: 1.5 s.

Estimates, not measurements:

- Rust should save about 300 MB. Agent processes (117-236 MB each for `claude`) and Electron do not shrink.
- A full port would be 330k-480k lines of Rust. The smaller scope targets 100k-150k.

### Still to decide

- Which features to keep. Candidates to drop: workflows, scheduled tasks, peer, milestones, HTML
  render, MCP apps, the server-side browser and WSL support.
- Rust libraries, and whether Rust or TypeScript owns the protocol definitions.
- Provider order after Codex, and how to run Claude without its JavaScript SDK.
- The test for switching over.

## Later

- Move suitable native desktop helpers to Rust while keeping Electron.
