# Changelog

All notable changes to **mncode** are documented in this file.

## [0.1.14-pr.16076.35] - 2026-11-29

### mncode Bots

- **Full-stack persistent workspace bots** across Web, Desktop (Electron), Mobile (iOS & Android), Server, MCP (`BotsToolkit`), and shared `@t3tools/client-runtime/state/bots`:
  - **Hatch Bot (`@hatch`)**: built-in bot designer with standing read-only healthchecks (`friction-scan`, `waste-audit`) running in `approval-required`/`plan` mode, explicit user approval gate before creation, and zero-escalation factory grant lattice.
  - **Routines**: interval, fixed-time (preserving weekday schedules), one-shot, and signed webhook triggers backed by `ScheduledTaskService`, silent no-update suppression, one-click test runs, and per-bot hourly autonomous run caps (`maxAutonomousRunsPerHour`).
  - **Playbooks**: reusable Markdown playbooks (`playbooks/<slug>.md`) with SHA-256 optimistic concurrency and one-click "Run now" thread launches.
  - **Memory**: server-jailed, symlink-safe Markdown memory (`IDENTITY.md`, `MEMORY.md`, `topics/*`, 4 KB active rollover with 64 KB archive cap, 12 KB surrogate-safe prompt context budget, atomic writes, drift detection, and secret redaction).
  - **Multi-project scope & nested threads**: assign multiple projects per bot and organize bot-spawned threads hierarchically underneath each bot's main thread.
  - **`@mentions` & loop-safe handoffs**: `@bot` autocomplete across Web and Mobile composers, cycle-safe & depth-bounded (`<= 4`) bot-to-bot handoffs, and coalesced multi-hop completion notifications.
  - **Bot Mode**: capability-gated Bot Mode sidebar (`Mod+Shift+B` on Web/Desktop, native `bots` tab on iOS & Android) that filters bot-owned threads out of Projects Mode and preserves every reverse state (Archive/Restore, Pause/Resume, Disconnect, Cancel).
  - **Connected apps**: per-bot catalog & Streamable HTTP MCP endpoint configuration backed by `ServerSecretStore` with write-only secret inputs and automatic secret clearing on URL change.
  - **Isolated `mncode_migrations` SQLite ledger**: dedicated fork migration table (`Mncode001_Bots`, `Mncode002_PerfIndexes`) keeping upstream `effect_sql_migrations` IDs collision-free.

### mncode Mobile, Desktop & Web Rebrand

- Unified `mncode` branding across Web, Electron Desktop, and Expo React Native Mobile (`mncode://` deep links alongside `t3code://` pairing compatibility).
- Disabled upstream Expo OTA update feeds on fork builds unless explicitly opted in.
- Updated `README.md` with clear unofficial fork attribution compliant with `TRADEMARK.md`.

### Explicit State Machines & Formal Verification

- Extracted and formally verified explicit finite state machines across server (`RunStateMachine`, `WorkflowStateMachine`, `ScheduledTaskStateMachine`, `TrainingJobStateMachine`, `InferenceServerStateMachine`), client-runtime (`ConnectionStateMachine`, `SyncStateMachine`), and Bots (`BotStateMachines`: lifecycle, handoffs, inbox, live activity).
- Added a zero-dependency property-based & BFS model-checking toolkit plus historical-bug regression property suites, catching and fixing real transition/invariant bugs.

### Performance, CI, Cloudflare, Modern Web & Electron

- **Server & Client performance**: `51.4×` faster `WorkflowEngine` wait/signal fanout, `47.0×` faster sidebar ancestor resolution, `2.95×` faster projection fold, SQLite `PRAGMA` tuning + 7 partial/composite indexes (`Mncode002_PerfIndexes`), aggregated SQL hydration + 150 ms debounced shared snapshots on `bots.subscribe`, and cached `identityDrift`.
- **Electron & Modern Web**: collapsed Electron startup synchronous IPCs from `9 -> 1`, adopted Chrome Modern Web Guidance patterns (`[content-visibility:auto]`, zero continuous animations), and fixed 3 CJK IME Enter-handling bugs.
- **CI & Cloudflare**: unblocked fork CI workflows with path filtering, concurrency cancellation, and shared pnpm/Vite+ caching; optimized Cloudflare Workers / Durable Objects / D1 / R2 in `infra/task-cache` and `infra/relay`.

### Full-Layer Security Audit & Fixes (25/25 Resolved)

- **Baseline (`F-01..F-07`)**: hardened `InferenceDiscovery` DNS + IP-pinned SSRF/IMDS checks, locked down mobile `McpAppWebView` origin whitelist & navigation policy, restricted `openExternalUrl` / Android subscription URLs to safe schemes, fixed `relay-preview-cleanup.yml` workflow injection, and enforced `[AuthSettingsWriteScope, AuthProvidersManageScope]` on `bots.connectedApps.configure`.
- **Bots Backend (`B-01..B-08`)**: confined Hatch healthchecks to `approval-required`/`plan`, blocked routine/handoff origin laundering & cross-bot tampering across `BotsToolkit`, enforced `canCreateBots` & server-derived handoff lineage/depth/cycle/rate-limit invariants, switched `bot_routine_no_update` to `actsAsCaller`, added SSRF/cleartext/credential-in-URL checks & query stripping in `BotConnectedAppsService`, redacted inbox summaries & bounded `BotEventRouter` caches, capped memory file size/counts/SQL limits with `memoryRoot` symlink containment, and added trust-boundary prompt delimiters & routine ownership checks.
- **Mobile Bots (`M-01..M-05`)**: added `AppBar` headers/Close actions for Android & iOS modals, guarded deep-link params against malformed IDs, fixed conflict reload / delete pop / `fixed_time.weekdays` preservation / settings sync, fixed double-counted attention badge, and cleaned unused exports.
- **Web Bots (`W-01..W-05`)**: hardened `BotConnectedAppsTab` URL/secret UX, synced `BotMemoryTab` conflict reload & `BotRoutinesTab` `weekdays` + `autoComplete="off"`, validated avatar hex colors, fixed double-counted attention counts, and verified 100% React Compiler coverage (0 bailouts).
