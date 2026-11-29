# Changelog

All notable changes to **mncode** are documented in this file.

## [0.1.13-pr.16076.35] - 2026-11-29

### mncode Bots

- **Persistent workspace bots** across Web, Desktop (Electron), Mobile (iOS & Android), Server, MCP (`BotsToolkit`), and shared `@t3tools/client-runtime/state/bots`:
  - **Hatch Bot (`@hatch`)**: built-in bot designer with standing read-only healthchecks (`friction-scan`, `waste-audit`) in `approval-required`/`plan` mode, explicit user approval gate before creation, and least-privilege factory grant policy.
  - **Routines**: interval, fixed-time (preserving weekday schedules), one-shot, and signed webhook triggers backed by `ScheduledTaskService`; scheduled firings link their threads as `routine` before the first turn, inject runtime `IDENTITY.md`/`MEMORY.md` and live playbook content, enforce per-bot hourly autonomous run caps (`maxAutonomousRunsPerHour`), and support silent no-update runs and one-click test runs.
  - **Playbooks**: reusable Markdown playbooks (`playbooks/<slug>.md`) with SHA-256 optimistic concurrency, live loading on routine runs, and one-click "Run now" thread launches.
  - **Memory**: server-jailed, symlink-safe Markdown memory (`IDENTITY.md`, `MEMORY.md`, `topics/*`, active rollover, bounded prompt context budget, atomic writes, drift detection, and secret redaction).
  - **Multi-project scope & nested threads**: assign multiple projects per bot (requiring an explicit project rather than inventing thread IDs) and organize bot-spawned threads underneath each bot in Bot Mode while filtering active bot-owned threads out of Projects Mode.
  - **`@mentions` & loop-safe handoffs**: `@bot` autocomplete across Web and Mobile composers, server-side `@handle` extraction on user messages, target bot thread launch on handoff creation, cycle-safe & depth-bounded (`<= 4`) bot-to-bot handoffs, and completion notifications.
  - **Bot Mode**: capability-gated Bot Mode sidebar (`sidebar.toggleBotMode` keybinding, default `Mod+Shift+B`, on Web/Desktop; native `bots` tab on iOS & Android) with live `BotSummary`-driven tab refresh, single `bots.subscribe` stream per environment, and reverse states (Archive/Restore, Pause/Resume, Disconnect, Cancel).
  - **Connected apps (catalog & config)**: per-bot catalog and Streamable HTTP MCP endpoint configuration backed by `ServerSecretStore` with write-only secret inputs, URL/SSRF validation, and automatic secret clearing on URL change. Runtime MCP injection into provider sessions is not yet wired.
  - **Isolated `mncode_migrations` SQLite ledger**: shared fork migration table `(migration_id, name, applied_at)` reserving ID `1` for `AgentControlPlane` and registering `Mncode002_Bots` (ID `2`) and `Mncode003_PerfIndexes` (ID `3`), keeping upstream `effect_sql_migrations` IDs collision-free and failing loudly if two fork branches claim the same ID with different names.

### mncode Mobile, Desktop & Web Rebrand

- Unified `mncode` display branding across Web, Desktop UI, and Expo React Native Mobile (`mncode://` deep links alongside `t3code://` pairing compatibility).
- Kept Electron's `T3 Code (Beta)` runtime product name and existing iOS `keychain-access-groups` first so existing local installs preserve safe-storage decryption, `userData`, and saved mobile pairings.
- Disabled upstream Expo OTA update feeds on fork builds unless `MNCODE_MOBILE_UPDATES_URL` is explicitly configured.
- Updated `README.md` with clear unofficial fork attribution and accurate scope notes.

### Explicit State Machines & Property Tests

- Added explicit finite state machines and formal/property test suites:
  - Server: `BotStateMachines`, `RunStateMachine` (enforced in `transitionRun`), `ProviderSessionStateMachine`, `WorkflowStateMachine`, `TrainingJobStateMachine`, `WebhookDeliveryStateMachine`, `InferenceStateMachine.formal.test.ts`, `Schedule.property.test.ts`, and `historicalBugs.property.test.ts`.
  - Client-runtime: `fsm.property.test.ts`, `orchestrationV2Projection.property.test.ts`, `threadShell.property.test.ts`, and `account-rotation.property.test.ts`.
  - Shared zero-dependency property/BFS verification helper (`packages/shared/src/testing/propertyCheck.ts`).

### Performance, CI, Modern Web & Electron

- **Server & Client**: shared debounced `WorkflowEngine` watch/counts fanout resilient to per-tick read failures, SQLite `PRAGMA` tuning plus 7 partial/composite indexes (`Mncode003_PerfIndexes`), batched SQL hydration in `bots.subscribe`, and first-boot cursor initialization in `BotEventRouter` at the current max event sequence.
- **Electron & Modern Web**: single startup boot-config sync IPC (`GET_BOOT_CONFIG_CHANNEL`, preserving legacy fallback channels and consuming one-time legacy `localStorage` only after fallible reads succeed) and Chrome Modern Web Guidance patterns (`[content-visibility:auto]`, reduced-motion animation guards).
- **CI**: unblocked fork CI workflows on `marcus/mncode` with GitHub-hosted runner selection, path filtering, concurrency cancellation, and pnpm/Vite+ caching.

### Security Hardening

- **Server & Bots**: confined Hatch healthchecks to `approval-required`/`plan`, enforced per-bot caller ownership across `BotsToolkit` (`bot_memory_*`, `bot_playbook_*`, `bot_update`), required `approvedByUser` on human-thread `bot_update`, failed closed when lineage depth exceeds 16 hops, linked scheduled routines before first turn so unattended routines cannot bypass bot-mutation guards, validated `BotConnectedAppsService` URLs against SSRF/cleartext/credentials, enforced `[AuthSettingsWriteScope, AuthProvidersManageScope]` on `bots.connectedApps.configure`, hardened `InferenceDiscovery` DNS/IP checks, and jailed bot memory paths against traversal/symlink escapes.
- **Desktop, Mobile & CI**: tightened Electron CSP (`object-src`, `frame-ancestors`, `base-uri`), locked down mobile `McpAppWebView` origin whitelist & navigation policy, restricted `openExternalUrl` / Android subscription URLs to safe schemes, and fixed `relay-preview-cleanup.yml` workflow injection.
