# Changelog

All notable changes to **mncode** are documented in this file.

## [0.1.13-pr.16076.45] - 2026-12-02

- Integrates upstream through `37f7e4dae9`. Startup reconciles the fork’s historical migration receipts before applying upstream SQLite migrations. See the [upgrade and rollback instructions](docs/operations/02_connect-setup.md).
- OpenConnect checks profile scopes and session revocation, scopes sign-out to a session family, and serializes owner bootstrap at the database. OAuth exchanges validate PKCE before consuming codes and require the Apple nonce.
- Unlinking an endpoint closes its active streams. The relay retains failed cleanup for retry and uses durable revisions so that delayed operations cannot restore a revoked link. Apply D1 migration `0002` before upgrading the Worker. Edge routing checks the current allocation, limits concurrent requests, and cancels stalled uploads. Public identity routes require Cloudflare rate-limiting bindings.
- Encrypted RPC v2 authenticates the mux header and handshake transcript. Mixed v1/v2 peers reject the handshake. See the [relay upgrade instructions](infra/openconnect/README.md#encrypted-rpc-rollout) before updating environments or clients.

## [0.1.13-pr.16076.44] - 2026-12-02

### OpenConnect Unification, Security Hardening (`OC-01..05`), & Complete `mncode` Rebrand

- **Eliminated legacy T3 Connect (`infra/relay`), Clerk, and T3 Chat account linking:** Removed `infra/relay` (149 files / 35,749 LOC), `@clerk/*` workspace deps and build shims, T3 Chat account-linking UI/RPCs, and Alchemy preview workflows. Replaced `deploy-relay.yml` with Cloudflare Workers deployment for `infra/openconnect`.
- **Env-configured OpenConnect relay (`MNCODE_RELAY_URL`):** Web, desktop, server, and mobile builds now support OpenConnect via `MNCODE_RELAY_URL` / `T3CODE_RELAY_URL` (with `"none"` opt-out), eliminating `"T3 Connect is not available in this build."` in MCP and machine-linking flows when configured. Skipped unnecessary `cloudflared` acquisition when linking via OpenConnect `edge_ws`.
- **Resolved all 5 OpenConnect production security blockers (`OC-01..05`) + iOS Passkeys AASA:**
  - `OC-01`: Enforced per-client OAuth scope bounds, registered public client IDs, DPoP proof-key thumbprint binding, and interactive desktop `environment:connect`/`environment:status` scopes.
  - `OC-02`: Isolated manual links from managed edge presence/teardown, required an active matching edge registration before cleanup, and revoked old edge uplinks on managed-to-manual transitions.
  - `OC-03`: Locked `mncode-web`/`t3-web` `redirect_uri` to an explicit exact callback allowlist excluding the issuer and `/v1/hooks/*`.
  - `OC-04`: Enforced single-init E2EE v2 channel pinning in `EdgeTunnelUplink`, closing both channel and local WebSocket on any repeat `E2EE_INIT`.
  - `OC-05`: Enforced signed proof `scopes` and signed challenge capability intersection before provisioning managed endpoints.
  - Added `GET /.well-known/apple-app-site-association` for iOS Passkeys (via `OPENCONNECT_APPLE_APP_IDS`) and formal TLA+ verification (`specs/tla/OpenConnectEdgeAndE2ee.tla`, 7/7 specs green).
- **Cloudflare DO/Worker hot-path optimizations:** O(1) WebSocket channel lookup via `getWebSockets("ch:" + channelId)`, cached `uplinkGeneration`, primary-key credential verification, in-place 2-byte `channelId` frame rewrite, and `Buffer.from(...).toString("base64")` webhook encoding.
- **Complete `mncode` & `OpenConnect` rebrand + UX fixes:** Rebranded all user-facing `T3 Connect` / `T3 Code` / `T3 Account` / `T3` strings across web, mobile, desktop, server CLI, marketing, and all 10 i18n catalogs (`T3 Connect` occurrences: 261 → 0). Added one-click "Connect another machine" guidance in OpenConnect settings and fixed `AddProjectDialog` typing partial/non-existent paths (e.g. `~/ddv`) so it prefix-filters cleanly and shows a calm create-folder hint only on confirmed `pathMissing === true`.

## [0.1.13-pr.16076.43] - 2026-11-30

### Pre-Deploy Security Gate Remediations

- **Live MCP evaluation now fails closed on unverifiable provenance (`McpHttpServer`).** A thread-scoped tool call whose thread shell is missing, deleted, or unreadable is denied and audited (`provenance:unverified`) instead of falling back to the managed ceiling or `full-access`, matching the approval-replay path. Covered by a new regression test.
- **Lease release is retried and never silently dropped (`OrchestratorMcpService`).** The settlement watcher retries a transient wait instead of exiting, and releases only when the target is confirmed gone (deleted thread, `ThreadManagement*NotFoundError`). The once-guard is an explicit `idle → releasing → released` state: a competing caller never re-enters an in-flight release, a failed decrement returns to `idle` after three attempts, and only success marks the lease released.
- **Durable run-level idempotency for stretch accounting (`Mncode005`, `Mncode006`).** A redelivered terminal run event is claimed in SQLite inside the same transaction as the usage update. The receipt is keyed by `run_id`, so a replay can neither double count within a stretch nor charge a successor stretch, and receipts are retained rather than pruned. `Mncode006` rebuilds the table for databases that already applied the first shape. A restart regression test proves both cases.
- **Desktop packaging (`build-desktop-artifact.ts`).** Clerk passkey staging skips only when the package directory is absent; a present package with no entry point still fails loudly.

### Type-Correctness Follow-Up (Incremental Typecheck False Clean)

- **Stale incremental state masked four `apps/server` type errors.** A full `effect-tsgo tsrs --noEmit` run reports them; earlier cached runs replayed a stale clean result. All are fixed at the source:
  - **Delegation leases (`OrchestratorMcpService`):** the `acquireStretchLease` caller parameter now accepts `initiator?: … | undefined`, matching `McpThreadCaller` under `exactOptionalPropertyTypes` for both the remote and local delegation paths.
  - **Child-run settlement watcher (`OrchestratorMcpService`):** the child run id is hoisted out of the `run.created` event narrowing so the watcher closure keeps the narrowed type instead of reading `.id` from the event union.
  - **Stretch turn accounting (`StretchBudgetService`):** provider turns carry `runAttemptId`, not `runId`. Per-run uncached tokens are now attributed through the thread's `attempts` for the completing run, so `recordTurnUsage` receives real usage instead of a zero sum.
- Re-verified after the fix: typecheck clean across all 45 packages, affected suites green (server 541 tests, web unit 74, desktop 76, contracts/shared 35), `i18n:check`, `brand:sync:check`, `knip:check`, and `verify:tla` (6 specs, 0 errors).
- **Test expectations now match the branded product:** `brand:sync` deliberately skips `*.test.*`, so contracts, shared, web, and desktop assertions still expected `T3 Code` in user-facing copy. They now expect `mncode`. The control-plane toolkit test stubs the `ThreadManagementService` provenance methods the governance wrapper calls, and the `runtimeLayer` automation fixture creates its 60s routines as a user so the new agent routine guard (15-minute floor) no longer refuses the setup step while the deletion behaviour under test is unchanged.

## [0.1.13-pr.16076.38] - 2026-11-30

### Agent Control Plane Integration & Unified Fork Migrations

- Merged the **Agent Control Plane** (`feat/agent-control-plane`) cleanly with `marcus/mncode` (`v0.1.13-pr.16076.37`), unifying all fork SQLite migrations in `mncode_migrations` (`Mncode001_AgentControlPlane` through `Mncode004_BotPerfIndexes`) and preserving transactional reconciliation for legacy `122:AgentControlPlane` rows in `effect_sql_migrations` with paired `DATABASE_MIGRATIONS_STARTED` / `DATABASE_MIGRATIONS_FINISHED` logging.
- Preserved Apple Liquid Glass `mncode` desktop icon assets (`Assets.car` / `.icns`) and full `mncode` brand catalog synchronization (`brand:sync:check` and `i18n:check` passing across web, desktop, and mobile).
- Updated `DesktopCliCommand` install/uninstall ownership checks to use `DesktopCliShim.isManagedCliShim` so legacy `T3 Code` CLI links upgrade and uninstall seamlessly.

### Full-Layer Security Audit & Adversarial Review Remediations

- **M1 — `request_secret.value` credential redaction (write + read) & approval-queue block:** added tool-aware sensitive-field redaction in `McpAuditStore.redactArgsPreview` on both writes and reads of pre-existing `mcp_audit` / `mcp_approvals` rows so opaque passwords pasted into `request_secret.value` never leak to read-only audit consumers, and refused queueing `request_secret` calls with inline `value` in both `McpHttpServer` and `McpApprovalService` so plaintext credentials are never persisted in `mcp_approvals.canonical_params_json`.
- **M2 — Accurate MCP policy initiator & sandbox context:** resolved live scheduled-run provenance (`initiator: "scheduled"`) and live thread `runtimeMode` / profile `sandboxProfile` via `McpPolicyService.isSandboxedPolicyContext` in both live `McpHttpServer` evaluation and `McpApprovalExecutor` replay (reading `runtime_mode` directly from SQLite in `McpApprovalExecutor` so production layer ordering never misses thread sandbox state). Moved `ControlPlaneLayer.layer` below `ProviderInstanceRegistryHydration.layer` in `server.ts` so Claude/Codex adapters receive `AgentProfileService`, and included effective `agentSafety` and `sandboxProfile` in `claudeEffectiveQueryPolicyKey`.
- **M3 — Strict MCP `memory_find` identity binding:** bound `memory_find` visibility strictly to authenticated `scope.thread?.agentProfileId ?? null` (never trusting caller-supplied `agentProfileId`), ensuring unprofiled threads and outside MCP clients only read shared notes (`agent_profile_id IS NULL`). Expanded `AgentMemoryService` and `McpAuditStore` secret/credential patterns (JWT, Stripe `sk_`/`rk_`, URL basic auth, AWS `ASIA`/`ABIA`/`ACCA`, `lin_api_`/`hf_`/`pypi-`, generic PEM private keys).
- **MCP authorization & replay hardening:** required `AuthOrchestrationOperateScope` for `controlPlane.mcpApprovalDecide` approvals (retaining `access:write` for denials), redacted `actionPayloadJson` on `controlPlane.attentionList` for read-only callers, prevented `McpApprovalExecutor` from seeding `DEFAULT_REPLAY_CAPABILITIES` when `liveSession.capabilities` is explicitly provided, rechecked approval expiry atomically inside the `consumeAndExecute` transaction (`AND expires_at >= txExecutedAtIso`), refused outside-client `ask` queueing at request time, and classified `t3_thread_send_attachments` under `"attachment"`.
- **L1 & L2 — Stretch budget accounting, continuation & delegate leases:** added `StretchBudgetService.resolveActiveStretchId`, `runId` idempotency in `recordTurnUsage`, and `StretchBudgetService.layerUsageReactor` wired into `orchestration-v2/runtimeLayer.ts`; updated `OrchestratorMcpService.delegateTask` to resolve the active successor stretch, acquire leases before both remote/linked and local dispatch, install settlement watchers inside `Effect.uninterruptibleMask`, and release leases only on confirmed terminal settlement or confirmed thread deletion (never on lookup errors); filtered consumed pauses (`AND pause_token IS NOT NULL`) in `AttentionProjectionService`.
- **L3 — Scheduled task capacity & fatigue invariants:** serialized global enabled-task capacity checks + writes in `ScheduledTaskService` with `enabledCapacityLock` (strictly ordered outside `withTaskLifecycleLock`), applied live `readAgentSafety` on `setEnabled`, used persisted `existingTask.createdBy` on `upsert`, counted fatigue in `releaseStuckRun` only when `RETURNING task_id` matches a running row, and reset failure streaks on task delete and re-enable.
- **L4 & L5 — Preview Take-the-Wheel concurrency & memory bounds:** tracked `releaseGeneration` in `PreviewAutomationBroker`, interrupted matching in-flight pending requests on `takeControl`, re-checked human control under the enqueue lock, bound snapshot freshness clearing to `invokeReleaseGeneration`, enforced `requiresFreshSnapshot` in `t3_preview_close`, required a live non-deleted thread on `controlPlane.previewControlTake` / `Release` in `ws.ts`, bounded `humanNote` to 1,000 chars, and capped idle `humanControls` retention without ever evicting active human holds.
- **Bots recovery & routine-silence hardening:** switched `BotHandoffService` failure/alternate-thread finalization to plain `UPDATE ... RETURNING id` (`BotStore.updateHandoff`) to avoid FK failures after concurrent bot deletion; fixed `BotEventRouter.markRunSilent` double-insert, prevented `BotEventRouter` from advancing `persistedCursor` past failed event sequences, flushed immediately on user `@` mentions, and bound `bot_routine_no_update` `runId` to runs owned by the caller's thread.
- **Web Control Plane Settings:** fixed Attention severity badges (`danger`/`warn`) and `item.detail` rendering, branched Continue toast on `result.value.continued`, and removed the misleading `Share across agent profiles` switch on global owner notes.

## [0.1.13-pr.16076.37] - 2026-11-30

### OpenConnect — 100% Cloudflare-Native Open-Source Relay & Auth (Zero Clerk)

- **Self-hosted Cloudflare relay (`infra/openconnect`):** replaced proprietary Clerk/PlanetScale/Axiom/`cloudflared` dependencies with a Cloudflare-native Worker (`worker.ts`), thin D1 index (`0001_global_index.sql` + `*/15 * * * *` pruning cron), per-user SQLite Durable Object (`UserVaultDO` for passkeys, DPoP replay JTI ledger, refresh-token family rotation, deletion tombstones, and mobile device registration), and per-environment Hibernatable WebSocket Durable Object (`EnvironmentEdgeDO` with `setWebSocketAutoResponse("ping", "pong")`, embedded offline `HookInbox`, and 1st-level wildcard subdomain origin isolation on `*.<envDomain>`).
- **Zero `@clerk/` across Web, Desktop & Mobile:**
  - **Web (`apps/web`):** replaced Clerk with `openConnectAuth.tsx`, WebAuthn Passkeys (Conditional UI, Quick Sign-In, explicit 404 Signal API), `navigator.locks`-serialized DPoP keygen, opt-in `SharedWorker` transport, and visual-parity `@base-ui/react` dialogs (`OpenConnectSignInDialog`, `OpenConnectAccountDialog`, `T3ConnectSidebarSignIn`), cutting auth bundle weight to ~11 KB gzip (0 Clerk chunks).
  - **Desktop (`apps/desktop`):** extracted `DesktopInstanceLinks.ts` and `DesktopAuth.ts` (OAuth 2.1 PKCE via system browser + Electron `safeStorage`, `DesktopBridge.openConnectAuth` IPC).
  - **Mobile (`apps/mobile`):** implemented native OpenConnect auth/profile store and screens (`openConnectAuthStore.ts`, `OpenConnectAuthView.tsx`, `OpenConnectProfileView.tsx`, `SettingsAuthRouteScreen.tsx`) with `ASWebAuthenticationSession`/Expo AuthSession, generation-guarded concurrent refresh, and Hermes runtime gating (`supportsOpenConnectE2eeRuntime()`).
- **Blind-Relay E2EE (`t3-rpc-v2`) & Hibernatable Guest WebSocket:**
  - Added `packages/shared/src/{dpopWebCrypto,originValidation,edgeMux}.ts` (native WebCrypto P-256 DPoP verification, 13-byte binary mux codec, `e2ee_v1:p256-hkdf-aes256gcm`, 16ms frame coalescer, bounded `deflate-raw` compression).
  - Added client E2EE WebSocket wrapper (`packages/client-runtime/src/rpc/e2eeSocket.ts`), wired `RelayEnvironmentDiscovery` into `ConnectionResolver` (`connection/layer.ts`, `connection/resolver.ts`), and negotiated `t3-rpc-v2` end-to-end with host key pinning (`E2EE_INIT` → `E2EE_ACK`) before transmitting `t3_ws_auth_v2` encrypted inside `RPC_DATA` (zero plaintext credentials or RPC payloads visible to the edge).
  - Added `GET /api/guest/ws` (`apps/server/src/guest/http.ts`) and hibernatable WS client transport in `GuestPage.tsx` with snapshot-based readiness, bounded backoff, and automatic `EventSource(/api/guest/stream)` fallback.
- **Verified in real Cloudflare `workerd` (`wrangler 4.166.0`):** 7-stage live E2E proof covering D1 migrations, RFC 8414 discovery/JWKS, ASN.1 DER ES256 passkey assertion, DPoP enforcement, 1-RTT `?includeStatus=1`, HTTP 200/204 proxying, hibernatable Guest WS `ping`→`pong`, `t3-rpc-v2` negotiation, and CSWSH `Origin` rejection.

### Security Audit & Hardening (`SA-001`, `SA-002` + Independent Reviews)

- Enforced `OPENCONNECT_SIGNUP_MODE` (`owner_bootstrap_token` / `invite_only`) on OAuth/OIDC social callbacks (`AuthCore.ts`, `SA-001`), preventing uninvited social account creation on restricted relays while preserving sign-in for linked accounts.
- Fixed offline `HEAD` webhook replay in `EnvironmentEdgeDO.drainDueWebhooks` (`body: null` for `GET`/`HEAD` plus per-row error isolation, `SA-002`).
- Hardened `EnvironmentEdgeDO` and `EdgeTunnelUplink`: stripped untrusted `sec-websocket-protocol` offers on v1/guest upgrades, isolated loopback WebSocket constructor errors, serialized per-channel v1 decompression/close ordering, closed stale clients (`1012`) on uplink replacement, propagated host close codes (`4401`/`4403`/`4404`), blocked plaintext non-ping frames on v2, deferred v2 loopback dial until `E2EE_INIT`, and drained in-flight encrypted responses before remote close in `e2eeSocket.ts`.

## [0.1.13-pr.16076.36] - 2026-11-30

### Performance Hillclimb (Measured)

- **`BotStore.listBotLiveStats` (`Mncode004_BotPerfIndexes`):** added partial/composite SQLite indexes (`mncode_bot_inbox_pending_idx`, `mncode_bot_inbox_latest_run_idx`, `mncode_bot_handoffs_working_idx`, `mncode_bot_thread_links_bot_idx`), filtered pending aggregates with `WHERE status = 'pending'`, and replaced full-table `ROW_NUMBER()` scans with per-bot B-tree seeks — cutting 50 calls over 5,000 historical inbox rows from `4,129.02 ms` to `35.40 ms` (**`-99.14%` / `116.6×` faster**).
- **`BotMemoryService`:** eliminated `mkdir -p` syscalls on reads, verified memory root/subdirectories once per scan, scanned `playbooks/` directly with bounded concurrency (`8`) in `listPlaybooks`, skipped redundant file reads/hashes on writes without `expectedSha256`, and added a bounded `mtimeMs+size`-validated read cache (always re-verifying symlink and `realPath` containment) — cutting 10 `listPlaybooks` calls (40 topics + 5 playbooks) from `51,315.93 ms` to `864.03 ms` (**`-98.32%` / `59.4×` faster**).
- **`BotEventRouter` & `BotStore`:** added a bounded `BotStore` `threadLinkCache` (invalidated on link/unlink/delete), fast-path event type/status filtering, monotonic in-memory cursor cache, and coalesced skipped-event cursor flushes (immediate flush on durable mutations and shutdown) — cutting 1,000 mixed orchestration events from `3,060` SQL statements to `76` (**`-97.5%` / `40.3×` fewer queries**) and median wall time from `11,903.32 ms` to `1,805–2,960 ms`.

### Formal Verification (`everystate` TLA+ & Runtime Conformance)

- Added 6 exhaustively model-checked TLA+ specifications (`specs/tla/*.tla` + `.cfg`) verified with `everystate 0.4.1` via `vp run verify:tla` (`scripts/verify-tla.ts`): `ScheduledTaskLifecycle`, `BotHandoffAndLifecycle`, `RunAndProviderSession`, `WorkflowExecution`, `ClientConnectionAndThread`, and `WebhookDeliveryAndOutbox` (`247,484` distinct states / `2,479,073` generated states, 0 invariant/liveness/deadlock errors).
- Added runtime TypeScript trace conformance tests (`apps/server/src/formal/TlaConformance.test.ts`) verifying real service execution traces against the TLA+ specs via `everystate conform` (including negative conformance rejection).

### Property Tests, Security & Concurrency Hardening

- Added 21 deterministic seeded property tests (`>=100–250` runs per property) across `packages/shared/src/SecurityInvariants.property.test.ts`, `apps/server/src/bots/BotsPolicyAndParser.property.test.ts`, and `apps/server/src/orchestration-v2/CheckpointAndSafety.property.test.ts` encoding historical bug classes (OTLP header isolation, Windows spawn hijacking, ANSI/VT sanitization, mention parsing, factory policy lattice, SSRF/IMDS checks, checkpoint isolation, guest share limits, and redirected-secret clearing).
- Closed concurrency gaps surfaced by TLA+ modeling: serialized `ScheduledTaskService.setEnabled` under `withTaskLifecycleLock` with `created_at` matching, and guarded `BotHandoffService.create` failure updates when a target bot was concurrently deleted.
- Propagated bot lineage (`routine_run` / `bot_handoff` / `callerBotId`) across delegated `OrchestratorV2` child threads in `BotsToolkit`, and preserved stored connected-app query strings and secrets on scope-only edits in `BotConnectedAppsTab`.

### CI Fixes & Speedup

- Fixed all 5 failing CI checks on `marcus/mncode`: `keybindings.test.ts`, `KeybindingsSettings.browser.test.tsx`, rebrand assertions in `McpAppFrame.browser.test.tsx` / `ProjectSettingsPanel.logic.test.ts` / `updateEverything.logic.test.ts`, Kotlin `ktlint` formatting in `t3-preview-tunnel`, and missing workspace manifests in `scripts/release-smoke.ts`.
- Split `@t3tools/mobile` out of the shared `Test` job into a 2-shard `test_mobile` job with `node_modules/.vitest-cache` caching, added `.vitest-cache` to `test_web`, bumped fork `server_shards` from 4 to 6, and parallelized read-only checks inside `Lint`.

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
